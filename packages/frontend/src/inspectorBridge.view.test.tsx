/**
 * The inspector on a bridged request (add-bridge-dashboard tasks 10.2 and 10.5; design D11, D12;
 * dashboard-analytics "A bridged request's inspector says so and shows its job").
 *
 * A bridged request is an agent's interactive request the bridge turned into a batch job. The
 * inspector says so beside its mode, with a neutral static chip, and states the job's duration
 * with its own submission and finish times and whether an answer reached the agent, in words.
 * Every figure is the row's own `bridge` facts. The same element is the docked panel at 1440
 * and the modal drawer below it, so each case runs in both presentations.
 *
 * The view models are unit-tested in `data/analytics.test.ts`; this asserts they reach the
 * screen and that a `/v1/batches` item and a synchronous request read as they did before.
 * happy-dom lays nothing out: the fits, the wrapping and the target floors are the browser
 * suite's (`browser/dockedInspector.spec.ts`).
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { RequestRow } from './data/api';
import { createAppStore, DOCK_QUERY, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { buildRequestRows, FakeApiClient } from './test/fakeClient';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
};

type Listener = (e: { matches: boolean; media: string }) => void;

/** One `MediaQueryList` stand-in (the `dockedInspector.view.test.tsx` pattern). */
class MediaMock {
  readonly listeners = new Set<Listener>();
  constructor(
    readonly media: string,
    public matches: boolean,
  ) {}
  addEventListener(type: string, fn: Listener): void {
    if (type === 'change') this.listeners.add(fn);
  }
  removeEventListener(type: string, fn: Listener): void {
    if (type === 'change') this.listeners.delete(fn);
  }
}

/** The viewport at the dock threshold (the docked panel) or below it (the modal drawer). */
function stubViewport(docked: boolean): void {
  const others = new Map<string, MediaMock>();
  const dock = new MediaMock(DOCK_QUERY, docked);
  vi.stubGlobal('matchMedia', (q: string): MediaMock => {
    if (q === DOCK_QUERY) return dock;
    const m = others.get(q) ?? new MediaMock(q, false);
    others.set(q, m);
    return m;
  });
}

/** A wall-clock time of the viewer's own day, so `HH:MM` reads the same in any zone. */
const clock = (hours: number, minutes: number): string =>
  new Date(2026, 11, 2, hours, minutes).toISOString();

const BASE = buildRequestRows(1)[0]!;
const at = (n: number): string =>
  new Date(Date.parse('2026-12-02T15:00:00Z') - n * 1000).toISOString();

type Facts = NonNullable<RequestRow['bridge']>;
const DELIVERED: Facts = {
  submittedAt: clock(14, 2),
  terminalAt: clock(14, 41),
  deliveredAt: clock(14, 42),
  claimOpen: false,
  attempt: 1,
};

/** A settled item of a batch job: priced at the batch rate, its latency the job's wall time. */
const item = (id: string, n: number, over: Partial<RequestRow>): RequestRow => ({
  ...BASE,
  id,
  createdAt: at(n),
  status: 'success',
  decisionLayer: 'explicit',
  routingReason: 'explicit model requested',
  routingHeaderName: null,
  routingHeaderValue: null,
  tierAssigned: null,
  escalated: false,
  escalationSource: null,
  qualitySignal: null,
  attemptFailures: null,
  attemptCostMicros: 0,
  agentLabel: 'claude-agent',
  providerLabel: 'Anthropic',
  modelLabel: 'claude-sonnet-5.5',
  durationMs: 39 * 60_000,
  cost: 0.0042,
  billed: true,
  priceSource: 'bundled',
  priceEstimated: false,
  usageEstimated: false,
  priceMode: 'batch',
  batchId: 'job-1',
  hasBodies: false,
  workloadClass: null,
  workloadSource: null,
  semanticSource: null,
  semanticBand: null,
  errorKind: null,
  errorStatus: null,
  errorMessage: null,
  errorRequestId: null,
  errorMarkers: null,
  committedMs: null,
  bridge: null,
  ...over,
});

const bridged = (id: string, n: number, facts: Partial<Facts>, over: Partial<RequestRow> = {}) =>
  item(id, n, {
    routingReason: 'explicit model bridge',
    bridge: { ...DELIVERED, ...facts },
    ...over,
  });

const ROWS = {
  delivered: bridged('b-delivered', 0, {}),
  waiting: bridged('b-waiting', 1, { deliveredAt: null, claimOpen: true }, { batchId: 'job-2' }),
  never: bridged('b-never', 2, { deliveredAt: null, claimOpen: false }, { batchId: 'job-3' }),
  api: item('b-api', 3, { batchId: 'job-api' }),
  sync: item('b-sync', 4, { priceMode: null, batchId: null, durationMs: 412 }),
};

interface H {
  host: HTMLElement;
  store: AppStore;
}

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function mount(docked: boolean, rows: RequestRow[] = Object.values(ROWS)): Promise<H> {
  stubViewport(docked);
  const store = createAppStore(new FakeApiClient({ requestRows: rows }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  dispose = render(
    () => (
      <AppProvider store={store}>
        <App live={false} />
      </AppProvider>
    ),
    host,
  );
  await flush();
  store.go('requests');
  await flush();
  return { host, store };
}

async function open(h: H, id: string): Promise<HTMLElement> {
  h.store.select(id);
  await flush();
  const drawer = h.host.querySelector<HTMLElement>('#inspector-drawer');
  if (drawer === null) throw new Error(`the inspector did not open on ${id}`);
  return drawer;
}

const PRESENTATIONS = [
  ['docked', true],
  ['drawer', false],
] as const;

/** The Decision section's row, found by its key. */
function decisionRow(drawer: HTMLElement, key: string): HTMLElement | null {
  const box = drawer.querySelector('[data-testid="inspector-decision"]');
  return (
    [...(box?.querySelectorAll<HTMLElement>(':scope > div') ?? [])].find(
      (d) => d.firstElementChild?.textContent === key,
    ) ?? null
  );
}

const lineOf = (drawer: HTMLElement, testid: string): string | null =>
  drawer.querySelector(`[data-testid="${testid}"]`)?.textContent ?? null;

describe.each(PRESENTATIONS)(
  'a bridged request in the %s inspector (task 10.2)',
  (_name, docked) => {
    it('A delivered bridged request reads as one: batch, a neutral bridged chip, the job’s duration and its delivery', async () => {
      const h = await mount(docked);
      const drawer = await open(h, 'b-delivered');
      expect(drawer.classList.contains('rs-inspector-docked')).toBe(docked);

      const mode = decisionRow(drawer, 'mode')!;
      expect(mode, 'the mode row').not.toBeNull();
      expect(mode.firstElementChild?.textContent).toBe('mode');
      expect(mode.lastElementChild?.textContent?.replace(/\s+/g, ' ').trim()).toBe('batch bridged');
      // The semantic and workload chips' family: Ink 2 on the Chip Tone, never an indigo tone.
      const chip = drawer.querySelector<HTMLElement>('[data-testid="bridged-chip"]')!;
      expect(chip.classList.contains('chip')).toBe(true);
      expect(chip.textContent).toBe('bridged');
      expect(chip.style.color).toBe('var(--text2)');
      expect(chip.getAttribute('style') ?? '').not.toMatch(/accent|4F5DFF|indigo/i);
      expect(chip.querySelector('button, a, input')).toBeNull();

      // The held line and the delivery line, from the row's own facts.
      expect(lineOf(drawer, 'bridge-held-line')).toBe('39m (submitted 14:02, finished 14:41)');
      expect(lineOf(drawer, 'bridge-delivery-line')).toBe('delivered 14:42');
      const order = [...decisionRow(drawer, 'mode')!.parentElement!.children].map(
        (d) => d.firstElementChild?.textContent,
      );
      expect(order.indexOf('mode')).toBeLessThan(order.indexOf('batch job'));
      expect(order.indexOf('batch job')).toBeLessThan(order.indexOf('held'));
      expect(order.indexOf('held')).toBeLessThan(order.indexOf('delivery'));

      // The batch id stays, and still links to the Batches page.
      const link = drawer.querySelector<HTMLButtonElement>('[data-batch-id="job-1"]')!;
      expect(link.textContent).toBe('job-1');
      // The cost stays at the batch rate, with its provenance.
      expect(lineOf(drawer, 'receipt-caption')).toBe('Batch rate, recorded at submission.');
      expect(lineOf(drawer, 'receipt-source')).toBe('batch · bundled');
      expect(lineOf(drawer, 'inspector-total-cost')).toBe('$0.0042');
      link.click();
      await flush();
      expect(h.store.state.page).toBe('batches');
    });

    it('Delivery is stated in words for each of its three states, and never says claim', async () => {
      const h = await mount(docked);
      for (const [id, words] of [
        ['b-delivered', 'delivered 14:42'],
        ['b-waiting', 'waiting to be collected'],
        ['b-never', 'never delivered'],
      ] as const) {
        const drawer = await open(h, id);
        const line = drawer.querySelector<HTMLElement>('[data-testid="bridge-delivery-line"]')!;
        // Words, never a colour or a mark alone: the line's text IS the state.
        expect(line.textContent, id).toBe(words);
        expect(line.querySelector('[aria-hidden="true"]'), `${id}: a mark carries it`).toBeNull();
        expect(line.getAttribute('style') ?? '', id).not.toMatch(/--(?:red|green|amber|accent)/);
        expect(drawer.textContent ?? '', `${id}: the word claim`).not.toMatch(/claim/i);
        // The trace says the same in the same words.
        const trace = [...drawer.querySelectorAll('ol.rt > li')].map((li) => li.textContent);
        expect(trace, id).toContain(words);
      }
    });

    it('A /v1/batches item and a synchronous request show none of it, and read as before', async () => {
      const h = await mount(docked);
      const api = await open(h, 'b-api');
      for (const drawer of [api]) {
        expect(drawer.querySelector('[data-testid="bridged-chip"]')).toBeNull();
        expect(drawer.querySelector('[data-testid="bridge-held-line"]')).toBeNull();
        expect(drawer.querySelector('[data-testid="bridge-delivery-line"]')).toBeNull();
        expect(decisionRow(drawer, 'held')).toBeNull();
        expect(decisionRow(drawer, 'delivery')).toBeNull();
      }
      // The mode row region, byte for byte what it was before this change.
      const modeRow = decisionRow(api, 'mode')!.outerHTML.replace(/<!--[^>]*-->/g, '');
      expect(modeRow).toBe(
        '<div style="display:flex;justify-content:space-between;gap:16px"><span style="color:var(--text3)">mode</span><span style="color:var(--text)">batch</span></div>',
      );
      // A batch item's trace has no job or delivery node.
      expect(
        [...api.querySelectorAll('ol.rt > li')].map((li) => li.getAttribute('data-kind')),
      ).toEqual(['source', 'decision', 'outcome']);

      const sync = await open(h, 'b-sync');
      expect(decisionRow(sync, 'mode')).toBeNull();
      expect(decisionRow(sync, 'batch job')).toBeNull();
      expect(sync.querySelector('[data-testid="bridged-chip"]')).toBeNull();
      expect(sync.querySelector('[data-testid="bridge-held-line"]')).toBeNull();
      expect(sync.querySelector('[data-testid="bridge-delivery-line"]')).toBeNull();
    });
  },
);

describe('the Requests table on a bridged request (task 10.2)', () => {
  const rowOf = (h: H, id: string): HTMLElement =>
    h.host.querySelector<HTMLElement>(
      `.rs-table-requests button.req-row[data-request-id="${id}"]`,
    )!;
  const cell = (row: HTMLElement, label: string): HTMLElement =>
    [...row.querySelectorAll<HTMLElement>('.rs-cell')].find(
      (c) => c.querySelector('.rs-cell-label')?.textContent === label,
    )!;
  const labels = (row: HTMLElement): (string | null | undefined)[] =>
    [...row.querySelectorAll('.rs-cell')].map(
      (c) => c.querySelector('.rs-cell-label')?.textContent,
    );

  it('The request table is unchanged: the batch chip, the job’s wall time and no new column', async () => {
    const h = await mount(false);
    const bridgedRow = rowOf(h, 'b-delivered');
    const apiRow = rowOf(h, 'b-api');
    expect(bridgedRow, 'the bridged row is listed').not.toBeNull();
    // The decided-by cell reads the `batch` chip as for any batch item, and the latency cell
    // the job's wall time.
    expect(cell(bridgedRow, 'Decided by').textContent).toContain('batch');
    expect(cell(bridgedRow, 'Latency').textContent).toContain('39m');
    // Nothing of the bridge is drawn in the table row, and its cells equal a batch item's.
    expect(bridgedRow.textContent).not.toMatch(/bridged/i);
    expect(labels(bridgedRow)).toEqual(labels(apiRow));
    expect(bridgedRow.querySelectorAll('.rs-cell')).toHaveLength(
      apiRow.querySelectorAll('.rs-cell').length,
    );
  });
});

/* ---- task 10.5: which attempt served a walked turn ------------------------------------- */

describe.each(PRESENTATIONS)('a walked turn in the %s inspector (task 10.5)', (_name, docked) => {
  const walked = (): RequestRow[] => [
    // Served by attempt 2: the request's latency is the whole turn's 3h 9m, and the job that
    // served it ran 12m.
    bridged(
      'w-second',
      0,
      { attempt: 2, submittedAt: clock(14, 41), terminalAt: clock(14, 53) },
      {
        status: 'fallback',
        durationMs: (3 * 60 + 9) * 60_000,
        routingReason: 'explicit model bridge; fell back after: bridge_deadline@gpt-6.2-sol',
        attemptFailures: [
          {
            index: 0,
            providerId: 'p1',
            model: 'gpt-6.2-sol',
            kind: 'bridge_deadline',
            dispatched: true,
          },
        ],
      },
    ),
    bridged('w-first', 1, { attempt: 1 }),
  ];

  it('states the attempt and its own times, beside the turn’s unchanged latency', async () => {
    const h = await mount(docked, walked());
    const second = await open(h, 'w-second');
    expect(lineOf(second, 'bridge-held-line')).toBe(
      'attempt 2 · 12m (submitted 14:41, finished 14:53)',
    );
    // The latency keeps the turn's whole time, on the outcome node and in the table.
    expect(lineOf(second, 'rt-latency')).toBe('3h 9m');
    expect(second.textContent).not.toMatch(/claim/i);

    // Attempt 1 states no attempt number.
    const first = await open(h, 'w-first');
    expect(lineOf(first, 'bridge-held-line')).toBe('39m (submitted 14:02, finished 14:41)');
    expect(first.textContent).not.toMatch(/attempt \d/);
  });

  it('draws the recorded deadline-cut attempt in plain words, before the job, with no time', async () => {
    const h = await mount(docked, walked());
    const drawer = await open(h, 'w-second');
    const trace = [...drawer.querySelectorAll<HTMLElement>('ol.rt > li')];
    expect(trace.map((li) => (li.textContent ?? '').replace(/\s+/g, ' ').trim())).toEqual([
      'claude-agent',
      'router · explicit',
      'gpt-6.2-sol · cancelled at its deadline',
      'batch job · submitted 14:41 · finished 14:53 · 12m',
      'delivered 14:42',
      'Anthropic · claude-sonnet-5.5 · served · 3h 9m',
    ]);
    // Prose, in the failure red, never the raw token; the model stays Mono; the decoration
    // is hidden; and only the served outcome is lit.
    const cut = trace[2]!;
    expect(cut.dataset['kind']).toBe('attempt');
    expect(cut.textContent).not.toContain('bridge_deadline');
    const label = cut.querySelector<HTMLElement>('.rt-failure')!;
    expect(label.textContent).toBe('cancelled at its deadline');
    expect(label.classList.contains('mono')).toBe(false);
    expect(cut.querySelector('.rt-model')?.classList.contains('mono')).toBe(true);
    for (const mark of cut.querySelectorAll('.rt-spine, .rt-branch, .rt-dot')) {
      expect(mark.getAttribute('aria-hidden')).toBe('true');
    }
    expect(trace.filter((li) => li.classList.contains('rt-node--lit'))).toHaveLength(1);
  });
});
