import {
  foldModelStack,
  mergeCells,
  rankDimension,
  totalTokens,
  type BucketedCell,
  type DimAgg,
  type DimCell,
} from './model-stack';

/**
 * The pure rank-and-fold behind the by-model timeseries (add-model-stack-chart D2). No database:
 * cells go in, series come out. Reconciliation with the real ledgers is asserted against a real
 * database in `test/analytics/analytics.e2e-spec.ts`; this pins the algorithm.
 */

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1);
const day = (n: number): number => T0 + n * DAY;
const iso = (n: number): string => new Date(day(n)).toISOString();

const agg = (over: Partial<DimAgg> = {}): DimAgg => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  micros: 0,
  requests: 0,
  estimatedTokens: 0,
  ...over,
});

/** A served-ledger cell. */
const cell = (key: string, d: number, over: Partial<DimAgg>): BucketedCell => ({
  key,
  bucketMs: day(d),
  agg: agg({ requests: 1, ...over }),
});
/** An attempt-ledger cell: an attempt is a billable call, not a request, so `requests` is 0. */
const attempt = (key: string, d: number, over: Partial<DimAgg>): BucketedCell => ({
  key,
  bucketMs: day(d),
  agg: agg(over),
});

/** Spend in micro-dollars, tokens as input tokens, for compact fixtures. */
const usd = (n: number): Partial<DimAgg> => ({ micros: Math.round(n * 1_000_000) });
const tok = (n: number): Partial<DimAgg> => ({ inputTokens: n });

/** A seeded shuffle, so a failing permutation is reproducible. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe('rankDimension', () => {
  const totals = new Map<string, DimAgg>([
    ['b', agg({ micros: 5, requests: 9, inputTokens: 1 })],
    ['a', agg({ micros: 5, requests: 1, inputTokens: 100 })],
    ['c', agg({ micros: 9, requests: 2, outputTokens: 50 })],
  ]);

  it('ranks by the metric asked for, descending, ties on key', () => {
    expect(rankDimension(totals, 'spend').map(([k]) => k)).toEqual(['c', 'a', 'b']);
    expect(rankDimension(totals, 'tokens').map(([k]) => k)).toEqual(['a', 'c', 'b']);
    expect(rankDimension(totals, 'requests').map(([k]) => k)).toEqual(['b', 'c', 'a']);
  });

  it('counts all four token components when ranking by tokens', () => {
    const t = new Map<string, DimAgg>([
      ['cache', agg({ cacheReadTokens: 10, cacheWriteTokens: 5 })],
      ['plain', agg({ inputTokens: 14 })],
    ]);
    expect(rankDimension(t, 'tokens').map(([k]) => k)).toEqual(['cache', 'plain']);
    expect(
      totalTokens(
        agg({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }),
      ),
    ).toBe(10);
  });

  it('does not mutate its input', () => {
    const keys = [...totals.keys()];
    rankDimension(totals, 'spend');
    expect([...totals.keys()]).toEqual(keys);
  });
});

describe('mergeCells', () => {
  it('collapses both ledgers and every bucket to one aggregate per key, leaving the cells alone', () => {
    const cells: DimCell[] = [
      cell('m', 0, { micros: 100, inputTokens: 7, estimatedTokens: 7 }),
      attempt('m', 1, { micros: 50, outputTokens: 3 }),
      cell('n', 0, { micros: 1 }),
    ];
    const merged = mergeCells(cells);
    expect(merged.get('m')).toEqual(
      agg({ micros: 150, inputTokens: 7, outputTokens: 3, requests: 1, estimatedTokens: 7 }),
    );
    expect(merged.get('n')?.micros).toBe(1);
    expect(cells[0]!.agg.micros).toBe(100);
  });

  it('merges a null-dimension row (key empty) with any other empty key', () => {
    const merged = mergeCells([cell('', 0, { micros: 2 }), attempt('', 1, { micros: 3 })]);
    expect(merged.get('')?.micros).toBe(5);
  });
});

describe('foldModelStack', () => {
  const six: BucketedCell[] = [
    cell('m1', 0, usd(10)),
    cell('m1', 2, usd(5)),
    cell('m2', 0, usd(8)),
    cell('m3', 1, usd(6)),
    cell('m4', 1, usd(3)),
    cell('m5', 2, usd(2)),
    cell('m5', 3, usd(1)),
    cell('m6', 3, usd(0.5)),
  ];

  it('draws the top models and folds the rest into one Other, descending', () => {
    const r = foldModelStack(six, 'spend', 3);
    expect(r.series.map((s) => [s.key, s.total])).toEqual([
      ['m1', 15],
      ['m2', 8],
      ['m3', 6],
    ]);
    expect(r.other).toEqual({
      total: 6.5,
      models: 3,
      points: [
        { bucket: iso(1), value: 3 },
        { bucket: iso(2), value: 2 },
        { bucket: iso(3), value: 1.5 },
      ],
    });
  });

  it('returns series descending by total', () => {
    const r = foldModelStack(shuffled(six, 3), 'spend', 3);
    const totals = r.series.map((s) => s.total);
    expect(totals).toEqual([...totals].sort((a, b) => b - a));
  });

  it('counts only non-zero folded keys in other.models, and drops a zero-total key before the cut', () => {
    const r = foldModelStack(
      [
        cell('big', 0, usd(9)),
        cell('mid', 0, usd(4)),
        cell('free', 0, { micros: 0, inputTokens: 500 }),
        cell('small', 1, usd(1)),
      ],
      'spend',
      1,
    );
    expect(r.series.map((s) => s.key)).toEqual(['big']);
    // `free` has zero spend: not a series and not counted in Other.models.
    expect(r.other?.models).toBe(2);
    expect(r.other?.total).toBe(5);
  });

  it('draws the same zero-spend model under tokens, ranked by its tokens', () => {
    const cells = [
      cell('big', 0, { micros: 9_000_000, inputTokens: 10 }),
      cell('free', 0, { micros: 0, inputTokens: 500 }),
    ];
    expect(foldModelStack(cells, 'spend', 3).series.map((s) => s.key)).toEqual(['big']);
    expect(foldModelStack(cells, 'tokens', 3).series.map((s) => s.key)).toEqual(['free', 'big']);
  });

  it('keeps the empty key as an ordinary series, labelled later and never merged with a real id', () => {
    const r = foldModelStack([cell('', 0, usd(7)), cell('m', 0, usd(3))], 'spend', 3);
    expect(r.series.map((s) => [s.key, s.total])).toEqual([
      ['', 7],
      ['m', 3],
    ]);
  });

  it('ranks a model recorded only on the attempt ledger exactly where its aggregate ranks', () => {
    const r = foldModelStack(
      [
        cell('served', 0, usd(2)),
        attempt('only-attempt', 0, usd(5)),
        attempt('only-attempt', 1, usd(1)),
      ],
      'spend',
      3,
    );
    expect(r.series.map((s) => [s.key, s.total])).toEqual([
      ['only-attempt', 6],
      ['served', 2],
    ]);
  });

  it('breaks a tie at the cut on the key, as the breakdown does', () => {
    const cells = [cell('b', 0, usd(4)), cell('a', 0, usd(4)), cell('c', 0, usd(4))];
    const r = foldModelStack(cells, 'spend', 2);
    expect(r.series.map((s) => s.key)).toEqual(['a', 'b']);
    expect(r.other).toMatchObject({ models: 1, total: 4 });
    expect(rankDimension(mergeCells(cells), 'spend').map(([k]) => k)).toEqual(['a', 'b', 'c']);
  });

  it('folds a model that leads one bucket but trails over the range into Other in EVERY bucket', () => {
    // `spiky` leads day 0 (100) but totals 105; `steady` totals 120 over 4 days, `solid` 110.
    const cells = [
      cell('spiky', 0, usd(100)),
      cell('spiky', 3, usd(5)),
      cell('steady', 0, usd(30)),
      cell('steady', 1, usd(30)),
      cell('steady', 2, usd(30)),
      cell('steady', 3, usd(30)),
      cell('solid', 1, usd(60)),
      cell('solid', 2, usd(50)),
    ];
    const r = foldModelStack(cells, 'spend', 2);
    expect(r.series.map((s) => s.key)).toEqual(['steady', 'solid']);
    expect(r.other?.models).toBe(1);
    // Day 0 (where it LED) and day 3 both land in Other; neither drawn series carries day 0's 100.
    expect(r.other?.points).toEqual([
      { bucket: iso(0), value: 100 },
      { bucket: iso(3), value: 5 },
    ]);
    expect(r.series.find((s) => s.key === 'steady')!.points[0]).toEqual({
      bucket: iso(0),
      value: 30,
    });
  });

  it('is sparse: an idle bucket has no point, and a bucket summing to zero has none either', () => {
    const r = foldModelStack(
      [cell('m', 0, usd(1)), cell('m', 4, usd(2)), cell('m', 2, { micros: 0, inputTokens: 9 })],
      'spend',
      3,
    );
    expect(r.series[0]!.points).toEqual([
      { bucket: iso(0), value: 1 },
      { bucket: iso(4), value: 2 },
    ]);
  });

  it('adds both ledgers of one key in one bucket into one point, and keeps the next bucket apart', () => {
    const r = foldModelStack(
      [cell('m', 0, usd(1)), attempt('m', 0, usd(0.25)), attempt('m', 1, usd(0.5))],
      'spend',
      3,
    );
    expect(r.series[0]!.points).toEqual([
      { bucket: iso(0), value: 1.25 },
      { bucket: iso(1), value: 0.5 },
    ]);
  });

  it('keeps total equal to the sum of its points, to the micro-dollar and exactly for tokens', () => {
    // 0.1 + 0.2 style values: integer micros keep the sum exact where floats would not.
    const spendCells = [
      cell('m', 0, { micros: 100_000 }),
      cell('m', 1, { micros: 200_000 }),
      cell('m', 2, { micros: 3 }),
    ];
    const s = foldModelStack(spendCells, 'spend', 3).series[0]!;
    const micros = s.points.reduce((sum, p) => sum + Math.round(p.value * 1_000_000), 0);
    expect(micros).toBe(Math.round(s.total * 1_000_000));
    expect(s.total).toBe(300_003 / 1_000_000);

    const tokenCells = [
      cell('m', 0, tok(7)),
      cell('m', 1, { outputTokens: 11, cacheReadTokens: 2 }),
    ];
    const t = foldModelStack(tokenCells, 'tokens', 3).series[0]!;
    expect(t.points.reduce((sum, p) => sum + p.value, 0)).toBe(t.total);
    expect(t.total).toBe(20);
  });

  it('returns no Other when the limit is at or above the number of non-zero models', () => {
    const cells = [cell('a', 0, usd(2)), cell('b', 0, usd(1))];
    expect(foldModelStack(cells, 'spend', 2).other).toBeNull();
    expect(foldModelStack(cells, 'spend', 3).other).toBeNull();
    expect(foldModelStack(cells, 'spend', 3).series).toHaveLength(2);
  });

  it('returns an empty answer for no cells, and for cells that are all zero on the metric', () => {
    expect(foldModelStack([], 'spend', 3)).toEqual({ series: [], other: null });
    expect(foldModelStack([cell('free', 0, tok(100))], 'spend', 3)).toEqual({
      series: [],
      other: null,
    });
  });

  it('ranks by the metric asked for: spend and tokens can disagree', () => {
    const cells = [
      cell('cheap-chatty', 0, { micros: 1_000_000, inputTokens: 9_000 }),
      cell('dear-terse', 0, { micros: 9_000_000, inputTokens: 100 }),
      cell('cache-only', 0, { micros: 2_000_000, cacheReadTokens: 5_000, cacheWriteTokens: 1_000 }),
    ];
    expect(foldModelStack(cells, 'spend', 3).series.map((s) => s.key)).toEqual([
      'dear-terse',
      'cache-only',
      'cheap-chatty',
    ]);
    expect(foldModelStack(cells, 'tokens', 3).series.map((s) => s.key)).toEqual([
      'cheap-chatty',
      'cache-only',
      'dear-terse',
    ]);
  });

  it('gives identical output for any order of the same cells', () => {
    const expected = foldModelStack(six, 'spend', 3);
    for (let seed = 1; seed <= 25; seed++) {
      expect(foldModelStack(shuffled(six, seed), 'spend', 3)).toEqual(expected);
    }
    const tied = [
      cell('b', 0, usd(4)),
      cell('a', 0, usd(4)),
      cell('c', 1, usd(4)),
      cell('a', 2, usd(1)),
    ];
    const tiedExpected = foldModelStack(tied, 'spend', 2);
    for (let seed = 1; seed <= 25; seed++) {
      expect(foldModelStack(shuffled(tied, seed), 'spend', 2)).toEqual(tiedExpected);
    }
  });

  it('puts the series totals plus Other equal to the total of every cell', () => {
    const r = foldModelStack(six, 'spend', 2);
    const all = six.reduce((sum, c) => sum + c.agg.micros, 0);
    const drawn = r.series.reduce((sum, s) => sum + Math.round(s.total * 1_000_000), 0);
    expect(drawn + Math.round((r.other?.total ?? 0) * 1_000_000)).toBe(all);
  });

  it('treats a limit of zero as folding everything into Other', () => {
    const r = foldModelStack(six, 'spend', 0);
    expect(r.series).toEqual([]);
    expect(r.other).toMatchObject({ models: 6, total: 35.5 });
  });
});
