/**
 * Pure pricing resolution (#8, §7.7) — no DB, no clock, no network, so both the
 * control-plane management view and #11's data-plane cost path resolve
 * identically. Cost is NOT computed here; this returns unit prices + provenance
 * for #11 to snapshot (invariant 4).
 *
 * Every rate is read from its source, with one labelled exception computed here and
 * nowhere else: the batch 1-hour cache-write rate of an `anthropic:` catalog row that
 * states none (add-bridge-cache-policy, `documented-rule`).
 *
 * Plan traffic carries no price (stop-pricing-subscriptions): a `subscription` kind, and a
 * `custom` provider the owner billed `flat_rate`, resolve to the fixed INCLUDED snapshot, and a
 * `custom` provider billed `free` to the fixed PROVIDER-FREE snapshot. Both are synthesized here
 * like the `local` one (all five unit prices 0, so the one cost formula yields 0 for every usage
 * component and no cache token ever makes a cost unknown) and are never catalog rows.
 */
import { DOCUMENTED_1H_WRITE_RULE, type CacheWrite1hBasis } from '../../pricing-rules';
import type { ModelPriceRow } from '../db/schema';
import { documentedBatch1hWrite } from './documented-rule';

/** The ONE runtime list of every label the resolver can report as a price's provenance, in the order
 * of the resolver's rungs (stop-pricing-subscriptions task 1.7). `PriceSource` is derived from it,
 * so a label added to the type is added here, and the two `batch_job` source CHECKs are pinned
 * against it (`batch-jobs.queries.spec.ts`): a widened vocabulary fails that drift guard until the
 * CHECKs are consciously changed.
 *   - `model` / `local`: a model's own price, a local model's free price (sync mode only);
 *   - `bundled` / `refresh` / `manual`: a versioned catalog row; `native_family`: a native-family
 *     catalog row borrowed after an exact miss; `listed`: the provider's own listed estimate;
 *   - `included`: plan traffic, a `subscription` kind or a flat-rate `custom` provider (a known zero);
 *   - `provider`: a `custom` provider the owner billed `free` (a known, labelled zero). */
export const PRICE_SOURCES = [
  'model',
  'local',
  'bundled',
  'refresh',
  'manual',
  'native_family',
  'listed',
  'included',
  'provider',
] as const;
export type PriceSource = (typeof PRICE_SOURCES)[number];

/** How a `custom` provider is billed (stop-pricing-subscriptions D13): the owner's own statement
 * about the endpoint, one setting for every model. `per_token` is today's behaviour. The column is
 * plain text with no CHECK, so the resolver treats ANY other string as `per_token` and never sees a
 * fourth state. */
export const BILLING_MODES = ['per_token', 'flat_rate', 'free'] as const;
export type BillingMode = (typeof BILLING_MODES)[number];

/** A resolved unit-price snapshot. `priceVersionId`/`validFrom` are set for a
 * catalog hit so #11 can record exactly which version priced the request. */
export interface PriceSnapshot {
  readonly priceVersionId: string | null;
  readonly modelKey: string | null;
  readonly inputPricePer1m: number;
  readonly outputPricePer1m: number;
  readonly cacheReadPricePer1m: number | null;
  readonly cacheWritePricePer1m: number | null;
  /** The rate for a cache write held for one hour (add-batch-cache-pricing),
   * beside `cacheWritePricePer1m`, which stays the provider's default-TTL write
   * rate. A catalog or native-family snapshot copies its row's value; a model-own,
   * local or listed snapshot carries null (no source states a 1-hour rate for
   * them). A batch snapshot built from an exact `anthropic:` row that states none
   * carries the documented rule's value (`cacheWrite1hBasis`). Null = unknown,
   * never "free". */
  readonly cacheWrite1hPricePer1m: number | null;
  /** The provenance of `cacheWrite1hPricePer1m` (add-bridge-cache-policy):
   * `documented_rule` when it was computed by a provider's documented rule, null
   * when it is sourced or absent. REQUIRED, never optional, so a site that copies
   * snapshot fields one by one cannot silently drop the label. */
  readonly cacheWrite1hBasis: CacheWrite1hBasis | null;
  readonly isFree: boolean;
  readonly source: PriceSource;
  readonly validFrom: Date | null;
  /** Which rate rule produced this snapshot (add-batch-inference): `sync` is
   * every pre-existing path byte-for-byte; `batch` resolves only batch-tier
   * pairs and never substitutes a synchronous rate. */
  readonly mode: PriceMode;
}

export type PriceMode = 'sync' | 'batch';

/** Batch-mode resolution options (add-batch-inference). `listedBatch*` is the
 * aggregator twin's captured rate (the base model's `:batch` sibling, per
 * `model-variants`), supplied by the caller — the LAST resort in batch mode,
 * consulted only when neither catalog row carries a batch pair. */
export interface PriceResolutionOptions {
  readonly mode?: PriceMode;
  readonly listedBatchInputPricePer1m?: number | null;
  readonly listedBatchOutputPricePer1m?: number | null;
  /** The twin's captured listed cache rates (add-batch-cache-pricing), read only
   * together with its listed pair: the twin path takes its cache rates from the
   * SAME source as its pair, with a null 1-hour rate. */
  readonly listedBatchCacheReadPricePer1m?: number | null;
  readonly listedBatchCacheWritePricePer1m?: number | null;
}

/** What the resolver needs about a tenant model (the caller supplies the catalog
 * row separately, from `priceAt(deriveModelKey(...), at)`). */
export interface PriceResolutionInput {
  readonly providerKind: string;
  readonly modelInputPricePer1m: number | null;
  readonly modelOutputPricePer1m: number | null;
  readonly modelIsFree: boolean;
  /** The per-model provider-`listed` estimate captured at `sync-models`
   * (record-listed-price-fallback) — the LAST-resort fallback, consulted ONLY
   * after every catalog path misses, and marked as an estimate. Null when the
   * provider listed no price for this model. */
  readonly listedInputPricePer1m: number | null;
  readonly listedOutputPricePer1m: number | null;
  /** The model's captured listed cache-read / cache-write rates
   * (add-batch-cache-pricing), carried by the `listed` snapshot only. REQUIRED
   * (`number | null`), never optional: an optional field would let any site that
   * copies listed fields one by one drop it silently, and a listed-priced cached
   * request would keep recording a null cost. A required field makes the compiler
   * find every copying site. */
  readonly listedCacheReadPricePer1m: number | null;
  readonly listedCacheWritePricePer1m: number | null;
  readonly listedIsFree: boolean;
  /** The provider's billing mode (stop-pricing-subscriptions D13), read by a `custom` provider in
   * SYNC mode only: `flat_rate` → the included snapshot, `free` → the provider-free snapshot, after
   * a model's own price and before any catalog row. OPTIONAL on purpose: absent, null or any
   * unrecognised string behaves as `per_token`, so a caller that has no such setting (the batch and
   * bridge pricing paths never pass one) is unchanged. */
  readonly billingMode?: string | null;
}

/** A catalog row ready to seed/append (no id/createdAt). */
export interface BundledPrice {
  readonly modelKey: string;
  readonly inputPricePer1m: number;
  readonly outputPricePer1m: number;
  readonly cacheReadPricePer1m?: number;
  readonly cacheWritePricePer1m?: number;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly supportsTools?: boolean;
  readonly supportsVision?: boolean;
  readonly supportsReasoning?: boolean;
  readonly isFree?: boolean;
  /** Batch-tier pair (add-batch-inference): both present or both absent. */
  readonly batchInputPricePer1m?: number;
  readonly batchOutputPricePer1m?: number;
  /** Cache-write rate beyond the default TTL, and the batch-tier cache rates
   * (add-batch-cache-pricing). Each is sourced, never derived from a multiplier;
   * absent = unknown. A batch cache rate is present only beside the batch pair. */
  readonly cacheWrite1hPricePer1m?: number;
  readonly batchCacheReadPricePer1m?: number;
  readonly batchCacheWritePricePer1m?: number;
  readonly batchCacheWrite1hPricePer1m?: number;
}

/** Provider base_url host → LiteLLM `litellm_provider` family. Aligned to
 * LiteLLM's namespace so a catalog key and a derived key are byte-identical. */
export const PROVIDER_FAMILY_HOSTS: Readonly<Record<string, string>> = {
  'api.openai.com': 'openai',
  'api.anthropic.com': 'anthropic',
  'generativelanguage.googleapis.com': 'gemini',
  'api.deepseek.com': 'deepseek',
  'api.mistral.ai': 'mistral',
  'api.groq.com': 'groq',
  'openrouter.ai': 'openrouter',
  'api.x.ai': 'xai',
  'api.cohere.ai': 'cohere',
  'api.cohere.com': 'cohere',
  'api.together.xyz': 'together_ai',
  'api.perplexity.ai': 'perplexity',
  // §8 BYOK families — ONLY the international (USD-billed) endpoints are mapped, so
  // a bundled/refresh USD price is correct. The China-domestic endpoints
  // (dashscope.aliyuncs.com, api.moonshot.cn, api.minimax.chat, open.bigmodel.cn)
  // bill in CNY and are deliberately left unmapped → null (unknown, not a
  // currency-wrong cost — invariant 4's "unknown rather than wrong").
  'dashscope-intl.aliyuncs.com': 'dashscope',
  'api.moonshot.ai': 'moonshot',
  'api.minimax.io': 'minimax', // NOTE: api.minimaxi.com is the CNY endpoint — left unmapped
  'api.z.ai': 'zai',
};

/** THE single key builder — used by both the LiteLLM parser and `deriveModelKey`
 * so keys round-trip. `family` is a `litellm_provider`; one leading
 * `"<family>/"` is stripped (LiteLLM keys `gemini/gemini-1.5-pro`, providers
 * return the bare `gemini-1.5-pro`). */
export function canonicalModelKey(family: string, modelId: string): string {
  const f = family.trim().toLowerCase();
  let id = modelId.trim().toLowerCase();
  const prefix = `${f}/`;
  if (id.startsWith(prefix)) id = id.slice(prefix.length);
  return `${f}:${id}`;
}

/** Aggregator billing families eligible for the native-family price fallback
 * (add-native-price-fallback). Direct providers NEVER fall back. */
export const AGGREGATOR_FAMILIES: readonly string[] = ['openrouter'];

/** Aggregator vendor slug → LiteLLM family. ALLOWLIST-ONLY (no fuzzy matching —
 * a wrong mapping would price the wrong vendor's model): identity entries for
 * slugs that ARE LiteLLM families, plus aliases VERIFIED against the LiteLLM key
 * namespace. Extended by ordinary PRs. */
export const AGGREGATOR_VENDOR_FAMILIES: Readonly<Record<string, string>> = {
  minimax: 'minimax',
  openai: 'openai',
  anthropic: 'anthropic',
  deepseek: 'deepseek',
  mistral: 'mistral',
  cohere: 'cohere',
  perplexity: 'perplexity',
  'x-ai': 'xai',
  google: 'gemini',
  moonshotai: 'moonshot',
  mistralai: 'mistral',
};

/**
 * The native-family catalog key for the channel-miss fallback
 * (add-native-price-fallback), or null when no CONSERVATIVE derivation exists:
 * aggregator billing families only, `vendor/`-prefixed ids only, vendor through
 * the allowlist. Inputs are trimmed + lowercased BEFORE the allowlist lookups
 * (`MiniMax/MiniMax-M3` must map). Variant suffixes (`:free`) are PRESERVED in
 * the derived key — such SKUs miss the native family and stay unknown rather
 * than borrowing the paid unsuffixed rate.
 */
export function deriveNativeFamilyKey(
  billingFamily: string,
  externalModelId: string,
): string | null {
  if (!AGGREGATOR_FAMILIES.includes(billingFamily.trim().toLowerCase())) return null;
  const id = externalModelId.trim().toLowerCase();
  const slash = id.indexOf('/');
  if (slash <= 0 || slash === id.length - 1) return null;
  // Trim EACH segment (provider lists can carry stray whitespace verbatim);
  // an empty trimmed segment is malformed → no fallback.
  const vendor = id.slice(0, slash).trim();
  const rest = id.slice(slash + 1).trim();
  if (vendor === '' || rest === '') return null;
  const family = AGGREGATOR_VENDOR_FAMILIES[vendor];
  if (family === undefined) return null;
  return canonicalModelKey(family, rest);
}

/** THE single host→family resolution, shared by price-key derivation and
 * `model-variants` scoping (add-model-variant-detection): both must agree on
 * what "this provider's billing family" means, and a second host list free to
 * drift from this one is exactly what the one-canonicalizer rule forbids.
 * Returns null for an unparseable URL or an unmapped host. */
export function deriveProviderFamily(providerBaseUrl: string): string | null {
  let host: string;
  try {
    host = new URL(providerBaseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  return PROVIDER_FAMILY_HOSTS[host] ?? null;
}

/** Map a tenant provider (host) + model id to a catalog key, or null when the
 * host is not a known family — an unknown/reseller host NEVER inherits a
 * well-known provider's price (cost-correctness). */
export function deriveModelKey(providerBaseUrl: string, externalModelId: string): string | null {
  const family = deriveProviderFamily(providerBaseUrl);
  if (family === null) return null;
  return canonicalModelKey(family, externalModelId);
}

/** The two fixed zero snapshots (stop-pricing-subscriptions D1/D2): ALL FIVE unit prices are 0 (never
 * null, so cache reads and 1-hour writes on an Anthropic-protocol plan cost 0 instead of an
 * unknown), no version, no model key, not an estimate. The INCLUDED one has `isFree: false`, so it
 * is never the `$0 free` state; the PROVIDER-FREE one is identical but `isFree: true` with source
 * `provider`. Synthesized here, never a `model_price` row. */
function zeroSnapshot(source: 'included' | 'provider'): PriceSnapshot {
  return {
    priceVersionId: null,
    modelKey: null,
    inputPricePer1m: 0,
    outputPricePer1m: 0,
    cacheReadPricePer1m: 0,
    cacheWritePricePer1m: 0,
    cacheWrite1hPricePer1m: 0,
    cacheWrite1hBasis: null,
    isFree: source === 'provider',
    source,
    validFrom: null,
    mode: 'sync',
  };
}

/** Resolve unit prices by precedence: subscription-included → Model-own → local-free → custom
 * billing mode (included / provider-free) → exact catalog → native-family catalog (flagged
 * `native_family`) → provider-listed estimate → null. A null return means "price unknown" —
 * distinct from `usage_estimated` (missing token usage); the caller records it and never guesses a
 * cost. `nativeCatalogRow` is supplied by the caller ONLY for aggregator channels (per
 * `deriveNativeFamilyKey`) and is consulted ONLY when the exact row missed. In batch mode a
 * subscription is null and the billing mode is never read. */
export function resolveModelPrice(
  input: PriceResolutionInput,
  catalogRow: ModelPriceRow | null,
  nativeCatalogRow: ModelPriceRow | null = null,
  opts: PriceResolutionOptions = {},
): PriceSnapshot | null {
  if (opts.mode === 'batch') {
    // A plan covers interactive use, not the batch API (D1/D13): a subscription has no batch
    // price, so neither a catalog batch pair, a twin's listed rate nor the included snapshot is
    // ever returned for it. `billingMode` is never read here.
    if (input.providerKind === 'subscription') return null;
    return resolveBatchPrice(catalogRow, nativeCatalogRow, opts);
  }
  // Rung 1 (stop-pricing-subscriptions D1): a subscription model has no price of its own to state,
  // and nothing below this line may price it — no model-own price (stale or not), catalog row,
  // native-family row or captured listed price. Returned BEFORE every other rung.
  if (input.providerKind === 'subscription') return zeroSnapshot('included');
  // A model-own price is honored ONLY for a custom/local provider — the API forbids
  // setting one on an api_key provider (its price comes from the catalog), so a stale
  // price left after a kind change, or one restored by a request racing that change,
  // must never override the catalog (§7.7, invariant 4). A subscription never gets here.
  const kindHonorsModelPrice = input.providerKind === 'custom' || input.providerKind === 'local';
  if (
    kindHonorsModelPrice &&
    input.modelInputPricePer1m !== null &&
    input.modelOutputPricePer1m !== null
  ) {
    return {
      priceVersionId: null,
      modelKey: null,
      inputPricePer1m: input.modelInputPricePer1m,
      outputPricePer1m: input.modelOutputPricePer1m,
      cacheReadPricePer1m: null,
      cacheWritePricePer1m: null,
      cacheWrite1hPricePer1m: null,
      cacheWrite1hBasis: null,
      isFree: input.modelIsFree,
      source: 'model',
      validFrom: null,
      mode: 'sync',
    };
  }
  if (input.providerKind === 'local') {
    return {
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
    };
  }
  // Rung 4 (D13): the owner's statement of how a custom endpoint is billed. After a model's own
  // price (an explicit per-model statement wins) and before any catalog row (the owner's word
  // beats a catalog guess). An absent or unrecognised mode is `per_token` and falls through.
  if (input.providerKind === 'custom') {
    if (input.billingMode === 'flat_rate') return zeroSnapshot('included');
    if (input.billingMode === 'free') return zeroSnapshot('provider');
  }
  if (catalogRow !== null) {
    return {
      priceVersionId: catalogRow.id,
      modelKey: catalogRow.modelKey,
      inputPricePer1m: catalogRow.inputPricePer1m,
      outputPricePer1m: catalogRow.outputPricePer1m,
      cacheReadPricePer1m: catalogRow.cacheReadPricePer1m,
      cacheWritePricePer1m: catalogRow.cacheWritePricePer1m,
      cacheWrite1hPricePer1m: catalogRow.cacheWrite1hPricePer1m,
      cacheWrite1hBasis: null,
      isFree: catalogRow.isFree,
      source: catalogRow.source as PriceSource,
      validFrom: catalogRow.validFrom,
      mode: 'sync',
    };
  }
  if (nativeCatalogRow !== null) {
    // Exact channel key missed — an adjacent channel's VERSIONED rate, flagged
    // as the estimate it is (never impersonating the native row's own
    // bundled/refresh/manual label; the version id keeps it auditable).
    return {
      priceVersionId: nativeCatalogRow.id,
      modelKey: nativeCatalogRow.modelKey,
      inputPricePer1m: nativeCatalogRow.inputPricePer1m,
      outputPricePer1m: nativeCatalogRow.outputPricePer1m,
      cacheReadPricePer1m: nativeCatalogRow.cacheReadPricePer1m,
      cacheWritePricePer1m: nativeCatalogRow.cacheWritePricePer1m,
      cacheWrite1hPricePer1m: nativeCatalogRow.cacheWrite1hPricePer1m,
      cacheWrite1hBasis: null,
      isFree: nativeCatalogRow.isFree,
      source: 'native_family',
      validFrom: nativeCatalogRow.validFrom,
      mode: 'sync',
    };
  }
  // LAST resort (record-listed-price-fallback): the provider's OWN listed
  // estimate, captured on the model at sync time. Catalog-loses-never — reached
  // only when every catalog path above missed, and marked `listed` (an estimate,
  // no catalog version id). A half price (one rate null) is never used.
  if (input.listedInputPricePer1m !== null && input.listedOutputPricePer1m !== null) {
    // A 0/0 listed price that is NOT asserted free means the provider charges
    // elsewhere (per-request/image) — the adapter reads only token rates, so we
    // CANNOT capture the real cost. Record unknown rather than a misleading
    // "$0 free" (clink record-listed-price-fallback Med-2). A genuinely-free
    // listed model (listedIsFree) still records 0/0.
    const bothZero = input.listedInputPricePer1m === 0 && input.listedOutputPricePer1m === 0;
    if (!bothZero || input.listedIsFree) {
      return {
        priceVersionId: null,
        modelKey: null,
        inputPricePer1m: input.listedInputPricePer1m,
        outputPricePer1m: input.listedOutputPricePer1m,
        // The captured listed cache rates (add-batch-cache-pricing); each null when
        // the provider listed none. No source states a listed 1-hour rate.
        cacheReadPricePer1m: input.listedCacheReadPricePer1m,
        cacheWritePricePer1m: input.listedCacheWritePricePer1m,
        cacheWrite1hPricePer1m: null,
        cacheWrite1hBasis: null,
        isFree: input.listedIsFree,
        source: 'listed',
        validFrom: null,
        mode: 'sync',
      };
    }
  }
  return null;
}

/** Batch-mode precedence (add-batch-inference): the exact row's batch pair →
 * the native-family row's batch pair (`native_family`) → the twin's captured
 * listed batch rate (`listed`, no version id) → null. A model-own or local
 * price is never used (those kinds have no batch API), and a synchronous rate
 * NEVER stands in for a missing batch rate — unknown rather than wrong. The one
 * computed figure, the documented rule's 1-hour write rate, applies to the exact
 * row only (add-bridge-cache-policy). */
function resolveBatchPrice(
  catalogRow: ModelPriceRow | null,
  nativeCatalogRow: ModelPriceRow | null,
  opts: PriceResolutionOptions,
): PriceSnapshot | null {
  // `exact` is the row at the model's own channel key: the only row the documented rule
  // reads. A native-family row's figure is its own or nothing.
  const fromRow = (row: ModelPriceRow, source: PriceSource, exact: boolean) => {
    if (row.batchInputPricePer1m === null || row.batchOutputPricePer1m === null) return null;
    // Non-null only when the row states no 1-hour figure of its own, so a sourced value
    // (a refresh, the bundle or an override) always wins.
    const computed = exact ? documentedBatch1hWrite(row) : null;
    const snapshot: PriceSnapshot = {
      priceVersionId: row.id,
      modelKey: row.modelKey,
      inputPricePer1m: row.batchInputPricePer1m,
      outputPricePer1m: row.batchOutputPricePer1m,
      // The batch cache rates come from THIS row with THIS row's pair
      // (add-batch-cache-pricing): one source per snapshot. A rate the row lacks
      // stays null — never borrowed from the next source, and never from the
      // row's synchronous cache rates. Only the 1-hour write may be computed, from
      // this same row's batch input rate.
      cacheReadPricePer1m: row.batchCacheReadPricePer1m,
      cacheWritePricePer1m: row.batchCacheWritePricePer1m,
      cacheWrite1hPricePer1m: row.batchCacheWrite1hPricePer1m ?? computed,
      cacheWrite1hBasis: computed === null ? null : DOCUMENTED_1H_WRITE_RULE.basis,
      isFree: row.batchInputPricePer1m === 0 && row.batchOutputPricePer1m === 0,
      source,
      validFrom: row.validFrom,
      mode: 'batch',
    };
    return snapshot;
  };
  if (catalogRow !== null) {
    const exact = fromRow(catalogRow, catalogRow.source as PriceSource, true);
    if (exact !== null) return exact;
  }
  if (nativeCatalogRow !== null) {
    const native = fromRow(nativeCatalogRow, 'native_family', false);
    if (native !== null) return native;
  }
  const li = opts.listedBatchInputPricePer1m ?? null;
  const lo = opts.listedBatchOutputPricePer1m ?? null;
  if (li !== null && lo !== null) {
    return {
      priceVersionId: null,
      modelKey: null,
      inputPricePer1m: li,
      outputPricePer1m: lo,
      // The twin's own captured cache rates with the twin's pair; an OpenRouter
      // `input_cache_write` states no TTL, so the 1-hour rate is always null.
      cacheReadPricePer1m: opts.listedBatchCacheReadPricePer1m ?? null,
      cacheWritePricePer1m: opts.listedBatchCacheWritePricePer1m ?? null,
      cacheWrite1hPricePer1m: null,
      cacheWrite1hBasis: null,
      isFree: li === 0 && lo === 0,
      source: 'listed',
      validFrom: null,
      mode: 'batch',
    };
  }
  return null;
}
