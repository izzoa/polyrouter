// add-batch-bridge tasks 4.2 and 4.3, on the persistence port against the dev database: the
// claim is the job-row insert, admitted race-free under an advisory lock and a partial unique
// index; a lost race is a value, never a database error; and every failure of a query that
// carries the fingerprint digest reaches its caller (and every log line) with nothing but a
// SQLSTATE.
import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool } from 'pg';
import { loadConfig } from '@polyrouter/shared';
import type {
  BatchJobRow,
  BridgeClaimInput,
  BridgeClaimLimits,
  BridgeClaimResult,
  PersistencePort,
} from '@polyrouter/shared/server';
import { TenancyHarness, type TestPrincipal } from '../tenancy/harness';
import { buildPersistencePort } from '../../src/database/port';
import { bridgeClaimLockKeys } from '../../src/database/batch-jobs.queries';
import { BridgePersistenceError } from '../../src/bridge/bridge-persistence-error';
import { bridgeConfigSchema, resolveBridgeRuntime } from '../../src/bridge/bridge.config';

const runtime = resolveBridgeRuntime(bridgeConfigSchema.parse({}));
const COMPLETION_WINDOW_MS = 86_400_000;
/** `BATCH_WINDOW_MARGIN_MS`'s default: the margin a job outlives its window by. */
const WINDOW_MARGIN_MS = 3_600_000;
/** completion window + margin + claim TTL + redelivery grace: D5's drain horizon. */
const HORIZON_MS =
  COMPLETION_WINDOW_MS + WINDOW_MARGIN_MS + runtime.claimTtlMs + runtime.redeliveryGraceMs;

const limits = (over: Partial<BridgeClaimLimits> = {}): BridgeClaimLimits => ({
  maxOpenPerAgent: runtime.maxOpenPerAgent,
  maxResubmits: runtime.maxResubmits,
  resubmitWindowMs: runtime.resubmitWindowMs,
  identicalSlots: runtime.identicalSlots,
  retryAfterS: runtime.retryAfterS,
  drainHorizonMs: HORIZON_MS,
  ...over,
});

const newKey = (): string => randomBytes(32).toString('hex');
const newName = (label: string): string => `${label}-${randomUUID().slice(0, 8)}`;

interface ClaimOptions {
  key?: string;
  slot?: number;
  tier?: string;
  maxTokens?: number | null;
  limits?: Partial<BridgeClaimLimits>;
  entryPosition?: number;
  deadlineAt?: Date;
}

const claimInput = (agent: string, o: ClaimOptions = {}): BridgeClaimInput => ({
  job: {
    id: randomUUID(),
    agentId: agent,
    providerId: 'prov-1',
    modelId: 'model-1',
    tierAssigned: o.tier ?? 'overnight',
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
    completionWindowMs: COMPLETION_WINDOW_MS,
  },
  bridgeKey: o.key ?? newKey(),
  bridgeSlot: o.slot ?? 0,
  requestedMaxTokens: o.maxTokens === undefined ? 4_096 : o.maxTokens,
  limits: limits(o.limits),
  entryPosition: o.entryPosition ?? 0,
  deadlineAt: o.deadlineAt ?? new Date(Date.now() + 3 * 3_600_000),
});

const rowOf = (r: BridgeClaimResult): BatchJobRow => {
  if (!('row' in r)) throw new Error(`expected a claimed row, got ${JSON.stringify(r)}`);
  return r.row;
};
const isLost = (r: BridgeClaimResult): boolean => 'lost' in r;
const refusalOf = (r: BridgeClaimResult): { refused: 'bridge_capacity'; retryAfterS: number } => {
  if (!('refused' in r)) throw new Error(`expected a refusal, got ${JSON.stringify(r)}`);
  return r;
};

let harness: TenancyHarness;
let port: PersistencePort;
let databaseUrl: string;
let alice: TestPrincipal;
let bob: TestPrincipal;
/** Pools and clients this file opens beyond the harness's, closed in `afterAll`. */
const opened: Array<{ end(): Promise<void> }> = [];

const dedicatedPool = (opts: {
  max: number;
  options?: string;
  application_name?: string;
}): Pool => {
  const pool = new Pool({ connectionString: databaseUrl, ...opts });
  // A backend killed under a checked-out client emits 'error' on that client, and a checked-out
  // pool client has no listener (pg-pool removes its own on acquire): without one the event
  // is thrown as an uncaught exception.
  pool.on('error', () => undefined);
  pool.on('connect', (client) => client.on('error', () => undefined));
  opened.push(pool);
  return pool;
};

beforeAll(async () => {
  harness = await TenancyHarness.create();
  port = harness.port;
  databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  alice = await harness.createTestPrincipal('bridge-claim-a');
  bob = await harness.createTestPrincipal('bridge-claim-b');
}, 60_000);

afterAll(async () => {
  for (const handle of opened) await handle.end().catch(() => undefined);
  await harness.cleanup();
});

/** A fresh agent id, and the owner's `overnight` tier (idempotent per owner). */
const tiersCreated = new Set<string>();
async function ensureTier(owner: TestPrincipal, key = 'overnight'): Promise<void> {
  const id = `${owner.userId}/${key}`;
  if (tiersCreated.has(id)) return;
  await port.tiers.insert(owner.principal, { key });
  tiersCreated.add(id);
}

const hintOf = async (owner: TestPrincipal, key = 'overnight'): Promise<Date | null> => {
  const res = await harness.pool.query<{ h: Date | null }>(
    `SELECT bridge_drain_until AS h FROM tier WHERE owner_user_id = $1 AND key = $2`,
    [owner.userId, key],
  );
  return res.rows[0]?.h ?? null;
};
/** Milliseconds from the database's now until the hint. */
const hintAheadMs = async (owner: TestPrincipal, key = 'overnight'): Promise<number | null> => {
  const res = await harness.pool.query<{ ms: number | null }>(
    `SELECT (EXTRACT(EPOCH FROM (bridge_drain_until - now())) * 1000)::double precision AS ms
       FROM tier WHERE owner_user_id = $1 AND key = $2`,
    [owner.userId, key],
  );
  return res.rows[0]?.ms ?? null;
};
const setHint = (owner: TestPrincipal, sqlExpr: string, key = 'overnight'): Promise<unknown> =>
  harness.pool.query(
    `UPDATE tier SET bridge_drain_until = ${sqlExpr} WHERE owner_user_id = $1 AND key = $2`,
    [owner.userId, key],
  );

const jobsOf = async (owner: TestPrincipal, agent: string): Promise<number> =>
  (
    await harness.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM batch_job WHERE owner_user_id = $1 AND agent_id = $2`,
      [owner.userId, agent],
    )
  ).rows[0]!.n;

const closeNow = (id: string): Promise<unknown> =>
  harness.pool.query(`UPDATE batch_job SET bridge_closed_at = now() WHERE id = $1`, [id]);
const makeTerminal = (id: string, status = 'completed'): Promise<unknown> =>
  harness.pool.query(
    `UPDATE batch_job SET status = $2, terminal_at = now(), settled_cost_micros = 0 WHERE id = $1`,
    [id, status],
  );
/** Moves `submitted_at` to `ageMs` before the database's now. */
const backdate = (id: string, ageMs: number): Promise<unknown> =>
  harness.pool.query(
    `UPDATE batch_job SET submitted_at = now() - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
    [id, ageMs],
  );

/** One claim that must succeed. */
const claimOk = async (
  owner: TestPrincipal,
  agent: string,
  o: ClaimOptions = {},
): Promise<BatchJobRow> => {
  await ensureTier(owner, o.tier ?? 'overnight');
  return rowOf(await port.bridge.claim(owner.principal, claimInput(agent, o), () => undefined));
};

describe('bridge.claim (task 4.2)', () => {
  it('inserts the claim row with forced columns, binds the waiter once, and raises the tier hint by the horizon', async () => {
    const agent = newName('agent');
    await ensureTier(alice);
    const input = claimInput(agent, { slot: 2, maxTokens: 1_024 });
    const bound: BatchJobRow[] = [];

    const result = await port.bridge.claim(alice.principal, input, (r) => bound.push(r));
    const row = rowOf(result);

    expect(bound).toEqual([row]);
    expect(row).toMatchObject({
      id: input.job.id,
      ownerUserId: alice.userId,
      agentId: agent,
      origin: 'bridge',
      status: 'submitting',
      bridgeKey: input.bridgeKey,
      bridgeSlot: 2,
      requestedMaxTokens: 1_024,
      upstreamBatchId: null,
      completedCount: 0,
      failedCount: 0,
      cancelRequested: false,
      settledCostMicros: null,
      terminalAt: null,
      errorKind: null,
      bridgeDeliveredAt: null,
      bridgeClosedAt: null,
      bridgeEchoUnverified: false,
      tierAssigned: 'overnight',
      completionWindowMs: COMPLETION_WINDOW_MS,
      reservedCeilingMicros: 5_000,
    });
    const ahead = await hintAheadMs(alice);
    expect(ahead).not.toBeNull();
    // The full horizon (about 49 h 15 min), less the seconds this test has taken.
    expect(Math.abs((ahead as number) - HORIZON_MS)).toBeLessThan(30_000);
  });

  it("records the turn's first attempt: its turn is its own id, attempt 1, the entry position and the deadline (add-bridge-fallback D1)", async () => {
    await ensureTier(alice);
    const deadlineAt = new Date(Date.now() + 3 * 3_600_000);
    const row = await claimOk(alice, newName('agent'), { entryPosition: 2, deadlineAt });
    expect(row).toMatchObject({
      bridgeTurnId: row.id,
      bridgeAttempt: 1,
      bridgeEntryPosition: 2,
      bridgeHopDueAt: null,
    });
    expect(row.bridgeDeadlineAt?.toISOString()).toBe(deadlineAt.toISOString());
  });

  it("never rewrites a stored deadline: not when the tier's value or BRIDGE_TURN_TOTAL_MS changes, and not by any later write of the row", async () => {
    await ensureTier(alice);
    const deadlineAt = new Date(Date.now() + 3 * 3_600_000);
    const row = await claimOk(alice, newName('agent'), { deadlineAt });
    const stored = async (): Promise<string | null> =>
      (await port.batchJobs.findById(alice.principal, row.id))?.bridgeDeadlineAt?.toISOString() ??
      null;

    // Both of the values the deadline was computed from change afterwards.
    await harness.pool.query(
      `UPDATE tier SET bridge_attempt_deadline_ms = 600000 WHERE owner_user_id = $1 AND key = 'overnight'`,
      [alice.userId],
    );
    expect(
      resolveBridgeRuntime(bridgeConfigSchema.parse({ BRIDGE_TURN_TOTAL_MS: '3600000' }))
        .turnTotalMs,
    ).toBe(3_600_000);
    // The deadline is not a patchable column, even for a caller that casts it in.
    await port.batchJobs.update(alice.principal, row.id, {
      status: 'in_progress',
      bridgeDeadlineAt: new Date(0),
    } as never);
    await port.batchJobs.settle(
      alice.principal,
      row.id,
      {
        status: 'expired',
        completedCount: 0,
        failedCount: 0,
        settledCostMicros: 0,
        syncEquivalentMicros: null,
        terminalAt: new Date(),
        closeClaim: true,
      },
      { whenStatusIn: ['in_progress'] },
    );
    expect(await stored()).toBe(deadlineAt.toISOString());
    await harness.pool.query(
      `UPDATE tier SET bridge_attempt_deadline_ms = 10800000 WHERE owner_user_id = $1 AND key = 'overnight'`,
      [alice.userId],
    );
  });

  it('stores a null requested_max_tokens for a client that sent none', async () => {
    const row = await claimOk(alice, newName('agent'), { maxTokens: null });
    expect(row.requestedMaxTokens).toBeNull();
  });

  describe('a lost claim race raises no database error', () => {
    /** The database's rolled-back transaction count after every backend that took part has
     * exited (a backend flushes its statistics when it exits). */
    const rollbacks = async (): Promise<number> => {
      await harness.pool.query('SELECT pg_stat_force_next_flush()');
      const res = await harness.pool.query<{ n: number }>(
        `SELECT xact_rollback::int AS n FROM pg_stat_database WHERE datname = current_database()`,
      );
      return res.rows[0]!.n;
    };

    /** Eight identical claims on eight connections; the pool is ended so every backend flushes. */
    const race = async (
      agent: string,
      key: string,
      count = 8,
      over: ClaimOptions = {},
    ): Promise<{ results: BridgeClaimResult[]; rolledBack: number }> => {
      const racePool = dedicatedPool({ max: count });
      const racePort = buildPersistencePort(drizzle(racePool));
      const before = await rollbacks();
      const results = await Promise.all(
        Array.from({ length: count }, () =>
          racePort.bridge.claim(
            alice.principal,
            claimInput(agent, { key, ...over }),
            () => undefined,
          ),
        ),
      );
      await racePool.end();
      return { results, rolledBack: (await rollbacks()) - before };
    };

    it('eight concurrent identical claims insert one row and seven return lost, with no rolled-back transaction', async () => {
      await ensureTier(alice);
      // A rolled-back transaction is what a plain INSERT that catches 23505 leaves behind (one
      // per loser). Other sessions on a shared database may add a stray rollback, so a clean
      // race is searched for among a few; the mutation this guards against rolls back at least
      // seven in EVERY race and can never produce a clean one.
      let clean = false;
      for (let attempt = 0; attempt < 4 && !clean; attempt += 1) {
        const agent = newName('agent');
        const { results, rolledBack } = await race(agent, newKey());
        expect(results.filter((r) => 'row' in r)).toHaveLength(1);
        expect(results.filter(isLost)).toHaveLength(7);
        expect(await jobsOf(alice, agent)).toBe(1);
        clean = rolledBack === 0;
      }
      expect(clean).toBe(true);
    });

    it('the loser of a race that leaves the agent exactly at its cap is attached to the winner, not refused', async () => {
      await ensureTier(alice);
      const agent = newName('agent');
      const cap = { maxOpenPerAgent: 3 };
      await claimOk(alice, agent, { limits: cap });
      await claimOk(alice, agent, { limits: cap });
      const { results } = await race(agent, newKey(), 4, { limits: cap });
      expect(results.filter((r) => 'row' in r)).toHaveLength(1);
      expect(results.filter(isLost)).toHaveLength(3);
      expect(results.filter((r) => 'refused' in r)).toHaveLength(0);
    });
  });

  describe('the per-agent cap', () => {
    it('two concurrent claims at cap - 1 admit one and refuse the other with BRIDGE_RETRY_AFTER_S', async () => {
      await ensureTier(alice);
      const agent = newName('agent');
      const cap = { maxOpenPerAgent: 3 };
      await claimOk(alice, agent, { limits: cap });
      await claimOk(alice, agent, { limits: cap });

      const racePool = dedicatedPool({ max: 2 });
      const racePort = buildPersistencePort(drizzle(racePool));
      const results = await Promise.all(
        [0, 1].map(() =>
          racePort.bridge.claim(
            alice.principal,
            claimInput(agent, { limits: cap }),
            () => undefined,
          ),
        ),
      );
      expect(results.filter((r) => 'row' in r)).toHaveLength(1);
      const refused = results.filter((r) => 'refused' in r);
      expect(refused).toHaveLength(1);
      expect(refusalOf(refused[0]!)).toEqual({
        refused: 'bridge_capacity',
        retryAfterS: runtime.retryAfterS,
      });
      expect(await jobsOf(alice, agent)).toBe(3);
    });

    it('eight concurrent claims for eight different requests at cap - 1 admit exactly one', async () => {
      // The same guarantee under wider contention: only the advisory lock makes the count and the
      // insert one step, so without it several of eight racers would all see "below the cap".
      await ensureTier(alice);
      const agent = newName('agent');
      const cap = { maxOpenPerAgent: 3 };
      await claimOk(alice, agent, { limits: cap });
      await claimOk(alice, agent, { limits: cap });

      const racePool = dedicatedPool({ max: 8 });
      const racePort = buildPersistencePort(drizzle(racePool));
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          racePort.bridge.claim(
            alice.principal,
            claimInput(agent, { limits: cap }),
            () => undefined,
          ),
        ),
      );
      expect(results.filter((r) => 'row' in r)).toHaveLength(1);
      expect(results.filter((r) => 'refused' in r)).toHaveLength(7);
      expect(await jobsOf(alice, agent)).toBe(3);
    });

    it("counts only the agent's non-terminal bridged rows: a terminal row, another agent's, another owner's and an api job never count", async () => {
      await ensureTier(alice);
      await ensureTier(bob);
      const agent = newName('agent');
      const cap = { maxOpenPerAgent: 2 };
      const first = await claimOk(alice, agent, { limits: cap });
      await claimOk(alice, agent, { limits: cap });
      // At the cap now.
      expect(
        refusalOf(
          await port.bridge.claim(
            alice.principal,
            claimInput(agent, { limits: cap }),
            () => undefined,
          ),
        ),
      ).toMatchObject({ refused: 'bridge_capacity' });

      // Rows that are not this agent's non-terminal bridged work never count against it.
      await claimOk(alice, newName('other-agent'), { limits: cap });
      await claimOk(bob, agent, { limits: cap });
      await port.batchJobs.insert(alice.principal, claimInput(agent).job); // an `api` job
      expect(
        refusalOf(
          await port.bridge.claim(
            alice.principal,
            claimInput(agent, { limits: cap }),
            () => undefined,
          ),
        ),
      ).toMatchObject({ refused: 'bridge_capacity' });

      // A terminal row frees its place at once, its claim still open or not.
      await makeTerminal(first.id);
      const admitted = await port.bridge.claim(
        alice.principal,
        claimInput(agent, { limits: cap }),
        () => undefined,
      );
      expect(rowOf(admitted).agentId).toBe(agent);
    });
  });

  describe('the resubmission cap counts only closed claims', () => {
    it('four concurrent claims on one key, slots 0-3, are all admitted at the defaults', async () => {
      await ensureTier(alice);
      const agent = newName('agent');
      const key = newKey();
      const racePool = dedicatedPool({ max: 4 });
      const racePort = buildPersistencePort(drizzle(racePool));
      const results = await Promise.all(
        [0, 1, 2, 3].map((slot) =>
          racePort.bridge.claim(alice.principal, claimInput(agent, { key, slot }), () => undefined),
        ),
      );
      expect(results.map((r) => ('row' in r ? r.row.bridgeSlot : null)).sort()).toEqual([
        0, 1, 2, 3,
      ]);
    });

    /** `count` claims on `key`, each closed, so they are closed claims inside the window. */
    const closedClaims = async (
      agent: string,
      key: string,
      count: number,
    ): Promise<BatchJobRow[]> => {
      const rows: BatchJobRow[] = [];
      for (let i = 0; i < count; i += 1) {
        const row = await claimOk(alice, agent, { key });
        await closeNow(row.id);
        rows.push(row);
      }
      return rows;
    };

    it('with three closed claims inside the window the next claim is refused, and a claim submitted just now gives the 60 s cap', async () => {
      const agent = newName('agent');
      const key = newKey();
      await closedClaims(agent, key, 3);
      const refused = refusalOf(
        await port.bridge.claim(alice.principal, claimInput(agent, { key }), () => undefined),
      );
      expect(refused).toEqual({ refused: 'bridge_capacity', retryAfterS: 60 });
      expect(await jobsOf(alice, agent)).toBe(3); // nothing was written
    });

    it('the refusal names the seconds until the OLDEST counted claim leaves the window', async () => {
      const agent = newName('agent');
      const key = newKey();
      const rows = await closedClaims(agent, key, 3);
      // 30 s before the window ends (a little less by the time the claim runs).
      await backdate(rows[1]!.id, runtime.resubmitWindowMs - 30_000);
      const refused = refusalOf(
        await port.bridge.claim(alice.principal, claimInput(agent, { key }), () => undefined),
      );
      expect(refused.retryAfterS).toBeGreaterThanOrEqual(28);
      expect(refused.retryAfterS).toBeLessThanOrEqual(30);
      // The oldest claim sets the wait, not the newest.
      await backdate(rows[0]!.id, runtime.resubmitWindowMs - 5_000);
      const sooner = refusalOf(
        await port.bridge.claim(alice.principal, claimInput(agent, { key }), () => undefined),
      );
      expect(sooner.retryAfterS).toBeGreaterThanOrEqual(3);
      expect(sooner.retryAfterS).toBeLessThanOrEqual(5);
    });

    it('a claim submitted outside the window never counts', async () => {
      const agent = newName('agent');
      const key = newKey();
      const rows = await closedClaims(agent, key, 3);
      await backdate(rows[0]!.id, runtime.resubmitWindowMs + 60_000);
      const admitted = await port.bridge.claim(
        alice.principal,
        claimInput(agent, { key }),
        () => undefined,
      );
      expect(rowOf(admitted).bridgeKey).toBe(key);
    });

    it('open claims never count, whatever their number', async () => {
      await ensureTier(alice);
      const agent = newName('agent');
      const key = newKey();
      // Three OPEN claims on the key (the resubmission cap is 3): a fourth slot is still admitted.
      for (const slot of [0, 1, 2]) await claimOk(alice, agent, { key, slot });
      const fourth = await port.bridge.claim(
        alice.principal,
        claimInput(agent, { key, slot: 3 }),
        () => undefined,
      );
      expect(rowOf(fourth).bridgeSlot).toBe(3);
    });

    it("another fingerprint, agent or owner never counts toward the key's cap", async () => {
      await ensureTier(bob);
      const agent = newName('agent');
      const key = newKey();
      await closedClaims(agent, key, 3);
      for (const result of [
        await port.bridge.claim(
          alice.principal,
          claimInput(agent, { key: newKey() }),
          () => undefined,
        ),
        await port.bridge.claim(
          alice.principal,
          claimInput(newName('agent'), { key }),
          () => undefined,
        ),
        await port.bridge.claim(bob.principal, claimInput(agent, { key }), () => undefined),
      ]) {
        expect('row' in result).toBe(true);
      }
    });
  });

  describe('slots', () => {
    it('exhausting the slots refuses with BRIDGE_RETRY_AFTER_S, and a held slot answers lost', async () => {
      await ensureTier(alice);
      const agent = newName('agent');
      const key = newKey();
      for (const slot of [0, 1, 2, 3]) await claimOk(alice, agent, { key, slot });

      // The fifth slot does not exist.
      expect(
        refusalOf(
          await port.bridge.claim(
            alice.principal,
            claimInput(agent, { key, slot: 4 }),
            () => undefined,
          ),
        ),
      ).toEqual({ refused: 'bridge_capacity', retryAfterS: runtime.retryAfterS });
      // A slot already held is not new work.
      expect(
        isLost(
          await port.bridge.claim(
            alice.principal,
            claimInput(agent, { key, slot: 0 }),
            () => undefined,
          ),
        ),
      ).toBe(true);
      expect(await jobsOf(alice, agent)).toBe(4);
    });

    it('a slot at or past the cap is refused even when nothing else is open, and a closed claim frees its slot', async () => {
      await ensureTier(alice);
      const agent = newName('agent');
      const key = newKey();
      const two = { identicalSlots: 2 };
      expect(
        refusalOf(
          await port.bridge.claim(
            alice.principal,
            claimInput(agent, { key, slot: 2, limits: two }),
            () => undefined,
          ),
        ),
      ).toMatchObject({ refused: 'bridge_capacity' });

      const zero = await claimOk(alice, agent, { key, slot: 0, limits: two });
      await claimOk(alice, agent, { key, slot: 1, limits: two });
      // Both slots are held: a third claim (any slot) is refused, not lost, once it is new.
      expect(
        refusalOf(
          await port.bridge.claim(
            alice.principal,
            claimInput(agent, { key, slot: 2, limits: two }),
            () => undefined,
          ),
        ),
      ).toMatchObject({ refused: 'bridge_capacity' });
      await closeNow(zero.id);
      const reopened = await port.bridge.claim(
        alice.principal,
        claimInput(agent, { key, slot: 0, limits: two }),
        () => undefined,
      );
      expect(rowOf(reopened).bridgeSlot).toBe(0);
    });
  });

  describe("the tier's drain hint", () => {
    it('is raised at commit by the full horizon and never lowered by a shorter one', async () => {
      const tier = newName('tier');
      await ensureTier(alice, tier);
      await claimOk(alice, newName('agent'), { tier, limits: { drainHorizonMs: 10 * 3_600_000 } });
      const tenHours = (await hintAheadMs(alice, tier)) as number;
      expect(Math.abs(tenHours - 10 * 3_600_000)).toBeLessThan(30_000);

      // A shorter horizon does not lower it...
      await claimOk(alice, newName('agent'), { tier, limits: { drainHorizonMs: 3_600_000 } });
      const after = (await hintAheadMs(alice, tier)) as number;
      expect(after).toBeGreaterThan(9.9 * 3_600_000);
      // ...a longer one raises it.
      await claimOk(alice, newName('agent'), { tier, limits: { drainHorizonMs: 30 * 3_600_000 } });
      expect(Math.abs(((await hintAheadMs(alice, tier)) as number) - 30 * 3_600_000)).toBeLessThan(
        30_000,
      );
    });

    it("moves only the claimed tier's hint, and only the claiming owner's", async () => {
      const tier = newName('tier');
      const other = newName('tier');
      await ensureTier(alice, tier);
      await ensureTier(alice, other);
      await ensureTier(bob, tier);
      await claimOk(alice, newName('agent'), { tier });
      expect(await hintOf(alice, tier)).not.toBeNull();
      expect(await hintOf(alice, other)).toBeNull();
      expect(await hintOf(bob, tier)).toBeNull();
    });

    it('a claim on a tier the owner no longer has still commits (the hint is a hint)', async () => {
      const row = rowOf(
        await port.bridge.claim(
          bob.principal,
          claimInput(newName('agent'), { tier: newName('gone') }),
          () => undefined,
        ),
      );
      expect(row.origin).toBe('bridge');
    });

    it('rollback pin: a throw after the insert, inside the lock, leaves neither the row nor the hint update', async () => {
      const tier = newName('tier');
      await ensureTier(alice, tier);
      // A known earlier hint: the horizon (49 h) WOULD raise it if the update persisted.
      await setHint(alice, `now() + interval '1 hour'`, tier);
      const agent = newName('agent');
      const input = claimInput(agent, { tier });
      let seen: BatchJobRow | null = null;

      const failure: unknown = await port.bridge
        .claim(alice.principal, input, (r) => {
          seen = r;
          throw new Error('the waiter binding failed');
        })
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(seen).not.toBeNull(); // the callback ran after the insert, so the insert happened...
      expect(failure).toBeInstanceOf(BridgePersistenceError); // ...and the failure is sanitized
      expect(await jobsOf(alice, agent)).toBe(0); // ...but rolled back
      const ahead = (await hintAheadMs(alice, tier)) as number;
      expect(ahead).toBeLessThan(3_600_000);
      expect(ahead).toBeGreaterThan(3_000_000);
    });
  });
});

describe('the other bridge accessors (task 4.2)', () => {
  it('stampDelivered stamps once, and only for the owner, only on a bridged row', async () => {
    const agent = newName('agent');
    const row = await claimOk(alice, agent);
    expect(await port.bridge.stampDelivered(bob.principal, row.id)).toBe(false);
    expect(await port.bridge.stampDelivered(alice.principal, row.id)).toBe(true);
    const stamped = (await port.batchJobs.findById(alice.principal, row.id))!.bridgeDeliveredAt;
    expect(stamped).toBeInstanceOf(Date);
    expect(await port.bridge.stampDelivered(alice.principal, row.id)).toBe(false);
    // The first stamp is kept.
    expect((await port.batchJobs.findById(alice.principal, row.id))!.bridgeDeliveredAt).toEqual(
      stamped,
    );
    // An api job carries no claim state: nothing to stamp.
    const api = await port.batchJobs.insert(alice.principal, claimInput(agent).job);
    expect(await port.bridge.stampDelivered(alice.principal, api.id)).toBe(false);
    expect(await port.bridge.stampDelivered(alice.principal, randomUUID())).toBe(false);
  });

  it('closeClaim closes once, only for the owner, only on a bridged row, and the claim stops answering', async () => {
    const agent = newName('agent');
    const key = newKey();
    const row = await claimOk(alice, agent, { key });
    expect(await port.bridge.lookupOpen(alice.principal, agent, [key], 5)).toHaveLength(1);

    expect(await port.bridge.closeClaim(bob.principal, row.id)).toBe(false);
    expect(await port.bridge.closeClaim(alice.principal, row.id)).toBe(true);
    expect(await port.bridge.closeClaim(alice.principal, row.id)).toBe(false);
    expect((await port.batchJobs.findById(alice.principal, row.id))!.bridgeClosedAt).toBeInstanceOf(
      Date,
    );
    expect(await port.bridge.lookupOpen(alice.principal, agent, [key], 5)).toEqual([]);
    // The row and its key remain until the erasure sweep; only the claim closed.
    expect((await port.batchJobs.findById(alice.principal, row.id))!.bridgeKey).toBe(key);

    const api = await port.batchJobs.insert(alice.principal, claimInput(agent).job);
    expect(await port.bridge.closeClaim(alice.principal, api.id)).toBe(false);
  });

  it("openCountForTier counts the owner's open claims on that tier, terminal ones still answering included", async () => {
    const tier = newName('tier');
    await ensureTier(alice, tier);
    await ensureTier(bob, tier);
    const agent = newName('agent');
    const a = await claimOk(alice, agent, { tier });
    const b = await claimOk(alice, agent, { tier });
    await claimOk(alice, agent, { tier: 'overnight' }); // another tier
    await claimOk(bob, agent, { tier }); // another owner
    expect(await port.bridge.openCountForTier(alice.principal, tier)).toBe(2);

    await makeTerminal(a.id); // terminal, claim still open: still answering, still counted
    expect(await port.bridge.openCountForTier(alice.principal, tier)).toBe(2);
    await closeNow(b.id);
    expect(await port.bridge.openCountForTier(alice.principal, tier)).toBe(1);
    expect(await port.bridge.openCountForTier(alice.principal, newName('none'))).toBe(0);
    expect(await port.bridge.openCountForTier(bob.principal, tier)).toBe(1);
  });

  it('raiseDrainHint raises to the later instant, sets an unset hint, and never lowers', async () => {
    const tier = newName('tier');
    await ensureTier(alice, tier);
    await ensureTier(bob, tier);
    const inHours = (h: number): Date => new Date(Date.now() + h * 3_600_000);

    expect(await hintOf(alice, tier)).toBeNull();
    await port.bridge.raiseDrainHint(alice.principal, tier, inHours(5));
    expect(Math.abs(((await hintAheadMs(alice, tier)) as number) - 5 * 3_600_000)).toBeLessThan(
      30_000,
    );
    await port.bridge.raiseDrainHint(alice.principal, tier, inHours(2)); // earlier: ignored
    expect(Math.abs(((await hintAheadMs(alice, tier)) as number) - 5 * 3_600_000)).toBeLessThan(
      30_000,
    );
    await port.bridge.raiseDrainHint(alice.principal, tier, inHours(8));
    expect(Math.abs(((await hintAheadMs(alice, tier)) as number) - 8 * 3_600_000)).toBeLessThan(
      30_000,
    );
    // Another owner's tier of the same key is untouched.
    expect(await hintOf(bob, tier)).toBeNull();
  });

  it('keepDrainHintAhead writes only when the hint is unset or less than aheadMs ahead', async () => {
    const tier = newName('tier');
    await ensureTier(alice, tier);
    await ensureTier(bob, tier);
    const ahead = 2 * 3_600_000;
    const horizon = 49 * 3_600_000;

    // Unset: written.
    expect(await port.bridge.keepDrainHintAhead(alice.principal, tier, ahead, horizon)).toBe(true);
    expect(Math.abs(((await hintAheadMs(alice, tier)) as number) - horizon)).toBeLessThan(30_000);
    // Far enough ahead: not written (so it writes about once per `ahead`).
    const settled = await hintOf(alice, tier);
    expect(await port.bridge.keepDrainHintAhead(alice.principal, tier, ahead, horizon)).toBe(false);
    expect(await hintOf(alice, tier)).toEqual(settled);
    // Less than `ahead` ahead: written again.
    await setHint(alice, `now() + interval '30 minutes'`, tier);
    expect(await port.bridge.keepDrainHintAhead(alice.principal, tier, ahead, horizon)).toBe(true);
    expect(Math.abs(((await hintAheadMs(alice, tier)) as number) - horizon)).toBeLessThan(30_000);
    // Already past: written.
    await setHint(alice, `now() - interval '1 hour'`, tier);
    expect(await port.bridge.keepDrainHintAhead(alice.principal, tier, ahead, horizon)).toBe(true);
    // Another owner's tier of the same key, and a tier that does not exist: nothing to write.
    expect(await hintOf(bob, tier)).toBeNull();
    expect(
      await port.bridge.keepDrainHintAhead(alice.principal, newName('none'), ahead, horizon),
    ).toBe(false);
  });
});

describe('bridge.lookupOpen (task 4.2)', () => {
  it('returns the open claims of the owner, agent and keys, non-terminal first and newest first', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const key = newKey();
    // r1: terminal (claim still open), the NEWEST; r2: non-terminal, older; r3: non-terminal, oldest.
    const r3 = await claimOk(alice, agent, { key, slot: 1 });
    const r2 = await claimOk(alice, agent, { key, slot: 0 });
    const r1 = await claimOk(alice, agent, { key, slot: 2 });
    await makeTerminal(r1.id);
    await backdate(r3.id, 3 * 3_600_000);
    await backdate(r2.id, 2 * 3_600_000);
    await backdate(r1.id, 60_000);

    const found = await port.bridge.lookupOpen(alice.principal, agent, [key], 10);
    expect(found.map((r) => r.id)).toEqual([r2.id, r3.id, r1.id]);
    expect(
      (await port.bridge.lookupOpen(alice.principal, agent, [key], 2)).map((r) => r.id),
    ).toEqual([r2.id, r3.id]);
  });

  it('matches any of the keys (a version change), and nothing for an unknown key or no keys', async () => {
    const agent = newName('agent');
    const current = newKey();
    const previous = newKey();
    const row = await claimOk(alice, agent, { key: previous });
    expect(
      (await port.bridge.lookupOpen(alice.principal, agent, [current, previous], 5)).map(
        (r) => r.id,
      ),
    ).toEqual([row.id]);
    expect(await port.bridge.lookupOpen(alice.principal, agent, [current], 5)).toEqual([]);
    expect(await port.bridge.lookupOpen(alice.principal, agent, [], 5)).toEqual([]);
  });

  it("never returns a closed claim, another agent's, or another owner's", async () => {
    await ensureTier(bob);
    const agent = newName('agent');
    const key = newKey();
    const closed = await claimOk(alice, agent, { key, slot: 0 });
    await closeNow(closed.id);
    const open = await claimOk(alice, agent, { key, slot: 0 });
    await claimOk(alice, newName('other'), { key });
    await claimOk(bob, agent, { key });

    expect(
      (await port.bridge.lookupOpen(alice.principal, agent, [key], 10)).map((r) => r.id),
    ).toEqual([open.id]);
    // Bob reads only his own row for the same agent id and key; a stranger reads nothing.
    expect(await port.bridge.lookupOpen(bob.principal, agent, [key], 10)).toHaveLength(1);
    const stranger = await harness.createTestPrincipal('bridge-claim-stranger');
    expect(await port.bridge.lookupOpen(stranger.principal, agent, [key], 10)).toEqual([]);
  });

  it('identical bodies across owners or agents are distinct claims that never collide', async () => {
    await ensureTier(bob);
    const key = newKey();
    const agent = newName('agent');
    const [a, b, c] = await Promise.all([
      port.bridge.claim(alice.principal, claimInput(agent, { key }), () => undefined),
      port.bridge.claim(bob.principal, claimInput(agent, { key }), () => undefined),
      port.bridge.claim(alice.principal, claimInput(newName('agent'), { key }), () => undefined),
    ]);
    expect([a, b, c].every((r) => 'row' in r)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Task 4.3: a failure of a query that carries the digest reaches nobody with the digest.
// ---------------------------------------------------------------------------------------------

describe('a failed query that carries the digest raises an error without it (task 4.3)', () => {
  /** Everything a failure could print: the error's own text, its serialization, and a full
   * inspection of every property including hidden ones. */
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
    const take = (chunk: unknown): void => {
      lines.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'),
      );
    };
    const restore: Array<() => void> = [];
    for (const stream of [process.stdout, process.stderr]) {
      const original = stream.write.bind(stream);
      stream.write = ((chunk: unknown, ...rest: unknown[]) => {
        take(chunk);
        return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write;
      restore.push(() => {
        stream.write = original as typeof stream.write;
      });
    }
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(
          args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 8 }))).join(' '),
        );
      }),
    );
    try {
      return { value: await body(), logged: lines.join('\n') };
    } finally {
      for (const undo of restore) undo();
      for (const spy of spies) spy.mockRestore();
    }
  }

  const waitFor = async (probe: () => Promise<boolean>, what: string): Promise<void> => {
    for (let i = 0; i < 100; i += 1) {
      if (await probe()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${what}`);
  };

  /** A second connection that holds a lock until `release()`. */
  async function holdLock(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ release: () => Promise<void> }> {
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    opened.push({ end: () => client.end() });
    await client.query('BEGIN');
    await client.query(sql, params);
    return {
      release: async () => {
        await client.query('ROLLBACK').catch(() => undefined);
        await client.end().catch(() => undefined);
      },
    };
  }

  /** The faulty port: ONE connection, a distinctive application name, and a short lock_timeout
   * (or none, for the kill cases). */
  const faultyPort = (
    appName: string,
    lockTimeoutMs: number,
  ): { port: PersistencePort; pool: Pool } => {
    const pool = dedicatedPool({
      max: 1,
      application_name: appName,
      options: `-c lock_timeout=${String(lockTimeoutMs)}`,
    });
    return { port: buildPersistencePort(drizzle(pool)), pool };
  };

  interface Accessor {
    label: string;
    /** Takes the lock this stage of the accessor blocks on. */
    lock: (owner: string, agent: string) => Promise<{ release: () => Promise<void> }>;
    run: (p: PersistencePort, agent: string, key: string) => Promise<unknown>;
  }
  const claimRun = (p: PersistencePort, agent: string, key: string): Promise<unknown> =>
    p.bridge.claim(alice.principal, claimInput(agent, { key }), () => undefined);
  const accessors: Accessor[] = [
    {
      label: 'lookupOpen',
      lock: () => holdLock('LOCK TABLE batch_job IN ACCESS EXCLUSIVE MODE'),
      run: (p, agent, key) => p.bridge.lookupOpen(alice.principal, agent, [key, newKey()], 5),
    },
    {
      label: 'claim, at its advisory lock',
      lock: (owner, agent) => {
        const [ns, k] = bridgeClaimLockKeys(owner, agent);
        return holdLock('SELECT pg_advisory_xact_lock($1::int, $2::int)', [ns, k]);
      },
      run: claimRun,
    },
    {
      // The counts read the table: an ACCESS EXCLUSIVE lock blocks them.
      label: 'claim, at its counts',
      lock: () => holdLock('LOCK TABLE batch_job IN ACCESS EXCLUSIVE MODE'),
      run: claimRun,
    },
    {
      // SHARE mode blocks only writers: the counts read, the INSERT waits.
      label: 'claim, at its INSERT',
      lock: () => holdLock('LOCK TABLE batch_job IN SHARE MODE'),
      run: claimRun,
    },
  ];

  it.each(accessors)(
    '$label: a lock_timeout carries only its SQLSTATE and the digest is in no log line',
    async (acc) => {
      await ensureTier(alice);
      const agent = newName('agent');
      const key = newKey();
      const { port: faulty } = faultyPort(newName('lt'), 300);
      const held = await acc.lock(alice.userId, agent);
      let failure: unknown;
      let logged: string;
      try {
        ({ value: failure, logged } = await capturingLogs(() =>
          acc.run(faulty, agent, key).then(
            () => null,
            (e: unknown) => e,
          ),
        ));
      } finally {
        await held.release();
      }

      expect(failure).toBeInstanceOf(BridgePersistenceError);
      const error = failure as BridgePersistenceError;
      expect(error.code).toBe('55P03'); // lock_not_available
      // It carries the code and nothing else.
      expect(Object.keys(error)).toEqual(['code']);
      expect(error.cause).toBeUndefined();
      const everything = everythingAbout(error);
      for (const secret of [key, alice.userId, agent, 'Failed query', 'params:', 'batch_job']) {
        expect(everything).not.toContain(secret);
      }
      expect(logged).not.toContain(key);
      // Nothing was written by the failed claim.
      expect(await jobsOf(alice, agent)).toBe(0);
    },
  );

  it.each(accessors)(
    '$label: a killed connection carries only its SQLSTATE and the digest is in no log line',
    async (acc) => {
      await ensureTier(alice);
      const agent = newName('agent');
      const key = newKey();
      const appName = newName('kill');
      const { port: faulty, pool } = faultyPort(appName, 0); // no lock_timeout: it waits to be killed
      const held = await acc.lock(alice.userId, agent);
      let failure: unknown;
      let logged: string;
      try {
        ({ value: failure, logged } = await capturingLogs(async () => {
          const pending = acc.run(faulty, agent, key).then(
            () => null,
            (e: unknown) => e,
          );
          // The call is blocked on the held lock: kill its backend from underneath it.
          await waitFor(
            async () =>
              (
                await harness.pool.query(
                  `SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`,
                  [appName],
                )
              ).rowCount === 1,
            `${acc.label} to block`,
          );
          await harness.pool.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1`,
            [appName],
          );
          return pending;
        }));
      } finally {
        await held.release();
      }
      void pool;

      expect(failure).toBeInstanceOf(BridgePersistenceError);
      const error = failure as BridgePersistenceError;
      // A killed backend reports admin_shutdown; a connection already gone when drizzle rolls
      // back reports no code, which is the fixed fallback. Either is only a code.
      expect(['57P01', 'XX000']).toContain(error.code);
      expect(Object.keys(error)).toEqual(['code']);
      expect(error.cause).toBeUndefined();
      const everything = everythingAbout(error);
      for (const secret of [key, alice.userId, agent, 'Failed query', 'params:', 'batch_job']) {
        expect(everything).not.toContain(secret);
      }
      expect(logged).not.toContain(key);
      expect(await jobsOf(alice, agent)).toBe(0);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// Task 4.4: the instance-level maintenance accessors. They read and write across owners, so
// every assertion is about the ids a test created (other suites' rows may share the database),
// and each row's age is set by back-dating its own columns.
// ---------------------------------------------------------------------------------------------

const GRACE_MS = runtime.redeliveryGraceMs;
const TTL_MS = runtime.claimTtlMs;
const WINDOW_MS = runtime.resubmitWindowMs;
const RELEASE_MS = runtime.submissionUnknownMs;
const MIN = 60_000;

interface RowState {
  id: string;
  status: string;
  origin: string;
  bridge_key: string | null;
  bridge_slot: number | null;
  requested_max_tokens: number | null;
  tier_assigned: string | null;
  agent_id: string;
  upstream_batch_id: string | null;
  cancel_requested: boolean;
  bridge_closed_at: Date | null;
  bridge_delivered_at: Date | null;
  bridge_echo_unverified: boolean;
}
const stateOf = async (id: string): Promise<RowState> =>
  (await harness.pool.query<RowState>(`SELECT * FROM batch_job WHERE id = $1`, [id])).rows[0]!;

interface TerminalOptions {
  status?: string;
  /** How long ago the job turned terminal. */
  terminalAgoMs?: number;
  /** How long ago it was delivered; null (the default) = never. */
  deliveredAgoMs?: number | null;
  /** How far in the future the upstream's retention ends; null (the default) = unknown. */
  resultsExpireInMs?: number | null;
  completed?: number;
  failed?: number;
}
const terminalize = (id: string, o: TerminalOptions = {}): Promise<unknown> =>
  harness.pool.query(
    `UPDATE batch_job SET
       status = $2,
       terminal_at = now() - ($3::double precision * interval '1 millisecond'),
       settled_cost_micros = 0,
       completed_count = $4,
       failed_count = $5,
       bridge_delivered_at = CASE WHEN $6::double precision IS NULL THEN NULL
         ELSE now() - ($6::double precision * interval '1 millisecond') END,
       results_expire_at = CASE WHEN $7::double precision IS NULL THEN NULL
         ELSE now() + ($7::double precision * interval '1 millisecond') END
     WHERE id = $1`,
    [
      id,
      o.status ?? 'completed',
      o.terminalAgoMs ?? 0,
      o.completed ?? 1,
      o.failed ?? 0,
      o.deliveredAgoMs ?? null,
      o.resultsExpireInMs ?? null,
    ],
  );
const setStatus = (id: string, status: string): Promise<unknown> =>
  harness.pool.query(`UPDATE batch_job SET status = $2 WHERE id = $1`, [id, status]);
const setUpstream = (id: string, upstreamId: string | null, unverified = false): Promise<unknown> =>
  harness.pool.query(
    `UPDATE batch_job SET upstream_batch_id = $2, bridge_echo_unverified = $3 WHERE id = $1`,
    [id, upstreamId, unverified],
  );
const setClosedAgo = (id: string, agoMs: number): Promise<unknown> =>
  harness.pool.query(
    `UPDATE batch_job SET bridge_closed_at = now() - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
    [id, agoMs],
  );
const sweepNow = (): Date => new Date();

/** A closed claim holding `key`, closed `closedAgoMs` ago and submitted ten seconds before that. */
async function closedClaim(
  owner: TestPrincipal,
  agent: string,
  key: string,
  closedAgoMs: number,
  slot = 0,
): Promise<BatchJobRow> {
  const row = await claimOk(owner, agent, { key, slot });
  await makeTerminal(row.id, 'failed');
  await backdate(row.id, closedAgoMs + 10_000);
  await setClosedAgo(row.id, closedAgoMs);
  return row;
}

describe('bridgeLaneRows (task 4.4)', () => {
  it('returns non-terminal bridged rows of every owner, never-polled first and then longest-unpolled', async () => {
    const agentA = newName('agent');
    const agentB = newName('agent');
    const never = await claimOk(alice, agentA);
    const older = await claimOk(alice, agentA);
    const newer = await claimOk(bob, agentB);
    const done = await claimOk(alice, agentA);
    await makeTerminal(done.id);
    await harness.pool.query(
      `UPDATE batch_job SET last_polled_at = now() - interval '2 hours' WHERE id = $1`,
      [older.id],
    );
    await harness.pool.query(
      `UPDATE batch_job SET last_polled_at = now() - interval '1 minute' WHERE id = $1`,
      [newer.id],
    );

    const rows = await harness.maintenance.batchJobs.bridgeLaneRows(10_000);
    const mine = rows.filter((r) => [never.id, older.id, newer.id, done.id].includes(r.id));
    expect(mine.map((r) => r.id)).toEqual([never.id, older.id, newer.id]);
    // Each row carries its own owner, so the lane can derive the principal from it.
    expect(new Map(mine.map((r) => [r.id, r.ownerUserId]))).toEqual(
      new Map([
        [never.id, alice.userId],
        [older.id, alice.userId],
        [newer.id, bob.userId],
      ]),
    );
    // A terminal row never appears.
    expect(rows.map((r) => r.id)).not.toContain(done.id);
  });

  it('excludes /v1/batches rows, is bounded by its limit, and a limit of 0 reads nothing', async () => {
    const agent = newName('agent');
    await ensureTier(alice);
    const api = await port.batchJobs.insert(alice.principal, claimInput(agent).job);
    const rows = await harness.maintenance.batchJobs.bridgeLaneRows(10_000);
    expect(rows.map((r) => r.id)).not.toContain(api.id);
    expect(rows.every((r) => r.origin === 'bridge')).toBe(true);

    await claimOk(alice, agent);
    await claimOk(alice, agent);
    expect((await harness.maintenance.batchJobs.bridgeLaneRows(1)).length).toBe(1);
    expect(await harness.maintenance.batchJobs.bridgeLaneRows(0)).toEqual([]);
  });

  it('is served by the lane index: the query shape and ordering use batch_job_bridge_lane_idx', async () => {
    const client = await harness.pool.connect();
    try {
      await client.query('SET enable_seqscan = off');
      const plan = await client.query<Record<string, string>>(
        `EXPLAIN SELECT * FROM batch_job
          WHERE origin = $1 AND status NOT IN ('completed', 'failed', 'expired', 'cancelled')
          ORDER BY last_polled_at ASC NULLS FIRST, id ASC LIMIT 5`,
        ['bridge'],
      );
      expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(
        'batch_job_bridge_lane_idx',
      );
    } finally {
      await client.query('RESET enable_seqscan').catch(() => undefined);
      client.release();
    }
  });
});

describe('bridgeCloseExpiredClaims (task 4.4)', () => {
  const close = (now = sweepNow()) =>
    harness.maintenance.batchJobs.bridgeCloseExpiredClaims(now, GRACE_MS, TTL_MS);
  const closedIds = (closed: Array<{ id: string }>): string[] => closed.map((c) => c.id);

  it('closes a delivered claim only past the redelivery grace, and an undelivered one only past its TTL', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const deliveredInside = await claimOk(alice, agent);
    const deliveredPast = await claimOk(alice, agent);
    const neverInside = await claimOk(alice, agent);
    const neverPast = await claimOk(alice, agent);
    await terminalize(deliveredInside.id, {
      terminalAgoMs: 20 * MIN,
      deliveredAgoMs: GRACE_MS - MIN,
    });
    await terminalize(deliveredPast.id, {
      terminalAgoMs: 40 * MIN,
      deliveredAgoMs: GRACE_MS + MIN,
    });
    await terminalize(neverInside.id, { terminalAgoMs: TTL_MS - MIN });
    await terminalize(neverPast.id, { terminalAgoMs: TTL_MS + MIN });

    const stamp = new Date(Date.now() + 1_000);
    const closed = await close(stamp);
    expect(
      closedIds(closed)
        .filter((id) =>
          [deliveredInside.id, deliveredPast.id, neverInside.id, neverPast.id].includes(id),
        )
        .sort(),
    ).toEqual([deliveredPast.id, neverPast.id].sort());
    expect((await stateOf(deliveredInside.id)).bridge_closed_at).toBeNull();
    expect((await stateOf(neverInside.id)).bridge_closed_at).toBeNull();
    // Stamped with the caller's instant.
    expect((await stateOf(deliveredPast.id)).bridge_closed_at?.toISOString()).toBe(
      stamp.toISOString(),
    );
    expect((await stateOf(neverPast.id)).bridge_closed_at?.toISOString()).toBe(stamp.toISOString());
  });

  it('a delivered claim answers the grace after DELIVERY, not after the terminal transition', async () => {
    await ensureTier(alice);
    const row = await claimOk(alice, newName('agent'));
    // Terminal a full TTL ago, but delivered a minute ago: still inside its grace.
    await terminalize(row.id, { terminalAgoMs: TTL_MS + MIN, deliveredAgoMs: MIN });
    expect(closedIds(await close())).not.toContain(row.id);
    expect((await stateOf(row.id)).bridge_closed_at).toBeNull();
  });

  it("caps both windows at the upstream's retention (results_expire_at)", async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const undeliveredCapped = await claimOk(alice, agent);
    const deliveredCapped = await claimOk(alice, agent);
    const undeliveredFarRetention = await claimOk(alice, agent);
    const retentionPast = await claimOk(alice, agent);
    // Undelivered, an hour old (far inside its TTL), but retention ended a minute ago.
    await terminalize(undeliveredCapped.id, { terminalAgoMs: 60 * MIN, resultsExpireInMs: -MIN });
    // Delivered a minute ago (inside its grace), retention ended a minute ago.
    await terminalize(deliveredCapped.id, {
      terminalAgoMs: 30 * MIN,
      deliveredAgoMs: MIN,
      resultsExpireInMs: -MIN,
    });
    // A later retention never EXTENDS a window.
    await terminalize(undeliveredFarRetention.id, {
      terminalAgoMs: TTL_MS + MIN,
      resultsExpireInMs: 100 * 3_600_000,
    });
    // Retention still ahead, nothing else due: stays.
    await terminalize(retentionPast.id, {
      terminalAgoMs: 60 * MIN,
      resultsExpireInMs: 100 * 3_600_000,
    });

    const ids = [
      undeliveredCapped.id,
      deliveredCapped.id,
      undeliveredFarRetention.id,
      retentionPast.id,
    ];
    const closed = closedIds(await close()).filter((id) => ids.includes(id));
    expect(closed.sort()).toEqual(
      [undeliveredCapped.id, deliveredCapped.id, undeliveredFarRetention.id].sort(),
    );
    expect((await stateOf(retentionPast.id)).bridge_closed_at).toBeNull();
  });

  it('reports whether each closed claim had an undelivered successful item', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const paidNobodyGot = await claimOk(alice, agent); // completed, 1 ok item, never delivered
    const delivered = await claimOk(alice, agent); // completed, 1 ok item, delivered
    const itemFailed = await claimOk(alice, agent); // completed, its one item failed
    const noItem = await claimOk(alice, agent); // completed, nothing settled
    const upstreamFailed = await claimOk(alice, agent);
    const expired = await claimOk(alice, agent);
    const cancelled = await claimOk(alice, agent);
    const old = { terminalAgoMs: TTL_MS + 2 * MIN };
    await terminalize(paidNobodyGot.id, old);
    await terminalize(delivered.id, { terminalAgoMs: TTL_MS, deliveredAgoMs: GRACE_MS + MIN });
    await terminalize(itemFailed.id, { ...old, completed: 0, failed: 1 });
    await terminalize(noItem.id, { ...old, completed: 0, failed: 0 });
    await terminalize(upstreamFailed.id, { ...old, status: 'failed', completed: 0 });
    await terminalize(expired.id, { ...old, status: 'expired', completed: 0 });
    await terminalize(cancelled.id, { ...old, status: 'cancelled', completed: 0 });

    const closed = await close();
    const byId = new Map(closed.map((c) => [c.id, c]));
    const flag = (r: BatchJobRow): boolean | undefined => byId.get(r.id)?.undeliveredSuccess;
    expect(flag(paidNobodyGot)).toBe(true);
    for (const r of [delivered, itemFailed, noItem, upstreamFailed, expired, cancelled]) {
      expect(flag(r)).toBe(false);
    }
    // The row carries its owner and provider (the metric's label and the owner-scoped follow-up).
    expect(byId.get(paidNobodyGot.id)).toMatchObject({
      ownerUserId: alice.userId,
      providerId: 'prov-1',
    });
    // Nothing prompt-shaped leaves with it.
    expect(Object.keys(byId.get(paidNobodyGot.id)!).sort()).toEqual(
      ['id', 'ownerUserId', 'providerId', 'undeliveredSuccess'].sort(),
    );
  });

  it('closes a claim once: a second sweep neither returns nor re-stamps it', async () => {
    await ensureTier(alice);
    const row = await claimOk(alice, newName('agent'));
    await terminalize(row.id, { terminalAgoMs: TTL_MS + MIN });
    const first = new Date(Date.now() + 1_000);
    expect(closedIds(await close(first))).toContain(row.id);
    const stamped = (await stateOf(row.id)).bridge_closed_at;
    expect(closedIds(await close(new Date(first.getTime() + 60_000)))).not.toContain(row.id);
    expect((await stateOf(row.id)).bridge_closed_at).toEqual(stamped);
  });

  it('never touches a non-terminal row, an already closed claim or a /v1/batches job, however old', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const live = await claimOk(alice, agent);
    await backdate(live.id, 10 * TTL_MS);
    const alreadyClosed = await claimOk(alice, agent);
    await terminalize(alreadyClosed.id, { terminalAgoMs: 2 * TTL_MS });
    await setClosedAgo(alreadyClosed.id, 3 * MIN);
    const api = await port.batchJobs.insert(alice.principal, claimInput(agent).job);
    await terminalize(api.id, { terminalAgoMs: 2 * TTL_MS });

    const closed = closedIds(await close());
    expect(closed).not.toContain(live.id);
    expect(closed).not.toContain(alreadyClosed.id);
    expect(closed).not.toContain(api.id);
    expect((await stateOf(live.id)).bridge_closed_at).toBeNull();
    expect((await stateOf(api.id)).bridge_closed_at).toBeNull();
    // The earlier close time is untouched.
    const t = (await stateOf(alreadyClosed.id)).bridge_closed_at as Date;
    expect(Date.now() - t.getTime()).toBeLessThan(10 * MIN);
  });

  it('rejects an unusable instant or duration instead of closing everything', async () => {
    const m = harness.maintenance.batchJobs;
    await expect(m.bridgeCloseExpiredClaims(new Date('nope'), GRACE_MS, TTL_MS)).rejects.toThrow(
      TypeError,
    );
    await expect(m.bridgeCloseExpiredClaims(new Date(), -1, TTL_MS)).rejects.toThrow(TypeError);
    await expect(m.bridgeCloseExpiredClaims(new Date(), GRACE_MS, Number.NaN)).rejects.toThrow(
      TypeError,
    );
  });
});

describe('bridgeReleaseUnadopted (task 4.4)', () => {
  const release = (inFlight: ReadonlySet<string> = new Set(), now = sweepNow()) =>
    harness.maintenance.batchJobs.bridgeReleaseUnadopted(now, RELEASE_MS, inFlight);
  const ids = (rows: Array<{ id: string }>): string[] => rows.map((r) => r.id);

  it('closes the claim of a row still unadopted past the window and leaves the row itself alone', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const submitting = await claimOk(alice, agent);
    const unknown = await claimOk(alice, agent);
    const young = await claimOk(alice, agent);
    await setStatus(unknown.id, 'submission_unknown');
    await backdate(submitting.id, RELEASE_MS + MIN);
    await backdate(unknown.id, RELEASE_MS + MIN);
    await backdate(young.id, RELEASE_MS - MIN);

    const stamp = new Date(Date.now() + 1_000);
    const released = await release(new Set(), stamp);
    const mine = released.filter((r) => [submitting.id, unknown.id, young.id].includes(r.id));
    expect(mine.map((r) => r.id).sort()).toEqual([submitting.id, unknown.id].sort());
    // Each carries its owner and provider, and nothing else.
    for (const r of mine) {
      expect(r).toEqual({ id: r.id, ownerUserId: alice.userId, providerId: 'prov-1' });
    }
    for (const id of [submitting.id, unknown.id]) {
      const s = await stateOf(id);
      expect(s.bridge_closed_at?.toISOString()).toBe(stamp.toISOString());
      expect(s.upstream_batch_id).toBeNull();
      expect(s.cancel_requested).toBe(false); // marking an id-echo row is the caller's step
    }
    expect((await stateOf(submitting.id)).status).toBe('submitting');
    expect((await stateOf(unknown.id)).status).toBe('submission_unknown');
    expect((await stateOf(young.id)).bridge_closed_at).toBeNull();
    // The released claim no longer answers a lookup.
    expect(
      await port.bridge.lookupOpen(alice.principal, agent, [submitting.bridgeKey as string], 5),
    ).toEqual([]);
  });

  it('leaves an adopted row, a terminal row and an already closed claim untouched, and returns none', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const adopted = await claimOk(alice, agent);
    const terminal = await claimOk(alice, agent);
    const closed = await claimOk(alice, agent);
    for (const r of [adopted, terminal, closed]) await backdate(r.id, RELEASE_MS + 5 * MIN);
    await setStatus(adopted.id, 'in_progress');
    await setUpstream(adopted.id, `up-${randomUUID()}`);
    await terminalize(terminal.id, { status: 'failed', terminalAgoMs: MIN, completed: 0 });
    await setClosedAgo(closed.id, 4 * MIN);
    const closedAt = (await stateOf(closed.id)).bridge_closed_at;

    const released = ids(await release());
    for (const r of [adopted, terminal, closed]) expect(released).not.toContain(r.id);
    expect((await stateOf(adopted.id)).bridge_closed_at).toBeNull();
    expect((await stateOf(terminal.id)).bridge_closed_at).toBeNull();
    expect((await stateOf(closed.id)).bridge_closed_at).toEqual(closedAt);
  });

  it('skips every id in the in-flight set, whatever its age, and releases it once it leaves the set', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const running = await claimOk(alice, agent);
    const gone = await claimOk(alice, agent);
    await backdate(running.id, 3 * 3_600_000);
    await backdate(gone.id, 3 * 3_600_000);

    const released = ids(await release(new Set([running.id])));
    expect(released).toContain(gone.id);
    expect(released).not.toContain(running.id);
    expect((await stateOf(running.id)).bridge_closed_at).toBeNull();
    expect((await stateOf(running.id)).cancel_requested).toBe(false);
    // Once its create has ended, the window applies.
    expect(ids(await release(new Set()))).toContain(running.id);
    expect((await stateOf(running.id)).bridge_closed_at).not.toBeNull();
  });

  it("skips a row whose open claim carries its owner's recorded cancel: untouched, not returned (U6 Q1)", async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const cancelled = await claimOk(alice, agent);
    const cancelledUnknown = await claimOk(alice, agent);
    const plain = await claimOk(alice, agent);
    await setStatus(cancelledUnknown.id, 'submission_unknown');
    for (const r of [cancelled, cancelledUnknown, plain])
      await backdate(r.id, RELEASE_MS + 5 * MIN);
    // The owner's cancel, recorded the way the port records it.
    for (const r of [cancelled, cancelledUnknown]) {
      expect(
        (await port.batchJobs.update(alice.principal, r.id, { cancelRequested: true }))
          ?.cancelRequested,
      ).toBe(true);
    }

    const released = ids(await release());
    expect(released).toContain(plain.id);
    for (const r of [cancelled, cancelledUnknown]) {
      expect(released).not.toContain(r.id);
      const s = await stateOf(r.id);
      expect(s.bridge_closed_at).toBeNull();
      expect(s.cancel_requested).toBe(true);
    }
    // Running it again changes nothing for them.
    expect(ids(await release())).not.toContain(cancelled.id);
  });

  it('never touches a /v1/batches job, which carries no claim state and would fail its CHECK', async () => {
    const agent = newName('agent');
    await ensureTier(alice);
    const api = await port.batchJobs.insert(alice.principal, claimInput(agent).job);
    await backdate(api.id, 5 * 3_600_000);
    const released = await release();
    expect(ids(released)).not.toContain(api.id);
    expect((await stateOf(api.id)).bridge_closed_at).toBeNull();
  });

  it('works across owners: each released row reports its own owner', async () => {
    await ensureTier(alice);
    await ensureTier(bob);
    const a = await claimOk(alice, newName('agent'));
    const b = await claimOk(bob, newName('agent'));
    await backdate(a.id, RELEASE_MS + MIN);
    await backdate(b.id, RELEASE_MS + MIN);
    const released = await release();
    expect(released.find((r) => r.id === a.id)?.ownerUserId).toBe(alice.userId);
    expect(released.find((r) => r.id === b.id)?.ownerUserId).toBe(bob.userId);
  });
});

describe('bridgeEraseDigests (task 4.4)', () => {
  const erase = (now = sweepNow()) =>
    harness.maintenance.batchJobs.bridgeEraseDigests(now, WINDOW_MS);

  it('NULLs the digest of a claim closed longer than the window, keeps the row and its metadata, and frees the key', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const key = newKey();
    const row = await closedClaim(alice, agent, key, WINDOW_MS + 5 * MIN, 2);
    const before = await stateOf(row.id);

    expect(await erase()).toBeGreaterThanOrEqual(1);
    const after = await stateOf(row.id);
    expect(after.bridge_key).toBeNull();
    expect({ ...after, bridge_key: before.bridge_key }).toEqual(before);
    // The key is free: the lookup no longer finds it, and a new claim under it is admitted.
    expect(await port.bridge.lookupOpen(alice.principal, agent, [key], 5)).toEqual([]);
    const fresh = await port.bridge.claim(
      alice.principal,
      claimInput(agent, { key, slot: 2 }),
      () => undefined,
    );
    expect('row' in fresh).toBe(true);
  });

  it('never erases a claim still inside the resubmission window, so the cap still counts it', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const key = newKey();
    // Three closed claims, the oldest closed a minute before the window ends.
    const rows = await Promise.all([
      closedClaim(alice, agent, key, WINDOW_MS - MIN, 0),
      closedClaim(alice, agent, key, WINDOW_MS - 10 * MIN, 1),
      closedClaim(alice, agent, key, WINDOW_MS - 30 * MIN, 2),
    ]);
    await erase();
    for (const r of rows) expect((await stateOf(r.id)).bridge_key).toBe(key);
    const refused = await port.bridge.claim(
      alice.principal,
      claimInput(agent, { key, slot: 0 }),
      () => undefined,
    );
    expect(refusalOf(refused).refused).toBe('bridge_capacity');
    expect(await jobsOf(alice, agent)).toBe(3);

    // Past the window they are erased, and the cap no longer sees them.
    for (const r of rows) {
      await backdate(r.id, WINDOW_MS + 10 * MIN);
      await setClosedAgo(r.id, WINDOW_MS + MIN);
    }
    await erase();
    for (const r of rows) expect((await stateOf(r.id)).bridge_key).toBeNull();
    const admitted = await port.bridge.claim(
      alice.principal,
      claimInput(agent, { key, slot: 0 }),
      () => undefined,
    );
    expect('row' in admitted).toBe(true);
  });

  it('never erases an open claim, whatever its age, and keeps the digest of a row it did not erase', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const open = await claimOk(alice, agent);
    await backdate(open.id, 10 * WINDOW_MS);
    const finished = await claimOk(alice, agent);
    await terminalize(finished.id, { terminalAgoMs: 10 * WINDOW_MS }); // terminal but its claim is still open

    await erase();
    expect((await stateOf(open.id)).bridge_key).toBe(open.bridgeKey);
    expect((await stateOf(finished.id)).bridge_key).toBe(finished.bridgeKey);
  });

  it('erases once: a second sweep reports nothing for the same rows, and an api job is never touched', async () => {
    await ensureTier(alice);
    const agent = newName('agent');
    const row = await closedClaim(alice, agent, newKey(), WINDOW_MS + 5 * MIN);
    const api = await port.batchJobs.insert(alice.principal, claimInput(agent).job);
    const first = await erase();
    expect(first).toBeGreaterThanOrEqual(1);
    expect((await stateOf(row.id)).bridge_key).toBeNull();
    // Whatever else the database holds, this row is not erased a second time.
    const second = await erase();
    expect(second).toBeLessThanOrEqual(first);
    expect((await stateOf(api.id)).bridge_key).toBeNull(); // it never had one
    await expect(
      harness.maintenance.batchJobs.bridgeEraseDigests(new Date('nope'), WINDOW_MS),
    ).rejects.toThrow(TypeError);
  });
});

describe('upstreamIdHeld (task 4.4)', () => {
  const held = (id: string): Promise<boolean> => harness.maintenance.batchJobs.upstreamIdHeld(id);
  const newUpstream = (): string => `up-${randomUUID()}`;

  it('is false for an id no row holds, and for an empty id', async () => {
    expect(await held(newUpstream())).toBe(false);
    expect(await held('')).toBe(false);
  });

  it('is true for an id held by a non-terminal row, whether its echo flag is set or clear', async () => {
    await ensureTier(alice);
    const flagged = await claimOk(alice, newName('agent'));
    const clear = await claimOk(alice, newName('agent'));
    const a = newUpstream();
    const b = newUpstream();
    await setStatus(flagged.id, 'in_progress');
    await setUpstream(flagged.id, a, true);
    await setStatus(clear.id, 'in_progress');
    await setUpstream(clear.id, b, false);
    expect(await held(a)).toBe(true);
    expect(await held(b)).toBe(true);
  });

  it('is true for a terminal row whose echo flag is clear, and for any /v1/batches row', async () => {
    await ensureTier(alice);
    const terminalClear = await claimOk(alice, newName('agent'));
    const id = newUpstream();
    await terminalize(terminalClear.id);
    await setUpstream(terminalClear.id, id, false);
    expect(await held(id)).toBe(true);

    const agent = newName('agent');
    const liveApi = await port.batchJobs.insert(alice.principal, claimInput(agent).job);
    const doneApi = await port.batchJobs.insert(alice.principal, claimInput(agent).job);
    const liveId = newUpstream();
    const doneId = newUpstream();
    await setStatus(liveApi.id, 'in_progress');
    await setUpstream(liveApi.id, liveId);
    await terminalize(doneApi.id);
    await setUpstream(doneApi.id, doneId);
    expect(await held(liveId)).toBe(true);
    expect(await held(doneId)).toBe(true);
  });

  it.each([
    [
      'failed submit_unresolved (the echo failed)',
      { status: 'failed', errorKind: 'submit_unresolved' },
    ],
    ['expired (the job ended before an echo was read)', { status: 'expired' }],
    ['failed with no item (the upstream ended it failed)', { status: 'failed' }],
    [
      'failed provider_missing (the provider row was deleted)',
      { status: 'failed', errorKind: 'provider_missing' },
    ],
    ['completed whose echo never read', { status: 'completed' }],
    ['cancelled', { status: 'cancelled' }],
  ])(
    'does not hold an id kept by a terminal row whose echo never verified: %s',
    async (_label, o) => {
      await ensureTier(alice);
      const row = await claimOk(alice, newName('agent'));
      const id = newUpstream();
      await terminalize(row.id, { status: o.status, completed: 0 });
      if ('errorKind' in o) {
        await harness.pool.query(`UPDATE batch_job SET error_kind = $2 WHERE id = $1`, [
          row.id,
          o.errorKind,
        ]);
      }
      await setUpstream(row.id, id, true);
      expect(await held(id)).toBe(false);
    },
  );

  it('holds while ANY other row holds the id: a terminal unverified row never masks a live one', async () => {
    await ensureTier(alice);
    await ensureTier(bob);
    const dead = await claimOk(alice, newName('agent'));
    const live = await claimOk(bob, newName('agent'));
    const id = newUpstream();
    await terminalize(dead.id, { status: 'failed', completed: 0 });
    await setUpstream(dead.id, id, true);
    expect(await held(id)).toBe(false);
    await setStatus(live.id, 'in_progress');
    await setUpstream(live.id, id, true); // non-terminal: holds even with the flag set
    expect(await held(id)).toBe(true);
  });

  it('is instance-wide and answers only a boolean: another tenant’s row is visible as "held", never as a row, id or owner', async () => {
    await ensureTier(bob);
    const row = await claimOk(bob, newName('agent'));
    const id = newUpstream();
    await setStatus(row.id, 'in_progress');
    await setUpstream(row.id, id);
    // No principal is involved: the answer is the same for everyone.
    const answer = await held(id);
    expect(answer).toBe(true);
    expect(typeof answer).toBe('boolean');
    expect(JSON.stringify(answer)).toBe('true');
    expect(
      (harness.maintenance.batchJobs as unknown as Record<string, unknown>)['findById'],
    ).toBeUndefined();
  });
});

describe('identical keys of two owners, or two agents of one owner, never meet (task 4.4)', () => {
  it('each keeps its own open claim, and the digest erased from one never reaches the other', async () => {
    await ensureTier(alice);
    await ensureTier(bob);
    const key = newKey();
    const agentX = newName('agent');
    const agentY = newName('agent');
    const mineX = await claimOk(alice, agentX, { key });
    const mineY = await claimOk(alice, agentY, { key });
    const bobs = await claimOk(bob, agentX, { key });

    for (const [owner, agent, row] of [
      [alice, agentX, mineX],
      [alice, agentY, mineY],
      [bob, agentX, bobs],
    ] as const) {
      expect(
        (await port.bridge.lookupOpen(owner.principal, agent, [key], 10)).map((r) => r.id),
      ).toEqual([row.id]);
    }
    // Erasing Alice-X's closed claim leaves the others' digests and claims alone.
    await terminalize(mineX.id, { terminalAgoMs: 3 * WINDOW_MS });
    await setClosedAgo(mineX.id, 2 * WINDOW_MS);
    await harness.maintenance.batchJobs.bridgeEraseDigests(sweepNow(), WINDOW_MS);
    expect((await stateOf(mineX.id)).bridge_key).toBeNull();
    expect((await stateOf(mineY.id)).bridge_key).toBe(key);
    expect((await stateOf(bobs.id)).bridge_key).toBe(key);
    expect(
      (await port.bridge.lookupOpen(bob.principal, agentX, [key], 10)).map((r) => r.id),
    ).toEqual([bobs.id]);
  });
});
