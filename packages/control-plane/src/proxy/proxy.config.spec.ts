// E1.4: the proxy config schema (defaults, coercion, validation) and the pure
// bounds derivation — core's first/inter-event bound is always the adapter
// first-byte bound + a strictly positive margin, so the adapter's typed
// `unavailable` timeout wins a pre-headers race (E1.3).
import { ConfigRegistry, ConfigValidationError } from '@polyrouter/shared';
import {
  loadProxyRuntime,
  proxyConfigSchema,
  resolveProxyBounds,
  resolveStreamKeepalive,
  type ProxyRawConfig,
} from './proxy.config';

const raw = (over: Partial<ProxyRawConfig> = {}): ProxyRawConfig => ({
  PROXY_MAX_BODY_BYTES: 10_485_760,
  PROXY_FIRST_EVENT_TIMEOUT_MS: 30_000,
  PROXY_EVENT_TIMEOUT_MARGIN_MS: 500,
  PROXY_IDLE_TIMEOUT_MS: 30_000,
  PROXY_STREAM_HEARTBEAT_MS: 15_000,
  PROXY_STREAM_EARLY_COMMIT_MS: 20_000,
  PROXY_DRAIN_RETRY_AFTER_S: 60,
  PROXY_THROTTLE_RETRY_AFTER_S: 5,
  PROXY_OUTPUT_LIMIT_RAISE: true,
  ...over,
});

describe('proxyConfigSchema', () => {
  it('applies the current defaults when nothing is set', () => {
    expect(proxyConfigSchema.parse({})).toEqual({
      PROXY_MAX_BODY_BYTES: 10_485_760,
      PROXY_FIRST_EVENT_TIMEOUT_MS: 30_000,
      PROXY_EVENT_TIMEOUT_MARGIN_MS: 500,
      PROXY_IDLE_TIMEOUT_MS: 30_000,
      PROXY_STREAM_HEARTBEAT_MS: 15_000,
      PROXY_STREAM_EARLY_COMMIT_MS: 20_000,
      PROXY_DRAIN_RETRY_AFTER_S: 60,
      PROXY_THROTTLE_RETRY_AFTER_S: 5,
      PROXY_OUTPUT_LIMIT_RAISE: true,
    });
  });

  it('coerces string env values to numbers', () => {
    const c = proxyConfigSchema.parse({
      PROXY_MAX_BODY_BYTES: '1048576',
      PROXY_FIRST_EVENT_TIMEOUT_MS: '120000',
      PROXY_EVENT_TIMEOUT_MARGIN_MS: '250',
      PROXY_IDLE_TIMEOUT_MS: '90000',
    });
    expect(c).toEqual({
      PROXY_MAX_BODY_BYTES: 1_048_576,
      PROXY_FIRST_EVENT_TIMEOUT_MS: 120_000,
      PROXY_EVENT_TIMEOUT_MARGIN_MS: 250,
      PROXY_IDLE_TIMEOUT_MS: 90_000,
      PROXY_STREAM_HEARTBEAT_MS: 15_000,
      PROXY_STREAM_EARLY_COMMIT_MS: 20_000,
      PROXY_DRAIN_RETRY_AFTER_S: 60,
      PROXY_THROTTLE_RETRY_AFTER_S: 5,
      PROXY_OUTPUT_LIMIT_RAISE: true,
    });
  });

  it('rejects a non-positive or timer-overflowing idle timeout (E4.3)', () => {
    expect(() => proxyConfigSchema.parse({ PROXY_IDLE_TIMEOUT_MS: '0' })).toThrow();
    expect(() => proxyConfigSchema.parse({ PROXY_IDLE_TIMEOUT_MS: '999999999' })).toThrow(); // > 1h cap
  });

  it('rejects a zero/negative margin (core bound must stay above the adapter bound)', () => {
    expect(() => proxyConfigSchema.parse({ PROXY_EVENT_TIMEOUT_MARGIN_MS: '0' })).toThrow();
    expect(() => proxyConfigSchema.parse({ PROXY_EVENT_TIMEOUT_MARGIN_MS: '-1' })).toThrow();
  });

  it('rejects a non-positive or timer-overflowing first-event timeout', () => {
    expect(() => proxyConfigSchema.parse({ PROXY_FIRST_EVENT_TIMEOUT_MS: '0' })).toThrow();
    expect(() => proxyConfigSchema.parse({ PROXY_FIRST_EVENT_TIMEOUT_MS: '999999999' })).toThrow(); // > 1h cap
  });

  it('rejects a non-positive body limit', () => {
    expect(() => proxyConfigSchema.parse({ PROXY_MAX_BODY_BYTES: '0' })).toThrow();
  });
});

describe('resolveProxyBounds', () => {
  it('keeps the current defaults and derives the +margin core bound', () => {
    const b = resolveProxyBounds(raw());
    expect(b.firstByteTimeoutMs).toBe(30_000);
    expect(b.firstEventTimeoutMs).toBe(30_500);
    expect(b.idleTimeoutMs).toBe(30_000);
    expect(b.maxBodyBytes).toBe(10_485_760);
  });

  it('carries an overridden idle timeout independently of the first-event bound (E4.3)', () => {
    const b = resolveProxyBounds(raw({ PROXY_IDLE_TIMEOUT_MS: 90_000 }));
    expect(b.idleTimeoutMs).toBe(90_000);
    expect(b.firstByteTimeoutMs).toBe(30_000); // unaffected
  });

  it('core first/inter-event bound is always strictly above the adapter first-byte bound', () => {
    const b = resolveProxyBounds(raw({ PROXY_FIRST_EVENT_TIMEOUT_MS: 120_000 }));
    expect(b.firstByteTimeoutMs).toBe(120_000);
    expect(b.firstEventTimeoutMs).toBe(120_500);
    expect(b.firstEventTimeoutMs).toBeGreaterThan(b.firstByteTimeoutMs);
  });
});

// add-stream-keepalive (task 1.2): the two stream knobs — defaulted on, `0` is the
// documented opt-out, and anything at or above the intermediary reap floor fails boot
// naming the knob (it would silently reintroduce the drop it exists to prevent).
describe('stream keepalive knobs (add-stream-keepalive)', () => {
  it('defaults both on, and accepts 0 as the opt-out', () => {
    expect(resolveStreamKeepalive(raw())).toEqual({ heartbeatMs: 15_000, earlyCommitMs: 20_000 });
    const off = proxyConfigSchema.parse({
      PROXY_STREAM_HEARTBEAT_MS: '0',
      PROXY_STREAM_EARLY_COMMIT_MS: '0',
    });
    expect(resolveStreamKeepalive(off)).toEqual({ heartbeatMs: 0, earlyCommitMs: 0 });
  });

  it.each(['PROXY_STREAM_HEARTBEAT_MS', 'PROXY_STREAM_EARLY_COMMIT_MS'] as const)(
    '%s at or above the reap floor fails, naming the knob',
    (knob) => {
      expect(() => resolveStreamKeepalive(raw({ [knob]: 60_000 }))).toThrow(knob);
      expect(() => resolveStreamKeepalive(raw({ [knob]: 90_000 }))).toThrow(knob);
      expect(() => resolveStreamKeepalive(raw({ [knob]: 59_999 }))).not.toThrow();
    },
  );

  it('rejects negative and non-integer values at parse', () => {
    expect(proxyConfigSchema.safeParse({ PROXY_STREAM_HEARTBEAT_MS: '-1' }).success).toBe(false);
    expect(proxyConfigSchema.safeParse({ PROXY_STREAM_EARLY_COMMIT_MS: '1.5' }).success).toBe(
      false,
    );
  });
});

// prepare-bridge-seams (inference-proxy › "The delay is configurable and bounded"): the
// draining refusal's `Retry-After`, 1-60 whole seconds, default 60 (the largest delay the
// common clients honour). Boot fails naming the variable and never echoing the value.
describe('PROXY_DRAIN_RETRY_AFTER_S (prepare-bridge-seams)', () => {
  it('defaults to 60', () => {
    expect(proxyConfigSchema.parse({}).PROXY_DRAIN_RETRY_AFTER_S).toBe(60);
  });

  it.each(['1', '30', '60'])('accepts %s (a whole number of seconds, 1-60)', (value) => {
    expect(proxyConfigSchema.parse({ PROXY_DRAIN_RETRY_AFTER_S: value })).toMatchObject({
      PROXY_DRAIN_RETRY_AFTER_S: Number(value),
    });
  });

  it.each(['0', '61', '2.5', 'abc'])('rejects %s', (value) => {
    expect(proxyConfigSchema.safeParse({ PROXY_DRAIN_RETRY_AFTER_S: value }).success).toBe(false);
    expect(() => proxyConfigSchema.parse({ PROXY_DRAIN_RETRY_AFTER_S: value })).toThrow();
  });

  const registry = (): ConfigRegistry => {
    const r = new ConfigRegistry();
    r.register('proxy', proxyConfigSchema);
    return r;
  };

  it.each(['0', '61', '2.5', 'abc', '9e9'])(
    'boot fails fast on %s, naming the variable and never the value',
    (value) => {
      const load = (): unknown => registry().load({ PROXY_DRAIN_RETRY_AFTER_S: value });
      expect(load).toThrow(ConfigValidationError);
      let message = '';
      try {
        load();
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain('PROXY_DRAIN_RETRY_AFTER_S');
      // A bound in the message ("... 60") is not the value; the supplied text must not appear.
      expect(message).not.toContain(value);
    },
  );
});

describe('PROXY_BREAKER_THRESHOLD (add-breaker-threshold-setting)', () => {
  const load = (value?: string): unknown => {
    const registry = new ConfigRegistry();
    registry.register('proxy', proxyConfigSchema);
    return registry.load(value === undefined ? {} : { PROXY_BREAKER_THRESHOLD: value })[
      'PROXY_BREAKER_THRESHOLD'
    ];
  };

  it('is unset by default', () => {
    expect(load()).toBeUndefined();
  });

  it.each([
    ['1', 1],
    ['4', 4],
    ['100', 100],
  ])('accepts %s', (value, parsed) => {
    expect(load(value)).toBe(parsed);
  });

  it.each(['0', '101', '2.5', 'abc', '-1', ''])('fails boot on "%s", naming it', (value) => {
    expect(() => load(value)).toThrow(ConfigValidationError);
    expect(() => load(value)).toThrow('PROXY_BREAKER_THRESHOLD');
  });
});

// add-retry-after-on-throttle: the default throttle delay, 0-60 whole seconds, default 5;
// 0 is the off switch (the one deviation from the 1-60 sibling knobs).
describe('PROXY_THROTTLE_RETRY_AFTER_S (add-retry-after-on-throttle)', () => {
  it('defaults to 5', () => {
    expect(proxyConfigSchema.parse({}).PROXY_THROTTLE_RETRY_AFTER_S).toBe(5);
  });

  it.each(['0', '1', '60'])('accepts %s', (value) => {
    expect(proxyConfigSchema.parse({ PROXY_THROTTLE_RETRY_AFTER_S: value })).toMatchObject({
      PROXY_THROTTLE_RETRY_AFTER_S: Number(value),
    });
  });

  it.each(['61', '-1', '2.5', 'abc'])(
    'boot fails fast on %s, naming the variable and never the value',
    (value) => {
      const registry = new ConfigRegistry();
      registry.register('proxy', proxyConfigSchema);
      let message = '';
      try {
        registry.load({ PROXY_THROTTLE_RETRY_AFTER_S: value });
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigValidationError);
        message = (err as Error).message;
      }
      expect(message).toContain('PROXY_THROTTLE_RETRY_AFTER_S');
      expect(message).not.toContain(value);
    },
  );
});

describe('loadProxyRuntime carries PROXY_THROTTLE_RETRY_AFTER_S', () => {
  const saved = process.env;
  afterEach(() => {
    process.env = saved;
  });

  it.each([
    ['0', 0],
    ['17', 17],
  ])('reads %s', (value, expected) => {
    process.env = {
      ...saved,
      DATABASE_URL: 'postgres://localhost:5432/unused',
      REDIS_URL: 'redis://localhost:6379',
      BETTER_AUTH_SECRET: 'a1'.repeat(32),
      API_KEY_HMAC_SECRET: 'b2'.repeat(32),
      PROXY_THROTTLE_RETRY_AFTER_S: value,
    };
    expect(loadProxyRuntime().throttleRetryAfterS).toBe(expected);
  });
});

describe('PROXY_OUTPUT_LIMIT_RAISE (raise-output-limit-for-high-effort)', () => {
  it.each([
    [undefined, true],
    ['true', true],
    ['', true],
    ['0', true],
    ['false', false],
  ])('%s loads as %s (only `false` disables it)', (value, expected) => {
    const parsed = proxyConfigSchema.parse(
      value === undefined ? {} : { PROXY_OUTPUT_LIMIT_RAISE: value },
    );
    expect(parsed.PROXY_OUTPUT_LIMIT_RAISE).toBe(expected);
  });
});
