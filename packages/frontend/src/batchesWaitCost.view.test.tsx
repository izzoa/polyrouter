/**
 * The Batches page's Wait by entry and cost cards (add-bridge-dashboard tasks 9.3, 9.4;
 * dashboard-core "The Batches page reports bridged wait by entry", "…compares recorded bridged
 * cost with a labelled synchronous estimate" and "Undelivered bridged spend is stated apart from
 * the comparison").
 *
 * The wait card reports what polyrouter observed, and the tail the percentiles cannot show. The
 * cost card draws two figures and leaves the reader to weigh them: it states no difference,
 * ratio, share or direction, and no status colour touches a figure.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './data/api';
import { STALE_AFTER_MS } from './data/staleness';
import { FakeApiClient, type FakeOptions } from './test/fakeClient';
import {
  buttonNamed,
  buttonsNamed,
  byTestId,
  flush,
  held,
  mountBatches,
  summary,
  surface,
  text,
  waitEntry,
  type BatchesView,
  type SummaryParts,
} from './test/batchesHarness';

const css = readFileSync(join(import.meta.dirname, 'styles.css'), 'utf8');

let view: BatchesView | undefined;
let sheet: HTMLStyleElement;

beforeEach(() => {
  sheet = document.createElement('style');
  sheet.textContent = css;
  document.head.appendChild(sheet);
});

afterEach(() => {
  view?.dispose();
  view = undefined;
  sheet.remove();
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('data-theme');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function mount(
  parts: SummaryParts | null,
  options: FakeOptions = {},
  extra: Parameters<typeof mountBatches>[1] = {},
): Promise<BatchesView> {
  const fake = new FakeApiClient({
    batchJobs: [],
    bridgeHeld: held(),
    ...(parts === null ? {} : { bridgeSummary: summary(parts) }),
    ...options,
  });
  view = await mountBatches(fake, extra);
  return view;
}

const wait = (host: HTMLElement): HTMLElement => surface(host, 'bridge-wait');
const cost = (host: HTMLElement): HTMLElement => surface(host, 'bridge-cost');
const rowsOf = (card: HTMLElement): HTMLElement[] => [
  ...card.querySelectorAll<HTMLElement>('[data-testid="bridge-wait-row"]'),
];
/** A row's figures by their visible labels: a figure with no value is absent. */
const figuresOf = (row: HTMLElement): Record<string, string> =>
  Object.fromEntries(
    [...row.querySelectorAll<HTMLElement>('.rs-wait-value')]
      .filter((v) => v.querySelector('.rs-wait-label') !== null)
      .map((v) => [
        text(v.querySelector('.rs-wait-label')!),
        text(v.querySelector('.bridge-figure')!),
      ]),
  );

describe('Wait by entry (9.3)', () => {
  it('reads a populated entry’s turns and its tail, with the column labels', async () => {
    const { host } = await mount({ entries: [waitEntry()] });
    const card = wait(host);
    expect(text(card)).toContain('Wait by entry');
    const [row] = rowsOf(card);
    expect(figuresOf(row!)).toEqual({
      Turns: '41',
      p50: '38m',
      p90: '2h 4m',
      Longest: '6h 2m',
    });
    expect(text(row!.querySelector('.rs-wait-tail')!)).toBe(
      '2 open · oldest 2h 14m · 1 failed · 0 expired',
    );
    // The head names the columns for the eye, and each figure names itself for a reader.
    const head = card.querySelector('.rs-wait-head')!;
    expect([...head.children].map(text)).toEqual(['Entry', 'Turns', 'p50', 'p90', 'Longest']);
    expect(head.getAttribute('aria-hidden')).toBe('true');
    // The entry is a cut identifier with its whole name for a title, and says which provider
    // and tier it is, so two entries of one model are told apart.
    const entry = row!.querySelector<HTMLElement>('.rs-wait-entry')!;
    expect(entry.title).toBe('claude-sonnet-5.5 · Anthropic · tier batch');
    expect([...entry.querySelectorAll('.cell-id')].map(text)).toEqual([
      'claude-sonnet-5.5',
      'Anthropic · tier batch',
    ]);
    // What is measured, over which jobs.
    expect(text(card)).toContain(
      'Completed turns only, as polyrouter observed them, for jobs submitted in the last 7 days.',
    );
  });

  it('draws no percentile below the minimum sample, neither a dash nor a zero', async () => {
    const { host } = await mount({
      entries: [waitEntry({ completed: 7, p50S: null, p90S: null, maxS: 9 * 3600 + 60 })],
    });
    const [row] = rowsOf(wait(host));
    expect(figuresOf(row!)).toEqual({ Turns: '7', Longest: '9h 1m' });
    const slots = [...row!.querySelectorAll<HTMLElement>('.rs-wait-value')];
    // The slots exist, so the columns stay aligned, and hold no figure.
    expect(slots).toHaveLength(4);
    expect(slots.map((s) => text(s))).toEqual(['Turns7', '', '', 'Longest9h 1m']);
    expect(text(row!)).toContain('too few turns for percentiles');
    expect(text(row!)).not.toMatch(/—|\bp50\b.*0|\bp90\b.*0/);
  });

  it('reads waits of 45 seconds, 38 minutes and 6 hours 2 minutes in the page’s duration format', async () => {
    const { host } = await mount({
      entries: [waitEntry({ p50S: 45, p90S: 38 * 60, maxS: 6 * 3600 + 2 * 60 })],
    });
    expect(figuresOf(rowsOf(wait(host))[0]!)).toMatchObject({
      p50: '45s',
      p90: '38m',
      Longest: '6h 2m',
    });
  });

  it('counts an entry’s deadline cuts in words beside its failures, and says nothing when there are none', async () => {
    const { host } = await mount({
      entries: [
        waitEntry({ deadlineCut: 3, failed: 1, expired: 0 }),
        waitEntry({ modelId: 'model-2', modelLabel: 'gpt-6.2-sol', providerLabel: 'OpenAI' }),
      ],
    });
    const [cut, none] = rowsOf(wait(host));
    expect(text(cut!.querySelector('.rs-wait-tail')!)).toBe(
      '2 open · oldest 2h 14m · 1 failed · 0 expired · 3 cut at their deadline',
    );
    // Never inside a percentile: the figures are the entry's own.
    expect(figuresOf(cut!)).toMatchObject({ p50: '38m', p90: '2h 4m' });
    expect(text(none!)).not.toContain('deadline');
  });

  it('states an empty range, and leaves the held band as it is', async () => {
    const { host } = await mount({ entries: [] }, { bridgeHeld: held() });
    expect(text(wait(host))).toContain('No bridged turns in this range.');
    expect(rowsOf(wait(host))).toHaveLength(0);
    expect(text(surface(host, 'bridge-held'))).toContain('3 running');
  });

  it('says a capped list shows the entries with the most turns', async () => {
    const { host } = await mount({ entries: [waitEntry()], truncated: true });
    expect(text(wait(host))).toContain('Showing the 50 entries with the most turns.');
    const full = await (async () => {
      view?.dispose();
      return mount({ entries: [waitEntry()], truncated: false });
    })();
    expect(text(wait(full.host))).not.toContain('Showing the 50 entries');
  });

  it('keeps every value under its visible label in a record, below the stack width', async () => {
    const { host } = await mount({ entries: [waitEntry()] });
    const [row] = rowsOf(wait(host));
    // Each value carries its own label in the DOM: hidden under the column head, shown in a record.
    const pairs = [...row!.querySelectorAll<HTMLElement>('.rs-wait-value')].map((v) => [
      text(v.querySelector('.rs-wait-label')!),
      text(v.querySelector('.bridge-figure')!),
    ]);
    expect(pairs).toEqual([
      ['Turns', '41'],
      ['p50', '38m'],
      ['p90', '2h 4m'],
      ['Longest', '6h 2m'],
    ]);
    // The record form is the stylesheet's, at the shared stack width: the head goes, the row
    // is a flex line whose entry takes its own, and the labels are shown.
    const flat = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const record = /@container rs-bridge \(width < 640px\) \{([\s\S]*?)\n\}/.exec(flat)?.[1] ?? '';
    expect(record).toMatch(/\.rs-wait-head \{\s*display: none;/);
    expect(record).toMatch(/\.rs-wait-row \{\s*display: flex;/);
    expect(record).toMatch(/\.rs-wait-entry \{\s*flex: 1 1 100%;/);
    expect(record).toMatch(/\.rs-wait-label \{\s*position: static;/);
    expect(flat).toMatch(/\.rs-bridge \{[^}]*container-name: rs-bridge;/);
  });

  it('shows a labelled skeleton while loading', async () => {
    const fake = new FakeApiClient({
      batchJobs: [],
      bridgeHeld: held(),
      bridgeSummary: summary(),
    });
    const m = (view = await mountBatches(fake, {
      arrive: () => {
        fake.gateReads = true;
      },
    }));
    const card = wait(m.host);
    expect(card.getAttribute('aria-busy')).toBe('true');
    expect(text(card)).toContain('Loading bridged wait');
    expect(card.querySelectorAll('.fig-skel').length).toBeGreaterThan(0);
    expect(text(card)).not.toMatch(/—|No bridged turns|Turns/);
    fake.openGate();
    fake.openGate();
    await flush();
    expect(card.getAttribute('aria-busy')).toBeNull();
    expect(rowsOf(card)).toHaveLength(1);
  });

  it('removes its figures when its first read fails, and Retry reads again and keeps focus on the card', async () => {
    const fake = new FakeApiClient({
      batchJobs: [],
      bridgeHeld: held(),
      bridgeSummary: summary(),
    });
    fake.bridgeSummaryFailure = new ApiError(500, 'Internal', 'summary read failed');
    const m = (view = await mountBatches(fake));
    const card = wait(m.host);
    expect(text(card)).toContain('Bridged wait couldn’t be loaded.');
    expect(text(card)).toContain('Routing is unaffected.');
    expect(text(card)).not.toMatch(/No bridged turns|Turns/);
    expect(rowsOf(card)).toHaveLength(0);

    fake.bridgeSummaryFailure = null;
    buttonNamed(card, 'Retry').click();
    await flush();
    expect(rowsOf(card)).toHaveLength(1);
    expect(document.activeElement).toBe(card);
  });

  it('keeps its figures and reads stale once its snapshot is older than 45 seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { host } = await mount({ entries: [waitEntry()] });
    const card = wait(host);
    expect(text(card)).not.toContain('stale');
    await vi.advanceTimersByTimeAsync(STALE_AFTER_MS + 2_000);
    await flush();
    expect(text(card)).toMatch(/as of \d\d:\d\d · stale/);
    expect(rowsOf(card)).toHaveLength(1);
    expect(buttonsNamed(card, 'Retry')).toHaveLength(1);
  });

  it('never calls a card stale between two reads that succeed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { host } = await mount(
      { entries: [waitEntry()] },
      {},
      {
        live: true,
        prepare: (store) =>
          store.setStreamFactory(() => ({
            onerror: null,
            addEventListener: () => undefined,
            close: () => undefined,
          })),
      },
    );
    // Five minutes in steps of a second and a half: the summary's own poll keeps its figures
    // younger than the age at which a figure is called stale.
    for (let t = 0; t < 300_000; t += 1_500) {
      await vi.advanceTimersByTimeAsync(1_500);
      for (const id of ['bridge-held', 'bridge-wait', 'bridge-cost']) {
        expect(text(surface(host, id)), `${id} at ${String(t)}ms`).not.toContain('stale');
      }
    }
  });

  it('drops an older range’s answer, and leaves the global range alone', async () => {
    const fake = new FakeApiClient({
      batchJobs: [],
      bridgeHeld: held(),
      bridgeSummary: summary({ entries: [waitEntry({ completed: 41 })] }),
    });
    const m = (view = await mountBatches(fake));
    m.store.setRange('30d');
    const real = fake.bridgeSummary.bind(fake);
    const pending: { range: { from: string; to: string }; land: () => void }[] = [];
    vi.spyOn(fake, 'bridgeSummary').mockImplementation((range) => {
      fake.bridgeSummaryResult = summary({
        entries: [
          waitEntry({
            completed: Date.parse(range.to) - Date.parse(range.from) > 2 * 86_400_000 ? 77 : 5,
          }),
        ],
      });
      const answer = real(range);
      return new Promise((resolve) => {
        pending.push({ range, land: () => resolve(answer) });
      });
    });
    const group = m.host.querySelector<HTMLElement>('[data-testid="bridge-range"]')!;
    // The 7-day read is asked for again, then the 24-hour one.
    void m.store.loadBridgeSummary('7d');
    await flush();
    buttonNamed(group, '24h').click();
    await flush();
    expect(pending).toHaveLength(2);
    // The 24-hour answer lands first, then the 7-day answer, late.
    pending[1]!.land();
    await flush();
    pending[0]!.land();
    await flush();
    const card = wait(m.host);
    expect(figuresOf(rowsOf(card)[0]!)['Turns']).toBe('5');
    expect(text(card)).not.toContain('77');
    expect(text(card)).toContain('24h');
    expect(text(card)).toContain('last 24 hours');
    expect(buttonNamed(group, '24h').getAttribute('aria-pressed')).toBe('true');
    // The Observe range is the page's own business, not the cards'.
    expect(m.store.state.range).toBe('30d');
    expect(m.store.state.bridgeSummary.range).toBe('24h');
  });
});

describe('the cost card (9.4)', () => {
  const FIGURES: SummaryParts = {
    entries: [waitEntry()],
    economics: {
      turns: 38,
      paidMicros: 4_231_000,
      syncEstimateMicros: 3_104_000,
      notCompared: { noSynchronousRate: 2, unknownOrEstimated: 1 },
      onEstimatedRates: 0,
    },
    undelivered: { resultJobs: 2, resultMicros: 62_000, noResultJobs: 1, noResultMicros: 3_100 },
  };

  it('draws two figures side by side, the estimate marked in Ink 3', async () => {
    const { host } = await mount(FIGURES);
    const card = cost(host);
    const paid = byTestId(card, 'bridge-cost-paid')!;
    const estimate = byTestId(card, 'bridge-cost-estimate')!;
    expect(text(paid)).toBe('$4.2310');
    expect(text(estimate)).toBe('$3.1040 · est.');
    expect(text(paid.previousElementSibling!)).toBe('Recorded batch cost');
    expect(text(estimate.previousElementSibling!)).toBe(
      'Same tokens at synchronous rates (estimate)',
    );
    // The marker is its own Ink 3 unit; the figure itself keeps its slot's ink.
    const marker = [...estimate.querySelectorAll<HTMLElement>('span')].find(
      (s) => text(s) === '· est.',
    )!;
    expect(marker.style.color).toBe('var(--text3)');
    expect(text(card)).not.toMatch(/[~≈]/);
    expect(text(card)).toContain('38 turns compared');
    expect(text(card)).toContain('3 not compared');
    expect(text(card)).toContain('Cost and a synchronous estimate');
  });

  it('names the turns not compared with both reasons', async () => {
    const { host } = await mount(FIGURES);
    const words = text(cost(host));
    expect(words).toContain('2 have no synchronous rate recorded');
    expect(words).toContain('1 has usage or a rate that is unknown or estimated');
  });

  it('reads a deployment whose every job predates the snapshot as one that cannot be compared', async () => {
    const { host } = await mount({
      entries: [waitEntry()],
      economics: {
        turns: 0,
        paidMicros: 0,
        syncEstimateMicros: 0,
        notCompared: { noSynchronousRate: 6, unknownOrEstimated: 0 },
        onEstimatedRates: 0,
      },
    });
    const card = cost(host);
    expect(byTestId(card, 'bridge-cost-paid')).toBeNull();
    expect(byTestId(card, 'bridge-cost-estimate')).toBeNull();
    const words = text(card);
    expect(words).toContain('No turn in this range could be compared.');
    expect(words).toContain('6 not compared');
    expect(words).toContain('6 have no synchronous rate recorded');
    expect(words).not.toContain('unknown or estimated');
    // With nothing compared there is no method to caption.
    expect(words).not.toContain('Same token counts');
  });

  it('discloses the turns priced on an estimated rate', async () => {
    const { host } = await mount({
      ...FIGURES,
      economics: { ...FIGURES.economics, onEstimatedRates: 4 },
    });
    expect(text(cost(host))).toContain('4 of the turns used an estimated rate');
    view?.dispose();
    const none = await mount(FIGURES);
    expect(text(cost(none.host))).not.toContain('estimated rate');
  });

  it('states its method and its limit', async () => {
    const { host } = await mount(FIGURES);
    const words = text(cost(host));
    expect(words).toContain('the cache reads and writes each turn recorded');
    expect(words).toContain('synchronous rates when the job was submitted');
    expect(words).toContain('its own cache behaviour');
    expect(words).toContain('this is an estimate, not what those turns would have cost');
  });

  it('reads an empty range as having no completed turn', async () => {
    const { host } = await mount({ entries: [] });
    expect(text(cost(host))).toContain('No completed bridged turns in this range.');
    expect(byTestId(cost(host), 'bridge-cost-paid')).toBeNull();
  });

  it('carries only recorded money: a reserved ceiling never enters it', async () => {
    const { host } = await mount(FIGURES, {
      bridgeHeld: held({ reservedCeilingMicros: 840_000 }),
    });
    expect(text(surface(host, 'bridge-held'))).toContain('≤ $0.84');
    const words = text(cost(host));
    expect(words).not.toMatch(/reserved|≤|\$0\.84|\$0\.8/);
    // Only the four recorded amounts are on the card.
    expect(words.match(/<?\$\d+\.\d+/g)).toEqual(['$4.2310', '$3.1040', '$0.0620', '$0.0031']);
  });

  it('states no difference, ratio, share, direction or verdict, and paints no figure green or red', async () => {
    const FORBIDDEN = /saved|savings|cheaper|discount|difference|mistake|claim|[~≈↑↓]|%|\bvs\b/i;
    const STATES: [string, SummaryParts | null][] = [
      ['compared', FIGURES],
      ['estimated rates', { ...FIGURES, economics: { ...FIGURES.economics, onEstimatedRates: 4 } }],
      ['empty', { entries: [] }],
      [
        'none compared',
        {
          economics: {
            turns: 0,
            paidMicros: 0,
            syncEstimateMicros: 0,
            notCompared: { noSynchronousRate: 3, unknownOrEstimated: 1 },
            onEstimatedRates: 0,
          },
        },
      ],
      ['nothing undelivered', { ...FIGURES, undelivered: {} }],
    ];
    // A status token's colour, resolved the way an element asks for it.
    const statusColours = (): Set<string> => {
      const probe = document.createElement('i');
      document.body.append(probe);
      const out = new Set<string>();
      for (const token of [
        '--green',
        '--green-text',
        '--red',
        '--red-text',
        '--amber',
        '--amber-text',
      ]) {
        probe.style.color = `var(${token})`;
        out.add(getComputedStyle(probe).color);
        out.add(`var(${token})`);
      }
      probe.remove();
      return out;
    };
    for (const theme of ['light', 'dark'] as const) {
      for (const [name, parts] of STATES) {
        const m = await mount(parts);
        if (theme === 'dark') m.store.toggleTheme();
        await flush();
        const card = cost(m.host);
        expect(card.innerHTML.match(/\.1270/), `${name}: a computed gap`).toBeNull();
        expect(text(card), `${theme} ${name}`).not.toMatch(FORBIDDEN);
        const bad = statusColours();
        for (const el of [card, ...card.querySelectorAll<HTMLElement>('*')]) {
          expect(
            bad.has(getComputedStyle(el).color),
            `${theme} ${name}: <${el.tagName}> colour`,
          ).toBe(false);
          expect(el.getAttribute('style') ?? '', `${theme} ${name}: inline colour`).not.toMatch(
            /--(?:green|red)/,
          );
        }
        m.dispose();
        view = undefined;
        document.documentElement.removeAttribute('data-theme');
      }
    }
  });

  it('states the spend on answers no agent received in two lines, apart from the comparison', async () => {
    const { host } = await mount(FIGURES);
    const card = cost(host);
    const section = [...card.querySelectorAll<HTMLElement>('[role="group"]')].find((g) =>
      /Charged for answers no agent received/.test(text(g)),
    )!;
    expect(section).toBeDefined();
    const lines = [...section.querySelectorAll('[data-testid="bridge-undelivered-line"]')].map(
      text,
    );
    expect(lines).toEqual([
      'Result never collected 2 jobs $0.0620',
      'Charged without a result, at an estimate 1 job $0.0031',
    ]);
    // The comparison is outside it, and is not changed by it.
    expect(section.contains(byTestId(card, 'bridge-cost-paid'))).toBe(false);
    const figures = (): string[] => [
      text(byTestId(card, 'bridge-cost-paid')!),
      text(byTestId(card, 'bridge-cost-estimate')!),
    ];
    const before = figures();
    expect(before).toEqual(['$4.2310', '$3.1040 · est.']);
    // Other undelivered numbers, the same comparison.
    const m = view!;
    m.fake.bridgeSummaryResult = summary({
      ...FIGURES,
      undelivered: {
        resultJobs: 9,
        resultMicros: 900_000,
        noResultJobs: 4,
        noResultMicros: 50_000,
      },
    });
    await m.store.loadBridgeSummary('7d');
    await flush();
    expect(text(section)).toContain('9 jobs $0.9000');
    expect(figures()).toEqual(before);
  });

  it('says nothing to report when both lines are zero, and keeps the wording blameless', async () => {
    const { host } = await mount({ ...FIGURES, undelivered: {} });
    const section = [...cost(host).querySelectorAll<HTMLElement>('[role="group"]')].find((g) =>
      /Charged for answers no agent received/.test(text(g)),
    )!;
    expect([...section.children].map(text)).toEqual([
      'Charged for answers no agent received',
      'None in this range.',
    ]);
    expect(section.querySelectorAll('[data-testid="bridge-undelivered-line"]')).toHaveLength(0);
    const filled = await mount(FIGURES);
    const words = text(cost(filled.host));
    expect(words).toContain('no agent received');
    expect(words).not.toMatch(/mistake|claim/i);
  });

  it('shows the undelivered section even when no turn could be compared', async () => {
    const { host } = await mount({
      entries: [waitEntry({ completed: 0 })],
      undelivered: { noResultJobs: 1, noResultMicros: 3_100 },
    });
    const words = text(cost(host));
    expect(words).toContain('No completed bridged turns in this range.');
    expect(words).toContain('Charged without a result, at an estimate 1 job $0.0031');
  });

  it('shows a labelled skeleton, a failure with Retry, and an aged snapshot', async () => {
    const fake = new FakeApiClient({
      batchJobs: [],
      bridgeHeld: held(),
      bridgeSummary: summary(FIGURES),
    });
    const m = (view = await mountBatches(fake, {
      arrive: () => {
        fake.gateReads = true;
      },
    }));
    const card = cost(m.host);
    expect(card.getAttribute('aria-busy')).toBe('true');
    expect(text(card)).toContain('Loading bridge cost');
    expect(text(card)).not.toMatch(/\$|No completed/);
    fake.openGate();
    fake.openGate();
    await flush();
    expect(text(card)).toContain('$4.2310');

    // A refresh that fails keeps the figures, marked stale at the snapshot's own time.
    const at = text(surface(m.host, 'bridge-held')).match(/read (\d\d:\d\d)/)?.[1];
    fake.gateReads = false;
    fake.bridgeSummaryFailure = new ApiError(500, 'Internal', 'summary read failed');
    await m.store.loadBridgeSummary('7d');
    await flush();
    expect(text(card)).toContain('$4.2310');
    expect(text(card)).toMatch(/as of \d\d:\d\d · stale/);
    expect(at).toBeDefined();
    expect(buttonsNamed(card, 'Retry')).toHaveLength(1);
  });

  it('removes its figures when its first read fails', async () => {
    const fake = new FakeApiClient({
      batchJobs: [],
      bridgeHeld: held(),
      bridgeSummary: summary(FIGURES),
    });
    fake.bridgeSummaryFailure = new ApiError(500, 'Internal', 'summary read failed');
    const m = (view = await mountBatches(fake));
    const card = cost(m.host);
    expect(text(card)).toContain('Bridge cost couldn’t be loaded.');
    expect(text(card)).toContain('Routing is unaffected.');
    expect(text(card)).not.toMatch(/\$|None in this range|No completed/);
    fake.bridgeSummaryFailure = null;
    buttonNamed(card, 'Retry').click();
    await flush();
    expect(text(card)).toContain('$4.2310');
    expect(document.activeElement).toBe(card);
  });
});
