/**
 * The by-model timeseries contract (add-model-stack-chart, design D1): what
 * `GET /api/analytics/timeseries/by-model` returns and what the Overview's "by model" chart
 * reads. One definition for the server that answers and the client that draws, the
 * `bridge-insights.ts` precedent. Browser-safe (root entry).
 *
 * Points are PER BUCKET values, never running totals, and sparse: an idle bucket has no point.
 * Accumulating across buckets and carrying flat through idle ones is the reader's. Spend is in
 * USD (the integer micro-dollar sum converted once) and tokens are a plain count, so a series'
 * points sum to its `total` (to the micro-dollar for spend, exactly for tokens). Nothing here
 * carries a prompt, a response or a credential.
 */

/** What the by-model read ranks and draws by. `requests` is deliberately absent: a request
 * count is not a magnitude that stacks into a cumulative total of usage, and the endpoint
 * answers a 400 for it. */
export const MODEL_STACK_METRICS = ['spend', 'tokens'] as const;
export type ModelStackMetric = (typeof MODEL_STACK_METRICS)[number];

/** The most models a read returns, and the default. One per hue slot of the series palette
 * (`--series-1` to `--series-3`): a larger limit could return a series with no colour. A
 * frontend test asserts this equals the number of hue tokens, so raising it is a change to
 * both. */
export const MODEL_STACK_DEFAULT_LIMIT = 3;
export const MODEL_STACK_MAX_LIMIT = 3;

/** The analytics buckets, UTC-aligned (the `AnalyticsBucket` of the persistence port). */
export type ModelStackBucket = 'hour' | 'day' | 'week' | 'month';

/** One series' value in one UTC-aligned bucket. `bucket` is the ISO instant of the bucket
 * start (the first bucket's start may precede the range's `from`). */
export interface ModelStackPoint {
  bucket: string;
  value: number;
}

/** One drawn model. `key` is the recorded model id (`''` when the rows carry none), `label`
 * the owner's catalog name for it, or null when the key is `''`, the model was deleted, or
 * the id is not the caller's. `total` is the whole-range figure and equals that model's row
 * on the `model` breakdown for the same range and metric. */
export interface ModelStackSeries {
  key: string;
  label: string | null;
  total: number;
  points: ModelStackPoint[];
}

/** Every model that ranked below the limit, folded into one series. `models` counts only the
 * folded models with a non-zero total on the metric. Kept apart from `series` so it can never
 * collide with a real key. */
export interface ModelStackOther {
  total: number;
  models: number;
  points: ModelStackPoint[];
}

/** The read's answer: `series` is descending by `total` (rank 1 first), at most `limit`, and
 * `[]` when nothing is non-zero; `other` is null when no non-zero model ranks below the
 * limit. */
export interface ModelStackView {
  metric: ModelStackMetric;
  bucket: ModelStackBucket;
  series: ModelStackSeries[];
  other: ModelStackOther | null;
}
