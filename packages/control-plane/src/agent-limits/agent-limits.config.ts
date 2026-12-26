import { loadConfig, registerConfig, z } from '@polyrouter/shared';

/**
 * Agent admission-limit config (add-agent-rate-and-concurrency-caps). Boot-validated with an
 * error naming the variable and never its value (the registry's contract). Neither knob changes
 * anything for an agent with no limit set. There is deliberately no fail-closed switch.
 */
export const agentLimitsConfigSchema = z.object({
  // The bound on every limiter command; past it the request is admitted.
  AGENT_LIMITS_REDIS_TIMEOUT_MS: z.coerce.number().int().min(1).max(5_000).default(50),
  // A concurrency lease's life. Renewed every third of it while the request is open, so it is
  // also the longest a crashed instance keeps a slot.
  AGENT_LIMITS_LEASE_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
});

export type AgentLimitsRawConfig = z.infer<typeof agentLimitsConfigSchema>;

registerConfig('agent-limits', agentLimitsConfigSchema);

export const AGENT_LIMITS_CONFIG = 'polyrouter:agent-limits-config';

export interface AgentLimitsConfig {
  readonly redisTimeoutMs: number;
  readonly leaseMs: number;
  /** `Retry-After` of a concurrency refusal. */
  readonly concurrencyRetryAfterS: number;
}

/** `throttleRetryAfterS` is `PROXY_THROTTLE_RETRY_AFTER_S`. Its "0 turns the header off" rule
 * keeps older answers unchanged; this answer is new, so it always states at least a second. */
export function resolveAgentLimitsConfig(throttleRetryAfterS: number): AgentLimitsConfig {
  const raw = loadConfig<AgentLimitsRawConfig>();
  return {
    redisTimeoutMs: raw.AGENT_LIMITS_REDIS_TIMEOUT_MS,
    leaseMs: raw.AGENT_LIMITS_LEASE_MS,
    concurrencyRetryAfterS: Math.max(1, throttleRetryAfterS),
  };
}
