/**
 * Whether a bucket's day raises the break-even alert (add-bridge-cache-policy D13). Pure; the
 * threshold itself is `@polyrouter/shared`'s `breakEvenShare`, the dialog's own function. The
 * verdict is advisory: nothing here is ever stored on a cost row (invariant 4).
 */
import type { BreakEven } from '@polyrouter/shared';
import type { BucketTotals } from './bridge-cache.keys';

/** The turns the share is read from: those that reported a cache figure and were not short. */
export const eligibleTurns = (totals: BucketTotals): number => totals.reported - totals.small;

/**
 * True when the day's eligible turns reach the minimum and their read share is below break-even.
 * An `unknown` break-even never emits and a `never` one emits at the minimum; a break-even of 0%
 * can never emit, and no eligible input is never a share.
 */
export function alertDecision(input: {
  readonly totals: BucketTotals;
  readonly breakEven: BreakEven;
  readonly minTurns: number;
}): boolean {
  const { totals, breakEven, minTurns } = input;
  if (breakEven.kind === 'unknown' || eligibleTurns(totals) < minTurns) return false;
  if (breakEven.kind === 'never') return true;
  // `read / input < percent / 100`, cross-multiplied so no rounding decides the edge.
  return totals.input > 0 && totals.read * 100 < breakEven.percent * totals.input;
}

/** The bucket's figures as the notice states them: whole percents. The read share is floored,
 * so a share that raised the alert never reads as having reached the break-even. */
export function alertShares(totals: BucketTotals): {
  readonly readPercent: number;
  readonly turns: number;
  readonly gapLe5mPercent: number;
  readonly gapLe1hPercent: number;
  readonly gapGt1hPercent: number;
} {
  const gaps = totals.gapLe5m + totals.gapLe1h + totals.gapGt1h;
  const of = (n: number): number => (gaps > 0 ? Math.round((n * 100) / gaps) : 0);
  return {
    readPercent: totals.input > 0 ? Math.floor((totals.read * 100) / totals.input) : 0,
    turns: eligibleTurns(totals),
    gapLe5mPercent: of(totals.gapLe5m),
    gapLe1hPercent: of(totals.gapLe1h),
    gapGt1hPercent: of(totals.gapGt1h),
  };
}
