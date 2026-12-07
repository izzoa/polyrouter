/**
 * A model's price in words, everywhere it is painted (stop-pricing-subscriptions D6, D7;
 * dashboard-config "Providers and pickers label a model price from its source").
 *
 * The label follows the server's EXPLICIT price source, never an inference:
 *  - `included` (a subscription provider's model, or a flat-rate custom provider's) reads the bare
 *    word `included`, in Ink 2, with no `$0`, no `free` and no `· est.`;
 *  - `provider` (a model of a custom provider the owner billed free) reads `$0 free`;
 *  - an absent price reads `unknown`, whatever the provider's kind, and is never `included`;
 *  - every other source reads exactly as it did.
 * The Providers price line, its provenance line, the batch-rate line, the chain editor and the
 * add-model picker all read the one rule, so they cannot disagree.
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { EffectivePrice, ModelDto, ProviderDto, TierDto, TierEntryDto } from './data/api';
import { batchHelpLines } from './components/BatchModeHelp';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { DEFAULT_SESSION, FakeApiClient, UNRECORDED_HEALTH } from './test/fakeClient';
import { labelText } from './test/labelText';

const NOW = '2026-12-04T12:00:00.000Z';

const ep = (over: Partial<EffectivePrice>): EffectivePrice => ({
  inputPricePer1m: 0,
  outputPricePer1m: 0,
  cacheReadPricePer1m: null,
  cacheWritePricePer1m: null,
  cacheWrite1hPricePer1m: null,
  cacheWrite1hBasis: null,
  isFree: false,
  source: 'bundled',
  estimated: false,
  ...over,
});

const INCLUDED = ep({ source: 'included', isFree: true });
const PROVIDER_FREE = ep({ source: 'provider', isFree: true });
const CATALOG = ep({ inputPricePer1m: 3, outputPricePer1m: 15, source: 'bundled' });
const CATALOG_EST = ep({
  inputPricePer1m: 1,
  outputPricePer1m: 2,
  source: 'native_family',
  estimated: true,
});

const mkProvider = (over: Partial<ProviderDto> = {}): ProviderDto => ({
  id: 'p1',
  name: 'Fixture provider',
  kind: 'api_key',
  protocol: 'openai_compatible',
  baseUrl: 'https://1.1.1.1/v1',
  status: 'ok',
  maxTokensSpelling: 'auto',
  hasCredential: true,
  oauthPreset: null,
  credentialExpiresAt: null,
  credentialError: null,
  firstByteTimeoutMs: null,
  idleTimeoutMs: null,
  autoPruneUnlisted: true,
  imitateClientIdentity: false,
  clientIdentity: null,
  createdAt: NOW,
  ...UNRECORDED_HEALTH,
  ...over,
});

const mkModel = (id: string, over: Partial<ModelDto> = {}): ModelDto => ({
  id,
  providerId: 'p1',
  externalModelId: `ext-${id}`,
  displayName: null,
  isFree: false,
  inputPricePer1m: null,
  outputPricePer1m: null,
  effectivePrice: null,
  listedPrice: null,
  variant: null,
  baseExternalModelId: null,
  batchCapable: false,
  batchEffectivePrice: null,
  lastSyncedAt: NOW,
  unlistedSince: null,
  ...over,
});

const disposers: (() => void)[] = [];

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

interface Harness {
  host: HTMLElement;
  store: AppStore;
  fake: FakeApiClient;
}

async function mount(
  hash: string,
  opts: ConstructorParameters<typeof FakeApiClient>[0] = {},
): Promise<Harness> {
  globalThis.history.replaceState(null, '', `/#/${hash}`);
  const fake = new FakeApiClient({ session: DEFAULT_SESSION, ...opts });
  const store = createAppStore(fake);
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
  return { host, store, fake };
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

/** A label's leaf parts: each no-wrap span's text and its own colour ('' = the slot's ink). */
const parts = (label: Element | null | undefined): [string, string][] =>
  [...(label?.querySelectorAll<HTMLElement>('span') ?? [])]
    .filter((sp) => sp.children.length === 0)
    .map((sp) => [sp.textContent ?? '', sp.style.color]);

const text = (el: Element | null | undefined): string =>
  el === null || el === undefined ? '' : labelText(el);

const INCLUDED_PARTS: [string, string][] = [['included', 'var(--text2)']];
const UNKNOWN_PARTS: [string, string][] = [['unknown', 'var(--text3)']];

const openModels = async (h: Harness, providerName: string): Promise<void> => {
  const card = [...h.host.querySelectorAll<HTMLElement>('.card')].find((c) =>
    (c.textContent ?? '').includes(providerName),
  )!;
  [...card.querySelectorAll('button')].find((b) => labelText(b) === 'Models')!.click();
  await flush();
};

const priceLine = (h: Harness, externalId: string): HTMLElement | null =>
  h.host.querySelector<HTMLElement>(`[data-price-line="${externalId}"]`);
const provenance = (h: Harness, externalId: string): string =>
  h.host.querySelector(`[data-price-provenance="${externalId}"]`)?.textContent?.trim() ?? '';

describe('the Providers price line and its provenance', () => {
  it('reads a subscription provider’s plan model as the bare word `included`, in Ink 2', async () => {
    const h = await mount('providers', {
      providers: [mkProvider({ kind: 'subscription', name: 'Plan one' })],
      models: { p1: [mkModel('m1', { effectivePrice: INCLUDED })] },
    });
    await openModels(h, 'Plan one');
    const line = priceLine(h, 'ext-m1');
    expect(text(line)).toBe('included');
    expect(parts(line)).toEqual(INCLUDED_PARTS);
    expect(text(line)).not.toMatch(/\$|free|est\./);
    expect(provenance(h, 'ext-m1')).toBe('included with the subscription');
  });

  it('reads a flat-rate custom provider’s model as `included` too', async () => {
    const h = await mount('providers', {
      providers: [mkProvider({ kind: 'custom', billingMode: 'flat_rate', name: 'Flat custom' })],
      models: { p1: [mkModel('m1', { effectivePrice: INCLUDED })] },
    });
    await openModels(h, 'Flat custom');
    expect(text(priceLine(h, 'ext-m1'))).toBe('included');
    expect(provenance(h, 'ext-m1')).toBe('included with the subscription');
  });

  it('never shows a plan model’s provider-listed figure beside `included`', async () => {
    const h = await mount('providers', {
      providers: [mkProvider({ kind: 'subscription', name: 'Plan one' })],
      models: {
        p1: [
          mkModel('m1', {
            effectivePrice: INCLUDED,
            listedPrice: { inputPricePer1m: 9, outputPricePer1m: 99 } as never,
          }),
        ],
      },
    });
    await openModels(h, 'Plan one');
    const row = h.host
      .querySelector<HTMLElement>('[data-price-line="ext-m1"]')!
      .closest('div')!.parentElement!;
    expect(text(row)).not.toContain('$9');
    expect(text(row)).not.toContain('$99');
    expect(provenance(h, 'ext-m1')).toBe('included with the subscription');
  });

  it('reads a free-billed custom provider’s model as `$0 free`, with only `free` green', async () => {
    const h = await mount('providers', {
      providers: [mkProvider({ kind: 'custom', billingMode: 'free', name: 'Free custom' })],
      models: { p1: [mkModel('m1', { effectivePrice: PROVIDER_FREE })] },
    });
    await openModels(h, 'Free custom');
    const line = priceLine(h, 'ext-m1');
    expect(text(line)).toBe('$0 free');
    expect(parts(line)).toEqual([
      ['$0', ''],
      ['free', 'var(--green-text)'],
    ]);
    expect(provenance(h, 'ext-m1')).toBe('free — set on this provider');
  });

  it('keeps an owner’s own price on a custom model under any billing choice, and says so', async () => {
    const h = await mount('providers', {
      providers: [mkProvider({ kind: 'custom', billingMode: 'flat_rate', name: 'Flat custom' })],
      models: {
        p1: [
          mkModel('own', {
            inputPricePer1m: 2,
            outputPricePer1m: 6,
            effectivePrice: ep({ inputPricePer1m: 2, outputPricePer1m: 6, source: 'model' }),
          }),
          mkModel('ownfree', {
            isFree: true,
            effectivePrice: ep({ isFree: true, source: 'model' }),
          }),
        ],
      },
    });
    await openModels(h, 'Flat custom');
    expect(text(priceLine(h, 'ext-own'))).toBe('$2 / $6 per 1M');
    expect(provenance(h, 'ext-own')).toBe('you set this');
    expect(text(priceLine(h, 'ext-ownfree'))).toBe('$0 free');
    expect(provenance(h, 'ext-ownfree')).toBe('free — you set this');
  });

  it('keeps an API-key provider’s catalog price exactly as it was', async () => {
    const h = await mount('providers', {
      providers: [mkProvider({ kind: 'api_key', name: 'Keyed one' })],
      models: {
        p1: [
          mkModel('cat', { effectivePrice: CATALOG }),
          mkModel('est', { effectivePrice: CATALOG_EST }),
        ],
      },
    });
    await openModels(h, 'Keyed one');
    expect(text(priceLine(h, 'ext-cat'))).toBe('$3 / $15 per 1M');
    expect(provenance(h, 'ext-cat')).toBe('from the price catalog');
    expect(text(priceLine(h, 'ext-est'))).toBe('$1 / $2 per 1M · est.');
    expect(provenance(h, 'ext-est')).toBe('native family · estimate');
  });

  it.each([
    ['an API-key', 'api_key'],
    ['a subscription', 'subscription'],
    ['a custom', 'custom'],
    ['a local', 'local'],
  ] as const)(
    'reads an absent price on %s provider as `unknown`, never `included`',
    async (_name, kind) => {
      const h = await mount('providers', {
        providers: [mkProvider({ kind, name: 'Any one' })],
        models: { p1: [mkModel('m1', { effectivePrice: null })] },
      });
      await openModels(h, 'Any one');
      const line = priceLine(h, 'ext-m1');
      expect(text(line)).toBe('unknown');
      expect(parts(line)).toEqual(UNKNOWN_PARTS);
      expect(provenance(h, 'ext-m1')).toBe('unknown — cost not tracked');
      expect(text(line)).not.toContain('included');
    },
  );

  it('offers the Free tick and Save price for a custom and a local provider’s models, and for no other kind', async () => {
    const h = await mount('providers', {
      providers: [
        mkProvider({ id: 'pc', kind: 'custom', name: 'Custom one', billingMode: 'flat_rate' }),
        mkProvider({ id: 'pl', kind: 'local', name: 'Local one' }),
        mkProvider({ id: 'pa', kind: 'api_key', name: 'Keyed one' }),
        mkProvider({ id: 'ps', kind: 'subscription', name: 'Plan one' }),
      ],
      models: {
        pc: [mkModel('c1', { providerId: 'pc', effectivePrice: INCLUDED })],
        pl: [mkModel('l1', { providerId: 'pl', effectivePrice: null })],
        pa: [mkModel('a1', { providerId: 'pa', effectivePrice: CATALOG })],
        ps: [mkModel('s1', { providerId: 'ps', effectivePrice: INCLUDED })],
      },
    });
    for (const name of ['Custom one', 'Local one', 'Keyed one', 'Plan one']) {
      await openModels(h, name);
    }
    const editorOn = (id: string): boolean => {
      const row = priceLine(h, `ext-${id}`)!.closest('div')!.parentElement!;
      return text(row).includes('Free (no per-token cost)') && text(row).includes('Save price');
    };
    expect(editorOn('c1')).toBe(true);
    expect(editorOn('l1')).toBe(true);
    expect(editorOn('a1')).toBe(false);
    expect(editorOn('s1')).toBe(false);
  });

  it('states the batch rate in the same words: included, free, a price or unknown', async () => {
    const base = (id: string, batch: EffectivePrice | null): ModelDto[] => [
      mkModel(id, { effectivePrice: CATALOG, batchEffectivePrice: batch, batchCapable: true }),
      mkModel(`${id}-batch`, {
        externalModelId: `ext-${id}-batch`,
        variant: 'batch',
        baseExternalModelId: `ext-${id}`,
        effectivePrice: null,
      }),
    ];
    const h = await mount('providers', {
      providers: [mkProvider({ kind: 'api_key', name: 'Keyed one' })],
      models: {
        p1: [
          ...base('a', INCLUDED),
          ...base('b', PROVIDER_FREE),
          ...base('c', ep({ inputPricePer1m: 1, outputPricePer1m: 7.5, source: 'bundled' })),
          ...base('d', null),
        ],
      },
    });
    await openModels(h, 'Keyed one');
    const rate = (id: string): string =>
      text(h.host.querySelector(`[data-batch-rate="ext-${id}"]`)).replace(
        /\s*· not routable.*/,
        '',
      );
    expect(rate('a')).toBe('batch rate · included');
    expect(rate('b')).toBe('batch rate · $0 free');
    expect(rate('c')).toBe('batch rate · $1 / $7.5 per 1M');
    expect(rate('d')).toBe('batch rate · unknown');
  });

  it('never paints the retired word anywhere on the page', async () => {
    const h = await mount('providers', {
      providers: [
        mkProvider({ id: 'p1', kind: 'subscription', name: 'Plan one' }),
        mkProvider({ id: 'p2', kind: 'api_key', name: 'Keyed one' }),
      ],
      models: {
        p1: [mkModel('m1', { effectivePrice: INCLUDED })],
        p2: [mkModel('m2', { providerId: 'p2', effectivePrice: null })],
      },
    });
    await openModels(h, 'Plan one');
    await openModels(h, 'Keyed one');
    expect(document.body.textContent).not.toMatch(/unpriced/i);
  });
});

describe('the chain editor and the add-model picker', () => {
  const TIER: TierDto = {
    interactiveMode: 'refuse',
    bridgeAttemptDeadlineMs: 10_800_000,
    bridgeTurnTotalMs: 86_400_000,
    bridgeCacheTtl: 'keep',
    id: 't1',
    key: 'default',
    displayName: 'Default',
    description: null,
    createdAt: NOW,
  };
  const entry = (modelId: string, position: number): TierEntryDto => ({
    id: `e-${modelId}`,
    tierId: 't1',
    modelId,
    position,
    mode: 'any',
    model: null,
  });

  const mountRouting = (): Promise<Harness> =>
    mount('routing', {
      providers: [mkProvider({ kind: 'subscription', name: 'Plan one' })],
      models: {
        p1: [
          // In the chain:
          mkModel('inc', { effectivePrice: INCLUDED }),
          mkModel('unk', { effectivePrice: null }),
          mkModel('free', { effectivePrice: PROVIDER_FREE }),
          mkModel('cat', { effectivePrice: CATALOG }),
          // Addable (so in the picker):
          mkModel('pinc', { effectivePrice: INCLUDED }),
          mkModel('punk', { effectivePrice: null }),
          mkModel('pfree', { effectivePrice: PROVIDER_FREE }),
          mkModel('pcat', { effectivePrice: CATALOG }),
        ],
      },
      tiers: [TIER],
      tierEntries: { t1: [entry('inc', 0), entry('unk', 1), entry('free', 2), entry('cat', 3)] },
    });

  it('names each chain row’s price from its source, `included` in Ink 2 and `unknown` in Ink 3', async () => {
    const h = await mountRouting();
    const card = h.host.querySelector<HTMLElement>('.panel')!;
    const prices = [...card.querySelectorAll('.chain-row .chain-price')];
    expect(prices.map((p) => text(p))).toEqual([
      'included',
      'unknown',
      '$0 free',
      '$3 / $15 per 1M',
    ]);
    expect(parts(prices[0])).toEqual(INCLUDED_PARTS);
    expect(parts(prices[1])).toEqual(UNKNOWN_PARTS);
    expect((prices[0] as HTMLElement).style.color).toBe('var(--text3)');
  });

  it('names each picker option’s price from its source, in the same words', async () => {
    const h = await mountRouting();
    const card = h.host.querySelector<HTMLElement>('.panel')!;
    const input = card.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flush();
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    const priceOf = (name: string): HTMLElement | null =>
      options
        .find((o) => o.querySelector('span')?.textContent?.trim() === `ext-${name}`)
        ?.querySelector<HTMLElement>('.mp-price') ?? null;
    expect(text(priceOf('pinc'))).toBe('included');
    expect(parts(priceOf('pinc'))).toEqual(INCLUDED_PARTS);
    expect(text(priceOf('punk'))).toBe('unknown');
    expect(text(priceOf('pfree'))).toBe('$0 free');
    expect(text(priceOf('pcat'))).toBe('$3 / $15 per 1M');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush();
    expect(document.body.textContent).not.toMatch(/unpriced/i);
  });
});

describe('the batch help names the synchronous price in the same words', () => {
  const model = (sync: EffectivePrice | null): ModelDto =>
    mkModel('m1', {
      effectivePrice: sync,
      batchEffectivePrice: ep({ inputPricePer1m: 5, outputPricePer1m: 15, source: 'bundled' }),
      batchCapable: true,
    });
  const line = (sync: EffectivePrice | null): string =>
    batchHelpLines(model(sync)).find((l) => l.startsWith('Batch $')) ?? '';

  it('says included for a plan model, never a `$0 / $0` pair', () => {
    expect(line(INCLUDED)).toBe('Batch $5.00 / $15.00 per 1M — synchronous is included.');
  });

  it('says free for a model its provider is billed free, unknown for no price, and the price otherwise', () => {
    expect(line(PROVIDER_FREE)).toBe('Batch $5.00 / $15.00 per 1M — synchronous is free.');
    expect(line(null)).toBe('Batch $5.00 / $15.00 per 1M — synchronous is unknown.');
    expect(line(CATALOG)).toBe('Batch $5.00 / $15.00 per 1M — synchronous is $3.00 / $15.00.');
  });

  it('says the batch rate itself is included when the batch price is a plan’s', () => {
    const lines = batchHelpLines(
      mkModel('m1', { batchEffectivePrice: INCLUDED, batchCapable: true }),
    );
    expect(lines).toContain('Batch rate: included.');
    expect(lines.join(' ')).not.toMatch(/free|\$0/);
  });

  it('keeps a free batch rate free', () => {
    const lines = batchHelpLines(
      mkModel('m1', { batchEffectivePrice: PROVIDER_FREE, batchCapable: true }),
    );
    expect(lines).toContain('Batch rate: free.');
  });
});
