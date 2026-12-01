// add-bridge-dashboard: the operating view's statements, rendered without a database
// (`.toSQL()` only renders; the pool is lazy and never connects). The behaviour is asserted on
// the real engine in `test/analytics/bridge-insights.e2e-spec.ts`; this pins the SHAPE, so a
// dropped predicate or a selected digest fails fast.
import {
  BATCH_JOB_NON_TERMINAL_STATUSES,
  BATCH_JOB_TERMINAL_STATUSES,
  BRIDGE_ESTIMATE_PRICE_SOURCES,
  BRIDGE_HELD_ENTRY_CAP,
  BRIDGE_WAIT_ENTRY_CAP,
} from '@polyrouter/shared';
import { userPrincipal } from '@polyrouter/shared/server';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { BridgePersistenceError } from '../bridge/bridge-persistence-error';
import {
  buildBridgeCharges,
  buildBridgeEconomics,
  buildBridgeFacts,
  buildBridgeHeld,
  buildBridgeSuperseded,
  buildBridgeUndelivered,
  buildBridgeWait,
  createBridgeInsightsAccessor,
} from './bridge-insights.queries';
import type { Db } from './database.internal';

const db = drizzle(new Pool({ connectionString: 'postgresql://unused:unused@localhost:9/unused' }));
const principal = userPrincipal('owner-1');

const quoted = (statuses: readonly string[]): string => statuses.map((s) => `'${s}'`).join(', ');

/** The statement's select list: everything before the table it reads. */
const selected = (sql: string): string => sql.slice(0, sql.indexOf(' from "batch_job"'));

/** The anti-join's subquery (D20): the owner's next attempt of the row's turn, a row from before
 * the walk being its own turn. */
const SUCCESSOR =
  'select "id" from "batch_job" "successor" where ("successor"."owner_user_id" = "batch_job"."owner_user_id" and "successor"."bridge_turn_id" = coalesce("batch_job"."bridge_turn_id", "batch_job"."id") and "successor"."bridge_attempt" = coalesce("batch_job"."bridge_attempt", 1) + 1)';

describe('the held statement (design D2)', () => {
  const q = buildBridgeHeld(db, principal).toSQL();

  it('is owner-scoped and bridge-only, over open claims', () => {
    expect(q.sql).toContain('"batch_job"."owner_user_id" = $');
    expect(q.sql).toContain('"batch_job"."origin" = $');
    expect(q.sql).toContain('"batch_job"."bridge_closed_at" is null');
    expect(q.params).toEqual(expect.arrayContaining(['owner-1', 'bridge']));
  });

  it('mentions the digest only as a nullness predicate, and no claim column in the answer', () => {
    expect(q.sql.match(/bridge_key/g)).toHaveLength(1);
    expect(q.sql).toContain('"batch_job"."bridge_key" is not null');
    expect(selected(q.sql)).not.toMatch(/bridge_key|bridge_slot|bridge_closed_at/);
    // The only things bound: the owner, the origin and the limit.
    expect(q.params).toEqual(['owner-1', 'bridge', BRIDGE_HELD_ENTRY_CAP + 1]);
  });

  it('builds its status lists from the shared ones', () => {
    expect(q.sql).toContain(`IN (${quoted(BATCH_JOB_NON_TERMINAL_STATUSES)})`);
    expect(q.sql).toContain(`IN (${quoted(BATCH_JOB_TERMINAL_STATUSES)})`);
  });

  it('cuts the list at the cap plus one, with the totals taken over every group', () => {
    expect(BRIDGE_HELD_ENTRY_CAP + 1).toBe(21);
    expect(q.sql).toMatch(/limit \$\d+$/);
    expect(q.params.at(-1)).toBe(21);
    // One window per total: evaluated after the grouping, before the limit.
    expect(selected(q.sql).match(/over \(\)/g)).toHaveLength(6);
  });

  it('leaves a hop-due head out of the jobs waiting to be collected', () => {
    expect(q.sql).toContain('"batch_job"."bridge_hop_due_at" is null');
    expect(q.sql).toContain('"batch_job"."bridge_hop_due_at" is not null');
  });
});

const RANGE = {
  from: new Date('2026-11-25T00:00:00.000Z'),
  to: new Date('2026-12-02T00:00:00.000Z'),
};

describe('the wait statement (design D3)', () => {
  const q = buildBridgeWait(db, principal, RANGE).toSQL();

  it('ranges over the owner’s bridged jobs by their submission, and selects no digest', () => {
    expect(q.sql).toContain('"batch_job"."owner_user_id" = $');
    expect(q.sql).toContain('"batch_job"."submitted_at" >= $');
    expect(q.sql).toContain('"batch_job"."submitted_at" < $');
    expect(q.sql).not.toMatch(/bridge_key|bridge_slot|bridge_closed_at/);
    expect(q.params).toEqual([
      'owner-1',
      'bridge',
      RANGE.from.toISOString(),
      RANGE.to.toISOString(),
      BRIDGE_WAIT_ENTRY_CAP + 1,
    ]);
  });

  it('takes the percentiles over completed jobs only', () => {
    expect(q.sql).toMatch(/percentile_cont\(0\.5\) within group/);
    expect(q.sql).toMatch(/percentile_cont\(0\.9\) within group/);
    expect(q.sql.match(/filter \(where "batch_job"\."status" = 'completed'\)/g)).toHaveLength(4);
    expect(q.sql).toContain(`'cancelled' and "batch_job"."error_kind" = 'bridge_deadline'`);
  });
});

describe('the economics statement (design D6)', () => {
  const q = buildBridgeEconomics(db, principal, RANGE).toSQL();

  it('ranges over the owner’s bridged jobs by their submission, and reads no ledger', () => {
    expect(q.sql).toContain('"batch_job"."owner_user_id" = $');
    expect(q.sql).toContain('"batch_job"."submitted_at" >= $');
    expect(q.sql).toContain('"batch_job"."submitted_at" < $');
    expect(q.sql).not.toMatch(/request_log|bridge_key|bridge_slot|bridge_closed_at/);
    expect(q.params).toEqual([
      'owner-1',
      'bridge',
      RANGE.from.toISOString(),
      RANGE.to.toISOString(),
    ]);
  });

  it('sums only completed turns that stored an estimate, and the estimate sources of both sides', () => {
    const compared = `"batch_job"."status" = 'completed' and "batch_job"."completed_count" > 0 and "batch_job"."sync_equivalent_micros" is not null`;
    // Drizzle leaves a single-table selection's own columns unqualified.
    expect(q.sql).toContain(`coalesce(sum("settled_cost_micros") filter (where ${compared}), 0)`);
    expect(q.sql).toContain(
      `coalesce(sum("sync_equivalent_micros") filter (where ${compared}), 0)`,
    );
    const estimates = BRIDGE_ESTIMATE_PRICE_SOURCES.map((s) => `'${s}'`).join(', ');
    expect(q.sql).toContain(`"batch_job"."price_source" in (${estimates})`);
    expect(q.sql).toContain(`"batch_job"."sync_price_source" in (${estimates})`);
  });
});

describe('the undelivered-spend statement (design D7)', () => {
  const q = buildBridgeUndelivered(db, principal, RANGE).toSQL();

  it('is owner-scoped on both tables, joined on the job id', () => {
    expect(q.sql).toContain('"batch_job"."owner_user_id" = $');
    expect(q.sql).toContain('"request_log"."batch_id" = "batch_job"."id"');
    expect(q.sql).toContain('"request_log"."owner_user_id" = "batch_job"."owner_user_id"');
    expect(q.sql).toMatch(/left join "request_log"/);
  });

  it('reads only terminal jobs whose claim closed with no delivery, and selects no digest', () => {
    expect(q.sql).toContain('"batch_job"."terminal_at" is not null');
    expect(q.sql).toContain('"batch_job"."bridge_closed_at" is not null');
    expect(q.sql).toContain('"batch_job"."bridge_delivered_at" is null');
    expect(q.sql).not.toMatch(/bridge_key|bridge_slot/);
    expect(q.params).toEqual([
      'owner-1',
      'bridge',
      RANGE.from.toISOString(),
      RANGE.to.toISOString(),
    ]);
  });

  it('rounds each row as every spend reader does', () => {
    expect(q.sql).toContain('round(coalesce("request_log"."cost", 0) * 1000000)');
    expect(q.sql).toContain('round(coalesce("cost", 0) * 1000000)');
  });

  it('counts a turn at its final attempt only', () => {
    expect(q.sql).toContain(`not exists (${SUCCESSOR})`);
  });

  it('adds the earlier attempts under the parent, summed apart, with the owner on them', () => {
    // A lateral sum per parent: a direct join would repeat the parent's cost once per row.
    expect(q.sql).toContain(
      'from "request_attempt" where ("request_attempt"."request_log_id" = "request_log"."id" and "request_attempt"."owner_user_id" = "batch_job"."owner_user_id")) "earlier_attempts" on true',
    );
    expect(q.sql).toContain('left join lateral');
    expect(q.sql.match(/join "request_attempt"/g)).toBeNull();
  });
});

describe('the superseded-attempt statement (design D20)', () => {
  const q = buildBridgeSuperseded(db, principal, ['job-1', 'job-2']).toSQL();

  it('asks which of the owner’s bridged jobs have a later attempt of their turn', () => {
    expect(q.sql).toContain('"batch_job"."owner_user_id" = $');
    expect(q.sql).toContain('"batch_job"."origin" = $');
    expect(q.sql).toMatch(/"batch_job"\."id" in \(\$\d+, \$\d+\)/);
    expect(q.sql).toContain(`exists (${SUCCESSOR})`);
    expect(q.params).toEqual(['owner-1', 'bridge', 'job-1', 'job-2']);
    expect(q.sql).not.toMatch(/bridge_key|bridge_slot|bridge_closed_at/);
  });
});

describe('the job view’s ledger statement (design D8)', () => {
  const q = buildBridgeCharges(db, principal, ['job-1', 'job-2']).toSQL();

  it('sums the owner’s ledger rows of the ids, per job, rounded per row', () => {
    expect(q.sql).toContain('from "request_log"');
    expect(q.sql).toContain('"request_log"."owner_user_id" = $');
    expect(q.sql).toMatch(/"request_log"\."batch_id" in \(\$\d+, \$\d+\)/);
    expect(q.sql).toContain('round(coalesce("cost", 0) * 1000000)');
    expect(q.sql).toMatch(/group by "request_log"\."batch_id"$/);
    expect(q.params).toEqual(['owner-1', 'job-1', 'job-2']);
  });

  it('calls an amount an estimate only where a charge was computed from estimated usage', () => {
    expect(q.sql).toContain('bool_or("usage_estimated" and coalesce("cost", 0) > 0)');
  });
});

describe('the listing’s facts statement (design D10)', () => {
  const q = buildBridgeFacts(db, principal, ['job-1', 'job-2']).toSQL();

  it('looks up the owner’s bridged jobs by id over an explicit column list', () => {
    expect(q.sql).toContain('"batch_job"."owner_user_id" = $');
    expect(q.sql).toContain('"batch_job"."origin" = $');
    expect(q.sql).toMatch(/"batch_job"\."id" in \(\$\d+, \$\d+\)/);
    expect(q.params).toEqual(['owner-1', 'bridge', 'job-1', 'job-2']);
  });

  it('selects no digest or slot, and reads the claim only as a nullness', () => {
    expect(selected(q.sql)).toContain('"bridge_attempt"');
    expect(q.sql).not.toMatch(/bridge_key|bridge_slot/);
    expect(selected(q.sql).match(/bridge_closed_at/g)).toHaveLength(1);
    // The one mention is the predicate: drizzle leaves a one-table select list unqualified.
    expect(selected(q.sql)).toContain('"bridge_closed_at" is null');
  });

  it('issues no statement for an empty list, as no id-keyed read does', async () => {
    const untouched = new Proxy(
      {},
      {
        get(_t, prop) {
          throw new Error(`the database was touched (${String(prop)})`);
        },
      },
    ) as unknown as Db;
    const accessor = createBridgeInsightsAccessor(untouched);
    await expect(accessor.factsForJobs(principal, [])).resolves.toEqual(new Map());
    await expect(accessor.chargeForJobs(principal, [])).resolves.toEqual(new Map());
    await expect(accessor.supersededAmong(principal, [])).resolves.toEqual(new Set());
  });
});

describe('a failed bridge-insights read carries no query parameter', () => {
  const failing = drizzle({
    query: () =>
      Promise.reject(Object.assign(new Error('boom: params owner-secret'), { code: '57014' })),
  } as unknown as Pool);

  const accessor = createBridgeInsightsAccessor(failing);
  const secret = userPrincipal('owner-secret');

  it.each([
    ['held', () => accessor.held(secret)],
    ['waitByEntry', () => accessor.waitByEntry(secret, RANGE)],
    ['undeliveredSpend', () => accessor.undeliveredSpend(secret, RANGE)],
    ['factsForJobs', () => accessor.factsForJobs(secret, ['job-1'])],
    ['supersededAmong', () => accessor.supersededAmong(secret, ['job-1'])],
    ['chargeForJobs', () => accessor.chargeForJobs(secret, ['job-1'])],
  ] as const)('rejects %s with the SQLSTATE alone', async (_name, read) => {
    const error = await read().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(BridgePersistenceError);
    expect((error as BridgePersistenceError).code).toBe('57014');
    expect((error as Error).message).not.toContain('owner-secret');
    expect((error as Error).message).not.toContain('batch_job');
  });
});
