/**
 * A model row's reasoning-effort levels (add-reasoning-effort-mapping task 3.7; dashboard-config
 * "A model row can state which reasoning-effort levels it supports").
 *
 * The row shows the resolved levels with their source in one caption line, and never renders an
 * unresolved set as an empty list. The Edit control opens a chip per level of the neutral scale;
 * Save levels writes only scale levels through `PATCH /api/models/:id` (the efforts-only body),
 * and "Use bundled value" (shown only for the owner's own setting) clears it. Every provider kind
 * carries the control, and a failed save leaves it usable.
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { ApiError, type ModelDto, type ProviderDto } from './data/api';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { DEFAULT_SESSION, FakeApiClient, UNRECORDED_HEALTH } from './test/fakeClient';
import { labelText } from './test/labelText';

const NOW = '2026-12-04T12:00:00.000Z';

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
  providers: ProviderDto[],
  models: Record<string, ModelDto[]>,
): Promise<Harness> {
  globalThis.history.replaceState(null, '', '/#/providers');
  const fake = new FakeApiClient({ session: DEFAULT_SESSION, providers, models });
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

const button = (h: Harness, name: string): HTMLButtonElement | undefined =>
  [...h.host.querySelectorAll<HTMLButtonElement>('button')].find((b) => labelText(b) === name);

const openModels = async (h: Harness): Promise<void> => {
  button(h, 'Models')!.click();
  await flush();
};

const line = (h: Harness, externalId = 'ext-m1'): string =>
  h.host.querySelector(`[data-effort-line="${externalId}"]`)?.textContent?.trim() ?? '';

const openEditor = async (h: Harness, externalId = 'ext-m1'): Promise<HTMLElement> => {
  h.host
    .querySelector<HTMLButtonElement>(`[data-effort-line="${externalId}"]`)!
    .parentElement!.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    .click();
  await flush();
  return h.host.querySelector<HTMLElement>(`[data-effort-editor="${externalId}"]`)!;
};

const chip = (editor: HTMLElement, level: string): HTMLButtonElement =>
  [...editor.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].find(
    (b) => labelText(b) === level,
  )!;

const pressed = (editor: HTMLElement): string[] =>
  [...editor.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]')].map((b) =>
    labelText(b),
  );

const efforts = (h: Harness): unknown[] =>
  h.fake.callLog.filter((c) => c.method === 'updateModelPricing').map((c) => c.args[1]);

describe('the Providers reasoning-effort line', () => {
  it('shows the resolved levels with a bundled source', async () => {
    const h = await mount([mkProvider()], {
      p1: [
        mkModel('m1', {
          reasoningEfforts: ['low', 'medium', 'high'],
          reasoningEffortsSource: 'bundled',
        }),
      ],
    });
    await openModels(h);
    expect(line(h)).toBe('Reasoning levels: low, medium, high · bundled');
  });

  it('shows the owner’s own setting as set by the owner', async () => {
    const h = await mount([mkProvider()], {
      p1: [mkModel('m1', { reasoningEfforts: ['low', 'high'], reasoningEffortsSource: 'owner' })],
    });
    await openModels(h);
    expect(line(h)).toBe('Reasoning levels: low, high · you set this');
  });

  it('shows a bundled vendor word off the scale as read-only text', async () => {
    const h = await mount([mkProvider()], {
      p1: [
        mkModel('m1', { reasoningEfforts: ['low', 'ultra'], reasoningEffortsSource: 'bundled' }),
      ],
    });
    await openModels(h);
    expect(line(h)).toContain('low, ultra');
    const editor = await openEditor(h);
    // The selectable chips are the seven scale levels only.
    expect(editor.querySelectorAll('button[aria-pressed]').length).toBe(7);
    expect(pressed(editor)).toEqual(['low']);
  });

  it('says unknown, never an empty list, when the levels are absent', async () => {
    const h = await mount([mkProvider()], { p1: [mkModel('m1')] });
    await openModels(h);
    expect(line(h)).toBe('Reasoning levels: unknown');
    expect(line(h)).not.toMatch(/\[\]|none|takes no effort|:\s*·/);
  });

  it('reads an owner’s empty list as taking no effort, distinct from unknown', async () => {
    const h = await mount([mkProvider()], {
      p1: [mkModel('m1', { reasoningEfforts: [], reasoningEffortsSource: 'owner' })],
    });
    await openModels(h);
    expect(line(h)).toBe('Reasoning levels: takes no effort · you set this');
  });
});

describe('the Providers reasoning-effort editor', () => {
  it('offers the seven scale levels in order, all unpressed on an unknown model, and explains unknown', async () => {
    const h = await mount([mkProvider()], { p1: [mkModel('m1')] });
    await openModels(h);
    const editor = await openEditor(h);
    const chips = [...editor.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')];
    expect(chips.map((b) => labelText(b))).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(pressed(editor)).toEqual([]);
    expect(editor.textContent).toContain('same vendor family');
    // Nothing to return to while no owner setting exists.
    expect(button(h, 'Use bundled value')).toBeUndefined();
  });

  it('sets levels through the efforts-only body and shows them as the owner’s', async () => {
    const h = await mount([mkProvider()], { p1: [mkModel('m1')] });
    await openModels(h);
    const editor = await openEditor(h);
    chip(editor, 'low').click();
    chip(editor, 'high').click();
    await flush();
    expect(pressed(editor)).toEqual(['low', 'high']);
    button(h, 'Save levels')!.click();
    await flush();
    expect(efforts(h)).toEqual([{ reasoningEfforts: ['low', 'high'] }]);
    // The row is updated in place: the editor stays open, showing what was saved.
    expect(line(h)).toBe('Reasoning levels: low, high · you set this');
    const after = h.host.querySelector<HTMLElement>('[data-effort-editor]')!;
    expect(pressed(after)).toEqual(['low', 'high']);
  });

  it('keeps an unsaved price typed in the same row when the levels are saved', async () => {
    const h = await mount([mkProvider({ kind: 'custom' })], { p1: [mkModel('m1')] });
    await openModels(h);
    const price = (): HTMLInputElement =>
      h.host.querySelector<HTMLInputElement>(
        'input[aria-label="Input price per 1M tokens (USD)"]',
      )!;
    price().value = '12.5';
    price().dispatchEvent(new InputEvent('input', { bubbles: true }));
    await flush();
    const editor = await openEditor(h);
    chip(editor, 'low').click();
    await flush();
    button(h, 'Save levels')!.click();
    await flush();
    expect(line(h)).toBe('Reasoning levels: low · you set this');
    expect(price().value).toBe('12.5');
  });

  it('saves choosing none as an empty list, not as unset', async () => {
    const h = await mount([mkProvider()], {
      p1: [mkModel('m1', { reasoningEfforts: ['low'], reasoningEffortsSource: 'owner' })],
    });
    await openModels(h);
    const editor = await openEditor(h);
    chip(editor, 'low').click();
    await flush();
    expect(pressed(editor)).toEqual([]);
    button(h, 'Save levels')!.click();
    await flush();
    expect(efforts(h)).toEqual([{ reasoningEfforts: [] }]);
    expect(line(h)).toBe('Reasoning levels: takes no effort · you set this');
  });

  it('clears the owner setting with Use bundled value (null)', async () => {
    const h = await mount([mkProvider()], {
      p1: [mkModel('m1', { reasoningEfforts: ['low', 'high'], reasoningEffortsSource: 'owner' })],
    });
    await openModels(h);
    await openEditor(h);
    button(h, 'Use bundled value')!.click();
    await flush();
    expect(efforts(h)).toEqual([{ reasoningEfforts: null }]);
    expect(line(h)).toBe('Reasoning levels: unknown');
    // With the owner setting gone there is no way back to offer.
    expect(button(h, 'Use bundled value')).toBeUndefined();
  });

  it.each(['subscription', 'custom', 'local'] as const)(
    'is on a %s provider’s model, which has no price editor',
    async (kind) => {
      const h = await mount([mkProvider({ kind })], { p1: [mkModel('m1')] });
      await openModels(h);
      expect(line(h)).toBe('Reasoning levels: unknown');
      const editor = await openEditor(h);
      chip(editor, 'medium').click();
      await flush();
      button(h, 'Save levels')!.click();
      await flush();
      expect(efforts(h)).toEqual([{ reasoningEfforts: ['medium'] }]);
      expect(line(h)).toBe('Reasoning levels: medium · you set this');
    },
  );

  it('is not offered on an orphan batch twin', async () => {
    const h = await mount([mkProvider()], {
      p1: [mkModel('m1'), mkModel('b1', { variant: 'batch', baseExternalModelId: null })],
    });
    await openModels(h);
    expect(h.host.querySelectorAll('[data-effort-line]').length).toBe(1);
    expect(h.host.querySelector('[data-effort-line="ext-b1"]')).toBeNull();
  });

  it('keeps the control usable after a failed save', async () => {
    const h = await mount([mkProvider()], { p1: [mkModel('m1')] });
    await openModels(h);
    const editor = await openEditor(h);
    h.fake.updateModelPricing = () =>
      Promise.reject(new ApiError(422, 'Unprocessable', 'bad level'));
    chip(editor, 'low').click();
    await flush();
    button(h, 'Save levels')!.click();
    await flush();
    // The row still says unknown; the chips keep the owner's pick; Save levels is enabled again.
    expect(line(h)).toBe('Reasoning levels: unknown');
    expect(pressed(editor)).toEqual(['low']);
    const save = button(h, 'Save levels')!;
    expect(save.disabled).toBe(false);
    expect(save.getAttribute('aria-busy')).toBeNull();
    h.fake.updateModelPricing = FakeApiClient.prototype.updateModelPricing.bind(h.fake);
    save.click();
    await flush();
    expect(line(h)).toBe('Reasoning levels: low · you set this');
  });
});
