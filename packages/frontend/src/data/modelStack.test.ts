import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MODEL_STACK_MAX_LIMIT,
  type ModelStackMetric,
  type ModelStackPoint,
  type ModelStackView,
} from '@polyrouter/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { breakdownToSpend } from './analytics';
import type { BreakdownRow } from './api';
import { microsOfUsd } from './figures';
import {
  assignSlots,
  bucketValues,
  cumulate,
  cutText,
  drawnKeys,
  otherLabel,
  stackCumulative,
  stackGrid,
  STACK_SLOTS,
  toModelStackChart,
  type ModelStackEntry,
  type SlotMemory,
} from './modelStack';

afterEach(() => {
  vi.useRealTimers();
});

const iso = (s: number): string => new Date(s * 1000).toISOString();
const secs = (t: string): number => Date.parse(t) / 1000;

/** A seven-day window that starts and ends mid-day, so the first and last buckets are partial. */
const WINDOW = { from: '2026-12-01T13:30:00.000Z', to: '2026-12-08T13:30:00.000Z' };
/** The day buckets' starts, as the server returns them. `day(1)` is 2026-12-01T00:00Z. */
const day = (d: number): string => `2026-12-${String(d).padStart(2, '0')}T00:00:00.000Z`;
const point = (d: number, value: number): ModelStackPoint => ({ bucket: day(d), value });

describe('stackGrid: the range start, every UTC bucket end inside the range, the range end', () => {
  it('lays a mid-day seven-day window on seven midnights between its two ends', () => {
    const xs = stackGrid(WINDOW, 'day');
    expect(xs.map(iso)).toEqual([
      '2026-12-01T13:30:00.000Z',
      '2026-12-02T00:00:00.000Z',
      '2026-12-03T00:00:00.000Z',
      '2026-12-04T00:00:00.000Z',
      '2026-12-05T00:00:00.000Z',
      '2026-12-06T00:00:00.000Z',
      '2026-12-07T00:00:00.000Z',
      '2026-12-08T00:00:00.000Z',
      '2026-12-08T13:30:00.000Z',
    ]);
  });

  it('lists a range end that falls on a boundary once', () => {
    const xs = stackGrid({ from: WINDOW.from, to: '2026-12-08T00:00:00.000Z' }, 'day');
    expect(xs.at(-1)).toBe(secs('2026-12-08T00:00:00.000Z'));
    expect(xs.filter((x) => x === secs('2026-12-08T00:00:00.000Z'))).toHaveLength(1);
    expect(xs).toHaveLength(8);
  });

  it('puts a range start that falls on a boundary first, and its own end second', () => {
    const xs = stackGrid(
      { from: '2026-12-01T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z' },
      'day',
    );
    expect(xs.map(iso)).toEqual([
      '2026-12-01T00:00:00.000Z',
      '2026-12-02T00:00:00.000Z',
      '2026-12-03T00:00:00.000Z',
    ]);
  });

  it('lays a 24h window on hourly ends: 24 inside, plus the two range ends', () => {
    const xs = stackGrid(
      { from: '2026-12-01T13:30:00.000Z', to: '2026-12-02T13:30:00.000Z' },
      'hour',
    );
    expect(xs).toHaveLength(26);
    expect(xs[1]).toBe(secs('2026-12-01T14:00:00.000Z'));
    expect(xs[24]).toBe(secs('2026-12-02T13:00:00.000Z'));
  });

  it('aligns a week on Monday and a month on the 1st, in UTC', () => {
    const weeks = stackGrid(
      { from: '2026-12-02T09:00:00.000Z', to: '2026-12-22T00:00:00.000Z' },
      'week',
    );
    // 2026-12-02 is a Wednesday: its week ends Monday 12-07, then 12-14 and 12-21.
    expect(weeks.slice(1, -1).map(iso)).toEqual([
      '2026-12-07T00:00:00.000Z',
      '2026-12-14T00:00:00.000Z',
      '2026-12-21T00:00:00.000Z',
    ]);
    const months = stackGrid(
      { from: '2026-11-20T00:00:00.000Z', to: '2027-02-10T00:00:00.000Z' },
      'month',
    );
    expect(months.slice(1, -1).map(iso)).toEqual([
      '2026-12-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
      '2027-02-01T00:00:00.000Z',
    ]);
  });

  it('gives a window that is not positive a grid with a start and a last slot', () => {
    expect(stackGrid({ from: WINDOW.to, to: WINDOW.from }, 'day')).toHaveLength(2);
    expect(stackGrid({ from: WINDOW.from, to: WINDOW.from }, 'day')).toHaveLength(2);
  });
});

describe('bucketValues: a bucket lands on its END, in integer units, with no value dropped', () => {
  const xs = stackGrid(WINDOW, 'day');

  it('puts each bucket on the grid point at its end and leaves the range start at zero', () => {
    const v = bucketValues([point(2, 1.5), point(4, 2)], xs, 'day', 'micros');
    // Day 2 ends at 12-03T00:00 (index 2), day 4 at 12-05T00:00 (index 4).
    expect(v).toEqual([0, 0, 1_500_000, 0, 2_000_000, 0, 0, 0, 0]);
  });

  it('puts the first bucket, which began before the range, on the first end', () => {
    const v = bucketValues([point(1, 3)], xs, 'day', 'micros');
    expect(v[0]).toBe(0);
    expect(v[1]).toBe(3_000_000);
  });

  it('puts the last, partial bucket on the range end', () => {
    const v = bucketValues([point(8, 4)], xs, 'day', 'micros');
    expect(v.at(-1)).toBe(4_000_000);
    expect(v.slice(0, -1).every((n) => n === 0)).toBe(true);
  });

  it('sums in micro-dollars, so 0.1 + 0.2 is exactly 300000', () => {
    const v = bucketValues([point(2, 0.1), point(2, 0.2)], xs, 'day', 'micros');
    expect(v.reduce((a, b) => a + b, 0)).toBe(300_000);
    expect(0.1 + 0.2).not.toBe(0.3);
  });

  it('rounds tokens to whole counts and keeps them as they are', () => {
    const v = bucketValues([point(2, 1200), point(3, 7)], xs, 'day', 'tokens');
    expect(v).toEqual([0, 0, 1200, 7, 0, 0, 0, 0, 0]);
    expect(v.every(Number.isInteger)).toBe(true);
  });

  it('folds a misaligned bucket onto the nearest slot rather than dropping it', () => {
    const off: ModelStackPoint = { bucket: '2026-12-03T00:00:01.000Z', value: 2 };
    const v = bucketValues([off], xs, 'day', 'micros');
    expect(v.reduce((a, b) => a + b, 0)).toBe(2_000_000);
    // Its day ends 12-04T00:00, the grid point at index 3.
    expect(v[3]).toBe(2_000_000);
  });

  it('never drops a bucket that ends past the range end or starts before the range start', () => {
    const early: ModelStackPoint = { bucket: '2026-11-30T00:00:00.000Z', value: 1 };
    const late: ModelStackPoint = { bucket: '2026-12-20T00:00:00.000Z', value: 2 };
    const v = bucketValues([early, late], xs, 'day', 'micros');
    expect(v.reduce((a, b) => a + b, 0)).toBe(3_000_000);
    expect(v[0]).toBe(0);
  });
});

describe('cumulate: running totals that carry flat', () => {
  it('carries a total flat through an idle bucket', () => {
    expect(cumulate([0, 5, 0, 0, 2])).toEqual([0, 5, 5, 5, 7]);
  });
  it('carries it flat to the range end after the last usage', () => {
    expect(cumulate([0, 0, 4, 0, 0, 0])).toEqual([0, 0, 4, 4, 4, 4]);
  });
  it('ramps to a single non-empty bucket and runs flat after it', () => {
    const c = cumulate(bucketValues([point(3, 9)], stackGrid(WINDOW, 'day'), 'day', 'tokens'));
    expect(c).toEqual([0, 0, 0, 9, 9, 9, 9, 9, 9]);
  });
  it('starts every series at zero at the range start', () => {
    const xs = stackGrid(WINDOW, 'day');
    for (const points of [[point(1, 1)], [point(5, 2)], [point(8, 3)], []]) {
      expect(cumulate(bucketValues(points, xs, 'day', 'micros'))[0]).toBe(0);
    }
  });
});

describe('stackCumulative: boundaries stack bottom first', () => {
  it('adds each series onto the one below, so no boundary dips under its neighbour', () => {
    const a = cumulate([0, 4, 0, 1]);
    const b = cumulate([0, 0, 3, 0]);
    const c = cumulate([0, 0, 0, 2]);
    const stacked = stackCumulative([a, b, c]);
    expect(stacked[0]).toEqual(a);
    expect(stacked[1]).toEqual([0, 4, 7, 8]);
    expect(stacked[2]).toEqual([0, 4, 7, 10]);
    for (let k = 1; k < stacked.length; k += 1)
      for (let i = 0; i < a.length; i += 1)
        expect(stacked[k]![i]).toBeGreaterThanOrEqual(stacked[k - 1]![i]!);
  });
  it('sits a series that adds nothing exactly on the boundary below it', () => {
    const stacked = stackCumulative([cumulate([0, 4, 0, 1]), cumulate([0, 0, 0, 0])]);
    expect(stacked[1]).toEqual(stacked[0]);
  });
  it('is equal to the boundary below until the series first has a value', () => {
    const stacked = stackCumulative([cumulate([0, 2, 2, 2]), cumulate([0, 0, 0, 5])]);
    expect(stacked[1]!.slice(0, 3)).toEqual(stacked[0]!.slice(0, 3));
    expect(stacked[1]![3]).toBeGreaterThan(stacked[0]![3]!);
  });
  it('returns nothing for no series', () => {
    expect(stackCumulative([])).toEqual([]);
  });
});

describe('assignSlots: a model keeps its colour slot, not its rank (design D6)', () => {
  const mem = (...entries: [string, 1 | 2 | 3][]): SlotMemory =>
    entries.map(([key, slot]) => ({ key, slot }));

  it('gives a first view the slots in rank order', () => {
    expect(assignSlots([], ['a', 'b', 'c'])).toEqual(mem(['a', 1], ['b', 2], ['c', 3]));
  });
  it('lets a survivor keep its slot when its rank changes', () => {
    expect(assignSlots(mem(['a', 1], ['b', 2], ['c', 3]), ['b', 'a', 'c'])).toEqual(
      mem(['b', 2], ['a', 1], ['c', 3]),
    );
  });
  it('gives a newcomer the slot a dropped model freed, and leaves the survivors alone', () => {
    // b (slot 2) falls out of the top three and d enters: d takes slot 2.
    expect(assignSlots(mem(['a', 1], ['b', 2], ['c', 3]), ['a', 'c', 'd'])).toEqual(
      mem(['a', 1], ['c', 3], ['d', 2]),
    );
  });
  it('gives newcomers the lowest free slot, in rank order', () => {
    expect(assignSlots(mem(['a', 3]), ['b', 'a', 'c'])).toEqual(mem(['b', 1], ['a', 3], ['c', 2]));
  });
  it('lets a dropped model free its slot, so a later newcomer can take it', () => {
    const once = assignSlots(mem(['a', 1], ['b', 2], ['c', 3]), ['a']);
    expect(once).toEqual(mem(['a', 1]));
    expect(assignSlots(once, ['a', 'x'])).toEqual(mem(['a', 1], ['x', 2]));
  });
  it('can change all three slots when no model survives', () => {
    expect(assignSlots(mem(['a', 1], ['b', 2], ['c', 3]), ['d', 'e', 'f'])).toEqual(
      mem(['d', 1], ['e', 2], ['f', 3]),
    );
  });
  it('colours only the first three ranked keys, and gives Other no slot at all', () => {
    const out = assignSlots([], ['a', 'b', 'c', 'd', 'e']);
    expect(out.map((m) => m.key)).toEqual(['a', 'b', 'c']);
    expect(out.map((m) => m.slot as unknown)).not.toContain('other');
    expect(new Set(out.map((m) => m.slot)).size).toBe(out.length);
  });
  it('is idempotent', () => {
    const first = assignSlots(mem(['a', 2]), ['b', 'a']);
    expect(assignSlots(first, ['b', 'a'])).toEqual(first);
  });
  it('repairs a memory that gave two models one slot', () => {
    const out = assignSlots(mem(['a', 1], ['b', 1]), ['a', 'b']);
    expect(new Set(out.map((m) => m.slot)).size).toBe(2);
    expect(out[0]).toEqual({ key: 'a', slot: 1 });
  });
  it('reads a model id that is an object property name as an ordinary key', () => {
    const out = assignSlots(mem(['__proto__', 2]), ['constructor', '__proto__', '']);
    expect(out).toEqual(mem(['constructor', 1], ['__proto__', 2], ['', 3]));
  });
  it('has as many slots as the read has hue tokens, and the read returns no more models', () => {
    // The by-model read's limit is one per hue slot: a larger limit could return a series with
    // no colour (design D1). styles.css defines one `--series-N` stroke per hue.
    const src = dirname(fileURLToPath(import.meta.url));
    const sheet = readFileSync(join(src, '..', 'styles.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const root = sheet.slice(sheet.indexOf(':root'), sheet.indexOf('}', sheet.indexOf(':root')));
    const hues = [...root.matchAll(/--series-(\d+):\s*#/g)].length;
    expect(STACK_SLOTS).toHaveLength(hues);
    expect(MODEL_STACK_MAX_LIMIT).toBe(hues);
  });
});

/* ---- toModelStackChart -------------------------------------------------------------------- */

/** Six models in a seven-day window: three drawn, and an Other holding the other three. The
 * spend values are chosen so float sums disagree with micro sums (0.1 + 0.2). */
function spendView(): ModelStackView {
  return {
    metric: 'spend',
    bucket: 'day',
    series: [
      {
        key: 'model-a',
        label: 'Model A',
        total: 5.8,
        points: [point(1, 0.1), point(3, 0.2), point(6, 5.5)],
      },
      { key: 'model-b', label: 'Model B', total: 1.255, points: [point(2, 1.25), point(4, 0.005)] },
      { key: '', label: null, total: 0.5, points: [point(5, 0.5)] },
    ],
    other: { total: 0.03, models: 3, points: [point(2, 0.01), point(7, 0.02)] },
  };
}

/** The Spend by model card's rows for the same range: what each drawn end value must equal. */
const cardRows = (view: ModelStackView): BreakdownRow[] =>
  view.series.map((s) => ({
    key: s.key,
    label: s.label,
    spend: s.total,
    requests: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedTokens: 0,
  }));

const model = (e: ModelStackEntry | undefined) => {
  if (e?.kind !== 'model') throw new Error('expected a model entry');
  return e;
};

describe('toModelStackChart: a read as a drawable stack', () => {
  it('ends every drawn series on its card row, to the micro-dollar', () => {
    const view = spendView();
    const chart = toModelStackChart(view, WINDOW, []);
    const rows = cardRows(view);
    expect(chart.entries.slice(0, 3).map((e) => e.total)).toEqual(
      rows.map((r) => microsOfUsd(r.spend)),
    );
    expect(chart.entries.slice(0, 3).map((e) => (e as { key: string }).key)).toEqual(
      rows.map((r) => r.key),
    );
  });

  it('ends Other on the range total less the drawn models', () => {
    const view = spendView();
    const rangeTotal = microsOfUsd(5.8) + microsOfUsd(1.255) + microsOfUsd(0.5) + microsOfUsd(0.03);
    const chart = toModelStackChart(view, WINDOW, []);
    const other = chart.entries.at(-1);
    expect(other?.kind).toBe('other');
    const drawn = chart.entries.slice(0, 3).reduce((sum, e) => sum + e.total, 0);
    expect(other?.total).toBe(rangeTotal - drawn);
    expect(chart.total).toBe(rangeTotal);
  });

  it('plots the stack in dollars, bottom first, and its top is the range total', () => {
    const chart = toModelStackChart(spendView(), WINDOW, []);
    const [xs, ...ys] = chart.data;
    expect(ys).toHaveLength(4);
    expect(xs).toHaveLength(9);
    // Every boundary starts at zero and ends at the running total of everything below it.
    for (const y of ys) expect(y[0]).toBe(0);
    [5.8, 7.055, 7.555, 7.585].forEach((end, k) => expect(ys[k]?.at(-1)).toBeCloseTo(end, 9));
    for (let k = 1; k < ys.length; k += 1)
      ys[k]!.forEach((v, i) => expect(v).toBeGreaterThanOrEqual(ys[k - 1]![i]!));
    expect(chart.stack).toEqual([
      { label: 'Model A', slot: 1 },
      { label: 'Model B', slot: 2 },
      { label: 'unknown', slot: 3 },
      { label: 'Other', slot: 'other' },
    ]);
  });

  it('carries a model flat after its last usage to the range end', () => {
    const chart = toModelStackChart(spendView(), WINDOW, []);
    const a = chart.data[1]!;
    // Model A's last usage is day 6, ending at 12-07T00:00 (index 6): flat to the range end.
    expect(a[6]).toBeCloseTo(5.8, 9);
    expect(a[7]).toBeCloseTo(5.8, 9);
    expect(a[8]).toBeCloseTo(5.8, 9);
  });

  it('sets the model count to the drawn series plus the models folded into Other', () => {
    const chart = toModelStackChart(spendView(), WINDOW, []);
    expect(chart.models).toBe(6);
  });

  it('drops a zero-total series, and the slots follow the series that remain', () => {
    const view = spendView();
    view.series[1] = { key: 'model-b', label: 'Model B', total: 0, points: [] };
    const chart = toModelStackChart(view, WINDOW, []);
    expect(chart.entries.map((e) => e.name)).toEqual(['Model A', 'unknown', 'Other']);
    expect(chart.stack.map((s) => s.slot)).toEqual([1, 2, 'other']);
    expect(chart.models).toBe(2 + 3);
    expect(drawnKeys(view)).toEqual(['model-a', '']);
  });

  it('gives an all-zero read an empty chart with no series and no caption', () => {
    const view: ModelStackView = {
      metric: 'spend',
      bucket: 'day',
      series: [{ key: 'a', label: 'A', total: 0, points: [] }],
      other: { total: 0, models: 2, points: [] },
    };
    const chart = toModelStackChart(view, WINDOW, []);
    expect(chart.empty).toBe(true);
    expect(chart.entries).toEqual([]);
    expect(chart.data).toHaveLength(1);
    expect(chart.stack).toEqual([]);
    expect(chart.caption).toBe('');
    expect(
      toModelStackChart({ metric: 'tokens', bucket: 'day', series: [], other: null }, WINDOW, [])
        .empty,
    ).toBe(true);
  });

  it('draws no Other when the read has none, or when it holds nothing', () => {
    const view = spendView();
    view.other = null;
    const none = toModelStackChart(view, WINDOW, []);
    expect(none.entries.map((e) => e.kind)).toEqual(['model', 'model', 'model']);
    expect(none.data).toHaveLength(4);
    expect(none.models).toBe(3);
    view.other = { total: 0, models: 2, points: [] };
    const empty = toModelStackChart(view, WINDOW, []);
    expect(empty.entries.map((e) => e.kind)).toEqual(['model', 'model', 'model']);
    expect(empty.models).toBe(3);
  });

  it('names a model as the Spend by model card names it', () => {
    const view = spendView();
    const chart = toModelStackChart(view, WINDOW, []);
    const cardNames = breakdownToSpend(cardRows(view)).map((d) => d.n);
    expect(chart.entries.slice(0, 3).map((e) => e.name)).toEqual(cardNames);
    expect(chart.entries[2]?.name).toBe('unknown');
  });

  it('names a deleted model by its id, and keeps two models that share a label apart', () => {
    const view: ModelStackView = {
      metric: 'spend',
      bucket: 'day',
      series: [
        { key: 'gone-model-id', label: null, total: 3, points: [point(2, 3)] },
        { key: 'one', label: 'Same', total: 2, points: [point(3, 2)] },
        { key: 'two', label: 'Same', total: 1, points: [point(4, 1)] },
      ],
      other: null,
    };
    const chart = toModelStackChart(view, WINDOW, []);
    expect(chart.entries.map((e) => e.name)).toEqual(['gone-model-id', 'Same', 'Same']);
    expect(chart.entries.map((e) => (e.kind === 'model' ? e.key : null))).toEqual([
      'gone-model-id',
      'one',
      'two',
    ]);
    expect(new Set(chart.entries.map((e) => e.slot)).size).toBe(3);
    expect(chart.stack).toHaveLength(3);
  });

  it('writes each end value as the card writes it: cents for money, compact for tokens', () => {
    const spend = toModelStackChart(spendView(), WINDOW, []);
    expect(spend.entries.map((e) => e.value)).toEqual(['$5.80', '$1.26', '$0.50', '$0.03']);
    const tokens = toModelStackChart(
      {
        metric: 'tokens',
        bucket: 'day',
        series: [{ key: 'a', label: 'A', total: 12_400, points: [point(2, 12_400)] }],
        other: { total: 999_950, models: 1, points: [point(3, 999_950)] },
      },
      WINDOW,
      [],
    );
    expect(tokens.entries.map((e) => e.value)).toEqual(['12.4k', '1M']);
  });

  it('keeps tokens as integers and plots them as they are', () => {
    const view: ModelStackView = {
      metric: 'tokens',
      bucket: 'day',
      series: [{ key: 'a', label: 'A', total: 1500, points: [point(2, 1000), point(3, 500)] }],
      other: null,
    };
    const chart = toModelStackChart(view, WINDOW, []);
    expect(chart.entries[0]?.total).toBe(1500);
    expect(chart.data[1]?.at(-1)).toBe(1500);
    expect(chart.data[1]?.every(Number.isInteger)).toBe(true);
    expect(chart.yExtent[1]).toBeCloseTo(1650, 6);
    expect(chart.ySplits).toBeUndefined();
  });

  it('takes its x extent from the loaded window in epoch seconds, never from the clock', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2031-01-01T00:00:00.000Z'));
    const a = toModelStackChart(spendView(), WINDOW, []);
    expect(a.xExtent).toEqual([secs(WINDOW.from), secs(WINDOW.to)]);
    vi.setSystemTime(new Date('2040-06-06T00:00:00.000Z'));
    const b = toModelStackChart(spendView(), WINDOW, []);
    expect(b.xExtent).toEqual(a.xExtent);
    expect(b.data[0]).toEqual(a.data[0]);
  });

  it('sets the y extent from zero to 1.1 times the top of the stack', () => {
    const chart = toModelStackChart(spendView(), WINDOW, []);
    expect(chart.yExtent[0]).toBe(0);
    expect(chart.yExtent[1]).toBeCloseTo(7.585 * 1.1, 9);
    expect(chart.ySplits).toBeUndefined();
  });

  it('gives a token maximum under 10 integer ticks, so no tick label repeats', () => {
    for (const top of [1, 2, 3, 4, 5, 7, 9]) {
      const chart = toModelStackChart(
        {
          metric: 'tokens',
          bucket: 'day',
          series: [{ key: 'a', label: 'A', total: top, points: [point(2, top)] }],
          other: null,
        },
        WINDOW,
        [],
      );
      const splits = chart.ySplits;
      expect(splits, `top ${String(top)}`).toBeDefined();
      expect(splits![0]).toBe(0);
      expect(splits!.every(Number.isInteger)).toBe(true);
      expect(new Set(splits).size).toBe(splits!.length);
      expect(splits!.length).toBeLessThanOrEqual(5);
      expect(Math.max(...splits!)).toBeLessThanOrEqual(chart.yExtent[1]);
      expect(Math.max(...splits!)).toBeGreaterThanOrEqual(top - Math.ceil(top / 4));
    }
    const four = toModelStackChart(
      {
        metric: 'tokens',
        bucket: 'day',
        series: [{ key: 'a', label: 'A', total: 4, points: [point(2, 4)] }],
        other: null,
      },
      WINDOW,
      [],
    );
    expect(four.ySplits).toEqual([0, 1, 2, 3, 4]);
  });

  it('gives a token maximum of 10 or more no splits of its own', () => {
    const chart = toModelStackChart(
      {
        metric: 'tokens',
        bucket: 'day',
        series: [{ key: 'a', label: 'A', total: 10, points: [point(2, 10)] }],
        other: null,
      },
      WINDOW,
      [],
    );
    expect(chart.ySplits).toBeUndefined();
  });

  it('colours each model by its remembered slot, not its rank', () => {
    const view = spendView();
    const chart = toModelStackChart(view, WINDOW, [
      { key: '', slot: 1 },
      { key: 'model-b', slot: 3 },
    ]);
    expect(chart.entries.map((e) => e.slot)).toEqual([2, 3, 1, 'other']);
    expect(model(chart.entries[0]).slot).toBe(2);
    // Other is the neutral and never takes a model's slot.
    expect(chart.entries.at(-1)?.slot).toBe('other');
  });
});

describe('the caption and Other labels (design D8)', () => {
  it('reads `all N models` when nothing is folded, singular for one', () => {
    expect(cutText(1, 1, false)).toBe('all 1 model');
    expect(cutText(2, 2, false)).toBe('all 2 models');
    expect(cutText(3, 3, false)).toBe('all 3 models');
  });
  it('reads `top 3 of N models, the rest as Other` when some are folded', () => {
    expect(cutText(4, 3, true)).toBe('top 3 of 4 models, the rest as Other');
    expect(cutText(9, 3, true)).toBe('top 3 of 9 models, the rest as Other');
  });
  it('writes Other with how many models it holds, singular for one', () => {
    expect(otherLabel(1)).toBe('Other · 1 model');
    expect(otherLabel(7)).toBe('Other · 7 models');
  });

  /** `n` models with usage: the three largest drawn, the rest folded. */
  function viewOf(n: number, metric: ModelStackMetric = 'spend'): ModelStackView {
    const drawn = Math.min(3, n);
    const series = Array.from({ length: drawn }, (_, i) => ({
      key: `m${String(i)}`,
      label: `M${String(i)}`,
      total: 10 - i,
      points: [point(2, 10 - i)],
    }));
    return {
      metric,
      bucket: 'day',
      series,
      other: n > 3 ? { total: n - 3, models: n - 3, points: [point(3, n - 3)] } : null,
    };
  }

  it('states the total, the cut and what the figures are, for 1, 2, 3, 4 and 9 models', () => {
    const caption = (n: number) => toModelStackChart(viewOf(n), WINDOW, []).caption;
    expect(caption(1)).toBe('$10.00 total · all 1 model · recorded requests · days are UTC');
    expect(caption(2)).toBe('$19.00 total · all 2 models · recorded requests · days are UTC');
    expect(caption(3)).toBe('$27.00 total · all 3 models · recorded requests · days are UTC');
    expect(caption(4)).toBe(
      '$28.00 total · top 3 of 4 models, the rest as Other · recorded requests · days are UTC',
    );
    expect(caption(9)).toBe(
      '$33.00 total · top 3 of 9 models, the rest as Other · recorded requests · days are UTC',
    );
  });

  it('labels Other with the folded count, one model or seven', () => {
    const otherOf = (n: number) => {
      const e = toModelStackChart(viewOf(n), WINDOW, []).entries.at(-1);
      return e?.kind === 'other' ? e.label : null;
    };
    expect(otherOf(4)).toBe('Other · 1 model');
    expect(otherOf(10)).toBe('Other · 7 models');
    expect(otherOf(3)).toBeNull();
  });

  it('counts tokens as tokens, and says no day is UTC for an hourly range', () => {
    const view = viewOf(4, 'tokens');
    const caption = toModelStackChart(view, WINDOW, []).caption;
    expect(caption.startsWith('28 tokens total · top 3 of 4 models')).toBe(true);
    const hourly = toModelStackChart({ ...view, bucket: 'hour' }, WINDOW, []).caption;
    expect(hourly.endsWith('recorded requests')).toBe(true);
    expect(hourly).not.toContain('UTC');
  });
});
