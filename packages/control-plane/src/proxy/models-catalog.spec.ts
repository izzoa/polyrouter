/** The `/v1/models` catalog builder and its two envelopes (expand-models-listing). */

import {
  CATALOG_CREATED,
  buildCatalog,
  narrowCatalog,
  renderAnthropicEntry,
  renderAnthropicList,
  renderOpenAiEntry,
  renderOpenAiList,
  tierFloor,
  type CatalogEntry,
  type CatalogModel,
  type ChainFloor,
  type ModelLimits,
} from './models-catalog';
import {
  toEffectiveCapabilities,
  toEffectivePrice,
  type EffectivePrice,
} from '../pricing/model-price-context';
import type { ModelPriceRow, ModelRow } from '@polyrouter/shared/server';

const model = (over: Partial<CatalogModel> = {}): CatalogModel => ({
  providerId: 'openai',
  externalModelId: 'gpt-4o',
  displayName: 'GPT-4o',
  variant: null,
  // Resolved by the shared ladder before it reaches the builder
  // (honest-model-capabilities) — the builder never reads a model row.
  capabilities: {
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: false,
    contextWindow: 128_000,
    estimated: false,
  },
  effectivePrice: {
    inputPricePer1m: 2.5,
    outputPricePer1m: 10,
    isFree: false,
    source: 'bundled',
    estimated: false,
  },
  ...over,
});

const byId = (entries: ReturnType<typeof buildCatalog>, id: string) =>
  entries.find((e) => e.id === id);

describe('buildCatalog', () => {
  it('advertises auto, tier keys, qualified ids, and unambiguous bare ids', () => {
    const entries = buildCatalog([model()], ['default', 'cheap']);
    expect(entries.map((e) => e.id)).toEqual([
      'auto',
      'default',
      'cheap',
      'openai:gpt-4o',
      'gpt-4o',
    ]);
  });

  it('withholds a bare id shared by two routable providers, keeping both qualified', () => {
    const entries = buildCatalog([model(), model({ providerId: 'azure' })], ['default']);
    const ids = entries.map((e) => e.id);
    expect(ids).toContain('openai:gpt-4o');
    expect(ids).toContain('azure:gpt-4o');
    expect(ids).not.toContain('gpt-4o'); // ambiguous — would resolve to ambiguous_model
  });

  it('excludes a non-routable variant under both spellings without withdrawing a bare id', () => {
    const entries = buildCatalog(
      [model(), model({ externalModelId: 'gpt-4o:batch', variant: 'batch' })],
      [],
    );
    const ids = entries.map((e) => e.id);
    expect(ids).not.toContain('gpt-4o:batch');
    expect(ids).not.toContain('openai:gpt-4o:batch');
    // Ambiguity is counted over the ROUTABLE set, so the base keeps its bare id.
    expect(ids).toContain('gpt-4o');
  });

  // --- task 1.2 / 1.3: metadata, and absent-never-null ---

  it('carries metadata on a real model, qualified and bare alike', () => {
    for (const id of ['openai:gpt-4o', 'gpt-4o']) {
      const e = byId(buildCatalog([model()], []), id);
      expect(e).toMatchObject({
        contextWindow: 128_000,
        supportsTools: true,
        supportsVision: true,
        supportsReasoning: false,
        price: { inputPricePer1m: 2.5, outputPricePer1m: 10, estimated: false },
      });
    }
  });

  it('marks an estimating price source as estimated', () => {
    const e = byId(
      buildCatalog(
        [
          model({
            effectivePrice: {
              inputPricePer1m: 1,
              outputPricePer1m: 2,
              isFree: false,
              source: 'native_family',
              estimated: true,
            },
          }),
        ],
        [],
      ),
      'gpt-4o',
    );
    expect(e?.price).toMatchObject({ source: 'native_family', estimated: true });
  });

  it('omits an unset context window and an unknown price rather than nulling them', () => {
    const e = byId(
      buildCatalog([model({ capabilities: { estimated: false }, effectivePrice: null })], []),
      'gpt-4o',
    );
    expect(e).not.toHaveProperty('contextWindow');
    expect(e).not.toHaveProperty('price');
    expect(e?.id).toBe('gpt-4o'); // the required fields survive
  });

  // --- honest-model-capabilities: unknown is ABSENT, never false ---

  it('omits a capability no tier of the ladder stated, rather than rendering false', () => {
    const e = byId(
      buildCatalog([model({ capabilities: { supportsTools: true, estimated: false } })], []),
      'gpt-4o',
    );
    expect(e?.supportsTools).toBe(true);
    // A rendered `false` would assert the model is KNOWN to lack these — a
    // stronger claim than silence, and the defect this change removes.
    expect(e).not.toHaveProperty('supportsVision');
    expect(e).not.toHaveProperty('supportsReasoning');
    expect(e).not.toHaveProperty('contextWindow');
  });

  it('carries an ASSERTED false through as false', () => {
    const e = byId(
      buildCatalog([model({ capabilities: { supportsVision: false, estimated: false } })], []),
      'gpt-4o',
    );
    expect(e).toHaveProperty('supportsVision', false);
  });

  it('marks an entry whose capabilities resolved below the exact catalog key', () => {
    const exact = byId(buildCatalog([model()], []), 'gpt-4o');
    expect(exact).not.toHaveProperty('capabilitiesEstimated');

    const inferred = byId(
      buildCatalog([model({ capabilities: { supportsVision: true, estimated: true } })], []),
      'gpt-4o',
    );
    expect(inferred?.capabilitiesEstimated).toBe(true);
  });

  it('falls back to the id when no display name is stored', () => {
    const entries = buildCatalog([model({ displayName: null })], []);
    expect(byId(entries, 'gpt-4o')?.displayName).toBe('gpt-4o');
    expect(byId(entries, 'openai:gpt-4o')?.displayName).toBe('openai:gpt-4o');
  });

  // --- add-tier-limits-to-models-listing: virtual ids carry a floor, never a price ---

  it('leaves auto and tier keys bare when no floor is established, and never prices them', () => {
    for (const [id, virtual] of [
      ['auto', 'auto'],
      ['default', 'tier'],
    ] as const) {
      const e = byId(buildCatalog([model()], ['default']), id);
      expect(e).toEqual({ id, displayName: id, virtual });
    }
  });

  it('puts the floor on auto and the tier entry, and nothing else', () => {
    const floor = tierFloor(
      ['a', 'b'],
      new Map([
        ['a', limits({ contextWindow: 200_000, maxOutputTokens: 16_384 })],
        ['b', limits({ contextWindow: 128_000, maxOutputTokens: 8192 })],
      ]),
    );
    const entries = buildCatalog([model()], ['default'], {
      auto: floor,
      tiers: new Map([['default', floor]]),
    });
    for (const [id, virtual] of [
      ['auto', 'auto'],
      ['default', 'tier'],
    ] as const) {
      expect(byId(entries, id)).toEqual({ id, displayName: id, virtual, ...floor });
      expect(byId(entries, id)).toHaveProperty('contextWindow', 128_000);
      expect(byId(entries, id)).not.toHaveProperty('price');
    }
  });
});

const limits = (over: Partial<ModelLimits> = {}): ModelLimits => ({ estimated: false, ...over });
const floorOf = (...members: (Partial<ModelLimits> | null)[]): ChainFloor =>
  tierFloor(
    members.map((_, i) => `m${String(i)}`),
    new Map(members.flatMap((m, i) => (m === null ? [] : [[`m${String(i)}`, limits(m)]]))),
  );

describe('tierFloor', () => {
  const three = [
    { contextWindow: 200_000, maxOutputTokens: 16_384, supportsTools: true, supportsVision: true },
    { contextWindow: 128_000, maxOutputTokens: 8192, supportsTools: true, supportsVision: false },
    {
      contextWindow: 1_000_000,
      maxOutputTokens: 32_768,
      supportsTools: true,
      supportsVision: true,
    },
  ];

  it('takes the minimum, keeps unanimous flags and omits mixed or unstated ones', () => {
    expect(floorOf(...three)).toEqual({
      contextWindow: 128_000,
      maxOutputTokens: 8192,
      supportsTools: true,
    });
  });

  it('renders false only when every member denies', () => {
    expect(floorOf({ supportsVision: false }, { supportsVision: false })).toEqual({
      supportsVision: false,
    });
    expect(floorOf({ supportsVision: false }, {})).toEqual({});
  });

  it('ignores order and repeats, and drops to a smaller added member', () => {
    const map = new Map(three.map((m, i) => [`m${String(i)}`, limits(m)]));
    expect(tierFloor(['m2', 'm0', 'm1', 'm0'], map)).toEqual(tierFloor(['m0', 'm1', 'm2'], map));
    expect(floorOf(...three, { contextWindow: 4000 }).contextWindow).toBe(4000);
  });

  it('withholds only the field a member does not state', () => {
    expect(floorOf({ maxOutputTokens: 100 }, { contextWindow: 10, maxOutputTokens: 200 })).toEqual({
      maxOutputTokens: 100,
    });
    // A member nothing is known about withholds everything.
    expect(floorOf(three[0]!, null)).toEqual({});
  });

  it('describes a single member, and nothing for an empty chain', () => {
    expect(floorOf({ contextWindow: 8000, supportsTools: false })).toEqual({
      contextWindow: 8000,
      supportsTools: false,
    });
    expect(floorOf()).toEqual({});
  });

  it('marks an estimated member only beside a ladder-derived field', () => {
    expect(floorOf({ contextWindow: 10 }, { contextWindow: 20, estimated: true })).toHaveProperty(
      'capabilitiesEstimated',
      true,
    );
    expect(floorOf({ contextWindow: 10 }, { contextWindow: 20 })).not.toHaveProperty(
      'capabilitiesEstimated',
    );
    // The output cap is exact-key only; a marker beside it alone would say nothing.
    expect(
      floorOf({ maxOutputTokens: 5 }, { maxOutputTokens: 6, contextWindow: 1, estimated: true }),
    ).toEqual({ maxOutputTokens: 5 });
    // An estimated member beside an unknown one: every ladder field is withheld.
    expect(
      floorOf(
        { contextWindow: 10, supportsTools: true, maxOutputTokens: 5, estimated: true },
        { maxOutputTokens: 6 },
      ),
    ).toEqual({ maxOutputTokens: 5 });
  });
});

describe('limit fields on the wire', () => {
  const OPENAI_ONLY = [
    'context_length',
    'top_provider',
    'max_output_tokens',
    'architecture',
    'supported_parameters',
  ];
  const entryWith = (caps: Partial<ModelLimits>): CatalogEntry => {
    const { maxOutputTokens, ...capabilities } = limits(caps);
    return byId(
      buildCatalog(
        [model({ capabilities, ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) })],
        [],
      ),
      'gpt-4o',
    )!;
  };
  const full = {
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: true,
  };

  it('renders every OpenAI-envelope field for a fully known model', () => {
    expect(renderOpenAiEntry(entryWith(full))).toMatchObject({
      context_window: 128_000,
      context_length: 128_000,
      max_input_tokens: 128_000,
      top_provider: { max_completion_tokens: 16_384 },
      max_output_tokens: 16_384,
      architecture: { input_modalities: ['text', 'image'] },
      supported_parameters: ['tools', 'tool_choice'],
    });
  });

  it('renders only Anthropic names on the Anthropic envelope', () => {
    const body = renderAnthropicEntry(entryWith({ ...full, supportsReasoning: true }));
    expect(body).toMatchObject({ max_input_tokens: 128_000, max_tokens: 16_384 });
    for (const key of OPENAI_ONLY) expect(body).not.toHaveProperty(key);
  });

  it('adds no key and no null when nothing is stated', () => {
    const e = entryWith({});
    expect(Object.keys(renderOpenAiEntry(e))).toEqual([
      'id',
      'object',
      'created',
      'owned_by',
      'pricing',
    ]);
    expect(Object.keys(renderAnthropicEntry(e))).toEqual([
      'type',
      'id',
      'display_name',
      'created_at',
      'pricing',
    ]);
  });

  it.each([
    [{ supportsVision: true }, ['text', 'image']],
    [{ supportsVision: false }, ['text']],
  ])('derives input modalities from the vision fact %p', (caps, modalities) => {
    expect(renderOpenAiEntry(entryWith(caps))['architecture']).toEqual({
      input_modalities: modalities,
    });
  });

  it('has no architecture key when vision is unstated', () => {
    expect(renderOpenAiEntry(entryWith({ supportsTools: true }))).not.toHaveProperty(
      'architecture',
    );
  });

  const ALL = ['tools', 'tool_choice', 'reasoning', 'include_reasoning'];
  it.each([
    [{ supportsTools: true }, ['tools', 'tool_choice']],
    [{ supportsReasoning: true }, ['reasoning', 'include_reasoning']],
    [{ supportsTools: true, supportsReasoning: true }, ALL],
    [{ supportsTools: false, supportsReasoning: false }, undefined],
    [{}, undefined],
    [{ supportsReasoning: true, estimated: true }, ['reasoning', 'include_reasoning']],
  ])('lists parameters from the facts %p', (caps, tokens) => {
    const body = renderOpenAiEntry(entryWith(caps));
    expect(body['supported_parameters']).toEqual(tokens);
    if (tokens === undefined) expect(body).not.toHaveProperty('supported_parameters');
    expect(body['capabilities_estimated']).toBe('estimated' in caps ? true : undefined);
  });

  it("lists a tier's tokens only when every member states the flag true", () => {
    const tierBody = (...members: Partial<ModelLimits>[]): Record<string, unknown> =>
      renderOpenAiEntry({ id: 't', displayName: 't', virtual: 'tier', ...floorOf(...members) });
    const on = { supportsTools: true, supportsReasoning: true, supportsVision: true };
    expect(tierBody(on, on)).toMatchObject({
      supported_parameters: ALL,
      architecture: { input_modalities: ['text', 'image'] },
    });
    for (const other of [
      { supportsTools: true },
      { supportsTools: true, supportsReasoning: false },
    ]) {
      expect(tierBody(on, other)['supported_parameters']).toEqual(['tools', 'tool_choice']);
    }
    expect(tierBody(on, { supportsReasoning: true })['supported_parameters']).toEqual([
      'reasoning',
      'include_reasoning',
    ]);
    const off = { supportsReasoning: false };
    expect(tierBody(off, off)).not.toHaveProperty('supported_parameters');
  });

  // A client takes the FIRST window key it finds in object order, so every spelling must
  // carry one value and they must be withheld together.
  it('carries one window and one output value under every spelling', () => {
    const floor = floorOf(
      { contextWindow: 200_000, maxOutputTokens: 16_384 },
      { contextWindow: 128_000, maxOutputTokens: 8192 },
    );
    const entries = [
      entryWith({ contextWindow: 128_000, maxOutputTokens: 8192 }),
      ...buildCatalog([], ['default'], { auto: floor, tiers: new Map([['default', floor]]) }),
    ];
    const windowKeys = ['context_window', 'context_length', 'max_input_tokens'];
    for (const e of entries) {
      const body = renderOpenAiEntry(e);
      expect(
        Object.entries(body)
          .filter(([k]) => windowKeys.includes(k))
          .map(([, v]) => v),
      ).toEqual([128_000, 128_000, 128_000]);
      expect(body['top_provider']).toEqual({ max_completion_tokens: 8192 });
      expect(body['max_output_tokens']).toBe(8192);
    }
    const unknown = renderOpenAiEntry(entryWith({ maxOutputTokens: 8192 }));
    for (const key of windowKeys) expect(unknown).not.toHaveProperty(key);
  });

  // The enriched listing must stay well inside a client's 1 MiB read cap.
  it('keeps a fully known 528-model listing under 700,000 bytes', () => {
    const known = {
      contextWindow: 1_000_000,
      supportsTools: true,
      supportsVision: true,
      supportsReasoning: true,
    };
    const tierKeys = ['default', 'heavy', 'code', 'cheap', 'fast'];
    const floor: ChainFloor = { ...known, maxOutputTokens: 128_000, capabilitiesEstimated: true };
    const entries = buildCatalog(
      Array.from({ length: 528 }, (_, i) => {
        const externalModelId = `vendor-name/model-name-instruct-${String(i).padStart(4, '0')}`;
        return model({
          providerId: '00000000-0000-4000-8000-000000000000',
          externalModelId,
          displayName: externalModelId,
          capabilities: { ...known, estimated: true },
          maxOutputTokens: 128_000,
        });
      }),
      tierKeys,
      { auto: floor, tiers: new Map(tierKeys.map((k) => [k, floor])) },
    );
    expect(entries).toHaveLength(1062);
    const bytes = Buffer.byteLength(JSON.stringify(renderOpenAiList(entries)));
    process.stdout.write(`enriched listing: ${String(bytes)} bytes\n`);
    expect(bytes).toBeLessThan(700_000);
  });
});

describe('catalog envelopes', () => {
  const entries = buildCatalog([model()], ['default']);

  // --- task 1.5: created is fixed and sync-independent ---

  it('reports one fixed created value across every entry', () => {
    const created = renderOpenAiList(entries).data as { created: number }[];
    expect(new Set(created.map((d) => d.created))).toEqual(new Set([CATALOG_CREATED]));
  });

  it('renders the same catalog identically on a rebuild', () => {
    // Nothing in the entry derives from a clock or a sync timestamp, so a second
    // build after a sync produces a byte-identical envelope.
    expect(renderOpenAiList(buildCatalog([model()], ['default']))).toEqual(
      renderOpenAiList(entries),
    );
  });

  // --- task 2.1: neither envelope leaks the other's keys ---

  it('renders the OpenAI shape without Anthropic keys', () => {
    const body = renderOpenAiList(entries) as { object: string; data: Record<string, unknown>[] };
    expect(body.object).toBe('list');
    expect(body).not.toHaveProperty('has_more');
    for (const d of body.data) {
      expect(d).toMatchObject({ object: 'model', owned_by: 'polyrouter' });
      expect(d).not.toHaveProperty('type');
      expect(d).not.toHaveProperty('display_name');
      expect(d).not.toHaveProperty('created_at');
    }
  });

  it('renders the Anthropic shape as one complete page without OpenAI keys', () => {
    const body = renderAnthropicList(entries) as {
      data: Record<string, unknown>[];
      has_more: boolean;
      first_id: string | null;
      last_id: string | null;
    };
    expect(body.has_more).toBe(false);
    expect(body.first_id).toBe('auto');
    expect(body.last_id).toBe(entries[entries.length - 1]!.id);
    expect(body).not.toHaveProperty('object');
    for (const d of body.data) {
      expect(d).toMatchObject({ type: 'model' });
      expect(d).toHaveProperty('display_name');
      expect(d).not.toHaveProperty('object');
      expect(d).not.toHaveProperty('owned_by');
      expect(d).not.toHaveProperty('created');
    }
  });

  it('reports null ends for an empty catalog', () => {
    const body = renderAnthropicList([]) as { first_id: null; last_id: null };
    expect(body.first_id).toBeNull();
    expect(body.last_id).toBeNull();
  });

  it('renders metadata in snake_case per-1M fields, and omits it for a bare virtual id', () => {
    const real = renderOpenAiEntry(byId(entries, 'gpt-4o')!);
    expect(real).toMatchObject({
      context_window: 128_000,
      supports_tools: true,
      supports_vision: true,
      supports_reasoning: false,
      pricing: { input_per_1m: 2.5, output_per_1m: 10, is_free: false, estimated: false },
    });
    for (const render of [renderOpenAiEntry, renderAnthropicEntry]) {
      const virtual = render(byId(entries, 'auto')!);
      expect(virtual).not.toHaveProperty('context_window');
      expect(virtual).not.toHaveProperty('supports_tools');
      expect(virtual).not.toHaveProperty('pricing');
      expect(virtual).not.toHaveProperty('capabilities_estimated');
    }
  });

  it('renders the estimate marker in BOTH envelopes, and only when inferred', () => {
    const inferred = buildCatalog(
      [model({ capabilities: { supportsVision: true, estimated: true } })],
      [],
    );
    for (const render of [renderOpenAiEntry, renderAnthropicEntry]) {
      expect(render(byId(inferred, 'gpt-4o')!)).toMatchObject({
        supports_vision: true,
        capabilities_estimated: true,
      });
      // An exact-key result carries the flags with no marker beside them.
      const exact = render(byId(entries, 'gpt-4o')!);
      expect(exact).toMatchObject({ supports_tools: true });
      expect(exact).not.toHaveProperty('capabilities_estimated');
    }
  });

  it('omits an unknown flag from both envelopes rather than rendering false', () => {
    const partial = buildCatalog(
      [model({ capabilities: { supportsTools: true, estimated: false } })],
      [],
    );
    for (const render of [renderOpenAiEntry, renderAnthropicEntry]) {
      const body = render(byId(partial, 'gpt-4o')!);
      expect(body).toHaveProperty('supports_tools', true);
      expect(body).not.toHaveProperty('supports_vision');
      expect(body).not.toHaveProperty('supports_reasoning');
    }
  });

  it('renders the same bytes whatever cache rates the effective price carries', () => {
    // add-bridge-cache-policy: the 1-hour write rate and its basis are for the dashboard's
    // model read only, like the other cache rates.
    const minimal = {
      inputPricePer1m: 2.5,
      outputPricePer1m: 10,
      isFree: false,
      source: 'bundled' as const,
      estimated: false,
    };
    const full: EffectivePrice = {
      ...minimal,
      cacheReadPricePer1m: 1.25,
      cacheWritePricePer1m: 3.75,
      cacheWrite1hPricePer1m: 2,
      cacheWrite1hBasis: 'documented_rule',
    };
    const wire = (effectivePrice: CatalogModel['effectivePrice']): string => {
      const listed = buildCatalog([model({ effectivePrice })], ['default']);
      return JSON.stringify([renderOpenAiList(listed), renderAnthropicList(listed)]);
    };
    expect(wire(full)).toBe(wire(minimal));
    expect(wire(full)).not.toMatch(/cache|documented/);
  });
});

// stop-pricing-subscriptions (inference-proxy, tasks 2.2 / 3.1): a plan model's entry carries the
// included zero and a free-billed model's the provider-free zero, resolved through the SAME shared
// context `ProxyService.listModels` feeds the builder, so what is asserted here is the composition
// production performs (row + kind + catalog rows + billing mode -> entry -> either envelope), not a
// price typed in by hand.
describe('plan and billing-mode prices on the wire (stop-pricing-subscriptions)', () => {
  // Distinct, recognisable figures: a catalog or listed number leaking into a plan entry is visible.
  const EXACT = { in: 4.25, out: 17.5 };
  const NATIVE = { in: 3.1, out: 9.9 };
  const LISTED = { in: 7.7, out: 8.8 };
  const OWN = { in: 1.5, out: 3.25 };
  const CATALOG_FIGURES = [EXACT.in, EXACT.out, NATIVE.in, NATIVE.out, LISTED.in, LISTED.out];

  const row = (over: Partial<ModelRow> = {}): ModelRow =>
    ({
      id: 'm1',
      providerId: 'prov-1',
      externalModelId: 'gpt-5-described',
      displayName: null,
      variant: null,
      isFree: false,
      inputPricePer1m: null,
      outputPricePer1m: null,
      listedInputPricePer1m: LISTED.in,
      listedOutputPricePer1m: LISTED.out,
      listedCacheReadPricePer1m: null,
      listedCacheWritePricePer1m: null,
      listedIsFree: false,
      ...over,
    }) as unknown as ModelRow;
  const catalogRow = (over: Partial<ModelPriceRow> = {}): ModelPriceRow =>
    ({
      id: 'c1',
      modelKey: 'openai:gpt-5-described',
      inputPricePer1m: EXACT.in,
      outputPricePer1m: EXACT.out,
      cacheReadPricePer1m: 0.4,
      cacheWritePricePer1m: 5,
      contextWindow: 400_000,
      maxOutputTokens: null,
      supportsTools: true,
      supportsVision: false,
      supportsReasoning: null,
      isFree: false,
      batchInputPricePer1m: 2.1,
      batchOutputPricePer1m: 8.7,
      source: 'bundled',
      validFrom: new Date(0),
      createdAt: new Date(0),
      ...over,
    }) as unknown as ModelPriceRow;
  const nativeRow = catalogRow({
    modelKey: 'anthropic:claude-described',
    inputPricePer1m: NATIVE.in,
    outputPricePer1m: NATIVE.out,
    contextWindow: 200_000,
    supportsVision: true,
  });

  /** What `ProxyService.listModels` does per row, minus the persistence reads. */
  const entryFor = (
    kind: string,
    m: ModelRow,
    exact: ModelPriceRow | null,
    native: ModelPriceRow | null,
    billingMode?: string,
  ): CatalogModel => ({
    providerId: m.providerId,
    externalModelId: m.externalModelId,
    displayName: m.displayName,
    variant: m.variant,
    effectivePrice: toEffectivePrice(m, kind, exact, native, null, billingMode),
    capabilities: toEffectiveCapabilities(exact, native),
  });
  const wire = (
    c: CatalogModel,
  ): { openai: Record<string, unknown>; anthropic: Record<string, unknown> } => {
    const entries = buildCatalog([c], []);
    return {
      openai: renderOpenAiEntry(byId(entries, c.externalModelId)!),
      anthropic: renderAnthropicEntry(byId(entries, c.externalModelId)!),
    };
  };

  const INCLUDED = {
    input_per_1m: 0,
    output_per_1m: 0,
    is_free: false,
    source: 'included',
    estimated: false,
  };
  const PROVIDER_FREE = {
    input_per_1m: 0,
    output_per_1m: 0,
    is_free: true,
    source: 'provider',
    estimated: false,
  };

  it('a subscription model carries the included zero in both envelopes, whichever catalog, native-family or listed figure exists', () => {
    // Every source a price could have come from before this change, singly and together.
    const shapes: [string, ModelRow, ModelPriceRow | null, ModelPriceRow | null][] = [
      [
        'exact catalog row',
        row({ listedInputPricePer1m: null, listedOutputPricePer1m: null }),
        catalogRow(),
        null,
      ],
      [
        'native-family row',
        row({ listedInputPricePer1m: null, listedOutputPricePer1m: null }),
        null,
        nativeRow,
      ],
      ['listed claim only', row(), null, null],
      ['everything at once', row(), catalogRow(), nativeRow],
      [
        'a stale model-own price beside a catalog row',
        row({ inputPricePer1m: OWN.in, outputPricePer1m: OWN.out }),
        catalogRow(),
        null,
      ],
      [
        'nothing at all',
        row({ listedInputPricePer1m: null, listedOutputPricePer1m: null }),
        null,
        null,
      ],
    ];
    for (const [label, m, exact, native] of shapes) {
      const out = wire(entryFor('subscription', m, exact, native));
      for (const body of [out.openai, out.anthropic]) {
        expect({ label, pricing: body['pricing'] }).toEqual({ label, pricing: INCLUDED });
        // No number from the catalog, the native-family row, the listing or the model's own price.
        const text = JSON.stringify(body['pricing']);
        for (const figure of [...CATALOG_FIGURES, OWN.in, OWN.out]) {
          expect(text).not.toContain(String(figure));
        }
      }
    }
  });

  it('a plan model still carries the capabilities and context window of the catalog row it keys to', () => {
    // The price stops coming from the catalog; the description does not (inference-proxy).
    const exact = wire(entryFor('subscription', row(), catalogRow(), null));
    for (const body of [exact.openai, exact.anthropic]) {
      expect(body).toMatchObject({
        context_window: 400_000,
        supports_tools: true,
        supports_vision: false,
        pricing: INCLUDED,
      });
      expect(body).not.toHaveProperty('capabilities_estimated');
    }
    const viaNative = wire(entryFor('subscription', row(), null, nativeRow));
    for (const body of [viaNative.openai, viaNative.anthropic]) {
      expect(body).toMatchObject({
        context_window: 200_000,
        supports_vision: true,
        capabilities_estimated: true,
        pricing: INCLUDED,
      });
    }
  });

  it('a flat-rate custom model reads the included zero and a free-billed one the provider-free zero', () => {
    for (const body of Object.values(
      wire(entryFor('custom', row(), catalogRow(), null, 'flat_rate')),
    )) {
      expect(body['pricing']).toEqual(INCLUDED);
    }
    for (const body of Object.values(wire(entryFor('custom', row(), catalogRow(), null, 'free')))) {
      expect(body['pricing']).toEqual(PROVIDER_FREE);
    }
    // Neither mode needs a catalog row, and neither is ever marked an estimate.
    for (const [mode, expected] of [
      ['flat_rate', INCLUDED],
      ['free', PROVIDER_FREE],
    ] as const) {
      const bare = wire(
        entryFor(
          'custom',
          row({ listedInputPricePer1m: null, listedOutputPricePer1m: null }),
          null,
          null,
          mode,
        ),
      );
      expect(bare.openai['pricing']).toEqual(expected);
      expect(bare.anthropic['pricing']).toEqual(expected);
    }
  });

  it("a custom model's own price still wins over either mode, and a per_token custom model is exactly as before", () => {
    const own = row({ inputPricePer1m: OWN.in, outputPricePer1m: OWN.out });
    for (const mode of ['flat_rate', 'free']) {
      expect(wire(entryFor('custom', own, null, null, mode)).openai['pricing']).toEqual({
        input_per_1m: OWN.in,
        output_per_1m: OWN.out,
        is_free: false,
        source: 'model',
        estimated: false,
      });
    }
    // No mode, or an unrecognised one, and nothing the resolver can price: the price is ABSENT,
    // never null and never a zero, so a client can tell unknown from included and from free.
    const nothing = row({ listedInputPricePer1m: null, listedOutputPricePer1m: null });
    for (const mode of [undefined, 'per_token', 'bogus']) {
      const out = wire(entryFor('custom', nothing, null, null, mode));
      expect(out.openai).not.toHaveProperty('pricing');
      expect(out.anthropic).not.toHaveProperty('pricing');
    }
  });

  it('an api_key model with the same rows still reports the catalog figure with its own provenance', () => {
    expect(wire(entryFor('api_key', row(), catalogRow(), null)).openai['pricing']).toEqual({
      input_per_1m: EXACT.in,
      output_per_1m: EXACT.out,
      is_free: false,
      source: 'bundled',
      estimated: false,
    });
    expect(wire(entryFor('api_key', row(), null, nativeRow)).anthropic['pricing']).toEqual({
      input_per_1m: NATIVE.in,
      output_per_1m: NATIVE.out,
      is_free: false,
      source: 'native_family',
      estimated: true,
    });
    expect(wire(entryFor('api_key', row(), null, null)).openai['pricing']).toEqual({
      input_per_1m: LISTED.in,
      output_per_1m: LISTED.out,
      is_free: false,
      source: 'listed',
      estimated: true,
    });
    // A billing mode on a provider that is not custom is never read.
    expect(
      wire(entryFor('api_key', row(), catalogRow(), null, 'flat_rate')).openai['pricing'],
    ).toMatchObject({
      source: 'bundled',
    });
  });

  it('renders exactly five pricing fields for the plan zeros, with the zero cache rates kept off the wire', () => {
    for (const c of [
      entryFor('subscription', row(), catalogRow(), null),
      entryFor('custom', row(), catalogRow(), null, 'flat_rate'),
      entryFor('custom', row(), catalogRow(), null, 'free'),
    ]) {
      // The resolver states five zero rates for these; the display price carries them for the
      // dashboard, and the wire still renders its fixed five fields.
      expect(c.effectivePrice).toMatchObject({ cacheReadPricePer1m: 0, cacheWritePricePer1m: 0 });
      for (const body of Object.values(wire(c))) {
        expect(Object.keys(body['pricing'] as object).sort()).toEqual([
          'estimated',
          'input_per_1m',
          'is_free',
          'output_per_1m',
          'source',
        ]);
        expect(JSON.stringify(body)).not.toMatch(/cache/);
      }
    }
  });
});

describe('narrowCatalog', () => {
  const full = buildCatalog(
    [model(), model({ providerId: 'azure', externalModelId: 'o3' })],
    ['default', 'cheap'],
  );

  it('keeps exactly auto then the tier keys, as the very same entries, under tiers', () => {
    const narrowed = narrowCatalog(full, 'tiers');
    expect(narrowed.map((e) => e.id)).toEqual(['auto', 'default', 'cheap']);
    narrowed.forEach((e, i) => expect(e).toBe(full[i]));
  });

  it('returns the same array under all', () => {
    expect(narrowCatalog(full, 'all')).toBe(full);
  });

  it('never renders the kind marker', () => {
    for (const list of [renderOpenAiList(full), renderAnthropicList(full)]) {
      expect(JSON.stringify(list)).not.toContain('virtual');
    }
  });
});

// add-model-listing-scope: captured from the builder before the narrowing marker existed;
// add-tier-limits-to-models-listing appended only its own additive fields.
describe('byte-identity of an unnarrowed catalog', () => {
  const entries = (): ReturnType<typeof buildCatalog> => buildCatalog([model()], ['default']);

  it('renders the OpenAI list as before', () => {
    expect(JSON.stringify(renderOpenAiList(entries()))).toBe(
      '{"object":"list","data":[{"id":"auto","object":"model","created":0,"owned_by":"polyrouter"},{"id":"default","object":"model","created":0,"owned_by":"polyrouter"},{"id":"openai:gpt-4o","object":"model","created":0,"owned_by":"polyrouter","context_window":128000,"supports_tools":true,"supports_vision":true,"supports_reasoning":false,"pricing":{"input_per_1m":2.5,"output_per_1m":10,"is_free":false,"source":"bundled","estimated":false},"context_length":128000,"max_input_tokens":128000,"architecture":{"input_modalities":["text","image"]},"supported_parameters":["tools","tool_choice"]},{"id":"gpt-4o","object":"model","created":0,"owned_by":"polyrouter","context_window":128000,"supports_tools":true,"supports_vision":true,"supports_reasoning":false,"pricing":{"input_per_1m":2.5,"output_per_1m":10,"is_free":false,"source":"bundled","estimated":false},"context_length":128000,"max_input_tokens":128000,"architecture":{"input_modalities":["text","image"]},"supported_parameters":["tools","tool_choice"]}]}',
    );
  });

  it('renders the Anthropic list as before', () => {
    expect(JSON.stringify(renderAnthropicList(entries()))).toBe(
      '{"data":[{"type":"model","id":"auto","display_name":"auto","created_at":"1970-01-01T00:00:00.000Z"},{"type":"model","id":"default","display_name":"default","created_at":"1970-01-01T00:00:00.000Z"},{"type":"model","id":"openai:gpt-4o","display_name":"GPT-4o","created_at":"1970-01-01T00:00:00.000Z","context_window":128000,"supports_tools":true,"supports_vision":true,"supports_reasoning":false,"pricing":{"input_per_1m":2.5,"output_per_1m":10,"is_free":false,"source":"bundled","estimated":false},"max_input_tokens":128000},{"type":"model","id":"gpt-4o","display_name":"GPT-4o","created_at":"1970-01-01T00:00:00.000Z","context_window":128000,"supports_tools":true,"supports_vision":true,"supports_reasoning":false,"pricing":{"input_per_1m":2.5,"output_per_1m":10,"is_free":false,"source":"bundled","estimated":false},"max_input_tokens":128000}],"has_more":false,"first_id":"auto","last_id":"gpt-4o"}',
    );
  });
});
