import { Inject, Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import {
  PERSISTENCE_FACILITIES,
  PERSISTENCE_PORT,
  deriveModelKey,
  deriveNativeFamilyKey,
  parseLiteLlmCatalog,
  resolveModelPrice,
  type BundledPrice,
  type ModelPriceInput,
  type ModelPriceRow,
  type ModelRow,
  type PersistenceFacilities,
  type PersistencePort,
  type PriceResolutionInput,
  type PriceSnapshot,
  type PricingStatusMeta,
} from '@polyrouter/shared/server';
import { BUNDLED_CATALOG_VERSION, BUNDLED_PRICES } from './bundled-catalog';
import type { fetchLiteLlmCatalog } from './litellm-fetch';

export const PRICING_RUNTIME = 'polyrouter:pricing-runtime';
export const PRICING_FETCH = 'polyrouter:pricing-fetch';

export interface PricingRuntime {
  readonly mode: 'selfhosted' | 'cloud';
  readonly refreshUrl: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}
export type PricingFetch = typeof fetchLiteLlmCatalog;

export interface OverrideInput {
  readonly inputPricePer1m: number;
  readonly outputPricePer1m: number;
  readonly cacheReadPricePer1m?: number;
  readonly cacheWritePricePer1m?: number;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  /** Batch-tier pair (add-batch-inference): both or neither — validated as a trusted source. */
  readonly batchInputPricePer1m?: number;
  readonly batchOutputPricePer1m?: number;
  /** Cache-write rate beyond the default TTL, and the batch-tier cache rates
   * (add-batch-cache-pricing). A batch cache rate needs the batch pair in the SAME body:
   * an override replaces the whole price set, so a rate it omits becomes unknown. */
  readonly cacheWrite1hPricePer1m?: number;
  readonly batchCacheReadPricePer1m?: number;
  readonly batchCacheWritePricePer1m?: number;
  readonly batchCacheWrite1hPricePer1m?: number;
  readonly supportsTools?: boolean;
  readonly supportsVision?: boolean;
  readonly supportsReasoning?: boolean;
  readonly isFree?: boolean;
}

export interface RefreshInput {
  readonly source: 'bundled' | 'body' | 'litellm';
  readonly entries?: BundledPrice[];
}

/** A stable advisory-lock key so seed/refresh/override serialize (invariant 4:
 * one write path, monotonic, manual-respecting). */
const PRICING_LOCK = 0x70726963; // 'pric'

function toInput(entry: BundledPrice, validFrom: Date, source: string): ModelPriceInput {
  return {
    modelKey: entry.modelKey,
    inputPricePer1m: entry.inputPricePer1m,
    outputPricePer1m: entry.outputPricePer1m,
    cacheReadPricePer1m: entry.cacheReadPricePer1m ?? null,
    cacheWritePricePer1m: entry.cacheWritePricePer1m ?? null,
    contextWindow: entry.contextWindow ?? null,
    maxOutputTokens: entry.maxOutputTokens ?? null,
    batchInputPricePer1m: entry.batchInputPricePer1m ?? null,
    batchOutputPricePer1m: entry.batchOutputPricePer1m ?? null,
    // add-batch-cache-pricing: a source that omits a rate writes NULL (unknown), never
    // the earlier version's value and never 0 — a rate is never carried forward.
    cacheWrite1hPricePer1m: entry.cacheWrite1hPricePer1m ?? null,
    batchCacheReadPricePer1m: entry.batchCacheReadPricePer1m ?? null,
    batchCacheWritePricePer1m: entry.batchCacheWritePricePer1m ?? null,
    batchCacheWrite1hPricePer1m: entry.batchCacheWrite1hPricePer1m ?? null,
    // Tri-state (honest-model-capabilities): an omitting source writes NULL, not
    // false. `?? false` here is what turned "LiteLLM said nothing" into "this model
    // cannot call tools" for the whole unannotated tail of the catalog.
    supportsTools: entry.supportsTools ?? null,
    supportsVision: entry.supportsVision ?? null,
    supportsReasoning: entry.supportsReasoning ?? null,
    isFree: entry.isFree ?? false,
    source,
    validFrom,
  };
}

function unchanged(entry: BundledPrice, latest: ModelPriceRow): boolean {
  return (
    entry.inputPricePer1m === latest.inputPricePer1m &&
    entry.outputPricePer1m === latest.outputPricePer1m &&
    (entry.cacheReadPricePer1m ?? null) === latest.cacheReadPricePer1m &&
    (entry.cacheWritePricePer1m ?? null) === latest.cacheWritePricePer1m &&
    (entry.contextWindow ?? null) === latest.contextWindow &&
    (entry.maxOutputTokens ?? null) === latest.maxOutputTokens &&
    // Null-aware (honest-model-capabilities): coercing to false here would make
    // unknown → false and false → unknown compare EQUAL and be skipped as no-ops —
    // and those are precisely the transitions the tri-state exists to record.
    (entry.supportsTools ?? null) === latest.supportsTools &&
    (entry.supportsVision ?? null) === latest.supportsVision &&
    (entry.supportsReasoning ?? null) === latest.supportsReasoning &&
    (entry.isFree ?? false) === latest.isFree &&
    // The batch pair participates like a cap (add-batch-inference): a changed
    // batch rate for a model whose sync prices are unchanged is a new version.
    (entry.batchInputPricePer1m ?? null) === latest.batchInputPricePer1m &&
    (entry.batchOutputPricePer1m ?? null) === latest.batchOutputPricePer1m &&
    // The four cache rates (add-batch-cache-pricing) participate exactly like the
    // batch pair, null-aware: without them a refresh of a model whose other fields
    // match is a no-op, so existing rows would never gain the rates, and a rate a
    // source stopped publishing would never be recorded as gone.
    (entry.cacheWrite1hPricePer1m ?? null) === latest.cacheWrite1hPricePer1m &&
    (entry.batchCacheReadPricePer1m ?? null) === latest.batchCacheReadPricePer1m &&
    (entry.batchCacheWritePricePer1m ?? null) === latest.batchCacheWritePricePer1m &&
    (entry.batchCacheWrite1hPricePer1m ?? null) === latest.batchCacheWrite1hPricePer1m
  );
}

function validate(entry: BundledPrice): void {
  const finite = (n: number | undefined): boolean => n === undefined || Number.isFinite(n);
  if (!Number.isFinite(entry.inputPricePer1m) || !Number.isFinite(entry.outputPricePer1m)) {
    throw new UnprocessableEntityException('prices must be finite numbers');
  }
  if (
    entry.inputPricePer1m < 0 ||
    entry.outputPricePer1m < 0 ||
    (entry.cacheReadPricePer1m ?? 0) < 0 ||
    (entry.cacheWritePricePer1m ?? 0) < 0 ||
    !finite(entry.cacheReadPricePer1m) ||
    !finite(entry.cacheWritePricePer1m)
  ) {
    throw new UnprocessableEntityException('prices must be finite and non-negative');
  }
  if (entry.isFree === true && (entry.inputPricePer1m !== 0 || entry.outputPricePer1m !== 0)) {
    throw new UnprocessableEntityException('a free model must have zero input/output price');
  }
  // Trusted-source fail-fast (add-output-cap-guardrails): the untrusted live
  // pull can never present an invalid cap here — the parser already dropped it.
  if (
    entry.maxOutputTokens !== undefined &&
    (!Number.isInteger(entry.maxOutputTokens) || entry.maxOutputTokens <= 0)
  ) {
    throw new UnprocessableEntityException('max_output_tokens must be a positive integer');
  }
  // Batch pair (add-batch-inference): both-or-neither, finite, non-negative. The
  // untrusted live pull can never present a half or negative pair — the parser
  // already dropped it — so this is the trusted-source fail-fast, like the cap.
  const hasIn = entry.batchInputPricePer1m !== undefined;
  const hasOut = entry.batchOutputPricePer1m !== undefined;
  if (hasIn !== hasOut) {
    throw new UnprocessableEntityException('batch prices must be supplied as an input/output pair');
  }
  if (
    hasIn &&
    (!finite(entry.batchInputPricePer1m) ||
      !finite(entry.batchOutputPricePer1m) ||
      (entry.batchInputPricePer1m ?? 0) < 0 ||
      (entry.batchOutputPricePer1m ?? 0) < 0)
  ) {
    throw new UnprocessableEntityException('batch prices must be finite and non-negative');
  }
  // Cache-write 1-hour and batch cache rates (add-batch-cache-pricing): finite and
  // non-negative, and a batch cache rate only beside the batch pair — the table's
  // `model_price_batch_cache_requires_pair` CHECK would refuse the insert, and
  // refusing it HERE (before the advisory lock) keeps a throw from rolling back the
  // whole apply. The untrusted live pull never presents one: the parser dropped it.
  const cacheRates = [
    entry.cacheWrite1hPricePer1m,
    entry.batchCacheReadPricePer1m,
    entry.batchCacheWritePricePer1m,
    entry.batchCacheWrite1hPricePer1m,
  ];
  if (cacheRates.some((rate) => rate !== undefined && (!Number.isFinite(rate) || rate < 0))) {
    throw new UnprocessableEntityException('cache prices must be finite and non-negative');
  }
  if (
    !hasIn &&
    (entry.batchCacheReadPricePer1m !== undefined ||
      entry.batchCacheWritePricePer1m !== undefined ||
      entry.batchCacheWrite1hPricePer1m !== undefined)
  ) {
    throw new UnprocessableEntityException(
      'batch cache prices require the batch input/output pair',
    );
  }
}

/** What a price resolution reads from a tenant model row. */
type PricedModel = Pick<
  ModelRow,
  | 'externalModelId'
  | 'inputPricePer1m'
  | 'outputPricePer1m'
  | 'isFree'
  | 'listedInputPricePer1m'
  | 'listedOutputPricePer1m'
  | 'listedCacheReadPricePer1m'
  | 'listedCacheWritePricePer1m'
  | 'listedIsFree'
>;

/** The resolver's model context: one mapping, so the synchronous and the batch snapshots of a
 * model are read from the same fields. `billingMode` (stop-pricing-subscriptions D13) is the
 * provider's billing setting and is passed ONLY on the synchronous recorded-cost path: the batch
 * and bridge paths call this without it, so a batch job can never record `included` or `provider`.
 * Absent keeps the input exactly as it was before the setting existed. */
function priceInputOf(
  model: PricedModel,
  providerKind: string,
  billingMode?: string | null,
): PriceResolutionInput {
  return {
    providerKind,
    modelInputPricePer1m: model.inputPricePer1m,
    modelOutputPricePer1m: model.outputPricePer1m,
    modelIsFree: model.isFree,
    listedInputPricePer1m: model.listedInputPricePer1m,
    listedOutputPricePer1m: model.listedOutputPricePer1m,
    listedCacheReadPricePer1m: model.listedCacheReadPricePer1m,
    listedCacheWritePricePer1m: model.listedCacheWritePricePer1m,
    listedIsFree: model.listedIsFree ?? false,
    ...(billingMode === undefined ? {} : { billingMode }),
  };
}

@Injectable()
export class PricingService {
  private readonly logger = new Logger('PricingService');

  constructor(
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
    @Inject(PERSISTENCE_FACILITIES) private readonly facilities: PersistenceFacilities,
    @Inject(PRICING_RUNTIME) private readonly runtime: PricingRuntime,
    @Inject(PRICING_FETCH) private readonly fetchCatalog: PricingFetch,
  ) {}

  priceAt(modelKey: string, at: Date): Promise<ModelPriceRow | null> {
    return this.db.pricing.priceAt(modelKey, at);
  }

  listCatalog(now: Date): Promise<ModelPriceRow[]> {
    return this.db.pricing.listLatest(now);
  }

  /**
   * The synchronous price of a model for a recorded row. `billingMode` is the DISPATCH-TIME provider
   * row's billing setting (stop-pricing-subscriptions D3/D13), read by the resolver for a `custom`
   * provider only; absent is `per_token`.
   *
   * When the deciding rung needs no catalog row (a `subscription` kind, or a `custom` provider billed
   * `flat_rate` or `free` whose model has no price of its own) the answer is returned WITHOUT the one
   * or two catalog `priceAt` reads, so a catalog read failure cannot fail a row whose price does not
   * depend on the catalog. The resolver stays the only authority: it is asked first, with no catalog
   * row, and only its included / provider-free answers (which no catalog row can change) end the
   * resolution here; every other answer falls through to the reads exactly as before.
   */
  async resolveForModel(
    model: PricedModel,
    providerBaseUrl: string | null,
    providerKind: string,
    at: Date,
    billingMode?: string | null,
  ): Promise<PriceSnapshot | null> {
    const input = priceInputOf(model, providerKind, billingMode);
    const early = resolveModelPrice(input, null, null);
    if (early !== null && (early.source === 'included' || early.source === 'provider')) {
      return early;
    }
    const key =
      providerBaseUrl !== null ? deriveModelKey(providerBaseUrl, model.externalModelId) : null;
    const catalogRow = key !== null ? await this.db.pricing.priceAt(key, at) : null;
    // Native-family fallback (add-native-price-fallback): consulted ONLY after a
    // SUCCESSFUL null exact lookup — a thrown lookup propagates into the writer's
    // bounded retry path (a DB error is never treated as a catalog miss, so an
    // estimated snapshot can never shadow an existing exact row).
    let nativeRow = null;
    if (key !== null && catalogRow === null) {
      const nativeKey = deriveNativeFamilyKey(
        key.slice(0, key.indexOf(':')),
        model.externalModelId,
      );
      if (nativeKey !== null) nativeRow = await this.db.pricing.priceAt(nativeKey, at);
    }
    return resolveModelPrice(input, catalogRow, nativeRow);
  }

  /**
   * The batch-mode snapshot (add-batch-inference D7) plus the catalog output cap
   * the ceiling needs — resolved ONCE at submission and stored on the job row.
   * `mode: 'batch'` resolves only batch-tier pairs: the exact row's pair, else the
   * native-family row's pair (an estimate), else the aggregator twin's captured
   * listed rate (`listedTwin`, an estimate), else unknown — never a synchronous
   * rate. The native row is consulted whenever the exact row has no pair, not only
   * when it is absent, because a pair is what batch mode is looking for.
   *
   * `syncSnapshot` (add-bridge-dashboard D4) is the SYNCHRONOUS price of the same
   * model at the same instant, resolved from the rows already loaded for the batch
   * snapshot and by `resolveForModel`'s own rule: no further catalog or model read.
   * It prices the settlement estimate only, never a cost, and it is null when the
   * synchronous price is unknown, never filled from a batch rate.
   */
  async resolveBatchPricing(
    model: PricedModel,
    providerBaseUrl: string | null,
    providerKind: string,
    at: Date,
    listedTwin: {
      inputPricePer1m: number | null;
      outputPricePer1m: number | null;
      /** The twin's captured listed cache rates (add-batch-cache-pricing); they price a
       * cached batch item only together with the twin's pair. */
      cacheReadPricePer1m: number | null;
      cacheWritePricePer1m: number | null;
    } | null,
  ): Promise<{
    snapshot: PriceSnapshot | null;
    syncSnapshot: PriceSnapshot | null;
    maxOutputTokens: number | null;
  }> {
    const key =
      providerBaseUrl !== null ? deriveModelKey(providerBaseUrl, model.externalModelId) : null;
    const catalogRow = key !== null ? await this.db.pricing.priceAt(key, at) : null;
    let nativeRow = null;
    if (key !== null && (catalogRow === null || catalogRow.batchInputPricePer1m === null)) {
      const nativeKey = deriveNativeFamilyKey(
        key.slice(0, key.indexOf(':')),
        model.externalModelId,
      );
      if (nativeKey !== null) nativeRow = await this.db.pricing.priceAt(nativeKey, at);
    }
    const input = priceInputOf(model, providerKind);
    const snapshot = resolveModelPrice(input, catalogRow, nativeRow, {
      mode: 'batch',
      listedBatchInputPricePer1m: listedTwin?.inputPricePer1m ?? null,
      listedBatchOutputPricePer1m: listedTwin?.outputPricePer1m ?? null,
      listedBatchCacheReadPricePer1m: listedTwin?.cacheReadPricePer1m ?? null,
      listedBatchCacheWritePricePer1m: listedTwin?.cacheWritePricePer1m ?? null,
    });
    // The native-family row counts only when the exact row is absent, the synchronous rule,
    // though this path also loads it when the exact row merely lacks a batch pair.
    // A subscription has no batch seam, and its synchronous price is now the included zero, a label
    // `batch_job.sync_price_source` refuses (stop-pricing-subscriptions D13): so the settlement
    // snapshot is withheld for that kind rather than left to a single upstream refusal. A batch job
    // never resolves through the subscription rung. `null` is the existing "synchronous price
    // unknown" value, never a zero standing in for it.
    const syncSnapshot =
      providerKind === 'subscription'
        ? null
        : resolveModelPrice(input, catalogRow, catalogRow === null ? nativeRow : null);
    return {
      snapshot,
      syncSnapshot,
      maxOutputTokens: catalogRow?.maxOutputTokens ?? nativeRow?.maxOutputTokens ?? null,
    };
  }

  /** The SINGLE write path. Serialized by an advisory lock; re-reads `latest`
   * inside the lock; skips a manual-latest (unless this is a manual), a
   * non-monotonic `valid_from`, and an unchanged entry. Returns rows written. */
  private applyVersions(
    entries: readonly BundledPrice[],
    validFrom: Date,
    source: string,
    skipInvalid = false,
    run?: { kind: 'litellm' | 'body' | 'bundled' },
  ): Promise<{ added: number; skipped: number }> {
    // Every entry is validated before it is written. A trusted/explicit source (bundled
    // snapshot, manual override, admin-supplied body) fails-fast on an invalid entry — a
    // real bug or bad operator input worth surfacing. Only the untrusted LIVE LiteLLM pull
    // (`skipInvalid`) skips + logs a bad row and continues, so one malformed upstream entry
    // can't throw inside the transaction and abort the WHOLE refresh, dropping every other
    // valid price update (A-13).
    //
    // For a trusted source, validate the WHOLE set up front — before acquiring the lock or
    // doing any DB work — so bad operator input is rejected without touching the database.
    if (!skipInvalid) for (const entry of entries) validate(entry);
    return this.facilities.withAdvisoryLock(PRICING_LOCK, async (tx) => {
      let written = 0;
      let skipped = 0;
      for (const entry of entries) {
        if (skipInvalid) {
          try {
            validate(entry);
          } catch (err) {
            skipped += 1;
            this.logger.warn(
              `pricing refresh (${source}): skipped invalid entry ${entry.modelKey}: ${(err as Error).message}`,
            );
            continue;
          }
        }
        const latest = await tx.pricing.latest(entry.modelKey);
        if (latest !== null) {
          if (source !== 'manual' && latest.source === 'manual') continue; // never clobber an override
          if (validFrom.getTime() <= latest.validFrom.getTime()) continue; // monotonic
          if (unchanged(entry, latest)) continue; // no-op
        }
        await tx.pricing.insertVersion(toInput(entry, validFrom, source));
        written += 1;
      }
      if (skipped > 0) {
        this.logger.warn(
          `pricing refresh (${source}): skipped ${String(skipped)} invalid entr(ies)`,
        );
      }
      // Run-ledger row (add-pricing-refresh-ui): INSIDE the same advisory-lock
      // transaction as the version apply — the catalog and the ledger commit
      // together or not at all (a completed refresh is never unrecorded, and
      // a recorded one is never uncommitted).
      if (run !== undefined) {
        await tx.pricing.insertRefreshRun({ kind: run.kind, added: written, skipped });
      }
      return { added: written, skipped };
    });
  }

  async seed(): Promise<number> {
    // Boot seeding is deterministic and runs in EVERY mode (the cloud gate
    // below covers only the OPERATOR entrypoints); it is not a refresh run.
    const { added } = await this.applyVersions(BUNDLED_PRICES, BUNDLED_CATALOG_VERSION, 'bundled');
    return added;
  }

  async override(modelKey: string, prices: OverrideInput, now: Date): Promise<number> {
    this.assertMutable(); // FIRST (r3-Low-6): the mode refusal is deterministic, never shadowed by validation
    const entry: BundledPrice = {
      modelKey,
      inputPricePer1m: prices.inputPricePer1m,
      outputPricePer1m: prices.outputPricePer1m,
      ...(prices.batchInputPricePer1m !== undefined
        ? { batchInputPricePer1m: prices.batchInputPricePer1m }
        : {}),
      ...(prices.batchOutputPricePer1m !== undefined
        ? { batchOutputPricePer1m: prices.batchOutputPricePer1m }
        : {}),
      ...(prices.cacheReadPricePer1m !== undefined
        ? { cacheReadPricePer1m: prices.cacheReadPricePer1m }
        : {}),
      ...(prices.cacheWritePricePer1m !== undefined
        ? { cacheWritePricePer1m: prices.cacheWritePricePer1m }
        : {}),
      ...(prices.cacheWrite1hPricePer1m !== undefined
        ? { cacheWrite1hPricePer1m: prices.cacheWrite1hPricePer1m }
        : {}),
      ...(prices.batchCacheReadPricePer1m !== undefined
        ? { batchCacheReadPricePer1m: prices.batchCacheReadPricePer1m }
        : {}),
      ...(prices.batchCacheWritePricePer1m !== undefined
        ? { batchCacheWritePricePer1m: prices.batchCacheWritePricePer1m }
        : {}),
      ...(prices.batchCacheWrite1hPricePer1m !== undefined
        ? { batchCacheWrite1hPricePer1m: prices.batchCacheWrite1hPricePer1m }
        : {}),
      ...(prices.contextWindow !== undefined ? { contextWindow: prices.contextWindow } : {}),
      ...(prices.maxOutputTokens !== undefined ? { maxOutputTokens: prices.maxOutputTokens } : {}),
      ...(prices.supportsTools !== undefined ? { supportsTools: prices.supportsTools } : {}),
      ...(prices.supportsVision !== undefined ? { supportsVision: prices.supportsVision } : {}),
      ...(prices.supportsReasoning !== undefined
        ? { supportsReasoning: prices.supportsReasoning }
        : {}),
      ...(prices.isFree !== undefined ? { isFree: prices.isFree } : {}),
    };
    validate(entry);
    const { added } = await this.applyVersions([entry], now, 'manual');
    return added;
  }

  /** Operator-mutation gate (add-pricing-refresh-ui): the archived contract
   * disables global-catalog mutations in cloud mode; enforced HERE so no
   * internal caller (the scheduler included) can bypass the HTTP guard.
   * Boot `seed()` is deliberately exempt. */
  private assertMutable(): void {
    if (this.runtime.mode !== 'selfhosted') {
      throw new Error('catalog mutations are disabled in cloud mode');
    }
  }

  async refresh(input: RefreshInput, now: Date): Promise<number> {
    this.assertMutable(); // cloud never mutates the global catalog (defense in depth)
    if (input.source === 'bundled') {
      // An ENDPOINT-invoked bundled re-apply is an operator action — recorded
      // as a bundled-kind run (boot seeding records nothing).
      const { added } = await this.applyVersions(
        BUNDLED_PRICES,
        BUNDLED_CATALOG_VERSION,
        'bundled',
        false,
        { kind: 'bundled' },
      );
      return added;
    }
    if (input.source === 'body') {
      // Admin-supplied body: fail-fast in applyVersions on any invalid entry (bad operator
      // input is worth surfacing, not silently dropping).
      const { added } = await this.applyVersions(input.entries ?? [], now, 'refresh', false, {
        kind: 'body',
      });
      return added;
    }
    // litellm: guarded fetch → parse → apply. `skipInvalid`: one malformed UPSTREAM row is
    // skipped+logged, not fatal, so it can't abort the whole refresh (A-13).
    const json = await this.fetchCatalog(this.runtime.refreshUrl, {
      mode: this.runtime.mode,
      timeoutMs: this.runtime.timeoutMs,
      maxBytes: this.runtime.maxBytes,
    });
    const entries = parseLiteLlmCatalog(json);
    // A live pull COMPLETES only with a populated, accepted catalog: valid
    // JSON that parses to zero entries ({}, [], scalars, all-malformed) is a
    // FAILED run — garbage must never advance freshness as "+0 — no changes".
    if (entries.length === 0) {
      throw new Error('pricing refresh (litellm): catalog yielded no accepted entries');
    }
    const { added } = await this.applyVersions(entries, now, 'refresh', true, {
      kind: 'litellm',
    });
    this.logger.log(`pricing refresh (litellm): ${String(added)} version(s) appended`);
    return added;
  }

  status(now: Date): Promise<PricingStatusMeta> {
    return this.db.pricing.statusMeta(now);
  }
}
