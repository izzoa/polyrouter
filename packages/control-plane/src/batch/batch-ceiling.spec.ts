import { DOCUMENTED_1H_WRITE_RULE } from '@polyrouter/shared';
import {
  CACHE_1H_CEILING_MULTIPLIER,
  computeCeiling,
  estimateInputTokens,
  type BatchRate,
  type CeilingItem,
} from './batch-ceiling';

const RATE = {
  inputPricePer1m: 1.25,
  outputPricePer1m: 5,
  cacheWritePricePer1m: null,
  cacheWrite1hPricePer1m: null,
};

describe('computeCeiling (add-batch-inference D20)', () => {
  it('sums chars/4 × batch_in plus each item’s output cap × batch_out, in µ$ rounded up', () => {
    const c = computeCeiling(
      [
        { chars: 400, maxOutputTokens: 100, writesAt1h: false }, // 100 in → 125 µ$; 100 out → 500 µ$
        { chars: 7, maxOutputTokens: 1, writesAt1h: false }, // 2 in → 2.5 µ$; 1 out → 5 µ$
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
        { chars: 4, maxOutputTokens: null, writesAt1h: false },
        { chars: 4, maxOutputTokens: 10, writesAt1h: false },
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
          { chars: 4, maxOutputTokens: 10, writesAt1h: false },
          { chars: 4, maxOutputTokens: null, writesAt1h: false },
        ],
        RATE,
        null,
      ),
    ).toEqual({ kind: 'unbounded', reason: 'no_output_cap', estimatedInputTokens: 2 });
    expect(
      computeCeiling([{ chars: 4, maxOutputTokens: 0, writesAt1h: false }], RATE, null),
    ).toMatchObject({
      reason: 'no_output_cap',
    });
  });

  it('is unbounded when the batch rate is unknown — never a synchronous rate, never zero', () => {
    expect(
      computeCeiling([{ chars: 4, maxOutputTokens: 10, writesAt1h: false }], null, 100),
    ).toEqual({
      kind: 'unbounded',
      reason: 'unknown_rate',
      estimatedInputTokens: 1,
    });
  });

  it('a free batch rate bounds at zero; an empty batch is a zero ceiling', () => {
    expect(
      computeCeiling(
        [{ chars: 4000, maxOutputTokens: 10, writesAt1h: false }],
        {
          inputPricePer1m: 0,
          outputPricePer1m: 0,
          cacheWritePricePer1m: null,
          cacheWrite1hPricePer1m: null,
        },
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
    const items = [{ chars: 400, maxOutputTokens: 10, writesAt1h: false }];

    it('prices input at the cache-write rate when it exceeds the batch input rate (1 / 1.25)', () => {
      const c = computeCeiling(
        items,
        {
          inputPricePer1m: 1,
          outputPricePer1m: 5,
          cacheWritePricePer1m: 1.25,
          cacheWrite1hPricePer1m: null,
        },
        null,
      );
      // 100 × 1.25 + 10 × 5 = 175 µ$ — NOT 100 × 1 + 10 × 5 = 150.
      expect(c).toEqual({ kind: 'bounded', micros: 175, estimatedInputTokens: 100 });
    });

    it('prices input at the batch input rate when the write rate is null or lower', () => {
      const flat = { inputPricePer1m: 1, outputPricePer1m: 5, cacheWrite1hPricePer1m: null };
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
        {
          inputPricePer1m: 1,
          outputPricePer1m: 5,
          cacheWritePricePer1m: null,
          cacheWrite1hPricePer1m: null,
        },
        null,
      );
      expect(c.kind).toBe('bounded');
    });

    it('a non-finite write rate is ignored rather than poisoning the ceiling', () => {
      const c = computeCeiling(
        items,
        {
          inputPricePer1m: 1,
          outputPricePer1m: 5,
          cacheWritePricePer1m: Number.NaN,
          cacheWrite1hPricePer1m: null,
        },
        null,
      );
      expect(c).toEqual({ kind: 'bounded', micros: 150, estimatedInputTokens: 100 });
    });

    it('does not make a missing output cap or an unknown rate bounded', () => {
      const rate = {
        inputPricePer1m: 1,
        outputPricePer1m: 5,
        cacheWritePricePer1m: 1.25,
        cacheWrite1hPricePer1m: null,
      };
      expect(
        computeCeiling([{ chars: 4, maxOutputTokens: null, writesAt1h: false }], rate, null),
      ).toMatchObject({
        kind: 'unbounded',
        reason: 'no_output_cap',
      });
      expect(computeCeiling(items, null, null)).toMatchObject({
        kind: 'unbounded',
        reason: 'unknown_rate',
      });
    });
  });

  // add-bridge-cache-policy D6: an item that writes at the 1-hour TTL reserves its rate.
  describe('the 1-hour write premium (add-bridge-cache-policy D6)', () => {
    // 400 chars = 100 input tokens; a 10-token output cap at the batch output rate of 5.
    const plain: CeilingItem = { chars: 400, maxOutputTokens: 10, writesAt1h: false };
    const hour: CeilingItem = { ...plain, writesAt1h: true };
    const rate = (over: Partial<BatchRate> = {}): BatchRate => ({
      inputPricePer1m: 1,
      outputPricePer1m: 5,
      cacheWritePricePer1m: 1.25,
      cacheWrite1hPricePer1m: 2,
      ...over,
    });
    const micros = (items: readonly CeilingItem[], r: BatchRate | null): number => {
      const c = computeCeiling(items, r, null);
      if (c.kind !== 'bounded') throw new Error(`unbounded: ${c.reason}`);
      return c.micros;
    };

    it('prices a one-hour item at the 1-hour rate and a plain one at the cache-write rate (1, 1.25, 2)', () => {
      expect(micros([hour], rate())).toBe(100 * 2 + 10 * 5);
      expect(micros([plain], rate())).toBe(100 * 1.25 + 10 * 5);
      // Each item by itself, in one batch.
      expect(computeCeiling([hour, plain], rate(), null)).toEqual({
        kind: 'bounded',
        micros: 100 * 2 + 100 * 1.25 + 20 * 5,
        estimatedInputTokens: 200,
      });
    });

    it('reserves twice the batch input when the 1-hour rate is unknown, and stays bounded', () => {
      expect(computeCeiling([hour], rate({ cacheWrite1hPricePer1m: null }), null)).toEqual({
        kind: 'bounded',
        micros: 100 * 2 + 10 * 5,
        estimatedInputTokens: 100,
      });
      expect(
        micros([hour], rate({ cacheWritePricePer1m: null, cacheWrite1hPricePer1m: null })),
      ).toBe(100 * 2 + 10 * 5);
      expect(micros([hour], rate({ cacheWrite1hPricePer1m: Number.NaN }))).toBe(100 * 2 + 10 * 5);
    });

    it('takes a known 1-hour rate as it is, and the larger 5-minute rate when that one is above it', () => {
      // Known and different from twice the input: the known figure is reserved.
      expect(micros([hour], rate({ cacheWrite1hPricePer1m: 1.6 }))).toBe(100 * 1.6 + 10 * 5);
      expect(micros([hour], rate({ cacheWrite1hPricePer1m: 3 }))).toBe(100 * 3 + 10 * 5);
      // Below the 5-minute write rate: the larger wins.
      expect(micros([hour], rate({ cacheWrite1hPricePer1m: 1.1 }))).toBe(100 * 1.25 + 10 * 5);
    });

    it('an unknown batch rate or a missing cap is unbounded exactly as before; an unknown 1-hour rate alone never is', () => {
      expect(computeCeiling([hour], null, null)).toMatchObject({ reason: 'unknown_rate' });
      expect(computeCeiling([{ ...hour, maxOutputTokens: null }], rate(), null)).toMatchObject({
        reason: 'no_output_cap',
      });
      expect(computeCeiling([hour], rate({ cacheWrite1hPricePer1m: null }), null).kind).toBe(
        'bounded',
      );
    });

    it("the documented rule's 2 and the twice-input fallback reserve the same", () => {
      expect(CACHE_1H_CEILING_MULTIPLIER).toBe(DOCUMENTED_1H_WRITE_RULE.multiplier);
      expect(CACHE_1H_CEILING_MULTIPLIER).toBe(2);
      expect(micros([hour], rate({ cacheWrite1hPricePer1m: 2 }))).toBe(
        micros([hour], rate({ cacheWrite1hPricePer1m: null })),
      );
    });
  });

  it('estimates input tokens as ceil(chars/4), clamped at zero', () => {
    expect(estimateInputTokens(0)).toBe(0);
    expect(estimateInputTokens(1)).toBe(1);
    expect(estimateInputTokens(8)).toBe(2);
    expect(estimateInputTokens(-5)).toBe(0);
  });
});
