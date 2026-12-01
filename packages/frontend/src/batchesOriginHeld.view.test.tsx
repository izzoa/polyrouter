/**
 * The Batches page's origin filter and held band (add-bridge-dashboard tasks 9.1, 9.2, 9.6, 9.7;
 * dashboard-core "The Batches page filters by origin" and "…shows what the bridge holds right
 * now").
 *
 * The filter is the server's: a choice reads the list again with its origin, so a matching job
 * beyond the newest 50 is never hidden by a client-side cut. The band says what the bridge holds
 * in words, and never says "nothing is held" about a read that failed.
 *
 * `fake.calls` records names only: request bodies are read through `callLog`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type BatchJobDto } from './data/api';
import { BATCH_POLL_MS } from './data/batchBand';
import { STALE_AFTER_MS } from './data/staleness';
import { DEFAULT_SESSION, FakeApiClient, type FakeOptions } from './test/fakeClient';
import {
  ago,
  bridged,
  buttonNamed,
  buttonsNamed,
  byTestId,
  callsOf,
  ended,
  flush,
  held,
  heldEntry,
  HOUR,
  job,
  MINUTE,
  mountBatches,
  rowFor,
  rowsOf,
  summary,
  surface,
  text,
  waitEntry,
  type BatchesView,
} from './test/batchesHarness';

let view: BatchesView | undefined;

/** Mount on a client and remember the view, so `afterEach` can end it. */
async function mount(
  options: FakeOptions,
  extra: Parameters<typeof mountBatches>[1] = {},
): Promise<BatchesView> {
  view = await mountBatches(new FakeApiClient(options), extra);
  return view;
}

afterEach(() => {
  view?.dispose();
  view = undefined;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

/** The origin control's three options, by their visible label. */
const originGroup = (host: HTMLElement): HTMLElement => {
  const group = [...host.querySelectorAll<HTMLElement>('[role="group"][aria-labelledby]')].find(
    (g) =>
      host.ownerDocument.getElementById(g.getAttribute('aria-labelledby') ?? '')?.textContent ===
      'Origin',
  );
  if (group === undefined) throw new Error('no origin group');
  return group;
};

const originButtons = (host: HTMLElement): Record<'All' | 'Bridged' | 'API', HTMLButtonElement> => {
  const group = originGroup(host);
  return {
    All: buttonNamed(group, 'All'),
    Bridged: buttonNamed(group, 'Bridged'),
    API: buttonNamed(group, 'API'),
  };
};

const choose = async (host: HTMLElement, name: 'All' | 'Bridged' | 'API'): Promise<void> => {
  originButtons(host)[name].click();
  await flush();
};

/** Every batches read the page has made, as the query it sent. */
const batchQueries = (fake: FakeApiClient): Record<string, unknown>[] =>
  callsOf(fake, 'batches').map((args) => args[0] as Record<string, unknown>);

const headerCount = (host: HTMLElement): string =>
  text([...host.querySelectorAll('.t-caption')].find((c) => /shown ·/.test(c.textContent ?? ''))!);

/** The page's list of 50 newest `/v1/batches` jobs and one older bridged job beyond them. */
const crowdedList = (): BatchJobDto[] => [
  ...Array.from({ length: 50 }, (_, i) =>
    job(`api-${String(i)}`, {
      status: 'completed',
      terminal: true,
      reservedCeilingMicros: null,
      settledCostMicros: 1,
      submittedAt: ago(i * MINUTE + MINUTE),
      terminalAt: ago(i * MINUTE),
    }),
  ),
  ended('old-bridge', { submittedAt: ago(30 * HOUR), terminalAt: ago(29 * HOUR) }),
];

describe('the origin filter reloads the list from the server (9.1)', () => {
  it('reads the list with each origin, shows that origin’s jobs and counts them', async () => {
    const { host, fake } = await mount({ batchJobs: crowdedList() });
    // Everything: the 50 newest, which do not include the old bridged job.
    expect(rowsOf(host)).toHaveLength(50);
    expect(headerCount(host)).toBe('50 shown · 0 running');
    expect(batchQueries(fake).at(-1)).toEqual({ limit: 50 });

    await choose(host, 'Bridged');
    // The server filters before it pages: the bridged job beyond the first 50 is found.
    expect(batchQueries(fake).at(-1)).toEqual({ limit: 50, origin: 'bridge' });
    expect(rowsOf(host).map((r) => r.dataset['batchJob'])).toEqual(['old-bridge']);
    expect(headerCount(host)).toBe('1 shown · 0 running');

    await choose(host, 'API');
    expect(batchQueries(fake).at(-1)).toEqual({ limit: 50, origin: 'api' });
    expect(rowsOf(host)).toHaveLength(50);
    expect(
      rowsOf(host).every((r) => r.querySelector('[data-testid="batch-bridged"]') === null),
    ).toBe(true);

    await choose(host, 'All');
    // All sends no origin at all.
    expect(batchQueries(fake).at(-1)).toEqual({ limit: 50 });
    expect(Object.keys(batchQueries(fake).at(-1) ?? {})).not.toContain('origin');
    expect(rowsOf(host)).toHaveLength(50);
  });

  it('counts the running jobs of the filtered list, not of the page’s other jobs', async () => {
    const { host } = await mount({
      batchJobs: [job('api-run'), bridged('br-run'), bridged('br-run-2'), ended('br-done')],
    });
    expect(headerCount(host)).toBe('4 shown · 3 running');
    await choose(host, 'Bridged');
    expect(headerCount(host)).toBe('3 shown · 2 running');
    await choose(host, 'API');
    expect(headerCount(host)).toBe('1 shown · 1 running');
  });

  it('never shows one filter’s rows under another, whatever order the reads land in', async () => {
    const { host, fake } = await mount({
      batchJobs: [job('api-1'), bridged('br-1')],
    });
    const real = fake.batches.bind(fake);
    const pending: (() => void)[] = [];
    vi.spyOn(fake, 'batches').mockImplementation((query) => {
      const answer = real(query);
      return new Promise((resolve) => {
        pending.push(() => resolve(answer));
      });
    });
    // Bridged is asked for, then API, and API answers first: the older answer lands last.
    originButtons(host).Bridged.click();
    await flush();
    originButtons(host).API.click();
    await flush();
    expect(pending).toHaveLength(2);
    pending[1]!();
    await flush();
    pending[0]!();
    await flush();
    expect(rowsOf(host).map((r) => r.dataset['batchJob'])).toEqual(['api-1']);
    expect(originButtons(host).API.getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps the choice across pages, and writes it nowhere', async () => {
    const { host, store } = await mount({ batchJobs: [bridged('br-1')] });
    const before = JSON.stringify({ ...localStorage });
    await choose(host, 'Bridged');
    expect(store.state.batchesOrigin).toBe('bridge');
    expect(JSON.stringify({ ...localStorage })).toBe(before);
    expect(globalThis.location.hash).toBe('#/batches');

    store.go('overview');
    await flush();
    store.go('batches');
    await flush();
    await flush();
    expect(originButtons(host).Bridged.getAttribute('aria-pressed')).toBe('true');
    expect(originButtons(host).All.getAttribute('aria-pressed')).toBe('false');
    expect(JSON.stringify({ ...localStorage })).toBe(before);
    expect(globalThis.location.hash).toBe('#/batches');
  });

  it('resets for the next user', async () => {
    const { host, store, fake } = await mount({ batchJobs: [bridged('br-1')] });
    await choose(host, 'API');
    expect(store.state.batchesOrigin).toBe('api');
    fake.session = { ...DEFAULT_SESSION, userId: 'user-B', email: 'b@x.test' };
    await store.bootstrap();
    await flush();
    store.go('batches');
    await flush();
    await flush();
    expect(store.state.batchesOrigin).toBe('all');
    expect(originButtons(host).All.getAttribute('aria-pressed')).toBe('true');
  });

  it('names the filter that found nothing, and never reads an empty list as a failed load', async () => {
    const { host } = await mount({ batchJobs: [] });
    expect(host.textContent).toContain('No batches yet');
    await choose(host, 'Bridged');
    const empty = text(host.querySelector('.rs-table-batches')!);
    expect(empty).toContain(
      'No bridged batches yet. Turn on the bridge for a tier on the Routing page.',
    );
    expect(empty).not.toMatch(/couldn.t be loaded|Loading|Could not/);
    await choose(host, 'API');
    const api = text(host.querySelector('.rs-table-batches')!);
    expect(api).toContain('No API batches yet.');
    expect(api).not.toContain('bridge');
    expect(api).not.toMatch(/couldn.t be loaded|Loading|Could not/);
  });

  it('says a filtered list could not be loaded, rather than that it is empty', async () => {
    const { host, fake } = await mount({ batchJobs: [bridged('br-1')] });
    fake.batchesFailure = new ApiError(503, 'Unavailable', 'the batch list is unavailable');
    await choose(host, 'Bridged');
    const table = text(host.querySelector('.rs-table-batches')!);
    expect(table).toContain('Batches couldn’t be loaded.');
    expect(table).not.toContain('No bridged batches yet');
    expect(host.textContent).toContain('Could not refresh batches.');
    expect(host.textContent).not.toContain('showing the last known list');
    // The list read before is not shown under the filter it was not read for.
    expect(rowsOf(host)).toHaveLength(0);
  });

  it('is a labelled group whose options state their selection in text and in aria-pressed', async () => {
    const { host } = await mount({ batchJobs: [] });
    const buttons = originButtons(host);
    expect(Object.keys(buttons)).toEqual(['All', 'Bridged', 'API']);
    expect(buttons.All.getAttribute('aria-pressed')).toBe('true');
    expect(buttons.Bridged.getAttribute('aria-pressed')).toBe('false');
    await choose(host, 'Bridged');
    expect(originButtons(host).Bridged.getAttribute('aria-pressed')).toBe('true');
    expect(originButtons(host).All.getAttribute('aria-pressed')).toBe('false');
    // Each option is the shared segment: its label is its text, its selected state is the shared
    // wash, weight and edge (never colour alone), and it keeps the target floors.
    for (const b of Object.values(originButtons(host))) {
      expect(b.classList.contains('rs-seg')).toBe(true);
      expect(b.getAttribute('data-label')).toBe(text(b));
    }
  });

  it('reads the held and summary reads again for a choice of All or Bridged, never for the choice itself', async () => {
    const { host, fake } = await mount({
      batchJobs: [bridged('br-1')],
      bridgeHeld: held(),
      bridgeSummary: summary(),
    });
    const names = (): string[] => fake.callLog.map((c) => c.method);
    expect(surface(host, 'bridge-held')).toBeDefined();
    const reads = names().filter((n) => n === 'bridgeHeld' || n === 'bridgeSummary').length;

    await choose(host, 'API');
    // The band and both cards describe the bridge: they are not shown on the API filter.
    for (const id of ['bridge-held', 'bridge-wait', 'bridge-cost', 'bridge-no-activity']) {
      expect(byTestId(host, id), id).toBeNull();
    }
    await choose(host, 'Bridged');
    // They come back from the reads the page already holds.
    for (const id of ['bridge-held', 'bridge-wait', 'bridge-cost']) {
      expect(byTestId(host, id), id).not.toBeNull();
    }
    await choose(host, 'All');
    expect(names().filter((n) => n === 'bridgeHeld' || n === 'bridgeSummary')).toHaveLength(reads);
  });

  it('shows the range choice with the bridge’s cards, and not on the API filter', async () => {
    const { host } = await mount({ batchJobs: [], bridgeHeld: held(), bridgeSummary: summary() });
    expect(byTestId(host, 'bridge-range')).not.toBeNull();
    await choose(host, 'API');
    expect(byTestId(host, 'bridge-range')).toBeNull();
    await choose(host, 'All');
    expect(byTestId(host, 'bridge-range')).not.toBeNull();
  });
});

describe('the held band (9.2)', () => {
  it('states its counts, age and reservation in words', async () => {
    const { host } = await mount({ batchJobs: [], bridgeHeld: held(), bridgeSummary: summary() });
    const band = surface(host, 'bridge-held');
    const words = text(band);
    expect(words).toContain('Held for agents');
    expect(words).toContain('3 running');
    expect(words).toContain('1 finished, waiting to be collected');
    expect(words).toContain('oldest running 2h 14m');
    expect(words).toContain('≤ $0.84');
    expect(words).toContain('reserved, not spent');
    expect(words).toContain('1 job has no ceiling');
    // The reservation is Ink 2 above its fixed label, never a cost figure, and it is read at.
    const ceiling = [...band.querySelectorAll<HTMLElement>('span')].find(
      (s) => text(s) === '≤ $0.84',
    )!;
    expect(ceiling.style.color).toBe('var(--text2)');
    expect(ceiling.nextElementSibling && text(ceiling.nextElementSibling)).toBe(
      'reserved, not spent',
    );
    expect(words).toMatch(/read \d\d:\d\d/);
  });

  it('reads a turn between entries apart from one waiting to be collected, and nothing at zero', async () => {
    const both = await mount({
      batchJobs: [],
      bridgeHeld: held({ awaiting: 1, betweenEntries: 2 }),
      bridgeSummary: summary(),
    });
    const words = text(surface(both.host, 'bridge-held'));
    expect(words).toContain('1 finished, waiting to be collected');
    expect(words).toContain('2 requests between entries, waiting for the next one to be tried');
    // Two facts: the one never reads inside the other.
    expect(words).not.toMatch(/3 finished|2 finished|between entries, waiting to be collected/);
    both.dispose();
    view = undefined;

    const none = await mount({
      batchJobs: [],
      bridgeHeld: held({ betweenEntries: 0 }),
      bridgeSummary: summary(),
    });
    expect(text(surface(none.host, 'bridge-held'))).not.toContain('between entries');
  });

  it('gives each entry a line with its own counts, cut with an ellipsis and a title', async () => {
    const long = 'claude-sonnet-5.5-with-a-very-long-unbroken-model-id-that-cannot-fit-a-line';
    const { host } = await mount({
      batchJobs: [],
      bridgeHeld: held({
        entries: [
          heldEntry({ modelLabel: long, running: 2, awaiting: 0 }),
          heldEntry({
            modelId: 'model-2',
            modelLabel: 'gpt-6.2-sol',
            providerLabel: 'OpenAI',
            running: 1,
            awaiting: 1,
            oldestRunningAt: ago(38 * MINUTE),
          }),
        ],
      }),
      bridgeSummary: summary(),
    });
    const lines = [
      ...surface(host, 'bridge-held').querySelectorAll<HTMLElement>('.rs-bridge-entry'),
    ];
    expect(lines.map(text)).toEqual([
      `${long} · Anthropic · tier batch 2 running · oldest 2h 14m`,
      'gpt-6.2-sol · OpenAI · tier batch 1 running · 1 waiting to be collected · oldest 38m',
    ]);
    const name = lines[0]!.querySelector<HTMLElement>('.cell-id')!;
    expect(name.title).toBe(`${long} · Anthropic · tier batch`);
    expect(name.classList.contains('cell-id')).toBe(true);
    expect(surface(host, 'bridge-held').textContent).not.toContain('Show all');
  });

  it('folds more than five entries behind `Show all N`, and says a cut list has more', async () => {
    const entries = Array.from({ length: 7 }, (_, i) =>
      heldEntry({ modelId: `model-${String(i)}`, modelLabel: `model-${String(i)}` }),
    );
    const { host } = await mount({
      batchJobs: [],
      bridgeHeld: held({ entries, truncated: true }),
      bridgeSummary: summary(),
    });
    const band = surface(host, 'bridge-held');
    expect(band.querySelectorAll('.rs-bridge-entry')).toHaveLength(5);
    const more = buttonNamed(band, 'Show all 7');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(text(band)).toContain('and more');
    more.click();
    await flush();
    expect(band.querySelectorAll('.rs-bridge-entry')).toHaveLength(7);
    const fewer = buttonNamed(band, 'Show fewer');
    expect(fewer.getAttribute('aria-expanded')).toBe('true');
    fewer.click();
    await flush();
    expect(band.querySelectorAll('.rs-bridge-entry')).toHaveLength(5);
  });

  it('reads nothing held as a measured zero, a status message', async () => {
    const { host } = await mount({
      batchJobs: [],
      bridgeHeld: held({
        running: 0,
        awaiting: 0,
        oldestRunningAt: null,
        reservedCeilingMicros: 0,
        unboundedRunning: 0,
        entries: [],
      }),
      // A bridged job in the range keeps the surfaces from collapsing.
      bridgeSummary: summary(),
    });
    const band = surface(host, 'bridge-held');
    const status = band.querySelector('[role="status"]');
    expect(status && text(status)).toBe('Nothing is held for an agent right now.');
    expect(text(band)).not.toContain('reserved');
  });

  it('shows a labelled skeleton while its first read is in flight, never a dash, a zero or a blank', async () => {
    const fake = new FakeApiClient({ batchJobs: [], bridgeHeld: held(), bridgeSummary: summary() });
    const { host } = (view = await mountBatches(fake, {
      arrive: () => {
        fake.gateReads = true;
      },
    }));
    const band = surface(host, 'bridge-held');
    expect(band.getAttribute('aria-busy')).toBe('true');
    expect(text(band)).toContain('Loading held jobs');
    expect(band.querySelectorAll('.fig-skel').length).toBeGreaterThan(0);
    expect(text(band)).not.toMatch(/—|\b0\b|running|Nothing is held/);
    fake.openGate();
    fake.openGate();
    await flush();
    expect(band.getAttribute('aria-busy')).toBeNull();
    expect(text(band)).toContain('3 running');
  });

  it('never says nothing is held about a first read that failed, and its Retry refetches and moves focus', async () => {
    const fake = new FakeApiClient({ batchJobs: [], bridgeHeld: held(), bridgeSummary: summary() });
    fake.bridgeHeldFailure = new ApiError(500, 'Internal', 'held read failed');
    const { host } = (view = await mountBatches(fake));
    const band = surface(host, 'bridge-held');
    expect(text(band)).toContain('Held jobs couldn’t be loaded.');
    expect(text(band)).toContain('Routing is unaffected.');
    expect(text(band)).not.toMatch(/Nothing is held|running|reserved/);
    expect(band.querySelector('[role="status"]')?.textContent ?? '').not.toContain('Nothing');

    const before = callsOf(fake, 'bridgeHeld').length;
    fake.bridgeHeldFailure = null;
    buttonNamed(band, 'Retry').click();
    await flush();
    expect(callsOf(fake, 'bridgeHeld').length).toBe(before + 1);
    expect(text(band)).toContain('3 running');
    // Focus is on the band, which stays mounted through the failure and the retry.
    expect(document.activeElement).toBe(band);
  });

  it('keeps its figures and says they are stale once they are older than 45 seconds', async () => {
    // Read at 14:31:50, so every later read of the clock is in another minute: a snapshot time
    // that advanced would show.
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(2026, 11, 2, 14, 31, 50) });
    const { host, fake } = await mount({
      batchJobs: [],
      bridgeHeld: held(),
      bridgeSummary: summary(),
    });
    const band = surface(host, 'bridge-held');
    const readAt = /read (\d\d:\d\d)/.exec(text(band))?.[1];
    expect(readAt).toBe('14:31');
    expect(text(band)).not.toContain('stale');

    await vi.advanceTimersByTimeAsync(STALE_AFTER_MS + 2_000);
    await flush();
    expect(text(band)).toContain(`as of ${readAt!} · stale`);
    expect(text(band)).not.toMatch(/read \d\d:\d\d/);
    // The figures stay, in Ink, with the caption in amber status text and a Retry.
    expect(text(band)).toContain('3 running');
    const caption = [...band.querySelectorAll<HTMLElement>('span')].find((s) =>
      /stale/.test(s.textContent ?? ''),
    )!;
    expect(caption.style.color).toBe('var(--amber-text)');
    expect(buttonsNamed(band, 'Retry')).toHaveLength(1);

    // A refresh that fails does not advance the snapshot time.
    fake.bridgeHeldFailure = new ApiError(500, 'Internal', 'held read failed');
    buttonNamed(band, 'Retry').click();
    await flush();
    expect(text(band)).toContain(`as of ${readAt!} · stale`);
    expect(text(band)).toContain('3 running');
    expect(text(band)).not.toContain('Held jobs couldn’t be loaded.');
    // The failed Retry is busy while it runs and is back at rest, and still there, after.
    expect(buttonsNamed(band, 'Retry')).toHaveLength(1);
    expect(buttonNamed(band, 'Retry').disabled).toBe(false);

    // A read that works clears it.
    fake.bridgeHeldFailure = null;
    buttonNamed(band, 'Retry').click();
    await flush();
    expect(text(band)).not.toContain('stale');
    expect(text(band)).toMatch(/read \d\d:\d\d/);
  });

  it('reads on a poll and on a bridge nudge within the floor, and not in a hidden tab', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    type Listener = (ev: MessageEvent<string>) => void;
    const listeners = new Map<string, Listener[]>();
    const source = {
      onerror: null,
      addEventListener: (type: string, fn: Listener) => {
        listeners.set(type, [...(listeners.get(type) ?? []), fn]);
      },
      close: () => listeners.clear(),
    };
    const emit = (type: string, data: unknown): void => {
      for (const fn of listeners.get(type) ?? []) fn({ data: JSON.stringify(data) } as never);
    };
    const { fake } = await mount(
      { batchJobs: [], bridgeHeld: held(), bridgeSummary: summary() },
      {
        live: true,
        prepare: (store) => store.setStreamFactory(() => source),
      },
    );
    const heldReads = (): number => callsOf(fake, 'bridgeHeld').length;
    const first = heldReads();
    expect(first).toBeGreaterThan(0);

    // A bridge nudge inside the floor adds no read: the poll's own next one carries it.
    emit('batch.updated', { id: 'j1', origin: 'bridge', status: 'in_progress' });
    await flush();
    expect(heldReads()).toBe(first);
    await vi.advanceTimersByTimeAsync(BATCH_POLL_MS + 500);
    expect(heldReads()).toBe(first + 1);
    // Ten nudges just before the next poll still add nothing to it.
    await vi.advanceTimersByTimeAsync(BATCH_POLL_MS - 2_000);
    for (let i = 0; i < 10; i += 1) {
      emit('batch.updated', { id: 'j1', origin: 'bridge', status: 'in_progress' });
    }
    await flush();
    expect(heldReads()).toBe(first + 1);

    // An API job's nudge never reads the bridge.
    await vi.advanceTimersByTimeAsync(BATCH_POLL_MS);
    const settled = heldReads();
    emit('batch.updated', { id: 'j2', origin: 'api', status: 'completed' });
    await flush();
    expect(heldReads()).toBe(settled);

    // A hidden tab reads nothing, and the tab shown again catches up.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(3 * BATCH_POLL_MS);
    emit('batch.updated', { id: 'j1', origin: 'bridge', status: 'in_progress' });
    await flush();
    expect(heldReads()).toBe(settled);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(heldReads()).toBeGreaterThan(settled);
  });

  it('clears on an account change and discards a response that was asked of the previous one', async () => {
    const fake = new FakeApiClient({ batchJobs: [], bridgeHeld: held(), bridgeSummary: summary() });
    const { host, store } = (view = await mountBatches(fake));
    expect(text(surface(host, 'bridge-held'))).toContain('3 running');

    // The next owner's read is held; the previous owner's answer is still on its way.
    fake.gateReads = true;
    fake.bridgeHeldResult = held({ running: 9, entries: [] });
    fake.session = { ...DEFAULT_SESSION, userId: 'user-B', email: 'b@x.test' };
    await store.bootstrap();
    await flush();
    store.go('batches');
    await flush();
    // Nothing of the first owner's band is on screen while the next one's read is out.
    expect(store.state.bridgeHeld.data).toBeNull();
    expect(text(surface(host, 'bridge-held'))).not.toContain('3 running');
    fake.openGate();
    fake.openGate();
    await flush();
    expect(store.state.bridgeHeld.data?.running).toBe(9);
  });

  it('counts only what the held read says: a released running job is a row of the table, not of the band', async () => {
    const { host } = await mount({
      // Two running bridged jobs: one the bridge still holds, one whose claim the release window
      // closed. Only the first is in the held read.
      batchJobs: [bridged('held-1'), bridged('released-1', { claimOpen: false })],
      bridgeHeld: held({
        running: 1,
        awaiting: 0,
        unboundedRunning: 0,
        entries: [heldEntry({ running: 1 })],
      }),
      bridgeSummary: summary(),
    });
    expect(rowsOf(host).map((r) => r.dataset['batchJob'])).toEqual(['held-1', 'released-1']);
    expect(rowFor(host, 'released-1').textContent).toContain('In progress');
    const band = text(surface(host, 'bridge-held'));
    expect(band).toContain('1 running');
    expect(band).not.toContain('2 running');
  });
});

describe('when the surfaces show (9.6)', () => {
  const NOTHING = held({
    running: 0,
    awaiting: 0,
    oldestRunningAt: null,
    reservedCeilingMicros: 0,
    unboundedRunning: 0,
    entries: [],
  });
  const surfacesOf = (host: HTMLElement): string[] =>
    ['bridge-held', 'bridge-wait', 'bridge-cost', 'bridge-no-activity'].filter(
      (id) => byTestId(host, id) !== null,
    );

  it('collapses to one sentence once both reads report no bridge activity', async () => {
    const { host } = await mount({
      batchJobs: [job('api-1')],
      bridgeHeld: NOTHING,
      bridgeSummary: summary({ entries: [] }),
    });
    expect(surfacesOf(host)).toEqual(['bridge-no-activity']);
    expect(text(byTestId(host, 'bridge-no-activity')!)).toBe('No bridged requests in this range.');
    // The table and the controls are what they were.
    expect(rowsOf(host)).toHaveLength(1);
    expect(byTestId(host, 'bridge-range')).not.toBeNull();
  });

  it('shows all three for any held job, and for any bridged job in the range', async () => {
    for (const bridgeHeld of [
      { ...NOTHING, running: 1 },
      { ...NOTHING, awaiting: 1 },
      { ...NOTHING, betweenEntries: 1 },
    ]) {
      const m = await mount({
        batchJobs: [],
        bridgeHeld,
        bridgeSummary: summary({ entries: [] }),
      });
      expect(surfacesOf(m.host), JSON.stringify(bridgeHeld)).toEqual([
        'bridge-held',
        'bridge-wait',
        'bridge-cost',
      ]);
      m.dispose();
      view = undefined;
    }
    // A job submitted in the range that never completed still is bridge activity.
    const inRange = await mount({
      batchJobs: [],
      bridgeHeld: NOTHING,
      bridgeSummary: summary({ entries: [waitEntry({ completed: 0, open: 0, failed: 1 })] }),
    });
    expect(surfacesOf(inRange.host)).toEqual(['bridge-held', 'bridge-wait', 'bridge-cost']);
  });

  it('never collapses a read that failed or is still loading, each showing its own state', async () => {
    const failing = new FakeApiClient({
      batchJobs: [],
      bridgeHeld: NOTHING,
      bridgeSummary: summary({ entries: [] }),
    });
    failing.bridgeSummaryFailure = new ApiError(500, 'Internal', 'summary read failed');
    const failed = (view = await mountBatches(failing));
    expect(surfacesOf(failed.host)).toEqual(['bridge-held', 'bridge-wait', 'bridge-cost']);
    expect(text(surface(failed.host, 'bridge-wait'))).toContain('Bridged wait couldn’t be loaded.');
    expect(text(surface(failed.host, 'bridge-held'))).toContain('Nothing is held');
    failed.dispose();
    view = undefined;

    const loading = new FakeApiClient({
      batchJobs: [],
      bridgeHeld: NOTHING,
      bridgeSummary: summary({ entries: [] }),
    });
    const waiting = (view = await mountBatches(loading, {
      arrive: () => {
        loading.gateReads = true;
      },
    }));
    expect(surfacesOf(waiting.host)).toEqual(['bridge-held', 'bridge-wait', 'bridge-cost']);
    expect(text(surface(waiting.host, 'bridge-held'))).toContain('Loading held jobs');
    loading.openGate();
    loading.openGate();
    await flush();
    expect(surfacesOf(waiting.host)).toEqual(['bridge-no-activity']);
  });

  it('hides all three on the API filter, whatever the reads say', async () => {
    const { host } = await mount({
      batchJobs: [],
      bridgeHeld: held(),
      bridgeSummary: summary(),
    });
    expect(surfacesOf(host)).toContain('bridge-held');
    await choose(host, 'API');
    expect(surfacesOf(host)).toEqual([]);
  });

  it('keeps the surfaces in the cards’ grid class, with no inline grid template or fixed width', async () => {
    const { host } = await mount({ batchJobs: [], bridgeHeld: held(), bridgeSummary: summary() });
    const cards = surface(host, 'bridge-surfaces').querySelector('.rs-bridge-cards')!;
    expect(cards.classList.contains('rs-grid-2')).toBe(true);
    const html =
      surface(host, 'bridge-surfaces').outerHTML + surface(host, 'batch-controls').outerHTML;
    expect(html).not.toMatch(/grid-template-columns/);
    expect(html).not.toMatch(/(?<!max-)(?:min-)?width:\s*\d{3,}px/);
    // The order the page reads in: controls, band, the two cards, then the table.
    const order = [
      host.querySelector('.rs-batch-controls'),
      byTestId(host, 'bridge-held'),
      byTestId(host, 'bridge-wait'),
      byTestId(host, 'bridge-cost'),
      host.querySelector('.rs-table-batches'),
    ];
    for (let i = 1; i < order.length; i += 1) {
      expect(
        order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING,
        `surface ${String(i)} follows surface ${String(i - 1)}`,
      ).toBeTruthy();
    }
  });
});

describe('a store’s stale bridge reads, as the page states them', () => {
  it('reads each surface from its own slice', async () => {
    const { host, store } = await mount({
      batchJobs: [],
      bridgeHeld: held(),
      bridgeSummary: summary(),
    });
    // A failed refresh of the summary leaves the held band alone.
    store.setState('bridgeSummary', 'error', 'summary read failed');
    await flush();
    expect(text(surface(host, 'bridge-held'))).not.toContain('stale');
    expect(text(surface(host, 'bridge-wait'))).toContain('stale');
    expect(text(surface(host, 'bridge-cost'))).toContain('stale');
  });
});
