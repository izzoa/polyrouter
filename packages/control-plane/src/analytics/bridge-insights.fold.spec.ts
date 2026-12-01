// add-bridge-dashboard: the operating view's pure judgments, without a database.
import {
  BRIDGE_HELD_ENTRY_CAP,
  BRIDGE_WAIT_ENTRY_CAP,
  BRIDGE_WAIT_MIN_SAMPLES,
} from '@polyrouter/shared';
import type { BridgeHeldGroup, BridgeHeldTotals, BridgeWaitGroup } from '@polyrouter/shared/server';
import { distinctJobIds, foldHeld, foldWait, type BridgeEntryLabels } from './bridge-insights.fold';

const AT = new Date('2026-12-02T14:02:00.000Z');

const labels: BridgeEntryLabels = {
  providers: new Map([['prov-1', 'Anthropic']]),
  models: new Map([['model-1', 'claude-sonnet']]),
};

const totals = (over: Partial<BridgeHeldTotals> = {}): BridgeHeldTotals => ({
  running: 1,
  awaiting: 0,
  betweenEntries: 0,
  oldestRunningAt: AT,
  reservedMicros: 100,
  unbounded: 0,
  ...over,
});

const group = (i: number, over: Partial<BridgeHeldGroup> = {}): BridgeHeldGroup => ({
  tierAssigned: `tier-${i}`,
  providerId: 'prov-1',
  modelId: 'model-1',
  ...totals(),
  overall: totals(),
  ...over,
});

describe('foldHeld (design D2)', () => {
  it('lists the cap and takes the totals over every group, not over the rows it was given', () => {
    // 22 entries held: the store returns the cap plus one, each row carrying the totals of all 22.
    const overall = totals({
      running: 22,
      awaiting: 3,
      betweenEntries: 2,
      reservedMicros: 2_200,
      unbounded: 4,
    });
    const groups = Array.from({ length: BRIDGE_HELD_ENTRY_CAP + 1 }, (_, i) =>
      group(i, { overall }),
    );

    const view = foldHeld(groups, labels);

    expect(view.entries).toHaveLength(BRIDGE_HELD_ENTRY_CAP);
    expect(view.truncated).toBe(true);
    expect(view).toMatchObject({
      running: 22,
      awaiting: 3,
      betweenEntries: 2,
      oldestRunningAt: AT.toISOString(),
      reservedCeilingMicros: 2_200,
      unboundedRunning: 4,
    });
  });

  it('is not truncated at exactly the cap', () => {
    const groups = Array.from({ length: BRIDGE_HELD_ENTRY_CAP }, (_, i) => group(i));
    const view = foldHeld(groups, labels);
    expect(view.entries).toHaveLength(BRIDGE_HELD_ENTRY_CAP);
    expect(view.truncated).toBe(false);
  });

  it('keeps the store’s order and carries each entry’s own figures', () => {
    const later = new Date(AT.getTime() + 60_000);
    const view = foldHeld(
      [
        group(9, { running: 2, awaiting: 1, betweenEntries: 1 }),
        group(3, { running: 1, oldestRunningAt: later }),
        group(1, { running: 0, awaiting: 4, oldestRunningAt: null }),
      ],
      labels,
    );
    expect(view.entries.map((e) => e.tier)).toEqual(['tier-9', 'tier-3', 'tier-1']);
    expect(view.entries[0]).toEqual({
      tier: 'tier-9',
      providerId: 'prov-1',
      providerLabel: 'Anthropic',
      modelId: 'model-1',
      modelLabel: 'claude-sonnet',
      running: 2,
      awaiting: 1,
      betweenEntries: 1,
      oldestRunningAt: AT.toISOString(),
    });
    expect(view.entries[2]!.oldestRunningAt).toBeNull();
  });

  it('keeps the id of a provider or model whose row is gone, with a null label', () => {
    const view = foldHeld([group(1, { providerId: 'gone-p', modelId: 'gone-m' })], labels);
    expect(view.entries[0]).toMatchObject({
      providerId: 'gone-p',
      providerLabel: null,
      modelId: 'gone-m',
      modelLabel: null,
    });
  });

  it('reads an empty hold as zeros with no age', () => {
    expect(foldHeld([], labels)).toEqual({
      running: 0,
      awaiting: 0,
      betweenEntries: 0,
      oldestRunningAt: null,
      reservedCeilingMicros: 0,
      unboundedRunning: 0,
      entries: [],
      truncated: false,
    });
  });
});

describe('foldWait (design D3)', () => {
  const row = (completed: number, over: Partial<BridgeWaitGroup> = {}): BridgeWaitGroup => ({
    tierAssigned: 'night',
    providerId: 'prov-1',
    modelId: 'model-1',
    completed,
    p50S: completed > 0 ? 55 : null,
    p90S: completed > 0 ? 91 : null,
    maxS: completed > 0 ? 100 : null,
    open: 1,
    oldestOpenS: 7_200,
    failed: 2,
    expired: 3,
    deadlineCut: 4,
    ...over,
  });
  const fold = (rows: BridgeWaitGroup[]) => foldWait(rows, BRIDGE_WAIT_MIN_SAMPLES);

  it('reports no percentile below the minimum sample, and keeps the longest turnaround', () => {
    const [entry] = fold([row(BRIDGE_WAIT_MIN_SAMPLES - 1)]).entries;
    expect(entry).toMatchObject({ completed: 9, p50S: null, p90S: null, maxS: 100 });
    // Everything else is passed on as counted.
    expect(entry).toMatchObject({
      open: 1,
      oldestOpenS: 7_200,
      failed: 2,
      expired: 3,
      deadlineCut: 4,
    });
  });

  it('reports both percentiles at the minimum sample', () => {
    const [entry] = fold([row(BRIDGE_WAIT_MIN_SAMPLES)]).entries;
    expect(entry).toMatchObject({ completed: 10, p50S: 55, p90S: 91, maxS: 100 });
  });

  it('reads no longest turnaround when nothing completed', () => {
    const [entry] = fold([row(0)]).entries;
    expect(entry).toMatchObject({ completed: 0, p50S: null, p90S: null, maxS: null });
  });

  it('judges by the sample it is given', () => {
    expect(foldWait([row(3)], 3).entries[0]).toMatchObject({ p50S: 55, p90S: 91 });
    expect(foldWait([row(3)], 4).entries[0]).toMatchObject({ p50S: null, p90S: null });
  });

  it('cuts the list at the cap and says so', () => {
    const rows = Array.from({ length: BRIDGE_WAIT_ENTRY_CAP + 1 }, (_, i) =>
      row(1, { tierAssigned: `t-${i}` }),
    );
    const cut = fold(rows);
    expect(cut.entries).toHaveLength(BRIDGE_WAIT_ENTRY_CAP);
    expect(cut.truncated).toBe(true);
    expect(cut.entries.at(-1)!.tierAssigned).toBe(`t-${BRIDGE_WAIT_ENTRY_CAP - 1}`);
    expect(fold(rows.slice(0, BRIDGE_WAIT_ENTRY_CAP)).truncated).toBe(false);
  });
});

describe('distinctJobIds (design D10)', () => {
  it('names each job once and skips the rows without one', () => {
    expect(
      distinctJobIds([
        { batchId: 'b' },
        { batchId: null },
        { batchId: 'a' },
        { batchId: 'b' },
        { batchId: null },
      ]),
    ).toEqual(['b', 'a']);
    expect(distinctJobIds([{ batchId: null }])).toEqual([]);
    expect(distinctJobIds([])).toEqual([]);
  });
});
