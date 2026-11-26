import { describe, expect, it } from 'vitest';
import { batchReservedEntries, isWhollyBatchReserved } from '../src/routing-constants';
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
