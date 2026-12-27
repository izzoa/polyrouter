/** The Agents page's bridge-ready switch and client recipes (add-batch-bridge task 14.3;
 * dashboard-core "An owner marks an agent bridge-ready beside its recipe", "A failed readiness
 * write does not claim success", "A harness without a recipe still shows what its client must
 * do").
 *
 * The request body is read through `callLog`: the fake's `calls` records names only, so a body
 * assertion through it would pass on any argument.
 */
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

const agent = (id: string, name: string, harness: string, bridgeReady = false): AgentDto => ({
  id,
  name,
  harness,
  prefix: `poly_${id}`,
  lastUsedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  maxRequestsPerMinute: null,
  maxConcurrent: null,
  silentAfterMinutes: null,
  defaultTierKey: null,
  bridgeReady,
  modelListing: 'all',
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

/** One agent's whole block: its row, its bridge line and, opened, its recipes panel. */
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
const switchOf = (h: Harness, name: string): HTMLElement =>
  group(h, name).querySelector<HTMLElement>('[role="switch"]')!;
const recipesButton = (h: Harness, name: string): HTMLElement =>
  [...group(h, name).querySelectorAll<HTMLElement>('button')].find((b) =>
    (b.getAttribute('aria-label') ?? '').startsWith('Client recipes'),
  )!;
const panelOf = (h: Harness, name: string): HTMLElement | null =>
  group(h, name).querySelector<HTMLElement>('[data-testid="bridge-recipes"]');
const sectionKeys = (panel: HTMLElement): string[] =>
  [...panel.querySelectorAll<HTMLElement>('[data-recipe]')].map((d) => d.dataset['recipe']!);
const press = async (el: HTMLElement): Promise<void> => {
  el.click();
  await flush();
};

describe('the bridge-ready switch', () => {
  it('persists bridgeReady through the agent PATCH, shows the server’s state, and reads on after a reload', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'sdk-agent', 'openai_sdk')] });
    const h = await openAgents(fake);
    expect(switchOf(h, 'sdk-agent').getAttribute('aria-checked')).toBe('false');

    await press(switchOf(h, 'sdk-agent'));

    // The body, through callLog: `calls` holds names only.
    expect(fake.callLog.filter((c) => c.method === 'patchAgent')).toEqual([
      { method: 'patchAgent', args: ['a1', { bridgeReady: true }] },
    ]);
    expect(switchOf(h, 'sdk-agent').getAttribute('aria-checked')).toBe('true');
    expect(group(h, 'sdk-agent').querySelector('[role="alert"]')).toBeNull();

    // A reload reads the stored state back through the list, not from this page's memory.
    h.dispose();
    open.pop();
    const reloaded = await openAgents(fake);
    expect(switchOf(reloaded, 'sdk-agent').getAttribute('aria-checked')).toBe('true');
  });

  it('turns it off through the same PATCH', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'sdk-agent', 'openai_sdk', true)] });
    const h = await openAgents(fake);
    expect(switchOf(h, 'sdk-agent').getAttribute('aria-checked')).toBe('true');
    await press(switchOf(h, 'sdk-agent'));
    expect(fake.lastArgs('patchAgent')).toEqual(['a1', { bridgeReady: false }]);
    expect(switchOf(h, 'sdk-agent').getAttribute('aria-checked')).toBe('false');
  });

  it('shows the state the server returned, not the one that was asked for', async () => {
    // A write that raced another and was stored as off: the page must say what is stored.
    class StoredOffFake extends FakeApiClient {
      override patchAgent(id: string, patch: { bridgeReady?: boolean }): Promise<AgentDto> {
        return super.patchAgent(id, { ...patch, bridgeReady: false });
      }
    }
    const fake = new StoredOffFake({ agents: [agent('a1', 'sdk-agent', 'openai_sdk')] });
    const h = await openAgents(fake);
    await press(switchOf(h, 'sdk-agent'));
    expect(fake.countOf('patchAgent')).toBe(1);
    expect(switchOf(h, 'sdk-agent').getAttribute('aria-checked')).toBe('false');
  });

  it('gives two agents’ switches distinct accessible names that name the agent', async () => {
    const fake = new FakeApiClient({
      agents: [agent('a1', 'alpha', 'openai_sdk'), agent('a2', 'bravo', 'curl')],
    });
    const h = await openAgents(fake);
    const names = ['alpha', 'bravo'].map((name) => switchOf(h, name).getAttribute('aria-label'));
    expect(names[0]).toContain('alpha');
    expect(names[1]).toContain('bravo');
    expect(new Set(names).size).toBe(2);
  });

  it('describes what turning it on attests, and what an agent left off or turned off gets', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'sdk-agent', 'openai_sdk')] });
    const h = await openAgents(fake);
    const id = switchOf(h, 'sdk-agent').getAttribute('aria-describedby');
    expect(id).toBeTruthy();
    const description = h.host.querySelector(`#${id!}`)?.textContent ?? '';
    expect(description).toMatch(/set up to wait minutes to hours/);
    expect(description).toMatch(/client recipes/);
    expect(description).toMatch(/left off is refused at once when it starts a bridged request/);
    expect(description).toMatch(/turning it off never withholds a job the agent already started/i);
  });

  it('returns the switch to off and says in the row that the change was not saved when the PATCH fails', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'sdk-agent', 'openai_sdk')] });
    fake.patchAgentFailure = new ApiError(500, 'internal', 'boom');
    const h = await openAgents(fake);

    await press(switchOf(h, 'sdk-agent'));

    expect(fake.countOf('patchAgent')).toBe(1);
    expect(switchOf(h, 'sdk-agent').getAttribute('aria-checked')).toBe('false');
    const message = group(h, 'sdk-agent').querySelector('[role="alert"]');
    expect(message?.textContent).toMatch(/not saved/i);
    expect(message?.textContent).toMatch(/still off/i);
    // The server's own text is never shown.
    expect(group(h, 'sdk-agent').textContent).not.toContain('boom');
    // The store agrees with the screen: nothing on this page claims it is on.
    expect(h.store.state.agents[0]?.bridgeReady).toBe(false);
  });

  it('returns a failed turn-off to on, and clears the message on the next try', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'sdk-agent', 'openai_sdk', true)] });
    fake.patchAgentFailure = new ApiError(500, 'internal', 'boom');
    const h = await openAgents(fake);
    await press(switchOf(h, 'sdk-agent'));
    expect(switchOf(h, 'sdk-agent').getAttribute('aria-checked')).toBe('true');
    expect(group(h, 'sdk-agent').querySelector('[role="alert"]')?.textContent).toMatch(/still on/i);

    fake.patchAgentFailure = null;
    await press(switchOf(h, 'sdk-agent'));
    expect(switchOf(h, 'sdk-agent').getAttribute('aria-checked')).toBe('false');
    expect(group(h, 'sdk-agent').querySelector('[role="alert"]')).toBeNull();
  });

  it('sends one PATCH for a double press while the first is in flight', async () => {
    let release!: () => void;
    // Counted here, at the call: the fake records a call only when it answers, and this one
    // is held until released.
    let sent = 0;
    class SlowFake extends FakeApiClient {
      override patchAgent(id: string, patch: { bridgeReady?: boolean }): Promise<AgentDto> {
        sent += 1;
        return new Promise<AgentDto>((resolve, reject) => {
          release = () => {
            super.patchAgent(id, patch).then(resolve, reject);
          };
        });
      }
    }
    const fake = new SlowFake({ agents: [agent('a1', 'sdk-agent', 'openai_sdk')] });
    const h = await openAgents(fake);
    const sw = switchOf(h, 'sdk-agent');
    sw.click();
    sw.click();
    await flush();
    expect(sent).toBe(1);
    // While the write runs the switch shows the requested state, and is inert.
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    release();
    await flush();
    expect(sent).toBe(1);
    expect(fake.countOf('patchAgent')).toBe(1);
    expect(sw.getAttribute('aria-disabled')).toBeNull();
    expect(sw.getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the switch and the recipes action inside the selected agent’s connection settings', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'sdk-agent', 'openai_sdk')] });
    const h = await openAgents(fake);
    const g = group(h, 'sdk-agent');
    expect(g.querySelector('section[aria-label="Connection"] [role="switch"]')).not.toBeNull();
    expect(
      g.querySelector('section[aria-label="Connection"] button[aria-label^="Client recipes"]'),
    ).not.toBeNull();
    expect(h.host.querySelector('.rs-agents-summary [role="switch"]')).toBeNull();
  });
});

describe('the client recipes panel', () => {
  it('shows the OpenAI SDK recipe first for an openai_sdk agent, open in place', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'sdk-agent', 'openai_sdk')] });
    const h = await openAgents(fake);
    expect(panelOf(h, 'sdk-agent')).toBeNull();

    const button = recipesButton(h, 'sdk-agent');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await press(button);

    const panel = panelOf(h, 'sdk-agent')!;
    expect(panel).not.toBeNull();
    // In place: inside this agent's block, not a modal or another page.
    expect(group(h, 'sdk-agent').contains(panel)).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-controls')).toBe(panel.id);
    const keys = sectionKeys(panel);
    expect(keys[0]).toBe('openai_sdk');
    expect(new Set(keys)).toEqual(
      new Set([
        'openai_sdk',
        'claude_code',
        'anthropic_sdk',
        'langchain',
        'vercel_ai_sdk',
        'contract',
      ]),
    );
    const first = panel.querySelector<HTMLDetailsElement>('[data-recipe]')!;
    expect(first.open).toBe(true);
    expect(first.querySelector('summary')?.textContent).toBe('OpenAI SDK');
    expect(first.textContent).toContain('max_retries=500');
    expect(first.textContent).toContain('stream=True');
    expect(panel.getAttribute('aria-label')).toContain('sdk-agent');

    // The same action closes it.
    await press(button);
    expect(panelOf(h, 'sdk-agent')).toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens a curl agent on the client contract, offers the recipes, and names Codex', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'curl-agent', 'curl')] });
    const h = await openAgents(fake);
    await press(recipesButton(h, 'curl-agent'));

    const panel = panelOf(h, 'curl-agent')!;
    const keys = sectionKeys(panel);
    expect(keys[0]).toBe('contract');
    // Never an empty panel: the published recipes are all there.
    expect(keys).toEqual(
      expect.arrayContaining([
        'claude_code',
        'openai_sdk',
        'anthropic_sdk',
        'langchain',
        'vercel_ai_sdk',
      ]),
    );
    const first = panel.querySelector<HTMLDetailsElement>('[data-recipe]')!;
    expect(first.open).toBe(true);
    expect(first.textContent).toMatch(/50 seconds/);
    expect(first.textContent).toContain('Retry-After');
    expect(first.textContent).toContain('x-should-retry: true');
    expect(first.textContent).toMatch(/keepalives/);
    expect(panel.textContent).toContain('Codex cannot use the bridge');
  });

  it('opens a harness it has no recipe for on the contract too, whatever the harness', async () => {
    const fake = new FakeApiClient({
      agents: [agent('a1', 'hermes-agent', 'hermes'), agent('a2', 'claw-agent', 'openclaw')],
    });
    const h = await openAgents(fake);
    for (const name of ['hermes-agent', 'claw-agent']) {
      await press(recipesButton(h, name));
      expect(sectionKeys(panelOf(h, name)!)[0], name).toBe('contract');
    }
  });

  it('puts each SDK agent’s own recipe first', async () => {
    const fake = new FakeApiClient({
      agents: [
        agent('a1', 'anth', 'anthropic_sdk'),
        agent('a2', 'vercel', 'vercel_ai_sdk'),
        agent('a3', 'chain', 'langchain'),
      ],
    });
    const h = await openAgents(fake);
    for (const [name, key] of [
      ['anth', 'anthropic_sdk'],
      ['vercel', 'vercel_ai_sdk'],
      ['chain', 'langchain'],
    ] as const) {
      await press(recipesButton(h, name));
      expect(sectionKeys(panelOf(h, name)!)[0], name).toBe(key);
    }
  });

  it('says Codex cannot use the bridge in every agent’s panel, and carries the Claude Code floor', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'sdk-agent', 'openai_sdk')] });
    const h = await openAgents(fake);
    await press(recipesButton(h, 'sdk-agent'));
    const panel = panelOf(h, 'sdk-agent')!;
    expect(panel.textContent).toContain('Codex cannot use the bridge');
    const claude = panel.querySelector<HTMLElement>('[data-recipe="claude_code"]')!;
    expect(claude.textContent).toContain('2.1.311');
    expect(claude.textContent).toContain('CLAUDE_CODE_RETRY_WATCHDOG=1');
    // The one setting that breaks Claude Code is named as something to leave alone.
    expect(claude.textContent).toContain('Don’t set API_TIMEOUT_MS=0');
    expect(claude.textContent).not.toMatch(/(^|[^’t] )API_TIMEOUT_MS=0[^.]/);
  });

  it('opens one agent’s recipes at a time', async () => {
    const fake = new FakeApiClient({
      agents: [agent('a1', 'alpha', 'openai_sdk'), agent('a2', 'bravo', 'curl')],
    });
    const h = await openAgents(fake);
    await press(recipesButton(h, 'alpha'));
    expect(panelOf(h, 'alpha')).not.toBeNull();
    await press(recipesButton(h, 'bravo'));
    expect(panelOf(h, 'bravo')).not.toBeNull();
    expect(h.host.querySelectorAll('[data-testid="bridge-recipes"]')).toHaveLength(1);
    expect(panelOf(h, 'alpha')).toBeNull();
    expect(recipesButton(h, 'alpha').getAttribute('aria-expanded')).toBe('false');
  });

  it('survives the switch being pressed with the panel open', async () => {
    const fake = new FakeApiClient({ agents: [agent('a1', 'sdk-agent', 'openai_sdk')] });
    const h = await openAgents(fake);
    await press(recipesButton(h, 'sdk-agent'));
    await press(switchOf(h, 'sdk-agent'));
    // The write re-renders no row: the panel is still open and the switch reads on.
    expect(panelOf(h, 'sdk-agent')).not.toBeNull();
    expect(switchOf(h, 'sdk-agent').getAttribute('aria-checked')).toBe('true');
  });
});
