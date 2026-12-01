// add-bridge-cache-policy task 4.4: the advisory minimum cacheable length, matched by the
// longest model-id prefix at a hyphen boundary.
import { CACHE_MINIMUMS, minCacheableTokens } from './cache-minimums';

describe('minCacheableTokens', () => {
  it.each([
    ['claude-sonnet-5-5', 512],
    ['claude-sonnet-5', 1024],
    ['claude-sonnet-4-5-20250929', 1024],
    ['claude-sonnet-50', null],
  ])('reads %s as %s', (id, minimum) => {
    expect(minCacheableTokens(id)).toBe(minimum);
  });

  it('classifies no id that no entry prefixes', () => {
    for (const id of ['gpt-6.2-sol', 'claude', 'claude-opus-4', 'anthropic/claude-sonnet-5', '']) {
      expect(minCacheableTokens(id)).toBeNull();
    }
  });

  it('takes the longest prefix when a shorter family prefix matches too', () => {
    expect(minCacheableTokens('claude-sonnet-5-5-20260928')).toBe(512);
    expect(minCacheableTokens('claude-sonnet-5-20260630')).toBe(1024);
    expect(minCacheableTokens('claude-opus-4-8')).toBe(1024);
  });

  it('holds distinct prefixes, none empty and none ending in a hyphen', () => {
    const prefixes = CACHE_MINIMUMS.map(([prefix]) => prefix);
    expect(prefixes.filter((p) => p === '' || p.endsWith('-'))).toStrictEqual([]);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    expect(CACHE_MINIMUMS.every(([, tokens]) => [512, 1024, 2048, 4096].includes(tokens))).toBe(
      true,
    );
  });
});
