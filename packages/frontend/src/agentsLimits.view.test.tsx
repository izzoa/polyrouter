/** The Agents page's request limits (add-agent-rate-and-concurrency-caps; dashboard-core "The
 * Agents page sets each agent's request limits"). Request bodies are read through `callLog`. */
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

const agent = (
  id: string,
  name: string,
  maxRequestsPerMinute: number | null = null,
  maxConcurrent: number | null = null,
): AgentDto => ({
  id,
  name,
  harness: 'openai_sdk',
  prefix: `poly_${id}`,
  lastUsedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  bridgeReady: false,
  modelListing: 'all',
  maxRequestsPerMinute,
  maxConcurrent,
  silentAfterMinutes: null,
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

const line = (h: Harness, name: string): HTMLElement =>
  group(h, name).querySelector<HTMLElement>('.rs-agent-limits')!;
const values = (h: Harness, name: string): string[] =>
  [...line(h, name).querySelectorAll('.rs-agent-limits-value')].map((e) =>
    e.textContent.replace(/\s+/g, ' ').trim(),
  );
const trigger = (h: Harness, name: string): HTMLButtonElement =>
  line(h, name).querySelector<HTMLButtonElement>(
    `button[aria-label="Request limits for ${name}"]`,
  )!;
const input = (h: Harness, name: string, label: string): HTMLInputElement =>
  line(h, name).querySelector<HTMLInputElement>(`input[aria-label="${label} for ${name}"]`)!;
const type = (el: HTMLInputElement, value: string): void => {
  el.value = value;
  el.dispatchEvent(new InputEvent('input', { bubbles: true }));
};
const save = async (h: Harness, name: string): Promise<void> => {
  line(h, name).querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  await flush();
};
const writes = (fake: FakeApiClient): unknown[] =>
  fake.callLog.filter((c) => c.method === 'setAgentLimits').map((c) => c.args);

const seeded = (...agents: AgentDto[]): FakeApiClient => {
  const fake = new FakeApiClient();
  fake.agents = agents;
  return fake;
};

describe('the Agents page sets each agent’s request limits', () => {
  it('reads "No limit" for a null value and the figure for a set one', async () => {
    const h = await openAgents(seeded(agent('a1', 'alpha'), agent('a2', 'beta', 30, 2)));
    expect(values(h, 'alpha')).toEqual([
      'Requests per minute: No limit',
      'Concurrent requests: No limit',
    ]);
    expect(values(h, 'beta')).toEqual(['Requests per minute: 30', 'Concurrent requests: 2']);
  });

  it('saves both values as a pair and shows what is stored', async () => {
    const fake = seeded(agent('a1', 'alpha'));
    const h = await openAgents(fake);
    trigger(h, 'alpha').click();
    expect(trigger(h, 'alpha').getAttribute('aria-expanded')).toBe('true');
    type(input(h, 'alpha', 'Requests per minute'), '30');
    type(input(h, 'alpha', 'Concurrent requests'), '2');
    await save(h, 'alpha');
    expect(writes(fake)).toEqual([['a1', { maxRequestsPerMinute: 30, maxConcurrent: 2 }]]);
    expect(values(h, 'alpha')).toEqual(['Requests per minute: 30', 'Concurrent requests: 2']);
    expect(line(h, 'alpha').querySelector('form')).toBeNull();
  });

  it('clears a limit by leaving the field empty', async () => {
    const fake = seeded(agent('a1', 'alpha', 30, 2));
    const h = await openAgents(fake);
    trigger(h, 'alpha').click();
    expect(input(h, 'alpha', 'Requests per minute').value).toBe('30');
    type(input(h, 'alpha', 'Requests per minute'), '');
    type(input(h, 'alpha', 'Concurrent requests'), '');
    await save(h, 'alpha');
    expect(writes(fake)).toEqual([['a1', { maxRequestsPerMinute: null, maxConcurrent: null }]]);
    expect(values(h, 'alpha')[0]).toBe('Requests per minute: No limit');
  });

  it.each(['0', '-1', '1.5', '100001', 'ten'])('refuses %s without writing', async (bad) => {
    const fake = seeded(agent('a1', 'alpha'));
    const h = await openAgents(fake);
    trigger(h, 'alpha').click();
    type(input(h, 'alpha', 'Concurrent requests'), bad);
    await save(h, 'alpha');
    expect(writes(fake)).toEqual([]);
    expect(input(h, 'alpha', 'Concurrent requests').getAttribute('aria-invalid')).toBe('true');
    expect(line(h, 'alpha').textContent).toContain('Enter a whole number from 1 to 100,000');
  });

  it('keeps the stored values and says so when the save fails', async () => {
    const fake = seeded(agent('a1', 'alpha', 30, null));
    fake.setAgentLimitsFailure = new ApiError(500, 'Internal Server Error', 'boom');
    const h = await openAgents(fake);
    trigger(h, 'alpha').click();
    type(input(h, 'alpha', 'Requests per minute'), '5');
    await save(h, 'alpha');
    expect(values(h, 'alpha')).toEqual([
      'Requests per minute: 30',
      'Concurrent requests: No limit',
    ]);
    expect(line(h, 'alpha').querySelector('[role="alert"]')?.textContent).toContain(
      'Change not saved',
    );
    expect(input(h, 'alpha', 'Requests per minute').value).toBe('5');
  });

  it.each(['Cancel', 'Escape'])(
    'still says so when the editor is closed with %s while the save is failing',
    async (how) => {
      const fake = seeded(agent('a1', 'alpha', 30, null));
      let fail = (): void => undefined;
      fake.setAgentLimits = () =>
        new Promise<AgentDto>((_, reject) => {
          fail = () => reject(new ApiError(500, 'Internal Server Error', 'boom'));
        });
      const h = await openAgents(fake);
      trigger(h, 'alpha').click();
      type(input(h, 'alpha', 'Requests per minute'), '5');
      await save(h, 'alpha');
      if (how === 'Cancel') {
        [...line(h, 'alpha').querySelectorAll('button')]
          .find((b) => b.textContent === 'Cancel')!
          .click();
      } else {
        input(h, 'alpha', 'Requests per minute').dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      }
      expect(line(h, 'alpha').querySelector('form')).toBeNull();
      fail();
      await flush();
      expect(line(h, 'alpha').querySelector('[role="alert"]')?.textContent).toContain(
        'Change not saved',
      );
      expect(values(h, 'alpha')[0]).toBe('Requests per minute: 30');
    },
  );
});
