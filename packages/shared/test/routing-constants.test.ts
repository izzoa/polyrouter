import { describe, expect, it } from 'vitest';
import { turnOf } from '../src/batch-jobs';
import {
  batchReservedEntries,
  isWhollyBatchReserved,
  nextBatchReservedEntry,
  TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS,
  TIER_BRIDGE_CACHE_TTLS,
} from '../src/routing-constants';
import * as root from '../src';
import * as server from '../src/server';

const B = { mode: 'batch' } as const;
const A = { mode: 'any' } as const;

/** clarify-batch-reserved-tier-refusal task 2.1 — ONE shared "wholly batch-reserved"
 * rule, so the resolver and the dashboard cannot disagree about which tiers are
 * "batch only". */
describe('isWhollyBatchReserved (clarify-batch-reserved-tier-refusal)', () => {
  it('an empty list is false — an empty tier is a different state (empty_tier)', () => {
    expect(isWhollyBatchReserved([])).toBe(false);
  });

  it('a single batch entry is wholly reserved', () => {
    expect(isWhollyBatchReserved([B])).toBe(true);
  });

  it('every entry batch is wholly reserved', () => {
    expect(isWhollyBatchReserved([B, B])).toBe(true);
    expect(isWhollyBatchReserved([B, B, B, B, B])).toBe(true);
  });

  it('one unreserved entry anywhere makes the tier NOT wholly reserved', () => {
    expect(isWhollyBatchReserved([B, A])).toBe(false);
    expect(isWhollyBatchReserved([A, B])).toBe(false);
    expect(isWhollyBatchReserved([A])).toBe(false);
    expect(isWhollyBatchReserved([B, A, B])).toBe(false);
  });

  it('is order-independent', () => {
    expect(isWhollyBatchReserved([A, B, B])).toBe(isWhollyBatchReserved([B, B, A]));
    expect(isWhollyBatchReserved([B, A, B])).toBe(isWhollyBatchReserved([A, B, B]));
    expect(isWhollyBatchReserved([B, B, B])).toBe(isWhollyBatchReserved([B, B, B].reverse()));
  });

  it('reads only the stored mode: extra entry fields never change the answer', () => {
    const reserved = { mode: 'batch', position: 3, modelId: 'm' };
    const open = { mode: 'any', position: 0, modelId: 'm' };
    expect(isWhollyBatchReserved([reserved])).toBe(true);
    expect(isWhollyBatchReserved([open])).toBe(false);
  });

  it('is exported from the root and the server entrypoints as the same function', () => {
    expect(root.isWhollyBatchReserved).toBe(isWhollyBatchReserved);
    expect(server.isWhollyBatchReserved).toBe(isWhollyBatchReserved);
  });
});

/** prepare-bridge-seams task 2.1 — ONE ordering of a tier's batch-reserved entries,
 * so the resolver's batch candidate and the Routing page's "the entry a batch uses"
 * read the same first member. */
describe('batchReservedEntries (prepare-bridge-seams)', () => {
  const e = (mode: 'any' | 'batch', position: number, id = `${mode}@${position}`) => ({
    mode,
    position,
    id,
  });
  const tier = () => [e('any', 0), e('batch', 3), e('any', 1), e('batch', 2)];
  const ids = (list: readonly { id: string }[]) => list.map((x) => x.id);

  it('orders the reserved entries by position, whatever order storage returned', () => {
    const any0 = e('any', 0);
    const any1 = e('any', 1);
    const b2 = e('batch', 2);
    const b3 = e('batch', 3);
    const orders = [
      [any0, b3, any1, b2],
      [b2, b3, any0, any1],
      [b3, b2, any1, any0],
      [any1, b2, any0, b3],
      [b3, any0, b2, any1],
    ];
    for (const order of orders) {
      expect(ids(batchReservedEntries(order))).toEqual(['batch@2', 'batch@3']);
    }
  });

  it('the first member is the lowest-position reserved entry, not the highest', () => {
    expect(batchReservedEntries(tier())[0]?.position).toBe(2);
  });

  it('an empty list yields an empty list', () => {
    expect(batchReservedEntries([])).toEqual([]);
  });

  it('a tier with no reserved entry yields an empty list', () => {
    expect(batchReservedEntries([e('any', 0), e('any', 1)])).toEqual([]);
  });

  it('returns a new array and leaves the input untouched', () => {
    const input = tier();
    const before = input.map((x) => ({ ...x }));
    const out = batchReservedEntries(input);
    expect(out).not.toBe(input);
    expect(input).toEqual(before);
    expect(Object.isFrozen(input)).toBe(false);
    // Over a frozen chain it still works (no in-place sort of the caller's array).
    const frozen = Object.freeze(tier());
    expect(ids(batchReservedEntries(frozen))).toEqual(['batch@2', 'batch@3']);
  });

  it('keeps the caller entry objects (generic over the entry shape)', () => {
    const input = tier();
    const out = batchReservedEntries(input);
    expect(out[0]).toBe(input[3]);
    expect(out[1]).toBe(input[1]);
  });

  it('agrees with isWhollyBatchReserved on every fixture, but is not the eligibility test', () => {
    const fixtures = [
      [],
      [e('any', 0)],
      [e('batch', 0)],
      [e('batch', 1), e('batch', 0)],
      [e('batch', 0), e('batch', 1), e('batch', 2), e('batch', 3), e('batch', 4)],
      [e('any', 0), e('batch', 1)],
      tier(),
    ];
    for (const f of fixtures) {
      expect(isWhollyBatchReserved(f)).toBe(
        f.length > 0 && batchReservedEntries(f).length === f.length,
      );
    }
    // A mixed chain is LISTED but not wholly reserved: the list's length is never
    // the eligibility test.
    const mixed = tier();
    expect(batchReservedEntries(mixed).length).toBeGreaterThan(0);
    expect(isWhollyBatchReserved(mixed)).toBe(false);
  });

  it('is exported from the root and the server entrypoints as the same function', () => {
    expect(root.batchReservedEntries).toBe(batchReservedEntries);
    expect(server.batchReservedEntries).toBe(batchReservedEntries);
  });
});

/** add-bridge-fallback task 2.1 — the walk's candidate rule: the next reserved entry above a
 * POSITION, over the chain as stored now. */
describe('nextBatchReservedEntry (add-bridge-fallback)', () => {
  type Entry = { mode: 'any' | 'batch'; position: number; id: string };
  const e = (mode: 'any' | 'batch', position: number): Entry => ({
    mode,
    position,
    id: `${mode}@${position}`,
  });
  const any0 = e('any', 0);
  const b2 = e('batch', 2);
  const b3 = e('batch', 3);
  const any4 = e('any', 4);
  const orders: readonly (readonly Entry[])[] = [
    [any0, b2, b3, any4],
    [b3, any4, b2, any0],
    [any4, b3, any0, b2],
    [b2, any0, any4, b3],
  ];
  const answer = (list: readonly Entry[], after: number | null) =>
    nextBatchReservedEntry(list, after)?.id ?? null;
  const answers = (list: readonly Entry[]) => [null, 2, 3, 1].map((after) => answer(list, after));

  it('answers by position, not by index, in whatever order storage returned the chain', () => {
    for (const order of orders) {
      expect(answers(order)).toEqual(['batch@2', 'batch@3', null, 'batch@2']);
    }
  });

  it('starts at the first reserved entry, which may sit at position 0', () => {
    expect(answer([e('batch', 1), e('batch', 0)], null)).toBe('batch@0');
    expect(answer([e('batch', 1), e('batch', 0)], 0)).toBe('batch@1');
  });

  it('answers null for a chain with no reserved entry, and for an empty chain', () => {
    expect(answer([e('any', 0), e('any', 1)], null)).toBeNull();
    expect(answer([e('any', 0), e('any', 1)], 0)).toBeNull();
    expect(answer([], null)).toBeNull();
  });

  it('a deleted entry changes only the answers whose position it occupied', () => {
    expect(answers([any0, b3, any4])).toEqual(['batch@3', 'batch@3', null, 'batch@3']);
    // Past a deleted position with a LOWER entry still stored: the walk goes up, never back.
    expect(answer([e('batch', 0), b3], 2)).toBe('batch@3');
  });

  it('an inserted entry changes only the answers whose position it occupies', () => {
    const inserted = [any0, e('batch', 1), b2, b3, any4];
    expect(answers(inserted)).toEqual(['batch@1', 'batch@3', null, 'batch@2']);
  });

  it('returns the caller entry itself and leaves the input untouched', () => {
    const input = [any4, b3, any0, b2];
    const before = input.map((x) => ({ ...x }));
    expect(nextBatchReservedEntry(input, 2)).toBe(b3);
    expect(input).toEqual(before);
    expect(nextBatchReservedEntry(Object.freeze([b3, b2]), null)).toBe(b2);
  });

  it('is exported from the root and the server entrypoints as the same function', () => {
    expect(root.nextBatchReservedEntry).toBe(nextBatchReservedEntry);
    expect(server.nextBatchReservedEntry).toBe(nextBatchReservedEntry);
  });
});

/** add-bridge-fallback task 2.1 — a pre-walk row reads as its own single-attempt turn. */
describe('turnOf (add-bridge-fallback)', () => {
  it('is the row turn id when it has one, else the row own id', () => {
    expect(turnOf({ id: 'job-2', bridgeTurnId: 'job-1' })).toBe('job-1');
    expect(turnOf({ id: 'job-1', bridgeTurnId: 'job-1' })).toBe('job-1');
    expect(turnOf({ id: 'job-9', bridgeTurnId: null })).toBe('job-9');
  });

  it('is exported from the root and the server entrypoints as the same function', () => {
    expect(root.turnOf).toBe(turnOf);
    expect(server.turnOf).toBe(turnOf);
  });
});

/** add-bridge-fallback task 2.2 — the tier's per-attempt deadline bounds, one source for the
 * database CHECK, the DTO and the dashboard. */
describe('tier bridge attempt deadline constants (add-bridge-fallback)', () => {
  it('pins ten minutes, 24 hours and a 3 hour default inside them', () => {
    expect(TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS).toBe(600_000);
    expect(TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS).toBe(86_400_000);
    expect(TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS).toBe(10_800_000);
    expect(TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS).toBeLessThan(
      TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
    );
    expect(TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS).toBeLessThanOrEqual(
      TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS,
    );
  });

  it('is exported from the root and the server entrypoints', () => {
    for (const entry of [root, server]) {
      expect(entry.TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS).toBe(TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS);
      expect(entry.TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS).toBe(TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS);
      expect(entry.TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS).toBe(
        TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
      );
    }
  });
});

/** add-bridge-cache-policy task 2.1 — ONE cache-lifetime vocabulary for the database CHECK,
 * the DTO, the routing snapshot and the dashboard. */
describe('TIER_BRIDGE_CACHE_TTLS (add-bridge-cache-policy)', () => {
  it('is exactly keep (the default) and the opt-in one hour', () => {
    expect([...TIER_BRIDGE_CACHE_TTLS]).toEqual(['keep', '1h']);
  });

  it('is the one array both entry points export', () => {
    expect(root.TIER_BRIDGE_CACHE_TTLS).toBe(TIER_BRIDGE_CACHE_TTLS);
    expect(server.TIER_BRIDGE_CACHE_TTLS).toBe(TIER_BRIDGE_CACHE_TTLS);
  });
});
