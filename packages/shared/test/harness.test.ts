import { describe, expect, it } from 'vitest';
import {
  CLAUDE_CODE_PROJECT_SETTINGS_FILE,
  CLAUDE_CODE_SETTINGS_FILE,
  HARNESS_LABELS,
  HARNESS_TYPES,
  connectionSnippet,
  isHarnessType,
  type HarnessType,
} from '../src/harness';

const BASE = 'https://router.example.com/v1';
const KEY = 'poly_testkey';

describe('harness registry', () => {
  it('every type has a label and there are no stray labels', () => {
    for (const t of HARNESS_TYPES) {
      expect(HARNESS_LABELS[t], `label for ${t}`).toBeTruthy();
    }
    expect(Object.keys(HARNESS_LABELS).sort()).toEqual([...HARNESS_TYPES].sort());
  });

  it('isHarnessType recognizes members and rejects non-members', () => {
    expect(isHarnessType('hermes')).toBe(true);
    expect(isHarnessType('openclaw')).toBe(true);
    expect(isHarnessType('nope')).toBe(false);
  });
});

describe('connectionSnippet golden output', () => {
  it('hermes → ~/.hermes/config.yaml model block, OpenAI-compatible /v1, default auto', () => {
    expect(connectionSnippet('hermes', BASE, KEY)).toBe(
      [
        '# ~/.hermes/config.yaml',
        'model:',
        '  default: auto',
        '  provider: custom',
        `  base_url: "${BASE}"`,
        `  api_key: "${KEY}"`,
      ].join('\n'),
    );
  });

  it('hermes → an unusual base_url stays a valid escaped YAML scalar', () => {
    // BETTER_AUTH_URL is only URL-validated; a quote/backslash must not break the YAML.
    const nasty = 'https://ex.com/v1"evil\\x';
    const snippet = connectionSnippet('hermes', nasty, KEY);
    // JSON.stringify is a valid YAML double-quoted scalar (same escapes).
    expect(snippet).toContain(`  base_url: ${JSON.stringify(nasty)}`);
    expect(snippet).not.toContain(`base_url: "${nasty}"`); // raw, unescaped — must NOT appear
  });

  it('openclaw → ~/.openclaw/openclaw.json JSON5 models.providers entry, OpenAI-compatible /v1', () => {
    // OpenClaw reads exactly one config: JSON5 at ~/.openclaw/openclaw.json (its
    // src/config/paths.ts, CONFIG_FILENAME = "openclaw.json"). The previous snippet emitted
    // a TOML file with an [llm] table that OpenClaw has never read — invented, tested
    // against itself, and shipped. This assertion pins the REAL contract: a
    // models.providers entry plus an agents.defaults.model primary in provider/model form.
    const out = connectionSnippet('openclaw', BASE, KEY);
    expect(out).toContain('// ~/.openclaw/openclaw.json');
    expect(out).not.toContain('config.toml');
    expect(out).not.toContain('[llm]');
    expect(out).toContain(`baseUrl: ${JSON.stringify(BASE)}`);
    expect(out).toContain(`apiKey: ${JSON.stringify(KEY)}`);
    expect(out).toContain('api: "openai-completions"');
    expect(out).toContain('models: [{ id: "auto" }]');
    expect(out).toContain('model: { primary: "polyrouter/auto" }');
  });

  it('openclaw snippet JSON-escapes hostile values, like the hermes one', () => {
    const nasty = 'https://ex.com/v1"evil\\x';
    const out = connectionSnippet('openclaw', nasty, KEY);
    expect(out).toContain(`baseUrl: ${JSON.stringify(nasty)}`);
    expect(out).not.toContain(`baseUrl: "${nasty}"`); // raw, unescaped — must NOT appear
  });

  it('anthropic_sdk → Anthropic SDK with /v1 stripped from base_url', () => {
    const out = connectionSnippet('anthropic_sdk', BASE, KEY);
    expect(out).toContain('import anthropic');
    expect(out).toContain('base_url="https://router.example.com"'); // /v1 removed
    expect(out).not.toContain('/v1"');
  });

  it('curl → shell command against the OpenAI /v1 chat endpoint', () => {
    const out = connectionSnippet('curl', BASE, KEY);
    expect(out).toContain(`curl ${BASE}/chat/completions`);
    expect(out).toContain(`Authorization: Bearer ${KEY}`);
  });

  it('openai_sdk / vercel_ai_sdk / langchain → OpenAI SDK with the /v1 base URL', () => {
    for (const t of ['openai_sdk', 'vercel_ai_sdk', 'langchain'] as HarnessType[]) {
      const out = connectionSnippet(t, BASE, KEY);
      expect(out, t).toContain('from openai import OpenAI');
      expect(out, t).toContain(`base_url="${BASE}"`);
    }
  });
});

/** Every other harness's snippet for (BASE, KEY), captured before the `claude_code` case was
 * added (add-bridge-dashboard): adding a harness changes nothing an existing agent was told. */
const UNCHANGED_SNIPPETS: Record<Exclude<HarnessType, 'claude_code'>, string> = {
  openai_sdk:
    'from openai import OpenAI\n\nclient = OpenAI(\n    base_url="https://router.example.com/v1",\n    api_key="poly_testkey")\n# model="auto" lets the router decide',
  anthropic_sdk:
    'import anthropic\n\nclient = anthropic.Anthropic(\n    base_url="https://router.example.com",\n    api_key="poly_testkey")\n# model="auto" lets the router decide',
  vercel_ai_sdk:
    'from openai import OpenAI\n\nclient = OpenAI(\n    base_url="https://router.example.com/v1",\n    api_key="poly_testkey")\n# model="auto" lets the router decide',
  langchain:
    'from openai import OpenAI\n\nclient = OpenAI(\n    base_url="https://router.example.com/v1",\n    api_key="poly_testkey")\n# model="auto" lets the router decide',
  openclaw:
    '// ~/.openclaw/openclaw.json  (JSON5)\n{\n  models: {\n    providers: {\n      polyrouter: {\n        baseUrl: "https://router.example.com/v1",\n        apiKey: "poly_testkey",\n        api: "openai-completions",\n        models: [{ id: "auto" }],\n      },\n    },\n  },\n  agents: { defaults: { model: { primary: "polyrouter/auto" } } },\n}',
  hermes:
    '# ~/.hermes/config.yaml\nmodel:\n  default: auto\n  provider: custom\n  base_url: "https://router.example.com/v1"\n  api_key: "poly_testkey"',
  curl: 'curl https://router.example.com/v1/chat/completions \\\n  -H "Authorization: Bearer poly_testkey" \\\n  -d \'{"model":"auto","messages":[...]}\'',
};

describe('the claude_code harness (add-bridge-dashboard)', () => {
  interface Block {
    env: { ANTHROPIC_BASE_URL: string; ANTHROPIC_AUTH_TOKEN: string };
  }
  const parse = (base: string, key: string): Block =>
    JSON.parse(connectionSnippet('claude_code', base, key)) as Block;

  it('is a harness type, listed after the Anthropic SDK, with the select default unchanged', () => {
    expect(isHarnessType('claude_code')).toBe(true);
    expect(HARNESS_LABELS.claude_code).toBe('Claude Code');
    expect(HARNESS_TYPES.indexOf('claude_code')).toBe(HARNESS_TYPES.indexOf('anthropic_sdk') + 1);
    expect(HARNESS_TYPES[0]).toBe('openai_sdk');
  });

  it('is a JSON env block with the origin and the token, and nothing else', () => {
    expect(parse('https://router.example/v1', KEY)).toStrictEqual({
      env: {
        ANTHROPIC_BASE_URL: 'https://router.example',
        ANTHROPIC_AUTH_TOKEN: KEY,
      },
    });
  });

  it('removes only a trailing /v1 from the origin', () => {
    expect(parse('https://example.com/v1/gateway/v1', KEY).env.ANTHROPIC_BASE_URL).toBe(
      'https://example.com/v1/gateway',
    );
    expect(parse('http://localhost:3000/v1', KEY).env.ANTHROPIC_BASE_URL).toBe(
      'http://localhost:3000',
    );
  });

  it('reads unusual values back exactly, so they cannot corrupt the block', () => {
    const base = 'https://ex.com/a"b\\c\u00e9\u2713';
    const key = 'poly_"quote"\\back\u00fc';
    const block = parse(`${base}/v1`, key);
    expect(block.env.ANTHROPIC_BASE_URL).toBe(base);
    expect(block.env.ANTHROPIC_AUTH_TOKEN).toBe(key);
  });

  it('names no model and no API key variable, and holds no comment line', () => {
    const out = connectionSnippet('claude_code', BASE, KEY);
    expect(out).not.toContain('ANTHROPIC_MODEL');
    expect(out).not.toContain('ANTHROPIC_API_KEY');
    for (const line of out.split('\n')) expect(line).not.toMatch(/^\s*(\/\/|#)/);
    // The only `//` a block can hold is the one inside the origin's scheme.
    expect(connectionSnippet('claude_code', 'router.example/v1', KEY)).not.toContain('//');
  });

  it('names the file it is saved in, and the one its key must never go in', () => {
    // The connect-agent flow's caption reads these two; the user's global file holds the key, a
    // project's own committed file never does.
    expect(CLAUDE_CODE_SETTINGS_FILE).toBe('~/.claude/settings.json');
    expect(CLAUDE_CODE_PROJECT_SETTINGS_FILE).toBe('.claude/settings.json');
    expect(CLAUDE_CODE_SETTINGS_FILE.endsWith(CLAUDE_CODE_PROJECT_SETTINGS_FILE)).toBe(true);
  });

  it('leaves the other seven snippets byte-identical', () => {
    const others = HARNESS_TYPES.filter((t) => t !== 'claude_code');
    expect(others).toHaveLength(7);
    expect(Object.keys(UNCHANGED_SNIPPETS).sort()).toEqual([...others].sort());
    for (const t of others) {
      expect(connectionSnippet(t, BASE, KEY), t).toBe(UNCHANGED_SNIPPETS[t]);
    }
  });
});
