/** The Agents page's default tier (add-agent-default-tier; dashboard-core "An owner sets an
 * agent's default tier on the Agents page"). */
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

const agent = (id: string, name: string, defaultTierKey: string | null = null): AgentDto => ({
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
  silentAfterMinutes: null,
  defaultTierKey,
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
  group(h, name).querySelector<HTMLSelectElement>(`select[aria-label="Default tier for ${name}"]`)!;
const options = (h: Harness, name: string): string[] =>
  [...select(h, name).options].map((o) => o.textContent.trim());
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
  fake.callLog.filter((c) => c.method === 'setAgentDefaultTier').map((c) => c.args);
const alert = (h: Harness, name: string): string =>
  [...group(h, name).querySelectorAll('[role="alert"]')].map((e) => e.textContent).join(' ');
const retry = (h: Harness, name: string): HTMLButtonElement | null =>
  group(h, name).querySelector(`button[aria-label="Retry default tier for ${name}"]`);
const note = (h: Harness, name: string): string | undefined =>
  group(h, name).querySelector('.rs-agent-tier-note')?.textContent;

const seeded = (...agents: AgentDto[]): FakeApiClient => {
  const base = new FakeApiClient();
  const [def] = base.tiers;
  const fake = new FakeApiClient({
    tiers: [def!, { ...def!, id: 'tier-heavy', key: 'heavy', displayName: 'Heavy' }],
  });
  fake.agents = agents;
  return fake;
};

describe('the Agents page sets each agent’s default tier', () => {
  it('names the agent, describes itself and offers the clear choice before the tiers', async () => {
    const h = await openAgents(seeded(agent('a1', 'alpha'), agent('a2', 'beta', 'heavy')));
    expect(options(h, 'alpha')).toEqual(['Routing defaults', 'default', 'heavy']);
    expect(shown(h, 'alpha')).toBe('Routing defaults');
    expect(shown(h, 'beta')).toBe('heavy');
    const help = select(h, 'alpha').getAttribute('aria-describedby')!;
    expect(h.host.querySelector(`#${help}`)?.textContent).toContain('never starts a batch request');
    expect(select(h, 'alpha').closest('section[aria-label="Routing"]')).not.toBeNull();
    expect(h.host.querySelector('.rs-agents-summary select')).toBeNull();
  });

  it('sets and clears the pin, still there after a reload', async () => {
    const fake = seeded(agent('a1', 'alpha'));
    const h = await openAgents(fake);
    await choose(h, 'alpha', 'heavy');
    expect(writes(fake)).toEqual([['a1', { tierKey: 'heavy' }]]);
    expect(shown(h, 'alpha')).toBe('heavy');
    expect(shown(await openAgents(fake), 'alpha')).toBe('heavy');
    await choose(h, 'alpha', '');
    expect(writes(fake)).toEqual([
      ['a1', { tierKey: 'heavy' }],
      ['a1', { tierKey: null }],
    ]);
    expect(shown(h, 'alpha')).toBe('Routing defaults');
  });

  it('keeps the stored value on a failed write, says so, and retries the same choice', async () => {
    const fake = seeded(agent('a1', 'alpha', 'default'));
    fake.setAgentDefaultTierFailure = new ApiError(500, 'Internal Server Error', 'boom');
    const h = await openAgents(fake);
    await choose(h, 'alpha', 'heavy');
    expect(shown(h, 'alpha')).toBe('default');
    expect(alert(h, 'alpha')).toContain('Change not saved. Default tier is still default.');
    fake.setAgentDefaultTierFailure = null;
    retry(h, 'alpha')!.click();
    await flush();
    expect(writes(fake)).toEqual([
      ['a1', { tierKey: 'heavy' }],
      ['a1', { tierKey: 'heavy' }],
    ]);
    expect(shown(h, 'alpha')).toBe('heavy');
    expect(alert(h, 'alpha')).toBe('');
    expect(retry(h, 'alpha')).toBeNull();
  });

  it('still reports a save that failed after the user left the page', async () => {
    const fake = seeded(agent('a1', 'alpha'));
    let fail: (e: Error) => void = () => undefined;
    fake.setAgentDefaultTier = () =>
      new Promise<AgentDto>((_resolve, reject) => {
        fail = reject;
      });
    const h = await openAgents(fake);
    await choose(h, 'alpha', 'heavy');
    h.store.go('requests');
    await flush();
    fail(new ApiError(500, 'Internal Server Error', 'boom'));
    await flush();
    h.store.go('agents');
    await flush();
    expect(shown(h, 'alpha')).toBe('Routing defaults');
    expect(alert(h, 'alpha')).toContain('Change not saved.');
  });

  it('reads a deleted tier as missing, one choice from clear', async () => {
    const fake = seeded(agent('a1', 'alpha', 'gone'));
    const h = await openAgents(fake);
    expect(shown(h, 'alpha')).toBe('gone (missing)');
    expect(note(h, 'alpha')).toBe(
      'Tier gone is missing. This agent is using the routing defaults.',
    );
    await choose(h, 'alpha', '');
    expect(writes(fake)).toEqual([['a1', { tierKey: null }]]);
    expect(note(h, 'alpha')).toBeUndefined();
    expect(options(h, 'alpha')).toEqual(['Routing defaults', 'default', 'heavy']);
  });

  it('never calls a pin missing when the tier list could not be read', async () => {
    const fake = seeded(agent('a1', 'alpha', 'heavy'));
    const listTiers = fake.listTiers.bind(fake);
    fake.listTiers = () => Promise.reject(new ApiError(500, 'Internal Server Error', 'boom'));
    const h = await openAgents(fake);
    expect(shown(h, 'alpha')).toBe('heavy');
    expect(note(h, 'alpha')).toBeUndefined();
    expect(h.host.textContent).toContain('The tier list couldn’t be loaded');
    fake.listTiers = listTiers;
    [...h.host.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!.click();
    await flush();
    expect(options(h, 'alpha')).toEqual(['Routing defaults', 'default', 'heavy']);
  });

  it('drops an earlier tier list when a later read fails', async () => {
    const fake = seeded(agent('a1', 'alpha', 'gone'));
    const h = await openAgents(fake);
    expect(shown(h, 'alpha')).toBe('gone (missing)');
    fake.listTiers = () => Promise.reject(new ApiError(500, 'Internal Server Error', 'boom'));
    h.store.go('requests');
    await flush();
    h.store.go('agents');
    await flush();
    expect(h.host.textContent).toContain('The tier list couldn’t be loaded');
    expect(options(h, 'alpha')).toEqual(['Routing defaults', 'gone']);
    expect(shown(h, 'alpha')).toBe('gone');
    expect(note(h, 'alpha')).toBeUndefined();
  });

  it('ignores a change made while a save is running', async () => {
    const fake = seeded(agent('a1', 'alpha'));
    let calls = 0;
    fake.setAgentDefaultTier = () => {
      calls += 1;
      return new Promise<AgentDto>(() => undefined);
    };
    const h = await openAgents(fake);
    await choose(h, 'alpha', 'heavy');
    expect(select(h, 'alpha').getAttribute('aria-disabled')).toBe('true');
    await choose(h, 'alpha', 'default');
    expect(calls).toBe(1);
    expect(shown(h, 'alpha')).toBe('heavy');
  });
});

describe('auto thinking effort', () => {
  const effort = (h: Harness, name: string) =>
    group(h, name).querySelector<HTMLSelectElement>(
      `select[aria-label="Auto thinking effort for ${name}"]`,
    )!;

  it('saves, reloads and clears settings independently for two agents', async () => {
    const fake = seeded(agent('a1', 'alpha'), agent('a2', 'beta'));
    let h = await openAgents(fake);
    const update = async (name: string, value: string) => {
      const input = effort(h, name);
      input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
      expect(effort(h, name).value).toBe(value);
    };

    expect(effort(h, 'alpha').value).toBe('');
    await update('alpha', 'medium');
    expect(effort(h, 'beta').value).toBe('');
    await update('beta', 'high');
    h = await openAgents(fake);
    expect(effort(h, 'alpha').value).toBe('medium');
    expect(effort(h, 'beta').value).toBe('high');
    await update('alpha', '');
    h = await openAgents(fake);
    expect(effort(h, 'alpha').value).toBe('');
    expect(effort(h, 'beta').value).toBe('high');
  });
});
