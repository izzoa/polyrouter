/**
 * What the budget form's Counts control paints (stop-pricing-subscriptions D8, task 5.4;
 * dashboard-config "The budget form offers the cash basis alone and shows a legacy basis
 * read-only" and "The budget form sends a basis only when changed and says a change converts").
 *
 * The real App is mounted on the fake client and the budget form is opened through the store.
 * Four states are held:
 *
 *  - a new budget, and a budget on `cash`, are offered money spent ALONE, one option, and the
 *    caption says subscription requests never use the budget up. Nothing offers the deprecated
 *    basis and nothing describes it: no subscription-usage option, no API-rate caption.
 *  - a legacy budget (still metering `notional`, its conversion not landed) shows that stored
 *    basis as READ-ONLY text labelled legacy beside money spent, with no pressed option and no
 *    control that can select it. Money spent is left unselected on purpose, so an unrelated save
 *    sends no basis.
 *  - choosing money spent there shows ONE line saying saving converts the budget to cash, and
 *    the picked basis becomes `cash` while the loaded one stays `notional`.
 *
 * The payload rules — a basis is sent only when the owner changed it — are covered once, by the
 * `appState` tests under "budgets (real CRUD)" ("the metering basis rides along only when the
 * owner changed it") and by `data/budgetForm.test.ts`. They are referenced here, not duplicated.
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import type { BudgetDto } from './data/api';
import {
  CASH_CAPTION,
  CASH_OPTION,
  CONVERTS_LINE,
  LEGACY_BASIS_OPTION,
  LEGACY_CAPTION,
} from './data/budgetForm';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { FakeApiClient } from './test/fakeClient';
import { labelText } from './test/labelText';

const NOW = '2026-12-04T12:00:00.000Z';

const legacy: BudgetDto = {
  id: 'legacy-1',
  name: 'Old cap',
  scope: 'global',
  agentId: null,
  amount: 25,
  window: 'month',
  action: 'block',
  enabled: true,
  notifyChannelIds: [],
  meteringBasis: 'notional',
  createdAt: NOW,
};
const cash: BudgetDto = { ...legacy, id: 'cash-1', name: 'Cash cap', meteringBasis: 'cash' };

// Each mounted App installs its own document-level key arbiter, so every harness is disposed.
const disposers: (() => void)[] = [];

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

interface Harness {
  host: HTMLElement;
  store: AppStore;
}

async function mount(budget: BudgetDto | null): Promise<Harness> {
  globalThis.history.replaceState(null, '', '/#/limits');
  const store = createAppStore(new FakeApiClient());
  const host = document.createElement('div');
  document.body.appendChild(host);
  disposers.push(
    render(
      () => (
        <AppProvider store={store}>
          <App live={false} />
        </AppProvider>
      ),
      host,
    ),
  );
  await flush();
  store.go('limits');
  await flush();
  // A new budget is opened with no argument; an existing one with its DTO.
  if (budget === null) store.openBudget();
  else store.openBudget(budget);
  await flush();
  return { host, store };
}

const GROUP = '[role="group"][aria-label="What this budget counts"]';

interface Painted {
  /** Every selectable option in the group, by its visible label. */
  options: string[];
  /** The labels of the options that are pressed. */
  pressed: string[];
  /** Every element in the group that is not an option, by its text. */
  others: string[];
  /** The group's caption. */
  caption: string;
  /** The conversion lines, by their text. */
  converts: string[];
  /** Every control in the whole modal whose text or accessible name names the legacy basis. */
  legacyControls: string[];
}

/** The first match of `sel`, asserted present: narrows the nullable query for the reader. */
function must<T extends Element>(root: ParentNode, sel: string, what: string): T {
  const el = root.querySelector<T>(sel);
  expect(el, what).not.toBeNull();
  if (el === null) throw new Error(what);
  return el;
}

/** What the form paints for the Counts control, read from the DOM. */
function painted(host: HTMLElement): Painted {
  const group = must<HTMLElement>(host, GROUP, 'the Counts group rendered');
  const caption = must<HTMLElement>(host, '[data-counts-caption]', 'the Counts caption rendered');
  const options = [...group.querySelectorAll<HTMLElement>('.rs-seg')];
  return {
    options: options.map(labelText),
    pressed: options.filter((b) => b.getAttribute('aria-pressed') === 'true').map(labelText),
    others: [...group.children]
      .filter((el) => !el.classList.contains('rs-seg'))
      .map((el) => (el.textContent ?? '').trim())
      .filter((t) => t !== ''),
    caption: (caption.textContent ?? '').trim(),
    // The conversion LINES, by their text: a mounted-but-empty status region shows no line.
    converts: [...host.querySelectorAll('[data-basis-converts]')]
      .map((el) => (el.textContent ?? '').trim())
      .filter((t) => t !== ''),
    // A control is a button, a link, an input, a select, or anything carrying a pressed /
    // selected / checked state. Its name is its text plus its aria-label and data-label.
    legacyControls: [
      ...host.querySelectorAll<HTMLElement>('button, a, input, select, [aria-pressed]'),
    ]
      .map((el) =>
        [
          el.textContent ?? '',
          el.getAttribute('aria-label') ?? '',
          el.dataset['label'] ?? '',
          el.getAttribute('title') ?? '',
        ].join(' '),
      )
      .filter((name) => /legacy basis/i.test(name)),
  };
}

afterEach(() => {
  for (const d of disposers.splice(0)) d();
  document.body.innerHTML = '';
  localStorage.clear();
});

describe('the budget form offers money spent alone (stop-pricing-subscriptions D8)', () => {
  it('a new budget: one option, money spent, selected, with the caption about subscription requests', async () => {
    const h = await mount(null);
    const p = painted(h.host);
    expect(p.options).toEqual([CASH_OPTION]);
    expect(p.pressed).toEqual([CASH_OPTION]);
    // Nothing else sits in the group: a new budget has no stored legacy basis to show.
    expect(p.others).toEqual([]);
    expect(p.caption).toBe(CASH_CAPTION);
    expect(p.caption).toMatch(/never use (up|it up)/i);
    expect(p.converts).toEqual([]);
    expect(h.store.state.bf).toMatchObject({ meteringBasis: 'cash', loadedBasis: 'cash' });
  });

  it('a cash budget: one option, and its caption never mentions an API rate', async () => {
    const h = await mount(cash);
    const p = painted(h.host);
    expect(p.options).toEqual([CASH_OPTION]);
    expect(p.pressed).toEqual([CASH_OPTION]);
    expect(p.others).toEqual([]);
    expect(p.caption).toBe(CASH_CAPTION);
    expect(p.caption).not.toMatch(/API rate/i);
    expect(p.converts).toEqual([]);
  });

  it('no subscription-usage option and no API-rate caption is offered, for a new or a cash budget', async () => {
    // The retired option and its caption described subscription usage as priced at the
    // provider's API rate. Neither may return for a form that offers cash alone.
    for (const budget of [null, cash]) {
      const h = await mount(budget);
      const form = must<HTMLElement>(
        h.host,
        '[data-counts-control]',
        'the Counts control rendered',
      );
      const text = (form.textContent ?? '').replace(/\s+/g, ' ');
      expect(text).not.toMatch(/subscription usage/i);
      expect(text).not.toMatch(/API rate/i);
      expect(
        [...form.querySelectorAll('button, [role="button"], [aria-pressed]')].map(labelText),
        'the only control is money spent',
      ).toEqual([CASH_OPTION]);
    }
  });
});

describe('a legacy budget shows its basis read-only and converts only when chosen', () => {
  it('shows read-only legacy text beside an unselected money spent, with no control to select the legacy basis', async () => {
    const h = await mount(legacy);
    const p = painted(h.host);
    // Money spent is unselected: the picked basis is still the loaded one, so an unrelated
    // save sends nothing (the payload rule, covered by the appState tests).
    expect(p.options).toEqual([CASH_OPTION]);
    expect(p.pressed).toEqual([]);
    expect(p.others).toEqual([LEGACY_BASIS_OPTION]);
    // The stored basis is text, not a control.
    const el = must<HTMLElement>(h.host, '[data-legacy-basis]', 'the legacy text rendered');
    expect(el.tagName).toBe('SPAN');
    expect(el.getAttribute('role')).toBeNull();
    expect(el.getAttribute('aria-pressed')).toBeNull();
    expect(el.getAttribute('tabindex')).toBeNull();
    expect(el.closest('button, a, input, select, [role="button"]')).toBeNull();
    expect(p.legacyControls).toEqual([]);
    expect(h.store.state.bf).toMatchObject({ meteringBasis: 'notional', loadedBasis: 'notional' });
    // Nothing says saving converts it yet.
    expect(p.converts).toEqual([]);
    // The caption stays true for a legacy budget: what it still counts, and that subscription
    // requests served SINCE never use it up — a notional budget whose boot conversion failed can
    // still be held at its limit by the historical usage the first sentence names.
    expect(p.caption).toBe(LEGACY_CAPTION);
    expect(p.caption).toMatch(/subscription requests served since never use it up/i);
    expect(p.caption).toMatch(/before subscriptions stopped being priced/);
  });

  it('choosing money spent shows one conversion line and the picked basis becomes cash', async () => {
    const h = await mount(legacy);
    expect(painted(h.host).converts).toEqual([]);
    // The status region is already MOUNTED and empty while the legacy form is open, so a screen
    // reader is already observing it and announces the update (a region inserted together with
    // its content is not reliably announced).
    const region = must<HTMLElement>(
      h.host,
      '[data-basis-converts]',
      'the conversion status region rendered',
    );
    expect(region.getAttribute('role')).toBe('status');
    expect((region.textContent ?? '').trim()).toBe('');
    const option = must<HTMLElement>(h.host, `${GROUP} .rs-seg`, 'the money spent option rendered');
    option.click();
    await flush();
    const p = painted(h.host);
    expect(p.converts).toEqual([CONVERTS_LINE]);
    expect(p.converts).toHaveLength(1);
    expect(p.converts[0]).toMatch(/convert/i);
    // The SAME region gained the single line; it was not unmounted and replaced.
    expect(
      must<HTMLElement>(
        h.host,
        '[data-basis-converts]',
        'the conversion line rendered',
      ).getAttribute('role'),
    ).toBe('status');
    expect(h.host.querySelectorAll('[data-basis-converts]')).toHaveLength(1);
    expect(p.pressed).toEqual([CASH_OPTION]);
    // The stored legacy text stays beside the option: the budget is still notional until saved.
    expect(p.others).toEqual([LEGACY_BASIS_OPTION]);
    expect(h.store.state.bf).toMatchObject({ meteringBasis: 'cash', loadedBasis: 'notional' });
    // What the save then sends (`meteringBasis: 'cash'`) is the appState tests' case
    // "sends cash when the owner changed a legacy budget to money spent, and it converts".
  });
});
