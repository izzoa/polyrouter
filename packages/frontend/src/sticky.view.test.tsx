/** The sticky hold in the dashboard (add-sticky-auto-routing tasks 5.2/5.3). */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { ApiError, type AutoLayers, type RequestRow } from './data/api';
import { filterToRequestParams } from './data/analytics';
import { stickyRow } from './data/autoLayerHints';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { FakeApiClient } from './test/fakeClient';
import { openAutoTab, openAutoView } from './test/routingTabs';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

async function mount(
  fake: FakeApiClient,
  page: 'Routing' | 'Requests',
): Promise<{ host: HTMLElement; store: AppStore }> {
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
  cleanup = () => {
    dispose();
    host.remove();
  };
  await flush();
  [...host.querySelectorAll<HTMLElement>('.nav-item span')]
    .find((e) => e.textContent?.trim() === page)
    ?.click();
  await flush();
  if (page === 'Routing') {
    await openAutoTab(host);
    openAutoView(host, 'Layers');
  }
  return { host, store };
}

const base = async (): Promise<AutoLayers> => new FakeApiClient().getAutoLayers();
const fakeWith = async (over: Partial<AutoLayers>): Promise<FakeApiClient> =>
  new FakeApiClient({ autoLayers: { ...(await base()), ...over } });

const cell = (host: HTMLElement): HTMLElement | null =>
  host.querySelector<HTMLElement>('[data-testid="sticky-cell"]');
const sw = (host: HTMLElement): HTMLElement => cell(host)!.querySelector('[role="switch"]')!;
const state = (host: HTMLElement): string =>
  cell(host)!.querySelector('[data-testid="sticky-state"]')!.textContent ?? '';
const hint = (host: HTMLElement): string | null =>
  cell(host)!.querySelector('[data-testid="sticky-hint"]')?.textContent ?? null;

describe('the sticky routing switch', () => {
  it('is off by default, sits outside the Layers group, and turns on', async () => {
    const fake = new FakeApiClient();
    const { host } = await mount(fake, 'Routing');
    expect(state(host)).toBe('Off');
    expect(sw(host).getAttribute('aria-checked')).toBe('false');
    expect(sw(host).getAttribute('aria-label')).toBe('Toggle sticky routing');
    const layers = host.querySelector('[data-testid="auto-layers"]')!;
    expect(
      [...layers.querySelectorAll('[role="switch"]')].map((s) => s.getAttribute('aria-label')),
    ).toEqual(['Toggle L1 · Structural', 'Toggle L2 · Semantic', 'Toggle L3 · Cascade']);
    sw(host).click();
    await flush();
    expect(state(host)).toBe('On');
    expect((await fake.getAutoLayers()).sticky).toBe(true);
    sw(host).click();
    await flush();
    expect(state(host)).toBe('Off');
  });

  it('turning it on with L1 off turns L1 on, and turning L1 off switches it off', async () => {
    const fake = await fakeWith({ structural: false, cascade: false });
    const { host, store } = await mount(fake, 'Routing');
    sw(host).click();
    await flush();
    expect(store.state.autoLayers).toMatchObject({ sticky: true, structural: true });
    host.querySelector<HTMLElement>('[aria-label="Toggle L1 · Structural"]')!.click();
    await flush();
    expect(state(host)).toBe('Off');
    expect((await fake.getAutoLayers()).sticky).toBe(false);
  });

  it.each([
    [{ stickyFlagEnabled: false }, 'off instance-wide (ROUTING_AUTO_STICKY=off)'],
    [{ structuralAvailable: false }, 'off instance-wide (ROUTING_AUTO_LAYERS)'],
    [
      { stickyFlagEnabled: false, structuralAvailable: false },
      'off instance-wide (ROUTING_AUTO_STICKY=off and ROUTING_AUTO_LAYERS)',
    ],
  ] as const)('is unavailable and names the missing half: %o', async (over, text) => {
    const fake = await fakeWith({ ...over, stickyAvailable: false });
    const { host } = await mount(fake, 'Routing');
    expect(state(host)).toBe('Unavailable');
    expect(hint(host)).toBe(text);
    // A screen reader on the switch hears why, not only what it does.
    const described = sw(host)
      .getAttribute('aria-describedby')!
      .split(' ')
      .map((id) => host.querySelector(`#${id}`)?.textContent ?? '');
    expect(described).toContain(text);
    expect(sw(host).getAttribute('aria-disabled')).toBe('true');
    sw(host).click();
    await flush();
    expect((await fake.getAutoLayers()).sticky).toBe(false);
  });

  it.each([
    ['another layer write keeps the queued flip', 'Toggle L3 · Cascade', true],
    ['structural off clears the queued flip', 'Toggle L1 · Structural', false],
  ] as const)('with a write in flight, %s', async (_name, label, sticky) => {
    const fake = await fakeWith({ structural: true, cascade: true });
    const { host } = await mount(fake, 'Routing');
    const layer = (l: string): HTMLElement =>
      host.querySelector<HTMLElement>(`[aria-label="${l}"]`)!;
    fake.deferAutoLayers = true;
    layer('Toggle L3 · Cascade').click(); // in flight
    await flush();
    sw(host).click(); // queued
    layer(label).click(); // replaces the queued write
    await flush();
    expect(fake.autoLayersQueue).toHaveLength(1);
    fake.autoLayersQueue.shift()!.settle('resolve');
    await flush();
    expect(fake.autoLayersQueue).toHaveLength(1);
    expect(fake.autoLayersQueue[0]!.input.sticky).toBe(sticky);
    fake.autoLayersQueue.shift()!.settle('resolve');
    await flush();
    expect((await fake.getAutoLayers()).sticky).toBe(sticky);
  });

  it('reports a failed save and returns to the stored state', async () => {
    const fake = new FakeApiClient();
    fake.setAutoLayers = () => Promise.reject(new ApiError(500, 'save_failed', 'save failed'));
    const { host, store } = await mount(fake, 'Routing');
    sw(host).click();
    await flush();
    expect(state(host)).toBe('Off');
    expect(store.state.autoLayers?.sticky).toBe(false);
    expect(store.state.toast?.kind).toBe('failure');
  });

  it('is not drawn for a server without the fields', async () => {
    const view = { ...(await base()) };
    delete view.sticky;
    delete view.stickyAvailable;
    delete view.stickyFlagEnabled;
    const { host } = await mount(new FakeApiClient({ autoLayers: view }), 'Routing');
    expect(host.querySelector('[data-testid="auto-setup"]')).not.toBeNull();
    expect(cell(host)).toBeNull();
    expect(stickyRow(view)).toBeNull();
    expect(stickyRow(null)).toBeNull();
  });
});

describe('a held row', () => {
  it('is in the auto filter', () => {
    expect(filterToRequestParams('auto').decisionLayers).toContain('sticky');
  });

  it('is marked in the table and shows its reason and no verdict chips', async () => {
    const fake = new FakeApiClient();
    const reason = 'sticky: held tier:heavy (set by structural)';
    const first: RequestRow = {
      ...fake.requestRows[0]!,
      decisionLayer: 'sticky',
      routingReason: reason,
      workloadClass: null,
      workloadSource: null,
      semanticBand: null,
      semanticSource: null,
      escalated: false,
    };
    fake.requestRows = [first];
    const { host } = await mount(fake, 'Requests');
    const chip = host.querySelector<HTMLElement>('button.req-row .chip[title]')!;
    expect(chip.textContent?.trim()).toBe('sticky');
    expect(chip.title).toBe(reason);
    expect(chip.querySelector('[data-icon="pin"]')).not.toBeNull();
    host.querySelector<HTMLElement>('button.req-row')!.click();
    await flush();
    const held = document.querySelector<HTMLElement>('[data-testid="inspector-held"]')!;
    expect(held.textContent?.trim()).toBe('sticky');
    expect(held.title).toBe(reason);
    const box = document.querySelector('[data-testid="inspector-decision"]')!;
    expect(box.textContent).toContain(reason);
    expect(box.querySelector('[data-testid="workload-chip"]')).toBeNull();
  });
});

describe('a row from a newer server', () => {
  // Rollback safety: a build that does not know a layer must still list and open its rows.
  it('shows an unknown decision layer as written, in the table and the inspector', async () => {
    const fake = new FakeApiClient();
    fake.requestRows = [{ ...fake.requestRows[0]!, decisionLayer: 'layer-from-the-future' }];
    const { host } = await mount(fake, 'Requests');
    const row = host.querySelector<HTMLElement>('button.req-row')!;
    expect(row.textContent).toContain('layer-from-the-future');
    row.click();
    await flush();
    const box = document.querySelector('[data-testid="inspector-decision"]')!;
    expect(box.textContent).toContain('layer-from-the-future');
    expect(document.querySelector('[data-testid="inspector-held"]')).toBeNull();
  });
});
