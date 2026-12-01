// add-bridge-cache-policy task 10.3 (design D13): when a bucket's day raises the break-even
// alert, and the figures the notice states.
import type { BreakEven } from '@polyrouter/shared';
import { alertDecision, alertShares, eligibleTurns } from './bridge-cache.alert';
import { bucketTotals, type BucketTotals } from './bridge-cache.keys';

/** A day of `eligible` counted turns reading `read` of every 100 input tokens. */
const day = (eligible: number, read: number, over: Partial<BucketTotals> = {}): BucketTotals => ({
  ...bucketTotals({}),
  turns: eligible,
  reported: eligible,
  input: eligible * 100,
  read: eligible * read,
  gapLe5m: eligible,
  ...over,
});

const at = (percent: number): BreakEven => ({ kind: 'share', percent });
const decide = (totals: BucketTotals, breakEven: BreakEven, minTurns = 20): boolean =>
  alertDecision({ totals, breakEven, minTurns });

describe('alertDecision', () => {
  it('emits below break-even, and not at or above it', () => {
    expect(decide(day(20, 94), at(95))).toBe(true);
    expect(decide(day(20, 95), at(95))).toBe(false);
    expect(decide(day(20, 96), at(95))).toBe(false);
    // One token short of the share is below it, with no rounding either way.
    expect(decide(day(20, 95, { read: 1_899 }), at(95))).toBe(true);
  });

  it('needs the minimum of eligible turns: reported and not short', () => {
    expect(decide(day(19, 10), at(95))).toBe(false);
    expect(decide(day(20, 10), at(95))).toBe(true);
    // 25 turns, of which 3 reported nothing and 3 were short: 19 eligible.
    const mixed = day(19, 10, { turns: 25, reported: 22, small: 3 });
    expect(eligibleTurns(mixed)).toBe(19);
    expect(decide(mixed, at(95))).toBe(false);
    expect(decide(mixed, at(95), 19)).toBe(true);
  });

  it('is silent when the break-even is unknown, whatever the share', () => {
    expect(decide(day(1_000, 0), { kind: 'unknown' })).toBe(false);
  });

  it('emits at the minimum when no share could reach break-even', () => {
    expect(decide(day(20, 100), { kind: 'never' })).toBe(true);
    expect(decide(day(19, 0), { kind: 'never' })).toBe(false);
  });

  it('can never emit for a break-even of 0%', () => {
    expect(decide(day(20, 0), at(0))).toBe(false);
  });

  it('never reads a share from no eligible input', () => {
    expect(decide(day(20, 0, { input: 0, read: 0 }), at(95))).toBe(false);
  });
});

describe('alertShares', () => {
  it('floors the read share, and states the turns the share is read from', () => {
    // 94.99% reads as 94, never as the 95 it did not reach.
    expect(
      alertShares(day(25, 0, { reported: 22, small: 2, input: 10_000, read: 9_499 })),
    ).toMatchObject({ readPercent: 94, turns: 20 });
    expect(alertShares(day(20, 0, { input: 100, read: 29 })).readPercent).toBe(29);
    expect(alertShares(day(20, 0, { input: 0, read: 0 })).readPercent).toBe(0);
  });

  it("gives each idle-gap bucket its share of the day's turns", () => {
    expect(alertShares(day(20, 50, { gapLe5m: 12, gapLe1h: 5, gapGt1h: 3 }))).toMatchObject({
      gapLe5mPercent: 60,
      gapLe1hPercent: 25,
      gapGt1hPercent: 15,
    });
    expect(alertShares(bucketTotals({}))).toMatchObject({
      gapLe5mPercent: 0,
      gapLe1hPercent: 0,
      gapGt1hPercent: 0,
    });
  });
});
