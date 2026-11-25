import { describe, expect, it } from 'vitest';
import { isWhollyBatchReserved } from '../src/routing-constants';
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
