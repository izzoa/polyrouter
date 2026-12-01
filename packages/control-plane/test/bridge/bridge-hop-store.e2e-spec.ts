// add-bridge-fallback tasks 4.2 to 4.5, on the persistence port against the dev database: a hop
// moves the turn's claim in one transaction under the claim's advisory lock; the turn reads and
// the single-winner end are owner-scoped and carry no digest; the instance-level scans see what
// the lane must act on; and the two turn indexes hold "one row per attempt, one open claim per
// turn" whatever the application does.
import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool } from 'pg';
import { loadConfig } from '@polyrouter/shared';
import type {
  BatchJobRow,
  BridgeClaimInput,
  BridgeHopInput,
  BridgeHopResult,
  PersistencePort,
} from '@polyrouter/shared/server';
import { TenancyHarness, type TestPrincipal } from '../tenancy/harness';
import { buildPersistencePort } from '../../src/database/port';
import {
  BridgeInputError,
  BridgePersistenceError,
} from '../../src/bridge/bridge-persistence-error';
import { bridgeConfigSchema, resolveBridgeRuntime } from '../../src/bridge/bridge.config';

const runtime = resolveBridgeRuntime(bridgeConfigSchema.parse({}));
const HORIZON_MS = 180_000_000;
const HOUR = 3_600_000;

const newKey = (): string => randomBytes(32).toString('hex');
const newName = (label: string): string => `${label}-${randomUUID().slice(0, 8)}`;

let harness: TenancyHarness;
let port: PersistencePort;
let databaseUrl: string;
let alice: TestPrincipal;
let bob: TestPrincipal;
/** Pools and clients this file opens beyond the harness's, closed in `afterAll`. */
const opened: Array<{ end(): Promise<void> }> = [];

beforeAll(async () => {
  harness = await TenancyHarness.create();
  port = harness.port;
  databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  alice = await harness.createTestPrincipal('bridge-hop-a');
  bob = await harness.createTestPrincipal('bridge-hop-b');
}, 60_000);

afterAll(async () => {
  for (const handle of opened) await handle.end().catch(() => undefined);
  await harness.cleanup();
});

const dedicatedPool = (opts: {
  max: number;
  application_name?: string;
  options?: string;
}): Pool => {
  const pool = new Pool({ connectionString: databaseUrl, ...opts });
  pool.on('error', () => undefined);
  pool.on('connect', (client) => client.on('error', () => undefined));
  opened.push(pool);
  return pool;
};

const tiersCreated = new Set<string>();
async function ensureTier(owner: TestPrincipal, key = 'overnight'): Promise<void> {
  const id = `${owner.userId}/${key}`;
  if (tiersCreated.has(id)) return;
  await port.tiers.insert(owner.principal, { key });
  tiersCreated.add(id);
}

const job = (
  agent: string,
  over: Partial<BridgeClaimInput['job']> = {},
): BridgeClaimInput['job'] => ({
  id: randomUUID(),
  agentId: agent,
  providerId: 'prov-1',
  modelId: 'model-1',
  tierAssigned: 'overnight',
  endpoint: '/v1/messages',
  protocol: 'anthropic_compatible',
  providerKind: 'api_key',
  itemCount: 1,
  estimatedInputTokens: 120,
  priceMode: 'batch',
  inputPriceSnapshot: 1.5,
  outputPriceSnapshot: 7.5,
  cacheReadPriceSnapshot: 0.15,
  cacheWritePriceSnapshot: 1.875,
  cacheWrite1hPriceSnapshot: null,
  cacheWrite1hBasis: null,
  cacheWrite1hBasisUrl: null,
  priceVersionId: null,
  priceSource: 'bundled',
  syncInputPriceSnapshot: null,
  syncOutputPriceSnapshot: null,
  syncCacheReadPriceSnapshot: null,
  syncCacheWritePriceSnapshot: null,
  syncCacheWrite1hPriceSnapshot: null,
  syncPriceSource: null,
  reservedCeilingMicros: 5_000,
  completionWindowMs: 86_400_000,
  ...over,
});

interface ClaimOptions {
  key?: string;
  slot?: number;
  maxTokens?: number | null;
  tier?: string;
  limits?: Partial<BridgeClaimInput['limits']>;
}

/** One claim that must succeed: the first attempt of a new turn. */
async function claimOk(
  owner: TestPrincipal,
  agent: string,
  o: ClaimOptions = {},
): Promise<BatchJobRow> {
  const tier = o.tier ?? 'overnight';
  await ensureTier(owner, tier);
  const result = await port.bridge.claim(
    owner.principal,
    {
      job: job(agent, { tierAssigned: tier }),
      bridgeKey: o.key ?? newKey(),
      bridgeSlot: o.slot ?? 0,
      requestedMaxTokens: o.maxTokens === undefined ? 4_096 : o.maxTokens,
      limits: {
        maxOpenPerAgent: 64,
        maxResubmits: 64,
        resubmitWindowMs: HOUR,
        identicalSlots: runtime.identicalSlots,
        retryAfterS: runtime.retryAfterS,
        drainHorizonMs: 60_000,
        ...o.limits,
      },
      entryPosition: 0,
      deadlineAt: new Date(Date.now() + 3 * HOUR),
    },
    () => undefined,
  );
  if (!('row' in result)) throw new Error(`expected a claim, got ${JSON.stringify(result)}`);
  return result.row;
}

/** A terminal attempt the walk may leave: ended, still open, hop-due (what the poller or a
 * rejected create writes). */
const makeHopDue = (id: string): Promise<unknown> =>
  harness.pool.query(
    `UPDATE batch_job SET status = 'expired', terminal_at = now(), settled_cost_micros = 0,
            bridge_hop_due_at = now() WHERE id = $1`,
    [id],
  );

const hopDueClaim = async (
  owner: TestPrincipal,
  agent: string,
  o: ClaimOptions = {},
): Promise<BatchJobRow> => {
  const row = await claimOk(owner, agent, o);
  await makeHopDue(row.id);
  return row;
};

const hopInput = (
  prev: Pick<BatchJobRow, 'id' | 'agentId' | 'bridgeTurnId' | 'tierAssigned'>,
  over: Partial<BridgeHopInput> = {},
): BridgeHopInput => ({
  previousJobId: prev.id,
  turnId: prev.bridgeTurnId ?? prev.id,
  job: job(prev.agentId, {
    tierAssigned: prev.tierAssigned,
    providerId: 'prov-2',
    modelId: 'model-2',
    endpoint: '/v1/messages',
    inputPriceSnapshot: 2.5,
    outputPriceSnapshot: 10,
    estimatedInputTokens: 121,
    reservedCeilingMicros: 9_000,
  }),
  entryPosition: 2,
  deadlineAt: new Date(Date.now() + 2 * HOUR),
  identicalSlots: runtime.identicalSlots,
  drainHorizonMs: HORIZON_MS,
  ...over,
});

const rowOf = (r: BridgeHopResult): BatchJobRow => {
  if (!('row' in r)) throw new Error(`expected a hop, got ${JSON.stringify(r)}`);
  return r.row;
};

const hopOk = async (
  owner: TestPrincipal,
  prev: BatchJobRow,
  over: Partial<BridgeHopInput> = {},
): Promise<BatchJobRow> =>
  rowOf(await port.bridge.hop(owner.principal, hopInput(prev, over), () => undefined));

interface Stored {
  id: string;
  status: string;
  bridge_key: string | null;
  bridge_slot: number | null;
  bridge_closed_at: Date | null;
  bridge_hop_due_at: Date | null;
  bridge_attempt: number | null;
  bridge_turn_id: string | null;
}

const stored = async (id: string): Promise<Stored> =>
  (await harness.pool.query<Stored>('SELECT * FROM batch_job WHERE id = $1', [id])).rows[0]!;

const rowsOfTurn = async (turnId: string): Promise<Stored[]> =>
  (
    await harness.pool.query<Stored>(
      'SELECT * FROM batch_job WHERE bridge_turn_id = $1 ORDER BY bridge_attempt',
      [turnId],
    )
  ).rows;

const openOfTurn = async (turnId: string): Promise<string[]> =>
  (await rowsOfTurn(turnId)).filter((r) => r.bridge_closed_at === null).map((r) => r.id);

const rowsWithKey = async (key: string): Promise<string[]> =>
  (
    await harness.pool.query<{ id: string }>('SELECT id FROM batch_job WHERE bridge_key = $1', [
      key,
    ])
  ).rows.map((r) => r.id);

const waitFor = async (probe: () => Promise<boolean>, what: string): Promise<void> => {
  for (let i = 0; i < 200; i += 1) {
    if (await probe()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** True once a backend of `appName` is blocked on a lock. */
const blocked = (appName: string) => async (): Promise<boolean> =>
  ((
    await harness.pool.query(
      `SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [appName],
    )
  ).rowCount ?? 0) > 0;

/** A second connection holding what `sql` locks until `done()` commits or rolls it back. */
async function holding(
  sql: string,
  params: unknown[] = [],
): Promise<{ done: (end: 'COMMIT' | 'ROLLBACK') => Promise<void> }> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  opened.push({ end: () => client.end().catch(() => undefined) });
  await client.query('BEGIN');
  await client.query(sql, params);
  return {
    done: async (end) => {
      await client.query(end);
      await client.end();
    },
  };
}

/** Everything a failure could print. */
const everythingAbout = (e: unknown): string => {
  const err = e as Error;
  return [
    String(err),
    err.message,
    err.stack ?? '',
    JSON.stringify(err),
    JSON.stringify(Object.getOwnPropertyNames(err)),
    inspect(err, { depth: 12, showHidden: true }),
  ].join('\n');
};

/** Records every line the process writes while `body` runs. */
async function capturingLogs<T>(body: () => Promise<T>): Promise<{ value: T; logged: string }> {
  const lines: string[] = [];
  const restore: Array<() => void> = [];
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      lines.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'),
      );
      return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof stream.write;
    restore.push(() => {
      stream.write = original as typeof stream.write;
    });
  }
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 8 }))).join(' '));
    }),
  );
  try {
    return { value: await body(), logged: lines.join('\n') };
  } finally {
    for (const undo of restore) undo();
    for (const spy of spies) spy.mockRestore();
  }
}

describe('bridge.hop: the claim moves in one transaction (task 4.2)', () => {
  it("closes the previous row with its digest cleared and inserts the next with the digest, slot and requested_max_tokens, attempt 2 of the same turn, on its own entry's price", async () => {
    const agent = newName('agent');
    const key = newKey();
    const prev = await hopDueClaim(alice, agent, { key, slot: 1, maxTokens: 777 });
    const bound: BatchJobRow[] = [];
    const input = hopInput(prev);

    const next = rowOf(await port.bridge.hop(alice.principal, input, (r) => bound.push(r)));

    expect(next).toMatchObject({
      id: input.job.id,
      ownerUserId: alice.userId,
      agentId: agent,
      origin: 'bridge',
      status: 'submitting',
      upstreamBatchId: null,
      bridgeKey: key,
      bridgeSlot: 1,
      requestedMaxTokens: 777,
      bridgeTurnId: prev.id,
      bridgeAttempt: 2,
      bridgeEntryPosition: 2,
      bridgeClosedAt: null,
      bridgeHopDueAt: null,
      bridgeDeliveredAt: null,
      cancelRequested: false,
      // A hop's reservation fields are the new row's own, never copied from the previous one.
      providerId: 'prov-2',
      modelId: 'model-2',
      inputPriceSnapshot: 2.5,
      outputPriceSnapshot: 10,
      estimatedInputTokens: 121,
      reservedCeilingMicros: 9_000,
    });
    expect(next.bridgeDeadlineAt?.toISOString()).toBe(input.deadlineAt.toISOString());
    expect(next.submittedAt.getTime()).toBeGreaterThanOrEqual(prev.submittedAt.getTime());
    expect(bound.map((r) => r.id)).toEqual([next.id]);

    const old = await stored(prev.id);
    expect(old.status).toBe('expired');
    expect(old.bridge_closed_at).not.toBeNull();
    expect(old.bridge_key).toBeNull();
    expect(old.bridge_hop_due_at).toBeNull();
    // The digest is on one row of the turn at a time.
    expect(await rowsWithKey(key)).toEqual([next.id]);
    expect(
      (await port.bridge.lookupOpen(alice.principal, agent, [key], 5)).map((r) => r.id),
    ).toEqual([next.id]);
    // The tier's drain hint is raised as at a claim.
    const ahead = await harness.pool.query<{ ms: number }>(
      `SELECT (EXTRACT(EPOCH FROM (bridge_drain_until - now())) * 1000)::double precision AS ms
         FROM tier WHERE owner_user_id = $1 AND key = 'overnight'`,
      [alice.userId],
    );
    expect(ahead.rows[0]!.ms).toBeGreaterThan(HORIZON_MS - 30_000);
  });

  it('keeps exactly one open claim of the turn before, during and after', async () => {
    const prev = await hopDueClaim(alice, newName('agent'));
    expect(await openOfTurn(prev.id)).toEqual([prev.id]);
    // Hold the tier row: the hop blocks at its drain hint, after the move and before its commit.
    const lock = await holding(
      `SELECT 1 FROM tier WHERE owner_user_id = $1 AND key = 'overnight' FOR UPDATE`,
      [alice.userId],
    );
    const appName = newName('hop-during');
    const racing = buildPersistencePort(
      drizzle(dedicatedPool({ max: 1, application_name: appName })),
    );
    const pending = racing.bridge.hop(alice.principal, hopInput(prev), () => undefined);
    await waitFor(blocked(appName), 'the hop to block on the tier');
    expect(await openOfTurn(prev.id)).toEqual([prev.id]);
    await lock.done('COMMIT');
    const next = rowOf(await pending);
    expect(await openOfTurn(prev.id)).toEqual([next.id]);
  });

  it('eight concurrent hops of one turn make exactly one row, and the losers answer lost with no database error', async () => {
    const rollbacks = async (): Promise<number> => {
      await harness.pool.query('SELECT pg_stat_force_next_flush()');
      const res = await harness.pool.query<{ n: number }>(
        `SELECT xact_rollback::int AS n FROM pg_stat_database WHERE datname = current_database()`,
      );
      return res.rows[0]!.n;
    };
    // A stray rollback elsewhere on a shared database can spoil one race; a loser that raised
    // would roll back in every race and never produce a clean one.
    let clean = false;
    for (let attempt = 0; attempt < 4 && !clean; attempt += 1) {
      const prev = await hopDueClaim(alice, newName('agent'));
      const pool = dedicatedPool({ max: 8 });
      const racing = buildPersistencePort(drizzle(pool));
      const before = await rollbacks();
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          racing.bridge.hop(alice.principal, hopInput(prev), () => undefined),
        ),
      );
      await pool.end();
      clean = (await rollbacks()) - before === 0;
      expect(results.filter((r) => 'row' in r)).toHaveLength(1);
      expect(results.filter((r) => 'lost' in r)).toHaveLength(7);
      expect((await rowsOfTurn(prev.id)).map((r) => r.bridge_attempt)).toEqual([1, 2]);
    }
    expect(clean).toBe(true);
  });

  it('an ender that commits while the hop reads the previous row wins: the hop answers lost and writes nothing', async () => {
    const prev = await hopDueClaim(alice, newName('agent'));
    // An ender (a waiter's or the lane's) takes no advisory lock: the row lock keeps them apart.
    const ender = await holding(`UPDATE batch_job SET bridge_hop_due_at = NULL WHERE id = $1`, [
      prev.id,
    ]);
    const appName = newName('hop-ender');
    const racing = buildPersistencePort(
      drizzle(dedicatedPool({ max: 1, application_name: appName })),
    );
    const pending = racing.bridge.hop(alice.principal, hopInput(prev), () => undefined);
    await waitFor(blocked(appName), 'the hop to block on the ended row');
    await ender.done('COMMIT');
    expect(await pending).toEqual({ lost: true });
    expect((await rowsOfTurn(prev.id)).map((r) => r.id)).toEqual([prev.id]);
    expect((await stored(prev.id)).bridge_closed_at).toBeNull();
  });

  it('answers lost for a previous row that is not hop-due, not terminal, closed, of another turn or unknown', async () => {
    const running = await claimOk(alice, newName('agent'));
    const closed = await hopDueClaim(alice, newName('agent'));
    await port.bridge.closeClaim(alice.principal, closed.id);
    const ended = await claimOk(alice, newName('agent'));
    await harness.pool.query(
      `UPDATE batch_job SET status = 'expired', terminal_at = now() WHERE id = $1`,
      [ended.id],
    );
    const due = await hopDueClaim(alice, newName('agent'));
    for (const input of [
      hopInput(running),
      hopInput(closed),
      hopInput(ended),
      hopInput(due, { turnId: running.id }),
      hopInput(due, { previousJobId: randomUUID() }),
    ]) {
      expect(await port.bridge.hop(alice.principal, input, () => undefined)).toEqual({
        lost: true,
      });
    }
    // A turn that already has its next attempt: lost, and nothing moves.
    const hopped = await hopDueClaim(alice, newName('agent'));
    await hopOk(alice, hopped);
    await harness.pool.query(`UPDATE batch_job SET bridge_hop_due_at = now() WHERE id = $1`, [
      hopped.id,
    ]);
    expect(await port.bridge.hop(alice.principal, hopInput(hopped), () => undefined)).toEqual({
      lost: true,
    });
    expect(await rowsOfTurn(hopped.id)).toHaveLength(2);
  });

  it('an insert that writes nothing rolls the move back: the previous row keeps its open claim and its digest', async () => {
    const key = newKey();
    const prev = await hopDueClaim(alice, newName('agent'), { key });
    // The next attempt's id is already taken, so the conflict-free insert writes no row.
    const squatter = await claimOk(alice, newName('agent'));
    const input = hopInput(prev);
    const result = await port.bridge.hop(
      alice.principal,
      { ...input, job: { ...input.job, id: squatter.id } },
      () => {
        throw new Error('never bound');
      },
    );
    expect(result).toEqual({ lost: true });
    const after = await stored(prev.id);
    expect(after.bridge_closed_at).toBeNull();
    expect(after.bridge_key).toBe(key);
    expect(after.bridge_hop_due_at).not.toBeNull();
    expect(await rowsWithKey(key)).toEqual([prev.id]);
  });

  it('a hop whose slot an unrelated identical turn took gets the lowest free slot', async () => {
    const agent = newName('agent');
    const key = newKey();
    const turn = await hopDueClaim(alice, agent, { key, slot: 0 });
    // A terminal row holds no slot, so an unrelated identical request claimed it meanwhile.
    const other = await claimOk(alice, agent, { key, slot: 0 });
    const next = await hopOk(alice, turn);
    expect(next.bridgeSlot).toBe(1);

    const second = await hopDueClaim(alice, agent, { key, slot: 2 });
    await claimOk(alice, agent, { key, slot: 2 });
    // Slots 0 (the other turn), 1 (the first hop) and 2 are held: the next free one is 3.
    expect((await hopOk(alice, second)).bridgeSlot).toBe(3);
    expect(other.bridgeSlot).toBe(0);
  });

  it('with every slot held it answers bridge_capacity and the turn stays hop-due', async () => {
    const agent = newName('agent');
    const key = newKey();
    const turn = await hopDueClaim(alice, agent, { key, slot: 0 });
    await claimOk(alice, agent, { key, slot: 0 });
    await claimOk(alice, agent, { key, slot: 1 });
    const result = await port.bridge.hop(
      alice.principal,
      hopInput(turn, { identicalSlots: 2 }),
      () => {
        throw new Error('never bound');
      },
    );
    expect(result).toEqual({ refused: 'bridge_capacity' });
    const after = await stored(turn.id);
    expect(after.bridge_hop_due_at).not.toBeNull();
    expect(after.bridge_closed_at).toBeNull();
    expect(after.bridge_key).toBe(key);
    expect(await rowsOfTurn(turn.id)).toHaveLength(1);
  });

  it('a hop runs no per-agent or resubmission cap, and a hopped turn never counts toward them', async () => {
    const agent = newName('agent');
    const key = newKey();
    const turn = await hopDueClaim(alice, agent, { key, slot: 0 });
    // The fingerprint's resubmission cap is already used up by three closed claims.
    for (let i = 0; i < runtime.maxResubmits; i += 1) {
      const done = await claimOk(alice, agent, { key, slot: 1 });
      await port.bridge.closeClaim(alice.principal, done.id);
    }
    let head = await hopOk(alice, turn);
    for (let i = 0; i < 2; i += 1) {
      await makeHopDue(head.id);
      head = await hopOk(alice, head);
    }
    expect(head.bridgeAttempt).toBe(4);
    // The turn moved its digest every time: the three earlier attempts hold none, so the cap
    // sees only the three closed claims made above, never the hops.
    expect(await rowsWithKey(key)).toHaveLength(runtime.maxResubmits + 1);

    const fresh = newKey();
    let walked = await claimOk(alice, agent, { key: fresh });
    for (let i = 0; i < 3; i += 1) {
      await makeHopDue(walked.id);
      walked = await hopOk(alice, walked);
    }
    const capped = { limits: { maxResubmits: runtime.maxResubmits } };
    for (let i = 0; i < runtime.maxResubmits; i += 1) {
      const done = await claimOk(alice, agent, { key: fresh, slot: 1, ...capped });
      await port.bridge.closeClaim(alice.principal, done.id);
    }
    await expect(claimOk(alice, agent, { key: fresh, slot: 1, ...capped })).rejects.toThrow(
      'bridge_capacity',
    );
  });

  it("refuses a turn's sixth attempt, writing nothing", async () => {
    const turn = await hopDueClaim(alice, newName('agent'));
    await harness.pool.query('UPDATE batch_job SET bridge_attempt = 5 WHERE id = $1', [turn.id]);
    const failure = await port.bridge
      .hop(alice.principal, hopInput(turn), () => undefined)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(failure).toBeInstanceOf(BridgeInputError);
    expect((failure as BridgeInputError).field).toBe('attempt');
    const after = await stored(turn.id);
    expect(after.bridge_closed_at).toBeNull();
    expect(after.bridge_hop_due_at).not.toBeNull();
    expect(await rowsOfTurn(turn.id)).toHaveLength(1);
  });

  describe('a failed hop raises an error with only a SQLSTATE and logs no digest', () => {
    const expectBare = (
      failure: unknown,
      code: string,
      secrets: readonly string[],
      logged: string,
    ): void => {
      expect(failure).toBeInstanceOf(BridgePersistenceError);
      const error = failure as BridgePersistenceError;
      expect(error.code).toBe(code);
      expect(Object.keys(error)).toEqual(['code']);
      expect(error.cause).toBeUndefined();
      const everything = everythingAbout(error);
      for (const secret of [...secrets, 'Failed query', 'params:', 'batch_job']) {
        expect(everything).not.toContain(secret);
      }
      for (const secret of secrets) expect(logged).not.toContain(secret);
    };

    it('at its insert, whose statement binds the digest, and rolls the move back', async () => {
      const key = newKey();
      const tier = newName('failing');
      const turn = await hopDueClaim(alice, newName('agent'), { key, tier });
      const fn = `hop_store_fail_${randomUUID().replaceAll('-', '')}`;
      // The database's own message carries the digest: the worst failure a driver could report.
      await harness.pool.query(
        `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN
             IF NEW.tier_assigned = '${tier}' THEN
               RAISE EXCEPTION 'forced for %', NEW.bridge_key;
             END IF;
             RETURN NEW;
           END $$`,
      );
      await harness.pool.query(
        `CREATE TRIGGER ${fn} BEFORE INSERT ON batch_job FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
      );
      let failure: unknown;
      let logged: string;
      try {
        ({ value: failure, logged } = await capturingLogs(() =>
          port.bridge
            .hop(alice.principal, hopInput(turn), () => undefined)
            .then(
              () => null,
              (e: unknown) => e,
            ),
        ));
      } finally {
        await harness.pool.query(`DROP TRIGGER ${fn} ON batch_job`);
        await harness.pool.query(`DROP FUNCTION ${fn}()`);
      }
      expectBare(failure, 'P0001', [key, alice.userId, turn.agentId], logged);
      const after = await stored(turn.id);
      expect(after.bridge_closed_at).toBeNull();
      expect(after.bridge_key).toBe(key);
      expect(await rowsOfTurn(turn.id)).toHaveLength(1);
    });

    it('at its lock on the previous row', async () => {
      const key = newKey();
      const turn = await hopDueClaim(alice, newName('agent'), { key });
      const lock = await holding('LOCK TABLE batch_job IN ACCESS EXCLUSIVE MODE');
      const faulty = buildPersistencePort(
        drizzle(dedicatedPool({ max: 1, options: '-c lock_timeout=300' })),
      );
      let failure: unknown;
      let logged: string;
      try {
        ({ value: failure, logged } = await capturingLogs(() =>
          faulty.bridge
            .hop(alice.principal, hopInput(turn), () => undefined)
            .then(
              () => null,
              (e: unknown) => e,
            ),
        ));
      } finally {
        await lock.done('ROLLBACK');
      }
      expectBare(failure, '55P03', [key, alice.userId, turn.agentId], logged);
    });
  });
});

describe('the turn reads and the single-winner end (task 4.3)', () => {
  const threeAttempts = async (): Promise<BatchJobRow[]> => {
    const first = await hopDueClaim(alice, newName('agent'));
    const second = await hopOk(alice, first);
    await makeHopDue(second.id);
    const third = await hopOk(alice, second);
    return [first, second, third];
  };

  it("lists a turn's attempts in order, follows its head, and reads its start from attempt 1; none carries the digest", async () => {
    const [first, second, third] = await threeAttempts();
    const listed = await port.bridge.listTurn(alice.principal, first!.id);
    expect(listed.map((r) => [r.id, r.bridgeAttempt])).toEqual([
      [first!.id, 1],
      [second!.id, 2],
      [third!.id, 3],
    ]);
    const head = await port.bridge.turnHead(alice.principal, first!.id);
    expect(head?.id).toBe(third!.id);
    for (const r of [...listed, head!]) expect(Object.keys(r)).not.toContain('bridgeKey');
    // Every other column is there, the walk's included.
    expect(head).toMatchObject({ bridgeTurnId: first!.id, bridgeEntryPosition: 2 });
    expect((await port.bridge.turnStart(alice.principal, first!.id))?.toISOString()).toBe(
      first!.submittedAt.toISOString(),
    );
    expect(await port.bridge.listTurn(bob.principal, first!.id)).toEqual([]);
    expect(await port.bridge.turnHead(bob.principal, first!.id)).toBeNull();
    expect(await port.bridge.turnStart(bob.principal, first!.id)).toBeNull();
    expect(await port.bridge.turnHead(alice.principal, randomUUID())).toBeNull();
    expect(await port.bridge.turnStart(alice.principal, randomUUID())).toBeNull();
  });

  it('follows a hop, and reads a row from before the walk as its own single-attempt turn', async () => {
    const first = await hopDueClaim(alice, newName('agent'));
    expect((await port.bridge.turnHead(alice.principal, first.id))?.id).toBe(first.id);
    const second = await hopOk(alice, first);
    expect((await port.bridge.turnHead(alice.principal, first.id))?.id).toBe(second.id);

    const old = await claimOk(alice, newName('agent'));
    await harness.pool.query(
      'UPDATE batch_job SET bridge_turn_id = NULL, bridge_attempt = NULL WHERE id = $1',
      [old.id],
    );
    expect((await port.bridge.listTurn(alice.principal, old.id)).map((r) => r.id)).toEqual([
      old.id,
    ]);
    expect((await port.bridge.turnHead(alice.principal, old.id))?.id).toBe(old.id);
    expect(await port.bridge.turnStart(alice.principal, old.id)).not.toBeNull();
  });

  it('eight concurrent ends make exactly one winner, and a cleared head is never returned again', async () => {
    const turn = await hopDueClaim(alice, newName('agent'));
    const pool = dedicatedPool({ max: 8 });
    const racing = buildPersistencePort(drizzle(pool));
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        racing.bridge.endHopDue(alice.principal, turn.id, { closeClaim: true }),
      ),
    );
    const winners = results.filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]).toMatchObject({ id: turn.id, bridgeHopDueAt: null });
    expect(winners[0]!.bridgeClosedAt).not.toBeNull();
    expect(Object.keys(winners[0]!)).not.toContain('bridgeKey');
    expect(await port.bridge.endHopDue(alice.principal, turn.id, { closeClaim: true })).toBeNull();
    // Never hop-due again: a late hopper is lost.
    expect(await port.bridge.hop(alice.principal, hopInput(turn), () => undefined)).toEqual({
      lost: true,
    });
  });

  it('keeps the claim open when asked to, and ends nothing that is not hop-due or not yours', async () => {
    const turn = await hopDueClaim(alice, newName('agent'));
    expect(await port.bridge.endHopDue(bob.principal, turn.id, { closeClaim: true })).toBeNull();
    const ended = await port.bridge.endHopDue(alice.principal, turn.id, { closeClaim: false });
    expect(ended).toMatchObject({ id: turn.id, bridgeHopDueAt: null, bridgeClosedAt: null });
    const running = await claimOk(alice, newName('agent'));
    expect(
      await port.bridge.endHopDue(alice.principal, running.id, { closeClaim: true }),
    ).toBeNull();
    expect((await stored(running.id)).bridge_closed_at).toBeNull();
  });
});

// The instance-level scans read every tenant's rows, so each assertion is about the ids a case
// made: other suites' rows may share the database.
describe('the instance-level scans and the hop-due exemption (task 4.4)', () => {
  const only = (rows: readonly { id: string }[], ids: readonly string[]): string[] =>
    rows.map((r) => r.id).filter((id) => ids.includes(id));

  const live = async (
    owner: TestPrincipal,
    sets: string,
    status = 'in_progress',
  ): Promise<BatchJobRow> => {
    const row = await claimOk(owner, newName('agent'));
    await harness.pool.query(
      `UPDATE batch_job SET status = $2, upstream_batch_id = $3, ${sets} WHERE id = $1`,
      [row.id, status, `up-${row.id}`],
    );
    return row;
  };

  it('lists the live rows whose deadline has passed, with an id that may be cancelled, of every owner, each carrying its own', async () => {
    const past = "bridge_deadline_at = now() - interval '1 minute'";
    const due = await live(alice, past);
    const cancelling = await live(alice, past, 'cancelling');
    const bobs = await live(bob, past);
    const notDue = await live(alice, "bridge_deadline_at = now() + interval '1 hour'");
    const terminal = await live(alice, `${past}, terminal_at = now()`, 'expired');
    const unverified = await live(alice, `${past}, bridge_echo_unverified = true`);
    const noUpstream = await claimOk(alice, newName('agent'));
    await harness.pool.query(`UPDATE batch_job SET ${past} WHERE id = $1`, [noUpstream.id]);
    const noDeadline = await live(alice, 'bridge_deadline_at = NULL');

    const all = [due, cancelling, bobs, notDue, terminal, unverified, noUpstream, noDeadline].map(
      (r) => r.id,
    );
    const rows = await harness.maintenance.batchJobs.bridgeDeadlineDue(new Date(), 10_000);
    expect(only(rows, all).sort()).toEqual([due.id, cancelling.id, bobs.id].sort());
    expect(rows.find((r) => r.id === bobs.id)?.ownerUserId).toBe(bob.userId);
    expect(rows.find((r) => r.id === due.id)?.ownerUserId).toBe(alice.userId);
    await expect(harness.maintenance.batchJobs.bridgeDeadlineDue(new Date(), 0)).resolves.toEqual(
      [],
    );
  });

  it('lists the hop-due heads past their turn deadline, counted from attempt 1, of every owner', async () => {
    const backdate = (id: string, ageMs: number): Promise<unknown> =>
      harness.pool.query(
        `UPDATE batch_job SET submitted_at = now() - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
        [id, ageMs],
      );
    const inside = await hopDueClaim(alice, newName('agent'));
    await backdate(inside.id, 23 * HOUR);
    // Attempt 2 is recent: the turn's age is its first attempt's.
    const first = await hopDueClaim(alice, newName('agent'));
    await backdate(first.id, 25 * HOUR);
    const second = await hopOk(alice, first);
    await makeHopDue(second.id);
    const bobs = await hopDueClaim(bob, newName('agent'));
    await backdate(bobs.id, 25 * HOUR);
    const closed = await hopDueClaim(alice, newName('agent'));
    await backdate(closed.id, 25 * HOUR);
    await port.bridge.closeClaim(alice.principal, closed.id);
    const running = await claimOk(alice, newName('agent'));
    await backdate(running.id, 25 * HOUR);
    const preWalk = await hopDueClaim(alice, newName('agent'));
    await backdate(preWalk.id, 25 * HOUR);
    await harness.pool.query(
      'UPDATE batch_job SET bridge_turn_id = NULL, bridge_attempt = NULL WHERE id = $1',
      [preWalk.id],
    );

    const all = [inside.id, first.id, second.id, bobs.id, closed.id, running.id, preWalk.id];
    const rows = await harness.maintenance.batchJobs.bridgeAbandonedHops(
      new Date(),
      runtime.turnTotalMs,
      10_000,
    );
    expect(only(rows, all).sort()).toEqual([second.id, bobs.id, preWalk.id].sort());
    expect(rows.find((r) => r.id === bobs.id)?.ownerUserId).toBe(bob.userId);
    expect(rows.find((r) => r.id === second.id)).toMatchObject({
      ownerUserId: alice.userId,
      bridgeTurnId: first.id,
      bridgeAttempt: 2,
    });
  });

  it('the fixed-window closer never closes a hop-due claim, past its TTL or its retention', async () => {
    const due = await hopDueClaim(alice, newName('agent'));
    await harness.pool.query(
      `UPDATE batch_job SET terminal_at = now() - interval '30 hours',
              results_expire_at = now() - interval '1 hour' WHERE id = $1`,
      [due.id],
    );
    const close = () =>
      harness.maintenance.batchJobs.bridgeCloseExpiredClaims(
        new Date(),
        runtime.redeliveryGraceMs,
        runtime.claimTtlMs,
      );
    expect((await close()).map((c) => c.id)).not.toContain(due.id);
    expect((await stored(due.id)).bridge_closed_at).toBeNull();
    // Ended without closing at once (a deterministic outcome), the fixed windows apply again.
    await port.bridge.endHopDue(alice.principal, due.id, { closeClaim: false });
    expect((await close()).map((c) => c.id)).toContain(due.id);
  });
});

// add-bridge-fallback task 5.5: a rejected create the walk follows is failed and stamped hop-due
// in one write.
describe('batchJobs.fail with hopDue', () => {
  const failDue = (id: string) =>
    port.batchJobs.fail(alice.principal, id, 'unavailable', { hopDue: true });

  it('stamps the terminal instant on an open bridged row, and the claim stays open', async () => {
    const row = await claimOk(alice, newName('agent'));
    const failed = await failDue(row.id);
    expect(failed).toMatchObject({ status: 'failed', errorKind: 'unavailable' });
    expect(failed!.bridgeHopDueAt?.toISOString()).toBe(failed!.terminalAt?.toISOString());
    expect(failed!.bridgeClosedAt).toBeNull();
    // Without it, as before: no stamp.
    const plain = await claimOk(alice, newName('agent'));
    expect(
      (await port.batchJobs.fail(alice.principal, plain.id, 'unavailable'))!.bridgeHopDueAt,
    ).toBeNull();
  });

  it("never stamps over the owner's recorded cancel, a closed claim or a /v1/batches job", async () => {
    const cancelled = await claimOk(alice, newName('agent'));
    await port.batchJobs.update(alice.principal, cancelled.id, { cancelRequested: true });
    expect((await failDue(cancelled.id))!.bridgeHopDueAt).toBeNull();
    const closed = await claimOk(alice, newName('agent'));
    await port.bridge.closeClaim(alice.principal, closed.id);
    expect((await failDue(closed.id))!.bridgeHopDueAt).toBeNull();
    const api = await port.batchJobs.insert(alice.principal, job(newName('agent')));
    const failed = await failDue(api.id);
    expect(failed).toMatchObject({ status: 'failed', bridgeHopDueAt: null });
  });
});

// add-bridge-fallback task 7.1: the poller's terminal write leaves the head hop-due in the same
// statement, under the same rules a rejected create's does.
describe('batchJobs.settle with hopDue', () => {
  const terminalAt = new Date('2026-11-27T01:02:03.456Z');
  const settleDue = (id: string, over: { hopDue?: boolean } = { hopDue: true }) =>
    port.batchJobs.settle(
      alice.principal,
      id,
      {
        status: 'expired',
        completedCount: 0,
        failedCount: 0,
        settledCostMicros: 0,
        syncEquivalentMicros: null,
        terminalAt,
        ...over,
      },
      { whenStatusIn: ['submitting'] },
    );

  it('stamps the terminal instant on an open bridged row, and the claim stays open', async () => {
    const row = await claimOk(alice, newName('agent'));
    const ended = await settleDue(row.id);
    expect(ended).toMatchObject({ status: 'expired', bridgeClosedAt: null });
    expect(ended!.bridgeHopDueAt?.toISOString()).toBe(terminalAt.toISOString());
    const plain = await claimOk(alice, newName('agent'));
    expect((await settleDue(plain.id, {}))!.bridgeHopDueAt).toBeNull();
  });

  it("never stamps over the owner's recorded cancel, a closed claim or a /v1/batches job", async () => {
    const cancelled = await claimOk(alice, newName('agent'));
    await port.batchJobs.update(alice.principal, cancelled.id, { cancelRequested: true });
    expect((await settleDue(cancelled.id))!.bridgeHopDueAt).toBeNull();
    const closed = await claimOk(alice, newName('agent'));
    await port.bridge.closeClaim(alice.principal, closed.id);
    expect((await settleDue(closed.id))!.bridgeHopDueAt).toBeNull();
    const api = await port.batchJobs.insert(alice.principal, job(newName('agent')));
    expect(await settleDue(api.id)).toMatchObject({ status: 'expired', bridgeHopDueAt: null });
  });
});

describe('the turn invariants hold in the database, and tenants never meet (task 4.5)', () => {
  /** A copy of a stored row with some columns changed, written as SQL: no application check. */
  const copyOf = (
    id: string,
    over: Record<string, unknown>,
    onConflict: 'ON CONFLICT DO NOTHING' | '' = 'ON CONFLICT DO NOTHING',
  ): Promise<{ rowCount: number | null }> =>
    harness.pool.query(
      `INSERT INTO batch_job SELECT (jsonb_populate_record(b, $2::jsonb)).*
         FROM batch_job b WHERE b.id = $1 ${onConflict} RETURNING id`,
      [id, JSON.stringify({ id: randomUUID(), ...over })],
    );
  const constraintOf = async (attempt: Promise<unknown>): Promise<string | undefined> =>
    attempt.then(
      () => undefined,
      (e: { constraint?: string }) => e.constraint,
    );

  it('refuses a repeated attempt of a turn and a second open claim of a turn, with no row and no error under ON CONFLICT DO NOTHING', async () => {
    const turn = await hopDueClaim(alice, newName('agent'));

    // A repeated (turn, attempt), closed so only the attempt index can refuse it.
    const repeated = {
      bridge_closed_at: new Date().toISOString(),
      bridge_key: null,
      bridge_hop_due_at: null,
    };
    expect((await copyOf(turn.id, repeated)).rowCount).toBe(0);
    expect(await constraintOf(copyOf(turn.id, repeated, ''))).toBe('batch_job_turn_attempt_unique');

    // A second open claim of the turn, with another digest so only the turn index can refuse it.
    const second = { bridge_attempt: 2, bridge_key: newKey(), bridge_hop_due_at: null };
    expect((await copyOf(turn.id, second)).rowCount).toBe(0);
    expect(await constraintOf(copyOf(turn.id, second, ''))).toBe(
      'batch_job_turn_open_claim_unique',
    );
    expect(await rowsOfTurn(turn.id)).toHaveLength(1);
  });

  it("keeps two tenants with byte-identical requests and equal turn ids apart: another owner's turn ids select nothing", async () => {
    const agent = newName('agent');
    const key = newKey();
    const mine = await hopDueClaim(alice, agent, { key });
    const theirs = await hopDueClaim(bob, agent, { key });
    expect(theirs.id).not.toBe(mine.id);
    // Make the turn ids collide by construction. The attempt index spans owners, so Bob's row
    // takes an attempt number Alice's turn does not use.
    await harness.pool.query(
      'UPDATE batch_job SET bridge_turn_id = $2, bridge_attempt = 3 WHERE id = $1',
      [theirs.id, mine.id],
    );

    expect((await port.bridge.listTurn(alice.principal, mine.id)).map((r) => r.id)).toEqual([
      mine.id,
    ]);
    expect((await port.bridge.listTurn(bob.principal, mine.id)).map((r) => r.id)).toEqual([
      theirs.id,
    ]);
    expect((await port.bridge.turnHead(alice.principal, mine.id))?.id).toBe(mine.id);
    expect((await port.bridge.turnHead(bob.principal, mine.id))?.id).toBe(theirs.id);
    expect(await port.bridge.turnStart(bob.principal, mine.id)).toBeNull();

    // Bob, naming Alice's rows: nothing is selected, moved or ended.
    expect(await port.bridge.hop(bob.principal, hopInput(mine), () => undefined)).toEqual({
      lost: true,
    });
    expect(await port.bridge.endHopDue(bob.principal, mine.id, { closeClaim: true })).toBeNull();
    const untouched = await stored(mine.id);
    expect(untouched.bridge_closed_at).toBeNull();
    expect(untouched.bridge_hop_due_at).not.toBeNull();
    expect(untouched.bridge_key).toBe(key);

    // Alice's own hop walks her turn and leaves Bob's row as it was.
    const next = await hopOk(alice, mine);
    expect((await port.bridge.listTurn(alice.principal, mine.id)).map((r) => r.id)).toEqual([
      mine.id,
      next.id,
    ]);
    expect((await stored(theirs.id)).bridge_key).toBe(key);
    expect((await stored(theirs.id)).bridge_hop_due_at).not.toBeNull();
    expect((await port.bridge.lookupOpen(bob.principal, agent, [key], 5)).map((r) => r.id)).toEqual(
      [theirs.id],
    );
  });
});
