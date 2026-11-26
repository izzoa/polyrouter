// add-provider-price-sync-and-edit — golden cases for the OpenRouter-style per-model
// `pricing` extension that `parseModelList` surfaces as a per-1M USD DISPLAY estimate.
// Invariant: this is display only, never billing (cost comes from the bundled catalog).
import { parseModelList } from './http-adapter';

// A representative OpenRouter `/models` page (per-token USD as decimal strings). Field
// names mirror the live endpoint; verify against it if OpenRouter changes the shape.
const OPENROUTER_PAGE = {
  data: [
    {
      id: 'moonshotai/kimi-k3',
      name: 'MoonshotAI: Kimi K3',
      pricing: { prompt: '0.000003', completion: '0.000015', request: '0', image: '0' },
    },
    {
      id: 'meta/muse-spark-1.1:free',
      name: 'Meta: Muse Spark (free)',
      pricing: { prompt: '0', completion: '0', request: '0', image: '0' },
    },
    {
      // zero token rates but a non-zero per-request charge → $0 but NOT free
      id: 'vendor/metered-x',
      name: 'Vendor: Metered X',
      pricing: { prompt: '0', completion: '0', request: '0.01', image: '0' },
    },
    {
      // malformed price → whole pricing block omitted, id still parsed
      id: 'vendor/broken',
      name: 'Vendor: Broken',
      pricing: { prompt: 'n/a', completion: '0.00001' },
    },
    { id: 'vendor/no-pricing', name: 'Vendor: No Pricing' },
  ],
};

describe('parseModelList — provider-listed pricing (display estimate)', () => {
  const byId = (id: string) => parseModelList(OPENROUTER_PAGE).find((m) => m.id === id);

  it('scales per-token USD strings to per-1M USD exactly', () => {
    expect(byId('moonshotai/kimi-k3')?.pricing).toEqual({
      inputPricePer1m: 3,
      outputPricePer1m: 15,
    });
  });

  it('normalizes ×1e6 float noise at the boundary (never stores $0.19999999999999998)', () => {
    // 0.0000002 × 1e6 = 0.19999999999999998 in float64 — the stored estimate must be
    // the clean value the provider actually lists.
    const page = {
      data: [
        {
          id: 'tencent/hy3',
          pricing: { prompt: '0.0000002', completion: '0.0000008' },
        },
      ],
    };
    expect(parseModelList(page).find((m) => m.id === 'tencent/hy3')?.pricing).toEqual({
      inputPricePer1m: 0.2,
      outputPricePer1m: 0.8,
    });
  });

  it('marks isFree only when every listed monetary dimension is zero', () => {
    expect(byId('meta/muse-spark-1.1:free')?.pricing).toEqual({
      inputPricePer1m: 0,
      outputPricePer1m: 0,
      isFree: true,
    });
  });

  it('does NOT mark free when a non-token charge is non-zero (shows $0, not free)', () => {
    expect(byId('vendor/metered-x')?.pricing).toEqual({
      inputPricePer1m: 0,
      outputPricePer1m: 0,
    });
    expect(byId('vendor/metered-x')?.pricing?.isFree).toBeUndefined();
  });

  it('omits the pricing block on a malformed rate but keeps the model', () => {
    const m = byId('vendor/broken');
    expect(m).toBeDefined();
    expect(m?.pricing).toBeUndefined();
  });

  it('leaves pricing absent when the endpoint carries none (native OpenAI/Anthropic)', () => {
    expect(byId('vendor/no-pricing')?.pricing).toBeUndefined();
    // a bare OpenAI-style list is completely unaffected
    const plain = parseModelList({ data: [{ id: 'gpt-x' }, { id: 'gpt-y' }] });
    expect(plain.every((m) => m.pricing === undefined)).toBe(true);
  });

  it('ignores a negative rate (omits the block, never a wrong number)', () => {
    const out = parseModelList({
      data: [{ id: 'neg', pricing: { prompt: '-0.01', completion: '0.01' } }],
    });
    expect(out[0]?.pricing).toBeUndefined();
  });

  it('omits the block when per-1M scaling overflows to Infinity', () => {
    const out = parseModelList({
      data: [{ id: 'huge', pricing: { prompt: '1e308', completion: '0.01' } }],
    });
    expect(out[0]?.pricing).toBeUndefined();
  });
});

// add-batch-cache-pricing — the per-token cache-read / cache-write rates an OpenRouter
// entry lists (`input_cache_read` / `input_cache_write`) join the same DISPLAY estimate,
// per rate: a bad cache rate omits only itself, never the block. The shapes below mirror
// the pricing object documented at https://openrouter.ai/docs/guides/overview/models
// (accessed 2026-11-25), including the optional conditional `overrides` list.
describe('parseModelList — provider-listed cache rates (per-rate, never costing the block)', () => {
  const one = (pricing: Record<string, unknown>) =>
    parseModelList({ data: [{ id: 'vendor/cached', pricing }] })[0]?.pricing;

  it('parses the listed cache rates to per-1M USD alongside input/output', () => {
    expect(
      one({
        prompt: '0.000002',
        completion: '0.00001',
        input_cache_read: '0.0000001',
        input_cache_write: '0.0000025',
      }),
    ).toEqual({
      inputPricePer1m: 2,
      outputPricePer1m: 10,
      cacheReadPricePer1m: 0.1,
      cacheWritePricePer1m: 2.5,
    });
  });

  it('normalizes ×1e6 float noise on a cache rate as it does on input/output', () => {
    // 0.0000002 × 1e6 = 0.19999999999999998 in float64 — the stored cache rate must be
    // the clean value the provider lists, exactly as for input/output.
    expect(
      one({
        prompt: '0.000001',
        completion: '0.000002',
        input_cache_read: '0.0000002',
        input_cache_write: '0.0000003',
      }),
    ).toEqual({
      inputPricePer1m: 1,
      outputPricePer1m: 2,
      cacheReadPricePer1m: 0.2,
      cacheWritePricePer1m: 0.3,
    });
  });

  it('accepts a cache rate sent as a JSON number as well as a decimal string', () => {
    expect(one({ prompt: 0.000002, completion: 0.00001, input_cache_read: 0.0000001 })).toEqual({
      inputPricePer1m: 2,
      outputPricePer1m: 10,
      cacheReadPricePer1m: 0.1,
    });
  });

  it('omits a listed cache rate that is missing, leaving the rest of the block intact', () => {
    expect(
      one({ prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000001' }),
    ).toEqual({ inputPricePer1m: 2, outputPricePer1m: 10, cacheReadPricePer1m: 0.1 });
    expect(one({ prompt: '0.000002', completion: '0.00001' })).toEqual({
      inputPricePer1m: 2,
      outputPricePer1m: 10,
    });
  });

  it.each([
    ['non-numeric', 'n/a'],
    ['empty', ''],
    ['negative', '-0.0000025'],
    ['overflowing the ×1e6 scaling', '1e308'],
    ['a non-scalar', { rate: 1 }],
  ])('omits a %s input_cache_write alone — input, output and the read rate survive', (_n, bad) => {
    expect(
      one({
        prompt: '0.000002',
        completion: '0.00001',
        input_cache_read: '0.0000001',
        input_cache_write: bad,
      }),
    ).toEqual({ inputPricePer1m: 2, outputPricePer1m: 10, cacheReadPricePer1m: 0.1 });
  });

  it.each([
    ['non-numeric', 'n/a'],
    ['negative', '-0.0000001'],
  ])('omits a %s input_cache_read alone — the write rate survives', (_n, bad) => {
    expect(
      one({
        prompt: '0.000002',
        completion: '0.00001',
        input_cache_read: bad,
        input_cache_write: '0.0000025',
      }),
    ).toEqual({ inputPricePer1m: 2, outputPricePer1m: 10, cacheWritePricePer1m: 2.5 });
  });

  it('keeps a bad cache rate from affecting the input/output rates or dropping the block', () => {
    // A malformed cache rate must never be a reason to lose the entry's pricing —
    // the opposite of a malformed prompt/completion, which omits the whole block.
    const out = parseModelList({
      data: [
        {
          id: 'vendor/cached',
          pricing: {
            prompt: '0.000003',
            completion: '0.000015',
            input_cache_read: 'oops',
            input_cache_write: '-1',
          },
        },
      ],
    });
    expect(out[0]?.id).toBe('vendor/cached');
    expect(out[0]?.pricing).toEqual({ inputPricePer1m: 3, outputPricePer1m: 15 });
  });

  it('still omits the whole block when input/output cannot resolve, whatever the cache rates', () => {
    expect(
      one({ prompt: 'n/a', completion: '0.00001', input_cache_read: '0.0000001' }),
    ).toBeUndefined();
  });

  it('ignores a conditional `overrides` entry that lists other rates', () => {
    expect(
      one({
        prompt: '0.0000025',
        completion: '0.00001',
        input_cache_read: '0.00000025',
        input_cache_write: '0.00000313',
        overrides: [
          {
            min_prompt_tokens: 200000,
            prompt: '0.000005',
            completion: '0.00002',
            input_cache_read: '0.0000005',
            input_cache_write: '0.00000625',
          },
        ],
      }),
    ).toEqual({
      inputPricePer1m: 2.5,
      outputPricePer1m: 10,
      cacheReadPricePer1m: 0.25,
      cacheWritePricePer1m: 3.13,
    });
  });

  it('is unchanged for an entry that lists no cache rates (the pre-existing shape)', () => {
    const out = parseModelList(OPENROUTER_PAGE).find((m) => m.id === 'moonshotai/kimi-k3');
    expect(out?.pricing).toEqual({ inputPricePer1m: 3, outputPricePer1m: 15 });
    expect(out?.pricing).not.toHaveProperty('cacheReadPricePer1m');
    expect(out?.pricing).not.toHaveProperty('cacheWritePricePer1m');
  });

  it('keeps isFree for an all-zero entry that includes zero cache rates', () => {
    expect(
      one({
        prompt: '0',
        completion: '0',
        request: '0',
        image: '0',
        input_cache_read: '0',
        input_cache_write: '0',
      }),
    ).toEqual({
      inputPricePer1m: 0,
      outputPricePer1m: 0,
      cacheReadPricePer1m: 0,
      cacheWritePricePer1m: 0,
      isFree: true,
    });
  });

  it('does not mark free when a cache rate is non-zero (freeness needs every dimension zero)', () => {
    const p = one({
      prompt: '0',
      completion: '0',
      input_cache_read: '0',
      input_cache_write: '0.0000025',
    });
    expect(p).toEqual({
      inputPricePer1m: 0,
      outputPricePer1m: 0,
      cacheReadPricePer1m: 0,
      cacheWritePricePer1m: 2.5,
    });
    expect(p?.isFree).toBeUndefined();
  });
});
