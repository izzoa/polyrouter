import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const fixture = join(__dirname, '..', 'dist', 'testing', 'boot-failfast.fixture.js');

interface SpawnResult {
  code: number | null;
  stderr: string;
}

function runFixture(env: NodeJS.ProcessEnv): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fixture], { env });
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
});
