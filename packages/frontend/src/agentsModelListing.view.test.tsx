/** The Agents page's Model list control (add-model-listing-scope; dashboard-core "The Agents
 * page sets each agent's model list"). Request bodies are read through `callLog`. */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelListing } from '@polyrouter/shared';
import { App } from './App';
import { ApiError, type AgentDto } from './data/api';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { FakeApiClient } from './test/fakeClient';
import { labelText } from './test/labelText';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

const agent = (id: string, name: string, modelListing: ModelListing = 'all'): AgentDto => ({
  id,
  name,
  harness: 'openai_sdk',
  prefix: `poly_${id}`,
  lastUsedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  maxRequestsPerMinute: null,
  maxConcurrent: null,
  silentAfterMinutes: null,
  defaultTierKey: null,
  bridgeReady: false,
  modelListing,
});

interface Harness {
  host: HTMLElement;
  store: AppStore;
  dispose: () => void;
}

const open: Harness[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.dispose();
});

async function openAgents(fake: FakeApiClient): Promise<Harness> {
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
  const nav = [...host.querySelectorAll<HTMLElement>('.nav-item span')].find(
    (e) => labelText(e) === 'Agents',
  );
  if (!nav) throw new Error('no Agents nav item');
  nav.click();
  await flush();
  const h: Harness = {
    host,
    store,
    dispose: () => {
      dispose();
      host.remove();
    },
  };
  open.push(h);
  return h;
}

function group(h: Harness, name: string): HTMLElement {
  if (h.host.querySelector('#agent-settings-heading')?.textContent !== name) {
    h.host.querySelector<HTMLButtonElement>(`button[aria-label="Settings for ${name}"]`)?.click();
  }
  const settings = h.host.querySelector<HTMLElement>(
    'aside[aria-labelledby="agent-settings-heading"]',
  );
  if (settings?.querySelector('#agent-settings-heading')?.textContent !== name) {
    throw new Error(`no settings for ${name}`);
  }
  return settings;
}
const control = (h: Harness, name: string): HTMLElement =>
  group(h, name).querySelector<HTMLElement>(`[role="group"][aria-label="Model list for ${name}"]`)!;
const option = (h: Harness, name: string, label: string): HTMLButtonElement =>
  [...control(h, name).querySelectorAll('button')].find((b) => b.textContent === label)!;
const selected = (h: Harness, name: string): string[] =>
  [...control(h, name).querySelectorAll('button[aria-pressed="true"]')].map((b) => b.textContent);
const press = async (el: HTMLElement): Promise<void> => {
  el.click();
  await flush();
};

describe('the Model list control', () => {
  it('shows each agent’s stored value and describes what Tiers only does', async () => {
    const fake = new FakeApiClient({
      agents: [agent('a1', 'alpha'), agent('a2', 'bravo', 'tiers')],
    });
    const h = await openAgents(fake);
    expect(selected(h, 'alpha')).toEqual(['All models']);
    expect(selected(h, 'bravo')).toEqual(['Tiers only']);
    const id = control(h, 'alpha').getAttribute('aria-describedby')!;
    expect(h.host.querySelector(`#${id}`)?.textContent).toMatch(
      /hides model ids from that agent’s list without stopping it from using them/,
    );
    // On the line under the row, never an eighth cell of the measured grid.
    expect(control(h, 'alpha').closest('section[aria-label="Routing"]')).not.toBeNull();
    expect(h.host.querySelector('.rs-agents-summary select')).toBeNull();
  });

  it('sends one PATCH carrying only modelListing, and touches nothing else', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'alpha'), agent('a2', 'bravo')] });
    const h = await openAgents(fake);
    await press(option(h, 'alpha', 'Tiers only'));
    expect(fake.callLog.filter((c) => c.method === 'patchAgent')).toEqual([
      { method: 'patchAgent', args: ['a1', { modelListing: 'tiers' }] },
    ]);
    expect(selected(h, 'alpha')).toEqual(['Tiers only']);
    expect(selected(h, 'bravo')).toEqual(['All models']);
    expect(group(h, 'alpha').querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe(
      'false',
    );
    // Choosing what is already selected writes nothing.
    await press(option(h, 'alpha', 'Tiers only'));
    expect(fake.countOf('patchAgent')).toBe(1);
  });

  it('shows the value the server returned, not the one asked for', async () => {
    class StoredAllFake extends FakeApiClient {
      override patchAgent(id: string): Promise<AgentDto> {
        return super.patchAgent(id, { modelListing: 'all' });
      }
    }
    const h = await openAgents(new StoredAllFake({ agents: [agent('a1', 'alpha')] }));
    await press(option(h, 'alpha', 'Tiers only'));
    expect(selected(h, 'alpha')).toEqual(['All models']);
  });

  it('restores the previous value and alerts when the write fails', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'alpha')] });
    fake.patchAgentFailure = new ApiError(500, 'internal', 'boom');
    const h = await openAgents(fake);
    await press(option(h, 'alpha', 'Tiers only'));
    expect(selected(h, 'alpha')).toEqual(['All models']);
    expect(h.store.state.agents[0]?.modelListing).toBe('all');
    const alert = group(h, 'alpha').querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/not saved\. Model list is still All models/);
    expect(group(h, 'alpha').textContent).not.toContain('boom');

    fake.patchAgentFailure = null;
    await press(option(h, 'alpha', 'Tiers only'));
    expect(selected(h, 'alpha')).toEqual(['Tiers only']);
    expect(group(h, 'alpha').querySelector('[role="alert"]')).toBeNull();
  });

  it('refuses a second change while the first is in flight', async () => {
    let release!: () => void;
    let sent = 0;
    class SlowFake extends FakeApiClient {
      override patchAgent(
        id: string,
        patch: { bridgeReady?: boolean; modelListing?: ModelListing },
      ): Promise<AgentDto> {
        sent += 1;
        return new Promise<AgentDto>((resolve, reject) => {
          release = () => {
            super.patchAgent(id, patch).then(resolve, reject);
          };
        });
      }
    }
    const h = await openAgents(new SlowFake({ agents: [agent('a1', 'alpha')] }));
    await press(option(h, 'alpha', 'Tiers only'));
    expect(option(h, 'alpha', 'All models').getAttribute('aria-disabled')).toBe('true');
    await press(option(h, 'alpha', 'All models'));
    expect(sent).toBe(1);
    expect(selected(h, 'alpha')).toEqual(['Tiers only']);
    release();
    await flush();
    expect(selected(h, 'alpha')).toEqual(['Tiers only']);
    expect(option(h, 'alpha', 'All models').hasAttribute('aria-disabled')).toBe(false);
  });
});
