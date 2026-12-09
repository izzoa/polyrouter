/**
 * The fake's by-model read (add-model-stack-chart task 4.1). The store and view tests lean on it
 * to stand in for the server, so what it promises is pinned here: it ranks the FULL model list
 * through the card's own comparator, drops zero totals, cuts at the limit, and splits each total
 * so the end values equal the card's rows to the micro-dollar and the token.
 */
import { describe, expect, it } from 'vitest';
import { ApiError } from './data/api';
import { microsOfUsd } from './data/figures';
import {
  breakdownWithModels,
  FakeApiClient,
  modelStackView,
  SIX_MODELS,
  sixModelBreakdown,
  TWELVE_MODELS,
  twelveModelBreakdown,
} from './test/fakeClient';

const NOW = Date.parse('2026-12-10T10:30:00.000Z');
const SEVEN_DAYS = {
  from: new Date(NOW - 7 * 86_400_000).toISOString(),
  to: new Date(NOW).toISOString(),
};
const TWENTY_FOUR_HOURS = {
  from: new Date(NOW - 86_400_000).toISOString(),
  to: new Date(NOW).toISOString(),
};

const micros = (points: readonly { value: number }[]): number =>
  points.reduce((sum, p) => sum + microsOfUsd(p.value), 0);
const sum = (points: readonly { value: number }[]): number =>
  points.reduce((s, p) => s + p.value, 0);

describe('the fixtures are built to catch what a lazier fake would let pass', () => {
  it('six models: the spend and token orders disagree and two tie at the cut under each metric', () => {
    const spend = modelStackView(SIX_MODELS, SEVEN_DAYS, 'day', 'spend', 6);
    const tokens = modelStackView(SIX_MODELS, SEVEN_DAYS, 'day', 'tokens', 6);
    const keys = (v: typeof spend): string[] => v.series.map((s) => s.key);
    expect(keys(spend)).not.toEqual(keys(tokens));
    // $9.25 twice (rank 3 and 4) and 1.1M tokens twice (rank 3 and 4): the key breaks the tie.
    expect(keys(spend).slice(2, 4)).toEqual(['gemini-pro', 'gpt-5']);
    expect(keys(tokens).slice(2, 4)).toEqual(['gpt-5', 'haiku-4']);
    expect(spend.series[2]?.total).toBe(spend.series[3]?.total);
    expect(tokens.series[2]?.total).toBe(tokens.series[3]?.total);
  });

  it('twelve models: the card lists ten, so two are in no row of it', async () => {
    const fake = new FakeApiClient({ breakdown: twelveModelBreakdown() });
    const card = await fake.breakdown('model', SEVEN_DAYS, undefined, 'spend');
    expect(card).toHaveLength(10);
    expect(TWELVE_MODELS).toHaveLength(12);
  });
});

describe('FakeApiClient.timeseriesByModel', () => {
  it('ranks THEN truncates: the top three of the FULL list, the rest folded into Other', async () => {
    const fake = new FakeApiClient({ breakdown: sixModelBreakdown() });
    const view = await fake.timeseriesByModel(SEVEN_DAYS, 'day', 'spend', 3);
    expect(view.metric).toBe('spend');
    expect(view.bucket).toBe('day');
    expect(view.series.map((s) => s.key)).toEqual(['opus-4', 'sonnet-4', 'gemini-pro']);
    expect(view.other?.models).toBe(3);
    expect(view.other?.total).toBeCloseTo(9.25 + 2.1 + 0.4, 6);
  });

  it('honours the metric and the limit', async () => {
    const fake = new FakeApiClient({ breakdown: sixModelBreakdown() });
    const tokens = await fake.timeseriesByModel(SEVEN_DAYS, 'day', 'tokens', 2);
    expect(tokens.series.map((s) => s.key)).toEqual(['gemini-pro', 'sonnet-4']);
    expect(tokens.other?.models).toBe(4);
    const all = await fake.timeseriesByModel(SEVEN_DAYS, 'day', 'tokens', 3);
    expect(all.series).toHaveLength(3);
  });

  it('refuses a limit outside the palette, as the server does', async () => {
    const fake = new FakeApiClient();
    await expect(fake.timeseriesByModel(SEVEN_DAYS, 'day', 'spend', 4)).rejects.toBeInstanceOf(
      ApiError,
    );
    await expect(fake.timeseriesByModel(SEVEN_DAYS, 'day', 'spend', 0)).rejects.toBeInstanceOf(
      ApiError,
    );
  });

  it('a series total and its points equal the card row, to the micro-dollar, in both metrics', async () => {
    const fake = new FakeApiClient({ breakdown: twelveModelBreakdown() });
    const card = await fake.breakdown('model', SEVEN_DAYS, 100, 'spend');
    const cardTokens = await fake.breakdown('model', SEVEN_DAYS, 100, 'tokens');
    const spend = await fake.timeseriesByModel(SEVEN_DAYS, 'day', 'spend', 3);
    const tokens = await fake.timeseriesByModel(SEVEN_DAYS, 'day', 'tokens', 3);
    for (const s of spend.series) {
      const row = card.find((r) => r.key === s.key);
      expect(micros(s.points), s.key).toBe(microsOfUsd(row?.spend ?? NaN));
      expect(s.total).toBe(row?.spend);
    }
    for (const s of tokens.series) {
      const row = cardTokens.find((r) => r.key === s.key);
      const total =
        (row?.inputTokens ?? 0) +
        (row?.outputTokens ?? 0) +
        (row?.cacheReadTokens ?? 0) +
        (row?.cacheWriteTokens ?? 0);
      expect(sum(s.points), s.key).toBe(total);
      expect(s.total).toBe(total);
    }
  });

  it('Other is the range total less the drawn models, including rows the card omits', async () => {
    const fake = new FakeApiClient({ breakdown: twelveModelBreakdown() });
    const card = await fake.breakdown('model', SEVEN_DAYS, undefined, 'spend');
    const view = await fake.timeseriesByModel(SEVEN_DAYS, 'day', 'spend', 3);
    const all = TWELVE_MODELS.reduce((s, r) => s + microsOfUsd(r.spend), 0);
    const drawn = view.series.reduce((s, x) => s + micros(x.points), 0);
    expect(view.other?.models).toBe(9);
    expect(micros(view.other?.points ?? [])).toBe(all - drawn);
    // Not "the card's rows 4 to 10": the card omits two models that Other holds.
    const cardRest = card.slice(3).reduce((s, r) => s + microsOfUsd(r.spend), 0);
    expect(micros(view.other?.points ?? [])).not.toBe(cardRest);
  });

  it('drops a zero-total model, and has no Other when nothing ranks below the limit', async () => {
    const rows = [
      { ...(SIX_MODELS[0] as (typeof SIX_MODELS)[number]), key: 'a', label: 'A' },
      { ...(SIX_MODELS[1] as (typeof SIX_MODELS)[number]), key: 'free', label: 'Free', spend: 0 },
    ];
    const fake = new FakeApiClient({ breakdown: breakdownWithModels(rows) });
    const spend = await fake.timeseriesByModel(SEVEN_DAYS, 'day', 'spend', 3);
    expect(spend.series.map((s) => s.key)).toEqual(['a']);
    expect(spend.other).toBeNull();
    const tokens = await fake.timeseriesByModel(SEVEN_DAYS, 'day', 'tokens', 3);
    expect(tokens.series.map((s) => s.key).sort()).toEqual(['a', 'free']);
    const none = new FakeApiClient({ breakdown: breakdownWithModels([]) });
    expect(await none.timeseriesByModel(SEVEN_DAYS, 'day', 'spend', 3)).toEqual({
      metric: 'spend',
      bucket: 'day',
      series: [],
      other: null,
    });
  });

  it('lays points on window-relative UTC buckets, ascending and sparse', async () => {
    const fake = new FakeApiClient({ breakdown: sixModelBreakdown() });
    const day = await fake.timeseriesByModel(SEVEN_DAYS, 'day', 'tokens', 3);
    for (const s of [...day.series, day.other ?? { points: [] }]) {
      const at = s.points.map((p) => Date.parse(p.bucket));
      expect(at).toEqual([...at].sort((a, b) => a - b));
      for (const t of at) {
        expect(t % 86_400_000, 'a day bucket starts at 00:00 UTC').toBe(0);
        expect(t).toBeGreaterThan(Date.parse(SEVEN_DAYS.from) - 86_400_000);
        expect(t).toBeLessThan(Date.parse(SEVEN_DAYS.to));
      }
    }
    const hour = await fake.timeseriesByModel(TWENTY_FOUR_HOURS, 'hour', 'tokens', 3);
    for (const p of hour.series.flatMap((s) => s.points))
      expect(Date.parse(p.bucket) % 3_600_000).toBe(0);
    // A model whose first spend is mid-range exists: not every series has a point in bucket one.
    const firsts = day.series.map((s) => s.points[0]?.bucket);
    expect(new Set(firsts).size).toBeGreaterThan(1);
  });

  it('logs timeseriesByModel, never timeseries, and rejects on analyticsFailure', async () => {
    const fake = new FakeApiClient();
    await fake.timeseriesByModel(SEVEN_DAYS, 'day', 'spend', 3);
    expect(fake.calls).toEqual(['timeseriesByModel']);
    expect(fake.countOf('timeseries')).toBe(0);
    expect(fake.lastArgs('timeseriesByModel')).toEqual([SEVEN_DAYS, 'day', 'spend', 3]);
    fake.analyticsFailure = new ApiError(500, 'Internal', 'boom');
    await expect(fake.timeseriesByModel(SEVEN_DAYS, 'day', 'spend', 3)).rejects.toBeInstanceOf(
      ApiError,
    );
  });
});
