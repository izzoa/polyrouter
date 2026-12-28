/**
 * Public surface of the protocol-translation module (CLAUDE.md invariant 2).
 * The `Normalized*` IR and the two adapters live here; nothing else in the
 * codebase re-exports a normalized shape. #6 (provider adapters) and #10 (the
 * proxy) consume this module; it performs no I/O.
 */
import type { Protocol } from './ir';
import type { ProtocolAdapter } from './adapter';
import { openaiAdapter, createOpenaiAdapter } from './openai';
import { anthropicAdapter, createAnthropicAdapter } from './anthropic';
import { createResponsesAdapter } from './responses';
import { assertNever } from './assert-never';

export * from './ir';
export { assertNever } from './assert-never';
export type {
  ProtocolAdapter,
  UpstreamProtocolAdapter,
  AdapterQuirks,
  SerializationContext,
} from './adapter';
export { SerializationError, UnsupportedRequestError } from './adapter';
export type { UnsupportedRequestField } from './adapter';
export { createOpenaiAdapter, openaiAdapter } from './openai';
export { createAnthropicAdapter, anthropicAdapter } from './anthropic';
export { createResponsesAdapter } from './responses';
export type { AnthropicAdapterOptions } from './anthropic';
// The bridge's cache policy and layout check (add-bridge-cache-policy): pure, beside the
// translator, read by the control plane at submission.
export { applyCachePolicy, cacheTtlOf } from './cache-policy';
export type {
  CachePolicyOptions,
  CachePolicyOutcome,
  CachePolicyReport,
  CachePolicyResult,
} from './cache-policy';
export { checkCacheLayout, checkRequestCacheLayout } from './cache-layout';
export type { CacheLayoutCheck, CacheLayoutRule } from './cache-layout';
export { minCacheableTokens } from './cache-minimums';
export { canonRequest, canonResponse } from './canon';
export { sseFrames, formatSseData, formatSseEvent, fromChunks, collect } from './stream';
export { mergePartialUsage } from './usage';
export { reportedFinishReason, reportedReplyEnd } from './stop-reason';
// Reasoning-effort mapping across wire families (add-reasoning-effort-mapping).
export { retagReasoningEffort, effortQualifiesForRaise, EFFORT_SCALE } from './effort';
export type { EffortFamily, EffortLevel, EffortOutcome, EffortRetag } from './effort';

const responsesAdapter = createResponsesAdapter();

/** The default (nominal, no-quirk) adapter for a protocol. */
export function getAdapter(protocol: Protocol): ProtocolAdapter {
  switch (protocol) {
    case 'openai':
      return openaiAdapter;
    case 'anthropic':
      return anthropicAdapter;
    case 'openai_responses':
      return responsesAdapter;
    default:
      return assertNever(protocol);
  }
}

/** Construct an adapter with provider-specific quirks/options. */
export function createAdapter(
  protocol: Protocol,
  ...args: Parameters<typeof createOpenaiAdapter> | Parameters<typeof createAnthropicAdapter>
): ProtocolAdapter {
  switch (protocol) {
    case 'openai':
      return createOpenaiAdapter(...(args as Parameters<typeof createOpenaiAdapter>));
    case 'anthropic':
      return createAnthropicAdapter(...(args as Parameters<typeof createAnthropicAdapter>));
    case 'openai_responses':
      return createResponsesAdapter(...(args as Parameters<typeof createResponsesAdapter>));
    default:
      return assertNever(protocol);
  }
}
