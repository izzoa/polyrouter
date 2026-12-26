import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional, type OnApplicationShutdown } from '@nestjs/common';
import { REDIS_CLIENT } from '@polyrouter/shared/server';
import type { Redis } from 'ioredis';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { AGENT_LIMITS_CONFIG, type AgentLimitsConfig } from './agent-limits.config';
import { ADMIT_LUA, RATE_WINDOW_MS, RENEW_LUA } from './agent-limits.lua';
import type { Admission, AgentLimits } from './agent-limits.types';

const WARN_WINDOW_MS = 30_000;

/** Both keys of one agent, under one hash tag so the script is single-slot on a cluster. */
export const agentLimitKeys = (agentId: string): { rate: string; conc: string } => ({
  rate: `{agent:${agentId}}:rate`,
  conc: `{agent:${agentId}}:conc`,
});

/**
 * Per-agent admission limits (add-agent-rate-and-concurrency-caps). Counters and leases live in
 * Redis, shared by every instance (invariant 10), on a DEDICATED fail-fast connection
 * (`enableOfflineQueue:false` + a command timeout). Every fault ADMITS the request: the limiter
 * must never be the reason inference stops.
 */
@Injectable()
export class AgentLimiter implements OnApplicationShutdown {
  private readonly logger = new Logger(AgentLimiter.name);
  private readonly conn: Redis;
  private lastWarnAt = 0;

  constructor(
    @Inject(REDIS_CLIENT) redis: Redis,
    @Inject(AGENT_LIMITS_CONFIG) private readonly cfg: AgentLimitsConfig,
    @Optional() private readonly metrics?: ProxyMetrics,
  ) {
    this.conn = redis.duplicate({
      enableOfflineQueue: false,
      commandTimeout: cfg.redisTimeoutMs,
      maxRetriesPerRequest: 1,
    });
    this.conn.on('error', (err) => this.warn('connection', err));
    if (this.conn.status === 'wait') {
      void this.conn.connect().catch((err: unknown) => this.warn('connection', err));
    }
  }

  /** One atomic check of both limits. Never throws. */
  async acquire(agentId: string, limits: AgentLimits): Promise<Admission> {
    const keys = agentLimitKeys(agentId);
    const leaseId = randomUUID();
    let verdict: [number, number];
    try {
      verdict = (await this.conn.eval(
        ADMIT_LUA,
        2,
        keys.rate,
        keys.conc,
        String(limits.maxRequestsPerMinute ?? 0),
        String(limits.maxConcurrent ?? 0),
        leaseId,
        String(this.cfg.leaseMs),
        String(RATE_WINDOW_MS),
      )) as [number, number];
    } catch (err) {
      this.metrics?.recordAgentLimitFault();
      this.warn('admission', err);
      return { outcome: 'faulted' };
    }
    const [code, pttlMs] = verdict;
    if (code !== 0) {
      const kind = code === 1 ? 'rate' : 'concurrency';
      this.metrics?.recordAgentLimitRefusal(kind);
      const retryAfterS =
        kind === 'rate' ? Math.ceil(pttlMs / 1000) : this.cfg.concurrencyRetryAfterS;
      return { outcome: 'refused', kind, retryAfterS };
    }
    if (limits.maxConcurrent === null) return { outcome: 'admitted', release: () => undefined };
    return { outcome: 'admitted', release: this.hold(keys.conc, leaseId) };
  }

  /** Renews the lease at a third of its life until released. Both are best-effort and never
   * awaited: a fault is repaired by the lease's own expiry. */
  private hold(concKey: string, leaseId: string): () => void {
    const ignore = (): void => undefined;
    const timer = setInterval(
      () => {
        this.conn.eval(RENEW_LUA, 1, concKey, leaseId, String(this.cfg.leaseMs)).catch(ignore);
      },
      Math.floor(this.cfg.leaseMs / 3),
    );
    timer.unref();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      this.conn.zrem(concKey, leaseId).catch(ignore);
    };
  }

  /** Throttled, and names no agent, key or value (invariant 8). */
  private warn(step: 'connection' | 'admission', err: unknown): void {
    const now = Date.now();
    if (now - this.lastWarnAt < WARN_WINDOW_MS) return;
    this.lastWarnAt = now;
    this.logger.warn(
      `agent limit ${step} fault, admitting requests: ${err instanceof Error ? err.name : 'unknown'}`,
    );
  }

  /** `quit` flushes the releases a drain has just sent. */
  async onApplicationShutdown(): Promise<void> {
    try {
      await this.conn.quit();
    } catch {
      this.conn.disconnect();
    }
  }
}
