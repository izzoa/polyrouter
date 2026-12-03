// add-batch-admission-limits task 7.1: every admission knob is boot-validated, a failure names the
// variable and never its value, an unverified cap defaults to off, and no variable closes the gate
// (design D14).
import {
  ANTHROPIC_ADMISSION_PROFILE,
  OPENAI_ADMISSION_PROFILE,
  OPENROUTER_ADMISSION_PROFILE,
} from '@polyrouter/data-plane';
import { ConfigRegistry, ConfigValidationError } from '@polyrouter/shared';
import {
  batchAdmissionConfigSchema,
  capOf,
  loadAdmissionRuntime,
  resolveAdmissionRuntime,
  type BatchAdmissionRawConfig,
} from './admission.config';

/** A fresh registry holding only this namespace, so a load goes through the same path boot uses
 * (the registry reads exactly the keys a fragment declares) without the process-wide one. */
const load = (env: Record<string, string>): BatchAdmissionRawConfig => {
  const r = new ConfigRegistry();
  r.register('batch-admission', batchAdmissionConfigSchema);
  return r.load(env) as BatchAdmissionRawConfig;
};

/** The registry's own error for an env, or null when it loads. */
const errorOf = (env: Record<string, string>): ConfigValidationError | null => {
  try {
    load(env);
    return null;
  } catch (e) {
    if (e instanceof ConfigValidationError) return e;
    throw e;
  }
};

const DEFAULTS: BatchAdmissionRawConfig = {
  BATCH_ADMISSION_ENABLED: true,
  BATCH_ADMISSION_RETRY_AFTER_S: 10,
  BATCH_ADMISSION_REDIS_TIMEOUT_MS: 1_000,
  BATCH_ADMISSION_HEAL_INTERVAL_MS: 60_000,
  BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: 1_800,
  BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: 0,
  BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: 900,
  BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: 180_000,
  BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: 0,
  BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES: 0,
  BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS: 0,
};

const MAX_INT = 2 ** 31 - 1;

describe('batchAdmissionConfigSchema', () => {
  it("applies design D14's defaults when nothing is set", () => {
    // *Every admission knob has a stated default*
    expect(batchAdmissionConfigSchema.parse({})).toEqual(DEFAULTS);
    expect(load({})).toEqual(DEFAULTS);
    const runtime = resolveAdmissionRuntime(load({}));
    expect(runtime.enabled).toBe(true);
    expect(runtime.retryAfterS).toBe(10);
    expect(runtime.redisTimeoutMs).toBe(1_000);
    expect(runtime.healIntervalMs).toBe(60_000);
    expect(runtime.caps.BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR).toBe(1_800);
    expect(runtime.caps.BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE).toBe(900);
    expect(runtime.caps.BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS).toBe(180_000);
  });

  it('defaults a cap only where a provider documents a figure, at 90 percent of it', () => {
    // OpenAI 2 000 creates an hour; Anthropic Start 1 000 requests a minute and 200 000 queued.
    expect(DEFAULTS.BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR).toBe(Math.round(2_000 * 0.9));
    expect(DEFAULTS.BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE).toBe(Math.round(1_000 * 0.9));
    expect(DEFAULTS.BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS).toBe(Math.round(200_000 * 0.9));
  });

  it('turns every unverified limit off by default', () => {
    // *Unverified limits default to off*
    const parsed = batchAdmissionConfigSchema.parse({});
    expect(parsed.BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS).toBe(0);
    expect(parsed.BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE).toBe(0);
    expect(parsed.BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES).toBe(0);
    expect(parsed.BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS).toBe(0);
    const runtime = resolveAdmissionRuntime(load({}));
    for (const knob of [
      'BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS',
      'BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE',
      'BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES',
      'BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS',
    ]) {
      expect(capOf(runtime, knob)).toBe(0);
    }
  });

  it('coerces string env values', () => {
    expect(
      load({
        BATCH_ADMISSION_ENABLED: 'false',
        BATCH_ADMISSION_RETRY_AFTER_S: '25',
        BATCH_ADMISSION_REDIS_TIMEOUT_MS: '250',
        BATCH_ADMISSION_HEAL_INTERVAL_MS: '30000',
        BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '100',
        BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '90000000',
        BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '2000',
        BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '270000',
        BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: '60',
        BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES: '4',
        BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS: '5000',
      }),
    ).toEqual({
      BATCH_ADMISSION_ENABLED: false,
      BATCH_ADMISSION_RETRY_AFTER_S: 25,
      BATCH_ADMISSION_REDIS_TIMEOUT_MS: 250,
      BATCH_ADMISSION_HEAL_INTERVAL_MS: 30_000,
      BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: 100,
      BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: 90_000_000,
      BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: 2_000,
      BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: 270_000,
      BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: 60,
      BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES: 4,
      BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS: 5_000,
    });
  });

  it('turns the gate off for the word false and nothing else', () => {
    // *Only the word false turns the gate off*, read as `BATCH_ENABLED` is.
    const read = (v: string | undefined) =>
      batchAdmissionConfigSchema.parse(v === undefined ? {} : { BATCH_ADMISSION_ENABLED: v })
        .BATCH_ADMISSION_ENABLED;
    expect(read('false')).toBe(false);
    for (const on of [
      undefined,
      'true',
      '',
      'no',
      '0',
      'off',
      'FALSE',
      'False',
      ' false',
      'disabled',
    ]) {
      expect(read(on)).toBe(true);
    }
  });

  describe('bounds', () => {
    // [variable, lowest accepted, a value below it, highest accepted, a value above it]
    const BOUNDS: ReadonlyArray<readonly [string, string, string, string, string]> = [
      ['BATCH_ADMISSION_RETRY_AFTER_S', '1', '0', '60', '61'],
      ['BATCH_ADMISSION_REDIS_TIMEOUT_MS', '50', '49', '5000', '5001'],
      ['BATCH_ADMISSION_HEAL_INTERVAL_MS', '10000', '9999', String(MAX_INT), String(MAX_INT + 1)],
      ['BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR', '0', '-1', '1000000', '1000001'],
      [
        'BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS',
        '0',
        '-1',
        String(MAX_INT),
        String(MAX_INT + 1),
      ],
      ['BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE', '0', '-1', '1000000', '1000001'],
      [
        'BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS',
        '0',
        '-1',
        String(MAX_INT),
        String(MAX_INT + 1),
      ],
      ['BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE', '0', '-1', '1000000', '1000001'],
      ['BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES', '0', '-1', '1000000', '1000001'],
      [
        'BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS',
        '0',
        '-1',
        String(MAX_INT),
        String(MAX_INT + 1),
      ],
    ];

    it.each(BOUNDS)(
      '%s accepts both edges and refuses one beyond each',
      (variable, lo, below, hi, above) => {
        // *A bad value fails boot by name*, at both edges of every bound.
        const ok = (v: string): boolean => errorOf({ [variable]: v }) === null;
        expect(ok(lo)).toBe(true);
        expect(ok(hi)).toBe(true);
        expect(ok(below)).toBe(false);
        expect(ok(above)).toBe(false);
      },
    );

    it.each(BOUNDS)('%s refuses a non-integer and a non-number', (variable) => {
      expect(errorOf({ [variable]: '12.5' })).not.toBeNull();
      expect(errorOf({ [variable]: '1e-1' })).not.toBeNull();
      expect(errorOf({ [variable]: 'soon' })).not.toBeNull();
      expect(errorOf({ [variable]: 'NaN' })).not.toBeNull();
      expect(errorOf({ [variable]: 'Infinity' })).not.toBeNull();
    });

    it('lets a cap of 0 stand for "this dimension is off" on every cap knob', () => {
      // *A zero cap turns off only its dimension*: the config half is that 0 is accepted.
      const caps = BOUNDS.filter(([v]) => !/RETRY_AFTER|REDIS_TIMEOUT|HEAL_INTERVAL/.test(v));
      expect(caps).toHaveLength(7);
      for (const [variable] of caps) expect(errorOf({ [variable]: '0' })).toBeNull();
    });

    it('has no zero for the three non-cap numbers, which are never "off"', () => {
      for (const variable of [
        'BATCH_ADMISSION_RETRY_AFTER_S',
        'BATCH_ADMISSION_REDIS_TIMEOUT_MS',
        'BATCH_ADMISSION_HEAL_INTERVAL_MS',
      ]) {
        expect(errorOf({ [variable]: '0' })).not.toBeNull();
      }
    });
  });

  describe('a failure names the variable and never the value', () => {
    // A distinctive out-of-bound value per bounded knob, none a digit run of any bound.
    const OUT_OF_BOUND: ReadonlyArray<readonly [string, string]> = [
      ['BATCH_ADMISSION_RETRY_AFTER_S', '424242'],
      ['BATCH_ADMISSION_RETRY_AFTER_S', '-424242'],
      ['BATCH_ADMISSION_REDIS_TIMEOUT_MS', '987654'],
      ['BATCH_ADMISSION_REDIS_TIMEOUT_MS', '37'],
      ['BATCH_ADMISSION_HEAL_INTERVAL_MS', '4242'],
      ['BATCH_ADMISSION_HEAL_INTERVAL_MS', '99999999999'],
      ['BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR', '-424242'],
      ['BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS', '99999999999'],
      ['BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE', '1234567'],
      ['BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS', '-424242'],
      ['BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE', '-424242'],
      ['BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES', '1234567'],
      ['BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS', '99999999999'],
      // Not an integer, and not a number.
      ['BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE', '12.5757'],
      ['BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR', 'many424'],
    ];
    it.each(OUT_OF_BOUND)('%s=%s', (key, value) => {
      const error = errorOf({ [key]: value });
      expect(error).toBeInstanceOf(ConfigValidationError);
      expect(error!.problems.map((p) => p.variable)).toEqual([key]);
      expect(error!.message).toContain(key);
      expect(error!.message).not.toContain(value);
    });

    it('reports every bad knob, once each', () => {
      const error = errorOf({
        BATCH_ADMISSION_RETRY_AFTER_S: '424242',
        BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '-424242',
        BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS: '99999999999',
      });
      expect(error!.problems.map((p) => p.variable).sort()).toEqual([
        'BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR',
        'BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS',
        'BATCH_ADMISSION_RETRY_AFTER_S',
      ]);
      expect(error!.message).not.toMatch(/424242|99999999999/);
    });
  });

  describe('no knob closes the gate', () => {
    // *No knob closes the gate*: the gate fails open on any Redis fault, always.
    const KEYS = Object.keys(batchAdmissionConfigSchema.shape);

    it('has exactly the eleven documented variables and none named for a fail mode', () => {
      expect(KEYS.sort()).toEqual(Object.keys(DEFAULTS).sort());
      expect(KEYS).toHaveLength(11);
      for (const key of KEYS) {
        expect(key).toMatch(/^BATCH_ADMISSION_/);
        expect(key).not.toMatch(/FAIL|CLOSE|OPEN$|MODE|STRICT|FALLBACK/);
      }
    });

    it('ignores a variable named for a fail mode, in every spelling', () => {
      const stray = {
        BATCH_ADMISSION_FAIL_OPEN: 'false',
        BATCH_ADMISSION_FAIL_CLOSED: 'true',
        BATCH_ADMISSION_FAIL_MODE: 'closed',
        BATCH_ADMISSION_CLOSED: 'true',
        BATCH_ADMISSION_STRICT: 'true',
        BATCH_ADMISSION_ON_REDIS_ERROR: 'refuse',
      };
      expect(load(stray)).toEqual(load({}));
      expect(resolveAdmissionRuntime(load(stray))).toEqual(resolveAdmissionRuntime(load({})));
      // A stray variable is not even validated: a nonsense value does not fail boot.
      expect(errorOf({ BATCH_ADMISSION_FAIL_OPEN: '\u0000nonsense' })).toBeNull();
    });

    it('resolves to a runtime with no fail-mode field', () => {
      const runtime = resolveAdmissionRuntime(load({}));
      expect(Object.keys(runtime).sort()).toEqual([
        'caps',
        'enabled',
        'healIntervalMs',
        'redisTimeoutMs',
        'retryAfterS',
      ]);
    });
  });
});

describe('the resolved runtime', () => {
  // A distinct value per knob, so two crossed wires cannot cancel.
  const ENV = {
    BATCH_ADMISSION_ENABLED: 'false',
    BATCH_ADMISSION_RETRY_AFTER_S: '11',
    BATCH_ADMISSION_REDIS_TIMEOUT_MS: '222',
    BATCH_ADMISSION_HEAL_INTERVAL_MS: '33333',
    BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '4',
    BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '55',
    BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '666',
    BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '7777',
    BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: '88888',
    BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES: '999999',
    BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS: '1010101010',
  };

  it('maps each variable to its own field and its own cap', () => {
    const runtime = resolveAdmissionRuntime(load(ENV));
    expect(runtime.enabled).toBe(false);
    expect(runtime.retryAfterS).toBe(11);
    expect(runtime.redisTimeoutMs).toBe(222);
    expect(runtime.healIntervalMs).toBe(33_333);
    expect(runtime.caps).toEqual({
      BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: 4,
      BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: 55,
      BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: 666,
      BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: 7_777,
      BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: 88_888,
      BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES: 999_999,
      BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS: 1_010_101_010,
    });
  });

  it('keys the caps by exactly the knob names the three profiles declare', () => {
    // The data plane spells each knob once; this config must carry every one of them, and no
    // other name, or a profile dimension would read a cap that does not exist.
    const runtime = resolveAdmissionRuntime(load({}));
    const profileKnobs = [
      OPENAI_ADMISSION_PROFILE,
      ANTHROPIC_ADMISSION_PROFILE,
      OPENROUTER_ADMISSION_PROFILE,
    ].flatMap((p) => p.dimensions.map((d) => d.knob));
    expect(Object.keys(runtime.caps).sort()).toEqual([...profileKnobs].sort());
    for (const knob of profileKnobs) {
      expect(Object.keys(batchAdmissionConfigSchema.shape)).toContain(knob);
    }
  });

  it('reads a dimension’s cap through capOf, and an unknown knob is off', () => {
    const runtime = resolveAdmissionRuntime(load(ENV));
    for (const p of [
      OPENAI_ADMISSION_PROFILE,
      ANTHROPIC_ADMISSION_PROFILE,
      OPENROUTER_ADMISSION_PROFILE,
    ]) {
      for (const d of p.dimensions) {
        expect(capOf(runtime, d.knob)).toBe(runtime.caps[d.knob as keyof typeof runtime.caps]);
        expect(capOf(runtime, d.knob)).toBeGreaterThan(0);
      }
    }
    // Never a prototype member, never a throw: an unknown name is a dimension that is off.
    for (const unknown of ['', 'constructor', '__proto__', 'toString', 'BATCH_ADMISSION_NOPE']) {
      expect(capOf(runtime, unknown)).toBe(0);
    }
  });
});

describe('loadAdmissionRuntime reads the process environment through the registry', () => {
  const ENV_KEYS = Object.keys(batchAdmissionConfigSchema.shape);
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('returns the defaults for an empty environment and the set value for a set one', () => {
    expect(loadAdmissionRuntime()).toEqual(resolveAdmissionRuntime(load({})));
    process.env['BATCH_ADMISSION_RETRY_AFTER_S'] = '17';
    process.env['BATCH_ADMISSION_ENABLED'] = 'false';
    const runtime = loadAdmissionRuntime();
    expect(runtime.retryAfterS).toBe(17);
    expect(runtime.enabled).toBe(false);
  });

  it('throws the registry’s own error for a bad value, naming the variable only', () => {
    process.env['BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR'] = '-424242';
    let thrown: unknown;
    try {
      loadAdmissionRuntime();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ConfigValidationError);
    expect((thrown as ConfigValidationError).message).toContain(
      'BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR',
    );
    expect((thrown as ConfigValidationError).message).not.toContain('424242');
  });
});
