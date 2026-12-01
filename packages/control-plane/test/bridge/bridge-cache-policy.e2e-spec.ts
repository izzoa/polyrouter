// add-bridge-cache-policy task 9.4 (design D1-D4, D7, D10, D11), over HTTP against the real
// batch surface, bridge and poller: what a one-hour tier submits, records, reserves and counts,
// that no decision of the policy touches a request's claim identity, and that the 1-hour rate
// and its provenance are fixed at submission and never recomputed. Every item is read as the
// stub provider received it. Only the Anthropic intake carries `cache_control`, so requests with
// markers are `/v1/messages` ones.
import { DOCUMENTED_1H_WRITE_RULE } from '@polyrouter/shared';
import {
  DOCUMENTED_1H_WRITE_RULE as SERVER_RULE,
  type BatchJobRow,
} from '@polyrouter/shared/server';
import type { BatchItemOutcome } from '@polyrouter/data-plane';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BatchService } from '../../src/batch/batch.service';
import * as cacheStep from '../../src/batch/bridge-cache-step';
import { bridgedCustomId } from '../../src/batch/bridged-outcome';
import { BudgetService } from '../../src/budgets/budget-service';
import { BRIDGE_MAP } from '../../src/proxy/proxy-errors';
import { completeStubBatch, type StubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import { idOf, untilTerminal } from './delivery-support';
import {
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  jobOf,
  jobsOf,
  post,
  rawCall,
  settle,
  stubOf,
  supplyAnthropicRow,
  wire,
  type AnthropicRow,
  type BridgedTier,
  type Protocol,
  type ProviderShape,
  type RawCall,
} from './support';
import { attemptNo, failItem, quickWaiters, succeed } from './walk-support';

const MARK = { type: 'ephemeral' } as const;
const FIVE = { type: 'ephemeral', ttl: '5m' } as const;
const HOUR = { type: 'ephemeral', ttl: '1h' } as const;

/** Names every model of this run, so its catalog rows (shared by every run) are its own. */
const RUN = Math.random().toString(36).slice(2, 8);
/** Batch input 1, output 5, and no 1-hour figure: the documented rule gives 2. */
const RATE: AnthropicRow = { batchInput: 1, batchOutput: 5 };

const text = (t: string, cache_control?: object) => ({
  type: 'text',
  text: t,
  ...(cache_control !== undefined ? { cache_control } : {}),
});

/** One user turn. */
const turn = (
  model: string,
  content: readonly object[],
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  model,
  max_tokens: 64,
  messages: [{ role: 'user', content }],
  ...over,
});

/** A marker on a tool, a system block, a user block and the request level. */
const allMarked = (
  model: string,
  tag: string,
  marker: object,
  over: { tool?: object; system?: object; user?: object; top?: object } = {},
): Record<string, unknown> => ({
  model,
  max_tokens: 64,
  tools: [
    {
      name: 'look',
      description: 'Looks',
      input_schema: { type: 'object', properties: {} },
      cache_control: over.tool ?? marker,
    },
  ],
  system: [text(`system ${tag}`, over.system ?? marker)],
  messages: [{ role: 'user', content: [text(`user ${tag}`, over.user ?? marker)] }],
  cache_control: over.top ?? marker,
});

const five = (tag: string) => [0, 1, 2, 3, 4].map((i) => text(`${tag} ${String(i)}`, MARK));

/** Every `cache_control` value in a wire document, in document order. */
function markersOf(value: unknown): unknown[] {
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === 'cache_control' ? [child] : markersOf(child),
  );
}

/** The same document with every marker saying one hour: nothing added, removed or moved. */
function withHour(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withHour);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      key === 'cache_control' ? { ...(child as object), ttl: '1h' } : withHour(child),
    ]),
  );
}

interface LogRow {
  cost: number | null;
  cache_write_1h_tokens: number | null;
  cache_write_1h_price_snapshot: number | null;
  cache_write_1h_basis: string | null;
  cache_write_1h_basis_url: string | null;
}

describe('the bridge cache policy over HTTP (add-bridge-cache-policy task 9.4)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    quickWaiters(h);
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    // Earlier cases' jobs are ended, so a sweep here advances only this case's own.
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0,
         terminal_at = now(), bridge_hop_due_at = NULL,
         bridge_closed_at = CASE WHEN origin = 'bridge' THEN COALESCE(bridge_closed_at, now()) END
       WHERE owner_user_id = ANY($1)
         AND status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')`,
      [userIds],
    );
  });

  afterEach(() => {
    for (const call of open.splice(0)) call.abort();
    jest.restoreAllMocks();
  });

  /** A bridge-ready tenant with one reserved entry on a tier set to `ttl` (1h by default). */
  async function setup(
    label: string,
    opts: {
      ttl?: 'keep' | '1h';
      /** The model's catalog row; null leaves it priced by its listed twin. */
      row?: AnthropicRow | null;
      model?: string;
      shape?: ProviderShape;
    } = {},
  ): Promise<{ t: Tenant; tier: BridgedTier }> {
    const t = await bridgeTenant(h, userIds, `cp-${label}`);
    const row = opts.row === undefined ? RATE : opts.row;
    const tier = await addTier(h, t, {
      tier: `cp-${label}`,
      shape: opts.shape ?? 'ant',
      model: opts.model ?? `cp-${RUN}-${label}`,
      cacheTtl: opts.ttl ?? '1h',
      ...(row !== null ? { anthropicRow: row } : {}),
    });
    return { t, tier };
  }

  async function setTtl(t: Tenant, key: string, bridgeCacheTtl: 'keep' | '1h'): Promise<void> {
    const row = (await h.port.tiers.list(t.principal)).find((x) => x.key === key)!;
    await h.port.tiers.update(t.principal, row.id, { bridgeCacheTtl });
  }

  /** One new bridged turn: its job once created, and the item the stub received. */
  async function submit(
    t: Tenant,
    body: Record<string, unknown>,
    protocol: Protocol = 'anthropic',
  ): Promise<{ id: string; job: BatchJobRow; item: Record<string, unknown> }> {
    const before = (await jobsOf(h, t)).length;
    const res = await post(server, t, protocol, body, { ...SUBMISSION_HOLD });
    expect(res.status).toBe(429);
    const id = idOf(res)!;
    expect(await jobsOf(h, t)).toHaveLength(before + 1);
    return { id, job: await jobOf(h, t, id), item: (await stubOf(h, t, id)).requests[0]!.body };
  }

  /** The body the synchronous path sends the provider for this request: the same request,
   * addressed to the model itself and answered at once. */
  async function synchronous(
    t: Tenant,
    model: string,
    body: Record<string, unknown>,
    protocol: Protocol = 'anthropic',
  ): Promise<Record<string, unknown>> {
    const before = h.stub.requests.length;
    const res = await post(server, t, protocol, { ...body, model });
    expect(res.status).toBe(200);
    const sent = h.stub.requests.slice(before).find((r) => r.body !== undefined);
    return sent!.body as Record<string, unknown>;
  }

  const policyCounts = async (): Promise<Map<string, number>> =>
    new Map(
      (await h.metrics.metricsText()).split('\n').flatMap((line) => {
        const found = /^polyrouter_bridge_cache_policy_total\{outcome="(\w+)"\} (\d+)$/.exec(line);
        return found === null ? [] : [[found[1]!, Number(found[2])] as const];
      }),
    );

  /** The policy outcomes counted while `run` ran. */
  async function counted<T>(
    run: () => Promise<T>,
  ): Promise<{ value: T; outcomes: Record<string, number> }> {
    const before = await policyCounts();
    const value = await run();
    const outcomes = Object.fromEntries(
      [...(await policyCounts())]
        .map(([name, n]) => [name, n - (before.get(name) ?? 0)] as const)
        .filter(([, delta]) => delta !== 0),
    );
    return { value, outcomes };
  }

  const rowsOf = async (jobId: string): Promise<LogRow[]> =>
    (await h.pool.query<LogRow>('SELECT * FROM request_log WHERE batch_id = $1', [jobId])).rows;

  const ONE_HOUR_USAGE = {
    input_tokens: 5,
    output_tokens: 3,
    cache_creation_input_tokens: 2_000,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 2_000 },
  };

  /** Completes the job's upstream with 2,000 one-hour write tokens and sweeps it terminal. */
  async function settleOneHour(t: Tenant, id: string): Promise<BatchJobRow> {
    const upstream: StubBatch = await stubOf(h, t, id);
    completeStubBatch(upstream);
    for (const result of upstream.results!) result.response!.body['usage'] = ONE_HOUR_USAGE;
    return untilTerminal(h, t, id);
  }

  /** `POST /v1/batches` for these Anthropic items; the job's row. */
  async function apiBatch(
    t: Tenant,
    model: string,
    bodies: readonly Record<string, unknown>[],
  ): Promise<BatchJobRow> {
    const res = await request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${t.key}`)
      .set('content-type', 'application/json')
      .send(
        JSON.stringify({
          endpoint: '/v1/messages',
          model,
          requests: bodies.map(({ model: _model, ...body }, i) => ({
            custom_id: `item-${String(i)}`,
            body,
          })),
        }),
      );
    expect(res.status).toBe(202);
    return jobOf(h, t, String(res.body.id));
  }

  // (1) "Plain default markers become one-hour markers in place"; "A bridged item's cache
  // markers are the one declared divergence".
  it('upgrades plain markers on a tool, a system block, a user block and the request level, and nothing else', async () => {
    const { t, tier } = await setup('plain');
    const body = allMarked(tier.tier, 'plain', MARK);
    const sync = await synchronous(t, tier.model, body);
    expect(markersOf(sync)).toEqual([MARK, MARK, MARK, MARK]);

    const { value: sent, outcomes } = await counted(() => submit(t, body));
    expect(markersOf(sent.item)).toEqual([HOUR, HOUR, HOUR, HOUR]);
    expect(sent.item).toEqual(withHour(sync));
    expect(outcomes).toEqual({ applied: 1 });
    expect(sent.job.cacheTtl).toBe('1h');
  });

  // (2) "A tier set to keep applies no rewrite".
  it('sends the synchronous serialization byte for byte on a keep tier, and counts nothing', async () => {
    const { t, tier } = await setup('keep', { ttl: 'keep' });
    const body = allMarked(tier.tier, 'keep', MARK);
    const sync = await synchronous(t, tier.model, body);
    const { value: sent, outcomes } = await counted(() => submit(t, body));
    expect(JSON.stringify(sent.item)).toBe(JSON.stringify(sync));
    expect(sent.job.cacheTtl).toBe('5m');
    expect(outcomes).toEqual({});

    // "A client-sent and a policy-made one-hour marker record the same value": the client's
    // own, on a keep tier.
    const own = await counted(() => submit(t, turn(tier.tier, [text('own hour', HOUR)])));
    expect(markersOf(own.value.item)).toEqual([HOUR]);
    expect(own.value.job.cacheTtl).toBe('1h');
    expect(own.outcomes).toEqual({});
  });

  // (3) and (4) "Markers that already say one hour stay"; "A mix of default and one-hour
  // markers is upgraded as a whole".
  it('leaves all one-hour markers byte for byte, and upgrades a mix as a whole', async () => {
    const { t, tier } = await setup('hours');
    const all = allMarked(tier.tier, 'all', HOUR);
    const sync = await synchronous(t, tier.model, all);
    const same = await counted(() => submit(t, all));
    expect(JSON.stringify(same.value.item)).toBe(JSON.stringify(sync));
    expect(same.outcomes).toEqual({ unchanged: 1 });
    expect(same.value.job.cacheTtl).toBe('1h');

    // One hour first, as the provider's order rule requires of the client's own layout.
    const mixed = allMarked(tier.tier, 'mixed', MARK, { tool: HOUR, system: HOUR });
    const upgraded = await counted(() => submit(t, mixed));
    expect(markersOf(upgraded.value.item)).toEqual([HOUR, HOUR, HOUR, HOUR]);
    expect(upgraded.outcomes).toEqual({ applied: 1 });
    expect(upgraded.value.job.cacheTtl).toBe('1h');
  });

  // (5) "An explicit five-minute marker anywhere leaves the whole request as sent"; "A marker
  // polyrouter cannot read leaves the whole request as sent".
  it.each([
    ['an explicit five-minute marker', FIVE],
    ['a marker polyrouter cannot read', { type: 'ephemeral', ttl: '2h' }],
  ])('leaves the whole request as sent beside %s', async (label, odd) => {
    const { t, tier } = await setup(`odd-${String(label.length)}`);
    const body = allMarked(tier.tier, label, MARK, { system: odd });
    const sync = await synchronous(t, tier.model, body);
    const { value: sent, outcomes } = await counted(() => submit(t, body));
    expect(JSON.stringify(sent.item)).toBe(JSON.stringify(sync));
    expect(outcomes).toEqual({ unchanged: 1 });
    expect(sent.job.cacheTtl).toBe('5m');
  });

  // (6) "A request with no marker is never given one".
  it('adds no marker to a request that has none, from either protocol', async () => {
    const { t, tier } = await setup('bare');
    for (const [protocol, body] of [
      ['anthropic', turn(tier.tier, [text('bare')])],
      ['openai', wire('openai', tier.tier, { messages: [{ role: 'user', content: 'bare' }] })],
    ] as const) {
      const sync = await synchronous(t, tier.model, body, protocol);
      const { value: sent, outcomes } = await counted(() => submit(t, body, protocol));
      expect(markersOf(sent.item)).toEqual([]);
      expect(JSON.stringify(sent.item)).toBe(JSON.stringify(sync));
      expect(outcomes).toEqual({ no_markers: 1 });
      expect(sent.job.cacheTtl).toBeNull();
    }
  });

  // (7) "The request-level marker follows the same rule".
  it('upgrades a request-level marker alone, and leaves an explicit five-minute one', async () => {
    const { t, tier } = await setup('top');
    const up = await counted(() =>
      submit(t, turn(tier.tier, [text('top')], { cache_control: MARK })),
    );
    expect(markersOf(up.value.item)).toEqual([HOUR]);
    expect(up.outcomes).toEqual({ applied: 1 });
    expect(up.value.job.cacheTtl).toBe('1h');

    const left = await counted(() =>
      submit(t, turn(tier.tier, [text('top five')], { cache_control: FIVE })),
    );
    expect(markersOf(left.value.item)).toEqual([FIVE]);
    expect(left.outcomes).toEqual({ unchanged: 1 });
    expect(left.value.job.cacheTtl).toBe('5m');
  });

  // (8) "A rate that vanished after opt-in degrades the item instead of guessing"; "A client's
  // own one-hour marker is not stripped by the degrade"; "A rate that appears later takes
  // effect on the next submission".
  it('degrades to the client’s lifetimes with no rate, and rewrites the next submission once there is one', async () => {
    // Priced by the listed twin (1.25 / 5): a snapshot the documented rule does not reach.
    const { t, tier } = await setup('norate', { row: null });
    const body = allMarked(tier.tier, 'norate', MARK);
    const sync = await synchronous(t, tier.model, body);
    const degraded = await counted(() => submit(t, body));
    expect(JSON.stringify(degraded.value.item)).toBe(JSON.stringify(sync));
    expect(degraded.outcomes).toEqual({ degraded_no_rate: 1 });
    expect(degraded.value.job).toMatchObject({
      cacheTtl: '5m',
      priceSource: 'listed',
      cacheWrite1hPriceSnapshot: null,
      cacheWrite1hBasis: null,
      cacheWrite1hBasisUrl: null,
    });

    const own = await counted(() => submit(t, turn(tier.tier, [text('own hour', HOUR)])));
    expect(markersOf(own.value.item)).toEqual([HOUR]);
    expect(own.outcomes).toEqual({ degraded_no_rate: 1 });
    expect(own.value.job.cacheTtl).toBe('1h');
    // Reserved at twice the batch input rate, a bound the job's snapshot does not hold.
    expect(own.value.job.reservedCeilingMicros).toBe(
      Math.ceil(own.value.job.estimatedInputTokens * 2.5 + 64 * 5),
    );
    await settleOneHour(t, own.value.id);
    const [row] = await rowsOf(own.value.id);
    expect(row).toMatchObject({
      cost: null,
      cache_write_1h_tokens: 2_000,
      cache_write_1h_price_snapshot: null,
      cache_write_1h_basis: null,
    });

    await supplyAnthropicRow(h, tier.model, RATE);
    const next = await counted(() => submit(t, turn(tier.tier, [text('after', MARK)])));
    expect(markersOf(next.value.item)).toEqual([HOUR]);
    expect(next.outcomes).toEqual({ applied: 1 });
    expect(next.value.job).toMatchObject({
      cacheWrite1hPriceSnapshot: 2,
      cacheWrite1hBasis: 'documented_rule',
    });
    // The earlier job keeps what it carried and what it was priced at.
    expect(await jobOf(h, t, degraded.value.id)).toMatchObject({
      cacheTtl: '5m',
      cacheWrite1hPriceSnapshot: null,
      cacheWrite1hBasis: null,
    });
    expect(h.stub.batches.get(degraded.value.job.upstreamBatchId!)!.requests[0]!.body).toEqual(
      degraded.value.item,
    );
  });

  // (9) "A candidate without the lever is left untouched"; "Only a first-party Anthropic
  // provider reaches the TTL lever".
  it.each(['oai', 'or'] as const)(
    'offers nothing on the %s shape: the item as before, no layout check and no lifetime',
    async (shape) => {
      const { t, tier } = await setup(`seam-${shape}`, { shape, row: null });
      // Five breakpoints: refused on an Anthropic entry, dropped by this wire.
      const body = turn(tier.tier, five(shape));
      const sync = await synchronous(t, tier.model, body);
      const { value: sent, outcomes } = await counted(() => submit(t, body));
      expect(outcomes).toEqual({ not_offered: 1 });
      expect(sent.job.cacheTtl).toBeNull();
      expect(markersOf(sent.item)).toEqual([]);
      expect(sent.item['messages']).toEqual(sync['messages']);
      expect(sent.item).not.toHaveProperty('prompt_cache_key');
    },
  );

  // (10) "A request below the minimum is submitted unchanged and counted".
  it('counts a request below the model’s minimum as that, building the item as the policy would', async () => {
    // An id under `claude-sonnet-5-5` (minimum 512) with a catalog row of this run's own, so
    // the shared catalog's real row for the model is not written over.
    const { t, tier } = await setup('min', { model: `claude-sonnet-5-5-cp-${RUN}` });
    const body = turn(tier.tier, [text('short', MARK)]);
    const { value: sent, outcomes } = await counted(() => submit(t, body));
    expect(outcomes).toEqual({ below_minimum: 1 });
    expect(markersOf(sent.item)).toEqual([HOUR]);
    expect(sent.job.cacheTtl).toBe('1h');
  });

  // (11) "The same wire body has the same key under keep and 1h"; "A setting flip while a turn
  // is pending neither re-keys nor re-submits it"; "A redelivery or re-send is never
  // re-policied".
  it('keys a wire body the same under keep and 1h, and answers every re-send from the job as submitted', async () => {
    const { t, tier } = await setup('identity', { ttl: 'keep' });
    const keyOf = async (id: string): Promise<string | null> =>
      (
        await h.pool.query<{ bridge_key: string | null }>(
          'SELECT bridge_key FROM batch_job WHERE id = $1',
          [id],
        )
      ).rows[0]!.bridge_key;
    const reservations = jest.spyOn(h.app.get(BudgetService), 'reserveForBatch');

    const first = turn(tier.tier, [text('identity one', MARK)]);
    const kept = await submit(t, first);
    // Its claim released, so the same wire body is new work, now under one hour.
    await h.port.bridge.closeClaim(t.principal, kept.id);
    await setTtl(t, tier.tier, '1h');
    const hour = await submit(t, first);
    expect(await keyOf(hour.id)).toMatch(/^[0-9a-f]{64}$/);
    expect(await keyOf(hour.id)).toBe(await keyOf(kept.id));
    expect([kept.job.cacheTtl, hour.job.cacheTtl]).toEqual(['5m', '1h']);

    /** A retry while the turn is pending: attached, with nothing new made or reserved. */
    async function attaches(body: Record<string, unknown>, job: typeof kept): Promise<void> {
      const jobs = (await jobsOf(h, t)).length;
      const creates = h.stub.batches.size;
      reservations.mockClear();
      const retry = await post(server, t, 'anthropic', body, { ...SUBMISSION_HOLD });
      expect(retry.status).toBe(429);
      expect(idOf(retry)).toBe(job.id);
      expect(await jobsOf(h, t)).toHaveLength(jobs);
      expect(h.stub.batches.size).toBe(creates);
      expect(reservations).not.toHaveBeenCalled();
      expect((await jobOf(h, t, job.id)).cacheTtl).toBe(job.job.cacheTtl);
      expect((await stubOf(h, t, job.id)).requests[0]!.body).toEqual(job.item);
    }

    // One hour to keep while pending.
    await setTtl(t, tier.tier, 'keep');
    await attaches(first, hour);
    // Keep to one hour while pending.
    const second = turn(tier.tier, [text('identity two', MARK)]);
    const pending = await submit(t, second);
    expect(pending.job.cacheTtl).toBe('5m');
    await setTtl(t, tier.tier, '1h');
    await attaches(second, pending);

    // A stream re-send while open and a buffered one once settled, across a deploy that changes
    // the policy: the step runs once, for the attempt that created the job.
    const third = turn(tier.tier, [text('identity three', MARK)]);
    const step = jest.spyOn(cacheStep, 'runCacheStep');
    const { outcomes } = await counted(async () => {
      const made = await submit(t, third);
      // Were the policy run again, it would now refuse.
      step.mockImplementation(() => ({ kind: 'refuse' }));
      const jobs = (await jobsOf(h, t)).length;
      const streamed = await rawCall(
        server,
        t,
        'anthropic',
        { ...third, stream: true },
        { ...SUBMISSION_HOLD },
      ).done;
      expect(streamed.headers['x-polyrouter-batch-id']).toBe(made.id);
      await settle(h, t, made.id);
      const delivered = await post(server, t, 'anthropic', third, { ...SUBMISSION_HOLD });
      expect(delivered.status).toBe(200);
      expect(idOf(delivered)).toBe(made.id);
      expect(await jobsOf(h, t)).toHaveLength(jobs);
    });
    expect(outcomes).toEqual({ applied: 1 });
    expect(step).toHaveBeenCalledTimes(1);
  });

  // (12) "A `/v1/batches` item never carries the policy's rewrite"; "The transform runs only
  // for a bridged submission".
  it('sends a /v1/batches item for the same tier as written, with no check, outcome or lifetime', async () => {
    const { t, tier } = await setup('api');
    const body = allMarked(tier.tier, 'api', MARK);
    const sync = await synchronous(t, tier.model, body);
    const { value: job, outcomes } = await counted(() =>
      // The second item's layout is one the provider would reject: accepted as before.
      apiBatch(t, tier.tier, [body, turn(tier.tier, five('api'))]),
    );
    expect(outcomes).toEqual({});
    expect(job).toMatchObject({ origin: 'api', cacheTtl: null });
    const [first, second] = (await stubOf(h, t, job.id)).requests;
    expect(markersOf(first!.body)).toEqual([MARK, MARK, MARK, MARK]);
    expect(first!.body).toEqual(sync);
    expect(markersOf(second!.body)).toEqual([MARK, MARK, MARK, MARK, MARK]);
  });

  // (13) "A recorded value never changes"; (14) "A computed rate is snapshotted with its
  // provenance at submission", "The provenance and the documenting page's URL are recorded";
  // (16) "Settlement copies the provenance verbatim, and nothing recomputes it", "A refresh
  // never silently replaces a provenance".
  it('snapshots the documented rule’s rate with its basis and page, copies it at settlement, and never recomputes it', async () => {
    const { t, tier } = await setup('rule');
    const sent = await submit(t, turn(tier.tier, [text('rule', MARK)]));
    const labelled = {
      cacheWrite1hPriceSnapshot: 2,
      cacheWrite1hBasis: 'documented_rule',
      cacheWrite1hBasisUrl: DOCUMENTED_1H_WRITE_RULE.url,
    };
    expect(sent.job).toMatchObject({ ...labelled, cacheTtl: '1h' });
    // The reservation prices the input at the 1-hour rate.
    expect(sent.job.reservedCeilingMicros).toBe(
      Math.ceil(sent.job.estimatedInputTokens * 2 + 64 * 5),
    );
    // A job that will expire unsettled, for the lifetime it records.
    const expiring = await submit(t, turn(tier.tier, [text('expiring', MARK)]));

    const done = await settleOneHour(t, sent.id);
    const rows = await rowsOf(sent.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      cache_write_1h_tokens: 2_000,
      cache_write_1h_price_snapshot: 2,
      cache_write_1h_basis: 'documented_rule',
      cache_write_1h_basis_url: DOCUMENTED_1H_WRITE_RULE.url,
    });
    // 5 fresh input at 1, 2,000 one-hour writes at 2, 3 output at 5.
    expect(rows[0]!.cost).toBeCloseTo((5 * 1 + 2_000 * 2 + 3 * 5) / 1e6, 12);

    // Everything that could recompute it moves: the catalog, the tier and the rule itself.
    await supplyAnthropicRow(h, tier.model, { batchInput: 10, batchOutput: 50, batch1h: 7 });
    await setTtl(t, tier.tier, 'keep');
    const rules = [DOCUMENTED_1H_WRITE_RULE, SERVER_RULE] as unknown as Array<{
      multiplier: number;
      url: string;
    }>;
    const saved = rules.map((rule) => ({ multiplier: rule.multiplier, url: rule.url }));
    try {
      for (const rule of rules) {
        Object.assign(rule, { multiplier: 3, url: 'https://example.test/other' });
      }
      // A replayed settlement inserts nothing.
      const replay = await h.settlement!.settle(
        done,
        (async function* (): AsyncIterable<BatchItemOutcome> {
          await Promise.resolve();
          yield {
            customId: bridgedCustomId(done.id),
            ok: true,
            statusCode: 200,
            response: {
              id: 'r',
              model: 'm',
              content: [],
              stopReason: 'stop',
              usage: { inputTokens: 5, outputTokens: 3 },
            },
          };
        })(),
        new Date(),
        'Stub',
      );
      expect(replay.inserted).toBe(0);
    } finally {
      rules.forEach((rule, i) => Object.assign(rule, saved[i]));
    }
    expect(await rowsOf(sent.id)).toEqual(rows);
    expect(await jobOf(h, t, sent.id)).toMatchObject({
      ...labelled,
      cacheTtl: '1h',
      reservedCeilingMicros: sent.job.reservedCeilingMicros,
    });

    (await stubOf(h, t, expiring.id)).status = 'expired';
    const expired = await untilTerminal(h, t, expiring.id);
    expect(expired).toMatchObject({ status: 'expired', cacheTtl: '1h', ...labelled });

    // The sourced figure reaches the next job only.
    const later = await submit(t, turn(tier.tier, [text('later', HOUR)]));
    expect(later.job).toMatchObject({
      cacheWrite1hPriceSnapshot: 7,
      cacheWrite1hBasis: null,
      cacheWrite1hBasisUrl: null,
    });
  });

  // (15) A sourced figure wins over the rule.
  it('records a catalog row’s own batch 1-hour figure with no basis', async () => {
    const { t, tier } = await setup('sourced', { row: { ...RATE, batch1h: 3 } });
    const sent = await submit(t, turn(tier.tier, [text('sourced', MARK)]));
    expect(sent.job).toMatchObject({
      cacheWrite1hPriceSnapshot: 3,
      cacheWrite1hBasis: null,
      cacheWrite1hBasisUrl: null,
      cacheTtl: '1h',
    });
    expect(sent.job.reservedCeilingMicros).toBe(
      Math.ceil(sent.job.estimatedInputTokens * 3 + 64 * 5),
    );
  });

  // (17) "A `/v1/batches` job never holds one"; the same `priceJob` records the provenance.
  it('records the same rate, basis and page for a /v1/batches job, prices its writes, and holds no lifetime', async () => {
    const { t, tier } = await setup('api-rule');
    const job = await apiBatch(t, tier.tier, [turn(tier.tier, [text('api rule', HOUR)])]);
    expect(job).toMatchObject({
      origin: 'api',
      cacheTtl: null,
      cacheWrite1hPriceSnapshot: 2,
      cacheWrite1hBasis: 'documented_rule',
      cacheWrite1hBasisUrl: DOCUMENTED_1H_WRITE_RULE.url,
    });
    await settleOneHour(t, job.id);
    const [row] = await rowsOf(job.id);
    expect(row).toMatchObject({
      cache_write_1h_price_snapshot: 2,
      cache_write_1h_basis: 'documented_rule',
      cache_write_1h_basis_url: DOCUMENTED_1H_WRITE_RULE.url,
    });
    expect(row!.cost).toBeCloseTo((5 * 1 + 2_000 * 2 + 3 * 5) / 1e6, 12);
    expect((await jobOf(h, t, job.id)).cacheTtl).toBeNull();
  });

  // "A layout made invalid between pre-flight and submission is refused with the bridge's
  // message" (task 8.3's race half).
  it('refuses a layout the chain made invalid after pre-flight, with nothing written', async () => {
    const t = await bridgeTenant(h, userIds, 'cp-race');
    // Pre-flight picks an entry whose wire drops every marker, so nothing is judged there.
    const first = await addTier(h, t, {
      tier: 'cp-race',
      shape: 'oai',
      model: `cp-${RUN}-race-oai`,
    });
    const next = await addTier(h, t, {
      tier: 'cp-race-ant',
      shape: 'ant',
      model: `cp-${RUN}-race-ant`,
      anthropicRow: RATE,
    });
    const tier = (await h.port.tiers.list(t.principal)).find((x) => x.key === first.tier)!;
    const batch = h.app.get(BatchService);
    const walk = batch.preflightEntries.bind(batch);
    jest.spyOn(batch, 'preflightEntries').mockImplementation(async (...args) => {
      const picked = await walk(...args);
      // The chain changes between the pick and the submission.
      await h.port.routingEntries.replaceForTier(t.principal, tier.id, [
        { modelId: next.modelId, mode: 'batch' },
      ]);
      return picked;
    });
    const reservations = jest.spyOn(h.app.get(BudgetService), 'reserveForBatch');
    const creates = h.stub.batches.size;

    const { value: res, outcomes } = await counted(async () =>
      post(server, t, 'anthropic', turn(first.tier, five('race')), { ...SUBMISSION_HOLD }),
    );
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: BRIDGE_MAP.batch_item_invalid_cache_control.message,
      },
    });
    expect(res.headers['x-should-retry']).toBe('false');
    expect(res.headers['x-polyrouter-batch-id']).toBeUndefined();
    expect(outcomes).toEqual({ refused_layout: 1 });
    expect(await jobsOf(h, t)).toHaveLength(0);
    expect(reservations).not.toHaveBeenCalled();
    expect(h.stub.batches.size).toBe(creates);
    expect(await h.port.requestLogs.list(t.principal)).toHaveLength(0);
  });

  // (18) "A fallback hop records its own attempt's value"; each entry's own rate and basis.
  it('records each hop’s own lifetime, rate and basis', async () => {
    const t = await bridgeTenant(h, userIds, 'cp-hop');
    const a = await addTier(h, t, {
      tier: 'cp-hop',
      shape: 'ant',
      model: `cp-${RUN}-hop-a`,
      anthropicRow: RATE,
      cacheTtl: '1h',
    });
    const b = await addTier(h, t, {
      tier: 'cp-hop-b',
      shape: 'ant',
      model: `cp-${RUN}-hop-b`,
      anthropicRow: { ...RATE, batch1h: 3 },
    });
    const c = await addTier(h, t, { tier: 'cp-hop-c', shape: 'oai', model: `cp-${RUN}-hop-c` });
    const tier = (await h.port.tiers.list(t.principal)).find((x) => x.key === a.tier)!;
    await h.port.routingEntries.replaceForTier(
      t.principal,
      tier.id,
      [a, b, c].map((e) => ({ modelId: e.modelId, mode: 'batch' as const })),
    );

    const call = rawCall(server, t, 'anthropic', turn(a.tier, [text('hop', MARK)]), {
      'x-polyrouter-bridge-hold': '120',
    });
    open.push(call);
    const first = await attemptNo(h, t, 1);
    await failItem(h, t, first.id);
    const second = await attemptNo(h, t, 2);
    await failItem(h, t, second.id);
    const third = await attemptNo(h, t, 3);
    const items = await Promise.all(
      [first, second, third].map(async (j) => (await stubOf(h, t, j.id)).requests[0]!.body),
    );
    await succeed(h, t, third.id);
    expect((await call.done).status).toBe(200);

    expect(items.map(markersOf)).toEqual([[HOUR], [HOUR], []]);
    expect(await jobOf(h, t, first.id)).toMatchObject({
      cacheTtl: '1h',
      cacheWrite1hPriceSnapshot: 2,
      cacheWrite1hBasis: 'documented_rule',
    });
    expect(await jobOf(h, t, second.id)).toMatchObject({
      cacheTtl: '1h',
      cacheWrite1hPriceSnapshot: 3,
      cacheWrite1hBasis: null,
      cacheWrite1hBasisUrl: null,
    });
    expect(await jobOf(h, t, third.id)).toMatchObject({
      cacheTtl: null,
      cacheWrite1hPriceSnapshot: null,
      cacheWrite1hBasis: null,
      cacheWrite1hBasisUrl: null,
    });
  });
});
