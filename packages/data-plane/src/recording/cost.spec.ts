import { computeCost, estimateTokens, resolveUsage, type ResolvedUsage } from './cost';
import {
  resolveModelPrice,
  type PriceResolutionInput,
  type PriceSnapshot,
} from '@polyrouter/shared/server';

// The wire protocol of the UPSTREAM that reported the usage (never the client's).
const ANTHROPIC = 'anthropic_compatible';
const OPENAI = 'openai_compatible';
const RESPONSES = 'openai_responses';

const price = (over: Partial<PriceSnapshot> = {}): PriceSnapshot => ({
  priceVersionId: 'v1',
  modelKey: 'openai:gpt-4o',
  inputPricePer1m: 2.5,
  outputPricePer1m: 10,
  cacheReadPricePer1m: 1.25,
  cacheWritePricePer1m: 3.75,
  cacheWrite1hPricePer1m: null,
  cacheWrite1hBasis: null,
  isFree: false,
  source: 'bundled',
  mode: 'sync',
  validFrom: new Date('2026-07-15T00:00:00Z'),
  ...over,
});

describe('computeCost', () => {
  it('sums per-component per-1M USD', () => {
    const cost = computeCost(
      { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 200_000, estimated: false },
      price(),
      ANTHROPIC,
    );
    // 2.5 + 5 + 0.25 = 7.75
    expect(cost).toBeCloseTo(7.75, 6);
  });

  it('returns null for an unknown price', () => {
    expect(
      computeCost({ inputTokens: 100, outputTokens: 10, estimated: false }, null, ANTHROPIC),
    ).toBeNull();
  });

  it('returns 0 for a free model', () => {
    expect(
      computeCost(
        { inputTokens: 100, outputTokens: 10, estimated: false },
        price({ isFree: true }),
        ANTHROPIC,
      ),
    ).toBe(0);
  });

  it('returns null when a non-zero cache component lacks its rate (never understated)', () => {
    expect(
      computeCost(
        { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5_000, estimated: false },
        price({ cacheReadPricePer1m: null }),
        ANTHROPIC,
      ),
    ).toBeNull();
    // ...but zero cache tokens with a null rate is fine.
    expect(
      computeCost(
        { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, estimated: false },
        price({ cacheReadPricePer1m: null }),
        ANTHROPIC,
      ),
    ).not.toBeNull();
  });
  describe('cache-write TTL split (add-batch-cache-pricing)', () => {
    // The 2048 / 1800 / 248 (148 five-minute + 100 one-hour) / 503 scenario: the
    // write rate is 2.50 and the 1-hour rate is 4, beside input 2, output 10 and
    // cache-read 0.10 per 1M.
    const sonnet = (over: Partial<PriceSnapshot> = {}): PriceSnapshot =>
      price({
        inputPricePer1m: 2,
        outputPricePer1m: 10,
        cacheReadPricePer1m: 0.1,
        cacheWritePricePer1m: 2.5,
        cacheWrite1hPricePer1m: 4,
        ...over,
      });
    const scenario = {
      inputTokens: 2048,
      outputTokens: 503,
      cacheReadTokens: 1800,
      cacheWriteTokens: 248,
      cacheWrite1hTokens: 100,
      estimated: false,
    } as const;

    it('prices 148 tokens at the write rate and 100 at the 1-hour rate', () => {
      // Writes alone: 148 * 2.50 + 100 * 4 = 770 micro-dollars.
      expect(
        computeCost(
          {
            inputTokens: 0,
            outputTokens: 0,
            cacheWriteTokens: 248,
            cacheWrite1hTokens: 100,
            estimated: false,
          },
          sonnet(),
          ANTHROPIC,
        ),
      ).toBeCloseTo(0.00077, 10);
      // Every component: 2048*2 + 503*10 + 1800*0.1 + 148*2.5 + 100*4 = 10076 micros.
      expect(computeCost(scenario, sonnet(), ANTHROPIC)).toBeCloseTo(0.010076, 10);
    });

    it('never prices the 1-hour part at the default-TTL rate', () => {
      const dearer = computeCost(scenario, sonnet({ cacheWrite1hPricePer1m: 8 }), ANTHROPIC);
      const cheaper = computeCost(scenario, sonnet({ cacheWrite1hPricePer1m: 1 }), ANTHROPIC);
      // Only the 100 one-hour tokens move: 100 * (8 - 1) / 1e6.
      expect((dearer ?? 0) - (cheaper ?? 0)).toBeCloseTo(0.0007, 10);
    });

    it('is null when a non-zero 1-hour part has no 1-hour rate, on either protocol', () => {
      expect(computeCost(scenario, sonnet({ cacheWrite1hPricePer1m: null }), ANTHROPIC)).toBeNull();
      expect(computeCost(scenario, sonnet({ cacheWrite1hPricePer1m: null }), OPENAI)).toBeNull();
      expect(computeCost(scenario, sonnet({ cacheWrite1hPricePer1m: null }), RESPONSES)).toBeNull();
    });

    it('is null for a non-zero 1-hour part even where the OpenAI write rule would apply', () => {
      // The rule covers only the default-TTL remainder, never the 1-hour part.
      expect(
        computeCost(
          {
            inputTokens: 1,
            outputTokens: 1,
            cacheWriteTokens: 100,
            cacheWrite1hTokens: 100,
            estimated: false,
          },
          sonnet({ cacheWritePricePer1m: null, cacheWrite1hPricePer1m: null }),
          OPENAI,
        ),
      ).toBeNull();
    });

    it('prices exactly as before when there is no 1-hour part', () => {
      const { cacheWrite1hTokens: _unused, ...noSplit } = scenario;
      void _unused;
      const withNull = computeCost(noSplit, sonnet({ cacheWrite1hPricePer1m: null }), ANTHROPIC);
      // 2048*2 + 503*10 + 1800*0.1 + 248*2.5 = 4096 + 5030 + 180 + 620 = 9926 micros.
      expect(withNull).toBeCloseTo(0.009926, 10);
      // A reported zero is the same as none, and needs no 1-hour rate.
      expect(
        computeCost(
          { ...scenario, cacheWrite1hTokens: 0 },
          sonnet({ cacheWrite1hPricePer1m: null }),
          ANTHROPIC,
        ),
      ).toBeCloseTo(0.009926, 10);
    });

    it('is 0 for a free model whatever it reports', () => {
      expect(computeCost(scenario, sonnet({ isFree: true }), ANTHROPIC)).toBe(0);
      expect(
        computeCost(scenario, sonnet({ isFree: true, cacheWrite1hPricePer1m: null }), OPENAI),
      ).toBe(0);
    });

    it('clamps a 1-hour part larger than the writes, so the remainder is never negative', () => {
      const clamped = computeCost({ ...scenario, cacheWrite1hTokens: 9999 }, sonnet(), ANTHROPIC);
      // All 248 tokens at the 1-hour rate: 2048*2 + 503*10 + 1800*0.1 + 248*4 = 10298 micros.
      expect(clamped).toBeCloseTo(0.010298, 10);
      // A 1-hour part with no write total at all prices nothing.
      expect(
        computeCost(
          { inputTokens: 10, outputTokens: 10, cacheWrite1hTokens: 50, estimated: false },
          sonnet({ cacheWrite1hPricePer1m: null }),
          ANTHROPIC,
        ),
      ).not.toBeNull();
    });
  });

  describe('OpenAI-protocol cache writes (add-batch-cache-pricing)', () => {
    // 1000 uncached input, 4000 read at 1.25, 7000 written, 5 out; input 2.50.
    const usage = {
      inputTokens: 1000,
      outputTokens: 5,
      cacheReadTokens: 4000,
      cacheWriteTokens: 7000,
      estimated: false,
    } as const;
    const noWriteRate = (over: Partial<PriceSnapshot> = {}): PriceSnapshot =>
      price({
        inputPricePer1m: 2.5,
        outputPricePer1m: 10,
        cacheReadPricePer1m: 1.25,
        cacheWritePricePer1m: null,
        ...over,
      });

    it('prices a write with no write rate at the input rate on openai_compatible', () => {
      const cost = computeCost(usage, noWriteRate(), OPENAI);
      expect(cost).not.toBeNull();
      // 1000*2.5 + 5*10 + 4000*1.25 + 7000*2.5 = 2500 + 50 + 5000 + 17500 = 25050 micros;
      // the 7000 write tokens contribute 0.0175.
      expect(cost).toBeCloseTo(0.02505, 10);
      const withoutWrites = computeCost({ ...usage, cacheWriteTokens: 0 }, noWriteRate(), OPENAI);
      expect((cost ?? 0) - (withoutWrites ?? 0)).toBeCloseTo(0.0175, 10);
    });

    it('does the same on openai_responses', () => {
      expect(computeCost(usage, noWriteRate(), RESPONSES)).toBeCloseTo(0.02505, 10);
    });

    it('uses the snapshot write rate when it has one, never the input rate', () => {
      const premium = computeCost(usage, noWriteRate({ cacheWritePricePer1m: 3.125 }), OPENAI);
      // 2500 + 50 + 5000 + 7000 * 3.125 (= 21875) = 29425 micros, in place of 25050.
      expect(premium).toBeCloseTo(0.029425, 10);
      const sameOnResponses = computeCost(
        usage,
        noWriteRate({ cacheWritePricePer1m: 3.125 }),
        RESPONSES,
      );
      expect(sameOnResponses).toBeCloseTo(0.029425, 10);
      // A write rate below the input rate is still the write rate (not max(input, write)).
      expect(computeCost(usage, noWriteRate({ cacheWritePricePer1m: 1 }), OPENAI)).toBeCloseTo(
        0.01455,
        10,
      );
    });

    it('keeps an anthropic_compatible write with no write rate an unknown cost', () => {
      expect(computeCost(usage, noWriteRate(), ANTHROPIC)).toBeNull();
    });

    it('gives an unrecognised protocol string no fallback', () => {
      expect(computeCost(usage, noWriteRate(), 'openai')).toBeNull();
      expect(computeCost(usage, noWriteRate(), 'OPENAI_COMPATIBLE')).toBeNull();
      expect(computeCost(usage, noWriteRate(), '')).toBeNull();
    });

    it('still returns null for cache-read tokens with no read rate, on every protocol', () => {
      for (const protocol of [OPENAI, RESPONSES, ANTHROPIC]) {
        expect(computeCost(usage, noWriteRate({ cacheReadPricePer1m: null }), protocol)).toBeNull();
      }
    });

    it('still returns null for a non-zero 1-hour part with no 1-hour rate', () => {
      expect(computeCost({ ...usage, cacheWrite1hTokens: 100 }, noWriteRate(), OPENAI)).toBeNull();
    });

    it('is not needed when there are no write tokens', () => {
      expect(
        computeCost({ ...usage, cacheWriteTokens: 0 }, noWriteRate(), ANTHROPIC),
      ).not.toBeNull();
      expect(
        computeCost(
          { inputTokens: 5, outputTokens: 5, estimated: false },
          noWriteRate(),
          ANTHROPIC,
        ),
      ).not.toBeNull();
    });

    it('is a cost rule only: the snapshot it prices is untouched', () => {
      const snap = noWriteRate();
      const before = { ...snap };
      computeCost(usage, snap, OPENAI);
      expect(snap).toEqual(before);
      expect(snap.cacheWritePricePer1m).toBeNull();
    });
  });
});

describe('estimateTokens', () => {
  it('is chars/4, rounded up, non-negative', () => {
    expect(estimateTokens(400)).toBe(100);
    expect(estimateTokens(401)).toBe(101);
    expect(estimateTokens(-5)).toBe(0);
  });
});

describe('resolveUsage', () => {
  it('uses complete provider usage verbatim (not estimated)', () => {
    const r = resolveUsage({
      providerUsage: { inputTokens: 30, outputTokens: 12, cacheReadTokens: 8 },
      requestChars: 9999,
      outputChars: 9999,
    });
    expect(r).toEqual({ inputTokens: 30, outputTokens: 12, cacheReadTokens: 8, estimated: false });
  });

  it('carries the 1-hour cache-write part, and only when the provider reported one', () => {
    const withSplit = resolveUsage({
      providerUsage: {
        inputTokens: 2048,
        outputTokens: 503,
        cacheReadTokens: 1800,
        cacheWriteTokens: 248,
        cacheWrite1hTokens: 100,
      },
      requestChars: 9999,
      outputChars: 9999,
    });
    expect(withSplit).toEqual({
      inputTokens: 2048,
      outputTokens: 503,
      cacheReadTokens: 1800,
      cacheWriteTokens: 248,
      cacheWrite1hTokens: 100,
      estimated: false,
    });
    // A reported zero is carried; an absent part adds no key.
    expect(
      resolveUsage({
        providerUsage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheWriteTokens: 5,
          cacheWrite1hTokens: 0,
        },
        requestChars: 0,
        outputChars: 0,
      }),
    ).toHaveProperty('cacheWrite1hTokens', 0);
    expect(
      resolveUsage({
        providerUsage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 5 },
        requestChars: 0,
        outputChars: 0,
      }),
    ).not.toHaveProperty('cacheWrite1hTokens');
  });

  it('does not count the 1-hour part twice when it estimates the uncached input', () => {
    // total input estimate = 400/4 = 100; known cache = 30 read + 40 written (of which 25 one-hour).
    const r = resolveUsage({
      providerUsage: { cacheReadTokens: 30, cacheWriteTokens: 40, cacheWrite1hTokens: 25 },
      requestChars: 400,
      outputChars: 40,
    });
    expect(r).toMatchObject({
      inputTokens: 30,
      cacheReadTokens: 30,
      cacheWriteTokens: 40,
      cacheWrite1hTokens: 25,
      estimated: true,
    });
  });

  it('estimates missing usage from chars and flags it', () => {
    const r = resolveUsage({ requestChars: 400, outputChars: 40 });
    expect(r).toMatchObject({ inputTokens: 100, outputTokens: 10, estimated: true });
  });

  it('subtracts known cache tokens from an estimated uncached input (no double count)', () => {
    // total input estimate = 400/4 = 100; known cache = 80 → uncached = 20
    const r = resolveUsage({
      providerUsage: { cacheReadTokens: 80 },
      requestChars: 400,
      outputChars: 40,
    });
    expect(r).toMatchObject({
      inputTokens: 20,
      cacheReadTokens: 80,
      outputTokens: 10,
      estimated: true,
    });
  });

  it('estimates a tool-only output from tool chars (non-zero)', () => {
    // outputChars carries tool name + args chars from the caller
    const r = resolveUsage({ requestChars: 40, outputChars: 40 });
    expect(r.outputTokens).toBe(10);
    expect(r.estimated).toBe(true);
  });
});

// stop-pricing-subscriptions D2: the plan and the free-billed snapshots carry ALL FIVE rates as 0 (never
// null), so the one cost formula yields 0 for every usage component with no branch of its own. A
// subscription's cached reads and 1-hour writes are routine on an Anthropic-protocol plan, and a null cache
// rate would record them as an unknown cost. These cases price the REAL resolver output, so a rate that
// drifts to null in the resolver fails here, and `cost.ts` stays exactly as it was.
describe('computeCost — the included and provider-free snapshots (stop-pricing-subscriptions D2)', () => {
  const input = (over: Partial<PriceResolutionInput>): PriceResolutionInput => ({
    providerKind: 'api_key',
    modelInputPricePer1m: null,
    modelOutputPricePer1m: null,
    modelIsFree: false,
    listedInputPricePer1m: null,
    listedOutputPricePer1m: null,
    listedCacheReadPricePer1m: null,
    listedCacheWritePricePer1m: null,
    listedIsFree: false,
    ...over,
  });
  const snapshotOf = (over: Partial<PriceResolutionInput>): PriceSnapshot => {
    const snap = resolveModelPrice(input(over), null);
    if (snap === null) throw new Error('the resolver returned no snapshot');
    return snap;
  };
  // The two snapshots, each from the rung that produces it.
  const SNAPSHOTS: ReadonlyArray<readonly [string, PriceSnapshot]> = [
    ['included (subscription)', snapshotOf({ providerKind: 'subscription' })],
    [
      'included (flat-rate custom)',
      snapshotOf({ providerKind: 'custom', billingMode: 'flat_rate' }),
    ],
    [
      'provider-free (free-billed custom)',
      snapshotOf({ providerKind: 'custom', billingMode: 'free' }),
    ],
  ];
  const PROTOCOLS = [
    ['anthropic_compatible', ANTHROPIC],
    ['openai_compatible', OPENAI],
    ['openai_responses', RESPONSES],
  ] as const;
  const usage = (over: Partial<ResolvedUsage>): ResolvedUsage => ({
    inputTokens: 0,
    outputTokens: 0,
    estimated: false,
    ...over,
  });
  /** One usage per priced component, then everything at once, then the estimated-usage path. */
  const COMPONENTS: ReadonlyArray<readonly [string, ResolvedUsage]> = [
    ['input', usage({ inputTokens: 1_234_567 })],
    ['output', usage({ outputTokens: 987_654 })],
    ['cache read', usage({ cacheReadTokens: 2_000_000 })],
    ['cache write (default TTL)', usage({ cacheWriteTokens: 750_000 })],
    ['1-hour cache write', usage({ cacheWriteTokens: 400_000, cacheWrite1hTokens: 400_000 })],
    [
      'a write split across both TTLs',
      usage({ cacheWriteTokens: 400_000, cacheWrite1hTokens: 150_000 }),
    ],
    [
      'every component at once',
      usage({
        inputTokens: 2048,
        outputTokens: 503,
        cacheReadTokens: 1800,
        cacheWriteTokens: 248,
        cacheWrite1hTokens: 100,
      }),
    ],
    [
      'estimated usage (no provider figures)',
      resolveUsage({ requestChars: 40_000, outputChars: 4_000 }),
    ],
    [
      'estimated usage beside reported cache tokens',
      resolveUsage({
        providerUsage: { cacheReadTokens: 800, cacheWriteTokens: 200, cacheWrite1hTokens: 50 },
        requestChars: 40_000,
        outputChars: 4_000,
      }),
    ],
  ];

  it.each(SNAPSHOTS)('%s carries every one of its five rates as 0, never null', (_label, snap) => {
    expect(snap.inputPricePer1m).toBe(0);
    expect(snap.outputPricePer1m).toBe(0);
    expect(snap.cacheReadPricePer1m).toBe(0);
    expect(snap.cacheWritePricePer1m).toBe(0);
    expect(snap.cacheWrite1hPricePer1m).toBe(0);
  });

  it('the estimated-usage cases really are flagged estimated', () => {
    for (const [label, u] of COMPONENTS) {
      if (label.startsWith('estimated')) expect(u.estimated).toBe(true);
    }
  });

  describe.each(SNAPSHOTS)('%s', (_label, snap) => {
    describe.each(PROTOCOLS)('on %s', (_protocolLabel, protocol) => {
      it.each(COMPONENTS)('costs 0, never null, for %s', (_component, u) => {
        const cost = computeCost(u, snap, protocol);
        expect(cost).not.toBeNull();
        expect(cost).toBe(0);
      });
    });
  });

  // The cost of an included row is a KNOWN zero, and the formula is what yields it (not a branch):
  // only the provider-free snapshot is `isFree`, so only it can short-circuit.
  it('the included snapshot is priced by the formula, not by the free short-circuit', () => {
    const included = snapshotOf({ providerKind: 'subscription' });
    expect(included.isFree).toBe(false);
    expect(snapshotOf({ providerKind: 'custom', billingMode: 'free' }).isFree).toBe(true);
    // Control: the same usage on an identical snapshot with ONE cache rate null is an unknown cost,
    // so the zero above is the rate's doing and the null trap is real.
    const cached = usage({ inputTokens: 10, outputTokens: 10, cacheReadTokens: 5_000 });
    expect(computeCost(cached, { ...included, cacheReadPricePer1m: null }, ANTHROPIC)).toBeNull();
    const written = usage({ cacheWriteTokens: 5_000 });
    expect(computeCost(written, { ...included, cacheWritePricePer1m: null }, ANTHROPIC)).toBeNull();
    const hour = usage({ cacheWriteTokens: 5_000, cacheWrite1hTokens: 5_000 });
    expect(computeCost(hour, { ...included, cacheWrite1hPricePer1m: null }, ANTHROPIC)).toBeNull();
  });

  it('a subscription that carries a catalog row, a model-own price and a listed price still costs 0', () => {
    const snap = resolveModelPrice(
      input({
        providerKind: 'subscription',
        modelInputPricePer1m: 5,
        modelOutputPricePer1m: 12,
        listedInputPricePer1m: 3,
        listedOutputPricePer1m: 15,
      }),
      null,
    );
    expect(
      computeCost(
        usage({ inputTokens: 5_000_000, outputTokens: 5_000_000, cacheReadTokens: 5_000_000 }),
        snap,
        ANTHROPIC,
      ),
    ).toBe(0);
  });
});
