/** zero-cost-unbilled-errors: the Requests table cell and the inspector's usage-and-cost
 * block, rendered through the real App from the fake API. The view-model rules are
 * unit-tested in data/analytics.test.ts; this asserts they actually reach the screen.
 *
 * adopt-figure-states (tasks 2.2, 2.3): the same surfaces in the figure-state vocabulary.
 * The retired `~` is gone; `· est.` marks an estimated price on the money and `· est. usage`
 * an estimated count on the tokens, and each part of a figure is drawn in its own tone:
 * `free` green, `· est.`, `· est. usage` and `unpriced` Ink 3, both not-billed halves Ink 2,
 * and an amount or the `$0` before `free` with no colour of its own (the slot's Ink). */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { NOT_BILLED_NOTE } from './data/analytics';
import type { RequestRow } from './data/api';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { buildRequestRows, FakeApiClient } from './test/fakeClient';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

const BASE = buildRequestRows(1)[0]!;

/** Named rows, newest first — the listing renders them in this order. The not-billed rows
 * sit at indexes 2 and 3 so a pass cannot come from the first row alone. */
function fixtures(): Record<string, RequestRow> {
  const at = (n: number): string =>
    new Date(Date.parse('2026-10-27T12:00:00Z') - n * 1000).toISOString();
  const shared: Partial<RequestRow> = {
    status: 'error',
    escalated: false,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cacheReadPriceSnapshot: null,
    cacheWritePriceSnapshot: null,
    attemptFailures: null,
    hasBodies: false,
    errorKind: 'unavailable',
    errorStatus: null,
    errorMessage: null,
    errorRequestId: null,
    errorMarkers: null,
  };
  return {
    paid: {
      ...BASE,
      ...shared,
      id: 'r-paid',
      createdAt: at(0),
      status: 'success',
      cost: 0.0042,
      billed: true,
      usageEstimated: false,
      priceEstimated: false,
      priceSource: 'bundled',
      attemptCostMicros: 0,
      errorKind: null,
    },
    legacy: {
      ...BASE,
      ...shared,
      id: 'r-legacy',
      createdAt: at(1),
      cost: 0.0042,
      billed: null,
      usageEstimated: true,
      priceEstimated: false,
      priceSource: 'bundled',
      attemptCostMicros: 0,
    },
    notBilled: {
      ...BASE,
      ...shared,
      id: 'r-field',
      createdAt: at(2),
      inputTokens: 54_040,
      outputTokens: 0,
      inputPriceSnapshot: 2,
      outputPriceSnapshot: 8,
      cost: 0,
      billed: false,
      usageEstimated: true,
      priceEstimated: true,
      priceSource: 'native_family',
      attemptCostMicros: 0,
    },
    notBilledParent: {
      ...BASE,
      ...shared,
      id: 'r-parent',
      createdAt: at(3),
      cost: 0,
      billed: false,
      usageEstimated: true,
      priceEstimated: false,
      priceSource: 'bundled',
      attemptCostMicros: 1_500,
    },
  };
}

/** One row per figure state the cost cell can draw (adopt-figure-states design Risk 2),
 * newest first. Every one is billed and successful unless its state needs otherwise. */
function stateFixtures(): RequestRow[] {
  const at = (n: number): string =>
    new Date(Date.parse('2026-10-27T13:00:00Z') - n * 1000).toISOString();
  const ok: Partial<RequestRow> = {
    status: 'success',
    escalated: false,
    billed: true,
    usageEstimated: false,
    priceEstimated: false,
    priceSource: 'bundled',
    attemptCostMicros: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cacheReadPriceSnapshot: null,
    cacheWritePriceSnapshot: null,
    attemptFailures: null,
    hasBodies: false,
    batchId: null,
    priceMode: null,
  };
  const free: Partial<RequestRow> = { cost: 0, inputPriceSnapshot: 0, outputPriceSnapshot: 0 };
  return [
    { ...BASE, ...ok, ...free, id: 's-free', createdAt: at(0) },
    {
      ...BASE,
      ...ok,
      ...free,
      id: 's-free-listed',
      createdAt: at(1),
      priceSource: 'listed',
      priceEstimated: true,
    },
    { ...BASE, ...ok, id: 's-unpriced', createdAt: at(2), cost: null, priceSource: null },
    { ...BASE, ...ok, id: 's-speck', createdAt: at(3), cost: 0.00004 },
    {
      ...BASE,
      ...ok,
      id: 's-estimated',
      createdAt: at(4),
      cost: 0.0042,
      priceSource: 'native_family',
      priceEstimated: true,
    },
    { ...BASE, ...ok, id: 's-usage', createdAt: at(5), cost: 0.0042, usageEstimated: true },
    {
      ...BASE,
      ...ok,
      id: 's-not-billed',
      createdAt: at(6),
      status: 'error',
      cost: 0,
      billed: false,
      usageEstimated: true,
      priceEstimated: true,
      priceSource: 'native_family',
    },
  ];
}

interface Harness {
  host: HTMLElement;
  store: AppStore;
  dispose: () => void;
}

async function mountRequests(rows: RequestRow[]): Promise<Harness> {
  const store = createAppStore(new FakeApiClient({ requestRows: rows }));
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
    .find((e) => e.textContent?.trim() === 'Requests')
    ?.click();
  await flush();
  return {
    host,
    store,
    dispose: () => {
      dispose();
      host.remove();
    },
  };
}

const costCell = (btn: HTMLElement): string => {
  const cell = [...btn.querySelectorAll<HTMLElement>('.rs-cell')].find(
    (c) => c.querySelector('.rs-cell-label')?.textContent === 'Cost',
  );
  return (cell?.textContent ?? '').replace(
    cell?.querySelector('.rs-cell-label')?.textContent ?? '',
    '',
  );
};

/** A cell's value element, found by its field label. */
function cellValue(btn: HTMLElement, label: string): HTMLElement {
  const cell = [...btn.querySelectorAll<HTMLElement>('.rs-cell')].find(
    (c) => c.querySelector('.rs-cell-label')?.textContent === label,
  );
  const value = cell?.querySelector<HTMLElement>(':scope > :not(.rs-cell-label)');
  if (!value) throw new Error(`no ${label} cell`);
  return value;
}

/** A rendered figure's parts: each `FigureText` unit's text and its OWN inline colour
 * (`''` when it has none and inherits the slot's ink). */
const partsOf = (figure: HTMLElement): [string, string][] =>
  [...figure.querySelectorAll<HTMLElement>(':scope > span')].map((p) => [
    p.textContent ?? '',
    p.style.color,
  ]);

/** The `· est. usage` marker inside a tokens figure, or null. */
const usageMarker = (figure: HTMLElement): HTMLElement | null =>
  [...figure.querySelectorAll<HTMLElement>('span')].find(
    (s) => s.textContent === '· est. usage' && s.children.length === 0,
  ) ?? null;

describe('not-billed requests on screen (zero-cost-unbilled-errors)', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  it('the table cost cell reads `$0 · not billed` only where billed is false and no attempt cost exists', async () => {
    const f = fixtures();
    h = await mountRequests([f.paid!, f.legacy!, f.notBilled!, f.notBilledParent!]);
    const buttons = [...h.host.querySelectorAll<HTMLElement>('button.req-row')];
    expect(buttons).toHaveLength(4);
    expect(buttons.map(costCell)).toEqual([
      '$0.0042',
      // legacy (billed null) row whose USAGE was estimated, at an exact price: its money is
      // unmarked, and its tokens cell carries the usage marker (adopt-figure-states D3)
      '$0.0042',
      '$0 · not billed',
      '$0.0015', // not-billed parent whose superseded cheap call cost real money
    ]);
    expect(buttons.map(costCell).join(' ')).not.toContain('~');
    // The usage estimate lives on the tokens cell, never on the cost cell.
    expect(buttons.map((b) => usageMarker(cellValue(b, 'Tokens')) !== null)).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });

  it('the inspector notes the served call was not billed, keeping tokens and est. price rows', async () => {
    const f = fixtures();
    h = await mountRequests([f.paid!, f.legacy!, f.notBilled!, f.notBilledParent!]);
    const buttons = [...h.host.querySelectorAll<HTMLElement>('button.req-row')];
    buttons[2]!.click();
    await flush();
    const drawer = h.host.querySelector<HTMLElement>('#inspector-drawer')!;
    const note = drawer.querySelector<HTMLElement>('[data-testid="not-billed-note"]');
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain('never sent or was rejected');
    expect(note!.getAttribute('style')).toContain('var(--text3)');
    const text = drawer.textContent ?? '';
    // served + total both read not billed, and no `~`/`est.` marker rides the cost.
    expect(text.match(/\$0 · not billed/g)).toHaveLength(2);
    expect(text).not.toContain('~');
    // adopt-figure-states 2.3: both not-billed figures are Ink 2 throughout, in two halves.
    for (const id of ['inspector-served-cost', 'inspector-total-cost']) {
      const figure = drawer.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
      expect(partsOf(figure)).toEqual([
        ['$0 ·', 'var(--text2)'],
        ['not billed', 'var(--text2)'],
      ]);
    }
    expect(drawer.querySelector('[data-testid="inspector-total-cost"]')!.textContent).not.toContain(
      'est.',
    );
    // The estimated tokens carry `· est. usage` in Ink 3, on the input AND the output count.
    for (const id of ['inspector-input-tokens', 'inspector-output-tokens']) {
      const marker = usageMarker(drawer.querySelector<HTMLElement>(`[data-testid="${id}"]`)!);
      expect(marker, `${id} carries the usage marker`).not.toBeNull();
      expect(marker!.style.color).toBe('var(--text3)');
    }
    expect(drawer.querySelector('[data-testid="inspector-input-tokens"]')!.textContent).toBe(
      '54,040 · est. usage',
    );
    // The estimate-priced rows are untouched.
    expect(text).toContain('54,040');
    expect(text).toContain('$2 / 1M · est.');
    expect(text).toContain('native family · estimate');
  });

  it('a free row priced `listed` reads `$0 free · est.` on its total and price rows, with only `free` green (2.3)', async () => {
    h = await mountRequests(stateFixtures());
    const listed = [...h.host.querySelectorAll<HTMLElement>('button.req-row')][1]!;
    expect(costCell(listed)).toBe('$0 free · est.');
    listed.click();
    await flush();
    const drawer = h.host.querySelector<HTMLElement>('#inspector-drawer')!;
    const freeEst: [string, string][] = [
      ['$0', ''],
      ['free', 'var(--green-text)'],
      ['· est.', 'var(--text3)'],
    ];
    expect(
      partsOf(drawer.querySelector<HTMLElement>('[data-testid="inspector-total-cost"]')!),
    ).toEqual(freeEst);
    const prices = [...drawer.querySelectorAll<HTMLElement>('[data-testid="inspector-price"]')];
    // input and output at zero (`$0 free · est.`). The row records neither a count nor a
    // snapshot for either cache class, so the receipt draws no cache row at all
    // (add-route-trace-inspector, "Each token class reads as count × unit price": "no
    // cache-write row is drawn"), where the old block listed both as `unpriced`.
    expect(prices.map((p) => p.textContent)).toEqual(['$0 free · est.', '$0 free · est.']);
    expect(partsOf(prices[0]!)).toEqual(freeEst);
    expect(partsOf(prices[1]!)).toEqual(freeEst);
    expect(drawer.querySelectorAll('[data-testid="receipt-token-row"]')).toHaveLength(2);
    expect(drawer.textContent).not.toContain('cache read');
    expect(drawer.textContent).not.toContain('cache write');
    // The price row's own ink is Ink; the `$0` inherits it rather than going green.
    expect(prices[0]!.style.color).toBe('var(--text)');
    // Usage was reported, so the counts carry no marker and no usage note is shown. The
    // receipt's caption says when the snapshot was taken, and nothing claims it was fixed when
    // the request was issued (add-route-trace-inspector, "A synchronous receipt makes no
    // issue-time claim"; the old default footnote is gone).
    expect(
      usageMarker(drawer.querySelector<HTMLElement>('[data-testid="inspector-input-tokens"]')!),
    ).toBeNull();
    expect(drawer.textContent).toContain(
      'Recorded with the request — later price changes never apply.',
    );
    expect(drawer.textContent).not.toContain('Provider omitted usage');
    expect(drawer.textContent).not.toMatch(/snapshotted\s+at\s+request\s+time/);
  });

  it('a usage-estimated row says so in words, never with the retired marker (2.3)', async () => {
    h = await mountRequests(stateFixtures());
    const usage = [...h.host.querySelectorAll<HTMLElement>('button.req-row')][5]!;
    usage.click();
    await flush();
    const drawer = h.host.querySelector<HTMLElement>('#inspector-drawer')!;
    expect(drawer.textContent).toContain('Provider omitted usage — token counts are estimated.');
    expect(drawer.textContent).not.toContain('~');
    expect(drawer.textContent).not.toContain('flagged');
    // Estimated usage never marks the money figures. The row has no attempt cost, so the
    // receipt draws no attempts row (add-route-trace-inspector, "No attempts row without
    // attempt cost").
    for (const id of ['inspector-served-cost', 'inspector-total-cost']) {
      expect(drawer.querySelector(`[data-testid="${id}"]`)!.textContent).not.toContain('est.');
    }
    expect(drawer.querySelector('[data-testid="inspector-attempt-cost"]')).toBeNull();
  });

  it('a not-billed parent keeps its attempt line and total, and the note stays; a billed row has no note', async () => {
    const f = fixtures();
    h = await mountRequests([f.paid!, f.legacy!, f.notBilled!, f.notBilledParent!]);
    const open = async (i: number): Promise<HTMLElement> => {
      [...h!.host.querySelectorAll<HTMLElement>('button.req-row')][i]!.click();
      await flush();
      return h!.host.querySelector<HTMLElement>('#inspector-drawer')!;
    };
    const parent = await open(3);
    expect(parent.querySelector('[data-testid="not-billed-note"]')).not.toBeNull();
    const rowsText = [...parent.querySelectorAll<HTMLElement>('.kv-box > div')].map(
      (d) => d.textContent ?? '',
    );
    // The price receipt's `served` and `attempts` rows (add-route-trace-inspector design D8).
    expect(rowsText).toContain('served$0 · not billed');
    expect(rowsText).toContain('attempts$0.0015');
    // The total shows the real attempt cost, never `$0 · not billed`, and it reads exactly
    // what the table's cost cell reads for the same row.
    expect(rowsText).toContain('total$0.0015');
    // Billed rows (paid at 0, legacy at 1) carry no note and keep the usage caption.
    parent.querySelector<HTMLButtonElement>('button.drawer-close')?.click();
    await flush();
    for (const i of [0, 1]) {
      const d = await open(i);
      expect(d.querySelector('[data-testid="not-billed-note"]')).toBeNull();
      expect(d.textContent).not.toContain('not billed');
      d.querySelector<HTMLButtonElement>('button.drawer-close')?.click();
      await flush();
    }
  });
});

describe('each figure state renders its own words in its own tones (adopt-figure-states 2.2)', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  it('the table cost cell draws every state from its parts, and the inspector total reads the same', async () => {
    h = await mountRequests(stateFixtures());
    const buttons = [...h.host.querySelectorAll<HTMLElement>('button.req-row')];
    expect(buttons).toHaveLength(7);
    const cost = (i: number): [string, string][] => partsOf(cellValue(buttons[i]!, 'Cost'));
    // `$0 free`: only `free` is green; the `$0` keeps the cell's Ink.
    expect(cost(0)).toEqual([
      ['$0', ''],
      ['free', 'var(--green-text)'],
    ]);
    // `$0 free · est.`: an estimated zero price is still marked as an estimate, in Ink 3.
    expect(cost(1)).toEqual([
      ['$0', ''],
      ['free', 'var(--green-text)'],
      ['· est.', 'var(--text3)'],
    ]);
    // `unpriced`: the bare word in Ink 3, never a dash or `$0.0000`.
    expect(cost(2)).toEqual([['unpriced', 'var(--text3)']]);
    // A positive amount below four decimals never prints as zero; it keeps the cell's Ink.
    expect(cost(3)).toEqual([['<$0.0001', '']]);
    // An estimate-priced amount: the amount in Ink, its marker in Ink 3.
    expect(cost(4)).toEqual([
      ['$0.0042', ''],
      ['· est.', 'var(--text3)'],
    ]);
    // A usage-only estimate leaves the money unmarked.
    expect(cost(5)).toEqual([['$0.0042', '']]);
    // `$0 · not billed`: both no-wrap halves Ink 2, never `· est.`.
    expect(cost(6)).toEqual([
      ['$0 ·', 'var(--text2)'],
      ['not billed', 'var(--text2)'],
    ]);
    // Each part is one no-wrap unit; the cell itself is Ink.
    for (const b of buttons) {
      const figure = cellValue(b, 'Cost');
      expect(figure.style.color).toBe('var(--text)');
      for (const p of figure.querySelectorAll<HTMLElement>(':scope > span')) {
        expect(p.style.whiteSpace).toBe('nowrap');
      }
    }
    // The inspector's total reads the same words as the cell, row by row.
    for (const b of buttons) {
      const cell = costCell(b);
      b.click();
      await flush();
      const total = h.host.querySelector<HTMLElement>('[data-testid="inspector-total-cost"]')!;
      expect(total.textContent).toBe(cell);
      expect(partsOf(total)).toEqual(partsOf(cellValue(b, 'Cost')));
      h.host.querySelector<HTMLButtonElement>('button.drawer-close')?.click();
      await flush();
    }
  });

  it('a usage-estimated row carries `· est. usage` on its tokens cell as one Ink 3 unit, and says so to assistive technology', async () => {
    h = await mountRequests(stateFixtures());
    const buttons = [...h.host.querySelectorAll<HTMLElement>('button.req-row')];
    const tokens = (i: number): HTMLElement => cellValue(buttons[i]!, 'Tokens');
    for (const i of [5, 6]) {
      const marker = usageMarker(tokens(i));
      expect(marker, `row ${String(i)} carries the usage marker`).not.toBeNull();
      expect(marker!.style.color).toBe('var(--text3)');
      expect(marker!.style.whiteSpace).toBe('nowrap');
      // Inside the visible, aria-hidden half; the words go to the screen-reader text.
      expect(marker!.closest('[aria-hidden="true"]')).not.toBeNull();
      expect(tokens(i).querySelector('.sr-only')!.textContent).toMatch(/, estimated usage$/);
    }
    for (const i of [0, 1, 2, 3, 4]) {
      expect(usageMarker(tokens(i))).toBeNull();
      expect(tokens(i).querySelector('.sr-only')!.textContent).not.toContain('estimated');
    }
    // No estimate marker of either axis rides another figure: none on the cost of a
    // usage-only row, none on the tokens of a price-only row.
    expect(costCell(buttons[5]!)).not.toContain('est.');
    expect(tokens(4).textContent).not.toContain('est.');
  });
});

/** Durations and token counts on screen (adopt-figure-states D8; dashboard-core "Request
 * durations render at one precision" and "Token counts render compact in lists and readouts,
 * exact in the inspector"). The pure formatters are unit-tested in data/figures.test.ts; this
 * asserts the table and the inspector actually render through them. */
describe('latency and token counts render at one precision in the table and the inspector', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  const timed = (): RequestRow[] => {
    const at = (n: number): string =>
      new Date(Date.parse('2026-10-27T14:00:00Z') - n * 1000).toISOString();
    const ok: Partial<RequestRow> = {
      status: 'success',
      billed: true,
      usageEstimated: false,
      priceEstimated: false,
      priceSource: 'bundled',
      attemptCostMicros: 0,
      batchId: null,
      priceMode: null,
      attemptFailures: null,
      hasBodies: false,
    };
    return [
      { ...BASE, ...ok, id: 't-ms', createdAt: at(0), durationMs: 412, inputTokens: 999 },
      {
        ...BASE,
        ...ok,
        id: 't-s',
        createdAt: at(1),
        durationMs: 1_240,
        inputTokens: 12_431,
        outputTokens: 1_240_000,
      },
      { ...BASE, ...ok, id: 't-m', createdAt: at(2), durationMs: 125_000, inputTokens: 1_240 },
    ];
  };
  /** The inspector's latency: the route trace's outcome node carries it, since the Timing box
   * folded into the trace (add-route-trace-inspector, "A served request lights only its served
   * branch": `served · 1.24s`). */
  const inspectorDuration = (host: HTMLElement): string =>
    host
      .querySelector<HTMLElement>(
        '#inspector-drawer ol.rt > li[data-kind="outcome"] [data-testid="rt-latency"]',
      )
      ?.textContent?.trim() ?? '';

  it('formats latency by magnitude, and counts compact in the table but exact in the inspector', async () => {
    h = await mountRequests(timed());
    const buttons = [...h.host.querySelectorAll<HTMLElement>('button.req-row')];
    expect(buttons).toHaveLength(3);
    expect(buttons.map((b) => cellValue(b, 'Latency').textContent?.trim())).toEqual([
      '412ms',
      '1.24s',
      '2m 05s',
    ]);
    const visibleTokens = (b: HTMLElement): string =>
      cellValue(b, 'Tokens').querySelector('[aria-hidden="true"]')?.textContent?.trim() ?? '';
    expect(visibleTokens(buttons[0]!)).toMatch(/^999↑ /);
    expect(visibleTokens(buttons[1]!)).toBe('12.4k↑ 1.2M↓');
    expect(visibleTokens(buttons[2]!)).toMatch(/^1\.2k↑ /);
    expect(cellValue(buttons[1]!, 'Tokens').querySelector('.sr-only')?.textContent).toBe(
      '12.4k tokens in, 1.2M out',
    );

    const expected = ['412ms', '1.24s', '2m 05s'];
    for (const [i, b] of buttons.entries()) {
      b.click();
      await flush();
      expect(inspectorDuration(h.host), `row ${String(i)} inspector duration`).toBe(expected[i]);
      if (i === 1) {
        // The inspector shows the same count exactly, with digit grouping.
        expect(
          h.host.querySelector('[data-testid="inspector-input-tokens"]')?.textContent?.trim(),
        ).toBe('12,431');
        expect(
          h.host.querySelector('[data-testid="inspector-output-tokens"]')?.textContent?.trim(),
        ).toBe('1,240,000');
      }
      h.host.querySelector<HTMLButtonElement>('button.drawer-close')?.click();
      await flush();
    }
  });
});

/* ---- add-bridge-dashboard (task 10.4): a bridged job's outcome, in the error card ------- */

/** The words of design D12's table, one row per kind and per charge state. */
const OUTCOME_WORDS = {
  submit_lost: {
    notBilled: ['The provider never received this job.', 'Nothing was charged.'],
    billed: [
      'polyrouter couldn’t confirm the provider received this job.',
      'The provider may have run it, so the cost shown is an estimate.',
    ],
  },
  submit_unresolved: {
    notBilled: [
      'The provider’s own listing shows this job was never created.',
      'Nothing was charged.',
    ],
    billed: [
      'polyrouter couldn’t confirm whether the provider took this job.',
      'The provider may have run it, so the cost shown is an estimate.',
    ],
  },
  provider_missing: {
    notBilled: ['The provider was removed while this job was running.', 'Nothing was charged.'],
    billed: [
      'The provider was removed while this job was running.',
      'It may have run, so the cost shown is an estimate.',
    ],
  },
  expired: {
    notBilled: [
      'The provider didn’t run this job within its completion window.',
      'Nothing was charged.',
    ],
    billed: [
      'The provider didn’t run this job within its completion window.',
      'The cost shown is an estimate.',
    ],
  },
  // BR-5's own cut at an attempt's deadline (task 10.5). Recorded not billed today, so its
  // billed rows are stated, not reached: the charge sentence still follows the row.
  bridge_deadline: {
    notBilled: [
      'polyrouter cancelled this job because the provider hadn’t finished it before the deadline.',
      'Nothing was charged.',
    ],
    billed: [
      'polyrouter cancelled this job because the provider hadn’t finished it before the deadline.',
      'The cost shown is an estimate.',
    ],
  },
} as const;

const JOB_FACTS: NonNullable<RequestRow['bridge']> = {
  submittedAt: new Date(2026, 11, 2, 14, 2).toISOString(),
  terminalAt: new Date(2026, 11, 2, 14, 7).toISOString(),
  deliveredAt: null,
  claimOpen: false,
  attempt: 1,
};

/** A settled error row of a batch job, bridged unless `bridge` is overridden to null. */
const jobError = (
  id: string,
  n: number,
  kind: string,
  billed: boolean | null,
  over: Partial<RequestRow> = {},
): RequestRow => ({
  ...BASE,
  id,
  createdAt: new Date(Date.parse('2026-12-02T15:00:00Z') - n * 1000).toISOString(),
  status: 'error',
  escalated: false,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  cacheReadPriceSnapshot: null,
  cacheWritePriceSnapshot: null,
  attemptFailures: null,
  hasBodies: false,
  errorKind: kind,
  errorStatus: null,
  errorMessage: null,
  errorRequestId: null,
  errorMarkers: null,
  batchId: `job-${id}`,
  priceMode: 'batch',
  priceSource: 'bundled',
  priceEstimated: false,
  usageEstimated: true,
  attemptCostMicros: 0,
  billed,
  cost: billed === false ? 0 : 0.0042,
  bridge: JOB_FACTS,
  ...over,
});

describe("a bridged job's outcome is worded in the error card (add-bridge-dashboard 10.4)", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  const openRow = async (id: string): Promise<HTMLElement> => {
    h!.store.select(id);
    await flush();
    return h!.host.querySelector<HTMLElement>('#inspector-drawer')!;
  };
  const card = (drawer: HTMLElement): HTMLElement =>
    drawer.querySelector<HTMLElement>('[data-testid="inspector-error"]')!;
  const at = (drawer: HTMLElement, id: string): HTMLElement | null =>
    drawer.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  const GRID = (Object.keys(OUTCOME_WORDS) as (keyof typeof OUTCOME_WORDS)[]).flatMap((kind) =>
    ([false, true, null] as const).map((billed) => [kind, billed] as const),
  );

  it.each(GRID)(
    'words %s, billed %s: the sentence, what was charged, and the recorded kind in Mono',
    async (kind, billed) => {
      h = await mountRequests([jobError('o1', 0, kind, billed)]);
      const drawer = await openRow('o1');
      const [headline, detail] = OUTCOME_WORDS[kind][billed === false ? 'notBilled' : 'billed'];
      expect(at(drawer, 'bridged-headline')!.textContent).toBe(headline);
      expect(at(drawer, 'bridged-detail')!.textContent).toBe(detail);
      // The recorded kind stays visible, as an identifier: Mono, in the failure red.
      const raw = at(drawer, 'bridged-kind')!;
      expect(raw.textContent).toBe(kind);
      expect(raw.classList.contains('mono')).toBe(true);
      expect(card(drawer).textContent).toContain(kind);
      // The sentence is prose, not Mono, and the card draws no `kind · HTTP` headline.
      expect(at(drawer, 'bridged-headline')!.classList.contains('mono')).toBe(false);
      expect(card(drawer).textContent).not.toMatch(/HTTP/);
      // Nothing was charged only where the row says it was not billed.
      expect(/nothing was charged/i.test(detail)).toBe(billed === false);
      // The fixed note, which says the call was never sent or was rejected, is not shown; a
      // not-billed row's receipt note is the detail in its place.
      expect(drawer.textContent).not.toContain(NOT_BILLED_NOTE);
      expect(drawer.textContent).not.toContain('never sent or was rejected');
      const note = at(drawer, 'not-billed-note');
      if (billed === false) expect(note?.textContent).toBe(detail);
      else expect(note).toBeNull();
      // The user-facing words never say `claim`.
      expect(drawer.textContent).not.toMatch(/claim/i);
    },
  );

  it('keeps the row’s cost and its estimated-usage markers as the figure states define them', async () => {
    h = await mountRequests([
      jobError('o-free', 0, 'submit_lost', false),
      jobError('o-est', 1, 'submit_lost', true),
    ]);
    // Not billed: `$0 · not billed`, in both halves of Ink 2, and the counts still say their usage
    // was estimated.
    const free = await openRow('o-free');
    expect(partsOf(at(free, 'inspector-total-cost')!)).toEqual([
      ['$0 ·', 'var(--text2)'],
      ['not billed', 'var(--text2)'],
    ]);
    expect(usageMarker(at(free, 'inspector-input-tokens')!)).not.toBeNull();
    // Billed: the estimate stays an amount in Ink, the usage marker on the counts, and the usage
    // note (a billed row's own) under the receipt.
    h.host.querySelector<HTMLButtonElement>('button.drawer-close')?.click();
    await flush();
    const est = await openRow('o-est');
    expect(partsOf(at(est, 'inspector-total-cost')!)).toEqual([['$0.0042', '']]);
    expect(usageMarker(at(est, 'inspector-input-tokens')!)).not.toBeNull();
    expect(est.textContent).toContain('Provider omitted usage — token counts are estimated.');
  });

  it('leaves every other row as before, byte for byte', async () => {
    // A synchronous error, a `/v1/batches` item that expired, and a bridged row whose kind is a
    // provider's own rejection: each keeps the raw `kind · HTTP` headline and the fixed note.
    const sync = jobError('x-sync', 0, 'submit_lost', false, {
      bridge: null,
      batchId: null,
      priceMode: null,
      errorStatus: 400,
    });
    const api = jobError('x-api', 1, 'expired', false, { bridge: null, errorStatus: 408 });
    const rejected = jobError('x-rejected', 2, 'upstream_rejected', false, { errorStatus: 400 });
    h = await mountRequests([sync, api, rejected]);
    for (const [row, headline] of [
      [sync, 'submit_lost · HTTP 400'],
      [api, 'expired · HTTP 408'],
      [rejected, 'upstream_rejected · HTTP 400'],
    ] as const) {
      const drawer = await openRow(row.id);
      expect(card(drawer).textContent, row.id).toContain(headline);
      expect(
        drawer.querySelector(
          '[data-testid="bridged-outcome"], [data-testid="bridged-headline"], [data-testid="bridged-detail"], [data-testid="bridged-kind"]',
        ),
        row.id,
      ).toBeNull();
      expect(at(drawer, 'not-billed-note')!.textContent, row.id).toBe(NOT_BILLED_NOTE);
    }
    // The card of the bridged row equals its non-bridged twin's, markup and all.
    const twin = { ...rejected, id: 'x-twin', bridge: null };
    h.dispose();
    h = await mountRequests([rejected, twin]);
    const a = card(await openRow('x-rejected')).outerHTML;
    const b = card(await openRow('x-twin')).outerHTML;
    expect(a).toBe(b);
  });
});
