/**
 * The connect-agent flow offers the harness's bridge recipe (add-bridge-dashboard tasks 11.1 and
 * 11.2; design D14, D15; dashboard-core "The connect-agent flow offers the harness's bridge
 * recipe").
 *
 * A new agent's key is shown once, in the key-reveal modal and in onboarding step 1. Under its
 * connection snippet a collapsed disclosure holds the ONE bridge recipe for the agent's own
 * harness. It only informs: it never turns the agent's bridge-ready switch on (that is the
 * owner's attestation that the client is set up, and a client that has just been given a key is
 * not), and its link opens the Agents page in a new tab so following it never dismisses the key.
 *
 * Request bodies are read through `callLog`: the fake's `calls` records names only, so a body
 * assertion through it would pass on any argument. The modal's 44px target below `narrow` and the
 * sheet's scroll are geometry, which happy-dom does not lay out (`browser/responsive.spec.ts`).
 */
import {
  BRIDGE_CLIENT_CONTRACT,
  BRIDGE_CONTRACT_KEY,
  BRIDGE_RECIPES,
  HARNESS_LABELS,
  HARNESS_TYPES,
  type HarnessType,
} from '@polyrouter/shared';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { FakeApiClient } from './test/fakeClient';
import { labelText } from './test/labelText';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

interface H {
  host: HTMLElement;
  store: AppStore;
  fake: FakeApiClient;
}

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(page: 'agents' | 'setup'): Promise<H> {
  const fake = new FakeApiClient({});
  const store = createAppStore(fake);
  const host = document.createElement('div');
  document.body.appendChild(host);
  dispose = render(
    () => (
      <AppProvider store={store}>
        <App live={false} />
      </AppProvider>
    ),
    host,
  );
  await flush();
  store.go(page);
  await flush();
  return { host, store, fake };
}

const press = async (el: Element | null | undefined): Promise<void> => {
  if (!el) throw new Error('nothing to press');
  (el as HTMLElement).click();
  await flush();
};

const typeInto = (el: HTMLInputElement, value: string): void => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

const choose = (el: HTMLSelectElement, value: string): void => {
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
};

const button = (scope: ParentNode, label: string): HTMLButtonElement | undefined =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) => labelText(b) === label);

const modal = (h: H): HTMLElement => h.host.querySelector<HTMLElement>('.modal-card')!;
const disclosure = (scope: ParentNode): HTMLDetailsElement | null =>
  scope.querySelector<HTMLDetailsElement>('[data-testid="bridge-connect"]');

/** Opens the New-agent modal, creates an agent of `harness` and leaves the key reveal open. */
async function createInModal(h: H, name: string, harness: string): Promise<HTMLElement> {
  h.store.openModal('newAgent');
  await flush();
  typeInto(h.host.querySelector<HTMLInputElement>('#f-na-name')!, name);
  choose(h.host.querySelector<HTMLSelectElement>('#f-na-harness')!, harness);
  await press(button(modal(h), 'Create & mint key'));
  const card = modal(h);
  expect(
    card.querySelector('[data-testid="connect-snippet"]'),
    'the key reveal opened',
  ).not.toBeNull();
  return card;
}

/** Stub the clipboard and return what was written to it. */
function stubClipboard(): { written: string[] } {
  const written: string[] = [];
  vi.stubGlobal('navigator', {
    clipboard: {
      writeText: (t: string): Promise<void> => {
        written.push(t);
        return Promise.resolve();
      },
    },
  });
  return { written };
}

describe('the key-reveal modal offers the agent’s own recipe (task 11.1)', () => {
  it('The disclosure opens on the agent’s own recipe: one recipe, never the list', async () => {
    const h = await mount('agents');
    const expected: readonly (readonly [string, string, string])[] = [
      ['claude_code', 'claude_code', BRIDGE_RECIPES.claude_code.summary],
      ['openai_sdk', 'openai_sdk', BRIDGE_RECIPES.openai_sdk.summary],
      // A harness no recipe covers opens on the client contract, never on nothing.
      ['openclaw', BRIDGE_CONTRACT_KEY, BRIDGE_CLIENT_CONTRACT.intro],
    ];
    for (const [harness, key, words] of expected) {
      const card = await createInModal(h, `agent-${harness}`, harness);
      const d = disclosure(card)!;
      expect(d.open, `${harness}: collapsed`).toBe(false);
      d.open = true;
      d.dispatchEvent(new Event('toggle'));
      await flush();
      const recipes = d.querySelectorAll('[data-recipe]');
      expect(recipes, `${harness}: one recipe and no list`).toHaveLength(1);
      expect((recipes[0] as HTMLElement).dataset['recipe']).toBe(key);
      expect(d.textContent, harness).toContain(words);
      // No nested disclosure, no other harness's recipe, and not the Agents page's panel.
      expect(d.querySelector('details'), `${harness}: a list of sections`).toBeNull();
      expect(card.querySelector('[data-testid="bridge-recipes"]')).toBeNull();
      for (const other of Object.keys(BRIDGE_RECIPES).filter((k) => k !== key)) {
        expect(d.textContent, `${harness}: ${other}'s recipe`).not.toContain(
          BRIDGE_RECIPES[other as keyof typeof BRIDGE_RECIPES].summary,
        );
      }
      // The Codex note belongs to the panel on the Agents page, not to this single recipe.
      expect(d.textContent).not.toMatch(/Codex/);
      await press(button(card, 'Done'));
    }
  });

  it('It is collapsed, and the key stays the focal point', async () => {
    const h = await mount('agents');
    const card = await createInModal(h, 'a-claude', 'claude_code');
    // The key and its warning are the first content, the snippet follows, and the disclosure
    // is collapsed beneath it.
    const key = card.querySelector<HTMLElement>('.mono.t-label')!;
    expect(key.textContent).toMatch(/^poly_/);
    const order = [...card.children].map(
      (c) => (c as HTMLElement).dataset['testid'] ?? c.className ?? c.tagName,
    );
    const warning = [...card.children].find((c) => c.textContent?.startsWith('Shown once'))!;
    const snippet = card.querySelector('[data-testid="connect-snippet"]')!;
    const d = disclosure(card)!;
    const position = (el: Element): number => [...card.children].indexOf(el);
    expect(position(key.parentElement!), order.join(',')).toBeLessThan(position(warning));
    expect(position(warning)).toBeLessThan(position(snippet));
    expect(position(snippet)).toBeLessThan(position(d));
    expect(d.open).toBe(false);
    // The modal's one primary action is unchanged: Done.
    const primary = [...card.querySelectorAll<HTMLElement>('.btn-primary')];
    expect(primary.map((b) => labelText(b))).toEqual(['Done']);
    // The summary is a native disclosure control and says what it offers.
    expect(d.querySelector('summary')!.textContent).toBe('Use this agent with the batch bridge');
  });

  it('Offering the recipe never turns the bridge on, and its link leaves the key on screen', async () => {
    const h = await mount('agents');
    const card = await createInModal(h, 'a-claude', 'claude_code');
    const writesBefore = h.fake.callLog.filter((c) => c.method === 'patchAgent');
    expect(writesBefore).toEqual([]);

    const d = disclosure(card)!;
    d.open = true;
    d.dispatchEvent(new Event('toggle'));
    await flush();
    const link = card.querySelector<HTMLAnchorElement>('[data-testid="bridge-connect-link"]')!;
    // Opens the Agents page in a NEW tab, so the shown-once key is never left behind.
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener');
    expect(link.getAttribute('href')).toBe('#/agents');
    expect(link.textContent).toContain('(opens in a new tab)');
    // Following it (the browser's own navigation is not under test) dismisses nothing.
    link.addEventListener('click', (e) => e.preventDefault());
    await press(link);
    expect(h.store.state.modal).toBe('keyReveal');
    expect(h.store.state.kr.key).toMatch(/^poly_/);
    expect(card.querySelector('.mono.t-label')!.textContent).toBe(h.store.state.kr.key);

    // Dismissing it writes nothing either, and the new agent is still not bridge-ready.
    await press(button(card, 'Done'));
    expect(h.store.state.modal).toBeNull();
    expect(h.fake.callLog.filter((c) => c.method === 'patchAgent')).toEqual([]);
    const created = h.store.state.agents.find((a) => a.name === 'a-claude')!;
    expect(created.bridgeReady).toBe(false);
    expect(h.fake.agents.find((a) => a.name === 'a-claude')!.bridgeReady).toBe(false);
  });

  it('A Claude Code agent is told where its snippet goes, and copies only the snippet', async () => {
    const clip = stubClipboard();
    const h = await mount('agents');

    const claude = await createInModal(h, 'a-claude', 'claude_code');
    const caption = claude.querySelector<HTMLElement>('[data-testid="connect-caption"]')!;
    // Directly under the snippet, before the disclosure.
    const snippet = claude.querySelector('[data-testid="connect-snippet"]')!;
    expect(snippet.nextElementSibling).toBe(caption);
    expect(caption.nextElementSibling).toBe(disclosure(claude));
    const text = (caption.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('~/.claude/settings.json');
    expect(text).toMatch(/merged into any env block already there/);
    expect(text).toMatch(/Never put the key in a project’s own \.claude\/settings\.json/);
    // The caption is one line of the modal, not part of the snippet.
    expect(snippet.textContent).not.toContain('settings.json');

    // The copy control copies the snippet and nothing else; that text is JSON on its own.
    await press(claude.querySelector('[data-testid="connect-snippet-copy"]'));
    expect(clip.written).toHaveLength(1);
    expect(clip.written[0]).toBe(h.store.state.kr.snippet);
    expect(clip.written[0]).toBe(snippet.textContent);
    const parsed = JSON.parse(clip.written[0]!) as { env: Record<string, string> };
    expect(Object.keys(parsed.env).sort()).toEqual(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']);
    expect(parsed.env['ANTHROPIC_AUTH_TOKEN']).toBe(h.store.state.kr.key);
    // Neither the caption nor the warning rides along with it.
    expect(clip.written[0]).not.toContain('settings.json');
    expect(clip.written[0]).not.toContain('Shown once');
    await press(button(claude, 'Done'));

    // Another harness has no caption, and its snippet is copied the same way.
    const sdk = await createInModal(h, 'a-sdk', 'openai_sdk');
    expect(sdk.querySelector('[data-testid="connect-caption"]')).toBeNull();
    expect(sdk.textContent).not.toContain('~/.claude/settings.json');
    await press(sdk.querySelector('[data-testid="connect-snippet-copy"]'));
    expect(clip.written.at(-1)).toBe(h.store.state.kr.snippet);
  });

  it('Claude Code is offered and the default is unchanged', async () => {
    const h = await mount('agents');
    h.store.openModal('newAgent');
    await flush();
    const select = h.host.querySelector<HTMLSelectElement>('#f-na-harness')!;
    const options = [...select.options].map((o) => [o.value, o.textContent] as const);
    // Every harness the shared list names, in its order, Claude Code among them.
    expect(options).toEqual(HARNESS_TYPES.map((v: HarnessType) => [v, HARNESS_LABELS[v]]));
    expect(options).toContainEqual(['claude_code', 'Claude Code']);
    // The default stays the OpenAI SDK.
    expect(select.value).toBe('openai_sdk');
    expect(h.store.state.na.harness).toBe('openai_sdk');
  });

  it('The disclosure is transient like the key: gone with it, and nothing is stored', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const h = await mount('agents');
    const card = await createInModal(h, 'a-claude', 'claude_code');
    const d = disclosure(card)!;
    d.open = true;
    d.dispatchEvent(new Event('toggle'));
    await flush();
    expect(h.host.textContent).toContain(BRIDGE_RECIPES.claude_code.summary);

    // Dismissed: the key, the snippet, the disclosure and the recipe it showed are gone.
    await press(button(card, 'Done'));
    expect(h.store.state.kr).toEqual({ title: '', key: '', snippet: '', harness: 'openai_sdk' });
    expect(disclosure(h.host)).toBeNull();
    expect(h.host.querySelector('[data-testid="bridge-recipe-single"]')).toBeNull();
    expect(h.host.textContent).not.toContain(BRIDGE_RECIPES.claude_code.summary);

    // A new key reveal opens collapsed again: no open state was kept.
    const again = await createInModal(h, 'a-second', 'claude_code');
    expect(disclosure(again)!.open).toBe(false);
    await press(button(again, 'Done'));

    // Signing out leaves none of it behind, and nothing was ever written to browser storage.
    await h.store.signOut();
    await flush();
    expect(disclosure(h.host)).toBeNull();
    expect(h.store.state.kr.key).toBe('');
    expect(setItem).not.toHaveBeenCalled();
  });
});

describe('onboarding step 1 offers the same disclosure (task 11.2)', () => {
  async function mintInSetup(h: H, name: string, harness: string): Promise<HTMLElement> {
    typeInto(h.host.querySelector<HTMLInputElement>('#f-ob-name')!, name);
    choose(h.host.querySelector<HTMLSelectElement>('#f-ob-harness')!, harness);
    await press(button(h.host, 'Create agent & mint key'));
    const panel = h.host.querySelector<HTMLElement>(
      '[data-testid="connect-snippet"]',
    )!.parentElement!;
    expect(panel, 'the key was minted').not.toBeNull();
    return panel;
  }

  it('shows the recipe of the harness chosen, collapsed, with its caption and new-tab link', async () => {
    for (const [harness, key, words] of [
      ['claude_code', 'claude_code', BRIDGE_RECIPES.claude_code.summary],
      ['openai_sdk', 'openai_sdk', BRIDGE_RECIPES.openai_sdk.summary],
      ['openclaw', BRIDGE_CONTRACT_KEY, BRIDGE_CLIENT_CONTRACT.intro],
    ] as const) {
      dispose?.();
      document.body.innerHTML = '';
      const h = await mount('setup');
      const panel = await mintInSetup(h, 'my-agent', harness);
      const d = disclosure(panel)!;
      expect(d.open, `${harness}: collapsed`).toBe(false);
      expect(d.querySelectorAll('[data-recipe]')).toHaveLength(1);
      expect(d.querySelector<HTMLElement>('[data-recipe]')!.dataset['recipe']).toBe(key);
      expect(d.textContent, harness).toContain(words);
      // The caption is for a Claude Code agent only.
      expect(panel.querySelector('[data-testid="connect-caption"]') !== null).toBe(
        harness === 'claude_code',
      );
      // The key and its warning come first, then the snippet, then the disclosure.
      const keyBox = panel.querySelector<HTMLElement>('.mono.t-label')!;
      expect(keyBox.textContent).toMatch(/^poly_/);
      const kids = [...panel.children];
      const snippet = panel.querySelector('[data-testid="connect-snippet"]')!;
      expect(kids.indexOf(keyBox.parentElement!)).toBeLessThan(kids.indexOf(snippet));
      expect(kids.indexOf(snippet)).toBeLessThan(kids.indexOf(d));
      const link = d.querySelector<HTMLAnchorElement>('[data-testid="bridge-connect-link"]')!;
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener');
      expect(link.getAttribute('href')).toBe('#/agents');
      // The step's one primary action is still the next step.
      expect(
        [...h.host.querySelectorAll<HTMLElement>('.btn-primary')].map((b) => labelText(b)),
      ).toEqual(['Next: connect a provider']);
    }
  });

  it('keeps the recipe of the harness the agent was minted with when the select changes after', async () => {
    const h = await mount('setup');
    const panel = await mintInSetup(h, 'my-agent', 'claude_code');
    choose(h.host.querySelector<HTMLSelectElement>('#f-ob-harness')!, 'openai_sdk');
    await flush();
    // The snippet is the Claude Code one, so the recipe beneath it must be too.
    expect(disclosure(panel)!.querySelector<HTMLElement>('[data-recipe]')!.dataset['recipe']).toBe(
      'claude_code',
    );
    expect(panel.querySelector('[data-testid="connect-caption"]')).not.toBeNull();
  });

  it('never turns the bridge on, and writes nothing to the agent or to storage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const h = await mount('setup');
    const panel = await mintInSetup(h, 'my-agent', 'claude_code');
    const d = disclosure(panel)!;
    d.open = true;
    d.dispatchEvent(new Event('toggle'));
    const link = d.querySelector<HTMLAnchorElement>('[data-testid="bridge-connect-link"]')!;
    link.addEventListener('click', (e) => e.preventDefault());
    await press(link);
    expect(h.fake.callLog.filter((c) => c.method === 'patchAgent')).toEqual([]);
    expect(h.fake.agents.find((a) => a.name === 'my-agent')!.bridgeReady).toBe(false);
    // Still on step 1, with the key still on screen.
    expect(h.store.state.ob.step).toBe(1);
    expect(h.host.textContent).toContain(h.store.state.ob.key);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('copies only the snippet, which is JSON for a Claude Code agent', async () => {
    const clip = stubClipboard();
    const h = await mount('setup');
    const panel = await mintInSetup(h, 'my-agent', 'claude_code');
    await press(panel.querySelector('[data-testid="connect-snippet-copy"]'));
    expect(clip.written).toEqual([h.store.state.ob.snippet]);
    const parsed: unknown = JSON.parse(clip.written[0]!);
    expect(parsed).toMatchObject({ env: { ANTHROPIC_AUTH_TOKEN: h.store.state.ob.key } });
  });
});
