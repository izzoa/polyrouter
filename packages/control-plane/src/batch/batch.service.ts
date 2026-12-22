import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional, UnprocessableEntityException } from '@nestjs/common';
import {
  BatchCancelRefusedError,
  CallCancelledError,
  ProviderError,
  cacheTtlOf,
  checkRequestCacheLayout,
  explicitTierOf,
  getAdapter,
  isRouteError,
  participatingAsk,
  resolveRoute,
  violatesBatchLimits,
  type BatchAdapter,
  type BatchLimits,
  type BatchSubmitInput,
  type CacheLevers,
  type NormalizedRequest,
  type ProviderAdapter,
  type ProviderConfig,
  type RouteDecision,
  type RouteEntry,
  retagReasoningEffort,
} from '@polyrouter/data-plane';
import {
  DOCUMENTED_1H_WRITE_RULE,
  isBatchJobTerminal,
  nextBatchReservedEntry,
  type BatchEndpoint,
  type BatchJobCacheTtl,
  type BatchJobOrigin,
  type BatchJobStatus,
  type TierBridgeCacheTtl,
} from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  assertUserPrincipal,
  type BatchJobRow,
  type BatchJobTurnRow,
  type BridgeClaimLimits,
  type BridgeClaimResult,
  type BridgeHopResult,
  type ModelRow,
  type PersistencePort,
  type Principal,
  type ProviderRow,
} from '@polyrouter/shared/server';
import { BatchAdmission, type AdmissionHold } from '../admission/batch-admission.service';
import { decodeBatchJobsCursor } from '../database/batch-jobs.cursor';
import { BudgetEnforcementUnavailableError, BudgetService } from '../budgets/budget-service';
import { listedTwinOf } from '../pricing/listed-twin';
import { PricingService } from '../pricing/pricing.service';
import { attemptDeadlineAt, turnDeadlineOf } from '../bridge/deadline-rule';
import { attemptTurnOutcome, concludeTurn, type TurnEndEffects } from '../bridge/turn-end';
import { decideTurnStep, isWalkTrigger, type AttemptOutcome } from '../bridge/walk-rule';
import { AdapterBuildError, ProviderAdapterBuilder } from '../providers/adapter-builder';
import {
  effortFamilyOf,
  effortFitsSameFamily,
  effortLevelsFor,
  resolveModelReasoningLevels,
} from '../providers/reasoning-levels';
import { observeBatch } from '../observability/observe-adapter';
import {
  ProxyMetrics,
  type BatchSeamOp,
  type BridgeCachePolicyOutcome,
} from '../observability/proxy-metrics';
import { loadRoutingSnapshot } from '../proxy/routing-snapshot';
import {
  batchProviderLimit,
  bridgeError,
  bridgedItemError,
  budgetEnforcementUnavailable,
  internalError,
  providerErrorToProxy,
  routeError,
  serviceUnavailable,
  toProxyError,
  type ClientProtocol,
  type ProxyError,
} from '../proxy/proxy-errors';
import { SubscriptionOauthService } from '../subscription-oauth/subscription-oauth.service';
import { computeCeiling } from './batch-ceiling';
import { BATCH_KIND_OF } from './batch-error-kind';
import {
  batchBudgetBlocked,
  batchError,
  batchItemError,
  protocolForEndpoint,
} from './batch-errors';
import {
  BatchIngressError,
  TEXT_ONLY_RULE,
  customIdRule,
  outputCapOf,
  parseBatchSubmission,
  type ParsedBatchSubmission,
} from './batch-ingress';
import { renderBatchObject, resultLine } from './batch-object';
import { runCacheStep } from './bridge-cache-step';
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from './bridge-wake.bus';
import { recordBridgedJobOutcome, type BridgedOutcome } from './bridged-outcome';
import {
  BATCH_ADAPTER_FACTORY,
  BATCH_CONFIG,
  BATCH_RUNTIME,
  type BatchAdapterFactory,
  type BatchConfig,
  type BatchRuntime,
} from './batch.config';
import { BATCH_UPSTREAM_RUNTIME, type BatchUpstreamRuntime } from './upstream.config';

/** Lets the transport learn the caller's protocol as soon as the body reveals it
 * (D22), so any later failure renders in the endpoint's envelope. */
export interface SubmitEnvelope {
  setProtocol(protocol: ClientProtocol): void;
}

interface ResolvedTarget {
  readonly decision: RouteDecision;
  readonly provider: ProviderRow;
  readonly model: ModelRow;
  readonly models: readonly ModelRow[];
  readonly adapter: ProviderAdapter;
  readonly batch: BatchAdapter;
  /** The STORED chain of the tier the route resolved (empty for an explicit model): what a
   * bridged attempt's deadline reads to know whether a later reserved entry exists. */
  readonly entries: readonly RouteEntry[];
}

/** One request already in the `Normalized*` IR, to be submitted as a one-item batch
 * (`BatchService.submitOne`, prepare-bridge-seams). */
export interface SubmitOneInput {
  /** The client protocol's endpoint; it also picks the envelope results render in. */
  readonly endpoint: BatchEndpoint;
  /** An explicit model id or tier key, resolved exactly as a batch's `model`. */
  readonly modelField: string;
  /** The client's IR. Never modified: the upstream gets a non-streaming copy. */
  readonly request: NormalizedRequest;
  /** The wire body's length — the `chars/4` input of the ceiling. */
  readonly chars: number;
  /** Derives the item id from the job id: server-side, never client-authored. */
  readonly customIdFor: (jobId: string) => string;
  /** The tier's batch-reserved entry to submit to, by its `routing_entry.position`
   * (add-bridge-fallback D2); absent means the first reserved entry, as a batch resolves. */
  readonly entryPosition?: number;
}

/** A one-item submission as the batch bridge makes it (add-bridge-fallback D2): it always names
 * the reserved entry it was picked for, which the attempt's row records. */
export type BridgedItemInput = SubmitOneInput & { readonly entryPosition: number };

/** The walk's knobs a bridged attempt is submitted with (add-bridge-fallback D8, D13): the tier's
 * per-attempt deadline and the instance's turn bounds. */
export interface BridgeWalkKnobs {
  /** The tier's `bridge_attempt_deadline_ms`, as read for this attempt. */
  readonly attemptDeadlineMs: number;
  /** `BRIDGE_TURN_TOTAL_MS`. */
  readonly turnTotalMs: number;
  /** `BRIDGE_HOP_MIN_REMAINING_MS`. */
  readonly hopMinRemainingMs: number;
}

/**
 * Why a reserved entry cannot serve a bridged request (add-batch-bridge D8.5, add-bridge-fallback
 * D2), decided by reads alone. This is the ONE place "can this entry serve this request?" is
 * answered: a later rule is one more reason here, never a second walk.
 *
 * - `no_seam`: its provider carries no batch API.
 * - `text_only`: the request has images and its batch API takes text only.
 * - `max_tokens`: the requested output budget is above the model's catalog cap.
 * - `unbounded`: its batch ceiling has no finite bound (no known batch rate, or no `max_tokens`
 *   and no known cap) while an applicable budget is a `block` limit.
 * - `unroutable`: the entry cannot be routed to at all (a batch-priced twin, or a position the
 *   chain no longer holds); `error` is the route's own refusal, as a batch naming the tier gets.
 * - `unbuildable`: its provider's setup is broken (no base URL, no credential, or a refused
 *   address), so no adapter can be built; `error` is the `503` a batch naming the tier gets. A
 *   host that merely does not resolve is not this: pre-flight throws that `503`.
 */
export type EntryRefusal =
  | { readonly reason: 'no_seam' | 'text_only' | 'max_tokens' | 'cache_layout' | 'unbounded' }
  | { readonly reason: 'unroutable' | 'unbuildable'; readonly error: ProxyError };

/** What an entry's serviceability is judged against: the request, as it would be submitted. */
export interface PreflightItem {
  /** The agent whose budgets apply. */
  readonly agentId: string;
  /** The client's IR. */
  readonly request: NormalizedRequest;
  /** The wire body's length: the `chars/4` input of the ceiling. */
  readonly chars: number;
}

/** A walk over reserved entries (add-bridge-fallback D2). */
export interface PreflightWalk extends PreflightItem {
  /** The tier key. */
  readonly modelField: string;
  /** The reserved entries' `position`s to try, in walk order. */
  readonly positions: readonly number[];
  /** True for a request's first attempt, whose first position is the tier's first reserved
   * entry: a route refusal there (a batch-priced twin) is the request's own refusal, as a batch
   * naming the tier gets it, and is never walked past. */
  readonly firstAttempt: boolean;
}

/** The first serviceable position; or, when none is, the first position's own refusal (null only
 * when there was no position to try). */
export type PreflightWalkResult =
  { readonly position: number } | { readonly refusal: EntryRefusal | null };

/** The refusals a provider's batch seam and the model's catalog cap give by themselves, in
 * this order: no seam, text only, the output cap, then the cache layout. */
export function entryRefusalOf(facts: {
  /** The seam's limits, or null when the provider carries no seam. */
  readonly limits: BatchLimits | null;
  readonly request: NormalizedRequest;
  /** The catalog's output cap, or null when unknown. */
  readonly maxOutputTokens: number | null;
}): 'no_seam' | 'text_only' | 'max_tokens' | 'cache_layout' | null {
  if (facts.limits === null) return 'no_seam';
  if (violatesBatchLimits(facts.limits, facts.request)) return 'text_only';
  // The output budget the client asked for, as the translate module read it. An unknown cap or
  // an absent ask never refuses: only a known cap the ask exceeds does.
  const asked = participatingAsk(facts.request.params.maxOutputTokens);
  if (asked !== null && facts.maxOutputTokens !== null && asked > facts.maxOutputTokens) {
    return 'max_tokens';
  }
  // A cache layout the provider would reject only once the batch had ended
  // (add-bridge-cache-policy D3), judged on the client's request as sent and whatever the
  // tier's cache setting. Only a seam whose item wire carries markers with a lifetime is
  // checked: the others drop every marker, so nothing of the layout reaches their provider.
  return facts.limits.cacheLevers.ttl && !checkRequestCacheLayout(facts.request).ok
    ? 'cache_layout'
    : null;
}

/** What a bridged attempt's item is shaped with (add-bridge-cache-policy D1, D8, D9). */
export interface BridgeCacheInputs {
  /** The tier's `bridge_cache_ttl`, as read for this attempt. */
  readonly ttl: TierBridgeCacheTtl;
  /** The owner's pseudonymous `prompt_cache_key`, or null while the knob is off. */
  readonly cacheKey: string | null;
  /** The configured `anthropic-beta` values (none by default), for a 1-hour item's create. */
  readonly betaHeaders: readonly string[];
  /** Reports what the policy decided. Synchronous and non-throwing. */
  readonly onOutcome: (outcome: BridgeCachePolicyOutcome) => void;
  /** The request declared `x-polyrouter-cache-ttl: keep`, so a `1h` tier leaves its markers as
   * sent (add-batch-admission-limits D17); a boolean, never the header's value. Required, so a
   * caller that forgets it fails the typecheck instead of defaulting to the upgrade. */
  readonly requestKeep: boolean;
}

/**
 * What every bridged attempt's submission carries beyond the item itself, a claim's and a hop's
 * alike (add-batch-bridge design D5, D9; add-bridge-fallback D6): the walk's knobs, the cache
 * policy's inputs, and the hooks that tell its waiter what became of its row.
 */
export interface BridgeAttemptSubmission {
  readonly walk: BridgeWalkKnobs;
  /** Required, so no caller can leave the policy's inputs out. */
  readonly cache: BridgeCacheInputs;
  /** `BRIDGE_CLAIM_TTL_MS + BRIDGE_REDELIVERY_GRACE_MS`: how far the tier's drain hint outlives
   * the job's completion window and margin (design D5 *horizon*). */
  readonly drainHintTailMs: number;
  /** `BRIDGE_RETRY_AFTER_S`: the `Retry-After` of a transiently rejected create (U6 Q6). */
  readonly retryAfterS: number;
  /** Runs once the row has COMMITTED, before the reservation: a claimer is bound to a committed
   * row from here (its `x-polyrouter-batch-id` may be set). Synchronous. */
  readonly onCommitted: (row: BatchJobRow) => void;
  /** Runs when the reservation is refused and the row discarded: the submitter is bound to no job
   * again, and its refusal carries no job id. Synchronous. */
  readonly onDiscarded: () => void;
  /** Runs once the reservation is HELD (or none applies) and the create is about to be sent: a
   * refusal can no longer happen, so a submitter held only for its refusal (a pure-polling
   * client's declared hold of 0) may answer now. Optional and synchronous. */
  readonly onReserved?: () => void;
  /** What ending the turn does (add-bridge-fallback D10, D12, D15), for a create the upstream
   * rejects with no walk left: the bridge's own effects, so this ender and its others agree. */
  readonly turnEnd: TurnEndEffects;
}

/**
 * A CLAIM (add-batch-bridge design D5, D9): the turn's first attempt, inserted as the claim in
 * place of the plain job-row insert. Passing it makes `submitOne` take the bridge's path;
 * without it (or a hop) `submitOne` is exactly what `prepare-bridge-seams` shipped.
 */
export interface BridgeSubmission extends BridgeAttemptSubmission {
  /** The request's fingerprint (64 hex characters). It is never logged, labelled or thrown. */
  readonly bridgeKey: string;
  readonly bridgeSlot: number;
  /** The output budget the client asked for, kept outside the digest; null when it sent none. */
  readonly requestedMaxTokens: number | null;
  /** The caps the claim is admitted under. `drainHorizonMs` is derived HERE, because only the
   * submission knows the resolved candidate's completion window. */
  readonly limits: Omit<BridgeClaimLimits, 'drainHorizonMs'>;
  /** Binds the claimer's waiter to its new row, INSIDE the claim's transaction and before the
   * commit. Synchronous and non-throwing; the caller undoes it on any rejection. */
  readonly onInserted: (row: BatchJobRow) => void;
}

/**
 * A HOP (add-bridge-fallback D6): the turn's next attempt, which takes the claim over from the
 * hop-due previous one. The submitting waiter is bound to the turn already, so nothing binds at
 * the insert.
 */
export interface BridgeHopSubmission extends BridgeAttemptSubmission {
  /** The hop-due head's job id. */
  readonly previousJobId: string;
  /** The turn: its first attempt's job id. */
  readonly turnId: string;
  /** The turn's start, attempt 1's `submitted_at`: the new attempt's deadline is capped by it. */
  readonly turnStart: Date;
  /** `BRIDGE_IDENTICAL_SLOTS`. */
  readonly identicalSlots: number;
}

export interface BatchListPage {
  readonly rows: readonly BatchJobRow[];
  readonly nextCursor: string | null;
}

/** The synthesized `max_tokens` default the Anthropic adapter uses when an item
 * omits its own — the same value the proxy runtime carries. */
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

/** A batch seam whose every call is an `upstream.batch` span (add-batch-inference D4; a bridged
 * claim's create is one, add-batch-bridge D19). The seam is absent for a provider with none.
 * `onRefusal` hears each call the provider answers with a rate limit, by the seam's own method
 * name (add-batch-admission-limits D15). */
function spanned(
  batch: BatchAdapter,
  provider: string,
  onRefusal?: (op: BatchSeamOp) => void,
): BatchAdapter;
function spanned(
  batch: BatchAdapter | undefined,
  provider: string,
  onRefusal?: (op: BatchSeamOp) => void,
): BatchAdapter | undefined;
function spanned(
  batch: BatchAdapter | undefined,
  provider: string,
  onRefusal?: (op: BatchSeamOp) => void,
): BatchAdapter | undefined {
  return batch === undefined
    ? undefined
    : observeBatch(batch, {
        provider,
        clientAborted: () => false,
        ...(onRefusal !== undefined ? { onRefusal } : {}),
      });
}

/** A rejected create, as the walk and the turn's end judge it. */
function rejectedOutcome(row: BatchJobRow, err: ProviderError): AttemptOutcome {
  return {
    status: 'failed',
    completed: 0,
    failed: 0,
    kind: err.kind,
    createRejected: true,
    deadlineCut: false,
    ownerCancel: row.cancelRequested && row.bridgeClosedAt === null,
    claimOpen: row.bridgeClosedAt === null,
  };
}

/** A bridged attempt after its row exists: what it was submitted with, and its turn's start. */
interface BridgedAttempt {
  readonly submission: BridgeAttemptSubmission;
  readonly turnStart: Date;
}

/** The values of one job row insert, as the persistence seam takes them. */
type BatchJobInsert = Parameters<PersistencePort['batchJobs']['insert']>[1];

/** The batch price snapshot and the catalog output cap of one resolved candidate. */
type BatchPricing = Awaited<ReturnType<PricingService['resolveBatchPricing']>>;

/** What a bridged attempt's cache step settled before the attempt is priced: the snapshot its
 * item was judged against, and the lifetime that item carries. */
interface PreparedAttempt {
  readonly pricing: BatchPricing;
  readonly cacheTtl: BatchJobCacheTtl | null;
}

/** Whether an item writes its cache at the 1-hour TTL (add-bridge-cache-policy D6): it carries
 * a 1-hour marker, and its seam's wire keeps markers. */
function writesAtOneHour(levers: CacheLevers, request: NormalizedRequest): boolean {
  return levers.ttl && cacheTtlOf(request) === '1h';
}

/**
 * When the lane cancels a bridged attempt (add-bridge-fallback D8), computed once at its
 * submission by the pure deadline rule and stored on its row: the tier's per-attempt deadline for
 * an attempt with a later reserved entry in the stored chain, the turn's end for the final one.
 */
function attemptDeadline(
  target: Pick<ResolvedTarget, 'entries'>,
  entryPosition: number,
  walk: BridgeWalkKnobs,
  submittedAt: Date,
  turnStart: Date,
): Date {
  return attemptDeadlineAt({
    submittedAt,
    perAttemptMs: walk.attemptDeadlineMs,
    turnStart,
    totalMs: walk.turnTotalMs,
    final: nextBatchReservedEntry(target.entries, entryPosition) === null,
  });
}

/** The rates the batch ceiling is computed over, from the batch price snapshot (null when no batch
 * rate is known). Pre-flight and the submission read the same one, so they agree on what is
 * bounded. */
function batchRateOf(
  snapshot: {
    readonly inputPricePer1m: number;
    readonly outputPricePer1m: number;
    readonly cacheWritePricePer1m: number | null;
    readonly cacheWrite1hPricePer1m: number | null;
  } | null,
): Parameters<typeof computeCeiling>[1] {
  return snapshot === null
    ? null
    : {
        inputPricePer1m: snapshot.inputPricePer1m,
        outputPricePer1m: snapshot.outputPricePer1m,
        cacheWritePricePer1m: snapshot.cacheWritePricePer1m,
        cacheWrite1hPricePer1m: snapshot.cacheWrite1hPricePer1m,
      };
}

/**
 * The batch surface's service (add-batch-inference §3): ONE explicit route
 * decision per batch, the submit-time price snapshot, the honest ceiling, and
 * the D6 order — job row → atomic check-and-reserve → upstream create → id
 * persisted — with every failure mapped to the protocol-shaped taxonomy.
 */
@Injectable()
export class BatchService {
  private readonly logger = new Logger(BatchService.name);
  private readonly builder: ProviderAdapterBuilder;
  /** The bridged creates still running in this process, by job id (design D9, D10, D14): each
   * resolves when its create has returned, failed or had its id persisted. The release sweep
   * skips these rows, and shutdown awaits them. A job is added when its claim exists. */
  private readonly creates = new Map<string, Promise<void>>();

  constructor(
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
    @Inject(BATCH_CONFIG) private readonly cfg: BatchConfig,
    @Inject(BATCH_RUNTIME) private readonly rt: BatchRuntime,
    @Inject(BATCH_ADAPTER_FACTORY) private readonly factory: BatchAdapterFactory,
    private readonly pricing: PricingService,
    private readonly budgets: BudgetService,
    oauth: SubscriptionOauthService,
    // The wake the bridge's waiters subscribe to (design D12). Optional: a surface assembled
    // without the bridge publishes to nobody, exactly as before.
    @Optional() @Inject(BRIDGE_WAKE_BUS) private readonly wake?: BridgeWakeBus,
    // What polyrouter asks OpenAI to keep of a job (add-batch-admission-limits D11, D12, D14).
    // Optional: a surface assembled without it sends exactly the bytes it sent before.
    @Optional()
    @Inject(BATCH_UPSTREAM_RUNTIME)
    private readonly upstream?: BatchUpstreamRuntime,
    // The registry the refusal counter lives in (D15). Optional: without it nothing is counted.
    @Optional() private readonly metrics?: ProxyMetrics,
    // The provider admission gate (add-batch-admission-limits D2, D5). Optional: a surface
    // assembled without it (the hand-wired harnesses list their dependencies explicitly) never
    // asks it anything, so it submits exactly as it did before.
    @Optional() private readonly admission?: BatchAdmission,
  ) {
    // The SAME builder the request path uses (D4) — credentials, OAuth, SSRF,
    // quirks and bounds resolve identically for a batch.
    this.builder = new ProviderAdapterBuilder({ key: rt.key, mode: rt.mode }, oauth);
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  /** The ids of the bridged creates still running in this process (a copy: a caller may hold it
   * across an await). The release sweep reads it so it never frees a claim whose create is
   * still in flight (design D10). */
  inFlightCreateIds(): ReadonlySet<string> {
    return new Set(this.creates.keys());
  }

  /**
   * Waits for the bridged creates still running in this process, for at most `timeoutMs`
   * (design D14): a shutdown drain gives a create that is already on the wire a moment to return
   * so its upstream id is persisted instead of left to reconciliation. It never cancels one, and
   * a create the deadline cuts off keeps running until the process exits. True when none remain.
   * Creates that start during the wait are waited for too, within the same deadline.
   */
  async awaitCreates(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.creates.size > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), left);
      });
      try {
        const outcome = await Promise.race([
          Promise.allSettled([...this.creates.values()]).then(() => 'settled' as const),
          timedOut,
        ]);
        if (outcome === 'timeout') return false;
      } finally {
        clearTimeout(timer);
      }
    }
    return true;
  }

  /** How long a create to this provider may run: the provider row's first-byte timeout where it
   * sets one, else the instance bound (floored at 120 s). The bound the adapter is built with,
   * so a match adoption's window and the create itself can never disagree (design D9, D10). */
  createTimeoutMs(provider: Pick<ProviderRow, 'firstByteTimeoutMs'>): number {
    return provider.firstByteTimeoutMs ?? this.rt.firstByteTimeoutMs;
  }

  /** Parse, route, price, bound, reserve, create — in that order (D1, D3, D6, D7, D8). */
  async submit(
    principal: Principal,
    agentId: string | null,
    source: AsyncIterable<Uint8Array>,
    envelope: SubmitEnvelope,
    signal?: AbortSignal,
  ): Promise<BatchJobRow> {
    // Disabled = new submissions refused; reads, cancel and the poller keep
    // running so in-flight jobs drain (D23).
    if (!this.cfg.enabled)
      throw batchError('batch_not_supported', 'batches are disabled on this instance');
    if (agentId === null)
      throw batchError('batch_invalid', 'a batch must be submitted with an agent key');

    let target: ResolvedTarget | undefined;
    let parsed: ParsedBatchSubmission;
    try {
      parsed = await parseBatchSubmission(
        source,
        { maxItems: this.cfg.maxItems, maxBodyBytes: this.cfg.maxBodyBytes },
        {
          onEndpoint: (endpoint) => envelope.setProtocol(protocolForEndpoint(endpoint)),
          // Route BEFORE the first item is read: `auto`, a non-routable model, or a
          // provider without the seam is refused without parsing an item (task 3.2),
          // and the upstream's own bounds join the ingress bounds.
          beforeItems: async ({ model }) => {
            target = await this.resolveTarget(principal, model);
            return {
              maxUpstreamItems: target.batch.limits.maxItems,
              customIdPattern: target.batch.limits.customIdPattern,
              textOnly: target.batch.limits.textOnly,
            };
          },
        },
      );
    } catch (err) {
      if (err instanceof BatchIngressError) {
        envelope.setProtocol(err.protocol);
        throw err.proxyError;
      }
      throw err;
    }
    if (target === undefined)
      throw batchError('batch_invalid', 'requests must be a non-empty array');
    // The id the row, the upstream idempotency key and (for `submitOne`) the derived
    // item id all agree on: generated here, never inside the shared path.
    const jobId = randomUUID();
    return this.submitResolved(principal, agentId, target, jobId, parsed, signal);
  }

  /**
   * Submit ONE already-translated request as a one-item batch (prepare-bridge-seams D5):
   * the same gates, the same resolution (an explicit model or tier, in batch mode), the
   * same item limits, and then the same price snapshot, ceiling, job row, reservation,
   * create and id persistence as `POST /v1/batches` — through the one `submitResolved`
   * path `submit` also ends in. Nothing is re-serialized to a wire body and re-parsed:
   * the IR a caller holds is the item.
   *
   * - The item reaches the adapter as a COPY that is always `stream: false` with no
   *   `includeUsage` (the adapters also force `stream: false` on the wire; this is the
   *   same rule one level up, at the IR). The caller's object is untouched.
   * - The item id is `input.customIdFor(jobId)`: the caller's derivation of the job id,
   *   checked against the seam's grammar and stored nowhere. The job id is generated
   *   here, so the row and the item id always agree.
   * - The create follows ONLY `opts.signal`. With none, nothing tied to a client's
   *   connection can cut it; it is bounded by the provider's own first-byte timeout.
   *   A bridge passes none, or a signal it owns, and never a client's.
   *
   * **With `opts.claim` (add-batch-bridge, design D5, D9, D15) the job is a BRIDGED one:** its row
   * is inserted as a claim (the open-claim uniqueness, the per-agent and resubmission caps, the
   * waiter binding and the tier's drain hint, all in one committed transaction) BEFORE the
   * reservation, the create runs on a signal no client can abort and is tracked as in flight,
   * the id is persisted from `submitting` OR `submission_unknown`, and a create the upstream
   * rejected is also recorded (one parent row), closes its claim and wakes its waiters. The
   * answer is then a VALUE for the cases a throw would lose (a lost claim race, a cap), and the
   * row otherwise, including when the create's outcome is unknown: that job is committed and
   * reconciles, so it is not an error to its caller.
   *
   * **With `opts.hop` (add-bridge-fallback, design D6) it is the turn's NEXT attempt:** the claim
   * moves to the new row in one committed transaction (`BridgeClaimAccessor.hop`, no cap run),
   * and everything after it is the claim's own tail. A lost race or a full slot set is a value.
   *
   * **A bridged item, a claim's or a hop's, goes through the cache policy**
   * (add-bridge-cache-policy; `runCacheStep`) before it is priced: the one declared difference
   * from the item `/v1/batches` would send. A cache layout the provider would reject is refused
   * here with the bridge's own kind, with nothing written.
   */
  submitOne(
    principal: Principal,
    agentId: string | null,
    input: SubmitOneInput,
    opts?: { signal?: AbortSignal },
  ): Promise<BatchJobRow>;
  submitOne(
    principal: Principal,
    agentId: string | null,
    input: BridgedItemInput,
    opts: { claim: BridgeSubmission },
  ): Promise<BridgeClaimResult>;
  submitOne(
    principal: Principal,
    agentId: string | null,
    input: BridgedItemInput,
    opts: { hop: BridgeHopSubmission },
  ): Promise<BridgeHopResult>;
  async submitOne(
    principal: Principal,
    agentId: string | null,
    input: SubmitOneInput,
    opts: { signal?: AbortSignal; claim?: BridgeSubmission; hop?: BridgeHopSubmission } = {},
  ): Promise<BatchJobRow | BridgeClaimResult | BridgeHopResult> {
    if (!this.cfg.enabled)
      throw batchError('batch_not_supported', 'batches are disabled on this instance');
    if (agentId === null)
      throw batchError('batch_invalid', 'a batch must be submitted with an agent key');

    // The ingress's model-field rules, on the trimmed value it also resolves. `auto` must
    // be refused HERE: `resolveRoute` reads it as "no explicit selection" and would fall
    // through to the `default` tier, which a batch never does.
    const modelField = input.modelField.trim();
    if (modelField.length === 0) {
      throw batchError('batch_invalid', 'model must be a non-empty string');
    }
    if (modelField.toLowerCase() === 'auto') throw batchError('batch_auto_not_allowed');
    const target = await this.resolveTarget(principal, modelField, input.entryPosition);

    const jobId = randomUUID();
    const customId = input.customIdFor(jobId);
    const { limits } = target.batch;
    if (limits.customIdPattern !== null && !limits.customIdPattern.test(customId)) {
      throw batchItemError(customId, customIdRule(limits.customIdPattern));
    }
    if (violatesBatchLimits(limits, input.request)) {
      throw batchItemError(customId, TEXT_ONLY_RULE);
    }
    if (input.chars > this.cfg.maxBodyBytes) {
      throw batchError('batch_too_large', `body exceeds ${String(this.cfg.maxBodyBytes)} bytes`);
    }

    // The declared IR-level transform: a copy, never the caller's object.
    const { includeUsage: _dropped, ...rest } = input.request;
    const request: NormalizedRequest = { ...rest, stream: false };
    const jobOf = (itemRequest: NormalizedRequest) => ({
      endpoint: input.endpoint,
      items: [
        {
          customId,
          request: itemRequest,
          chars: input.chars,
          maxOutputTokens: outputCapOf(itemRequest),
        },
      ],
    });
    const bridged = opts.claim ?? opts.hop;
    if (bridged === undefined) {
      return this.submitResolved(principal, agentId, target, jobId, jobOf(request), opts.signal);
    }
    // The overloads require it of a bridged caller; a missing one is a defect.
    if (input.entryPosition === undefined) throw internalError();
    // The bridge's cache policy (add-bridge-cache-policy), a claim's and a hop's alike. It runs
    // before the item is priced, so the ceiling sees the final markers, and before the claim's
    // locked transaction, so nothing it raises can roll one back. The price is read first: the
    // policy needs the 1-hour rate the job's snapshot will record.
    const pricing = await this.resolvePricing(target);
    const step = runCacheStep({
      request,
      levers: target.batch.limits.cacheLevers,
      tierTtl: bridged.cache.ttl,
      rate1h: pricing.snapshot?.cacheWrite1hPricePer1m ?? null,
      promptCacheKey: bridged.cache.cacheKey,
      chars: input.chars,
      externalModelId: target.model.externalModelId,
      requestKeep: bridged.cache.requestKeep,
    });
    if ('kind' in step) {
      // Refused before any row, reservation or upstream call. Only a claim's refusal reaches a
      // client: a hop passes the entry over (the bridge's walk), so nothing is counted for it.
      opts.claim?.cache.onOutcome('refused_layout');
      throw bridgeError('batch_item_invalid_cache_control');
    }
    if (step.outcome !== null) bridged.cache.onOutcome(step.outcome);
    const prepared: PreparedAttempt = { pricing, cacheTtl: step.cacheTtl };
    const job = jobOf(step.request);
    // A bridged create never follows a caller's signal (design D9): a client that gives up
    // mid-create must not leave the job ambiguous.
    return opts.claim !== undefined
      ? this.submitClaimed(
          principal,
          agentId,
          target,
          jobId,
          job,
          prepared,
          input.entryPosition,
          opts.claim,
        )
      : this.submitHopped(
          principal,
          agentId,
          target,
          jobId,
          job,
          prepared,
          input.entryPosition,
          opts.hop!,
        );
  }

  /**
   * The shared submission path (prepare-bridge-seams D5): everything after the route
   * is resolved and the item(s) are in hand — the batch-mode price snapshot, the
   * ceiling, the job row, the atomic check-and-reserve, the upstream create and the
   * persisted id, in that order. `submit` (a `/v1/batches` stream) and `submitOne` (one
   * translated request) both end here, so the two can never price, bound, reserve or
   * order differently. The job row stays ONE insert so a later change can add an option
   * to it without restructuring.
   */
  private async submitResolved(
    principal: Principal,
    agentId: string,
    target: ResolvedTarget,
    jobId: string,
    job: Pick<ParsedBatchSubmission, 'endpoint' | 'items'>,
    signal?: AbortSignal,
  ): Promise<BatchJobRow> {
    const { values, ceiling } = await this.priceJob(agentId, target, jobId, job);
    // Provider admission, after pricing and before anything is written (add-batch-admission-limits
    // D2): a refusal throws here, with no row, reservation or upstream call.
    const hold = await this.admit(principal, target, values);
    // (1) The job row — BEFORE the reservation and the create (D6/D8). A throw before it exists
    // means the attempt was never made, so its hold is released as unused.
    let row: BatchJobRow;
    try {
      row = await this.db.batchJobs.insert(principal, values);
    } catch (err) {
      await this.releaseHold(hold, 'unused', jobId);
      throw err;
    }
    return this.reserveAndCreate(principal, agentId, target, row, job, ceiling, { signal, hold });
  }

  /**
   * The bridged twin of `submitResolved` (add-batch-bridge D5, D9): step (1) is the CLAIM, which
   * commits before the reservation so a reconcile can never see a reservation without its row.
   * A lost race or a cap is returned as a value, nothing written and nothing raised, because a
   * throw inside the claim's locked transaction would roll it back.
   */
  private async submitClaimed(
    principal: Principal,
    agentId: string,
    target: ResolvedTarget,
    jobId: string,
    job: Pick<ParsedBatchSubmission, 'endpoint' | 'items'>,
    prepared: PreparedAttempt,
    entryPosition: number,
    bridge: BridgeSubmission,
  ): Promise<BridgeClaimResult> {
    const { values, ceiling } = await this.priceJob(agentId, target, jobId, job, prepared);
    // Provider admission, after pricing and BEFORE the claim (add-batch-admission-limits D2): a
    // refusal here leaves no row, no claim and no closed claim, so it never consumes a
    // resubmission slot.
    const hold = await this.admit(principal, target, values);
    // A claim's attempt is its turn's first, so this submission starts the turn.
    const submittedAt = new Date();
    let claimed: BridgeClaimResult;
    try {
      claimed = await this.db.bridge.claim(
        principal,
        {
          job: values,
          bridgeKey: bridge.bridgeKey,
          bridgeSlot: bridge.bridgeSlot,
          requestedMaxTokens: bridge.requestedMaxTokens,
          entryPosition,
          deadlineAt: attemptDeadline(target, entryPosition, bridge.walk, submittedAt, submittedAt),
          limits: { ...bridge.limits, drainHorizonMs: this.drainHorizonMs(target, bridge) },
        },
        bridge.onInserted,
      );
    } catch (err) {
      // A persistence error around the claim: no row exists, the attempt was never made.
      await this.releaseHold(hold, 'unused', jobId);
      throw err;
    }
    if (!('row' in claimed)) {
      // A lost slot race or a cap refused the claim: the attempt was never made either.
      await this.releaseHold(hold, 'unused', jobId);
      return claimed;
    }
    return {
      row: await this.submitInserted(
        principal,
        agentId,
        target,
        claimed.row,
        job,
        ceiling,
        { submission: bridge, turnStart: claimed.row.submittedAt },
        hold,
      ),
    };
  }

  /**
   * A hop (add-bridge-fallback D6): step (1) moves the turn's claim to the new row, which then
   * takes the claim's own tail, so a hop cannot price, reserve, release or persist differently
   * from a claim. Its price, ceiling and window are this entry's own.
   */
  private async submitHopped(
    principal: Principal,
    agentId: string,
    target: ResolvedTarget,
    jobId: string,
    job: Pick<ParsedBatchSubmission, 'endpoint' | 'items'>,
    prepared: PreparedAttempt,
    entryPosition: number,
    hop: BridgeHopSubmission,
  ): Promise<BridgeHopResult> {
    const { values, ceiling } = await this.priceJob(agentId, target, jobId, job, prepared);
    // Provider admission for the hop's own entry and provider, after it is priced and BEFORE the
    // hop transaction (add-batch-admission-limits D9): a refusal writes nothing, so the head
    // stays hop-due and the turn alive, and it is thrown for the bridge to answer, never walked
    // past (`BridgeService.driveHop` does not take it for a refusal of the entry).
    const hold = await this.admit(principal, target, values);
    let moved: BridgeHopResult;
    try {
      moved = await this.db.bridge.hop(
        principal,
        {
          previousJobId: hop.previousJobId,
          turnId: hop.turnId,
          job: values,
          entryPosition,
          deadlineAt: attemptDeadline(target, entryPosition, hop.walk, new Date(), hop.turnStart),
          identicalSlots: hop.identicalSlots,
          drainHorizonMs: this.drainHorizonMs(target, hop),
        },
        // The waiter is bound to its turn already: nothing to bind at the insert.
        () => undefined,
      );
    } catch (err) {
      // A persistence error around the move: no new row exists, the attempt was never made.
      await this.releaseHold(hold, 'unused', jobId);
      throw err;
    }
    if (!('row' in moved)) {
      // The hop was lost to another hopper or refused for a full slot set: never made.
      await this.releaseHold(hold, 'unused', jobId);
      return moved;
    }
    return {
      row: await this.submitInserted(
        principal,
        agentId,
        target,
        moved.row,
        job,
        ceiling,
        { submission: hop, turnStart: hop.turnStart },
        hold,
      ),
    };
  }

  /**
   * Provider admission (add-batch-admission-limits D2, D5, D8, D9): the ONE call every new piece of
   * paid work passes, made by `submitResolved` (`POST /v1/batches` and any non-bridged
   * `submitOne`), `submitClaimed` and `submitHopped` immediately after `priceJob`, so the
   * entry points cannot admit differently. It receives ids and integers only: the owner, the
   * resolved provider and model, the job id, the item count and the `chars/4` estimate the row
   * will carry, and the seam's static profile. Never the digest, the fingerprint, the tier key,
   * the body, the credential or a `custom_id` (invariant 8).
   *
   * A refusal throws `batchProviderLimit` BEFORE any row, claim, reservation, `request_log` row
   * or upstream call exists, so it leaves nothing behind and consumes no resubmission slot. The
   * hold it returns (null when no gate applies) is released by the fixed rule of D5 on every
   * exit of the path that follows. It is inert (no Redis call) without the service, with the gate
   * off, with no cap set for the provider's family and for a family with no profile.
   *
   * The owner id is the user principal's own id, the value every row's `ownerUserId` carries, so
   * the key a hold is made under here is the key the terminal release and the heal address.
   */
  private async admit(
    principal: Principal,
    target: ResolvedTarget,
    values: BatchJobInsert,
  ): Promise<AdmissionHold | null> {
    if (this.admission === undefined) return null;
    assertUserPrincipal(principal);
    const result = await this.admission.admit({
      ownerUserId: principal.userId,
      providerId: target.provider.id,
      modelId: target.model.id,
      jobId: values.id,
      itemCount: values.itemCount,
      estimatedInputTokens: values.estimatedInputTokens,
      profile: target.batch.limits.admission,
      providerName: target.provider.name,
    });
    if (result.kind === 'refused') throw batchProviderLimit(result.retryAfterS);
    return result.hold;
  }

  /**
   * Ends a hold by the fixed rule of the path that reached here. Best-effort by the hold's own
   * contract (a failure is logged by job id and error class and never thrown), and guarded again
   * here because several callers release on the way to rethrowing the error that sent them: a
   * release must never replace it. Nothing is released when there is no hold.
   */
  private async releaseHold(
    hold: AdmissionHold | null,
    mode: 'unused' | 'rejected',
    jobId: string,
  ): Promise<void> {
    if (hold === null) return;
    try {
      await hold.release(mode);
    } catch (err) {
      this.logger.warn(
        `batch ${jobId}: admission hold not released (${err instanceof Error ? err.constructor.name : typeof err})`,
      );
    }
  }

  /** The longest the claim can stay answerable when its job ends within its window. */
  private drainHorizonMs(target: ResolvedTarget, bridge: BridgeAttemptSubmission): number {
    return (
      target.batch.limits.completionWindowMs + this.cfg.windowMarginMs + bridge.drainHintTailMs
    );
  }

  /**
   * What follows a bridged row's committed insert, a claim's and a hop's alike (design D5, D9):
   * the reservation, the create and the persisted id, tracked as in flight from the moment the
   * row exists until the create has returned, failed or been persisted, so the release sweep
   * never frees a claim whose create is still running (D10) and shutdown awaits it.
   */
  private async submitInserted(
    principal: Principal,
    agentId: string,
    target: ResolvedTarget,
    row: BatchJobRow,
    job: Pick<ParsedBatchSubmission, 'endpoint' | 'items'>,
    ceiling: ReturnType<typeof computeCeiling>,
    bridged: BridgedAttempt,
    hold: AdmissionHold | null,
  ): Promise<BatchJobRow> {
    bridged.submission.onCommitted(row);
    let finished!: () => void;
    this.creates.set(
      row.id,
      new Promise<void>((resolve) => {
        finished = resolve;
      }),
    );
    try {
      return await this.reserveAndCreate(principal, agentId, target, row, job, ceiling, {
        bridged,
        hold,
      });
    } finally {
      this.creates.delete(row.id);
      finished();
    }
  }

  /** One candidate's batch-mode price (D7): exact pair, then native-family pair, then the
   * aggregator twin's captured listed rate, then unknown, never a sync rate; and its catalog
   * output cap. Pre-flight and every submission read it here. */
  private resolvePricing(
    target: Pick<ResolvedTarget, 'provider' | 'model' | 'models'>,
  ): Promise<BatchPricing> {
    const { provider, model, models } = target;
    return this.pricing.resolveBatchPricing(
      model,
      provider.baseUrl,
      provider.kind,
      new Date(),
      listedTwinOf(models, provider, model),
    );
  }

  /** The submit-time snapshots (the batch rates the job is charged at, and the synchronous
   * rates its estimate is priced at, add-bridge-dashboard D4), the honest ceiling over the
   * batch one, and the job row's insert values. Pure of any write. A bridged attempt passes the
   * prices its cache step already read, with the lifetime its item carries; `/v1/batches` passes
   * neither and records no lifetime. */
  private async priceJob(
    agentId: string,
    target: ResolvedTarget,
    jobId: string,
    job: Pick<ParsedBatchSubmission, 'endpoint' | 'items'>,
    prepared?: PreparedAttempt,
  ): Promise<{ values: BatchJobInsert; ceiling: ReturnType<typeof computeCeiling> }> {
    const { decision, provider, model, batch } = target;
    const { snapshot, syncSnapshot, maxOutputTokens } =
      prepared?.pricing ?? (await this.resolvePricing(target));
    // Judged on each item's final markers, whatever submitted it (add-bridge-cache-policy D6):
    // a `/v1/batches` item and a bridged one reserve by one rule.
    const ceiling = computeCeiling(
      job.items.map((i) => ({
        chars: i.chars,
        maxOutputTokens: i.maxOutputTokens,
        writesAt1h: writesAtOneHour(batch.limits.cacheLevers, i.request),
      })),
      batchRateOf(snapshot),
      maxOutputTokens,
    );
    return {
      ceiling,
      values: {
        id: jobId,
        agentId,
        providerId: provider.id,
        modelId: model.id,
        tierAssigned: decision.tierKey,
        endpoint: job.endpoint,
        protocol: provider.protocol,
        providerKind: provider.kind,
        itemCount: job.items.length,
        estimatedInputTokens: ceiling.estimatedInputTokens,
        priceMode: 'batch',
        inputPriceSnapshot: snapshot?.inputPricePer1m ?? null,
        outputPriceSnapshot: snapshot?.outputPricePer1m ?? null,
        cacheReadPriceSnapshot: snapshot?.cacheReadPricePer1m ?? null,
        cacheWritePriceSnapshot: snapshot?.cacheWritePricePer1m ?? null,
        cacheWrite1hPriceSnapshot: snapshot?.cacheWrite1hPricePer1m ?? null,
        // The rate's provenance travels with it (add-bridge-cache-policy): a computed
        // rate keeps its label and the page that documents the rule, fixed here.
        cacheWrite1hBasis: snapshot?.cacheWrite1hBasis ?? null,
        cacheWrite1hBasisUrl:
          snapshot?.cacheWrite1hBasis != null ? DOCUMENTED_1H_WRITE_RULE.url : null,
        priceVersionId: snapshot?.priceVersionId ?? null,
        priceSource: snapshot?.source ?? null,
        // Beside them, the same model's synchronous price, for every job whoever submitted it:
        // unknown stays null, and it prices no ceiling and no cost.
        syncInputPriceSnapshot: syncSnapshot?.inputPricePer1m ?? null,
        syncOutputPriceSnapshot: syncSnapshot?.outputPricePer1m ?? null,
        syncCacheReadPriceSnapshot: syncSnapshot?.cacheReadPricePer1m ?? null,
        syncCacheWritePriceSnapshot: syncSnapshot?.cacheWritePricePer1m ?? null,
        syncCacheWrite1hPriceSnapshot: syncSnapshot?.cacheWrite1hPricePer1m ?? null,
        syncPriceSource: syncSnapshot?.source ?? null,
        reservedCeilingMicros: ceiling.kind === 'bounded' ? ceiling.micros : null,
        completionWindowMs: batch.limits.completionWindowMs,
        ...(prepared !== undefined ? { cacheTtl: prepared.cacheTtl } : {}),
      },
    };
  }

  /**
   * The items as THIS job's target will send them (add-reasoning-effort-mapping): each item's
   * reasoning effort mapped for the target provider's wire family and the model's resolved levels,
   * from the item's original request, so a bridged hop to another vendor maps on its own levels.
   * Inline batches, bridge claims and bridge hops all reach their one `batch.submit` here. One
   * outcome is counted per item that carried an effort (an item with none moves nothing); the
   * caller's request objects are never mutated.
   */
  private itemsForTarget(
    target: ResolvedTarget,
    items: ParsedBatchSubmission['items'],
  ): { customId: string; request: NormalizedRequest }[] {
    const family = effortFamilyOf(target.provider.protocol);
    const levels = effortLevelsFor(
      family,
      resolveModelReasoningLevels(target.model, target.provider),
    );
    return items.map((i) => {
      const mapped = retagReasoningEffort(i.request, family, levels, {
        fitSameFamily: effortFitsSameFamily(target.provider.protocol),
      });
      if (mapped.outcome !== undefined) this.metrics?.recordReasoningEffort(mapped.outcome);
      return { customId: i.customId, request: mapped.ir };
    });
  }

  /**
   * Steps (2) to (4) of the D6 order, after the row exists: the atomic check-and-reserve, the
   * upstream create, and the persisted id. Shared by `/v1/batches` and the bridge, so neither
   * can reserve, release or persist differently; every bridged difference is a branch on
   * `opts.bridged`, which `/v1/batches` never passes.
   */
  private async reserveAndCreate(
    principal: Principal,
    agentId: string,
    target: ResolvedTarget,
    row: BatchJobRow,
    job: Pick<ParsedBatchSubmission, 'endpoint' | 'items'>,
    ceiling: ReturnType<typeof computeCeiling>,
    opts: {
      signal?: AbortSignal | undefined;
      bridged?: BridgedAttempt;
      /** What provider admission holds for this job (add-batch-admission-limits D5), or null when
       * there is none. Required, so no caller of this shared tail can forget to pass it. */
      hold: AdmissionHold | null;
    },
  ): Promise<BatchJobRow> {
    const { model, batch } = target;
    const jobId = row.id;
    const bridge = opts.bridged?.submission;

    // A refusal before the create removes the row, so the job never existed for its caller. A
    // bridged row may have waiters attached, so they are told at once instead of waiting for
    // their next re-read of a row that is gone (design D5, *The vanished row*).
    const refuse = async (): Promise<void> => {
      await this.db.batchJobs.discard(principal, jobId);
      if (bridge !== undefined) {
        bridge.onDiscarded();
        this.wake?.publish({ jobId, kind: 'discarded' });
      }
      // The job never existed for its caller: its hold is released as unused, after the waiters
      // are told (add-batch-admission-limits D5), so a slow counter never delays them.
      await this.releaseHold(opts.hold, 'unused', jobId);
    };

    // (2) The atomic check-and-reserve, under the SAME fail mode as a request (D8/D20).
    let reserved = false;
    try {
      if (ceiling.kind === 'bounded') {
        // Keyed on the row's recorded instant — the one its release and the
        // reconciliation use — never on a second clock read (fix-batch-reservation-period).
        const r = await this.budgets.reserveForBatch(
          principal,
          agentId,
          row.submittedAt,
          ceiling.micros,
        );
        if (r.outcome === 'rejected') {
          await refuse();
          throw batchBudgetBlocked(r.hit, ceiling.micros);
        }
        reserved = r.outcome === 'reserved';
      } else if (await this.budgets.hasBlockBudget(principal, agentId)) {
        await refuse();
        throw batchError(
          'batch_unbounded',
          ceiling.reason === 'unknown_rate'
            ? 'no batch rate is known for this model'
            : 'an item has no max_tokens and the model has no known output cap',
        );
      }
    } catch (err) {
      if (err instanceof BudgetEnforcementUnavailableError) {
        await refuse();
        throw budgetEnforcementUnavailable();
      }
      throw err;
    }

    // The reservation is decided: nothing can refuse this job from here on.
    bridge?.onReserved?.();

    // (3) The upstream create, the job id as the idempotency key where honoured.
    let result;
    try {
      result = await batch.submit(
        {
          items: this.itemsForTarget(target, job.items),
          model: model.externalModelId,
          jobId,
          // Configured `anthropic-beta` values ride a bridged 1-hour item's create and no other
          // call (add-bridge-cache-policy D8). A client's own header is never read.
          ...(bridge !== undefined && row.cacheTtl === '1h' && bridge.cache.betaHeaders.length > 0
            ? { betaHeaders: bridge.cache.betaHeaders }
            : {}),
          ...this.retentionInput(row.id, bridge !== undefined),
        },
        opts.signal !== undefined ? { signal: opts.signal } : undefined,
      );
    } catch (err) {
      // The upstream ANSWERED with a rejection: definitive — fail the row, release.
      if (err instanceof ProviderError && err.status !== undefined) {
        try {
          // add-bridge-fallback (D3, D6): a bridged rejection is an attempt outcome like any other.
          // When the walk continues, the SAME write that fails the row stamps it hop-due, so no
          // lookup ever sees a failed row whose claim is open and takes it for new work.
          const walking =
            opts.bridged !== undefined &&
            (await this.walksAfterRejection(principal, row, err, opts.bridged));
          const failed = await this.db.batchJobs.fail(
            principal,
            jobId,
            BATCH_KIND_OF[err.kind],
            walking ? { hopDue: true } : undefined,
          );
          if (reserved) {
            await this.budgets.releaseForBatch(
              principal,
              agentId,
              row.submittedAt,
              ceiling.kind === 'bounded' ? ceiling.micros : 0,
            );
          }
          if (opts.bridged !== undefined && bridge !== undefined) {
            // The store refuses the stamp for an owner's cancel or a released claim recorded since
            // the row was read, so the row itself says whether the walk goes on. Its waiter hops;
            // nothing is recorded and the claim stays open.
            if (walking && failed !== null && failed.bridgeHopDueAt !== null) {
              await this.leaveHopDue(principal, failed, opts.bridged);
              return failed;
            }
            await this.endRejectedBridgedCreate(principal, failed, row, err, opts.bridged);
            // The caller's own client (and every waiter the wake reaches) gets the status, type
            // and message `/v1/batches` gives this kind, with `x-should-retry` set by kind and,
            // for a transient kind, the bridge's fixed `Retry-After`, never the upstream's.
            throw bridgedItemError(err, { retryAfterS: bridge.retryAfterS });
          }
          throw providerErrorToProxy(err);
        } finally {
          // The provider ANSWERED the create with a refusal, so the job holds no queue share:
          // its gauge holds are released and its window events are KEPT, because the provider
          // may have counted the attempt. Whatever follows (the walk's hop, the turn's end, the
          // thrown error) or fails first, the release is made (add-batch-admission-limits D5).
          await this.releaseHold(opts.hold, 'rejected', jobId);
        }
      }
      // Ambiguous — a network fault after the request left, a first-byte timeout,
      // a caller abort: the upstream may hold the job. The row stays `submitting`
      // for the reconciler (D6); nothing is released on a guess (D21).
      this.logger.warn(
        `batch ${jobId} submission outcome unknown (${err instanceof Error ? err.constructor.name : 'unknown'}); left for reconciliation`,
      );
      // A bridged job is committed and reconciles; its waiter keeps waiting on the row and the
      // client's retry attaches to it, so the unknown outcome is not an error to its caller.
      if (bridge !== undefined) return row;
      if (err instanceof CallCancelledError) {
        throw serviceUnavailable('batch submission interrupted; the job will be reconciled');
      }
      throw toProxyError(err);
    }

    // (4) The upstream id, persisted. A bridged create that outlived the poller's submitting
    // grace may already be `submission_unknown`; its id is the create's OWN answer, not a
    // match, so it is adopted from either state (design D9).
    const updated = await this.db.batchJobs.update(
      principal,
      jobId,
      {
        status: result.status ?? 'validating',
        upstreamBatchId: result.upstreamId,
        resultsExpireAt: result.resultsExpireAt,
      },
      {
        whenStatusIn: bridge !== undefined ? ['submitting', 'submission_unknown'] : ['submitting'],
      },
    );
    return updated ?? row;
  }

  /**
   * What the create asks the provider to keep of the job's files (add-batch-admission-limits D11,
   * D12), as the plain numbers `BatchSubmitInput` carries; only the OpenAI seam writes them, and a
   * seam with no file plane ignores them. Each is absent when its knob is `0` (the provider's own
   * default applies) and all are absent without the runtime, so such a create is the bytes sent
   * before this change.
   *
   * - The input file's expiry, for every job.
   * - The output file's expiry, for a BRIDGED job only: a `/v1/batches` caller expects its results
   *   for as long as the provider keeps them.
   * - The bound on the one delete after a rejected create, and the logging hook for its failure,
   *   when the delete is on. The hook gets an error class only, and logs it by job id.
   */
  private retentionInput(
    jobId: string,
    bridged: boolean,
  ): Pick<
    BatchSubmitInput,
    | 'inputExpiresAfterS'
    | 'outputExpiresAfterS'
    | 'rejectedDeleteTimeoutMs'
    | 'onInputDeleteFailure'
  > {
    const rt = this.upstream;
    if (rt === undefined) return {};
    return {
      ...(rt.inputExpiresS > 0 ? { inputExpiresAfterS: rt.inputExpiresS } : {}),
      ...(bridged && rt.outputExpiresS > 0 ? { outputExpiresAfterS: rt.outputExpiresS } : {}),
      ...(rt.deleteInputFile
        ? {
            rejectedDeleteTimeoutMs: rt.cleanupTimeoutMs,
            onInputDeleteFailure: (errorClass: string): void => {
              this.logger.warn(`batch ${jobId} uploaded input file not deleted (${errorClass})`);
            },
          }
        : {}),
    };
  }

  /**
   * Whether the walk continues from a create the upstream rejected (add-bridge-fallback D3,
   * D4): the kind describes the entry, a reserved entry exists above this one in the CURRENT
   * stored chain, and enough of the turn's total remains. A chain that cannot be read ends the
   * turn here, exactly as a rejected create did before the walk.
   */
  private async walksAfterRejection(
    principal: Principal,
    row: BatchJobRow,
    err: ProviderError,
    bridged: BridgedAttempt,
  ): Promise<boolean> {
    const outcome = rejectedOutcome(row, err);
    const position = row.bridgeEntryPosition;
    // A kind that describes the request needs no read of the chain.
    if (!isWalkTrigger(outcome) || position === null) return false;
    try {
      const { snapshot } = await loadRoutingSnapshot(this.db, principal);
      const tier = snapshot.tiers.find((t) => t.key === row.tierAssigned);
      const entries = tier === undefined ? [] : (snapshot.entriesByTierId.get(tier.id) ?? []);
      const { turnTotalMs, hopMinRemainingMs } = bridged.submission.walk;
      return (
        decideTurnStep({
          outcome,
          hasNextEntry: nextBatchReservedEntry(entries, position) !== null,
          remainingMs: turnDeadlineOf(bridged.turnStart, turnTotalMs).getTime() - Date.now(),
          minRemainingMs: hopMinRemainingMs,
        }) === 'hop_due'
      );
    } catch (readErr) {
      this.logger.warn(
        `batch ${row.id}: the walk could not be judged after a rejected create (${
          readErr instanceof Error ? readErr.constructor.name : typeof readErr
        })`,
      );
      return false;
    }
  }

  /** A rejected create the walk follows: its claim stays open and hop-due, its tier's drain hint
   * covers it until the turn's deadline (add-bridge-fallback D4), and its waiters are woken so
   * the one that holds the request hops at once. */
  private async leaveHopDue(
    principal: Principal,
    failed: BatchJobRow,
    bridged: BridgedAttempt,
  ): Promise<void> {
    if (failed.tierAssigned !== null) {
      try {
        await this.db.bridge.raiseDrainHint(
          principal,
          failed.tierAssigned,
          turnDeadlineOf(bridged.turnStart, bridged.submission.walk.turnTotalMs),
        );
      } catch (err) {
        // The hint already covers the claim's own window; the turn is left as it is.
        this.logger.warn(
          `batch ${failed.id}: could not raise the drain hint (${
            err instanceof Error ? err.constructor.name : typeof err
          })`,
        );
      }
    }
    this.wake?.publish({ jobId: failed.id, kind: 'finished' });
  }

  /**
   * A bridged create the upstream rejected, with no walk left (design D9, D15;
   * add-bridge-fallback D10): the row is already failed and the reservation released. It ends the
   * turn: its rows are written (the parent not billed, since the upstream refused the job, with the
   * earlier attempts' trail), then it is announced and counted; its claim is closed, so the next
   * retry is new, capped work, and every attached waiter is woken. The poller never sweeps a row
   * that failed on create, so nothing else would.
   *
   * `failed` is null when another transition had ended the row first. That one ended the turn, so
   * only the insert-once row is offered here.
   */
  private async endRejectedBridgedCreate(
    principal: Principal,
    failed: BatchJobRow | null,
    row: BatchJobRow,
    err: ProviderError,
    bridged: BridgedAttempt,
  ): Promise<void> {
    const outcome: BridgedOutcome = {
      status: 'error',
      kind: err.kind,
      ...(err.status !== undefined ? { errorStatus: err.status } : {}),
      ...(err.providerMessage !== undefined ? { providerMessage: err.providerMessage } : {}),
      ...(err.requestId !== undefined ? { requestId: err.requestId } : {}),
      ...(err.markers !== undefined ? { markers: err.markers } : {}),
      billed: false,
    };
    if (failed === null) {
      await recordBridgedJobOutcome(this.db, row, outcome);
    } else {
      const { walk, turnEnd } = bridged.submission;
      const reason = await attemptTurnOutcome(this.db, failed, rejectedOutcome(failed, err), {
        minRemainingMs: walk.hopMinRemainingMs,
        turnDeadline: () => Promise.resolve(turnDeadlineOf(bridged.turnStart, walk.turnTotalMs)),
      });
      await concludeTurn(turnEnd, {
        principal,
        final: failed,
        reason,
        parent: { source: 'outcome', outcome },
      });
    }
    const jobId = (failed ?? row).id;
    await this.db.bridge.closeClaim(principal, jobId);
    this.wake?.publish({ jobId, kind: 'finished' });
  }

  /** ONE explicit decision through the shared resolver (D3, task 3.2); a tier
   * resolves to its primary (or, for a bridged attempt, the reserved entry at
   * `entryPosition`); the provider must carry the batch seam. */
  private async resolveTarget(
    principal: Principal,
    modelField: string,
    entryPosition?: number,
  ): Promise<ResolvedTarget> {
    const candidate = await this.resolveCandidate(principal, modelField, entryPosition);
    if ('refusal' in candidate) throw candidate.refusal;
    if ('unbuildable' in candidate) throw serviceUnavailable(candidate.unbuildable.message);
    if (candidate.batch === undefined) throw batchError('batch_not_supported');
    return { ...candidate, batch: candidate.batch };
  }

  /**
   * Pre-flight of ONE reserved entry for a bridged request (add-batch-bridge D8.5,
   * add-bridge-fallback D2): resolves it exactly as the submission would (the same resolver, in
   * batch mode; the entry at `entryPosition`, else the first reserved one) and answers why it
   * cannot serve the request, or null when it can, so a doomed request is refused in
   * milliseconds instead of after hours. It reads only: no row, no reservation, no upstream call.
   */
  async preflight(
    principal: Principal,
    modelField: string,
    item: PreflightItem & { readonly entryPosition?: number },
  ): Promise<EntryRefusal | null> {
    const candidate = await this.resolveCandidate(principal, modelField, item.entryPosition);
    if ('refusal' in candidate) return { reason: 'unroutable', error: candidate.refusal };
    if ('unbuildable' in candidate) {
      const error = serviceUnavailable(candidate.unbuildable.message);
      // A host that does not resolve may resolve on the next try: no later entry buys a job.
      if (candidate.unbuildable.unresolvable) throw error;
      return { reason: 'unbuildable', error };
    }
    const { batch } = candidate;
    if (batch === undefined) return { reason: 'no_seam' };
    // The cap and rates the batch ceiling uses: exact catalog row, else the native family's.
    const { snapshot, maxOutputTokens } = await this.resolvePricing(candidate);
    const reason = entryRefusalOf({ limits: batch.limits, request: item.request, maxOutputTokens });
    if (reason !== null) return { reason };
    // The submission would refuse an unbounded ceiling under a `block` budget only after its row
    // existed; a walk has to know before, so this entry can be passed over.
    const ceiling = computeCeiling(
      [
        {
          chars: item.chars,
          maxOutputTokens: outputCapOf(item.request),
          writesAt1h: writesAtOneHour(batch.limits.cacheLevers, item.request),
        },
      ],
      batchRateOf(snapshot),
      maxOutputTokens,
    );
    if (ceiling.kind === 'unbounded' && (await this.blockBudgetApplies(principal, item.agentId))) {
      return { reason: 'unbounded' };
    }
    return null;
  }

  /**
   * Walks reserved entries in order (add-bridge-fallback D2): the first serviceable position, or
   * the FIRST position's own refusal when none is, so a tier with one reserved entry refuses
   * exactly as it did before the walk. For a first attempt, a route refusal at the first position
   * (the tier's first reserved entry is a batch-priced twin, or the chain no longer holds it) is
   * thrown as it is, never walked past; anywhere else such an entry is passed over.
   */
  async preflightEntries(principal: Principal, walk: PreflightWalk): Promise<PreflightWalkResult> {
    let first: EntryRefusal | null = null;
    for (const [index, position] of walk.positions.entries()) {
      const refusal = await this.preflight(principal, walk.modelField, {
        agentId: walk.agentId,
        request: walk.request,
        chars: walk.chars,
        entryPosition: position,
      });
      if (refusal === null) return { position };
      if (index === 0) {
        if (walk.firstAttempt && refusal.reason === 'unroutable') throw refusal.error;
        first = refusal;
      }
    }
    return { refusal: first };
  }

  /** Whether a `block` budget applies to this agent, under the reservation's own fail mode. */
  private async blockBudgetApplies(principal: Principal, agentId: string): Promise<boolean> {
    try {
      return await this.budgets.hasBlockBudget(principal, agentId);
    } catch (err) {
      if (err instanceof BudgetEnforcementUnavailableError) throw budgetEnforcementUnavailable();
      throw err;
    }
  }

  /** The resolved route, provider, model and adapter; `batch` is undefined when the provider
   * carries no seam (a caller decides whether that is a refusal), and a route that cannot be
   * resolved, or a provider no adapter can be built for, answers its cause as a value. */
  private async resolveCandidate(
    principal: Principal,
    modelField: string,
    entryPosition?: number,
  ): Promise<
    | (Omit<ResolvedTarget, 'batch'> & { readonly batch: BatchAdapter | undefined })
    | { readonly refusal: ProxyError }
    | { readonly unbuildable: AdapterBuildError }
  > {
    const { snapshot, models } = await loadRoutingSnapshot(this.db, principal);
    // add-bridge-fallback: a position names an entry of a TIER. A name an owned model has come
    // to answer to (a collision that appeared mid-turn) would select that model whatever the
    // position, so it is refused instead of submitted somewhere the chain never named.
    if (entryPosition !== undefined && explicitTierOf(snapshot, modelField)?.kind !== 'tier') {
      return { refusal: routeError({ error: 'unresolved_target' }) };
    }
    // No headers: the tier header and every smart layer are outside the batch
    // path by construction (invariant 1); `auto` was refused by the ingress.
    // `mode: 'batch'` is not cosmetic: the resolver's SYNCHRONOUS composition
    // excludes batch-reserved entries, so reusing it here would refuse a wholly
    // reserved tier with `batch_reserved_tier` — the one configuration a batch is
    // entitled to use (that kind is what a synchronous request gets for it).
    // It also selects the single never-promoted candidate (add-batch-mode-routing D3),
    // or the reserved entry a bridged attempt asks for by position (add-bridge-fallback).
    const decision = resolveRoute(snapshot, {
      modelField,
      headers: {},
      mode: 'batch',
      ...(entryPosition !== undefined ? { batchEntryPosition: entryPosition } : {}),
    });
    if (isRouteError(decision)) return { refusal: routeError(decision) };
    const provider = await this.db.providers.findById(principal, decision.providerId);
    const model = models.find((m) => m.id === decision.modelId);
    if (provider === null || model === undefined) {
      return { refusal: routeError({ error: 'unresolved_target' }) };
    }
    let config: ProviderConfig;
    try {
      config = await this.builder.buildConfig(principal, provider, {
        defaultMaxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
        bounds: {
          firstByteTimeoutMs: provider.firstByteTimeoutMs ?? this.rt.firstByteTimeoutMs,
          idleTimeoutMs: provider.idleTimeoutMs ?? this.rt.idleTimeoutMs,
          streamEventTimeoutMs: this.rt.streamEventTimeoutMs,
        },
      });
    } catch (err) {
      if (err instanceof AdapterBuildError) return { unbuildable: err };
      throw err;
    }
    const adapter = this.factory(config);
    const tier = snapshot.tiers.find((t) => t.key === decision.tierKey);
    return {
      decision,
      provider,
      model,
      models,
      adapter,
      batch: this.counted(
        spanned(adapter.batch, provider.name, this.refusalSink(provider.name)),
        principal,
        provider.id,
      ),
      entries: tier === undefined ? [] : (snapshot.entriesByTierId.get(tier.id) ?? []),
    };
  }

  /** The DASHBOARD's view: every job the OWNER holds, scoped through the seam
   * (invariant 5). Another tenant's id is null, indistinguishable from missing. */
  getForOwner(principal: Principal, id: string): Promise<BatchJobRow | null> {
    return this.db.batchJobs.findById(principal, id);
  }

  /** The agent-key plane sees an agent's OWN jobs: owner-scoped through the seam,
   * then narrowed to the submitting agent. */
  async get(principal: Principal, agentId: string | null, id: string): Promise<BatchJobRow | null> {
    const row = await this.getForOwner(principal, id);
    if (row === null || row.agentId !== agentId) return null;
    return row;
  }

  /** One bridged turn's attempts, in attempt order (add-bridge-fallback D14), owner-scoped
   * through the seam: another tenant's turn id, and a `/v1/batches` job's id, select nothing. */
  listTurnForOwner(principal: Principal, turnId: string): Promise<BatchJobTurnRow[]> {
    return this.db.bridge.listTurn(principal, turnId);
  }

  /** The dashboard's listing: active jobs first, then terminal newest-first, over
   * the whole owner. `active` returns only the live rows (the band's read). */
  async listForOwner(
    principal: Principal,
    query: { limit: number; cursor?: string; active?: boolean; origin?: BatchJobOrigin },
  ): Promise<BatchListPage> {
    const origin = query.origin !== undefined ? { origin: query.origin } : {};
    if (query.active === true) {
      return { rows: await this.db.batchJobs.listActive(principal, origin), nextCursor: null };
    }
    const cursor = query.cursor !== undefined ? decodeBatchJobsCursor(query.cursor) : null;
    if (query.cursor !== undefined && cursor === null) {
      throw new UnprocessableEntityException('invalid cursor');
    }
    return this.db.batchJobs.list(principal, {
      limit: query.limit,
      ...(cursor !== null ? { cursor } : {}),
      ...origin,
    });
  }

  async list(
    principal: Principal,
    agentId: string | null,
    query: { limit: number; after?: string },
  ): Promise<BatchListPage> {
    if (agentId === null) return { rows: [], nextCursor: null };
    let cursor;
    if (query.after !== undefined) {
      const encoded = await this.db.batchJobs.cursorForJob(principal, query.after);
      cursor = encoded !== null ? (decodeBatchJobsCursor(encoded) ?? undefined) : undefined;
      if (cursor === undefined)
        throw batchError('batch_not_found', 'the after cursor names no batch');
    }
    const page = await this.db.batchJobs.list(principal, {
      limit: query.limit,
      agentId,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    return { rows: page.rows, nextCursor: page.nextCursor };
  }

  /**
   * Cancel (task 3.6 / 4.6, the request side): a terminal job is a no-op; a job
   * with no upstream id yet records the intent for the reconciler (D6); otherwise
   * the upstream is asked and the job holds `cancelling` until the poller has
   * settled what ran (D21).
   */
  cancel(
    principal: Principal,
    agentId: string | null,
    id: string,
  ): Promise<{ row: BatchJobRow; changed: boolean }> {
    return this.cancelJob(principal, () => this.get(principal, agentId, id));
  }

  /** The dashboard's cancel: the same transition, scoped to the owner. */
  cancelForOwner(
    principal: Principal,
    id: string,
  ): Promise<{ row: BatchJobRow; changed: boolean }> {
    return this.cancelJob(principal, () => this.getForOwner(principal, id));
  }

  private async cancelJob(
    principal: Principal,
    load: () => Promise<BatchJobRow | null>,
  ): Promise<{ row: BatchJobRow; changed: boolean }> {
    const row = await load();
    if (row === null) throw batchError('batch_not_found');
    const id = row.id;
    const status = row.status as BatchJobStatus;
    if (isBatchJobTerminal(status)) return { row, changed: false };
    if (row.upstreamBatchId === null) {
      const updated = await this.db.batchJobs.update(principal, id, { cancelRequested: true });
      return { row: updated ?? row, changed: true };
    }
    if (status === 'cancelling') {
      // A bridged attempt the lane is cancelling at its deadline carries no cancel request, and an
      // owner's cancel of it must still end the turn (add-bridge-fallback D7): record the intent.
      // The lane already asks the upstream to stop.
      if (row.origin !== 'bridge' || row.cancelRequested) return { row, changed: false };
      const updated = await this.db.batchJobs.update(principal, id, { cancelRequested: true });
      return { row: updated ?? row, changed: true };
    }
    if (row.bridgeEchoUnverified) {
      // A bridged id adopted by MATCH is not proof of identity until its `custom_id` echo
      // verifies: it may be another tenant's, or another client's, one-item batch on a shared
      // upstream key. So NO upstream call, through any door. The cancel is recorded and never
      // closes or reopens the job's claim; the upstream job runs to its end, is settled only if
      // its echo verifies, and is never delivered (add-batch-bridge, design D10, U5 A2).
      const updated = await this.db.batchJobs.update(principal, id, { cancelRequested: true });
      return { row: updated ?? row, changed: true };
    }
    const provider = await this.db.providers.findById(principal, row.providerId);
    if (provider === null) {
      // The poller fails a provider-less job (`provider_missing`); record the intent.
      const updated = await this.db.batchJobs.update(principal, id, { cancelRequested: true });
      return { row: updated ?? row, changed: true };
    }
    const batch = await this.batchFor(principal, provider);
    try {
      await batch.cancel(row.upstreamBatchId);
    } catch (err) {
      // The provider refused the cancel (batch cancellation is off for the account): the owner is
      // told so, with the refusal's own public error, and NOTHING is recorded. On a bridged job an
      // open claim carrying `cancel_requested` is the owner's cancel, which would answer every
      // waiter `502 batch_failed` while the provider, having refused, runs the job to its end and
      // charges for it. A refusal is a typed outcome of the seam, not a `ProviderError`, so it is
      // caught first. No Redis is read here: an owner's cancel is never paused by the poller's
      // marker (fix-openrouter-batch-visibility-lag D7, D8).
      if (err instanceof BatchCancelRefusedError) throw batchError('batch_cancel_refused');
      if (err instanceof ProviderError) throw providerErrorToProxy(err);
      throw toProxyError(err);
    }
    const updated = await this.db.batchJobs.update(
      principal,
      id,
      { status: 'cancelling', cancelRequested: true },
      { whenStatusIn: ['validating', 'in_progress', 'finalizing'] },
    );
    return { row: updated ?? row, changed: true };
  }

  /**
   * The seam for an EXISTING job's provider (cancel, results, and the poller's
   * calls). Built from the SERVICING predicate, not the submission one
   * (add-batch-mode-routing task 1.2): `createProviderAdapter` derives
   * `deps.batch` from `batchFactoryFor` unless a factory is supplied, so once
   * submission eligibility narrowed it would have stripped the seam from here
   * too — and a job whose seam has vanished can never be polled to a terminal
   * state, so it holds its budget reservation for the rest of the window (the
   * poller releases nothing on a failure) and its paid-for results become
   * unreadable. Injecting the servicing factory is what keeps "drain, never
   * strand" true across an eligibility change.
   *
   * The seam is selected by PURPOSE, not by rewriting the config's `kind`. An
   * earlier cut overrode `kind` with the job's recorded value for fidelity; that
   * is both redundant — the servicing predicate already admits what submission
   * refuses — and harmful, because `kind` also drives connect-time SSRF and
   * credential resolution, so rewriting it changes semantics well beyond the
   * seam (a loopback provider stops being reachable). The live row remains the
   * truth for how to TALK to the provider; the purpose decides only whether a
   * batch seam is attached.
   */
  async batchFor(principal: Principal, provider: ProviderRow): Promise<BatchAdapter> {
    let config: ProviderConfig;
    try {
      config = await this.builder.buildConfig(principal, provider, {
        defaultMaxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
        bounds: {
          firstByteTimeoutMs: provider.firstByteTimeoutMs ?? this.rt.firstByteTimeoutMs,
          idleTimeoutMs: provider.idleTimeoutMs ?? this.rt.idleTimeoutMs,
          streamEventTimeoutMs: this.rt.streamEventTimeoutMs,
        },
      });
    } catch (err) {
      if (err instanceof AdapterBuildError) throw serviceUnavailable(err.message);
      throw err;
    }
    const adapter = this.factory(config, { batchPurpose: 'servicing' });
    if (adapter.batch === undefined) throw batchError('batch_not_supported');
    return this.counted(
      spanned(adapter.batch, provider.name, this.refusalSink(provider.name)),
      principal,
      provider.id,
    );
  }

  /**
   * Composes the admission gate's call counter over an observed seam (add-batch-admission-limits
   * D10): for a family whose profile says every call counts (Anthropic's limit is requests a minute
   * to ALL of its batch endpoints) and only while its `requests` cap is set, each `status`,
   * `results`, `list` and `cancel` is noted as one event on the provider's window, fire-and-forget,
   * so a poll is never gated, delayed or refused by it. `batchFor` and `resolveCandidate` are the
   * only places a seam is built, so every call a job makes after its create goes through here: the
   * poller, a delivery, the sweeps, a cancel, and the walk's hop. The create is not counted (the
   * reserve added its event). The seam comes back UNCHANGED, with no Redis call, without the gate,
   * with it off, with no cap, for a family that does not ask, and for a principal that is not a
   * user (the counter's key is the owner's id, and counting is a courtesy that never throws).
   */
  private counted(batch: BatchAdapter, principal: Principal, providerId: string): BatchAdapter;
  private counted(
    batch: BatchAdapter | undefined,
    principal: Principal,
    providerId: string,
  ): BatchAdapter | undefined;
  private counted(
    batch: BatchAdapter | undefined,
    principal: Principal,
    providerId: string,
  ): BatchAdapter | undefined {
    if (batch === undefined || this.admission === undefined || principal.kind !== 'user') {
      return batch;
    }
    return this.admission.countCalls(batch, { ownerUserId: principal.userId, providerId });
  }

  /** What a seam call the provider answers with a rate limit is counted by (D15), or nothing
   * without the registry. The provider label is the provider's display name. */
  private refusalSink(provider: string): ((op: BatchSeamOp) => void) | undefined {
    return this.metrics === undefined
      ? undefined
      : (op) => this.metrics?.recordBatchProviderRefusal(provider, op);
  }

  /**
   * The results pass-through (add-batch-inference D2/D25, task 4.5). polyrouter
   * stores nothing: the lines are streamed FROM the upstream, translated per item
   * into the caller's protocol, and pass through memory only.
   *
   * The read is refused BEFORE any upstream call when the job is not terminal
   * (409) or its retention deadline has passed (410) — so the caller's own
   * envelope carries the reason. Everything after the first line is the stream's
   * problem, and the caller renders a terminal error object rather than a silent
   * truncation.
   */
  async results(
    principal: Principal,
    agentId: string | null,
    id: string,
    signal?: AbortSignal,
  ): Promise<{ job: BatchJobRow; lines: AsyncGenerator<string> }> {
    const job = await this.get(principal, agentId, id);
    if (job === null) throw batchError('batch_not_found');
    if (!isBatchJobTerminal(job.status as BatchJobStatus)) throw batchError('batch_not_ready');
    if (job.upstreamBatchId === null) {
      // Nothing was ever created upstream (a lost submission): there is nothing to
      // read, and saying so is honest where a 404 would suggest a wrong id.
      throw batchError('batch_results_expired', 'this batch never reached the provider');
    }
    if (job.bridgeEchoUnverified) {
      // An id adopted by match whose echo never verified may name a stranger's batch: it is
      // never streamed to a caller. Answered exactly as for a job that never reached the
      // provider, with NO upstream call (add-batch-bridge, design D10).
      throw batchError('batch_results_expired', 'this batch never reached the provider');
    }
    if (job.resultsExpireAt !== null && job.resultsExpireAt.getTime() <= Date.now()) {
      throw batchError('batch_results_expired');
    }
    const provider = await this.db.providers.findById(principal, job.providerId);
    if (provider === null) throw batchError('batch_results_expired', 'the provider was removed');
    const batch = await this.batchFor(principal, provider);
    const upstreamId = job.upstreamBatchId;
    const client = getAdapter(
      protocolForEndpoint(job.endpoint) === 'anthropic' ? 'anthropic' : 'openai',
    );
    async function* lines(): AsyncGenerator<string> {
      for await (const outcome of batch.results(
        upstreamId,
        signal !== undefined ? { signal } : undefined,
      )) {
        yield `${JSON.stringify(resultLine(job!, outcome, client))}\n`;
      }
    }
    return { job, lines: lines() };
  }

  /** The client-facing object; the external model id is looked up owner-scoped
   * (the row keeps the internal id, so a deleted model falls back to it). */
  async render(principal: Principal, row: BatchJobRow): Promise<Record<string, unknown>> {
    const model = await this.db.models.findById(principal, row.modelId);
    return renderBatchObject(row, model?.externalModelId ?? row.modelId);
  }
}
