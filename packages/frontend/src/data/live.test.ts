import { describe, expect, it } from 'vitest';
import type { InflightRow, RequestRow } from './api';
import type { InflightDisplayRow } from './inflight';
import {
  LIVE_LANE_MAX,
  LIVE_LANE_MIN,
  LIVE_MAX_BARS,
  LIVE_ROW_STEP,
  UNATTRIBUTED_LABEL,
  buildLiveModel,
  inflightFigure,
  laneCapFor,
  liveFigures,
  longestRunning,
  newArrivals,
  phaseOf,
  providerSplit,
  revealAll,
  revealControls,
  revealFewer,
  revealMore,
  stepAlt,
  stepSeries,
  type LaneMemory,
  type LiveGrouping,
  type SeriesMemory,
} from './live';

const NOW = 1_000_000;

const live = (id: string, over: Partial<InflightDisplayRow> = {}): InflightDisplayRow => ({
  id,
  startedAt: NOW - 5_000,
  decisionLayer: 'explicit',
  tierAssigned: null,
  modelLabel: 'gpt-4o',
  providerLabel: 'openai',
  protocol: 'openai',
  status: 'running',
  phase: 'live',
  agentId: 'a1',
  stream: true,
  firstTokenAt: null,
  ...over,
});

const durable = (id: string, over: Partial<RequestRow> = {}): RequestRow =>
  ({
    id,
    createdAt: new Date(NOW - 20_000).toISOString(),
    durationMs: 4_000,
    status: 'success',
    agentId: 'a1',
    agentLabel: 'Alpha',
    modelLabel: 'gpt-4o',
    providerLabel: 'openai',
    committedMs: 1_500,
    ...over,
  }) as unknown as RequestRow;

const names: Record<string, string> = {};
const memory = () => ({ lanes: new Map() as LaneMemory, series: new Map() as SeriesMemory });

const build = (
  inflight: InflightDisplayRow[],
  over: Partial<Parameters<typeof buildLiveModel>[0]> = {},
  mem = memory(),
  durableRows: RequestRow[] = [],
) =>
  buildLiveModel({
    inflight,
    durable: durableRows,
    agentName: (id) => names[id] ?? `Agent ${id}`,
    now: NOW,
    windowMs: 60_000,
    grouping: 'agent',
    revealed: LIVE_ROW_STEP,
    ...mem,
    ...over,
  });

/** `n` agents, agent `i` holding `counts[i]` running requests. */
const crowd = (counts: number[]): InflightDisplayRow[] =>
  counts.flatMap((c, i) =>
    Array.from({ length: c }, (_, j) =>
      live(`r-${String(i)}-${String(j)}`, { agentId: `agent-${String(i).padStart(2, '0')}` }),
    ),
  );

describe('phaseOf', () => {
  it('a buffered request has no invented phase', () => {
    expect(phaseOf({ stream: false, firstTokenAt: null })).toBe('running');
    expect(phaseOf({})).toBe('running');
    expect(phaseOf({ stream: false, firstTokenAt: 5 })).toBe('running');
  });
  it('a stream waits until its first token, then streams', () => {
    expect(phaseOf({ stream: true, firstTokenAt: null })).toBe('waiting');
    expect(phaseOf({ stream: true, firstTokenAt: 7 })).toBe('streaming');
  });
});

describe('readout figures', () => {
  it('reports concurrency from the live read', () => {
    const rows = [
      live('1', { startedAt: NOW - 20_000 }),
      live('2', { startedAt: NOW - 16_000, firstTokenAt: NOW - 15_000 }),
      live('3'),
      live('4'),
      live('5', { firstTokenAt: NOW - 1_000 }),
      live('6', { stream: false }),
      live('7', { stream: false }),
    ];
    const model = build(rows);
    const f = liveFigures(rows, model.all, NOW, 60_000);
    expect(f).toMatchObject({ inflight: 7, waiting: 3, streaming: 2, buffered: 2, slow: 2 });
    expect(f.peak).toBeGreaterThanOrEqual(7);
  });
  it('a settling row is not in flight', () => {
    const rows = [live('1'), live('2', { phase: 'settling' })];
    expect(liveFigures(rows, build(rows).all, NOW, 60_000).inflight).toBe(1);
  });
  it('a degraded read is never zero; a truncated one is a lower bound', () => {
    expect(inflightFigure(0, { available: false, truncated: false })).toMatchObject({
      text: '–',
      unavailable: true,
      exact: false,
    });
    expect(inflightFigure(100, { available: true, truncated: true, total: 340 }).text).toBe(
      'about 340',
    );
    expect(inflightFigure(100, { available: true, truncated: true }).text).toBe('100+');
    expect(inflightFigure(100, { available: true, truncated: true, total: null }).text).toBe(
      '100+',
    );
    expect(inflightFigure(3, { available: true, truncated: false, total: 3 })).toMatchObject({
      text: '3',
      exact: true,
    });
    expect(inflightFigure(0, { available: true, truncated: false }).text).toBe('0');
  });
});

describe('rows: the active groups, ranked', () => {
  it('ranks by in-flight count then name', () => {
    names['agent-00'] = 'Delta';
    names['agent-01'] = 'Bravo';
    names['agent-02'] = 'Charlie';
    names['agent-03'] = 'Alpha';
    const m = build(crowd([5, 3, 1, 1]));
    expect(m.rows.map((r) => [r.label, r.inflight])).toEqual([
      ['Delta', 5],
      ['Bravo', 3],
      ['Alpha', 1],
      ['Charlie', 1],
    ]);
  });
  it('a group whose requests all settled stays while its bars are in the window', () => {
    const recent = durable('d1', {
      agentId: 'agent-09',
      createdAt: new Date(NOW - 6_000).toISOString(),
      durationMs: 2_000,
    });
    const earlier = durable('d2', {
      agentId: 'agent-10',
      createdAt: new Date(NOW - 30_000).toISOString(),
      durationMs: 2_000, // ended 28s ago, inside the 60s window
    });
    const outside = durable('d3', {
      agentId: 'agent-11',
      createdAt: new Date(NOW - 90_000).toISOString(),
      durationMs: 2_000, // ended 88s ago, outside it
    });
    const m = build([live('x', { agentId: 'agent-01' })], {}, memory(), [recent, earlier, outside]);
    expect(m.rows.map((r) => r.key).sort()).toEqual(['agent-01', 'agent-09', 'agent-10']);
    expect(m.rows.find((r) => r.key === 'agent-10')!.inflight).toBe(0);
  });
  it('shows a settled-only board when nothing is in flight', () => {
    const d = durable('d1', {
      agentId: 'agent-09',
      createdAt: new Date(NOW - 20_000).toISOString(),
      durationMs: 3_000,
    });
    const m = build([], {}, memory(), [d]);
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0]!.bars).toHaveLength(1);
    expect(m.activeTotal).toBe(1);
  });
  it('an unattributed request still appears', () => {
    const m = build([live('x', { agentId: null })]);
    expect(m.rows[0]!.label).toBe(UNATTRIBUTED_LABEL);
  });
  it('groups by provider and by model', () => {
    const rows = [
      live('1', { providerLabel: 'a', modelLabel: 'm1' }),
      live('2', { providerLabel: 'a', modelLabel: 'm2' }),
      live('3', { providerLabel: 'b', modelLabel: 'm1' }),
    ];
    expect(build(rows, { grouping: 'provider' }).rows.map((r) => [r.label, r.inflight])).toEqual([
      ['a', 2],
      ['b', 1],
    ]);
    expect(build(rows, { grouping: 'model' }).rows.map((r) => [r.label, r.inflight])).toEqual([
      ['m1', 2],
      ['m2', 1],
    ]);
  });
  it('a durable row wins over an in-flight row of the same id and is drawn once', () => {
    const m = build([live('same')], {}, memory(), [
      durable('same', {
        createdAt: new Date(NOW - 3_000).toISOString(),
        durationMs: 2_000,
        agentId: 'a1',
      }),
    ]);
    const bars = m.all.filter((b) => b.id === 'same');
    expect(bars).toHaveLength(1);
    expect(bars[0]!.outcome).toBe('completed');
    // The request was watched live, so settling keeps the start it was seen with: the bar does not
    // move when its durable row lands (created_at is the INSERT time, after the request ended).
    const seen = build([live('same')]).all.find((b) => b.id === 'same')!;
    expect(bars[0]!.start).toBe(seen.start);
    expect(bars[0]!.end).toBe(seen.start + 2_000);
  });
  it('a bridged request stops growing at the moment its end was seen', () => {
    const m = build([live('gone', { phase: 'settling', settledAt: NOW - 2_000 })]);
    const bar = m.all.find((b) => b.id === 'gone')!;
    expect(bar.outcome).toBe('settling');
    expect(bar.end).toBe(NOW - 2_000);
  });
  it('places a request it never watched from its row: created_at is the end', () => {
    const m = build([], {}, memory(), [
      durable('u1', {
        createdAt: new Date(NOW - 5_000).toISOString(),
        durationMs: 3_000,
        committedMs: null,
      }),
    ]);
    const bar = m.all.find((b) => b.id === 'u1')!;
    expect([bar.start, bar.end]).toEqual([NOW - 8_000, NOW - 5_000]);
  });
  it('a settled streamed row keeps its hatched leg; a failure is stated by outcome', () => {
    const m = build([], {}, memory(), [
      durable('s1', {
        createdAt: new Date(NOW - 4_000).toISOString(),
        durationMs: 3_000,
        committedMs: 1_000,
      }),
      durable('s2', {
        createdAt: new Date(NOW - 4_000).toISOString(),
        durationMs: 1_000,
        status: 'error',
        committedMs: null,
      }),
    ]);
    const by = Object.fromEntries(m.all.map((b) => [b.id, b]));
    expect(by['s1']).toMatchObject({
      firstTokenAt: NOW - 6_000, // start NOW-7000 (created_at is the end) + 1000
      stream: true,
      outcome: 'completed',
    });
    expect(by['s2']).toMatchObject({ firstTokenAt: null, stream: false, outcome: 'failed' });
  });
});

describe('the row cap and the reveal', () => {
  it('shows five by default with the exact strings', () => {
    const m = build(crowd(Array.from({ length: 12 }, () => 1)));
    const c = revealControls(m, 'agent');
    expect(m.rows).toHaveLength(5);
    expect(c.count).toBe('Showing 5 of 12 active agents');
    expect(c.more).toBe(5);
    expect(c.showAll).toBe(true);
    expect(c.showFewer).toBe(false);
  });
  it('expanding reveals five more, then the remainder, then the control goes', () => {
    const rows = crowd(Array.from({ length: 12 }, () => 1));
    let revealed = LIVE_ROW_STEP;
    revealed = revealMore(revealed);
    let m = build(rows, { revealed });
    expect(m.rows).toHaveLength(10);
    expect(revealControls(m, 'agent').more).toBe(2);
    revealed = revealMore(revealed);
    m = build(rows, { revealed });
    const c = revealControls(m, 'agent');
    expect(m.rows).toHaveLength(12);
    expect(c.more).toBeNull();
    expect(c.count).toBe('Showing 12 of 12 active agents');
    expect(c.showFewer).toBe(true);
  });
  it('is bounded by the active count, however far the user revealed', () => {
    const m = build(crowd(Array.from({ length: 8 }, () => 1)), { revealed: 10 });
    const c = revealControls(m, 'agent');
    expect(m.rows).toHaveLength(8);
    expect(c.more).toBeNull();
    expect(c.count).toBe('Showing 8 of 8 active agents');
  });
  it('Show all and Show fewer', () => {
    const rows = crowd(Array.from({ length: 30 }, () => 1));
    expect(build(rows, { revealed: revealAll() }).rows).toHaveLength(30);
    expect(build(rows, { revealed: revealFewer() }).rows).toHaveLength(5);
  });
  it('never makes hidden concurrency silent', () => {
    const m = build(crowd([3, 3, 3, 3, 3, 4, 3]));
    const c = revealControls(m, 'agent');
    expect(c.hidden).toBe('6 in flight in hidden agents');
    const f = liveFigures(crowd([3, 3, 3, 3, 3, 4, 3]), m.all, NOW, 60_000);
    expect(f.inflight).toBe(22); // the focal figure counts every request, shown or not
  });
  it('uses the grouping noun and singular', () => {
    const one = build([live('1')], { grouping: 'model' });
    expect(revealControls(one, 'model').count).toBe('Showing 1 of 1 active model');
    expect(revealControls(one, 'provider').count).toContain('provider');
  });
});

describe('lanes', () => {
  it('the cap follows the rows shown, clamped to 2..6', () => {
    expect(laneCapFor(1)).toBe(LIVE_LANE_MAX);
    expect(laneCapFor(5)).toBe(6);
    expect(laneCapFor(6)).toBe(5);
    expect(laneCapFor(10)).toBe(3);
    expect(laneCapFor(15)).toBe(2);
    expect(laneCapFor(200)).toBe(LIVE_LANE_MIN);
  });
  it('overlap stacks into lanes of the same row', () => {
    const rows = [live('1'), live('2'), live('3')];
    const m = build(rows);
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0]!.bars.map((b) => b.lane).sort()).toEqual([0, 1, 2]);
  });
  it('a burst collapses into a density strip that still counts', () => {
    const rows = Array.from({ length: 40 }, (_, i) => live(`b${String(i)}`));
    const m = build(rows);
    const row = m.rows[0]!;
    expect(row.bars).toHaveLength(6);
    expect(row.overflow.count).toBe(34);
    expect(row.overflow.label).toBe('+34 running, not drawn');
    expect(row.overflow.series.at(-1)!.n).toBe(34);
    expect(row.inflight).toBe(40);
  });
  it('an all-settled overflow says settled', () => {
    const settled = Array.from({ length: 8 }, (_, i) =>
      durable(`s${String(i)}`, {
        createdAt: new Date(NOW - 6_000).toISOString(),
        durationMs: 3_000,
      }),
    );
    const m = build([live('keep', { startedAt: NOW - 9_000 })], {}, memory(), settled);
    expect(m.rows[0]!.overflow.label).toBe('+3 settled, not drawn');
  });
  it('a bar keeps its lane while others leave', () => {
    const mem = memory();
    const a = live('a', { startedAt: NOW - 9_000 });
    const b = live('b', { startedAt: NOW - 8_000 });
    const c = live('c', { startedAt: NOW - 7_000 });
    const first = build([a, b, c], {}, mem);
    const laneOf = (m: ReturnType<typeof build>, id: string) =>
      m.all.find((x) => x.id === id)!.lane;
    expect([laneOf(first, 'a'), laneOf(first, 'b'), laneOf(first, 'c')]).toEqual([0, 1, 2]);
    const second = build([b, c], {}, mem); // `a` left
    expect([laneOf(second, 'b'), laneOf(second, 'c')]).toEqual([1, 2]);
    const third = build([b, c, live('d', { startedAt: NOW - 1_000 })], {}, mem);
    expect(laneOf(third, 'd')).toBe(0); // the freed lane is reused by a NEW bar only
    expect([laneOf(third, 'b'), laneOf(third, 'c')]).toEqual([1, 2]);
  });
});

describe('step chart', () => {
  it('counts every bar, in and out, across the window', () => {
    const rows = [live('1', { startedAt: NOW - 30_000 }), live('2', { startedAt: NOW - 10_000 })];
    const s = stepSeries(build(rows).all, NOW, 60_000);
    expect(s[0]).toEqual({ t: NOW - 60_000, n: 0 });
    expect(s.at(-1)).toEqual({ t: NOW, n: 2 });
    expect(Math.max(...s.map((p) => p.n))).toBe(2);
  });
  it('a request that began before the window is carried in', () => {
    const rows = [live('1', { startedAt: NOW - 120_000 })];
    const s = stepSeries(build(rows, { windowMs: 60_000 }).all, NOW, 60_000);
    expect(s[0]).toEqual({ t: NOW - 60_000, n: 1 });
  });
  it('the text alternative states the current and peak counts', () => {
    expect(stepAlt(7, 12, 60_000)).toContain('7 now, peak 12');
    expect(stepAlt(0, 0, 180_000)).toContain('3 minutes');
  });
});

describe('freeze', () => {
  it('counts only running requests the frozen layout never held', () => {
    const frozen = new Set(['a', 'b']);
    const rows = [live('a'), live('b'), live('c'), live('d'), live('e', { phase: 'settling' })];
    expect(newArrivals(frozen, rows)).toBe(2);
  });
});

describe('idle panel helpers', () => {
  it('splits by provider and lists the longest-running three', () => {
    const rows = [
      live('1', { providerLabel: 'x', startedAt: NOW - 9_000 }),
      live('2', { providerLabel: 'x', startedAt: NOW - 8_000 }),
      live('3', { providerLabel: 'y', startedAt: NOW - 7_000 }),
      live('4', { providerLabel: 'y', startedAt: NOW - 6_000 }),
      live('5', { providerLabel: 'y', startedAt: NOW - 5_000 }),
    ];
    expect(providerSplit(rows)).toEqual([
      { provider: 'y', count: 3 },
      { provider: 'x', count: 2 },
    ]);
    expect(longestRunning(rows).map((r) => r.id)).toEqual(['1', '2', '3']);
  });
});

describe('colour slots', () => {
  it('assigns three series hues in order of first sight, then Other, and keeps them', () => {
    const mem = memory();
    const rows = ['p1', 'p2', 'p3', 'p4', 'p5'].map((p, i) =>
      live(`r${String(i)}`, { providerLabel: p }),
    );
    const m = build(rows, { grouping: 'provider' }, mem);
    const slot = (p: string) => m.all.find((b) => b.provider === p)!.series;
    expect(['p1', 'p2', 'p3', 'p4', 'p5'].map(slot)).toEqual([0, 1, 2, 3, 3]);
    const again = build(rows.slice().reverse(), { grouping: 'provider' }, mem);
    expect(again.all.find((b) => b.provider === 'p2')!.series).toBe(1);
  });
});

// --- property-style tests over a 200-request / 40-client fixture ------------------------------

describe('bounded output on a crowd', () => {
  const clients = 40;
  const fixture = (): InflightDisplayRow[] =>
    Array.from({ length: 200 }, (_, i) =>
      live(`q${String(i).padStart(3, '0')}`, {
        agentId: `agent-${String(i % clients).padStart(2, '0')}`,
        startedAt: NOW - 2_000 - (i % 50) * 100,
        providerLabel: `prov-${String(i % 5)}`,
      }),
    );

  it('rows ≤ the revealed count and drawn bars ≤ rows × laneCap, at every reveal', () => {
    const rows = fixture();
    for (const revealed of [5, 10, 20, 40, Infinity]) {
      const m = build(rows, { revealed });
      expect(m.rows.length).toBe(Math.min(revealed, clients));
      expect(m.rows.length).toBeLessThanOrEqual(m.activeTotal);
      expect(m.drawn).toBeLessThanOrEqual(m.rows.length * m.laneCap);
      expect(m.drawn).toBeLessThanOrEqual(LIVE_MAX_BARS);
      for (const r of m.rows) expect(r.bars.every((b) => b.lane < m.laneCap)).toBe(true);
    }
  });

  it('the in-flight figure is the fixture count whatever the cap', () => {
    const rows = fixture();
    for (const revealed of [5, Infinity]) {
      const m = build(rows, { revealed });
      expect(liveFigures(rows, m.all, NOW, 60_000).inflight).toBe(200);
      expect(m.all).toHaveLength(200);
    }
  });

  it('undrawn requests are counted: drawn + overflow + hidden rows = every request', () => {
    const rows = fixture();
    const m = build(rows, { revealed: 5 });
    const drawn = m.rows.reduce((n, r) => n + r.bars.length + r.overflow.count, 0);
    const hidden = m.all.length - drawn;
    expect(hidden).toBe(m.hiddenInflight);
    expect(m.hiddenInflight).toBe(200 - m.rows.reduce((n, r) => n + r.inflight, 0));
  });

  it('a bar never changes lane across 50 successive folds as requests come and go', () => {
    const mem = memory();
    const seen = new Map<string, number>();
    let rng = 7;
    let serial = 0;
    const next = () => (rng = (rng * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pool = fixture();
    let t = NOW;
    let active = pool.slice(0, 60);
    for (let step = 0; step < 50; step += 1) {
      t += 1_000;
      active = active.filter(() => next() > 0.12);
      for (let k = 0; k < 6; k += 1) {
        const p = pool[Math.floor(next() * pool.length)]!;
        serial += 1; // a NEW request every time: an id that left never returns
        active.push({ ...p, id: `n${String(serial)}`, startedAt: t - 500 });
      }
      const m = build(active, { now: t, revealed: 10 }, mem);
      for (const b of m.all) {
        const before = seen.get(b.id);
        if (before !== undefined && m.rows.some((r) => r.bars.some((x) => x.id === b.id))) {
          expect(b.lane, `${b.id} at step ${String(step)}`).toBe(before);
        }
        seen.set(b.id, b.lane);
      }
    }
  });

  it('long windows of short requests cannot grow the drawn bars past the hard bound', () => {
    const mem = memory();
    const settled = Array.from({ length: 900 }, (_, i) =>
      durable(`h${String(i)}`, {
        agentId: 'agent-00',
        createdAt: new Date(NOW - 170_000 + i * 150).toISOString(),
        durationMs: 120,
      }),
    );
    const m = build([live('now', { agentId: 'agent-00' })], { windowMs: 180_000 }, mem, settled);
    expect(m.drawn).toBeLessThanOrEqual(LIVE_MAX_BARS);
    expect(m.rows[0]!.overflow.count).toBeGreaterThan(0);
  });

  it('forgets lanes of requests that left, so the memory stays bounded', () => {
    const mem = memory();
    build(fixture(), {}, mem);
    expect(mem.lanes.size).toBe(200);
    build([live('only')], {}, mem);
    expect(mem.lanes.size).toBe(1);
  });
});

describe('regrouping', () => {
  it('a switch to a new grouping uses its own rows (the page resets the reveal to 5)', () => {
    const rows = crowd(Array.from({ length: 12 }, () => 1)).map((r, i) => ({
      ...r,
      modelLabel: `model-${String(i % 3)}`,
    }));
    const g: LiveGrouping = 'model';
    const m = build(rows, { grouping: g, revealed: revealFewer() });
    expect(m.rows).toHaveLength(3);
    expect(revealControls(m, g).count).toBe('Showing 3 of 3 active models');
  });
});

// Keep the wire row's optional fields honest: an older server's row maps to buffered/unattributed.
describe('an older server row', () => {
  it('maps absent fields to a buffered, unattributed request', () => {
    const old: InflightRow = {
      id: 'old',
      startedAt: NOW - 1_000,
      decisionLayer: 'default',
      tierAssigned: null,
      modelLabel: null,
      providerLabel: null,
      protocol: 'openai',
      status: 'running',
    };
    const m = build([{ ...old, phase: 'live' }]);
    expect(m.rows[0]!.label).toBe(UNATTRIBUTED_LABEL);
    expect(phaseOf(old)).toBe('running');
    expect(m.all[0]).toMatchObject({ provider: 'Unknown', model: 'Unknown', stream: false });
  });
});
