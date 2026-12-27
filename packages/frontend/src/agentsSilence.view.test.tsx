/** The Agents page's silence alert (add-agent-health-alerts; dashboard-core "An agent row sets
 * its silence alert"). */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { ApiError, type AgentDto } from './data/api';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { FakeApiClient } from './test/fakeClient';
import { labelText } from './test/labelText';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

const agent = (id: string, name: string, silentAfterMinutes: number | null = null): AgentDto => ({
  id,
  name,
  harness: 'openai_sdk',
  prefix: `poly_${id}`,
  lastUsedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  bridgeReady: false,
  modelListing: 'all',
  maxRequestsPerMinute: null,
  maxConcurrent: null,
  silentAfterMinutes,
  defaultTierKey: null,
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

const select = (h: Harness, name: string): HTMLSelectElement =>
  group(h, name).querySelector<HTMLSelectElement>(
    `select[aria-label="Silence alert for ${name}"]`,
  )!;
const shown = (h: Harness, name: string): string => {
  const s = select(h, name);
  return s.options[s.selectedIndex]!.textContent.trim();
};
const choose = async (h: Harness, name: string, value: string): Promise<void> => {
  const s = select(h, name);
  s.value = value;
  s.dispatchEvent(new Event('change', { bubbles: true }));
  await flush();
};
const writes = (fake: FakeApiClient): unknown[] =>
  fake.callLog.filter((c) => c.method === 'setAgentSilenceAlert').map((c) => c.args);
const alert = (h: Harness, name: string): string =>
  [...group(h, name).querySelectorAll('[role="alert"]')].map((e) => e.textContent).join(' ');

const seeded = (...agents: AgentDto[]): FakeApiClient => {
  const fake = new FakeApiClient();
  fake.agents = agents;
  return fake;
};

describe('the Agents page sets each agent’s silence alert', () => {
  it('names the agent and offers Off and the presets, showing the stored value', async () => {
    const h = await openAgents(seeded(agent('a1', 'alpha'), agent('a2', 'beta', 1440)));
    expect([...select(h, 'alpha').options].map((o) => o.textContent.trim())).toEqual([
      'Off',
      '30 minutes',
      '1 hour',
      '6 hours',
      '24 hours',
      '7 days',
    ]);
    expect(shown(h, 'alpha')).toBe('Off');
    expect(shown(h, 'beta')).toBe('24 hours');
  });

  it('sets and clears it, showing the server’s value, still there after a reload', async () => {
    const fake = seeded(agent('a1', 'alpha'));
    const h = await openAgents(fake);
    await choose(h, 'alpha', '60');
    expect(writes(fake)).toEqual([['a1', 60]]);
    expect(shown(h, 'alpha')).toBe('1 hour');
    expect(shown(await openAgents(fake), 'alpha')).toBe('1 hour');
    await choose(h, 'alpha', '');
    expect(writes(fake)).toEqual([
      ['a1', 60],
      ['a1', null],
    ]);
    expect(shown(h, 'alpha')).toBe('Off');
  });

  it('restores the previous value and says so when the save fails', async () => {
    const fake = seeded(agent('a1', 'alpha', 30));
    fake.setAgentSilenceAlertFailure = new ApiError(500, 'Internal Server Error', 'boom');
    const h = await openAgents(fake);
    await choose(h, 'alpha', '360');
    expect(shown(h, 'alpha')).toBe('30 minutes');
    expect(alert(h, 'alpha')).toContain('Change not saved. Silence alert is still 30 minutes.');
  });

  it('shows an API-set value as set and writes nothing until another is picked', async () => {
    const fake = seeded(agent('a1', 'alpha', 90));
    const h = await openAgents(fake);
    expect(shown(h, 'alpha')).toBe('90 minutes');
    expect(select(h, 'alpha').options[0]!.disabled).toBe(true);
    expect(writes(fake)).toEqual([]);
    fake.setAgentSilenceAlertFailure = new ApiError(500, 'Internal Server Error', 'boom');
    await choose(h, 'alpha', '60');
    expect(shown(h, 'alpha')).toBe('90 minutes');
    fake.setAgentSilenceAlertFailure = null;
    await choose(h, 'alpha', '60');
    expect(shown(h, 'alpha')).toBe('1 hour');
    expect(select(h, 'alpha').options).toHaveLength(6);
  });

  it('ignores a change made while a save is running', async () => {
    const fake = seeded(agent('a1', 'alpha'));
    let calls = 0;
    fake.setAgentSilenceAlert = () => {
      calls += 1;
      return new Promise<AgentDto>(() => undefined);
    };
    const h = await openAgents(fake);
    await choose(h, 'alpha', '60');
    expect(select(h, 'alpha').getAttribute('aria-disabled')).toBe('true');
    await choose(h, 'alpha', '360');
    expect(calls).toBe(1);
    expect(shown(h, 'alpha')).toBe('1 hour');
  });
});
