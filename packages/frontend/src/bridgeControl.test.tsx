/**
 * The Routing tier card's batch-bridge control and its confirm dialog (add-batch-bridge task
 * 14.4; `dashboard-config` "The bridge control appears only where a tier can be bridged",
 * "Turning the bridge on discloses its terms before anything is saved", "Incomplete batch rates
 * are named before opt-in", "The break-even share is computed from the entry's own rates", "A
 * text-only serving entry is disclosed", "Turning the bridge off says what is still running",
 * "A stored bridge on a tier that is no longer wholly reserved reads inactive", "An active bridge
 * changes what the batch-only card says").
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
}

function makeFake(s: Setup): FakeApiClient {
  const tierEntries: Record<string, TierEntryDto[]> = {};
  for (const [key, entries] of Object.entries(s.chains)) tierEntries[`t-${key}`] = entries;
  return new FakeApiClient({
    tiers: s.tiers,
    tierEntries,
    models: { p1: s.models ?? [priced('b1'), priced('b2'), priced('a1')] },
    providers: [{ id: 'p1', name: 'Provider', baseUrl: s.baseUrl ?? ANTHROPIC } as never],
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
      'Each turn takes minutes to hours, and up to 24 hours. A task of N turns can wait N times that.',
    );
    expect(term(h.host, 'retries')).toContain(
      'A retry, re-send or reconnect attaches to the same paid job instead of buying another.',
    );
    expect(term(h.host, 'retries')).toContain('marked bridge-ready');
    expect(term(h.host, 'retries')).toContain('refused at once');
    expect(term(h.host, 'serving')).toBe(
      'Only claude-sonnet-5.5 serves. If it fails, the agent gets the error. polyrouter doesn’t try the next reserved entry.',
    );
    expect(term(h.host, 'rates')).toContain('claude-sonnet-5.5: complete');
    expect(term(h.host, 'break-even')).toContain('Break-even cache-read share: 89%.');
    expect(term(h.host, 'break-even')).toContain('wholly from cache on a live call');
    expect(term(h.host, 'reservation')).toBe(
      'Each turn reserves its characters ÷ 4 at $1.5 per 1M tokens (the batch input rate) plus its max tokens at $7.5 per 1M tokens (the batch output rate). Max tokens is the request’s own, or the model’s output cap. A block budget holds that amount until the job ends.',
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
    expect(updates(fake)).toEqual([{ id: 't-nightly', patch: { interactiveMode: 'bridge' } }]);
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
    expect(rates).toContain('bare: unknown. A block budget refuses the request.');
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
    expect(term(h.host, 'reservation')).toContain('a block budget refuses the request');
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

  it('says a request with an image is refused and the tool-call status the recipes record', async () => {
    const h = await mount(makeFake(setup(OPENROUTER)));
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(term(h.host, 'text-only')).toBe(
      'OpenRouter’s batch API takes text only, so a request that carries an image is refused. Tool calls through OpenRouter’s batch API aren’t verified yet. Try one with your agent before you rely on it.',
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
      'Interactive requests that name this tier in the model field are served through the batch bridge by b1, for agents marked bridge-ready. A request that reaches it by an x-polyrouter-tier value, a rule or the default fall-through is still refused. Batches sent to POST /v1/batches use b1 only.',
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
    expect(statement()).toContain('served through the batch bridge by b1');
    bridgeSwitch(h.host, 'nightly').click();
    await flush();
    expect(statement()).toContain('are refused — every entry is reserved for batch');
    expect(statement()).not.toContain('served through the batch bridge');
  });
});
