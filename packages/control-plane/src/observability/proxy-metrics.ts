import { Injectable, Logger } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { AdmissionDimension, BreakerState } from '@polyrouter/data-plane';
import type { HopTrigger, TurnOutcome } from '../bridge/walk-rule';

/** Upstream call outcome (#21). `canceled` = the CLIENT went away (never a
 * provider fault — kept out of error rates); a first-byte timeout or an
 * upstream error event is `error`. */
export type UpstreamOutcome = 'success' | 'error' | 'canceled';

const BREAKER_STATE_VALUE: Record<BreakerState, number> = {
  closed: 0,
  half_open: 1,
  open: 2,
};

/**
 * LLM-scale latency buckets (E15.1). prom-client's default histogram buckets top
 * out at a 10s finite bucket, but streamed completions routinely run 10s–minutes,
 * so with the defaults every real observation lands only in `+Inf` and
 * `histogram_quantile` reports ~10s for all traffic (per-provider comparison above
 * 10s is impossible). These explicit buckets span sub-second to 10 minutes.
 */
const LLM_DURATION_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600];

/**
 * Batch-scale turnaround buckets (add-batch-bridge, design D19): one minute to forty-eight
 * hours, in seconds. A bridged job's turnaround is minutes to a day; the LLM-scale buckets above
 * top out at ten minutes and would put almost every observation in `+Inf`.
 */
const BATCH_TURNAROUND_BUCKETS = [
  60, 300, 900, 1_800, 3_600, 7_200, 14_400, 28_800, 43_200, 86_400, 172_800,
];

/**
 * Hop-wait buckets (add-bridge-fallback, design D15): one second to forty-eight hours, in seconds.
 * An attached waiter hops within one re-read of the row; an unattended turn waits hours for its
 * client to come back.
 */
const HOP_WAIT_BUCKETS = [
  1, 2, 5, 10, 30, 60, 120, 300, 900, 1_800, 3_600, 7_200, 14_400, 28_800, 43_200, 86_400, 172_800,
];

/** What one bridge event is (add-batch-bridge, design D19): the ONLY label of
 * `polyrouter_bridge_requests_total`, a small closed set so no id, key or digest can ride it. */
export type BridgeOutcome =
  | 'submitted'
  | 'attached'
  | 'delivered'
  | 'redelivered'
  | 'pending'
  | 'released'
  | 'aborted'
  | 'refused'
  | 'capacity';

/** The five batch-seam methods whose rate-limit answers are counted: the ONLY `op` values of
 * `polyrouter_batch_provider_refusals_total` (add-batch-admission-limits, design D15). They are
 * the seam's own method names, which are also the `upstream.batch` span's `polyrouter.batch.op`
 * values, so an operator learns one vocabulary. A cleanup `deleteInput` is a span too, but never
 * one of these: it has no value here. */
export const BATCH_SEAM_OPS = ['submit', 'status', 'results', 'cancel', 'list'] as const;
export type BatchSeamOp = (typeof BATCH_SEAM_OPS)[number];

/** How one terminal job's input-file cleanup ended: the ONLY `outcome` values of
 * `polyrouter_batch_upstream_cleanup_total`. `skipped` is a job with nothing provably its own to
 * delete (no upstream id, an unverified echo, a seam with no delete, a removed provider). */
export const BATCH_CLEANUP_OUTCOMES = ['deleted', 'already_gone', 'failed', 'skipped'] as const;
export type BatchCleanupOutcome = (typeof BATCH_CLEANUP_OUTCOMES)[number];

/** How one batch admission ended: the ONLY `outcome` values of
 * `polyrouter_batch_admission_total` (add-batch-admission-limits, design D15). `unavailable` is
 * the fail-open case: the counter could not answer, so the request was admitted without it. */
export const BATCH_ADMISSION_OUTCOMES = ['admitted', 'refused', 'unavailable'] as const;
export type BatchAdmissionOutcome = (typeof BATCH_ADMISSION_OUTCOMES)[number];

/** What the bridge cache policy did with one bridged submission (add-bridge-cache-policy D15):
 * the ONLY label of `polyrouter_bridge_cache_policy_total`. One per submission on a `1h` tier
 * that reaches the policy step, plus `refused_layout` for a layout refusal on any tier.
 * `kept_by_request` (add-batch-admission-limits D17, H-F1) is a request that kept its own
 * lifetimes because it carried `x-polyrouter-cache-ttl: keep`; the header's value is on no label. */
export const BRIDGE_CACHE_POLICY_OUTCOMES = [
  'applied',
  'unchanged',
  'no_markers',
  'degraded_no_rate',
  'below_minimum',
  'refused_layout',
  'policy_invalid_fallback',
  'not_offered',
  'kept_by_request',
] as const;
export type BridgeCachePolicyOutcome = (typeof BRIDGE_CACHE_POLICY_OUTCOMES)[number];

/** The input-token kinds of a landed bridged item (add-bridge-cache-policy D15): the ONLY
 * label of `polyrouter_bridge_cache_tokens_total`. */
export const BRIDGE_CACHE_TOKEN_KINDS = ['read', 'write_5m', 'write_1h', 'fresh'] as const;
export type BridgeCacheTokenKind = (typeof BRIDGE_CACHE_TOKEN_KINDS)[number];

/** What the reasoning-effort mapping did with one upstream attempt's effort
 * (add-reasoning-effort-mapping): the ONLY label of `polyrouter_reasoning_effort_total`, a closed
 * set so no model, provider, agent or effort value can ride it. */
export const REASONING_EFFORT_OUTCOMES = [
  'passed',
  'mapped',
  'clamped',
  'dropped_unknown',
  'dropped_unmappable',
] as const;
export type ReasoningEffortOutcome = (typeof REASONING_EFFORT_OUTCOMES)[number];

/** The ONLY label of `polyrouter_output_cap_raise_total` (raise-output-limit-for-high-effort). */
export const OUTPUT_CAP_RAISE_OUTCOMES = ['raised', 'refused_retried'] as const;
export type OutputCapRaiseOutcome = (typeof OUTPUT_CAP_RAISE_OUTCOMES)[number];

/** What the sticky hold did for one request or pin write (add-sticky-auto-routing): the ONLY
 * label of `polyrouter_sticky_routing_total`, a closed set, so no tenant, agent, tier, model or
 * digest can ride it. */
export const STICKY_ROUTING_OUTCOMES = [
  'hit',
  'miss',
  'first_turn',
  'no_key',
  'vision_bypass',
  'unresolvable',
  'fault',
  'pinned',
  'pin_fault',
] as const;
export type StickyRoutingOutcome = (typeof STICKY_ROUTING_OUTCOMES)[number];

/**
 * The proxy's Prometheus registry (#21, spec §3.2.6). One registry PER Nest app
 * (never prom-client's global default — Jest builds many apps per process, and a
 * shared registry would collide on re-registration). Every emit method is
 * exception-safe: observability must never throw into a request (invariant-1
 * discipline). Label values are bounded by instance config (provider display
 * names, external model ids, small enums) — never tenant/agent/request ids or
 * message content (invariant 8).
 */
@Injectable()
export class ProxyMetrics {
  private readonly logger = new Logger(ProxyMetrics.name);
  readonly registry = new Registry();

  private readonly requests = new Counter({
    name: 'polyrouter_requests_total',
    help: 'Recorder-finalized inference requests (excludes pre-routing rejections)',
    labelNames: ['protocol', 'decision_layer', 'status'] as const,
    registers: [this.registry],
  });
  private readonly requestDuration = new Histogram({
    name: 'polyrouter_request_duration_seconds',
    help: 'End-to-end proxied request duration',
    labelNames: ['protocol', 'decision_layer', 'status'] as const,
    buckets: LLM_DURATION_BUCKETS,
    registers: [this.registry],
  });
  /** record-commit-time design D8: how long a streamed request waited for its model —
   * from the request's start to the commit (the served member's first successful
   * upstream event), the same value its row records as `committed_ms`. Request-level
   * labels like the duration histogram, never provider/model: on a fallback or an
   * escalation the wait includes other members' time, which a provider label would
   * charge to the provider that committed. */
  private readonly streamCommit = new Histogram({
    name: 'polyrouter_stream_commit_seconds',
    help: 'Time from request start to the model commit (first successful upstream event) of a streamed request',
    labelNames: ['protocol', 'decision_layer'] as const,
    buckets: LLM_DURATION_BUCKETS,
    registers: [this.registry],
  });
  private readonly tokens = new Counter({
    name: 'polyrouter_tokens_total',
    help: 'Tokens by provider/model/direction (includes superseded cascade attempts)',
    labelNames: ['provider', 'model', 'direction'] as const,
    registers: [this.registry],
  });
  private readonly cost = new Counter({
    name: 'polyrouter_cost_microusd_total',
    help: 'Snapshot cost in micro-USD, emitted once per durably-written row (invariant 4)',
    labelNames: ['provider', 'model'] as const,
    registers: [this.registry],
  });
  private readonly upstream = new Counter({
    name: 'polyrouter_upstream_requests_total',
    help: 'Upstream provider calls by outcome (canceled = client abort, never a provider fault)',
    labelNames: ['provider', 'model', 'outcome'] as const,
    registers: [this.registry],
  });
  private readonly upstreamDuration = new Histogram({
    name: 'polyrouter_upstream_duration_seconds',
    help: 'Upstream call duration (streams measured to completion), split by outcome',
    // `outcome` (A-37): a client-abort (`canceled`) settles whenever the consumer
    // leaves, so its duration is not provider latency — labeling it keeps aborts out
    // of `success` latency quantiles.
    labelNames: ['provider', 'model', 'outcome'] as const,
    buckets: LLM_DURATION_BUCKETS,
    registers: [this.registry],
  });
  private readonly upstreamSetupFailures = new Counter({
    name: 'polyrouter_upstream_setup_failures_total',
    help: 'Chain members that failed before any upstream call (credential/decrypt faults)',
    labelNames: ['provider'] as const,
    registers: [this.registry],
  });
  private readonly breakerState = new Gauge({
    name: 'polyrouter_breaker_state',
    help: 'Circuit-breaker state last observed at admission (0 closed, 1 half_open, 2 open)',
    labelNames: ['provider'] as const,
    registers: [this.registry],
  });
  private readonly breakerOpens = new Counter({
    name: 'polyrouter_breaker_opens_total',
    help: 'Circuit-breaker transitions into open',
    labelNames: ['provider'] as const,
    registers: [this.registry],
  });
  private readonly logRowsDropped = new Counter({
    name: 'polyrouter_log_rows_dropped_total',
    help: 'Request-log rows the writer abandoned (queue overflow or insert give-up)',
    registers: [this.registry],
  });
  /** Batch jobs by terminal outcome (add-batch-inference task 4.7). */
  private readonly batches = new Counter({
    name: 'polyrouter_batches_total',
    help: 'Batch jobs reaching a terminal status, by provider and status',
    labelNames: ['provider', 'status'] as const,
    registers: [this.registry],
  });
  /** Settled batch ITEMS. Deliberately separate from `requests_total`: a batch
   * item is spend, not a request the router served, and it must never enter the
   * synchronous request counter or its latency histogram (D10). */
  private readonly batchItems = new Counter({
    name: 'polyrouter_batch_items_total',
    help: 'Batch items recorded at settlement, by provider and item status',
    labelNames: ['provider', 'status'] as const,
    registers: [this.registry],
  });
  private readonly batchActive = new Gauge({
    name: 'polyrouter_batch_active',
    help: 'Non-terminal /v1/batches jobs observed by the most recent poller sweep (bridged jobs are polyrouter_bridge_open_jobs)',
    registers: [this.registry],
  });
  /** Bridge events (add-batch-bridge D19). Bridged requests never touch `requests_total`, its
   * histogram or the upstream series: no recorder finalizes them and their upstream calls are
   * batch-seam calls. The one label is the event, never an id, key, model, tier or digest. */
  private readonly bridgeRequests = new Counter({
    name: 'polyrouter_bridge_requests_total',
    help: 'Batch-bridge events: submitted, attached, delivered, redelivered, pending, released, aborted, refused, capacity',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  /** Rate-limit answers at the batch seam (add-batch-admission-limits D15): the evidence signal for
   * whether an admission gate is worth building. Counted at the seam, by STATUS, so the cause is
   * not known here and the help text says so. Never `requests_total` or the upstream series: a
   * batch call is not a request the router served. Labelled by the provider's display name and
   * the seam's method name, never an id. */
  private readonly batchProviderRefusals = new Counter({
    name: 'polyrouter_batch_provider_refusals_total',
    help: 'Batch-seam calls a provider refused with a rate-limit answer of ANY cause (a monthly spend cap or a billing quota is counted too; the bridged request_log row stated reason tells them apart), by provider and op: submit, status, results, cancel, list',
    labelNames: ['provider', 'op'] as const,
    registers: [this.registry],
  });
  /** Terminal-job input-file cleanups (add-batch-admission-limits D15), once per terminal job. The
   * delete the adapter makes after a rejected create has no metrics access and is log-only. */
  private readonly batchUpstreamCleanup = new Counter({
    name: 'polyrouter_batch_upstream_cleanup_total',
    help: 'Terminal batch jobs whose provider-side input file was cleaned up, by provider and outcome: deleted, already_gone, failed, skipped',
    labelNames: ['provider', 'outcome'] as const,
    registers: [this.registry],
  });
  /** The admission gate's decisions (add-batch-admission-limits D15), labelled by the provider's
   * display name (bounded by instance config) and a closed set: never an owner, job, provider or
   * model id, key or digest. */
  private readonly batchAdmission = new Counter({
    name: 'polyrouter_batch_admission_total',
    help: 'Batch admission decisions by provider and outcome: admitted, refused, unavailable (the counter could not answer, so the request was admitted without it)',
    labelNames: ['provider', 'outcome'] as const,
    registers: [this.registry],
  });
  /** Which dimension refused (design D15): the FIRST dimension, in the family's profile order, that
   * could not admit. Labelled by the provider's display name and the five dimension ids, a closed
   * set: never an owner, job, provider or model id, key or digest. */
  private readonly batchAdmissionRefusals = new Counter({
    name: 'polyrouter_batch_admission_refusals_total',
    help: 'Batch admissions refused, by provider and the dimension that could not admit: creates, requests, concurrent_jobs, queued_requests, queued_tokens',
    labelNames: ['provider', 'dimension'] as const,
    registers: [this.registry],
  });
  /** What the admission counters held at the last heal, summed over owners (design D15), so an
   * operator can alert before refusals begin. A gauge the heal sets, never one a request moves. */
  private readonly batchAdmissionUsed = new Gauge({
    name: 'polyrouter_batch_admission_used',
    help: 'Amount held on each admission gauge dimension at the last heal, summed over owners, by provider and dimension',
    labelNames: ['provider', 'dimension'] as const,
    registers: [this.registry],
  });
  private readonly bridgeOpenJobs = new Gauge({
    name: 'polyrouter_bridge_open_jobs',
    help: 'Non-terminal bridged jobs observed by the most recent bridged poll-lane sweep',
    registers: [this.registry],
  });
  private readonly bridgeTurnaround = new Histogram({
    name: 'polyrouter_bridge_turnaround_seconds',
    help: 'Seconds from a bridged job submission to its completed terminal transition',
    labelNames: ['provider'] as const,
    buckets: BATCH_TURNAROUND_BUCKETS,
    registers: [this.registry],
  });
  private readonly bridgeUndelivered = new Counter({
    name: 'polyrouter_bridge_undelivered_total',
    help: 'Bridged jobs whose item settled successfully and whose claim closed with nothing delivered',
    labelNames: ['provider'] as const,
    registers: [this.registry],
  });
  /** The walk (add-bridge-fallback D15). Each series is labelled only by a fixed vocabulary, the
   * deadline counter by the provider's display name: never a job, turn, agent, tier, model or
   * digest. */
  private readonly bridgeHops = new Counter({
    name: 'polyrouter_bridge_hops_total',
    help: 'Hops of a bridged turn by what ended the attempt left: rejected, failed, expired, item_error, deadline, missing, lost',
    labelNames: ['trigger'] as const,
    registers: [this.registry],
  });
  private readonly bridgeAttemptDeadlines = new Counter({
    name: 'polyrouter_bridge_attempt_deadlines_total',
    help: 'Bridged attempts whose deadline cancel was requested, once per attempt, whether or not the provider accepted it',
    labelNames: ['provider'] as const,
    registers: [this.registry],
  });
  private readonly bridgeTurns = new Counter({
    name: 'polyrouter_bridge_turns_total',
    help: 'Ended bridged turns: delivered, exhausted, deadline, terminal, budget, gated, unattended, cancelled',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  private readonly bridgeHopWait = new Histogram({
    name: 'polyrouter_bridge_hop_wait_seconds',
    help: 'Seconds from a bridged turn becoming due for a hop to the committed hop',
    buckets: HOP_WAIT_BUCKETS,
    registers: [this.registry],
  });
  /** The cache policy (add-bridge-cache-policy D15): two bounded series, each under one label
   * from a closed list. No tenant, agent, tier, model, job or digest rides either. */
  private readonly bridgeCachePolicy = new Counter({
    name: 'polyrouter_bridge_cache_policy_total',
    help: 'Bridge cache-policy decisions: applied, unchanged, no_markers, degraded_no_rate, below_minimum, refused_layout, policy_invalid_fallback, not_offered, kept_by_request (a request that kept its own lifetimes because it carried x-polyrouter-cache-ttl: keep)',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  private readonly stickyRouting = new Counter({
    name: 'polyrouter_sticky_routing_total',
    help: 'Sticky auto-routing outcomes, only for tenants with the hold effective',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  /** One per upstream attempt whose request carried a reasoning effort (add-reasoning-effort-mapping):
   * what the mapping did with it. The only label is `outcome`, from a closed list; an attempt with
   * no effort moves nothing. */
  private readonly reasoningEffort = new Counter({
    name: 'polyrouter_reasoning_effort_total',
    help: 'Upstream attempts that carried a reasoning effort, by what the mapping did: passed, mapped, clamped, dropped_unknown, dropped_unmappable',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  private readonly outputCapRaise = new Counter({
    name: 'polyrouter_output_cap_raise_total',
    help: 'Upstream attempts sent with a raised output limit (raised), and refused ones repeated at the client limit (refused_retried)',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  private readonly bridgeCacheTokens = new Counter({
    name: 'polyrouter_bridge_cache_tokens_total',
    help: 'Input tokens of landed bridged items by cache kind: read, write_5m, write_1h, fresh',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });
  private readonly batchPollLag = new Histogram({
    name: 'polyrouter_batch_poll_lag_seconds',
    help: 'Seconds between a batch job becoming pollable and the sweep reaching it',
    buckets: [1, 5, 15, 30, 60, 300, 900, 3600],
    registers: [this.registry],
  });
  private readonly budgetFaults = new Counter({
    name: 'polyrouter_budget_enforcement_faults_total',
    help: 'Budget checks that faulted and engaged the named fail mode (open|closed)',
    labelNames: ['mode'] as const,
    registers: [this.registry],
  });
  /** Per-agent admission limits (add-agent-rate-and-concurrency-caps). No agent label: that is
   * unbounded cardinality and a tenant identifier. */
  private readonly agentLimitRefusals = new Counter({
    name: 'polyrouter_agent_limit_refusals_total',
    help: 'Requests refused by a per-agent limit, by kind: rate, concurrency',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });
  private readonly agentLimitFaults = new Counter({
    name: 'polyrouter_agent_limit_faults_total',
    help: 'Per-agent limit checks that faulted and admitted the request',
    registers: [this.registry],
  });
  private readonly breakerStoreFaults = new Counter({
    name: 'polyrouter_breaker_store_faults_total',
    help: 'Shared breaker-store faults that degraded the breaker to its per-instance fallback',
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry });
  }

  recordRequest(
    protocol: string,
    decisionLayer: string,
    status: string,
    durationSeconds: number,
  ): void {
    this.safe(() => {
      this.requests.inc({ protocol, decision_layer: decisionLayer, status });
      this.requestDuration.observe(
        { protocol, decision_layer: decisionLayer, status },
        durationSeconds,
      );
    });
  }

  /** One observation per recorder-finalized request that records a commit time, with
   * that recorded value (record-commit-time design D8). Never for a row without one. */
  recordStreamCommit(protocol: string, decisionLayer: string, seconds: number): void {
    this.safe(() =>
      this.streamCommit.observe({ protocol, decision_layer: decisionLayer }, seconds),
    );
  }

  recordTokens(provider: string, model: string, input: number, output: number): void {
    this.safe(() => {
      if (input > 0) this.tokens.inc({ provider, model, direction: 'input' }, input);
      if (output > 0) this.tokens.inc({ provider, model, direction: 'output' }, output);
    });
  }

  /** `costUsd` is the row's snapshot cost (USD, possibly null = unpriced → no emit). */
  recordCost(provider: string, model: string, costUsd: number | null): void {
    if (costUsd === null || !Number.isFinite(costUsd) || costUsd <= 0) return;
    this.safe(() => this.cost.inc({ provider, model }, Math.round(costUsd * 1_000_000)));
  }

  recordUpstream(
    provider: string,
    model: string,
    outcome: UpstreamOutcome,
    durationSeconds: number,
  ): void {
    this.safe(() => {
      this.upstream.inc({ provider, model, outcome });
      this.upstreamDuration.observe({ provider, model, outcome }, durationSeconds);
    });
  }

  upstreamSetupFailed(provider: string): void {
    this.safe(() => this.upstreamSetupFailures.inc({ provider }));
  }

  breakerStateObserved(provider: string, state: BreakerState): void {
    this.safe(() => this.breakerState.set({ provider }, BREAKER_STATE_VALUE[state]));
  }

  breakerOpened(provider: string): void {
    this.safe(() => this.breakerOpens.inc({ provider }));
  }

  /** The shared (Redis) breaker store faulted and the breaker fell back to its
   * per-instance in-memory store — cross-replica coordination is lost until Redis
   * recovers. Store-wide (not per-provider), so unlabeled. */
  breakerStoreDegraded(): void {
    this.safe(() => this.breakerStoreFaults.inc());
  }

  logRowsDroppedBy(n: number): void {
    if (n <= 0) return;
    this.safe(() => this.logRowsDropped.inc(n));
  }

  recordAgentLimitRefusal(kind: 'rate' | 'concurrency'): void {
    this.safe(() => this.agentLimitRefusals.inc({ kind }));
  }

  recordAgentLimitFault(): void {
    this.safe(() => this.agentLimitFaults.inc());
  }

  /** A budget check faulted and engaged its named fail mode (E6.1) — so an
   * instance silently running degraded enforcement is visible on `/metrics`. */
  recordBudgetFault(mode: 'open' | 'closed'): void {
    this.safe(() => this.budgetFaults.inc({ mode }));
  }

  /** A batch job reached a terminal status (add-batch-inference task 4.7). */
  recordBatch(provider: string, status: string): void {
    this.safe(() => this.batches.inc({ provider, status }));
  }

  /** One settled batch item, called ONCE per LANDED row (a replay adds none).
   * Deliberately not `requests_total`: a batch item is spend, not a request the
   * router served, and it must never enter the synchronous latency histogram. */
  recordBatchItem(provider: string, status: string): void {
    this.safe(() => this.batchItems.inc({ provider, status }));
  }

  /** One batch-seam call the provider refused with a rate-limit answer, whatever its cause
   * (add-batch-admission-limits D15). */
  recordBatchProviderRefusal(provider: string, op: BatchSeamOp): void {
    this.safe(() => this.batchProviderRefusals.inc({ provider, op }));
  }

  /** How one terminal job's provider-side input file ended up, once per terminal job. */
  recordBatchUpstreamCleanup(provider: string, outcome: BatchCleanupOutcome): void {
    this.safe(() => this.batchUpstreamCleanup.inc({ provider, outcome }));
  }

  /** One admission decision (add-batch-admission-limits D15). */
  recordBatchAdmission(provider: string, outcome: BatchAdmissionOutcome): void {
    this.safe(() => this.batchAdmission.inc({ provider, outcome }));
  }

  /** One admission refused by `dimension`, the first that could not admit (design D15). Raised in
   * step with `recordBatchAdmission(provider, 'refused')`, once per refusal. */
  recordBatchAdmissionRefusal(provider: string, dimension: AdmissionDimension['id']): void {
    this.safe(() => this.batchAdmissionRefusals.inc({ provider, dimension }));
  }

  /** What one gauge dimension of one provider held at the last heal, summed over owners. */
  setBatchAdmissionUsed(
    provider: string,
    dimension: AdmissionDimension['id'],
    amount: number,
  ): void {
    this.safe(() => this.batchAdmissionUsed.set({ provider, dimension }, Math.max(0, amount)));
  }

  /** One bridge event (add-batch-bridge D19), counted when it happens. */
  recordBridge(outcome: BridgeOutcome): void {
    this.safe(() => this.bridgeRequests.inc({ outcome }));
  }

  /** One decision of the bridge cache policy (add-bridge-cache-policy D15). */
  recordBridgeCachePolicy(outcome: BridgeCachePolicyOutcome): void {
    this.safe(() => this.bridgeCachePolicy.inc({ outcome }));
  }

  /** One outcome of the sticky hold or of its pin write (add-sticky-auto-routing). */
  recordStickyRouting(outcome: StickyRoutingOutcome): void {
    this.safe(() => this.stickyRouting.inc({ outcome }));
  }

  /** One upstream attempt whose request carried a reasoning effort. */
  recordReasoningEffort(outcome: ReasoningEffortOutcome): void {
    this.safe(() => this.reasoningEffort.inc({ outcome }));
  }

  /** One raised dispatch, or one refused raise being retried. */
  recordOutputCapRaise(outcome: OutputCapRaiseOutcome): void {
    this.safe(() => this.outputCapRaise.inc({ outcome }));
  }

  /** Tokens of one kind on a landed bridged item; nothing for an amount that is not a positive
   * number, so a missing or garbled figure moves no counter. */
  recordBridgeCacheTokens(kind: BridgeCacheTokenKind, tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    this.safe(() => this.bridgeCacheTokens.inc({ kind }, tokens));
  }

  /** The non-terminal bridged jobs the bridged lane's latest sweep saw. */
  setBridgeOpenJobs(n: number): void {
    this.safe(() => this.bridgeOpenJobs.set(Math.max(0, n)));
  }

  /** A bridged job reached `completed`: submission to that transition, once per job. */
  observeBridgeTurnaround(provider: string, seconds: number): void {
    this.safe(() => this.bridgeTurnaround.observe({ provider }, Math.max(0, seconds)));
  }

  /** A bridged job's claim closed with a successful item nobody received, once per claim. */
  recordBridgeUndelivered(provider: string): void {
    this.safe(() => this.bridgeUndelivered.inc({ provider }));
  }

  /** One hop of a bridged turn, once it is committed and nothing can refuse it. */
  recordBridgeHop(trigger: HopTrigger): void {
    this.safe(() => this.bridgeHops.inc({ trigger }));
  }

  /** How long a turn was due for the hop that has just committed. */
  observeBridgeHopWait(seconds: number): void {
    this.safe(() => this.bridgeHopWait.observe(Math.max(0, seconds)));
  }

  /** The first deadline cancel sent for an attempt; a re-issue is not counted. */
  recordBridgeAttemptDeadline(provider: string): void {
    this.safe(() => this.bridgeAttemptDeadlines.inc({ provider }));
  }

  /** One ended bridged turn, counted by the single caller that ended it. */
  recordBridgeTurn(outcome: TurnOutcome): void {
    this.safe(() => this.bridgeTurns.inc({ outcome }));
  }

  /** The live job count and the observed lag of one poller sweep. */
  observeBatchSweep(active: number, lagSeconds: readonly number[]): void {
    this.safe(() => {
      this.batchActive.set(Math.max(0, active));
      for (const s of lagSeconds) this.batchPollLag.observe(Math.max(0, s));
    });
  }

  metricsText(): Promise<string> {
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  /** A metric fault must never surface into the request path. */
  private safe(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.logger.warn(`metric emission failed: ${String(err)}`);
    }
  }
}
