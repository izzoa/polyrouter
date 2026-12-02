/**
 * The bridge's cache-policy step (add-bridge-cache-policy D1-D4, D7, D9, D11): what one bridged
 * attempt's item carries, decided once, before the attempt is priced, claimed or created. A
 * claim and a hop go through it; `/v1/batches` never does. It is pure apart from calling the
 * translate module's transform and layout check, so every branch is testable by value.
 *
 * It reads the candidate seam's declaration of its cache levers and nothing else about the
 * provider: never a kind, a protocol or a URL. It changes only the submission's own copy of the
 * request, after the claim key was computed from the client's wire body, so no decision here
 * can re-key a waiting turn.
 */
import {
  applyCachePolicy,
  cacheTtlOf,
  checkRequestCacheLayout,
  minCacheableTokens,
  type CacheLevers,
  type NormalizedRequest,
} from '@polyrouter/data-plane';
import type { BatchJobCacheTtl, TierBridgeCacheTtl } from '@polyrouter/shared';
import type { BridgeCachePolicyOutcome } from '../observability/proxy-metrics';
import { estimateInputTokens } from './batch-ceiling';

export interface CacheStepInput {
  /** The submission's own copy of the client's request. Never modified. */
  readonly request: NormalizedRequest;
  /** The candidate seam's declared cache levers. */
  readonly levers: CacheLevers;
  /** The tier's `bridge_cache_ttl`. */
  readonly tierTtl: TierBridgeCacheTtl;
  /** The candidate's batch 1-hour write rate, from the snapshot the job will record. */
  readonly rate1h: number | null;
  /** The owner's pseudonymous cache key, or null while the knob is off. */
  readonly promptCacheKey: string | null;
  /** The wire body's length, for the advisory `chars/4` classification. */
  readonly chars: number;
  readonly externalModelId: string;
  /** The request declared `x-polyrouter-cache-ttl: keep` (add-batch-admission-limits D17): a
   * boolean, never the header's value. Read only on a `1h` tier, after the seam's lever. */
  readonly requestKeep: boolean;
}

/** What a `1h` tier's policy did. A layout refusal is the step's other result. */
export type CacheStepOutcome = Exclude<BridgeCachePolicyOutcome, 'refused_layout'>;

export type CacheStepResult =
  /** The client's own layout is one the provider would reject. */
  | { readonly kind: 'refuse' }
  | {
      /** The request the item is built from. */
      readonly request: NormalizedRequest;
      /** What a `1h` tier's policy did; null on a `keep` tier, which counts nothing. */
      readonly outcome: CacheStepOutcome | null;
      /** What the item carries: null for no marker, or for a seam that drops every marker. */
      readonly cacheTtl: BatchJobCacheTtl | null;
    };

export interface CacheStepDeps {
  /** The lifetime rewrite, replaceable so a test can show a broken output is discarded. */
  readonly applyCachePolicy: typeof applyCachePolicy;
}

interface Decided {
  readonly request: NormalizedRequest;
  readonly outcome: CacheStepOutcome | null;
}

/** A `1h` tier's decision on this candidate. */
function oneHour(input: CacheStepInput, deps: CacheStepDeps): Decided {
  const { request, levers, rate1h } = input;
  if (!levers.ttl) return { request, outcome: 'not_offered' };
  // A request that declined the rewrite (`x-polyrouter-cache-ttl: keep`) keeps its markers
  // exactly as it sent them and is judged on nothing else: no rate gate, no minimum
  // classification (D17, H-F2). The client's own layout was judged before this, on every tier.
  if (input.requestKeep) return { request, outcome: 'kept_by_request' };
  // The rate is judged again here, whatever the tier's gate saw when it was set: with none, the
  // client's own lifetimes go through, so no 1-hour write the policy made is left unpriced.
  if (rate1h === null || !Number.isFinite(rate1h) || rate1h <= 0) {
    return { request, outcome: 'degraded_no_rate' };
  }
  const rewritten = deps.applyCachePolicy(request, { ttl: '1h', promptCacheKey: null });
  // The client's own layout passed, so a violation here is the policy's: its output is
  // discarded, and a policy fault never refuses a request the provider accepts.
  if (!checkRequestCacheLayout(rewritten.request).ok) {
    return { request, outcome: 'policy_invalid_fallback' };
  }
  const { outcome } = rewritten.report;
  if (outcome === 'no_markers') return { request: rewritten.request, outcome };
  // Below the model's minimum the provider caches nothing and charges nothing for it: counted
  // as that, with the item still built exactly as the policy built it.
  const minimum = minCacheableTokens(input.externalModelId);
  return {
    request: rewritten.request,
    outcome:
      minimum !== null && estimateInputTokens(input.chars) < minimum ? 'below_minimum' : outcome,
  };
}

/**
 * One attempt's item: the client's layout is judged as sent, the tier's lifetime policy is
 * applied where the seam offers it, and the owner's cache key is set where the seam takes one.
 */
export function runCacheStep(
  input: CacheStepInput,
  deps: CacheStepDeps = { applyCachePolicy },
): CacheStepResult {
  const { levers, promptCacheKey } = input;
  // Pre-flight judged this too; the chain may have changed since, so the candidate this
  // submission resolved is judged again, on the request as the client sent it.
  if (levers.ttl && !checkRequestCacheLayout(input.request).ok) return { kind: 'refuse' };
  const decided: Decided =
    input.tierTtl === '1h' ? oneHour(input, deps) : { request: input.request, outcome: null };
  const request =
    levers.cacheKey && promptCacheKey !== null
      ? applyCachePolicy(decided.request, { ttl: 'keep', promptCacheKey }).request
      : decided.request;
  return { request, outcome: decided.outcome, cacheTtl: levers.ttl ? cacheTtlOf(request) : null };
}
