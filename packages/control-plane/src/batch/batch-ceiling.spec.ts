import { computeCeiling, estimateInputTokens } from './batch-ceiling';

const RATE = { inputPricePer1m: 1.25, outputPricePer1m: 5, cacheWritePricePer1m: null };

describe('computeCeiling (add-batch-inference D20)', () => {
  it('sums chars/4 × batch_in plus each item’s output cap × batch_out, in µ$ rounded up', () => {
    const c = computeCeiling(
      [
        { chars: 400, maxOutputTokens: 100 }, // 100 in → 125 µ$; 100 out → 500 µ$
        { chars: 7, maxOutputTokens: 1 }, // 2 in → 2.5 µ$; 1 out → 5 µ$
      ],
      RATE,
      null,
    );
    expect(c).toEqual({
      kind: 'bounded',
      micros: Math.ceil(125 + 500 + 2.5 + 5),
      estimatedInputTokens: 102,
    });
  });

  it('falls back to the catalog output cap only for items without their own', () => {
    const c = computeCeiling(
      [
        { chars: 4, maxOutputTokens: null },
        { chars: 4, maxOutputTokens: 10 },
      ],
      RATE,
      1_000,
    );
    expect(c).toEqual({
      kind: 'bounded',
      micros: Math.ceil(2 * 1.25 + (1_000 + 10) * 5),
      estimatedInputTokens: 2,
    });
  });

  it('is unbounded when any item has no cap and the catalog has none', () => {
    expect(
      computeCeiling(
        [
          { chars: 4, maxOutputTokens: 10 },
          { chars: 4, maxOutputTokens: null },
        ],
        RATE,
        null,
      ),
    ).toEqual({ kind: 'unbounded', reason: 'no_output_cap', estimatedInputTokens: 2 });
    expect(computeCeiling([{ chars: 4, maxOutputTokens: 0 }], RATE, null)).toMatchObject({
      reason: 'no_output_cap',
    });
  });

  it('is unbounded when the batch rate is unknown — never a synchronous rate, never zero', () => {
    expect(computeCeiling([{ chars: 4, maxOutputTokens: 10 }], null, 100)).toEqual({
      kind: 'unbounded',
      reason: 'unknown_rate',
      estimatedInputTokens: 1,
    });
  });

  it('a free batch rate bounds at zero; an empty batch is a zero ceiling', () => {
    expect(
      computeCeiling(
        [{ chars: 4000, maxOutputTokens: 10 }],
        { inputPricePer1m: 0, outputPricePer1m: 0, cacheWritePricePer1m: null },
        null,
      ),
    ).toEqual({ kind: 'bounded', micros: 0, estimatedInputTokens: 1000 });
    expect(computeCeiling([], RATE, null)).toEqual({
      kind: 'bounded',
      micros: 0,
      estimatedInputTokens: 0,
    });
  });

  // add-batch-cache-pricing D9: input is reserved at max(batch input, batch cache write).
  describe('the cache-write premium (add-batch-cache-pricing D9)', () => {
    // 400 chars = 100 input tokens; a 10-token output cap at the batch output rate of 5.
    const items = [{ chars: 400, maxOutputTokens: 10 }];

    it('prices input at the cache-write rate when it exceeds the batch input rate (1 / 1.25)', () => {
      const c = computeCeiling(
        items,
        { inputPricePer1m: 1, outputPricePer1m: 5, cacheWritePricePer1m: 1.25 },
        null,
      );
      // 100 × 1.25 + 10 × 5 = 175 µ$ — NOT 100 × 1 + 10 × 5 = 150.
      expect(c).toEqual({ kind: 'bounded', micros: 175, estimatedInputTokens: 100 });
    });

    it('prices input at the batch input rate when the write rate is null or lower', () => {
      const flat = { inputPricePer1m: 1, outputPricePer1m: 5 };
      expect(computeCeiling(items, { ...flat, cacheWritePricePer1m: null }, null)).toEqual({
        kind: 'bounded',
        micros: 150,
        estimatedInputTokens: 100,
      });
      expect(computeCeiling(items, { ...flat, cacheWritePricePer1m: 0.5 }, null)).toEqual({
        kind: 'bounded',
        micros: 150,
        estimatedInputTokens: 100,
      });
      // Equal rates change nothing either.
      expect(computeCeiling(items, { ...flat, cacheWritePricePer1m: 1 }, null)).toMatchObject({
        micros: 150,
      });
    });

    it('a null write rate never makes the ceiling unbounded', () => {
      const c = computeCeiling(
        items,
        { inputPricePer1m: 1, outputPricePer1m: 5, cacheWritePricePer1m: null },
        null,
      );
      expect(c.kind).toBe('bounded');
    });

    it('a non-finite write rate is ignored rather than poisoning the ceiling', () => {
      const c = computeCeiling(
        items,
        { inputPricePer1m: 1, outputPricePer1m: 5, cacheWritePricePer1m: Number.NaN },
        null,
      );
      expect(c).toEqual({ kind: 'bounded', micros: 150, estimatedInputTokens: 100 });
    });

    it('does not make a missing output cap or an unknown rate bounded', () => {
      const rate = { inputPricePer1m: 1, outputPricePer1m: 5, cacheWritePricePer1m: 1.25 };
      expect(computeCeiling([{ chars: 4, maxOutputTokens: null }], rate, null)).toMatchObject({
        kind: 'unbounded',
        reason: 'no_output_cap',
      });
      expect(computeCeiling(items, null, null)).toMatchObject({
        kind: 'unbounded',
        reason: 'unknown_rate',
      });
    });
  });

  it('estimates input tokens as ceil(chars/4), clamped at zero', () => {
    expect(estimateInputTokens(0)).toBe(0);
    expect(estimateInputTokens(1)).toBe(1);
    expect(estimateInputTokens(8)).toBe(2);
    expect(estimateInputTokens(-5)).toBe(0);
  });
});
