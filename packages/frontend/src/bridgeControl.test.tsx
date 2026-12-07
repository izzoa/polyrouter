/**
 * The Routing tier card's batch-bridge control and its confirm dialog (add-batch-bridge task
 * 14.4; `dashboard-config` "The bridge control appears only where a tier can be bridged",
 * "Turning the bridge on discloses its terms before anything is saved", "Incomplete batch rates
 * are named before opt-in", "The break-even share is computed from the entry's own rates", "A
 * text-only serving entry is disclosed", "Turning the bridge off says what is still running",
 * "A stored bridge on a tier that is no longer wholly reserved reads inactive", "An active bridge
 * changes what the batch-only card says"), and the walk and per-attempt deadline the dialog and
 * card carry since add-bridge-fallback (tasks 12.2 and 12.3).
 *
 * The request body is read through `callLog`: the fake's `calls` records names only, so a body
 * assertion through it would pass on any argument.
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import {
  ApiError,
  type EffectivePrice,
  type ModelDto,
  type RuleDto,
  type TierDto,
  type TierEntryDto,
} from './data/api';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { FakeApiClient } from './test/fakeClient';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

const price = (over: Partial<EffectivePrice> = {}): EffectivePrice => ({
  inputPricePer1m: 3,
  outputPricePer1m: 15,
  cacheReadPricePer1m: null,
  cacheWritePricePer1m: null,
  cacheWrite1hPricePer1m: null,
  cacheWrite1hBasis: null,
  isFree: false,
  source: 'bundled',
  estimated: false,
  ...over,
});

/** A model whose batch price resolves in full: $0.30 synchronous cache-read, $1.50 / $7.50 batch
 * input and output, $0.15 batch cache-read, no batch cache-write rate. */
const priced = (id: string, over: Partial<ModelDto> = {}): ModelDto =>
  model(id, {
    effectivePrice: price({ cacheReadPricePer1m: 0.3 }),
    batchEffectivePrice: price({
      inputPricePer1m: 1.5,
      outputPricePer1m: 7.5,
      cacheReadPricePer1m: 0.15,
      cacheWritePricePer1m: null,
    }),
    ...over,
  });

function model(id: string, over: Partial<ModelDto> = {}): ModelDto {
  return {
    id,
    providerId: 'p1',
    externalModelId: id,
    displayName: null,
    supportsTools: false,
    supportsVision: false,
    supportsReasoning: false,
    isFree: false,
    inputPricePer1m: 1,
    outputPricePer1m: 2,
    effectivePrice: null,
    listedPrice: null,
    variant: null,
    baseExternalModelId: null,
    batchCapable: true,
    batchEffectivePrice: null,
    lastSyncedAt: null,
    unlistedSince: null,
    ...over,
  };
}

const tierRow = (key: string, interactiveMode: TierDto['interactiveMode'] = 'refuse'): TierDto => ({
  id: `t-${key}`,
  key,
  displayName: null,
  description: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  interactiveMode,
  bridgeAttemptDeadlineMs: 10_800_000,
  bridgeTurnTotalMs: 86_400_000,
  bridgeCacheTtl: 'keep',
});

/** A chain from `[modelId, mode]` pairs, in position order. */
const chain = (
  key: string,
  spec: readonly (readonly [string, 'any' | 'batch'])[],
): TierEntryDto[] =>
  spec.map(([modelId, mode], i) => ({
    id: `e-${key}-${String(i)}`,
    tierId: `t-${key}`,
    modelId,
    position: i,
    mode,
    model: { id: modelId, providerId: 'p1', externalModelId: modelId, displayName: null },
  }));

const OPENROUTER = 'https://openrouter.ai/api/v1';
const ANTHROPIC = 'https://api.anthropic.com';

interface Setup {
  tiers: TierDto[];
  chains: Record<string, TierEntryDto[]>;
  models?: ModelDto[];
  rules?: RuleDto[];
  baseUrl?: string;
  /** A second provider `p2` serving the model `c1`, for a tier whose entries span two hosts. */
  secondBaseUrl?: string;
}

function makeFake(s: Setup): FakeApiClient {
  const tierEntries: Record<string, TierEntryDto[]> = {};
  for (const [key, entries] of Object.entries(s.chains)) tierEntries[`t-${key}`] = entries;
  return new FakeApiClient({
    tiers: s.tiers,
    tierEntries,
    models: {
      p1: s.models ?? [priced('b1'), priced('b2'), priced('a1')],
      ...(s.secondBaseUrl !== undefined ? { p2: [model('c1', { providerId: 'p2' })] } : {}),
    },
    providers: [
      { id: 'p1', name: 'Provider', baseUrl: s.baseUrl ?? ANTHROPIC } as never,
      ...(s.secondBaseUrl !== undefined
        ? [{ id: 'p2', name: 'Second', baseUrl: s.secondBaseUrl } as never]
        : []),
    ],
    ...(s.rules !== undefined ? { rules: s.rules } : {}),
  });
}

interface Harness {
  host: HTMLElement;
  store: AppStore;
  dispose: () => void;
}
const mounted: Harness[] = [];
afterEach(() => {
  for (const h of mounted.splice(0)) h.dispose();
  document.body.innerHTML = '';
});

async function mount(fake: FakeApiClient): Promise<Harness> {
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
  const h: Harness = {
    host,
    store,
    dispose: () => {
      dispose();
      host.remove();
    },
  };
  mounted.push(h);
  await flush();
  store.go('routing');
  await flush();
  await flush();
  return h;
}

const squash = (t: string | null | undefined): string => (t ?? '').replace(/\s+/g, ' ').trim();
const card = (host: HTMLElement, key: string): HTMLElement => {
  const el = host.querySelector<HTMLElement>(`[data-tier-id="t-${key}"]`);
  if (!el) throw new Error(`no card for tier ${key}`);
  return el;
};
const control = (host: HTMLElement, key: string): HTMLElement | null =>
  card(host, key).querySelector<HTMLElement>('[data-testid="tier-bridge-control"]');
const bridgeSwitch = (host: HTMLElement, key: string): HTMLButtonElement => {
  const el = control(host, key)?.querySelector<HTMLButtonElement>('[role="switch"]');
  if (!el) throw new Error(`no bridge switch on ${key}`);
  return el;
};
const notes = (host: HTMLElement, key: string): string =>
  squash(
    [...card(host, key).querySelectorAll('[data-testid="tier-bridge-note"]')]
      .map((n) => n.textContent)
      .join(' '),
  );
const dialogOf = (host: HTMLElement): HTMLElement | null =>
  host.querySelector<HTMLElement>('.confirm-card');
const dialogText = (host: HTMLElement): string => squash(dialogOf(host)?.textContent);
const term = (host: HTMLElement, name: string): string =>
  squash(dialogOf(host)?.querySelector(`[data-term="${name}"]`)?.textContent);
const updates = (fake: FakeApiClient): { id: string; patch: unknown }[] =>
  fake.callLog
    .filter((c) => c.method === 'updateTier')
    .map((c) => ({ id: c.args[0] as string, patch: c.args[1] }));
const commit = (host: HTMLElement): HTMLButtonElement =>
  dialogOf(host)!.querySelector<HTMLButtonElement>('button.btn-primary')!;
const cancel = (host: HTMLElement): HTMLButtonElement =>
  dialogOf(host)!.querySelector<HTMLButtonElement>('button.btn-cancel')!;

describe('the bridge control appears only where a tier can be bridged', () => {
  it('shows off on a wholly reserved tier, named for the tier, and nowhere else', async () => {
    const fake = makeFake({
      tiers: [tierRow('default'), tierRow('nightly'), tierRow('mixed'), tierRow('empty')],
      chains: {
        default: chain('default', [['b1', 'batch']]),
        nightly: chain('nightly', [
          ['b1', 'batch'],
          ['b2', 'batch'],
        ]),
        mixed: chain('mixed', [
          ['b1', 'batch'],
          ['a1', 'any'],
        ]),
        empty: [],
      },
    });
    const h = await mount(fake);
    const sw = bridgeSwitch(h.host, 'nightly');
    expect(sw.getAttribute('aria-label')).toBe('Batch bridge for nightly');
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(sw.getAttribute('aria-disabled')).toBeNull();
    // The default tier can never be bridged, wholly reserved or not; a mixed or empty tier has
    // nothing to bridge.
    for (const key of ['default', 'mixed', 'empty']) {
      expect(control(h.host, key), `${key}: a bridge control`).toBeNull();
    }
  });

  it('appears the moment a tier becomes wholly reserved', async () => {
    const fake = makeFake({
      tiers: [tierRow('default'), tierRow('nightly')],
      chains: {
        default: chain('default', [['a1', 'any']]),
        nightly: chain('nightly', [
          ['b1', 'batch'],
          ['b2', 'any'],
        ]),
      },
    });
    const h = await mount(fake);
    expect(control(h.host, 'nightly')).toBeNull();
    h.store.setTierEntryMode('t-nightly', 'b2', 'batch');
    await flush();
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('false');
  });

  it('is not offered, with its reason, when the first reserved entry has no batch API', async () => {
    const fake = makeFake({
      tiers: [tierRow('default'), tierRow('nightly')],
      chains: {
        default: chain('default', [['a1', 'any']]),
        // The LOWEST-position reserved entry decides, so `nocap` first makes it unavailable
        // even though the second entry could batch.
        nightly: chain('nightly', [
          ['nocap', 'batch'],
          ['b1', 'batch'],
        ]),
      },
      models: [priced('b1'), priced('a1'), priced('nocap', { batchCapable: false })],
    });
    const h = await mount(fake);
    const sw = bridgeSwitch(h.host, 'nightly');
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(notes(h.host, 'nightly')).toContain(
      'nocap’s provider has no batch API, so the bridge couldn’t serve requests for this tier.',
    );
    // The reason is the switch's description, so it is announced with it.
    const described = sw.getAttribute('aria-describedby');
    expect(described).not.toBeNull();
    expect(document.getElementById(described!)?.textContent).toContain('no batch API');
    sw.click();
    await flush();
    expect(dialogOf(h.host), 'a dialog opened for a switch that is not offered').toBeNull();
    expect(updates(fake)).toEqual([]);
  });
});

describe('turning the bridge on discloses its terms before anything is saved', () => {
  const nightly = (over: Partial<Setup> = {}): Setup => ({
    tiers: [tierRow('default'), tierRow('nightly')],
    chains: {
      default: chain('default', [['a1', 'any']]),
      nightly: chain('nightly', [
        ['claude-sonnet-5.5', 'batch'],
        ['b2', 'batch'],
      ]),
    },
    models: [priced('claude-sonnet-5.5'), priced('b2'), priced('a1')],
    ...over,
  });

  it('opens a consent dialog with every term, and sends nothing until it is accepted', async () => {
    const fake = makeFake(nightly());
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    const dialog = dialogOf(h.host)!;
    expect(dialog, 'the confirm dialog').not.toBeNull();
    // Nothing is saved yet, and the switch still reads off.
    expect(updates(fake)).toEqual([]);
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('false');

    // A real modal: named by its title, labelled, with the terms as its description.
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-label')).toBe('Turn on the bridge for nightly?');
    const described = dialog.getAttribute('aria-describedby');
    expect(document.getElementById(described!)?.textContent).toContain('never body-captured');

    expect(term(h.host, 'wait')).toBe(
      'Each turn takes minutes to hours, at most 24 hours across all its attempts. Each job also has to finish within its provider’s completion window of 24 hours. A task of N turns can wait N times that.',
    );
    expect(term(h.host, 'retries')).toContain(
      'A retry, re-send or reconnect attaches to the same paid job instead of buying another.',
    );
    expect(term(h.host, 'retries')).toContain('marked bridge-ready');
    expect(term(h.host, 'retries')).toContain('refused at once');
    expect(term(h.host, 'walk')).toContain('claude-sonnet-5.5 serves first.');
    expect(term(h.host, 'rates')).toContain('claude-sonnet-5.5: complete');
    expect(term(h.host, 'break-even')).toContain('Break-even cache-read share: 89%.');
    expect(term(h.host, 'break-even')).toContain('wholly from cache on a live call');
    expect(term(h.host, 'reservation')).toBe(
      'Each turn reserves its characters ÷ 4 at $1.5 per 1M tokens (the batch input rate) plus its max tokens at $7.5 per 1M tokens (the batch output rate). Max tokens is the request’s own, or the model’s output cap. A block budget holds that amount until the job ends. A request to an Anthropic entry with a 1-hour cache marker reserves its input at the 1-hour write rate instead: twice the batch input rate, unless the model’s price states another figure.',
    );
    expect(term(h.host, 'capture')).toBe(
      'Bridged requests are never body-captured, whatever the capture mode.',
    );
    // A consent dialog: the Primary commits it, and nothing is destructive.
    expect(commit(h.host).textContent).toContain('Turn on bridge');
    expect(dialog.querySelector('.btn-destructive')).toBeNull();
  });

  it('commits with one PATCH and then shows the state the server returned', async () => {
    const fake = makeFake(nightly());
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    commit(h.host).click();
    await flush();
    expect(updates(fake)).toEqual([
      {
        id: 't-nightly',
        patch: { interactiveMode: 'bridge', bridgeAttemptDeadlineMs: 10_800_000 },
      },
    ]);
    expect(dialogOf(h.host)).toBeNull();
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('true');
    expect(h.store.state.routingTiers.find((t) => t.key === 'nightly')?.interactiveMode).toBe(
      'bridge',
    );
  });

  it('sends nothing when it is dismissed, by Cancel or by Escape', async () => {
    const fake = makeFake(nightly());
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    cancel(h.host).click();
    await flush();
    expect(dialogOf(h.host)).toBeNull();
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await flush();
    expect(dialogOf(h.host)).toBeNull();
    expect(updates(fake)).toEqual([]);
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('false');
  });

  it('puts focus on the commit, and returns it to the switch on dismissal', async () => {
    const fake = makeFake(nightly());
    const h = await mount(fake);
    const sw = bridgeSwitch(h.host, 'nightly');
    sw.focus();
    sw.click();
    await flush();
    expect(document.activeElement).toBe(commit(h.host));
    cancel(h.host).click();
    await flush();
    expect(document.activeElement).toBe(bridgeSwitch(h.host, 'nightly'));
  });

  it('leaves the switch off and says why in the card when the server refuses', async () => {
    const fake = makeFake(nightly());
    fake.updateTierFailure = new ApiError(
      409,
      'Conflict',
      'every entry of the tier must be reserved for batch',
    );
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    commit(h.host).click();
    await flush();
    await flush();
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('false');
    expect(dialogOf(h.host)).toBeNull();
    const alert = card(h.host, 'nightly').querySelector('[role="alert"]');
    expect(squash(alert?.textContent)).toBe(
      'Couldn’t turn the bridge on. every entry of the tier must be reserved for batch',
    );
    expect(h.store.state.routingTiers.find((t) => t.key === 'nightly')?.interactiveMode).toBe(
      'refuse',
    );
    // The next attempt clears the refusal.
    fake.updateTierFailure = null;
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    commit(h.host).click();
    await flush();
    expect(card(h.host, 'nightly').querySelector('[role="alert"]')).toBeNull();
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('true');
  });

  it('sends one PATCH for a double activation, reading Turning on… while it runs', async () => {
    const fake = makeFake(nightly());
    const real = fake.updateTier.bind(fake);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let sent = 0;
    fake.updateTier = (id, patch) => {
      sent += 1;
      return held.then(() => real(id, patch));
    };
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    const button = commit(h.host);
    button.click();
    button.click();
    await flush();
    expect(sent).toBe(1);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.querySelector('[data-shown="true"]')?.textContent).toBe('Turning on…');
    // The switch is locked meanwhile, not natively disabled (it keeps focus).
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-disabled')).toBe('true');
    release();
    await flush();
    await flush();
    expect(dialogOf(h.host)).toBeNull();
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('true');
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-disabled')).toBeNull();
  });

  it('links to the client recipes, which are on the Agents page', async () => {
    const fake = makeFake(nightly());
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    const link = [
      ...dialogOf(h.host)!.querySelectorAll<HTMLButtonElement>('button.link-accent'),
    ].find((b) => squash(b.textContent) === 'See the client recipes on the Agents page');
    expect(link, 'a link to the client recipes').toBeDefined();
    link!.click();
    await flush();
    expect(dialogOf(h.host)).toBeNull();
    expect(h.store.state.page).toBe('agents');
    expect(updates(fake)).toEqual([]);
  });
});

describe('a plan-zero entry states that no break-even applies (stop-pricing-subscriptions D14)', () => {
  const planPrice = (source: 'included' | 'provider'): EffectivePrice =>
    price({
      inputPricePer1m: 0,
      outputPricePer1m: 0,
      cacheReadPricePer1m: 0,
      cacheWritePricePer1m: 0,
      source,
      isFree: source === 'provider',
    });

  it('says so for a plan entry, with neither a percentage nor "never"', async () => {
    const fake = makeFake({
      tiers: [tierRow('default'), tierRow('nightly')],
      chains: {
        default: chain('default', [['a1', 'any']]),
        nightly: chain('nightly', [['plan', 'batch']]),
      },
      models: [priced('plan', { effectivePrice: planPrice('included') }), priced('a1')],
    });
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    const line = term(h.host, 'break-even');
    expect(line).toBe(
      'Break-even cache-read share: does not apply. A live call on this entry is included with its plan and has no per-token price, so a batch turn has nothing to break even against.',
    );
    expect(line).not.toContain('never');
    expect(line).not.toMatch(/\d+%/);
    // The batch rates still read as they are: the entry's status is untouched.
    expect(term(h.host, 'rates')).toContain('plan: complete');
  });

  it('leaves a free-billed entry and a metered entry at their own verdict', async () => {
    const fake = makeFake({
      tiers: [tierRow('default'), tierRow('free'), tierRow('metered')],
      chains: {
        default: chain('default', [['a1', 'any']]),
        free: chain('free', [['free', 'batch']]),
        metered: chain('metered', [['b1', 'batch']]),
      },
      models: [
        priced('free', { effectivePrice: planPrice('provider') }),
        priced('b1'),
        priced('a1'),
      ],
    });
    const h = await mount(fake);
    bridgeSwitch(h.host, 'free').click();
    await flush();
    // A real zero: the batch cache-read rate is not below it, so no share gets there.
    expect(term(h.host, 'break-even')).toBe(
      'Break-even cache-read share: never. This entry’s batch cache-read rate isn’t below its live cache-read rate, so a batch turn never matches a fully cached live one.',
    );
    cancel(h.host).click();
    await flush();
    expect(dialogOf(h.host)).toBeNull();
    bridgeSwitch(h.host, 'metered').click();
    await flush();
    expect(term(h.host, 'break-even')).toContain('Break-even cache-read share: 89%');
  });
});

describe('incomplete batch rates are named before opt-in', () => {
  it('names a missing cache-read rate, an unknown entry and an unknown break-even', async () => {
    const fake = makeFake({
      tiers: [tierRow('default'), tierRow('nightly')],
      chains: {
        default: chain('default', [['a1', 'any']]),
        nightly: chain('nightly', [
          ['serve', 'batch'],
          ['bare', 'batch'],
        ]),
      },
      models: [
        // Input and output resolve; the batch cache-read rate does not.
        priced('serve', {
          batchEffectivePrice: price({
            inputPricePer1m: 1.5,
            outputPricePer1m: 7.5,
            cacheReadPricePer1m: null,
            cacheWritePricePer1m: null,
          }),
        }),
        // No batch rate at all.
        priced('bare', { batchEffectivePrice: null }),
        priced('a1'),
      ],
    });
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    const rates = term(h.host, 'rates');
    expect(rates).toContain('serve: no cache-read rate. Cached reads record an unknown cost.');
    expect(rates).toContain(
      'bare: unknown. A block budget passes this entry over, and refuses a request only when no entry can serve it.',
    );
    expect(term(h.host, 'break-even')).toBe(
      'Break-even cache-read share: unknown. A rate it needs isn’t known.',
    );
  });

  it('reads complete for a resolved cache-read rate with no cache-write rate', async () => {
    const fake = makeFake({
      tiers: [tierRow('default'), tierRow('nightly')],
      chains: {
        default: chain('default', [['a1', 'any']]),
        nightly: chain('nightly', [['b1', 'batch']]),
      },
      models: [
        priced('b1', {
          batchEffectivePrice: price({
            inputPricePer1m: 1.5,
            outputPricePer1m: 7.5,
            cacheReadPricePer1m: 0.15,
            cacheWritePricePer1m: null,
          }),
        }),
        priced('a1'),
      ],
    });
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(term(h.host, 'rates')).toContain('b1: complete');
    expect(term(h.host, 'rates')).not.toContain('no cache-read rate');
  });

  it('writes the reservation against the batch cache-write rate where that is higher', async () => {
    const fake = makeFake({
      tiers: [tierRow('default'), tierRow('nightly')],
      chains: {
        default: chain('default', [['a1', 'any']]),
        nightly: chain('nightly', [['b1', 'batch']]),
      },
      models: [
        priced('b1', {
          batchEffectivePrice: price({
            inputPricePer1m: 1.5,
            outputPricePer1m: 7.5,
            cacheReadPricePer1m: 0.15,
            cacheWritePricePer1m: 1.875,
          }),
        }),
        priced('a1'),
      ],
    });
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(term(h.host, 'reservation')).toContain(
      'at $1.875 per 1M tokens (the batch cache-write rate, which is above the input rate)',
    );
  });

  it('says a block budget refuses the request when the serving entry has no batch rate', async () => {
    const fake = makeFake({
      tiers: [tierRow('default'), tierRow('nightly')],
      chains: {
        default: chain('default', [['a1', 'any']]),
        nightly: chain('nightly', [['bare', 'batch']]),
      },
      models: [priced('bare', { batchEffectivePrice: null }), priced('a1')],
    });
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(term(h.host, 'reservation')).toContain('This entry’s rates are unknown');
    expect(term(h.host, 'reservation')).toContain(
      'a block budget passes it over, and refuses a request only when no entry can serve it',
    );
  });
});

describe('the break-even share is computed from the entry’s own rates', () => {
  it('states 89% for $0.30, $1.50 and $0.15, and never when batch is not below live', async () => {
    const setup = (cacheRead: number): Setup => ({
      tiers: [tierRow('default'), tierRow('nightly')],
      chains: {
        default: chain('default', [['a1', 'any']]),
        nightly: chain('nightly', [['b1', 'batch']]),
      },
      models: [
        priced('b1', {
          batchEffectivePrice: price({
            inputPricePer1m: 1.5,
            outputPricePer1m: 7.5,
            cacheReadPricePer1m: cacheRead,
          }),
        }),
        priced('a1'),
      ],
    });
    const first = await mount(makeFake(setup(0.15)));
    bridgeSwitch(first.host, 'nightly').click();
    await flush();
    expect(term(first.host, 'break-even')).toContain('Break-even cache-read share: 89%.');
    first.dispose();
    mounted.splice(mounted.indexOf(first), 1);
    document.body.innerHTML = '';

    const second = await mount(makeFake(setup(0.3)));
    bridgeSwitch(second.host, 'nightly').click();
    await flush();
    expect(term(second.host, 'break-even')).toBe(
      'Break-even cache-read share: never. This entry’s batch cache-read rate isn’t below its live cache-read rate, so a batch turn never matches a fully cached live one.',
    );
  });
});

describe('a text-only serving entry is disclosed', () => {
  const setup = (baseUrl: string): Setup => ({
    tiers: [tierRow('default'), tierRow('nightly')],
    chains: {
      default: chain('default', [['a1', 'any']]),
      nightly: chain('nightly', [['b1', 'batch']]),
    },
    baseUrl,
  });

  it('says an image request goes past the entry, and the tool-call status the recipes record', async () => {
    const h = await mount(makeFake(setup(OPENROUTER)));
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(term(h.host, 'text-only')).toBe(
      'OpenRouter’s batch API takes text only, so a request that carries an image isn’t sent to it. It starts on the next entry that takes images, or is refused if none does. Tool calls through OpenRouter’s batch API aren’t verified yet. Try one with your agent before you rely on it.',
    );
  });

  it('states nothing about text-only for a provider whose batch API takes images', async () => {
    const h = await mount(makeFake(setup(ANTHROPIC)));
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(dialogOf(h.host)!.querySelector('[data-term="text-only"]')).toBeNull();
    expect(dialogText(h.host)).not.toContain('text only');
  });
});

describe('a cancel-limited reserved entry is disclosed (fix-openrouter-batch-visibility-lag)', () => {
  const OPENAI = 'https://api.openai.com/v1';
  const CANCEL_TEXT =
    'OpenRouter lets an organization turn batch cancellation off. Where it is off, the deadline cancel is refused, the attempt keeps running to OpenRouter’s own end and is charged for what it completes, and the next entry is tried only if it then fails.';
  const setup = (
    baseUrl: string,
    secondBaseUrl?: string,
    spec: readonly (readonly [string, 'any' | 'batch'])[] = [['b1', 'batch']],
  ): Setup => ({
    tiers: [tierRow('default'), tierRow('nightly')],
    chains: { default: chain('default', [['a1', 'any']]), nightly: chain('nightly', spec) },
    baseUrl,
    ...(secondBaseUrl !== undefined ? { secondBaseUrl } : {}),
  });

  it('says a refused deadline cancel leaves the attempt running and charged, when the serving entry is OpenRouter', async () => {
    const h = await mount(makeFake(setup(OPENROUTER)));
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(term(h.host, 'cancel-limit')).toBe(CANCEL_TEXT);
  });

  it('says it when only a LATER reserved entry is OpenRouter: that is where a refused cancel matters', async () => {
    const h = await mount(
      makeFake(
        setup(OPENAI, OPENROUTER, [
          ['b1', 'batch'],
          ['c1', 'batch'],
        ]),
      ),
    );
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(term(h.host, 'cancel-limit')).toBe(CANCEL_TEXT);
    // The serving entry is OpenAI's, so the text-only disclosure (serving entry only) stays absent.
    expect(dialogOf(h.host)!.querySelector('[data-term="text-only"]')).toBeNull();
  });

  it('states nothing when no reserved entry is OpenRouter, and leaves the text-only term as it was', async () => {
    const h = await mount(makeFake(setup(ANTHROPIC)));
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(dialogOf(h.host)!.querySelector('[data-term="cancel-limit"]')).toBeNull();
    expect(dialogText(h.host)).not.toContain('turn batch cancellation off');
  });

  it('keeps the text-only term exactly as it was beside the new one', async () => {
    const h = await mount(makeFake(setup(OPENROUTER)));
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(term(h.host, 'text-only')).toBe(
      'OpenRouter’s batch API takes text only, so a request that carries an image isn’t sent to it. It starts on the next entry that takes images, or is refused if none does. Tool calls through OpenRouter’s batch API aren’t verified yet. Try one with your agent before you rely on it.',
    );
  });
});

describe('turning the bridge off says what is still running', () => {
  const stored = (): Setup => ({
    tiers: [tierRow('default'), tierRow('nightly', 'bridge')],
    chains: {
      default: chain('default', [['a1', 'any']]),
      nightly: chain('nightly', [['b1', 'batch']]),
    },
  });

  it('asks nothing, sends the PATCH and states the open count with a pointer to Batches', async () => {
    const fake = makeFake(stored());
    fake.openBridgedJobs = 2;
    const h = await mount(fake);
    const sw = bridgeSwitch(h.host, 'nightly');
    expect(sw.getAttribute('aria-checked')).toBe('true');
    sw.click();
    await flush();
    expect(dialogOf(h.host), 'turning off asked for a confirmation').toBeNull();
    expect(updates(fake)).toEqual([{ id: 't-nightly', patch: { interactiveMode: 'refuse' } }]);
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('false');
    expect(notes(h.host, 'nightly')).toBe(
      'Bridge turned off. 2 bridged jobs are still open. polyrouter still delivers them to their agents, and you can cancel them from the Batches page. Open Batches',
    );
    // The pointer works.
    card(h.host, 'nightly')
      .querySelector<HTMLButtonElement>('[data-note="off"] button.link-accent')!
      .click();
    await flush();
    expect(h.store.state.page).toBe('batches');
  });

  it('says it in the singular for one job, and that none are open for none', async () => {
    const one = makeFake(stored());
    one.openBridgedJobs = 1;
    const h1 = await mount(one);
    bridgeSwitch(h1.host, 'nightly').click();
    await flush();
    expect(notes(h1.host, 'nightly')).toContain(
      '1 bridged job is still open. polyrouter still delivers it to its agent',
    );
    h1.dispose();
    mounted.splice(mounted.indexOf(h1), 1);
    document.body.innerHTML = '';

    const none = makeFake(stored());
    none.openBridgedJobs = 0;
    const h0 = await mount(none);
    bridgeSwitch(h0.host, 'nightly').click();
    await flush();
    expect(notes(h0.host, 'nightly')).toBe('Bridge turned off. No bridged jobs are still open.');
  });

  it('reports a failed turn-off in the card and leaves the switch on', async () => {
    const fake = makeFake(stored());
    fake.updateTierFailure = new ApiError(503, 'Unavailable', 'the server is busy');
    const h = await mount(fake);
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('true');
    expect(squash(card(h.host, 'nightly').querySelector('[role="alert"]')?.textContent)).toBe(
      'Couldn’t turn the bridge off. the server is busy',
    );
  });
});

describe('a stored bridge on a tier that is no longer wholly reserved reads inactive', () => {
  const partly = (): Setup => ({
    tiers: [tierRow('default'), tierRow('nightly', 'bridge')],
    chains: {
      default: chain('default', [['a1', 'any']]),
      nightly: chain('nightly', [
        ['b1', 'batch'],
        ['b2', 'any'],
      ]),
    },
  });

  it('keeps the switch on with the word inactive, and the chip goes', async () => {
    const h = await mount(makeFake(partly()));
    const sw = bridgeSwitch(h.host, 'nightly');
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(
      squash(
        control(h.host, 'nightly')!.querySelector('[data-testid="tier-bridge-state"]')!.textContent,
      ),
    ).toBe('inactive');
    expect(notes(h.host, 'nightly')).toBe(
      'Bridge inactive. Requests that name this tier aren’t bridged while any entry is unreserved. Reserve every entry for batch to bridge them again.',
    );
    expect(
      card(h.host, 'nightly').querySelector('[data-testid="tier-batch-only-chip"]'),
    ).toBeNull();
    expect(document.getElementById(sw.getAttribute('aria-describedby')!)?.textContent).toContain(
      'inactive',
    );
  });

  it('reads active again, with no second opt-in, once the entry is reserved again', async () => {
    const fake = makeFake(partly());
    const h = await mount(fake);
    h.store.setTierEntryMode('t-nightly', 'b2', 'batch');
    await flush();
    const sw = bridgeSwitch(h.host, 'nightly');
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(
      control(h.host, 'nightly')!.querySelector('[data-testid="tier-bridge-state"]'),
    ).toBeNull();
    expect(notes(h.host, 'nightly')).toBe('');
    expect(
      card(h.host, 'nightly').querySelector('[data-testid="tier-batch-only-chip"]')?.textContent,
    ).toBe('Batch only');
    expect(updates(fake), 'the bridge was written again').toEqual([]);
  });
});

describe('an active bridge changes what the batch-only card says', () => {
  const header = (): RuleDto => ({
    id: 'r1',
    matchType: 'header',
    headerName: 'x-polyrouter-tier',
    headerValue: 'shopping',
    workloadClass: null,
    target: 'tier:nightly',
    priority: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
  });

  it('names the bridge, the serving entry and the bridge-ready requirement, and the refused paths', async () => {
    const h = await mount(
      makeFake({
        tiers: [tierRow('default'), tierRow('nightly', 'bridge')],
        chains: {
          default: chain('default', [['a1', 'any']]),
          nightly: chain('nightly', [
            ['b1', 'batch'],
            ['b2', 'batch'],
          ]),
        },
        rules: [header()],
      }),
    );
    const statement = squash(
      card(h.host, 'nightly').querySelector('[data-testid="tier-batch-statement"]')?.textContent,
    );
    expect(statement).toBe(
      'Interactive requests that name this tier in the model field are served through the batch bridge by its reserved entries in position order, one job at a time, starting with b1, for agents marked bridge-ready. A request that reaches it by an x-polyrouter-tier value, a rule or the default fall-through is still refused. Batches sent to POST /v1/batches use b1 only.',
    );
    // The chip stays: the tier is still batch only.
    expect(
      card(h.host, 'nightly').querySelector('[data-testid="tier-batch-only-chip"]')?.textContent,
    ).toBe('Batch only');
    // The implicit-reach caution remains, and still says refused: no rule ever bridges.
    const caution = squash(
      card(h.host, 'nightly').querySelector('[data-testid="tier-cautions"]')?.textContent,
    );
    expect(caution).toContain('x-polyrouter-tier: shopping');
    expect(caution).toContain('they are refused');
  });

  it('keeps the refusal wording while the tier is not stored for the bridge', async () => {
    const h = await mount(
      makeFake({
        tiers: [tierRow('default'), tierRow('nightly')],
        chains: {
          default: chain('default', [['a1', 'any']]),
          nightly: chain('nightly', [['b1', 'batch']]),
        },
      }),
    );
    expect(
      squash(
        card(h.host, 'nightly').querySelector('[data-testid="tier-batch-statement"]')?.textContent,
      ),
    ).toBe(
      'Interactive requests to this tier are refused — every entry is reserved for batch. Batches sent to POST /v1/batches use b1 only.',
    );
  });

  it('switches the statement the moment the bridge is turned on, and back when it is turned off', async () => {
    const fake = makeFake({
      tiers: [tierRow('default'), tierRow('nightly')],
      chains: {
        default: chain('default', [['a1', 'any']]),
        nightly: chain('nightly', [['b1', 'batch']]),
      },
    });
    const h = await mount(fake);
    const statement = (): string =>
      squash(
        card(h.host, 'nightly').querySelector('[data-testid="tier-batch-statement"]')?.textContent,
      );
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    commit(h.host).click();
    await flush();
    expect(statement()).toContain(
      'served through the batch bridge by its reserved entries in position order, one job at a time, starting with b1',
    );
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(statement()).toContain('are refused — every entry is reserved for batch');
    expect(statement()).not.toContain('served through the batch bridge');
  });
});

/* ── The walk and the per-attempt deadline in the dialog (add-bridge-fallback task 12.2) ── */

const walkTier = (modelIds: readonly string[], over: Partial<Setup> = {}): Setup => ({
  tiers: [tierRow('default'), tierRow('nightly')],
  chains: {
    default: chain('default', [['a1', 'any']]),
    nightly: chain(
      'nightly',
      modelIds.map((m) => [m, 'batch'] as const),
    ),
  },
  models: [...modelIds.map((m) => priced(m)), priced('a1')],
  ...over,
});

async function openTerms(fake: FakeApiClient): Promise<Harness> {
  const h = await mount(fake);
  bridgeSwitch(h.host, 'nightly').click();
  await flush();
  return h;
}

const deadlineField = (host: HTMLElement): HTMLInputElement => {
  const el = dialogOf(host)?.querySelector<HTMLInputElement>(
    '[data-testid="bridge-deadline"] input',
  );
  if (!el) throw new Error('no deadline field in the dialog');
  return el;
};
const type = async (field: HTMLInputElement, value: string): Promise<void> => {
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
};
/** The note the field names, help or message. */
const fieldNote = (field: HTMLElement): string =>
  squash(document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent);

describe('the dialog states the walk instead of the first entry alone', () => {
  it('names the order, one job at a time, each hop’s price and cold cache, and the worst case', async () => {
    const h = await openTerms(makeFake(walkTier(['model-a', 'model-b', 'model-c'])));
    const walk = term(h.host, 'walk');
    expect(walk).toBe(
      'model-a serves first. If an attempt fails or gets stuck, polyrouter falls through to the next reserved entry in position order, one job at a time: model-b, then model-c. Each hop is a full-price new job at that entry’s batch rate, with a cold cache. An attempt is cancelled after 3 hours, and the whole request after 24 hours. Worst case: up to 24 hours in all, up to 6 hours across the earlier entries and the rest on the last.',
    );
    expect(dialogOf(h.host)!.querySelector('[data-term="serving"]')).toBeNull();
    expect(dialogText(h.host)).not.toContain('Only model-a serves');
    expect(dialogText(h.host)).not.toContain('doesn’t try the next reserved entry');
    // Every reserved entry keeps its own rate line.
    expect(dialogOf(h.host)!.querySelectorAll('[data-testid="bridge-rate"]')).toHaveLength(3);
  });

  it('follows the field: the hours typed are the hours the walk states', async () => {
    const h = await openTerms(makeFake(walkTier(['model-a', 'model-b', 'model-c'])));
    await type(deadlineField(h.host), '20');
    // Two earlier attempts at 20 hours would be 40: the turn total caps them.
    expect(term(h.host, 'walk')).toContain('cancelled after 20 hours');
    expect(term(h.host, 'walk')).toContain(
      'Worst case: up to 24 hours in all, and the earlier entries can use all of it.',
    );
    expect(term(h.host, 'walk')).not.toContain('the rest on the last');
    await type(deadlineField(h.host), 'soon');
    expect(term(h.host, 'walk')).toContain('cancelled after the time you set below');
  });

  it('says a one-entry tier has no fallback and runs until the turn’s total', async () => {
    const h = await openTerms(makeFake(walkTier(['model-a'])));
    expect(term(h.host, 'walk')).toBe(
      'model-a serves. It is the only reserved entry, so there is nothing to fall through to: if it fails, the agent gets the error. Its one attempt runs until the turn’s total of 24 hours.',
    );
    expect(fieldNote(deadlineField(h.host))).toBe(
      'From 10 minutes to 24 hours. Applies once a second entry is reserved.',
    );
  });
});

describe('the deadline field edits the tier and states a refusal in place', () => {
  it('carries a label, a unit and its bounds, shows the stored value and is reachable by keyboard', async () => {
    const h = await openTerms(makeFake(walkTier(['model-a', 'model-b'])));
    const field = deadlineField(h.host);
    expect(squash(dialogOf(h.host)!.querySelector(`label[for="${field.id}"]`)?.textContent)).toBe(
      'Cancel an attempt after (hours)',
    );
    expect(field.value).toBe('3');
    expect(field.getAttribute('inputmode')).toBe('decimal');
    expect(fieldNote(field)).toBe('From 10 minutes to 24 hours.');
    expect(field.getAttribute('aria-invalid')).toBeNull();
    // In the tab order, before the buttons, and outside the dialog's description.
    expect(field.disabled).toBe(false);
    expect(field.tabIndex).toBe(0);
    expect(field.compareDocumentPosition(commit(h.host)) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const described = dialogOf(h.host)!.getAttribute('aria-describedby')!;
    expect(document.getElementById(described)!.contains(field)).toBe(false);
    field.focus();
    expect(document.activeElement).toBe(field);
  });

  it('sends the typed hours as milliseconds with the interactive mode', async () => {
    const fake = makeFake(walkTier(['model-a', 'model-b']));
    const h = await openTerms(fake);
    await type(deadlineField(h.host), '2');
    commit(h.host).click();
    await flush();
    expect(updates(fake)).toEqual([
      { id: 't-nightly', patch: { interactiveMode: 'bridge', bridgeAttemptDeadlineMs: 7_200_000 } },
    ]);
    expect(dialogOf(h.host)).toBeNull();
    expect(h.store.state.routingTiers.find((t) => t.key === 'nightly')).toMatchObject({
      interactiveMode: 'bridge',
      bridgeAttemptDeadlineMs: 7_200_000,
    });
  });

  it('states the server’s refusal at the field and leaves the switch off', async () => {
    const fake = makeFake(walkTier(['model-a', 'model-b']));
    const h = await openTerms(fake);
    await type(deadlineField(h.host), '0.1');
    commit(h.host).click();
    await flush();
    await flush();
    const field = deadlineField(h.host);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(fieldNote(field)).toBe(
      'Couldn’t turn the bridge on. bridgeAttemptDeadlineMs must not be less than 600000',
    );
    expect(document.activeElement).toBe(field);
    // Nothing else changed: the switch is off, the stored value is as it was and the card has
    // no alert of its own.
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('false');
    expect(h.store.state.routingTiers.find((t) => t.key === 'nightly')).toMatchObject({
      interactiveMode: 'refuse',
      bridgeAttemptDeadlineMs: 10_800_000,
    });
    expect(card(h.host, 'nightly').querySelector('[role="alert"]')).toBeNull();
    // An edit clears it, and the next commit goes through.
    await type(field, '4');
    expect(field.getAttribute('aria-invalid')).toBeNull();
    commit(h.host).click();
    await flush();
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('true');
  });

  it('refuses a value above the instance’s turn total with the server’s reason', async () => {
    const fake = makeFake(
      walkTier(['model-a', 'model-b'], {
        tiers: [tierRow('default'), { ...tierRow('nightly'), bridgeTurnTotalMs: 43_200_000 }],
      }),
    );
    const h = await openTerms(fake);
    expect(fieldNote(deadlineField(h.host))).toBe('From 10 minutes to 12 hours.');
    expect(term(h.host, 'wait')).toContain('at most 12 hours across all its attempts');
    await type(deadlineField(h.host), '13');
    commit(h.host).click();
    await flush();
    await flush();
    expect(fieldNote(deadlineField(h.host))).toBe(
      'Couldn’t turn the bridge on. bridgeAttemptDeadlineMs must be at most BRIDGE_TURN_TOTAL_MS (43200000)',
    );
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('false');
  });

  it('sends nothing for text that is not a number of hours', async () => {
    const fake = makeFake(walkTier(['model-a', 'model-b']));
    const h = await openTerms(fake);
    await type(deadlineField(h.host), '');
    commit(h.host).click();
    await flush();
    expect(updates(fake)).toEqual([]);
    expect(deadlineField(h.host).getAttribute('aria-invalid')).toBe('true');
    expect(fieldNote(deadlineField(h.host))).toBe('Enter a number of hours, such as 3 or 1.5.');
    expect(document.activeElement).toBe(deadlineField(h.host));
  });
});

/* ── The stored deadline on the card of a bridged tier (add-bridge-fallback task 12.3) ── */

const section = (host: HTMLElement, key: string): HTMLElement | null =>
  card(host, key).querySelector<HTMLElement>('[data-testid="tier-bridge-deadline"]');
const cardField = (host: HTMLElement, key: string): HTMLInputElement => {
  const el = section(host, key)?.querySelector('input');
  if (!el) throw new Error(`no deadline field on ${key}`);
  return el;
};
const saveButton = (host: HTMLElement, key: string): HTMLButtonElement => {
  const el = section(host, key)?.querySelector('button');
  if (!el) throw new Error(`no Save on ${key}`);
  return el;
};

describe('a stored bridge shows the deadline and edits it in place', () => {
  const stored = (spec: readonly (readonly [string, 'any' | 'batch'])[]): Setup => ({
    tiers: [
      tierRow('default'),
      { ...tierRow('nightly', 'bridge'), bridgeAttemptDeadlineMs: 5_400_000 },
      tierRow('other'),
    ],
    chains: {
      default: chain('default', [['a1', 'any']]),
      nightly: chain('nightly', spec),
      other: chain('other', [['b1', 'batch']]),
    },
  });
  // Built per test: the store writes into the very tier objects it is handed.
  const wholly = (): Setup =>
    stored([
      ['b1', 'batch'],
      ['b2', 'batch'],
    ]);

  it('shows the stored value, labelled and named for its tier, only where the bridge is stored', async () => {
    const h = await mount(makeFake(wholly()));
    const field = cardField(h.host, 'nightly');
    expect(field.value).toBe('1.5');
    expect(squash(section(h.host, 'nightly')!.querySelector('label')?.textContent)).toBe(
      'Cancel an attempt after (hours)',
    );
    expect(field.getAttribute('aria-label')).toBe('Cancel an attempt after (hours), tier nightly');
    expect(fieldNote(field)).toBe('From 10 minutes to 24 hours.');
    expect(saveButton(h.host, 'nightly').getAttribute('aria-label')).toBe(
      'Save the deadline for nightly',
    );
    // The page keeps its one Primary.
    expect(section(h.host, 'nightly')!.querySelector('.btn-primary')).toBeNull();
    expect(section(h.host, 'other')).toBeNull();
    expect(section(h.host, 'default')).toBeNull();
  });

  it('saves only that field, keeps the bridge on and shows the stored value', async () => {
    const fake = makeFake(wholly());
    const h = await mount(fake);
    await type(cardField(h.host, 'nightly'), '2');
    saveButton(h.host, 'nightly').click();
    await flush();
    expect(updates(fake)).toEqual([
      { id: 't-nightly', patch: { bridgeAttemptDeadlineMs: 7_200_000 } },
    ]);
    expect(cardField(h.host, 'nightly').value).toBe('2');
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('true');
    expect(h.store.state.routingTiers.find((t) => t.key === 'nightly')).toMatchObject({
      interactiveMode: 'bridge',
      bridgeAttemptDeadlineMs: 7_200_000,
    });
  });

  it('saves on Enter in the field', async () => {
    const fake = makeFake(wholly());
    const h = await mount(fake);
    const field = cardField(h.host, 'nightly');
    await type(field, '4');
    field.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await flush();
    expect(updates(fake)).toEqual([
      { id: 't-nightly', patch: { bridgeAttemptDeadlineMs: 14_400_000 } },
    ]);
  });

  it('states a refusal at the field and changes nothing', async () => {
    const fake = makeFake(wholly());
    const h = await mount(fake);
    await type(cardField(h.host, 'nightly'), '0.1');
    saveButton(h.host, 'nightly').click();
    await flush();
    await flush();
    const field = cardField(h.host, 'nightly');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(fieldNote(field)).toBe(
      'Couldn’t save the deadline. bridgeAttemptDeadlineMs must not be less than 600000',
    );
    expect(document.activeElement).toBe(field);
    expect(h.store.state.routingTiers.find((t) => t.key === 'nightly')).toMatchObject({
      interactiveMode: 'bridge',
      bridgeAttemptDeadlineMs: 5_400_000,
    });
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-checked')).toBe('true');
    // Editing takes the refusal away and brings the bounds back.
    await type(field, '3');
    expect(field.getAttribute('aria-invalid')).toBeNull();
    expect(fieldNote(field)).toBe('From 10 minutes to 24 hours.');
  });

  it('states any other failure at the field too, and sends nothing for a non-number', async () => {
    const fake = makeFake(wholly());
    fake.updateTierFailure = new ApiError(503, 'Unavailable', 'the server is busy');
    const h = await mount(fake);
    await type(cardField(h.host, 'nightly'), 'soon');
    saveButton(h.host, 'nightly').click();
    await flush();
    expect(updates(fake)).toEqual([]);
    expect(fieldNote(cardField(h.host, 'nightly'))).toBe(
      'Enter a number of hours, such as 3 or 1.5.',
    );
    await type(cardField(h.host, 'nightly'), '2');
    saveButton(h.host, 'nightly').click();
    await flush();
    await flush();
    expect(fieldNote(cardField(h.host, 'nightly'))).toBe(
      'Couldn’t save the deadline. the server is busy',
    );
  });

  it('locks the switch while the save is in flight', async () => {
    const fake = makeFake(wholly());
    const real = fake.updateTier.bind(fake);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    fake.updateTier = (id, patch) => held.then(() => real(id, patch));
    const h = await mount(fake);
    await type(cardField(h.host, 'nightly'), '2');
    saveButton(h.host, 'nightly').click();
    await flush();
    expect(saveButton(h.host, 'nightly').disabled).toBe(true);
    expect(cardField(h.host, 'nightly').readOnly).toBe(true);
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-disabled')).toBe('true');
    release();
    await flush();
    await flush();
    expect(saveButton(h.host, 'nightly').disabled).toBe(false);
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-disabled')).toBeNull();
  });

  it('still shows and edits it beside "inactive" on a tier no longer wholly reserved', async () => {
    const fake = makeFake(
      stored([
        ['b1', 'batch'],
        ['b2', 'any'],
      ]),
    );
    const h = await mount(fake);
    expect(
      squash(
        control(h.host, 'nightly')!.querySelector('[data-testid="tier-bridge-state"]')!.textContent,
      ),
    ).toBe('inactive');
    expect(cardField(h.host, 'nightly').value).toBe('1.5');
    // One reserved entry: the value is stored, and says it does not apply yet.
    expect(fieldNote(cardField(h.host, 'nightly'))).toBe(
      'From 10 minutes to 24 hours. Applies once a second entry is reserved.',
    );
    await type(cardField(h.host, 'nightly'), '5');
    saveButton(h.host, 'nightly').click();
    await flush();
    expect(updates(fake)).toEqual([
      { id: 't-nightly', patch: { bridgeAttemptDeadlineMs: 18_000_000 } },
    ]);
  });

  it('goes with the bridge when it is turned off', async () => {
    const h = await mount(makeFake(wholly()));
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(section(h.host, 'nightly')).toBeNull();
  });
});

/* ── The cache lifetime on the card of a bridged tier (add-bridge-cache-policy task 11.3) ── */

const lifetime = (host: HTMLElement, key: string): HTMLElement | null =>
  card(host, key).querySelector<HTMLElement>('[data-testid="tier-bridge-cache"]');
const lifetimeSelect = (host: HTMLElement, key: string): HTMLSelectElement => {
  const el = lifetime(host, key)?.querySelector('select');
  if (!el) throw new Error(`no cache lifetime on ${key}`);
  return el;
};
const choose = async (select: HTMLSelectElement, value: 'keep' | '1h'): Promise<void> => {
  select.focus();
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await flush();
};

describe('a stored bridge shows the cache lifetime and edits only that field', () => {
  /** A tier stored as `bridge` over two reserved entries of an Anthropic provider, which is the
   * one batch API that takes a cache lifetime. */
  const cacheFake = (
    ttl: TierDto['bridgeCacheTtl'] = 'keep',
    over: {
      models?: ModelDto[];
      spec?: readonly (readonly [string, 'any' | 'batch'])[];
    } = {},
  ): FakeApiClient => {
    const fake = makeFake({
      tiers: [
        tierRow('default'),
        { ...tierRow('nightly', 'bridge'), bridgeCacheTtl: ttl },
        tierRow('other'),
      ],
      chains: {
        default: chain('default', [['a1', 'any']]),
        nightly: chain(
          'nightly',
          over.spec ?? [
            ['b1', 'batch'],
            ['b2', 'batch'],
          ],
        ),
        other: chain('other', [['b1', 'batch']]),
      },
      models: over.models ?? [priced('b1'), priced('b2'), priced('a1')],
    });
    fake.providers = [
      {
        id: 'p1',
        name: 'Provider',
        baseUrl: ANTHROPIC,
        kind: 'api_key',
        protocol: 'anthropic_compatible',
      } as never,
    ];
    return fake;
  };
  const stored = (h: Harness): TierDto | undefined =>
    h.store.state.routingTiers.find((t) => t.key === 'nightly');

  it('shows the stored value beside the deadline, labelled and named for its tier', async () => {
    const h = await mount(cacheFake());
    const select = lifetimeSelect(h.host, 'nightly');
    expect(select.value).toBe('keep');
    expect([...select.options].map((o) => squash(o.textContent))).toEqual([
      'Keep the agent’s own',
      '1 hour',
    ]);
    expect(squash(lifetime(h.host, 'nightly')!.querySelector('label')?.textContent)).toBe(
      'Cache lifetime',
    );
    expect(select.getAttribute('aria-label')).toBe('Cache lifetime, tier nightly');
    expect(fieldNote(select)).toBe(
      'How long cached prompts last on bridged requests. Applies to Anthropic entries.',
    );
    // One bridge section holds both settings, and neither adds a Primary to the page.
    const settings = section(h.host, 'nightly')!.parentElement!;
    expect(settings.classList.contains('chain-bridge-settings')).toBe(true);
    expect(lifetime(h.host, 'nightly')!.parentElement).toBe(settings);
    expect(settings.querySelector('.btn-primary')).toBeNull();
    expect(lifetime(h.host, 'other')).toBeNull();
    expect(lifetime(h.host, 'default')).toBeNull();
  });

  it('states what one hour means before anything is sent, and cancelling sends nothing', async () => {
    const fake = cacheFake();
    const h = await mount(fake);
    await choose(lifetimeSelect(h.host, 'nightly'), '1h');
    expect(dialogOf(h.host)).not.toBeNull();
    expect(dialogText(h.host)).toContain('Use a 1-hour cache for nightly?');
    expect(term(h.host, 'retention')).toBe(
      'The provider keeps cached prompt state for an hour instead of five minutes.',
    );
    expect(term(h.host, 'write')).toBe(
      'A 1-hour cache write costs more than a 5-minute one: twice the batch input rate, from ' +
        'Anthropic’s documented rule, unless the model’s price entry states another figure.',
    );
    expect(term(h.host, 'reservation')).toContain(
      'A request carrying a 1-hour marker reserves its input at up to twice the batch input rate.',
    );
    expect(term(h.host, 'markers')).toContain(
      'polyrouter changes only markers the agent already sent, and never adds one.',
    );
    // Nothing is sent yet, and the select still shows what is stored.
    expect(updates(fake)).toEqual([]);
    expect(lifetimeSelect(h.host, 'nightly').value).toBe('keep');

    cancel(h.host).click();
    await flush();
    expect(dialogOf(h.host)).toBeNull();
    expect(updates(fake)).toEqual([]);
    expect(lifetimeSelect(h.host, 'nightly').value).toBe('keep');
    expect(document.activeElement).toBe(lifetimeSelect(h.host, 'nightly'));
  });

  it('commits only the lifetime and shows the stored value', async () => {
    const fake = cacheFake();
    const h = await mount(fake);
    await choose(lifetimeSelect(h.host, 'nightly'), '1h');
    expect(commit(h.host).textContent).toContain('Use 1 hour');
    commit(h.host).click();
    await flush();
    expect(updates(fake)).toEqual([{ id: 't-nightly', patch: { bridgeCacheTtl: '1h' } }]);
    expect(dialogOf(h.host)).toBeNull();
    expect(lifetimeSelect(h.host, 'nightly').value).toBe('1h');
    expect(stored(h)).toMatchObject({
      interactiveMode: 'bridge',
      bridgeAttemptDeadlineMs: 10_800_000,
      bridgeCacheTtl: '1h',
    });
  });

  it('sends one PATCH for a double activation, reading Saving… and taking no other choice', async () => {
    const fake = cacheFake();
    const real = fake.updateTier.bind(fake);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let sent = 0;
    fake.updateTier = (id, patch) => {
      sent += 1;
      return held.then(() => real(id, patch));
    };
    const h = await mount(fake);
    await choose(lifetimeSelect(h.host, 'nightly'), '1h');
    const button = commit(h.host);
    button.click();
    button.click();
    await flush();
    expect(sent).toBe(1);
    expect(button.disabled).toBe(true);
    expect(cancel(h.host).disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.querySelector('[data-shown="true"]')?.textContent).toBe('Saving…');
    // The card is locked meanwhile; the select is not natively disabled, so focus can stay on it.
    const select = lifetimeSelect(h.host, 'nightly');
    expect(select.getAttribute('aria-disabled')).toBe('true');
    expect(select.disabled).toBe(false);
    expect(bridgeSwitch(h.host, 'nightly').getAttribute('aria-disabled')).toBe('true');
    await choose(select, '1h');
    expect(sent).toBe(1);
    expect(select.value).toBe('keep');
    release();
    await flush();
    await flush();
    expect(dialogOf(h.host)).toBeNull();
    expect(select.value).toBe('1h');
    expect(select.getAttribute('aria-disabled')).toBeNull();
  });

  it('sends “Keep the agent’s own” at once, with no confirmation', async () => {
    const fake = cacheFake('1h');
    const h = await mount(fake);
    expect(lifetimeSelect(h.host, 'nightly').value).toBe('1h');
    await choose(lifetimeSelect(h.host, 'nightly'), 'keep');
    expect(dialogOf(h.host)).toBeNull();
    expect(updates(fake)).toEqual([{ id: 't-nightly', patch: { bridgeCacheTtl: 'keep' } }]);
    expect(lifetimeSelect(h.host, 'nightly').value).toBe('keep');
    expect(stored(h)?.bridgeCacheTtl).toBe('keep');
  });

  it('states a refusal in place with the entry named, and keeps the stored value', async () => {
    const fake = cacheFake('keep', {
      models: [priced('b1'), priced('b2', { batchEffectivePrice: null }), priced('a1')],
    });
    const h = await mount(fake);
    await choose(lifetimeSelect(h.host, 'nightly'), '1h');
    commit(h.host).click();
    await flush();
    const select = lifetimeSelect(h.host, 'nightly');
    expect(dialogOf(h.host)).toBeNull();
    expect(fieldNote(select)).toBe(
      'Couldn’t save the cache lifetime. the batch price of "b2" is unknown, so its one-hour ' +
        'cache write cannot be priced: supply it as described in docs/batch-bridge.md under ' +
        '"Cache lifetime"',
    );
    expect(select.getAttribute('aria-invalid')).toBe('true');
    expect(select.getAttribute('aria-describedby')).toBe('bridge-cache-t-nightly-error');
    expect(lifetime(h.host, 'nightly')!.querySelector('[role="alert"]')).not.toBeNull();
    expect(select.value).toBe('keep');
    expect(stored(h)?.bridgeCacheTtl).toBe('keep');
    expect(updates(fake)).toHaveLength(1);
    expect(document.activeElement).toBe(select);
    // The next choice clears the old refusal.
    await choose(select, '1h');
    expect(select.getAttribute('aria-invalid')).toBeNull();
    expect(lifetime(h.host, 'nightly')!.querySelector('[role="alert"]')).toBeNull();
  });

  it('is still shown and editable on an inactive stored bridge, beside “inactive”', async () => {
    const fake = cacheFake('1h', {
      spec: [
        ['b1', 'batch'],
        ['b2', 'any'],
      ],
    });
    const h = await mount(fake);
    expect(
      squash(
        control(h.host, 'nightly')!.querySelector('[data-testid="tier-bridge-state"]')!.textContent,
      ),
    ).toBe('inactive');
    expect(lifetimeSelect(h.host, 'nightly').value).toBe('1h');
    await choose(lifetimeSelect(h.host, 'nightly'), 'keep');
    expect(updates(fake)).toEqual([{ id: 't-nightly', patch: { bridgeCacheTtl: 'keep' } }]);
  });
});
