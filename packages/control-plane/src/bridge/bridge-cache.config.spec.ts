// add-bridge-cache-policy task 7.1: the four cache-policy knobs are boot-validated, a failure
// names the variable and never its value, and they live beside the bridge's own schema.
import { ConfigRegistry, ConfigValidationError } from '@polyrouter/shared';
import {
  BRIDGE_CACHE_STATS_TTL_S,
  bridgeCacheConfigSchema,
  resolveBridgeCacheRuntime,
  type BridgeCacheRawConfig,
} from './bridge-cache.config';
import { bridgeConfigSchema } from './bridge.config';

const load = (env: Record<string, string>): BridgeCacheRawConfig => {
  const registry = new ConfigRegistry();
  registry.register('bridge-cache', bridgeCacheConfigSchema);
  return registry.load(env) as BridgeCacheRawConfig;
};

/** The registry's error for an env, or null when it loads. */
const errorOf = (env: Record<string, string>): ConfigValidationError | null => {
  try {
    load(env);
    return null;
  } catch (e) {
    if (e instanceof ConfigValidationError) return e;
    throw e;
  }
};

const KNOBS = [
  'BRIDGE_CACHE_ALERT_ENABLED',
  'BRIDGE_CACHE_ALERT_MIN_TURNS',
  'BRIDGE_ANTHROPIC_BETA',
  'BRIDGE_OPENAI_CACHE_KEY',
] as const;

describe('bridgeCacheConfigSchema', () => {
  it('defaults to the alert on at 20 turns, no beta value and the cache key off', () => {
    expect(resolveBridgeCacheRuntime(load({}))).toEqual({
      alertEnabled: true,
      alertMinTurns: 20,
      anthropicBeta: [],
      openAiCacheKey: false,
    });
    // An empty beta list is the default written out: no header.
    expect(resolveBridgeCacheRuntime(load({ BRIDGE_ANTHROPIC_BETA: '' })).anthropicBeta).toEqual(
      [],
    );
    expect(Object.keys(bridgeCacheConfigSchema.shape)).toEqual([...KNOBS]);
  });

  it('reads each knob, a two-value beta list in order', () => {
    const long = 'x'.repeat(64);
    expect(
      resolveBridgeCacheRuntime(
        load({
          BRIDGE_CACHE_ALERT_ENABLED: 'false',
          BRIDGE_CACHE_ALERT_MIN_TURNS: '1',
          BRIDGE_ANTHROPIC_BETA: `extended-cache-ttl-2025-04-11,${long}`,
          BRIDGE_OPENAI_CACHE_KEY: 'on',
        }),
      ),
    ).toEqual({
      alertEnabled: false,
      alertMinTurns: 1,
      anthropicBeta: ['extended-cache-ttl-2025-04-11', long],
      openAiCacheKey: true,
    });
    const eight = ['a', 'B', '3', 'd.e', 'f_g', 'h-i', 'j', 'k'];
    expect(
      resolveBridgeCacheRuntime(load({ BRIDGE_ANTHROPIC_BETA: eight.join(',') })).anthropicBeta,
    ).toEqual(eight);
    expect(load({ BRIDGE_CACHE_ALERT_MIN_TURNS: '2147483647' })).toMatchObject({
      BRIDGE_CACHE_ALERT_MIN_TURNS: 2_147_483_647,
    });
    expect(load({ BRIDGE_CACHE_ALERT_ENABLED: 'true' }).BRIDGE_CACHE_ALERT_ENABLED).toBe(true);
    expect(load({ BRIDGE_OPENAI_CACHE_KEY: 'off' }).BRIDGE_OPENAI_CACHE_KEY).toBe('off');
  });

  it.each<[string, string]>([
    ['BRIDGE_CACHE_ALERT_MIN_TURNS', '0'],
    ['BRIDGE_CACHE_ALERT_MIN_TURNS', 'abc'],
    ['BRIDGE_CACHE_ALERT_MIN_TURNS', '-1'],
    ['BRIDGE_CACHE_ALERT_MIN_TURNS', '1.5'],
    ['BRIDGE_CACHE_ALERT_MIN_TURNS', '2147483648'],
    ['BRIDGE_OPENAI_CACHE_KEY', 'maybe'],
    ['BRIDGE_CACHE_ALERT_ENABLED', 'yes'],
    ['BRIDGE_CACHE_ALERT_ENABLED', '1'],
    ['BRIDGE_ANTHROPIC_BETA', 'v1,v2,v3,v4,v5,v6,v7,v8,v9'],
    ['BRIDGE_ANTHROPIC_BETA', 'y'.repeat(65)],
    ['BRIDGE_ANTHROPIC_BETA', 'two words'],
    ['BRIDGE_ANTHROPIC_BETA', 'one;two'],
    ['BRIDGE_ANTHROPIC_BETA', 'a,,b'],
    ['BRIDGE_ANTHROPIC_BETA', 'trailing-comma,'],
    ['BRIDGE_ANTHROPIC_BETA', 'padded, value'],
    ['BRIDGE_ANTHROPIC_BETA', 'line\r\nbreak'],
  ])('refuses %s=%j, naming the variable and never the value', (variable, value) => {
    const error = errorOf({ [variable]: value });
    expect(error?.problems.map((p) => p.variable)).toEqual([variable]);
    expect(error?.message).toContain(variable);
    expect(error?.message).not.toContain(value);
  });

  it("lives beside the bridge's own schema, which holds none of the four", () => {
    const bridgeKeys = Object.keys(bridgeConfigSchema.shape);
    for (const knob of KNOBS) expect(bridgeKeys).not.toContain(knob);
  });

  it('keeps the counters seven days', () => {
    expect(BRIDGE_CACHE_STATS_TTL_S).toBe(7 * 24 * 3_600);
  });
});
