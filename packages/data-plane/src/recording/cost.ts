/**
 * Pure cost + usage math for request logging (#11, spec §7.7; invariants 4, 9).
 * No DB, no clock, no network, no tokenizer. `input`/`output` tokens are the IR's
 * UNCACHED components; cache tokens are separate (total input = input + cache-read
 * + cache-write). Cost is per-component per-1M USD.
 */
import type { PriceSnapshot } from '@polyrouter/shared/server';
import type { PartialUsage } from '../proxy/translate';

export interface ResolvedUsage {
  /** Uncached input tokens. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  /**
   * The part of `cacheWriteTokens` the provider reported as written at the 1-hour
   * TTL — a subset, never counted twice (total input = input + cache-read +
   * cache-write). Undefined when the provider reported no TTL breakdown, in which
   * case every write is a default-TTL write.
   */
  readonly cacheWrite1hTokens?: number;
  /** True when any component was estimated rather than reported by the provider. */
  readonly estimated: boolean;
}

/**
 * The wire protocols whose providers publish "no additional cache-write charge"
 * for the models that carry no write premium (OpenAI-family upstreams).
 */
function isOpenAiFamily(upstreamProtocol: string): boolean {
  return upstreamProtocol === 'openai_compatible' || upstreamProtocol === 'openai_responses';
}

/**
 * Cost in USD, or `null` when it is genuinely unknown: no price at all, OR a
 * non-zero cache component whose rate the catalog lacks (returning an understated
 * cost would corrupt immutable spend). A free model is 0.
 *
 * Cache writes are split into the 1-hour part (`cacheWrite1hTokens`, priced at
 * `cacheWrite1hPricePer1m`, never at the default-TTL rate) and the remainder
 * (priced at `cacheWritePricePer1m`). A non-zero part with no rate is null.
 *
 * `upstreamProtocol` is the wire protocol of the UPSTREAM that reported the usage
 * (the serving provider's `protocol`; a batch job's snapshotted `protocol`) — never
 * the client's. It is REQUIRED so that the compiler lists every call site and a
 * missed one cannot fall back to a default. It decides exactly one thing: the
 * write rate of the default-TTL remainder. A snapshot's own write rate always
 * wins; only when it is null and the upstream is OpenAI-family
 * (`openai_compatible` / `openai_responses`) is the remainder priced at the
 * snapshot's input rate — OpenAI's published "no additional cache-write charge"
 * for models before GPT-5.6. Any other protocol string (an Anthropic upstream, or
 * one nobody recognises) gets no fallback: Anthropic charges a premium for writes,
 * so an unknown rate is genuinely unknown and the cost is null. This is a cost
 * rule only — it never puts a rate into a snapshot. The 1-hour part and the cache
 * read keep the null rule on every protocol.
 */
export function computeCost(
  usage: ResolvedUsage,
  price: PriceSnapshot | null,
  upstreamProtocol: string,
): number | null {
  if (price === null) return null;
  if (price.isFree) return 0;

  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  // The 1-hour part is a subset of the writes: clamp so a stray larger or negative
  // value can never make the remainder negative (and so understate the cost).
  const write1h = Math.min(Math.max(usage.cacheWrite1hTokens ?? 0, 0), cacheWrite);
  const writeDefault = cacheWrite - write1h;

  const writeRate =
    price.cacheWritePricePer1m ?? (isOpenAiFamily(upstreamProtocol) ? price.inputPricePer1m : null);

  if (cacheRead > 0 && price.cacheReadPricePer1m === null) return null;
  if (writeDefault > 0 && writeRate === null) return null;
  if (write1h > 0 && price.cacheWrite1hPricePer1m === null) return null;

  let cost =
    (usage.inputTokens / 1_000_000) * price.inputPricePer1m +
    (usage.outputTokens / 1_000_000) * price.outputPricePer1m;
  if (cacheRead > 0) cost += (cacheRead / 1_000_000) * (price.cacheReadPricePer1m ?? 0);
  if (writeDefault > 0) cost += (writeDefault / 1_000_000) * (writeRate ?? 0);
  if (write1h > 0) cost += (write1h / 1_000_000) * (price.cacheWrite1hPricePer1m ?? 0);
  return cost;
}

/** Routing-grade token estimate (`chars/4`) — never a billing tokenizer (invariant 9). */
export function estimateTokens(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

export interface UsageInputs {
  /** The provider's reported usage (from the IR) — may be undefined or partial. */
  readonly providerUsage?: PartialUsage;
  /** Character count of the request (for the input estimate). */
  readonly requestChars: number;
  /** Character count of the response output — assistant text + tool name/args. */
  readonly outputChars: number;
}

/**
 * Prefer complete provider usage; otherwise estimate the missing components and
 * flag `estimated`. When input is estimated but cache tokens are known, the
 * uncached input is `estimatedTotal − knownCache` so cached tokens aren't
 * double-counted (input is uncached by definition).
 */
export function resolveUsage(inputs: UsageInputs): ResolvedUsage {
  const u = inputs.providerUsage;
  const cacheRead = u?.cacheReadTokens;
  const cacheWrite = u?.cacheWriteTokens;
  const cacheWrite1h = u?.cacheWrite1hTokens;
  const cacheCols = {
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    // A subset of the writes, so the estimate's `knownCache` below must NOT add it again.
    ...(cacheWrite1h !== undefined ? { cacheWrite1hTokens: cacheWrite1h } : {}),
  };

  if (u?.inputTokens !== undefined && u.outputTokens !== undefined) {
    return {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      ...cacheCols,
      estimated: false,
    };
  }

  const knownCache = (cacheRead ?? 0) + (cacheWrite ?? 0);
  const inputTokens =
    u?.inputTokens ?? Math.max(0, estimateTokens(inputs.requestChars) - knownCache);
  const outputTokens = u?.outputTokens ?? estimateTokens(inputs.outputChars);
  return { inputTokens, outputTokens, ...cacheCols, estimated: true };
}
