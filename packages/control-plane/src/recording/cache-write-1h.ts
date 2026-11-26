import type { ResolvedUsage } from '@polyrouter/data-plane';

/** The `cache_write_1h_tokens` column (add-batch-cache-pricing): the part of the cache
 * writes the provider reported at the 1-hour TTL, clamped to `cache_write_tokens` (it is a
 * subset and never larger), and NULL when the provider reported no TTL breakdown or reported
 * no write total — in which case every write is a default-TTL write. A zero is kept (a
 * reported "none at 1 hour" is a fact). Whole tokens only, like the column it fills. */
export function cacheWrite1hOf(usage: ResolvedUsage): number | null {
  const part = usage.cacheWrite1hTokens;
  const total = usage.cacheWriteTokens;
  if (part === undefined || total === undefined || !Number.isFinite(part)) return null;
  return Math.min(Math.max(Math.trunc(part), 0), total);
}
