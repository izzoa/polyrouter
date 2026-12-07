/** Costs page subscription/cash split (split-subscription-spend, then stop-pricing-subscriptions).
 *
 * The headline reports money owed. A subscription request is included with a flat-rate plan:
 * new traffic records cost 0, and traffic recorded before subscriptions stopped being priced keeps
 * its API-equivalent amount in the API's `subscriptionSpend`. No dashboard figure states
 * subscription dollars (D10); plan traffic is counted as `included` in the request mix, never
 * inside the headline.
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import type { AnalyticsSummary } from './data/api';
import { App } from './App';
import { createAppStore } from './state/appState';
import { AppProvider } from './state/context';
import { DEFAULT_SUMMARY, FakeApiClient } from './test/fakeClient';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

async function mountCosts(summary: Partial<AnalyticsSummary>): Promise<{
  host: HTMLElement;
  dispose: () => void;
}> {
  const fake = new FakeApiClient({ summary: { ...DEFAULT_SUMMARY, ...summary } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const dispose = render(
    () => (
      <AppProvider store={createAppStore(fake)}>
        <App live={false} />
      </AppProvider>
    ),
    host,
  );
  await flush();
  const nav = [...host.querySelectorAll<HTMLElement>('.nav-item span')].find(
    (e) => e.textContent?.trim() === 'Costs',
  );
  nav?.click();
  await flush();
  return {
    host,
    dispose: () => {
      dispose();
      host.remove();
    },
  };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Costs — no subscription dollar figure is stated (stop-pricing-subscriptions D10)', () => {
  it('reports cash in the headline and renders no subscription dollar cell for a range holding subscriptionSpend', async () => {
    const h = await mountCosts({ spend: 2, subscriptionSpend: 5, cashSpend: 2 });
    try {
      expect(h.host.textContent).toContain('$2.00');
      // The removed cell: neither its label, its element, nor its dollar figure is drawn.
      // Case-insensitive, or a capitalised cell label would pass this vacuously.
      expect(h.host.textContent).not.toMatch(/served on subscription/i);
      expect(h.host.querySelector('[data-readout="subscription"]')).toBeNull();
      // The strip, where the cell sat, states no subscription dollar figure (the breakdown panels
      // below carry their own `$5.00` for an agent, so the whole page cannot be searched for it).
      expect(h.host.querySelector('[data-readout-strip]')?.textContent).not.toContain('$5');
      expect(h.host.textContent).not.toContain('5.0000');
      // The headline must not silently present a combined total, and still says what it excludes.
      expect(h.host.textContent).toContain('excludes subscription');
      expect(h.host.textContent).not.toContain('$7.00');
    } finally {
      h.dispose();
    }
  });

  it('renders no subscription line at all when the range has none', async () => {
    const h = await mountCosts({ spend: 2, subscriptionSpend: 0, cashSpend: 2 });
    try {
      // Absent, not a "$0.00 on subscription" claim.
      expect(h.host.textContent).not.toMatch(/served on subscription/i);
    } finally {
      h.dispose();
    }
  });

  it('discloses unclassified spend rather than calling it cash', async () => {
    const h = await mountCosts({ spend: 3, cashSpend: 1, unknownSpend: 2 });
    try {
      expect(h.host.textContent).toContain('before subscription tracking');
    } finally {
      h.dispose();
    }
  });

  // adopt-figure-states 3.3 (D2): the unclassified line is a cents slot, so a positive amount
  // below a cent reads `<$0.01`, never `$0.00` or four decimals. A sub-cent `subscriptionSpend`
  // is not drawn at all.
  it('reads a sub-cent unclassified amount below precision, and draws no sub-cent subscription value', async () => {
    const h = await mountCosts({ spend: 3, subscriptionSpend: 0.004, unknownSpend: 0.003 });
    try {
      expect(h.host.querySelector('[data-readout="subscription"]')).toBeNull();
      const sub = h.host.querySelector('[data-readout="spend"] .readout-sub div')?.textContent;
      expect(sub?.replace(/\s+/g, ' ').trim()).toBe(
        'includes <$0.01 recorded before subscription tracking — cannot be classified',
      );
      expect(h.host.textContent).not.toMatch(/\$0\.00[0-9]/);
    } finally {
      h.dispose();
    }
  });

  // redesign-readout-strip 2.2 (FD1): Costs takes the rows layout. The estimate-priced figure is
  // a row beside the spend cell, absent at zero, and with none there is no rows column at all.
  // The subscription row is gone (stop-pricing-subscriptions D10): `subscriptionSpend` never
  // draws a row, so it is the estimate-priced figure alone that decides the rows column.
  it('lays the estimate-priced figure out as a row beside spend, absent when zero, and never a subscription row', async () => {
    const rowsOf = (host: HTMLElement): string[][] =>
      [...host.querySelectorAll('[data-readout-strip] [data-readout-rows] > .readout-row')].map(
        (r) => [
          r.getAttribute('data-readout') ?? '',
          ...[...r.children].map((c) => c.textContent ?? ''),
        ],
      );
    const focalSub = (host: HTMLElement): string =>
      (host.querySelector('[data-readout="spend"] .readout-sub')?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim();
    const both = await mountCosts({
      spend: 2,
      cashSpend: 2,
      subscriptionSpend: 5,
      nativeFamilySpend: 0.0042,
    });
    try {
      expect(rowsOf(both.host)).toEqual([
        ['estimate-priced', 'Estimate-priced', '$0.0042', 'counted in spend'],
      ]);
      expect(focalSub(both.host)).toBe(
        'both ledgers, excludes subscription · 3 requests with estimated usage',
      );
      // No Overview-style secondary line either (D2).
      expect(both.host.querySelector('.readout-secondary')).toBeNull();
    } finally {
      both.dispose();
    }
    const one = await mountCosts({
      spend: 2,
      cashSpend: 2,
      subscriptionSpend: 0,
      nativeFamilySpend: 0.0042,
    });
    try {
      expect(rowsOf(one.host).map((r) => r[0])).toEqual(['estimate-priced']);
    } finally {
      one.dispose();
    }
    // A range holding `subscriptionSpend` and nothing estimate-priced has no rows column.
    const subOnly = await mountCosts({
      spend: 2,
      cashSpend: 2,
      subscriptionSpend: 5,
      nativeFamilySpend: 0,
    });
    try {
      expect(subOnly.host.querySelector('[data-readout-rows], .readout-row')).toBeNull();
    } finally {
      subOnly.dispose();
    }
    const none = await mountCosts({
      spend: 2,
      cashSpend: 2,
      subscriptionSpend: 0,
      nativeFamilySpend: 0,
    });
    try {
      expect(none.host.querySelector('[data-readout-rows], .readout-row')).toBeNull();
      expect(focalSub(none.host)).toBe(
        'both ledgers, excludes subscription · 3 requests with estimated usage',
      );
    } finally {
      none.dispose();
    }
  });

  it('hides the unclassified note once history has aged out', async () => {
    const h = await mountCosts({ spend: 3, cashSpend: 3, unknownSpend: 0 });
    try {
      expect(h.host.textContent).not.toContain('before subscription tracking');
    } finally {
      h.dispose();
    }
  });
});

describe('Costs — the four-way request mix', () => {
  it('shows every category with a count beside its percentage', async () => {
    const h = await mountCosts({
      freeRequests: 5,
      subscriptionPricedRequests: 3,
      cashPricedRequests: 1,
      unpricedRequests: 1,
    });
    try {
      const text = h.host.textContent ?? '';
      expect(text).toContain('free 50% (5)');
      expect(text).toContain('included 30% (3)');
      expect(text).toContain('other priced 10% (1)');
      expect(text).toContain('unknown 10% (1)');
      // "API keys only" would be false — the cash bucket also holds custom/local rows.
      expect(text).not.toContain('API key');
      // The retired spelling of the plan category and of the unknown one.
      expect(text).not.toMatch(/\bsubscription \d+%|unpriced \d+%/);
    } finally {
      h.dispose();
    }
  });

  // stop-pricing-subscriptions 6.5 (dashboard-analytics "The mix card is titled and captioned
  // for plan traffic").
  it('is titled `Free, included and paid` and captioned for plan traffic, with no prepaid wording', async () => {
    const h = await mountCosts({ freeRequests: 5 });
    try {
      const card = [...h.host.querySelectorAll<HTMLElement>('.panel.card')].find(
        (c) => c.querySelector('.stat-label')?.textContent === 'Free, included and paid',
      );
      expect(card, 'the mix card carries the new title').toBeDefined();
      const caption = [...card!.querySelectorAll<HTMLElement>('.t-caption')]
        .map((e) => e.textContent?.replace(/\s+/g, ' ').trim())
        .find((t) => t?.startsWith('By request count'));
      expect(caption).toBe(
        'By request count; plan traffic is included with the subscription and carries no cost.',
      );
      expect(h.host.textContent).not.toMatch(/prepaid|reported separately|Free vs prepaid/i);
    } finally {
      h.dispose();
    }
  });

  // dashboard-analytics "Included counts new and earlier subscription requests" and "Included
  // requests are not counted as free": 10 recorded at cost 0 and 5 recorded before the upgrade
  // at an API-equivalent cost are ONE included count, and the total adds `includedRequests`.
  it('counts plan traffic recorded at zero and recorded before the upgrade as one included category', async () => {
    const h = await mountCosts({
      requests: 49,
      freeRequests: 8,
      includedRequests: 10,
      subscriptionPricedRequests: 5,
      cashPricedRequests: 20,
      unpricedRequests: 0,
      notBilledRequests: 6,
    });
    try {
      const text = h.host.textContent ?? '';
      // Over 43 requests that ran (8 + 15 + 20): 8/43 = 19%, 15/43 = 35%, 20/43 = 47%.
      expect(text).toContain('free 19% (8)');
      expect(text).toContain('included 35% (15)');
      expect(text).toContain('other priced 47% (20)');
      expect(h.host.querySelector('[data-testid="not-billed-caption"]')?.textContent).toContain(
        '6 not billed',
      );
      const bar = h.host.querySelector<HTMLElement>('[data-testid="mix-bar"]');
      expect(bar?.children).toHaveLength(4);
      expect(
        [...(bar?.children ?? [])].map((s) => parseFloat((s as HTMLElement).style.width)),
      ).toEqual([19, 35, 47, 0]);
    } finally {
      h.dispose();
    }
  });

  it('a range of only included traffic shows it as included, and no subscription figure', async () => {
    const h = await mountCosts({
      requests: 12,
      spend: 0,
      cashSpend: 0,
      freeRequests: 0,
      includedRequests: 12,
      subscriptionPricedRequests: 0,
      cashPricedRequests: 0,
      unpricedRequests: 0,
      subscriptionSpend: 0,
    });
    try {
      expect(h.host.textContent).toContain('included 100% (12)');
      expect(h.host.textContent).toContain('free 0% (0)');
      expect(h.host.textContent).not.toMatch(/on subscription|served on subscription/i);
      expect(h.host.textContent).toContain('$0.00');
    } finally {
      h.dispose();
    }
  });

  it('keeps the two priced categories adjacent and in one accent family', async () => {
    const h = await mountCosts({
      freeRequests: 5,
      subscriptionPricedRequests: 3,
      cashPricedRequests: 1,
      unpricedRequests: 1,
    });
    try {
      const bar = h.host.querySelector<HTMLElement>('[data-testid="mix-bar"]');
      const segs = [...(bar?.children ?? [])] as HTMLElement[];
      expect(segs).toHaveLength(4);
      // Order matters: included and other-priced sit next to each other so the pair still
      // reads as one block subdivided.
      expect(segs[1]?.style.background).toBe('var(--accent-bg)');
      expect(segs[2]?.style.background).toBe('var(--accent)');
      // A single-accent lock — no second hue for any segment.
      expect(segs.map((s) => s.style.background)).not.toContain('var(--amber)');
    } finally {
      h.dispose();
    }
  });

  it('keeps a non-zero category visible instead of rounding it away', async () => {
    const h = await mountCosts({
      freeRequests: 999,
      subscriptionPricedRequests: 1,
      cashPricedRequests: 0,
      unpricedRequests: 0,
    });
    try {
      const bar = h.host.querySelector<HTMLElement>('[data-testid="mix-bar"]');
      const segs = [...(bar?.children ?? [])] as HTMLElement[];
      // 1 of 1000 rounds to 0% — it must still be drawn, or the card would claim the
      // category is empty.
      expect(parseFloat(segs[1]?.style.width ?? '0')).toBeGreaterThan(0);
      // A genuinely empty category stays empty.
      expect(parseFloat(segs[3]?.style.width ?? '0')).toBe(0);
    } finally {
      h.dispose();
    }
  });
});

describe('Costs — the request mix states a share of nothing as not applicable (adopt-figure-states D5)', () => {
  it('reads every share of an empty range as not applicable, keeping the measured counts', async () => {
    const h = await mountCosts({
      requests: 0,
      freeRequests: 0,
      subscriptionPricedRequests: 0,
      cashPricedRequests: 0,
      unpricedRequests: 0,
      notBilledRequests: 0,
      estimatedCount: 0,
    });
    try {
      const legend = h.host.querySelector<HTMLElement>('.t-caption[data-measure="request-mix"]');
      expect(legend?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        'free not applicable (0) included not applicable (0) ' +
          'other priced not applicable (0) unknown not applicable (0)',
      );
      // In Ink 3, the legend's own ink.
      expect(legend?.style.color).toBe('var(--text3)');
      expect(h.host.textContent).not.toMatch(/\b0%|NaN/);
      // An empty bar draws no segment.
      const segs = [...(h.host.querySelector('[data-testid="mix-bar"]')?.children ?? [])];
      expect(segs.map((e) => (e as HTMLElement).style.width)).toEqual(['0%', '0%', '0%', '0%']);
    } finally {
      h.dispose();
    }
  });

  it('a range where nothing ran but some were not billed still has no share, and says why', async () => {
    const h = await mountCosts({
      requests: 3,
      freeRequests: 0,
      subscriptionPricedRequests: 0,
      cashPricedRequests: 0,
      unpricedRequests: 0,
      notBilledRequests: 3,
    });
    try {
      expect(h.host.textContent).toContain('free not applicable (0)');
      expect(h.host.querySelector('[data-testid="not-billed-caption"]')?.textContent).toContain(
        '3 not billed',
      );
    } finally {
      h.dispose();
    }
  });
});

describe('Costs — requests no provider ran are captioned, not counted (zero-cost-unbilled-errors)', () => {
  // 8 free + 20 paid ran; 6 more were never sent or were rejected. `requests` counts all 34
  // and the mix is computed over the 28 that ran.
  const RAN_AND_NOT_BILLED = {
    requests: 34,
    freeRequests: 8,
    subscriptionPricedRequests: 0,
    cashPricedRequests: 20,
    unpricedRequests: 0,
    notBilledRequests: 6,
  };

  it('computes the segments over the 28 requests that ran and shows a muted "6 not billed" caption', async () => {
    const h = await mountCosts(RAN_AND_NOT_BILLED);
    try {
      const text = h.host.textContent ?? '';
      // 8/28 = 29% and 20/28 = 71%. Over 34 they would read 24% and 59% — the 6 not-billed
      // rows must not sit in the denominator, and must not inflate "free".
      expect(text).toContain('free 29% (8)');
      expect(text).toContain('other priced 71% (20)');
      const caption = h.host.querySelector<HTMLElement>('[data-testid="not-billed-caption"]');
      expect(caption?.textContent).toContain('6 not billed');
      // Muted, never a new colour: the existing text3 token.
      expect(caption?.getAttribute('style')).toContain('var(--text3)');
      // No fifth category: still exactly four bar segments and four legend entries.
      const bar = h.host.querySelector<HTMLElement>('[data-testid="mix-bar"]');
      expect(bar?.children).toHaveLength(4);
      const widths = [...(bar?.children ?? [])].map((s) =>
        parseFloat((s as HTMLElement).style.width),
      );
      expect(widths).toEqual([29, 0, 71, 0]);
    } finally {
      h.dispose();
    }
  });

  it('renders no caption, and the mix exactly as before, when the range has none', async () => {
    const h = await mountCosts({ ...RAN_AND_NOT_BILLED, requests: 28, notBilledRequests: 0 });
    try {
      expect(h.host.querySelector('[data-testid="not-billed-caption"]')).toBeNull();
      expect(h.host.textContent).not.toContain('not billed');
      expect(h.host.textContent).toContain('free 29% (8)');
    } finally {
      h.dispose();
    }
  });
});
