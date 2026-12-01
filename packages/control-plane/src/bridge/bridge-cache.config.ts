import { loadConfig, registerConfig, z } from '@polyrouter/shared';

/** How long the advisory cache counters of one bucket live, in seconds: seven days
 * (add-bridge-cache-policy D12). A constant, not a knob: the stats read sums whole days of
 * it, so the retention is part of what the numbers mean. */
export const BRIDGE_CACHE_STATS_TTL_S = 604_800;

/** The ceiling of a 32-bit signed integer, the same typo guard the bridge's own knobs use. */
const MAX_INT = 2 ** 31 - 1;

/** At most this many configured `anthropic-beta` values. */
const MAX_BETA_VALUES = 8;
/** One `anthropic-beta` value: the characters the provider's beta names use, and nothing that
 * could end a header or join two. */
const BETA_VALUE = /^[A-Za-z0-9._-]{1,64}$/;

/** The values of a configured beta list, as written: split on commas, never trimmed. */
const betaValuesOf = (raw: string): string[] => (raw === '' ? [] : raw.split(','));

/**
 * The bridge's cache-policy knobs (add-bridge-cache-policy D16), in a schema of their own
 * beside `bridge.config.ts`, which they do not edit. Exported so the parse/default/bound
 * contract is unit-testable without the global registry. Every knob is boot-validated with an
 * error naming the variable and never its value (the registry's contract).
 */
export const bridgeCacheConfigSchema = z.object({
  // The break-even alert's switch (D13). Off stops the alert only: the counters, the stats
  // read and the metric series keep running.
  BRIDGE_CACHE_ALERT_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // How many turns a bucket needs in a day before its hit share is judged.
  BRIDGE_CACHE_ALERT_MIN_TURNS: z.coerce.number().int().min(1).max(MAX_INT).default(20),
  // The `anthropic-beta` values a bridged 1-hour Anthropic create carries (D8). Empty by
  // default: no header is sent. No trimming, and an empty element (a trailing comma) is
  // invalid: one simple rule.
  BRIDGE_ANTHROPIC_BETA: z
    .string()
    .default('')
    .refine(
      (raw) => {
        const values = betaValuesOf(raw);
        return values.length <= MAX_BETA_VALUES && values.every((v) => BETA_VALUE.test(v));
      },
      {
        message:
          'must be at most 8 comma-separated values, each 1 to 64 characters of A-Z, a-z, 0-9, dot, underscore or hyphen, with no spaces',
      },
    ),
  // Whether a bridged OpenAI item carries a pseudonymous per-tenant `prompt_cache_key` (D9).
  // Off until an operator has seen their upstream accept it.
  BRIDGE_OPENAI_CACHE_KEY: z.enum(['on', 'off']).default('off'),
});

registerConfig('bridge-cache', bridgeCacheConfigSchema);

export const BRIDGE_CACHE_RUNTIME = 'polyrouter:bridge-cache-runtime';

/** The raw, validated environment shape (one field per variable). */
export type BridgeCacheRawConfig = z.infer<typeof bridgeCacheConfigSchema>;

/** The resolved cache-policy settings. */
export interface BridgeCacheRuntime {
  /** Whether the break-even alert is emitted (`BRIDGE_CACHE_ALERT_ENABLED`). */
  readonly alertEnabled: boolean;
  /** The turns a bucket needs before it is judged (`BRIDGE_CACHE_ALERT_MIN_TURNS`). */
  readonly alertMinTurns: number;
  /** The configured `anthropic-beta` values, in order (`BRIDGE_ANTHROPIC_BETA`). */
  readonly anthropicBeta: readonly string[];
  /** Whether the OpenAI cache key is sent (`BRIDGE_OPENAI_CACHE_KEY`). */
  readonly openAiCacheKey: boolean;
}

/** Pure mapping from the validated environment to the runtime, so it is unit-testable
 * without the global registry. */
export function resolveBridgeCacheRuntime(raw: BridgeCacheRawConfig): BridgeCacheRuntime {
  return {
    alertEnabled: raw.BRIDGE_CACHE_ALERT_ENABLED,
    alertMinTurns: raw.BRIDGE_CACHE_ALERT_MIN_TURNS,
    anthropicBeta: betaValuesOf(raw.BRIDGE_ANTHROPIC_BETA),
    openAiCacheKey: raw.BRIDGE_OPENAI_CACHE_KEY === 'on',
  };
}

export function loadBridgeCacheRuntime(): BridgeCacheRuntime {
  return resolveBridgeCacheRuntime(loadConfig<BridgeCacheRawConfig>());
}
