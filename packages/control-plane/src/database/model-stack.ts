/**
 * The pure core of the by-model timeseries (add-model-stack-chart, design D2).
 *
 * `breakdown` (the Spend by model card) and `modelStack` (the by-model chart) read the same
 * two-ledger population and must rank it the same way, or a drawn model's total would drift
 * from its row on the card. One ranking function and one cell shape are the mechanism that
 * makes drift impossible rather than merely discouraged: `breakdown` merges the cells to one
 * aggregate per key and ranks them with `rankDimension`; `foldModelStack` merges the very same
 * cells, ranks them with the very same `rankDimension`, and then splits the survivors into
 * per-bucket points. Membership of the drawn set, the folded "Other" and every point are
 * decided from ONE snapshot of the cells.
 *
 * No SQL, no database, no clock: every figure is summed in INTEGER units (micro-dollars,
 * tokens) and converted once at the edge, so a series' points sum to its `total` and a
 * `total` equals its breakdown row exactly.
 */
import type { AnalyticsMetric, AnalyticsTokens } from '@polyrouter/shared/server';
import type { ModelStackMetric, ModelStackOther, ModelStackPoint } from '@polyrouter/shared';

/** One ledger's aggregate for one key (and, for the bucketed read, one bucket). `micros` is
 * the per-row-rounded integer micro-dollar sum the reported spend uses (cash plus
 * unclassified, never subscription-kind). `requests` counts served rows only, so a cell from
 * the attempt ledger carries 0: an attempt is a billable call, not a user request. */
export interface DimAgg extends AnalyticsTokens {
  micros: number;
  requests: number;
  estimatedTokens: number;
}

/** One grouped row of either ledger: its key (`''` for a null dimension value), its UTC bucket
 * start in epoch milliseconds (null when the read is not bucketed), and the aggregate. */
export interface DimCell {
  key: string;
  bucketMs: number | null;
  agg: DimAgg;
}

/** A cell of a bucketed read: the bucket is always present. */
export type BucketedCell = DimCell & { bucketMs: number };

/** All four recorded token components. Not input plus output: `input_tokens` is the UNCACHED
 * input, so a total that dropped the cache components would under-report a cached workload. */
export const totalTokens = (t: AnalyticsTokens): number =>
  t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;

const blankAgg = (): DimAgg => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  micros: 0,
  requests: 0,
  estimatedTokens: 0,
});

/** Add `from` into `into`. Integer sums, so the order cells arrive in never matters. */
function addAgg(into: DimAgg, from: DimAgg): void {
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  into.cacheReadTokens += from.cacheReadTokens;
  into.cacheWriteTokens += from.cacheWriteTokens;
  into.micros += from.micros;
  into.requests += from.requests;
  into.estimatedTokens += from.estimatedTokens;
}

/** Collapse cells to one aggregate per key, over every bucket and both ledgers. The cells are
 * left untouched. */
export function mergeCells(cells: readonly DimCell[]): Map<string, DimAgg> {
  const totals = new Map<string, DimAgg>();
  for (const c of cells) {
    let e = totals.get(c.key);
    if (e === undefined) {
      e = blankAgg();
      totals.set(c.key, e);
    }
    addAgg(e, c.agg);
  }
  return totals;
}

/** Rank by the metric being ASKED for. Truncating is the caller's, AFTER this: taking the top
 * N by spend and re-sorting would silently drop a dimension value that leads on tokens and
 * trails on spend, producing a chart that is wrong only in what is missing from it. Ties break
 * on key so the row set is stable between requests. */
export function rankDimension(
  totals: ReadonlyMap<string, DimAgg>,
  metric: AnalyticsMetric,
): [string, DimAgg][] {
  const rank = (v: DimAgg): number =>
    metric === 'tokens' ? totalTokens(v) : metric === 'requests' ? v.requests : v.micros;
  return [...totals.entries()].sort((a, b) => rank(b[1]) - rank(a[1]) || a[0].localeCompare(b[0]));
}

/** A drawn series before its label is resolved (a catalog read, not the fold's). */
export interface FoldedSeries {
  key: string;
  total: number;
  points: ModelStackPoint[];
}

export interface FoldedModelStack {
  /** Descending by the metric, ties by key; at most `limit`. */
  series: FoldedSeries[];
  /** Null when no non-zero model ranks below the limit. */
  other: ModelStackOther | null;
}

/**
 * Rank the keys, keep the top `limit` with a non-zero total, and fold every other non-zero key
 * into one series.
 *
 * - A key whose total on the metric is zero is dropped BEFORE the cut: it is never a series
 *   and never counts in `other.models`. A free model with tokens but no spend is therefore
 *   absent under `spend` and present under `tokens`.
 * - Membership is decided by the range total, so a model that leads one bucket but trails over
 *   the range is folded into Other in EVERY bucket, never drawn in a bucket and folded in
 *   another.
 * - A point is a bucket's value, never a running total, and exists only where that value is
 *   non-zero; ascending. `total` is the integer sum converted once, so it equals the sum of its
 *   points (to the micro-dollar for spend, exactly for tokens).
 *
 * The result depends only on the multiset of cells, never their order.
 */
export function foldModelStack(
  cells: readonly BucketedCell[],
  metric: ModelStackMetric,
  limit: number,
): FoldedModelStack {
  const units = (a: DimAgg): number => (metric === 'tokens' ? totalTokens(a) : a.micros);
  const toValue = (u: number): number => (metric === 'tokens' ? u : u / 1_000_000);

  const ranked = rankDimension(mergeCells(cells), metric).filter(([, v]) => units(v) !== 0);
  const top = ranked.slice(0, Math.max(0, limit));
  const topKeys = new Set(top.map(([k]) => k));
  const foldedKeys = new Set(ranked.slice(top.length).map(([k]) => k));

  const perKey = new Map<string, Map<number, number>>(top.map(([k]) => [k, new Map()]));
  const otherBuckets = new Map<number, number>();
  const bump = (m: Map<number, number>, at: number, u: number): void => {
    m.set(at, (m.get(at) ?? 0) + u);
  };
  for (const c of cells) {
    const u = units(c.agg);
    if (topKeys.has(c.key)) bump(perKey.get(c.key)!, c.bucketMs, u);
    else if (foldedKeys.has(c.key)) bump(otherBuckets, c.bucketMs, u);
  }

  const points = (m: ReadonlyMap<number, number>): ModelStackPoint[] =>
    [...m.entries()]
      .filter(([, u]) => u !== 0)
      .sort((a, b) => a[0] - b[0])
      .map(([at, u]) => ({ bucket: new Date(at).toISOString(), value: toValue(u) }));

  const series = top.map(([key, v]) => ({
    key,
    total: toValue(units(v)),
    points: points(perKey.get(key)!),
  }));
  if (foldedKeys.size === 0) return { series, other: null };
  const otherUnits = ranked.slice(top.length).reduce((sum, [, v]) => sum + units(v), 0);
  return {
    series,
    other: { total: toValue(otherUnits), models: foldedKeys.size, points: points(otherBuckets) },
  };
}
