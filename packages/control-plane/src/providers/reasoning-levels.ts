import {
  reasoningEffortKey,
  resolveReasoningEfforts,
  type ResolvedReasoningEfforts,
} from '@polyrouter/shared';
import type { EffortFamily } from '@polyrouter/data-plane';
import { deriveModelKey, type ModelRow, type ProviderRow } from '@polyrouter/shared/server';

/**
 * A model's supported reasoning-effort levels (add-reasoning-effort-mapping): the owner's
 * `owner_reasoning_efforts`, then the bundled exact-key table, else `null` (unknown, never an
 * empty set). Pure and query-free: it reads only the model row and its provider row, which every
 * caller already holds, so the hot path stays cheap (invariant 9).
 */
export function resolveModelReasoningLevels(
  model: Pick<ModelRow, 'externalModelId' | 'ownerReasoningEfforts'>,
  provider: Pick<ProviderRow, 'baseUrl'> | null | undefined,
): ResolvedReasoningEfforts | null {
  const baseUrl = provider?.baseUrl ?? null;
  const key =
    baseUrl === null
      ? null
      : reasoningEffortKey(
          deriveModelKey(baseUrl, model.externalModelId),
          baseUrl,
          model.externalModelId,
        );
  return resolveReasoningEfforts(key, model.ownerReasoningEfforts);
}

/**
 * The wire family a provider's adapter speaks, for the effort mapping: OpenAI Chat and Responses
 * share one vocabulary (`openai`), Anthropic Messages is `anthropic`. Taken from the PROVIDER's
 * protocol, never its kind and never the client's wire (a Claude Max plan is a `subscription` on
 * `anthropic_compatible`; OpenRouter is `openai_compatible` even for an Anthropic model).
 */
export function effortFamilyOf(protocol: string): EffortFamily {
  return protocol === 'anthropic_compatible' ? 'anthropic' : 'openai';
}

/**
 * Whether an effort may be mapped INTO an Anthropic target. The Anthropic `output_config.effort`
 * wire is documented but has not been probed live (task 1.8, R6, needs the owner's key); until it
 * is recorded or waived, an Anthropic target's levels read as unknown, so a cross-vendor effort is
 * dropped there exactly as it is today, and an Anthropic-sourced effort still passes as sent.
 * Flipping this is task 4.4.
 */
export const ANTHROPIC_EFFORT_TARGET_VERIFIED = false;

/** The levels the walker maps an effort onto for one member: the resolved set, withheld
 * (unknown) for an Anthropic target until {@link ANTHROPIC_EFFORT_TARGET_VERIFIED}. */
export function effortLevelsFor(
  family: EffortFamily,
  resolved: ResolvedReasoningEfforts | null,
): readonly string[] | null {
  if (family === 'anthropic' && !ANTHROPIC_EFFORT_TARGET_VERIFIED) return null;
  return resolved === null ? null : resolved.levels;
}

/**
 * Whether a provider's backend rejects effort values its model lacks, so that even a same-family
 * effort must be fitted to the closest accepted one. Only the ChatGPT backend (the sole
 * `openai_responses` provider): probed 2026-12-21, see `scripts/verify-chatgpt-oauth.md`.
 */
export function effortFitsSameFamily(protocol: string): boolean {
  return protocol === 'openai_responses';
}
