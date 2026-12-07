/**
 * How a provider is billed, and what the forms say about it (stop-pricing-subscriptions D3, D13;
 * dashboard-config "A custom provider carries a Billing control", "The Other subscription connect
 * form states that requests are recorded at zero", "A kind change names what the new kind does
 * to model prices").
 *
 * The real App is mounted on the fake client. Three things are held:
 *  - the Billing control belongs to the custom kind alone, on the card and in both forms, and a
 *    mode is sent only for a custom provider and only when it differs from the one stored;
 *  - the Other subscription form says, in one line beside the terms notice, what recording does;
 *  - an edit that changes the kind states what the CHOSEN kind does to model prices, and never
 *    says a subscription is priced from the catalog.
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { ApiError, type ApiBillingMode, type ModelDto, type ProviderDto } from './data/api';
import {
  BILLING_HELP,
  BILLING_OPTIONS,
  kindChangeNote,
  SUBSCRIPTION_COST_LINE,
} from './data/providerBilling';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { DEFAULT_SESSION, FakeApiClient, UNRECORDED_HEALTH } from './test/fakeClient';
import { labelText } from './test/labelText';

const NOW = '2026-12-04T12:00:00.000Z';

const mkProvider = (over: Partial<ProviderDto> = {}): ProviderDto => ({
  id: 'p1',
  name: 'Fixture Endpoint',
  kind: 'custom',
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

const mkModel = (providerId: string): ModelDto => ({
  id: `${providerId}-m1`,
  providerId,
  externalModelId: 'fixture-model',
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
});

// Each mounted App installs its own document-level key arbiter, so every harness is disposed.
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
  opts: { providers?: ProviderDto[]; models?: Record<string, ModelDto[]> } = {},
): Promise<Harness> {
  globalThis.history.replaceState(null, '', '/#/providers');
  const fake = new FakeApiClient({
    session: DEFAULT_SESSION,
    providers: opts.providers ?? [],
    ...(opts.models !== undefined ? { models: opts.models } : {}),
  });
  // No connect preset is listed, so the Subscription kind opens the classic paste form.
  fake.oauthPresets = [];
  fake.keyPresets = [];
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

const modal = (h: Harness): HTMLElement => h.host.querySelector<HTMLElement>('.modal-card')!;
const modalText = (h: Harness): string => modal(h).textContent ?? '';

const buttonNamed = (root: ParentNode, name: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll('button')].find((b) => labelText(b) === name);

const select = (root: ParentNode): HTMLSelectElement | null =>
  root.querySelector<HTMLSelectElement>('[data-billing-control] select');

const pickKind = async (h: Harness, kind: 'api' | 'sub' | 'custom' | 'local'): Promise<void> => {
  modal(h).querySelector<HTMLButtonElement>(`.kind-card[data-kind="${kind}"]`)!.click();
  await flush();
};

const choose = async (el: HTMLSelectElement, value: string): Promise<void> => {
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await flush();
};

const type = async (el: HTMLInputElement, value: string): Promise<void> => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
};

const openNew = async (h: Harness): Promise<void> => {
  h.store.openModal('newProvider');
  await flush();
};

const openEdit = async (h: Harness, id = 'p1'): Promise<void> => {
  h.store.openEditProvider(h.store.state.providers.find((p) => p.id === id)!);
  await flush();
};

const submit = async (h: Harness, label: 'Add provider' | 'Save changes'): Promise<void> => {
  buttonNamed(modal(h), label)!.click();
  await flush();
};

const creates = (fake: FakeApiClient): Record<string, unknown>[] =>
  fake.callLog.filter((c) => c.method === 'createProvider').map((c) => c.args[0] as never);

const patches = (fake: FakeApiClient): Record<string, unknown>[] =>
  fake.callLog
    .filter((c) => c.method === 'updateProvider')
    .map((c) => c.args[1] as Record<string, unknown>);

const modelReads = (fake: FakeApiClient): unknown[] =>
  fake.callLog.filter((c) => c.method === 'listModels').map((c) => c.args[0]);

const toastText = (h: Harness): string => h.host.querySelector('.toast')?.textContent ?? '';

describe('the Billing control in the add form', () => {
  it('is shown for the custom kind alone, three choices in order, Per token chosen', async () => {
    const h = await mount();
    await openNew(h);
    for (const kind of ['api', 'sub', 'local'] as const) {
      await pickKind(h, kind);
      expect(select(modal(h)), kind).toBeNull();
    }
    await pickKind(h, 'custom');
    const el = select(modal(h))!;
    expect(el).not.toBeNull();
    expect([...el.options].map((o) => o.textContent)).toEqual(BILLING_OPTIONS.map((o) => o.label));
    expect([...el.options].map((o) => o.value)).toEqual(['per_token', 'flat_rate', 'free']);
    expect(el.value).toBe('per_token');
    expect(el.selectedOptions[0]?.textContent).toBe('Per token');
    // Native select, the same width rule as every other select on the form.
    expect(el.classList.contains('select')).toBe(true);
  });

  it('names its help as the control’s description, and the help says what flat-rate does', async () => {
    const h = await mount();
    await openNew(h);
    await pickKind(h, 'custom');
    const el = select(modal(h))!;
    const described = el.getAttribute('aria-describedby');
    expect(described).toBeTruthy();
    const note = document.getElementById(described!);
    expect(note?.textContent?.trim()).toBe(BILLING_HELP);
    // The two things a choice of Flat-rate plan costs the owner, in the one line.
    expect(BILLING_HELP).toContain('recorded at $0');
    expect(BILLING_HELP).toContain('included');
    expect(BILLING_HELP).toMatch(/does not bill per token/);
    // The label is a real label for the control.
    const label = modal(h).querySelector<HTMLLabelElement>('label[for="f-np-billing"]');
    expect(label?.textContent?.trim()).toBe('Billing');
  });

  it('leaves the control when the kind moves off custom', async () => {
    const h = await mount();
    await openNew(h);
    await pickKind(h, 'custom');
    expect(select(modal(h))).not.toBeNull();
    await pickKind(h, 'api');
    expect(select(modal(h))).toBeNull();
    await pickKind(h, 'custom');
    expect(select(modal(h))).not.toBeNull();
  });

  const fillCustom = async (h: Harness): Promise<void> => {
    await type(modal(h).querySelector<HTMLInputElement>('#f-np-name')!, 'My endpoint');
    await type(modal(h).querySelector<HTMLInputElement>('#f-np-baseurl')!, 'https://8.8.8.8/v1');
  };

  it('sends the chosen mode with the create, and none when it is Per token', async () => {
    const h = await mount();
    await openNew(h);
    await pickKind(h, 'custom');
    await fillCustom(h);
    await choose(select(modal(h))!, 'flat_rate');
    await submit(h, 'Add provider');
    expect(creates(h.fake)).toHaveLength(1);
    expect(creates(h.fake)[0]).toMatchObject({ kind: 'custom', billingMode: 'flat_rate' });
    expect(h.store.state.providers[0]!.billingMode).toBe('flat_rate');

    await openNew(h);
    await pickKind(h, 'custom');
    await fillCustom(h);
    await submit(h, 'Add provider');
    expect(creates(h.fake)).toHaveLength(2);
    expect('billingMode' in creates(h.fake)[1]!).toBe(false);
    expect(h.store.state.providers[1]!.billingMode).toBe('per_token');
  });

  it('never sends a mode held over from a kind the owner left', async () => {
    const h = await mount();
    await openNew(h);
    await pickKind(h, 'custom');
    await choose(select(modal(h))!, 'free');
    await pickKind(h, 'api');
    await type(modal(h).querySelector<HTMLInputElement>('#f-np-name')!, 'Keyed');
    await type(modal(h).querySelector<HTMLInputElement>('#f-np-baseurl')!, 'https://8.8.8.8/v1');
    await submit(h, 'Add provider');
    expect(creates(h.fake)).toHaveLength(1);
    expect(creates(h.fake)[0]).toMatchObject({ kind: 'api_key' });
    expect('billingMode' in creates(h.fake)[0]!).toBe(false);
  });
});

describe('the Billing control in the edit form', () => {
  it.each(['per_token', 'flat_rate', 'free'] as const)(
    'shows a custom provider’s stored mode (%s) chosen',
    async (mode) => {
      const h = await mount({ providers: [mkProvider({ billingMode: mode })] });
      await openEdit(h);
      expect(select(modal(h))!.value).toBe(mode);
    },
  );

  it('reads a custom provider the server sent without the field as Per token', async () => {
    const h = await mount({ providers: [mkProvider()] });
    await openEdit(h);
    expect(select(modal(h))!.value).toBe('per_token');
  });

  it.each([
    ['an API-key provider', { kind: 'api_key' }],
    ['a local provider', { kind: 'local' }],
    ['a pasted-credential subscription provider', { kind: 'subscription' }],
  ] as const)('is absent for %s', async (_name, over) => {
    const h = await mount({ providers: [mkProvider({ ...over })] });
    await openEdit(h);
    expect(select(modal(h))).toBeNull();
  });

  it('sends the new mode only when it changed, and an unrelated edit sends none', async () => {
    const h = await mount({ providers: [mkProvider({ billingMode: 'flat_rate' })] });
    await openEdit(h);
    await type(modal(h).querySelector<HTMLInputElement>('#f-np-name')!, 'Renamed');
    await submit(h, 'Save changes');
    expect(patches(h.fake)).toHaveLength(1);
    expect('billingMode' in patches(h.fake)[0]!).toBe(false);

    await openEdit(h);
    await choose(select(modal(h))!, 'free');
    await submit(h, 'Save changes');
    expect(patches(h.fake)).toHaveLength(2);
    expect(patches(h.fake)[1]).toMatchObject({ billingMode: 'free' });
    expect(h.store.state.providers[0]!.billingMode).toBe('free');
    expect(h.store.state.modal).toBeNull();
  });

  it('a mode changed and then changed back is not sent', async () => {
    const h = await mount({ providers: [mkProvider({ billingMode: 'free' })] });
    await openEdit(h);
    await choose(select(modal(h))!, 'flat_rate');
    await choose(select(modal(h))!, 'free');
    await submit(h, 'Save changes');
    expect('billingMode' in patches(h.fake)[0]!).toBe(false);
  });

  it('never sends a mode when the kind is moved off custom', async () => {
    const h = await mount({ providers: [mkProvider({ billingMode: 'per_token' })] });
    await openEdit(h);
    await choose(select(modal(h))!, 'flat_rate');
    await pickKind(h, 'api');
    expect(select(modal(h))).toBeNull();
    await submit(h, 'Save changes');
    expect(patches(h.fake)[0]).toMatchObject({ kind: 'api_key' });
    expect('billingMode' in patches(h.fake)[0]!).toBe(false);
  });

  it('moving a provider onto custom shows the control and sends no mode until one is chosen', async () => {
    const h = await mount({ providers: [mkProvider({ kind: 'api_key' })] });
    await openEdit(h);
    expect(select(modal(h))).toBeNull();
    await pickKind(h, 'custom');
    expect(select(modal(h))!.value).toBe('per_token');
    await submit(h, 'Save changes');
    expect(patches(h.fake)[0]).toMatchObject({ kind: 'custom' });
    expect('billingMode' in patches(h.fake)[0]!).toBe(false);
  });

  it('reads the provider’s models again after a billing change, and not after a rename', async () => {
    const h = await mount({
      providers: [mkProvider()],
      models: { p1: [mkModel('p1')] },
    });
    await h.store.loadModels('p1');
    const before = modelReads(h.fake).length;
    await openEdit(h);
    await type(modal(h).querySelector<HTMLInputElement>('#f-np-name')!, 'Renamed');
    await submit(h, 'Save changes');
    // A rename carries the kind in its patch, but the kind did not change: no re-read.
    expect(modelReads(h.fake).length).toBe(before);

    await openEdit(h);
    await choose(select(modal(h))!, 'flat_rate');
    await submit(h, 'Save changes');
    expect(modelReads(h.fake).length).toBe(before + 1);
    expect(modelReads(h.fake).at(-1)).toBe('p1');
  });
});

describe('the Billing control on a provider card', () => {
  it('is on a custom provider’s card with its mode and the help, and on no other kind’s', async () => {
    const h = await mount({
      providers: [
        mkProvider({ id: 'pc', name: 'Custom one', billingMode: 'flat_rate' }),
        mkProvider({ id: 'pa', name: 'Keyed one', kind: 'api_key' }),
        mkProvider({ id: 'pl', name: 'Local one', kind: 'local' }),
        mkProvider({ id: 'ps', name: 'Plan one', kind: 'subscription' }),
      ],
    });
    const controls = h.host.querySelectorAll('[data-billing-control]');
    expect(controls).toHaveLength(1);
    const el = select(h.host)!;
    expect(el.value).toBe('flat_rate');
    expect(el.closest('.card')?.textContent).toContain('Custom one');
    expect(document.getElementById(el.getAttribute('aria-describedby')!)?.textContent?.trim()).toBe(
      BILLING_HELP,
    );
  });

  it('changing it patches the provider with the mode alone and says what it is now', async () => {
    const h = await mount({ providers: [mkProvider()] });
    await choose(select(h.host)!, 'free');
    expect(patches(h.fake)).toEqual([{ billingMode: 'free' }]);
    expect(h.store.state.providers[0]!.billingMode).toBe('free');
    expect(select(h.host)!.value).toBe('free');
    expect(toastText(h)).toBe('Billing set to Free');
  });

  it('reads the models again so their rows carry the new price words', async () => {
    const h = await mount({ providers: [mkProvider()], models: { p1: [mkModel('p1')] } });
    await h.store.loadModels('p1');
    const before = modelReads(h.fake).length;
    await choose(select(h.host)!, 'flat_rate');
    expect(modelReads(h.fake).length).toBe(before + 1);
  });

  it('keeps the card mounted, its open model list visible and the focus on Billing after a save', async () => {
    // A save used to REPLACE the provider object, so the reference-keyed `<For>` rebuilt the
    // card: the open model list closed, the repriced rows were hidden, and the busy helper could
    // not return focus to the detached select.
    const h = await mount({ providers: [mkProvider()], models: { p1: [mkModel('p1')] } });
    await h.store.loadModels('p1');
    const el = select(h.host)!;
    const card = el.closest('.card')!;
    // The card's model disclosure is open, and the select holds focus, before the change.
    const details = card.querySelector<HTMLDetailsElement>('details');
    if (details !== null) details.open = true;
    el.focus();
    expect(document.activeElement).toBe(el);

    await choose(el, 'flat_rate');

    // The same card node is still mounted (no remount), its list is still open, and focus is
    // still on the same select.
    expect(select(h.host)).toBe(el);
    expect(el.closest('.card')).toBe(card);
    expect(el.isConnected).toBe(true);
    expect(document.activeElement).toBe(el);
    if (details !== null) expect(details.open).toBe(true);
    expect(h.store.state.providers[0]!.billingMode).toBe('flat_rate');
  });

  it('an older model read cannot write its pre-save prices over the post-save read', async () => {
    // The model's effective price is derived on read, so a GET issued BEFORE the PATCH can
    // resolve AFTER the post-PATCH GET. Only the newest read per provider may commit.
    const h = await mount({ providers: [mkProvider()], models: { p1: [mkModel('p1')] } });
    const stale = { ...mkModel('p1'), effectivePrice: null };
    const fresh = {
      ...mkModel('p1'),
      effectivePrice: {
        inputPricePer1m: 0,
        outputPricePer1m: 0,
        isFree: false,
        source: 'included' as const,
        estimated: false,
        cacheReadPricePer1m: 0,
        cacheWritePricePer1m: 0,
        cacheWrite1hPricePer1m: 0,
        cacheWrite1hBasis: null,
      },
    };
    const real = h.fake.listModels.bind(h.fake);
    const pending: { resolve: (m: ModelDto[]) => void; providerId: string }[] = [];
    h.fake.listModels = (providerId?: string): Promise<ModelDto[]> => {
      if (providerId !== 'p1') return real(providerId);
      return new Promise<ModelDto[]>((resolve) => pending.push({ resolve, providerId }));
    };
    // The pre-save read starts and is held.
    const first = h.store.loadModels('p1');
    await flush();
    expect(pending).toHaveLength(1);
    // The save runs and issues its own read. It is not awaited: its refresh is held too, so
    // awaiting it here would deadlock the test before the stale read can answer.
    const saving = h.store.setProviderBilling('p1', 'flat_rate');
    await flush();
    expect(pending).toHaveLength(2);
    // The post-save read answers FIRST, then the stale one answers last.
    pending[1]!.resolve([fresh]);
    await flush();
    pending[0]!.resolve([stale]);
    await first;
    await saving;
    await flush();
    // The newest read's rows are the ones on screen.
    expect(h.store.state.models['p1']![0]!.effectivePrice?.source).toBe('included');
  });

  it('a refused change leaves the stored mode in the control and says why', async () => {
    const h = await mount({ providers: [mkProvider({ billingMode: 'flat_rate' })] });
    h.fake.updateProvider = (): Promise<ProviderDto> =>
      Promise.reject(new ApiError(422, 'Unprocessable', 'billing mode is not allowed'));
    await choose(select(h.host)!, 'free');
    expect(h.store.state.providers[0]!.billingMode).toBe('flat_rate');
    expect(select(h.host)!.value).toBe('flat_rate');
    expect(select(h.host)!.disabled).toBe(false);
    expect(toastText(h)).toContain('billing mode is not allowed');
  });

  it('is disabled and marked busy while the change is in flight', async () => {
    const h = await mount({ providers: [mkProvider()] });
    let release: (p: ProviderDto) => void = () => undefined;
    const real = h.fake.updateProvider.bind(h.fake);
    h.fake.updateProvider = (id, patch): Promise<ProviderDto> =>
      new Promise<ProviderDto>((resolve) => {
        release = (p) => resolve(p);
        void real(id, patch);
      });
    const el = select(h.host)!;
    el.value = 'free';
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(el.disabled).toBe(true);
    expect(el.getAttribute('aria-busy')).toBe('true');
    release({ ...h.store.state.providers[0]!, billingMode: 'free' } as never);
    await flush();
    expect(select(h.host)!.disabled).toBe(false);
  });
});

describe('the Other subscription form states what recording does', () => {
  it('shows one cost line, apart from the terms-risk notice, and the notice says nothing of cost', async () => {
    const h = await mount();
    await openNew(h);
    await pickKind(h, 'sub');
    const line = modal(h).querySelector<HTMLElement>('[data-subscription-cost]');
    expect(line?.textContent?.trim()).toBe(SUBSCRIPTION_COST_LINE);
    expect(SUBSCRIPTION_COST_LINE).toContain('$0');
    expect(SUBSCRIPTION_COST_LINE).toMatch(/whatever the key actually bills/);
    expect(modalText(h)).toContain('may violate the provider’s ToS');
    // The terms notice is its own element: the cost line is neither inside it nor part of it.
    const tos = [...modal(h).querySelectorAll<HTMLElement>('.t-caption')].find((e) =>
      (e.textContent ?? '').includes('may violate the provider’s ToS'),
    )!;
    expect(tos.contains(line)).toBe(false);
    expect(tos.textContent).not.toContain('$0');
    expect(modal(h).querySelectorAll('[data-subscription-cost]')).toHaveLength(1);
  });

  it.each(['api', 'custom', 'local'] as const)('has no cost line on the %s kind', async (kind) => {
    const h = await mount();
    await openNew(h);
    await pickKind(h, kind);
    expect(modal(h).querySelector('[data-subscription-cost]')).toBeNull();
    expect(modalText(h)).not.toContain(SUBSCRIPTION_COST_LINE);
  });

  it('is on the edit form of a pasted-credential subscription provider too', async () => {
    const h = await mount({ providers: [mkProvider({ kind: 'subscription' })] });
    await openEdit(h);
    expect(modal(h).querySelector('[data-subscription-cost]')?.textContent?.trim()).toBe(
      SUBSCRIPTION_COST_LINE,
    );
  });
});

describe('a kind change names what the new kind does to model prices', () => {
  const note = (h: Harness): HTMLElement | null =>
    modal(h).querySelector<HTMLElement>('[data-kind-change-note]');

  it('shows no note until the kind differs from the stored one, and none on a new provider', async () => {
    const h = await mount({ providers: [mkProvider({ kind: 'api_key' })] });
    await openEdit(h);
    expect(note(h)).toBeNull();
    await pickKind(h, 'sub');
    expect(note(h)).not.toBeNull();
    await pickKind(h, 'api');
    expect(note(h)).toBeNull();
    h.store.closeModal();
    await flush();
    await openNew(h);
    await pickKind(h, 'sub');
    expect(note(h)).toBeNull();
    await pickKind(h, 'api');
    expect(note(h)).toBeNull();
  });

  it('to a subscription: no price applies, the per-model prices are cleared, no catalog claim', async () => {
    const h = await mount({ providers: [mkProvider({ kind: 'api_key' })] });
    await openEdit(h);
    await pickKind(h, 'sub');
    const text = note(h)!.textContent.trim();
    expect(text).toBe(kindChangeNote('sub'));
    expect(text).toMatch(/no price applies/i);
    expect(text).toMatch(/cleared on save/);
    expect(text).not.toMatch(/catalog/i);
  });

  it('to an API key: priced from the catalog, the per-model prices cleared', async () => {
    const h = await mount({ providers: [mkProvider({ kind: 'subscription' })] });
    await openEdit(h);
    await pickKind(h, 'api');
    const text = note(h)!.textContent.trim();
    expect(text).toBe(kindChangeNote('api'));
    expect(text).toMatch(/priced from the catalog/);
    expect(text).toMatch(/cleared on save/);
  });

  it('to a custom or local endpoint: no note, because it keeps the prices its owner sets', async () => {
    const h = await mount({ providers: [mkProvider({ kind: 'api_key' })] });
    await openEdit(h);
    await pickKind(h, 'custom');
    expect(note(h)).toBeNull();
    await pickKind(h, 'local');
    expect(note(h)).toBeNull();
  });

  it('is amber text, a caption, and carries no new colour', async () => {
    const h = await mount({ providers: [mkProvider({ kind: 'api_key' })] });
    await openEdit(h);
    await pickKind(h, 'sub');
    const el = note(h)!;
    expect(el.classList.contains('t-caption')).toBe(true);
    expect(el.style.color).toBe('var(--amber-text)');
  });
});

describe('the words come from one module', () => {
  it('names the three modes with the ids the server takes', () => {
    const ids: ApiBillingMode[] = BILLING_OPTIONS.map((o) => o.id);
    expect(ids).toEqual(['per_token', 'flat_rate', 'free']);
  });

  it('never states a subscription is priced from the catalog, and a custom or local kind has no note', () => {
    expect(kindChangeNote('sub')).not.toMatch(/catalog/i);
    expect(kindChangeNote('custom')).toBeNull();
    expect(kindChangeNote('local')).toBeNull();
  });
});
