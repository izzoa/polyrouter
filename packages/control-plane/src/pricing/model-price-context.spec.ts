/** The shared catalog context: the capability ladder and the bulk price lookup
 * both surfaces resolve through (honest-model-capabilities). */

import {
  deriveModelKey,
  deriveNativeFamilyKey,
  resolveModelPrice,
  type ModelPriceRow,
  type ModelRow,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import {
  loadPriceContext,
  toEffectiveCapabilities,
  toEffectivePrice,
  type EffectivePrice,
} from './model-price-context';

// A pass-through spy on the shared resolver: it records which listed cache rates
// `toEffectivePrice` hands the resolver, so the "never the model's own" and "never
// borrowed" cases can be asserted on the INPUT as well as on the returned rates. The
// real resolver still runs.
const mockResolverCalls: Parameters<
  typeof import('@polyrouter/shared/server').resolveModelPrice
>[] = [];
jest.mock('@polyrouter/shared/server', () => {
  const actual = jest.requireActual<typeof import('@polyrouter/shared/server')>(
    '@polyrouter/shared/server',
  );
  return {
    ...actual,
    resolveModelPrice: (...args: Parameters<typeof actual.resolveModelPrice>) => {
      mockResolverCalls.push(args);
      return actual.resolveModelPrice(...args);
    },
  };
});

const priceRow = (over: Partial<ModelPriceRow> = {}): ModelPriceRow =>
  ({
    id: 'p1',
    modelKey: 'openai:gpt-4o',
    inputPricePer1m: 2.5,
    outputPricePer1m: 10,
    cacheReadPricePer1m: null,
    cacheWritePricePer1m: null,
    contextWindow: null,
    maxOutputTokens: null,
    supportsTools: null,
    supportsVision: null,
    supportsReasoning: null,
    isFree: false,
    batchInputPricePer1m: null,
    batchOutputPricePer1m: null,
    source: 'bundled',
    validFrom: new Date(0),
    createdAt: new Date(0),
    ...over,
  }) as ModelPriceRow;

describe('toEffectiveCapabilities — the describe ladder', () => {
  it('reports an exact-key row unmarked, carrying an asserted false as a false', () => {
    const caps = toEffectiveCapabilities(
      priceRow({ supportsTools: true, supportsVision: false, contextWindow: 128_000 }),
    );
    expect(caps).toEqual({
      supportsTools: true,
      supportsVision: false,
      contextWindow: 128_000,
      estimated: false,
    });
    // Silence on reasoning is unknown — absent, never rendered as a negative.
    expect(caps).not.toHaveProperty('supportsReasoning');
  });

  it('omits every field when no tier describes the model', () => {
    expect(toEffectiveCapabilities(null)).toEqual({ estimated: false });
    expect(toEffectiveCapabilities(priceRow())).toEqual({ estimated: false });
  });

  it('falls back to the native-family row and marks the result estimated', () => {
    const caps = toEffectiveCapabilities(
      null,
      priceRow({ supportsVision: true, contextWindow: 200_000 }),
    );
    expect(caps).toMatchObject({ supportsVision: true, contextWindow: 200_000, estimated: true });
  });

  it('falls back to the provider-listed claim last, also marked estimated', () => {
    const caps = toEffectiveCapabilities(null, null, {
      supportsTools: true,
      contextWindow: 64_000,
    });
    expect(caps).toMatchObject({ supportsTools: true, contextWindow: 64_000, estimated: true });
  });

  it('never lets a lower tier override a value the exact key states', () => {
    const caps = toEffectiveCapabilities(
      priceRow({ supportsVision: false }),
      priceRow({ supportsVision: true }),
      { supportsVision: true },
    );
    // The catalog says no; neither the adjacent channel nor the provider's own
    // claim may talk it into a yes.
    expect(caps.supportsVision).toBe(false);
    expect(caps.estimated).toBe(false);
  });

  it('descends PER FIELD, so a partial exact row still gets the rest answered', () => {
    const caps = toEffectiveCapabilities(
      priceRow({ supportsTools: true }), // exact key knows tools only
      priceRow({ supportsVision: true }), // native family knows vision
      { supportsReasoning: false }, // the provider claims no reasoning
    );
    expect(caps).toMatchObject({
      supportsTools: true,
      supportsVision: true,
      supportsReasoning: false,
      estimated: true, // something came from below the exact key
    });
  });

  it('treats a null claim field as silence, not as a false', () => {
    const caps = toEffectiveCapabilities(null, null, {
      supportsTools: null,
      supportsVision: false,
    });
    expect(caps).not.toHaveProperty('supportsTools');
    expect(caps.supportsVision).toBe(false);
  });

  it('marks estimated only when a resolved value came from below the exact key', () => {
    // A lower tier that answers NOTHING must not mark an exact-key result.
    expect(toEffectiveCapabilities(priceRow({ supportsTools: true }), priceRow()).estimated).toBe(
      false,
    );
    // …and an all-unknown result is not "estimated" either — it is silent.
    expect(toEffectiveCapabilities(null, priceRow(), {}).estimated).toBe(false);
  });
});

describe('loadPriceContext — one providers read, one catalog read', () => {
  const principal = { userId: 'u1' } as unknown as Principal;
  const BASE = 'https://openrouter.ai/api/v1';
  const EXTERNAL = 'anthropic/claude-sonnet-4-5';

  const model = { id: 'm1', providerId: 'pr1', externalModelId: EXTERNAL } as unknown as ModelRow;
  const provider = { id: 'pr1', baseUrl: BASE, kind: 'openrouter' };

  const makePort = (rows: readonly ModelPriceRow[]) => {
    const calls = { providersList: 0, priceAtMany: 0 };
    const keysSeen: string[][] = [];
    const port = {
      providers: {
        list: () => {
          calls.providersList += 1;
          return Promise.resolve([provider]);
        },
      },
      pricing: {
        priceAtMany: (keys: readonly string[]) => {
          calls.priceAtMany += 1;
          keysSeen.push([...keys]);
          return Promise.resolve(rows.filter((r) => keys.includes(r.modelKey)));
        },
      },
    } as unknown as PersistencePort;
    return { port, calls, keysSeen };
  };

  it('issues exactly one providers read and one catalog read for a model set', async () => {
    const { port, calls } = makePort([]);
    const ctx = await loadPriceContext(port, principal, [model, { ...model, id: 'm2' }]);
    expect(calls).toEqual({ providersList: 1, priceAtMany: 1 });
    // Resolving from the returned context issues nothing further (invariant 9).
    ctx.catalogRowOf(model);
    ctx.nativeRowOf(model);
    ctx.providerOf(model);
    ctx.kindOf(model);
    expect(calls).toEqual({ providersList: 1, priceAtMany: 1 });
  });

  it('carries the native-family key in the SAME batch as the exact key', async () => {
    const { port, keysSeen } = makePort([]);
    await loadPriceContext(port, principal, [model]);
    const exact = deriveModelKey(BASE, EXTERNAL);
    expect(exact).not.toBeNull();
    const native = deriveNativeFamilyKey(exact!.slice(0, exact!.indexOf(':')), EXTERNAL);
    expect(keysSeen).toHaveLength(1); // never a follow-up query per exact-key miss
    expect(keysSeen[0]).toContain(exact);
    if (native !== null) expect(keysSeen[0]).toContain(native);
  });

  it('feeds the capability ladder the rows a single batch returned', async () => {
    const exact = deriveModelKey(BASE, EXTERNAL)!;
    const native = deriveNativeFamilyKey(exact.slice(0, exact.indexOf(':')), EXTERNAL);
    const { port, calls } = makePort(
      native === null
        ? [priceRow({ modelKey: exact, supportsVision: true })]
        : [priceRow({ modelKey: native, supportsVision: true, contextWindow: 200_000 })],
    );
    const ctx = await loadPriceContext(port, principal, [model]);
    const caps = toEffectiveCapabilities(ctx.catalogRowOf(model), ctx.nativeRowOf(model));
    expect(caps.supportsVision).toBe(true);
    expect(calls.priceAtMany).toBe(1); // the whole ladder cost ONE read
  });
});

describe('toEffectivePrice — listed cache rates reach the resolver (add-batch-cache-pricing)', () => {
  const listedModel = (over: Partial<ModelRow> = {}): ModelRow =>
    ({
      id: 'm1',
      providerId: 'pr1',
      externalModelId: 'sakana/fugu-ultra',
      inputPricePer1m: null,
      outputPricePer1m: null,
      isFree: false,
      listedInputPricePer1m: 4,
      listedOutputPricePer1m: 16,
      listedCacheReadPricePer1m: 0.4,
      listedCacheWritePricePer1m: 5,
      listedIsFree: false,
      ...over,
    }) as unknown as ModelRow;

  beforeEach(() => {
    mockResolverCalls.length = 0;
  });

  it("hands the model's own listed cache rates to the resolver for the synchronous listed fallback", () => {
    const price = toEffectivePrice(listedModel(), 'api_key', null);
    expect(price).toMatchObject({ source: 'listed', inputPricePer1m: 4, estimated: true });
    const [input, , , opts] = mockResolverCalls[0]!;
    expect(input).toMatchObject({
      listedInputPricePer1m: 4,
      listedOutputPricePer1m: 16,
      listedCacheReadPricePer1m: 0.4,
      listedCacheWritePricePer1m: 5,
    });
    expect(opts).toBeUndefined(); // sync mode: no batch options at all
  });

  it("hands the TWIN's listed cache rates to the resolver in batch mode, never the model's own", () => {
    const twin = listedModel({
      externalModelId: 'sakana/fugu-ultra:batch',
      listedInputPricePer1m: 2,
      listedOutputPricePer1m: 8,
      listedCacheReadPricePer1m: 0.2,
      listedCacheWritePricePer1m: 2.5,
    });
    const price = toEffectivePrice(
      listedModel({ listedInputPricePer1m: null, listedOutputPricePer1m: null }),
      'api_key',
      null,
      null,
      { twin },
    );
    expect(price).toMatchObject({ source: 'listed', inputPricePer1m: 2, outputPricePer1m: 8 });
    const [, , , opts] = mockResolverCalls[0]!;
    expect(opts).toMatchObject({
      mode: 'batch',
      listedBatchInputPricePer1m: 2,
      listedBatchOutputPricePer1m: 8,
      listedBatchCacheReadPricePer1m: 0.2,
      listedBatchCacheWritePricePer1m: 2.5,
    });
  });

  it('passes null cache rates when the twin is absent or lists none', () => {
    toEffectivePrice(listedModel(), 'api_key', null, null, { twin: null });
    expect(mockResolverCalls[0]![3]).toMatchObject({
      mode: 'batch',
      listedBatchCacheReadPricePer1m: null,
      listedBatchCacheWritePricePer1m: null,
    });
    mockResolverCalls.length = 0;
    toEffectivePrice(listedModel(), 'api_key', null, null, {
      twin: listedModel({ listedCacheReadPricePer1m: null, listedCacheWritePricePer1m: null }),
    });
    expect(mockResolverCalls[0]![3]).toMatchObject({
      listedBatchCacheReadPricePer1m: null,
      listedBatchCacheWritePricePer1m: null,
    });
  });
});

describe("toEffectivePrice — each price carries its own mode's cache rates (add-batch-bridge)", () => {
  const model = (over: Partial<ModelRow> = {}): ModelRow =>
    ({
      id: 'm1',
      providerId: 'pr1',
      externalModelId: 'claude-sonnet-4-5',
      inputPricePer1m: null,
      outputPricePer1m: null,
      isFree: false,
      listedInputPricePer1m: null,
      listedOutputPricePer1m: null,
      listedCacheReadPricePer1m: null,
      listedCacheWritePricePer1m: null,
      listedIsFree: false,
      ...over,
    }) as unknown as ModelRow;

  // A catalog row with a synchronous cache pair and a batch pair that states a batch
  // cache-READ rate but no batch cache-WRITE rate: the shape that makes "the batch price
  // never borrows the synchronous write rate" observable.
  const catalog = (over: Partial<ModelPriceRow> = {}): ModelPriceRow =>
    ({
      id: 'p1',
      modelKey: 'anthropic:claude-sonnet-4-5',
      inputPricePer1m: 3,
      outputPricePer1m: 15,
      cacheReadPricePer1m: 0.3,
      cacheWritePricePer1m: 3.75,
      cacheWrite1hPricePer1m: null,
      isFree: false,
      batchInputPricePer1m: 1.5,
      batchOutputPricePer1m: 7.5,
      batchCacheReadPricePer1m: 0.15,
      batchCacheWritePricePer1m: null,
      batchCacheWrite1hPricePer1m: null,
      source: 'bundled',
      validFrom: new Date(0),
      ...over,
    }) as unknown as ModelPriceRow;

  it('gives the synchronous price the synchronous cache rates and the batch price the batch ones, with no write rate borrowed', () => {
    const sync = toEffectivePrice(model(), 'api_key', catalog());
    expect(sync).toMatchObject({
      inputPricePer1m: 3,
      cacheReadPricePer1m: 0.3,
      cacheWritePricePer1m: 3.75,
    });
    const batch = toEffectivePrice(model(), 'api_key', catalog(), null, { twin: null });
    expect(batch).toMatchObject({
      inputPricePer1m: 1.5,
      outputPricePer1m: 7.5,
      cacheReadPricePer1m: 0.15,
      // The batch pair states no write rate: null, NOT the synchronous 3.75 and not 0.
      cacheWritePricePer1m: null,
      source: 'bundled',
      estimated: false,
    });
  });

  it('reports null — never 0 and never the synchronous rate — for a batch price with no batch cache rates', () => {
    const batch = toEffectivePrice(
      model(),
      'api_key',
      catalog({ batchCacheReadPricePer1m: null, batchCacheWritePricePer1m: null }),
      null,
      { twin: null },
    );
    expect(batch?.cacheReadPricePer1m).toBeNull();
    expect(batch?.cacheWritePricePer1m).toBeNull();
    // …while the synchronous price on the same row still carries its own rates.
    expect(toEffectivePrice(model(), 'api_key', catalog())?.cacheReadPricePer1m).toBe(0.3);
  });

  it('keeps a model with no batch price at null, so the read still reports batchEffectivePrice: null', () => {
    const noBatch = catalog({ batchInputPricePer1m: null, batchOutputPricePer1m: null });
    expect(toEffectivePrice(model(), 'api_key', noBatch, null, { twin: null })).toBeNull();
    // The synchronous price is unaffected.
    expect(toEffectivePrice(model(), 'api_key', noBatch)).toMatchObject({
      cacheReadPricePer1m: 0.3,
    });
  });

  it('takes the captured listed cache rates for a listed estimate, in each mode', () => {
    const listed = model({
      listedInputPricePer1m: 4,
      listedOutputPricePer1m: 16,
      listedCacheReadPricePer1m: 0.4,
      listedCacheWritePricePer1m: 5,
    });
    expect(toEffectivePrice(listed, 'api_key', null)).toMatchObject({
      source: 'listed',
      estimated: true,
      cacheReadPricePer1m: 0.4,
      cacheWritePricePer1m: 5,
    });
    const twin = model({
      externalModelId: 'claude-sonnet-4-5:batch',
      listedInputPricePer1m: 2,
      listedOutputPricePer1m: 8,
      listedCacheReadPricePer1m: 0.2,
      listedCacheWritePricePer1m: null,
    });
    // The batch estimate carries the TWIN's rates (0.2 / none), not the model's own.
    expect(toEffectivePrice(listed, 'api_key', null, null, { twin })).toMatchObject({
      source: 'listed',
      estimated: true,
      inputPricePer1m: 2,
      cacheReadPricePer1m: 0.2,
      cacheWritePricePer1m: null,
    });
  });

  it("carries the native-family row's cache rates, marked estimated", () => {
    const native = catalog({ id: 'p2', modelKey: 'anthropic:claude-sonnet-4-5' });
    expect(toEffectivePrice(model(), 'api_key', null, native)).toMatchObject({
      source: 'native_family',
      estimated: true,
      cacheReadPricePer1m: 0.3,
      cacheWritePricePer1m: 3.75,
    });
  });

  it('reports a local price with no cache rates (the resolver states none), not a made-up zero', () => {
    expect(toEffectivePrice(model(), 'local', null)).toMatchObject({
      source: 'local',
      isFree: true,
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
    });
  });

  // add-bridge-cache-policy: the 1-hour write rate and its basis, from the same snapshot.
  const oneHour = (price: EffectivePrice | null) => ({
    rate: price?.cacheWrite1hPricePer1m,
    basis: price?.cacheWrite1hBasis,
  });
  const pairOneFive = (over: Partial<ModelPriceRow> = {}): ModelPriceRow =>
    catalog({ batchInputPricePer1m: 1, batchOutputPricePer1m: 5, ...over });

  it('reports a computed batch 1-hour write rate with its basis, and the synchronous price none', () => {
    const batch = toEffectivePrice(model(), 'api_key', pairOneFive(), null, { twin: null });
    expect(oneHour(batch)).toEqual({ rate: 2, basis: 'documented_rule' });
    // The synchronous price carries the row's own synchronous figure (here none).
    expect(oneHour(toEffectivePrice(model(), 'api_key', pairOneFive()))).toEqual({
      rate: null,
      basis: null,
    });
    expect(
      oneHour(toEffectivePrice(model(), 'api_key', pairOneFive({ cacheWrite1hPricePer1m: 6 }))),
    ).toEqual({ rate: 6, basis: null });
  });

  it('carries no basis for a sourced, native-family or listed batch rate, and no price at all without one', () => {
    const sourced = pairOneFive({ batchCacheWrite1hPricePer1m: 3 });
    expect(oneHour(toEffectivePrice(model(), 'api_key', sourced, null, { twin: null }))).toEqual({
      rate: 3,
      basis: null,
    });
    expect(
      oneHour(toEffectivePrice(model(), 'api_key', null, pairOneFive(), { twin: null })),
    ).toEqual({ rate: null, basis: null });
    const twin = model({
      externalModelId: 'claude-sonnet-4-5:batch',
      listedInputPricePer1m: 2,
      listedOutputPricePer1m: 8,
    });
    expect(oneHour(toEffectivePrice(model(), 'api_key', null, null, { twin }))).toEqual({
      rate: null,
      basis: null,
    });
    expect(toEffectivePrice(model(), 'api_key', null, null, { twin: null })).toBeNull();
  });

  it('agrees with the resolver the recorded-cost path uses, value and basis', () => {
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
    for (const row of [
      pairOneFive(),
      pairOneFive({ batchCacheWrite1hPricePer1m: 3 }),
      pairOneFive({ modelKey: 'openai:gpt-6.2-sol' }),
    ]) {
      const snapshot = resolveModelPrice(input, row, null, { mode: 'batch' });
      expect(oneHour(toEffectivePrice(model(), 'api_key', row, null, { twin: null }))).toEqual({
        rate: snapshot?.cacheWrite1hPricePer1m,
        basis: snapshot?.cacheWrite1hBasis,
      });
    }
  });
});
