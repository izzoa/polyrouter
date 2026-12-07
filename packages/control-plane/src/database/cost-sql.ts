import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * Row-level integer micro-dollars: `Σ round(cost × 1e6)` — rounded **per row** (not
 * sum-then-round) with null → 0. The single source of truth for every spend reader
 * (budget enforcement #16, analytics, the weekly summary #15b): they all sum with this
 * identical expression and convert to dollars once at the edge (`micros / 1_000_000`),
 * so their figures reconcile exactly instead of drifting at the sub-µ$ margin a raw
 * float `sum(cost)` would introduce (invariant 4 — cost is one immutable number).
 */
export function microsSum(col: AnyPgColumn): SQL<number> {
  return sql<number>`coalesce(sum(round(coalesce(${col}, 0) * 1000000)), 0)`;
}

/** `microsSum` restricted to rows matching `cond` — identical per-row rounding, so a
 * split (e.g. native_family-priced spend) reconciles exactly with the total it is a
 * portion of (add-native-price-fallback). */
export function microsSumIf(col: AnyPgColumn, cond: SQL): SQL<number> {
  return sql<number>`coalesce(sum(case when ${cond} then round(coalesce(${col}, 0) * 1000000) else 0 end), 0)`;
}

/* ── Spend components (split-subscription-spend) ───────────────────────────────────
 *
 * A row's component is decided by its IMMUTABLE `provider_kind` snapshot — never by a
 * join against current provider configuration, which would let today's config
 * reclassify a past request (invariant 4):
 *
 *   subscription            → a flat-rate plan; NOT money owed
 *   api_key/custom/local    → cash; money owed
 *   NULL                    → unknown (predates the column); counted, but never
 *                             *described* as cash
 *
 * What the `subscription` component HOLDS changed in stop-pricing-subscriptions: a
 * subscription row recorded since then is cost 0 against zero unit prices labelled
 * `included` and adds nothing, so the component now sums the recorded API-equivalent
 * value of rows recorded BEFORE that change only (no row is backfilled, recomputed or
 * zeroed at read time: invariant 4). The partition and the NULL-safe expressions below
 * are unchanged.
 *
 * Every spend reader — the seven analytics sums AND budget metering — routes through
 * these, so a chart, a breakdown panel and a budget counter cannot disagree about what
 * a dollar means. `IS DISTINCT FROM` (not `<>`) is load-bearing: a plain inequality is
 * NULL for NULL rows, which would silently drop every pre-snapshot row from the total.
 */

/** True for rows that represent money owed — i.e. everything except subscription. */
export function isCashLike(kindCol: AnyPgColumn): SQL {
  return sql`${kindCol} IS DISTINCT FROM 'subscription'`;
}

/** Spend excluding subscription traffic: the reported total, and what a
 * `cash`-basis budget meters. Includes unknown rows (conservative — a row we cannot
 * classify keeps its prior treatment). */
export function cashMicrosSum(col: AnyPgColumn, kindCol: AnyPgColumn): SQL<number> {
  return microsSumIf(col, isCashLike(kindCol));
}

/** The subscription component, reported but never added to spend: the recorded
 * API-equivalent value of rows recorded BEFORE subscriptions stopped being priced (a plan
 * row recorded since is cost 0 and adds nothing). */
export function subscriptionMicrosSum(col: AnyPgColumn, kindCol: AnyPgColumn): SQL<number> {
  return microsSumIf(col, sql`${kindCol} = 'subscription'`);
}

/** Rows recorded before the snapshot existed. Inside the reported total, but surfaced
 * separately so nothing claims they are known cash. */
export function unknownMicrosSum(col: AnyPgColumn, kindCol: AnyPgColumn): SQL<number> {
  return microsSumIf(col, sql`${kindCol} IS NULL`);
}

/** True only for rows known to be cash — excludes unknown, unlike `isCashLike`. */
export function isKnownCash(kindCol: AnyPgColumn): SQL {
  return sql`${kindCol} IS NOT NULL AND ${kindCol} <> 'subscription'`;
}

/** Strictly-cash spend (excludes unknown) — lets a presentation layer show a pure cash
 * figure without inferring one by subtraction. */
export function knownCashMicrosSum(col: AnyPgColumn, kindCol: AnyPgColumn): SQL<number> {
  return microsSumIf(col, isKnownCash(kindCol));
}

/* ── Cost state of a served row (stop-pricing-subscriptions D4) ──────────────────────
 *
 * Orthogonal to the component above: a row's COST STATE says what a zero (or a missing
 * cost) means, and is decided from RECORDED columns only, never from current provider
 * configuration:
 *
 *   billed = false          → not billed (no provider ran it)         [request_log only]
 *   cost IS NULL            → unpriced (rendered "unknown")
 *   cost = 0, plan row      → INCLUDED: `provider_kind = 'subscription'` (catches a
 *                             subscription row recorded at 0 before the change, whose
 *                             model the catalog did not price) OR `price_source =
 *                             'included'` (catches a flat-rate custom endpoint, whose
 *                             kind is `custom`)
 *   cost = 0, anything else → FREE (a free model, a `local` row, a provider-free row,
 *                             a legacy row whose kind and source were never recorded)
 *   cost > 0                → priced, split by component
 *
 * `isIncluded` and `isFree` are exact complements over the rows that ran with cost 0
 * (`IS DISTINCT FROM`, so a row with NEITHER a kind NOR a source is FREE, never
 * included), which is what keeps `free + notBilled + paid + unpriced + included =
 * requests`. One definition serves every aggregate, so two surfaces cannot disagree.
 *
 * NULL warning for callers: `isIncluded` is NULL (not false) for a row whose cost is NULL
 * or whose kind and source are both NULL. A `count(*) filter (where …)` treats NULL as
 * false, which is what it wants; a caller that NEGATES it or ORs it into another
 * predicate must `coalesce(…, false)` (or compare `is not true`), or a row silently
 * drops out of both sides.
 */

/** The columns a cost-state predicate reads. `billed` exists on `request_log` only
 * (a `request_attempt` row is a superseded call that ran, so it is always billed). */
export interface CostStateColumns {
  cost: AnyPgColumn;
  providerKind: AnyPgColumn;
  priceSource: AnyPgColumn;
  billed?: AnyPgColumn;
}

/** `cost = 0` on a call that ran (`billed` is not false: NULL, a legacy row, still ran). */
function zeroCostAndRan(c: CostStateColumns): SQL {
  return c.billed ? sql`${c.cost} = 0 and ${c.billed} is distinct from false` : sql`${c.cost} = 0`;
}

/** A plan row served at the included state: cost exactly 0, the call ran, and the
 * recorded kind is `subscription` OR the recorded price source is `included`. */
export function isIncluded(c: CostStateColumns): SQL {
  return sql`${zeroCostAndRan(c)} and (${c.providerKind} = 'subscription' or ${c.priceSource} = 'included')`;
}

/** A zero-cost call that ran and is NOT included: a free model, a `local` row, a
 * provider-free row, or a legacy row whose kind and source were never recorded. */
export function isFree(c: CostStateColumns): SQL {
  return sql`${zeroCostAndRan(c)} and ${c.providerKind} is distinct from 'subscription' and ${c.priceSource} is distinct from 'included'`;
}
