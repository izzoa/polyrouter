import { BATCH_JOB_NON_TERMINAL_STATUSES } from '@polyrouter/shared';
import { PRICE_SOURCES } from '@polyrouter/shared/server';
import type {
  BatchJobInsertInput,
  BatchJobsCursor,
  ModelRow,
  ProviderInsertInput,
  RequestLogInsertInput,
} from '@polyrouter/shared/server';
import { TenancyHarness, type TestPrincipal } from './harness';

/** The accessor's cursor is opaque to callers; the service decodes it (task 4.9).
 * Decoded here the same way so the walk can be asserted end to end. */
function decodeCursor(raw: string): BatchJobsCursor {
  const [t, submittedAt, id] = Buffer.from(raw, 'base64').toString('utf8').split('|');
  return { terminal: t === '1', submittedAt: submittedAt!, id: id! };
}

function logRow(over: Partial<RequestLogInsertInput> = {}): RequestLogInsertInput {
  return {
    id: crypto.randomUUID(),
    agentId: null,
    providerId: null,
    modelId: null,
    tierAssigned: null,
    decisionLayer: 'default',
    routingReason: 'default tier',
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputPriceSnapshot: 2.5,
    outputPriceSnapshot: 10,
    cacheReadPriceSnapshot: null,
    cacheWritePriceSnapshot: null,
    priceVersionId: 'v1',
    usageEstimated: false,
    cost: 0.1,
    billed: true,
    durationMs: 5,
    status: 'success',
    escalated: false,
    qualitySignal: null,
    ...over,
  };
}

/** Database-enforced constraints (database-schema DoD): the §7.4 five-total
 * cap survives NULLs, races, and out-of-range positions; catalog sync is
 * idempotent; default-tier provisioning is race-safe. */

let harness: TenancyHarness;
let owner: TestPrincipal;

beforeAll(async () => {
  harness = await TenancyHarness.create();
  owner = await harness.createTestPrincipal('constraints');
}, 60_000);

afterAll(async () => {
  await harness.cleanup();
});

const providerValues: ProviderInsertInput = {
  name: 'p',
  kind: 'api_key',
  protocol: 'openai_compatible',
};

async function makeModels(count: number): Promise<ModelRow[]> {
  const provider = await harness.port.providers.insert(owner.principal, providerValues);
  const rows: ModelRow[] = [];
  for (let i = 0; i < count; i++) {
    const row = await harness.port.models.createForProvider(owner.principal, provider.id, {
      externalModelId: `m-${String(i)}-${Math.random().toString(36).slice(2, 8)}`,
    });
    if (!row) throw new Error('model creation failed unexpectedly');
    rows.push(row);
  }
  return rows;
}

describe('schema constraints', () => {
  it('caps a tier at five models total — sixth, out-of-range, and NULL positions are rejected', async () => {
    const tier = await harness.port.tiers.insert(owner.principal, {
      key: `cap-${Math.random().toString(36).slice(2, 8)}`,
    });
    const models = await makeModels(7);
    for (let position = 0; position < 5; position++) {
      const entry = await harness.port.routingEntries.add(owner.principal, {
        tierId: tier.id,
        modelId: models[position]!.id,
        position,
      });
      expect(entry).not.toBeNull();
    }
    // sixth entry: every position 0–4 is taken (unique) and 5 is out of range (CHECK)
    await expect(
      harness.port.routingEntries.add(owner.principal, {
        tierId: tier.id,
        modelId: models[5]!.id,
        position: 5,
      }),
    ).rejects.toThrow();
    await expect(
      harness.port.routingEntries.add(owner.principal, {
        tierId: tier.id,
        modelId: models[5]!.id,
        position: 0,
      }),
    ).rejects.toThrow();
    // NULL position cannot sneak past the cap (NOT NULL column)
    await expect(
      harness.pool.query(
        'INSERT INTO routing_entry (id, tier_id, model_id, position) VALUES ($1, $2, $3, NULL)',
        [crypto.randomUUID(), tier.id, models[6]!.id],
      ),
    ).rejects.toThrow(/null/i);
  });

  it('holds the cap under concurrent inserts', async () => {
    const tier = await harness.port.tiers.insert(owner.principal, {
      key: `race-${Math.random().toString(36).slice(2, 8)}`,
    });
    const models = await makeModels(8);
    const attempts = await Promise.allSettled(
      models.map((m, i) =>
        harness.port.routingEntries.add(owner.principal, {
          tierId: tier.id,
          modelId: m.id,
          // eight racers over five legal slots — at most five can win
          position: i % 5,
        }),
      ),
    );
    const won = attempts.filter((a) => a.status === 'fulfilled' && a.value !== null).length;
    expect(won).toBeLessThanOrEqual(5);
    const entries = await harness.port.routingEntries.listForTier(owner.principal, tier.id);
    expect(entries.length).toBeLessThanOrEqual(5);
  });

  it('rejects duplicate (provider_id, external_model_id) pairs', async () => {
    const provider = await harness.port.providers.insert(owner.principal, providerValues);
    const first = await harness.port.models.createForProvider(owner.principal, provider.id, {
      externalModelId: 'dup-model',
    });
    expect(first).not.toBeNull();
    await expect(
      harness.port.models.createForProvider(owner.principal, provider.id, {
        externalModelId: 'dup-model',
      }),
    ).rejects.toThrow();
  });

  it('enforces the batch-tier pair on model_price: half or negative pairs are rejected by the database', async () => {
    // add-batch-inference: a half rate is never stored — the CHECK, not just the
    // service, refuses it, so no code path can smuggle one in.
    const base = {
      modelKey: `test:batch-pair-${Math.random().toString(36).slice(2, 8)}`,
      inputPricePer1m: 1,
      outputPricePer1m: 2,
      source: 'manual',
      validFrom: new Date('2030-01-01T00:00:00Z'),
    };
    await expect(
      harness.port.pricing.insertVersion({ ...base, batchInputPricePer1m: 0.5 }),
    ).rejects.toThrow();
    await expect(
      harness.port.pricing.insertVersion({
        ...base,
        batchInputPricePer1m: -1,
        batchOutputPricePer1m: 1,
      }),
    ).rejects.toThrow();
    const ok = await harness.port.pricing.insertVersion({
      ...base,
      batchInputPricePer1m: 0.5,
      batchOutputPricePer1m: 1,
    });
    expect(ok.batchInputPricePer1m).toBe(0.5);
    expect(ok.batchOutputPricePer1m).toBe(1);
  });

  it('ensureDefaultTier is idempotent and race-safe: exactly one default tier', async () => {
    const fresh = await harness.createTestPrincipal('default-tier');
    const results = await Promise.all(
      Array.from({ length: 8 }, () => harness.port.ensureDefaultTier(fresh.principal)),
    );
    const ids = new Set(results.map((t) => t.id));
    expect(ids.size).toBe(1);
    const again = await harness.port.ensureDefaultTier(fresh.principal);
    expect(again.id).toBe(results[0]!.id);
    const rows = await harness.pool.query(
      `SELECT count(*)::int AS n FROM tier WHERE owner_user_id = $1 AND key = 'default'`,
      [fresh.userId],
    );
    expect(rows.rows[0].n).toBe(1);
  });
});

describe('requestLogs (#11 audit records)', () => {
  it('inserts a batch, reads owned rows, and hides other tenants', async () => {
    const other = await harness.createTestPrincipal('log-other');
    const a = logRow({ status: 'success' });
    const b = logRow({ status: 'error' });
    await harness.port.requestLogs.insertMany(owner.principal, [a, b]);

    const mine = await harness.port.requestLogs.list(owner.principal);
    expect(mine.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    expect(await harness.port.requestLogs.findById(owner.principal, a.id)).not.toBeNull();

    // Cross-tenant: invisible by list and by id.
    expect(await harness.port.requestLogs.list(other.principal)).toHaveLength(0);
    expect(await harness.port.requestLogs.findById(other.principal, a.id)).toBeNull();
  });

  it('is idempotent on re-insert of the same id (retry-safe, no double count)', async () => {
    const fresh = await harness.createTestPrincipal('log-idem');
    const row = logRow();
    await harness.port.requestLogs.insertMany(fresh.principal, [row]);
    await harness.port.requestLogs.insertMany(fresh.principal, [row]); // retry
    const rows = await harness.port.requestLogs.list(fresh.principal);
    expect(rows).toHaveLength(1);
  });
});

describe('batch_job (add-batch-inference, task 2.1): metadata only, invariants in the database', () => {
  /** A complete, valid row through raw SQL — the accessor is not under test here,
   * the CHECKs are, so nothing above the database can pre-empt them. */
  /** Drizzle wraps a failed query (`Failed query: …` with the pg error as `cause`)
   * while `pool.query` throws the pg error itself — read both, so a CHECK is
   * asserted BY NAME whichever path raised it. */
  const violates = async (p: Promise<unknown>, constraint: string): Promise<void> => {
    const err: unknown = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    const text = [err, (err as { cause?: unknown }).cause]
      .map((e) => (e instanceof Error ? e.message : String(e)))
      .join('\n');
    expect(text).toMatch(new RegExp(constraint));
  };

  const insertJob = (over: Record<string, unknown> = {}): Promise<unknown> => {
    const row: Record<string, unknown> = {
      id: crypto.randomUUID(),
      owner_user_id: owner.userId,
      agent_id: 'agent-1',
      provider_id: 'prov-1',
      model_id: 'model-1',
      endpoint: '/v1/chat/completions',
      protocol: 'openai_compatible',
      status: 'submitting',
      item_count: 10,
      completed_count: 0,
      failed_count: 0,
      estimated_input_tokens: 1200,
      price_mode: 'batch',
      input_price_snapshot: 1.25,
      output_price_snapshot: 5,
      price_version_id: 'v1',
      price_source: 'bundled',
      reserved_ceiling_micros: 250_000,
      settled_cost_micros: null,
      completion_window_ms: 86_400_000,
      terminal_at: null,
      error_kind: null,
      ...over,
    };
    const cols = Object.keys(row);
    return harness.pool.query(
      `INSERT INTO batch_job (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols
        .map((_, i) => `$${String(i + 1)}`)
        .join(', ')})`,
      cols.map((c) => row[c]),
    );
  };

  it('accepts a complete row and rejects every CHECK violation by name', async () => {
    await expect(insertJob()).resolves.toBeDefined();
    const cases: Array<[string, Record<string, unknown>]> = [
      ['status_valid', { status: 'done' }],
      ['endpoint_valid', { endpoint: '/v1/completions' }],
      ['protocol_valid', { protocol: 'grpc' }],
      ['item_count_positive', { item_count: 0 }],
      ['counts_bounded', { completed_count: -1 }],
      ['counts_bounded', { completed_count: 6, failed_count: 5 }], // 11 > 10
      ['estimated_tokens_nonneg', { estimated_input_tokens: -1 }],
      ['price_mode_valid', { price_mode: 'sync-ish' }],
      ['price_pair', { output_price_snapshot: null }], // half pair
      ['price_pair', { price_source: null }], // pair without provenance
      ['price_source_valid', { price_source: 'model' }], // batch never prices model-own
      ['price_source_valid', { price_source: 'local' }],
      // stop-pricing-subscriptions: a plan label is never a batch price either.
      ['price_source_valid', { price_source: 'included' }],
      ['price_source_valid', { price_source: 'provider' }],
      ['reserved_nonneg', { reserved_ceiling_micros: -1 }],
      ['settled_nonneg', { settled_cost_micros: -1 }],
      ['completion_window_positive', { completion_window_ms: 0 }],
      ['error_kind_valid', { error_kind: 'exploded' }],
      ['terminal_at_pair', { status: 'completed', terminal_at: null }],
      ['terminal_at_pair', { status: 'in_progress', terminal_at: new Date() }],
    ];
    for (const [name, over] of cases) {
      await violates(insertJob(over), `batch_job_${name}`);
    }
    // The legal edges: an unknown rate (null pair, null provenance), a null
    // ceiling (no finite bound, no block budget), and a terminal row with its stamp.
    await expect(
      insertJob({
        input_price_snapshot: null,
        output_price_snapshot: null,
        price_source: null,
        price_version_id: null,
        reserved_ceiling_micros: null,
      }),
    ).resolves.toBeDefined();
    await expect(
      insertJob({
        status: 'failed',
        terminal_at: new Date(),
        error_kind: 'submit_lost',
        completed_count: 0,
        failed_count: 0,
      }),
    ).resolves.toBeDefined();
  });

  // stop-pricing-subscriptions task 1.7 (database-schema, "The batch-job source CHECKs are not
  // widened"): the resolver reports nine labels and the two CHECKs deliberately do not admit the two
  // plan ones. Judged against the resolver's own list, so a label added there is tested here.
  it('refuses included and provider on both source columns, and admits the other labels it lists', async () => {
    const BATCH = ['bundled', 'refresh', 'manual', 'native_family', 'listed'];
    const PLAN = ['included', 'provider'];
    const pair = { sync_input_price_snapshot: 3, sync_output_price_snapshot: 15 };
    for (const source of PRICE_SOURCES) {
      // batch_job.price_source: the five catalog-backed labels only.
      const batch = insertJob({ price_source: source });
      if (BATCH.includes(source)) await expect(batch).resolves.toBeDefined();
      else await violates(batch, 'batch_job_price_source_valid');
      // batch_job.sync_price_source: those five plus `model` and `local`; never a plan label.
      const sync = insertJob({ ...pair, sync_price_source: source });
      if (PLAN.includes(source)) await violates(sync, 'batch_job_sync_price_source_valid');
      else await expect(sync).resolves.toBeDefined();
    }
    // Both plan labels refused on both columns, by the CHECK's own name.
    expect(PLAN.every((label) => (PRICE_SOURCES as readonly string[]).includes(label))).toBe(true);
  });

  // ...while the three tables that never constrained their source column took the labels with no
  // migration (the same section's "The price-source columns ... admit the new values").
  it('the ledgers and the catalog accept included and provider with no constraint in the way', async () => {
    const ledgerOwner = await harness.createTestPrincipal('plan-labels');
    const modelKeys = ['included', 'provider'].map((label) => `${label}:plan-label-e2e`);
    try {
      let n = 0;
      for (const source of ['included', 'provider']) {
        const log = logRow({
          providerKind: source === 'included' ? 'subscription' : 'custom',
          priceSource: source,
          inputPriceSnapshot: 0,
          outputPriceSnapshot: 0,
          priceVersionId: null,
          cost: 0,
        });
        await harness.port.requestLogs.insertMany(ledgerOwner.principal, [log]);
        const stored = await harness.port.requestLogs.findById(ledgerOwner.principal, log.id);
        expect(stored).toMatchObject({ priceSource: source, cost: 0, inputPriceSnapshot: 0 });
        // The attempt ledger, by raw SQL (its accessor is the recorder's, not under test).
        await harness.pool.query(
          `INSERT INTO request_attempt
             (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens, cost,
              status, usage_estimated, provider_kind, price_source)
           VALUES ($1, $2, $3, 0, 3, 2, 0, 'success', false, $4, $5)`,
          [crypto.randomUUID(), log.id, ledgerOwner.userId, log.providerKind, source],
        );
        n += 1;
      }
      const attempts = await harness.pool.query<{ price_source: string }>(
        `SELECT price_source FROM request_attempt WHERE owner_user_id = $1 ORDER BY price_source`,
        [ledgerOwner.userId],
      );
      expect(attempts.rows.map((r) => r.price_source)).toEqual(['included', 'provider']);
      expect(n).toBe(2);
      // The catalog column is plain text too (the resolver never writes either, but nothing refuses it).
      for (const key of modelKeys) {
        await harness.pool.query(
          `INSERT INTO model_price (id, model_key, input_price_per_1m, output_price_per_1m, source, valid_from)
           VALUES ($1, $2, 0, 0, $3, now())`,
          [crypto.randomUUID(), key, key.split(':')[0]],
        );
      }
    } finally {
      await harness.pool.query(`DELETE FROM model_price WHERE model_key = ANY($1::text[])`, [
        modelKeys,
      ]);
    }
  });

  /** A column name that could hold a body, prose or a client-authored id. */
  const SUSPICIOUS =
    /body|prompt|response|content|text|payload|message(?!s?_)|custom_id|input_file|output_file/i;

  it('carries no column that could hold a prompt, a response, or a client-authored id', async () => {
    const { rows } = await harness.pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name IN ('batch_job', 'request_log')`,
    );
    expect(rows.length).toBeGreaterThan(30);
    const suspicious = rows.filter((r) => SUSPICIOUS.test(r.column_name));
    // `request_log.error_message` is the sanitized provider-error text under its own
    // withheld-marker contract (add-request-error-detail) — not a body column.
    expect(suspicious.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
      'request_log.error_message',
    ]);
    // Neither table stores a `custom_id` under any name.
    expect(rows.some((r) => /custom/i.test(r.column_name))).toBe(false);
  });

  it('the cache-policy columns are the only cache keys added, and none trips the row-JSON guard', async () => {
    const added = [
      'bridge_cache_ttl',
      'cache_ttl',
      'cache_write_1h_basis',
      'cache_write_1h_basis_url',
    ];
    const { rows } = await harness.pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = ANY($1)
        ORDER BY table_name, column_name`,
      [added],
    );
    expect(rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
      'batch_job.cache_ttl',
      'batch_job.cache_write_1h_basis',
      'batch_job.cache_write_1h_basis_url',
      'request_attempt.cache_write_1h_basis',
      'request_attempt.cache_write_1h_basis_url',
      'request_log.cache_write_1h_basis',
      'request_log.cache_write_1h_basis_url',
      'tier.bridge_cache_ttl',
    ]);
    for (const name of added) expect(name).not.toMatch(SUSPICIOUS);
  });

  it('request_log.batch_id is nullable, indexed, and has no foreign key; price_mode is sync|batch|null', async () => {
    const fk = await harness.pool.query(
      `SELECT 1 FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage k USING (constraint_name, table_schema)
        WHERE tc.table_name = 'request_log' AND tc.constraint_type = 'FOREIGN KEY'
          AND k.column_name = 'batch_id'`,
    );
    expect(fk.rowCount).toBe(0);
    const idx = await harness.pool.query(
      `SELECT 1 FROM pg_indexes WHERE tablename = 'request_log' AND indexname = 'request_log_batch_idx'`,
    );
    expect(idx.rowCount).toBe(1);

    const fresh = await harness.createTestPrincipal('log-batch-cols');
    // A batch item names a job that need not exist as a row (no FK: the item
    // outlives its job) and records the batch pricing rule.
    const item = logRow({ batchId: `job-${crypto.randomUUID()}`, priceMode: 'batch' });
    await harness.port.requestLogs.insertMany(fresh.principal, [item]);
    const stored = await harness.port.requestLogs.findById(fresh.principal, item.id);
    expect(stored?.batchId).toBe(item.batchId);
    expect(stored?.priceMode).toBe('batch');
    // Legacy rows carry null (read as sync); a synchronous row may say so.
    await harness.port.requestLogs.insertMany(fresh.principal, [logRow({ priceMode: 'sync' })]);
    await harness.port.requestLogs.insertMany(fresh.principal, [logRow()]);
    // The vocabulary is closed, and a batch-priced row must name its job.
    await violates(
      harness.port.requestLogs.insertMany(fresh.principal, [logRow({ priceMode: 'async' })]),
      'request_log_price_mode_valid',
    );
    await violates(
      harness.port.requestLogs.insertMany(fresh.principal, [
        logRow({ priceMode: 'batch', batchId: null }),
      ]),
      'request_log_batch_price_mode_compat',
    );
  });
});

describe('batch bridge columns (add-batch-bridge, task 2.2): checks and the claim index in the database', () => {
  /** Raw SQL throughout: the accessors are not under test here (task 4.2 builds them), the
   * CHECKs and the claim index are, so nothing above the database can pre-empt them. */
  const rejects = async (p: Promise<unknown>, constraint: string): Promise<void> => {
    const err: unknown = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: '23514', constraint });
  };
  const hex = (n: number): string => n.toString(16).padStart(64, '0');
  const NON_TERMINAL = BATCH_JOB_NON_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', ');

  const insertTier = (
    owner_user_id: string,
    key: string,
    over: Record<string, unknown> = {},
  ): Promise<unknown> => {
    const row: Record<string, unknown> = { id: crypto.randomUUID(), owner_user_id, key, ...over };
    const cols = Object.keys(row);
    return harness.pool.query(
      `INSERT INTO tier (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols
        .map((_, i) => `$${String(i + 1)}`)
        .join(', ')})`,
      cols.map((c) => row[c]),
    );
  };

  /** A row whose `undefined` overrides are DROPPED, so a case can omit a column entirely
   * (what an older image does) rather than write NULL to it. */
  const jobRow = (
    owner_user_id: string,
    over: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(baseJob(owner_user_id, over)).filter(([, value]) => value !== undefined),
    );
  const baseJob = (
    owner_user_id: string,
    over: Record<string, unknown>,
  ): Record<string, unknown> => ({
    id: crypto.randomUUID(),
    owner_user_id,
    agent_id: 'agent-1',
    provider_id: 'prov-1',
    model_id: 'model-1',
    endpoint: '/v1/chat/completions',
    protocol: 'openai_compatible',
    status: 'submitting',
    item_count: 1,
    estimated_input_tokens: 100,
    price_mode: 'batch',
    completion_window_ms: 86_400_000,
    origin: 'bridge',
    ...over,
  });
  const insertJob = (
    owner_user_id: string,
    over: Record<string, unknown> = {},
  ): Promise<unknown> => {
    const row = jobRow(owner_user_id, over);
    const cols = Object.keys(row);
    return harness.pool.query(
      `INSERT INTO batch_job (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols
        .map((_, i) => `$${String(i + 1)}`)
        .join(', ')})`,
      cols.map((c) => row[c]),
    );
  };

  /** The statement the bridge's inserter will issue (task 4.2): a claim that loses the race
   * writes nothing and raises nothing, so Postgres prints no `Key (…)=(…)` line. */
  const claim = async (
    owner_user_id: string,
    over: Record<string, unknown> = {},
  ): Promise<string[]> => {
    const row = jobRow(owner_user_id, { bridge_key: hex(1), bridge_slot: 0, ...over });
    const cols = Object.keys(row);
    const res = await harness.pool.query<{ id: string }>(
      `INSERT INTO batch_job (${cols.map((c) => `"${c}"`).join(', ')})
       VALUES (${cols.map((_, i) => `$${String(i + 1)}`).join(', ')})
       ON CONFLICT (owner_user_id, agent_id, bridge_key, bridge_slot)
         WHERE bridge_key IS NOT NULL AND bridge_closed_at IS NULL AND status IN (${NON_TERMINAL})
       DO NOTHING RETURNING id`,
      cols.map((c) => row[c]),
    );
    return res.rows.map((r) => r.id);
  };
  const openClaimRows = async (owner_user_id: string): Promise<number> =>
    (
      await harness.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM batch_job WHERE owner_user_id = $1`,
        [owner_user_id],
      )
    ).rows[0]!.n;

  it('every tier mode CHECK rejects its write by name, and the default tier can never be bridged', async () => {
    const fresh = await harness.createTestPrincipal('bridge-tier-checks');
    // The column defaults to `refuse`, and the legal values are accepted.
    await insertTier(fresh.userId, 'default');
    await insertTier(fresh.userId, 'plain');
    await insertTier(fresh.userId, 'overnight', { interactive_mode: 'bridge' });
    await insertTier(fresh.userId, 'explicit-refuse', { interactive_mode: 'refuse' });
    const modes = await harness.pool.query<{ key: string; interactive_mode: string }>(
      `SELECT key, interactive_mode FROM tier WHERE owner_user_id = $1 ORDER BY key`,
      [fresh.userId],
    );
    expect(Object.fromEntries(modes.rows.map((r) => [r.key, r.interactive_mode]))).toEqual({
      default: 'refuse',
      plain: 'refuse',
      overnight: 'bridge',
      'explicit-refuse': 'refuse',
    });
    // A value outside the set.
    await rejects(
      insertTier(fresh.userId, 'x1', { interactive_mode: 'both' }),
      'tier_interactive_mode_valid',
    );
    // NULL is refused by NOT NULL, not by the CHECK (a CHECK passes NULL).
    await expect(insertTier(fresh.userId, 'x2', { interactive_mode: null })).rejects.toMatchObject({
      code: '23502',
    });
    // `bridge` on the key `default`, by insert and by update.
    const other = await harness.createTestPrincipal('bridge-tier-checks-2');
    await rejects(
      insertTier(other.userId, 'default', { interactive_mode: 'bridge' }),
      'tier_default_never_bridged',
    );
    await rejects(
      harness.pool.query(
        `UPDATE tier SET interactive_mode = 'bridge' WHERE owner_user_id = $1 AND key = 'default'`,
        [fresh.userId],
      ),
      'tier_default_never_bridged',
    );
    // A non-default tier can be switched both ways, and the hint is a plain nullable timestamp.
    await harness.pool.query(
      `UPDATE tier SET interactive_mode = 'bridge', bridge_drain_until = now() + interval '1 day'
       WHERE owner_user_id = $1 AND key = 'plain'`,
      [fresh.userId],
    );
    await harness.pool.query(
      `UPDATE tier SET interactive_mode = 'refuse' WHERE owner_user_id = $1 AND key = 'plain'`,
      [fresh.userId],
    );
  });

  it('the origin CHECK and the api-has-no-bridge-state CHECK reject every violating write', async () => {
    const fresh = await harness.createTestPrincipal('bridge-job-checks');
    // A job that omits every new column is an `api` job with no bridge state.
    await insertJob(fresh.userId, { origin: undefined });
    const row = await harness.pool.query(
      `SELECT origin, bridge_key, bridge_echo_unverified FROM batch_job WHERE owner_user_id = $1`,
      [fresh.userId],
    );
    expect(row.rows).toEqual([{ origin: 'api', bridge_key: null, bridge_echo_unverified: false }]);

    await rejects(insertJob(fresh.userId, { origin: 'bridg' }), 'batch_job_origin_valid');
    await expect(insertJob(fresh.userId, { origin: null })).rejects.toMatchObject({
      code: '23502',
    });
    // Each bridge column on an `api` row, one at a time.
    const state: Array<[string, unknown]> = [
      ['bridge_key', hex(2)],
      ['bridge_slot', 0],
      ['requested_max_tokens', 1024],
      ['bridge_delivered_at', new Date()],
      ['bridge_closed_at', new Date()],
      ['bridge_echo_unverified', true],
    ];
    for (const [column, value] of state) {
      await rejects(
        insertJob(fresh.userId, { origin: 'api', [column]: value }),
        'batch_job_api_has_no_bridge_state',
      );
    }
    // An update that gives a live `api` job bridge state is refused the same way.
    const id = crypto.randomUUID();
    await insertJob(fresh.userId, { id, origin: 'api' });
    await rejects(
      harness.pool.query(`UPDATE batch_job SET bridge_key = $2 WHERE id = $1`, [id, hex(3)]),
      'batch_job_api_has_no_bridge_state',
    );
    await rejects(
      harness.pool.query(`UPDATE batch_job SET bridge_echo_unverified = true WHERE id = $1`, [id]),
      'batch_job_api_has_no_bridge_state',
    );
    // A bridge row carries all of it, and nothing about its digest is constrained in shape
    // (the inserter validates; a CHECK would print the failing row to the server log).
    await insertJob(fresh.userId, {
      origin: 'bridge',
      bridge_key: hex(4),
      bridge_slot: 3,
      requested_max_tokens: 4096,
      bridge_echo_unverified: true,
    });
    await insertJob(fresh.userId, {
      origin: 'bridge',
      bridge_key: 'not-a-digest',
      bridge_slot: 40,
    });
  });

  it('one open claim per slot: a duplicate claim writes one row and raises nothing', async () => {
    const a = await harness.createTestPrincipal('bridge-claim-a');
    const b = await harness.createTestPrincipal('bridge-claim-b');
    // Two claims for the same owner, agent, key and slot: the first writes, the second
    // is a silent no-op that returns no row.
    expect(await claim(a.userId)).toHaveLength(1);
    expect(await claim(a.userId)).toHaveLength(0);
    expect(await claim(a.userId)).toHaveLength(0);
    expect(await openClaimRows(a.userId)).toBe(1);

    // Each of these differs in one respect and never conflicts.
    expect(await claim(a.userId, { bridge_slot: 1 })).toHaveLength(1); // another slot
    expect(await claim(a.userId, { agent_id: 'agent-2' })).toHaveLength(1); // another agent
    expect(await claim(a.userId, { bridge_key: hex(9) })).toHaveLength(1); // another key
    expect(await claim(b.userId)).toHaveLength(1); // another owner
    expect(await openClaimRows(a.userId)).toBe(4);
    expect(await openClaimRows(b.userId)).toBe(1);

    // A closed claim and a terminal row sit outside the predicate: the same key and slot
    // can be claimed beside any number of them.
    const c = await harness.createTestPrincipal('bridge-claim-c');
    await insertJob(c.userId, { bridge_key: hex(1), bridge_slot: 0, bridge_closed_at: new Date() });
    await insertJob(c.userId, {
      bridge_key: hex(1),
      bridge_slot: 0,
      status: 'completed',
      terminal_at: new Date(),
    });
    await insertJob(c.userId, {
      bridge_key: hex(1),
      bridge_slot: 0,
      status: 'failed',
      terminal_at: new Date(),
      bridge_closed_at: new Date(),
    });
    expect(await claim(c.userId)).toHaveLength(1);
    expect(await claim(c.userId)).toHaveLength(0); // and now the open one holds it again
    // Every non-terminal status holds the claim.
    for (const [i, status] of BATCH_JOB_NON_TERMINAL_STATUSES.entries()) {
      const d = await harness.createTestPrincipal(`bridge-claim-status-${status}`);
      expect(await claim(d.userId, { status, bridge_key: hex(100 + i) })).toHaveLength(1);
      expect(await claim(d.userId, { bridge_key: hex(100 + i) })).toHaveLength(0);
    }
    // A row with no key never conflicts, however many there are.
    const e = await harness.createTestPrincipal('bridge-claim-null-key');
    for (let i = 0; i < 3; i++) {
      await insertJob(e.userId, { origin: 'bridge', bridge_key: null, bridge_slot: 0 });
    }
    expect(await openClaimRows(e.userId)).toBe(3);

    // Concurrent claims for one slot: exactly one wins, none raises.
    const f = await harness.createTestPrincipal('bridge-claim-race');
    const raced = await Promise.all(
      Array.from({ length: 6 }, () => claim(f.userId, { bridge_key: hex(7) })),
    );
    expect(raced.filter((ids) => ids.length === 1)).toHaveLength(1);
    expect(await openClaimRows(f.userId)).toBe(1);
  });

  it('erasing a digest keeps the row and every other column, and frees the claim', async () => {
    const fresh = await harness.createTestPrincipal('bridge-erasure');
    const [id] = await claim(fresh.userId, { requested_max_tokens: 512 });
    expect(id).toBeDefined();
    expect(await claim(fresh.userId)).toHaveLength(0); // held
    const before = (await harness.pool.query(`SELECT * FROM batch_job WHERE id = $1`, [id]))
      .rows[0] as Record<string, unknown>;

    await harness.pool.query(`UPDATE batch_job SET bridge_key = NULL WHERE id = $1`, [id]);

    const after = (await harness.pool.query(`SELECT * FROM batch_job WHERE id = $1`, [id]))
      .rows[0] as Record<string, unknown>;
    expect(after).toEqual({ ...before, bridge_key: null });
    expect(after).toMatchObject({ origin: 'bridge', bridge_slot: 0, requested_max_tokens: 512 });
    // The row left the claim, lookup and erasure indexes, so the same key and slot claims anew.
    expect(await claim(fresh.userId)).toHaveLength(1);
    expect(await openClaimRows(fresh.userId)).toBe(2);
    const indexed = await harness.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM batch_job WHERE owner_user_id = $1 AND bridge_key IS NOT NULL`,
      [fresh.userId],
    );
    expect(indexed.rows[0]!.n).toBe(1);
  });
});

describe('bridge cache policy columns (add-bridge-cache-policy): checks in the database', () => {
  /** Raw SQL throughout: the CHECKs are under test, so nothing above the database may
   * pre-empt them. */
  const rejects = async (p: Promise<unknown>, constraint: string): Promise<void> => {
    const err: unknown = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: '23514', constraint });
  };
  const insert = (table: 'tier' | 'batch_job', row: Record<string, unknown>): Promise<unknown> => {
    const cols = Object.keys(row);
    return harness.pool.query(
      `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols
        .map((_, i) => `$${String(i + 1)}`)
        .join(', ')})`,
      cols.map((c) => row[c]),
    );
  };
  const update = (
    table: 'tier' | 'batch_job',
    id: string,
    over: Record<string, unknown>,
  ): Promise<unknown> => {
    const cols = Object.keys(over);
    return harness.pool.query(
      `UPDATE ${table} SET ${cols.map((c, i) => `"${c}" = $${String(i + 2)}`).join(', ')}
       WHERE id = $1`,
      [id, ...cols.map((c) => over[c])],
    );
  };
  const tierRow = (
    owner_user_id: string,
    key: string,
    over: Record<string, unknown> = {},
  ): Record<string, unknown> => ({ id: crypto.randomUUID(), owner_user_id, key, ...over });
  const jobRow = (
    owner_user_id: string,
    over: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: crypto.randomUUID(),
    owner_user_id,
    agent_id: 'agent-1',
    provider_id: 'prov-1',
    model_id: 'model-1',
    endpoint: '/v1/messages',
    protocol: 'anthropic_compatible',
    status: 'submitting',
    item_count: 1,
    estimated_input_tokens: 100,
    price_mode: 'batch',
    completion_window_ms: 86_400_000,
    origin: 'bridge',
    ...over,
  });

  it('a tier holds keep or 1h, never NULL, and the default tier never 1h', async () => {
    const fresh = await harness.createTestPrincipal('cache-tier-checks');
    const plain = tierRow(fresh.userId, 'plain');
    const fallback = tierRow(fresh.userId, 'default');
    await insert('tier', plain);
    await insert('tier', fallback);
    await insert('tier', tierRow(fresh.userId, 'overnight', { bridge_cache_ttl: '1h' }));
    const stored = await harness.pool.query<{ key: string; bridge_cache_ttl: string }>(
      `SELECT key, bridge_cache_ttl FROM tier WHERE owner_user_id = $1 ORDER BY key`,
      [fresh.userId],
    );
    expect(Object.fromEntries(stored.rows.map((r) => [r.key, r.bridge_cache_ttl]))).toEqual({
      default: 'keep',
      overnight: '1h',
      plain: 'keep',
    });

    for (const bad of ['5m', '24h', '']) {
      await rejects(
        insert('tier', tierRow(fresh.userId, `bad-${bad}`, { bridge_cache_ttl: bad })),
        'tier_bridge_cache_ttl_valid',
      );
      await rejects(
        update('tier', plain['id'] as string, { bridge_cache_ttl: bad }),
        'tier_bridge_cache_ttl_valid',
      );
    }
    // NULL is refused by NOT NULL, not by the CHECK (a CHECK passes NULL).
    await expect(
      insert('tier', tierRow(fresh.userId, 'null-ttl', { bridge_cache_ttl: null })),
    ).rejects.toMatchObject({ code: '23502' });
    await expect(
      update('tier', plain['id'] as string, { bridge_cache_ttl: null }),
    ).rejects.toMatchObject({ code: '23502' });

    // `1h` on the key `default`, by insert and by update.
    const other = await harness.createTestPrincipal('cache-tier-checks-2');
    await rejects(
      insert('tier', tierRow(other.userId, 'default', { bridge_cache_ttl: '1h' })),
      'tier_default_never_cache_ttl',
    );
    await rejects(
      update('tier', fallback['id'] as string, { bridge_cache_ttl: '1h' }),
      'tier_default_never_cache_ttl',
    );
    // A non-default tier moves both ways.
    await update('tier', plain['id'] as string, { bridge_cache_ttl: '1h' });
    await update('tier', plain['id'] as string, { bridge_cache_ttl: 'keep' });
  });

  it('a job holds 5m, 1h or NULL, and an api job holds NULL only', async () => {
    const fresh = await harness.createTestPrincipal('cache-job-checks');
    for (const cache_ttl of ['5m', '1h', null]) {
      await insert('batch_job', jobRow(fresh.userId, { cache_ttl }));
    }
    const api = jobRow(fresh.userId, { origin: 'api' });
    const bridged = jobRow(fresh.userId);
    await insert('batch_job', api);
    await insert('batch_job', bridged);

    for (const bad of ['keep', '24h', '']) {
      await rejects(
        insert('batch_job', jobRow(fresh.userId, { cache_ttl: bad })),
        'batch_job_cache_ttl_valid',
      );
      await rejects(
        update('batch_job', bridged['id'] as string, { cache_ttl: bad }),
        'batch_job_cache_ttl_valid',
      );
    }
    for (const cache_ttl of ['5m', '1h']) {
      await rejects(
        insert('batch_job', jobRow(fresh.userId, { origin: 'api', cache_ttl })),
        'batch_job_api_has_no_cache_ttl',
      );
      await rejects(
        update('batch_job', api['id'] as string, { cache_ttl }),
        'batch_job_api_has_no_cache_ttl',
      );
    }
  });

  it('a computed 1-hour rate is stored only with its label, its page and its value', async () => {
    const fresh = await harness.createTestPrincipal('cache-basis-checks');
    const URL_ = 'https://platform.claude.com/docs/en/about-claude/pricing';
    const labelled = {
      cache_write_1h_price_snapshot: 2,
      cache_write_1h_basis: 'documented_rule',
      cache_write_1h_basis_url: URL_,
    };
    const invalid: Record<string, unknown>[] = [
      // A basis outside the vocabulary.
      { ...labelled, cache_write_1h_basis: 'derived' },
      // A basis without a URL.
      { ...labelled, cache_write_1h_basis_url: null },
      // A URL without a basis, with and without a rate beside it.
      { ...labelled, cache_write_1h_basis: null },
      { ...labelled, cache_write_1h_basis: null, cache_write_1h_price_snapshot: null },
      // A basis with no 1-hour rate.
      { ...labelled, cache_write_1h_price_snapshot: null },
    ];
    for (const origin of ['api', 'bridge']) {
      // Accepted: labelled, sourced (a rate with no label) and absent.
      await insert('batch_job', jobRow(fresh.userId, { origin, ...labelled }));
      await insert('batch_job', jobRow(fresh.userId, { origin, cache_write_1h_price_snapshot: 3 }));
      const plain = jobRow(fresh.userId, { origin });
      await insert('batch_job', plain);
      for (const over of invalid) {
        await rejects(
          insert('batch_job', jobRow(fresh.userId, { origin, ...over })),
          'batch_job_cache_write_1h_basis_valid',
        );
        await rejects(
          update('batch_job', plain['id'] as string, over),
          'batch_job_cache_write_1h_basis_valid',
        );
      }
    }
  });
});

describe('batch job accessor semantics (add-batch-inference, task 2.3)', () => {
  const values = (over: Partial<BatchJobInsertInput> = {}): BatchJobInsertInput => ({
    id: `job-${crypto.randomUUID()}`,
    agentId: 'agent-1',
    providerId: 'prov-1',
    modelId: 'model-1',
    tierAssigned: null,
    endpoint: '/v1/chat/completions',
    protocol: 'openai_compatible',
    providerKind: 'api_key',
    itemCount: 4,
    estimatedInputTokens: 400,
    priceMode: 'batch',
    inputPriceSnapshot: 1.25,
    outputPriceSnapshot: 5,
    cacheReadPriceSnapshot: null,
    cacheWritePriceSnapshot: null,
    cacheWrite1hPriceSnapshot: null,
    cacheWrite1hBasis: null,
    cacheWrite1hBasisUrl: null,
    priceVersionId: 'v1',
    priceSource: 'bundled',
    syncInputPriceSnapshot: null,
    syncOutputPriceSnapshot: null,
    syncCacheReadPriceSnapshot: null,
    syncCacheWritePriceSnapshot: null,
    syncCacheWrite1hPriceSnapshot: null,
    syncPriceSource: null,
    reservedCeilingMicros: 25_000,
    completionWindowMs: 86_400_000,
    ...over,
  });

  it('insert forces the D6 starting state; settle is accepted only from finalizing/cancelling and exactly once', async () => {
    const fresh = await harness.createTestPrincipal('batch-accessor');
    const jobs = harness.port.batchJobs;
    const row = await jobs.insert(fresh.principal, values());
    expect(row).toMatchObject({
      status: 'submitting',
      upstreamBatchId: null,
      completedCount: 0,
      failedCount: 0,
      cancelRequested: false,
      settledCostMicros: null,
      terminalAt: null,
      errorKind: null,
      reservedCeilingMicros: 25_000,
    });
    // A patch cannot reach a fixed-at-submission column, even through a cast.
    const smuggled = await jobs.update(fresh.principal, row.id, {
      reservedCeilingMicros: 0,
      inputPriceSnapshot: 0,
      ownerUserId: 'someone-else',
      lastPolledAt: new Date(),
    } as unknown as Parameters<typeof jobs.update>[2]);
    expect(smuggled?.reservedCeilingMicros).toBe(25_000);
    expect(smuggled?.inputPriceSnapshot).toBe(1.25);
    expect(smuggled?.ownerUserId).toBe(fresh.userId);
    expect(smuggled?.lastPolledAt).not.toBeNull();

    const settlement = {
      status: 'completed' as const,
      completedCount: 3,
      failedCount: 1,
      settledCostMicros: 12_345,
      syncEquivalentMicros: null,
      terminalAt: new Date(),
    };
    // Not from `submitting`/`in_progress`…
    expect(await jobs.settle(fresh.principal, row.id, settlement)).toBeNull();
    await jobs.update(fresh.principal, row.id, { status: 'in_progress', upstreamBatchId: 'up' });
    expect(await jobs.settle(fresh.principal, row.id, settlement)).toBeNull();
    // …only from `finalizing` (or `cancelling`), and then never again.
    await jobs.update(fresh.principal, row.id, { status: 'finalizing' });
    const settled = await jobs.settle(fresh.principal, row.id, settlement);
    expect(settled).toMatchObject({
      status: 'completed',
      completedCount: 3,
      failedCount: 1,
      settledCostMicros: 12_345,
    });
    expect(settled?.terminalAt).not.toBeNull();
    expect(await jobs.settle(fresh.principal, row.id, settlement)).toBeNull();
    expect((await jobs.listActive(fresh.principal)).map((j) => j.id)).not.toContain(row.id);
  });

  it('lists active first, then terminal newest-first, and the keyset cursor walks every job exactly once', async () => {
    const fresh = await harness.createTestPrincipal('batch-listing');
    const jobs = harness.port.batchJobs;
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const row = await jobs.insert(
        fresh.principal,
        values({ agentId: i % 2 === 0 ? 'even' : 'odd' }),
      );
      ids.push(row.id);
    }
    // Make jobs 1, 3, 5 terminal (the rest stay active).
    for (const i of [1, 3, 5]) {
      await jobs.update(fresh.principal, ids[i]!, { status: 'finalizing' });
      await jobs.settle(fresh.principal, ids[i]!, {
        status: 'completed',
        completedCount: 4,
        failedCount: 0,
        settledCostMicros: 1,
        syncEquivalentMicros: null,
        terminalAt: new Date(),
      });
    }
    const walked: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await jobs.list(fresh.principal, {
        limit: 2,
        ...(cursor !== null ? { cursor: decodeCursor(cursor) } : {}),
      });
      walked.push(...page.rows.map((r) => r.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(4);
    expect(walked).toHaveLength(7);
    expect(new Set(walked).size).toBe(7);
    // Active (0,2,4,6) before terminal (1,3,5); newest-submitted first within each band.
    expect(walked.slice(0, 4)).toEqual([ids[6], ids[4], ids[2], ids[0]]);
    expect(walked.slice(4)).toEqual([ids[5], ids[3], ids[1]]);
    // The agent filter narrows both the listing and the live set.
    const odd = await jobs.list(fresh.principal, { limit: 50, agentId: 'odd' });
    expect(odd.rows.map((r) => r.id).sort()).toEqual([ids[1], ids[3], ids[5]].sort());
    expect(
      (await jobs.listActive(fresh.principal, { agentId: 'even' })).map((r) => r.id).sort(),
    ).toEqual([ids[0], ids[2], ids[4], ids[6]].sort());
  });

  it('the reconciler’s pending read sums only live ceilings in the period, per owner and agent', async () => {
    const fresh = await harness.createTestPrincipal('batch-pending');
    const other = await harness.createTestPrincipal('batch-pending-other');
    const jobs = harness.port.batchJobs;
    await jobs.insert(fresh.principal, values({ agentId: 'a', reservedCeilingMicros: 100 }));
    await jobs.insert(fresh.principal, values({ agentId: 'b', reservedCeilingMicros: 20 }));
    await jobs.insert(fresh.principal, values({ agentId: 'a', reservedCeilingMicros: null })); // unbounded: 0
    const done = await jobs.insert(
      fresh.principal,
      values({ agentId: 'a', reservedCeilingMicros: 1_000 }),
    );
    await jobs.update(fresh.principal, done.id, { status: 'finalizing' });
    await jobs.settle(fresh.principal, done.id, {
      status: 'completed',
      completedCount: 4,
      failedCount: 0,
      settledCostMicros: 5,
      syncEquivalentMicros: null,
      terminalAt: new Date(),
    });
    await jobs.insert(other.principal, values({ agentId: 'a', reservedCeilingMicros: 7_777 }));
    const start = new Date(Date.now() - 60_000);
    const end = new Date(Date.now() + 60_000);
    const pending = harness.maintenance.reservations;
    expect(await pending.pendingMicrosFor(fresh.userId, null, start, end)).toBe(120);
    expect(await pending.pendingMicrosFor(fresh.userId, 'a', start, end)).toBe(100);
    expect(await pending.pendingMicrosFor(fresh.userId, 'b', start, end)).toBe(20);
    expect(
      await pending.pendingMicrosFor(fresh.userId, null, end, new Date(end.getTime() + 1)),
    ).toBe(0);
  });
});

describe('requestLogs.insertManyReturning (add-batch-inference D9)', () => {
  it('reports exactly the ids that landed — a conflict replay reports zero new rows', async () => {
    const fresh = await harness.createTestPrincipal('log-returning');
    const a = logRow({ batchId: 'job-x', priceMode: 'batch' });
    const b = logRow({ batchId: 'job-x', priceMode: 'batch' });
    const first = await harness.port.requestLogs.insertManyReturning(fresh.principal, [a, b]);
    expect(first.insertedIds.sort()).toEqual([a.id, b.id].sort());
    // A crashed-and-rerun settlement chunk: nothing new, nothing doubled.
    const replay = await harness.port.requestLogs.insertManyReturning(fresh.principal, [a, b]);
    expect(replay.insertedIds).toEqual([]);
    // A partial overlap lands only the new row.
    const c = logRow({ batchId: 'job-x', priceMode: 'batch' });
    const partial = await harness.port.requestLogs.insertManyReturning(fresh.principal, [b, c]);
    expect(partial.insertedIds).toEqual([c.id]);
    expect(await harness.port.requestLogs.list(fresh.principal)).toHaveLength(3);
  });
});

describe('routingEntries.replaceForTier (#9 atomic chain replace)', () => {
  it('replaces atomically at positions 0..N-1 and is idempotent', async () => {
    const tier = await harness.port.tiers.insert(owner.principal, {
      key: `rep-${Math.random().toString(36).slice(2, 8)}`,
    });
    const models = await makeModels(3);
    const ids = models.map((m) => m.id);
    const res = await harness.port.routingEntries.replaceForTier(owner.principal, tier.id, ids);
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') throw new Error('unreachable');
    expect(res.entries.map((e) => e.position)).toEqual([0, 1, 2]);
    expect(res.entries.map((e) => e.modelId)).toEqual(ids);

    // Replacing with a reordered subset overwrites the whole chain.
    const res2 = await harness.port.routingEntries.replaceForTier(owner.principal, tier.id, [
      ids[1]!,
      ids[0]!,
    ]);
    if (res2.status !== 'ok') throw new Error('expected ok');
    expect(res2.entries.map((e) => e.modelId)).toEqual([ids[1], ids[0]]);
    const stored = await harness.port.routingEntries.listForTier(owner.principal, tier.id);
    expect(stored.length).toBe(2);
  });

  it('rejects an unowned/nonexistent model as a unit — no partial write', async () => {
    const tier = await harness.port.tiers.insert(owner.principal, {
      key: `unit-${Math.random().toString(36).slice(2, 8)}`,
    });
    const models = await makeModels(2);
    const ids = models.map((m) => m.id);
    await harness.port.routingEntries.replaceForTier(owner.principal, tier.id, ids);

    const bad = await harness.port.routingEntries.replaceForTier(owner.principal, tier.id, [
      ids[0]!,
      'no-such-model',
    ]);
    expect(bad.status).toBe('unknown_models');
    if (bad.status === 'unknown_models') expect(bad.modelIds).toEqual(['no-such-model']);
    // The prior chain is untouched.
    const stored = await harness.port.routingEntries.listForTier(owner.principal, tier.id);
    expect(stored.map((e) => e.modelId).sort()).toEqual([...ids].sort());
  });

  it('returns tier_not_found for another tenant’s tier', async () => {
    const other = await harness.createTestPrincipal('replace-other');
    const otherTier = await harness.port.tiers.insert(other.principal, { key: 'default' });
    const [mine] = await makeModels(1);
    const res = await harness.port.routingEntries.replaceForTier(owner.principal, otherTier.id, [
      mine!.id,
    ]);
    expect(res.status).toBe('tier_not_found');
  });

  it('serializes two concurrent replacements of the same tier (no position collision)', async () => {
    const tier = await harness.port.tiers.insert(owner.principal, {
      key: `conc-${Math.random().toString(36).slice(2, 8)}`,
    });
    const models = await makeModels(5);
    const ids = models.map((m) => m.id);
    const chainA = [ids[0]!, ids[1]!, ids[2]!];
    const chainB = [ids[3]!, ids[4]!];
    const [ra, rb] = await Promise.all([
      harness.port.routingEntries.replaceForTier(owner.principal, tier.id, chainA),
      harness.port.routingEntries.replaceForTier(owner.principal, tier.id, chainB),
    ]);
    // The FOR UPDATE tier lock serializes them: both succeed, neither hits the
    // non-deferrable UNIQUE(tier_id, position).
    expect(ra.status).toBe('ok');
    expect(rb.status).toBe('ok');
    const stored = await harness.port.routingEntries.listForTier(owner.principal, tier.id);
    const modelIds = stored.map((e) => e.modelId);
    // Exactly one chain won — a clean, contiguous result.
    expect([chainA.length, chainB.length]).toContain(modelIds.length);
    expect(stored.map((e) => e.position).sort()).toEqual(
      Array.from({ length: modelIds.length }, (_, i) => i),
    );
  });
});
