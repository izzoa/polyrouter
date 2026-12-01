import {
  resolveModelPrice,
  type BundledPrice,
  type ModelPriceRow,
} from '@polyrouter/shared/server';
import { BUNDLED_CATALOG_VERSION, BUNDLED_PRICES } from './bundled-catalog';

// The 2026-11-25 re-vendor (add-batch-cache-pricing). Every figure below is the one
// design.md > "Verified prices" records against the provider's own page, and each was
// copied from LiteLLM's catalog through the shared parser — none is computed here.
const byKey = new Map<string, BundledPrice>(BUNDLED_PRICES.map((p) => [p.modelKey, p]));
const row = (key: string): BundledPrice => {
  const found = byKey.get(key);
  if (found === undefined) throw new Error(`bundled catalog has no ${key}`);
  return found;
};

// Rates are USD per 1M tokens converted by the parser's `per1m` (per-token × 1e6), the
// same conversion every synchronous rate has always used, so 5e-8 lands at
// 0.049999999999999996. A price is quoted to a handful of digits; 12 is far tighter.
const PRECISION = 12;

describe('bundled catalog — the 2026-11-25 re-vendor (add-batch-cache-pricing)', () => {
  it('prices Claude Sonnet 5.5 for batch with the published figures and no batch 1-hour rate', () => {
    const sonnet = row('anthropic:claude-sonnet-5-5');
    expect(sonnet.inputPricePer1m).toBe(2);
    expect(sonnet.outputPricePer1m).toBe(10);
    expect(sonnet.cacheReadPricePer1m).toBeCloseTo(0.1, PRECISION);
    expect(sonnet.cacheWritePricePer1m).toBe(2.5);
    expect(sonnet.cacheWrite1hPricePer1m).toBe(4);
    expect(sonnet.batchInputPricePer1m).toBe(1);
    expect(sonnet.batchOutputPricePer1m).toBe(5);
    expect(sonnet.batchCacheReadPricePer1m).toBeCloseTo(0.05, PRECISION);
    expect(sonnet.batchCacheWritePricePer1m).toBe(1.25);
    // Published by no source: unknown, not derived from the 1.25 / 2.5 / 4 beside it.
    expect(sonnet.batchCacheWrite1hPricePer1m).toBeUndefined();
    expect(sonnet).not.toHaveProperty('batchCacheWrite1hPricePer1m');
    expect(sonnet.contextWindow).toBe(1_000_000);
    expect(sonnet.maxOutputTokens).toBe(128_000);
  });

  it('resolves a batch 1-hour rate of 2 for Sonnet 5.5 by the documented rule, the row still stating none', () => {
    // add-bridge-cache-policy: computed at resolution from this row's own batch input,
    // never written into the bundle (pinned above).
    const sonnet = row('anthropic:claude-sonnet-5-5');
    const catalogRow = {
      ...sonnet,
      id: 'v-bundled',
      batchCacheWrite1hPricePer1m: null,
      source: 'bundled',
      validFrom: new Date(0),
    } as unknown as ModelPriceRow;
    const input = {
      providerKind: 'api_key',
      modelInputPricePer1m: null,
      modelOutputPricePer1m: null,
      modelIsFree: false,
      listedInputPricePer1m: null,
      listedOutputPricePer1m: null,
      listedCacheReadPricePer1m: null,
      listedCacheWritePricePer1m: null,
      listedIsFree: false,
    };
    expect(resolveModelPrice(input, catalogRow, null, { mode: 'batch' })).toMatchObject({
      inputPricePer1m: 1,
      outputPricePer1m: 5,
      cacheWrite1hPricePer1m: 2,
      cacheWrite1hBasis: 'documented_rule',
    });
  });

  it('refreshes Claude Sonnet 4.5 with its batch pair and cache rates', () => {
    const sonnet = row('anthropic:claude-sonnet-4-5');
    expect(sonnet.inputPricePer1m).toBe(3);
    expect(sonnet.outputPricePer1m).toBe(15);
    expect(sonnet.cacheReadPricePer1m).toBeCloseTo(0.3, PRECISION);
    expect(sonnet.cacheWritePricePer1m).toBe(3.75);
    expect(sonnet.cacheWrite1hPricePer1m).toBe(6);
    expect(sonnet.batchInputPricePer1m).toBe(1.5);
    expect(sonnet.batchOutputPricePer1m).toBe(7.5);
    expect(sonnet.batchCacheReadPricePer1m).toBeCloseTo(0.15, PRECISION);
    expect(sonnet.batchCacheWritePricePer1m).toBe(1.875);
    expect(sonnet).not.toHaveProperty('batchCacheWrite1hPricePer1m');
    expect(sonnet.maxOutputTokens).toBe(64_000); // the earlier re-vendor's cap survives
  });

  it('prices GPT-6.2 Sol with the 30-minute write and no 1-hour rate', () => {
    const sol = row('openai:gpt-6.2-sol');
    expect(sol.inputPricePer1m).toBe(2);
    expect(sol.outputPricePer1m).toBe(10);
    expect(sol.cacheReadPricePer1m).toBeCloseTo(0.1, PRECISION);
    expect(sol.cacheWritePricePer1m).toBe(2.5);
    expect(sol.batchInputPricePer1m).toBe(1);
    expect(sol.batchOutputPricePer1m).toBe(5);
    expect(sol.batchCacheReadPricePer1m).toBeCloseTo(0.05, PRECISION);
    expect(sol.batchCacheWritePricePer1m).toBe(1.25);
    // The 12-hour write, the 272k context tier and the priority tiers are not read.
    expect(sol).not.toHaveProperty('cacheWrite1hPricePer1m');
    expect(sol).not.toHaveProperty('batchCacheWrite1hPricePer1m');
  });

  it('prices Gemini 4 Neon with implicit caching only (a read rate and no write rate)', () => {
    const neon = row('gemini:gemini-4-neon');
    expect(neon.inputPricePer1m).toBe(3);
    expect(neon.outputPricePer1m).toBe(15);
    expect(neon.cacheReadPricePer1m).toBeCloseTo(0.15, PRECISION);
    expect(neon.batchInputPricePer1m).toBe(1.5);
    expect(neon.batchOutputPricePer1m).toBe(7.5);
    expect(neon.batchCacheReadPricePer1m).toBeCloseTo(0.075, PRECISION);
    expect(neon).not.toHaveProperty('cacheWritePricePer1m');
    expect(neon).not.toHaveProperty('batchCacheWritePricePer1m');
    expect(neon).not.toHaveProperty('cacheWrite1hPricePer1m');
  });

  it('leaves gpt-4o and gpt-4o-mini with a batch pair and no batch cache rate', () => {
    // OpenAI lists no batch cached-input rate for either, and LiteLLM has no such key:
    // a cached batch item on these models records an unknown cost, which is correct.
    const gpt4o = row('openai:gpt-4o');
    expect(gpt4o.batchInputPricePer1m).toBe(1.25);
    expect(gpt4o.batchOutputPricePer1m).toBe(5);
    const mini = row('openai:gpt-4o-mini');
    expect(mini.batchInputPricePer1m).toBeCloseTo(0.075, PRECISION);
    expect(mini.batchOutputPricePer1m).toBeCloseTo(0.3, PRECISION);
    for (const entry of [gpt4o, mini]) {
      expect(entry).not.toHaveProperty('batchCacheReadPricePer1m');
      expect(entry).not.toHaveProperty('batchCacheWritePricePer1m');
      expect(entry).not.toHaveProperty('batchCacheWrite1hPricePer1m');
      expect(entry).not.toHaveProperty('cacheWrite1hPricePer1m');
    }
  });

  it('keeps claude-3-5-haiku-latest as it was: no batch pair, no cache rates', () => {
    // Anthropic no longer lists Haiku 3.5 and LiteLLM no longer carries the key, so
    // nothing new could be vendored for it.
    const haiku = row('anthropic:claude-3-5-haiku-latest');
    expect(haiku.inputPricePer1m).toBeCloseTo(0.8, PRECISION);
    expect(haiku).not.toHaveProperty('batchInputPricePer1m');
    expect(haiku).not.toHaveProperty('cacheWrite1hPricePer1m');
  });

  it('never carries a batch cache rate on a row without the batch pair', () => {
    // The table refuses such a row (`model_price_batch_cache_requires_pair`), which
    // would make the boot seed throw. The parser guarantees it; this pins the bundle.
    for (const entry of BUNDLED_PRICES) {
      const hasBatchCache =
        entry.batchCacheReadPricePer1m !== undefined ||
        entry.batchCacheWritePricePer1m !== undefined ||
        entry.batchCacheWrite1hPricePer1m !== undefined;
      if (hasBatchCache) expect(entry.batchInputPricePer1m).toBeDefined();
    }
  });

  it('carries a version later than the 2026-09-21 snapshot, at UTC midnight', () => {
    // Without the bump `applyVersions` skips every new row on an instance that already
    // seeded the previous bundle (a version no later than the stored one is a no-op).
    expect(BUNDLED_CATALOG_VERSION.getTime()).toBeGreaterThan(
      new Date('2026-09-21T00:00:00.000Z').getTime(),
    );
    expect(BUNDLED_CATALOG_VERSION.toISOString()).toBe('2026-11-25T00:00:00.000Z');
  });
});
