/** The Auto routing tab's designed states (redesign-auto-routing-pipeline, task 6.3).
 *
 * The rule under test is the same in every state: configuration never waits on the
 * aggregation, and no measured figure is fabricated, stale-as-current, or `NaN`. The
 * hazard is the store's own behaviour — it KEEPS the last data on a failed load — so
 * the failure cases assert absence against a store that still holds real figures.
 * (The arithmetic lives in `data/pipeline.test.ts`; this asserts what renders.)
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import {
  ApiError,
  type AutoPerformance,
  type ModelDto,
  type RuleDto,
  type TierDto,
  type TierEntryDto,
} from './data/api';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { DEFAULT_AUTO_PERF, FakeApiClient } from './test/fakeClient';
import {
  cellText,
  expandStage,
  openAutoTab,
  openAutoView,
  targetPicker,
  targetsCell,
  targetsRow,
} from './test/routingTabs';
import { labelText } from './test/labelText';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

interface Harness {
  host: HTMLElement;
  store: AppStore;
  fake: FakeApiClient;
  dispose: () => void;
}

/** A controllable aggregation response: each call parks until settled. */
interface Pending {
  resolve: (d: AutoPerformance) => void;
  reject: (e: unknown) => void;
}

async function mount(fake: FakeApiClient): Promise<Harness> {
  const store = createAppStore(fake);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const dispose = render(
    () => (
      <AppProvider store={store}>
        <App live={false} />
      </AppProvider>
    ),
    host,
  );
  await flush();
  [...host.querySelectorAll<HTMLElement>('.nav-item span')]
    .find((e) => e.textContent?.trim() === 'Routing')
    ?.click();
  await flush();
  return {
    host,
    store,
    fake,
    dispose: () => {
      dispose();
      host.remove();
    },
  };
}

/** Park every aggregation call until the test settles it. */
function deferAggregation(fake: FakeApiClient): Pending[] {
  const queue: Pending[] = [];
  fake.autoPerformance = () =>
    new Promise<AutoPerformance>((resolve, reject) => {
      queue.push({ resolve, reject });
    });
  return queue;
}

const q = (root: ParentNode, id: string): HTMLElement | null =>
  root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const figureKinds = (h: Harness): string[] =>
  [...h.host.querySelectorAll<HTMLElement>('[data-testid="stage-figure"]')].map(
    (e) => e.dataset['kind'] ?? '',
  );
const squash = (t: string | null | undefined): string => (t ?? '').replace(/\s+/g, ' ').trim();
const targets = (h: Harness): HTMLElement => {
  openAutoView(h.host, 'Targets');
  const el = h.host.querySelector<HTMLElement>('#auto-targets');
  if (!el) throw new Error('the Targets area is not rendered');
  return el;
};
/** The matrix holds no range-scoped figure in ANY state (split-auto-routing-readout-setup
 * D9): no Detected column, no unroutable note, no routed count, and so no placeholder for
 * one — the counts are the Pipeline's. Asserted against a store that may hold real data. */
const expectMatrixFigureFree = (h: Harness): void => {
  const m = targets(h);
  expect(m.querySelector('[data-testid="targets-detected"]')).toBeNull();
  expect(m.querySelector('[data-testid="wt-routed"]')).toBeNull();
  expect(m.querySelector('[data-testid="cell-unroutable"]')).toBeNull();
  expect(m.querySelectorAll('.fig-skel')).toHaveLength(0);
  expect(m.textContent).not.toContain('unroutable in the selected');
  expect(m.textContent).not.toContain('Detected');
  openAutoView(h.host, 'Pipeline');
};
/** A Pipeline notice, read the way `notices.view.test.tsx` reads the page notices: its tone,
 * role, status-word title (in the Section role), body and actions. */
const anatomy = (n: HTMLElement) => ({
  tone: [...n.classList].find((c) => c.startsWith('notice--'))?.slice('notice--'.length) ?? '',
  role: n.getAttribute('role'),
  title: n.querySelector('.notice-title')?.textContent ?? '',
  titleRole: n.querySelector('.notice-title')?.classList.contains('t-section') ?? false,
  body: squash(n.querySelector('.notice-body')?.textContent),
  actions: [...n.querySelectorAll('button')].map((b) => labelText(b)),
});
/** No stage draws a lone dash for a state the panel's notice names, and none carries the
 * retired `unavailable` figure kind (adopt-figure-states D5). */
const expectNoDashFigure = (h: Harness): void => {
  for (const fig of h.host.querySelectorAll<HTMLElement>('[data-testid="stage-figure"]')) {
    expect(fig.dataset['kind']).not.toBe('unavailable');
    for (const el of fig.querySelectorAll('*'))
      expect(el.textContent?.trim(), 'a stage figure renders a lone dash').not.toBe('—');
  }
  expect(h.host.querySelector('[data-testid="stage-figure"][data-kind="unavailable"]')).toBeNull();
};
/** A configuration write must still go through in this state. */
const flipCascade = async (h: Harness): Promise<void> => {
  openAutoView(h.host, 'Layers');
  h.host.querySelector<HTMLButtonElement>('[aria-label="Toggle L3 · Cascade"]')!.click();
  await flush();
  openAutoView(h.host, 'Pipeline');
};

describe('loading: placeholders while the range has no data, configuration operable', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  it('shows a neutral placeholder for every figure, then the figures once they land', async () => {
    const fake = new FakeApiClient();
    const pending = deferAggregation(fake);
    h = await mount(fake);
    await openAutoTab(h.host);

    expect(pending).toHaveLength(1);
    expect(figureKinds(h)).toEqual(Array<string>(6).fill('placeholder'));
    // Each stage count's placeholder names its slot, "Requests, <range>"
    // (adopt-figure-states 3.1, D5): `Loading requests`, never the bare word.
    for (const fig of h.host.querySelectorAll<HTMLElement>('[data-testid="stage-figure"]')) {
      const hidden = [...fig.querySelectorAll('.ar-figcount .sr-only')].map((e) => e.textContent);
      expect(hidden).toEqual(['Loading requests']);
      expect(fig.querySelector('.ar-figcount [aria-hidden="true"].fig-skel')).not.toBeNull();
    }
    // The Cascade row's savings line waits as a placeholder — never a figure.
    expect(q(h.host, 'auto-savings')).toBeNull();
    expect(q(h.host, 'savings-loading')).not.toBeNull();
    // No range-wide notice while loading: every row shows its own placeholder.
    for (const id of ['auto-load-error', 'auto-zero', 'auto-unavailable'])
      expect(q(h.host, id)).toBeNull();
    // The unroutable alert may not appear, so it reserves no space: absent, no placeholder.
    expect(q(h.host, 'band-alert')).toBeNull();
    expect(h.host.querySelector('[data-stage="band"] .ar-later')).toBeNull();
    // A detail's figures wait too — once, as a placeholder…
    const classify = await expandStage(h.host, 'Classify');
    expect(q(classify, 'detail-loading')).not.toBeNull();
    expect(q(classify, 'ap-band-verdicts')).toBeNull();
    // …naming its stage (adopt-figure-states 3.1): `Loading Classify figures`, said once.
    expect(
      [...classify.querySelectorAll('.sr-only')]
        .map((e) => e.textContent)
        .filter((t) => t?.startsWith('Loading')),
    ).toEqual(['Loading Classify figures']);
    // No placeholder anywhere on the Auto routing tab is named by the bare word.
    const pipe = q(h.host, 'auto-pipeline');
    openAutoView(h.host, 'Layers');
    const tab = [pipe, q(h.host, 'auto-setup')];
    expect(tab).not.toContain(null);
    const bare = tab.flatMap((el) =>
      [...el!.querySelectorAll('.sr-only')].filter((e) => e.textContent?.trim() === 'Loading'),
    );
    expect(bare).toHaveLength(0);
    expect(tab[0]!.querySelectorAll('.sr-only').length).toBeGreaterThan(0);
    // …while the configuration is already there: its tuning entry, in Setup.
    expect(q(h.host, 'tuning-entry')?.dataset['tuning']).toBe('calibration');
    // The targets never wait, and carry no figure that could.
    expect(targetPicker(h.host, 'Strong target for any request').disabled).toBe(false);
    expectMatrixFigureFree(h);
    // Status-now phrases render from routing state alone.
    expect(
      cellText(h.host.querySelector('[data-stage="band"] [data-testid="stage-status-now"]')),
    ).toBe('Strong to not set · Cheap to not set For requests no claim took');
    // The row bars and Classify's verdicts wait as placeholders too — never a zero.
    expect(h.host.querySelectorAll('[data-testid="stage-bar"]')).toHaveLength(0);
    expect(h.host.querySelectorAll('.ar-figbar .fig-skel')).toHaveLength(5);
    expect(
      h.host.querySelector('[data-stage="classify"] [data-testid="stage-verdicts"]'),
    ).toBeNull();
    expect(h.host.querySelector('[data-stage="classify"] .ar-figline .fig-skel')).not.toBeNull();
    await flipCascade(h);
    expect(fake.calls).toContain('setAutoLayers');

    pending[0]!.resolve(DEFAULT_AUTO_PERF);
    await flush();
    expect(q(h.host, 'savings-loading')).toBeNull();
    expect(figureKinds(h)).toEqual(Array<string>(6).fill('count'));
    expect(cellText(q(h.host, 'stage-figure'))).toMatch(/^40 evaluated/);
    expect(h.host.querySelectorAll('[data-testid="stage-bar"]')).toHaveLength(5);
    expect(q(await expandStage(h.host, 'Classify'), 'ap-band-verdicts')).not.toBeNull();
    // Loaded, the matrix still shows no count — the unroutable one is the Pipeline's.
    expectMatrixFigureFree(h);
    expect(q(h.host, 'band-alert')?.textContent).toContain(
      '1 confident high verdict had no usable Strong target',
    );
  });

  it('a same-range refetch keeps the figures it replaces; a range change shows placeholders', async () => {
    const fake = new FakeApiClient();
    const pending = deferAggregation(fake);
    h = await mount(fake);
    await openAutoTab(h.host);
    pending[0]!.resolve(DEFAULT_AUTO_PERF);
    await flush();
    expect(cellText(q(h.host, 'stage-figure'))).toMatch(/^40 evaluated/);

    // Same range, still in flight: the prior figures stay until the new ones commit.
    void h.store.loadAutoPerf();
    await flush();
    expect(pending).toHaveLength(2);
    expect(cellText(q(h.host, 'stage-figure'))).toMatch(/^40 evaluated/);
    pending[1]!.resolve({ ...DEFAULT_AUTO_PERF, evaluated: 41 });
    await flush();
    expect(cellText(q(h.host, 'stage-figure'))).toMatch(/^41 evaluated/);

    // A new range never shows the old range's figures under its label.
    [...h.host.querySelectorAll<HTMLButtonElement>('[data-testid="auto-range"] button')]
      .find((b) => b.textContent?.trim() === '30d')!
      .click();
    await flush();
    expect(h.store.state.autoPerf.range).toBe('30d');
    expect(figureKinds(h)).toEqual(Array<string>(6).fill('placeholder'));
    expect(q(h.host, 'savings-loading')).not.toBeNull();
  });
});

describe('failure: a notice and a Retry, and no figure from an earlier load', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  it('withholds every figure the store still holds, keeps configuration operable, and retries', async () => {
    const fake = new FakeApiClient();
    h = await mount(fake);
    await openAutoTab(h.host);
    expect(cellText(q(h.host, 'stage-figure'))).toMatch(/^40 evaluated/);

    // A later refetch fails. The store keeps the earlier data — the trap.
    fake.analyticsFailure = new ApiError(504, 'Gateway Timeout', 'the analytics query timed out');
    await h.store.loadAutoPerf();
    await flush();
    expect(h.store.state.autoPerf.data?.evaluated).toBe(40);
    expect(h.store.state.autoPerf.error).not.toBeNull();

    const notice = q(h.host, 'auto-load-error')!;
    // The shared notice anatomy (adopt-design-tokens-v2 D15; dashboard-core "Notices share one
    // anatomy and four tones"): a load failure is the Info tone, a polite status region, with
    // the `Couldn’t load` title over its worded body (adopt-figure-states D5, U+2019 in both)
    // and one ghost Retry. The raw error stays out of the notice.
    expect(notice.classList.contains('notice'), 'the shared notice').toBe(true);
    expect(anatomy(notice)).toEqual({
      tone: 'info',
      role: 'status',
      title: 'Couldn’t load',
      titleRole: true,
      body: 'The Pipeline’s figures couldn’t be loaded. Routing is unaffected.',
      actions: ['Retry'],
    });
    expect(notice.querySelector('button')?.classList.contains('btn-ghost')).toBe(true);
    expect(notice.textContent).not.toContain('the analytics query timed out');
    expect(notice.textContent).not.toContain('requests keep flowing');
    // Nothing from the earlier load is presented as current — anywhere on the tab. Stages carry
    // no figure slot at all: no count, no share, no lone dash, no hidden `unavailable`.
    expect(figureKinds(h)).toEqual([]);
    expectNoDashFigure(h);
    expect(q(h.host, 'auto-pipeline')!.textContent).not.toMatch(/\bunavailable\b/);
    expect(h.host.querySelectorAll('[data-testid="stage-bar"]')).toHaveLength(0);
    expect(q(h.host, 'auto-savings')).toBeNull();
    expect(h.host.textContent).not.toContain('$1.62');
    for (const stage of ['Classify', 'Workload claim', 'Default'] as const) {
      const detail = await expandStage(h.host, stage);
      expect(q(detail, 'detail-failed'), `${stage} says its figures failed`).not.toBeNull();
    }
    for (const id of ['ap-band-verdicts', 'calibration-evidence', 'workload-mix', 'ap-default']) {
      expect(q(h.host, id), `${id} rendered a stale figure`).toBeNull();
    }
    // No matrix figure either — and no placeholder pretending one is on its way.
    expectMatrixFigureFree(h);
    // The alert is a figure too: absent, never stale.
    expect(q(h.host, 'band-alert')).toBeNull();
    // Configuration is available independently of aggregation.
    openAutoView(h.host, 'Layers');
    expect(q(h.host, 'tuning-entry')?.dataset['tuning']).toBe('calibration');
    await flipCascade(h);
    expect(fake.calls).toContain('setAutoLayers');

    // Retry refetches for the selected range, and the figures return.
    const fetches = fake.calls.filter((c) => c === 'autoPerformance').length;
    fake.analyticsFailure = null;
    const retry = [
      ...q(h.host, 'auto-load-error')!.querySelectorAll<HTMLButtonElement>('button'),
    ].find((b) => b.textContent?.trim() === 'Retry')!;
    retry.focus();
    retry.click();
    await flush();
    expect(fake.calls.filter((c) => c === 'autoPerformance').length).toBe(fetches + 1);
    expect(q(h.host, 'auto-load-error')).toBeNull();
    // The pressed button unmounted with the notice; focus lands on the Pipeline panel it
    // belonged to, never on <body> (where the next Tab would restart the page).
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(q(h.host, 'auto-pipeline'));
    expect(figureKinds(h)).toEqual(Array<string>(6).fill('count'));
    expect(h.host.querySelectorAll('[data-testid="stage-bar"]')).toHaveLength(5);
    expect(q(await expandStage(h.host, 'Classify'), 'ap-band-verdicts')).not.toBeNull();
    expectMatrixFigureFree(h);
    expect(q(h.host, 'band-alert')).not.toBeNull();
  });
});

describe('zero: stated, not drawn as zeros', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  const ZERO: AutoPerformance = {
    ...DEFAULT_AUTO_PERF,
    evaluated: 0,
    bands: {
      high: { requests: 0, declared: 0, unroutable: 0 },
      low: { requests: 0, declared: 0, unroutable: 0 },
      ambiguous: { requests: 0 },
    },
    cascade: {
      requests: 0,
      qualityPassed: 0,
      qualityUnknown: 0,
      failedOrCancelled: 0,
      escalated: 0,
    },
    semantic: {
      evaluated: 0,
      routed: { high: 0, low: 0 },
      outcomes: { success: 0, fallback: 0, error: 0, cancelled: 0 },
      source: { bundled: 0, learned: 0 },
    },
    fallthrough: 0,
    exits: { workload: 0, structural: 0, semantic: 0, cascade: 0, default: 0 },
    series: [],
    savings: null,
    signalQuality: [],
    workloadMix: {
      evaluated: 0,
      unclassified: 0,
      since: '2026-07-10T00:00:00.000Z',
      revisions: [],
      classes: [
        {
          class: 'code',
          requests: 0,
          unpricedRequests: 0,
          unpricedAttempts: 0,
          spendUsd: 0.25,
          routed: 0,
        },
      ],
    },
  };

  it('distinguishes an empty range from no telemetry, draws no bar, and reads shares as not applicable', async () => {
    h = await mount(new FakeApiClient({ autoPerf: ZERO }));
    await openAutoTab(h.host);
    // The zero range is the shared Info notice titled `No requests`, with its body kept and no
    // action (adopt-figure-states D5; the DS-1 handoff, item 4).
    const zero = anatomy(q(h.host, 'auto-zero')!);
    expect({ ...zero, body: null }).toEqual({
      tone: 'info',
      role: 'status',
      title: 'No requests',
      titleRole: true,
      body: null,
      actions: [],
    });
    expect(zero.body).toContain(
      '0 auto requests evaluated in the selected 7d range. No evaluated telemetry in this range — telemetry begins',
    );
    expect(
      [...h.host.querySelectorAll<HTMLElement>('[data-testid="stage-figure"]')].map((e) =>
        cellText(e),
      ),
    ).toEqual([
      '0 evaluated verdicts: 0 high · 0 low · 0 ambiguous',
      '0 not applicable routed here',
      // The default fake sets no band target and has L2 unavailable: history captions.
      '0 not applicable routed under earlier targets',
      '0 not applicable routed while on',
      '0 not applicable routed while it could run',
      '0 not applicable routed here',
    ]);
    // A share of nothing is words in Ink 3 (via its class), never `0%` or a dash.
    const shares = [...h.host.querySelectorAll<HTMLElement>('.ar-figshare-word')];
    expect(shares.map((e) => e.textContent)).toEqual(Array<string>(5).fill('not applicable'));
    expectNoDashFigure(h);
    // No bar track renders in a zero range.
    expect(h.host.querySelectorAll('[data-testid="stage-bar"]')).toHaveLength(0);
    // A null savings aggregation renders no savings content — never a fabricated $0.
    expect(q(h.host, 'auto-savings')).toBeNull();
    // The matrix carries no count at zero either; the Workload claim detail does.
    expectMatrixFigureFree(h);
    // Nothing fell through, so there is no alert to raise.
    expect(q(h.host, 'band-alert')).toBeNull();
    expect(h.host.textContent).not.toContain('NaN');
    // The Workload claim stage still renders attempt-only classes, with their zero
    // share and their spend.
    const claim = await expandStage(h.host, 'Workload claim');
    expect(q(claim, 'workload-mix-attempt-only')).not.toBeNull();
    const row = q(claim, 'workload-row')!;
    expect(row.textContent).toContain('0%');
    expect(row.textContent).toContain('$0.25');
    // Classify says why it has no verdicts rather than drawing zero shares.
    const classify = await expandStage(h.host, 'Classify');
    expect(q(classify, 'ap-band-verdicts')?.textContent).toContain(
      'No evaluated telemetry in this range',
    );
    // Default states its zero too, rather than drawing three bare zeros.
    const fallback = await expandStage(h.host, 'Default');
    expect(q(fallback, 'ap-default')?.textContent).toContain(
      'No evaluated telemetry in this range',
    );
    expect(q(fallback, 'default-fallthrough')).toBeNull();
    expect(h.host.textContent).not.toContain('NaN');
    h.dispose();

    h = await mount(new FakeApiClient({ autoPerf: { ...ZERO, telemetrySince: null } }));
    await openAutoTab(h.host);
    expect(q(h.host, 'auto-zero')?.textContent).toContain('No auto telemetry yet');
  });

  it('a loaded range where nothing fell to default still shows its zeros', async () => {
    const clean: AutoPerformance = {
      ...DEFAULT_AUTO_PERF,
      bands: {
        ...DEFAULT_AUTO_PERF.bands,
        high: { ...DEFAULT_AUTO_PERF.bands.high, unroutable: 0 },
        low: { ...DEFAULT_AUTO_PERF.bands.low, unroutable: 0 },
      },
      fallthrough: 0,
      exits: {
        workload: 0,
        structural: 25,
        semantic: 5,
        cascade: 10,
        default: 0,
      },
    };
    h = await mount(new FakeApiClient({ autoPerf: clean }));
    await openAutoTab(h.host);
    const fallback = await expandStage(h.host, 'Default');
    // A 0 is a figure, not an absence: it must not vanish on a falsy check.
    const text = squash(q(fallback, 'ap-default')?.textContent);
    expect(text).toContain('confident high, no usable Strong target 0');
    expect(text).toContain('ambiguous, no later stage took it 0');
    expect(
      cellText(h.host.querySelector('[data-stage="default"] [data-testid="stage-figure"]')),
    ).toMatch(/^0 /);
  });
});

describe('the Cascade row’s savings line follows its honesty rules', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  const savings = (over: Partial<NonNullable<AutoPerformance['savings']>>): AutoPerformance => ({
    ...DEFAULT_AUTO_PERF,
    savings: { ...DEFAULT_AUTO_PERF.savings!, ...over },
  });

  it('a negative net is a caution naming the excess, still scoped to the residual cascade', async () => {
    h = await mount(new FakeApiClient({ autoPerf: savings({ netUsd: -0.5, excessUsd: 0.5 }) }));
    await openAutoTab(h.host);
    const sv = q(h.host, 'auto-savings')!;
    expect(sv.textContent).toContain('cheap routing cost $0.50 MORE than premium would have');
    expect(sv.querySelector('.ar-savings-amount')).toBeNull(); // the caution replaces it
    expect(sv.textContent).toContain('residual cascade');
  });

  it('shows cents from $0.01, four decimals below, and never a non-zero amount as zero', async () => {
    for (const [netUsd, shown] of [
      [1.62, '$1.62'],
      [0.004, '$0.0040'],
      [0.00004, '<$0.0001'],
    ] as const) {
      h = await mount(new FakeApiClient({ autoPerf: savings({ netUsd }) }));
      await openAutoTab(h.host);
      expect(q(h.host, 'auto-savings')!.querySelector('.ar-savings-amount')?.textContent).toBe(
        shown,
      );
      expect(q(h.host, 'auto-savings')!.textContent).not.toContain('$0.00 ');
      // The shared below-precision form has no space between `<` and `$`.
      expect(q(h.host, 'auto-savings')!.textContent).not.toContain('< $');
      h.dispose();
      h = null;
    }
  });

  it('a negative net whose excess is 40 µ$ names it below precision, never as zero', async () => {
    h = await mount(
      new FakeApiClient({ autoPerf: savings({ netUsd: -0.00004, excessUsd: 0.00004 }) }),
    );
    await openAutoTab(h.host);
    const sv = q(h.host, 'auto-savings')!;
    expect(sv.textContent).toContain('cheap routing cost <$0.0001 MORE than premium would have');
    expect(sv.textContent).not.toContain('< $');
    expect(sv.textContent).not.toMatch(/\$0\.0000|\$0\.00 /);
    // The caution is amber, but its estimate marker is not: `· est.` keeps its own Ink 3,
    // outside the amber text (dashboard-core "No estimate SHALL be styled amber").
    expect(sv.textContent?.replace(/\s+/g, ' ')).toContain('review the auto_low tier · est.');
    const amber = [...sv.querySelectorAll<HTMLElement>('span')].filter(
      (e) => e.style.color === 'var(--amber-text)',
    );
    expect(amber).toHaveLength(1);
    expect(amber[0]!.textContent).not.toContain('est.');
    const marker = [...sv.querySelectorAll<HTMLElement>('span')].find(
      (e) => e.children.length === 0 && e.textContent === '· est.',
    );
    expect(marker?.style.color).toBe('var(--text3)');
    expect(marker?.closest('[style*="amber"]')).toBeNull();
  });

  it('a small negative net keeps its sign as a caution, at the same precision', async () => {
    h = await mount(new FakeApiClient({ autoPerf: savings({ netUsd: -0.003, excessUsd: 0.003 }) }));
    await openAutoTab(h.host);
    expect(q(h.host, 'auto-savings')!.textContent).toContain(
      'cheap routing cost $0.0030 MORE than premium would have',
    );
  });

  // stop-pricing-subscriptions 6.5 / D9 (dashboard-analytics "A subscription auto_high target yields no
  // savings figure"): the aggregation answers `savings: null` when the generic auto_high target is
  // a plan model, over a range that still holds quality-passed cascade requests. The Cascade row
  // then renders no estimated-savings content at all, and every other figure is unchanged.
  it('a plan-model auto_high target (savings null) renders no savings content at all, with the cascade figures unchanged', async () => {
    h = await mount(new FakeApiClient({ autoPerf: { ...DEFAULT_AUTO_PERF, savings: null } }));
    await openAutoTab(h.host);
    expect(q(h.host, 'auto-savings')).toBeNull();
    expect(q(h.host, 'savings-loading')).toBeNull();
    const text = h.host.textContent ?? '';
    expect(text).not.toMatch(/Est\. net savings|savings unavailable|MORE than premium/);
    // No figure, no `$0`, no reason line stands in for it, and the cascade row still reads.
    expect(text).not.toMatch(/net savings|excess/i);
    expect(h.host.querySelector('[data-stage="cascade"]')).not.toBeNull();
    expect(
      cellText(h.host.querySelector('[data-stage="cascade"] [data-testid="stage-figure"]')),
    ).toMatch(/^10 /);
  });

  it('an all-uncostable population keeps the coverage and shows no money', async () => {
    h = await mount(
      new FakeApiClient({ autoPerf: savings({ netUsd: null, rows: 0, uncostedRows: 3 }) }),
    );
    await openAutoTab(h.host);
    const sv = q(h.host, 'auto-savings')!;
    expect(sv.textContent).toContain('savings unavailable');
    expect(sv.textContent).toContain('based on 0 of 3 quality-passed requests');
    expect(sv.textContent).not.toMatch(/\$\d/);
  });

  it('an older server with no exits reads the stage counts as unavailable, never zero', async () => {
    const legacy: AutoPerformance = { ...DEFAULT_AUTO_PERF };
    delete legacy.exits;
    h = await mount(new FakeApiClient({ autoPerf: legacy }));
    await openAutoTab(h.host);
    // Classify still counts the range; stages 2–6 carry no figure at all, visible or hidden —
    // the panel's notice names the state, never a lone dash (adopt-figure-states D5).
    expect(figureKinds(h)).toEqual(['count']);
    expectNoDashFigure(h);
    expect(h.host.querySelectorAll('[data-testid="stage-bar"]')).toHaveLength(0);
    // The shared Info notice titled `Unavailable`, its reason as the body, and no Retry:
    // nothing was attempted, so there is nothing to retry.
    expect(anatomy(q(h.host, 'auto-unavailable')!)).toEqual({
      tone: 'info',
      role: 'status',
      title: 'Unavailable',
      titleRole: true,
      body: 'Per-stage counts are unavailable — this server sends no stage breakdown. Classify’s counts and the stage details still read the range.',
      actions: [],
    });
    // It sits above the column header, inside the Pipeline.
    const pipe = q(h.host, 'auto-pipeline')!;
    const notice = q(h.host, 'auto-unavailable')!;
    expect(pipe.contains(notice)).toBe(true);
    expect(
      notice.compareDocumentPosition(pipe.querySelector('.ar-colhead')!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Every other figure still renders.
    expect(q(h.host, 'auto-savings')).not.toBeNull();
  });
});

describe('Setup never waits on figures (split-auto-routing-readout-setup 3.1)', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  const layerSwitches = (root: HTMLElement): HTMLButtonElement[] => [
    ...root.querySelectorAll<HTMLButtonElement>('[data-testid="auto-layers"] [role="switch"]'),
  ];

  it('the three layer switches are operable while the aggregation is loading', async () => {
    const fake = new FakeApiClient();
    deferAggregation(fake);
    h = await mount(fake);
    await openAutoTab(h.host);
    expect(figureKinds(h)).toEqual(Array<string>(6).fill('placeholder'));
    openAutoView(h.host, 'Layers');
    expect(layerSwitches(h.host)).toHaveLength(3);
    expect(q(h.host, 'auto-setup')?.querySelector('.fig-skel')).toBeNull();
    await flipCascade(h);
    expect(fake.calls).toContain('setAutoLayers');
  });

  it('the three layer switches are operable after the aggregation failed', async () => {
    const fake = new FakeApiClient();
    const pending = deferAggregation(fake);
    h = await mount(fake);
    await openAutoTab(h.host);
    pending[0]!.reject(new ApiError(503, 'unavailable', 'boom'));
    await flush();
    expect(q(h.host, 'auto-load-error')).not.toBeNull();
    openAutoView(h.host, 'Layers');
    expect(layerSwitches(h.host)).toHaveLength(3);
    // The available layers stay live (the default fake's L2 is unavailable instance-wide).
    for (const label of ['Toggle L1 · Structural', 'Toggle L3 · Cascade'])
      expect(
        h.host.querySelector(`[aria-label="${label}"]`)?.getAttribute('aria-disabled'),
      ).toBeNull();
    await flipCascade(h);
    expect(fake.calls).toContain('setAutoLayers');
  });
});

/* ── A target tier wholly reserved for batch (clarify-batch-reserved-tier-refusal task 6.3) ──
 *
 * The resolver refuses such a tier to a synchronous request and every smart layer degrades past
 * it, so the Targets matrix must stop presenting it as a healthy target — and must not call it
 * EMPTY either, because the tier visibly holds models. The same fixture carries a genuinely
 * empty tier and a mixed one, so each copy is asserted against its contrast. */
describe('a target tier wholly reserved for batch (task 6.3)', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  const NOW = '2026-07-15T00:00:00.000Z';
  const tier = (key: string): TierDto => ({
    interactiveMode: 'refuse',
    bridgeAttemptDeadlineMs: 10_800_000,
    bridgeTurnTotalMs: 86_400_000,
    bridgeCacheTtl: 'keep',
    id: `t-${key}`,
    key,
    displayName: null,
    description: null,
    createdAt: NOW,
  });
  const model = (id: string): ModelDto => ({
    id,
    providerId: 'p1',
    externalModelId: id,
    displayName: null,
    supportsTools: false,
    supportsVision: false,
    supportsReasoning: false,
    isFree: false,
    inputPricePer1m: 1,
    outputPricePer1m: 2,
    effectivePrice: null,
    listedPrice: null,
    variant: null,
    baseExternalModelId: null,
    batchCapable: true,
    batchEffectivePrice: null,
    lastSyncedAt: null,
    unlistedSince: null,
  });
  const chain = (key: string, modes: ('any' | 'batch')[]): TierEntryDto[] =>
    modes.map((mode, i) => ({
      id: `e-${key}-${String(i)}`,
      tierId: `t-${key}`,
      modelId: `${key}-m${String(i + 1)}`,
      position: i,
      mode,
      model: null,
    }));
  const rule = (over: Partial<RuleDto>): RuleDto => ({
    id: 'r',
    matchType: 'auto_high',
    workloadClass: null,
    headerName: 'x-polyrouter-tier',
    headerValue: null,
    target: 'tier:batchy',
    priority: 0,
    createdAt: NOW,
    ...over,
  });

  /** Every cell kind pointed at a wholly reserved tier, beside the same cells at an empty tier. */
  function fixture(): FakeApiClient {
    const entries = {
      't-default': chain('default', ['any', 'any']),
      't-batchy': chain('batchy', ['batch', 'batch']),
      't-empty': [] as TierEntryDto[],
    };
    return new FakeApiClient({
      tiers: [tier('default'), tier('batchy'), tier('empty')],
      tierEntries: entries,
      models: {
        p1: [...entries['t-default'], ...entries['t-batchy']].map((e) => model(e.modelId)),
      },
      providers: [{ id: 'p1', name: 'OpenRouter' } as never],
      rules: [
        // Any request: Strong → the wholly reserved tier, Cheap → a healthy tier.
        rule({ id: 'g-high', matchType: 'auto_high', target: 'tier:batchy' }),
        rule({ id: 'g-low', matchType: 'auto_low', target: 'tier:default' }),
        // code: a scoped Cheap at the reserved tier, a scoped Strong at the EMPTY tier.
        rule({
          id: 'code-low',
          matchType: 'auto_low',
          workloadClass: 'code',
          target: 'tier:batchy',
        }),
        rule({
          id: 'code-high',
          matchType: 'auto_high',
          workloadClass: 'code',
          target: 'tier:empty',
        }),
        // Claims: vision at the reserved tier, structured at the EMPTY tier.
        rule({
          id: 'vision-claim',
          matchType: 'auto_workload',
          workloadClass: 'vision',
          target: 'tier:batchy',
        }),
        rule({
          id: 'structured-claim',
          matchType: 'auto_workload',
          workloadClass: 'structured',
          target: 'tier:empty',
        }),
      ],
    });
  }

  const warning = (cell: HTMLElement): string =>
    squash(cell.querySelector('[data-testid="cell-batch-only"]')?.textContent);

  it('every cell type reads its own copy, and none calls the tier empty', async () => {
    h = await mount(fixture());
    await openAutoTab(h.host);

    // The generic band cell.
    const generic = targetsCell(h.host, 'any', 'strong');
    expect(generic.dataset['kind']).toBe('batch_only');
    expect(warning(generic)).toBe(
      'Every model in this tier is reserved for batch — the band steers nothing: confident verdicts fall through to default and the cascade cannot plan.',
    );
    // A scoped band cell: unroutable for the class, no fall-back to the Any request target.
    const scoped = targetsCell(h.host, 'code', 'cheap');
    expect(scoped.dataset['kind']).toBe('batch_only');
    expect(warning(scoped)).toBe(
      'Every model in this tier is reserved for batch — the code cheap band is unroutable for the class (no fall-back to the Any request target): its requests fall through to default.',
    );
    // A claim cell: it does not claim, and the class follows the complexity path.
    const claim = targetsCell(h.host, 'vision', 'claim');
    expect(claim.dataset['kind']).toBe('batch_only');
    expect(warning(claim)).toBe(
      'Every model in this tier is reserved for batch — vision requests are not claimed and follow the complexity path (band targets, then L2 and the cascade, then default).',
    );

    for (const cell of [generic, scoped, claim]) {
      // The tier holds models, so it is never described as empty.
      expect(cell.textContent).not.toContain('This tier has no models');
      expect(cell.querySelector('[data-testid="cell-batch-only"]')).not.toBeNull();
    }
  });

  it('shows no primary or fallback line for it: reserved capacity must not read as serving', async () => {
    h = await mount(fixture());
    await openAutoTab(h.host);
    for (const [row, col] of [
      ['any', 'strong'],
      ['code', 'cheap'],
      ['vision', 'claim'],
    ] as const) {
      const value = squash(targetsCell(h.host, row, col).querySelector('.tm-value')?.textContent);
      expect(value, `${row}/${col}`).toBe('tier:batchy');
      expect(value).not.toContain('batchy-m1');
      expect(value).not.toContain('fallback');
    }
    // Contrast: a healthy tier still lists what it would serve with.
    const healthy = squash(
      targetsCell(h.host, 'any', 'cheap').querySelector('.tm-value')?.textContent,
    );
    expect(healthy).toContain('tier:default');
    expect(healthy).toContain('default-m1');
    expect(healthy).toContain('+1 fallback');
    expect(targetsCell(h.host, 'any', 'cheap').dataset['kind']).toBe('set');
  });

  it('an EMPTY tier keeps its own kind and every one of its three copies', async () => {
    // The refactor that shares the consequence text between the two causes must not move the
    // empty tier's wording.
    h = await mount(fixture());
    await openAutoTab(h.host);
    const emptyScoped = targetsCell(h.host, 'code', 'strong');
    expect(emptyScoped.dataset['kind']).toBe('empty');
    expect(squash(emptyScoped.textContent)).toContain(
      'This tier has no models — the code strong band is unroutable for the class (no fall-back to the Any request target): its requests fall through to default.',
    );
    const emptyClaim = targetsCell(h.host, 'structured', 'claim');
    expect(emptyClaim.dataset['kind']).toBe('empty');
    expect(squash(emptyClaim.textContent)).toContain(
      'This tier has no models — structured requests are not claimed and follow the complexity path (band targets, then L2 and the cascade, then default).',
    );
    // ...and neither carries the reservation copy.
    for (const cell of [emptyScoped, emptyClaim]) {
      expect(cell.querySelector('[data-testid="cell-batch-only"]')).toBeNull();
      expect(cell.textContent).not.toContain('reserved for batch');
    }
  });

  it('an empty tier as a generic band keeps the generic empty copy', async () => {
    const fake = fixture();
    fake.rules = fake.rules.map((r) => (r.id === 'g-low' ? { ...r, target: 'tier:empty' } : r));
    h = await mount(fake);
    await openAutoTab(h.host);
    const cell = targetsCell(h.host, 'any', 'cheap');
    expect(cell.dataset['kind']).toBe('empty');
    expect(squash(cell.textContent)).toContain(
      'This tier has no models — the band steers nothing: confident verdicts fall through to default and the cascade cannot plan.',
    );
  });

  it('an inherit cell names the Any request target as batch only', async () => {
    h = await mount(fixture());
    await openAutoTab(h.host);
    // vision has no scoped Strong rule: it inherits the generic Strong target, which is the
    // wholly reserved tier — and says so rather than presenting it as healthy.
    const inherit = targetsCell(h.host, 'vision', 'strong');
    expect(inherit.dataset['kind']).toBe('inherit');
    expect(squash(inherit.textContent)).toContain('tier:batchy (batch only)');
    expect(inherit.textContent).not.toContain('(empty)');
  });

  it('a claim on a wholly reserved tier does not claim: the row says the bands apply', async () => {
    h = await mount(fixture());
    await openAutoTab(h.host);
    const row = targetsRow(h.host, 'vision');
    const note = row.querySelector('[data-testid="targets-claim-note"]');
    expect(squash(note?.textContent)).toContain(
      'set but unusable (all entries reserved for batch)',
    );
    expect(squash(note?.textContent)).toContain('the bands apply');
    // The cause is worded as a reservation: "batch-only" already names a non-routable variant
    // on this page, and a deliberate reservation must not be reported in its wording.
    expect(squash(note?.textContent)).not.toContain('batch-only');
    // No band cell of the class is annotated as claimed.
    expect(row.querySelector('[data-testid="cell-claimed"]')).toBeNull();
  });

  it('a mixed tier is a healthy target, and unreserving the last entry heals the cell', async () => {
    const fake = fixture();
    // `batchy` gains an unreserved entry: no longer wholly reserved.
    fake.tierEntries['t-batchy'] = chain('batchy', ['batch', 'any']);
    h = await mount(fake);
    await openAutoTab(h.host);
    const cell = targetsCell(h.host, 'any', 'strong');
    expect(cell.dataset['kind']).toBe('set');
    expect(cell.querySelector('[data-testid="cell-batch-only"]')).toBeNull();
    expect(squash(cell.querySelector('.tm-value')?.textContent)).toContain('+1 fallback');
  });
});
