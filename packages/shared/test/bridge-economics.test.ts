import { describe, expect, it } from 'vitest';
import { breakEvenShare, type BreakEvenRates } from '../src/bridge-economics';
import * as root from '../src';
import * as server from '../src/server';

/** The dashboard's rate row: the three break-even inputs beside the two it ignores. */
interface Rates extends BreakEvenRates {
  batchOutput: number | null;
  batchCacheWrite: number | null;
}

const rates = (over: Partial<Rates> = {}): Rates => ({
  syncCacheRead: 0.3,
  syncIncluded: false,
  batchInput: 1.5,
  batchOutput: 7.5,
  batchCacheRead: 0.15,
  batchCacheWrite: null,
  ...over,
});

// add-bridge-cache-policy task 3.1 (design D13): the one break-even, moved here from the
// dashboard so the confirm dialog's number and the server's alert cannot differ. The first five
// cases are the dashboard's own, carried verbatim.
describe('breakEvenShare', () => {
  it('is 89% for $0.30 synchronous cache-read, $1.50 batch input and $0.15 batch cache-read', () => {
    expect(breakEvenShare(rates())).toEqual({ kind: 'share', percent: 89 });
  });

  it('is "never" when the batch cache-read rate is not below the synchronous one', () => {
    expect(breakEvenShare(rates({ batchCacheRead: 0.3 }))).toEqual({ kind: 'never' });
    expect(breakEvenShare(rates({ batchCacheRead: 0.45 }))).toEqual({ kind: 'never' });
  });

  it('is 0% when the batch input rate is not above the synchronous cache-read rate', () => {
    expect(breakEvenShare(rates({ batchInput: 0.3 }))).toEqual({ kind: 'share', percent: 0 });
    expect(breakEvenShare(rates({ batchInput: 0.2 }))).toEqual({ kind: 'share', percent: 0 });
  });

  it('is unknown when any of the three rates is unresolved', () => {
    expect(breakEvenShare(rates({ syncCacheRead: null }))).toEqual({ kind: 'unknown' });
    expect(breakEvenShare(rates({ batchInput: null }))).toEqual({ kind: 'unknown' });
    expect(breakEvenShare(rates({ batchCacheRead: null }))).toEqual({ kind: 'unknown' });
  });

  it('is unaffected by the cache-write rate and the output rate', () => {
    expect(breakEvenShare(rates({ batchCacheWrite: 1.875, batchOutput: 99 }))).toEqual({
      kind: 'share',
      percent: 89,
    });
  });

  it('tests 0% before "never": a batch input at or under the live read is cheaper with no cache', () => {
    expect(
      breakEvenShare(rates({ batchInput: 0.2, batchCacheRead: 0.45, syncCacheRead: 0.3 })),
    ).toEqual({ kind: 'share', percent: 0 });
  });

  it('rounds a share a hair under fully cached to 100%, never past it', () => {
    expect(
      breakEvenShare({ syncCacheRead: 0.0500001, batchInput: 1, batchCacheRead: 0.05 }),
    ).toEqual({ kind: 'share', percent: 100 });
  });

  // stop-pricing-subscriptions D14: a plan's live call is included and has no per-token price,
  // so the break-even does not apply. A real zero (a free-billed or local provider) is unchanged.
  it('does not apply to a plan-zero synchronous price, whatever the batch rates are', () => {
    expect(breakEvenShare(rates({ syncCacheRead: 0, syncIncluded: true }))).toEqual({
      kind: 'unknown',
    });
    expect(
      breakEvenShare(rates({ syncCacheRead: 0, syncIncluded: true, batchCacheRead: 0.05 })),
    ).toEqual({ kind: 'unknown' });
    // Even where the arithmetic would have answered 0%: a plan zero is not a rate.
    expect(
      breakEvenShare(
        rates({ syncCacheRead: 0, syncIncluded: true, batchInput: 0, batchCacheRead: 0.05 }),
      ),
    ).toEqual({ kind: 'unknown' });
    // An unresolved rate beside a plan zero is still unknown.
    expect(breakEvenShare(rates({ syncIncluded: true, batchInput: null }))).toEqual({
      kind: 'unknown',
    });
  });

  it('still breaks even at a real zero, and an omitted flag is the pre-change behaviour', () => {
    expect(breakEvenShare(rates({ syncCacheRead: 0, batchCacheRead: 0.05 }))).toEqual({
      kind: 'never',
    });
    expect(
      breakEvenShare(rates({ syncCacheRead: 0, batchInput: 0, batchCacheRead: 0.05 })),
    ).toEqual({ kind: 'share', percent: 0 });
    const { syncIncluded: _omitted, ...without } = rates({ syncCacheRead: 0 });
    expect(breakEvenShare(without)).toEqual({ kind: 'never' });
    expect(breakEvenShare({ syncCacheRead: 0.3, batchInput: 1.5, batchCacheRead: 0.15 })).toEqual({
      kind: 'share',
      percent: 89,
    });
  });

  it('is the one function both entry points export', () => {
    expect(root.breakEvenShare).toBe(breakEvenShare);
    expect(server.breakEvenShare).toBe(breakEvenShare);
  });
});
