import {
  type ModelStackBucket,
  type ModelStackMetric,
  type ModelStackPoint,
  type ModelStackView,
} from '@polyrouter/shared';
import { labelOf } from './api';
import { fmtTokensCompact, microsOfUsd, money } from './figures';

/** The by-model chart's pure data layer (add-model-stack-chart design D2, D3, D6, D8): the read's
 * per-bucket points in, a drawable cumulative stack and its text key out.
 *
 * Everything is summed in INTEGER units (micro-dollars for spend, tokens for tokens) and only
 * converted to display units when handed to the plot, so a series' end value equals the Spend by
 * model card's row exactly: `0.1 + 0.2` in floats is `0.30000000000000004`, in micros it is
 * `300000`. Nothing here reads the clock: the x axis is the window the read was made for. */

/** The colour slots, one per hue token (`--series-1` to `--series-3`). `Other` is not a slot: it is
 * always the neutral, so it never takes one from a model. */
export const STACK_SLOTS = [1, 2, 3] as const;
export type StackSlot = (typeof STACK_SLOTS)[number];

/** What a model has held since it was first drawn. An array, never a record: a model id may be
 * `constructor` or `__proto__`. Holds only the models currently drawn, in rank order. */
export type SlotMemory = readonly { key: string; slot: StackSlot }[];

/** The window a read was made for: ISO instants, `[from, to)`. */
export interface StackWindow {
  from: string;
  to: string;
}

/** The unit a metric is summed in. */
const unitOf = (metric: ModelStackMetric): 'micros' | 'tokens' =>
  metric === 'spend' ? 'micros' : 'tokens';

/* ---- time grid -------------------------------------------------------------------------- */

const HOUR_S = 3600;
const DAY_S = 86_400;

/** The UTC start of the bucket holding `t` (epoch seconds), as `date_trunc` aligns it: a week
 * starts on Monday. */
function bucketStart(t: number, bucket: ModelStackBucket): number {
  switch (bucket) {
    case 'hour':
      return Math.floor(t / HOUR_S) * HOUR_S;
    case 'day':
      return Math.floor(t / DAY_S) * DAY_S;
    case 'week': {
      const day = Math.floor(t / DAY_S) * DAY_S;
      const sinceMonday = (new Date(day * 1000).getUTCDay() + 6) % 7;
      return day - sinceMonday * DAY_S;
    }
    case 'month': {
      const d = new Date(t * 1000);
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
    }
  }
}

/** The instant one bucket ends and the next starts, given the START of the bucket. */
function bucketEnd(start: number, bucket: ModelStackBucket): number {
  switch (bucket) {
    case 'hour':
      return start + HOUR_S;
    case 'day':
      return start + DAY_S;
    case 'week':
      return start + 7 * DAY_S;
    case 'month': {
      const d = new Date(start * 1000);
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000;
    }
  }
}

/** The x grid in epoch SECONDS: the range start, every UTC bucket end strictly inside the range,
 * and the range end. A running total is true at the END of its bucket, where the requests chart
 * (a rate) plots at the bucket start. A window that is not positive reads `[from, from]`, so
 * the grid always has a start and a last slot for a value to land on. */
export function stackGrid(window: StackWindow, bucket: ModelStackBucket): number[] {
  const fromS = Date.parse(window.from) / 1000;
  const toS = Date.parse(window.to) / 1000;
  if (!(toS > fromS)) return [fromS, fromS];
  const xs = [fromS];
  for (
    let end = bucketEnd(bucketStart(fromS, bucket), bucket);
    end < toS;
    end = bucketEnd(end, bucket)
  )
    xs.push(end);
  xs.push(toS);
  return xs;
}

/** A point's value in integer units: micro-dollars for spend (the wire's dollars are whole
 * micros divided by 1e6, so rounding recovers the recorded sum), a whole count for tokens. */
const unitsOf = (value: number, unit: 'micros' | 'tokens'): number =>
  unit === 'micros' ? microsOfUsd(value) : Math.round(value);

/** One series' per-bucket points laid onto the grid, in integer units. Index 0 (the range start)
 * is always 0. A bucket's value lands on the first grid point at or after its END, so the last
 * partial bucket lands on the range end; a point whose bucket is misaligned is folded onto the
 * nearest slot, never dropped, so the values always sum to the points. */
export function bucketValues(
  points: readonly ModelStackPoint[],
  xs: readonly number[],
  bucket: ModelStackBucket,
  unit: 'micros' | 'tokens',
): number[] {
  const out = xs.map(() => 0);
  const last = xs.length - 1;
  for (const p of points) {
    const end = bucketEnd(bucketStart(Date.parse(p.bucket) / 1000, bucket), bucket);
    let i = 1;
    while (i < last && (xs[i] as number) < end) i += 1;
    const slot = Math.min(i, last);
    out[slot] = (out[slot] as number) + unitsOf(p.value, unit);
  }
  return out;
}

/** A running total. An idle bucket carries it flat, never back to zero. */
export function cumulate(values: readonly number[]): number[] {
  let run = 0;
  return values.map((v) => (run += v));
}

/** Stacked boundaries, bottom first: `out[k][i]` is the sum of the first `k + 1` series at `i`,
 * so a series that adds nothing sits exactly on the boundary below it. */
export function stackCumulative(series: readonly (readonly number[])[]): number[][] {
  const out: number[][] = [];
  for (const row of series) {
    const below = out[out.length - 1];
    out.push(row.map((v, i) => v + (below?.[i] ?? 0)));
  }
  return out;
}

/* ---- colour slots ----------------------------------------------------------------------- */

/** A model's colour is its slot for the session, never its rank (design D6). A model that stays
 * drawn keeps its slot, a newcomer takes the lowest free slot in rank order, and a model no
 * longer drawn frees its slot. Only the first `STACK_SLOTS.length` ranked keys are coloured.
 * Idempotent: feeding the result back with the same ranking changes nothing. */
export function assignSlots(previous: SlotMemory, ranked: readonly string[]): SlotMemory {
  const keys = [...new Set(ranked)].slice(0, STACK_SLOTS.length);
  const held = new Map<string, StackSlot>();
  const taken = new Set<StackSlot>();
  for (const key of keys) {
    const had = previous.find((m) => m.key === key);
    if (had !== undefined && !taken.has(had.slot)) {
      held.set(key, had.slot);
      taken.add(had.slot);
    }
  }
  for (const key of keys) {
    if (held.has(key)) continue;
    const free = STACK_SLOTS.find((s) => !taken.has(s));
    if (free === undefined) continue;
    held.set(key, free);
    taken.add(free);
  }
  return keys.flatMap((key) => {
    const slot = held.get(key);
    return slot === undefined ? [] : [{ key, slot }];
  });
}

/* ---- the drawable chart ----------------------------------------------------------------- */

const OTHER_NAME = 'Other';

/** One row of the text key. `total` is the series' end value in integer units; `value` is that
 * figure as the card writes it. Identity is `key`, never the name: two models may share a label. */
export type ModelStackEntry =
  | { kind: 'model'; key: string; name: string; slot: StackSlot; total: number; value: string }
  | {
      kind: 'other';
      name: typeof OTHER_NAME;
      slot: 'other';
      total: number;
      value: string;
      /** The models folded into it that have usage. */
      models: number;
      /** `Other · 7 models`, `Other · 1 model`. */
      label: string;
    };

export interface ModelStackChartData {
  metric: ModelStackMetric;
  bucket: ModelStackBucket;
  /** No series has a non-zero total: say so, draw no flat line. */
  empty: boolean;
  /** uPlot data: the x grid in epoch seconds, then each series' STACKED running total in display
   * units (US dollars or tokens), bottom first (rank 1), `Other` last. */
  data: [number[], ...number[][]];
  /** One per plotted series, in `data` order. */
  stack: { label: string; slot: StackSlot | 'other' }[];
  /** The key, in rank order with `Other` last: the reverse of how uPlot paints. */
  entries: ModelStackEntry[];
  /** The sum of every series' end value in integer units. */
  total: number;
  /** The models with usage in the range: those drawn plus those folded into `Other`. */
  models: number;
  /** The total, the cut, and what the figures are. */
  caption: string;
  /** The loaded window in epoch seconds, never the clock. */
  xExtent: [number, number];
  /** `[0, 1.1 x top of the stack]`, in display units. */
  yExtent: [number, number];
  /** Integer ticks when a token maximum is under 10, so no tick label repeats. */
  ySplits?: number[];
}

/** `Other · 7 models`, `Other · 1 model`. */
export function otherLabel(models: number): string {
  return `${OTHER_NAME} · ${String(models)} ${models === 1 ? 'model' : 'models'}`;
}

/** What the chart drew out of the models it covers: `top 3 of 9 models, the rest as Other` when
 * some were folded, else `all 2 models` (never `top 3 of 2`). */
export function cutText(models: number, drawn: number, folded: boolean): string {
  return folded
    ? `top ${String(drawn)} of ${String(models)} models, the rest as Other`
    : `all ${String(models)} ${models === 1 ? 'model' : 'models'}`;
}

interface Row {
  key: string | null;
  label: string | null;
  points: readonly ModelStackPoint[];
  /** The end value in integer units: the sum of the points. */
  total: number;
}

/** The drawn series with their integer totals, zero-total ones dropped (the server drops them
 * too; this keeps the chart true to whatever it is handed). */
function rowsOf(view: ModelStackView): { models: Row[]; other: Row | null } {
  const unit = unitOf(view.metric);
  const row = (
    key: string | null,
    label: string | null,
    points: readonly ModelStackPoint[],
  ): Row => ({
    key,
    label,
    points,
    total: points.reduce((sum, p) => sum + unitsOf(p.value, unit), 0),
  });
  const other = view.other === null ? null : row(null, null, view.other.points);
  return {
    models: view.series.map((s) => row(s.key, s.label, s.points)).filter((r) => r.total > 0),
    other: other !== null && other.total > 0 ? other : null,
  };
}

/** The keys of the models a read draws, in rank order: what the store hands `assignSlots`. */
export function drawnKeys(view: ModelStackView): string[] {
  return rowsOf(view).models.map((r) => r.key as string);
}

/** A read's answer as a drawable stack. `slots` is the session's memory (resolved again here, so
 * a model missing from it still gets a slot). Pure: the same inputs give the same chart, and
 * nothing reads the clock. */
export function toModelStackChart(
  view: ModelStackView,
  window: StackWindow,
  slots: SlotMemory,
): ModelStackChartData {
  const xs = stackGrid(window, view.bucket);
  const { models, other } = rowsOf(view);
  const memory = assignSlots(
    slots,
    models.map((r) => r.key as string),
  );
  const slotOf = (key: string): StackSlot =>
    memory.find((m) => m.key === key)?.slot ?? STACK_SLOTS[0];
  const tokens = view.metric === 'tokens';
  const show = (n: number): string => (tokens ? fmtTokensCompact(n) : money(n, 'cents'));
  const folded = view.other === null ? 0 : view.other.models;
  const count = models.length + (other === null ? 0 : folded);

  const entries: ModelStackEntry[] = models.map((r) => ({
    kind: 'model',
    key: r.key as string,
    name: labelOf(r.label, r.key === '' ? null : r.key),
    slot: slotOf(r.key as string),
    total: r.total,
    value: show(r.total),
  }));
  if (other !== null)
    entries.push({
      kind: 'other',
      name: OTHER_NAME,
      slot: 'other',
      total: other.total,
      value: show(other.total),
      models: folded,
      label: otherLabel(folded),
    });

  const plotted = [...models, ...(other === null ? [] : [other])];
  const unit = unitOf(view.metric);
  const stacked = stackCumulative(
    plotted.map((r) => cumulate(bucketValues(r.points, xs, view.bucket, unit))),
  );
  const scale = tokens ? 1 : 1_000_000;
  const ys = stacked.map((row) => row.map((v) => v / scale));
  const topUnits = stacked.at(-1)?.at(-1) ?? 0;
  const top = topUnits / scale;
  const total = plotted.reduce((sum, r) => sum + r.total, 0);

  const caption =
    entries.length === 0
      ? ''
      : [
          `${tokens ? `${fmtTokensCompact(total)} tokens` : money(total, 'cents')} total`,
          cutText(count, models.length, other !== null),
          'recorded requests',
          ...(view.bucket === 'day' ? ['days are UTC'] : []),
        ].join(' · ');

  // Integer ticks while the maximum is under 10 tokens: uPlot's own fractional ticks would round
  // to repeated labels (`1`, `1`, `2`). At most five ticks, so they stay clear of each other.
  const step = Math.max(1, Math.ceil(top / 4));
  const ySplits =
    tokens && top > 0 && top < 10
      ? Array.from({ length: Math.floor((top * 1.1) / step) + 1 }, (_, i) => i * step)
      : null;

  return {
    metric: view.metric,
    bucket: view.bucket,
    empty: entries.length === 0,
    data: [xs, ...ys],
    stack: entries.map((e) => ({ label: e.name, slot: e.slot })),
    entries,
    total,
    models: count,
    caption,
    xExtent: [xs[0] as number, xs[xs.length - 1] as number],
    yExtent: [0, top > 0 ? top * 1.1 : 1],
    ...(ySplits === null ? {} : { ySplits }),
  };
}
