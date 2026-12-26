import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const fixture = join(__dirname, '..', 'dist', 'testing', 'boot-failfast.fixture.js');

interface SpawnResult {
  code: number | null;
  stderr: string;
}

function runFixture(env: NodeJS.ProcessEnv, args: string[] = []): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fixture, ...args], { env });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stderr });
    });
  });
}

/** One out-of-bound value per bridge knob (add-batch-bridge, design D21; add-bridge-fallback,
 * design D13): each must stop boot
 * before the port binds, naming the variable and never the value. The values are distinct from
 * every bound, so a leak cannot hide behind a bound's digits. */
const BRIDGE_OUT_OF_BOUND: ReadonlyArray<readonly [string, string]> = [
  ['BRIDGE_NONSTREAM_HOLD_MS', '987654'], // at or above the 60 000 reap floor
  ['BRIDGE_NONSTREAM_HOLD_MS', '37'], // below 1 000
  ['BRIDGE_RETRY_AFTER_S', '424242'],
  ['BRIDGE_WAKE_POLL_MS', '777777'],
  ['BRIDGE_REDELIVERY_GRACE_MS', '-424242'],
  ['BRIDGE_CLAIM_TTL_MS', '12345'], // below the default 900 000 redelivery grace
  ['BRIDGE_SUBMISSION_UNKNOWN_MS', '4242'], // at or below the 120 000 submitting grace
  ['BRIDGE_SUBMISSION_UNKNOWN_MS', '99999999'], // at or above 6 h
  ['BRIDGE_RESUBMIT_WINDOW_MS', '-424242'],
  ['BRIDGE_MAX_RESUBMITS', '-424242'],
  ['BRIDGE_MAX_OPEN_PER_AGENT', '-424242'],
  ['BRIDGE_MAX_HELD', '-424242'],
  ['BRIDGE_IDENTICAL_SLOTS', '424242'],
  ['BATCH_BRIDGE_POLL_INTERVAL_MS', '424'],
  // add-bridge-fallback (design D13): the walk's two knobs.
  ['BRIDGE_TURN_TOTAL_MS', '424242'], // below 1 h
  ['BRIDGE_HOP_MIN_REMAINING_MS', '4242'], // below 1 minute
  ['BRIDGE_HOP_MIN_REMAINING_MS', '98765432'], // above the default 24 h turn total
  // add-bridge-cache-policy (design D16): the cache policy's four knobs, in their own schema.
  ['BRIDGE_CACHE_ALERT_ENABLED', 'maybe424242'],
  ['BRIDGE_CACHE_ALERT_MIN_TURNS', '-424242'],
  ['BRIDGE_ANTHROPIC_BETA', 'bad beta;424242'],
  ['BRIDGE_OPENAI_CACHE_KEY', 'maybe424242'],
];

/** One out-of-bound value per upstream-retention knob (add-batch-admission-limits, design D14).
 * `BATCH_OPENAI_DELETE_INPUT_FILE` has no bound: only the word `false` changes it. */
const UPSTREAM_OUT_OF_BOUND: ReadonlyArray<readonly [string, string]> = [
  ['BATCH_OPENAI_INPUT_EXPIRES_S', '424242424'], // above 2 592 000
  ['BATCH_OPENAI_INPUT_EXPIRES_S', '1234'], // neither 0 nor at least 3 600
  ['BRIDGE_OPENAI_OUTPUT_EXPIRES_S', '424242424'], // above 2 592 000
  ['BRIDGE_OPENAI_OUTPUT_EXPIRES_S', '1234'], // neither 0 nor at least 3 600
  ['BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS', '424242'], // above 30 000
  ['BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS', '77'], // below 500
];

/** One out-of-bound value per bounded admission knob (add-batch-admission-limits, Phase B, design
 * D14). `BATCH_ADMISSION_ENABLED` has no bound: only the word `false` changes it, and there is no
 * fail-mode knob to test. The values are distinct from every bound, so a leak cannot hide behind a
 * bound's digits. */
const ADMISSION_OUT_OF_BOUND: ReadonlyArray<readonly [string, string]> = [
  ['BATCH_ADMISSION_RETRY_AFTER_S', '424242'], // above 60
  ['BATCH_ADMISSION_REDIS_TIMEOUT_MS', '987654'], // above 5 000
  ['BATCH_ADMISSION_REDIS_TIMEOUT_MS', '37'], // below 50
  ['BATCH_ADMISSION_HEAL_INTERVAL_MS', '4242'], // below 10 000
  ['BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR', '-424242'], // below 0
  ['BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS', '99999999999'], // above 2^31-1
  ['BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE', '1234567'], // above 1 000 000
  ['BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS', '-424242'], // below 0
  ['BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE', '-424242'], // below 0
  ['BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES', '1234567'], // above 1 000 000
  ['BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS', '99999999999'], // above 2^31-1
  ['BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE', '12.5757'], // not an integer
];

/** The two cross-field minimums, asserted when Nest builds `BatchModule`, which is before any
 * port binds. Each names the variable that has to change and never a value. `expected` is the
 * variable the failure must name; `supplied` is every value that must stay out of stderr. */
const UPSTREAM_CROSS_FIELD: ReadonlyArray<{
  readonly name: string;
  readonly env: Record<string, string>;
  readonly expected: string;
}> = [
  {
    // Within 3 600 to 2 592 000, and below the 93 600 the default window and margin need.
    name: 'an input expiry shorter than the batch window plus its margin',
    env: { BATCH_OPENAI_INPUT_EXPIRES_S: '56789' },
    expected: 'BATCH_OPENAI_INPUT_EXPIRES_S',
  },
  {
    // Below the 90 900 the default claim windows need.
    name: 'an output expiry shorter than the claim windows',
    env: { BRIDGE_OPENAI_OUTPUT_EXPIRES_S: '45678' },
    expected: 'BRIDGE_OPENAI_OUTPUT_EXPIRES_S',
  },
  {
    // The default 172 800-second expiry no longer outlives a claim of about 2.4 days.
    name: 'a raised BRIDGE_CLAIM_TTL_MS past the configured output expiry',
    env: { BRIDGE_CLAIM_TTL_MS: '211111000' },
    expected: 'BRIDGE_OPENAI_OUTPUT_EXPIRES_S',
  },
  {
    // The longest turn BR-5 allows (72 hours) no longer fits the default expiry.
    name: 'a raised BRIDGE_TURN_TOTAL_MS past the configured output expiry',
    env: { BRIDGE_TURN_TOTAL_MS: '259200000' },
    expected: 'BRIDGE_OPENAI_OUTPUT_EXPIRES_S',
  },
];

describe('fail-fast boot (app-config)', () => {
  beforeAll(() => {
    if (!existsSync(fixture)) {
      throw new Error(`Fixture not built at ${fixture} — run \`npm run build\` first.`);
    }
  });

  it('exits non-zero naming the missing required variable, before serving traffic', async () => {
    const { code, stderr } = await runFixture({
      PATH: process.env['PATH'],
    });
    expect(code).toBe(1);
    expect(stderr).toContain('Invalid configuration');
    expect(stderr).toContain('TEST_REQUIRED_TOKEN');
  });

  it('reports an invalid enum without echoing the supplied value', async () => {
    const suppliedValue = 'super-secret-value-123';
    const { code, stderr } = await runFixture({
      PATH: process.env['PATH'],
      TEST_REQUIRED_TOKEN: 'present',
      MODE: suppliedValue,
    });
    expect(code).toBe(1);
    expect(stderr).toContain('MODE');
    expect(stderr).not.toContain(suppliedValue);
  });

  it.each([
    ['CHATGPT_CATALOG_CLIENT_VERSION', 'v0.177.4-secret'],
    ['CLAUDE_CODE_CLIENT_VERSION', '2.1.99999-secret'],
    ['CLIENT_VERSION_RESOLUTION_ENABLED', 'maybe-secret'],
  ])('fails before binding for an invalid %s', async (variable, value) => {
    const { code, stderr } = await runFixture({
      PATH: process.env['PATH'],
      TEST_REQUIRED_TOKEN: 'present',
      [variable]: value,
    });
    expect(code).toBe(1);
    expect(stderr).toContain('Invalid configuration');
    expect(stderr).toContain(variable);
    expect(stderr).not.toContain(value);
    expect(stderr).not.toContain('polyrouter listening');
  });

  // add-sticky-auto-routing: the hold's three knobs, in the routing schema.
  it.each([
    ['ROUTING_AUTO_STICKY', 'maybe-424242'],
    ['ROUTING_AUTO_STICKY_TTL_SECONDS', '30'],
    ['ROUTING_AUTO_STICKY_TTL_SECONDS', 'abc-424242'],
    ['ROUTING_AUTO_STICKY_TIMEOUT_MS', '0'],
    ['ROUTING_AUTO_STICKY_TIMEOUT_MS', '5000'],
  ])(
    'fails before binding for %s=%s',
    async (variable, value) => {
      const { code, stderr } = await runFixture({
        PATH: process.env['PATH'],
        TEST_REQUIRED_TOKEN: 'present',
        [variable]: value,
      });
      expect(code).toBe(1);
      expect(stderr).toContain('Invalid configuration');
      expect(stderr).toContain(variable);
      // A short number can occur in any stderr text, so only distinctive values are searched.
      if (value.length > 4) expect(stderr).not.toContain(value);
    },
    30_000,
  );

  it('accepts boot configuration without client version overrides', async () => {
    const { code, stderr } = await runFixture(
      { PATH: process.env['PATH'], TEST_REQUIRED_TOKEN: 'present' },
      ['--validate-only'],
    );
    expect(code).toBe(0);
    expect(stderr).toBe('');
  });

  it.each(BRIDGE_OUT_OF_BOUND)(
    'a bridge knob out of bound fails boot naming the variable and not the value (%s=%s)',
    async (variable, value) => {
      const { code, stderr } = await runFixture({
        PATH: process.env['PATH'],
        TEST_REQUIRED_TOKEN: 'present',
        [variable]: value,
      });
      expect(code).toBe(1);
      expect(stderr).toContain('Invalid configuration');
      expect(stderr).toContain(variable);
      expect(stderr).not.toContain(value);
    },
    30_000,
  );

  it.each(UPSTREAM_OUT_OF_BOUND)(
    'an upstream-retention knob out of bound fails boot naming the variable and not the value (%s=%s)',
    async (variable, value) => {
      const { code, stderr } = await runFixture({
        PATH: process.env['PATH'],
        TEST_REQUIRED_TOKEN: 'present',
        [variable]: value,
      });
      expect(code).toBe(1);
      expect(stderr).toContain('Invalid configuration');
      expect(stderr).toContain(variable);
      expect(stderr).not.toContain(value);
    },
    30_000,
  );

  it.each(ADMISSION_OUT_OF_BOUND)(
    'an admission knob out of bound fails boot naming the variable and not the value (%s=%s)',
    async (variable, value) => {
      const { code, stderr } = await runFixture({
        PATH: process.env['PATH'],
        TEST_REQUIRED_TOKEN: 'present',
        [variable]: value,
      });
      expect(code).toBe(1);
      expect(stderr).toContain('Invalid configuration');
      expect(stderr).toContain(variable);
      expect(stderr).not.toContain(value);
    },
    30_000,
  );

  it.each(UPSTREAM_CROSS_FIELD)(
    'a cross-field upstream-retention rule fails boot before any port binds: $name',
    async ({ env, expected }) => {
      const { code, stderr } = await runFixture({
        PATH: process.env['PATH'],
        TEST_REQUIRED_TOKEN: 'present',
        ...env,
      });
      expect(code).toBe(1);
      expect(stderr).toContain('Invalid configuration');
      expect(stderr).toContain(expected);
      // Never a supplied value: the variable raised and the one it breaks are both named, and
      // neither number is printed.
      for (const value of Object.values(env)) expect(stderr).not.toContain(value);
      // And the server never got as far as binding a port.
      expect(stderr).not.toContain('polyrouter listening');
    },
    60_000,
  );
});
