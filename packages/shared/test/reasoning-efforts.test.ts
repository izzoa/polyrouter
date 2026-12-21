import { describe, expect, it } from 'vitest';
import {
  BUNDLED_REASONING_EFFORTS,
  REASONING_EFFORT_SCALE,
  isReasoningEffortLevel,
  reasoningEffortKey,
  resolveReasoningEfforts,
} from '../src/reasoning-efforts';

describe('resolveReasoningEfforts', () => {
  const bundledKey = 'chatgpt:gpt-6-luna';

  it('has a bundled entry for the fixture key', () => {
    expect(BUNDLED_REASONING_EFFORTS[bundledKey]).toBeDefined();
  });

  it('the owner setting wins over the bundled table', () => {
    expect(resolveReasoningEfforts(bundledKey, ['low', 'high'])).toEqual({
      levels: ['low', 'high'],
      source: 'owner',
    });
  });

  it('an empty owner list is "takes no effort", not unknown', () => {
    expect(resolveReasoningEfforts(bundledKey, [])).toEqual({ levels: [], source: 'owner' });
  });

  it('null and undefined fall through to the bundled table by exact key', () => {
    for (const owner of [null, undefined]) {
      const r = resolveReasoningEfforts(bundledKey, owner);
      expect(r?.source).toBe('bundled');
      expect(r?.levels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    }
  });

  it('is unknown (null, never an empty set) for an unlisted key or no key', () => {
    expect(resolveReasoningEfforts('chatgpt:gpt-6-luna-mini', null)).toBeNull();
    expect(resolveReasoningEfforts('anthropic:nothing', undefined)).toBeNull();
    expect(resolveReasoningEfforts(null, null)).toBeNull();
  });

  it('applies by exact key only: no family or prefix fallback, no inherited keys', () => {
    expect(resolveReasoningEfforts('chatgpt:gpt-6', null)).toBeNull();
    expect(resolveReasoningEfforts('chatgpt:GPT-6-LUNA', null)).toBeNull();
    expect(resolveReasoningEfforts('constructor', null)).toBeNull();
    expect(resolveReasoningEfforts('__proto__', null)).toBeNull();
  });

  it('returns a copy, so a caller cannot mutate the table', () => {
    const r = resolveReasoningEfforts(bundledKey, null);
    (r!.levels as string[]).push('bogus');
    expect(BUNDLED_REASONING_EFFORTS[bundledKey]!.levels).not.toContain('bogus');
  });
});

describe('the bundled table', () => {
  const entries = Object.entries(BUNDLED_REASONING_EFFORTS);

  it('is not empty', () => {
    expect(entries.length).toBeGreaterThan(0);
  });

  it.each(entries)('%s cites a source URL and a verification date', (key, e) => {
    expect(key).toBe(key.trim().toLowerCase());
    expect(key).toMatch(/^[a-z0-9_.-]+:.+$/);
    expect(e.source).toMatch(/^https:\/\/\S+$/);
    expect(e.verifiedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(e.levels.length).toBeGreaterThan(0);
    expect(new Set(e.levels).size).toBe(e.levels.length);
  });
});

describe('reasoningEffortKey', () => {
  it('prefers the pricing catalog key', () => {
    expect(reasoningEffortKey('anthropic:claude-x', 'https://api.anthropic.com', 'claude-x')).toBe(
      'anthropic:claude-x',
    );
  });

  it('keys a ChatGPT model through the local host map', () => {
    expect(reasoningEffortKey(null, 'https://chatgpt.com/backend-api/codex', 'GPT-6.2-Sol')).toBe(
      'chatgpt:gpt-6.2-sol',
    );
    expect(reasoningEffortKey(null, 'https://chatgpt.com/x', 'chatgpt/gpt-6-sol')).toBe(
      'chatgpt:gpt-6-sol',
    );
  });

  it('is null for an unmapped host, a bad URL or an empty id', () => {
    expect(reasoningEffortKey(null, 'https://example.com', 'gpt-6-sol')).toBeNull();
    expect(reasoningEffortKey(null, 'not a url', 'gpt-6-sol')).toBeNull();
    expect(reasoningEffortKey(null, 'https://chatgpt.com', '  ')).toBeNull();
  });
});

describe('isReasoningEffortLevel', () => {
  it('matches the scale exactly', () => {
    for (const l of REASONING_EFFORT_SCALE) expect(isReasoningEffortLevel(l)).toBe(true);
    for (const v of ['ultra', 'HIGH', 'x-high', '', null, 3, undefined]) {
      expect(isReasoningEffortLevel(v)).toBe(false);
    }
  });
});
