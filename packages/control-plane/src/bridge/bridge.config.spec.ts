// add-batch-bridge task 3.2: every bridge knob is boot-validated, a failure names the variable
// and never its value, and the defaults are exactly design D21's table.
import { ConfigRegistry, ConfigValidationError } from '@polyrouter/shared';
import { SUBMITTING_GRACE_MS } from '../batch/batch.config';
import { INTERMEDIARY_REAP_FLOOR_MS } from '../intermediary';
import { bridgeConfigSchema, resolveBridgeRuntime } from './bridge.config';

const registry = (): ConfigRegistry => {
  const r = new ConfigRegistry();
  r.register('bridge', bridgeConfigSchema);
  return r;
};

/** The registry's problems for an env, or `[]` when it loads. */
const problemsOf = (env: Record<string, string>): { variable: string; reason: string }[] => {
  try {
    registry().load(env);
    return [];
  } catch (e) {
    if (e instanceof ConfigValidationError) return [...e.problems];
    throw e;
  }
};
const accepts = (key: string, value: number): boolean =>
  problemsOf({ [key]: String(value) }).length === 0;

/** Design D21's table, one row per knob. */
const D21 = {
  BRIDGE_NONSTREAM_HOLD_MS: 50_000,
  BRIDGE_RETRY_AFTER_S: 10,
  BRIDGE_WAKE_POLL_MS: 5_000,
  BRIDGE_REDELIVERY_GRACE_MS: 900_000,
  BRIDGE_CLAIM_TTL_MS: 86_400_000,
  BRIDGE_SUBMISSION_UNKNOWN_MS: 600_000,
  BRIDGE_RESUBMIT_WINDOW_MS: 3_600_000,
  BRIDGE_MAX_RESUBMITS: 3,
  BRIDGE_MAX_OPEN_PER_AGENT: 16,
  BRIDGE_MAX_HELD: 256,
  BRIDGE_IDENTICAL_SLOTS: 4,
  BATCH_BRIDGE_POLL_INTERVAL_MS: 10_000,
} as const;

describe('bridgeConfigSchema', () => {
  it("applies D21's defaults when nothing is set", () => {
    expect(bridgeConfigSchema.parse({})).toEqual(D21);
  });

  it('coerces string env values', () => {
    const env = Object.fromEntries(Object.entries(D21).map(([k, v]) => [k, String(v + 1)]));
    expect(bridgeConfigSchema.parse(env)).toEqual(
      Object.fromEntries(Object.entries(D21).map(([k, v]) => [k, v + 1])),
    );
  });

  describe('bounds', () => {
    // [variable, lowest accepted, value below it (refused), highest accepted, value above it]
    const edges: Array<[string, number, number, number, number | null]> = [
      [
        'BRIDGE_NONSTREAM_HOLD_MS',
        1_000,
        999,
        INTERMEDIARY_REAP_FLOOR_MS - 1,
        INTERMEDIARY_REAP_FLOOR_MS,
      ],
      ['BRIDGE_RETRY_AFTER_S', 1, 0, 60, 61],
      ['BRIDGE_WAKE_POLL_MS', 500, 499, 30_000, 30_001],
      ['BRIDGE_REDELIVERY_GRACE_MS', 0, -1, 900_000, null],
      [
        'BRIDGE_SUBMISSION_UNKNOWN_MS',
        SUBMITTING_GRACE_MS + 1,
        SUBMITTING_GRACE_MS,
        6 * 3_600_000 - 1,
        6 * 3_600_000,
      ],
      ['BRIDGE_RESUBMIT_WINDOW_MS', 1, 0, 3_600_000, null],
      ['BRIDGE_MAX_RESUBMITS', 1, 0, 3, null],
      ['BRIDGE_MAX_OPEN_PER_AGENT', 1, 0, 16, null],
      ['BRIDGE_MAX_HELD', 1, 0, 256, null],
      ['BRIDGE_IDENTICAL_SLOTS', 1, 0, 16, 17],
      ['BATCH_BRIDGE_POLL_INTERVAL_MS', 1_000, 999, 10_000, null],
    ];

    it.each(edges)(
      '%s accepts both edges and refuses the value beyond each',
      (key, low, belowLow, high, aboveHigh) => {
        expect(accepts(key, low)).toBe(true);
        expect(accepts(key, high)).toBe(true);
        expect(accepts(key, belowLow)).toBe(false);
        if (aboveHigh !== null) expect(accepts(key, aboveHigh)).toBe(false);
      },
    );

    it('keeps the reap floor the one the stream keepalive uses (60 s)', () => {
      expect(INTERMEDIARY_REAP_FLOOR_MS).toBe(60_000);
    });

    it('refuses a fractional or non-numeric value, naming the variable', () => {
      for (const key of Object.keys(D21)) {
        expect(problemsOf({ [key]: '1.5' }).map((p) => p.variable)).toContain(key);
        expect(problemsOf({ [key]: 'lots' }).map((p) => p.variable)).toContain(key);
      }
    });

    it('refuses a value past the 32-bit ceiling instead of letting a timer clamp it', () => {
      const MAX = 2 ** 31 - 1;
      for (const key of [
        'BRIDGE_CLAIM_TTL_MS',
        'BRIDGE_RESUBMIT_WINDOW_MS',
        'BATCH_BRIDGE_POLL_INTERVAL_MS',
      ]) {
        expect(accepts(key, MAX)).toBe(true);
        expect(accepts(key, MAX + 1)).toBe(false);
      }
      // The grace is judged against the TTL, so the TTL rides along at the ceiling.
      const grace = (v: number): string[] =>
        problemsOf({
          BRIDGE_REDELIVERY_GRACE_MS: String(v),
          BRIDGE_CLAIM_TTL_MS: String(MAX),
        }).map((p) => p.variable);
      expect(grace(MAX)).toEqual([]);
      expect(grace(MAX + 1)).toContain('BRIDGE_REDELIVERY_GRACE_MS');
    });
  });

  describe('cross-field rules', () => {
    it('the claim TTL must be at least the redelivery grace', () => {
      // default grace 900 000: a TTL below it is refused, equal and above are accepted
      expect(accepts('BRIDGE_CLAIM_TTL_MS', 899_999)).toBe(false);
      expect(accepts('BRIDGE_CLAIM_TTL_MS', 900_000)).toBe(true);
      expect(accepts('BRIDGE_CLAIM_TTL_MS', 900_001)).toBe(true);
      // moving the grace moves the bound
      expect(problemsOf({ BRIDGE_REDELIVERY_GRACE_MS: '90000000' }).map((p) => p.variable)).toEqual(
        ['BRIDGE_CLAIM_TTL_MS'],
      );
      expect(
        problemsOf({ BRIDGE_REDELIVERY_GRACE_MS: '90000000', BRIDGE_CLAIM_TTL_MS: '90000000' }),
      ).toEqual([]);
      expect(problemsOf({ BRIDGE_REDELIVERY_GRACE_MS: '0', BRIDGE_CLAIM_TTL_MS: '0' })).toEqual([]);
    });

    it('names the claim TTL (the offending field), not the grace it is compared with', () => {
      const [problem, ...rest] = problemsOf({ BRIDGE_CLAIM_TTL_MS: '1000' });
      expect(rest).toEqual([]);
      expect(problem).toEqual({
        variable: 'BRIDGE_CLAIM_TTL_MS',
        reason: 'must be at least BRIDGE_REDELIVERY_GRACE_MS',
      });
    });
  });

  describe('errors name the variable and never the value', () => {
    // A value distinct from every bound, so a leak cannot hide behind a bound's digits.
    const cases: Array<[string, string]> = [
      ['BRIDGE_NONSTREAM_HOLD_MS', '987654'],
      ['BRIDGE_NONSTREAM_HOLD_MS', '37'],
      ['BRIDGE_RETRY_AFTER_S', '424242'],
      ['BRIDGE_WAKE_POLL_MS', '777777'],
      ['BRIDGE_REDELIVERY_GRACE_MS', '-424242'],
      ['BRIDGE_CLAIM_TTL_MS', '12345'],
      ['BRIDGE_SUBMISSION_UNKNOWN_MS', '99999999'],
      ['BRIDGE_SUBMISSION_UNKNOWN_MS', '4242'],
      ['BRIDGE_RESUBMIT_WINDOW_MS', '-424242'],
      ['BRIDGE_MAX_RESUBMITS', '-424242'],
      ['BRIDGE_MAX_OPEN_PER_AGENT', '-424242'],
      ['BRIDGE_MAX_HELD', '-424242'],
      ['BRIDGE_IDENTICAL_SLOTS', '424242'],
      ['BATCH_BRIDGE_POLL_INTERVAL_MS', '424'],
      ['BRIDGE_MAX_HELD', 'secret-looking-value-424'],
    ];

    it.each(cases)('boot fails fast on %s=%s', (key, value) => {
      const load = (): unknown => registry().load({ [key]: value });
      expect(load).toThrow(ConfigValidationError);
      let message = '';
      try {
        load();
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain(key);
      expect(message).not.toContain(value);
    });
  });

  it('reports every offending variable at once, not just the first', () => {
    expect(
      problemsOf({ BRIDGE_RETRY_AFTER_S: '0', BRIDGE_IDENTICAL_SLOTS: '99' })
        .map((p) => p.variable)
        .sort(),
    ).toEqual(['BRIDGE_IDENTICAL_SLOTS', 'BRIDGE_RETRY_AFTER_S']);
  });
});

describe('resolveBridgeRuntime', () => {
  it('maps every knob to its typed field, defaults included', () => {
    expect(resolveBridgeRuntime(bridgeConfigSchema.parse({}))).toEqual({
      nonstreamHoldMs: 50_000,
      retryAfterS: 10,
      wakePollMs: 5_000,
      redeliveryGraceMs: 900_000,
      claimTtlMs: 86_400_000,
      submissionUnknownMs: 600_000,
      resubmitWindowMs: 3_600_000,
      maxResubmits: 3,
      maxOpenPerAgent: 16,
      maxHeld: 256,
      identicalSlots: 4,
      pollIntervalMs: 10_000,
    });
  });

  it('carries an override through to its own field and no other', () => {
    const runtime = resolveBridgeRuntime(
      bridgeConfigSchema.parse({ BRIDGE_MAX_HELD: '7', BATCH_BRIDGE_POLL_INTERVAL_MS: '2500' }),
    );
    expect(runtime.maxHeld).toBe(7);
    expect(runtime.pollIntervalMs).toBe(2_500);
    expect(runtime.maxOpenPerAgent).toBe(16);
  });
});
