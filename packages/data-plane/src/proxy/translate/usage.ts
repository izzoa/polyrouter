/**
 * Token-usage conversion. The two providers count input differently:
 *   - Anthropic `input_tokens` EXCLUDES cache tokens
 *     (totalInput = input_tokens + cache_read + cache_creation).
 *   - OpenAI `prompt_tokens` INCLUDES cached tokens (cached ⊆ prompt).
 * So we convert by formula, storing UNCACHED components in the IR
 * (`inputTokens` = fresh). A field-for-field copy would corrupt cost
 * (invariant 4, §7.7). Missing usage → `undefined`, never a silent zero.
 *
 * Every component is carried as a NEUTRAL FACT. This module never looks at a
 * model, never drops or reconciles a count a provider reports, and the IR holds
 * no field about how a component is priced: that is decided at cost time from the
 * price snapshot and the upstream's protocol (add-batch-cache-pricing).
 */
import type { NormalizedUsage, PartialUsage } from './ir';
import type { AntCacheCreation, AntUsage } from './wire/anthropic';
import type { OaiUsage } from './wire/openai';

/** The reasoning part of an output count, as every upstream wire nests it: a number under
 * one member of a details object. Anything else is "not reported", never zero. */
export function reasoningPart(details: unknown, key: string): { reasoningTokens?: number } {
  if (typeof details !== 'object' || details === null) return {};
  const n = (details as Record<string, unknown>)[key];
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? { reasoningTokens: n } : {};
}

/** The 1-hour part of an Anthropic write total: `cache_creation.ephemeral_1h_input_tokens`
 * clamped into `[0, cache_creation_input_tokens]` (the total stays the authority).
 * Undefined when the write total is absent or the split reports no 1-hour value, so a
 * usage without `cache_creation` reads as all default-TTL writes. A zero is carried. */
function oneHourFromAnthropic(
  write: number | undefined,
  split: AntCacheCreation | undefined,
): number | undefined {
  if (write === undefined) return undefined;
  const hour = split?.ephemeral_1h_input_tokens;
  if (typeof hour !== 'number' || !Number.isFinite(hour)) return undefined;
  return Math.min(Math.max(hour, 0), write);
}

/** Anthropic's `cache_creation` split for a write total, or undefined when the IR
 * carries no 1-hour part. The 5-minute value is the remainder, so the two always sum
 * to `cache_creation_input_tokens`. Shared with the stream serializer's
 * `message_start`. */
export function cacheCreationToAnthropic(
  write: number | undefined,
  oneHour: number | undefined,
): AntCacheCreation | undefined {
  if (write === undefined || oneHour === undefined) return undefined;
  const hour = Math.min(Math.max(oneHour, 0), write);
  return { ephemeral_5m_input_tokens: write - hour, ephemeral_1h_input_tokens: hour };
}

export function usageFromAnthropic(u: AntUsage | undefined): NormalizedUsage | undefined {
  if (u === undefined) return undefined;
  const oneHour = oneHourFromAnthropic(u.cache_creation_input_tokens, u.cache_creation);
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    ...(u.cache_read_input_tokens !== undefined
      ? { cacheReadTokens: u.cache_read_input_tokens }
      : {}),
    ...(u.cache_creation_input_tokens !== undefined
      ? { cacheWriteTokens: u.cache_creation_input_tokens }
      : {}),
    ...(oneHour !== undefined ? { cacheWrite1hTokens: oneHour } : {}),
    ...reasoningPart(u.output_tokens_details, 'thinking_tokens'),
  };
}

export function usageToAnthropic(u: NormalizedUsage): AntUsage {
  const split = cacheCreationToAnthropic(u.cacheWriteTokens, u.cacheWrite1hTokens);
  return {
    input_tokens: u.inputTokens,
    output_tokens: u.outputTokens,
    ...(u.cacheReadTokens !== undefined ? { cache_read_input_tokens: u.cacheReadTokens } : {}),
    ...(u.cacheWriteTokens !== undefined
      ? { cache_creation_input_tokens: u.cacheWriteTokens }
      : {}),
    ...(split !== undefined ? { cache_creation: split } : {}),
  };
}

export function usageFromOpenai(u: OaiUsage | undefined): NormalizedUsage | undefined {
  if (u === undefined) return undefined;
  const cached = u.prompt_tokens_details?.cached_tokens;
  const written = u.prompt_tokens_details?.cache_write_tokens;
  const cacheWrite = typeof written === 'number' ? written : undefined;
  // Fresh input = prompt − cached − written, floored at zero. The subtraction is
  // this module's contract for Chat Completions (the Responses API documents it; the
  // Chat Completions reference calls the write count "unadjusted"), and the floor
  // keeps a provider-reported overlap from going negative. Both counts are carried
  // exactly as reported, for every model, with no reconciliation against each other.
  // Whether and at what rate a write is priced is decided at cost time, never here.
  return {
    inputTokens: Math.max(0, u.prompt_tokens - (cached ?? 0) - (cacheWrite ?? 0)),
    outputTokens: u.completion_tokens,
    ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...reasoningPart(u.completion_tokens_details, 'reasoning_tokens'),
  };
}

export function usageToOpenai(u: NormalizedUsage): OaiUsage {
  const cacheRead = u.cacheReadTokens ?? 0;
  const cacheWrite = u.cacheWriteTokens ?? 0;
  // prompt_tokens counts every input-side component, so a cross-translated
  // Anthropic usage round-trips back to its three components. The write count is
  // reported as `cache_write_tokens`; OpenAI Chat Completions has no TTL split, so
  // `cacheWrite1hTokens` is dropped here (the total still arrives). GPT-5.6 and
  // later charge a write premium and earlier models charge none; which applies is a
  // cost-time decision from the price snapshot, not something this serializer knows.
  const promptTokens = u.inputTokens + cacheRead + cacheWrite;
  const details = {
    ...(u.cacheReadTokens !== undefined ? { cached_tokens: u.cacheReadTokens } : {}),
    ...(u.cacheWriteTokens !== undefined ? { cache_write_tokens: u.cacheWriteTokens } : {}),
  };
  return {
    prompt_tokens: promptTokens,
    completion_tokens: u.outputTokens,
    total_tokens: promptTokens + u.outputTokens,
    ...(u.reasoningTokens !== undefined
      ? { completion_tokens_details: { reasoning_tokens: u.reasoningTokens } }
      : {}),
    ...(u.cacheReadTokens !== undefined || u.cacheWriteTokens !== undefined
      ? { prompt_tokens_details: details }
      : {}),
  };
}

/** The Responses client `usage`. Same uncached-components identity as
 * {@link usageToOpenai}; the reasoning count appears only when the IR has one. */
export function usageToResponses(u: NormalizedUsage): Record<string, unknown> {
  const inputTokens = u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  const details = {
    ...(u.cacheReadTokens !== undefined ? { cached_tokens: u.cacheReadTokens } : {}),
    ...(u.cacheWriteTokens !== undefined ? { cache_write_tokens: u.cacheWriteTokens } : {}),
  };
  return {
    input_tokens: inputTokens,
    output_tokens: u.outputTokens,
    total_tokens: inputTokens + u.outputTokens,
    ...(Object.keys(details).length > 0 ? { input_tokens_details: details } : {}),
    ...(u.reasoningTokens !== undefined
      ? { output_tokens_details: { reasoning_tokens: u.reasoningTokens } }
      : {}),
  };
}

// --- Streaming: partial usage arrives across events, merged per component ---

const USAGE_KEYS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'cacheWrite1hTokens',
  'reasoningTokens',
] as const;

/** Component-wise merge; a later defined value wins over an earlier one. */
export function mergePartialUsage(...parts: readonly (PartialUsage | undefined)[]): PartialUsage {
  const out: { -readonly [K in keyof NormalizedUsage]?: number } = {};
  for (const part of parts) {
    if (part === undefined) continue;
    for (const key of USAGE_KEYS) {
      const v = part[key];
      if (v !== undefined) out[key] = v;
    }
  }
  return out;
}

/** A complete `NormalizedUsage` requires input + output; otherwise `undefined`
 * (an interrupted stream leaves the missing components unset — never zero). The
 * 1-hour part is a subset of the write total, so it is kept (clamped) only when the
 * total is present. */
export function partialToNormalized(p: PartialUsage): NormalizedUsage | undefined {
  if (p.inputTokens === undefined || p.outputTokens === undefined) {
    return undefined;
  }
  const oneHour =
    p.cacheWriteTokens !== undefined && p.cacheWrite1hTokens !== undefined
      ? Math.min(Math.max(p.cacheWrite1hTokens, 0), p.cacheWriteTokens)
      : undefined;
  return {
    inputTokens: p.inputTokens,
    outputTokens: p.outputTokens,
    ...(p.cacheReadTokens !== undefined ? { cacheReadTokens: p.cacheReadTokens } : {}),
    ...(p.cacheWriteTokens !== undefined ? { cacheWriteTokens: p.cacheWriteTokens } : {}),
    ...(oneHour !== undefined ? { cacheWrite1hTokens: oneHour } : {}),
    ...(p.reasoningTokens !== undefined ? { reasoningTokens: p.reasoningTokens } : {}),
  };
}

/** Anthropic `message_start` usage → partial (input/cache up front). */
export function partialUsageFromAnthropicStart(
  u: (Partial<AntUsage> & { output_tokens?: number }) | undefined,
): PartialUsage {
  if (u === undefined) return {};
  const oneHour = oneHourFromAnthropic(u.cache_creation_input_tokens, u.cache_creation);
  return {
    ...(u.input_tokens !== undefined ? { inputTokens: u.input_tokens } : {}),
    ...(u.output_tokens !== undefined ? { outputTokens: u.output_tokens } : {}),
    ...(u.cache_read_input_tokens !== undefined
      ? { cacheReadTokens: u.cache_read_input_tokens }
      : {}),
    ...(u.cache_creation_input_tokens !== undefined
      ? { cacheWriteTokens: u.cache_creation_input_tokens }
      : {}),
    ...(oneHour !== undefined ? { cacheWrite1hTokens: oneHour } : {}),
    ...reasoningPart(u.output_tokens_details, 'thinking_tokens'),
  };
}

/** OpenAI's terminal chunk carries the COMPLETE usage → partial. */
export function partialUsageFromOpenai(u: OaiUsage): PartialUsage {
  const normalized = usageFromOpenai(u);
  return normalized ?? {};
}
