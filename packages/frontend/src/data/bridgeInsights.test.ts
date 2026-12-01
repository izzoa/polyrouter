import type {
  BridgeHeldEntry,
  BridgeHeldView,
  BridgeSummaryView,
  BridgeWaitEntry,
} from '@polyrouter/shared';
import { describe, expect, it } from 'vitest';
import type { BatchJobDto } from './api';
import * as insights from './bridgeInsights';
import {
  bridgedJobMarker,
  bridgeSurfacesState,
  economicsView,
  failedSubmissionLine,
  heldBandView,
  supersededJobIds,
  undeliveredView,
  waitRowView,
} from './bridgeInsights';
import { ESTIMATED_CHARGE_LABEL, partsText, SYNC_ESTIMATE_CAPTION } from './figures';

const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const before = (seconds: number): string => new Date(NOW - seconds * 1000).toISOString();
const OLDEST = 2 * 3600 + 14 * 60;

const TRIPLE = {
  tier: 'batch',
  providerId: 'prov-1',
  providerLabel: 'Anthropic',
  modelId: 'model-1',
  modelLabel: 'claude-sonnet-5.5',
};

const heldEntry = (over: Partial<BridgeHeldEntry> = {}): BridgeHeldEntry => ({
  ...TRIPLE,
  running: 2,
  awaiting: 0,
  betweenEntries: 0,
  oldestRunningAt: before(OLDEST),
  ...over,
});

const held = (over: Partial<BridgeHeldView> = {}): BridgeHeldView => ({
  generatedAt: before(0),
  running: 3,
  awaiting: 1,
  betweenEntries: 0,
  oldestRunningAt: before(OLDEST),
  reservedCeilingMicros: 840_000,
  unboundedRunning: 1,
  entries: [heldEntry()],
  truncated: false,
  ...over,
});

const NOTHING_HELD = held({
  running: 0,
  awaiting: 0,
  oldestRunningAt: null,
  reservedCeilingMicros: 0,
  unboundedRunning: 0,
  entries: [],
});

const waitEntry = (over: Partial<BridgeWaitEntry> = {}): BridgeWaitEntry => ({
  ...TRIPLE,
  completed: 41,
  p50S: 38 * 60,
  p90S: 2 * 3600 + 4 * 60,
  maxS: 6 * 3600 + 2 * 60,
  open: 2,
  oldestOpenS: OLDEST,
  failed: 1,
  expired: 0,
  deadlineCut: 0,
  ...over,
});

type Economics = BridgeSummaryView['economics'];
const economics = (over: Partial<Economics> = {}): Economics => ({
  turns: 38,
  paidMicros: 4_231_000,
  syncEstimateMicros: 3_104_000,
  notCompared: { noSynchronousRate: 2, unknownOrEstimated: 1 },
  onEstimatedRates: 0,
  ...over,
});

type Undelivered = BridgeSummaryView['undelivered'];
const undelivered = (over: Partial<Undelivered> = {}): Undelivered => ({
  resultJobs: 2,
  resultMicros: 62_000,
  noResultJobs: 1,
  noResultMicros: 3_100,
  ...over,
});

const summary = (entries: BridgeWaitEntry[]): BridgeSummaryView => ({
  range: { from: before(7 * 86_400), to: before(0) },
  wait: { minSamples: 10, entries, truncated: false },
  economics: economics(),
  undelivered: undelivered(),
});

/** Every string anywhere inside a view model. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(strings);
  return [];
}

describe('the held band', () => {
  it('states its counts, age and reservation in words', () => {
    const view = heldBandView(held(), NOW);
    expect(view.empty).toBe(false);
    expect(view.counts).toEqual([
      '3 running',
      '1 finished, waiting to be collected',
      'oldest running 2h 14m',
    ]);
    expect(view.reserved).toEqual({ amount: '≤ $0.84', label: 'reserved, not spent' });
    expect(view.unbounded).toBe('1 job has no ceiling');
    expect(insights.HELD_TITLE).toBe('Held for agents');
  });

  it('agrees in number, and says nothing of a wait or a missing ceiling there is none of', () => {
    expect(heldBandView(held({ unboundedRunning: 2 }), NOW).unbounded).toBe(
      '2 jobs have no ceiling',
    );
    const quiet = heldBandView(
      held({ running: 1, awaiting: 0, unboundedRunning: 0, reservedCeilingMicros: 3_004_000 }),
      NOW,
    );
    expect(quiet.counts).toEqual(['1 running', 'oldest running 2h 14m']);
    // A ceiling is a bound, so it rounds up.
    expect(quiet.reserved?.amount).toBe('≤ $3.01');
    expect(quiet.unbounded).toBeNull();
  });

  it('states no reservation bound when no running job has a ceiling', () => {
    const none = heldBandView(
      held({ running: 1, reservedCeilingMicros: 0, unboundedRunning: 1 }),
      NOW,
    );
    expect(none.reserved).toBeNull();
    expect(none.unbounded).toBe('1 job has no ceiling');
    const waitingOnly = heldBandView(
      held({
        running: 0,
        oldestRunningAt: null,
        reservedCeilingMicros: 0,
        unboundedRunning: 0,
      }),
      NOW,
    );
    expect(waitingOnly.counts).toEqual(['0 running', '1 finished, waiting to be collected']);
    expect(waitingOnly.reserved).toBeNull();
  });

  it('gives each entry a line with its own counts', () => {
    const view = heldBandView(
      held({
        entries: [
          heldEntry(),
          heldEntry({
            tier: null,
            providerId: 'prov-gone',
            providerLabel: null,
            modelId: 'model-gone',
            modelLabel: null,
            running: 1,
            awaiting: 1,
            oldestRunningAt: before(38 * 60),
          }),
          heldEntry({ tier: 'other', running: 0, awaiting: 2, oldestRunningAt: null }),
        ],
      }),
      NOW,
    );
    expect(view.entries.map(({ name, counts, oldest }) => ({ name, counts, oldest }))).toEqual([
      {
        name: 'claude-sonnet-5.5 · Anthropic · tier batch',
        counts: ['2 running'],
        oldest: 'oldest 2h 14m',
      },
      // A deleted provider and model keep their ids, and a job with no tier names none.
      {
        name: 'model-gone · prov-gone',
        counts: ['1 running', '1 waiting to be collected'],
        oldest: 'oldest 38m',
      },
      {
        name: 'claude-sonnet-5.5 · Anthropic · tier other',
        counts: ['0 running', '2 waiting to be collected'],
        oldest: null,
      },
    ]);
    expect(new Set(view.entries.map((e) => e.key)).size).toBe(3);
  });

  it('folds more than five entries behind `Show all N`, and says a cut list has more', () => {
    const entries = (n: number): BridgeHeldEntry[] =>
      Array.from({ length: n }, (_, i) => heldEntry({ modelId: `model-${String(i)}` }));
    expect(insights.HELD_ENTRIES_SHOWN).toBe(5);
    expect(heldBandView(held({ entries: entries(5) }), NOW).showAll).toBeNull();
    expect(heldBandView(held({ entries: entries(7) }), NOW).showAll).toBe('Show all 7');
    expect(heldBandView(held(), NOW).more).toBeNull();
    expect(heldBandView(held({ truncated: true }), NOW).more).toBe('and more');
  });

  it('reads nothing held as a measured zero', () => {
    expect(heldBandView(NOTHING_HELD, NOW).empty).toBe(true);
    expect(insights.HELD_EMPTY).toBe('Nothing is held for an agent right now.');
    // A turn between entries is still held, so it is never the zero.
    expect(heldBandView({ ...NOTHING_HELD, betweenEntries: 1 }, NOW).empty).toBe(false);
    expect(heldBandView({ ...NOTHING_HELD, awaiting: 1 }, NOW).empty).toBe(false);
  });

  it('states a turn between entries apart from one waiting to be collected', () => {
    const view = heldBandView(held({ awaiting: 1, betweenEntries: 2 }), NOW);
    expect(view.counts).toEqual([
      '3 running',
      '1 finished, waiting to be collected',
      '2 requests between entries, waiting for the next one to be tried',
      'oldest running 2h 14m',
    ]);
    expect(heldBandView(held({ betweenEntries: 1 }), NOW).counts).toContain(
      '1 request between entries, waiting for the next one to be tried',
    );
    // A bridge that never walks reads as it did: nothing is said at zero.
    expect(strings(heldBandView(held(), NOW)).join(' ')).not.toContain('between');
    // An entry holding only a turn between entries says so, rather than `0 running` alone.
    const entry = heldBandView(
      held({
        entries: [heldEntry({ running: 0, betweenEntries: 1, oldestRunningAt: null })],
      }),
      NOW,
    ).entries[0];
    expect(entry?.counts).toEqual(['0 running', '1 between entries']);
  });

  it('says when its figures were read, and when they are old', () => {
    const at = new Date(2026, 11, 2, 14, 31, 59).getTime();
    expect(insights.readAtText(at)).toBe('read 14:31');
    expect(insights.staleText(at)).toBe('as of 14:31 · stale');
  });
});

describe('the Wait by entry rows', () => {
  it('reads a populated entry’s turns and its tail', () => {
    const row = waitRowView(waitEntry(), 10);
    expect(row).toMatchObject({
      label: 'claude-sonnet-5.5',
      detail: 'Anthropic · tier batch',
      name: 'claude-sonnet-5.5 · Anthropic · tier batch',
      turns: '41',
      p50: '38m',
      p90: '2h 4m',
      longest: '6h 2m',
      tooFew: null,
      tail: '2 open · oldest 2h 14m · 1 failed · 0 expired',
    });
    expect(Object.values(insights.WAIT_COLUMNS)).toEqual(['Turns', 'p50', 'p90', 'Longest']);
  });

  it('draws no percentile below the minimum sample', () => {
    // The server sends null below the minimum; a stray number is not drawn either.
    for (const entry of [
      waitEntry({ completed: 7, p50S: null, p90S: null, maxS: 9 * 3600 + 60 }),
      waitEntry({ completed: 7, maxS: 9 * 3600 + 60 }),
    ]) {
      const row = waitRowView(entry, 10);
      expect(row.turns).toBe('7');
      expect(row.longest).toBe('9h 1m');
      expect(row.p50).toBeNull();
      expect(row.p90).toBeNull();
      expect(row.tooFew).toBe('too few turns for percentiles');
    }
    // At the minimum a missing percentile is still no figure, never a zero.
    expect(waitRowView(waitEntry({ completed: 10, p50S: null }), 10).p50).toBeNull();
    expect(waitRowView(waitEntry({ completed: 10 }), 10).p50).toBe('38m');
  });

  it('states measured zeros in the tail, and no longest wait where nothing completed', () => {
    const row = waitRowView(
      waitEntry({
        completed: 0,
        p50S: null,
        p90S: null,
        maxS: null,
        open: 0,
        oldestOpenS: null,
        failed: 0,
        expired: 3,
      }),
      10,
    );
    expect(row.longest).toBeNull();
    expect(row.tail).toBe('0 open · 0 failed · 3 expired');
  });

  it('counts an entry’s deadline cuts beside its failures, never inside a percentile', () => {
    const cut = waitRowView(waitEntry({ deadlineCut: 3 }), 10);
    expect(cut.tail).toBe(
      '2 open · oldest 2h 14m · 1 failed · 0 expired · 3 cut at their deadline',
    );
    expect([cut.p50, cut.p90, cut.longest]).toEqual(['38m', '2h 4m', '6h 2m']);
    expect(waitRowView(waitEntry({ deadlineCut: 1 }), 10).tail).toContain('1 cut at its deadline');
    // An entry with no cut states nothing about it.
    expect(waitRowView(waitEntry(), 10).tail).not.toContain('deadline');
  });

  it('reads durations in the page’s duration format', () => {
    const row = waitRowView(waitEntry({ p50S: 45.8, p90S: 38 * 60, maxS: 6 * 3600 + 2 * 60 }), 10);
    expect([row.p50, row.p90, row.longest]).toEqual(['45s', '38m', '6h 2m']);
  });

  it('captions what is measured, over the chosen range, and says when the list is cut', () => {
    expect(insights.waitCaption('24h')).toBe(
      'Completed turns only, as polyrouter observed them, for jobs submitted in the last 24 hours.',
    );
    expect(insights.waitCaption('7d')).toContain('the last 7 days');
    expect(insights.waitCaption('30d')).toContain('the last 30 days');
    expect(insights.WAIT_CAPPED).toBe('Showing the 50 entries with the most turns.');
    expect(insights.WAIT_EMPTY).toBe('No bridged turns in this range.');
  });
});

describe('the cost card', () => {
  it('draws two figures side by side, the estimate marked', () => {
    const view = economicsView(economics());
    expect(view.figures?.paid.label).toBe('Recorded batch cost');
    expect(view.figures?.paid.parts).toEqual([{ text: '$4.2310', tone: 'slot' }]);
    expect(view.figures?.estimate.label).toBe('Same tokens at synchronous rates (estimate)');
    expect(view.figures?.estimate.parts).toEqual([
      { text: '$3.1040', tone: 'slot' },
      { text: '· est.', tone: 'ink3' },
    ]);
    expect(partsText(view.figures!.estimate.parts)).toBe('$3.1040 · est.');
    expect(strings(view).join(' ')).not.toMatch(/[~≈]/);
    expect(view.compared).toBe('38 turns compared');
    expect(view.empty).toBeNull();
    expect(view.noneCompared).toBeNull();
    expect(insights.COST_TITLE).toBe('Cost and a synchronous estimate');
  });

  it('names the turns not compared with their reasons', () => {
    expect(economicsView(economics()).notCompared).toEqual({
      count: '3 not compared',
      reasons: [
        '2 have no synchronous rate recorded',
        '1 has usage or a rate that is unknown or estimated',
      ],
    });
    expect(
      economicsView(economics({ notCompared: { noSynchronousRate: 1, unknownOrEstimated: 4 } }))
        .notCompared?.reasons,
    ).toEqual([
      '1 has no synchronous rate recorded',
      '4 have usage or a rate that is unknown or estimated',
    ]);
    expect(
      economicsView(economics({ notCompared: { noSynchronousRate: 0, unknownOrEstimated: 0 } }))
        .notCompared,
    ).toBeNull();
    expect(economicsView(economics({ turns: 1 })).compared).toBe('1 turn compared');
  });

  it('discloses the turns priced on an estimated rate', () => {
    expect(economicsView(economics({ onEstimatedRates: 4 })).estimatedRates).toBe(
      '4 of the turns used an estimated rate',
    );
    expect(economicsView(economics()).estimatedRates).toBeNull();
  });

  it('states its method and its limit', () => {
    expect(economicsView(economics()).caption).toBe(SYNC_ESTIMATE_CAPTION);
    expect(SYNC_ESTIMATE_CAPTION).toContain('the cache reads and writes each turn recorded');
    expect(SYNC_ESTIMATE_CAPTION).toContain('synchronous rates when the job was submitted');
    expect(SYNC_ESTIMATE_CAPTION).toContain('its own cache behaviour');
    expect(SYNC_ESTIMATE_CAPTION).toContain('not what those turns would have cost');
  });

  it('never states a difference or a verdict', () => {
    // The two figures and nothing computed from the pair: `$1.1270` is their distance.
    const text = strings(economicsView(economics({ onEstimatedRates: 4 }))).join(' ');
    expect(text).not.toContain('1.1270');
    expect(text).not.toMatch(/saved|savings|cheaper|discount|difference|[↑↓]|%/i);
  });

  it('carries only recorded money, never a reservation', () => {
    const view = economicsView(economics());
    expect(strings(view).join(' ')).not.toMatch(/≤|reserved/);
    expect(
      strings(view)
        .join(' ')
        .match(/\$[0-9.]+/g),
    ).toEqual(['$4.2310', '$3.1040']);
  });

  it('draws neither figure when no turn could be compared', () => {
    const view = economicsView(
      economics({
        turns: 0,
        paidMicros: 0,
        syncEstimateMicros: 0,
        notCompared: { noSynchronousRate: 5, unknownOrEstimated: 0 },
      }),
    );
    expect(view.figures).toBeNull();
    expect(view.caption).toBeNull();
    expect(view.compared).toBeNull();
    expect(view.empty).toBeNull();
    expect(view.noneCompared).toBe('No turn in this range could be compared.');
    // Every job predates the snapshot: the first reason is the one named.
    expect(view.notCompared).toEqual({
      count: '5 not compared',
      reasons: ['5 have no synchronous rate recorded'],
    });
  });

  it('reads an empty range as having no completed turn', () => {
    const view = economicsView(
      economics({
        turns: 0,
        paidMicros: 0,
        syncEstimateMicros: 0,
        notCompared: { noSynchronousRate: 0, unknownOrEstimated: 0 },
      }),
    );
    expect(view.empty).toBe('No completed bridged turns in this range.');
    expect(view.figures).toBeNull();
    expect(view.noneCompared).toBeNull();
    expect(view.notCompared).toBeNull();
  });
});

describe('undelivered spend', () => {
  it('states two lines, each with its count and its money', () => {
    const view = undeliveredView(undelivered());
    expect(view.none).toBeNull();
    expect(view.lines).toEqual([
      { label: 'Result never collected', jobs: '2 jobs', amount: '$0.0620' },
      { label: 'Charged without a result, at an estimate', jobs: '1 job', amount: '$0.0031' },
    ]);
    expect(view.lines[1]?.label).toMatch(/estimate/);
    expect(insights.UNDELIVERED_TITLE).toBe('Charged for answers no agent received');
  });

  it('keeps both lines when only one has anything, and a zero is a measured zero', () => {
    expect(undeliveredView(undelivered({ noResultJobs: 0, noResultMicros: 0 })).lines[1]).toEqual({
      label: 'Charged without a result, at an estimate',
      jobs: '0 jobs',
      amount: '$0.0000',
    });
  });

  it('states that there is nothing to report', () => {
    expect(
      undeliveredView({ resultJobs: 0, resultMicros: 0, noResultJobs: 0, noResultMicros: 0 }),
    ).toEqual({ none: 'None in this range.', lines: [] });
  });
});

type JobFacts = Pick<
  BatchJobDto,
  'id' | 'origin' | 'status' | 'claimOpen' | 'deliveredAt' | 'turnId' | 'attempt'
>;
const jobFacts = (id: string, over: Partial<JobFacts> = {}): JobFacts => ({
  id,
  origin: 'bridge',
  status: 'completed',
  claimOpen: false,
  deliveredAt: null,
  ...over,
});

describe('a bridged job’s marker', () => {
  it('marks an ended job whose claim closed with no delivery, and no other', () => {
    expect(bridgedJobMarker(jobFacts('a'), false)).toBe('Never delivered');
    // A cancelled job that settled no item, closed with no delivery, carries it too.
    expect(bridgedJobMarker(jobFacts('b', { status: 'cancelled' }), false)).toBe('Never delivered');
    expect(bridgedJobMarker(jobFacts('c', { deliveredAt: before(60) }), false)).toBeNull();
    // Still open: waiting to be collected, not lost.
    expect(bridgedJobMarker(jobFacts('d', { claimOpen: true }), false)).toBeNull();
    expect(bridgedJobMarker(jobFacts('e', { status: 'in_progress' }), false)).toBeNull();
    expect(bridgedJobMarker(jobFacts('f', { origin: 'api' }), false)).toBeNull();
  });

  it('says a superseded attempt was superseded, never that it was not delivered', () => {
    expect(bridgedJobMarker(jobFacts('a'), true)).toBe('Superseded by the next entry');
    expect(bridgedJobMarker(jobFacts('b', { origin: 'api' }), true)).toBeNull();
  });

  it('finds the superseded attempts of a page by their turn and attempt number', () => {
    const page = [
      jobFacts('t1-a3', { turnId: 't1', attempt: 3 }),
      jobFacts('t2-a1', { turnId: 't2', attempt: 1 }),
      jobFacts('t1-a2', { turnId: 't1', attempt: 2 }),
      jobFacts('t1-a1', { turnId: 't1', attempt: 1 }),
      jobFacts('before-the-walk'),
      jobFacts('api', { origin: 'api' }),
    ];
    expect([...supersededJobIds(page)].sort()).toEqual(['t1-a1', 't1-a2']);
    expect(supersededJobIds([]).size).toBe(0);
  });
});

describe('the failed-submission line', () => {
  type Line = Parameters<typeof failedSubmissionLine>[0];
  const lost = (over: Partial<Line> = {}): Line => ({
    origin: 'bridge',
    errorKind: 'submit_lost',
    settledCostMicros: 0,
    costEstimated: false,
    ...over,
  });

  it('keeps the fixed line for a `/v1/batches` job, whatever else its view says', () => {
    for (const errorKind of ['submit_lost', 'submit_unresolved']) {
      expect(failedSubmissionLine(lost({ origin: 'api', errorKind }))).toBe(
        'submission lost — nothing charged',
      );
    }
    expect(failedSubmissionLine(lost({ origin: 'api', settledCostMicros: null }))).toBe(
      'submission lost — nothing charged',
    );
  });

  it('follows a bridged job’s charge, and says nothing of an unknown one', () => {
    expect(failedSubmissionLine(lost())).toBe('Submission lost. Nothing charged.');
    for (const errorKind of ['submit_lost', 'submit_unresolved']) {
      expect(
        failedSubmissionLine(lost({ errorKind, settledCostMicros: 3_100, costEstimated: true })),
      ).toBe(
        'Submission could not be confirmed. The provider may have run it, so an estimate is charged.',
      );
    }
    const unknown = failedSubmissionLine(lost({ settledCostMicros: null }));
    expect(unknown).toBe('Submission lost.');
    const unresolved = failedSubmissionLine(
      lost({ errorKind: 'submit_unresolved', settledCostMicros: null }),
    );
    expect(unresolved).toBe('Submission could not be confirmed.');
    for (const line of [unknown, unresolved]) expect(line).not.toMatch(/charg/i);
    // An amount that is not an estimate is neither nothing nor an estimate.
    expect(failedSubmissionLine(lost({ settledCostMicros: 50 }))).toBe('Submission lost.');
  });

  it('says nothing for any other failure, or none', () => {
    for (const errorKind of [null, 'expired', 'provider_missing', 'bridge_deadline']) {
      expect(failedSubmissionLine(lost({ errorKind }))).toBeNull();
    }
  });
});

describe('when the bridge surfaces show', () => {
  const loaded = <T>(data: T) => ({ data, error: null });
  const quietHeld = loaded(NOTHING_HELD);
  const quietSummary = loaded(summary([]));

  it('hides them on the API filter, whatever the reads say', () => {
    expect(bridgeSurfacesState('api', loaded(held()), loaded(summary([waitEntry()])))).toBe(
      'hidden',
    );
    expect(bridgeSurfacesState('api', quietHeld, quietSummary)).toBe('hidden');
  });

  it('collapses only when both reads report no bridge activity', () => {
    for (const filter of ['all', 'bridge'] as const) {
      expect(bridgeSurfacesState(filter, quietHeld, quietSummary)).toBe('collapsed');
    }
    expect(insights.BRIDGE_NO_ACTIVITY).toBe('No bridged requests in this range.');
  });

  it('shows them for any held job or any job in the range', () => {
    for (const over of [{ running: 1 }, { awaiting: 1 }, { betweenEntries: 1 }]) {
      expect(
        bridgeSurfacesState('all', loaded({ ...NOTHING_HELD, ...over }), quietSummary),
        JSON.stringify(over),
      ).toBe('show');
    }
    // A range holding only a job that never completed still has activity.
    expect(
      bridgeSurfacesState(
        'bridge',
        quietHeld,
        loaded(summary([waitEntry({ completed: 0, open: 0, failed: 1 })])),
      ),
    ).toBe('show');
  });

  it('never collapses a failed or a still-loading read', () => {
    const failed = <T>(data: T) => ({ data, error: 'read failed' });
    const waiting = { data: null, error: null };
    expect(bridgeSurfacesState('all', failed(NOTHING_HELD), quietSummary)).toBe('show');
    expect(bridgeSurfacesState('all', quietHeld, failed(summary([])))).toBe('show');
    expect(bridgeSurfacesState('all', failed(null), quietSummary)).toBe('show');
    expect(bridgeSurfacesState('all', waiting, quietSummary)).toBe('show');
    expect(bridgeSurfacesState('all', quietHeld, waiting)).toBe('show');
  });
});

describe('the wording blames no one and compares nothing', () => {
  const FORBIDDEN = /saved|savings|cheaper|discount|difference|mistake|claim|[~≈↑↓]|%/i;
  const COUNTS = [0, 1, 7];

  /** Every string the module can produce: its constants, and its view models over zero, one,
   * many, null and truncated inputs. */
  function everyString(): string[] {
    const out = [
      ...strings(Object.values(insights).filter((v) => typeof v !== 'function')),
      ...(['24h', '7d', '30d'] as const).map(insights.waitCaption),
      insights.readAtText(NOW),
      insights.staleText(NOW),
      ESTIMATED_CHARGE_LABEL,
      SYNC_ESTIMATE_CAPTION,
    ];
    const push = (view: unknown): void => {
      out.push(...strings(view));
    };
    for (const n of COUNTS) {
      for (const m of COUNTS) {
        push(
          heldBandView(
            held({
              running: n,
              awaiting: m,
              betweenEntries: n,
              unboundedRunning: Math.min(n, m),
              oldestRunningAt: n === 0 ? null : before(OLDEST),
              entries: Array.from({ length: n }, (_, i) =>
                heldEntry({
                  modelId: `model-${String(i)}`,
                  awaiting: m,
                  betweenEntries: m,
                  ...(m === 0
                    ? { tier: null, modelLabel: null, providerLabel: null, oldestRunningAt: null }
                    : {}),
                }),
              ),
              truncated: m > 0,
            }),
            NOW,
          ),
        );
        push(
          waitRowView(
            waitEntry({
              completed: n * 5,
              open: m,
              failed: n,
              expired: m,
              deadlineCut: m,
              ...(n === 0 ? { p50S: null, p90S: null, maxS: null, oldestOpenS: null } : {}),
            }),
            10,
          ),
        );
        push(
          economicsView(
            economics({
              turns: n,
              onEstimatedRates: m,
              notCompared: { noSynchronousRate: m, unknownOrEstimated: n },
            }),
          ),
        );
        push(
          economicsView(
            economics({
              turns: n,
              notCompared: { noSynchronousRate: n, unknownOrEstimated: m },
            }),
          ),
        );
        push(undeliveredView(undelivered({ resultJobs: n, noResultJobs: m })));
      }
    }
    for (const origin of ['api', 'bridge'] as const) {
      for (const errorKind of ['submit_lost', 'submit_unresolved']) {
        for (const settledCostMicros of [null, 0, 3_100]) {
          for (const costEstimated of [true, false]) {
            push(failedSubmissionLine({ origin, errorKind, settledCostMicros, costEstimated }));
          }
        }
      }
      for (const superseded of [true, false]) {
        push(bridgedJobMarker(jobFacts('x', { origin }), superseded));
      }
    }
    return out;
  }

  it('produces no forbidden word, tilde, arrow or percentage in any state', () => {
    const all = everyString();
    // The grid reached the states it exists for.
    for (const reached of [
      'and more',
      'Show all 7',
      'too few turns for percentiles',
      'Never delivered',
      'Superseded by the next entry',
      'Submission lost. Nothing charged.',
    ]) {
      expect(all).toContain(reached);
    }
    expect(all.filter((s) => FORBIDDEN.test(s))).toEqual([]);
  });
});
