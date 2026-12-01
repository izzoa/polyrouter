/**
 * Price values polyrouter computes from a provider's officially documented rule
 * (add-bridge-cache-policy; decided by the user, 2026-11-26). Browser-safe: pure constants,
 * shared by the resolver, the schema CHECK, the batch snapshot and the dashboard.
 *
 * This is the SOLE exception to the catalog's sourced-only rule (`pricing-catalog`): every
 * other rate is read from a source and never computed. It rests on three statements of
 * Anthropic's pricing page (https://platform.claude.com/docs/en/about-claude/pricing,
 * retrieved 2026-11-26):
 * - "1-hour cache write 2x base input price";
 * - "These multipliers stack with other pricing modifiers, including the Batch API discount
 *   and data residency";
 * - "Batch API and prompt caching discounts can be combined".
 *
 * So the batch 1-hour cache-write rate is 2 x the batch input rate, for the Anthropic family
 * only. It applies to NO other rate, and the catalog never stores a computed value.
 */

/** How a snapshotted rate that no source printed was obtained. NULL beside a stored rate means
 * the rate is sourced (or absent). Closed at the database
 * (`batch_job_cache_write_1h_basis_valid`). */
export const CACHE_WRITE_1H_BASES = ['documented_rule'] as const;
export type CacheWrite1hBasis = (typeof CACHE_WRITE_1H_BASES)[number];

/** The one rule: which family it covers, what it multiplies, and the page that documents it. */
export const DOCUMENTED_1H_WRITE_RULE = {
  basis: 'documented_rule',
  family: 'anthropic',
  multiplier: 2,
  of: 'batch_input',
  url: 'https://platform.claude.com/docs/en/about-claude/pricing',
  retrievedOn: '2026-11-26',
} as const;
