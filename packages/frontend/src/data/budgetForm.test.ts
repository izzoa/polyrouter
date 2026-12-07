import { describe, expect, it } from 'vitest';
import type { MeteringBasis } from '../types';
import { basisChanged, basisToSend, convertsLegacyBasis, isLegacyBasis } from './budgetForm';

const form = (loadedBasis: MeteringBasis, meteringBasis: MeteringBasis) => ({
  loadedBasis,
  meteringBasis,
});

describe('the budget form’s metering basis (stop-pricing-subscriptions D8)', () => {
  it('sends nothing when the owner left the basis alone, legacy or not', () => {
    expect(basisToSend(form('notional', 'notional'))).toEqual({});
    expect(basisToSend(form('cash', 'cash'))).toEqual({});
    expect(basisChanged(form('notional', 'notional'))).toBe(false);
  });

  it('sends the picked basis when the owner changed it', () => {
    expect(basisToSend(form('notional', 'cash'))).toEqual({ meteringBasis: 'cash' });
    // a change is a change in either direction, so a pick-then-undo sends nothing
    expect(basisToSend(form('cash', 'notional'))).toEqual({ meteringBasis: 'notional' });
    expect(basisToSend(form('notional', 'notional'))).toEqual({});
  });

  it('says saving converts only a legacy budget the owner moved to money spent', () => {
    expect(convertsLegacyBasis(form('notional', 'cash'))).toBe(true);
    expect(convertsLegacyBasis(form('notional', 'notional'))).toBe(false);
    expect(convertsLegacyBasis(form('cash', 'cash'))).toBe(false);
    expect(convertsLegacyBasis(form('cash', 'notional'))).toBe(false);
  });

  it('knows a legacy budget by the basis it loaded with, not by what is picked', () => {
    expect(isLegacyBasis({ loadedBasis: 'notional' })).toBe(true);
    expect(isLegacyBasis({ loadedBasis: 'cash' })).toBe(false);
  });
});
