/**
 * The Batches page on a fake client, for the bridge's view tests (add-bridge-dashboard): the
 * job and read fixtures, a mount that lands on the page, and the row and surface queries.
 */
import type {
  BridgeHeldEntry,
  BridgeHeldView,
  BridgeSummaryView,
  BridgeWaitEntry,
} from '@polyrouter/shared';
import { render } from 'solid-js/web';
import { App } from '../App';
import type { BatchJobDto } from '../data/api';
import { createAppStore, type AppStore } from '../state/appState';
import { AppProvider } from '../state/context';
import { EMPTY_BRIDGE_HELD, EMPTY_BRIDGE_SUMMARY, FakeApiClient } from './fakeClient';

export const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0));
};

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

export const job = (id: string, over: Partial<BatchJobDto> = {}): BatchJobDto => ({
  origin: 'api',
  upstreamIdWithheld: false,
  claimOpen: false,
  deliveredAt: null,
  id,
  upstreamBatchId: `up-${id}`,
  status: 'in_progress',
  terminal: false,
  endpoint: '/v1/chat/completions',
  agentId: 'ag',
  providerId: 'p1',
  providerLabel: 'OpenRouter',
  modelId: 'm1',
  modelLabel: `model-${id}`,
  tierAssigned: 'nightly',
  counts: { total: 50, completed: 12, failed: 0 },
  submittedAt: ago(3 * HOUR),
  updatedAt: ago(0),
  terminalAt: null,
  reservedCeilingMicros: 25_000,
  settledCostMicros: null,
  costEstimated: false,
  resultsExpireAt: null,
  errorKind: null,
  ...over,
});

/** A running bridged job: one item, held for its agent. */
export const bridged = (id: string, over: Partial<BatchJobDto> = {}): BatchJobDto =>
  job(id, {
    origin: 'bridge',
    counts: { total: 1, completed: 0, failed: 0 },
    claimOpen: true,
    ...over,
  });

/** A bridged job that has ended: completed, its answer delivered, unless `over` says otherwise. */
export const ended = (id: string, over: Partial<BatchJobDto> = {}): BatchJobDto =>
  bridged(id, {
    status: 'completed',
    terminal: true,
    claimOpen: false,
    deliveredAt: ago(MINUTE),
    counts: { total: 1, completed: 1, failed: 0 },
    terminalAt: ago(2 * MINUTE),
    reservedCeilingMicros: null,
    settledCostMicros: 42_000,
    ...over,
  });

const TRIPLE = {
  tier: 'batch',
  providerId: 'prov-1',
  providerLabel: 'Anthropic',
  modelId: 'model-1',
  modelLabel: 'claude-sonnet-5.5',
};

export const heldEntry = (over: Partial<BridgeHeldEntry> = {}): BridgeHeldEntry => ({
  ...TRIPLE,
  running: 2,
  awaiting: 0,
  betweenEntries: 0,
  oldestRunningAt: ago(2 * HOUR + 14 * MINUTE),
  ...over,
});

/** The held band's example: three running, one waiting, $0.84 reserved, one with no ceiling. */
export const held = (over: Partial<BridgeHeldView> = {}): BridgeHeldView => ({
  ...EMPTY_BRIDGE_HELD,
  running: 3,
  awaiting: 1,
  oldestRunningAt: ago(2 * HOUR + 14 * MINUTE),
  reservedCeilingMicros: 840_000,
  unboundedRunning: 1,
  entries: [heldEntry()],
  ...over,
});

/** The wait card's example entry: 41 turns, and the tail beneath them. */
export const waitEntry = (over: Partial<BridgeWaitEntry> = {}): BridgeWaitEntry => ({
  ...TRIPLE,
  completed: 41,
  p50S: 38 * 60,
  p90S: 2 * 3600 + 4 * 60,
  maxS: 6 * 3600 + 2 * 60,
  open: 2,
  oldestOpenS: 2 * 3600 + 14 * 60,
  failed: 1,
  expired: 0,
  deadlineCut: 0,
  ...over,
});

export interface SummaryParts {
  entries?: BridgeWaitEntry[];
  truncated?: boolean;
  economics?: Partial<BridgeSummaryView['economics']>;
  undelivered?: Partial<BridgeSummaryView['undelivered']>;
}

export const summary = (parts: SummaryParts = {}): BridgeSummaryView => ({
  ...EMPTY_BRIDGE_SUMMARY,
  wait: {
    ...EMPTY_BRIDGE_SUMMARY.wait,
    entries: parts.entries ?? [waitEntry()],
    truncated: parts.truncated ?? false,
  },
  economics: { ...EMPTY_BRIDGE_SUMMARY.economics, ...parts.economics },
  undelivered: { ...EMPTY_BRIDGE_SUMMARY.undelivered, ...parts.undelivered },
});

export interface BatchesView {
  host: HTMLElement;
  store: AppStore;
  fake: FakeApiClient;
  dispose: () => void;
}

/** Mount the app and land on the Batches page. `prepare` runs before the app renders (a stream
 * factory), and `arrive` just before the page does, so a test can gate or watch the page's own
 * first reads. */
export async function mountBatches(
  fake: FakeApiClient,
  options: {
    live?: boolean;
    prepare?: (store: AppStore) => void;
    arrive?: (store: AppStore) => void;
  } = {},
): Promise<BatchesView> {
  // A fresh visit: a page this test's earlier mount left in the fragment is not where it starts.
  globalThis.history.replaceState(null, '', '/');
  const store = createAppStore(fake);
  options.prepare?.(store);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const dispose = render(
    () => (
      <AppProvider store={store}>
        <App live={options.live ?? false} />
      </AppProvider>
    ),
    host,
  );
  await flush();
  options.arrive?.(store);
  store.go('batches');
  await flush();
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

export const byTestId = (host: ParentNode, id: string): HTMLElement | null =>
  host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

/** The surface, which the test expects to be there. */
export function surface(host: ParentNode, id: string): HTMLElement {
  const found = byTestId(host, id);
  if (found === null) throw new Error(`no ${id}`);
  return found;
}

/** An element's text as one line. */
export const text = (el: Element): string => (el.textContent ?? '').replace(/\s+/g, ' ').trim();

/** A button by the label it shows: a busy-capable button holds both of its labels. */
export const buttonsNamed = (scope: ParentNode, label: string): HTMLButtonElement[] =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].filter(
    (b) => text(b.querySelector('[data-shown="true"]') ?? b) === label,
  );

export const buttonNamed = (scope: ParentNode, label: string): HTMLButtonElement => {
  const found = buttonsNamed(scope, label)[0];
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};

export const rowsOf = (host: HTMLElement): HTMLElement[] => [
  ...host.querySelectorAll<HTMLElement>('.rs-table-batches .rs-batch-row'),
];

export function rowFor(host: HTMLElement, id: string): HTMLElement {
  const found = rowsOf(host).find((r) => r.dataset['batchJob'] === id);
  if (found === undefined) throw new Error(`no row ${id}`);
  return found;
}

/** A row's cell by its column label, without the label itself. */
export function cellOf(row: HTMLElement, column: string): HTMLElement {
  const cell = [...row.querySelectorAll<HTMLElement>('.rs-cell')].find(
    (c) => c.querySelector('.rs-cell-label')?.textContent === column,
  );
  const value = cell?.querySelector<HTMLElement>(':scope > :not(.rs-cell-label)');
  if (value === undefined || value === null) throw new Error(`no ${column} cell`);
  return value;
}

/** How many times each of the client's methods has been called. */
export const callsOf = (fake: FakeApiClient, method: string): unknown[][] =>
  fake.callLog.filter((c) => c.method === method).map((c) => c.args);
