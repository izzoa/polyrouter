import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { REDIS_CLIENT, type Principal } from '@polyrouter/shared/server';
import { Redis } from 'ioredis';
import type { TurnEndReason } from '../bridge/walk-rule';
import { AGENT_HEALTH_READER, type AgentLabelReader } from '../database/agent-health.reader';
import { withDeadline } from '../notifications/notify.queue';
import { NotificationService } from '../notifications/notification.service';
import { PRODUCERS_CONFIG, type ProducersConfig } from './producers.config';

/** Atomic spike counter: INCR + set the window TTL only on the first increment
 * (one round-trip, so increment+expiry can't split). Returns the new count. */
const SPIKE_LUA = `local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end; return n`;

/** How long the failure alert waits for the agent's name before naming it generically. */
const LABEL_TIMEOUT_MS = 1_000;

function ownerOf(principal: Principal): string {
  return principal.kind === 'user' ? principal.userId : principal.orgId;
}

/** Integer micro-dollars → a display USD string (operator-facing, non-secret). */
function fmtMicros(micros: number): string {
  return `$${((Number.isFinite(micros) ? micros : 0) / 1_000_000).toFixed(2)}`;
}

/** A budget event's owner/scope + display figures (spend/threshold in µ$). */
export interface BudgetEventArgs {
  readonly ownerUserId: string;
  readonly agentId?: string;
  readonly budgetId: string;
  readonly periodId: string;
  readonly name: string;
  readonly spent: number;
  readonly threshold: number;
  /** Whether the period's metered spend includes any native_family-priced
   * component (add-native-price-fallback) — display provenance only. 'unknown'
   * when the best-effort lookup failed/timed out: rendered as provenance
   * unavailable, never as confirmed-exact. */
  readonly spendEstimated: boolean | 'unknown';
  /** What this budget meters. A budget still on the deprecated `notional` also counts
   * subscription usage recorded at API rates before subscriptions stopped being priced, so
   * the renderer adds that sentence on this field ALONE (no subscription component rides
   * the payload) and must not present the figure as all money spent
   * (stop-pricing-subscriptions D8). */
  readonly meteringBasis: string;
  readonly channelIds: string[];
}

/**
 * The #15b event producers that call #15a's non-blocking `emit`. Every method is
 * fire-and-forget and self-contained (own try/catch) so a producer or Redis
 * fault never surfaces to the proxy request path (invariant 11).
 */
@Injectable()
export class NotificationProducers {
  private readonly logger = new Logger('NotificationProducers');
  private readonly threshold: number;
  private readonly windowMs: number;
  private readonly agentThreshold: number | null;
  private readonly agentWindowMs: number;

  constructor(
    private readonly notifications: NotificationService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(PRODUCERS_CONFIG) cfg: ProducersConfig,
    @Optional() @Inject(AGENT_HEALTH_READER) private readonly agentLabels?: AgentLabelReader,
  ) {
    this.threshold = Math.max(1, Math.floor(cfg.failureThreshold));
    this.windowMs = Math.max(1000, Math.floor(cfg.failureWindowMs));
    this.agentThreshold = cfg.agentFailureThreshold;
    this.agentWindowMs = Math.max(1000, Math.floor(cfg.agentFailureWindowMs));
  }

  /** A provider's shared breaker just opened → alert its owner. Deduped per
   * `(owner, provider)` within `provider_down`'s window (no `lifecycleId`). */
  providerDown(providerId: string, providerName: string, ownerUserId: string): void {
    void this.notifications.emit({
      type: 'provider_down',
      scope: { ownerUserId, providerId },
      fields: { providerName },
    });
  }

  /** A scheduled reconcile found an `alert` budget at/over threshold → emit
   * `budget_alert` (deduped once per period by the scheduler's Redis marker;
   * `lifecycleId=periodId` keeps a new period un-suppressed). Fire-and-forget. */
  budgetAlert(a: BudgetEventArgs): void {
    this.emitBudget('budget_alert', a);
  }

  /** A `block` budget engaged (first block of the period) → emit `budget_block`.
   * Fire-and-forget; the caller dedups per period. */
  budgetBlock(a: BudgetEventArgs): void {
    this.emitBudget('budget_block', a);
  }

  private emitBudget(type: 'budget_alert' | 'budget_block', a: BudgetEventArgs): void {
    try {
      void this.notifications.emit({
        type,
        scope: {
          ownerUserId: a.ownerUserId,
          ...(a.agentId !== undefined ? { agentId: a.agentId } : {}),
          limitId: a.budgetId,
          lifecycleId: a.periodId,
        },
        fields: {
          limitName: a.name,
          spent: fmtMicros(a.spent),
          threshold: fmtMicros(a.threshold),
          ...(a.spendEstimated === true
            ? { spendEstimated: 'true' }
            : a.spendEstimated === 'unknown'
              ? { spendEstimated: 'unknown' }
              : {}),
          // Only carried when it changes the meaning of the figure: a `cash` budget
          // meters money spent, which is what a reader already assumes. The renderer
          // decides its `notional` sentence from this field and nothing else.
          ...(a.meteringBasis === 'notional' ? { meteringBasis: 'notional' } : {}),
        },
        ...(a.channelIds.length > 0 ? { channelIds: a.channelIds } : {}),
      });
    } catch (err) {
      this.logger.warn(`budget emit skipped: ${String((err as Error).message)}`);
    }
  }

  /**
   * A batch job has been stuck in a state that needs an operator (add-batch-
   * inference D26/task 4.10): `submission_unknown` past its reconciliation window,
   * or an upstream status polyrouter cannot map. Deduped per `(jobId, kind)` — a
   * job that recovers and stalls again is a new lifecycle. Fire-and-forget: the
   * poller sweep is never delayed by a slow or failing channel (invariant 11).
   */
  batchStalled(a: {
    readonly ownerUserId: string;
    readonly agentId?: string;
    readonly jobId: string;
    readonly kind: string;
    readonly status: string;
    readonly stalledMinutes: number;
    readonly modelId: string;
  }): void {
    try {
      void this.notifications.emit({
        type: 'batch_stalled',
        scope: {
          ownerUserId: a.ownerUserId,
          ...(a.agentId !== undefined ? { agentId: a.agentId } : {}),
          // Metadata only: an opaque job id and a taxonomy token, never an item.
          limitId: a.jobId,
          lifecycleId: `${a.jobId}|${a.kind}`,
        },
        fields: {
          jobId: a.jobId,
          reason: a.kind,
          status: a.status,
          stalledMinutes: a.stalledMinutes,
          model: a.modelId,
        },
      });
    } catch (err) {
      this.logger.warn(`batch_stalled emit skipped: ${String((err as Error).message)}`);
    }
  }

  /**
   * A batch-bridged turn ended without a result, and not by its owner's cancel
   * (add-bridge-fallback D12). Deduped per owner, agent and tier within the type's one-hour window,
   * so an unattended agent re-issuing a failing request cannot flood the channels. Fire-and-forget:
   * settlement, the poller, a hop and budget enforcement never wait on a channel (invariant 11).
   */
  bridgeFailed(a: {
    readonly ownerUserId: string;
    readonly agentId: string | null;
    /** The tier's key. */
    readonly tier: string;
    /** How many attempts the turn made. */
    readonly attempts: number;
    /** How many entries the tier reserves; 0 once it cannot be read. */
    readonly entries: number;
    readonly reason: TurnEndReason;
    /** The last attempt's recorded kind, from the fixed vocabulary. */
    readonly lastKind: string;
    /** The turn's first job's id, opaque. */
    readonly turnId: string;
  }): void {
    try {
      void this.notifications.emit({
        type: 'bridge_failed',
        scope: {
          ownerUserId: a.ownerUserId,
          ...(a.agentId !== null ? { agentId: a.agentId } : {}),
          lifecycleId: a.tier,
        },
        fields: {
          tier: a.tier,
          attempts: a.attempts,
          entries: a.entries,
          reason: a.reason,
          lastKind: a.lastKind,
          turnId: a.turnId,
        },
      });
    } catch (err) {
      this.logger.warn(`bridge_failed emit skipped: ${String((err as Error).message)}`);
    }
  }

  /**
   * A bridged agent's cache-read share today is below break-even (add-bridge-cache-policy D13).
   * The meter calls it once per bucket and day; the dedup lifecycle names that bucket, so it also
   * holds across a Redis flush within the window. Metadata only: names, whole percents and a
   * count. Fire-and-forget, so settlement never waits on a channel (invariant 11).
   */
  bridgeCacheBelowBreakeven(a: {
    readonly ownerUserId: string;
    readonly agentId: string;
    /** The tier's key. */
    readonly tier: string;
    /** The entry: the bucket's model row, in the dedup scope only. */
    readonly modelId: string;
    /** The entry's model name. */
    readonly model: string;
    /** What the items carried: `5m`, `1h` or `none`. */
    readonly ttl: string;
    /** The bucket's UTC day, `yyyymmdd`, in the dedup scope only. */
    readonly day: string;
    readonly readPercent: number;
    /** `never` when no cache-read share reaches break-even. */
    readonly breakEvenPercent: number | 'never';
    /** The turns the share is read from. */
    readonly turns: number;
    /** The share of the day's turns in each idle-gap bucket. */
    readonly gapLe5mPercent: number;
    readonly gapLe1hPercent: number;
    readonly gapGt1hPercent: number;
  }): void {
    try {
      void this.notifications.emit({
        type: 'bridge_cache_below_breakeven',
        scope: {
          ownerUserId: a.ownerUserId,
          agentId: a.agentId,
          lifecycleId: `${a.tier}|${a.modelId}|${a.ttl}|${a.day}`,
        },
        fields: {
          tier: a.tier,
          model: a.model,
          ttl: a.ttl,
          readPercent: a.readPercent,
          breakEvenPercent: a.breakEvenPercent,
          turns: a.turns,
          gapLe5mPercent: a.gapLe5mPercent,
          gapLe1hPercent: a.gapLe1hPercent,
          gapGt1hPercent: a.gapGt1hPercent,
        },
      });
    } catch (err) {
      this.logger.warn(
        `bridge_cache_below_breakeven emit skipped: ${String((err as Error).message)}`,
      );
    }
  }

  /** A request was recorded as an error → bump the owner's windowed Redis
   * counter; emit a spike alert exactly when it reaches the threshold. */
  async onRequestFailed(principal: Principal, agentId?: string | null): Promise<void> {
    try {
      const owner = ownerOf(principal);
      const bucket = Math.floor(Date.now() / this.windowMs);
      const key = `spike:${owner}:${bucket}`;
      const n = Number(await this.redis.eval(SPIKE_LUA, 1, key, this.windowMs));
      if (n === this.threshold) {
        void this.notifications.emit({
          type: 'request_failures_spike',
          scope: { ownerUserId: owner, lifecycleId: String(bucket) },
          fields: { count: n },
        });
      }
    } catch (err) {
      // A Redis fault just skips the check; never surfaces to the caller.
      this.logger.warn(`spike check skipped: ${String((err as Error).message)}`);
    }
    if (this.agentThreshold !== null && typeof agentId === 'string') {
      await this.countAgentFailure(ownerOf(principal), agentId, this.agentThreshold);
    }
  }

  /** The same signal, counted for one agent (add-agent-health-alerts D6). */
  private async countAgentFailure(
    owner: string,
    agentId: string,
    threshold: number,
  ): Promise<void> {
    try {
      const bucket = Math.floor(Date.now() / this.agentWindowMs);
      const key = `spike:agent:${owner}:${agentId}:${bucket}`;
      const n = Number(await this.redis.eval(SPIKE_LUA, 1, key, this.agentWindowMs));
      if (n !== threshold) return;
      void this.notifications.emit({
        type: 'agent_failures_spike',
        scope: { ownerUserId: owner, agentId, lifecycleId: String(bucket) },
        fields: { agentName: await this.agentName(owner, agentId), count: n },
      });
    } catch (err) {
      this.logger.warn(`agent spike check skipped: ${String((err as Error).message)}`);
    }
  }

  private async agentName(owner: string, agentId: string): Promise<string> {
    try {
      const name = this.agentLabels
        ? await withDeadline(
            this.agentLabels.labelOf(owner, agentId),
            LABEL_TIMEOUT_MS,
            'label_timeout',
          )
        : null;
      return name ?? 'an agent';
    } catch {
      return 'an agent';
    }
  }
}
