/**
 * The bridge's operating-view reads (add-bridge-dashboard, design D2, D3, D7, D10): read-only
 * aggregates over the owner's bridged `batch_job` rows and their ledger rows.
 *
 * Two rules hold for every statement here. It carries the ownership predicate (invariant 5), on
 * every table it reads. And it never selects or binds the fingerprint digest, a slot or a claim
 * timestamp: where a claim's state is needed it is a nullness predicate, and the select list is
 * an explicit column list, never the row (invariant 8).
 */
import {
  and,
  asc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  not,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  BATCH_JOB_NON_TERMINAL_STATUSES,
  BATCH_JOB_TERMINAL_STATUSES,
  BRIDGE_ESTIMATE_PRICE_SOURCES,
  BRIDGE_HELD_ENTRY_CAP,
  BRIDGE_WAIT_ENTRY_CAP,
} from '@polyrouter/shared';
import {
  assertUserPrincipal,
  batchJobs,
  ownershipPredicate,
  requestAttempts,
  requestLogs,
  type AnalyticsRange,
  type BridgeInsightsAccessor,
  type Principal,
} from '@polyrouter/shared/server';
import { sanitized } from '../bridge/bridge-persistence-error';
import { microsSum, microsSumIf } from './cost-sql';
import type { Db } from './database.internal';

const statusList = (statuses: readonly string[]): SQL =>
  sql.raw(statuses.map((s) => `'${s}'`).join(', '));
const running = (): SQL =>
  sql`${batchJobs.status} IN (${statusList(BATCH_JOB_NON_TERMINAL_STATUSES)})`;
const finished = (): SQL =>
  sql`${batchJobs.status} IN (${statusList(BATCH_JOB_TERMINAL_STATUSES)})`;

const countWhere = (cond: SQL): SQL => sql`count(*) filter (where ${cond})`;
const asInt = (expr: SQL): SQL<number> => sql<number>`cast(${expr} as int)`;

/**
 * A superseded attempt (D20): the owner's turn holds the next attempt number. The turn of a row
 * from before the walk is its own id (add-bridge-fallback D1). Served by the unique
 * (turn, attempt) index.
 */
const superseded = (db: Db): SQL => {
  const next = alias(batchJobs, 'successor');
  return exists(
    db
      .select({ id: next.id })
      .from(next)
      .where(
        and(
          eq(next.ownerUserId, batchJobs.ownerUserId),
          eq(next.bridgeTurnId, sql`coalesce(${batchJobs.bridgeTurnId}, ${batchJobs.id})`),
          eq(next.bridgeAttempt, sql`coalesce(${batchJobs.bridgeAttempt}, 1) + 1`),
        ),
      ),
  );
};

/**
 * The held read's one grouped statement (design D2). "Held" is an open claim, and the
 * `bridge_key IS NOT NULL` it implies lets the partial claim-lookup index serve the owner's
 * scan. A row that falls in no bucket (an answer already delivered and still inside its
 * redelivery window) is left out, so it forms no entry.
 *
 * The list is cut at the cap plus one; the `all…` columns are window aggregates, evaluated
 * after the grouping and before the limit, so they total EVERY group.
 */
export function buildBridgeHeld(db: Db, principal: Principal) {
  const awaiting = sql`${finished()} and ${batchJobs.bridgeDeliveredAt} is null and ${batchJobs.bridgeHopDueAt} is null`;
  const betweenEntries = sql`${finished()} and ${batchJobs.bridgeHopDueAt} is not null`;
  const oldest = sql`min(${batchJobs.submittedAt}) filter (where ${running()})`;
  const reserved = sql`coalesce(sum(${batchJobs.reservedCeilingMicros}) filter (where ${running()}), 0)`;
  const unbounded = countWhere(sql`${running()} and ${batchJobs.reservedCeilingMicros} is null`);
  return db
    .select({
      tierAssigned: batchJobs.tierAssigned,
      providerId: batchJobs.providerId,
      modelId: batchJobs.modelId,
      running: asInt(countWhere(running())),
      awaiting: asInt(countWhere(awaiting)),
      betweenEntries: asInt(countWhere(betweenEntries)),
      oldestRunningAt: sql<Date | null>`${oldest}`.mapWith(batchJobs.submittedAt),
      reservedMicros: sql<number>`${reserved}`.mapWith(Number),
      unbounded: asInt(unbounded),
      allRunning: asInt(sql`sum(${countWhere(running())}) over ()`),
      allAwaiting: asInt(sql`sum(${countWhere(awaiting)}) over ()`),
      allBetweenEntries: asInt(sql`sum(${countWhere(betweenEntries)}) over ()`),
      allOldestRunningAt: sql<Date | null>`min(${oldest}) over ()`.mapWith(batchJobs.submittedAt),
      allReservedMicros: sql<number>`sum(${reserved}) over ()`.mapWith(Number),
      allUnbounded: asInt(sql`sum(${unbounded}) over ()`),
    })
    .from(batchJobs)
    .where(
      and(
        ownershipPredicate(batchJobs, principal),
        eq(batchJobs.origin, 'bridge'),
        isNotNull(batchJobs.bridgeKey),
        isNull(batchJobs.bridgeClosedAt),
        or(running(), isNull(batchJobs.bridgeDeliveredAt), isNotNull(batchJobs.bridgeHopDueAt)),
      ),
    )
    .groupBy(batchJobs.tierAssigned, batchJobs.providerId, batchJobs.modelId)
    .orderBy(
      sql`${oldest} asc nulls last`,
      asc(batchJobs.tierAssigned),
      asc(batchJobs.providerId),
      asc(batchJobs.modelId),
    )
    .limit(BRIDGE_HELD_ENTRY_CAP + 1);
}

/**
 * The wait read's one grouped statement (design D3): the owner's bridged jobs submitted in the
 * range (the indexed column), per persisted entry, the busiest first and cut at the cap plus
 * one. A turnaround is read only from `completed` jobs; `percentile_cont` interpolates between
 * the two nearest. The percentiles are over however many jobs completed: the minimum sample is
 * judged by the pure fold, never here.
 */
export function buildBridgeWait(db: Db, principal: Principal, range: AnalyticsRange) {
  const completed = sql`${batchJobs.status} = 'completed'`;
  const seconds = sql`extract(epoch from ${batchJobs.terminalAt} - ${batchJobs.submittedAt})::double precision`;
  const percentile = (fraction: SQL): SQL<number | null> =>
    sql<
      number | null
    >`percentile_cont(${fraction}) within group (order by ${seconds}) filter (where ${completed})`;
  return db
    .select({
      tierAssigned: batchJobs.tierAssigned,
      providerId: batchJobs.providerId,
      modelId: batchJobs.modelId,
      completed: asInt(countWhere(completed)),
      p50S: percentile(sql.raw('0.5')).mapWith(Number),
      p90S: percentile(sql.raw('0.9')).mapWith(Number),
      maxS: sql<number | null>`max(${seconds}) filter (where ${completed})`.mapWith(Number),
      open: asInt(countWhere(running())),
      oldestOpenS: sql<
        number | null
      >`extract(epoch from now() - min(${batchJobs.submittedAt}) filter (where ${running()}))::double precision`.mapWith(
        Number,
      ),
      failed: asInt(countWhere(sql`${batchJobs.status} = 'failed'`)),
      expired: asInt(countWhere(sql`${batchJobs.status} = 'expired'`)),
      deadlineCut: asInt(
        countWhere(
          sql`${batchJobs.status} = 'cancelled' and ${batchJobs.errorKind} = 'bridge_deadline'`,
        ),
      ),
    })
    .from(batchJobs)
    .where(
      and(
        ownershipPredicate(batchJobs, principal),
        eq(batchJobs.origin, 'bridge'),
        gte(batchJobs.submittedAt, range.from),
        lt(batchJobs.submittedAt, range.to),
      ),
    )
    .groupBy(batchJobs.tierAssigned, batchJobs.providerId, batchJobs.modelId)
    .orderBy(
      sql`count(*) desc`,
      asc(batchJobs.tierAssigned),
      asc(batchJobs.providerId),
      asc(batchJobs.modelId),
    )
    .limit(BRIDGE_WAIT_ENTRY_CAP + 1);
}

/**
 * The economics statement (design D6): the owner's bridged jobs submitted in the range, one row
 * of sums and counts. Only completed jobs with a completed item are anything here. A turn is
 * compared when settlement stored its estimate, and `paid` is read from the same jobs'
 * `settled_cost_micros` (their item rows' costs, rounded per row as every spend reader rounds);
 * the rest are counted by why, so none is left out unsaid. No difference or ratio is selected.
 */
export function buildBridgeEconomics(db: Db, principal: Principal, range: AnalyticsRange) {
  const completed = sql`${batchJobs.status} = 'completed' and ${batchJobs.completedCount} > 0`;
  const compared = sql`${completed} and ${batchJobs.syncEquivalentMicros} is not null`;
  const estimates = statusList(BRIDGE_ESTIMATE_PRICE_SOURCES);
  const onEstimate = sql`(${batchJobs.priceSource} in (${estimates}) or ${batchJobs.syncPriceSource} in (${estimates}))`;
  const sumOf = (col: AnyPgColumn): SQL<number> =>
    sql<number>`coalesce(sum(${col}) filter (where ${compared}), 0)`.mapWith(Number);
  return db
    .select({
      turns: asInt(countWhere(compared)),
      paidMicros: sumOf(batchJobs.settledCostMicros),
      syncEstimateMicros: sumOf(batchJobs.syncEquivalentMicros),
      noSynchronousRate: asInt(
        countWhere(sql`${completed} and ${batchJobs.syncInputPriceSnapshot} is null`),
      ),
      unknownOrEstimated: asInt(
        countWhere(
          sql`${completed} and ${batchJobs.syncInputPriceSnapshot} is not null and ${batchJobs.syncEquivalentMicros} is null`,
        ),
      ),
      onEstimatedRates: asInt(countWhere(sql`${compared} and ${onEstimate}`)),
    })
    .from(batchJobs)
    .where(
      and(
        ownershipPredicate(batchJobs, principal),
        eq(batchJobs.origin, 'bridge'),
        gte(batchJobs.submittedAt, range.from),
        lt(batchJobs.submittedAt, range.to),
      ),
    );
}

/**
 * The undelivered-spend statement (design D7, D20): the owner's bridged jobs submitted in the
 * range that ended with their claim closed and no answer delivered, joined to their ledger rows
 * with the owner on EVERY table. The ledger is the source because a job that ended with no item
 * holds a zero on its row while its estimate is billed there. `completed_count` splits the two
 * lines: a result no agent received, and a charge with no result. A job charged nothing, or
 * with no ledger row, adds nothing to the second.
 *
 * A walked turn counts once, at its final attempt: a superseded one was never meant for the
 * client. What the turn spent is its parent row plus the billed earlier attempts under that
 * row (add-bridge-fallback D10). Those are summed apart, per parent: joined in directly they
 * would repeat the parent's cost once for each.
 */
export function buildBridgeUndelivered(db: Db, principal: Principal, range: AnalyticsRange) {
  const earlier = db
    .select({ micros: microsSum(requestAttempts.cost).as('micros') })
    .from(requestAttempts)
    .where(
      and(
        eq(requestAttempts.requestLogId, requestLogs.id),
        eq(requestAttempts.ownerUserId, batchJobs.ownerUserId),
      ),
    )
    .as('earlier_attempts');
  const hasResult = sql`${batchJobs.completedCount} > 0`;
  const noResult = sql`${batchJobs.completedCount} = 0`;
  const jobs = (cond: SQL): SQL<number> =>
    asInt(sql`count(distinct ${batchJobs.id}) filter (where ${cond})`);
  const turnMicros = (cond: SQL): SQL<number> =>
    sql<number>`${microsSumIf(requestLogs.cost, cond)} + coalesce(sum(${earlier.micros}) filter (where ${cond}), 0)`.mapWith(
      Number,
    );
  const charged = sql`(coalesce(${requestLogs.cost}, 0) > 0 or ${earlier.micros} > 0)`;
  return db
    .select({
      resultJobs: jobs(hasResult),
      resultMicros: turnMicros(hasResult),
      noResultJobs: jobs(sql`${noResult} and ${charged}`),
      noResultMicros: turnMicros(noResult),
    })
    .from(batchJobs)
    .leftJoin(
      requestLogs,
      and(
        eq(requestLogs.batchId, batchJobs.id),
        eq(requestLogs.ownerUserId, batchJobs.ownerUserId),
      ),
    )
    .leftJoinLateral(earlier, sql`true`)
    .where(
      and(
        ownershipPredicate(batchJobs, principal),
        eq(batchJobs.origin, 'bridge'),
        gte(batchJobs.submittedAt, range.from),
        lt(batchJobs.submittedAt, range.to),
        isNotNull(batchJobs.terminalAt),
        isNotNull(batchJobs.bridgeClosedAt),
        isNull(batchJobs.bridgeDeliveredAt),
        not(superseded(db)),
      ),
    );
}

/**
 * The request listing's job facts (design D10): a primary-key lookup of the page's job ids,
 * restricted to the owner and to bridged jobs, over an explicit column list. The claim's state
 * is read as a nullness predicate, so its timestamp never leaves the database.
 */
export function buildBridgeFacts(db: Db, principal: Principal, jobIds: readonly string[]) {
  return db
    .select({
      id: batchJobs.id,
      submittedAt: batchJobs.submittedAt,
      terminalAt: batchJobs.terminalAt,
      deliveredAt: batchJobs.bridgeDeliveredAt,
      claimOpen: sql<boolean>`${batchJobs.bridgeClosedAt} is null`,
      attempt: batchJobs.bridgeAttempt,
    })
    .from(batchJobs)
    .where(
      and(
        ownershipPredicate(batchJobs, principal),
        eq(batchJobs.origin, 'bridge'),
        inArray(batchJobs.id, [...jobIds]),
      ),
    );
}

/** Which of `jobIds` are the owner's superseded bridged attempts (D20). */
export function buildBridgeSuperseded(db: Db, principal: Principal, jobIds: readonly string[]) {
  return db
    .select({ id: batchJobs.id })
    .from(batchJobs)
    .where(
      and(
        ownershipPredicate(batchJobs, principal),
        eq(batchJobs.origin, 'bridge'),
        inArray(batchJobs.id, [...jobIds]),
        superseded(db),
      ),
    );
}

/**
 * The job view's ledger statement (design D8): the owner's request-log rows of the page's job
 * ids, summed per job with the rounding every spend reader uses. `estimated` is a CHARGE
 * computed from estimated usage: a row that is not billed keeps its `chars/4` estimate flagged
 * at cost zero, and that charged nothing.
 */
export function buildBridgeCharges(db: Db, principal: Principal, jobIds: readonly string[]) {
  return db
    .select({
      batchId: requestLogs.batchId,
      micros: microsSum(requestLogs.cost).mapWith(Number),
      estimated: sql<boolean>`bool_or(${requestLogs.usageEstimated} and coalesce(${requestLogs.cost}, 0) > 0)`,
    })
    .from(requestLogs)
    .where(
      and(ownershipPredicate(requestLogs, principal), inArray(requestLogs.batchId, [...jobIds])),
    )
    .groupBy(requestLogs.batchId);
}

/** The bridge's operating-view reads. Every failure is sanitized to a SQLSTATE: a driver error
 * message embeds its query and parameters, and no caller or log line may carry them. */
export function createBridgeInsightsAccessor(db: Db): BridgeInsightsAccessor {
  return {
    async held(principal) {
      assertUserPrincipal(principal);
      const rows = await sanitized(() => buildBridgeHeld(db, principal));
      return rows.map(
        ({
          allRunning,
          allAwaiting,
          allBetweenEntries,
          allOldestRunningAt,
          allReservedMicros,
          allUnbounded,
          ...group
        }) => ({
          ...group,
          overall: {
            running: allRunning,
            awaiting: allAwaiting,
            betweenEntries: allBetweenEntries,
            oldestRunningAt: allOldestRunningAt,
            reservedMicros: allReservedMicros,
            unbounded: allUnbounded,
          },
        }),
      );
    },
    async waitByEntry(principal, range) {
      assertUserPrincipal(principal);
      return sanitized(() => buildBridgeWait(db, principal, range));
    },
    async economics(principal, range) {
      assertUserPrincipal(principal);
      const rows = await sanitized(() => buildBridgeEconomics(db, principal, range));
      // An aggregate without a GROUP BY always answers one row.
      const row = rows[0];
      return {
        turns: row?.turns ?? 0,
        paidMicros: row?.paidMicros ?? 0,
        syncEstimateMicros: row?.syncEstimateMicros ?? 0,
        notCompared: {
          noSynchronousRate: row?.noSynchronousRate ?? 0,
          unknownOrEstimated: row?.unknownOrEstimated ?? 0,
        },
        onEstimatedRates: row?.onEstimatedRates ?? 0,
      };
    },
    async undeliveredSpend(principal, range) {
      assertUserPrincipal(principal);
      const rows = await sanitized(() => buildBridgeUndelivered(db, principal, range));
      // An aggregate without a GROUP BY always answers one row.
      return rows[0] ?? { resultJobs: 0, resultMicros: 0, noResultJobs: 0, noResultMicros: 0 };
    },
    async factsForJobs(principal, jobIds) {
      assertUserPrincipal(principal);
      if (jobIds.length === 0) return new Map();
      const rows = await sanitized(() => buildBridgeFacts(db, principal, jobIds));
      return new Map(
        rows.map((row) => [
          row.id,
          {
            submittedAt: row.submittedAt.toISOString(),
            terminalAt: row.terminalAt?.toISOString() ?? null,
            deliveredAt: row.deliveredAt?.toISOString() ?? null,
            claimOpen: row.claimOpen,
            // A row from before the walk is its turn's only attempt.
            attempt: row.attempt ?? 1,
          },
        ]),
      );
    },
    async supersededAmong(principal, jobIds) {
      assertUserPrincipal(principal);
      if (jobIds.length === 0) return new Set();
      const rows = await sanitized(() => buildBridgeSuperseded(db, principal, jobIds));
      return new Set(rows.map((row) => row.id));
    },
    async chargeForJobs(principal, jobIds) {
      assertUserPrincipal(principal);
      if (jobIds.length === 0) return new Map();
      const rows = await sanitized(() => buildBridgeCharges(db, principal, jobIds));
      return new Map(
        rows.flatMap((row) =>
          // The batch ids asked for are never null; the column is, for a synchronous row.
          row.batchId === null
            ? []
            : [[row.batchId, { micros: row.micros, estimated: row.estimated }] as const],
        ),
      );
    },
  };
}
