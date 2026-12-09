/**
 * The by-model chart's store slice (add-model-stack-chart tasks 4.2 and 4.3; design D5).
 *
 * What these hold is WHEN the read is made and what may commit: only while the Overview is the
 * open page and `by model` is selected; once on selection and never for the pressed option; the
 * newest of overlapping reads wins; a reply for another metric or account is dropped; the card
 * and the chart are read over one window; and a failure cannot outlive its view. The picture is
 * in `modelStack.view.test.tsx`.
 */
import { describe, expect, it } from 'vitest';
import { ApiError, type ModelStackView } from '../data/api';
import {
  DEFAULT_SESSION,
  FakeApiClient,
  modelStackView,
  SIX_MODELS,
  sixModelBreakdown,
} from '../test/fakeClient';
import { createAppStore, type AppStore } from './appState';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

/** Holds each `timeseriesByModel` open individually (the call is still RECORDED when made), so a
 * reply can land after something else did. With `hold` off it answers at once. */
class HeldStackClient extends FakeApiClient {
  hold = true;
  readonly pending: { resolve: (v: ModelStackView) => void; reject: (e: unknown) => void }[] = [];
  override timeseriesByModel(
    ...args: Parameters<FakeApiClient['timeseriesByModel']>
  ): Promise<ModelStackView> {
    const answer = super.timeseriesByModel(...args);
    if (!this.hold) return answer;
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      void answer.then(
        () => undefined,
        () => undefined,
      );
    });
  }
}

const reads = (fake: FakeApiClient): { method: string; args: unknown[] }[] =>
  fake.callLog.filter((c) => c.method === 'timeseriesByModel');

/** The card's model-breakdown reads (the selector's own, not the agent strip's `requests` one). */
const cardReads = (fake: FakeApiClient): { method: string; args: unknown[] }[] =>
  fake.callLog.filter(
    (c) => c.method === 'breakdown' && c.args[0] === 'model' && c.args[3] !== 'requests',
  );

const viewFor = (metric: 'spend' | 'tokens', limit = 3): ModelStackView =>
  modelStackView(
    SIX_MODELS,
    { from: '2026-12-03T10:00:00.000Z', to: '2026-12-10T10:00:00.000Z' },
    'day',
    metric,
    limit,
  );

function mk(client: FakeApiClient = new FakeApiClient({ breakdown: sixModelBreakdown() })): {
  store: AppStore;
  fake: FakeApiClient;
} {
  return { store: createAppStore(client), fake: client };
}

describe('selecting the by-model view', () => {
  it('starts on requests with an empty slice, and reads nothing', async () => {
    const { store, fake } = mk();
    expect(store.state.overviewChartView).toBe('requests');
    expect(store.state.modelStack).toBeNull();
    expect(store.state.modelStackLoadedFor).toBeNull();
    expect(store.state.modelStackSlots).toEqual([]);
    await flush();
    expect(reads(fake)).toHaveLength(0);
  });

  it('makes one read on selection, with the range, the bucket, the shared metric and 3', async () => {
    const { store, fake } = mk();
    store.setOverviewChartView('by-model');
    await flush();
    expect(reads(fake)).toHaveLength(1);
    const [window, bucket, metric, limit] = reads(fake)[0]?.args as [
      { from: string; to: string },
      string,
      string,
      number,
    ];
    expect(store.state.range).toBe('24h');
    expect(Date.parse(window.to) - Date.parse(window.from)).toBe(86_400_000);
    expect([bucket, metric, limit]).toEqual(['hour', 'spend', 3]);
    // The figures and what they were read for commit together, with the colour slots.
    expect(store.state.modelStack?.series.map((s) => s.key)).toEqual([
      'opus-4',
      'sonnet-4',
      'gemini-pro',
    ]);
    expect(store.state.modelStackLoadedFor).toEqual({ range: '24h', metric: 'spend', ...window });
    expect(store.state.modelStackSlots).toEqual([
      { key: 'opus-4', slot: 1 },
      { key: 'sonnet-4', slot: 2 },
      { key: 'gemini-pro', slot: 3 },
    ]);
    expect(store.state.modelStackLoading).toBe(false);
    expect(store.state.modelStackError).toBeNull();
  });

  it('reads nothing when the pressed option is pressed again', async () => {
    const { store, fake } = mk();
    store.setOverviewChartView('requests'); // already pressed
    await flush();
    expect(reads(fake)).toHaveLength(0);
    store.setOverviewChartView('by-model');
    await flush();
    store.setOverviewChartView('by-model'); // already pressed
    await flush();
    expect(reads(fake)).toHaveLength(1);
  });

  it('reads again when by model is selected after requests', async () => {
    const { store, fake } = mk();
    store.setOverviewChartView('by-model');
    await flush();
    store.setOverviewChartView('requests');
    await flush();
    store.setOverviewChartView('by-model');
    await flush();
    expect(reads(fake)).toHaveLength(2);
  });

  it('keeps no chart-view key in localStorage', async () => {
    const { store } = mk();
    localStorage.clear();
    store.setOverviewChartView('by-model');
    await flush();
    expect(Object.keys(localStorage)).toEqual([]);
  });
});

describe('overlapping reads', () => {
  it('the newer of two overlapping reads wins, whichever settles last', async () => {
    const fake = new HeldStackClient({ breakdown: sixModelBreakdown() });
    const { store } = mk(fake);
    store.setOverviewChartView('by-model'); // read 0
    await flush();
    void store.loadOverview(); // read 1, newer
    await flush();
    expect(fake.pending).toHaveLength(2);
    const older = viewFor('spend', 1);
    const newer = viewFor('spend', 3);
    fake.pending[1]?.resolve(newer);
    fake.pending[0]?.resolve(older);
    await flush();
    expect(store.state.modelStack).toEqual(newer);
    expect(store.state.modelStackLoading).toBe(false);
  });

  it('drops a reply made for the previous metric, whether it lands before or after the new one', async () => {
    for (const order of ['stale-last', 'stale-first'] as const) {
      const fake = new HeldStackClient({ breakdown: sixModelBreakdown() });
      const { store } = mk(fake);
      store.setOverviewChartView('by-model'); // a spend read
      await flush();
      store.setBreakdownMetric('tokens'); // a tokens read, newer
      await flush();
      expect(fake.pending).toHaveLength(2);
      const spend = viewFor('spend');
      const tokens = viewFor('tokens');
      if (order === 'stale-last') {
        fake.pending[1]?.resolve(tokens);
        fake.pending[0]?.resolve(spend);
      } else {
        fake.pending[0]?.resolve(spend);
        fake.pending[1]?.resolve(tokens);
      }
      await flush();
      expect(store.state.modelStack?.metric, order).toBe('tokens');
      expect(store.state.modelStackLoadedFor?.metric, order).toBe('tokens');
      expect(store.state.modelStackLoading, order).toBe(false);
    }
  });

  it('a model that stays drawn keeps its colour slot across a metric flip, a newcomer takes the lowest free slot', async () => {
    const { store } = mk();
    store.setOverviewChartView('by-model');
    await flush();
    // Spend: opus-4 (1), sonnet-4 (2), gemini-pro (3). Tokens: gemini-pro, sonnet-4, gpt-5.
    store.setBreakdownMetric('tokens');
    await flush();
    expect(store.state.modelStackSlots).toEqual([
      { key: 'gemini-pro', slot: 3 },
      { key: 'sonnet-4', slot: 2 },
      // opus-4 left and freed slot 1, which the newcomer takes.
      { key: 'gpt-5', slot: 1 },
    ]);
  });
});

describe('a failed read', () => {
  it('removes the figures it would replace, names the failure, and Retry recovers', async () => {
    const fake = new FakeApiClient({
      breakdown: sixModelBreakdown(),
      analyticsFailure: new ApiError(500, 'Internal', 'boom'),
    });
    const { store } = mk(fake);
    store.setOverviewChartView('by-model');
    await flush();
    expect(store.state.modelStackError).toBe('boom');
    expect(store.state.modelStack).toBeNull();
    expect(store.state.modelStackLoading).toBe(false);

    fake.analyticsFailure = null;
    await store.loadOverview(); // the page's Retry reloads the Overview, this slice with it
    expect(store.state.modelStackError).toBeNull();
    expect(store.state.modelStack?.series).toHaveLength(3);
  });
});

describe('the Overview refresh carries the read, and only while shown', () => {
  it('makes no by-model read in the default view across refreshes', async () => {
    const { store, fake } = mk();
    for (let i = 0; i < 4; i += 1) await store.loadOverview();
    await flush();
    expect(reads(fake)).toHaveLength(0);
    expect(fake.countOf('timeseries')).toBe(4);
  });

  it('makes exactly one read per refresh while by model is shown, and keeps the timeseries read', async () => {
    const { store, fake } = mk();
    store.setOverviewChartView('by-model');
    await flush();
    const before = reads(fake).length;
    const series = fake.countOf('timeseries');
    await store.loadOverview();
    await store.loadOverview();
    expect(reads(fake).length - before).toBe(2);
    // The requests timeseries stays in the fan-out (constant polling cost, no branch).
    expect(fake.countOf('timeseries') - series).toBe(2);
  });

  it('re-reads for a new range and for a new metric', async () => {
    const { store, fake } = mk();
    store.setOverviewChartView('by-model');
    await flush();

    store.setRange('7d');
    await store.loadOverview(); // what the Overview's range effect does
    expect(reads(fake).at(-1)?.args[1]).toBe('day');
    expect(store.state.modelStackLoadedFor?.range).toBe('7d');

    const n = reads(fake).length;
    store.setBreakdownMetric('tokens');
    await flush();
    expect(reads(fake)).toHaveLength(n + 1);
    expect(reads(fake).at(-1)?.args.slice(1)).toEqual(['day', 'tokens', 3]);
    expect(store.state.modelStackLoadedFor).toMatchObject({ range: '7d', metric: 'tokens' });
  });

  it('reads the card and the chart over one window, on the refresh and on the flip', async () => {
    const { store, fake } = mk();
    store.setOverviewChartView('by-model');
    await flush();

    await store.loadOverview();
    expect(reads(fake).at(-1)?.args[0]).toEqual(cardReads(fake).at(-1)?.args[1]);

    store.setBreakdownMetric('tokens');
    await flush();
    const chartWindow = reads(fake).at(-1)?.args[0];
    const flipCards = fake.callLog.filter(
      (c) => c.method === 'breakdown' && c.args[3] === 'tokens',
    );
    expect(flipCards.length).toBe(3); // model, provider, agent
    for (const c of flipCards) expect(c.args[1]).toEqual(chartWindow);
  });

  it('a metric flip made on Costs reads nothing and adds no failure; returning reads once', async () => {
    const { store, fake } = mk();
    store.setOverviewChartView('by-model');
    await flush();
    const n = reads(fake).length;
    store.go('costs');
    fake.analyticsFailure = new ApiError(500, 'Internal', 'boom');
    store.setBreakdownMetric('tokens');
    await flush();
    expect(reads(fake)).toHaveLength(n);
    expect(store.state.modelStackError).toBeNull();
    expect(store.state.modelStackLoading).toBe(false);

    fake.analyticsFailure = null;
    store.go('overview');
    await store.loadOverview(); // the Overview's mount load
    expect(reads(fake)).toHaveLength(n + 1);
    expect(reads(fake).at(-1)?.args[2]).toBe('tokens');
  });

  it('a refresh that lands while the page is Costs reads nothing', async () => {
    const { store, fake } = mk();
    store.setOverviewChartView('by-model');
    await flush();
    const n = reads(fake).length;
    store.go('costs');
    await store.loadOverview();
    expect(reads(fake)).toHaveLength(n);
  });
});

describe('leaving the by-model view', () => {
  it('stops later reads and clears a standing failure and the loading flag', async () => {
    const fake = new FakeApiClient({
      breakdown: sixModelBreakdown(),
      analyticsFailure: new ApiError(500, 'Internal', 'boom'),
    });
    const { store } = mk(fake);
    store.setOverviewChartView('by-model');
    await flush();
    expect(store.state.modelStackError).toBe('boom');

    store.setOverviewChartView('requests');
    expect(store.state.modelStackError).toBeNull();
    expect(store.state.modelStackLoading).toBe(false);
    const n = reads(fake).length;
    fake.analyticsFailure = null;
    await store.loadOverview();
    await store.loadOverview();
    expect(reads(fake)).toHaveLength(n);
    expect(store.state.modelStackError).toBeNull();
  });

  it('a read in flight when the view is left is discarded, not committed', async () => {
    const fake = new HeldStackClient({ breakdown: sixModelBreakdown() });
    const { store } = mk(fake);
    store.setOverviewChartView('by-model');
    await flush();
    expect(store.state.modelStackLoading).toBe(true);
    store.setOverviewChartView('requests');
    expect(store.state.modelStackLoading).toBe(false);
    fake.pending[0]?.resolve(viewFor('spend'));
    await flush();
    expect(store.state.modelStack).toBeNull();
    expect(store.state.modelStackLoadedFor).toBeNull();
    expect(store.state.modelStackLoading).toBe(false);
  });

  it('withdraws the figures it drew, so a later selection cannot show them as current', async () => {
    const { store } = mk();
    store.setOverviewChartView('by-model');
    await flush();
    expect(store.state.modelStack).not.toBeNull();
    expect(store.state.modelStackLoadedFor).not.toBeNull();

    store.setOverviewChartView('requests');
    // Neither the figures nor the stamp that says what they were read for outlive the view: the
    // read made when by model is selected again is a first load, not a refresh of these.
    expect(store.state.modelStack).toBeNull();
    expect(store.state.modelStackLoadedFor).toBeNull();
  });
});

describe('leaving the Overview while by model is selected', () => {
  it('withdraws the figures, so coming back is a first load and not the old window', async () => {
    const { store } = mk();
    store.setOverviewChartView('by-model');
    await flush();
    expect(store.state.modelStackLoadedFor).not.toBeNull();

    store.go('costs');
    expect(store.state.modelStack).toBeNull();
    expect(store.state.modelStackLoadedFor).toBeNull();
    // The view selection is a display preference and stays.
    expect(store.state.overviewChartView).toBe('by-model');
  });

  it('discards a read in flight when the page is left, so it cannot commit while away', async () => {
    const fake = new HeldStackClient({ breakdown: sixModelBreakdown() });
    const { store } = mk(fake);
    store.setOverviewChartView('by-model');
    await flush();
    expect(store.state.modelStackLoading).toBe(true);

    store.go('costs');
    expect(store.state.modelStackLoading).toBe(false);
    fake.pending[0]?.resolve(viewFor('spend'));
    await flush();
    expect(store.state.modelStack).toBeNull();
    expect(store.state.modelStackLoadedFor).toBeNull();
  });

  it('keeps the colour slots, a session memory that is not figures', async () => {
    const { store } = mk();
    store.setOverviewChartView('by-model');
    await flush();
    const slots = store.state.modelStackSlots;
    expect(slots.length).toBeGreaterThan(0);
    store.go('costs');
    store.setOverviewChartView('requests');
    expect(store.state.modelStackSlots).toEqual(slots);
  });
});

describe('the by-model figures are identity-scoped', () => {
  async function switchAccount(store: AppStore, fake: FakeApiClient): Promise<void> {
    fake.session = { ...DEFAULT_SESSION, userId: 'user-B', email: 'b@x.test' };
    await store.bootstrap();
    await flush();
  }

  it('clears the figures, the stamp and the colour slots at an account change, keeping the view', async () => {
    const fake = new FakeApiClient({ breakdown: sixModelBreakdown() });
    const store = createAppStore(fake);
    await store.bootstrap();
    store.setOverviewChartView('by-model');
    await flush();
    expect(store.state.modelStack).not.toBeNull();
    expect(store.state.modelStackSlots.length).toBe(3);

    await switchAccount(store, fake);
    expect(store.state.modelStack).toBeNull();
    expect(store.state.modelStackLoadedFor).toBeNull();
    expect(store.state.modelStackSlots).toEqual([]);
    expect(store.state.modelStackLoading).toBe(false);
    expect(store.state.modelStackError).toBeNull();
    expect(store.state.overviewChartView).toBe('by-model');
  });

  it('discards a read begun as the previous account when its reply lands, and does not latch loading', async () => {
    const fake = new HeldStackClient({ breakdown: sixModelBreakdown() });
    const store = createAppStore(fake);
    await store.bootstrap();
    store.setOverviewChartView('by-model');
    await flush();
    expect(fake.pending).toHaveLength(1);
    expect(store.state.modelStackLoading).toBe(true);

    fake.hold = false;
    await switchAccount(store, fake);
    expect(store.state.modelStackLoading).toBe(false);

    fake.pending[0]?.resolve(viewFor('spend')); // A's figures land only now
    await flush();
    expect(store.state.modelStack).toBeNull();
    expect(store.state.modelStackLoadedFor).toBeNull();
    expect(store.state.modelStackSlots).toEqual([]);
    expect(store.state.modelStackLoading).toBe(false);
  });

  it("the next account's models take slots from the first", async () => {
    const fake = new FakeApiClient({ breakdown: sixModelBreakdown() });
    const store = createAppStore(fake);
    await store.bootstrap();
    store.setOverviewChartView('by-model');
    await flush();
    store.setBreakdownMetric('tokens'); // gemini-pro now holds slot 3, as it did before
    await flush();
    expect(store.state.modelStackSlots[0]).toEqual({ key: 'gemini-pro', slot: 3 });

    await switchAccount(store, fake);
    await store.loadOverview(); // the new account's Overview mount, view kept
    expect(store.state.modelStackSlots.map((m) => m.slot)).toEqual([1, 2, 3]);
  });
});
