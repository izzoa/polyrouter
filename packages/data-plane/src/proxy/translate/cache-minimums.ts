/**
 * Anthropic's documented minimum cacheable prompt lengths, in tokens, for the first-party
 * Claude API (add-bridge-cache-policy). ADVISORY ONLY: the provider silently skips caching a
 * shorter prompt and charges nothing for it, so this table classifies and never refuses,
 * alters or delays a request. A stale row costs one miscounted metric.
 *
 * Lengths: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
 * ("Cache limitations"). Model ids: https://platform.claude.com/docs/en/models/overview and
 * https://platform.claude.com/docs/en/about-claude/model-deprecations. Retrieved 2026-12-01,
 * except `claude-sonnet-4-5`, whose 1,024 the lengths page listed on 2026-11-26 (the model
 * was retired on the Claude API on 2026-11-30 and has left the list).
 *
 * An entry is an id, or a dated id without its date. Claude Sonnet 4 and Opus 4 keep their
 * dates: no dateless form is printed, and `claude-opus-4` would also claim later 4.x models.
 */
export const CACHE_MINIMUMS: readonly (readonly [idPrefix: string, tokens: number])[] = [
  ['claude-fable-5-2', 512],
  ['claude-fable-5-1', 512],
  ['claude-fable-5', 512],
  ['claude-mythos-5-2', 512],
  ['claude-mythos-5-1', 512],
  ['claude-mythos-5', 512],
  ['claude-opus-5-5', 512],
  ['claude-opus-5', 512],
  ['claude-sonnet-5-5', 512],
  ['claude-haiku-5-5', 512],
  ['claude-opus-4-8', 1024],
  ['claude-sonnet-5', 1024],
  ['claude-sonnet-4-6', 1024],
  ['claude-sonnet-4-5', 1024],
  ['claude-opus-4-1', 1024],
  ['claude-opus-4-20250514', 1024],
  ['claude-sonnet-4-20250514', 1024],
  ['claude-opus-4-7', 2048],
  ['claude-mythos-preview', 2048],
  ['claude-opus-4-6', 4096],
  ['claude-opus-4-5', 4096],
  ['claude-haiku-4-5', 4096],
];

/** The minimum for a model id, from the LONGEST entry that is the id itself or a prefix of it
 * ending at a `-` (so `claude-sonnet-50` is not a `claude-sonnet-5`). Null when no entry
 * matches: unclassified, never guessed. */
export function minCacheableTokens(externalModelId: string): number | null {
  let matched = 0;
  let minimum: number | null = null;
  for (const [idPrefix, tokens] of CACHE_MINIMUMS) {
    if (externalModelId !== idPrefix && !externalModelId.startsWith(`${idPrefix}-`)) continue;
    if (idPrefix.length > matched) {
      matched = idPrefix.length;
      minimum = tokens;
    }
  }
  return minimum;
}
