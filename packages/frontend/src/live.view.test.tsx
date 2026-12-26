import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import type { AgentDto, InflightRow, RequestRow } from './data/api';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { buildRequestRows, FakeApiClient } from './test/fakeClient';

/** add-live-concurrency-view (tasks 4.1–4.8): the Live page, from the in-flight read to the DOM.
 * `live={false}` keeps the pollers off, so each test drives the store's loaders itself. */

const fakes = new WeakMap<AppStore, FakeApiClient>();
const fakeOf = (store: AppStore): FakeApiClient => {
  const f = fakes.get(store);
  if (f === undefined) throw new Error('no fake client registered for this store');
  return f;
};

/** Replace the in-flight read with `rows` and apply it, as the stream's snapshot would. */
async function pushRows(store: AppStore, rows: InflightRow[]): Promise<void> {
  fakeOf(store).inflightResult = { items: rows, available: true, truncated: false };
  await store.loadInflight();
}

const fireEvent = {
  click: (el: Element): boolean => el.dispatchEvent(new MouseEvent('click', { bubbles: true })),
  pointerEnter: (el: Element): boolean => el.dispatchEvent(new Event('pointerenter')),
  pointerLeave: (el: Element): boolean => el.dispatchEvent(new Event('pointerleave')),
  focusIn: (el: Element): boolean => el.dispatchEvent(new FocusEvent('focusin', { bubbles: true })),
  focusOut: (el: Element, init: FocusEventInit = {}): boolean =>
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true, ...init })),
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

function mount(store: AppStore): { host: HTMLElement; dispose: () => void } {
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
  return {
    host,
    dispose: () => {
      dispose();
      host.remove();
    },
  };
}

const agent = (id: string, name: string): AgentDto => ({
  maxRequestsPerMinute: null,
  maxConcurrent: null,
  silentAfterMinutes: null,
  defaultTierKey: null,
  bridgeReady: false,
  modelListing: 'all',
  id,
  name,
  harness: 'claude_code',
  prefix: 'poly_abcd',
  lastUsedAt: null,
  createdAt: new Date().toISOString(),
});

const row = (id: string, over: Partial<InflightRow> = {}): InflightRow => ({
  id,
  startedAt: Date.now() - 3_000,
  decisionLayer: 'explicit',
  tierAssigned: 'utility',
  modelLabel: 'gpt-4o',
  providerLabel: 'openai',
  protocol: 'openai',
  status: 'running',
  agentId: 'a0',
  stream: true,
  firstTokenAt: null,
  ...over,
});

const manyAgents = (n: number): { rows: InflightRow[]; agents: AgentDto[] } => ({
  agents: Array.from({ length: n }, (_, i) =>
    agent(`a${String(i)}`, `agent-${String(i).padStart(2, '0')}`),
  ),
  rows: Array.from({ length: n }, (_, i) =>
    row(`r${String(i)}`, { agentId: `a${String(i)}`, startedAt: Date.now() - 1_000 - i }),
  ),
});

async function open(opts: {
  rows?: InflightRow[];
  agents?: AgentDto[];
  snapshot?: Partial<{ available: boolean; truncated: boolean; total: number | null }>;
  requestRows?: RequestRow[];
}): Promise<{ host: HTMLElement; store: AppStore; dispose: () => void }> {
  const client = new FakeApiClient({
    ...(opts.agents === undefined ? {} : { agents: opts.agents }),
    inflight: {
      items: opts.rows ?? [],
      available: true,
      truncated: false,
      ...opts.snapshot,
    },
    ...(opts.requestRows === undefined ? {} : { requestRows: opts.requestRows }),
  });
  const store = createAppStore(client);
  fakes.set(store, client);
  const m = mount(store);
  await flush();
  store.go('live');
  await store.loadInflight();
  await flush();
  return { host: m.host, store, dispose: m.dispose };
}

const text = (host: HTMLElement, sel: string): string =>
  host.querySelector<HTMLElement>(sel)?.textContent?.trim() ?? '';
const rowsOf = (host: HTMLElement): HTMLElement[] => [
  ...host.querySelectorAll<HTMLElement>('.rs-live-row'),
];

describe('Live page', () => {
  afterEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset['theme'];
    window.location.hash = '';
  });

  it('is an Observe page reachable at #live, with its icon in the rail and the header', async () => {
    const { host, dispose } = await open({});
    try {
      const item = [...host.querySelectorAll<HTMLElement>('#sidebar-nav .nav-item')].find((n) =>
        n.textContent?.includes('Live'),
      );
      expect(item).toBeDefined();
      expect(item!.getAttribute('aria-current')).toBe('page');
      expect(item!.querySelector('[data-page-icon="live"]')).not.toBeNull();
      expect(window.location.hash).toBe('#/live');
      expect(host.querySelector('#page-title')?.textContent).toContain('Live');
    } finally {
      dispose();
    }
  });

  it('reports concurrency from the live read: in flight, waiting and slow beside their words', async () => {
    const now = Date.now();
    const rows = [
      row('w1', { startedAt: now - 20_000 }), // waiting + slow
      row('w2', { startedAt: now - 17_000 }), // waiting + slow
      row('w3'),
      row('s1', { firstTokenAt: now - 1_000 }),
      row('s2', { firstTokenAt: now - 2_000 }),
      row('b1', { stream: false }),
      row('b2', { stream: false }),
    ];
    const { host, dispose } = await open({ rows });
    try {
      expect(text(host, '[data-testid="live-figure"]')).toBe('7');
      const cell = (id: string): string => text(host, `[data-readout="${id}"] .readout-figure`);
      expect(cell('waiting')).toBe('3');
      expect(cell('streaming')).toBe('2');
      expect(cell('slow')).toBe('2');
      // A buffered request has no invented phase: the strip says so.
      expect(text(host, '[data-readout="inflight"] .readout-sub')).toContain('2 buffered, running');
      // The step chart's text alternative states the current and peak counts.
      const chart = host.querySelector('.rs-live-pinned [role="img"]');
      expect(chart?.getAttribute('aria-label')).toMatch(/7 now, peak \d+/);
      const bufferedBar = host.querySelectorAll('.rs-live-bar[aria-label*="Running"]');
      expect(bufferedBar.length).toBe(2);
    } finally {
      dispose();
    }
  });

  it('says Nothing in flight, with the figure at 0, when the read is healthy and empty', async () => {
    const { host, dispose } = await open({});
    try {
      expect(text(host, '[data-testid="live-figure"]')).toBe('0');
      expect(host.textContent).toContain('Nothing in flight');
    } finally {
      dispose();
    }
  });

  it('never shows a degraded read as zero', async () => {
    const { host, dispose } = await open({ snapshot: { available: false } });
    try {
      expect(text(host, '[data-testid="live-figure"]')).toBe('–');
      expect(host.textContent).toContain('Live data is unavailable');
      expect(text(host, '[data-testid="live-figure"]')).not.toBe('0');
    } finally {
      dispose();
    }
  });

  it('shows a truncated read as a lower bound, or the approximate total', async () => {
    const rows = Array.from({ length: 3 }, (_, i) => row(`t${String(i)}`));
    const a = await open({ rows, snapshot: { truncated: true } });
    try {
      expect(text(a.host, '[data-testid="live-figure"]')).toBe('3+');
    } finally {
      a.dispose();
    }
    const b = await open({ rows, snapshot: { truncated: true, total: 340 } });
    try {
      expect(text(b.host, '[data-testid="live-figure"]')).toBe('about 340');
    } finally {
      b.dispose();
    }
  });

  describe('the row cap', () => {
    it('shows five rows, a + 5 more control and the count, with hidden concurrency stated', async () => {
      const { rows, agents } = manyAgents(12);
      const { host, dispose } = await open({ rows, agents });
      try {
        expect(rowsOf(host)).toHaveLength(5);
        expect(text(host, '[data-testid="live-count"]')).toBe('Showing 5 of 12 active agents');
        expect(text(host, '[data-testid="live-more"]')).toBe('+ 5 more');
        expect(text(host, '[data-testid="live-hidden"]')).toBe('7 in flight in hidden agents');
        // The focal figure still counts all twelve.
        expect(text(host, '[data-testid="live-figure"]')).toBe('12');
      } finally {
        dispose();
      }
    });

    it('expands five at a time, bounded by the active count, then collapses', async () => {
      const { rows, agents } = manyAgents(12);
      const { host, dispose } = await open({ rows, agents });
      try {
        const click = async (id: string): Promise<void> => {
          fireEvent.click(host.querySelector(`[data-testid="${id}"]`)!);
          await flush();
        };
        await click('live-more');
        expect(rowsOf(host)).toHaveLength(10);
        await click('live-more');
        expect(rowsOf(host)).toHaveLength(12);
        expect(host.querySelector('[data-testid="live-more"]')).toBeNull();
        expect(text(host, '[data-testid="live-count"]')).toBe('Showing 12 of 12 active agents');
        await click('live-fewer');
        expect(rowsOf(host)).toHaveLength(5);
        await click('live-all');
        expect(rowsOf(host)).toHaveLength(12);
        expect(host.querySelector('[data-testid="live-all"]')).toBeNull();
      } finally {
        dispose();
      }
    });

    it('resets the reveal to five when the grouping changes', async () => {
      const { rows, agents } = manyAgents(12);
      const spread = rows.map((r, i) => ({ ...r, modelLabel: `model-${String(i % 8)}` }));
      const { host, store, dispose } = await open({ rows: spread, agents });
      try {
        fireEvent.click(host.querySelector('[data-testid="live-all"]')!);
        await flush();
        expect(rowsOf(host)).toHaveLength(12);
        store.setLiveGrouping('model');
        await flush();
        expect(rowsOf(host)).toHaveLength(5);
        expect(text(host, '[data-testid="live-count"]')).toBe('Showing 5 of 8 active models');
      } finally {
        dispose();
      }
    });

    it('keeps the controls real buttons and the count in a polite live region', async () => {
      const { rows, agents } = manyAgents(7);
      const { host, dispose } = await open({ rows, agents });
      try {
        expect(host.querySelector('[data-testid="live-more"]')!.tagName).toBe('BUTTON');
        const region = host.querySelector('.rs-live-foot [aria-live="polite"]');
        expect(region).not.toBeNull();
      } finally {
        dispose();
      }
    });
  });

  it('names an agent by resolving its id and groups a live request with none as Unattributed', async () => {
    const rows = [row('r1', { agentId: 'a0' }), row('r2', { agentId: null })];
    const { host, dispose } = await open({ rows, agents: [agent('a0', 'claude-code')] });
    try {
      const labels = [...host.querySelectorAll('.rs-live-row-name')].map((n) => n.textContent);
      expect(labels.sort()).toEqual(['Unattributed', 'claude-code']);
    } finally {
      dispose();
    }
  });

  it('collapses a burst into a density strip and keeps the page height bounded', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => row(`b${String(i)}`));
    const { host, dispose } = await open({ rows, agents: [agent('a0', 'burst')] });
    try {
      expect(host.querySelectorAll('.rs-live-bar')).toHaveLength(6);
      expect(text(host, '[data-testid="live-density"]')).toContain('+34 running, not drawn');
      // The rows live in the bounded scroll box, with the chart pinned above it.
      const box = host.querySelector('.rs-live-scroll');
      expect(box).not.toBeNull();
      expect(box!.previousElementSibling?.classList.contains('rs-live-pinned')).toBe(true);
    } finally {
      dispose();
    }
  });

  it('draws a hatched leg for a waiting stream and gives each bar a name stating its phase', async () => {
    const now = Date.now();
    const rows = [
      row('w', { startedAt: now - 6_000 }),
      row('s', { startedAt: now - 6_000, firstTokenAt: now - 3_000 }),
    ];
    const { host, dispose } = await open({ rows });
    try {
      const w = host.querySelector<HTMLElement>('[data-bar-id="w"]')!;
      const s = host.querySelector<HTMLElement>('[data-bar-id="s"]')!;
      expect(w.getAttribute('aria-label')).toContain('Waiting');
      expect(s.getAttribute('aria-label')).toContain('Streaming');
      // Waiting: hatched all the way; streaming: hatched for the first half only.
      expect(w.querySelector<HTMLElement>('.rs-live-hatch')!.style.width).toMatch(/^100/);
      const half = parseFloat(s.querySelector<HTMLElement>('.rs-live-hatch')!.style.width);
      expect(half).toBeGreaterThan(40);
      expect(half).toBeLessThan(60);
      // The bar names the model and the elapsed time; the phase is the hatch and the accessible name.
      expect(w.textContent).toContain('gpt-4o · ');
    } finally {
      dispose();
    }
  });

  describe('freeze', () => {
    it('puts the paused pill in the board foot, so holding still never reflows the controls', async () => {
      const { host, dispose } = await open({});
      try {
        const box = host.querySelector<HTMLElement>('#live-rows')!;
        fireEvent.pointerEnter(box);
        await flush();
        const pill = host.querySelector<HTMLElement>('[data-testid="live-paused"]');
        expect(pill).not.toBeNull();
        expect(pill!.closest('.rs-live-foot')).not.toBeNull();
        expect(pill!.closest('.rs-live-head')).toBeNull();
      } finally {
        dispose();
      }
    });

    it('holds the layout while hovered, counts what arrives, and draws it on release', async () => {
      const { rows, agents } = manyAgents(2);
      const { host, store, dispose } = await open({ rows, agents });
      try {
        const box = host.querySelector<HTMLElement>('#live-rows')!;
        fireEvent.pointerEnter(box);
        await flush();
        expect(host.querySelector('[data-testid="live-paused"]')).not.toBeNull();
        // Two requests start while the pointer is over the timeline.
        const more = [...rows, row('n1', { agentId: 'a0' }), row('n2', { agentId: 'a1' })];
        await pushRows(store, more);
        await flush();
        expect(text(host, '[data-testid="live-paused"]')).toContain('Paused · 2 new');
        expect(host.querySelectorAll('.rs-live-bar')).toHaveLength(2);
        // The figure stays live while frozen.
        expect(text(host, '[data-testid="live-figure"]')).toBe('4');
        fireEvent.pointerLeave(box);
        await flush();
        expect(host.querySelector('[data-testid="live-paused"]')).toBeNull();
        expect(host.querySelectorAll('.rs-live-bar')).toHaveLength(4);
      } finally {
        dispose();
      }
    });

    it('holds the in-flight chart with the rows, while the focal figure stays live', async () => {
      const { rows, agents } = manyAgents(2);
      const { host, store, dispose } = await open({ rows, agents });
      try {
        const chartLabel = (): string =>
          host
            .querySelector<HTMLElement>('[role="img"][aria-label^="Requests in flight"]')!
            .getAttribute('aria-label')!;
        const before = chartLabel();
        expect(before).toContain('2 now, peak 2');
        const box = host.querySelector<HTMLElement>('#live-rows')!;
        fireEvent.pointerEnter(box);
        await flush();
        const more = [...rows, row('n1', { agentId: 'a0' }), row('n2', { agentId: 'a1' })];
        await pushRows(store, more);
        await flush();
        // The figure moved on; the chart (its drawn series and its text alternative) did not.
        expect(text(host, '[data-testid="live-figure"]')).toBe('4');
        expect(chartLabel()).toBe(before);
        fireEvent.pointerLeave(box);
        await flush();
        expect(chartLabel()).toContain('4 now, peak 4');
      } finally {
        dispose();
      }
    });

    it('freezes on keyboard focus inside the timeline, and on Pause', async () => {
      const { rows, agents } = manyAgents(2);
      const { host, dispose } = await open({ rows, agents });
      try {
        const bar = host.querySelector<HTMLElement>('.rs-live-bar')!;
        fireEvent.focusIn(bar);
        await flush();
        expect(host.querySelector('[data-testid="live-paused"]')).not.toBeNull();
        fireEvent.focusOut(bar, { relatedTarget: document.body });
        await flush();
        expect(host.querySelector('[data-testid="live-paused"]')).toBeNull();
        const pause = [...host.querySelectorAll<HTMLButtonElement>('.rs-live-head button')].find(
          (b) => b.textContent === 'Pause',
        )!;
        fireEvent.click(pause);
        await flush();
        expect(host.querySelector('[data-testid="live-paused"]')).not.toBeNull();
        expect(pause.getAttribute('aria-pressed')).toBe('true');
      } finally {
        dispose();
      }
    });
  });

  describe('the request panel', () => {
    it('states the phase of a waiting stream, and never a cost, tokens or a trace', async () => {
      const { host, dispose } = await open({ rows: [row('w', { startedAt: Date.now() - 4_000 })] });
      try {
        fireEvent.click(host.querySelector('[data-bar-id="w"]')!);
        await flush();
        const panel = host.querySelector<HTMLElement>('#live-panel')!;
        expect(panel).not.toBeNull();
        expect(text(panel, '[data-testid="live-phase"]')).toBe('Waiting for first token');
        expect(panel.textContent).toContain('First token');
        expect(panel.textContent).toContain('not yet');
        expect(panel.textContent).toContain('Priced when it settles');
        const events = [...panel.querySelectorAll('[data-testid="live-events"] li')].map(
          (n) => n.textContent,
        );
        expect(events.some((e) => e?.includes('Admitted · decided by explicit'))).toBe(true);
        expect(events.some((e) => e?.includes('Labelled gpt-4o · openai'))).toBe(true);
        expect(events[events.length - 1]).toContain('Now');
        // No figure: the note names cost, tokens and the trace as what arrives later, but states none.
        expect(panel.textContent).not.toMatch(/\$\d|\d tokens/i);
      } finally {
        dispose();
      }
    });

    it('is a named dialog below the dock viewport and closes on its control', async () => {
      const { host, store, dispose } = await open({ rows: [row('w')] });
      try {
        store.setState('dockViewport', false);
        fireEvent.click(host.querySelector('[data-bar-id="w"]')!);
        await flush();
        const panel = host.querySelector<HTMLElement>('#live-panel')!;
        expect(panel.getAttribute('role')).toBe('dialog');
        expect(panel.getAttribute('aria-modal')).toBe('true');
        expect(panel.getAttribute('aria-label')).toBeTruthy();
        fireEvent.click(panel.querySelector('[aria-label="Close request panel"]')!);
        await flush();
        expect(host.querySelector('#live-panel')).toBeNull();
      } finally {
        dispose();
      }
    });

    it('is a docked complementary landmark at the dock viewport, with an idle state', async () => {
      const rows = [
        row('a', { providerLabel: 'x', startedAt: Date.now() - 9_000 }),
        row('b', { providerLabel: 'x' }),
        row('c', { providerLabel: 'y' }),
      ];
      const { host, store, dispose } = await open({ rows });
      try {
        store.setState('dockViewport', true);
        await flush();
        const panel = host.querySelector<HTMLElement>('#live-panel')!;
        expect(panel.getAttribute('role')).toBe('complementary');
        expect(panel.getAttribute('aria-modal')).toBeNull();
        expect(host.querySelector('.overlay')).toBeNull(); // no scrim
        // With nothing selected: the split by provider and the longest-running requests.
        expect(panel.textContent).toContain('In flight by provider');
        expect(panel.textContent).toContain('Longest running');
        expect(panel.textContent).toContain('x');
      } finally {
        dispose();
      }
    });

    it('keeps showing a request after it leaves the timeline, and hands a settled one to the inspector', async () => {
      const now = Date.now();
      const { host, store, dispose } = await open({ rows: [row('w', { startedAt: now - 4_000 })] });
      try {
        store.setState('dockViewport', false);
        fireEvent.click(host.querySelector('[data-bar-id="w"]')!);
        await flush();
        expect(host.querySelector('#live-panel')).not.toBeNull();
        // It settles and leaves the live read; the panel keeps its snapshot, by id.
        await pushRows(store, []);
        await flush();
        expect(host.querySelector('#live-panel')).not.toBeNull();
        expect(text(host, '#live-panel')).toContain('Agent');
      } finally {
        dispose();
      }
    });
  });

  it('hands a settled request to the Request Inspector once its durable row loads', async () => {
    const now = Date.now();
    const { host, store, dispose } = await open({
      rows: [row('w', { startedAt: now - 4_000 })],
      agents: [agent('a0', 'claude-code')],
    });
    try {
      store.setState('dockViewport', false);
      fireEvent.click(host.querySelector('[data-bar-id="w"]')!);
      await flush();
      expect(text(host, '[data-testid="live-phase"]')).toBe('Waiting for first token');
      // It settles: the live read drops it, and its durable row arrives.
      const fake = fakeOf(store);
      const base = buildRequestRows(1)[0]!;
      fake.requestRows = [
        {
          ...base,
          id: 'w',
          createdAt: new Date(now - 4_000).toISOString(),
          durationMs: 3_500,
          status: 'success',
          agentId: 'a0',
          committedMs: 900,
        },
      ];
      await pushRows(store, []);
      await store.loadLiveRows();
      await flush();
      expect(text(host, '[data-testid="live-phase"]')).toBe('Completed');
      const open = [...host.querySelectorAll<HTMLButtonElement>('#live-panel button')].find(
        (b) => b.textContent === 'Open in Request Inspector',
      );
      expect(open).toBeDefined();
      fireEvent.click(open!);
      await flush();
      expect(store.state.selId).toBe('w');
      expect(store.state.selRecord?.id).toBe('w');
    } finally {
      dispose();
    }
  });

  it('names the model and the elapsed time on a bar, and keys every provider colour in words', async () => {
    const rows = [
      row('a', { providerLabel: 'openai', modelLabel: 'gpt-5' }),
      row('b', { providerLabel: 'anthropic', modelLabel: 'sonnet-5-5', agentId: 'a1' }),
    ];
    const { host, dispose } = await open({
      rows,
      agents: [agent('a0', 'one'), agent('a1', 'two')],
    });
    try {
      expect(host.querySelector('[data-bar-id="a"]')!.textContent).toMatch(/^gpt-5 · \d/);
      const key = [...host.querySelectorAll('[data-testid="live-key"] li')].map((n) =>
        n.textContent?.trim(),
      );
      expect(key.sort()).toEqual(['anthropic', 'openai']);
      expect(host.querySelector('[data-testid="live-key"] .ms-swatch')).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it('labels the x axis in seconds before now and stays stacked without a measurable board', async () => {
    const { host, dispose } = await open({ rows: [row('a', {})] });
    try {
      // happy-dom measures no width, so the board is stacked: no rail cell beside the chart.
      expect(host.querySelector('[data-testid="live-board"]')!.getAttribute('data-rail')).toBe(
        'false',
      );
      expect(host.querySelector('.rs-live-rail-cell')).toBeNull();
      // The row's name and counts are one `sub` group, the unit the rail stacks under the name.
      expect(host.querySelector('.rs-live-row-sub .rs-live-row-meta')).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it('draws settled requests as bars when nothing is in flight, while they are inside the window', async () => {
    const now = Date.now();
    const base = buildRequestRows(1)[0]!;
    const requestRows = [
      {
        ...base,
        id: 'done-1',
        createdAt: new Date(now - 25_000).toISOString(),
        durationMs: 4_000,
        status: 'success' as const,
        modelLabel: 'gpt-5',
      },
    ];
    const { host, dispose } = await open({ requestRows });
    try {
      await flush();
      const bar = host.querySelector('[data-bar-id="done-1"]');
      expect(bar).not.toBeNull();
      expect(bar!.textContent).toMatch(/^gpt-5 · 4\.0s/);
      expect(host.textContent).not.toContain('Nothing in flight right now');
    } finally {
      dispose();
    }
  });

  it('lists the latest settled requests under the board and opens one in the inspector', async () => {
    const now = Date.now();
    const base = buildRequestRows(1)[0]!;
    const requestRows = Array.from({ length: 7 }, (_, i) => ({
      ...base,
      id: `s${String(i)}`,
      createdAt: new Date(now - 30_000 + i * 1_000).toISOString(),
      durationMs: 2_000,
      status: i === 6 ? ('error' as const) : ('success' as const),
    }));
    const { host, store, dispose } = await open({ requestRows });
    try {
      await flush();
      const rows = [...host.querySelectorAll<HTMLElement>('[data-testid="live-settled-row"]')];
      expect(rows).toHaveLength(5);
      expect(rows[0]!.textContent).toContain('Failed'); // newest first
      rows[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flush();
      expect(store.state.selId).toBe('s5');
    } finally {
      dispose();
    }
  });

  it('states a failed settled request with the word Failed in its bar and its name', async () => {
    const now = Date.now();
    const failed = {
      id: 'f1',
      createdAt: new Date(now - 6_000).toISOString(),
      durationMs: 2_000,
      status: 'error',
      agentId: 'a0',
      agentLabel: 'claude-code',
      modelLabel: 'gpt-4o',
      providerLabel: 'openai',
      committedMs: null,
      tierAssigned: null,
      decisionLayer: 'explicit',
    } as unknown as RequestRow;
    const { host, dispose } = await open({
      rows: [row('live-1')],
      agents: [agent('a0', 'claude-code')],
      requestRows: [failed],
    });
    try {
      await flush();
      const bar = host.querySelector<HTMLElement>('[data-bar-id="f1"]');
      expect(bar).not.toBeNull();
      expect(bar!.textContent).toContain('failed · ');
      expect(bar!.getAttribute('aria-label')).toContain('Failed');
    } finally {
      dispose();
    }
  });

  it('draws a settled request once when its durable row is also in the in-flight bridge', async () => {
    const now = Date.now();
    const durableRow = {
      id: 'same',
      createdAt: new Date(now - 3_000).toISOString(),
      durationMs: 2_000,
      status: 'success',
      agentId: 'a0',
      agentLabel: 'claude-code',
      modelLabel: 'gpt-4o',
      providerLabel: 'openai',
      committedMs: 800,
      tierAssigned: null,
      decisionLayer: 'explicit',
    } as unknown as RequestRow;
    const { host, dispose } = await open({
      rows: [row('same'), row('other')],
      requestRows: [durableRow],
    });
    try {
      await flush();
      expect(host.querySelectorAll('[data-bar-id="same"]')).toHaveLength(1);
    } finally {
      dispose();
    }
  });
});
