import { UnprocessableEntityException } from '@nestjs/common';
import type {
  ModelPriceInput,
  ModelPriceRow,
  PersistenceFacilities,
  PersistencePort,
} from '@polyrouter/shared/server';
import { BUNDLED_CATALOG_VERSION, BUNDLED_PRICES } from './bundled-catalog';
import { PricingService, type PricingFetch, type PricingRuntime } from './pricing.service';

// Clocks are DERIVED from the bundle version so a content bump (which moves the
// seed's valid_from forward) can never turn these fixtures into backdated writes.
const day = (n: number): Date => new Date(BUNDLED_CATALOG_VERSION.getTime() + n * 86_400_000);
const AT = day(1); // after the seed, before every override/refresh below

function makeStore() {
  const versions: ModelPriceRow[] = [];
  const runs: { kind: string; added: number; skipped: number }[] = [];
  let seq = 0;
  const desc = (a: ModelPriceRow, b: ModelPriceRow) =>
    b.validFrom.getTime() - a.validFrom.getTime();
  const pricing = {
    priceAt: (key: string, at: Date) =>
      Promise.resolve(
        versions
          .filter((v) => v.modelKey === key && v.validFrom.getTime() <= at.getTime())
          .sort(desc)[0] ?? null,
      ),
    latest: (key: string) =>
      Promise.resolve(versions.filter((v) => v.modelKey === key).sort(desc)[0] ?? null),
    listLatest: (now: Date) => {
      const byKey = new Map<string, ModelPriceRow>();
      for (const v of versions.filter((r) => r.validFrom.getTime() <= now.getTime()).sort(desc)) {
        if (!byKey.has(v.modelKey)) byKey.set(v.modelKey, v);
      }
      return Promise.resolve([...byKey.values()]);
    },
    insertVersion: (entry: ModelPriceInput) => {
      const row: ModelPriceRow = {
        id: `v${++seq}`,
        modelKey: entry.modelKey,
        inputPricePer1m: entry.inputPricePer1m,
        outputPricePer1m: entry.outputPricePer1m,
        cacheReadPricePer1m: entry.cacheReadPricePer1m ?? null,
        cacheWritePricePer1m: entry.cacheWritePricePer1m ?? null,
        contextWindow: entry.contextWindow ?? null,
        maxOutputTokens: entry.maxOutputTokens ?? null,
        batchInputPricePer1m: entry.batchInputPricePer1m ?? null,
        batchOutputPricePer1m: entry.batchOutputPricePer1m ?? null,
        cacheWrite1hPricePer1m: entry.cacheWrite1hPricePer1m ?? null,
        batchCacheReadPricePer1m: entry.batchCacheReadPricePer1m ?? null,
        batchCacheWritePricePer1m: entry.batchCacheWritePricePer1m ?? null,
        batchCacheWrite1hPricePer1m: entry.batchCacheWrite1hPricePer1m ?? null,
        // Mirrors the real port's tri-state write (honest-model-capabilities): a
        // fake that coerced to false would make the null-aware change detection
        // look correct here while the column stored a lie in production.
        supportsTools: entry.supportsTools ?? null,
        supportsVision: entry.supportsVision ?? null,
        supportsReasoning: entry.supportsReasoning ?? null,
        isFree: entry.isFree ?? false,
        source: entry.source,
        validFrom: entry.validFrom,
        createdAt: new Date(),
      };
      versions.push(row);
      return Promise.resolve(row);
    },
    insertRefreshRun: (input: { kind: string; added: number; skipped: number }) => {
      runs.push(input);
      return Promise.resolve();
    },
  };
  const port = { pricing } as unknown as PersistencePort;
  const facilities = {
    // Transactional semantics for the fake (r3-Med-5a): a thrown callback
    // restores both stores, so rollback assertions are REAL, not vacuous.
    withAdvisoryLock: async <T>(_key: number, fn: (tx: PersistencePort) => Promise<T>) => {
      const vSnap = versions.length;
      const rSnap = runs.length;
      try {
        return await fn(port);
      } catch (err) {
        versions.length = vSnap;
        runs.length = rSnap;
        throw err;
      }
    },
    withTransaction: <T>(fn: (tx: PersistencePort) => Promise<T>) => fn(port),
  } as unknown as PersistenceFacilities;
  return { versions, runs, port, facilities };
}

const runtime: PricingRuntime = {
  mode: 'selfhosted',
  refreshUrl: 'https://raw.example/litellm.json',
  timeoutMs: 1000,
  maxBytes: 1_000_000,
};
const noFetch: PricingFetch = () => Promise.reject(new Error('not used'));

describe('PricingService — seed & idempotency', () => {
  it('seeds the bundled catalog once; a second seed is a no-op', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    const first = await svc.seed();
    expect(first).toBe(BUNDLED_PRICES.length);
    expect(await svc.seed()).toBe(0);
    const catalog = await svc.listCatalog(AT);
    expect(catalog.length).toBe(BUNDLED_PRICES.length);
    expect(catalog.some((r) => r.isFree)).toBe(true); // curated free set present
    // add-output-cap-guardrails: re-vendored caps land with the seed…
    const byKey = new Map(catalog.map((r) => [r.modelKey, r]));
    expect(byKey.get('openai:gpt-4o')?.maxOutputTokens).toBe(16384);
    expect(byKey.get('anthropic:claude-sonnet-4-5')?.maxOutputTokens).toBe(64000);
    // …while live-file-cap-less entries stay unknown (never guessed)
    expect(byKey.get('anthropic:claude-3-5-haiku-latest')?.maxOutputTokens).toBeNull();
  });
});

describe('PricingService — override & manual protection', () => {
  it('appends a manual version and a later seed does not clobber it', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.seed();
    const key = 'openai:gpt-4o';
    await svc.override(key, { inputPricePer1m: 99, outputPricePer1m: 199 }, day(2));
    const afterOverride = await svc.priceAt(key, AT); // AT < override date, still bundled
    expect(afterOverride?.source).toBe('bundled');
    const now = await svc.priceAt(key, day(3));
    expect(now).toMatchObject({ source: 'manual', inputPricePer1m: 99 });

    // a re-seed must not overwrite the manual override (its latest is manual)
    await svc.seed();
    const stillManual = await svc.priceAt(key, day(4));
    expect(stillManual?.source).toBe('manual');
  });

  it('rejects invalid override values', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await expect(
      svc.override('x:y', { inputPricePer1m: -1, outputPricePer1m: 1 }, new Date()),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(
      svc.override('x:y', { inputPricePer1m: 1, outputPricePer1m: 1, isFree: true }, new Date()),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });
});

describe('PricingService — refresh appends only on change', () => {
  it('a body refresh appends changed rows and no-ops unchanged ones', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.seed();
    // identical to the bundled row → no-op
    const same = await svc.refresh(
      {
        source: 'body',
        entries: [
          {
            modelKey: 'openai:gpt-4o',
            inputPricePer1m: 2.5,
            outputPricePer1m: 10,
            cacheReadPricePer1m: 1.25,
            contextWindow: 128000,
            maxOutputTokens: 16384,
            // The bundled gpt-4o row carries a batch pair (add-batch-inference);
            // "identical" now includes it — omitting the pair IS a change.
            batchInputPricePer1m: 1.25,
            batchOutputPricePer1m: 5,
            supportsTools: true,
            supportsVision: true,
          },
        ],
      },
      day(2),
    );
    expect(same).toBe(0);
    // changed → appends
    const changed = await svc.refresh(
      {
        source: 'body',
        entries: [{ modelKey: 'openai:gpt-4o', inputPricePer1m: 3, outputPricePer1m: 11 }],
      },
      day(3),
    );
    expect(changed).toBe(1);
    expect((await svc.priceAt('openai:gpt-4o', day(4)))?.inputPricePer1m).toBe(3);
  });

  it('a litellm refresh parses the fetched catalog and appends', async () => {
    const { port, facilities } = makeStore();
    const fetchImpl: PricingFetch = () =>
      Promise.resolve({
        'new-model': {
          litellm_provider: 'openai',
          mode: 'chat',
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
      });
    const svc = new PricingService(port, facilities, runtime, fetchImpl);
    const added = await svc.refresh({ source: 'litellm' }, day(2));
    expect(added).toBe(1);
    expect(await svc.priceAt('openai:new-model', AT)).toBeNull(); // AT is before the refresh
    expect((await svc.priceAt('openai:new-model', day(3)))?.inputPricePer1m).toBe(1);
  });
});

describe('PricingService — output caps (add-output-cap-guardrails)', () => {
  it('a cap-only change appends a version like any other flag change', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    const base = {
      modelKey: 'openai:cap-model',
      inputPricePer1m: 1,
      outputPricePer1m: 2,
      maxOutputTokens: 8192,
    };
    await svc.refresh({ source: 'body', entries: [base] }, day(2));
    // identical (cap included) → no-op
    expect(await svc.refresh({ source: 'body', entries: [base] }, day(3))).toBe(0);
    // SAME prices, different cap → appends
    const capOnly = await svc.refresh(
      { source: 'body', entries: [{ ...base, maxOutputTokens: 16384 }] },
      day(4),
    );
    expect(capOnly).toBe(1);
    expect((await svc.priceAt('openai:cap-model', day(5)))?.maxOutputTokens).toBe(16384);
    expect((await svc.priceAt('openai:cap-model', day(3)))?.maxOutputTokens).toBe(
      8192, // history intact
    );
  });

  it('a live-pull invalid/fractional cap drops the FIELD while the prices are written', async () => {
    const { port, facilities } = makeStore();
    const fetchImpl: PricingFetch = () =>
      Promise.resolve({
        'frac-cap': {
          litellm_provider: 'openai',
          mode: 'chat',
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
          max_output_tokens: 1.5, // fractional — parser drops the field, keeps the row
        },
      });
    const svc = new PricingService(port, facilities, runtime, fetchImpl);
    expect(await svc.refresh({ source: 'litellm' }, day(2))).toBe(1);
    const row = await svc.priceAt('openai:frac-cap', day(3));
    expect(row?.inputPricePer1m).toBe(1);
    expect(row?.maxOutputTokens).toBeNull();
  });

  it('a trusted invalid/fractional cap fails fast (manual override + admin body)', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    for (const bad of [1.5, 0, -1, Number.NaN]) {
      await expect(
        svc.override(
          'x:y',
          { inputPricePer1m: 1, outputPricePer1m: 1, maxOutputTokens: bad },
          new Date(),
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    }
    await expect(
      svc.refresh(
        {
          source: 'body',
          entries: [
            { modelKey: 'x:y', inputPricePer1m: 1, outputPricePer1m: 1, maxOutputTokens: 2.5 },
          ],
        },
        new Date(),
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('an override round-trips the cap', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.override(
      'openai:cap-rt',
      { inputPricePer1m: 1, outputPricePer1m: 2, maxOutputTokens: 4096 },
      day(2),
    );
    expect((await svc.priceAt('openai:cap-rt', day(3)))?.maxOutputTokens).toBe(4096);
  });
});

describe('bundled snapshot — the tri-state re-derive (honest-model-capabilities)', () => {
  it('derives null capability flags for entries LiteLLM does not annotate', () => {
    const byKey = new Map(BUNDLED_PRICES.map((p) => [p.modelKey, p]));
    // gpt-4o is annotated for tools and vision, but LiteLLM states nothing about
    // its reasoning support — that must be UNKNOWN, not a stored false.
    const gpt4o = byKey.get('openai:gpt-4o');
    expect(gpt4o).toMatchObject({ supportsTools: true, supportsVision: true });
    expect(gpt4o).not.toHaveProperty('supportsReasoning');

    // Across the whole snapshot, at least one flag is genuinely unstated —
    // otherwise this guard would pass vacuously on a fully-annotated snapshot.
    const unstated = BUNDLED_PRICES.filter(
      (p) =>
        p.supportsTools === undefined ||
        p.supportsVision === undefined ||
        p.supportsReasoning === undefined,
    );
    expect(unstated.length).toBeGreaterThan(0);
  });

  it('reaches an instance that already seeded the PRIOR snapshot', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    const priorVersion = new Date('2026-09-05T00:00:00.000Z');

    // An instance already carrying the prior snapshot's coerced `false`.
    await svc.refresh(
      {
        source: 'body',
        entries: [{ modelKey: 'openai:gpt-4o', inputPricePer1m: 2.5, outputPricePer1m: 10 }],
      },
      priorVersion,
    );
    expect((await svc.priceAt('openai:gpt-4o', priorVersion))?.supportsTools).toBeNull();

    // Boot seeding at the BUMPED version supersedes it with the honest derive.
    expect(await svc.seed()).toBeGreaterThan(0);
    const current = await svc.priceAt('openai:gpt-4o', new Date('2027-01-01T00:00:00.000Z'));
    expect(current?.supportsTools).toBe(true); // LiteLLM annotates gpt-4o
    expect(current?.supportsReasoning).toBeNull(); // …and says nothing about reasoning

    // The superseded row stays queryable at its own valid_from (invariant 4).
    expect((await svc.priceAt('openai:gpt-4o', priorVersion))?.supportsTools).toBeNull();
  });

  it('lands the 2026-11-25 batch cache rates on an instance that seeded the 2026-09-21 bundle (add-batch-cache-pricing)', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    const priorVersion = new Date('2026-09-21T00:00:00.000Z');

    // The previous bundle's claude-sonnet-4-5: synchronous rates, no batch pair.
    await svc.refresh(
      {
        source: 'body',
        entries: [
          {
            modelKey: 'anthropic:claude-sonnet-4-5',
            inputPricePer1m: 3,
            outputPricePer1m: 15,
            cacheReadPricePer1m: 0.3,
            cacheWritePricePer1m: 3.75,
            maxOutputTokens: 64000,
          },
        ],
      },
      priorVersion,
    );
    expect(
      (await svc.priceAt('anthropic:claude-sonnet-4-5', priorVersion))?.batchInputPricePer1m,
    ).toBeNull();

    // Boot seeding at the bumped version appends the refreshed row (the rates joined
    // change detection) and the keys this re-vendor added.
    expect(await svc.seed()).toBeGreaterThan(0);
    const after = new Date('2027-01-01T00:00:00.000Z');
    const refreshed = await svc.priceAt('anthropic:claude-sonnet-4-5', after);
    expect(refreshed).toMatchObject({
      source: 'bundled',
      batchInputPricePer1m: 1.5,
      batchOutputPricePer1m: 7.5,
      batchCacheWritePricePer1m: 1.875,
      cacheWrite1hPricePer1m: 6,
    });
    expect(refreshed?.batchCacheReadPricePer1m).toBeCloseTo(0.15, 12);
    expect(await svc.priceAt('anthropic:claude-sonnet-5-5', after)).toMatchObject({
      inputPricePer1m: 2,
      batchInputPricePer1m: 1,
      batchCacheWritePricePer1m: 1.25,
      batchCacheWrite1hPricePer1m: null,
    });
    // The superseded row stays queryable at its own valid_from (invariant 4).
    expect(
      (await svc.priceAt('anthropic:claude-sonnet-4-5', priorVersion))?.batchInputPricePer1m,
    ).toBeNull();
  });

  it('appends nothing when the content changes but the version does not', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.seed();
    // A re-derive landing at the SAME validFrom is discarded by the monotonicity
    // rule — which is why the bump is the mechanism, not the bookkeeping.
    expect(
      await svc.refresh(
        {
          source: 'body',
          entries: [
            {
              modelKey: 'openai:gpt-4o',
              inputPricePer1m: 2.5,
              outputPricePer1m: 10,
              supportsReasoning: true,
            },
          ],
        },
        BUNDLED_CATALOG_VERSION,
      ),
    ).toBe(0);
    const still = await svc.priceAt('openai:gpt-4o', new Date('2027-01-01T00:00:00.000Z'));
    expect(still?.supportsReasoning).toBeNull(); // the stale value survives
  });

  it('carries a version later than the one it must supersede', () => {
    // Without this bump `applyVersions` skips every corrected row on an instance
    // that already seeded the prior snapshot (monotonicity: `validFrom <= latest`
    // is a no-op), so the honest nulls would reach a fresh database and NO other.
    // The snapshot's JSON is unchanged by this work, so nothing else signals it.
    const supersedes = new Date('2026-09-05T00:00:00.000Z'); // add-batch-inference
    expect(BUNDLED_CATALOG_VERSION.getTime()).toBeGreaterThan(supersedes.getTime());
  });
});

describe('PricingService — tri-state capability flags (honest-model-capabilities)', () => {
  const base = {
    modelKey: 'openai:flag-model',
    inputPricePer1m: 1,
    outputPricePer1m: 2,
  };

  it('stores an unstated flag as null, distinguishable from an asserted false', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.refresh({ source: 'body', entries: [base] }, day(2));
    expect((await svc.priceAt('openai:flag-model', day(3)))?.supportsTools).toBeNull();

    await svc.refresh(
      { source: 'body', entries: [{ ...base, modelKey: 'openai:stated', supportsTools: false }] },
      day(2),
    );
    expect((await svc.priceAt('openai:stated', day(3)))?.supportsTools).toBe(false);
  });

  it('appends a version across the unknown boundary in BOTH directions', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    // unknown (flag omitted)
    await svc.refresh({ source: 'body', entries: [base] }, day(2));
    // identical → no-op, so the comparison is not merely "everything differs"
    expect(await svc.refresh({ source: 'body', entries: [base] }, day(3))).toBe(0);

    // unknown → false: a REAL change, not a no-op. A `?? false` comparison would
    // read both sides as false here and swallow it.
    expect(
      await svc.refresh({ source: 'body', entries: [{ ...base, supportsTools: false }] }, day(4)),
    ).toBe(1);
    expect((await svc.priceAt('openai:flag-model', day(5)))?.supportsTools).toBe(false);

    // false → unknown: the same boundary crossed the other way.
    expect(await svc.refresh({ source: 'body', entries: [base] }, day(6))).toBe(1);
    expect((await svc.priceAt('openai:flag-model', day(7)))?.supportsTools).toBeNull();

    // History is intact at every step (invariant 4).
    expect((await svc.priceAt('openai:flag-model', day(3)))?.supportsTools).toBeNull();
    expect((await svc.priceAt('openai:flag-model', day(5)))?.supportsTools).toBe(false);
  });

  it('an override round-trips an ASSERTED negative, distinct from an omitted flag', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    // A trusted source asserting "this model cannot call tools" is real
    // information — an operator correcting a wrong catalog row — and must survive
    // the write as `false`, not be flattened into the unknown it is not.
    await svc.override(
      'openai:asserted',
      { inputPricePer1m: 1, outputPricePer1m: 2, supportsTools: false },
      day(2),
    );
    expect((await svc.priceAt('openai:asserted', day(3)))?.supportsTools).toBe(false);

    // The same override omitting the flag stores unknown instead.
    await svc.override('openai:omitted', { inputPricePer1m: 1, outputPricePer1m: 2 }, day(2));
    expect((await svc.priceAt('openai:omitted', day(3)))?.supportsTools).toBeNull();
  });

  it('a flag-only change appends a version like any other flag change', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    const stated = { ...base, supportsVision: false };
    await svc.refresh({ source: 'body', entries: [stated] }, day(2));
    expect(await svc.refresh({ source: 'body', entries: [stated] }, day(3))).toBe(0);
    // SAME prices, flipped flag → appends
    expect(
      await svc.refresh({ source: 'body', entries: [{ ...stated, supportsVision: true }] }, day(4)),
    ).toBe(1);
    expect((await svc.priceAt('openai:flag-model', day(5)))?.supportsVision).toBe(true);
    expect((await svc.priceAt('openai:flag-model', day(3)))?.supportsVision).toBe(false);
  });
});

describe('PricingService — batch-tier pair (add-batch-inference)', () => {
  it('a batch-pair-only change appends a version like any other flag change', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    const base = {
      modelKey: 'openai:batch-model',
      inputPricePer1m: 2,
      outputPricePer1m: 8,
      batchInputPricePer1m: 1,
      batchOutputPricePer1m: 4,
    };
    await svc.refresh({ source: 'body', entries: [base] }, day(2));
    expect(await svc.refresh({ source: 'body', entries: [base] }, day(3))).toBe(0);
    // SAME sync prices, different batch pair → appends; history intact.
    expect(
      await svc.refresh(
        {
          source: 'body',
          entries: [{ ...base, batchInputPricePer1m: 0.9, batchOutputPricePer1m: 3.6 }],
        },
        day(4),
      ),
    ).toBe(1);
    expect((await svc.priceAt('openai:batch-model', day(5)))?.batchInputPricePer1m).toBe(0.9);
    expect((await svc.priceAt('openai:batch-model', day(3)))?.batchInputPricePer1m).toBe(1);
  });

  it('a trusted half pair or negative pair fails fast (manual override + admin body)', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await expect(
      svc.override(
        'x:y',
        { inputPricePer1m: 1, outputPricePer1m: 1, batchInputPricePer1m: 0.5 },
        new Date(),
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(
      svc.override(
        'x:y',
        {
          inputPricePer1m: 1,
          outputPricePer1m: 1,
          batchInputPricePer1m: -1,
          batchOutputPricePer1m: 1,
        },
        new Date(),
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(
      svc.refresh(
        {
          source: 'body',
          entries: [
            { modelKey: 'x:y', inputPricePer1m: 1, outputPricePer1m: 1, batchOutputPricePer1m: 2 },
          ],
        },
        new Date(),
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('a live pull with a half pair keeps the row and drops the pair; an override round-trips a full pair', async () => {
    const { port, facilities } = makeStore();
    const fetchImpl: PricingFetch = () =>
      Promise.resolve({
        'half-batch': {
          litellm_provider: 'openai',
          mode: 'chat',
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
          input_cost_per_token_batches: 0.0000005, // half → parser drops the pair, keeps the row
        },
      });
    const svc = new PricingService(port, facilities, runtime, fetchImpl);
    expect(await svc.refresh({ source: 'litellm' }, day(2))).toBe(1);
    const row = await svc.priceAt('openai:half-batch', day(3));
    expect(row?.inputPricePer1m).toBe(1);
    expect(row?.batchInputPricePer1m).toBeNull();
    await svc.override(
      'anthropic:claude-opus-5',
      {
        inputPricePer1m: 15,
        outputPricePer1m: 75,
        batchInputPricePer1m: 7.5,
        batchOutputPricePer1m: 37.5,
      },
      day(2),
    );
    expect((await svc.priceAt('anthropic:claude-opus-5', day(3)))?.batchOutputPricePer1m).toBe(
      37.5,
    );
  });
});

describe('PricingService — cache-TTL and batch cache rates (add-batch-cache-pricing)', () => {
  const PAIR = { batchInputPricePer1m: 1, batchOutputPricePer1m: 5 };
  const base = {
    modelKey: 'anthropic:cache-model',
    inputPricePer1m: 2,
    outputPricePer1m: 10,
    ...PAIR,
  };

  it('a refresh adding only a batch cache rate appends a version; the prior one stays', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.refresh({ source: 'body', entries: [base] }, day(2));
    // Every price already matches, so before the rates joined change detection this
    // was a silent no-op and existing rows could never gain them.
    expect(
      await svc.refresh(
        { source: 'body', entries: [{ ...base, batchCacheReadPricePer1m: 0.05 }] },
        day(3),
      ),
    ).toBe(1);
    expect((await svc.priceAt('anthropic:cache-model', day(4)))?.batchCacheReadPricePer1m).toBe(
      0.05,
    );
    expect(
      (await svc.priceAt('anthropic:cache-model', day(2)))?.batchCacheReadPricePer1m,
    ).toBeNull();
    // The very same entry again is a no-op.
    expect(
      await svc.refresh(
        { source: 'body', entries: [{ ...base, batchCacheReadPricePer1m: 0.05 }] },
        day(4),
      ),
    ).toBe(0);
  });

  it.each([
    ['cacheWrite1hPricePer1m', 4],
    ['batchCacheReadPricePer1m', 0.05],
    ['batchCacheWritePricePer1m', 1.25],
    ['batchCacheWrite1hPricePer1m', 2],
  ] as const)('a %s-only change appends a version', async (field, value) => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.refresh({ source: 'body', entries: [base] }, day(2));
    expect(
      await svc.refresh({ source: 'body', entries: [{ ...base, [field]: value }] }, day(3)),
    ).toBe(1);
    const row = await svc.priceAt('anthropic:cache-model', day(4));
    expect(row?.[field]).toBe(value);
    // The other three rates were not touched.
    const others = (
      [
        'cacheWrite1hPricePer1m',
        'batchCacheReadPricePer1m',
        'batchCacheWritePricePer1m',
        'batchCacheWrite1hPricePer1m',
      ] as const
    ).filter((f) => f !== field);
    for (const f of others) expect(row?.[f]).toBeNull();
  });

  it('a later refresh omitting a rate appends a version carrying null (never carried forward)', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    const withRates = {
      ...base,
      cacheWrite1hPricePer1m: 4,
      batchCacheReadPricePer1m: 0.05,
      batchCacheWritePricePer1m: 1.25,
    };
    await svc.refresh({ source: 'body', entries: [withRates] }, day(2));
    // The source stopped publishing the batch read: the pair and every other rate
    // are unchanged, yet the removal is a change like any other.
    const { batchCacheReadPricePer1m: _gone, ...without } = withRates;
    expect(await svc.refresh({ source: 'body', entries: [without] }, day(3))).toBe(1);
    const current = await svc.priceAt('anthropic:cache-model', day(4));
    expect(current?.batchCacheReadPricePer1m).toBeNull();
    expect(current?.batchCacheWritePricePer1m).toBe(1.25); // the others survive as stated
    expect(current?.cacheWrite1hPricePer1m).toBe(4);
    // History is never rewritten: the earlier version still carries the rate.
    expect((await svc.priceAt('anthropic:cache-model', day(2)))?.batchCacheReadPricePer1m).toBe(
      0.05,
    );
  });

  it('a live pull parses the four keys end to end and stores them', async () => {
    const { port, facilities } = makeStore();
    const fetchImpl: PricingFetch = () =>
      Promise.resolve({
        'claude-live': {
          litellm_provider: 'anthropic',
          mode: 'chat',
          input_cost_per_token: 0.000002,
          output_cost_per_token: 0.00001,
          cache_creation_input_token_cost_above_1hr: 0.000004,
          input_cost_per_token_batches: 0.000001,
          output_cost_per_token_batches: 0.000005,
          cache_read_input_token_cost_batches: 5e-8,
          cache_creation_input_token_cost_batches: 0.00000125,
        },
        // Batch cache keys but no pair: the parser drops them, the row still lands.
        'claude-nopair': {
          litellm_provider: 'anthropic',
          mode: 'chat',
          input_cost_per_token: 0.000002,
          output_cost_per_token: 0.00001,
          cache_read_input_token_cost_batches: 5e-8,
        },
      });
    const svc = new PricingService(port, facilities, runtime, fetchImpl);
    expect(await svc.refresh({ source: 'litellm' }, day(2))).toBe(2);
    const live = await svc.priceAt('anthropic:claude-live', day(3));
    expect(live).toMatchObject({
      cacheWrite1hPricePer1m: 4,
      batchCacheWritePricePer1m: 1.25,
      batchCacheWrite1hPricePer1m: null, // unpublished: unknown, never derived
    });
    expect(live?.batchCacheReadPricePer1m).toBeCloseTo(0.05, 12);
    const nopair = await svc.priceAt('anthropic:claude-nopair', day(3));
    expect(nopair?.inputPricePer1m).toBe(2);
    expect(nopair?.batchCacheReadPricePer1m).toBeNull();
  });

  it('an override with a batch cache rate and no pair is rejected before any DB call', async () => {
    const { port, facilities, versions } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    const lock = jest.spyOn(facilities, 'withAdvisoryLock');
    const latest = jest.spyOn(port.pricing, 'latest');
    await expect(
      svc.override(
        'anthropic:no-pair',
        { inputPricePer1m: 2, outputPricePer1m: 10, batchCacheReadPricePer1m: 0.05 },
        day(2),
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    // Each of the three batch cache rates alone is the same refusal.
    for (const field of ['batchCacheWritePricePer1m', 'batchCacheWrite1hPricePer1m'] as const) {
      await expect(
        svc.override(
          'anthropic:no-pair',
          { inputPricePer1m: 2, outputPricePer1m: 10, [field]: 1 },
          day(2),
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    }
    // An admin body fails the same way, and before the lock too.
    await expect(
      svc.refresh(
        {
          source: 'body',
          entries: [
            {
              modelKey: 'anthropic:no-pair',
              inputPricePer1m: 2,
              outputPricePer1m: 10,
              batchCacheReadPricePer1m: 0.05,
            },
          ],
        },
        day(2),
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(lock).not.toHaveBeenCalled();
    expect(latest).not.toHaveBeenCalled();
    expect(versions).toHaveLength(0);
  });

  it('a negative or non-finite cache rate fails fast for a trusted source', async () => {
    const { port, facilities, versions } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    const lock = jest.spyOn(facilities, 'withAdvisoryLock');
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const field of [
        'cacheWrite1hPricePer1m',
        'batchCacheReadPricePer1m',
        'batchCacheWritePricePer1m',
        'batchCacheWrite1hPricePer1m',
      ] as const) {
        await expect(
          svc.override('anthropic:bad', { ...base, [field]: bad }, day(2)),
        ).rejects.toBeInstanceOf(UnprocessableEntityException);
      }
    }
    expect(lock).not.toHaveBeenCalled();
    expect(versions).toHaveLength(0);
  });

  it('an override with a 1-hour rate alone appends a manual version', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    // No batch pair at all: the 1-hour write is a synchronous rate.
    expect(
      await svc.override(
        'anthropic:hour-only',
        { inputPricePer1m: 2, outputPricePer1m: 10, cacheWrite1hPricePer1m: 4 },
        day(2),
      ),
    ).toBe(1);
    const row = await svc.priceAt('anthropic:hour-only', day(3));
    expect(row).toMatchObject({
      source: 'manual',
      cacheWrite1hPricePer1m: 4,
      batchInputPricePer1m: null,
      batchCacheReadPricePer1m: null,
    });
  });

  it('an override supplies the batch pair with batch cache rates, and replaces the whole set', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.override(
      'anthropic:claude-sonnet-5-5',
      {
        ...base,
        cacheReadPricePer1m: 0.1,
        cacheWritePricePer1m: 2.5,
        cacheWrite1hPricePer1m: 4,
        batchCacheReadPricePer1m: 0.05,
        batchCacheWritePricePer1m: 1.25,
        batchCacheWrite1hPricePer1m: 2,
      },
      day(2),
    );
    const row = await svc.priceAt('anthropic:claude-sonnet-5-5', day(3));
    expect(row).toMatchObject({
      source: 'manual',
      batchCacheReadPricePer1m: 0.05,
      batchCacheWritePricePer1m: 1.25,
      batchCacheWrite1hPricePer1m: 2,
    });
    // A second override omitting the batch 1-hour rate stores it as unknown: an
    // override restates the WHOLE set, it never merges with the earlier version.
    await svc.override(
      'anthropic:claude-sonnet-5-5',
      { ...base, batchCacheReadPricePer1m: 0.05, batchCacheWritePricePer1m: 1.25 },
      day(3),
    );
    expect(
      (await svc.priceAt('anthropic:claude-sonnet-5-5', day(4)))?.batchCacheWrite1hPricePer1m,
    ).toBeNull();
  });

  it('a manual-latest key is still skipped by a refresh that carries cache rates', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    // The operator overrode the pair before this release: no batch cache rates.
    await svc.override('anthropic:claude-sonnet-5-5', base, day(2));
    expect(
      await svc.refresh(
        {
          source: 'body',
          entries: [
            {
              ...base,
              modelKey: 'anthropic:claude-sonnet-5-5',
              cacheWrite1hPricePer1m: 4,
              batchCacheReadPricePer1m: 0.05,
              batchCacheWritePricePer1m: 1.25,
            },
          ],
        },
        day(3),
      ),
    ).toBe(0);
    const row = await svc.priceAt('anthropic:claude-sonnet-5-5', day(4));
    expect(row).toMatchObject({
      source: 'manual',
      batchCacheReadPricePer1m: null,
      batchCacheWritePricePer1m: null,
      cacheWrite1hPricePer1m: null,
    });
    // A seed re-apply cannot clobber it either: it appends every bundled key EXCEPT this one.
    expect(await svc.seed()).toBe(
      BUNDLED_PRICES.filter((p) => p.modelKey !== 'anthropic:claude-sonnet-5-5').length,
    );
    expect((await svc.priceAt('anthropic:claude-sonnet-5-5', day(400)))?.source).toBe('manual');
  });
});

describe('PricingService — resolveForModel', () => {
  it('resolves a known provider via the catalog and an unknown host to unknown', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.seed();
    const model = {
      externalModelId: 'gpt-4o',
      inputPricePer1m: null,
      outputPricePer1m: null,
      isFree: false,
      listedInputPricePer1m: null,
      listedOutputPricePer1m: null,
      listedCacheReadPricePer1m: null,
      listedCacheWritePricePer1m: null,
      listedIsFree: null,
    };
    const known = await svc.resolveForModel(model, 'https://api.openai.com/v1', 'api_key', AT);
    expect(known).toMatchObject({ source: 'bundled', inputPricePer1m: 2.5 });
    const reseller = await svc.resolveForModel(model, 'https://reseller.example/v1', 'api_key', AT);
    expect(reseller).toBeNull(); // unknown host → no wrong price
    const local = await svc.resolveForModel(model, 'http://127.0.0.1:11434', 'local', AT);
    expect(local).toMatchObject({ source: 'local', inputPricePer1m: 0 });
  });

  it('falls back to the native-family row ONLY on a successful exact-key miss (add-native-price-fallback)', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    // Seed ONLY the native-family row — the openrouter channel key is absent.
    await port.pricing.insertVersion({
      modelKey: 'minimax:minimax-m3',
      inputPricePer1m: 0.3,
      outputPricePer1m: 1.2,
      cacheReadPricePer1m: 0.06,
      isFree: false,
      source: 'refresh',
      validFrom: new Date('2026-07-01T00:00:00Z'),
    });
    const model = {
      externalModelId: 'minimax/minimax-m3',
      inputPricePer1m: null,
      outputPricePer1m: null,
      isFree: false,
      listedInputPricePer1m: null,
      listedOutputPricePer1m: null,
      listedCacheReadPricePer1m: null,
      listedCacheWritePricePer1m: null,
      listedIsFree: null,
    };
    const snap = await svc.resolveForModel(model, 'https://openrouter.ai/api/v1', 'api_key', AT);
    expect(snap).toMatchObject({
      source: 'native_family',
      modelKey: 'minimax:minimax-m3',
      inputPricePer1m: 0.3,
      outputPricePer1m: 1.2,
      cacheReadPricePer1m: 0.06,
    });
    // An exact channel row, once appended, WINS for later resolutions (append race:
    // pricing is completion-time — a later `at` sees the exact row).
    await port.pricing.insertVersion({
      modelKey: 'openrouter:minimax/minimax-m3',
      inputPricePer1m: 0.35,
      outputPricePer1m: 1.1,
      isFree: false,
      source: 'refresh',
      validFrom: new Date('2026-08-15T00:00:00Z'),
    });
    const later = await svc.resolveForModel(
      model,
      'https://openrouter.ai/api/v1',
      'api_key',
      new Date('2026-08-16T00:00:00Z'),
    );
    expect(later).toMatchObject({ source: 'refresh', inputPricePer1m: 0.35 });
    // An unmapped vendor never borrows a family price.
    const unmapped = await svc.resolveForModel(
      { ...model, externalModelId: 'somevendor/model-1' },
      'https://openrouter.ai/api/v1',
      'api_key',
      AT,
    );
    expect(unmapped).toBeNull();
  });

  it('a thrown exact lookup PROPAGATES — a DB error is never treated as a catalog miss', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    const boom = new Error('pricing db down');
    port.pricing.priceAt = () => Promise.reject(boom);
    await expect(
      svc.resolveForModel(
        {
          externalModelId: 'minimax/minimax-m3',
          inputPricePer1m: null,
          outputPricePer1m: null,
          isFree: false,
          listedInputPricePer1m: null,
          listedOutputPricePer1m: null,
          listedCacheReadPricePer1m: null,
          listedCacheWritePricePer1m: null,
          listedIsFree: null,
        },
        'https://openrouter.ai/api/v1',
        'api_key',
        AT,
      ),
    ).rejects.toBe(boom); // no silent degrade to the native estimate
  });

  // add-batch-cache-pricing: the model's captured listed cache rates reach the SYNC
  // `listed` snapshot (the last resort, after every catalog path misses).
  it("carries the model's listed cache rates into a synchronous listed snapshot", async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.seed();
    // An unmapped host: no exact or native-family key, so only `listed` can price it.
    const listed = {
      externalModelId: 'brand-new-model',
      inputPricePer1m: null,
      outputPricePer1m: null,
      isFree: false,
      listedInputPricePer1m: 4,
      listedOutputPricePer1m: 16,
      listedCacheReadPricePer1m: 0.4,
      listedCacheWritePricePer1m: 5,
      listedIsFree: false,
    };
    const snap = await svc.resolveForModel(listed, 'https://reseller.example/v1', 'api_key', AT);
    expect(snap).toMatchObject({
      source: 'listed',
      priceVersionId: null,
      inputPricePer1m: 4,
      outputPricePer1m: 16,
      cacheReadPricePer1m: 0.4,
      cacheWritePricePer1m: 5,
      cacheWrite1hPricePer1m: null,
    });
    // A model that lists no cache rates carries null for each.
    const bare = await svc.resolveForModel(
      { ...listed, listedCacheReadPricePer1m: null, listedCacheWritePricePer1m: null },
      'https://reseller.example/v1',
      'api_key',
      AT,
    );
    expect(bare).toMatchObject({
      source: 'listed',
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
    });
    // The catalog still wins and its snapshot carries ITS rates, never the listed ones.
    const catalog = await svc.resolveForModel(
      { ...listed, externalModelId: 'gpt-4o' },
      'https://api.openai.com/v1',
      'api_key',
      AT,
    );
    expect(catalog).toMatchObject({ source: 'bundled', inputPricePer1m: 2.5 });
    expect(catalog?.cacheReadPricePer1m).not.toBe(0.4);
    expect(catalog?.cacheWritePricePer1m).not.toBe(5);
  });

  it('carries the 1-hour write rate of the catalog row into a synchronous snapshot', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.seed();
    const snap = await svc.resolveForModel(
      {
        externalModelId: 'claude-sonnet-5-5',
        inputPricePer1m: null,
        outputPricePer1m: null,
        isFree: false,
        listedInputPricePer1m: null,
        listedOutputPricePer1m: null,
        listedCacheReadPricePer1m: null,
        listedCacheWritePricePer1m: null,
        listedIsFree: null,
      },
      'https://api.anthropic.com/v1',
      'api_key',
      AT,
    );
    expect(snap).toMatchObject({ source: 'bundled', cacheWrite1hPricePer1m: 4 });
  });
});

describe('PricingService — resolveBatchPricing twin cache rates (add-batch-cache-pricing)', () => {
  const model = {
    externalModelId: 'claude-x',
    inputPricePer1m: null,
    outputPricePer1m: null,
    isFree: false,
    listedInputPricePer1m: 3,
    listedOutputPricePer1m: 15,
    // The model's OWN listed cache rates are synchronous rates: batch mode must never read them.
    listedCacheReadPricePer1m: 0.3,
    listedCacheWritePricePer1m: 3.75,
    listedIsFree: false,
  };

  it("passes the twin's listed cache rates into the batch snapshot, with a null 1-hour rate", async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.seed();
    // An unmapped host: no catalog row, so the twin's captured rate is the last resort.
    const { snapshot } = await svc.resolveBatchPricing(
      model,
      'https://reseller.example/v1',
      'api_key',
      AT,
      {
        inputPricePer1m: 1.5,
        outputPricePer1m: 7.5,
        cacheReadPricePer1m: 0.15,
        cacheWritePricePer1m: 1.875,
      },
    );
    expect(snapshot).toMatchObject({
      source: 'listed',
      mode: 'batch',
      priceVersionId: null,
      inputPricePer1m: 1.5,
      outputPricePer1m: 7.5,
      cacheReadPricePer1m: 0.15,
      cacheWritePricePer1m: 1.875,
      cacheWrite1hPricePer1m: null,
    });
  });

  it('a twin without cache rates yields null, and no twin yields an unknown batch price (never the sync listed rates)', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.seed();
    const noRates = await svc.resolveBatchPricing(
      model,
      'https://reseller.example/v1',
      'api_key',
      AT,
      {
        inputPricePer1m: 1.5,
        outputPricePer1m: 7.5,
        cacheReadPricePer1m: null,
        cacheWritePricePer1m: null,
      },
    );
    expect(noRates.snapshot).toMatchObject({
      source: 'listed',
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
    });
    const noTwin = await svc.resolveBatchPricing(
      model,
      'https://reseller.example/v1',
      'api_key',
      AT,
      null,
    );
    expect(noTwin.snapshot).toBeNull();
  });

  it('a catalog batch pair wins over the twin, and its snapshot carries its own batch cache rates', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.seed();
    const { snapshot } = await svc.resolveBatchPricing(
      { ...model, externalModelId: 'claude-sonnet-5-5' },
      'https://api.anthropic.com/v1',
      'api_key',
      AT,
      {
        inputPricePer1m: 9,
        outputPricePer1m: 9,
        cacheReadPricePer1m: 9,
        cacheWritePricePer1m: 9,
      },
    );
    expect(snapshot).toMatchObject({
      source: 'bundled',
      mode: 'batch',
      inputPricePer1m: 1,
      outputPricePer1m: 5,
      cacheWritePricePer1m: 1.25,
      // The exact Anthropic row states no batch 1-hour rate: the documented rule computes it
      // (add-bridge-cache-policy).
      cacheWrite1hPricePer1m: 2,
      cacheWrite1hBasis: 'documented_rule',
    });
    expect(snapshot?.cacheReadPricePer1m).toBeCloseTo(0.05, 12);
  });
});

describe('PricingService — refresh validation resilience (A-13)', () => {
  it('a live LiteLLM refresh skips one invalid (negative-price) entry instead of aborting', async () => {
    const { port, facilities } = makeStore();
    // One negative-cost row (invalid) alongside a valid one — a single bad UPSTREAM row
    // must not abort the whole refresh (which would drop the good update too).
    const catalog = {
      'good-model': {
        litellm_provider: 'openai',
        input_cost_per_token: 0.000002,
        output_cost_per_token: 0.000008,
      },
      'bad-model': {
        litellm_provider: 'openai',
        input_cost_per_token: -0.001, // negative → invalid
        output_cost_per_token: 0.000008,
      },
    };
    const fetch: PricingFetch = () => Promise.resolve(catalog);
    const svc = new PricingService(port, facilities, runtime, fetch);
    const written = await svc.refresh({ source: 'litellm' }, day(2));
    expect(written).toBe(1); // only the good model appended — the bad one skipped, not fatal
    expect(await svc.priceAt('openai:good-model', day(3))).not.toBeNull();
    expect(await svc.priceAt('openai:bad-model', day(3))).toBeNull();
  });

  it('an admin BODY refresh with an invalid entry fails-fast (operator input surfaced)', async () => {
    const { port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await expect(
      svc.refresh(
        {
          source: 'body',
          entries: [{ modelKey: 'x:y', inputPricePer1m: -1, outputPricePer1m: 1 }],
        },
        new Date(),
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });
});

describe('PricingService — refresh-run ledger + gates (add-pricing-refresh-ui)', () => {
  it('a litellm pull records a run ATOMICALLY with its counts — incl. a +0 unchanged completion', async () => {
    const { runs, port, facilities } = makeStore();
    const catalog = {
      'gpt-4o': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 2e-6,
      },
    };
    const fetch: PricingFetch = () => Promise.resolve(catalog);
    const svc = new PricingService(port, facilities, runtime, fetch);
    const added = await svc.refresh({ source: 'litellm' }, new Date('2026-01-02T00:00:00Z'));
    expect(added).toBe(1);
    expect(runs).toEqual([{ kind: 'litellm', added: 1, skipped: 0 }]);
    // Unchanged repeat: zero versions, but STILL a completed refresh run.
    const again = await svc.refresh({ source: 'litellm' }, new Date('2026-01-03T00:00:00Z'));
    expect(again).toBe(0);
    expect(runs[1]).toEqual({ kind: 'litellm', added: 0, skipped: 0 });
  });

  it('garbage bodies FAIL the run — no ledger row, no versions (r2-Med-4)', async () => {
    for (const body of [{}, [], 'nope', { error: 'x' }]) {
      const { versions, runs, port, facilities } = makeStore();
      const fetch: PricingFetch = () => Promise.resolve(body);
      const svc = new PricingService(port, facilities, runtime, fetch);
      await expect(svc.refresh({ source: 'litellm' }, new Date())).rejects.toThrow(
        /no accepted entries/,
      );
      expect(versions).toHaveLength(0);
      expect(runs).toHaveLength(0);
    }
  });

  it('an endpoint bundled re-apply records a bundled-kind run; boot seed records none', async () => {
    const { runs, port, facilities } = makeStore();
    const svc = new PricingService(port, facilities, runtime, noFetch);
    await svc.seed();
    expect(runs).toHaveLength(0); // boot seeding is not a run
    await svc.refresh({ source: 'bundled' }, new Date());
    expect(runs).toHaveLength(1);
    expect(runs[0]!.kind).toBe('bundled');
  });

  it('a ledger-insert failure rolls back with the versions (atomicity, r2-High-1)', async () => {
    const { versions, port, facilities } = makeStore();
    // Simulate a transactional failure surfacing from the run insert: the
    // whole advisory-lock callback rejects — nothing may be reported applied.
    (port.pricing as unknown as { insertRefreshRun: () => Promise<void> }).insertRefreshRun = () =>
      Promise.reject(new Error('ledger down'));
    const catalog = {
      'gpt-4o': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 2e-6,
      },
    };
    const fetch: PricingFetch = () => Promise.resolve(catalog);
    const svc = new PricingService(port, facilities, runtime, fetch);
    await expect(svc.refresh({ source: 'litellm' }, new Date())).rejects.toThrow(/ledger down/);
    // Rollback is REAL: the transactional fake restored both stores — no
    // version survives a failed ledger insert, and no run was recorded.
    expect(versions).toHaveLength(0);
  });

  it('cloud mode refuses refresh and override at the service boundary — seed still works (r2-High-2)', async () => {
    const { port, facilities } = makeStore();
    const cloud: PricingRuntime = { ...runtime, mode: 'cloud' };
    const svc = new PricingService(port, facilities, cloud, noFetch);
    await expect(svc.refresh({ source: 'bundled' }, new Date())).rejects.toThrow(/cloud mode/);
    await expect(
      svc.override('openai:x', { inputPricePer1m: 1, outputPricePer1m: 2 }, new Date()),
    ).rejects.toThrow(/cloud mode/);
    await expect(svc.seed()).resolves.toBeGreaterThan(0); // boot seeding exempt
  });
});

// add-bridge-dashboard design D4: the synchronous price is snapshotted beside the batch rates,
// from the rows the batch snapshot already loaded, by `resolveForModel`'s own rule.
describe('PricingService — resolveBatchPricing synchronous snapshot (add-bridge-dashboard)', () => {
  type ModelContext = Parameters<PricingService['resolveForModel']>[0];
  type Twin = Parameters<PricingService['resolveBatchPricing']>[4];

  const OPENROUTER = 'https://openrouter.ai/api/v1';
  const ANTHROPIC = 'https://api.anthropic.com/v1';
  const UNMAPPED = 'https://reseller.example/v1';
  const TWIN: Twin = {
    inputPricePer1m: 1.25,
    outputPricePer1m: 5,
    cacheReadPricePer1m: null,
    cacheWritePricePer1m: null,
  };
  const modelOf = (externalModelId: string, over: Partial<ModelContext> = {}): ModelContext => ({
    externalModelId,
    inputPricePer1m: null,
    outputPricePer1m: null,
    isFree: false,
    listedInputPricePer1m: null,
    listedOutputPricePer1m: null,
    listedCacheReadPricePer1m: null,
    listedCacheWritePricePer1m: null,
    listedIsFree: null,
    ...over,
  });

  /** A catalog with the shapes the rule distinguishes: an exact row with a batch pair, one
   * without it beside a native-family row, an absent exact row beside a native-family row, and
   * two exact `anthropic:` rows carrying the batch pair and no batch 1-hour figure. */
  async function setup() {
    const store = makeStore();
    const row = (
      modelKey: string,
      over: Partial<ModelPriceInput> & Pick<ModelPriceInput, 'inputPricePer1m'>,
    ) =>
      store.port.pricing.insertVersion({
        modelKey,
        outputPricePer1m: over.inputPricePer1m * 5,
        isFree: false,
        source: 'manual',
        validFrom: BUNDLED_CATALOG_VERSION,
        ...over,
      });
    await row('openrouter:openai/with-pair', {
      inputPricePer1m: 3,
      cacheReadPricePer1m: 0.3,
      cacheWritePricePer1m: 3.75,
      cacheWrite1hPricePer1m: 6,
      batchInputPricePer1m: 1.5,
      batchOutputPricePer1m: 7.5,
    });
    await row('openai:with-pair', {
      inputPricePer1m: 100,
      batchInputPricePer1m: 50,
      batchOutputPricePer1m: 250,
    });
    await row('openrouter:openai/no-pair', { inputPricePer1m: 3 });
    await row('openai:no-pair', {
      inputPricePer1m: 2,
      batchInputPricePer1m: 1,
      batchOutputPricePer1m: 5,
    });
    await row('openai:absent', {
      inputPricePer1m: 2,
      batchInputPricePer1m: 1,
      batchOutputPricePer1m: 5,
    });
    await row('anthropic:claude-hourly', {
      inputPricePer1m: 3,
      cacheWritePricePer1m: 3.75,
      cacheWrite1hPricePer1m: 6.5,
      batchInputPricePer1m: 1.5,
      batchOutputPricePer1m: 7.5,
    });
    await row('anthropic:claude-no-hourly', {
      inputPricePer1m: 3,
      batchInputPricePer1m: 1.5,
      batchOutputPricePer1m: 7.5,
    });
    const svc = new PricingService(store.port, store.facilities, runtime, noFetch);
    const priceAt = jest.spyOn(store.port.pricing, 'priceAt');
    const batch = (model: ModelContext, baseUrl: string, kind = 'api_key', twin: Twin = null) =>
      svc.resolveBatchPricing(model, baseUrl, kind, AT, twin);
    return { svc, priceAt, batch };
  }

  it.each([
    ['an exact row with a batch pair', 'openai/with-pair', ['openrouter:openai/with-pair']],
    [
      'an exact row without one (the native row is loaded)',
      'openai/no-pair',
      ['openrouter:openai/no-pair', 'openai:no-pair'],
    ],
    ['an absent exact row', 'openai/absent', ['openrouter:openai/absent', 'openai:absent']],
  ])('adds no catalog read: %s', async (_label, externalModelId, keys) => {
    const { priceAt, batch } = await setup();
    const { syncSnapshot } = await batch(modelOf(externalModelId), OPENROUTER);
    expect(syncSnapshot).not.toBeNull();
    expect(priceAt.mock.calls.map(([key]) => key)).toEqual(keys);
  });

  it('lets the native-family row contribute only when the exact row is absent', async () => {
    const { batch } = await setup();
    // Loaded for the batch pair, but the exact row prices a synchronous request.
    const withExact = await batch(modelOf('openai/no-pair'), OPENROUTER);
    expect(withExact.snapshot).toMatchObject({ source: 'native_family', inputPricePer1m: 1 });
    expect(withExact.syncSnapshot).toMatchObject({
      source: 'manual',
      modelKey: 'openrouter:openai/no-pair',
      inputPricePer1m: 3,
      outputPricePer1m: 15,
      mode: 'sync',
    });
    const absent = await batch(modelOf('openai/absent'), OPENROUTER);
    expect(absent.syncSnapshot).toMatchObject({
      source: 'native_family',
      modelKey: 'openai:absent',
      inputPricePer1m: 2,
      outputPricePer1m: 10,
      mode: 'sync',
    });
  });

  it('resolves exactly what a synchronous request would resolve, for every shape', async () => {
    const { svc, batch } = await setup();
    const listed = { listedInputPricePer1m: 4, listedOutputPricePer1m: 20 };
    const own = { inputPricePer1m: 7, outputPricePer1m: 9 };
    const table: [string, ModelContext, string, string][] = [
      ['exact with a pair', modelOf('openai/with-pair'), OPENROUTER, 'api_key'],
      ['exact without a pair', modelOf('openai/no-pair', listed), OPENROUTER, 'api_key'],
      ['native only', modelOf('openai/absent'), OPENROUTER, 'api_key'],
      ['listed only', modelOf('gpt-x', listed), UNMAPPED, 'api_key'],
      [
        'listed with cache rates',
        modelOf('gpt-x', {
          ...listed,
          listedCacheReadPricePer1m: 0.4,
          listedCacheWritePricePer1m: 5,
        }),
        UNMAPPED,
        'api_key',
      ],
      ['a model-own price', modelOf('gpt-x', own), UNMAPPED, 'custom'],
      ['an ignored model-own price', modelOf('openai/with-pair', own), OPENROUTER, 'api_key'],
      ['local', modelOf('llama'), 'http://localhost:11434/v1', 'local'],
      ['anthropic exact', modelOf('claude-hourly'), ANTHROPIC, 'api_key'],
      ['nothing known', modelOf('gpt-x'), UNMAPPED, 'api_key'],
    ];
    for (const [label, model, baseUrl, kind] of table) {
      const sync = await svc.resolveForModel(model, baseUrl, kind, AT);
      const { syncSnapshot } = await batch(model, baseUrl, kind, TWIN);
      expect({ label, snapshot: syncSnapshot }).toStrictEqual({ label, snapshot: sync });
    }
  });

  // A catalog row always states a synchronous pair, so "a batch price and no synchronous one" is
  // a model no catalog row prices, whose batch pair is the aggregator twin's listed rate.
  it.each([
    ['no price of its own', {}],
    ['half a listed price', { listedInputPricePer1m: 4 }],
    [
      'a listed 0/0 that is not free',
      { listedInputPricePer1m: 0, listedOutputPricePer1m: 0, listedIsFree: false },
    ],
  ] as [string, Partial<ModelContext>][])(
    'stores an unknown synchronous price as unknown, never as the batch rate: %s',
    async (_label, over) => {
      const { batch } = await setup();
      const { snapshot, syncSnapshot } = await batch(
        modelOf('gpt-x', over),
        UNMAPPED,
        'api_key',
        TWIN,
      );
      expect(syncSnapshot).toBeNull();
      expect(snapshot).toMatchObject({
        source: 'listed',
        mode: 'batch',
        inputPricePer1m: 1.25,
        outputPricePer1m: 5,
      });
    },
  );

  it('carries a model-own price and a local price with their sources', async () => {
    const { batch } = await setup();
    const own = await batch(
      modelOf('gpt-x', { inputPricePer1m: 7, outputPricePer1m: 9 }),
      UNMAPPED,
      'custom',
      TWIN,
    );
    expect(own.syncSnapshot).toMatchObject({
      source: 'model',
      inputPricePer1m: 7,
      outputPricePer1m: 9,
      mode: 'sync',
    });
    const local = await batch(modelOf('llama'), 'http://localhost:11434/v1', 'local');
    expect(local.syncSnapshot).toMatchObject({
      source: 'local',
      inputPricePer1m: 0,
      outputPricePer1m: 0,
      isFree: true,
    });
    // Batch mode resolves neither.
    expect(local.snapshot).toBeNull();
  });

  it.each([
    ['claude-hourly', 6.5],
    ['claude-no-hourly', null],
  ])(
    'takes the synchronous 1-hour write rate from the row alone, never the computed one: %s',
    async (externalModelId, own1h) => {
      const { batch } = await setup();
      const { snapshot, syncSnapshot } = await batch(modelOf(externalModelId), ANTHROPIC);
      expect(snapshot).toMatchObject({
        cacheWrite1hPricePer1m: 3,
        cacheWrite1hBasis: 'documented_rule',
      });
      expect(syncSnapshot).toMatchObject({
        source: 'manual',
        cacheWrite1hPricePer1m: own1h,
        cacheWrite1hBasis: null,
      });
    },
  );
});

// stop-pricing-subscriptions D1/D3/D13: a price that no catalog row can change is returned without
// reading the catalog, so a catalog read failure cannot fail the row that carries it.
describe('PricingService — resolveForModel never reads the catalog when the rung does not need it (stop-pricing-subscriptions)', () => {
  type ModelContext = Parameters<PricingService['resolveForModel']>[0];
  const OPENAI_URL = 'https://api.openai.com/v1';
  const OPENROUTER_URL = 'https://openrouter.ai/api/v1';
  const modelOf = (externalModelId: string, over: Partial<ModelContext> = {}): ModelContext => ({
    externalModelId,
    inputPricePer1m: null,
    outputPricePer1m: null,
    isFree: false,
    listedInputPricePer1m: null,
    listedOutputPricePer1m: null,
    listedCacheReadPricePer1m: null,
    listedCacheWritePricePer1m: null,
    listedIsFree: null,
    ...over,
  });
  const ZERO = {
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
  const INCLUDED = { ...ZERO, isFree: false, source: 'included' } as const;
  const PROVIDER_FREE = { ...ZERO, isFree: true, source: 'provider' } as const;

  /** A seeded catalog behind a spy, so a "never read" claim is a real assertion. `pricing.priceAt`
   * is what `resolveForModel` reads, exact and native-family alike. */
  async function setup() {
    const store = makeStore();
    const svc = new PricingService(store.port, store.facilities, runtime, noFetch);
    await svc.seed();
    const real = store.port.pricing.priceAt.bind(store.port.pricing);
    const priceAt = jest.fn(real);
    store.port.pricing.priceAt = priceAt;
    return { svc, priceAt, port: store.port };
  }
  const boom = new Error('pricing db down');

  it('a subscription provider never calls the catalog reader, though its model has a catalog row', async () => {
    const { svc, priceAt } = await setup();
    const snap = await svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'subscription', AT);
    expect(snap).toEqual(INCLUDED);
    expect(priceAt).not.toHaveBeenCalled();
    // The aggregator shape (exact + native-family reads) is skipped as well.
    const routed = await svc.resolveForModel(
      modelOf('minimax/minimax-m3'),
      OPENROUTER_URL,
      'subscription',
      AT,
    );
    expect(routed).toEqual(INCLUDED);
    expect(priceAt).not.toHaveBeenCalled();
  });

  it('a flat-rate or free-billed custom provider with no model-own price never calls the reader', async () => {
    const { svc, priceAt } = await setup();
    expect(
      await svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'custom', AT, 'flat_rate'),
    ).toEqual(INCLUDED);
    expect(await svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'custom', AT, 'free')).toEqual(
      PROVIDER_FREE,
    );
    expect(priceAt).not.toHaveBeenCalled();
  });

  it('a throwing catalog reader still yields the included snapshot, and the provider-free one', async () => {
    const { svc, port } = await setup();
    port.pricing.priceAt = () => Promise.reject(boom);
    expect(await svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'subscription', AT)).toEqual(
      INCLUDED,
    );
    expect(
      await svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'custom', AT, 'flat_rate'),
    ).toEqual(INCLUDED);
    expect(await svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'custom', AT, 'free')).toEqual(
      PROVIDER_FREE,
    );
  });

  it('a provider whose price depends on the catalog still reads it, and a failing reader still surfaces', async () => {
    const { svc, priceAt, port } = await setup();
    // api_key reads the catalog (and a billing mode on it is not consulted).
    expect(await svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'api_key', AT)).toMatchObject({
      source: 'bundled',
      inputPricePer1m: 2.5,
    });
    expect(priceAt).toHaveBeenCalledTimes(1);
    priceAt.mockClear();
    expect(
      await svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'api_key', AT, 'flat_rate'),
    ).toMatchObject({ source: 'bundled' });
    expect(priceAt).toHaveBeenCalledTimes(1);
    // custom billed per_token, absent or unrecognised reads it as before.
    for (const mode of [undefined, null, 'per_token', 'bogus'] as const) {
      priceAt.mockClear();
      expect(
        await svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'custom', AT, mode),
      ).toMatchObject({ source: 'bundled', inputPricePer1m: 2.5 });
      expect(priceAt).toHaveBeenCalledTimes(1);
    }
    // The native-family fallback is still consulted for an aggregator miss.
    priceAt.mockClear();
    await svc.resolveForModel(modelOf('minimax/minimax-m3'), OPENROUTER_URL, 'api_key', AT);
    expect(priceAt.mock.calls.length).toBeGreaterThanOrEqual(1);
    // ...and a failing reader still fails those, never degrading to a guess.
    port.pricing.priceAt = () => Promise.reject(boom);
    await expect(svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'api_key', AT)).rejects.toBe(
      boom,
    );
    await expect(
      svc.resolveForModel(modelOf('gpt-4o'), OPENAI_URL, 'custom', AT, 'per_token'),
    ).rejects.toBe(boom);
  });

  it("a model's own price on a flat-rate custom provider still wins, as the resolver decides", async () => {
    const { svc } = await setup();
    const own = modelOf('gpt-4o', { inputPricePer1m: 7, outputPricePer1m: 9 });
    expect(await svc.resolveForModel(own, OPENAI_URL, 'custom', AT, 'flat_rate')).toMatchObject({
      source: 'model',
      inputPricePer1m: 7,
      outputPricePer1m: 9,
    });
    expect(await svc.resolveForModel(own, OPENAI_URL, 'custom', AT, 'free')).toMatchObject({
      source: 'model',
    });
  });

  it('a subscription never takes a stale model-own or listed price: the included snapshot decides', async () => {
    const { svc, priceAt } = await setup();
    const stale = modelOf('gpt-4o', {
      inputPricePer1m: 7,
      outputPricePer1m: 9,
      listedInputPricePer1m: 3,
      listedOutputPricePer1m: 15,
    });
    expect(await svc.resolveForModel(stale, OPENAI_URL, 'subscription', AT)).toEqual(INCLUDED);
    expect(priceAt).not.toHaveBeenCalled();
  });

  it('the batch path never passes a billing mode: a batch job cannot record included or provider', async () => {
    const { svc } = await setup();
    const twin = {
      inputPricePer1m: 5,
      outputPricePer1m: 25,
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
    };
    // `resolveBatchPricing` has no billing-mode parameter at all: a custom provider's batch and
    // synchronous snapshots are exactly what they were before the setting existed.
    const custom = await svc.resolveBatchPricing(modelOf('gpt-4o'), OPENAI_URL, 'custom', AT, twin);
    for (const snap of [custom.snapshot, custom.syncSnapshot]) {
      expect(snap?.source).not.toBe('included');
      expect(snap?.source).not.toBe('provider');
    }
    expect(custom.syncSnapshot).toMatchObject({ source: 'bundled', inputPricePer1m: 2.5 });
    expect(custom.snapshot).not.toBeNull(); // so the subscription's null below is the rung's doing
    // A subscription has no batch price, whatever the catalog pair or the twin offers.
    const sub = await svc.resolveBatchPricing(
      modelOf('gpt-4o'),
      OPENAI_URL,
      'subscription',
      AT,
      twin,
    );
    expect(sub.snapshot).toBeNull();
    // ...and its synchronous settlement snapshot is withheld too, so a subscription can never hand
    // a job the included label that `batch_job_sync_price_source_valid` refuses (D13). It does not
    // rest on the one upstream refusal of a seam for this kind.
    expect(sub.syncSnapshot).toBeNull();
  });
});
