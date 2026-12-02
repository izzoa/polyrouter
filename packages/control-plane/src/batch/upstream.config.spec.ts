// add-batch-admission-limits task 3.1: every upstream-retention knob is boot-validated, a failure
// names the variable and never its value, and the two cross-field minimums sit exactly where the
// specs put them (design D11, D12, D14).
import { ConfigRegistry, ConfigValidationError } from '@polyrouter/shared';
import { batchConfigSchema } from './batch.config';
import { bridgeConfigSchema } from '../bridge/bridge.config';
import {
  batchUpstreamConfigSchema,
  minInputExpiresS,
  minOutputExpiresS,
  resolveBatchUpstreamRuntime,
  type BatchUpstreamEnv,
} from './upstream.config';

/** The merged environment a boot hands the resolver: the three namespaces the rules read. */
const merged = (env: Record<string, string>): BatchUpstreamEnv => {
  const r = new ConfigRegistry();
  r.register('batch', batchConfigSchema);
  r.register('bridge', bridgeConfigSchema);
  r.register('batch-upstream', batchUpstreamConfigSchema);
  return r.load(env) as BatchUpstreamEnv;
};

/** Everything the registry or the resolver complains about for an env, as a `ConfigValidationError`
 * or null when it loads and resolves. */
const errorOf = (env: Record<string, string>): ConfigValidationError | null => {
  try {
    resolveBatchUpstreamRuntime(merged(env));
    return null;
  } catch (e) {
    if (e instanceof ConfigValidationError) return e;
    throw e;
  }
};
const accepts = (env: Record<string, string>): boolean => errorOf(env) === null;

describe('batchUpstreamConfigSchema', () => {
  it("applies design D14's defaults when nothing is set", () => {
    // *Every upstream retention knob has a stated default*
    expect(batchUpstreamConfigSchema.parse({})).toEqual({
      BATCH_OPENAI_DELETE_INPUT_FILE: true,
      BATCH_OPENAI_INPUT_EXPIRES_S: 172_800,
      BRIDGE_OPENAI_OUTPUT_EXPIRES_S: 172_800,
      BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS: 5_000,
    });
    expect(resolveBatchUpstreamRuntime(merged({}))).toEqual({
      deleteInputFile: true,
      inputExpiresS: 172_800,
      outputExpiresS: 172_800,
      cleanupTimeoutMs: 5_000,
    });
  });

  it('coerces string env values', () => {
    const parsed = batchUpstreamConfigSchema.parse({
      BATCH_OPENAI_DELETE_INPUT_FILE: 'false',
      BATCH_OPENAI_INPUT_EXPIRES_S: '94000',
      BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '95000',
      BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS: '1500',
    });
    expect(parsed).toEqual({
      BATCH_OPENAI_DELETE_INPUT_FILE: false,
      BATCH_OPENAI_INPUT_EXPIRES_S: 94_000,
      BRIDGE_OPENAI_OUTPUT_EXPIRES_S: 95_000,
      BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS: 1_500,
    });
  });

  it('turns the delete off for the word false and nothing else', () => {
    // *Only the word false turns the delete off*, read as `BATCH_ENABLED` is.
    const read = (v: string | undefined) =>
      batchUpstreamConfigSchema.parse(v === undefined ? {} : { BATCH_OPENAI_DELETE_INPUT_FILE: v })
        .BATCH_OPENAI_DELETE_INPUT_FILE;
    expect(read('false')).toBe(false);
    for (const on of [undefined, 'true', '', 'no', '0', 'off', 'FALSE', 'False', ' false']) {
      expect(read(on)).toBe(true);
    }
  });

  describe('bounds', () => {
    // [variable, lowest accepted, value below it, highest accepted, value above it]
    const EXPIRY = ['BATCH_OPENAI_INPUT_EXPIRES_S', 'BRIDGE_OPENAI_OUTPUT_EXPIRES_S'] as const;
    it.each(EXPIRY)('%s is 0 or 3600 to 2592000, and nothing between or beyond', (variable) => {
      const ok = (v: number): boolean =>
        batchUpstreamConfigSchema.safeParse({ [variable]: String(v) }).success;
      expect(ok(0)).toBe(true); // send none
      expect(ok(3_600)).toBe(true);
      expect(ok(2_592_000)).toBe(true);
      expect(ok(1)).toBe(false);
      expect(ok(3_599)).toBe(false);
      expect(ok(2_592_001)).toBe(false);
      expect(ok(-1)).toBe(false);
      expect(batchUpstreamConfigSchema.safeParse({ [variable]: 'soon' }).success).toBe(false);
      expect(batchUpstreamConfigSchema.safeParse({ [variable]: '1.5' }).success).toBe(false);
    });

    it('BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS is 500 to 30000', () => {
      const ok = (v: string): boolean =>
        batchUpstreamConfigSchema.safeParse({ BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS: v }).success;
      expect(ok('500')).toBe(true);
      expect(ok('30000')).toBe(true);
      expect(ok('499')).toBe(false);
      expect(ok('30001')).toBe(false);
      expect(ok('-1')).toBe(false);
      expect(ok('slow')).toBe(false);
    });

    const OUT_OF_BOUND: Array<[string, string]> = [
      ['BATCH_OPENAI_INPUT_EXPIRES_S', '424242424'], // above 2 592 000
      ['BATCH_OPENAI_INPUT_EXPIRES_S', '1234'], // neither 0 nor 3600 or more
      ['BATCH_OPENAI_INPUT_EXPIRES_S', '-424242'],
      ['BRIDGE_OPENAI_OUTPUT_EXPIRES_S', '424242424'],
      ['BRIDGE_OPENAI_OUTPUT_EXPIRES_S', '1234'],
      ['BRIDGE_OPENAI_OUTPUT_EXPIRES_S', '-424242'],
      ['BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS', '424242'],
      ['BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS', '77'],
    ];
    it.each(OUT_OF_BOUND)(
      '%s=%s fails boot naming the variable and not the value',
      (key, value) => {
        // *An out-of-bound value fails boot by name*
        const error = errorOf({ [key]: value });
        expect(error).toBeInstanceOf(ConfigValidationError);
        expect(error!.problems.map((p) => p.variable)).toEqual([key]);
        expect(error!.message).toContain(key);
        expect(error!.message).not.toContain(value);
      },
    );
  });
});

describe('the cross-field minimums (resolveBatchUpstreamRuntime)', () => {
  describe('the input file must outlive the batch window plus the margin plus an hour', () => {
    it('refuses 93 599 and accepts 93 600 at the default margin', () => {
      // *An expiry shorter than the batch's window fails boot*: 86 400 + 3 600 + 3 600.
      expect(minInputExpiresS(merged({}))).toBe(93_600);
      const refused = errorOf({ BATCH_OPENAI_INPUT_EXPIRES_S: '93599' });
      expect(refused!.problems.map((p) => p.variable)).toEqual(['BATCH_OPENAI_INPUT_EXPIRES_S']);
      expect(refused!.message).not.toContain('93599');
      expect(accepts({ BATCH_OPENAI_INPUT_EXPIRES_S: '93600' })).toBe(true);
    });

    it('follows the margin', () => {
      // A zero margin lowers the floor by an hour; a two-hour margin raises it by an hour.
      expect(accepts({ BATCH_WINDOW_MARGIN_MS: '0', BATCH_OPENAI_INPUT_EXPIRES_S: '90000' })).toBe(
        true,
      );
      expect(accepts({ BATCH_WINDOW_MARGIN_MS: '0', BATCH_OPENAI_INPUT_EXPIRES_S: '89999' })).toBe(
        false,
      );
      expect(
        accepts({ BATCH_WINDOW_MARGIN_MS: '7200000', BATCH_OPENAI_INPUT_EXPIRES_S: '97200' }),
      ).toBe(true);
      expect(
        accepts({ BATCH_WINDOW_MARGIN_MS: '7200000', BATCH_OPENAI_INPUT_EXPIRES_S: '97199' }),
      ).toBe(false);
    });

    it('rounds a fractional floor up to whole seconds', () => {
      // 86 400 000 + 3 600 500 ms is 90 000.5 s, so the floor is 90 001 + 3 600.
      expect(minInputExpiresS({ BATCH_WINDOW_MARGIN_MS: 3_600_500 })).toBe(93_601);
    });

    it('is not applied at 0, which sends no expiry', () => {
      // *Zero restores the provider's default*
      expect(
        accepts({ BATCH_OPENAI_INPUT_EXPIRES_S: '0', BATCH_WINDOW_MARGIN_MS: '604800000' }),
      ).toBe(true);
    });
  });

  describe("a bridged output file must outlive every claim's last answer (FM-13)", () => {
    const DEFAULTS = merged({});

    it('refuses 90 899 and accepts 90 900 at the claim defaults', () => {
      // *The boot rule keeps every claim inside its file's life*:
      // ceil((86 400 000 + 900 000) / 1000) + 3 600.
      expect(minOutputExpiresS(DEFAULTS)).toBe(90_900);
      const refused = errorOf({ BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '90899' });
      expect(refused!.problems.map((p) => p.variable)).toEqual(['BRIDGE_OPENAI_OUTPUT_EXPIRES_S']);
      expect(refused!.message).not.toContain('90899');
      expect(accepts({ BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '90900' })).toBe(true);
    });

    it('rounds a fractional floor UP to whole seconds', () => {
      // 86 400 500 + 900 000 ms is 87 300.5 s: the floor is 87 301 + 3 600, not 90 900.5.
      expect(
        minOutputExpiresS({
          BRIDGE_CLAIM_TTL_MS: 86_400_500,
          BRIDGE_REDELIVERY_GRACE_MS: 900_000,
          BRIDGE_TURN_TOTAL_MS: 3_600_000,
        }),
      ).toBe(90_901);
      // And a turn total that is not a whole second is rounded up the same way.
      expect(
        minOutputExpiresS({
          BRIDGE_CLAIM_TTL_MS: 900_000,
          BRIDGE_REDELIVERY_GRACE_MS: 0,
          BRIDGE_TURN_TOTAL_MS: 172_800_001,
        }),
      ).toBe(176_401);
    });

    it('raising BRIDGE_CLAIM_TTL_MS past the configured expiry fails boot naming the expiry', () => {
      // *The boot rule keeps every claim inside its file's life*: the claim window grows, the
      // file's life does not, so the file's own variable is the one named.
      const error = errorOf({ BRIDGE_CLAIM_TTL_MS: '211111000' });
      expect(error!.problems.map((p) => p.variable)).toEqual(['BRIDGE_OPENAI_OUTPUT_EXPIRES_S']);
      expect(error!.message).toContain('BRIDGE_OPENAI_OUTPUT_EXPIRES_S');
      expect(error!.message).not.toContain('211111000');
      // Raising the expiry to the new floor (211 111 + 900 + 3 600) lets it boot again.
      expect(
        accepts({ BRIDGE_CLAIM_TTL_MS: '211111000', BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '215611' }),
      ).toBe(true);
      expect(
        accepts({ BRIDGE_CLAIM_TTL_MS: '211111000', BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '215610' }),
      ).toBe(false);
    });

    it('raising BRIDGE_REDELIVERY_GRACE_MS counts the same way', () => {
      // The grace may not exceed the claim TTL, so raise both: 86 400 000 stays the TTL and the
      // grace sits at the TTL, which is the most a claim may be asked to redeliver.
      expect(
        minOutputExpiresS({
          BRIDGE_CLAIM_TTL_MS: 86_400_000,
          BRIDGE_REDELIVERY_GRACE_MS: 86_400_000,
          BRIDGE_TURN_TOTAL_MS: 3_600_000,
        }),
      ).toBe(176_400);
    });

    it('raising BRIDGE_TURN_TOTAL_MS past the configured expiry fails boot naming the expiry', () => {
      // *A hop-due head's file outlives the turn that may still answer from it*. 169 200 000 ms
      // is the largest turn total a 172 800-second expiry keeps (169 200 + 3 600).
      expect(accepts({ BRIDGE_TURN_TOTAL_MS: '169200000' })).toBe(true);
      const error = errorOf({ BRIDGE_TURN_TOTAL_MS: '169200001' });
      expect(error!.problems.map((p) => p.variable)).toEqual(['BRIDGE_OPENAI_OUTPUT_EXPIRES_S']);
      expect(error!.message).not.toContain('169200001');
      // BR-5 allows up to 72 hours, which raises the floor to 262 800.
      const longest = errorOf({ BRIDGE_TURN_TOTAL_MS: '259200000' });
      expect(longest!.problems.map((p) => p.variable)).toEqual(['BRIDGE_OPENAI_OUTPUT_EXPIRES_S']);
      expect(
        accepts({ BRIDGE_TURN_TOTAL_MS: '259200000', BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '262800' }),
      ).toBe(true);
    });

    it('is not applied at 0, which sends no expiry', () => {
      // *Zero restores the provider's default*: no rule, however long a claim or a turn runs.
      expect(
        accepts({
          BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '0',
          BRIDGE_CLAIM_TTL_MS: '2000000000',
          BRIDGE_TURN_TOTAL_MS: '259200000',
        }),
      ).toBe(true);
    });
  });

  it('reports both violations together, each naming its own variable and no value', () => {
    const error = errorOf({
      BATCH_OPENAI_INPUT_EXPIRES_S: '4242',
      BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '4343',
    });
    expect(error!.problems.map((p) => p.variable)).toEqual([
      'BATCH_OPENAI_INPUT_EXPIRES_S',
      'BRIDGE_OPENAI_OUTPUT_EXPIRES_S',
    ]);
    expect(error!.message).not.toMatch(/4242|4343/);
  });

  it('names the other variables a floor is built from, and never a number', () => {
    const input = errorOf({ BATCH_OPENAI_INPUT_EXPIRES_S: '93599' })!;
    expect(input.problems[0]!.reason).toContain('BATCH_WINDOW_MARGIN_MS');
    const output = errorOf({ BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '90899' })!;
    for (const name of [
      'BRIDGE_CLAIM_TTL_MS',
      'BRIDGE_REDELIVERY_GRACE_MS',
      'BRIDGE_TURN_TOTAL_MS',
    ]) {
      expect(output.problems[0]!.reason).toContain(name);
    }
    // The floors are computed, never printed.
    expect(input.problems[0]!.reason).not.toMatch(/\d{4,}/);
    expect(output.problems[0]!.reason).not.toMatch(/\d{4,}/);
  });

  it('resolves a legal override into the runtime unchanged', () => {
    expect(
      resolveBatchUpstreamRuntime(
        merged({
          BATCH_OPENAI_DELETE_INPUT_FILE: 'false',
          BATCH_OPENAI_INPUT_EXPIRES_S: '200000',
          BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '0',
          BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS: '750',
        }),
      ),
    ).toEqual({
      deleteInputFile: false,
      inputExpiresS: 200_000,
      outputExpiresS: 0,
      cleanupTimeoutMs: 750,
    });
  });
});
