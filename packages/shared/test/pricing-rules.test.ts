import { describe, expect, it } from 'vitest';
import { CACHE_WRITE_1H_BASES, DOCUMENTED_1H_WRITE_RULE } from '../src/pricing-rules';
import * as root from '../src';
import * as server from '../src/server';

/** add-bridge-cache-policy task 2.1 (decision U8): the one rate polyrouter computes rather
 * than reads. Every field is pinned, so the multiplier, the family or the documenting page
 * cannot move silently. */
describe('the documented 1-hour batch write rule (add-bridge-cache-policy)', () => {
  it('has exactly one basis', () => {
    expect([...CACHE_WRITE_1H_BASES]).toEqual(['documented_rule']);
  });

  it('is 2 x the batch input rate, for the Anthropic family, with its page and date', () => {
    expect(DOCUMENTED_1H_WRITE_RULE).toEqual({
      basis: 'documented_rule',
      family: 'anthropic',
      multiplier: 2,
      of: 'batch_input',
      url: 'https://platform.claude.com/docs/en/about-claude/pricing',
      retrievedOn: '2026-11-26',
    });
    expect(CACHE_WRITE_1H_BASES).toContain(DOCUMENTED_1H_WRITE_RULE.basis);
  });

  it('is the one pair of objects both entry points export', () => {
    expect(root.CACHE_WRITE_1H_BASES).toBe(CACHE_WRITE_1H_BASES);
    expect(server.CACHE_WRITE_1H_BASES).toBe(CACHE_WRITE_1H_BASES);
    expect(root.DOCUMENTED_1H_WRITE_RULE).toBe(DOCUMENTED_1H_WRITE_RULE);
    expect(server.DOCUMENTED_1H_WRITE_RULE).toBe(DOCUMENTED_1H_WRITE_RULE);
  });
});
