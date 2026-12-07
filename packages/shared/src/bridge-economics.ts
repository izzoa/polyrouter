/**
 * The batch bridge's economics, shared by the dashboard's confirm dialog and the server's
 * break-even alert (add-bridge-cache-policy), so the number a user reads and the number that
 * raises the alert cannot differ. Pure and browser-safe. Advisory only: nothing here is ever
 * stored on a cost row.
 */

/** The three per-1M rates the break-even reads, in dollars; null = no source resolves it. */
export interface BreakEvenRates {
  /** The synchronous cache-read rate: what the break-even compares against. */
  syncCacheRead: number | null;
  batchInput: number | null;
  batchCacheRead: number | null;
  /** The synchronous price resolved to a plan zero (`included`: a subscription provider, or a
   * custom one the owner set to a flat-rate plan), so there is no per-token rate to compare
   * against (stop-pricing-subscriptions D14). Absent or `false` is a real rate, zero included:
   * a provider billed `free` and a local provider still break even at zero. */
  syncIncluded?: boolean;
}

/** The break-even cache-read share. The share h of a turn's input read from cache at which
 * h × batch cache-read + (1 − h) × batch input equals the synchronous cache-read rate, i.e.
 * against the same input read wholly from cache on a live call. Cache writes, priced above
 * the input rate, raise it; this does not model them.
 * - `unknown`: any of the three rates is unresolved, or the synchronous price is a plan zero.
 * - `share` of 0: the batch input rate is already at or below the synchronous cache-read rate.
 * - `never`: the batch cache-read rate is not below the synchronous one, so no share gets there.
 * The 0% test comes before `never`: a batch input rate at or under the live cache-read rate
 * is cheaper with no cache at all, whatever the batch cache-read rate is. */
export type BreakEven =
  { kind: 'share'; percent: number } | { kind: 'never' } | { kind: 'unknown' };

export function breakEvenShare(rates: BreakEvenRates): BreakEven {
  const { syncCacheRead: sync, batchInput: input, batchCacheRead: read, syncIncluded } = rates;
  // A plan zero is not a rate (D14): an included live call has no per-token price, so the share
  // the formula solves for does not exist. Answered before the arithmetic, so a plan zero can
  // never read as a synchronous rate of 0 (which would be `never`, an alert at the minimum).
  if (syncIncluded === true) return { kind: 'unknown' };
  if (sync === null || input === null || read === null) return { kind: 'unknown' };
  if (input <= sync) return { kind: 'share', percent: 0 };
  if (read >= sync) return { kind: 'never' };
  const h = (input - sync) / (input - read);
  return { kind: 'share', percent: Math.min(100, Math.max(0, Math.round(h * 100))) };
}
