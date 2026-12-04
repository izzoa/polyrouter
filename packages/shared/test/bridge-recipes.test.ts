import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BRIDGE_CLIENT_CONTRACT,
  BRIDGE_CODEX_NOTE,
  BRIDGE_CANCEL_LIMITED_HOSTS,
  BRIDGE_CANCEL_LIMITED_PROVIDERS,
  BRIDGE_CONTRACT_KEY,
  BRIDGE_RECIPES,
  BRIDGE_RECIPE_IDS,
  BRIDGE_TEXT_ONLY_HOSTS,
  BRIDGE_TEXT_ONLY_PROVIDERS,
  HARNESS_BRIDGE_RECIPE,
  bridgeRecipeKeyFor,
  bridgeRecipeSettings,
  bridgeSettingText,
  type BridgeSetting,
} from '../src/bridge-recipes';
import { HARNESS_TYPES } from '../src/harness';
import { deriveProviderFamily } from '../src/server/pricing/resolve';

describe('the bridge recipes — one source for the dashboard and the docs', () => {
  it('maps every harness type to a recipe or to the client contract, and nothing else', () => {
    for (const h of HARNESS_TYPES) {
      const key = HARNESS_BRIDGE_RECIPE[h];
      expect(key, `harness ${h}`).toBeDefined();
      const known =
        key === BRIDGE_CONTRACT_KEY || (BRIDGE_RECIPE_IDS as readonly string[]).includes(key);
      expect(known, `harness ${h} → ${key}`).toBe(true);
    }
    expect(Object.keys(HARNESS_BRIDGE_RECIPE).sort()).toEqual([...HARNESS_TYPES].sort());
  });

  it('opens an SDK harness on its own recipe and every other harness on the contract', () => {
    expect(bridgeRecipeKeyFor('openai_sdk')).toBe('openai_sdk');
    expect(bridgeRecipeKeyFor('anthropic_sdk')).toBe('anthropic_sdk');
    expect(bridgeRecipeKeyFor('vercel_ai_sdk')).toBe('vercel_ai_sdk');
    expect(bridgeRecipeKeyFor('langchain')).toBe('langchain');
    for (const h of ['curl', 'hermes', 'openclaw']) {
      expect(bridgeRecipeKeyFor(h), h).toBe(BRIDGE_CONTRACT_KEY);
    }
  });

  it('opens a claude_code agent on the Claude Code recipe, and moves no other harness', () => {
    expect(bridgeRecipeKeyFor('claude_code')).toBe('claude_code');
    // add-bridge-dashboard: every other harness's first recipe is what it was before the
    // `claude_code` harness joined, and every member of the list resolves to one.
    expect(Object.fromEntries(HARNESS_TYPES.map((h) => [h, bridgeRecipeKeyFor(h)]))).toStrictEqual({
      openai_sdk: 'openai_sdk',
      anthropic_sdk: 'anthropic_sdk',
      claude_code: 'claude_code',
      vercel_ai_sdk: 'vercel_ai_sdk',
      langchain: 'langchain',
      openclaw: BRIDGE_CONTRACT_KEY,
      hermes: BRIDGE_CONTRACT_KEY,
      curl: BRIDGE_CONTRACT_KEY,
    });
  });

  it('opens a harness it does not know on the contract, never on nothing', () => {
    expect(bridgeRecipeKeyFor('a_harness_from_a_newer_server')).toBe(BRIDGE_CONTRACT_KEY);
    expect(bridgeRecipeKeyFor('')).toBe(BRIDGE_CONTRACT_KEY);
  });

  it('has one recipe per client, keyed by its own id, with settings to apply', () => {
    expect(Object.keys(BRIDGE_RECIPES).sort()).toEqual([...BRIDGE_RECIPE_IDS].sort());
    for (const id of BRIDGE_RECIPE_IDS) {
      const recipe = BRIDGE_RECIPES[id];
      expect(recipe.id).toBe(id);
      expect(recipe.label.length).toBeGreaterThan(0);
      expect(recipe.summary.length).toBeGreaterThan(0);
      expect(bridgeRecipeSettings(recipe).length, id).toBeGreaterThan(0);
    }
  });

  it('never sets API_TIMEOUT_MS to 0, or sets it at all: Claude Code fails every request before 2.1.305 with it', () => {
    for (const id of BRIDGE_RECIPE_IDS) {
      for (const s of bridgeRecipeSettings(BRIDGE_RECIPES[id])) {
        expect(s.name, `${id} sets ${s.name}`).not.toBe('API_TIMEOUT_MS');
        expect(bridgeSettingText(s), id).not.toMatch(/API_TIMEOUT_MS\s*=\s*0/);
      }
    }
    // It is named as a thing to leave alone, with the reason.
    expect(BRIDGE_RECIPES.claude_code.avoid.join(' ')).toContain('API_TIMEOUT_MS=0');
  });

  it('pins the Claude Code recipe to a minimum version and says so', () => {
    expect(BRIDGE_RECIPES.claude_code.minVersion).toBe('2.1.311');
    expect(BRIDGE_RECIPES.claude_code.notes.join(' ')).toContain('2.1.311');
    // The other clients have no version floor to state.
    for (const id of BRIDGE_RECIPE_IDS.filter((i) => i !== 'claude_code')) {
      expect(BRIDGE_RECIPES[id].minVersion, id).toBeNull();
    }
  });

  // add-batch-admission-limits task 13.8 (design D17 "Recipe and docs", H-F5): the Claude Code
  // recipe names the opt-in cache header in one note, and no recipe sends it by default.
  describe('the cache-lifetime header (add-batch-admission-limits D17)', () => {
    const CACHE_HEADER = 'x-polyrouter-cache-ttl';
    const notes = BRIDGE_RECIPES.claude_code.notes;
    const note = notes.find((line) => line.includes(CACHE_HEADER));

    it('is named in one Claude Code note, after the version floor, with the variable it goes in', () => {
      expect(note).toBeDefined();
      expect(notes.filter((line) => line.includes(CACHE_HEADER))).toHaveLength(1);
      expect(note).toContain(`${CACHE_HEADER}: keep`);
      expect(note).toContain('ANTHROPIC_CUSTOM_HEADERS');
      // It names the two five-minute settings it is for, and the tier setting it overrides.
      expect(note).toContain('FORCE_PROMPT_CACHING_5M');
      expect(note).toContain('CLAUDE_CODE_PROMPT_CACHE_TTL=5m');
      expect(note).toContain('1h');
      // After the version-floor note, which stays first and unchanged.
      expect(notes[0]).toContain('2.1.311');
      expect(notes.indexOf(note as string)).toBe(1);
      // No other recipe mentions it.
      for (const id of BRIDGE_RECIPE_IDS.filter((i) => i !== 'claude_code')) {
        expect(JSON.stringify(BRIDGE_RECIPES[id]), id).not.toContain(CACHE_HEADER);
      }
    });

    it('spells the header exactly as the server reads it', () => {
      const source = readFileSync(
        fileURLToPath(new URL('../../control-plane/src/bridge/client-signals.ts', import.meta.url)),
        'utf8',
      );
      // `@polyrouter/shared` cannot import the control plane, so the constant is read as text.
      const exported = /export const BRIDGE_CACHE_TTL_HEADER = '([^']+)'/.exec(source)?.[1];
      expect(exported).toBe(CACHE_HEADER);
      expect(note).toContain(`${exported}: keep`);
    });

    it('is sent by no recipe setting: no header-kind setting carries its name', () => {
      for (const id of BRIDGE_RECIPE_IDS) {
        for (const s of bridgeRecipeSettings(BRIDGE_RECIPES[id])) {
          if (s.kind === 'header') expect(s.name.toLowerCase(), id).not.toBe(CACHE_HEADER);
          expect(bridgeSettingText(s).toLowerCase(), `${id}: ${s.name}`).not.toContain(
            CACHE_HEADER,
          );
        }
      }
    });

    it('leaves the default recipe’s ANTHROPIC_CUSTOM_HEADERS as the hold header alone', () => {
      const custom = bridgeRecipeSettings(BRIDGE_RECIPES.claude_code).filter(
        (s) => s.name === 'ANTHROPIC_CUSTOM_HEADERS',
      );
      expect(custom).toHaveLength(1);
      // The value is one shell-quoted line: the hold header, and nothing else.
      expect(custom[0]!.value).toBe("'x-polyrouter-bridge-hold: 50'");
      expect(custom[0]!.value.slice(1, -1)).toBe('x-polyrouter-bridge-hold: 50');
      expect(bridgeSettingText(custom[0]!)).toBe(
        "ANTHROPIC_CUSTOM_HEADERS='x-polyrouter-bridge-hold: 50'",
      );
    });
  });

  it('declares a hold below the 60 second reap floor wherever a recipe sends the hold header', () => {
    const headers: BridgeSetting[] = BRIDGE_RECIPE_IDS.flatMap((id) =>
      bridgeRecipeSettings(BRIDGE_RECIPES[id]).filter((s) => s.kind === 'header'),
    );
    expect(headers.length).toBeGreaterThan(0);
    for (const h of headers) {
      expect(h.name).toBe('x-polyrouter-bridge-hold');
      expect(Number(h.value)).toBeLessThan(60);
      expect(Number(h.value)).toBeGreaterThan(0);
    }
  });

  it('writes each setting the way a person types it', () => {
    expect(bridgeSettingText({ kind: 'env', name: 'A', value: '1', note: '' })).toBe('A=1');
    expect(bridgeSettingText({ kind: 'option', name: 'max_retries', value: '500', note: '' })).toBe(
      'max_retries=500',
    );
    expect(
      bridgeSettingText({
        kind: 'header',
        name: 'x-polyrouter-bridge-hold',
        value: '50',
        note: '',
      }),
    ).toBe('x-polyrouter-bridge-hold: 50');
    expect(bridgeRecipeSettings(BRIDGE_RECIPES.claude_code).map(bridgeSettingText)).toContain(
      "ANTHROPIC_CUSTOM_HEADERS='x-polyrouter-bridge-hold: 50'",
    );
  });

  it('states the client contract both ways and that Codex cannot use the bridge', () => {
    const text = BRIDGE_CLIENT_CONTRACT.paths.map((p) => p.text).join(' ');
    expect(BRIDGE_CLIENT_CONTRACT.paths.map((p) => p.id)).toEqual(['short_hold', 'held_stream']);
    expect(text).toContain('50 seconds');
    expect(text).toContain('Retry-After');
    expect(text).toContain('x-should-retry: true');
    expect(text).toContain('keepalives');
    expect(BRIDGE_CODEX_NOTE).toMatch(/^Codex cannot use the bridge/);
  });

  it('records, for a text-only batch provider, what a request with an image gets and the tool-call status', () => {
    const openrouter = BRIDGE_TEXT_ONLY_PROVIDERS.openrouter;
    expect(openrouter.label).toBe('OpenRouter');
    expect(openrouter.imageText).toContain('text only');
    expect(openrouter.imageText).toContain('image');
    // The probe (task 17.2, P5) has not run: the status says so rather than claiming it works.
    expect(openrouter.toolCalls).toBe('unverified');
    expect(openrouter.toolCallsText).toContain('aren’t verified');
  });

  it('records, for a cancel-limited batch provider, what a refused deadline cancel means', () => {
    const openrouter = BRIDGE_CANCEL_LIMITED_PROVIDERS.openrouter;
    expect(openrouter.label).toBe('OpenRouter');
    expect(openrouter.cancelText).toContain('turn batch cancellation off');
    expect(openrouter.cancelText).toContain('charged for what it completes');
    expect(openrouter.cancelText).toContain('only if it then fails');
  });

  it('keys every cancel-limited host to the server’s own provider family', () => {
    for (const [host, key] of Object.entries(BRIDGE_CANCEL_LIMITED_HOSTS)) {
      expect(deriveProviderFamily(`https://${host}/api/v1`), host).toBe(key);
      expect(BRIDGE_CANCEL_LIMITED_PROVIDERS[key], host).toBeDefined();
    }
  });

  it('keys every text-only host to the server’s own provider family', () => {
    for (const [host, key] of Object.entries(BRIDGE_TEXT_ONLY_HOSTS)) {
      expect(deriveProviderFamily(`https://${host}/api/v1`), host).toBe(key);
      expect(BRIDGE_TEXT_ONLY_PROVIDERS[key], host).toBeDefined();
    }
  });
});

/** The operator docs mirror the recipes (add-batch-bridge, task 15.1): `bridge-recipes.ts` is the
 * ONE source, the Agents page renders it and `docs/batch-bridge.md` repeats it, so a setting
 * edited in one place and not the other fails here instead of reaching an operator. */
describe('docs/batch-bridge.md mirrors the bridge recipes', () => {
  const docs = readFileSync(
    fileURLToPath(new URL('../../../docs/batch-bridge.md', import.meta.url)),
    'utf8',
  );

  it('contains every setting of every recipe verbatim', () => {
    for (const id of BRIDGE_RECIPE_IDS) {
      const recipe = BRIDGE_RECIPES[id];
      for (const setting of bridgeRecipeSettings(recipe)) {
        const text = bridgeSettingText(setting);
        expect(docs, `${id}: ${text}`).toContain(text);
      }
    }
  });

  it('names each client by its label', () => {
    for (const id of BRIDGE_RECIPE_IDS) {
      expect(docs, id).toContain(`### ${BRIDGE_RECIPES[id].label}`);
    }
  });

  it('states the Claude Code version floor, what to leave alone, and that Codex is unsupported', () => {
    expect(docs).toContain(BRIDGE_RECIPES.claude_code.minVersion);
    expect(docs).toContain('API_TIMEOUT_MS=0');
    expect(docs).toContain(BRIDGE_CODEX_NOTE.split('.')[0] ?? BRIDGE_CODEX_NOTE);
  });
});
