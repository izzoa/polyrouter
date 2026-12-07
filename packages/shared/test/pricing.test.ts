import { describe, expect, it } from 'vitest';
import {
  canonicalModelKey,
  deriveModelKey,
  deriveNativeFamilyKey,
  resolveModelPrice,
  type PriceResolutionInput,
} from '../src/server/pricing/resolve';
import { parseLiteLlmCatalog } from '../src/server/pricing/litellm';
import type { ModelPriceRow } from '../src/server/db/schema';

const catalogRow = (over: Partial<ModelPriceRow> = {}): ModelPriceRow => ({
  id: 'v1',
  modelKey: 'openai:gpt-4o',
  inputPricePer1m: 2.5,
  outputPricePer1m: 10,
  cacheReadPricePer1m: 1.25,
  cacheWritePricePer1m: null,
  contextWindow: 128000,
  maxOutputTokens: null,
  supportsTools: true,
  supportsVision: true,
  supportsReasoning: false,
  isFree: false,
  batchInputPricePer1m: null,
  batchOutputPricePer1m: null,
  cacheWrite1hPricePer1m: null,
  batchCacheReadPricePer1m: null,
  batchCacheWritePricePer1m: null,
  batchCacheWrite1hPricePer1m: null,
  source: 'bundled',
  validFrom: new Date('2026-07-15T00:00:00Z'),
  createdAt: new Date('2026-07-15T00:00:00Z'),
  ...over,
});

describe('canonicalModelKey', () => {
  it('namespaces and normalizes', () => {
    expect(canonicalModelKey('openai', 'gpt-4o')).toBe('openai:gpt-4o');
    expect(canonicalModelKey('OpenAI', ' GPT-4O ')).toBe('openai:gpt-4o');
  });
  it('strips exactly one leading <family>/ prefix', () => {
    expect(canonicalModelKey('gemini', 'gemini/gemini-1.5-pro')).toBe('gemini:gemini-1.5-pro');
    expect(canonicalModelKey('openrouter', 'openrouter/meta/llama')).toBe('openrouter:meta/llama');
  });
});

describe('deriveModelKey', () => {
  it('maps known hosts to the LiteLLM family', () => {
    expect(deriveModelKey('https://api.openai.com/v1', 'gpt-4o')).toBe('openai:gpt-4o');
    expect(deriveModelKey('https://generativelanguage.googleapis.com', 'gemini-1.5-pro')).toBe(
      'gemini:gemini-1.5-pro',
    );
  });
  it('returns null for an unknown/reseller host or bad url (never a wrong price)', () => {
    expect(deriveModelKey('https://reseller.example/v1', 'gpt-4o')).toBeNull();
    expect(deriveModelKey('not a url', 'gpt-4o')).toBeNull();
  });
  it('maps §8 BYOK international (USD) hosts but NOT the CNY-domestic ones (E5.3)', () => {
    // International/USD endpoints → resolvable family key.
    const intl: [string, string, string][] = [
      ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'qwen-max', 'dashscope:qwen-max'],
      ['https://api.moonshot.ai/v1', 'kimi-k2-0905-preview', 'moonshot:kimi-k2-0905-preview'],
      ['https://api.minimax.io/v1', 'MiniMax-M2', 'minimax:minimax-m2'],
      ['https://api.z.ai/api/paas/v4', 'glm-4.5', 'zai:glm-4.5'],
    ];
    for (const [url, model, key] of intl) expect(deriveModelKey(url, model)).toBe(key);
    // CNY-domestic endpoints → null (unknown, never a currency-wrong USD price).
    const cny = [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'https://api.moonshot.cn/v1',
      'https://api.minimax.chat/v1',
      'https://api.minimaxi.com/v1', // the CNY MiniMax endpoint (intl is api.minimax.io)
      'https://open.bigmodel.cn/api/paas/v4',
    ];
    for (const url of cny) expect(deriveModelKey(url, 'some-model')).toBeNull();
  });
  it('round-trips with the parser key for a prefixed Gemini entry', () => {
    const parsed = parseLiteLlmCatalog({
      'gemini/gemini-1.5-pro': {
        litellm_provider: 'gemini',
        mode: 'chat',
        input_cost_per_token: 0.00000125,
        output_cost_per_token: 0.000005,
      },
    });
    expect(parsed[0]?.modelKey).toBe('gemini:gemini-1.5-pro');
    expect(deriveModelKey('https://generativelanguage.googleapis.com', 'gemini-1.5-pro')).toBe(
      parsed[0]?.modelKey,
    );
  });
});

describe('resolveModelPrice', () => {
  const base = {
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

  it('prefers explicit Model-own prices for a custom/local provider', () => {
    const snap = resolveModelPrice(
      {
        ...base,
        providerKind: 'custom',
        modelInputPricePer1m: 5,
        modelOutputPricePer1m: 12,
        modelIsFree: false,
      },
      catalogRow(),
    );
    expect(snap).toMatchObject({ source: 'model', inputPricePer1m: 5, outputPricePer1m: 12 });
  });

  it('IGNORES a model-own price on an api_key provider (E5.4) — uses the catalog', () => {
    const snap = resolveModelPrice(
      { ...base, providerKind: 'api_key', modelInputPricePer1m: 5, modelOutputPricePer1m: 12 },
      catalogRow(),
    );
    // A stale/raced model price on a known provider must not override the catalog.
    expect(snap).toMatchObject({ source: 'bundled', inputPricePer1m: 2.5 });
  });
  it('IGNORES a model-own price on a subscription provider (E5.4) — the included snapshot, never the catalog or the stale price', () => {
    const snap = resolveModelPrice(
      { ...base, providerKind: 'subscription', modelInputPricePer1m: 5, modelOutputPricePer1m: 12 },
      catalogRow(),
    );
    expect(snap).toMatchObject({ source: 'included', inputPricePer1m: 0, outputPricePer1m: 0 });
  });
  it('treats local as free', () => {
    const snap = resolveModelPrice({ ...base, providerKind: 'local' }, null);
    expect(snap).toMatchObject({
      source: 'local',
      inputPricePer1m: 0,
      outputPricePer1m: 0,
      isFree: true,
    });
  });
  it('uses the catalog row with version + nullable cache rates', () => {
    const snap = resolveModelPrice(base, catalogRow());
    expect(snap).toMatchObject({
      source: 'bundled',
      priceVersionId: 'v1',
      inputPricePer1m: 2.5,
      cacheReadPricePer1m: 1.25,
      cacheWritePricePer1m: null,
    });
    expect(snap?.validFrom).toBeInstanceOf(Date);
  });
  it('returns null for an unknown price (distinct from usage_estimated)', () => {
    expect(resolveModelPrice(base, null)).toBeNull();
  });
});

describe('parseLiteLlmCatalog', () => {
  const fixture = {
    sample_spec: { note: 'placeholder' },
    'gpt-4o': {
      litellm_provider: 'openai',
      mode: 'chat',
      input_cost_per_token: 0.0000025,
      output_cost_per_token: 0.00001,
      cache_read_input_token_cost: 0.00000125,
      max_input_tokens: 128000,
      supports_function_calling: true,
      supports_vision: true,
    },
    'text-embedding-3-small': {
      litellm_provider: 'openai',
      mode: 'embedding',
      input_cost_per_token: 0.00000002,
      output_cost_per_token: 0,
    },
    'openrouter/free-model:free': {
      litellm_provider: 'openrouter',
      mode: 'chat',
      input_cost_per_token: 0,
      output_cost_per_token: 0,
    },
    broken: { litellm_provider: 'openai', mode: 'chat' }, // missing costs → skipped
  };

  it('maps chat entries to per-1M USD, strips prefixes, skips non-chat/placeholder/malformed', () => {
    const rows = parseLiteLlmCatalog(fixture);
    const byKey = new Map(rows.map((r) => [r.modelKey, r]));
    expect(byKey.get('openai:gpt-4o')).toMatchObject({
      inputPricePer1m: 2.5,
      outputPricePer1m: 10,
      cacheReadPricePer1m: 1.25,
      contextWindow: 128000,
      supportsTools: true,
      supportsVision: true,
    });
    expect(byKey.get('openrouter:free-model:free')?.isFree).toBe(true);
    expect(byKey.has('openai:text-embedding-3-small')).toBe(false); // embedding skipped
    expect(rows.some((r) => r.modelKey.includes('broken'))).toBe(false); // missing costs skipped
    expect(rows.some((r) => r.modelKey === 'sample_spec')).toBe(false);
  });

  // add-output-cap-guardrails: caps come from the explicit field only, must be
  // positive integers, and an invalid cap drops the FIELD, never the row.
  const capEntry = (max_output_tokens: unknown) => ({
    'cap-model': {
      litellm_provider: 'openai',
      mode: 'chat',
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000002,
      max_tokens: 4096,
      max_input_tokens: 128000,
      ...(max_output_tokens !== undefined ? { max_output_tokens } : {}),
    },
  });
  const capOf = (max_output_tokens?: unknown) =>
    parseLiteLlmCatalog(capEntry(max_output_tokens))[0];

  it('maps an explicit max_output_tokens onto the row', () => {
    expect(capOf(16384)).toMatchObject({ maxOutputTokens: 16384, contextWindow: 128000 });
  });

  it('never infers a cap from legacy max_tokens (context fallback still works)', () => {
    const row = capOf(undefined);
    expect(row?.maxOutputTokens).toBeUndefined();
    const noInput = parseLiteLlmCatalog({
      'legacy-only': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        max_tokens: 4096,
      },
    })[0];
    expect(noInput?.contextWindow).toBe(4096); // legacy max_tokens still feeds contextWindow
    expect(noInput?.maxOutputTokens).toBeUndefined();
  });

  it('drops an invalid cap FIELD while keeping the row', () => {
    for (const bad of [1.5, 0, -8192, NaN, Infinity, -Infinity, '16384', null]) {
      const row = capOf(bad);
      expect(row?.maxOutputTokens).toBeUndefined();
      expect(row?.inputPricePer1m).toBe(1); // the row and its prices survive
    }
  });

  // honest-model-capabilities: a capability flag is THREE-valued. Before this,
  // the parser emitted a flag only on `=== true`, so an explicit `false` and an
  // absent key were indistinguishable — and the coercion downstream turned both
  // into a stored `false`, asserting a negative no source had stated.
  const flagEntry = (flags: Record<string, unknown>) => ({
    'flag-model': {
      litellm_provider: 'openai',
      mode: 'chat',
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000002,
      ...flags,
    },
  });
  const flagOf = (flags: Record<string, unknown>) => parseLiteLlmCatalog(flagEntry(flags))[0];

  it('distinguishes an asserted true, an asserted false, and silence', () => {
    expect(flagOf({ supports_vision: true })).toMatchObject({ supportsVision: true });

    const asserted = flagOf({ supports_vision: false });
    expect(asserted).toHaveProperty('supportsVision', false); // the negative is CARRIED
    expect(asserted?.inputPricePer1m).toBe(1);

    const silent = flagOf({});
    expect(silent).not.toHaveProperty('supportsVision'); // omitted → stored null (unknown)
    expect(silent?.inputPricePer1m).toBe(1);
  });

  it('treats a non-boolean flag as silence, never as truthy', () => {
    for (const bad of ['true', 1, 0, null, {}, []]) {
      const row = flagOf({ supports_function_calling: bad });
      expect(row).not.toHaveProperty('supportsTools');
      expect(row?.inputPricePer1m).toBe(1); // a bad flag never costs the row
    }
  });

  it('resolves each of the three flags independently', () => {
    const row = flagOf({ supports_function_calling: true, supports_reasoning: false });
    expect(row).toMatchObject({ supportsTools: true, supportsReasoning: false });
    // Silence on vision is not inferred from the other two being stated.
    expect(row).not.toHaveProperty('supportsVision');
  });
});

describe('deriveNativeFamilyKey (add-native-price-fallback)', () => {
  it('pins the derivation matrix — mapped vendors, aliases, identity', () => {
    expect(deriveNativeFamilyKey('openrouter', 'minimax/minimax-m3')).toBe('minimax:minimax-m3');
    // Mixed case normalizes BEFORE the allowlist lookups.
    expect(deriveNativeFamilyKey('openrouter', 'MiniMax/MiniMax-M3')).toBe('minimax:minimax-m3');
    expect(deriveNativeFamilyKey('openrouter', 'x-ai/grok-4.5')).toBe('xai:grok-4.5');
    expect(deriveNativeFamilyKey('openrouter', 'google/gemini-3-pro')).toBe('gemini:gemini-3-pro');
    expect(deriveNativeFamilyKey('openrouter', 'moonshotai/kimi-k3')).toBe('moonshot:kimi-k3');
    expect(deriveNativeFamilyKey('openrouter', 'mistralai/mistral-large')).toBe(
      'mistral:mistral-large',
    );
    expect(deriveNativeFamilyKey('openrouter', 'deepseek/deepseek-chat')).toBe(
      'deepseek:deepseek-chat',
    );
  });

  it('trims each segment independently (stray whitespace from provider lists)', () => {
    expect(deriveNativeFamilyKey('openrouter', ' MiniMax / MiniMax-M3 ')).toBe(
      'minimax:minimax-m3',
    );
    expect(deriveNativeFamilyKey('openrouter', '  / model')).toBeNull(); // empty vendor after trim
    expect(deriveNativeFamilyKey('openrouter', 'minimax /  ')).toBeNull(); // empty id after trim
  });

  it('preserves variant suffixes — the paid unsuffixed key is never produced for :free', () => {
    expect(deriveNativeFamilyKey('openrouter', 'minimax/minimax-m3:free')).toBe(
      'minimax:minimax-m3:free',
    );
  });

  it('yields null for everything outside the conservative allowlists', () => {
    expect(deriveNativeFamilyKey('openrouter', 'somevendor/model-1')).toBeNull(); // unmapped vendor
    expect(deriveNativeFamilyKey('openrouter', 'gpt-4o')).toBeNull(); // no vendor prefix
    expect(deriveNativeFamilyKey('openai', 'minimax/minimax-m3')).toBeNull(); // not an aggregator
    expect(deriveNativeFamilyKey('openrouter', 'minimax/')).toBeNull(); // empty id after prefix
    expect(deriveNativeFamilyKey('openrouter', '/model')).toBeNull(); // empty vendor
  });
});

describe('resolveModelPrice — native-family fallback', () => {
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
  const nativeRow = catalogRow({
    id: 'v-native',
    modelKey: 'minimax:minimax-m3',
    inputPricePer1m: 0.3,
    outputPricePer1m: 1.2,
    cacheReadPricePer1m: 0.06,
    source: 'refresh',
  });

  it('the exact row always beats the native row', () => {
    const exact = catalogRow({ id: 'v-exact', modelKey: 'openrouter:minimax/minimax-m3' });
    const snap = resolveModelPrice(input, exact, nativeRow);
    expect(snap?.priceVersionId).toBe('v-exact');
    expect(snap?.source).toBe('bundled');
  });

  it('the live minimax case: exact miss + native row → flagged native_family snapshot', () => {
    const snap = resolveModelPrice(input, null, nativeRow);
    expect(snap).toMatchObject({
      priceVersionId: 'v-native',
      modelKey: 'minimax:minimax-m3',
      inputPricePer1m: 0.3,
      outputPricePer1m: 1.2,
      cacheReadPricePer1m: 0.06,
      source: 'native_family', // NEVER the native row's own 'refresh' label
    });
  });

  it('model-own and local precedence are unaffected; both-miss stays null', () => {
    const own = resolveModelPrice(
      {
        providerKind: 'custom',
        modelInputPricePer1m: 1,
        modelOutputPricePer1m: 2,
        modelIsFree: false,
        listedInputPricePer1m: null,
        listedOutputPricePer1m: null,
        listedCacheReadPricePer1m: null,
        listedCacheWritePricePer1m: null,
        listedIsFree: false,
      },
      null,
      nativeRow,
    );
    expect(own?.source).toBe('model');
    const local = resolveModelPrice(
      {
        providerKind: 'local',
        modelInputPricePer1m: null,
        modelOutputPricePer1m: null,
        modelIsFree: false,
        listedInputPricePer1m: null,
        listedOutputPricePer1m: null,
        listedCacheReadPricePer1m: null,
        listedCacheWritePricePer1m: null,
        listedIsFree: false,
      },
      null,
      nativeRow,
    );
    expect(local?.source).toBe('local');
    expect(resolveModelPrice(input, null, null)).toBeNull();
  });
});

describe('resolveModelPrice — listed fallback (record-listed-price-fallback)', () => {
  const withListed = {
    providerKind: 'api_key',
    modelInputPricePer1m: null,
    modelOutputPricePer1m: null,
    modelIsFree: false,
    listedInputPricePer1m: 3,
    listedOutputPricePer1m: 15,
    listedCacheReadPricePer1m: null,
    listedCacheWritePricePer1m: null,
    listedIsFree: false,
  };
  const nativeRow = catalogRow({ id: 'v-native', modelKey: 'openai:gpt-4o', source: 'refresh' });

  it('is the LAST resort: used only when exact + native both miss', () => {
    const snap = resolveModelPrice(withListed, null, null);
    expect(snap?.source).toBe('listed');
    expect(snap?.inputPricePer1m).toBe(3);
    expect(snap?.outputPricePer1m).toBe(15);
    // A per-model captured estimate, not a catalog version.
    expect(snap?.priceVersionId).toBeNull();
    expect(snap?.validFrom).toBeNull();
  });

  it('never beats an exact catalog hit', () => {
    const snap = resolveModelPrice(withListed, catalogRow(), null);
    expect(snap?.source).not.toBe('listed');
    expect(['bundled', 'refresh', 'manual']).toContain(snap?.source);
  });

  it('never beats the native-family estimate', () => {
    const snap = resolveModelPrice(withListed, null, nativeRow);
    expect(snap?.source).toBe('native_family');
  });

  it('never beats a custom model-own price', () => {
    const snap = resolveModelPrice(
      { ...withListed, providerKind: 'custom', modelInputPricePer1m: 1, modelOutputPricePer1m: 2 },
      null,
      null,
    );
    expect(snap?.source).toBe('model');
  });

  it('a half listed price (one rate null) is skipped → null', () => {
    expect(
      resolveModelPrice({ ...withListed, listedOutputPricePer1m: null }, null, null),
    ).toBeNull();
    expect(
      resolveModelPrice({ ...withListed, listedInputPricePer1m: null }, null, null),
    ).toBeNull();
  });

  it('carries listedIsFree for a zero-priced listed estimate', () => {
    const snap = resolveModelPrice(
      { ...withListed, listedInputPricePer1m: 0, listedOutputPricePer1m: 0, listedIsFree: true },
      null,
      null,
    );
    expect(snap?.source).toBe('listed');
    expect(snap?.isFree).toBe(true);
  });

  it('a 0/0 listed price that is NOT free is skipped (uncapturable non-token charge) → null', () => {
    // e.g. token rates 0 but a per-request charge → not free, and we can't
    // capture the real cost, so record unknown rather than a false "$0 free".
    const snap = resolveModelPrice(
      { ...withListed, listedInputPricePer1m: 0, listedOutputPricePer1m: 0, listedIsFree: false },
      null,
      null,
    );
    expect(snap).toBeNull();
  });
});

describe('batch-tier pricing (add-batch-inference)', () => {
  const row = (over: Partial<ModelPriceRow>): ModelPriceRow => ({
    id: 'v1',
    modelKey: 'openai:gpt-4o',
    inputPricePer1m: 2.5,
    outputPricePer1m: 10,
    cacheReadPricePer1m: null,
    cacheWritePricePer1m: null,
    contextWindow: null,
    maxOutputTokens: null,
    supportsTools: false,
    supportsVision: false,
    supportsReasoning: false,
    isFree: false,
    batchInputPricePer1m: null,
    batchOutputPricePer1m: null,
    cacheWrite1hPricePer1m: null,
    batchCacheReadPricePer1m: null,
    batchCacheWritePricePer1m: null,
    batchCacheWrite1hPricePer1m: null,
    source: 'bundled',
    validFrom: new Date('2026-01-01T00:00:00Z'),
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...over,
  });
  const input: PriceResolutionInput = {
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

  it('parser maps the LiteLLM batch cost pair to per-1M, and drops a half pair', () => {
    const rows = parseLiteLlmCatalog({
      'gpt-4o': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 0.0000025,
        output_cost_per_token: 0.00001,
        input_cost_per_token_batches: 0.000001,
        output_cost_per_token_batches: 0.000004,
      },
      half: {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        input_cost_per_token_batches: 0.0000005,
      },
      negative: {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        input_cost_per_token_batches: -1,
        output_cost_per_token_batches: 0.000001,
      },
    });
    const byKey = new Map(rows.map((r) => [r.modelKey, r]));
    expect(byKey.get('openai:gpt-4o')).toMatchObject({
      batchInputPricePer1m: 1,
      batchOutputPricePer1m: 4,
    });
    // A half pair is never used; the row's synchronous prices are still parsed.
    expect(byKey.get('openai:half')).toMatchObject({ inputPricePer1m: 1, outputPricePer1m: 2 });
    expect(byKey.get('openai:half')).not.toHaveProperty('batchInputPricePer1m');
    expect(byKey.get('openai:negative')).not.toHaveProperty('batchOutputPricePer1m');
  });

  it('sync mode is byte-identical to today, with mode stamped', () => {
    const s = resolveModelPrice(input, row({}), null);
    expect(s).toMatchObject({
      inputPricePer1m: 2.5,
      outputPricePer1m: 10,
      source: 'bundled',
      mode: 'sync',
    });
  });

  it('batch mode resolves the exact row pair with the row provenance', () => {
    const s = resolveModelPrice(
      input,
      row({ batchInputPricePer1m: 1.25, batchOutputPricePer1m: 5 }),
      null,
      {
        mode: 'batch',
      },
    );
    expect(s).toMatchObject({
      inputPricePer1m: 1.25,
      outputPricePer1m: 5,
      source: 'bundled',
      priceVersionId: 'v1',
      mode: 'batch',
    });
  });

  it('batch mode falls to the native-family pair, flagged native_family', () => {
    const native = row({
      id: 'n1',
      modelKey: 'openai:gpt-4o',
      batchInputPricePer1m: 1,
      batchOutputPricePer1m: 4,
    });
    const s = resolveModelPrice(input, row({}), native, { mode: 'batch' });
    expect(s).toMatchObject({
      inputPricePer1m: 1,
      outputPricePer1m: 4,
      source: 'native_family',
      mode: 'batch',
    });
  });

  it('batch mode uses the twin listed rate only when no catalog pair exists, as an estimate', () => {
    const s = resolveModelPrice(input, row({}), null, {
      mode: 'batch',
      listedBatchInputPricePer1m: 5,
      listedBatchOutputPricePer1m: 25,
    });
    expect(s).toMatchObject({
      inputPricePer1m: 5,
      outputPricePer1m: 25,
      source: 'listed',
      priceVersionId: null,
      mode: 'batch',
    });
    // ...and never beats a catalog pair.
    const beaten = resolveModelPrice(
      input,
      row({ batchInputPricePer1m: 1.25, batchOutputPricePer1m: 5 }),
      null,
      {
        mode: 'batch',
        listedBatchInputPricePer1m: 5,
        listedBatchOutputPricePer1m: 25,
      },
    );
    expect(beaten).toMatchObject({ source: 'bundled', inputPricePer1m: 1.25 });
  });

  it('batch mode never substitutes a synchronous rate, a model-own price, or local-free', () => {
    expect(resolveModelPrice(input, row({}), null, { mode: 'batch' })).toBeNull();
    const custom: PriceResolutionInput = {
      ...input,
      providerKind: 'custom',
      modelInputPricePer1m: 1,
      modelOutputPricePer1m: 2,
    };
    expect(resolveModelPrice(custom, null, null, { mode: 'batch' })).toBeNull();
    expect(
      resolveModelPrice({ ...input, providerKind: 'local' }, null, null, { mode: 'batch' }),
    ).toBeNull();
  });
});

describe('parseLiteLlmCatalog — cache-TTL and batch cache rates (add-batch-cache-pricing)', () => {
  // The Claude Sonnet 5.5 entry as LiteLLM ships it (fetched 2026-11-25), keys the
  // parser must NOT read included: a service tier, a context tier and a longer TTL.
  const SONNET_5_5 = {
    litellm_provider: 'anthropic',
    mode: 'chat',
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 1e-7,
    cache_creation_input_token_cost: 0.0000025,
    cache_creation_input_token_cost_above_1hr: 0.000004,
    input_cost_per_token_batches: 0.000001,
    output_cost_per_token_batches: 0.000005,
    cache_read_input_token_cost_batches: 5e-8,
    cache_creation_input_token_cost_batches: 0.00000125,
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
  };
  const parseOne = (entry: Record<string, unknown>) => {
    const rows = parseLiteLlmCatalog({
      model: { litellm_provider: 'anthropic', mode: 'chat', ...entry },
    });
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  it('maps the Sonnet 5.5 entry to 0.05 / 1.25 / 4 beside the batch pair 1 / 5', () => {
    const row = parseLiteLlmCatalog({ 'claude-sonnet-5-5': SONNET_5_5 })[0]!;
    expect(row.modelKey).toBe('anthropic:claude-sonnet-5-5');
    expect(row.batchInputPricePer1m).toBe(1);
    expect(row.batchOutputPricePer1m).toBe(5);
    // 5e-8 * 1e6 is 0.049999999999999996 in IEEE doubles: the conversion is the SAME
    // `per1m` every synchronous rate uses (spec: "converted exactly as the synchronous
    // prices are"), so the figure is asserted to the precision a price is quoted in.
    expect(row.batchCacheReadPricePer1m).toBeCloseTo(0.05, 12);
    expect(row.batchCacheWritePricePer1m).toBe(1.25);
    expect(row.cacheWrite1hPricePer1m).toBe(4);
    // The synchronous side is untouched by the new keys.
    expect(row.inputPricePer1m).toBe(2);
    expect(row.outputPricePer1m).toBe(10);
    expect(row.cacheReadPricePer1m).toBeCloseTo(0.1, 12);
    expect(row.cacheWritePricePer1m).toBe(2.5);
  });

  it('publishes no batch 1-hour rate unless LiteLLM does, and never computes one', () => {
    const row = parseLiteLlmCatalog({ 'claude-sonnet-5-5': SONNET_5_5 })[0]!;
    // LiteLLM has a 1-hour write and a batch pair, but no `…_above_1hr_batches` key:
    // the rate stays absent (unknown) — not 2 × the batch input, not 4 / 2.
    expect(row).not.toHaveProperty('batchCacheWrite1hPricePer1m');
    // When LiteLLM does publish it, it is read like the others.
    const published = parseOne({
      ...SONNET_5_5,
      cache_creation_input_token_cost_above_1hr_batches: 0.000002,
    });
    expect(published.batchCacheWrite1hPricePer1m).toBe(2);
  });

  it('drops batch cache rates that have no batch pair, keeping the row and its other rates', () => {
    const noPair = parseOne({
      input_cost_per_token: 0.000002,
      output_cost_per_token: 0.00001,
      cache_creation_input_token_cost_above_1hr: 0.000004,
      cache_read_input_token_cost_batches: 5e-8,
      cache_creation_input_token_cost_batches: 0.00000125,
      cache_creation_input_token_cost_above_1hr_batches: 0.000002,
    });
    expect(noPair.inputPricePer1m).toBe(2);
    expect(noPair.outputPricePer1m).toBe(10);
    expect(noPair).not.toHaveProperty('batchCacheReadPricePer1m');
    expect(noPair).not.toHaveProperty('batchCacheWritePricePer1m');
    expect(noPair).not.toHaveProperty('batchCacheWrite1hPricePer1m');
    // The 1-hour write is a SYNCHRONOUS rate: it does not need a batch pair.
    expect(noPair.cacheWrite1hPricePer1m).toBe(4);
    // A half pair is no pair (existing rule), so it drops the batch cache rates too.
    const halfPair = parseOne({
      input_cost_per_token: 0.000002,
      output_cost_per_token: 0.00001,
      input_cost_per_token_batches: 0.000001,
      cache_read_input_token_cost_batches: 5e-8,
    });
    expect(halfPair).not.toHaveProperty('batchInputPricePer1m');
    expect(halfPair).not.toHaveProperty('batchCacheReadPricePer1m');
    expect(halfPair.inputPricePer1m).toBe(2);
  });

  it('ignores context-tiered, service-tier and longer-TTL keys', () => {
    const row = parseOne({
      ...SONNET_5_5,
      cache_read_input_token_cost_above_272k_tokens_batches: 1e-7,
      cache_read_input_token_cost_above_272k_tokens: 2e-7,
      cache_creation_input_token_cost_above_272k_tokens_batches: 0.0000025,
      cache_read_input_token_cost_priority: 2e-7,
      cache_creation_input_token_cost_priority: 0.000005,
      cache_read_input_token_cost_flex: 7.5e-8,
      cache_read_input_token_cost_ultrafast: 3e-7,
      input_cost_per_token_priority: 0.000004,
      cache_creation_input_token_cost_above_12hr: 0.000005,
      cache_creation_input_token_cost_above_12hr_batches: 0.0000025,
    });
    // Exactly the same row as without those keys: nothing leaked into any field.
    expect(row).toEqual(parseOne(SONNET_5_5));
    expect(row.batchCacheReadPricePer1m).toBeCloseTo(0.05, 12); // not the 272k tier's 0.1
    expect(row.batchCacheWritePricePer1m).toBe(1.25); // not the 272k tier's 2.5
    expect(row).not.toHaveProperty('batchCacheWrite1hPricePer1m'); // the 12 h key is not the 1 h key
  });

  it('a negative or non-finite rate drops that one rate and keeps the row', () => {
    const negativeRead = parseOne({ ...SONNET_5_5, cache_read_input_token_cost_batches: -5e-8 });
    expect(negativeRead).not.toHaveProperty('batchCacheReadPricePer1m');
    // Its neighbours, the pair and the synchronous prices survive.
    expect(negativeRead.batchCacheWritePricePer1m).toBe(1.25);
    expect(negativeRead.cacheWrite1hPricePer1m).toBe(4);
    expect(negativeRead.batchInputPricePer1m).toBe(1);
    expect(negativeRead.batchOutputPricePer1m).toBe(5);
    expect(negativeRead.inputPricePer1m).toBe(2);

    const negative1h = parseOne({ ...SONNET_5_5, cache_creation_input_token_cost_above_1hr: -1 });
    expect(negative1h).not.toHaveProperty('cacheWrite1hPricePer1m');
    expect(negative1h.batchCacheWritePricePer1m).toBe(1.25);

    // Non-numbers and non-finite numbers are dropped the same way (a JSON parse can
    // yield a string; a hand-built source can carry Infinity).
    const junk = parseOne({
      ...SONNET_5_5,
      cache_creation_input_token_cost_batches: '0.00000125',
      cache_creation_input_token_cost_above_1hr: Infinity,
    });
    expect(junk).not.toHaveProperty('batchCacheWritePricePer1m');
    expect(junk).not.toHaveProperty('cacheWrite1hPricePer1m');
    expect(junk.batchCacheReadPricePer1m).toBeCloseTo(0.05, 12);

    // A zero is a legitimate rate (free cache read), not "absent".
    const zero = parseOne({ ...SONNET_5_5, cache_read_input_token_cost_batches: 0 });
    expect(zero.batchCacheReadPricePer1m).toBe(0);
  });

  it('an entry with none of the new keys yields a row without them (no field is invented)', () => {
    const row = parseOne({
      input_cost_per_token: 0.0000025,
      output_cost_per_token: 0.00001,
      input_cost_per_token_batches: 0.00000125,
      output_cost_per_token_batches: 0.000005,
    });
    expect(Object.keys(row).sort()).toEqual(
      [
        'batchInputPricePer1m',
        'batchOutputPricePer1m',
        'inputPricePer1m',
        'modelKey',
        'outputPricePer1m',
      ].sort(),
    );
  });
});

describe('resolveModelPrice — cache rates in a snapshot (add-batch-cache-pricing)', () => {
  const row = (over: Partial<ModelPriceRow> = {}): ModelPriceRow =>
    catalogRow({
      id: 'v-ant',
      modelKey: 'anthropic:claude-sonnet-5-5',
      inputPricePer1m: 2,
      outputPricePer1m: 10,
      cacheReadPricePer1m: 0.1,
      cacheWritePricePer1m: 2.5,
      cacheWrite1hPricePer1m: 4,
      batchInputPricePer1m: 1,
      batchOutputPricePer1m: 5,
      batchCacheReadPricePer1m: 0.05,
      batchCacheWritePricePer1m: 1.25,
      batchCacheWrite1hPricePer1m: null,
      ...over,
    });
  const input: PriceResolutionInput = {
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
  const batch = { mode: 'batch' } as const;

  it('batch: an exact row with a pair and cache rates yields them all, with the row provenance', () => {
    const s = resolveModelPrice(input, row(), null, batch);
    expect(s).toMatchObject({
      priceVersionId: 'v-ant',
      source: 'bundled',
      mode: 'batch',
      inputPricePer1m: 1,
      outputPricePer1m: 5,
      cacheReadPricePer1m: 0.05,
      cacheWritePricePer1m: 1.25,
      // The row states no batch 1-hour rate, so the documented rule computes it.
      cacheWrite1hPricePer1m: 2,
      cacheWrite1hBasis: 'documented_rule',
    });
  });

  it('batch: a row that states its own batch 1-hour rate carries it', () => {
    const s = resolveModelPrice(input, row({ batchCacheWrite1hPricePer1m: 2 }), null, batch);
    expect(s?.cacheWrite1hPricePer1m).toBe(2);
  });

  it('batch: an exact row with a pair but no batch read is null, never borrowed from the native row', () => {
    const native = row({ id: 'v-native', modelKey: 'anthropic:claude-sonnet-5-5' });
    const s = resolveModelPrice(input, row({ batchCacheReadPricePer1m: null }), native, batch);
    expect(s).toMatchObject({ priceVersionId: 'v-ant', source: 'bundled', mode: 'batch' });
    // The native row states 0.05; the exact row's snapshot must not carry it.
    expect(s?.cacheReadPricePer1m).toBeNull();
    // The rates the exact row does state are still its own.
    expect(s?.cacheWritePricePer1m).toBe(1.25);
  });

  it('batch: an exact row with a synchronous cache read and no batch read is null (no sync stand-in)', () => {
    const s = resolveModelPrice(
      input,
      row({
        cacheReadPricePer1m: 0.1,
        cacheWritePricePer1m: 2.5,
        cacheWrite1hPricePer1m: 4,
        batchCacheReadPricePer1m: null,
        batchCacheWritePricePer1m: null,
        batchCacheWrite1hPricePer1m: null,
      }),
      null,
      batch,
    );
    expect(s).toMatchObject({
      mode: 'batch',
      inputPricePer1m: 1,
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
      // 2 x the batch input rate by the documented rule, never the synchronous 4.
      cacheWrite1hPricePer1m: 2,
      cacheWrite1hBasis: 'documented_rule',
    });
  });

  it('batch: the native-family row supplies its own batch cache rates with its own pair', () => {
    const native = row({ id: 'v-native' });
    const exactNoPair = row({
      id: 'v-exact',
      batchInputPricePer1m: null,
      batchOutputPricePer1m: null,
      batchCacheReadPricePer1m: null,
      batchCacheWritePricePer1m: null,
      batchCacheWrite1hPricePer1m: null,
    });
    const s = resolveModelPrice(input, exactNoPair, native, batch);
    expect(s).toMatchObject({
      priceVersionId: 'v-native',
      source: 'native_family',
      cacheReadPricePer1m: 0.05,
      cacheWritePricePer1m: 1.25,
    });
  });

  it('batch: the twin path carries the twin listed cache rates with a null 1-hour rate', () => {
    const s = resolveModelPrice(input, null, null, {
      mode: 'batch',
      listedBatchInputPricePer1m: 1.5,
      listedBatchOutputPricePer1m: 7.5,
      listedBatchCacheReadPricePer1m: 0.075,
      listedBatchCacheWritePricePer1m: 1.875,
    });
    expect(s).toMatchObject({
      source: 'listed',
      priceVersionId: null,
      mode: 'batch',
      inputPricePer1m: 1.5,
      outputPricePer1m: 7.5,
      cacheReadPricePer1m: 0.075,
      cacheWritePricePer1m: 1.875,
      cacheWrite1hPricePer1m: null,
    });
  });

  it('batch: the twin path with no listed cache rates carries null, and a catalog pair never takes the twin rates', () => {
    const bare = resolveModelPrice(input, null, null, {
      mode: 'batch',
      listedBatchInputPricePer1m: 1.5,
      listedBatchOutputPricePer1m: 7.5,
    });
    expect(bare).toMatchObject({
      source: 'listed',
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
      cacheWrite1hPricePer1m: null,
    });
    // The catalog row wins and its snapshot carries ITS cache rates, not the twin's.
    const mixed = resolveModelPrice(input, row({ batchCacheReadPricePer1m: null }), null, {
      mode: 'batch',
      listedBatchInputPricePer1m: 1.5,
      listedBatchOutputPricePer1m: 7.5,
      listedBatchCacheReadPricePer1m: 0.075,
      listedBatchCacheWritePricePer1m: 1.875,
    });
    expect(mixed).toMatchObject({ source: 'bundled', priceVersionId: 'v-ant' });
    expect(mixed?.cacheReadPricePer1m).toBeNull();
  });

  it('batch: the twin cache rates need the twin pair (no pair, no snapshot)', () => {
    expect(
      resolveModelPrice(input, null, null, {
        mode: 'batch',
        listedBatchCacheReadPricePer1m: 0.075,
        listedBatchCacheWritePricePer1m: 1.875,
      }),
    ).toBeNull();
  });

  it('sync: the catalog and native-family snapshots carry the row 1-hour write rate', () => {
    const exact = resolveModelPrice(input, row(), null);
    expect(exact).toMatchObject({
      source: 'bundled',
      mode: 'sync',
      cacheReadPricePer1m: 0.1,
      cacheWritePricePer1m: 2.5,
      cacheWrite1hPricePer1m: 4,
    });
    const native = resolveModelPrice(input, null, row({ id: 'v-native' }));
    expect(native).toMatchObject({
      source: 'native_family',
      priceVersionId: 'v-native',
      cacheWrite1hPricePer1m: 4,
    });
    // A row with no 1-hour rate is null, never the default-TTL rate.
    const none = resolveModelPrice(input, row({ cacheWrite1hPricePer1m: null }), null);
    expect(none?.cacheWrite1hPricePer1m).toBeNull();
  });

  it('sync: the listed snapshot carries the listed cache rates and a null 1-hour rate', () => {
    const s = resolveModelPrice(
      {
        ...input,
        listedInputPricePer1m: 4,
        listedOutputPricePer1m: 16,
        listedCacheReadPricePer1m: 0.4,
        listedCacheWritePricePer1m: 5,
      },
      null,
      null,
    );
    expect(s).toMatchObject({
      source: 'listed',
      priceVersionId: null,
      mode: 'sync',
      inputPricePer1m: 4,
      outputPricePer1m: 16,
      cacheReadPricePer1m: 0.4,
      cacheWritePricePer1m: 5,
      cacheWrite1hPricePer1m: null,
    });
    // Each is null when the provider listed none.
    const bare = resolveModelPrice(
      { ...input, listedInputPricePer1m: 4, listedOutputPricePer1m: 16 },
      null,
      null,
    );
    expect(bare).toMatchObject({
      source: 'listed',
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
      cacheWrite1hPricePer1m: null,
    });
  });

  it('sync: listed cache rates never leak into a catalog, model-own or local snapshot', () => {
    const withListedCache: PriceResolutionInput = {
      ...input,
      listedInputPricePer1m: 4,
      listedOutputPricePer1m: 16,
      listedCacheReadPricePer1m: 0.4,
      listedCacheWritePricePer1m: 5,
    };
    // Catalog wins: its own rates, not the listed ones.
    const cat = resolveModelPrice(withListedCache, row({ cacheReadPricePer1m: null }), null);
    expect(cat).toMatchObject({ source: 'bundled', cacheReadPricePer1m: null });
    const own = resolveModelPrice(
      {
        ...withListedCache,
        providerKind: 'custom',
        modelInputPricePer1m: 1,
        modelOutputPricePer1m: 2,
      },
      null,
      null,
    );
    expect(own).toMatchObject({
      source: 'model',
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
      cacheWrite1hPricePer1m: null,
    });
    const local = resolveModelPrice({ ...withListedCache, providerKind: 'local' }, null, null);
    expect(local).toMatchObject({
      source: 'local',
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
      cacheWrite1hPricePer1m: null,
    });
  });

  it('a listed cache rate without a listed pair is not used (a half listed price stays unknown)', () => {
    expect(
      resolveModelPrice(
        { ...input, listedCacheReadPricePer1m: 0.4, listedCacheWritePricePer1m: 5 },
        null,
        null,
      ),
    ).toBeNull();
  });
});

/** add-bridge-cache-policy task 2.4 (decision U8): Anthropic's documented 1-hour batch write
 * rate, computed for the exact `anthropic:` row that states none, and for nothing else. */
describe('resolveModelPrice — the documented 1-hour batch write rule (add-bridge-cache-policy)', () => {
  const VALID_FROM = new Date('2026-11-25T00:00:00Z');
  const row = (over: Partial<ModelPriceRow> = {}): ModelPriceRow =>
    catalogRow({
      id: 'v-ant',
      modelKey: 'anthropic:claude-sonnet-5-5',
      inputPricePer1m: 2,
      outputPricePer1m: 10,
      cacheReadPricePer1m: 0.1,
      cacheWritePricePer1m: 2.5,
      cacheWrite1hPricePer1m: 4,
      batchInputPricePer1m: 1,
      batchOutputPricePer1m: 5,
      source: 'refresh',
      validFrom: VALID_FROM,
      ...over,
    });
  const input: PriceResolutionInput = {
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
  const batch = { mode: 'batch' } as const;
  /** The two facts under test, and nothing else. */
  const oneHour = (s: ReturnType<typeof resolveModelPrice>) => ({
    rate: s?.cacheWrite1hPricePer1m,
    basis: s?.cacheWrite1hBasis,
  });
  const NONE = { rate: null, basis: null };

  it("(i) computes 2 x the batch input rate, labelled, keeping the row's own provenance", () => {
    const s = resolveModelPrice(input, row(), null, batch);
    expect(oneHour(s)).toEqual({ rate: 2, basis: 'documented_rule' });
    expect(s).toMatchObject({ source: 'refresh', priceVersionId: 'v-ant', validFrom: VALID_FROM });
  });

  it('(ii) a figure the row states always wins, an override included, with no basis', () => {
    for (const source of ['refresh', 'bundled', 'manual']) {
      const s = resolveModelPrice(
        input,
        row({ batchCacheWrite1hPricePer1m: 3, source }),
        null,
        batch,
      );
      expect(oneHour(s)).toEqual({ rate: 3, basis: null });
    }
    // A stated 0 is a figure, not an absence.
    const free = resolveModelPrice(input, row({ batchCacheWrite1hPricePer1m: 0 }), null, batch);
    expect(oneHour(free)).toEqual({ rate: 0, basis: null });
  });

  it("(iii) applies to an override's own batch input when the override states no 1-hour figure", () => {
    const s = resolveModelPrice(
      input,
      row({ source: 'manual', batchInputPricePer1m: 0.6, batchOutputPricePer1m: 3 }),
      null,
      batch,
    );
    expect(oneHour(s)).toEqual({ rate: 1.2, basis: 'documented_rule' });
    expect(s?.source).toBe('manual');
  });

  it('(iv) a row with no batch pair gives no snapshot and never a 1-hour rate', () => {
    const noPair = row({ batchInputPricePer1m: null, batchOutputPricePer1m: null });
    expect(resolveModelPrice(input, noPair, null, batch)).toBeNull();
    const twin = resolveModelPrice(input, noPair, null, {
      mode: 'batch',
      listedBatchInputPricePer1m: 1.5,
      listedBatchOutputPricePer1m: 7.5,
    });
    expect(twin?.source).toBe('listed');
    expect(oneHour(twin)).toEqual(NONE);
  });

  it('(v) no other family gets the rule', () => {
    for (const modelKey of [
      'openai:gpt-6.2-sol',
      'bedrock_converse:anthropic.claude-sonnet-5-5',
      'openrouter:anthropic/claude-sonnet-5-5',
      'vertex_ai-anthropic_models:claude-sonnet-5-5',
    ]) {
      const s = resolveModelPrice(input, row({ modelKey }), null, batch);
      expect(s?.mode).toBe('batch');
      expect(oneHour(s)).toEqual(NONE);
    }
  });

  it('(vi) a native-family snapshot and a listed twin never get the rule', () => {
    const exactNoPair = row({
      id: 'v-exact',
      modelKey: 'openrouter:anthropic/claude-sonnet-5-5',
      batchInputPricePer1m: null,
      batchOutputPricePer1m: null,
    });
    const native = resolveModelPrice(input, exactNoPair, row(), batch);
    expect(native?.source).toBe('native_family');
    expect(oneHour(native)).toEqual(NONE);
    // A native row's OWN figure is still its own.
    const sourced = resolveModelPrice(
      input,
      exactNoPair,
      row({ batchCacheWrite1hPricePer1m: 3 }),
      batch,
    );
    expect(oneHour(sourced)).toEqual({ rate: 3, basis: null });
    const listed = resolveModelPrice(input, null, null, {
      mode: 'batch',
      listedBatchInputPricePer1m: 1,
      listedBatchOutputPricePer1m: 5,
    });
    expect(listed?.source).toBe('listed');
    expect(oneHour(listed)).toEqual(NONE);
  });

  it('(vii) the synchronous mode never computes, and copies a stated figure untouched', () => {
    const none = resolveModelPrice(input, row({ cacheWrite1hPricePer1m: null }), null);
    expect(none?.mode).toBe('sync');
    expect(oneHour(none)).toEqual(NONE);
    expect(oneHour(resolveModelPrice(input, row(), null))).toEqual({ rate: 4, basis: null });
    expect(oneHour(resolveModelPrice(input, null, row()))).toEqual({ rate: 4, basis: null });
  });

  it('(viii) no other rate is derived: each stays null when the row lacks it', () => {
    const s = resolveModelPrice(
      input,
      row({
        cacheWrite1hPricePer1m: null,
        batchCacheReadPricePer1m: null,
        batchCacheWritePricePer1m: null,
      }),
      null,
      batch,
    );
    expect(s).toMatchObject({
      inputPricePer1m: 1,
      outputPricePer1m: 5,
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
      cacheWrite1hPricePer1m: 2,
    });
    // The output rate is never computed either: half a pair resolves nothing.
    expect(resolveModelPrice(input, row({ batchOutputPricePer1m: null }), null, batch)).toBeNull();
  });

  it('(x) golden: Claude Sonnet 5.5 at a 1/5 batch pair writes for one hour at 2', () => {
    const s = resolveModelPrice(
      input,
      row({ batchCacheReadPricePer1m: 0.05, batchCacheWritePricePer1m: 1.25 }),
      null,
      batch,
    );
    expect(s).toMatchObject({
      inputPricePer1m: 1,
      outputPricePer1m: 5,
      cacheReadPricePer1m: 0.05,
      cacheWritePricePer1m: 1.25,
      cacheWrite1hPricePer1m: 2,
      cacheWrite1hBasis: 'documented_rule',
      isFree: false,
    });
  });
});

describe('resolveModelPrice — plan and billing-mode rungs (stop-pricing-subscriptions D1, D13)', () => {
  const base: PriceResolutionInput = {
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
  const exact = catalogRow({ id: 'v-exact', cacheWrite1hPricePer1m: 6, cacheWritePricePer1m: 3 });
  const native = catalogRow({
    id: 'v-native',
    modelKey: 'minimax:minimax-m3',
    inputPricePer1m: 0.3,
    outputPricePer1m: 1.2,
    source: 'refresh',
  });
  const listed: Partial<PriceResolutionInput> = {
    listedInputPricePer1m: 3,
    listedOutputPricePer1m: 15,
    listedCacheReadPricePer1m: 0.3,
    listedCacheWritePricePer1m: 3.75,
  };
  const own: Partial<PriceResolutionInput> = {
    modelInputPricePer1m: 5,
    modelOutputPricePer1m: 12,
  };

  /** The fixed zero snapshots, spelled out field by field: a field added to `PriceSnapshot`, or a
   * rate that drifts to null, fails here. */
  const zero = {
    priceVersionId: null,
    modelKey: null,
    inputPricePer1m: 0,
    outputPricePer1m: 0,
    cacheReadPricePer1m: 0,
    cacheWritePricePer1m: 0,
    cacheWrite1hPricePer1m: 0,
    cacheWrite1hBasis: null,
    validFrom: null,
    mode: 'sync',
  } as const;
  const INCLUDED = { ...zero, isFree: false, source: 'included' } as const;
  const PROVIDER_FREE = { ...zero, isFree: true, source: 'provider' } as const;

  describe('rung 1: a subscription provider is included, before every other rung', () => {
    const sub = { ...base, providerKind: 'subscription' };

    it.each([
      ['an exact catalog row', sub, exact, null],
      ['only a native-family row', sub, null, native],
      ['only a captured listed price', { ...sub, ...listed }, null, null],
      ['a model-own price', { ...sub, ...own }, null, null],
      ['a stale model-own price beside an exact catalog row', { ...sub, ...own }, exact, native],
      ['a free model-own price', { ...sub, ...own, modelIsFree: true }, exact, null],
      ['every source at once', { ...sub, ...own, ...listed }, exact, native],
      ['nothing at all', sub, null, null],
    ] as const)('%s resolves to the included snapshot', (_label, input, row, nativeRow) => {
      expect(resolveModelPrice(input, row, nativeRow)).toEqual(INCLUDED);
    });

    it('is the same snapshot with the mode stated, and is a fresh object each call', () => {
      const a = resolveModelPrice(sub, exact, null, { mode: 'sync' });
      const b = resolveModelPrice(sub, exact, null);
      expect(a).toEqual(INCLUDED);
      expect(b).toEqual(INCLUDED);
      expect(a).not.toBe(b);
    });

    it('is never an estimate-source and never the free state', () => {
      const snap = resolveModelPrice(sub, exact, null);
      expect(snap?.isFree).toBe(false);
      expect(snap?.source).not.toBe('native_family');
      expect(snap?.source).not.toBe('listed');
    });

    it('a billing mode on a subscription provider changes nothing', () => {
      for (const billingMode of ['flat_rate', 'free', 'per_token', 'bogus', null]) {
        expect(resolveModelPrice({ ...sub, billingMode }, exact, null)).toEqual(INCLUDED);
      }
    });

    it('a catalog row that changes its rates never changes the included snapshot', () => {
      const repriced = catalogRow({ id: 'v-later', inputPricePer1m: 999, outputPricePer1m: 999 });
      expect(resolveModelPrice(sub, repriced, null)).toEqual(INCLUDED);
    });
  });

  describe('rung 4: a custom provider is billed per its billing mode', () => {
    const custom = { ...base, providerKind: 'custom' };

    it.each([
      ['an exact catalog row', custom, exact, null],
      ['only a native-family row', custom, null, native],
      ['only a captured listed price', { ...custom, ...listed }, null, null],
      ['nothing at all', custom, null, null],
    ] as const)('flat_rate with %s is the included snapshot', (_label, input, row, nativeRow) => {
      expect(resolveModelPrice({ ...input, billingMode: 'flat_rate' }, row, nativeRow)).toEqual(
        INCLUDED,
      );
    });

    it.each([
      ['an exact catalog row', custom, exact, null],
      ['only a native-family row', custom, null, native],
      ['only a captured listed price', { ...custom, ...listed }, null, null],
      ['nothing at all', custom, null, null],
    ] as const)(
      'free with %s is the provider-free snapshot, never the catalog price',
      (_label, input, row, nativeRow) => {
        expect(resolveModelPrice({ ...input, billingMode: 'free' }, row, nativeRow)).toEqual(
          PROVIDER_FREE,
        );
      },
    );

    it("a model's own price beats the billing mode (a per-model statement wins)", () => {
      for (const billingMode of ['flat_rate', 'free']) {
        const snap = resolveModelPrice({ ...custom, ...own, billingMode }, exact, null);
        expect(snap).toMatchObject({
          source: 'model',
          inputPricePer1m: 5,
          outputPricePer1m: 12,
          isFree: false,
        });
      }
      // A per-model Free tick is a model-own 0/0 price with isFree: still the model's word.
      const ticked = resolveModelPrice(
        {
          ...custom,
          modelInputPricePer1m: 0,
          modelOutputPricePer1m: 0,
          modelIsFree: true,
          billingMode: 'flat_rate',
        },
        exact,
        null,
      );
      expect(ticked).toMatchObject({ source: 'model', isFree: true });
    });

    it('a sibling with no own price still resolves from the billing mode', () => {
      const withOwn = { ...custom, ...own, billingMode: 'flat_rate' };
      const sibling = { ...custom, billingMode: 'flat_rate' };
      expect(resolveModelPrice(withOwn, exact, null)?.source).toBe('model');
      expect(resolveModelPrice(sibling, exact, null)).toEqual(INCLUDED);
    });

    it('a half model-own price (one rate null) is not a price: the billing mode decides', () => {
      const half = { ...custom, modelInputPricePer1m: 5, billingMode: 'flat_rate' };
      expect(resolveModelPrice(half, exact, null)).toEqual(INCLUDED);
    });

    it('per_token, an absent mode, null and any unrecognised string fall through to the catalog', () => {
      const before = resolveModelPrice(custom, exact, native);
      expect(before).toMatchObject({ source: 'bundled', priceVersionId: 'v-exact' });
      for (const billingMode of ['per_token', undefined, null, '', 'bogus', 'FLAT_RATE', 'free ']) {
        const input = billingMode === undefined ? custom : { ...custom, billingMode };
        expect(resolveModelPrice(input, exact, native)).toEqual(before);
        expect(resolveModelPrice(input, null, native)?.source).toBe('native_family');
        expect(resolveModelPrice({ ...input, ...listed }, null, null)?.source).toBe('listed');
        expect(resolveModelPrice(input, null, null)).toBeNull();
      }
    });

    it('the resolver never returns a fourth state for a billing mode', () => {
      const sources = new Set<string>();
      for (const billingMode of ['per_token', 'flat_rate', 'free', 'bogus', null, undefined]) {
        const input = billingMode === undefined ? custom : { ...custom, billingMode };
        const snap = resolveModelPrice(input, exact, native);
        if (snap !== null) sources.add(snap.source);
      }
      expect([...sources].sort()).toEqual(['bundled', 'included', 'provider']);
    });
  });

  describe('a billing mode is consulted for a custom provider only', () => {
    it.each(['flat_rate', 'free'])(
      '%s on an api_key provider still resolves from the catalog',
      (billingMode) => {
        const input = { ...base, billingMode };
        expect(resolveModelPrice(input, exact, null)).toEqual(resolveModelPrice(base, exact, null));
        expect(resolveModelPrice(input, null, native)?.source).toBe('native_family');
        expect(resolveModelPrice({ ...input, ...listed }, null, null)?.source).toBe('listed');
        expect(resolveModelPrice(input, null, null)).toBeNull();
      },
    );

    it.each(['flat_rate', 'free'])(
      '%s on a local provider is still free, source local',
      (billingMode) => {
        const local = { ...base, providerKind: 'local' };
        const snap = resolveModelPrice({ ...local, billingMode }, exact, null);
        expect(snap).toEqual(resolveModelPrice(local, exact, null));
        expect(snap).toMatchObject({ source: 'local', isFree: true });
        // local keeps its null cache rates: the zero cache rates belong to the two new snapshots.
        expect(snap?.cacheReadPricePer1m).toBeNull();
      },
    );

    it('a model-own price on a local provider still wins over local-free, billing mode or not', () => {
      const snap = resolveModelPrice(
        { ...base, providerKind: 'local', ...own, billingMode: 'free' },
        null,
        null,
      );
      expect(snap?.source).toBe('model');
    });
  });

  describe('batch mode', () => {
    const batchRow = catalogRow({
      id: 'v-batch',
      batchInputPricePer1m: 1.25,
      batchOutputPricePer1m: 5,
    });
    const batchNative = catalogRow({
      id: 'v-batch-native',
      modelKey: 'minimax:minimax-m3',
      batchInputPricePer1m: 0.5,
      batchOutputPricePer1m: 2,
    });
    const twin = {
      mode: 'batch',
      listedBatchInputPricePer1m: 5,
      listedBatchOutputPricePer1m: 25,
    } as const;

    it('a subscription resolves to null, whatever the catalog pair or the twin offers', () => {
      const sub = { ...base, providerKind: 'subscription' };
      expect(resolveModelPrice(sub, batchRow, null, { mode: 'batch' })).toBeNull();
      expect(resolveModelPrice(sub, null, batchNative, { mode: 'batch' })).toBeNull();
      expect(resolveModelPrice(sub, null, null, twin)).toBeNull();
      expect(resolveModelPrice(sub, batchRow, batchNative, twin)).toBeNull();
      // ...and neither a model-own price nor a stale one makes it a number.
      expect(resolveModelPrice({ ...sub, ...own }, batchRow, null, twin)).toBeNull();
      // while the very same inputs for an api_key provider are priced, so the null is the rung.
      expect(resolveModelPrice(base, batchRow, null, { mode: 'batch' })).toMatchObject({
        source: 'bundled',
        mode: 'batch',
        inputPricePer1m: 1.25,
      });
    });

    it('never reads the billing mode for a custom provider: the batch result does not change', () => {
      const custom = { ...base, providerKind: 'custom' };
      const shapes = [
        [batchRow, null, { mode: 'batch' }],
        [null, batchNative, { mode: 'batch' }],
        [catalogRow(), null, twin],
        [null, null, { mode: 'batch' }],
      ] as const;
      for (const [row, nativeRow, opts] of shapes) {
        const baseline = resolveModelPrice(custom, row, nativeRow, opts);
        for (const billingMode of ['flat_rate', 'free', 'per_token', 'bogus']) {
          const snap = resolveModelPrice({ ...custom, billingMode }, row, nativeRow, opts);
          expect(snap).toEqual(baseline);
          expect(snap?.source).not.toBe('included');
          expect(snap?.source).not.toBe('provider');
        }
      }
      // A custom flat_rate provider with a catalog pair is priced from the pair, as before.
      expect(
        resolveModelPrice({ ...custom, billingMode: 'flat_rate' }, batchRow, null, {
          mode: 'batch',
        }),
      ).toMatchObject({ source: 'bundled', mode: 'batch', inputPricePer1m: 1.25 });
    });
  });

  describe('every other resolution is byte-identical to before', () => {
    it('pins the full shape of each pre-existing snapshot', () => {
      expect(resolveModelPrice(base, exact, null)).toEqual({
        priceVersionId: 'v-exact',
        modelKey: 'openai:gpt-4o',
        inputPricePer1m: 2.5,
        outputPricePer1m: 10,
        cacheReadPricePer1m: 1.25,
        cacheWritePricePer1m: 3,
        cacheWrite1hPricePer1m: 6,
        cacheWrite1hBasis: null,
        isFree: false,
        source: 'bundled',
        validFrom: exact.validFrom,
        mode: 'sync',
      });
      expect(resolveModelPrice({ ...base, providerKind: 'local' }, null, null)).toEqual({
        priceVersionId: null,
        modelKey: null,
        inputPricePer1m: 0,
        outputPricePer1m: 0,
        cacheReadPricePer1m: null,
        cacheWritePricePer1m: null,
        cacheWrite1hPricePer1m: null,
        cacheWrite1hBasis: null,
        isFree: true,
        source: 'local',
        validFrom: null,
        mode: 'sync',
      });
      expect(resolveModelPrice({ ...base, providerKind: 'custom', ...own }, null, null)).toEqual({
        priceVersionId: null,
        modelKey: null,
        inputPricePer1m: 5,
        outputPricePer1m: 12,
        cacheReadPricePer1m: null,
        cacheWritePricePer1m: null,
        cacheWrite1hPricePer1m: null,
        cacheWrite1hBasis: null,
        isFree: false,
        source: 'model',
        validFrom: null,
        mode: 'sync',
      });
      expect(resolveModelPrice({ ...base, ...listed }, null, null)).toEqual({
        priceVersionId: null,
        modelKey: null,
        inputPricePer1m: 3,
        outputPricePer1m: 15,
        cacheReadPricePer1m: 0.3,
        cacheWritePricePer1m: 3.75,
        cacheWrite1hPricePer1m: null,
        cacheWrite1hBasis: null,
        isFree: false,
        source: 'listed',
        validFrom: null,
        mode: 'sync',
      });
    });

    it('a billing mode of any value never changes a non-custom, non-subscription kind', () => {
      const shapes = [
        [exact, null, {}],
        [null, native, {}],
        [null, null, listed],
        [exact, native, own],
        [null, null, {}],
      ] as const;
      for (const kind of ['api_key', 'local', 'bogus-kind']) {
        for (const [row, nativeRow, extra] of shapes) {
          const plain = { ...base, providerKind: kind, ...extra };
          const baseline = resolveModelPrice(plain, row, nativeRow);
          for (const billingMode of ['flat_rate', 'free', 'per_token', 'bogus', null]) {
            expect(resolveModelPrice({ ...plain, billingMode }, row, nativeRow)).toEqual(baseline);
          }
        }
      }
    });

    it('an unknown kind is not a subscription: it resolves from the catalog, as before', () => {
      expect(
        resolveModelPrice({ ...base, providerKind: 'Subscription' }, exact, null),
      ).toMatchObject({
        source: 'bundled',
      });
      expect(
        resolveModelPrice({ ...base, providerKind: 'subscription ' }, exact, null),
      ).toMatchObject({
        source: 'bundled',
      });
    });
  });
});
