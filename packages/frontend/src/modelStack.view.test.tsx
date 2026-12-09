/**
 * The Overview chart card's by-model view (add-model-stack-chart tasks 4.4 and 4.5; dashboard-
 * analytics "The Overview chart card offers a by-model view beside requests" and the requirements
 * that follow it).
 *
 * What these hold is what a person sees and reaches: the control and its name, that the swap
 * replaces the plot and heading and nothing else, the skeleton in place of figures that belong to
 * another metric, the empty and failed states, and that the key and its totals are the Spend by
 * model card's own. The read's timing is `state/modelStack.store.test.ts`; the drawing of the
 * figure is `components/ModelStackChart.test.tsx`.
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { ApiError, type ModelStackView } from './data/api';
import { fmtTokensCompact, microsOfUsd, money } from './data/figures';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import {
  breakdownWithModels,
  FakeApiClient,
  SIX_MODELS,
  sixModelBreakdown,
  TWELVE_MODELS,
  twelveModelBreakdown,
} from './test/fakeClient';
import { overviewShown } from './test/backgroundQuiet';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

/** Holds or fails the by-model read on demand (the call is still RECORDED when made). */
class StackFake extends FakeApiClient {
  hold = false;
  failStack = false;
  private held: (() => void)[] = [];
  override timeseriesByModel(
    ...args: Parameters<FakeApiClient['timeseriesByModel']>
  ): Promise<ModelStackView> {
    const base = super.timeseriesByModel(...args);
    if (this.failStack) {
      void base.catch(() => undefined);
      return Promise.reject(new ApiError(500, 'Internal', 'boom'));
    }
    if (!this.hold) return base;
    return new Promise((resolve) => this.held.push(() => void base.then(resolve)));
  }
  release(): void {
    const q = this.held;
    this.held = [];
    for (const r of q) r();
  }
}

interface Harness {
  host: HTMLElement;
  store: AppStore;
  fake: StackFake;
  dispose: () => void;
}

async function mountOverview(fake = new StackFake()): Promise<Harness> {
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

afterEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
});

const text = (el: Element | null | undefined): string => (el?.textContent ?? '').trim();
const reads = (fake: FakeApiClient): number => fake.countOf('timeseriesByModel');

const chartCard = (host: HTMLElement): HTMLElement =>
  host.querySelector('#overview-chart-title')!.closest('.panel.card') as HTMLElement;
const chartTitle = (host: HTMLElement): string => text(host.querySelector('#overview-chart-title'));
const viewGroup = (host: HTMLElement): HTMLElement | null =>
  host.querySelector('[role="group"][aria-label="Chart view"]');
const viewButton = (host: HTMLElement, label: string): HTMLButtonElement =>
  [...(viewGroup(host)?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
    (b) => text(b) === label,
  )!;
const metricButton = (host: HTMLElement, label: string): HTMLButtonElement =>
  [...host.querySelectorAll<HTMLButtonElement>('button.rs-seg')]
    .filter((b) => !viewGroup(host)?.contains(b))
    .find((b) => text(b) === label)!;
/** The Spend (or Tokens) by model card: found by its title, never by its text. */
const modelCard = (host: HTMLElement): HTMLElement =>
  [...host.querySelectorAll<HTMLElement>('.panel.card')].find((c) =>
    /^(Spend|Tokens) by model$/.test(text(c.querySelector('.section-title'))),
  )!;
const cardRows = (host: HTMLElement): { name: string; value: string }[] =>
  [...modelCard(host).querySelectorAll('[data-series="neutral"] > div')].map((d) => ({
    name: text(d.querySelector('.mono')),
    value: text(d.querySelector('.figure')),
  }));
const keyRows = (host: HTMLElement): { name: string; value: string; mono: boolean }[] =>
  [...host.querySelectorAll('[data-testid="model-stack-key"] .ms-key-row')].map((li) => ({
    name: text(li.querySelector('.ms-name')),
    value: text(li.querySelector('.ms-value')),
    mono: li.querySelector('.ms-name')!.classList.contains('mono'),
  }));
const noticeShown = (host: HTMLElement): boolean => host.querySelector('.notice') !== null;

describe('the control and the default view', () => {
  it('draws the requests chart by default, with requests pressed and no by-model read', async () => {
    const h = await mountOverview();
    try {
      expect(chartTitle(h.host)).toBe('Requests · 24h');
      expect(chartCard(h.host).querySelector('[data-measure="requests"]')).not.toBeNull();
      expect(chartCard(h.host).querySelector('[data-testid="model-stack"]')).toBeNull();
      expect(viewButton(h.host, 'requests').getAttribute('aria-pressed')).toBe('true');
      expect(viewButton(h.host, 'by model').getAttribute('aria-pressed')).toBe('false');
      expect(reads(h.fake)).toBe(0);
    } finally {
      h.dispose();
    }
  });

  it('is a group named Chart view whose options expose aria-pressed', async () => {
    const h = await mountOverview();
    try {
      const group = viewGroup(h.host);
      expect(group).not.toBeNull();
      expect([...group!.querySelectorAll('button')].map(text)).toEqual(['requests', 'by model']);
      for (const b of group!.querySelectorAll('button'))
        expect(b.getAttribute('aria-pressed')).not.toBeNull();
      // Outside the swapped body: it is a sibling of the title, in the card's header row.
      expect(chartCard(h.host).querySelector('.rs-wrap')?.contains(group)).toBe(true);
    } finally {
      h.dispose();
    }
  });
});

describe('selecting by model', () => {
  it('replaces only the plot and the heading: the strip, the Spend by model card and the recent requests stay', async () => {
    const h = await mountOverview(new StackFake({ breakdown: sixModelBreakdown() }));
    try {
      const shown = overviewShown(h.host);
      const card = text(modelCard(h.host));
      viewButton(h.host, 'by model').click();
      await flush();

      expect(chartTitle(h.host)).toBe('Cumulative spend by model · 24h');
      expect(viewButton(h.host, 'by model').getAttribute('aria-pressed')).toBe('true');
      expect(viewButton(h.host, 'requests').getAttribute('aria-pressed')).toBe('false');
      expect(chartCard(h.host).querySelector('[data-testid="model-stack"]')).not.toBeNull();
      expect(chartCard(h.host).querySelector('[data-measure="requests"]')).toBeNull();

      expect(overviewShown(h.host)).toEqual(shown);
      expect(text(modelCard(h.host))).toBe(card);
    } finally {
      h.dispose();
    }
  });

  it('retitles after a metric flip, naming the metric and the range', async () => {
    const h = await mountOverview();
    try {
      h.store.setRange('7d');
      await flush();
      viewButton(h.host, 'by model').click();
      await flush();
      expect(chartTitle(h.host)).toBe('Cumulative spend by model · 7d');
      metricButton(h.host, 'tokens').click();
      await flush();
      expect(chartTitle(h.host)).toBe('Cumulative tokens by model · 7d');
      // The figure takes its name from that title.
      const figure = chartCard(h.host).querySelector('figure')!;
      expect(figure.getAttribute('aria-labelledby')).toBe('overview-chart-title');
    } finally {
      h.dispose();
    }
  });

  it('keeps focus on the pressed segment after the plot is swapped', async () => {
    const h = await mountOverview();
    try {
      const by = viewButton(h.host, 'by model');
      by.focus();
      by.click();
      await flush();
      expect(by.isConnected).toBe(true);
      expect(document.activeElement).toBe(by);
      const back = viewButton(h.host, 'requests');
      back.focus();
      back.click();
      await flush();
      expect(document.activeElement).toBe(back);
      expect(chartTitle(h.host)).toBe('Requests · 24h');
    } finally {
      h.dispose();
    }
  });

  it('lasts the session but is not stored: kept across Costs, gone with a fresh mount', async () => {
    const h = await mountOverview();
    const keys = Object.keys(localStorage);
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      h.store.go('costs');
      await flush();
      h.store.go('overview');
      await flush();
      expect(viewButton(h.host, 'by model').getAttribute('aria-pressed')).toBe('true');
      expect(chartTitle(h.host)).toBe('Cumulative spend by model · 24h');
      expect(Object.keys(localStorage)).toEqual(keys);
      for (const k of Object.keys(localStorage))
        expect(localStorage.getItem(k) ?? '').not.toMatch(/by-model|by model/);
    } finally {
      h.dispose();
    }
    const fresh = await mountOverview();
    try {
      expect(viewButton(fresh.host, 'requests').getAttribute('aria-pressed')).toBe('true');
      expect(chartTitle(fresh.host)).toBe('Requests · 24h');
    } finally {
      fresh.dispose();
    }
  });
});

describe('the body states', () => {
  it('a first selection shows the skeleton named for what loads, then the chart', async () => {
    const fake = new StackFake({ breakdown: sixModelBreakdown() });
    fake.hold = true;
    const h = await mountOverview(fake);
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      const card = chartCard(h.host);
      expect(card.querySelector('.fig-skel')?.getAttribute('aria-hidden')).toBe('true');
      expect(text(card.querySelector('.sr-only'))).toBe('Loading cumulative spend by model');
      expect(card.querySelector('[data-testid="model-stack"]')).toBeNull();
      expect(card.textContent).not.toMatch(/No spend|No usage|\$/);

      fake.hold = false;
      fake.release();
      await flush();
      expect(card.querySelector('.fig-skel')).toBeNull();
      expect(card.querySelector('[data-testid="model-stack"]')).not.toBeNull();
    } finally {
      h.dispose();
    }
  });

  it('a metric flip shows the skeleton for the new metric, never dollars under a tokens heading', async () => {
    const fake = new StackFake({ breakdown: sixModelBreakdown() });
    const h = await mountOverview(fake);
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      expect(chartCard(h.host).textContent).toContain('$42.10');

      fake.hold = true;
      metricButton(h.host, 'tokens').click();
      await flush();
      const card = chartCard(h.host);
      expect(chartTitle(h.host)).toBe('Cumulative tokens by model · 24h');
      expect(text(card.querySelector('.sr-only'))).toBe('Loading cumulative tokens by model');
      expect(card.querySelector('[data-testid="model-stack"]')).toBeNull();
      expect(card.textContent, 'a dollar figure under a tokens heading').not.toContain('$');

      fake.hold = false;
      fake.release();
      await flush();
      expect(card.querySelector('[data-testid="model-stack"]')).not.toBeNull();
      expect(card.textContent).not.toContain('$');
      expect(keyRows(h.host)[0]?.value).toBe(fmtTokensCompact(5_000_000));
    } finally {
      h.dispose();
    }
  });

  it('a poll for the same range and metric keeps the chart mounted, with no skeleton', async () => {
    const fake = new StackFake({ breakdown: sixModelBreakdown() });
    const h = await mountOverview(fake);
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      const figure = chartCard(h.host).querySelector('[data-testid="model-stack"]');
      expect(figure).not.toBeNull();
      const before = reads(fake);

      fake.hold = true;
      void h.store.loadOverview(); // the Overview's poll
      await flush();
      expect(reads(fake)).toBe(before + 1);
      expect(chartCard(h.host).querySelector('.fig-skel')).toBeNull();
      expect(chartCard(h.host).querySelector('[data-testid="model-stack"]')).toBe(figure);

      fake.hold = false;
      fake.release();
      await flush();
      expect(chartCard(h.host).querySelector('[data-testid="model-stack"]')).toBe(figure);
    } finally {
      h.dispose();
    }
  });

  it('selecting by model again after requests is a first load: a skeleton, never the earlier read', async () => {
    const fake = new StackFake({ breakdown: sixModelBreakdown() });
    const h = await mountOverview(fake);
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      expect(chartCard(h.host).querySelector('[data-testid="model-stack"]')).not.toBeNull();
      viewButton(h.host, 'requests').click();
      await flush();

      fake.hold = true;
      viewButton(h.host, 'by model').click();
      await flush();
      const card = chartCard(h.host);
      expect(chartTitle(h.host)).toBe('Cumulative spend by model · 24h');
      expect(card.querySelector('.fig-skel')?.getAttribute('aria-hidden')).toBe('true');
      expect(text(card.querySelector('.sr-only'))).toBe('Loading cumulative spend by model');
      expect(card.querySelector('[data-testid="model-stack"]')).toBeNull();
      expect(card.textContent, "the earlier read's totals").not.toContain('$');

      fake.hold = false;
      fake.release();
      await flush();
      expect(card.querySelector('.fig-skel')).toBeNull();
      expect(card.querySelector('[data-testid="model-stack"]')).not.toBeNull();
    } finally {
      h.dispose();
    }
  });

  it('coming back to the Overview with by model selected is a first load, not the earlier read', async () => {
    const fake = new StackFake({ breakdown: sixModelBreakdown() });
    const h = await mountOverview(fake);
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      expect(chartCard(h.host).querySelector('[data-testid="model-stack"]')).not.toBeNull();
      h.store.go('costs');
      await flush();

      fake.hold = true;
      h.store.go('overview');
      await flush();
      const card = chartCard(h.host);
      expect(card.querySelector('.fig-skel')?.getAttribute('aria-hidden')).toBe('true');
      expect(text(card.querySelector('.sr-only'))).toBe('Loading cumulative spend by model');
      expect(card.querySelector('[data-testid="model-stack"]')).toBeNull();

      fake.hold = false;
      fake.release();
      await flush();
      expect(card.querySelector('.fig-skel')).toBeNull();
      expect(card.querySelector('[data-testid="model-stack"]')).not.toBeNull();
    } finally {
      h.dispose();
    }
  });

  it('says there is nothing to chart, and draws no line, for an empty range', async () => {
    const h = await mountOverview(new StackFake({ breakdown: breakdownWithModels([]) }));
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      const card = chartCard(h.host);
      expect(text(card.querySelector('[data-testid="model-stack-state"]'))).toBe(
        'No spend in this range',
      );
      expect(card.querySelector('[data-testid="model-stack"], canvas, .u-over')).toBeNull();
      metricButton(h.host, 'tokens').click();
      await flush();
      expect(text(chartCard(h.host).querySelector('[data-testid="model-stack-state"]'))).toBe(
        'No usage in this range',
      );
    } finally {
      h.dispose();
    }
  });

  it('a range whose spend is all zero says so under spend, yet draws the tokens', async () => {
    const free = SIX_MODELS.slice(0, 3).map((r) => ({ ...r, spend: 0 }));
    const h = await mountOverview(new StackFake({ breakdown: breakdownWithModels(free) }));
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      expect(text(chartCard(h.host).querySelector('[data-testid="model-stack-state"]'))).toBe(
        'No spend in this range',
      );
      expect(keyRows(h.host)).toEqual([]);
      metricButton(h.host, 'tokens').click();
      await flush();
      expect(keyRows(h.host).map((r) => r.name)).toEqual(['Sonnet 4', 'GPT-5', 'Opus 4']);
    } finally {
      h.dispose();
    }
  });
});

describe('a failed by-model read', () => {
  it('removes the chart under the page notice, never as an empty range, and Retry reads again', async () => {
    const fake = new StackFake({ breakdown: sixModelBreakdown() });
    fake.failStack = true;
    const h = await mountOverview(fake);
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      expect(noticeShown(h.host)).toBe(true);
      expect(text(h.host.querySelector('.notice-title'))).toBe('Couldn’t load');
      const card = chartCard(h.host);
      expect(card.querySelector('[data-testid="model-stack"], .ms-key, .fig-skel')).toBeNull();
      expect(card.textContent).not.toMatch(/No spend|No usage|Loading/);

      const n = reads(fake);
      fake.failStack = false;
      [...h.host.querySelectorAll<HTMLButtonElement>('.notice button')]
        .find((b) => text(b) === 'Retry')!
        .click();
      await flush();
      expect(reads(fake)).toBe(n + 1);
      expect(noticeShown(h.host)).toBe(false);
      expect(chartCard(h.host).querySelector('[data-testid="model-stack"]')).not.toBeNull();
    } finally {
      h.dispose();
    }
  });

  it('does not outlive the view: selecting requests clears the notice and reads nothing more', async () => {
    const fake = new StackFake({ breakdown: sixModelBreakdown() });
    fake.failStack = true;
    const h = await mountOverview(fake);
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      expect(noticeShown(h.host)).toBe(true);
      const n = reads(fake);
      viewButton(h.host, 'requests').click();
      await flush();
      expect(noticeShown(h.host)).toBe(false);
      await h.store.loadOverview();
      expect(reads(fake)).toBe(n);
      expect(noticeShown(h.host)).toBe(false);
    } finally {
      h.dispose();
    }
  });
});

describe('the key and its totals are the Spend by model card’s own', () => {
  it('six models: the key lists the card’s top three, with the same names and figures, then Other', async () => {
    const h = await mountOverview(new StackFake({ breakdown: sixModelBreakdown() }));
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      const key = keyRows(h.host);
      const card = cardRows(h.host);
      expect(key.slice(0, 3).map(({ name, value }) => ({ name, value }))).toEqual(card.slice(0, 3));
      // Rank order, Other last, names in Mono and Other not.
      expect(key.map((r) => r.name)).toEqual([
        'Opus 4',
        'Sonnet 4',
        'Gemini Pro',
        'Other · 3 models',
      ]);
      expect(key.map((r) => r.mono)).toEqual([true, true, true, false]);
      expect(text(chartCard(h.host).querySelector('.ms-caption'))).toContain(
        'top 3 of 6 models, the rest as Other',
      );
      // Other is the range total less the drawn three.
      const all = SIX_MODELS.reduce((s, r) => s + microsOfUsd(r.spend), 0);
      const drawn = card.slice(0, 3).reduce((s, r) => s + microsOfUsd(Number(r.value.slice(1))), 0);
      expect(key[3]?.value).toBe(money(all - drawn, 'cents'));
    } finally {
      h.dispose();
    }
  });

  it('twelve models: Other is the range total less the three drawn, not the card’s rows 4 to 10', async () => {
    const h = await mountOverview(new StackFake({ breakdown: twelveModelBreakdown() }));
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      const card = cardRows(h.host);
      expect(card).toHaveLength(10); // the card omits two models
      const key = keyRows(h.host);
      const other = key.at(-1);
      expect(other?.name).toBe('Other · 9 models');

      const micros = (r: { spend: number }): number => microsOfUsd(r.spend);
      const all = TWELVE_MODELS.reduce((s, r) => s + micros(r), 0);
      const topThree = [...TWELVE_MODELS]
        .sort((a, b) => b.spend - a.spend || a.key.localeCompare(b.key))
        .slice(0, 3)
        .reduce((s, r) => s + micros(r), 0);
      expect(other?.value).toBe(money(all - topThree, 'cents'));

      const cardRest = card
        .slice(3)
        .reduce((s, r) => s + microsOfUsd(Number(r.value.replace('$', ''))), 0);
      expect(other?.value, 'Other equalled the card’s remaining rows').not.toBe(
        money(cardRest, 'cents'),
      );
      expect(text(chartCard(h.host).querySelector('.ms-caption'))).toContain(
        'top 3 of 12 models, the rest as Other',
      );
    } finally {
      h.dispose();
    }
  });

  it('under tokens the key and the card agree on the three largest, by tokens', async () => {
    const h = await mountOverview(new StackFake({ breakdown: sixModelBreakdown() }));
    try {
      viewButton(h.host, 'by model').click();
      await flush();
      metricButton(h.host, 'tokens').click();
      await flush();
      const key = keyRows(h.host);
      expect(key.slice(0, 3).map(({ name, value }) => ({ name, value }))).toEqual(
        cardRows(h.host).slice(0, 3),
      );
      expect(key.slice(0, 3).map((r) => r.name)).toEqual(['Gemini Pro', 'Sonnet 4', 'GPT-5']);
    } finally {
      h.dispose();
    }
  });
});
