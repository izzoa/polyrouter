/** stop-pricing-subscriptions 6.4 and 6.5: the `included` state and its receipt on screen, rendered
 * through the real App from the fake API. The view-model rules are unit-tested in
 * `data/analytics.test.ts` and `data/figures.test.ts`; this asserts they reach the Requests table,
 * the inspector's price receipt and the Limits cards' basis lines.
 *
 * `included` is the bare word in Ink 2 (D6), decided from the recorded provider kind or price
 * source (D4), never from a zero price snapshot alone. A plan's receipt keeps the token counts and
 * states no price: no `× $… / 1M` row, a source row that names the plan, and one note. A row priced
 * `provider` (a custom endpoint the owner billed free) reads `$0 free`. A subscription row recorded
 * before the change with an amount keeps that amount, plainly. */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { INCLUDED_NOTE, SNAPSHOT_CAPTION_SYNC } from './data/analytics';
import type { BudgetDto, RequestRow } from './data/api';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { buildRequestRows, FakeApiClient } from './test/fakeClient';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

const BASE = buildRequestRows(1)[0]!;

/** A billed, successful, plainly recorded synchronous row: the shape every fixture below varies. */
const OK: Partial<RequestRow> = {
  status: 'success',
  escalated: false,
  billed: true,
  usageEstimated: false,
  priceEstimated: false,
  priceSource: 'bundled',
  providerKind: 'api_key',
  attemptCostMicros: 0,
  inputTokens: 1_204,
  outputTokens: 310,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  cacheReadPriceSnapshot: null,
  cacheWritePriceSnapshot: null,
  attemptFailures: null,
  hasBodies: false,
  batchId: null,
  priceMode: null,
  errorKind: null,
  errorStatus: null,
  errorMessage: null,
  errorRequestId: null,
  errorMarkers: null,
};
/** The included snapshot a plan row records: every rate zero. */
const ZERO: Partial<RequestRow> = {
  cost: 0,
  inputPriceSnapshot: 0,
  outputPriceSnapshot: 0,
};

/** One row per state, newest first. The ids name what the row is. */
function fixtures(): Record<string, RequestRow> {
  const at = (n: number): string =>
    new Date(Date.parse('2026-12-04T12:00:00Z') - n * 1000).toISOString();
  const row = (id: string, n: number, over: Partial<RequestRow>): RequestRow => ({
    ...BASE,
    ...OK,
    id,
    createdAt: at(n),
    ...over,
  });
  return {
    // A request served by a subscription provider after the change: kind `subscription`, source
    // `included`, zero snapshots, cost 0; cache counts recorded with their zero snapshots.
    plan: row('r-plan', 0, {
      ...ZERO,
      providerKind: 'subscription',
      priceSource: 'included',
      cacheReadTokens: 5_000,
      cacheReadPriceSnapshot: 0,
      cacheWriteTokens: null,
      cacheWritePriceSnapshot: 0,
    }),
    // A flat-rate custom endpoint: its kind is `custom`, only the source says `included`.
    flat: row('r-flat', 1, { ...ZERO, providerKind: 'custom', priceSource: 'included' }),
    // A custom endpoint the owner billed free: priced `provider`, which reads `$0 free`.
    free: row('r-free', 2, { ...ZERO, providerKind: 'custom', priceSource: 'provider' }),
    // A subscription row recorded before the change at cost 0 (a catalog-free model).
    legacyZero: row('r-legacy-zero', 3, {
      ...ZERO,
      providerKind: 'subscription',
      priceSource: 'bundled',
    }),
    // A subscription row recorded before the change with an API-equivalent amount.
    legacyAmount: row('r-legacy-amount', 4, {
      providerKind: 'subscription',
      priceSource: 'bundled',
      inputPriceSnapshot: 3,
      outputPriceSnapshot: 15,
      cost: 0.0042,
    }),
    // An error on a subscription provider: not billed, whatever the plan.
    notBilled: row('r-not-billed', 5, {
      ...ZERO,
      status: 'error',
      billed: false,
      providerKind: 'subscription',
      priceSource: 'included',
      errorKind: 'unavailable',
    }),
    // A cascade request served on a plan whose cheap attempt on a metered provider cost money.
    superseded: row('r-superseded', 6, {
      ...ZERO,
      providerKind: 'subscription',
      priceSource: 'included',
      attemptCostMicros: 3_100,
      escalated: true,
    }),
    // The same on a subscription row recorded before the change (source `bundled`, zero cost):
    // the served call is plan traffic whatever the attempt ledger holds.
    legacySuperseded: row('r-legacy-superseded', 7, {
      ...ZERO,
      providerKind: 'subscription',
      priceSource: 'bundled',
      attemptCostMicros: 3_100,
      escalated: true,
    }),
    // A free model on a metered provider is free, never included.
    apiFree: row('r-api-free', 8, { ...ZERO, providerKind: 'api_key', priceSource: 'bundled' }),
    // Neither kind nor source recorded: never inferred included.
    neither: row('r-neither', 9, { ...ZERO, providerKind: null, priceSource: null }),
  };
}

interface Harness {
  host: HTMLElement;
  store: AppStore;
  dispose: () => void;
}

async function mount(client: FakeApiClient, page: string): Promise<Harness> {
  const store = createAppStore(client);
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
    .find((e) => e.textContent?.trim() === page)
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

const mountRequests = (rows: RequestRow[]): Promise<Harness> =>
  mount(new FakeApiClient({ requestRows: rows }), 'Requests');

/** A cell's value element, found by its field label. */
function cellValue(btn: HTMLElement, label: string): HTMLElement {
  const cell = [...btn.querySelectorAll<HTMLElement>('.rs-cell')].find(
    (c) => c.querySelector('.rs-cell-label')?.textContent === label,
  );
  const value = cell?.querySelector<HTMLElement>(':scope > :not(.rs-cell-label)');
  if (!value) throw new Error(`no ${label} cell`);
  return value;
}

/** A rendered figure's parts: each `FigureText` unit's text and its OWN inline colour. */
const partsOf = (figure: HTMLElement): [string, string][] =>
  [...figure.querySelectorAll<HTMLElement>(':scope > span')].map((p) => [
    p.textContent ?? '',
    p.style.color,
  ]);

const INCLUDED_PARTS: [string, string][] = [['included', 'var(--text2)']];
const FREE_PARTS: [string, string][] = [
  ['$0', ''],
  ['free', 'var(--green-text)'],
];

const byId = (h: Harness, id: string): HTMLElement => {
  const all = [...h.host.querySelectorAll<HTMLElement>('button.req-row')];
  const wanted = fixtures()[id];
  // The listing renders newest first, so the position is the fixture's `createdAt` rank.
  const order = Object.values(fixtures()).map((r) => r.id);
  const btn = all[order.indexOf(wanted!.id)];
  if (!btn) throw new Error(`no row ${id}`);
  return btn;
};

async function openRow(h: Harness, id: string): Promise<HTMLElement> {
  byId(h, id).click();
  await flush();
  const drawer = h.host.querySelector<HTMLElement>('#inspector-drawer');
  if (!drawer) throw new Error('the inspector did not open');
  return drawer;
}

const q = (root: HTMLElement, testId: string): HTMLElement | null =>
  root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const receiptOf = (drawer: HTMLElement): HTMLElement => q(drawer, 'inspector-receipt')!;
const squash = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

describe('the Requests table reads plan traffic as included (6.4)', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  it('draws included from the recorded kind or source, in Ink 2, and never from a zero snapshot alone', async () => {
    h = await mountRequests(Object.values(fixtures()));
    const cost = (id: string): [string, string][] => partsOf(cellValue(byId(h!, id), 'Cost'));
    // New plan traffic, a flat-rate custom endpoint, and a zero-cost subscription row recorded
    // before the change all read the bare word, in Ink 2, with no `$0` and no `· est.`.
    expect(cost('plan')).toEqual(INCLUDED_PARTS);
    expect(cost('flat')).toEqual(INCLUDED_PARTS);
    expect(cost('legacyZero')).toEqual(INCLUDED_PARTS);
    // A custom endpoint billed free, a free model on a metered provider, and a row whose kind and
    // source were not recorded carry the same zero snapshots and read `$0 free`.
    expect(cost('free')).toEqual(FREE_PARTS);
    expect(cost('apiFree')).toEqual(FREE_PARTS);
    expect(cost('neither')).toEqual(FREE_PARTS);
    // A subscription row recorded before the change with an amount renders that amount, plainly.
    expect(cost('legacyAmount')).toEqual([['$0.0042', '']]);
    // An error on a plan reads not billed, never included.
    expect(cost('notBilled')).toEqual([
      ['$0 ·', 'var(--text2)'],
      ['not billed', 'var(--text2)'],
    ]);
    // A superseded attempt's real cost is never hidden behind the served call's `included`.
    expect(cost('superseded')).toEqual([['$0.0031', '']]);
  });
});

describe('an included request’s receipt names the plan, not a price (6.4)', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  /** What no included receipt may carry: a price, a free claim, an unknown or a bare zero. */
  const NO_PRICE_WORDS = /\$0 free|unknown|\$0\.00|× \$|\/ 1M|· est\.(?! usage)/;

  async function expectIncludedReceipt(id: string): Promise<HTMLElement> {
    const drawer = await openRow(h!, id);
    const receipt = receiptOf(drawer);
    // The counts stay, as plain counts: no `count × unit price` row and no price element.
    const rows = [...receipt.querySelectorAll<HTMLElement>('[data-testid="receipt-token-row"]')];
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(receipt.querySelectorAll('[data-testid="inspector-price"]')).toHaveLength(0);
    for (const r of rows) expect(r.textContent).not.toContain('×');
    expect(rows.map((r) => squash(r.textContent))[0]).toBe('input1,204');
    expect(rows.map((r) => squash(r.textContent))[1]).toBe('output310');
    // The source row names the plan, in words, with no estimate marker.
    expect(q(receipt, 'receipt-source')?.textContent).toBe('included with subscription');
    // One note, the plan's.
    const note = q(receipt, 'included-note');
    expect(note?.textContent).toBe(INCLUDED_NOTE);
    expect(INCLUDED_NOTE).toBe('Included with the subscription — no per-token price applies');
    expect(q(receipt, 'not-billed-note')).toBeNull();
    // The served row and the total read `included`, as the table's cost cell does.
    expect(partsOf(q(receipt, 'inspector-served-cost')!)).toEqual(INCLUDED_PARTS);
    expect(partsOf(q(receipt, 'inspector-total-cost')!)).toEqual(INCLUDED_PARTS);
    expect(q(receipt, 'inspector-attempt-cost')).toBeNull();
    // The snapshot caption reads as it does for any synchronous row.
    expect(q(receipt, 'receipt-caption')?.textContent).toBe(SNAPSHOT_CAPTION_SYNC);
    // Neither `$0 free`, `unknown`, `$0.00`, a unit price, nor a price estimate anywhere on it.
    expect(receipt.textContent).not.toMatch(NO_PRICE_WORDS);
    return receipt;
  }

  it('a subscription request keeps its token counts, drops the unit prices, and reads included served and total', async () => {
    h = await mountRequests(Object.values(fixtures()));
    const receipt = await expectIncludedReceipt('plan');
    // The recorded cache count stays as a count, with no price beside it; the cache class with
    // no count (its zero snapshot is not a count) draws no row.
    const labels = [...receipt.querySelectorAll('[data-testid="receipt-token-row"]')].map((r) =>
      squash(r.textContent),
    );
    expect(labels).toEqual(['input1,204', 'output310', 'cache read5,000']);
    // The table's cost cell for the same row reads the same word.
    expect(squash(cellValue(byId(h, 'plan'), 'Cost').textContent)).toBe('included');
  });

  it('a flat-rate custom endpoint’s receipt reads exactly as a subscription provider’s', async () => {
    h = await mountRequests(Object.values(fixtures()));
    await expectIncludedReceipt('flat');
  });

  it('a zero-cost subscription row recorded before the change reads included, whatever its price source', async () => {
    h = await mountRequests(Object.values(fixtures()));
    const receipt = await expectIncludedReceipt('legacyZero');
    // Its stored source was `bundled`; the receipt names the plan, and the row is not rewritten.
    expect(receipt.textContent).not.toContain('bundled');
  });

  it('a superseded attempt’s cost stays: served reads included, the attempts row and the total show the cost', async () => {
    h = await mountRequests(Object.values(fixtures()));
    const drawer = await openRow(h, 'superseded');
    const receipt = receiptOf(drawer);
    expect(partsOf(q(receipt, 'inspector-served-cost')!)).toEqual(INCLUDED_PARTS);
    expect(q(receipt, 'inspector-attempt-cost')?.textContent).toBe('$0.0031');
    expect(partsOf(q(receipt, 'inspector-total-cost')!)).toEqual([['$0.0031', '']]);
    // The served call is still plan traffic: no unit prices, the plan's source and note.
    expect(receipt.querySelectorAll('[data-testid="inspector-price"]')).toHaveLength(0);
    expect(q(receipt, 'receipt-source')?.textContent).toBe('included with subscription');
    expect(q(receipt, 'included-note')?.textContent).toBe(INCLUDED_NOTE);
  });

  it('the served call of a subscription row recorded before the change is judged without its attempt cost', async () => {
    h = await mountRequests(Object.values(fixtures()));
    const drawer = await openRow(h, 'legacySuperseded');
    const receipt = receiptOf(drawer);
    expect(partsOf(q(receipt, 'inspector-served-cost')!)).toEqual(INCLUDED_PARTS);
    expect(partsOf(q(receipt, 'inspector-total-cost')!)).toEqual([['$0.0031', '']]);
    expect(receipt.querySelectorAll('[data-testid="inspector-price"]')).toHaveLength(0);
    expect(q(receipt, 'included-note')?.textContent).toBe(INCLUDED_NOTE);
  });

  it('a not-billed request on a plan reads not billed, never included, and carries the not-billed note', async () => {
    h = await mountRequests(Object.values(fixtures()));
    const drawer = await openRow(h, 'notBilled');
    const receipt = receiptOf(drawer);
    const notBilled: [string, string][] = [
      ['$0 ·', 'var(--text2)'],
      ['not billed', 'var(--text2)'],
    ];
    expect(partsOf(q(receipt, 'inspector-served-cost')!)).toEqual(notBilled);
    expect(partsOf(q(receipt, 'inspector-total-cost')!)).toEqual(notBilled);
    // One note, and it is the not-billed one.
    expect(q(receipt, 'not-billed-note')?.textContent).toContain('never sent or was rejected');
    expect(q(receipt, 'included-note')).toBeNull();
    // The plan's fixed zeros are still never printed as a free price.
    expect(receipt.querySelectorAll('[data-testid="inspector-price"]')).toHaveLength(0);
    expect(receipt.textContent).not.toMatch(/\$0 free|unknown|× \$/);
  });
});

describe('a free-billed custom endpoint and a legacy amount keep their prices (6.4)', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  it('a row priced `provider` reads `$0 free`, with the source row `free — set on this provider` and no included note', async () => {
    h = await mountRequests(Object.values(fixtures()));
    const drawer = await openRow(h, 'free');
    const receipt = receiptOf(drawer);
    expect(partsOf(q(receipt, 'inspector-served-cost')!)).toEqual(FREE_PARTS);
    expect(partsOf(q(receipt, 'inspector-total-cost')!)).toEqual(FREE_PARTS);
    expect(q(receipt, 'receipt-source')?.textContent).toBe('free — set on this provider');
    // Its snapshots are real zeros the owner declared, so its unit-price rows read `$0 free`.
    const prices = [...receipt.querySelectorAll<HTMLElement>('[data-testid="inspector-price"]')];
    expect(prices.map((p) => p.textContent)).toEqual(['$0 free', '$0 free']);
    expect(q(receipt, 'included-note')).toBeNull();
    expect(receipt.textContent).not.toMatch(/included|unknown/);
    // No `· est.`: the owner's own statement is not an estimate.
    expect(receipt.textContent).not.toContain('· est.');
  });

  it('a subscription row recorded before the change with an amount renders its unit prices, source and amount exactly as recorded', async () => {
    h = await mountRequests(Object.values(fixtures()));
    const drawer = await openRow(h, 'legacyAmount');
    const receipt = receiptOf(drawer);
    const rows = [...receipt.querySelectorAll('[data-testid="receipt-token-row"]')].map((r) =>
      squash(r.textContent),
    );
    expect(rows).toEqual(['input1,204 × $3 / 1M', 'output310 × $15 / 1M']);
    expect(q(receipt, 'receipt-source')?.textContent).toBe('bundled');
    expect(partsOf(q(receipt, 'inspector-served-cost')!)).toEqual([['$0.0042', '']]);
    expect(partsOf(q(receipt, 'inspector-total-cost')!)).toEqual([['$0.0042', '']]);
    // Never re-read as a plan row.
    expect(q(receipt, 'included-note')).toBeNull();
    expect(receipt.textContent).not.toMatch(/included/);
  });

  it('a free model on a metered provider keeps `$0 free` and its recorded source, never `included`', async () => {
    h = await mountRequests(Object.values(fixtures()));
    const drawer = await openRow(h, 'apiFree');
    const receipt = receiptOf(drawer);
    expect(partsOf(q(receipt, 'inspector-total-cost')!)).toEqual(FREE_PARTS);
    expect(q(receipt, 'receipt-source')?.textContent).toBe('bundled');
    expect(q(receipt, 'included-note')).toBeNull();
    expect(receipt.textContent).not.toContain('included');
  });
});

describe('the Limits cards state what a budget counts (6.5)', () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.dispose();
    h = null;
  });

  const budget = (over: Partial<BudgetDto>): BudgetDto => ({
    id: 'b-cash',
    name: 'Cash cap',
    scope: 'global',
    agentId: null,
    amount: 25,
    window: 'day',
    action: 'block',
    meteringBasis: 'cash',
    enabled: true,
    notifyChannelIds: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    ...over,
  });

  it('a cash card reads `Money spent · cash + unclassified` and a legacy card states that it also counts subscription usage recorded at API rates', async () => {
    h = await mount(
      new FakeApiClient({
        budgets: [
          budget({}),
          budget({ id: 'b-legacy', name: 'Legacy cap', meteringBasis: 'notional' }),
        ],
      }),
      'Limits',
    );
    const cards = [...h.host.querySelectorAll<HTMLElement>('article.budget-card')];
    const card = (name: string): HTMLElement =>
      cards.find((c) => c.getAttribute('aria-label') === name)!;
    const cash = card('Cash cap');
    expect(cash.querySelector('.budget-scope')?.textContent).toContain(
      'Money spent · cash + unclassified',
    );
    expect(cash.textContent).not.toContain('cash + unknown');
    expect(cash.textContent).not.toMatch(/API rates|Legacy basis/);
    const legacy = card('Legacy cap');
    expect(legacy.querySelector('.budget-scope')?.textContent).toContain('Legacy basis');
    expect(squash(legacy.querySelector('[data-testid="budget-legacy-basis"]')?.textContent)).toBe(
      'This budget also counts subscription usage recorded at API rates before subscriptions stopped being priced. Subscription traffic served since adds nothing.',
    );
    expect(legacy.textContent).not.toContain('Money spent · cash + unclassified');
  });
});
