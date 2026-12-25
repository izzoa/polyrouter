import { and, desc, eq, getTableColumns, gte, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import {
  agents,
  models,
  ownershipPredicate,
  providers,
  requestAttempts,
  requestLogs,
  type AnalyticsAccessor,
  type AnalyticsBreakdownRow,
  type AutoCounterfactualRates,
  type AutoPerformanceData,
  type AnalyticsBucket,
  type AnalyticsDimension,
  type AnalyticsRange,
  type AnalyticsRequestRow,
  type AnalyticsSummary,
  type AnalyticsTimeseriesPoint,
  type AnalyticsTokens,
  type Principal,
  type RequestLogRow,
} from '@polyrouter/shared/server';
import type { ModelStackView } from '@polyrouter/shared';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { CalibrationMembership } from '@polyrouter/shared/server';
import type { Db } from './database.internal';
import {
  cashMicrosSum,
  isCashLike,
  isFree,
  isIncluded,
  knownCashMicrosSum,
  microsSum,
  microsSumIf,
  subscriptionMicrosSum,
  unknownMicrosSum,
} from './cost-sql';
import { computeCalibrationEvidence } from './calibration-evidence';
import { computeSignalQuality } from './signal-quality';
import { buildWorkloadMix } from './workload-mix';
import {
  foldModelStack,
  mergeCells,
  rankDimension,
  type BucketedCell,
  type DimCell,
} from './model-stack';

function intCount(filter?: SQL): SQL<number> {
  return filter
    ? sql<number>`cast(count(*) filter (where ${filter}) as int)`
    : sql<number>`cast(count(*) as int)`;
}

/** UTC-aligned `date_trunc` (matching #16's UTC calendar periods, not the session
 * tz). The unit is a FIXED literal per validated bucket — never interpolated from
 * input. `AT TIME ZONE 'UTC'` twice: timestamptz → UTC wall clock → truncate →
 * back to a timestamptz at that UTC instant (so node-pg returns the right Date). */
function bucketExpr(col: AnyPgColumn, bucket: AnalyticsBucket): SQL<Date> {
  switch (bucket) {
    case 'hour':
      return sql<Date>`(date_trunc('hour', ${col} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;
    case 'week':
      return sql<Date>`(date_trunc('week', ${col} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;
    case 'month':
      return sql<Date>`(date_trunc('month', ${col} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;
    case 'day':
    default:
      return sql<Date>`(date_trunc('day', ${col} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;
  }
}

/** The four recorded token components for a ledger.
 *
 * Reported as components, never collapsed: `input_tokens` is recorded as *uncached*
 * input (the adapters subtract cached tokens out — `translate/usage.ts`), so a single
 * total that dropped cache would under-report a cached workload while looking exact.
 * Null cache coalesces to zero, matching how the summary has always aggregated it. */
const tokenSums = (t: typeof requestLogs | typeof requestAttempts) => ({
  inputTokens: sql<number>`coalesce(sum(${t.inputTokens}), 0)`,
  outputTokens: sql<number>`coalesce(sum(${t.outputTokens}), 0)`,
  cacheReadTokens: sql<number>`coalesce(sum(coalesce(${t.cacheReadTokens}, 0)), 0)`,
  cacheWriteTokens: sql<number>`coalesce(sum(coalesce(${t.cacheWriteTokens}, 0)), 0)`,
});

/** Tokens from rows whose usage was ESTIMATED. A component of the totals, never
 * subtracted from them — excluding estimated rows would understate real work and make a
 * ranking depend on how completely each provider reports usage. */
const estimatedTokenSum = (t: typeof requestLogs | typeof requestAttempts) =>
  sql<number>`coalesce(sum(case when ${t.usageEstimated} then ${t.inputTokens} + ${t.outputTokens} + coalesce(${t.cacheReadTokens}, 0) + coalesce(${t.cacheWriteTokens}, 0) else 0 end), 0)`;

const addTokens = (
  a: AnalyticsTokens,
  b: Partial<AnalyticsTokens> | undefined,
): AnalyticsTokens => ({
  inputTokens: a.inputTokens + Number(b?.inputTokens ?? 0),
  outputTokens: a.outputTokens + Number(b?.outputTokens ?? 0),
  cacheReadTokens: a.cacheReadTokens + Number(b?.cacheReadTokens ?? 0),
  cacheWriteTokens: a.cacheWriteTokens + Number(b?.cacheWriteTokens ?? 0),
});
const ZERO_TOKENS: AnalyticsTokens = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

function encodeCursor(row: { createdAtText: string; id: string }): string {
  // Encode the FULL-precision timestamp text (µs), not a ms-truncated JS Date, so
  // the next-page predicate can match rows sharing one batched `now()` (E3).
  return Buffer.from(`${row.createdAtText}|${row.id}`, 'utf8').toString('base64');
}

/* ── Calibration population, factored ──────────────────────────────────────────
 *
 * `calibrationStats` (what the CALIBRATOR acts on) and `calibrationEvidence`
 * (what the operator SEES) must count the same rows. Two independently-written
 * queries would drift on the next rail change — silently, and in the direction of
 * the view being wrong, which is worse than no view at all. One set of builders is
 * the mechanism that makes drift impossible rather than merely discouraged.
 *
 * Functions, not shared `SQL` constants: each call returns a fresh AST node, so no
 * two queries can ever share and mutate one.
 */

/** A quality-DECIDED pass: served, scored, non-escalated, with a NULL escalation
 * source. Fail-closed — anything unstated is invisible, never assumed passing. */
const calibrationPass = (): SQL =>
  sql`(not ${requestLogs.escalated} and ${requestLogs.escalationSource} is null and ${requestLogs.status} in ('success','fallback') and ${requestLogs.qualitySignal} is not null)`;

/** A quality-gate escalation, counted regardless of the strong leg's later
 * terminal status — the CHEAP verdict is what was decided. */
const calibrationFailure = (): SQL =>
  sql`(${requestLogs.escalated} and ${requestLogs.escalationSource} = 'quality_gate')`;

const calibrationDecided = (): SQL => sql`(${calibrationPass()} or ${calibrationFailure()})`;

/** Band / layer / provenance shape, WITHOUT the epoch. The epoch is the freshness
 * rail and is applied separately, because the evidence view reports both an
 * epoch-matched and an epoch-blind count over otherwise identical rows. */
const calibrationShape = (): SQL =>
  and(
    sql`${requestLogs.structuralBand} = 'ambiguous'`,
    sql`${requestLogs.decisionLayer} = 'cascade'`,
    sql`${requestLogs.structuralBandSource} = 'threshold'`,
  ) as SQL;

/** The THREE explicit membership selections (add-per-agent-calibration).
 *
 * Membership is legislated, not emergent. The scope stamp answers "which pair
 * decided this row"; it cannot also answer "whose evidence is this row",
 * because before an agent has a pair the honest answer is BOTH. Conflating
 * them deadlocks bootstrap — an unpromoted agent has no agent-scoped rows and
 * could never earn a first pair.
 *
 * A null scope reads as TENANT scope and is NEVER accepted at agent scope.
 * That asymmetry is deliberate: null-scoped rows predate the column, agent
 * pairs did not exist then, so they are tenant evidence by construction and
 * the migration keeps every tenant's window intact.
 *
 * Note on a DELETED pair-holder: its agent-scoped rows stay excluded from the
 * tenant pool by the SCOPE filter, which needs no agent row to work. Its older
 * tenant-scoped rows — decided while it was still inheriting — do return to the
 * tenant pool, and that is correct: there is no longer an agent whose
 * independence needs protecting, and those rows were genuinely governed by the
 * tenant pair when they were decided. */
function calibrationMembership(
  principal: Principal,
  m: CalibrationMembership,
  tenantEpoch: number,
): SQL {
  if (m.kind === 'agent') {
    // A promoted agent: its OWN rows, agent-scoped only, at ITS epoch. The
    // caller passes the agent epoch as `tenantEpoch` for this arm.
    return and(
      sql`${requestLogs.agentId} = ${m.agentId}`,
      sql`${requestLogs.structuralScope} = 'agent'`,
      sql`${requestLogs.structuralEpoch} = ${tenantEpoch}`,
    ) as SQL;
  }
  const tenantScoped = sql`(${requestLogs.structuralScope} is null or ${requestLogs.structuralScope} = 'tenant')`;
  if (m.kind === 'agent-bootstrap') {
    // An unpromoted agent bootstraps from its own tenant-scoped rows. The
    // overlap with the tenant selection below is deliberate and ends at
    // promotion: while the agent has no pair, the tenant pair IS what governs
    // it, so those rows legitimately inform both.
    return and(
      sql`${requestLogs.agentId} = ${m.agentId}`,
      tenantScoped,
      sql`${requestLogs.structuralEpoch} = ${tenantEpoch}`,
    ) as SQL;
  }
  // The tenant: tenant-scoped rows whose agent holds NO pair of its own.
  // Exclusion is by MEMBERSHIP and takes effect the moment a pair exists —
  // not by waiting fourteen days for residual rows to age out. Waiting would
  // let a newly-promoted agent's leftovers move the tenant pair, which stales
  // that agent's anchor, which makes hygiene clear the pair it just earned.
  // Owner-scoped like every other read (invariant 5): the exclusion set is
  // THIS tenant's pair-holders, never another's.
  const holdsPair = sql`select ${agents.id} from ${agents} where ${ownershipPredicate(agents, principal)} and ${agents.calibratedHigh} is not null`;
  return and(
    tenantScoped,
    sql`${requestLogs.structuralEpoch} = ${tenantEpoch}`,
    sql`(${requestLogs.agentId} is null or ${requestLogs.agentId} not in (${holdsPair}))`,
  ) as SQL;
}

interface CalibrationGeometry {
  high: number;
  low: number;
  edgeWidth: number;
}

/** The two edge zones and the dead middle between them. Zone bounds are inclusive
 * at their OUTER ends, matching the calibrator's own overlap check. `middle` is
 * defined as the complement so a row can never be counted in two places, and so a
 * score that has fallen outside the CURRENT pair still lands somewhere. */
function calibrationZones(g: CalibrationGeometry): {
  highZone: SQL;
  lowZone: SQL;
  middle: SQL;
} {
  const highZone = sql`(${requestLogs.structuralScore} >= ${g.high - g.edgeWidth} and ${requestLogs.structuralScore} < ${g.high})`;
  const lowZone = sql`(${requestLogs.structuralScore} > ${g.low} and ${requestLogs.structuralScore} <= ${g.low + g.edgeWidth})`;
  // The complement REFERENCES the zones rather than restating them — a second
  // copy desynchronises the moment either boundary changes.
  //
  // The NULL arm is load-bearing (fix-calibration-evidence-honesty). No CHECK
  // makes the structural band/score/source travel together, so a decided
  // ambiguous row with a NULL score is schema-legal; and in three-valued logic
  // `not (NULL >= x)` is UNKNOWN, which `count(*) filter` discards. Without this
  // arm such a row falls out of high, low AND middle — vanishing from every
  // count and reporting its agent as having no decided rows at all.
  const middle = sql`(${requestLogs.structuralScore} is null or (not ${highZone} and not ${lowZone}))`;
  return { highZone, lowZone, middle };
}

/** Subquery of the principal's provider ids — models are owned THROUGH providers. */
function ownedProviderIds(db: Db, principal: Principal) {
  return db
    .select({ id: providers.id })
    .from(providers)
    .where(ownershipPredicate(providers, principal));
}

/** Owner-scoped label resolution for a set of dimension keys (tier key is its own
 * label; models are scoped through their provider). Deleted/foreign ids are absent. */
async function resolveLabels(
  db: Db,
  principal: Principal,
  dimension: AnalyticsDimension,
  keys: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (keys.length === 0) return out;
  if (dimension === 'tier') {
    for (const k of keys) out.set(k, k);
    return out;
  }
  if (dimension === 'model') {
    const rows = await db
      .select({ id: models.id, label: models.externalModelId })
      .from(models)
      .where(
        and(inArray(models.id, keys), inArray(models.providerId, ownedProviderIds(db, principal))),
      );
    for (const r of rows) out.set(r.id, r.label);
  } else if (dimension === 'provider') {
    const rows = await db
      .select({ id: providers.id, label: providers.name })
      .from(providers)
      .where(and(inArray(providers.id, keys), ownershipPredicate(providers, principal)));
    for (const r of rows) out.set(r.id, r.label);
  } else {
    const rows = await db
      .select({ id: agents.id, label: agents.name })
      .from(agents)
      .where(and(inArray(agents.id, keys), ownershipPredicate(agents, principal)));
    for (const r of rows) out.set(r.id, r.label);
  }
  return out;
}

/** Add per-row attempt cost (µ$) + owner-scoped model/provider/agent labels. */
async function enrich(
  db: Db,
  principal: Principal,
  page: RequestLogRow[],
): Promise<AnalyticsRequestRow[]> {
  if (page.length === 0) return [];
  const logIds = page.map((r) => r.id);
  const attemptRows = await db
    .select({
      requestLogId: requestAttempts.requestLogId,
      // Deliberately the UNFILTERED sum: this is per-request detail for the listing and
      // inspector — what THIS request's attempts actually cost — not a range spend
      // aggregate. A subscription request recorded BEFORE subscriptions stopped being
      // priced must still show its recorded API-equivalent cost here, or the inspector
      // would claim it was free (a plan attempt recorded since is cost 0, `included`).
      // Only aggregate spend figures exclude the subscription component
      // (split-subscription-spend).
      micros: microsSum(requestAttempts.cost),
      // Any attempt priced by an ESTIMATE source — native-family OR listed
      // (record-listed-price-fallback), both non-authoritative.
      hasEstimated: sql<boolean>`bool_or(${requestAttempts.priceSource} in ('native_family', 'listed'))`,
    })
    .from(requestAttempts)
    .where(
      and(
        ownershipPredicate(requestAttempts, principal),
        inArray(requestAttempts.requestLogId, logIds),
      ),
    )
    .groupBy(requestAttempts.requestLogId);
  const attemptByLog = new Map(attemptRows.map((r) => [r.requestLogId, Number(r.micros)]));
  const estimatedAttemptByLog = new Map(
    attemptRows.map((r) => [r.requestLogId, r.hasEstimated === true]),
  );

  const uniq = (v: (string | null)[]): string[] => [
    ...new Set(v.filter((x): x is string => x !== null)),
  ];
  const [modelLabels, providerLabels, agentLabels] = await Promise.all([
    resolveLabels(db, principal, 'model', uniq(page.map((r) => r.modelId))),
    resolveLabels(db, principal, 'provider', uniq(page.map((r) => r.providerId))),
    resolveLabels(db, principal, 'agent', uniq(page.map((r) => r.agentId))),
  ]);

  return page.map((r) => ({
    ...r,
    modelLabel: r.modelId !== null ? (modelLabels.get(r.modelId) ?? null) : null,
    providerLabel: r.providerId !== null ? (providerLabels.get(r.providerId) ?? null) : null,
    agentLabel: r.agentId !== null ? (agentLabels.get(r.agentId) ?? null) : null,
    attemptCostMicros: attemptByLog.get(r.id) ?? 0,
    // Rolled-up estimate flag: the served row OR any attempt priced by an estimate
    // source (native_family or listed).
    priceEstimated:
      r.priceSource === 'native_family' ||
      r.priceSource === 'listed' ||
      (estimatedAttemptByLog.get(r.id) ?? false),
  }));
}

/** Owner-scoped analytics aggregations (#17). Every query filters
 * `ownershipPredicate` + the half-open range; spend sums both ledgers in µ$. */
export function createAnalyticsAccessor(db: Db): AnalyticsAccessor {
  const logRange = (principal: Principal, r: AnalyticsRange): SQL =>
    and(
      ownershipPredicate(requestLogs, principal),
      gte(requestLogs.createdAt, r.from),
      lt(requestLogs.createdAt, r.to),
    ) as SQL;
  const attemptRange = (principal: Principal, r: AnalyticsRange): SQL =>
    and(
      ownershipPredicate(requestAttempts, principal),
      gte(requestAttempts.createdAt, r.from),
      lt(requestAttempts.createdAt, r.to),
    ) as SQL;

  /**
   * The two-ledger cells of one dimension: the served ledger (`request_log`) and the attempt
   * ledger (`request_attempt`), each filtered by its OWN `created_at` and keyed by its OWN
   * column, as one grouped statement each. `breakdown` merges them to one aggregate per key;
   * the by-model timeseries keeps the bucket and folds them (`foldModelStack`). Both read the
   * same statements, which is what stops the two from drifting.
   *
   * `bucket` is a path that exists ONLY for the `model` dimension (the one dimension with a
   * bucketed consumer); `breakdown` passes none, and with none the SQL is exactly what
   * `breakdown` issued before this helper existed, pinned by `analytics.queries.spec.ts`. The
   * unit is a fixed literal per validated bucket (`bucketExpr`), never interpolated.
   *
   * The agent dimension joins attempts to their PARENT log for `agent_id`, BOTH sides
   * owner-scoped. A null key reads as `''`.
   */
  function dimensionCells(
    principal: Principal,
    range: AnalyticsRange,
    dimension: AnalyticsDimension,
    bucket: null,
  ): Promise<DimCell[]>;
  function dimensionCells(
    principal: Principal,
    range: AnalyticsRange,
    dimension: 'model',
    bucket: AnalyticsBucket,
  ): Promise<BucketedCell[]>;
  async function dimensionCells(
    principal: Principal,
    range: AnalyticsRange,
    dimension: AnalyticsDimension,
    bucket: AnalyticsBucket | null,
  ): Promise<DimCell[]> {
    if (bucket !== null && dimension !== 'model') {
      throw new Error('a bucketed read exists only for the model dimension');
    }
    const logKey =
      dimension === 'model'
        ? requestLogs.modelId
        : dimension === 'provider'
          ? requestLogs.providerId
          : dimension === 'agent'
            ? requestLogs.agentId
            : requestLogs.tierAssigned;
    const logBucket = bucket === null ? null : bucketExpr(requestLogs.createdAt, bucket);
    const logRows = await db
      .select({
        key: logKey,
        ...(logBucket === null ? {} : { bucket: logBucket }),
        requests: intCount(),
        spendMicros: cashMicrosSum(requestLogs.cost, requestLogs.providerKind),
        ...tokenSums(requestLogs),
        estimatedTokens: estimatedTokenSum(requestLogs),
      })
      .from(requestLogs)
      .where(logRange(principal, range))
      .groupBy(...(logBucket === null ? [logKey] : [logKey, logBucket]));

    // Attempt-ledger spend by the same dimension. The agent breakdown joins
    // attempts to their PARENT log for agent_id — BOTH sides owner-scoped.
    let attemptRows: ({
      key: string | null;
      bucket?: Date | string | null | undefined;
      spendMicros: number;
      estimatedTokens: number;
    } & AnalyticsTokens)[];
    if (dimension === 'agent') {
      attemptRows = await db
        .select({
          key: requestLogs.agentId,
          spendMicros: cashMicrosSum(requestAttempts.cost, requestAttempts.providerKind),
          ...tokenSums(requestAttempts),
          estimatedTokens: estimatedTokenSum(requestAttempts),
        })
        .from(requestAttempts)
        .innerJoin(requestLogs, eq(requestAttempts.requestLogId, requestLogs.id))
        .where(
          and(
            ownershipPredicate(requestAttempts, principal),
            ownershipPredicate(requestLogs, principal),
            gte(requestAttempts.createdAt, range.from),
            lt(requestAttempts.createdAt, range.to),
          ),
        )
        .groupBy(requestLogs.agentId);
    } else {
      const attKey =
        dimension === 'model'
          ? requestAttempts.modelId
          : dimension === 'provider'
            ? requestAttempts.providerId
            : requestAttempts.tierKey;
      const attemptBucket = bucket === null ? null : bucketExpr(requestAttempts.createdAt, bucket);
      attemptRows = await db
        .select({
          key: attKey,
          ...(attemptBucket === null ? {} : { bucket: attemptBucket }),
          spendMicros: cashMicrosSum(requestAttempts.cost, requestAttempts.providerKind),
          ...tokenSums(requestAttempts),
          estimatedTokens: estimatedTokenSum(requestAttempts),
        })
        .from(requestAttempts)
        .where(attemptRange(principal, range))
        .groupBy(...(attemptBucket === null ? [attKey] : [attKey, attemptBucket]));
    }

    const at = (v: Date | string | null | undefined): number | null =>
      v === undefined || v === null ? null : new Date(v).getTime();
    const cells: DimCell[] = [];
    for (const r of logRows) {
      cells.push({
        key: r.key ?? '',
        bucketMs: at(r.bucket),
        agg: {
          micros: Number(r.spendMicros),
          requests: Number(r.requests),
          ...addTokens(ZERO_TOKENS, r),
          estimatedTokens: Number(r.estimatedTokens),
        },
      });
    }
    for (const r of attemptRows) {
      cells.push({
        key: r.key ?? '',
        bucketMs: at(r.bucket),
        agg: {
          micros: Number(r.spendMicros),
          // Tokens from BOTH ledgers; `requests` deliberately 0 — an attempt is a billable
          // call, not a user request.
          requests: 0,
          ...addTokens(ZERO_TOKENS, r),
          estimatedTokens: Number(r.estimatedTokens),
        },
      });
    }
    return cells;
  }

  return {
    async summary(principal, range): Promise<AnalyticsSummary> {
      const [log] = await db
        .select({
          requests: intCount(),
          // Reported spend EXCLUDES the subscription component (split-subscription-
          // spend) — this is what a `cash`-basis budget meters, so the two reconcile.
          spendMicros: cashMicrosSum(requestLogs.cost, requestLogs.providerKind),
          inputTokens: sql<number>`coalesce(sum(${requestLogs.inputTokens}), 0)`,
          outputTokens: sql<number>`coalesce(sum(${requestLogs.outputTokens}), 0)`,
          cacheReadTokens: sql<number>`coalesce(sum(coalesce(${requestLogs.cacheReadTokens}, 0)), 0)`,
          cacheWriteTokens: sql<number>`coalesce(sum(coalesce(${requestLogs.cacheWriteTokens}, 0)), 0)`,
          successCount: intCount(sql`${requestLogs.status} = 'success'`),
          fallbackCount: intCount(sql`${requestLogs.status} = 'fallback'`),
          errorCount: intCount(sql`${requestLogs.status} = 'error'`),
          escalatedCount: intCount(sql`${requestLogs.escalated}`),
          estimatedCount: intCount(sql`${requestLogs.usageEstimated}`),
          // Settled batch items (add-batch-inference): counted INSIDE `requests`,
          // spend and tokens — they are spend — and surfaced separately so their
          // share is visible. There is deliberately no latency aggregate on this
          // surface; if one is ever added it MUST exclude this population.
          batchRequests: intCount(sql`${requestLogs.batchId} is not null`),
          // Cost classification runs BEFORE the component: null = unpriced, 0 = included
          // (a plan row) or free (everything else), > 0 = priced. Only positive-cost rows
          // are split by provider kind. `paidRequests` is retained as the priced TOTAL
          // so existing consumers are not broken; the split is additive beside it.
          //
          // A `billed = false` row (zero-cost-unbilled-errors) is `cost = 0` too, but
          // no provider ran it, so it is NOT free traffic: it is counted apart in
          // `notBilledRequests`. `IS DISTINCT FROM` keeps a legacy NULL row free.
          //
          // A zero-cost PLAN row (kind `subscription`, or price source `included` for a
          // flat-rate custom endpoint) is `includedRequests`, never free: `isIncluded` and
          // `isFree` are exact complements over the rows that ran at cost 0 (cost-sql.ts),
          // so free + notBilled + paid + unpriced + included = requests. A row with
          // neither a kind nor a source recorded is never inferred included.
          freeRequests: intCount(isFree(requestLogs)),
          includedRequests: intCount(isIncluded(requestLogs)),
          notBilledRequests: intCount(sql`${requestLogs.billed} = false`),
          paidRequests: intCount(sql`${requestLogs.cost} > 0`),
          unpricedRequests: intCount(sql`${requestLogs.cost} is null`),
          // `subscriptionPricedRequests` / `subscriptionMicros` keep their definitions
          // (stop-pricing-subscriptions D10): a plan row recorded since is cost 0, so it
          // adds to neither and lands in `includedRequests` above; only rows recorded
          // BEFORE subscriptions stopped being priced keep their API-equivalent value here.
          subscriptionPricedRequests: intCount(
            sql`${requestLogs.cost} > 0 and ${requestLogs.providerKind} = 'subscription'`,
          ),
          cashPricedRequests: intCount(
            sql`${requestLogs.cost} > 0 and ${requestLogs.providerKind} is distinct from 'subscription'`,
          ),
          // Estimate provenance is a SEPARATE axis from the component. Scoped to the
          // REPORTED-SPEND population (cash + unknown) — the same rows `spend` above
          // sums — because this field is documented as a portion OF that total.
          // Narrowing it to known-cash would let a range whose spend is entirely
          // unclassified-and-estimated report `nativeFamilySpend: 0`, hiding that the
          // headline is estimate-priced. Subscription rows are excluded because they are
          // not in the total either. (The budget reader computes its own estimate figure
          // over whatever ITS basis meters — deliberately different; do not unify.)
          nativeMicros: microsSumIf(
            requestLogs.cost,
            sql`${requestLogs.priceSource} = 'native_family' and ${isCashLike(requestLogs.providerKind)}`,
          ),
          subscriptionMicros: subscriptionMicrosSum(requestLogs.cost, requestLogs.providerKind),
          unknownMicros: unknownMicrosSum(requestLogs.cost, requestLogs.providerKind),
          knownCashMicros: knownCashMicrosSum(requestLogs.cost, requestLogs.providerKind),
        })
        .from(requestLogs)
        .where(logRange(principal, range));
      const [attempt] = await db
        .select({
          spendMicros: cashMicrosSum(requestAttempts.cost, requestAttempts.providerKind),
          // Tokens now sum BOTH ledgers: an escalated cascade attempt consumed tokens the
          // user was billed for, so counting only the served row under-reports usage.
          // (Request counts stay served-only — an attempt is a billable call, not a user
          // request.)
          ...tokenSums(requestAttempts),
          nativeMicros: microsSumIf(
            requestAttempts.cost,
            sql`${requestAttempts.priceSource} = 'native_family' and ${isCashLike(requestAttempts.providerKind)}`,
          ),
          subscriptionMicros: subscriptionMicrosSum(
            requestAttempts.cost,
            requestAttempts.providerKind,
          ),
          unknownMicros: unknownMicrosSum(requestAttempts.cost, requestAttempts.providerKind),
          knownCashMicros: knownCashMicrosSum(requestAttempts.cost, requestAttempts.providerKind),
        })
        .from(requestAttempts)
        .where(attemptRange(principal, range));

      // Each component sums BOTH ledgers, each filtered by its own `created_at` —
      // identical per-row micro-dollar arithmetic to the total it is a portion of.
      const micros = Number(log?.spendMicros ?? 0) + Number(attempt?.spendMicros ?? 0);
      const nativeMicros = Number(log?.nativeMicros ?? 0) + Number(attempt?.nativeMicros ?? 0);
      const subscriptionMicros =
        Number(log?.subscriptionMicros ?? 0) + Number(attempt?.subscriptionMicros ?? 0);
      const unknownMicros = Number(log?.unknownMicros ?? 0) + Number(attempt?.unknownMicros ?? 0);
      const knownCashMicros =
        Number(log?.knownCashMicros ?? 0) + Number(attempt?.knownCashMicros ?? 0);
      const tokens = addTokens(addTokens(ZERO_TOKENS, log), attempt);
      return {
        spend: micros / 1_000_000,
        requests: Number(log?.requests ?? 0),
        ...tokens,
        successCount: Number(log?.successCount ?? 0),
        fallbackCount: Number(log?.fallbackCount ?? 0),
        errorCount: Number(log?.errorCount ?? 0),
        escalatedCount: Number(log?.escalatedCount ?? 0),
        estimatedCount: Number(log?.estimatedCount ?? 0),
        batchRequests: Number(log?.batchRequests ?? 0),
        freeRequests: Number(log?.freeRequests ?? 0),
        includedRequests: Number(log?.includedRequests ?? 0),
        notBilledRequests: Number(log?.notBilledRequests ?? 0),
        paidRequests: Number(log?.paidRequests ?? 0),
        unpricedRequests: Number(log?.unpricedRequests ?? 0),
        subscriptionPricedRequests: Number(log?.subscriptionPricedRequests ?? 0),
        cashPricedRequests: Number(log?.cashPricedRequests ?? 0),
        nativeFamilySpend: nativeMicros / 1_000_000,
        // `spend` above is cash + unknown. These expose the partition so a consumer can
        // reconstruct any basis, and so the UI can show a pure-cash figure without
        // inferring one by subtraction.
        cashSpend: knownCashMicros / 1_000_000,
        subscriptionSpend: subscriptionMicros / 1_000_000,
        unknownSpend: unknownMicros / 1_000_000,
      };
    },

    async timeseries(principal, range, bucket): Promise<AnalyticsTimeseriesPoint[]> {
      const logBucket = bucketExpr(requestLogs.createdAt, bucket);
      const logRows = await db
        .select({
          bucket: logBucket,
          requests: intCount(),
          // Reported spend EXCLUDES the subscription component (split-subscription-
          // spend) — this is what a `cash`-basis budget meters, so the two reconcile.
          spendMicros: cashMicrosSum(requestLogs.cost, requestLogs.providerKind),
          ...tokenSums(requestLogs),
          errorCount: intCount(sql`${requestLogs.status} = 'error'`),
          fallbackCount: intCount(sql`${requestLogs.status} = 'fallback'`),
          escalatedCount: intCount(sql`${requestLogs.escalated}`),
        })
        .from(requestLogs)
        .where(logRange(principal, range))
        .groupBy(logBucket);

      const attemptBucket = bucketExpr(requestAttempts.createdAt, bucket);
      const attemptRows = await db
        .select({
          bucket: attemptBucket,
          spendMicros: cashMicrosSum(requestAttempts.cost, requestAttempts.providerKind),
          // Tokens on this ledger too. Without them a bucket containing ONLY attempt rows
          // reported zero tokens beside a non-zero spend.
          ...tokenSums(requestAttempts),
        })
        .from(requestAttempts)
        .where(attemptRange(principal, range))
        .groupBy(attemptBucket);

      const points = new Map<number, AnalyticsTimeseriesPoint & { micros: number }>();
      for (const r of logRows) {
        const at = new Date(r.bucket).getTime();
        points.set(at, {
          bucket: new Date(at),
          requests: Number(r.requests),
          spend: 0,
          micros: Number(r.spendMicros),
          ...addTokens(ZERO_TOKENS, r),
          errorCount: Number(r.errorCount),
          fallbackCount: Number(r.fallbackCount),
          escalatedCount: Number(r.escalatedCount),
        });
      }
      for (const r of attemptRows) {
        const at = new Date(r.bucket).getTime();
        const p = points.get(at);
        if (p) {
          p.micros += Number(r.spendMicros);
          Object.assign(p, addTokens(p, r));
        } else
          points.set(at, {
            bucket: new Date(at),
            requests: 0,
            spend: 0,
            micros: Number(r.spendMicros),
            // An attempt-only bucket now carries its tokens instead of zero.
            ...addTokens(ZERO_TOKENS, r),
            errorCount: 0,
            fallbackCount: 0,
            escalatedCount: 0,
          });
      }
      return [...points.values()]
        .sort((a, b) => a.bucket.getTime() - b.bucket.getTime())
        .map(({ micros, ...p }) => ({ ...p, spend: micros / 1_000_000 }));
    },

    async breakdown(principal, range, dimension, limit, metric): Promise<AnalyticsBreakdownRow[]> {
      // One aggregate per key over both ledgers, ranked by the metric being ASKED for and
      // THEN truncated (see `rankDimension`). The by-model timeseries reads the same cells
      // through the same ranking, so a drawn model's total cannot drift from its row here.
      const totals = mergeCells(await dimensionCells(principal, range, dimension, null));
      const top = rankDimension(totals, metric)
        .slice(0, limit)
        .map(([key, v]) => ({
          key,
          spend: v.micros / 1_000_000,
          requests: v.requests,
          inputTokens: v.inputTokens,
          outputTokens: v.outputTokens,
          cacheReadTokens: v.cacheReadTokens,
          cacheWriteTokens: v.cacheWriteTokens,
          estimatedTokens: v.estimatedTokens,
        }));

      const labels = await resolveLabels(
        db,
        principal,
        dimension,
        top.map((t) => t.key).filter((k) => k !== ''),
      );
      return top.map((t) => ({
        ...t,
        label: t.key === '' ? null : (labels.get(t.key) ?? null),
      }));
    },

    async modelStack(principal, range, bucket, metric, limit): Promise<ModelStackView> {
      // The breakdown's own cells, kept per bucket, ranked by the breakdown's own ranking and
      // folded in ONE pass: membership of the drawn set, Other and every point come from one
      // snapshot of both ledgers. Labels are a second, owner-scoped read of the drawn keys only.
      const folded = foldModelStack(
        await dimensionCells(principal, range, 'model', bucket),
        metric,
        limit,
      );
      const labels = await resolveLabels(
        db,
        principal,
        'model',
        folded.series.map((s) => s.key).filter((k) => k !== ''),
      );
      return {
        metric,
        bucket,
        series: folded.series.map((s) => ({
          key: s.key,
          // A null model is the key `''` with no label; a deleted model or an id that is not
          // the caller's resolves to nothing and keeps its recorded key.
          label: s.key === '' ? null : (labels.get(s.key) ?? null),
          total: s.total,
          points: s.points,
        })),
        other: folded.other,
      };
    },

    /** Auto-performance aggregation (add-auto-performance-view): DISJOINT
     * partitions over the decision-telemetry columns; savings as per-row
     * integer micro-dollars against caller-resolved counterfactual rates
     * (tokens × $/1M IS micros — `round(usd × 1e6)` per row by construction,
     * mirroring `computeCost`'s null-on-missing-cache-component rule). */
    async autoPerformance(
      principal: Principal,
      range: AnalyticsRange,
      bucket: AnalyticsBucket,
      counterfactual: AutoCounterfactualRates | null,
    ): Promise<AutoPerformanceData> {
      const banded = and(
        logRange(principal, range),
        sql`${requestLogs.structuralBand} is not null`,
      ) as SQL;
      const cascadeBase = sql`${requestLogs.structuralBand} = 'ambiguous' and ${requestLogs.decisionLayer} = 'cascade'`;
      // ONE routed predicate shared by the routed-per-band counts AND the outcome
      // split (clink change-4 Med-1): a `decision_layer='semantic'` row with a
      // null/ambiguous band must contribute to NEITHER, so the four outcomes stay
      // disjoint + exhaustive over — and sum exactly to — the routed total.
      const semanticRouted = sql`${requestLogs.decisionLayer} = 'semantic' and ${requestLogs.semanticBand} in ('high','low')`;
      const [t] = await db
        .select({
          evaluated: intCount(),
          highRequests: intCount(sql`${requestLogs.structuralBand} = 'high'`),
          highDeclared: intCount(
            sql`${requestLogs.structuralBand} = 'high' and ${requestLogs.structuralBandSource} = 'declared'`,
          ),
          highUnroutable: intCount(
            sql`${requestLogs.structuralBand} = 'high' and ${requestLogs.decisionLayer} = 'default'`,
          ),
          lowRequests: intCount(sql`${requestLogs.structuralBand} = 'low'`),
          lowDeclared: intCount(
            sql`${requestLogs.structuralBand} = 'low' and ${requestLogs.structuralBandSource} = 'declared'`,
          ),
          lowUnroutable: intCount(
            sql`${requestLogs.structuralBand} = 'low' and ${requestLogs.decisionLayer} = 'default'`,
          ),
          ambiguous: intCount(sql`${requestLogs.structuralBand} = 'ambiguous'`),
          cascadeRequests: intCount(cascadeBase),
          qualityPassed: intCount(
            sql`${cascadeBase} and not ${requestLogs.escalated} and ${requestLogs.status} in ('success','fallback') and ${requestLogs.qualitySignal} is not null`,
          ),
          qualityUnknown: intCount(
            sql`${cascadeBase} and not ${requestLogs.escalated} and ${requestLogs.status} in ('success','fallback') and ${requestLogs.qualitySignal} is null`,
          ),
          failedOrCancelled: intCount(
            sql`${cascadeBase} and not ${requestLogs.escalated} and ${requestLogs.status} in ('error','cancelled')`,
          ),
          cascadeEscalated: intCount(sql`${cascadeBase} and ${requestLogs.escalated}`),
          // L2 semantic slice (add-semantic-dashboard D4). semantic_band non-null
          // ⊆ structural_band='ambiguous' ⊆ banded, so these are within `banded`.
          semanticEvaluated: intCount(sql`${requestLogs.semanticBand} is not null`),
          semanticRoutedHigh: intCount(
            sql`${semanticRouted} and ${requestLogs.semanticBand} = 'high'`,
          ),
          semanticRoutedLow: intCount(
            sql`${semanticRouted} and ${requestLogs.semanticBand} = 'low'`,
          ),
          // Routed outcome split — DISJOINT + EXHAUSTIVE over the SAME routed
          // population, so success+fallback+error+cancelled == routed total.
          semanticSuccess: intCount(sql`${semanticRouted} and ${requestLogs.status} = 'success'`),
          semanticFallback: intCount(sql`${semanticRouted} and ${requestLogs.status} = 'fallback'`),
          semanticError: intCount(sql`${semanticRouted} and ${requestLogs.status} = 'error'`),
          semanticCancelled: intCount(
            sql`${semanticRouted} and ${requestLogs.status} = 'cancelled'`,
          ),
          // Source split over EVALUATED rows.
          semanticBundled: intCount(
            sql`${requestLogs.semanticBand} is not null and ${requestLogs.semanticSource} = 'bundled'`,
          ),
          semanticLearned: intCount(
            sql`${requestLogs.semanticBand} is not null and ${requestLogs.semanticSource} = 'learned'`,
          ),
          fallthrough: intCount(
            sql`${requestLogs.structuralBand} = 'ambiguous' and ${requestLogs.decisionLayer} = 'default'`,
          ),
          // Disjoint per-stage exits (redesign-auto-routing-pipeline D6): the stage
          // that ROUTED each banded row, on `decision_layer` alone — no band
          // qualifier, so a malformed `semantic`+ambiguous row still counts once.
          // `default` is the COMPLEMENT, not an equality: no CHECK constrains the
          // column (NOT NULL only), so a banded row the proxy never writes on the
          // auto path lands there instead of opening a gap — Σ exits = evaluated.
          exitWorkload: intCount(sql`${requestLogs.decisionLayer} = 'workload'`),
          exitStructural: intCount(sql`${requestLogs.decisionLayer} = 'structural'`),
          exitSemantic: intCount(sql`${requestLogs.decisionLayer} = 'semantic'`),
          exitCascade: intCount(sql`${requestLogs.decisionLayer} = 'cascade'`),
          exitDefault: intCount(
            sql`${requestLogs.decisionLayer} not in ('workload','structural','semantic','cascade')`,
          ),
        })
        .from(requestLogs)
        .where(banded);

      const seriesBucket = bucketExpr(requestLogs.createdAt, bucket);
      const seriesRows = await db
        .select({
          bucket: seriesBucket,
          high: intCount(sql`${requestLogs.structuralBand} = 'high'`),
          low: intCount(sql`${requestLogs.structuralBand} = 'low'`),
          ambiguous: intCount(sql`${requestLogs.structuralBand} = 'ambiguous'`),
        })
        .from(requestLogs)
        .where(banded)
        .groupBy(seriesBucket)
        .orderBy(seriesBucket);

      // RANGE-INDEPENDENT: the tenant's earliest banded row ever.
      const [since] = await db
        .select({ min: sql<Date | null>`min(${requestLogs.createdAt})` })
        .from(requestLogs)
        .where(
          and(
            ownershipPredicate(requestLogs, principal),
            sql`${requestLogs.structuralBand} is not null`,
          ),
        );

      let savings: AutoPerformanceData['savings'] = null;
      if (counterfactual !== null) {
        const c = counterfactual;
        const qualityPassedCond = sql`${cascadeBase} and not ${requestLogs.escalated} and ${requestLogs.status} in ('success','fallback') and ${requestLogs.qualitySignal} is not null`;
        const crMissing = c.cacheReadPer1m === null ? sql`true` : sql`false`;
        const cwMissing = c.cacheWritePer1m === null ? sql`true` : sql`false`;
        // A quality-passed cascade row is never escalated, so its CHEAP leg is the served
        // row itself; a row whose cheap leg was served at the included state (a plan fee
        // is sunk, so what the strong model would have cost against it says nothing) is
        // uncostable, left out of the saving and counted in `uncostedRows`
        // (stop-pricing-subscriptions D9). The same `isIncluded` predicate the request mix
        // uses decides it, on the row OR on an attempt linked to it (a superseded call
        // lives in `request_attempt`; the attempt side is owner-scoped like every read).
        // `coalesce(…, false)` is load-bearing: `isIncluded` is NULL for a row whose kind
        // and source are both NULL, and a NULL here would drop the row from `rows` AND
        // from `uncostedRows` (both are `filter (where …)` over this predicate and its
        // negation).
        const rowPlanServed = isIncluded(requestLogs);
        const attemptPlanServed = sql`exists (select 1 from ${requestAttempts} where ${requestAttempts.requestLogId} = ${requestLogs.id} and ${ownershipPredicate(requestAttempts, principal)} and ${isIncluded(requestAttempts)})`;
        const planServed = sql`(coalesce(${rowPlanServed}, false) or ${attemptPlanServed})`;
        const uncostable = sql`(${requestLogs.cost} is null or (coalesce(${requestLogs.cacheReadTokens}, 0) > 0 and ${crMissing}) or (coalesce(${requestLogs.cacheWriteTokens}, 0) > 0 and ${cwMissing}) or ${planServed})`;
        // A rate is a BOUND PARAMETER, and Postgres types an untyped parameter from
        // the operator it meets: in `integer_column * $1` it resolves $1 to `integer`,
        // so the first fractional $/1M (1.4) killed the whole endpoint with 22P02
        // rather than costing the row. Pin every rate to `double precision` — the same
        // float arithmetic `computeCost` used to write the actual cost this subtracts.
        const rate = (v: number): SQL => sql`cast(${v} as double precision)`;
        const cfMicros = sql`round(${requestLogs.inputTokens} * ${rate(c.inputPer1m)} + ${requestLogs.outputTokens} * ${rate(c.outputPer1m)} + coalesce(${requestLogs.cacheReadTokens}, 0) * ${rate(c.cacheReadPer1m ?? 0)} + coalesce(${requestLogs.cacheWriteTokens}, 0) * ${rate(c.cacheWritePer1m ?? 0)})`;
        const deltaMicros = sql`(${cfMicros} - round(${requestLogs.cost} * 1000000))`;
        const [sums] = await db
          .select({
            rows: intCount(sql`not ${uncostable}`),
            uncostedRows: intCount(uncostable),
            netMicros: sql<number>`coalesce(sum(case when not ${uncostable} then ${deltaMicros} else 0 end), 0)`,
            grossMicros: sql<number>`coalesce(sum(case when not ${uncostable} and ${deltaMicros} > 0 then ${deltaMicros} else 0 end), 0)`,
            excessMicros: sql<number>`coalesce(sum(case when not ${uncostable} and ${deltaMicros} < 0 then -${deltaMicros} else 0 end), 0)`,
          })
          .from(requestLogs)
          .where(and(logRange(principal, range), qualityPassedCond));
        // Unknown-not-zero (r3-High-2): with no costable row the totals are
        // null, never a fabricated $0 — coverage still reports the exclusions.
        const costable = sums!.rows > 0;
        savings = {
          rows: sums!.rows,
          uncostedRows: sums!.uncostedRows,
          netMicros: costable ? Number(sums!.netMicros) : null,
          grossMicros: costable ? Number(sums!.grossMicros) : null,
          excessMicros: costable ? Number(sums!.excessMicros) : null,
        };
      }

      // Per-agent signal quality (add-auto-signal-honesty): two grouped scans
      // over the SAME all-epoch banded population (half-open range — never
      // BETWEEN), judgments in the pure module. The bucket cardinality is
      // bounded (≤ 101 two-decimal buckets per agent), so the merge is tiny.
      const ambiguousOnly = sql`${requestLogs.structuralBand} = 'ambiguous'`;
      const sqPerAgent = await db
        .select({
          agentId: requestLogs.agentId,
          bandedRows: intCount(),
          ambiguousRows: intCount(ambiguousOnly),
          distinctScores: sql<number>`cast(count(distinct ${requestLogs.structuralScore}) filter (where ${ambiguousOnly}) as int)`,
        })
        .from(requestLogs)
        .where(banded)
        .groupBy(requestLogs.agentId);
      // The operator-facing 2-decimal bucket (numeric rounding DEFINES the
      // bucket; ::float8 so node-pg hands back a number, not a string).
      const sqBucket = sql<number>`(round((${requestLogs.structuralScore})::numeric, 2))::float8`;
      const sqPerBucket = await db
        .select({ agentId: requestLogs.agentId, bucket: sqBucket, rows: intCount() })
        .from(requestLogs)
        .where(and(banded, ambiguousOnly, sql`${requestLogs.structuralScore} is not null`))
        .groupBy(requestLogs.agentId, sqBucket);
      // Owner-scoped labels via the SAME resolver the breakdown uses: a
      // denormalized foreign agent_id simply misses (null label) — another
      // tenant's name can never appear here.
      const sqLabels = await resolveLabels(
        db,
        principal,
        'agent',
        sqPerAgent.map((r) => r.agentId).filter((v): v is string => v !== null),
      );
      const signalQuality = computeSignalQuality(sqPerAgent, sqPerBucket, sqLabels);

      const iso = (v: Date | string | null | undefined): string | null =>
        v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString();

      // Workload mix (add-workload-telemetry D6): per present class — in-range
      // classified PARENT rows (requests, unpriced parents, cash-like micros via
      // the SHARED helper) plus in-range ATTEMPT rows joined to their (possibly
      // out-of-range) classified parent, BOTH sides owner-scoped, the attempt's
      // OWN created_at in range — cash-like micros + non-null-cost / null-cost
      // attempt counts so costability is decidable (null-is-unpriced /
      // zero-is-free). Merged in code over the UNION of classes; deterministic
      // order; revisions over in-range parents only; `since` range-independent;
      // `unclassified` = banded rows without a class (legacy or fault).
      const wlClassified = sql`${requestLogs.workloadClass} is not null`;
      const wlParents = await db
        .select({
          cls: requestLogs.workloadClass,
          requests: intCount(),
          // Routed by the workload stage (add-workload-routing): `none` is 0 by construction.
          routed: intCount(sql`${requestLogs.decisionLayer} = 'workload'`),
          unpriced: intCount(sql`${requestLogs.cost} is null`),
          micros: cashMicrosSum(requestLogs.cost, requestLogs.providerKind),
        })
        .from(requestLogs)
        .where(and(logRange(principal, range), wlClassified))
        .groupBy(requestLogs.workloadClass);
      const wlAttempts = await db
        .select({
          cls: requestLogs.workloadClass,
          micros: cashMicrosSum(requestAttempts.cost, requestAttempts.providerKind),
          costed: intCount(sql`${requestAttempts.cost} is not null`),
          unpriced: intCount(sql`${requestAttempts.cost} is null`),
        })
        .from(requestAttempts)
        .innerJoin(requestLogs, eq(requestAttempts.requestLogId, requestLogs.id))
        .where(
          and(
            ownershipPredicate(requestAttempts, principal),
            ownershipPredicate(requestLogs, principal),
            gte(requestAttempts.createdAt, range.from),
            lt(requestAttempts.createdAt, range.to),
            wlClassified,
          ),
        )
        .groupBy(requestLogs.workloadClass);
      const [wlUnclassified] = await db
        .select({ n: intCount() })
        .from(requestLogs)
        .where(and(banded, sql`${requestLogs.workloadClass} is null`));
      const [wlSince] = await db
        .select({ min: sql<Date | null>`min(${requestLogs.createdAt})` })
        .from(requestLogs)
        .where(and(ownershipPredicate(requestLogs, principal), wlClassified));
      const wlRevisions = await db
        .select({ revision: requestLogs.workloadRevision, requests: intCount() })
        .from(requestLogs)
        .where(and(logRange(principal, range), wlClassified))
        .groupBy(requestLogs.workloadRevision);
      const workloadMix = buildWorkloadMix(
        wlParents,
        wlAttempts,
        wlUnclassified?.n ?? 0,
        iso(wlSince?.min),
        wlRevisions,
      );
      return {
        evaluated: t!.evaluated,
        bands: {
          high: {
            requests: t!.highRequests,
            declared: t!.highDeclared,
            unroutable: t!.highUnroutable,
          },
          low: { requests: t!.lowRequests, declared: t!.lowDeclared, unroutable: t!.lowUnroutable },
          ambiguous: { requests: t!.ambiguous },
        },
        cascade: {
          requests: t!.cascadeRequests,
          qualityPassed: t!.qualityPassed,
          qualityUnknown: t!.qualityUnknown,
          failedOrCancelled: t!.failedOrCancelled,
          escalated: t!.cascadeEscalated,
        },
        semantic: {
          evaluated: t!.semanticEvaluated,
          routed: { high: t!.semanticRoutedHigh, low: t!.semanticRoutedLow },
          outcomes: {
            success: t!.semanticSuccess,
            fallback: t!.semanticFallback,
            error: t!.semanticError,
            cancelled: t!.semanticCancelled,
          },
          source: { bundled: t!.semanticBundled, learned: t!.semanticLearned },
        },
        fallthrough: t!.fallthrough,
        series: seriesRows.map((r) => ({
          bucket: iso(r.bucket)!,
          high: r.high,
          low: r.low,
          ambiguous: r.ambiguous,
        })),
        telemetrySince: iso(since?.min),
        savings,
        signalQuality,
        workloadMix,
        exits: {
          workload: t!.exitWorkload,
          structural: t!.exitStructural,
          semantic: t!.exitSemantic,
          cascade: t!.exitCascade,
          default: t!.exitDefault,
        },
      };
    },

    async calibrationStats(principal, range, args) {
      // The DECIDED population, fail-closed on provenance (r2-High-2), built from
      // the SHARED builders above so this and `calibrationEvidence` cannot drift.
      // Epoch equality is the freshness rail (r2-Med-3) — rows decided under an
      // earlier pair never re-qualify, whatever the async writer's clock says.
      const base = and(
        logRange(principal, range),
        calibrationShape(),
        // Membership, explicit (add-per-agent-calibration). Defaults to the
        // tenant so every caller predating the agent scope is unchanged —
        // and the tenant arm now also EXCLUDES agents holding their own pair.
        calibrationMembership(principal, args.scope ?? { kind: 'tenant' }, args.epoch),
      );
      const failure = calibrationFailure();
      const decided = calibrationDecided();
      const { highZone, lowZone } = calibrationZones(args);
      const [t] = await db
        .select({
          highSamples: intCount(sql`${decided} and ${highZone}`),
          highFailures: intCount(sql`${failure} and ${highZone}`),
          lowSamples: intCount(sql`${decided} and ${lowZone}`),
          lowFailures: intCount(sql`${failure} and ${lowZone}`),
        })
        .from(requestLogs)
        .where(base);
      return {
        highEdge: { samples: t!.highSamples, failures: t!.highFailures },
        lowEdge: { samples: t!.lowSamples, failures: t!.lowFailures },
      };
    },

    async calibrationEvidence(principal, range, args) {
      // SAME population as `calibrationStats` — shape + range from the shared
      // builders, epoch applied per-count rather than in the WHERE, because the
      // two views differ ONLY by it and must be read from identical rows.
      const base = and(logRange(principal, range), calibrationShape());
      const decided = calibrationDecided();
      const failure = calibrationFailure();
      const { highZone, lowZone, middle } = calibrationZones(args);
      const current = sql`${requestLogs.structuralEpoch} = ${args.epoch}`;

      const rows = await db
        .select({
          agentId: requestLogs.agentId,
          highSamplesCurrent: intCount(sql`${decided} and ${highZone} and ${current}`),
          highFailuresCurrent: intCount(sql`${failure} and ${highZone} and ${current}`),
          highSamplesWindow: intCount(sql`${decided} and ${highZone}`),
          highFailuresWindow: intCount(sql`${failure} and ${highZone}`),
          lowSamplesCurrent: intCount(sql`${decided} and ${lowZone} and ${current}`),
          lowFailuresCurrent: intCount(sql`${failure} and ${lowZone} and ${current}`),
          lowSamplesWindow: intCount(sql`${decided} and ${lowZone}`),
          lowFailuresWindow: intCount(sql`${failure} and ${lowZone}`),
          middleCurrent: intCount(sql`${decided} and ${middle} and ${current}`),
          middleWindow: intCount(sql`${decided} and ${middle}`),
        })
        .from(requestLogs)
        .where(base)
        .groupBy(requestLogs.agentId);

      // Owner-scoped labels only: a deleted agent, a keyless row and an id
      // denormalized from another tenant all resolve to null (the resolver has
      // already dropped anything not owned).
      const labels = await resolveLabels(
        db,
        principal,
        'agent',
        rows.map((r) => r.agentId).filter((v): v is string => v !== null),
      );
      return computeCalibrationEvidence(
        rows.map((r) => ({
          agentId: r.agentId,
          highSamplesCurrent: Number(r.highSamplesCurrent),
          highFailuresCurrent: Number(r.highFailuresCurrent),
          highSamplesWindow: Number(r.highSamplesWindow),
          highFailuresWindow: Number(r.highFailuresWindow),
          lowSamplesCurrent: Number(r.lowSamplesCurrent),
          lowFailuresCurrent: Number(r.lowFailuresCurrent),
          lowSamplesWindow: Number(r.lowSamplesWindow),
          lowFailuresWindow: Number(r.lowFailuresWindow),
          middleCurrent: Number(r.middleCurrent),
          middleWindow: Number(r.middleWindow),
        })),
        labels,
      );
    },

    async listRequests(principal, query) {
      const conds: SQL[] = [
        ownershipPredicate(requestLogs, principal),
        gte(requestLogs.createdAt, query.from),
        lt(requestLogs.createdAt, query.to),
      ];
      if (query.status !== undefined) conds.push(eq(requestLogs.status, query.status));
      if (query.decisionLayers !== undefined && query.decisionLayers.length > 0)
        conds.push(inArray(requestLogs.decisionLayer, query.decisionLayers));
      if (query.escalated !== undefined) conds.push(eq(requestLogs.escalated, query.escalated));
      // Execution mode (add-batch-inference): a null `price_mode` predates the
      // column and reads as `sync`, so the two filters partition every row.
      if (query.mode === 'batch') conds.push(sql`${requestLogs.batchId} is not null`);
      if (query.mode === 'sync') conds.push(sql`${requestLogs.batchId} is null`);
      if (query.batchId !== undefined) conds.push(eq(requestLogs.batchId, query.batchId));
      // add-agent-request-attribution: an ADDITIONAL predicate, never a
      // substitute for `conds[0]`'s ownership scope. `agent_id` is denormalized
      // with no FK, so this deliberately matches the RECORDED value: a deleted
      // agent's rows still return (their label resolves to null), and a foreign
      // id matches only the caller's own rows that carry it — never another
      // tenant's, because the owner predicate still stands beside it.
      if (query.agentId !== undefined) conds.push(eq(requestLogs.agentId, query.agentId));
      // add-request-id-echo-and-tag: two more exact matches beside the owner predicate, so a
      // foreign tag or id matches nothing, exactly like an unknown one.
      if (query.clientTag !== undefined) conds.push(eq(requestLogs.clientTag, query.clientTag));
      if (query.requestId !== undefined) conds.push(eq(requestLogs.id, query.requestId));
      if (query.cursor !== undefined) {
        // Bind the cursor timestamp as ::timestamptz so Postgres compares at the
        // column's full µs precision (the cursor carries the raw ::text value).
        const cursorTs = query.cursor.createdAt;
        conds.push(
          or(
            sql`${requestLogs.createdAt} < ${cursorTs}::timestamptz`,
            and(
              sql`${requestLogs.createdAt} = ${cursorTs}::timestamptz`,
              lt(requestLogs.id, query.cursor.id),
            ),
          ) as SQL,
        );
      }
      const raw = await db
        .select({
          ...getTableColumns(requestLogs),
          // A DateStyle-independent, always-UTC, µs-precision rendering (not raw
          // `::text`, whose format depends on the server's DateStyle) so the
          // cursor round-trips deterministically and `::timestamptz` re-parses it.
          createdAtText: sql<string>`to_char(${requestLogs.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        })
        .from(requestLogs)
        .where(and(...conds))
        .orderBy(desc(requestLogs.createdAt), desc(requestLogs.id))
        .limit(query.limit + 1);

      const hasMore = raw.length > query.limit;
      const page = raw.slice(0, query.limit);
      const last = page[page.length - 1];
      const nextCursor = hasMore && last ? encodeCursor(last) : null;
      // Strip the cursor-only helper column so it never reaches the safe view.
      const stripped = page.map(({ createdAtText: _t, ...r }) => r);
      return { rows: await enrich(db, principal, stripped), nextCursor };
    },
  };
}
