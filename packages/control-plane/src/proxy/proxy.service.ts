import type { AgentCalibrationAttachment } from '../auth/agent-key.guard';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import {
  ATTEMPT_FAILURES_MAX,
  contextSizeCode,
  readThinkingControl,
  readWireOutputLimit,
  ROUTE_CAPABILITIES,
  type AttemptFailureEntry,
  type AutoThinkingEffort,
  type ModelListing,
  type RouteCapability,
  type RouteClamp,
  type RouteDeferral,
  type RouteLeg,
  type RouteLegEnd,
  type RouteLegName,
} from '@polyrouter/shared';
import { ThinkingTraceCollector } from './thinking-trace';
import {
  autoThinkingFor,
  hasClientThinkingControl,
  type AgentThinkingPolicy,
} from './auto-thinking';
import {
  AUTO_ALIAS,
  PERSISTENCE_PORT,
  deriveModelKey,
  isWhollyBatchReserved,
  type ModelRow,
  type PersistencePort,
  type Principal,
  type ProviderRow,
  type RoutingSettingsValue,
  WORKLOAD_NONE,
} from '@polyrouter/shared/server';
import {
  BoundedBlockCollector,
  ProviderError,
  chainBillingEvidence,
  declaredStructuredOutput,
  explicitTierOf,
  listTierAliases,
  getAdapter,
  isRouteError,
  openStreamChain,
  participatingAsk,
  capabilityDemandOf,
  planDeliverability,
  effortQualifiesForRaise,
  imageLoadOf,
  raisedOutputTarget,
  replayBufferedStream,
  resolveRoute,
  resolveTarget,
  tierAskResolves,
  runBufferedChain,
  probePatienceOf,
  serializeClientRequest,
  shouldFallback,
  walkUnbilled,
  type AttemptBilling,
  type AttemptFailure,
  type BreakerAdmission,
  type BreakerOpenListener,
  type BreakerStateListener,
  type ChainAttempt,
  type CircuitBreaker,
  type ContentBlock,
  type NormalizedRequest,
  type NormalizedResponse,
  type ProtocolAdapter,
  type ProviderAdapter,
  type ProviderErrorKind,
  type RouteDecision,
  type RoutingSnapshot,
  type StructuralVerdict,
  type SemanticWorkloadVerdict,
  type WalkEnd,
  type WalkStopper,
  type WorkloadVerdict,
  UnsupportedRequestError,
  reportedReplyEnd,
} from '@polyrouter/data-plane';
import {
  AdapterBuildError,
  ProviderAdapterBuilder,
  type BuiltAdapterConfig,
} from '../providers/adapter-builder';
import {
  bridgeProtocolOf,
  type BridgeHandoff,
  type BridgeHook,
  type BridgeProtocol,
  CLIENT_TAG_HEADER,
} from '../bridge/bridge.types';
import { parseClientTag } from './client-tag';
import { attemptHealthHook, type AttemptHealthState } from './attempt-health';
import { keyPresetForRow } from '../subscription-presets/key-presets';
import { planUsageHook } from '../plan-usage/plan-usage-hook';
import { planUsageSourcesFor } from '../plan-usage/plan-usage-sources';
import {
  listedCapabilityClaim,
  loadPriceContext,
  toEffectiveCapabilities,
  toEffectivePrice,
} from '../pricing/model-price-context';
import {
  buildCatalog,
  listingFloors,
  narrowCatalog,
  type CatalogEntry,
  type CatalogFloors,
  type ModelLimits,
} from './models-catalog';
import type { ClientProtocol } from './proxy-errors';
import {
  BridgeRequired,
  badRequest,
  walkError,
  unsupportedParameter,
  budgetBlocked,
  budgetEnforcementUnavailable,
  routeError,
  serviceUnavailable,
} from './proxy-errors';
import {
  PROXY_ADAPTER_FACTORY,
  PROXY_BREAKER,
  PROXY_RUNTIME,
  type ProxyAdapterFactory,
  type ProxyRuntime,
} from './proxy.config';
import { CALIBRATION_RAILS, type CalibrationRails } from '../calibration/calibration.config';
import {
  ROUTING_CONFIG,
  autoLayerCapability,
  effectiveAutoLayers as computeEffectiveLayers,
  resolveThresholds,
  type RoutingConfig,
} from './routing.config';
import {
  RequestRecorder,
  type RecordedError,
  type RecordingContext,
  type RecordOutcome,
  type RequestCaptureState,
} from '../recording/request-recorder';
import {
  InflightRegistry,
  type InflightEntry,
  type InflightLabels,
} from '../inflight/inflight-registry';
import { BodyCaptureService } from '../body-capture/body-capture.service';
import { ProxyMetrics } from '../observability/proxy-metrics';
import {
  effortFamilyOf,
  effortFitsSameFamily,
  resolveModelReasoningLevels,
} from '../providers/reasoning-levels';
import { observeAdapter } from '../observability/observe-adapter';
import { TRACER_NAME } from '../observability/tracing';
import { loadRoutingSnapshot } from './routing-snapshot';
import { StructuralRouter } from './structural/structural-router';
import { SESSION_HEADER } from './sticky/conversation-key';
import { StickyRoutingStore } from './sticky/sticky-routing.store';
import { CascadeRouter, type CascadePlan } from './cascade/cascade-router';
import { SemanticRouter, type SemanticVerdict } from '../semantic/semantic-router';
import { WorkloadRouter } from './workload/workload-router';
import { SemanticClassifierService } from '../semantic/semantic-classifier.service';
import { DISABLED_LEARNING_GATE, type LearningGate } from '../semantic/classification-source';
import { resolveLearningEvidenceRevision } from '../semantic/learning-evidence';
import { NotificationProducers } from '../producers/notification-producers';
import { BudgetService, BudgetEnforcementUnavailableError } from '../budgets/budget-service';
import { SubscriptionOauthService } from '../subscription-oauth/subscription-oauth.service';

/** Per-chain-member recording metadata (parallel to the attempts). */
interface AttemptMeta {
  readonly providerId: string;
  readonly providerName: string;
  readonly modelId: string;
  /** The tier this member belongs to (its own — a cascade escalation chain mixes
   * strong + default members, so provenance is per-member, #14). */
  readonly tierKey: string | null;
  readonly providerBaseUrl: string | null;
  readonly providerKind: string;
  /** The serving provider's billing mode AT DISPATCH (stop-pricing-subscriptions D3/D13), captured
   * beside the kind from the same row so a row's kind, mode and recorded price source always agree
   * and an edit made mid-flight cannot write `included` against the wrong values. Priced for a
   * `custom` provider only; every other kind carries `per_token`. */
  readonly providerBillingMode: string;
  /** The serving provider's WIRE protocol — the upstream's, never the client's
   * (`Prepared.protocol`). Cost prices a cache write by it (add-batch-cache-pricing D5). */
  readonly providerProtocol: string;
  /** The model row's provider-listed context window (raise-output-limit-for-high-effort). */
  readonly listedContextWindow?: number | null;
  readonly model: Pick<
    ModelRow,
    | 'externalModelId'
    | 'inputPricePer1m'
    | 'outputPricePer1m'
    | 'isFree'
    | 'listedInputPricePer1m'
    | 'listedOutputPricePer1m'
    | 'listedCacheReadPricePer1m'
    | 'listedCacheWritePricePer1m'
    | 'listedIsFree'
  >;
}

/** A resolved fallback chain: lazy attempts + parallel recording metadata. */
interface Bundle {
  readonly attempts: ChainAttempt[];
  readonly meta: AttemptMeta[];
}

/** Per-walked-chain capacity annotations (add-output-cap-guardrails): the
 * plan-time deferral string plus a clamp string per EFFECTIVE attempt index.
 * Clamps are recorded only for attempts actually dispatched (`capacitySuffix`).
 *
 * The same facts ride as structure beside the strings (record-route-legs design
 * D5), so the route record and the reason are built from one plan: the request's
 * ask, every deferral by effective index, and every clamp's cap by effective
 * index. The strings are unchanged by it. */
export interface CapacityAnnotations {
  readonly deferred: string | null;
  readonly clampByIndex: ReadonlyMap<number, string>;
  /** The request's participating output ask, or null when it had none. */
  readonly ask: number | null;
  /** The deferrals `deferred` renders, by effective index (a member deferred for
   * both reasons appears twice, capability first). */
  readonly deferredList: readonly RouteDeferral[];
  /** The cap each clamped member is sent with, by effective index. */
  readonly clampTo: ReadonlyMap<number, number>;
  /** The raised members by effective index (raise-output-limit-for-high-effort). Filled in by
   * the walk; only the reason reads it, never the route record. */
  readonly raises?: ReadonlyMap<number, RaiseState>;
}

/** One attempt's output raise, as the walk reports it. */
export interface RaiseState {
  readonly from: number;
  readonly to: number;
  readonly label: string;
  sent: boolean;
  refused?: ProviderErrorKind;
}

/** What the catalog KNOWS about a chain member, at its EXACT key
 * (honest-model-capabilities). Every field is optional and absent = unknown; a
 * `false` is an assertion, and only an assertion defers a member. */
export interface CatalogFacts {
  readonly cap?: number;
  readonly contextWindow?: number;
  readonly supportsTools?: boolean;
  readonly supportsVision?: boolean;
}

/** Late-bound catalog lookup (add-output-cap-guardrails): `buildBundle`'s adapter
 * closures capture this ref BEFORE the batched resolution runs; dispatch
 * happens after, so the closure reads the populated map. */
interface CapsRef {
  current: ReadonlyMap<string, CatalogFacts>;
}

/** The in-flight labels for a planned member — ONE mapping for the admit-write and
 * the escalation relabel (add-stream-keepalive), so the two can never disagree on
 * field names; each is null when absent (never `undefined` on the wire). */
function inflightLabelsOf(m: AttemptMeta | undefined): InflightLabels {
  return {
    tierAssigned: m?.tierKey ?? null,
    modelLabel: m?.model.externalModelId ?? null,
    providerLabel: m?.providerName ?? null,
  };
}

/** Cascade orchestration state (#14): the cheap chain + the escalation chain
 * (`strong ++ default`, so a down strong tier still rescues to the reliable core). */
interface CascadeBundle {
  readonly cheap: Bundle;
  readonly escalation: Bundle;
  readonly cheapTimeoutMs: number;
  /** The plan's REASON scope (add-workload-scoped-bands): the request's class
   * when a SELECTED leg's rule was class-scoped (`cheapScoped || strongScoped`),
   * else null — every cascade-constructed reason then ENDS with ` scope=<class>`
   * (the terminal fragment; see `withScope`). */
  readonly scope: string | null;
}

/** Append the ` scope=<class>` fragment LAST (add-workload-scoped-bands): after
 * the quality marker, the fall-back trail, capacity notes, and the L1→L2
 * classification trail — so a scoped `routing_reason` always ENDS with it and
 * `/ scope=<class>$/` is a reliable inspection key on every path (class
 * names/ids only — never content). A null/absent scope leaves the reason as is. */
function withScope(reason: string, scope: string | null | undefined): string {
  return scope === null || scope === undefined ? reason : `${reason} scope=${scope}`;
}

/** The cascade plan's reason scope: set only when a SELECTED leg's rule was
 * class-scoped — a plan whose legs both resolved generically carries no
 * fragment, exactly like a generic band decision. */
function reasonScopeOf(plan: CascadePlan | null): string | null {
  return plan !== null && (plan.cheapScoped || plan.strongScoped) ? plan.scope : null;
}

/** The served cheap response, for a per-call ledger row when it is escalated. */
interface CheapServed {
  readonly response: NormalizedResponse;
  readonly servedIndex: number;
}

/** The pin this request writes once served (add-sticky-auto-routing D4). The key is a keyed
 * digest: it never leaves this object except into Redis. */
interface StickyIntent {
  readonly key: string;
  /** `SET` for a first turn or a dead pin; `SET NX` for a mid-conversation miss. */
  readonly overwrite: boolean;
}

interface Prepared {
  /** Absent for a held request and whenever the hold did not engage. */
  stickyIntent?: StickyIntent;
  client: ProtocolAdapter;
  /** Row id pre-allocated at admission (add-inflight-requests): shared by the
   * served request_log row and the in-flight registry entry. */
  requestId: string;
  /** The client's `x-polyrouter-tag`, when valid (add-request-id-echo-and-tag): recorded on
   * the parent row only. Nothing that routes reads it. */
  clientTag?: string;
  /** Set after the in-flight `mark` (add-inflight-requests); invoked by the
   * recorder at settle to clear the entry + stop its lease. */
  onSettle?: () => void;
  /** Set after the in-flight `mark` (add-stream-keepalive); invoked ONCE when a
   * cascade hands the request to its escalation bundle, relabelling the live entry
   * with that bundle's first planned member. Fire-and-forget, never awaited. */
  onEscalate?: (meta: AttemptMeta | undefined) => void;
  /** Set after the in-flight `mark` (add-live-concurrency-view); invoked with the commit
   * instant the walker recorded when a STREAMED request's first output event is committed
   * to the client. Fire-and-forget, set-once; never called for a buffered request, a
   * keepalive, the early response commit or a cascade's cheap leg. */
  onFirstToken?: (at: number) => void;
  protocol: ClientProtocol;
  routed: NormalizedRequest;
  thinking: ThinkingTraceCollector;
  /** The request's declared machine-parseable-output flag, captured ONCE at
   * preparation — before any upstream call — so the cascade gate's demand can
   * never drift with a shared nested reference (harden-cascade-quality-gate). */
  structuredDemand: boolean;
  /** Layer 1's verdict when it EVALUATED this request (add-auto-decision-
   * telemetry) — recorded on every parent request_log row; undefined when the
   * layer did not run (non-auto, disabled, degradation). */
  structuralVerdict?: StructuralVerdict;
  /** The tenant's calibration epoch at decision time (add-auto-threshold-
   * calibration) — set exactly when the verdict is (evaluated requests). */
  structuralEpoch?: number;
  structuralScope?: string;
  /** Layer 2's verdict when it EVALUATED this request (add-semantic-routing) —
   * recorded on every parent row alongside the structural verdict; undefined
   * when L2 did not run or faulted (fail-open never fabricates telemetry). */
  semanticVerdict?: SemanticVerdict;
  /** The workload verdict when the structural layer EVALUATED the request
   * (add-workload-telemetry) — recorded on every parent row beside the
   * structural/semantic verdicts; undefined when Layer 1 did not run or the
   * workload classifier faulted (degradation never fabricates telemetry). */
  workloadVerdict?: WorkloadVerdict;
  /** The decision-time learning gate + the L2-ambiguous request's IN-MEMORY
   * embedding (add-semantic-learning D1/D3). The gate is default-disabled; the
   * evidence is present ONLY for the L2-ambiguous slice. Both reach the recorder's
   * learning contributor via `servedFrom()` alone — NEVER a persisted field or
   * log — and the vector is dropped after contribution (invariant 8). */
  learningGate: LearningGate;
  learningEvidence: Float32Array | null;
  created: number;
  attempts: ChainAttempt[];
  meta: AttemptMeta[];
  decision: RouteDecision;
  startedAt: number;
  requestChars: number;
  principal: Principal;
  agentId: string | null;
  cascade?: CascadeBundle;
  /** Capacity annotations per WALKED chain (add-output-cap-guardrails):
   * `primary` for the non-cascade walk; `cheap`/`escalation` for cascade legs.
   * Absent = no planning engaged (no valid ask, client-named, or nothing to note). */
  capacity?: {
    readonly primary?: CapacityAnnotations;
    readonly cheap?: CapacityAnnotations;
    readonly escalation?: CapacityAnnotations;
  };
  /** Armed body capture (add-body-capture): present ONLY when the effective
   * mode can persist for this request (off / agent-never never allocate).
   * Mutable content slots — the served path fills exactly one. */
  capture?: {
    readonly state: RequestCaptureState;
    readonly collector: BoundedBlockCollector;
    buffered?: readonly ContentBlock[];
  };
}

/** Deadline for the per-tenant auto-layer preference read (#20). Generous: the
 * routing snapshot loads immediately before, so the pool is already proven live
 * — only a genuine hang trips this, and it degrades to the capability default
 * rather than stalling the request (invariant 1). */
const ROUTING_SETTINGS_READ_TIMEOUT_MS = 1_000;

/** Assistant output characters (text + tool name/args) for a usage estimate. */
function countOutputChars(content: readonly ContentBlock[]): number {
  let n = 0;
  for (const b of content) {
    if (b.type === 'text') n += b.text.length;
    else if (b.type === 'tool_use') {
      n += b.name.length + ('inputRaw' in b ? b.inputRaw.length : JSON.stringify(b.input).length);
    }
  }
  return n;
}

/** What the connection asks of the router, beyond the request itself. */
export interface RouteAsks {
  /** The tier a `/tier/<key>/v1` base URL pinned (add-tier-path-prefix). */
  readonly pinnedTier?: string;
  /** The calling agent's default tier key (add-agent-default-tier). */
  readonly agentDefaultTier?: string;
  readonly autoThinkingEffort?: AutoThinkingEffort;
}

/**
 * The tier a `model` field names for the batch bridge, or null. The bridge addresses its tier by
 * KEY from the hand-off on (pre-flight, submission, later hops), so an alias of a tier whose own
 * key reads as an owned model names no bridgeable tier (add-tier-aliases): the request resolves as
 * it would without the bridge.
 */
function bridgeTierOf(
  snapshot: RoutingSnapshot,
  field: string,
): RoutingSnapshot['tiers'][number] | null {
  const selected = explicitTierOf(snapshot, field);
  if (selected?.kind !== 'tier') return null;
  return explicitTierOf(snapshot, selected.tier.key)?.kind === 'tier' ? selected.tier : null;
}

/**
 * Proxy orchestration (#10 Layer 0, #13 structural, #14 cascade). Loads the
 * tenant's owned config, resolves the route, decrypts the provider credential
 * (#7), builds the #6 adapter, and delegates the call/translation to `ProxyCore`.
 * The controllers own the HTTP pump; this owns everything up to it.
 */
@Injectable()
export class ProxyService {
  private readonly key: string;
  private readonly mode: 'selfhosted' | 'cloud';
  private readonly adapterBuilder: ProviderAdapterBuilder;

  constructor(
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
    @Inject(PROXY_RUNTIME) private readonly rt: ProxyRuntime,
    @Inject(PROXY_ADAPTER_FACTORY) private readonly factory: ProxyAdapterFactory,
    @Inject(PROXY_BREAKER) private readonly breaker: CircuitBreaker,
    @Inject(ROUTING_CONFIG) private readonly routingConfig: RoutingConfig,
    @Inject(CALIBRATION_RAILS) private readonly calibrationRails: CalibrationRails,
    private readonly recorder: RequestRecorder,
    private readonly metrics: ProxyMetrics,
    private readonly structural: StructuralRouter,
    private readonly cascade: CascadeRouter,
    private readonly semantic: SemanticRouter,
    private readonly semanticClassifier: SemanticClassifierService,
    private readonly workload: WorkloadRouter,
    private readonly producers: NotificationProducers,
    private readonly budgets: BudgetService,
    private readonly oauth: SubscriptionOauthService,
    private readonly bodyCapture: BodyCaptureService,
    // OPTIONAL (add-inflight-requests): the live-presence registry. Absent (a
    // harness that assembles the proxy without it) ⇒ no presence is published and
    // NOTHING else changes — the feature is strictly additive (invariant 1).
    @Optional() private readonly inflight?: InflightRegistry,
    // OPTIONAL and LAST (add-sticky-auto-routing): the hold's Redis pins. Absent = exactly
    // the behaviour without the hold.
    @Optional() private readonly sticky?: StickyRoutingStore,
  ) {
    this.key = rt.key;
    this.mode = rt.mode;
    this.adapterBuilder = new ProviderAdapterBuilder({ key: rt.key, mode: rt.mode }, oauth);
  }

  /** Block-budget gate (#16). Reject a request at/over a `block` budget BEFORE any
   * routing/upstream work — streaming throws pre-commit so it renders cleanly. A
   * fail-closed enforcement fault maps to 503; the read is bounded, never stalls.
   *
   * `probe` (add-batch-bridge D7) runs ONLY on a refusal, before it is notified or thrown: a
   * budget saturated by a bridged job's own pending reservation must not turn that job's retry
   * away, and must not alert the owner about a request that is about to attach. It throws a
   * `BridgeRequired` hand-off when an open claim answers the request, and otherwise returns, so
   * the original refusal stands. The hot path (no refusal) never runs it. */
  private async enforceBudgets(
    principal: Principal,
    agentId: string | null,
    probe?: () => Promise<void>,
  ): Promise<void> {
    let hit;
    try {
      hit = await this.budgets.checkBlocked(principal, agentId);
    } catch (err) {
      if (err instanceof BudgetEnforcementUnavailableError) {
        await probe?.();
        throw budgetEnforcementUnavailable();
      }
      throw err;
    }
    if (hit !== null) {
      await probe?.();
      this.budgets.notifyBlocked(principal, hit); // fire-and-forget
      throw budgetBlocked(hit);
    }
  }

  /**
   * The budget-refusal probe (add-batch-bridge D7): for the tier the body's `model` field names
   * (read through the same `explicitTierOf` the resolver uses, so a tier key that collides with
   * an owned model is never probed), the claim lookup. A hit throws `BridgeRequired{attach}`; a
   * miss, a tier that is not bridge-active, or ANY fault inside the probe returns, and the
   * original refusal stands: a probe can never replace the refusal it was asked about.
   * Undefined without a hook, and for a caller with no agent (the session plane has no claims).
   */
  private budgetRefusalProbe(
    bridge: BridgeHook | undefined,
    principal: Principal,
    protocol: ClientProtocol,
    wireBody: unknown,
    headers: NodeJS.Dict<string | string[]>,
    agentId: string | null,
  ): (() => Promise<void>) | undefined {
    const bridged = bridgeProtocolOf(protocol);
    if (bridge === undefined || agentId === null || bridged === null) return undefined;
    return async () => {
      const field = (wireBody as { model?: unknown } | null)?.model;
      if (typeof field !== 'string') return;
      try {
        const { snapshot } = await this.loadSnapshot(principal);
        const tier = bridgeTierOf(snapshot, field);
        if (tier === null) return;
        const entries = snapshot.entriesByTierId.get(tier.id) ?? [];
        if (!bridge.isActive(tier, entries, new Date())) return;
        const found = await bridge.lookup({
          principal,
          agentId,
          tierKey: tier.key,
          protocol: bridged,
          wireBody,
          headers,
        });
        if (found.kind === 'attach') {
          throw new BridgeRequired<BridgeHandoff>({
            kind: 'attach',
            tier,
            job: found.decision.row,
            decision: found.decision,
          });
        }
      } catch (err) {
        if (err instanceof BridgeRequired) throw err;
        // Swallowed on purpose: the refusal the caller is about to get is the answer.
      }
    };
  }

  /** A per-request breaker-open listener that emits `provider_down` (#15b) for
   * the tripped provider, owner = the request principal, plus the #21 open
   * transition counter. Fire-and-forget. */
  private onOpenFor(principal: Principal, meta: AttemptMeta[]): BreakerOpenListener {
    const owner = principal.kind === 'user' ? principal.userId : principal.orgId;
    return (providerId) => {
      const m = meta.find((x) => x.providerId === providerId);
      if (m) {
        this.producers.providerDown(providerId, m.providerName, owner);
        this.metrics.breakerOpened(m.providerName);
      }
    };
  }

  /** #21: set the breaker-state gauge from the state observed at each admission
   * decision (provider id → display name via this request's chain meta). */
  private onBreakerStateFor(meta: AttemptMeta[]): BreakerStateListener {
    return (providerId, state) => {
      const m = meta.find((x) => x.providerId === providerId);
      if (m) this.metrics.breakerStateObserved(m.providerName, state);
    };
  }

  /** Fire-and-forget failure-spike check for a recorded chain error (#15b). */
  private notifyFailed(principal: Principal, agentId: string | null): void {
    void this.producers.onRequestFailed(principal, agentId);
  }

  /** Non-streaming: walk the fallback chain (or the cascade); return the served
   * member's wire and record it (#11/#12/#14). */
  async completion(
    principal: Principal,
    protocol: ClientProtocol,
    wireBody: unknown,
    headers: NodeJS.Dict<string | string[]>,
    agentId: string | null,
    signal: AbortSignal,
    /** This agent's own calibrated pair, attached by the guard from the record
     * it already read (add-per-agent-calibration). Null = inherit the tenant
     * pair. Optional so the session-plane and every existing caller are
     * unchanged; there is no new read and no new await on this path. */
    agentCalibration: AgentCalibrationAttachment | null = null,
    /** The batch bridge's per-call hook (add-batch-bridge D3): optional and trailing, NOT a
     * constructor dependency, so the hand-wired harnesses that list this class's
     * dependencies are untouched. Absent = exactly today's behaviour. */
    bridge?: BridgeHook,
    routeAsks?: RouteAsks,
    /** The id the HTTP layer already put on the response (add-request-id-echo-and-tag).
     * Absent = one is minted at preparation. */
    requestId?: string,
  ): Promise<unknown> {
    await this.enforceBudgets(
      principal,
      agentId,
      this.budgetRefusalProbe(bridge, principal, protocol, wireBody, headers, agentId),
    );
    const p = await this.prepare(
      principal,
      protocol,
      wireBody,
      headers,
      agentId,
      signal,
      agentCalibration,
      bridge,
      routeAsks,
      requestId,
    );
    // Publish in-flight presence (add-inflight-requests): fire-and-forget after
    // routing, settled via `onSettle` when the parent row records. The catch is a
    // backstop for an unexpected throw that bypassed record().
    const lease = this.beginInflight(p, false);
    try {
      return await this.completionServed(p, signal);
    } catch (err) {
      lease.settle();
      throw err;
    }
  }

  /** Buffered served flow (extracted so the in-flight lease can wrap it). */
  private async completionServed(p: Prepared, signal: AbortSignal): Promise<unknown> {
    if (p.cascade !== undefined) return this.cascadeCompletion(p, p.cascade, signal);

    const result = await runBufferedChain(
      this.breaker,
      p.attempts,
      p.client,
      p.routed,
      {
        created: p.created,
        onOpen: this.onOpenFor(p.principal, p.meta),
        onBreakerState: this.onBreakerStateFor(p.meta),
        isCallerAbort: () => signal.aborted,
        throttleRetryMs: this.rt.throttleRetryAfterS * 1000,
      },
      signal,
    );
    const endedMs = legEndedMs(p.startedAt); // record-route-legs D4: at the walker's return
    if (result.ok) {
      if (p.capture !== undefined) p.capture.buffered = result.response.content;
      const status = result.failures.length > 0 ? 'fallback' : 'success';
      this.recorder.record(this.servedContext(p, result, endedMs), {
        status,
        ...(result.response.usage !== undefined ? { providerUsage: result.response.usage } : {}),
        outputChars: countOutputChars(result.response.content),
        ...reportedReplyEnd(result.response),
      });
      this.holdOnServed(p, p.meta[result.servedIndex]!, status);
      return result.wire;
    }
    const error = exhaustedAnswer(result);
    this.recorder.record(this.failedContext(p, result, endedMs, error), {
      status: result.callerAborted ? 'cancelled' : 'error',
      outputChars: 0,
      error: recordedError(error),
      unbilledWalk: walkUnbilled(chainBillingEvidence(result)),
    });
    if (!result.callerAborted) this.notifyFailed(p.principal, p.agentId);
    throw walkError({ ...result, error }, this.rt.throttleRetryAfterS);
  }

  /** Streaming: walk the chain (or the cascade) to the first committed member;
   * record when the stream outcome settles (a post-commit error → `status=error`). */
  async stream(
    principal: Principal,
    protocol: ClientProtocol,
    wireBody: unknown,
    headers: NodeJS.Dict<string | string[]>,
    signal: AbortSignal,
    agentId: string | null,
    agentCalibration: AgentCalibrationAttachment | null = null,
    /** The batch bridge's per-call hook; see `completion`. */
    bridge?: BridgeHook,
    routeAsks?: RouteAsks,
    requestId?: string,
  ): Promise<AsyncGenerator<string>> {
    await this.enforceBudgets(
      principal,
      agentId,
      this.budgetRefusalProbe(bridge, principal, protocol, wireBody, headers, agentId),
    );
    const p = await this.prepare(
      principal,
      protocol,
      wireBody,
      headers,
      agentId,
      signal,
      agentCalibration,
      bridge,
      routeAsks,
      requestId,
    );
    const lease = this.beginInflight(p, true);
    try {
      return await this.streamServed(p, signal);
    } catch (err) {
      lease.settle();
      throw err;
    }
  }

  /** Streaming served flow (extracted so the in-flight lease can wrap it; the lease
   * settles via `onSettle` when the stream outcome resolves, i.e. at drain end). */
  private async streamServed(p: Prepared, signal: AbortSignal): Promise<AsyncGenerator<string>> {
    if (p.cascade !== undefined) return this.cascadeStream(p, p.cascade, signal);

    const result = await openStreamChain(this.breaker, p.attempts, p.client, p.routed, {
      signal,
      firstEventTimeoutMs: this.rt.firstEventTimeoutMs,
      created: p.created,
      ...(p.routed.includeUsage !== undefined ? { includeUsage: p.routed.includeUsage } : {}),
      ...(p.routed.responseEcho !== undefined ? { responseEcho: p.routed.responseEcho } : {}),
      onOpen: this.onOpenFor(p.principal, p.meta),
      onBreakerState: this.onBreakerStateFor(p.meta),
      isCallerAbort: () => signal.aborted,
      throttleRetryMs: this.rt.throttleRetryAfterS * 1000,
      ...(p.capture !== undefined ? { contentCollector: p.capture.collector } : {}),
    });
    // record-route-legs D4: a streamed leg's instant is its commit or its give-up.
    const endedMs = legEndedMs(p.startedAt);
    if (result.kind === 'error') {
      const error = exhaustedAnswer(result);
      this.recorder.record(this.failedContext(p, result, endedMs, error), {
        status: result.callerAborted ? 'cancelled' : 'error',
        outputChars: 0,
        error: recordedError(error),
        unbilledWalk: walkUnbilled(chainBillingEvidence(result)),
      });
      if (!result.callerAborted) this.notifyFailed(p.principal, p.agentId);
      throw walkError({ ...result, error }, this.rt.throttleRetryAfterS);
    }
    // record-commit-time D2: set on the context built right after the walker returned —
    // before any frame is pulled — so a client that leaves as the first event arrives
    // (proxy-http's late-stream release) still settles a `cancelled` row that carries it.
    const ctx: RecordingContext = {
      ...this.servedContext(p, result, endedMs),
      committedMs: commitOffsetMs(result.committedAt, p.startedAt),
    };
    p.onFirstToken?.(result.committedAt);
    const fellBack = result.failures.length > 0;
    void result.outcome.then((o) => {
      // Post-commit precedence: a committed stream that later fails is `error` — but a
      // CLIENT disconnect is `cancelled`, decided from the outcome's causal
      // `callerAborted` (captured at teardown), not a mutable signal that a late
      // disconnect during drain could flip on a genuine provider failure (A-3).
      const status =
        o.status === 'error'
          ? o.callerAborted
            ? 'cancelled'
            : 'error'
          : fellBack
            ? 'fallback'
            : 'success';
      this.recorder.record(ctx, {
        status,
        providerUsage: o.usage,
        outputChars: o.outputChars,
        ...(o.finishReason !== undefined ? { finishReason: o.finishReason } : {}),
        ...(o.error !== undefined ? { error: recordedError(o.error) } : {}),
      });
      this.holdOnServed(p, p.meta[result.servedIndex]!, status);
      if (o.status === 'error' && !o.callerAborted) this.notifyFailed(p.principal, p.agentId);
    });
    return result.frames;
  }

  /**
   * The advertised catalog: `auto`, the tier keys, the resolving tier aliases, and every
   * routable model under its qualified id plus its bare id when unambiguous (expand-models-listing).
   *
   * Protocol-neutral — the controller renders it into the caller's envelope, so
   * both shapes are built from ONE entry set and the routable filter and the
   * ambiguity rule cannot drift between them.
   *
   * Prices resolve through the SAME shared bulk context the dashboard projection
   * uses, so the two surfaces cannot report different figures for one model (one
   * providers read + one key-filtered catalog read; never a query per model).
   */
  async listModels(
    principal: Principal,
    pinnedTier?: string,
    scope: ModelListing = 'all',
    agentDefaultTier?: string | null,
  ): Promise<readonly CatalogEntry[]> {
    const [rows, tiers, snapshot] = await Promise.all([
      this.db.models.listForPrincipal(principal),
      this.db.tiers.list(principal),
      this.listingSnapshot(principal),
    ]);
    // add-tier-path-prefix: this is what a platform probes when saving a base URL, so a
    // typo must fail here and not on the first chat.
    if (pinnedTier !== undefined) {
      const rules = snapshot?.rules ?? (await this.db.routingRules.list(principal));
      if (!tierAskResolves({ tiers, rules }, pinnedTier)) {
        throw routeError({ error: 'unknown_tier' });
      }
    }
    // ONE shared context feeds BOTH the price and the capability ladder
    // (honest-model-capabilities): the same providers read and the same
    // key-filtered catalog batch the price already required, so describing a
    // model's capabilities costs no additional query (invariant 9).
    const prices = await loadPriceContext(this.db, principal, rows);
    const limits = new Map<string, ModelLimits>();
    const models = rows.map((r) => {
      const exact = prices.catalogRowOf(r);
      // Capability and context window resolve down exact key, native family, then the
      // provider's own listed claim; never from the row's `supports_*` columns, which no
      // sync writes.
      const capabilities = toEffectiveCapabilities(
        exact,
        prices.nativeRowOf(r),
        listedCapabilityClaim(r),
      );
      // The output cap admits the EXACT key only, the rule the output-cap planner follows.
      const cap = exact?.maxOutputTokens;
      const output =
        cap !== null && cap !== undefined && Number.isInteger(cap) && cap > 0
          ? { maxOutputTokens: cap }
          : {};
      limits.set(r.id, { ...capabilities, ...output });
      return {
        ...r,
        effectivePrice: toEffectivePrice(
          r,
          prices.kindOf(r),
          exact,
          prices.nativeRowOf(r),
          null,
          prices.billingModeOf(r),
        ),
        capabilities,
        ...output,
      };
    });
    const tierKeys = tiers.map((t) => t.key);
    // add-tier-aliases: read from the same snapshot, so no query is added. Without one the
    // aliases are left out, as the floors are.
    const catalog = buildCatalog(
      models,
      tierKeys,
      this.floorsFor(snapshot, tierKeys, limits, agentDefaultTier),
      snapshot === null ? [] : listTierAliases(snapshot),
    );
    return narrowCatalog(catalog, scope);
  }

  /** The routing view the tier and `auto` floors and the tier aliases are read from, or null
   * when it cannot be read: the listing is then served with the floors bare and no alias
   * (add-tier-limits-to-models-listing). */
  private async listingSnapshot(principal: Principal): Promise<RoutingSnapshot | null> {
    try {
      return (await this.loadSnapshot(principal)).snapshot;
    } catch (error) {
      this.warnBareFloors(error);
      return null;
    }
  }

  private floorsFor(
    snapshot: RoutingSnapshot | null,
    tierKeys: readonly string[],
    limits: ReadonlyMap<string, ModelLimits>,
    agentDefaultTier?: string | null,
  ): CatalogFloors | undefined {
    if (snapshot === null) return undefined;
    try {
      return listingFloors(snapshot, tierKeys, limits, agentDefaultTier);
    } catch (error) {
      this.warnBareFloors(error);
      return undefined;
    }
  }

  private warnBareFloors(error: unknown): void {
    // The error's class only: a driver message can quote the query's parameters.
    new Logger(ProxyService.name).warn(
      `models listing: tier and auto limits unavailable (${
        error instanceof Error ? error.name : 'unknown error'
      })`,
    );
  }

  /**
   * One advertised id (expand-models-listing). Served from the same builder as the
   * listing, so retrieve and list report the same catalog: an id the listing hides
   * — a non-routable variant under either spelling, an ambiguous bare id, another
   * tenant's model — is `unknown_model` (404), never `batch_only_model`. That 400
   * belongs to the ROUTING path, which explains why a request cannot be served; a
   * catalog read reports what is in this catalog.
   */
  async retrieveModel(
    principal: Principal,
    id: string,
    pinnedTier?: string,
    agentDefaultTier?: string | null,
  ): Promise<CatalogEntry> {
    const entries = await this.listModels(principal, pinnedTier, 'all', agentDefaultTier);
    const entry = entries.find((e) => e.id === id);
    if (entry === undefined) throw routeError({ error: 'unknown_model' });
    return entry;
  }

  // --- cascade (Layer 3, #14) ---

  /** Buffered cascade: run the cheap tier buffered (under a deadline), gate, then
   * deliver the cheap answer or escalate `strong ++ default`. */
  private async cascadeCompletion(
    p: Prepared,
    c: CascadeBundle,
    signal: AbortSignal,
  ): Promise<unknown> {
    const cheap = await runBufferedChain(
      this.breaker,
      c.cheap.attempts,
      p.client,
      p.routed,
      {
        created: p.created,
        onOpen: this.onOpenFor(p.principal, c.cheap.meta),
        onBreakerState: this.onBreakerStateFor(c.cheap.meta),
        // PURE client signal: a cheap-DEADLINE abort must still trip (a
        // chronically slow cheap provider keeps being routed around).
        isCallerAbort: () => signal.aborted,
        throttleRetryMs: this.rt.throttleRetryAfterS * 1000,
      },
      AbortSignal.any([signal, AbortSignal.timeout(c.cheapTimeoutMs)]),
    );
    const cheapEndedMs = legEndedMs(p.startedAt); // record-route-legs D4: at the walker's return
    if (cheap.ok) {
      const { score, escalate } = this.cascade.shouldEscalate(cheap.response, p.structuredDemand);
      if (!escalate) {
        if (p.capture !== undefined) p.capture.buffered = cheap.response.content;
        this.recorder.record(
          this.servedFrom(
            p,
            c.cheap.meta,
            cheap.servedIndex,
            withCapacity(
              `cascade: cheap served`,
              capacitySuffix('cheap', p.capacity?.cheap, cheap.servedIndex, cheap.failures),
            ),
            score,
            cheap.failures,
            attemptTrailEntries(
              [{ failures: cheap.failures, meta: c.cheap.meta, leg: 'cheap' }],
              null,
            ),
            c.scope,
            routeLegsOf([this.cheapLegFacts(p, c, cheap, cheapEndedMs)]),
          ),
          {
            status: cheap.failures.length > 0 ? 'fallback' : 'success',
            ...(cheap.response.usage !== undefined ? { providerUsage: cheap.response.usage } : {}),
            outputChars: countOutputChars(cheap.response.content),
            ...reportedReplyEnd(cheap.response),
            escalated: false,
            qualitySignal: score,
          },
        );
        this.holdOnServed(
          p,
          c.cheap.meta[cheap.servedIndex]!,
          cheap.failures.length > 0 ? 'fallback' : 'success',
        );
        return cheap.wire;
      }
      return this.escalateBuffered(
        p,
        c,
        { response: cheap.response, servedIndex: cheap.servedIndex },
        score,
        signal,
        // The EXECUTED cheap chain's capacity reasons ride the parent row even
        // when escalation supersedes it (a superseded clamp stays on record).
        capacitySuffix('cheap', p.capacity?.cheap, cheap.servedIndex, cheap.failures),
        // The served-then-superseded cheap leg's pre-serve failures survive
        // escalation on the parent trail (add-fallback-attempt-detail).
        cheap.failures,
        chainBillingEvidence(cheap),
        // The gate judged the answer bad: `gate_failed`, recorded `quality_gate`.
        this.cheapLegFacts(p, c, cheap, cheapEndedMs, 'gate_failed'),
        undefined, // the cheap walk served
      );
    }
    if (cheap.callerAborted) {
      // Client disconnected during the cheap leg — record one `cancelled` row for spend/
      // inspector completeness (§7.5), do NOT escalate, and do NOT notifyFailed (a
      // client disconnect is breaker-neutral, not a provider fault) (A-3/E5.2).
      this.recorder.record(
        this.servedFrom(
          p,
          c.cheap.meta,
          0,
          withCapacity(
            'cascade: client disconnected during cheap attempt',
            capacitySuffix('cheap', p.capacity?.cheap, null, cheap.failures, cheap.stopped),
          ),
          null,
          cheap.failures,
          // The members walked before the client left (record-route-legs D6); the
          // member in flight did not fail, so it is the route record's `stopped`.
          attemptTrailEntries(
            [{ failures: cheap.failures, meta: c.cheap.meta, leg: 'cheap' }],
            null,
          ),
          c.scope,
          routeLegsOf([this.cheapLegFacts(p, c, cheap, cheapEndedMs)]),
        ),
        cheapCancelOutcome(cheap),
      );
      throw walkError(cheap, this.rt.throttleRetryAfterS);
    }
    if (!shouldFallback(cheap.error.kind)) {
      // A non-retryable cheap failure does not escalate (A-21), for one of two
      // reasons: a `bad_request` would fail the expensive tier identically, and a
      // `policy_block` (451) might NOT — escalating would route around a legal
      // denial (fix-4xx-error-taxonomy). Record one error row, no escalation, no
      // notifyFailed.
      this.recorder.record(
        this.servedFrom(
          p,
          c.cheap.meta,
          0,
          withCapacity(
            `cascade: cheap failed non-retryably (${cheap.error.kind})`,
            capacitySuffix('cheap', p.capacity?.cheap, null, cheap.failures, cheap.stopped),
          ),
          null,
          cheap.failures,
          // The non-retryable terminal never enters `failures`, so no entry is
          // marked terminal (identity mismatch by construction).
          attemptTrailEntries(
            [{ failures: cheap.failures, meta: c.cheap.meta, leg: 'cheap' }],
            cheap.error,
          ),
          c.scope,
          routeLegsOf([this.cheapLegFacts(p, c, cheap, cheapEndedMs)]),
        ),
        {
          status: 'error',
          outputChars: 0,
          escalated: false,
          qualitySignal: null,
          // The non-retryable failure never enters `failures` — the detail
          // source is the cheap attempt's OWN error (add-request-error-detail).
          error: recordedError(cheap.error),
          // One leg ran, so its own evidence (the failures plus the terminal that
          // never entered them) is the whole walk (zero-cost-unbilled-errors).
          unbilledWalk: walkUnbilled(chainBillingEvidence(cheap)),
        },
      );
      throw walkError(cheap, this.rt.throttleRetryAfterS);
    }
    // Cheap failed/timed out — provider fault, never quality evidence: the cheap
    // leg's own end (`exhausted`, `deadline` or `stopped`), recorded `cheap_error`.
    return this.escalateBuffered(
      p,
      c,
      null,
      0,
      signal,
      capacitySuffix('cheap', p.capacity?.cheap, null, cheap.failures, cheap.stopped),
      cheap.failures,
      chainBillingEvidence(cheap),
      this.cheapLegFacts(p, c, cheap, cheapEndedMs),
      cheap.retryAfterMs,
    );
  }

  private async escalateBuffered(
    p: Prepared,
    c: CascadeBundle,
    cheapServed: CheapServed | null,
    score: number | null,
    signal: AbortSignal,
    cheapCapacity: string | null,
    /** The executed cheap leg's pre-commit failures (add-fallback-attempt-
     * detail): today's reason strings drop them; the parent trail must not. */
    cheapFailures: readonly AttemptFailure[],
    /** The executed cheap leg's billing evidence (zero-cost-unbilled-errors): its
     * failures plus a terminal that never entered them. A cheap call that SERVED
     * and was superseded contributes only its pre-serve failures — it has its own
     * request_attempt row, and the parent row concerns the attempts that failed. */
    cheapBilling: readonly AttemptBilling[],
    /** The executed cheap leg's route facts (record-route-legs): the record's first
     * leg, and — through `escalationSourceOf` — the row's `escalation_source`. */
    cheapLeg: RouteLegFacts,
    /** A FAILED cheap walk's `retryAfterMs` (add-retry-after-on-throttle): a retry would
     * try its members first, so it counts if the escalation fails too. */
    cheapRetryAfterMs: number | undefined,
  ): Promise<unknown> {
    const source = escalationSourceOf(cheapLeg);
    // add-stream-keepalive: the live row now names the strong tier, before its walk.
    p.onEscalate?.(c.escalation.meta[0]);
    const result = await runBufferedChain(
      this.breaker,
      c.escalation.attempts,
      p.client,
      p.routed,
      {
        created: p.created,
        onOpen: this.onOpenFor(p.principal, c.escalation.meta),
        onBreakerState: this.onBreakerStateFor(c.escalation.meta),
        isCallerAbort: () => signal.aborted,
        throttleRetryMs: this.rt.throttleRetryAfterS * 1000,
      },
      signal,
    );
    const routeLegs = routeLegsOf([
      cheapLeg,
      this.escalationLegFacts(p, c, result, legEndedMs(p.startedAt)),
    ]);
    const trailLegs: AttemptTrailLeg[] = [
      { failures: cheapFailures, meta: c.cheap.meta, leg: 'cheap' },
      { failures: result.failures, meta: c.escalation.meta, leg: 'escalation' },
    ];
    if (!result.ok) {
      const error = exhaustedAnswer(result, cheapServed === null ? cheapFailures : []);
      const requestId = this.recorder.record(
        this.servedFrom(
          p,
          c.escalation.meta,
          0,
          withCapacity(
            `cascade: escalated, all failed`,
            cheapCapacity,
            capacitySuffix('esc', p.capacity?.escalation, null, result.failures, result.stopped),
          ),
          score,
          result.failures,
          attemptTrailEntries(trailLegs, error),
          c.scope,
          routeLegs,
        ),
        {
          status: result.callerAborted ? 'cancelled' : 'error',
          outputChars: 0,
          escalated: true,
          qualitySignal: score,
          escalationSource: source,
          error: recordedError(error),
          unbilledWalk: walkUnbilled([...cheapBilling, ...chainBillingEvidence(result)]),
        },
      );
      // The superseded cheap call was still billed — its ledger row must exist
      // even when every escalation member failed (§7.7, spend completeness).
      if (cheapServed !== null) this.recordCheapAttempt(p, c, requestId, cheapServed);
      if (!result.callerAborted) this.notifyFailed(p.principal, p.agentId); // client hang-up ≠ provider fault (A-3)
      throw walkError({ ...result, error }, this.rt.throttleRetryAfterS, cheapRetryAfterMs);
    }
    if (p.capture !== undefined) p.capture.buffered = result.response.content;
    const requestId = this.recorder.record(
      this.servedFrom(
        p,
        c.escalation.meta,
        result.servedIndex,
        withCapacity(
          escalatedReason(c.escalation.meta, result.servedIndex),
          cheapCapacity,
          capacitySuffix('esc', p.capacity?.escalation, result.servedIndex, result.failures),
        ),
        score,
        result.failures,
        attemptTrailEntries(trailLegs, null),
        c.scope,
        routeLegs,
      ),
      {
        status: result.failures.length > 0 ? 'fallback' : 'success',
        ...(result.response.usage !== undefined ? { providerUsage: result.response.usage } : {}),
        outputChars: countOutputChars(result.response.content),
        ...reportedReplyEnd(result.response),
        escalated: true,
        qualitySignal: score,
        escalationSource: source,
      },
    );
    this.holdOnServed(
      p,
      c.escalation.meta[result.servedIndex]!,
      result.failures.length > 0 ? 'fallback' : 'success',
    );
    if (cheapServed !== null) this.recordCheapAttempt(p, c, requestId, cheapServed);
    return result.wire;
  }

  /** Streaming cascade: cheap buffered → gate → replay the cheap answer or stream
   * the escalation live. Only one tier ever reaches the client (invariant 3). */
  private async cascadeStream(
    p: Prepared,
    c: CascadeBundle,
    signal: AbortSignal,
  ): Promise<AsyncGenerator<string>> {
    const cheap = await runBufferedChain(
      this.breaker,
      c.cheap.attempts,
      p.client,
      p.routed,
      {
        created: p.created,
        onOpen: this.onOpenFor(p.principal, c.cheap.meta),
        onBreakerState: this.onBreakerStateFor(c.cheap.meta),
        // PURE client signal: a cheap-DEADLINE abort must still trip (a
        // chronically slow cheap provider keeps being routed around).
        isCallerAbort: () => signal.aborted,
        throttleRetryMs: this.rt.throttleRetryAfterS * 1000,
      },
      AbortSignal.any([signal, AbortSignal.timeout(c.cheapTimeoutMs)]),
    );
    const cheapEndedMs = legEndedMs(p.startedAt); // record-route-legs D4: at the walker's return
    if (cheap.ok) {
      const { score, escalate } = this.cascade.shouldEscalate(cheap.response, p.structuredDemand);
      const cheapServed: CheapServed = { response: cheap.response, servedIndex: cheap.servedIndex };
      if (!escalate) {
        const replay = await replayBufferedStream(p.client, cheap.response, {
          created: p.created,
          ...(p.routed.includeUsage !== undefined ? { includeUsage: p.routed.includeUsage } : {}),
          ...(p.routed.responseEcho !== undefined ? { responseEcho: p.routed.responseEcho } : {}),
        });
        if (replay.kind === 'stream') {
          if (p.capture !== undefined) p.capture.buffered = cheap.response.content;
          const ctx = this.servedFrom(
            p,
            c.cheap.meta,
            cheap.servedIndex,
            withCapacity(
              `cascade: cheap served`,
              capacitySuffix('cheap', p.capacity?.cheap, cheap.servedIndex, cheap.failures),
            ),
            score,
            cheap.failures,
            attemptTrailEntries(
              [{ failures: cheap.failures, meta: c.cheap.meta, leg: 'cheap' }],
              null,
            ),
            c.scope,
            routeLegsOf([this.cheapLegFacts(p, c, cheap, cheapEndedMs)]),
          );
          const fellBack = cheap.failures.length > 0;
          void replay.outcome.then((o) => {
            // A client disconnect during replay is `cancelled`, not a provider fault
            // (the cheap answer was valid); causal `callerAborted` from the outcome (A-3).
            const status =
              o.status === 'error'
                ? o.callerAborted
                  ? 'cancelled'
                  : 'error'
                : fellBack
                  ? 'fallback'
                  : 'success';
            this.recorder.record(ctx, {
              status,
              ...(cheap.response.usage !== undefined
                ? { providerUsage: cheap.response.usage }
                : {}),
              outputChars: countOutputChars(cheap.response.content),
              ...reportedReplyEnd(cheap.response),
              escalated: false,
              qualitySignal: score,
            });
            this.holdOnServed(p, c.cheap.meta[cheap.servedIndex]!, status);
          });
          return replay.frames;
        }
        // replay materialization failed before any byte → safe to escalate.
      }
      // Provenance (add-auto-threshold-calibration): reaching here with a
      // PASSING verdict means the replay failed — an infrastructure fault,
      // never quality evidence (r2-High-2). The cheap leg's end says which, and
      // the row's `escalation_source` is its projection (record-route-legs D3).
      return this.escalateStream(
        p,
        c,
        cheapServed,
        score,
        signal,
        capacitySuffix('cheap', p.capacity?.cheap, cheap.servedIndex, cheap.failures),
        cheap.failures,
        chainBillingEvidence(cheap),
        this.cheapLegFacts(p, c, cheap, cheapEndedMs, escalate ? 'gate_failed' : 'replay_failed'),
        undefined, // the cheap walk served
      );
    }
    if (cheap.callerAborted) {
      // Client disconnected during the cheap leg (pre-commit — no bytes sent). Record
      // one `cancelled` row (§7.5), no escalation, no notifyFailed (A-3/E5.2).
      this.recorder.record(
        this.servedFrom(
          p,
          c.cheap.meta,
          0,
          withCapacity(
            'cascade: client disconnected during cheap attempt',
            capacitySuffix('cheap', p.capacity?.cheap, null, cheap.failures, cheap.stopped),
          ),
          null,
          cheap.failures,
          // The members walked before the client left (record-route-legs D6); the
          // member in flight did not fail, so it is the route record's `stopped`.
          attemptTrailEntries(
            [{ failures: cheap.failures, meta: c.cheap.meta, leg: 'cheap' }],
            null,
          ),
          c.scope,
          routeLegsOf([this.cheapLegFacts(p, c, cheap, cheapEndedMs)]),
        ),
        cheapCancelOutcome(cheap),
      );
      throw walkError(cheap, this.rt.throttleRetryAfterS);
    }
    if (!shouldFallback(cheap.error.kind)) {
      // A non-retryable cheap failure is surfaced, not escalated (A-21): a
      // `bad_request` won't succeed on the strong tier either, and a `policy_block`
      // (451) must not be routed around even though it might (fix-4xx-error-taxonomy).
      // Pre-commit: no bytes sent.
      this.recorder.record(
        this.servedFrom(
          p,
          c.cheap.meta,
          0,
          withCapacity(
            `cascade: cheap failed non-retryably (${cheap.error.kind})`,
            capacitySuffix('cheap', p.capacity?.cheap, null, cheap.failures, cheap.stopped),
          ),
          null,
          cheap.failures,
          // The non-retryable terminal never enters `failures` — no marker.
          attemptTrailEntries(
            [{ failures: cheap.failures, meta: c.cheap.meta, leg: 'cheap' }],
            cheap.error,
          ),
          c.scope,
          routeLegsOf([this.cheapLegFacts(p, c, cheap, cheapEndedMs)]),
        ),
        {
          status: 'error',
          outputChars: 0,
          escalated: false,
          qualitySignal: null,
          // The non-retryable failure never enters `failures` — the detail
          // source is the cheap attempt's OWN error (add-request-error-detail).
          error: recordedError(cheap.error),
          // See the buffered cascade: the cheap leg's evidence is the whole walk.
          unbilledWalk: walkUnbilled(chainBillingEvidence(cheap)),
        },
      );
      throw walkError(cheap, this.rt.throttleRetryAfterS);
    }
    // retryable cheap failure — `cheap_error`, from the cheap leg's own end
    return this.escalateStream(
      p,
      c,
      null,
      0,
      signal,
      capacitySuffix('cheap', p.capacity?.cheap, null, cheap.failures, cheap.stopped),
      cheap.failures,
      chainBillingEvidence(cheap),
      this.cheapLegFacts(p, c, cheap, cheapEndedMs),
      cheap.retryAfterMs,
    );
  }

  private async escalateStream(
    p: Prepared,
    c: CascadeBundle,
    cheapServed: CheapServed | null,
    score: number | null,
    signal: AbortSignal,
    cheapCapacity: string | null,
    /** The executed cheap leg's pre-commit failures (add-fallback-attempt-
     * detail) — aggregated ahead of the escalation leg on the parent trail. */
    cheapFailures: readonly AttemptFailure[],
    /** See `escalateBuffered`: the executed cheap leg's billing evidence. */
    cheapBilling: readonly AttemptBilling[],
    /** See `escalateBuffered`: the executed cheap leg's route facts. */
    cheapLeg: RouteLegFacts,
    /** See `escalateBuffered`. */
    cheapRetryAfterMs: number | undefined,
  ): Promise<AsyncGenerator<string>> {
    const source = escalationSourceOf(cheapLeg);
    // add-stream-keepalive: the live row now names the strong tier, before its walk.
    p.onEscalate?.(c.escalation.meta[0]);
    const result = await openStreamChain(this.breaker, c.escalation.attempts, p.client, p.routed, {
      signal,
      firstEventTimeoutMs: this.rt.firstEventTimeoutMs,
      created: p.created,
      ...(p.routed.includeUsage !== undefined ? { includeUsage: p.routed.includeUsage } : {}),
      ...(p.routed.responseEcho !== undefined ? { responseEcho: p.routed.responseEcho } : {}),
      onOpen: this.onOpenFor(p.principal, c.escalation.meta),
      onBreakerState: this.onBreakerStateFor(c.escalation.meta),
      isCallerAbort: () => signal.aborted,
      throttleRetryMs: this.rt.throttleRetryAfterS * 1000,
      ...(p.capture !== undefined ? { contentCollector: p.capture.collector } : {}),
    });
    // A streamed leg's instant is its commit or its pre-commit give-up (design D4).
    const routeLegs = routeLegsOf([
      cheapLeg,
      this.escalationLegFacts(p, c, result, legEndedMs(p.startedAt)),
    ]);
    const trailLegs: AttemptTrailLeg[] = [
      { failures: cheapFailures, meta: c.cheap.meta, leg: 'cheap' },
      { failures: result.failures, meta: c.escalation.meta, leg: 'escalation' },
    ];
    if (result.kind === 'error') {
      const error = exhaustedAnswer(result, cheapServed === null ? cheapFailures : []);
      const requestId = this.recorder.record(
        this.servedFrom(
          p,
          c.escalation.meta,
          0,
          withCapacity(
            `cascade: escalated, all failed`,
            cheapCapacity,
            capacitySuffix('esc', p.capacity?.escalation, null, result.failures, result.stopped),
          ),
          score,
          result.failures,
          attemptTrailEntries(trailLegs, error),
          c.scope,
          routeLegs,
        ),
        {
          status: result.callerAborted ? 'cancelled' : 'error',
          outputChars: 0,
          escalated: true,
          qualitySignal: score,
          escalationSource: source,
          error: recordedError(error),
          unbilledWalk: walkUnbilled([...cheapBilling, ...chainBillingEvidence(result)]),
        },
      );
      // The superseded cheap call was still billed — ledger it even on total
      // escalation failure (§7.7, spend completeness).
      if (cheapServed !== null) this.recordCheapAttempt(p, c, requestId, cheapServed);
      if (!result.callerAborted) this.notifyFailed(p.principal, p.agentId); // client hang-up ≠ provider fault (A-3)
      throw walkError({ ...result, error }, this.rt.throttleRetryAfterS, cheapRetryAfterMs);
    }
    const ctx: RecordingContext = {
      ...this.servedFrom(
        p,
        c.escalation.meta,
        result.servedIndex,
        withCapacity(
          escalatedReason(c.escalation.meta, result.servedIndex),
          cheapCapacity,
          capacitySuffix('esc', p.capacity?.escalation, result.servedIndex, result.failures),
        ),
        score,
        result.failures,
        attemptTrailEntries(trailLegs, null),
        c.scope,
        routeLegs,
      ),
      // record-commit-time D2: the escalation leg's commit, from the request's start
      // (so it includes the whole cheap leg), set before any frame is pulled.
      committedMs: commitOffsetMs(result.committedAt, p.startedAt),
    };
    p.onFirstToken?.(result.committedAt);
    const fellBack = result.failures.length > 0;
    void result.outcome.then((o) => {
      // A CLIENT disconnect is `cancelled`, not a provider fault — from the outcome's
      // causal `callerAborted`, robust to a late disconnect during drain (A-3).
      const status =
        o.status === 'error'
          ? o.callerAborted
            ? 'cancelled'
            : 'error'
          : fellBack
            ? 'fallback'
            : 'success';
      const requestId = this.recorder.record(ctx, {
        status,
        providerUsage: o.usage,
        outputChars: o.outputChars,
        ...(o.finishReason !== undefined ? { finishReason: o.finishReason } : {}),
        escalated: true,
        qualitySignal: score,
        escalationSource: source,
        ...(o.error !== undefined ? { error: recordedError(o.error) } : {}),
      });
      this.holdOnServed(p, c.escalation.meta[result.servedIndex]!, status);
      if (o.status === 'error' && !o.callerAborted) this.notifyFailed(p.principal, p.agentId);
      if (cheapServed !== null) this.recordCheapAttempt(p, c, requestId, cheapServed);
    });
    return result.frames;
  }

  /** The cheap leg's route facts (record-route-legs): ONE shape for every cascade
   * settle site. `disposition` is set only where the router did not keep a served
   * cheap answer — the gate failed it, or its replay failed. */
  private cheapLegFacts(
    p: Prepared,
    c: CascadeBundle,
    walk: LegWalk,
    endedMs: number,
    disposition?: 'gate_failed' | 'replay_failed',
  ): RouteLegFacts {
    return {
      leg: 'cheap',
      walk,
      meta: c.cheap.meta,
      capacity: p.capacity?.cheap,
      endedMs,
      ...(disposition !== undefined ? { disposition } : {}),
    };
  }

  /** The escalation leg's route facts (record-route-legs). */
  private escalationLegFacts(
    p: Prepared,
    c: CascadeBundle,
    walk: LegWalk,
    endedMs: number,
  ): RouteLegFacts {
    return {
      leg: 'escalation',
      walk,
      meta: c.escalation.meta,
      capacity: p.capacity?.escalation,
      endedMs,
    };
  }

  /** Ledger row for the superseded cheap call (its own price/usage), #14. */
  private recordCheapAttempt(
    p: Prepared,
    c: CascadeBundle,
    requestLogId: string,
    cheapServed: CheapServed,
  ): void {
    const m = c.cheap.meta[cheapServed.servedIndex];
    if (m === undefined) return;
    this.recorder.recordAttempt(
      requestLogId,
      this.metaContext(p, m, withScope('cascade: cheap attempt (escalated)', c.scope)),
      {
        status: 'success',
        ...(cheapServed.response.usage !== undefined
          ? { providerUsage: cheapServed.response.usage }
          : {}),
        outputChars: countOutputChars(cheapServed.response.content),
      },
      0,
    );
  }

  // --- internals ---

  /** The tenant's effective auto layers (#20): the boot capability masked by the
   * owner-scoped preference (absent → inherit-on). Read lazily, only on an
   * `auto`→default request. A settings-read fault must NOT fail or stall the
   * request (invariant 1) — a throw, rejection, OR a never-settling read all
   * degrade to the raw instance capability (the read is deadline-bounded). */
  private async effectiveAutoLayers(principal: Principal): Promise<{
    structural: boolean;
    cascade: boolean;
    semantic: boolean;
    semanticWorkload: boolean;
    sticky: boolean;
    settings: RoutingSettingsValue | null;
  }> {
    // Capability = the boot flags masked by the WHOLE classifier readiness for
    // semantic (add-semantic-routing) — flag ∧ embedder ∧ centroids — and, for
    // the semantic WORKLOAD source, ∧ its own centroids (add-semantic-workloads).
    const cap = autoLayerCapability(
      this.routingConfig,
      this.semanticClassifier.available,
      this.semanticClassifier.workloadReady,
    );
    // Cascade/semantic imply structural, so structural off instance-wide leaves
    // nothing for a preference to gate — skip the read entirely.
    if (!cap.structural) return { ...cap, sticky: false, settings: null };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pref = await Promise.race([
        this.db.routingSettings.get(principal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('routing-settings read timeout')),
            ROUTING_SETTINGS_READ_TIMEOUT_MS,
          );
          timer.unref();
        }),
      ]);
      // A-45: shared formula (also used by AutoLayersService). The raw row
      // rides along so calibrated thresholds + the epoch stamp reuse this ONE
      // read (add-auto-threshold-calibration — zero additional hot-path I/O).
      return { ...computeEffectiveLayers(cap, pref), settings: pref };
    } catch {
      // The layers degrade to the capability; the opt-in hold degrades to OFF.
      return { ...cap, sticky: false, settings: null };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** The decision-time learning gate (add-semantic-learning D3, task 2.2),
   * computed from the SAME settings read + snapshot the layers used — no extra
   * hot-path I/O. Fail-CLOSED: a missing row, learning-off tenant, or unavailable
   * classifier ⇒ disabled (bundled). Only reached when semantic is effective. */
  private learningGate(
    settings: RoutingSettingsValue | null,
    snapshot: RoutingSnapshot,
  ): LearningGate {
    const prov = this.semantic.provenance;
    if (settings === null || !settings.semanticLearningEnabled || prov === null) {
      return DISABLED_LEARNING_GATE;
    }
    return {
      enabled: true,
      epoch: settings.semanticLearningEpoch,
      generation: settings.semanticLearningGeneration,
      evidenceRevision: resolveLearningEvidenceRevision(
        snapshot,
        prov,
        this.routingConfig.cascade.qualityThreshold,
      ),
    };
  }

  private async prepare(
    principal: Principal,
    protocol: ClientProtocol,
    wireBody: unknown,
    headers: NodeJS.Dict<string | string[]>,
    agentId: string | null,
    signal: AbortSignal,
    agentCalibration: AgentCalibrationAttachment | null = null,
    bridge?: BridgeHook,
    routeAsks?: RouteAsks,
    admittedId?: string,
  ): Promise<Prepared> {
    // #21 `routing` span: covers route resolution, the structural/cascade
    // evaluation, and chain building. A no-op when tracing is off.
    const span = trace.getTracer(TRACER_NAME).startSpan('routing');
    try {
      const p = await this.resolvePlan(
        principal,
        protocol,
        wireBody,
        headers,
        agentId,
        signal,
        agentCalibration,
        bridge,
        routeAsks,
        admittedId,
      );
      span.setAttributes({
        'polyrouter.decision_layer': p.decision.decisionLayer,
        'polyrouter.tier': p.decision.tierKey ?? '',
        'polyrouter.model': p.meta[0]?.model.externalModelId ?? '',
        'polyrouter.cascade': p.cascade !== undefined,
      });
      return p;
    } catch (err) {
      if (err instanceof BridgeRequired) {
        // A hand-off to the batch bridge is a decision, not a failure (add-batch-bridge D3,
        // D19): the span records where the request went and stays unset, so a bridged turn
        // never reads as a routing error in a trace.
        const handoff = err.payload as BridgeHandoff;
        span.setAttributes({
          'polyrouter.tier': handoff.tier.key,
          'polyrouter.bridge.handoff': handoff.kind,
        });
      } else {
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      throw err;
    } finally {
      span.end();
    }
  }

  /**
   * The hand-off to the batch bridge (add-batch-bridge D3, D7). Phase 1 of the resolver decides
   * what the `model` field names, through `explicitTierOf` (the same pure function the resolver
   * calls, so the two cannot disagree): a tier key that is also an owned model id selects the
   * model, and that tier is never looked up or claimed, by its key or by an alias. When the field names a tier that is bridge-active
   * (stored `bridge` with a wholly reserved STORED chain, or its drain hint still ahead of now),
   * the claim lookup runs BEFORE the synchronous walk is chosen, so a retry of work already
   * bought is never paid twice by a tier that has since been switched off or edited.
   *
   * - A hit throws `BridgeRequired{attach}`.
   * - A miss throws `BridgeRequired{claim}` only for a tier that is `bridge`, wholly reserved
   *   and thereby eligible for NEW work; an inert stored `bridge` (its chain gained an
   *   unreserved entry, or was emptied) falls through to today's code.
   * - Everything else falls through: the synchronous walk, `batch_reserved_tier`, `empty_tier`,
   *   or the model of the same name. Nothing has been recorded, published or captured yet.
   */
  private async bridgeBranch(
    bridge: BridgeHook,
    principal: Principal,
    agentId: string,
    protocol: BridgeProtocol,
    wireBody: unknown,
    headers: NodeJS.Dict<string | string[]>,
    ir: NormalizedRequest,
    requestChars: number,
    snapshot: RoutingSnapshot,
  ): Promise<void> {
    const tier = bridgeTierOf(snapshot, ir.model);
    if (tier === null) return;
    const entries = snapshot.entriesByTierId.get(tier.id) ?? [];
    if (!bridge.isActive(tier, entries, new Date())) return;
    const found = await bridge.lookup({
      principal,
      agentId,
      tierKey: tier.key,
      protocol,
      wireBody,
      headers,
    });
    if (found.kind === 'attach') {
      throw new BridgeRequired<BridgeHandoff>({
        kind: 'attach',
        tier,
        job: found.decision.row,
        decision: found.decision,
        // The parsed request, so this waiter can hop the turn (add-bridge-fallback D5).
        request: ir,
        chars: requestChars,
      });
    }
    if (tier.interactiveMode === 'bridge' && isWhollyBatchReserved(entries)) {
      throw new BridgeRequired<BridgeHandoff>({
        kind: 'claim',
        tier,
        entries,
        protocol,
        wireBody,
        request: ir,
        chars: requestChars,
        slot: found.slot,
      });
    }
  }

  private async resolvePlan(
    principal: Principal,
    protocol: ClientProtocol,
    wireBody: unknown,
    headers: NodeJS.Dict<string | string[]>,
    agentId: string | null,
    signal: AbortSignal,
    agentCalibration: AgentCalibrationAttachment | null = null,
    bridge?: BridgeHook,
    routeAsks?: RouteAsks,
    admittedId?: string,
  ): Promise<Prepared> {
    const startedAt = Date.now();
    // The row id is allocated at admission so the in-flight registry entry and the
    // eventual request_log row share it (add-inflight-requests); the HTTP layer allocates it
    // there when it echoes it (add-request-id-echo-and-tag).
    const requestId = admittedId ?? randomUUID();
    const clientTag = parseClientTag(headers[CLIENT_TAG_HEADER]);
    // n>1 is rejected before normalization (the IR is n=1 and discards `n`), so
    // its explanatory message isn't overwritten by the generic body-parse catch
    // below. OpenAI-only: Anthropic has no `n` (E2.10).
    if (protocol === 'openai' && typeof wireBody === 'object' && wireBody !== null) {
      const n = (wireBody as { n?: unknown }).n;
      if (typeof n === 'number' && n > 1) {
        throw badRequest('n>1 is not supported; the router returns a single choice');
      }
    }
    const requestedThinking = readThinkingControl(protocol, wireBody);
    const client = getAdapter(protocol);
    let ir: NormalizedRequest;
    try {
      ir = client.requestIn(wireBody);
    } catch (err) {
      // A refused construct names its field, from the module's closed table (no client value).
      if (err instanceof UnsupportedRequestError) throw unsupportedParameter(err.message);
      throw badRequest('invalid request body');
    }
    const requestChars = safeChars(wireBody);

    const { snapshot, models } = await this.loadSnapshot(principal);
    // The batch bridge's branch point (add-batch-bridge D3): ahead of the sync-or-bridge
    // decision, and ONLY for a caller with an agent and a model field that reaches a
    // bridge-active tier. Every other request pays nothing here.
    const bridged = bridgeProtocolOf(protocol);
    if (bridge !== undefined && agentId !== null && bridged !== null) {
      await this.bridgeBranch(
        bridge,
        principal,
        agentId,
        bridged,
        wireBody,
        headers,
        ir,
        requestChars,
        snapshot,
      );
    }
    let decision = resolveRoute(snapshot, {
      modelField: ir.model,
      headers: normalizeHeaders(headers),
      ...(routeAsks?.pinnedTier !== undefined ? { pinnedTier: routeAsks.pinnedTier } : {}),
      ...(routeAsks?.agentDefaultTier !== undefined
        ? { agentDefaultTier: routeAsks.agentDefaultTier }
        : {}),
    });
    if (isRouteError(decision)) throw routeError(decision);

    // Auto routing (#13/#14) refines an `auto` request that fell through to the
    // default tier; explicit models and header tiers already won in Layer 0.
    let cascadePlan: CascadePlan | null = null;
    let stickyIntent: StickyIntent | undefined;
    let structuralVerdict: StructuralVerdict | undefined;
    let structuralEpoch: number | undefined;
    // WHICH scope's pair decided the band (add-per-agent-calibration). Paired
    // with the epoch because both counters default to 0 and advance
    // independently, so the epoch alone cannot say whose evidence a row is.
    // 'tenant' covers a row governed by the instance defaults too: the tenant
    // is the scope that would calibrate it, and an unpromoted agent bootstraps
    // from exactly these rows.
    let structuralScope: 'tenant' | 'agent' | undefined;
    let semanticVerdict: SemanticVerdict | undefined;
    let workloadVerdict: WorkloadVerdict | undefined;
    let learningGate: LearningGate = DISABLED_LEARNING_GATE;
    let learningEvidence: Float32Array | null = null;
    const genuineAuto = ir.model === AUTO_ALIAS && decision.decisionLayer === 'default';
    const configuredEffort = routeAsks?.autoThinkingEffort;
    const thinkingPolicy =
      genuineAuto && agentId !== null && configuredEffort !== undefined
        ? { effort: configuredEffort, clientControls: hasClientThinkingControl(requestedThinking) }
        : undefined;
    if (genuineAuto) {
      // Per-tenant opt-out (#20): the effective layers are the instance
      // capability masked by the tenant's preference. A disabled layer is
      // skipped; the Layer-0 default then stands (invariant 1).
      const layers = await this.effectiveAutoLayers(principal);
      // Sticky hold (add-sticky-auto-routing D1): ahead of classification, so a held turn
      // runs no classifier, baseline observation, embed, workload stage or cascade plan.
      const hold =
        layers.sticky && this.sticky !== undefined
          ? await this.holdFor(this.sticky, principal, agentId, ir, headers, snapshot)
          : {};
      stickyIntent = hold.intent;
      if (hold.decision !== undefined) {
        decision = hold.decision; // decision_layer 'sticky'
      } else if (layers.structural) {
        // Calibrated thresholds through the THREE-LEVEL chain (instance ->
        // tenant -> agent; add-per-agent-calibration). The tenant pair comes
        // from the SAME settings read as the layer gates; the agent pair rides
        // the record the auth guard already held — no extra read, no extra
        // await. Degrade-shaped at BOTH hops: an unusable agent pair falls to
        // the tenant pair, an unusable tenant pair to the instance defaults.
        const resolved = resolveThresholds(
          this.routingConfig.structural,
          layers.settings,
          agentCalibration,
          this.calibrationRails,
        );
        const thresholds = { high: resolved.high, low: resolved.low };
        // The stamp travels as a PAIR, taken from the same resolution: an
        // agent-decided row carries the AGENT's epoch, everything else the
        // tenant's. Reading one from the resolver and the other from the
        // settings row is how the two would drift apart.
        const decidedScope: 'tenant' | 'agent' = resolved.scope === 'agent' ? 'agent' : 'tenant';
        const decidedEpoch =
          resolved.scope === 'agent'
            ? (agentCalibration?.calibrationEpoch ?? 0)
            : (layers.settings?.calibrationEpoch ?? 0);
        // Layer 1 CLASSIFICATION (band + workload verdicts) — no target lookup
        // yet (add-workload-routing D2): the workload stage runs between
        // classification and band resolution, so a claim pre-empts the band.
        const classified = await this.structural.classify(principal, agentId, ir, thresholds);
        // Semantic WORKLOAD stage (add-semantic-workloads D1/D2): ONLY for a
        // successful Layer-1 classification whose STRUCTURAL workload verdict
        // is `none` (or absent because the structural workload classifier alone
        // faulted) — a whole Layer-1 `skip` runs nothing — and only when the
        // tenant's semantic layer is effective and the workload source is
        // ready. ONE bounded embed; the vector is reused by Layer 2 below.
        // One stage-level fault boundary with two failure kinds: an EMBED
        // failure (throw/timeout, no evidence, degenerate vector) → no semantic
        // verdict AND Layer 2 `skip` for this request (one wait, never two); a
        // post-embed CLASSIFICATION throw → no semantic verdict, the vector KEPT
        // for Layer 2. Nothing here can fail or stall the request (invariant 1).
        let embedded: { text: string; vector: Float32Array } | null = null;
        let semanticEmbedFailed = false;
        let semanticWorkload: SemanticWorkloadVerdict | null = null;
        if (
          classified.kind === 'classified' &&
          (classified.workload === undefined || classified.workload.class === WORKLOAD_NONE) &&
          layers.semanticWorkload &&
          this.semantic.workloadEnabled
        ) {
          try {
            embedded = await this.semantic.embed(ir, { signal });
            if (embedded === null) {
              semanticEmbedFailed = true; // no usable vector — never reused
            } else {
              try {
                semanticWorkload = this.semantic.classifyWorkload(embedded.vector);
              } catch {
                semanticWorkload = null; // classification fault — the vector stays usable for L2
              }
            }
          } catch {
            embedded = null;
            semanticEmbedFailed = true;
            semanticWorkload = null;
          }
        }
        // The DECIDING workload verdict (D3): the structural class when it found
        // one; otherwise the semantic verdict (class or `none`, source semantic)
        // when the stage ran; otherwise the structural `none`/absent.
        const decidingWorkload: WorkloadVerdict | undefined =
          classified.kind !== 'classified'
            ? undefined
            : classified.workload !== undefined && classified.workload.class !== WORKLOAD_NONE
              ? classified.workload
              : (semanticWorkload ?? classified.workload);
        // The BAND SCOPE (add-workload-scoped-bands): the deciding class when it
        // names one — class-scoped band rules decide for the request (Layer 1,
        // Layer 2, the cascade plan) before the generic ones; `none` → null.
        const bandScope: string | null =
          decidingWorkload !== undefined && decidingWorkload.class !== WORKLOAD_NONE
            ? decidingWorkload.class
            : null;
        // Workload stage (add-workload-routing D3): a confident workload class
        // with a resolvable `auto_workload` target CLAIMS the request before
        // band targets / L2 / cascade. Its own try/catch — a fault is
        // "unclaimed" (invariant 1). `none` never claims. Source-agnostic: a
        // semantic `research`/`writing` verdict claims exactly like a
        // structural one (add-semantic-workloads).
        let claimed: RouteDecision | null = null;
        if (
          classified.kind === 'classified' &&
          decidingWorkload !== undefined &&
          decidingWorkload.class !== WORKLOAD_NONE
        ) {
          try {
            claimed = this.workload.claim(snapshot, decidingWorkload);
          } catch {
            claimed = null; // degrade to the unclaimed flow — never fail or stall
          }
        }
        // Telemetry commit is ATOMIC (add-workload-routing D2/D3): the three
        // verdict locals are set only after a successful claim or a non-skip
        // band resolution; a band-resolution `skip` leaves all three unset
        // (null columns incl. structural_epoch — today's whole-evaluate semantics).
        const evaln =
          claimed !== null
            ? ({ kind: 'skip' } as const) // band NEVER resolved for a claimed request
            : this.structural.resolveBand(snapshot, classified, bandScope);
        if (claimed !== null && classified.kind === 'classified') {
          decision = claimed; // decision_layer 'workload' — no band, no L2, no cascade
          structuralVerdict = classified.verdict;
          structuralEpoch = decidedEpoch;
          structuralScope = decidedScope;
          if (decidingWorkload !== undefined) workloadVerdict = decidingWorkload;
        } else if (evaln.kind !== 'skip') {
          // Telemetry (add-auto-decision-telemetry): every EVALUATED request
          // records its verdict — including ambiguous/unroutable fall-throughs.
          structuralVerdict = evaln.verdict;
          structuralEpoch = decidedEpoch;
          structuralScope = decidedScope;
          // Workload telemetry (add-workload-telemetry / add-semantic-workloads):
          // the DECIDING source's verdict rides the same commit; absent when no
          // source produced one.
          if (decidingWorkload !== undefined) workloadVerdict = decidingWorkload;
        }
        if (claimed !== null) {
          // claimed — nothing below runs
        } else if (evaln.kind === 'route') {
          decision = evaln.decision; // Layer 1 confident band
        } else if (evaln.kind === 'ambiguous') {
          // Layer 2 (semantic) refines ONLY the L1-ambiguous slice (add-
          // semantic-routing D1). A confident L2 band routes; a still-
          // ambiguous or unroutable L2 verdict hands to cascade/default. Every
          // L2 fault degrades to exactly today's L1-ambiguous flow.
          const gate = layers.semantic
            ? this.learningGate(layers.settings, snapshot)
            : DISABLED_LEARNING_GATE;
          // ONE embed per request (add-semantic-workloads D2): when the
          // workload stage embedded this request, Layer 2 classifies the band
          // from THAT vector; when the stage's embed failed, Layer 2 is skipped
          // (the one bounded wait is spent); otherwise today's evaluate.
          const sem = !layers.semantic
            ? ({ kind: 'skip' } as const)
            : embedded !== null
              ? await this.semantic.classifyBand(
                  embedded.vector,
                  principal,
                  snapshot,
                  gate,
                  bandScope,
                )
              : semanticEmbedFailed
                ? ({ kind: 'skip' } as const)
                : await this.semantic.evaluate(
                    principal,
                    ir,
                    snapshot,
                    gate,
                    { signal },
                    bandScope,
                  );
          if (sem.kind !== 'skip') semanticVerdict = sem.verdict;
          // The vector + gate for the learning contributor ride Prepared, set ONLY
          // for the L2-ambiguous slice (add-semantic-learning D1/D3) — the exact
          // requests whose cascade outcome becomes a weak label.
          if (sem.kind === 'ambiguous') {
            learningGate = gate;
            learningEvidence = sem.evidence;
          }
          if (sem.kind === 'route') {
            decision = sem.decision; // Layer 2 confident band — never cascades
          } else if (sem.kind === 'unroutable') {
            // A CONFIDENT L2 band whose target is missing/empty: the verdict
            // stands (recorded), the Layer-0 default serves — it does NOT
            // cascade (mirrors L1's unroutable; clink r2 High-1).
          } else if (layers.cascade) {
            // Only a still-AMBIGUOUS verdict or a SKIP (L2 not evaluated /
            // faulted) hands to the existing cascade candidate.
            cascadePlan = this.cascade.plan(snapshot, bandScope);
            // Learning evidence binds its revision to the GENERIC cheap chain
            // (add-semantic-learning): a plan whose SELECTED cheap leg is class-
            // scoped contributes nothing for this request (add-workload-scoped-
            // bands) — keyed on the selected leg, never the request's class.
            if (cascadePlan !== null && cascadePlan.cheapScoped) {
              learningEvidence = null;
              learningGate = DISABLED_LEARNING_GATE;
            }
          }
          // else: the Layer-0 default decision stands (invariant 1)
        }
        // else: the Layer-0 default decision stands (invariant 1)
      }
    }

    const capsRef: CapsRef = { current: new Map() };
    let primary = await this.buildBundle(
      principal,
      decision,
      models,
      signal,
      capsRef,
      thinkingPolicy,
    );

    let cascadeRaw: { cheap: Bundle; strong: Bundle } | null = null;
    if (cascadePlan !== null) {
      cascadeRaw = {
        cheap: await this.buildBundle(
          principal,
          cascadePlan.cheap,
          models,
          signal,
          capsRef,
          thinkingPolicy,
        ),
        strong: await this.buildBundle(
          principal,
          cascadePlan.strong,
          models,
          signal,
          capsRef,
          thinkingPolicy,
        ),
      };
    }

    // Output-cap capacity planning (add-output-cap-guardrails): resolve KNOWN
    // caps once (exact keys only, ONE batched read, fail-open to unknown), then
    // plan each WALKED chain. A client-named concrete model is fenced (provider
    // parity); an absent ask still resolves caps so the synthesized Anthropic
    // default can be capped to the dispatched model's limit (the closures in
    // `capsRef` read the populated map lazily at dispatch time).
    //
    // Capability deliverability (honest-model-capabilities) composes into the SAME
    // plan: the demand comes from the request, the evidence from the same batched
    // catalog read, and a member the catalog states cannot serve the request is
    // deferred — never dropped. The client-named fence covers both: a caller who
    // named the concrete model gets provider parity, not a reorder.
    const clientNamed = decision.decisionLayer === 'explicit' && decision.tierKey === null;
    const planAsk = clientNamed ? null : participatingAsk(ir.params.maxOutputTokens);
    const demand = clientNamed ? [] : capabilityDemandOf(ir);
    // The high-effort raise (raise-output-limit-for-high-effort) is NOT fenced for a client-named
    // model: it never lowers or reorders, and the failure it fixes happens there too.
    const raiseAsk =
      this.rt.outputLimitRaise && effortQualifiesForRaise(ir)
        ? participatingAsk(ir.params.maxOutputTokens)
        : null;
    // The load condition covers capability on its own: a request carrying images
    // with a NON-participating `max_tokens` (0, negative, fractional) satisfies
    // neither cap arm, and would otherwise skip capability planning entirely.
    if (
      planAsk !== null ||
      raiseAsk !== null ||
      ir.params.maxOutputTokens === undefined ||
      demand.length > 0
    ) {
      const allMeta = [
        ...primary.meta,
        ...(cascadeRaw !== null ? [...cascadeRaw.cheap.meta, ...cascadeRaw.strong.meta] : []),
      ];
      capsRef.current = await resolveCatalogFacts(
        (keys, at) => this.db.pricing.priceAtMany(keys, at),
        allMeta,
        new Date(startedAt),
      );
    }

    let cascade: CascadeBundle | undefined;
    let capacity: Prepared['capacity'];
    if (cascadeRaw !== null) {
      const { cheap, strong } = cascadeRaw;
      // Escalation walks strong then the Layer-0 default (reliable-core rescue).
      if (cheap.attempts.length > 0 && strong.attempts.length + primary.attempts.length > 0) {
        const escalationRaw: Bundle = {
          attempts: [...strong.attempts, ...primary.attempts],
          meta: [...strong.meta, ...primary.meta],
        };
        if (planAsk !== null || demand.length > 0) {
          // Plan per WALKED chain: the cheap chain and the CONCATENATED
          // strong-then-default escalation — never a source bundle alone.
          const cheapPlan = planWalkedChain(cheap, planAsk, capsRef.current, demand);
          const escPlan = planWalkedChain(escalationRaw, planAsk, capsRef.current, demand);
          cascade = {
            cheap: cheapPlan.bundle,
            escalation: escPlan.bundle,
            cheapTimeoutMs: this.cascade.cheapTimeoutMs,
            scope: reasonScopeOf(cascadePlan),
          };
          if (cheapPlan.capacity !== undefined || escPlan.capacity !== undefined) {
            capacity = {
              ...(cheapPlan.capacity !== undefined ? { cheap: cheapPlan.capacity } : {}),
              ...(escPlan.capacity !== undefined ? { escalation: escPlan.capacity } : {}),
            };
          }
        } else {
          cascade = {
            cheap,
            escalation: escalationRaw,
            cheapTimeoutMs: this.cascade.cheapTimeoutMs,
            scope: reasonScopeOf(cascadePlan),
          };
        }
      }
    }
    if (cascade === undefined && (planAsk !== null || demand.length > 0)) {
      const plan = planWalkedChain(primary, planAsk, capsRef.current, demand);
      primary = plan.bundle;
      if (plan.capacity !== undefined) capacity = { primary: plan.capacity };
    }

    if (primary.attempts.length === 0 && cascade === undefined) {
      throw serviceUnavailable('no usable provider for the route');
    }

    // Applied per WALKED chain, after deferral planning (which still plans from the client's
    // value), so every raised index is the one the walk and the trail use.
    if (raiseAsk !== null) {
      const facts = {
        ask: raiseAsk,
        requestChars,
        imageLoad: imageLoadOf(ir),
        caps: capsRef.current,
      };
      const raise = (bundle: Bundle, ann: CapacityAnnotations | undefined) =>
        applyOutputRaise(bundle, ann, facts, (outcome) =>
          this.metrics.recordOutputCapRaise(outcome),
        );
      if (cascade === undefined) {
        const raised = raise(primary, capacity?.primary);
        primary = raised.bundle;
        if (raised.capacity !== undefined) capacity = { primary: raised.capacity };
      } else {
        const cheap = raise(cascade.cheap, capacity?.cheap);
        const escalation = raise(cascade.escalation, capacity?.escalation);
        cascade = { ...cascade, cheap: cheap.bundle, escalation: escalation.bundle };
        if (cheap.capacity !== undefined || escalation.capacity !== undefined) {
          capacity = {
            ...(cheap.capacity !== undefined ? { cheap: cheap.capacity } : {}),
            ...(escalation.capacity !== undefined ? { escalation: escalation.capacity } : {}),
          };
        }
      }
    }

    // Fall-through transparency (add-auto-decision-telemetry / add-semantic-
    // routing): keyed on the FINAL construction (`cascade === undefined` — a
    // resolved plan whose bundles failed to materialize falls through too,
    // never the earlier plan-null check). The gate carries the ORDERED L1→L2
    // classification trail onto a default fall-through reason; the cascade
    // path threads the same trail through its own recorder construction.
    decision = withFallthroughSuffix(
      decision,
      structuralVerdict,
      semanticVerdict,
      cascade !== undefined,
    );

    // Body capture (add-body-capture): arm ONLY when the effective state can
    // persist (off / agent-never allocate nothing — the master kill). The
    // request is serialized NOW (media-stripped, capped); the response slot is
    // filled by whichever path serves; the recorder decides persistence at
    // outcome time from this state.
    const capCtx = await this.bodyCapture.contextFor(principal, agentId);
    let capture: Prepared['capture'];
    if (capCtx.mode !== 'off' && capCtx.override !== 'never') {
      const collector = new BoundedBlockCollector(this.bodyCapture.maxBytes);
      capture = {
        state: {
          mode: capCtx.mode,
          override: capCtx.override,
          epoch: capCtx.epoch,
          capturedAt: new Date(),
          maxBytes: this.bodyCapture.maxBytes,
          request: serializeClientRequest(wireBody, this.bodyCapture.maxBytes),
          responseBlocks: () => {
            if (collector.hasContent)
              return { blocks: collector.blocks(), truncated: collector.truncated };
            const b = capture?.buffered;
            return b !== undefined ? { blocks: b, truncated: false } : null;
          },
        },
        collector,
      };
    }

    const thinking = new ThinkingTraceCollector(
      requestedThinking,
      readWireOutputLimit(protocol, wireBody),
    );
    if (cascade !== undefined) {
      cascade = {
        ...cascade,
        cheap: { ...cascade.cheap, attempts: thinking.wrap('cheap', cascade.cheap.attempts) },
        escalation: {
          ...cascade.escalation,
          attempts: thinking.wrap('escalation', cascade.escalation.attempts),
        },
      };
    }

    return {
      client,
      requestId,
      ...(clientTag !== null ? { clientTag } : {}),
      protocol,
      routed: ir, // the model is retargeted per-attempt inside the walker
      thinking,
      structuredDemand: declaredStructuredOutput(ir),
      ...(structuralVerdict !== undefined ? { structuralVerdict } : {}),
      ...(structuralEpoch !== undefined ? { structuralEpoch } : {}),
      ...(structuralScope !== undefined ? { structuralScope } : {}),
      ...(semanticVerdict !== undefined ? { semanticVerdict } : {}),
      ...(workloadVerdict !== undefined ? { workloadVerdict } : {}),
      learningGate,
      learningEvidence,
      created: Math.floor(Date.now() / 1000),
      attempts:
        cascade === undefined ? thinking.wrap('primary', primary.attempts) : primary.attempts,
      meta: primary.meta,
      decision,
      startedAt,
      requestChars,
      principal,
      agentId,
      ...(stickyIntent !== undefined ? { stickyIntent } : {}),
      ...(cascade !== undefined ? { cascade } : {}),
      ...(capacity !== undefined ? { capacity } : {}),
      ...(capture !== undefined ? { capture } : {}),
    };
  }

  /**
   * The sticky hold for one `auto` request (add-sticky-auto-routing). A `decision` means the
   * conversation's pin routes it; an `intent` means it routes as usual and pins what serves it.
   * Never throws (invariant 1): every doubt is ordinary auto routing.
   */
  private async holdFor(
    store: StickyRoutingStore,
    principal: Principal,
    agentId: string | null,
    ir: NormalizedRequest,
    headers: NodeJS.Dict<string | string[]>,
    snapshot: RoutingSnapshot,
  ): Promise<{ decision?: RouteDecision; intent?: StickyIntent }> {
    try {
      // A pin could name a text-only tier, so an image anywhere bypasses the hold (D5).
      if (capabilityDemandOf(ir).includes('vision')) {
        this.metrics.recordStickyRouting('vision_bypass');
        return {};
      }
      const key = store.keyFor({
        owner: principal.kind === 'user' ? principal.userId : principal.orgId,
        agent: agentId,
        header: normalizeHeaders(headers)[SESSION_HEADER],
        messages: ir.messages,
      });
      if (key === null) {
        this.metrics.recordStickyRouting('no_key');
        return {};
      }
      if (!ir.messages.some((m) => m.role === 'assistant')) {
        this.metrics.recordStickyRouting('first_turn');
        return { intent: { key, overwrite: true } };
      }
      const read = await store.get(key);
      if (read.kind === 'fault') {
        this.metrics.recordStickyRouting('fault');
        return {};
      }
      if (read.kind === 'miss') {
        this.metrics.recordStickyRouting('miss');
        return { intent: { key, overwrite: false } };
      }
      if (read.kind === 'hit') {
        const { target, layer } = read.pin;
        const held = resolveTarget(
          snapshot,
          target,
          'sticky',
          `sticky: held ${target} (set by ${layer})`,
        );
        if (!isRouteError(held)) {
          this.metrics.recordStickyRouting('hit');
          return { decision: held };
        }
      }
      // A dead pin is REPLACED by what serves this request: an NX write would keep it.
      this.metrics.recordStickyRouting('unresolvable');
      return { intent: { key, overwrite: true } };
    } catch {
      this.metrics.recordStickyRouting('fault');
      return {};
    }
  }

  /** Pin the target that served (add-sticky-auto-routing D4): called from EVERY success record
   * site. Fire-and-forget; a row that did not end `success`/`fallback` pins nothing. */
  private holdOnServed(p: Prepared, served: AttemptMeta, status: RecordOutcome['status']): void {
    const intent = p.stickyIntent;
    if (this.sticky === undefined || intent === undefined) return;
    if (status !== 'success' && status !== 'fallback') return;
    const target = served.tierKey !== null ? `tier:${served.tierKey}` : `model:${served.modelId}`;
    const layer = p.cascade !== undefined ? 'cascade' : p.decision.decisionLayer;
    void this.sticky
      .put(intent.key, { target, layer }, { overwrite: intent.overwrite })
      .catch(() => 'fault' as const)
      .then((written) => {
        if (written === 'written') this.metrics.recordStickyRouting('pinned');
        else if (written === 'fault') this.metrics.recordStickyRouting('pin_fault');
      });
  }

  /** Resolve a decision's chain into lazy attempts + recording meta (owner-scoped
   * loads; adapters built lazily inside the breaker callback, #12). */
  private async buildBundle(
    principal: Principal,
    decision: RouteDecision,
    models: ModelRow[],
    signal: AbortSignal,
    capsRef: CapsRef,
    thinkingPolicy?: AgentThinkingPolicy,
  ): Promise<Bundle> {
    const attempts: ChainAttempt[] = [];
    const meta: AttemptMeta[] = [];
    for (const t of decision.chain) {
      // add-subscription-quota-display (design D5): the snapshot generation is read BEFORE the
      // row load, synchronously and with no I/O, so a row loaded after it is at least as new as
      // the generation, and an observation made with an older credential carries an older one.
      const usageGen = this.breaker.planUsageGeneration(t.providerId);
      const provider = await this.db.providers.findById(principal, t.providerId);
      const model = models.find((m) => m.id === t.modelId);
      if (!provider || !model) continue;
      meta.push({
        providerId: t.providerId,
        providerName: provider.name,
        modelId: t.modelId,
        tierKey: decision.tierKey,
        providerBaseUrl: provider.baseUrl,
        providerKind: provider.kind,
        providerBillingMode: provider.billingMode,
        providerProtocol: provider.protocol,
        listedContextWindow: model.listedContextWindow,
        model: {
          externalModelId: model.externalModelId,
          inputPricePer1m: model.inputPricePer1m,
          outputPricePer1m: model.outputPricePer1m,
          isFree: model.isFree,
          // The captured provider-listed estimate feeds the resolver's last-resort
          // fallback for recorded cost (record-listed-price-fallback).
          listedInputPricePer1m: model.listedInputPricePer1m,
          listedOutputPricePer1m: model.listedOutputPricePer1m,
          // ...and the listed cache rates beside it, so a cached request priced by
          // that fallback is not recorded as an unknown cost (add-batch-cache-pricing).
          listedCacheReadPricePer1m: model.listedCacheReadPricePer1m,
          listedCacheWritePricePer1m: model.listedCacheWritePricePer1m,
          listedIsFree: model.listedIsFree,
        },
      });
      const bounds = this.effectiveBounds(provider);
      // THIS member's probe patience (add-fallback-attempt-detail O1-C):
      // widened bounds + the lease its probe admission must be granted —
      // pre-computed HERE, where the effective (override-resolved) bounds live.
      const patience = probePatienceOf({
        firstByteTimeoutMs: bounds.firstByteTimeoutMs,
        idleTimeoutMs: bounds.idleTimeoutMs,
        eventMarginMs: this.rt.firstEventTimeoutMs - this.rt.firstByteTimeoutMs,
      });
      // add-provider-health-signals: THIS attempt's own state — filled by its
      // build, read by its settle hook — so two members of one provider (or two
      // concurrent requests) never share an incarnation guard.
      const health: AttemptHealthState = {};
      const reasoningLevels = resolveModelReasoningLevels(model, provider)?.levels;
      attempts.push({
        providerId: t.providerId,
        externalModelId: t.externalModelId,
        // The cap is read LAZILY at dispatch (capsRef is populated after the
        // bundle builds) so polyrouter's own synthesized Anthropic default can
        // be capped to THIS member's known limit (add-output-cap-guardrails).
        // A probe admission widens the adapter bounds (probe patience).
        buildAdapter: (admission?: BreakerAdmission) => {
          const key =
            provider.baseUrl !== null ? deriveModelKey(provider.baseUrl, t.externalModelId) : null;
          return this.chainAdapter(
            principal,
            provider,
            signal,
            key !== null ? capsRef.current.get(key)?.cap : undefined,
            admission?.isProbe === true,
            health,
          );
        },
        onSettle: attemptHealthHook(
          { db: this.db, oauth: this.oauth },
          principal,
          provider,
          health,
        ),
        // THIS member's stream watchdog bound (fix-long-call-timeouts): a
        // per-provider override must reach core even mid-chain beside
        // un-overridden members.
        firstEventTimeoutMs: bounds.streamEventTimeoutMs,
        probeFirstEventTimeoutMs: patience.firstEventTimeoutMs,
        probeLeaseMs: patience.leaseMs,
        // classify-plan-quota-errors: the plan-cooldown pause applies only to a row whose built
        // config carries a plan-error dialect — read from the row already loaded, no I/O, so a
        // provider without a dialect pays nothing (invariant 9). A plain import of the bundled
        // registry: no ProxyService constructor argument (the inference-proxy harness hand-wires).
        ...(keyPresetForRow(provider)?.region.errorDialect !== undefined
          ? { planCooldown: true as const }
          : {}),
        // add-subscription-quota-display (design D2/D6): passive plan-usage capture applies only
        // to a row whose ONE gate yields a dialect — read from the row already loaded, with no
        // I/O — so a provider without a source pays nothing (invariant 9).
        ...(planUsageSourcesFor(provider, this.oauth.identityBindingFor(provider))?.dialect !==
        undefined
          ? { onPlanUsage: planUsageHook(this.breaker, t.providerId, usageGen) }
          : {}),
        // add-reasoning-effort-mapping: THIS member's wire family (from its provider's protocol)
        // and resolved effort levels, both read from rows already loaded (no query, invariant 9).
        // The walker maps the request's effort per dispatched attempt and reports each outcome.
        ...(thinkingPolicy !== undefined
          ? {
              autoThinking: autoThinkingFor(thinkingPolicy, {
                baseUrl: provider.baseUrl,
                protocol: provider.protocol,
                kind: provider.kind,
                maxTokensSpelling: provider.maxTokensSpelling,
                model: model.externalModelId,
                levels: reasoningLevels,
              }),
            }
          : {}),
        effort: {
          family: effortFamilyOf(provider.protocol),
          levels: reasoningLevels ?? null,
          fitSameFamily: effortFitsSameFamily(provider.protocol),
          onOutcome: (outcome) => this.metrics.recordReasoningEffort(outcome),
        },
      });
    }
    return { attempts, meta };
  }

  /** Effective per-provider timeout bounds (fix-long-call-timeouts):
   * `override ?? instance default`, with the core stream bound derived at the
   * SAME fixed margin above the effective first-byte bound (E1.3 — the
   * adapter's typed timer must keep winning pre-headers races). */
  private effectiveBounds(provider: Pick<ProviderRow, 'firstByteTimeoutMs' | 'idleTimeoutMs'>): {
    firstByteTimeoutMs: number;
    idleTimeoutMs: number;
    streamEventTimeoutMs: number;
  } {
    const margin = this.rt.firstEventTimeoutMs - this.rt.firstByteTimeoutMs;
    const firstByteTimeoutMs = provider.firstByteTimeoutMs ?? this.rt.firstByteTimeoutMs;
    return {
      firstByteTimeoutMs,
      idleTimeoutMs: provider.idleTimeoutMs ?? this.rt.idleTimeoutMs,
      streamEventTimeoutMs: firstByteTimeoutMs + margin,
    };
  }

  /** Build a chain member's adapter; a setup failure (SSRF/config/decrypt)
   * becomes a classified, fallback-eligible ProviderError (skipped + trips the
   * breaker so it's skipped fast next time), counted per provider (#21) — EXCEPT a
   * `credential`-kind failure (add-subscription-oauth: revoked OAuth grant / IdP
   * outage), which passes through as-is: fallback-eligible but breaker-NEUTRAL,
   * because credential state is not upstream provider health. The built adapter is
   * wrapped with the `upstream` span + metrics decorator. */
  private async chainAdapter(
    principal: Principal,
    provider: ProviderRow,
    signal: AbortSignal,
    maxOutputCap?: number,
    probe = false,
    health?: AttemptHealthState,
  ): Promise<ProviderAdapter> {
    let adapter: ProviderAdapter;
    try {
      const built = await this.buildAdapter(principal, provider, maxOutputCap, probe);
      adapter = built.adapter;
      // add-provider-health-signals: THIS attempt's incarnation — the envelope its
      // build actually used (a lazy refresh's new one), read by its settle hook.
      if (health !== undefined) {
        health.used = {
          envelope: built.usedEnvelope,
          baseUrl: provider.baseUrl,
          protocol: provider.protocol,
        };
      }
    } catch (err) {
      this.metrics.upstreamSetupFailed(provider.name);
      if (err instanceof ProviderError && err.kind === 'credential') throw err;
      throw new ProviderError('unavailable', 'provider setup failed');
    }
    return observeAdapter(adapter, {
      provider: provider.name,
      clientAborted: () => signal.aborted,
      metrics: this.metrics,
    });
  }

  private servedContext(
    p: Prepared,
    walk: Extract<LegWalk, { servedIndex: number }>,
    endedMs: number,
  ): RecordingContext {
    // No terminal error: a served context's later post-commit failure never
    // enters `failures`, so its per-attempt trail carries no terminal marker.
    return this.contextFor(p, walk.servedIndex, walk, endedMs, null);
  }

  /** Total-chain failure is recorded against the primary (its leg's member 0 —
   * the price snapshot's source; the route record names the stopper). The
   * terminal error is the one reported to the client. The entry-composer marks the
   * matching entry and leaves a non-retryable stop unmarked
   * (identity mismatch). */
  private failedContext(
    p: Prepared,
    walk: Extract<LegWalk, { ended: WalkEnd }>,
    endedMs: number,
    error = walk.error,
  ): RecordingContext {
    return this.contextFor(p, 0, walk, endedMs, error);
  }

  /** The recording context of a primary (non-cascade) walk — every settle of that
   * walk: plain, workload-routed, and a cascade plan whose bundles never
   * materialized. It carries the walk's one-leg route record (record-route-legs). */
  private contextFor(
    p: Prepared,
    metaIndex: number,
    walk: LegWalk,
    endedMs: number,
    terminalError: unknown,
  ): RecordingContext {
    const m = p.meta[metaIndex]!;
    const { failures } = walk;
    const servedIndex = 'servedIndex' in walk ? walk.servedIndex : null;
    const stopped = 'servedIndex' in walk ? undefined : walk.stopped;
    const trailEntries = attemptTrailEntries([{ failures, meta: p.meta }], terminalError);
    return {
      ...(trailEntries.length > 0 ? { attemptFailures: trailEntries } : {}),
      thinkingTrace: p.thinking.snapshot,
      routeLegs: routeLegsOf([
        { leg: 'primary', walk, meta: p.meta, capacity: p.capacity?.primary, endedMs },
      ]),
      principal: p.principal,
      requestId: p.requestId,
      ...(p.onSettle !== undefined ? { onSettle: p.onSettle } : {}),
      agentId: p.agentId,
      protocol: p.protocol,
      providerId: m.providerId,
      providerName: m.providerName,
      modelId: m.modelId,
      ...verdictFields(p),
      tierAssigned: p.decision.tierKey,
      decisionLayer: p.decision.decisionLayer,
      // A class-scoped band decision's ` scope=<class>` lands LAST (add-workload-
      // scoped-bands) — after the fall-back trail and the capacity notes.
      routingReason: withScope(
        withCapacity(
          reasonWithTrail(p.decision.routingReason, failures, p.meta),
          capacitySuffix(null, p.capacity?.primary, servedIndex, failures, stopped),
        ),
        p.decision.scope,
      ),
      // The header that chose the route (add-routing-header-visibility); the
      // cascade context (metaContext) never carries one by construction.
      ...(p.decision.matchedHeader !== null ? { routingHeader: p.decision.matchedHeader } : {}),
      ...(p.capture !== undefined ? { capture: p.capture.state } : {}),
      provider: {
        baseUrl: m.providerBaseUrl,
        kind: m.providerKind,
        billingMode: m.providerBillingMode,
        protocol: m.providerProtocol,
      },
      model: m.model,
      startedAt: p.startedAt,
      requestChars: p.requestChars,
    };
  }

  /** A cascade recording context for `meta[servedIndex]` (per-member tier + price),
   * `decision_layer='cascade'`, with the score + fallback trail in the reason.
   * The ordered L1→L2 classification trail is APPENDED (add-semantic-routing):
   * a cascaded request reached cascade THROUGH those verdicts, so its reason
   * carries them as a `; `-joined suffix — the same convention
   * `withFallthroughSuffix` uses for a default fall-through (clink set-Med-2). */
  private servedFrom(
    p: Prepared,
    meta: readonly AttemptMeta[],
    servedIndex: number,
    baseReason: string,
    score: number | null,
    failures: readonly AttemptFailure[],
    /** The leg-qualified per-attempt trail (add-fallback-attempt-detail),
     * composed at the call site so escalation rows aggregate BOTH executed
     * legs (cheap first) — the recorder persists it on `error`, `fallback`,
     * `cancelled` (the members walked before the client left; record-route-legs
     * design D6) and escalated `success` rows, and discards it only on a `success`
     * that did not escalate. Every settle site composes it, cancels included. */
    attemptTrail: readonly AttemptFailureEntry[],
    /** The plan's reason scope (add-workload-scoped-bands) — appended LAST, after
     * the quality marker, fall-back trail, capacity notes, and the trail. */
    scope: string | null,
    /** The executed legs' route record, in execution order (record-route-legs),
     * built by `routeLegsOf` at the settle site. */
    routeLegs: readonly RouteLeg[],
  ): RecordingContext {
    const reason = reasonWithTrail(`${baseReason} (q=${fmtQ(score)})`, failures, meta);
    const trail = classificationTrail(p);
    const ctx: RecordingContext = {
      ...this.metaContext(
        p,
        meta[servedIndex]!,
        withScope(trail === '' ? reason : `${reason}; ${trail}`, scope),
      ),
      ...(attemptTrail.length > 0 ? { attemptFailures: attemptTrail } : {}),
      routeLegs,
    };
    // The learning vector rides the SERVED context ONLY (add-semantic-learning
    // D1/3.1) — the recorder's sink contributes it at settle, then drops it.
    if (p.learningEvidence === null) return ctx;
    return {
      ...ctx,
      learning: {
        evidence: p.learningEvidence,
        enabled: p.learningGate.enabled,
        epoch: p.learningGate.epoch,
        revision: p.learningGate.evidenceRevision,
      },
    };
  }

  private metaContext(p: Prepared, m: AttemptMeta, reason: string): RecordingContext {
    return {
      principal: p.principal,
      thinkingTrace: p.thinking.snapshot,
      requestId: p.requestId,
      ...(p.onSettle !== undefined ? { onSettle: p.onSettle } : {}),
      agentId: p.agentId,
      protocol: p.protocol,
      providerId: m.providerId,
      providerName: m.providerName,
      modelId: m.modelId,
      tierAssigned: m.tierKey,
      decisionLayer: 'cascade',
      routingReason: reason,
      ...verdictFields(p),
      ...(p.capture !== undefined ? { capture: p.capture.state } : {}),
      provider: {
        baseUrl: m.providerBaseUrl,
        kind: m.providerKind,
        billingMode: m.providerBillingMode,
        protocol: m.providerProtocol,
      },
      model: m.model,
      startedAt: p.startedAt,
      requestChars: p.requestChars,
    };
  }

  /** Publish live presence for an admitted request (add-inflight-requests) and arm
   * its settle hook — the ONE admit-write site, after `prepare()` and before any
   * cascade delegation. Fire-and-forget; a no-op lease when the registry is absent. */
  private beginInflight(p: Prepared, stream: boolean): { settle: () => void } {
    const lease = this.inflight?.mark(p.principal, this.inflightEntryOf(p, stream)) ?? {
      settle: (): void => undefined,
      relabel: (): void => undefined,
      firstToken: (): void => undefined,
    };
    p.onSettle = () => lease.settle();
    p.onEscalate = (meta) => lease.relabel(inflightLabelsOf(meta));
    p.onFirstToken = (at) => lease.firstToken(at);
    return lease;
  }

  /** The in-flight entry for this request (add-inflight-requests): the FIRST
   * planned member of the bundle that executes first — the cheap bundle for a
   * cascade, the primary chain otherwise. A best-effort label; the durable row
   * corrects a fallback/escalation/breaker-skip. */
  private inflightEntryOf(p: Prepared, stream: boolean): InflightEntry {
    const m = (p.cascade?.cheap.meta ?? p.meta)[0];
    return {
      requestId: p.requestId,
      startedAt: p.startedAt,
      decisionLayer: p.cascade !== undefined ? 'cascade' : p.decision.decisionLayer,
      ...inflightLabelsOf(m),
      protocol: p.protocol,
      agentId: p.agentId,
      stream,
      firstTokenAt: null,
    };
  }

  private loadSnapshot(
    principal: Principal,
  ): Promise<{ snapshot: RoutingSnapshot; models: ModelRow[] }> {
    // Extracted to a shared loader so the learning sweep builds each tenant's
    // snapshot through the EXACT same code the hot path does (revision parity).
    return loadRoutingSnapshot(this.db, principal);
  }

  /** The adapter bounds for this call (probe patience, add-fallback-attempt-
   * detail): a half-open probe runs with the member's effective bounds widened
   * ×2 (capped at the ceiling) — first-byte, independently-resolved idle, and
   * the derived stream bound — so the dispatcher backstops derive above the
   * WIDENED typed bounds and the layer ordering holds. Non-probe calls keep
   * their exact effective bounds. */
  private callBounds(
    provider: Pick<ProviderRow, 'firstByteTimeoutMs' | 'idleTimeoutMs'>,
    probe: boolean,
  ): { firstByteTimeoutMs: number; idleTimeoutMs: number; streamEventTimeoutMs: number } {
    const bounds = this.effectiveBounds(provider);
    if (!probe) return bounds;
    const patience = probePatienceOf({
      firstByteTimeoutMs: bounds.firstByteTimeoutMs,
      idleTimeoutMs: bounds.idleTimeoutMs,
      eventMarginMs: this.rt.firstEventTimeoutMs - this.rt.firstByteTimeoutMs,
    });
    return {
      firstByteTimeoutMs: patience.firstByteTimeoutMs,
      idleTimeoutMs: patience.idleTimeoutMs,
      streamEventTimeoutMs: patience.firstEventTimeoutMs,
    };
  }

  private async buildAdapter(
    principal: Principal,
    provider: ProviderRow,
    maxOutputCap?: number,
    probe = false,
  ): Promise<{ adapter: ProviderAdapter; usedEnvelope: string | null }> {
    // Defensive synthesized default (add-output-cap-guardrails): where the IR
    // omits maxOutputTokens the Anthropic adapter synthesizes max_tokens from
    // this default — capped to the dispatched model's KNOWN limit so
    // polyrouter's own default can never doom the request. Only polyrouter's
    // synthesized value is corrected; a client value always passes through.
    const defaultMaxOutputTokens = cappedDefault(this.rt.defaultMaxOutputTokens, maxOutputCap);
    // ONE shared builder for the request, batch, and management paths (add-batch-
    // inference D4): credentials, OAuth, SSRF, quirks, and bounds resolve in one
    // place; only the surface mapping of a build failure is the proxy's own.
    let built: BuiltAdapterConfig;
    try {
      built = await this.adapterBuilder.buildConfigWithCredential(principal, provider, {
        defaultMaxOutputTokens,
        bounds: this.callBounds(provider, probe),
      });
    } catch (err) {
      if (err instanceof AdapterBuildError) throw serviceUnavailable(err.message);
      throw err;
    }
    return { adapter: this.factory(built.config), usedEnvelope: built.usedEnvelope };
  }
}

/** The fall-through reason suffix (add-auto-decision-telemetry), PURE and
 * unit-pinned: applied ONLY when the layer evaluated (`verdict`), the Layer-0
 * default ultimately stands, and NO cascade was finally constructed. The
 * caller keys `hasCascade` on the FINAL bundle (`cascade !== undefined`). */
export function withFallthroughSuffix(
  decision: RouteDecision,
  verdict: StructuralVerdict | undefined,
  semantic: SemanticVerdict | undefined,
  hasCascade: boolean,
): RouteDecision {
  // Only a DEFAULT fall-through with no cascade gets the trail suffix (a
  // cascade decision carries its own recorder-built trail; a semantic-routed
  // decision is not `default`). The trail is ORDERED L1→L2: the structural
  // verdict first, then the semantic verdict when Layer 2 evaluated.
  if (decision.decisionLayer !== 'default' || hasCascade) return decision;
  const parts: string[] = [];
  if (verdict !== undefined) parts.push(verdict.reason);
  if (semantic !== undefined) parts.push(semantic.reason);
  if (parts.length === 0) return decision;
  return { ...decision, routingReason: `${decision.routingReason}; ${parts.join('; ')}` };
}

/** The request-level fields every PARENT-row context carries: the client tag
 * (add-request-id-echo-and-tag) and the L1 verdict (add-auto-decision-telemetry): every parent request_log row of an evaluated request
 * carries the same band/score/source; absent verdict = all null. */
function verdictFields(p: Prepared): {
  clientTag?: string;
  structuralBand?: string;
  structuralScore?: number;
  structuralBandSource?: string;
  structuralEpoch?: number;
  structuralScope?: string;
  semanticBand?: string;
  semanticScore?: number;
  semanticSource?: string;
  semanticRevision?: string;
  workloadClass?: string;
  workloadScore?: number;
  workloadSource?: string;
  workloadRevision?: string;
} {
  const v = p.structuralVerdict;
  const s = p.semanticVerdict;
  const w = p.workloadVerdict;
  return {
    ...(p.clientTag !== undefined ? { clientTag: p.clientTag } : {}),
    ...(v !== undefined
      ? {
          structuralBand: v.band,
          structuralScore: v.score,
          structuralBandSource: v.declared ? 'declared' : 'threshold',
          // Decision-time freshness stamp (add-auto-threshold-calibration).
          ...(p.structuralEpoch !== undefined ? { structuralEpoch: p.structuralEpoch } : {}),
          ...(p.structuralScope !== undefined ? { structuralScope: p.structuralScope } : {}),
        }
      : {}),
    // Layer 2 telemetry (add-semantic-routing): the four columns travel
    // together — recorded on every parent row of an L2-evaluated request.
    ...(s !== undefined
      ? {
          semanticBand: s.band,
          semanticScore: s.score,
          semanticSource: s.source,
          semanticRevision: s.revision,
        }
      : {}),
    // Workload telemetry (add-workload-telemetry): the four columns travel
    // together — recorded on every parent row of an evaluated request.
    ...(w !== undefined
      ? {
          workloadClass: w.class,
          workloadScore: w.score,
          workloadSource: w.source,
          workloadRevision: w.revision,
        }
      : {}),
  };
}

/** Terminal-error detail for the recorder (add-request-error-detail): the
 * ProviderError's taxonomy fields verbatim — `providerMessage` is already
 * factory-sanitized at the capture layer. The recorder persists it only on
 * `status='error'` rows (central exclusivity gate). */
function recordedError(err: ProviderError): RecordedError {
  return {
    kind: err.kind,
    ...(err.status !== undefined ? { status: err.status } : {}),
    ...(err.providerMessage !== undefined ? { providerMessage: err.providerMessage } : {}),
    ...(err.requestId !== undefined ? { requestId: err.requestId } : {}),
    // fix-bad-request-dead-end: the retained classification. Where the message is a
    // fixed withheld marker, this is the ONLY thing on the row that says why the
    // provider refused — which is the half of the reported incident the message
    // policy deliberately cannot solve.
    ...(err.markers !== undefined ? { markers: err.markers } : {}),
  };
}

/** The ordered L1→L2 classification trail as a reason fragment (add-semantic-
 * routing): the structural verdict reason, then the semantic verdict reason,
 * `; `-joined — the same ordering `withFallthroughSuffix` appends to a default
 * fall-through. Empty when neither layer evaluated. Numbers-only (invariant 8). */
function classificationTrail(p: Prepared): string {
  const parts: string[] = [];
  if (p.structuralVerdict !== undefined) parts.push(p.structuralVerdict.reason);
  if (p.semanticVerdict !== undefined) parts.push(p.semanticVerdict.reason);
  return parts.join('; ');
}

/** The trail token of one failure: a plan-cooldown skip is `paused`
 * (classify-plan-quota-errors), a circuit skip `skip`, a dispatched failure its kind. */
function trailToken(f: AttemptFailure): string {
  if (f.skip === 'plan_cooldown') return 'paused';
  return f.dispatched === false ? 'skip' : f.error.kind;
}

/** The routing reason plus a sanitized fallback trail (kind@model — no raw
 * messages) so #11 records why earlier chain members failed (§7.4). A member
 * skipped by an open circuit breaker — never dispatched upstream — records
 * `skip@model` (add-fallback-attempt-detail): a pseudo-token deliberately
 * outside the provider-error taxonomy, so a never-contacted member cannot
 * impersonate an upstream failure. A member skipped by a plan cooldown records
 * `paused@model` (classify-plan-quota-errors), a second such pseudo-token. Absent
 * `dispatched` reads as dispatched. */
export function reasonWithTrail(
  reason: string,
  failures: readonly AttemptFailure[],
  meta: readonly AttemptMeta[],
): string {
  if (failures.length === 0) return reason;
  const trail = failures
    .map((f) => `${trailToken(f)}@${meta[f.index]?.model.externalModelId ?? '?'}`)
    .join(', ');
  return `${reason}; fell back after: ${trail}`;
}

/** One executed leg's walk record, paired for entry composition. Structural
 * (not `AttemptMeta`) so tests can build minimal fixtures. */
export interface AttemptTrailLeg {
  readonly failures: readonly AttemptFailure[];
  readonly meta: ReadonlyArray<{
    readonly providerId: string;
    readonly model: { readonly externalModelId: string };
  }>;
  readonly leg?: 'cheap' | 'escalation';
}

/** A final breaker skip cannot override a dispatched rate limit on a failed leg. */
function exhaustedAnswer(
  walk: Extract<LegWalk, { ended: WalkEnd }>,
  earlierFailures: readonly AttemptFailure[] = [],
): ProviderError {
  const last = walk.failures.at(-1);
  if (walk.ended !== 'exhausted' || last?.dispatched !== false || last.skip !== undefined) {
    return walk.error;
  }
  const isRateLimit = (failure: AttemptFailure): boolean =>
    failure.dispatched !== false &&
    failure.stop === undefined &&
    failure.error.kind === 'rate_limit' &&
    failure.error.status === 429;
  return (
    walk.failures.findLast(isRateLimit)?.error ??
    earlierFailures.findLast(isRateLimit)?.error ??
    walk.error
  );
}

/** Compose bounded failures in walk order. The last entry whose error matches
 * the client-facing error by identity carries the terminal marker. */
export function attemptTrailEntries(
  legs: readonly AttemptTrailLeg[],
  terminalError: unknown,
): AttemptFailureEntry[] {
  const entries: AttemptFailureEntry[] = [];
  let terminalIndex = -1;
  for (const { failures, meta, leg } of legs) {
    for (const f of failures) {
      const m = meta[f.index];
      const sizeCode = contextSizeCode(f.error.markers);
      if (f.error === terminalError) terminalIndex = entries.length;
      entries.push({
        index: f.index,
        providerId: m?.providerId ?? null,
        model: m?.model.externalModelId ?? '?',
        kind: f.error.kind,
        ...(f.error.status !== undefined ? { status: f.error.status } : {}),
        // fix-bad-request-dead-end: each member's OWN classification, so a RECOVERED
        // request's trail explains every refusal, not just the terminal one.
        ...(f.error.markers !== undefined ? { markers: f.error.markers } : {}),
        ...(sizeCode !== undefined ? { contextSizeCode: sizeCode } : {}),
        dispatched: f.dispatched !== false,
        ...(f.skip === 'plan_cooldown' ? { skipReason: f.skip } : {}),
        // keep-cheap-leg-attempt-trail (design D4): the walk's own deadline cut this
        // dispatched member off; `leg` says which walk.
        ...(f.stop === 'deadline' ? { stopReason: f.stop } : {}),
        ...(leg !== undefined ? { leg } : {}),
      });
    }
  }
  const terminal = entries[terminalIndex];
  if (terminal !== undefined) entries[terminalIndex] = { ...terminal, terminal: true };
  return entries.slice(0, ATTEMPT_FAILURES_MAX);
}

/** Plan ONE walked chain (add-output-cap-guardrails; capability composed in by
 * honest-model-capabilities): the deferral over atomically-paired attempts+meta,
 * plus the recorded annotations. Tail members get a per-attempt clamped copy
 * (their OWN cap); clamp strings are keyed by EFFECTIVE index and only recorded
 * for dispatched attempts (`capacitySuffix`).
 *
 * Both dimensions resolve by the EXACT catalog key ONLY. For capability that is
 * deliberately stricter than the read surfaces, which also consult the
 * native-family row and the provider's own claim: those are marked estimates, and
 * demoting a member below the order its owner configured on an estimate trades a
 * certain harm for a speculative one. Silence therefore never defers. */
export function planWalkedChain(
  bundle: Bundle,
  ask: number | null,
  caps: ReadonlyMap<string, CatalogFacts>,
  demand: readonly string[] = [],
): { bundle: Bundle; capacity: CapacityAnnotations | undefined } {
  const inputs = bundle.attempts.map((attempt, i) => {
    const meta = bundle.meta[i]!;
    const key =
      meta.providerBaseUrl !== null
        ? deriveModelKey(meta.providerBaseUrl, meta.model.externalModelId)
        : null;
    const facts = key !== null ? caps.get(key) : undefined;
    return {
      member: { attempt, meta },
      cap: facts?.cap ?? null,
      label: meta.model.externalModelId,
      // Only an ASSERTED `false` counts. An absent fact is unknown and keeps the
      // member exactly where its owner put it (invariant 1).
      capabilityShort: demand.filter(
        (d) =>
          (d === 'tools' && facts?.supportsTools === false) ||
          (d === 'vision' && facts?.supportsVision === false),
      ),
    };
  });
  const plan = planDeliverability(inputs, ask);
  const attempts: ChainAttempt[] = [];
  const meta: AttemptMeta[] = [];
  const clampByIndex = new Map<number, string>();
  const clampTo = new Map<number, number>();
  plan.members.forEach((m, i) => {
    meta.push(m.member.meta);
    if (m.clampTo === undefined) {
      attempts.push(m.member.attempt);
    } else {
      attempts.push({ ...m.member.attempt, maxOutputTokens: m.clampTo });
      clampByIndex.set(i, `output_cap_clamped ${ask ?? 0}→${m.clampTo} (${m.label})`);
      clampTo.set(i, m.clampTo);
    }
  });
  // The deferrals as structure (record-route-legs design D5): the same entries the
  // strings below render, keyed by the planner's EFFECTIVE index. Ordered by index,
  // and a member deferred for both reasons states the capability one first.
  const deferredList: RouteDeferral[] = [
    ...plan.capabilityDeferred.flatMap((d): RouteDeferral[] => {
      const capabilities = ROUTE_CAPABILITIES.filter((c: RouteCapability) =>
        d.capabilities.includes(c),
      );
      return capabilities.length > 0
        ? [{ index: d.index, model: d.label, reason: 'capability', capabilities }]
        : [];
    }),
    ...plan.deferred.map((d): RouteDeferral => ({
      index: d.index,
      model: d.label,
      reason: 'output_cap',
      cap: d.cap,
    })),
  ].sort((a, b) => a.index - b.index);
  const capReason =
    plan.deferred.length > 0
      ? `output_cap_deferred ${plan.deferred.map((d) => `${d.label}(${d.cap}<${ask ?? 0})`).join(', ')}`
      : null;
  // A capability deferral is a ROUTING decision, not a member failure: it rides
  // the routing reason and never enters the failure trail or the status
  // precedence. Same shape and same placement as the capacity reason.
  const capabilityReason =
    plan.capabilityDeferred.length > 0
      ? `capability_deferred ${plan.capabilityDeferred
          .map((d) => `${d.label}(${d.capabilities.join('+')})`)
          .join(', ')}`
      : null;
  const deferred =
    capReason !== null && capabilityReason !== null
      ? `${capReason}; ${capabilityReason}`
      : (capReason ?? capabilityReason);
  const capacity =
    deferred !== null || clampByIndex.size > 0
      ? { deferred, clampByIndex, ask, deferredList, clampTo }
      : undefined;
  return { bundle: { attempts, meta }, capacity };
}

/**
 * Raise ONE walked chain's small output limit for a high-effort request
 * (raise-output-limit-for-high-effort): each attempt to its own member's room, from the exact
 * catalog key plus the model row's listed window. A clamped member and an `openai_responses`
 * one (its adapter drops the limit) are left alone. The returned annotations carry a state per
 * raised index that the walk's callbacks fill in, so the reason names dispatched raises only.
 */
export function applyOutputRaise(
  bundle: Bundle,
  capacity: CapacityAnnotations | undefined,
  facts: {
    readonly ask: number;
    readonly requestChars: number;
    readonly imageLoad: ReturnType<typeof imageLoadOf>;
    readonly caps: ReadonlyMap<string, CatalogFacts>;
  },
  count: (outcome: 'raised' | 'refused_retried') => void,
): { bundle: Bundle; capacity: CapacityAnnotations | undefined } {
  const raises = new Map<number, RaiseState>();
  const attempts = bundle.attempts.map((attempt, i): ChainAttempt => {
    const meta = bundle.meta[i]!;
    if (attempt.maxOutputTokens !== undefined || meta.providerProtocol === 'openai_responses') {
      return attempt;
    }
    const key =
      meta.providerBaseUrl !== null
        ? deriveModelKey(meta.providerBaseUrl, meta.model.externalModelId)
        : null;
    const known = key !== null ? facts.caps.get(key) : undefined;
    const to = raisedOutputTarget({
      ask: facts.ask,
      cap: known?.cap,
      catalogWindow: known?.contextWindow,
      listedWindow: meta.listedContextWindow,
      requestChars: facts.requestChars,
      imageLoad: facts.imageLoad,
    });
    if (to === null) return attempt;
    const state: RaiseState = {
      from: facts.ask,
      to,
      label: meta.model.externalModelId,
      sent: false,
    };
    raises.set(i, state);
    return {
      ...attempt,
      raise: {
        maxOutputTokens: to,
        onDispatch: () => {
          state.sent = true;
          count('raised');
        },
        onRefused: (kind) => {
          state.refused = kind;
          count('refused_retried');
        },
      },
    };
  });
  if (raises.size === 0) return { bundle, capacity };
  const base = capacity ?? {
    deferred: null,
    clampByIndex: new Map<number, string>(),
    ask: null,
    deferredList: [],
    clampTo: new Map<number, number>(),
  };
  return { bundle: { attempts, meta: bundle.meta }, capacity: { ...base, raises } };
}

/** The reason notes of one raised attempt: nothing until it was dispatched. */
function raiseNotes(r: RaiseState): string[] {
  if (!r.sent) return [];
  const raised = `output_cap_raised ${r.from}→${r.to} (${r.label})`;
  return r.refused === undefined
    ? [raised]
    : [raised, `output_cap_raise_refused ${r.to}→${r.from} (${r.label}, ${r.refused})`];
}

/** The members ONE executed walked chain actually dispatched (record-route-legs
 * design D5): the served member, every dispatched failure (a member the walk's own
 * deadline cut off included), and a SENT member that stopped the walk — a
 * non-retryable stop, or a member a client cancel caught in flight before commit.
 * A circuit-open or plan-cooldown skip, a member never reached, and a stopper an
 * abort caught before it was sent are not in it. The reason's capacity note and the
 * route record's clamps both read this one set, so they never disagree. */
export function dispatchedIndexes(
  servedIndex: number | null,
  failures: readonly AttemptFailure[],
  stopped: WalkStopper | undefined,
): ReadonlySet<number> {
  const dispatched = new Set<number>();
  if (servedIndex !== null) dispatched.add(servedIndex);
  for (const f of failures) if (f.dispatched !== false) dispatched.add(f.index);
  if (stopped?.sent === true) dispatched.add(stopped.index);
  return dispatched;
}

/** The recorded capacity suffix for one EXECUTED walked chain: the plan-time
 * deferrals plus the clamps of attempts actually dispatched (`dispatchedIndexes`).
 * A tail member skipped by an open circuit (or never reached) records NO clamp; a
 * member the walk's own deadline cut off, and a sent member that stopped the walk
 * or was in flight at a cancel, record theirs (record-route-legs design D5 — this
 * closes the under-record keep-cheap-leg-attempt-trail accepted). A chain that
 * dispatched no member contributes nothing, its deferral note included
 * (fallback-routing): every member skipped, or a cancel or deadline before the
 * first send. Pass the walker's `stopped` on an unserved walk; a served walk has none. */
export function capacitySuffix(
  leg: 'cheap' | 'esc' | null,
  ann: Pick<CapacityAnnotations, 'deferred' | 'clampByIndex' | 'raises'> | undefined,
  servedIndex: number | null,
  failures: readonly AttemptFailure[],
  stopped?: WalkStopper,
): string | null {
  if (ann === undefined) return null;
  const dispatched = dispatchedIndexes(servedIndex, failures, stopped);
  if (dispatched.size === 0) return null;
  const parts: string[] = [];
  if (ann.deferred !== null) parts.push(ann.deferred);
  for (const [i, s] of ann.clampByIndex) if (dispatched.has(i)) parts.push(s);
  for (const [i, r] of ann.raises ?? []) if (dispatched.has(i)) parts.push(...raiseNotes(r));
  if (parts.length === 0) return null;
  const joined = parts.join('; ');
  return leg === null ? joined : `${leg}[${joined}]`;
}

/** One executed leg's walker result, as the route record reads it: a served walk
 * (`ok`/`stream`) or the way an unserved one ended. Both walkers' results fit. */
export type LegWalk =
  | { readonly servedIndex: number; readonly failures: readonly AttemptFailure[] }
  | {
      readonly ended: WalkEnd;
      readonly stopped?: WalkStopper;
      readonly error: ProviderError;
      readonly failures: readonly AttemptFailure[];
    };

/** One executed leg's facts at settle (record-route-legs design D2/D3/D5). */
export interface RouteLegFacts {
  readonly leg: RouteLegName;
  readonly walk: LegWalk;
  /** The leg's members in EFFECTIVE walk order (the walk's index space). */
  readonly meta: ReadonlyArray<{ readonly model: { readonly externalModelId: string } }>;
  readonly capacity: CapacityAnnotations | undefined;
  /** `legEndedMs` read immediately after the walker returned. */
  readonly endedMs: number;
  /** A served cheap leg the router did not keep: the quality gate judged its answer
   * bad, or its streamed replay failed after a passing verdict. Absent = kept. */
  readonly disposition?: 'gate_failed' | 'replay_failed';
}

/** Integer ms from the request's start (`p.startedAt`, the origin of `duration_ms`) to
 * now, clamped to >= 0 (record-route-legs design D4). One read per leg, taken
 * immediately after its walker returns. */
export function legEndedMs(startedAt: number): number {
  return Math.max(0, Math.round(Date.now() - startedAt));
}

/** The commit time (record-commit-time design D2): integer ms from the request's start
 * (`p.startedAt`, the origin of `duration_ms`) to the instant the served member's first
 * successful upstream event passed the commit gate (`committedAt`, read in the data
 * plane at that gate — never a keepalive, the early response commit, response headers
 * or a leg's `endedMs`). Clamped to >= 0 here; the recorder clamps it to `duration_ms`. */
export function commitOffsetMs(committedAt: number, startedAt: number): number {
  return Math.max(0, Math.round(committedAt - startedAt));
}

/** The route record for a request's executed legs, in execution order
 * (record-route-legs design D2/D3/D5). Every value is an enum, a boolean, a
 * non-negative integer or an external model id the reason already carries
 * (invariant 8). One builder for every settle site, so `escalation_source` and
 * the cheap leg's end cannot drift apart: `gate_failed` is set exactly where the
 * router escalates on the gate's verdict. */
export function routeLegsOf(legs: readonly RouteLegFacts[]): RouteLeg[] {
  return legs.map(routeLegOf);
}

/** An escalated row's `escalation_source`, as the projection of its cheap leg's end
 * (cascade-routing; record-route-legs design D3): `quality_gate` exactly when the
 * gate judged the cheap answer bad (`gate_failed`), `cheap_error` for every other
 * escalation (`exhausted`, `deadline`, `replay_failed`, an escalated `stopped`).
 * Derived, never passed beside the leg, so the two cannot disagree. */
export function escalationSourceOf(
  cheap: Pick<RouteLegFacts, 'disposition'>,
): 'quality_gate' | 'cheap_error' {
  return cheap.disposition === 'gate_failed' ? 'quality_gate' : 'cheap_error';
}

function routeLegOf(f: RouteLegFacts): RouteLeg {
  const { walk, meta, capacity } = f;
  const served = 'servedIndex' in walk;
  const servedIndex = served ? walk.servedIndex : null;
  const end: RouteLegEnd = served ? (f.disposition ?? 'served') : walk.ended;
  // The walker names a stopper only on `stopped`, `deadline` and `cancelled`.
  const stopper =
    !served && (end === 'stopped' || end === 'deadline' || end === 'cancelled')
      ? walk.stopped
      : undefined;
  const stopperModel =
    stopper !== undefined ? meta[stopper.index]?.model.externalModelId : undefined;
  const dispatched = dispatchedIndexes(servedIndex, walk.failures, stopper);
  // Deferrals and clamps follow the reason's rule exactly (`capacitySuffix`): a leg that
  // dispatched nothing records neither, and only a dispatched member records its clamp.
  const deferred = capacity !== undefined && dispatched.size > 0 ? capacity.deferredList : [];
  const clamps: RouteClamp[] = [];
  if (capacity !== undefined) {
    for (const [index, to] of capacity.clampTo) {
      const model = meta[index]?.model.externalModelId;
      if (dispatched.has(index) && model !== undefined) clamps.push({ index, model, to });
    }
  }
  // The ask rides exactly when an output-cap fact is recorded; a capability-only
  // deferral records none.
  const planAsk = capacity?.ask ?? null;
  const ask =
    planAsk !== null && (clamps.length > 0 || deferred.some((d) => d.reason === 'output_cap'))
      ? planAsk
      : null;
  return {
    leg: f.leg,
    end,
    endedMs: f.endedMs,
    ...(servedIndex !== null ? { servedIndex } : {}),
    ...(stopper !== undefined && stopperModel !== undefined
      ? {
          stopped: {
            index: stopper.index,
            model: stopperModel,
            sent: stopper.sent,
            // The stopper's own error is the walk result's (a non-retryable stop never
            // enters the trail); only a `stopped` end records it.
            ...(end === 'stopped' && !served
              ? {
                  kind: walk.error.kind,
                  ...(walk.error.status !== undefined ? { status: walk.error.status } : {}),
                }
              : {}),
          },
        }
      : {}),
    ...(ask !== null ? { ask } : {}),
    ...(deferred.length > 0 ? { deferred } : {}),
    ...(clamps.length > 0 ? { clamps } : {}),
  };
}

/** The synthesized Anthropic `max_tokens` default, capped to a KNOWN model
 * limit (add-output-cap-guardrails): unknown or larger cap → the configured
 * default unchanged. Applies on every path, client-named included — there is
 * no client value to preserve when the IR omits the ask. */
/** The `cancelled` outcome of a client abort during a cascade's cheap leg. An abort that
 * lands while an attempt is in flight is `uncertain` (the provider may have run it, so
 * the row stays billed); one that lands before the next cheap member dispatches is
 * stamped `not_sent` by the walker, so only that one records not billed. Shared by the
 * buffered and streamed paths so they cannot drift (zero-cost-unbilled-errors). */
export function cheapCancelOutcome(cheap: {
  readonly failures: readonly AttemptFailure[];
  readonly terminalBilling?: AttemptBilling | undefined;
}): RecordOutcome {
  return {
    status: 'cancelled',
    outputChars: 0,
    escalated: false,
    qualitySignal: null,
    unbilledWalk: walkUnbilled(chainBillingEvidence(cheap)),
  };
}

export function cappedDefault(configuredDefault: number, knownCap: number | undefined): number {
  return knownCap !== undefined ? Math.min(configuredDefault, knownCap) : configuredDefault;
}

/** Append capacity suffixes to a reason (null suffixes drop out). */
export function withCapacity(reason: string, ...suffixes: (string | null)[]): string {
  const present = suffixes.filter((s): s is string => s !== null);
  return present.length === 0 ? reason : `${reason}; ${present.join('; ')}`;
}

/** EXACT-key catalog facts for the given members in ONE `priceAtMany` batch
 * (add-output-cap-guardrails; widened by honest-model-capabilities): dedupe the
 * derived keys across ALL walked chains, one read at one instant, and project the
 * output cap AND the capability flags off the SAME rows — three more columns on
 * rows already fetched, so capability costs no query, no round trip, and no
 * deadline of its own (invariant 9).
 *
 * Fail-open: any rejection degrades EVERY member to unknown — discovery never
 * fails an otherwise routable request (invariant 1). No native-family fallback,
 * no model-row source, no bare-id match, no cache, and NO bespoke deadline (the
 * read shares the snapshot loads' pool posture). The estimate tiers describe a
 * model on the read surfaces; they never demote a member here. */
export async function resolveCatalogFacts(
  priceAtMany: (
    keys: readonly string[],
    at: Date,
  ) => Promise<
    readonly {
      modelKey: string;
      maxOutputTokens: number | null;
      contextWindow?: number | null;
      supportsTools?: boolean | null;
      supportsVision?: boolean | null;
    }[]
  >,
  metas: readonly { providerBaseUrl: string | null; model: { externalModelId: string } }[],
  at: Date,
): Promise<ReadonlyMap<string, CatalogFacts>> {
  const keys = new Set<string>();
  for (const m of metas) {
    if (m.providerBaseUrl === null) continue;
    const key = deriveModelKey(m.providerBaseUrl, m.model.externalModelId);
    if (key !== null) keys.add(key);
  }
  if (keys.size === 0) return new Map();
  try {
    const rows = await priceAtMany([...keys], at);
    const facts = new Map<string, CatalogFacts>();
    for (const r of rows) {
      const cap = r.maxOutputTokens;
      const window = r.contextWindow;
      facts.set(r.modelKey, {
        ...(cap !== null && Number.isInteger(cap) && cap > 0 ? { cap } : {}),
        ...(typeof window === 'number' && Number.isInteger(window) && window > 0
          ? { contextWindow: window }
          : {}),
        // Null is UNKNOWN and is dropped here, so only an asserted boolean can
        // ever reach the planner — and only an assertion defers a member.
        ...(typeof r.supportsTools === 'boolean' ? { supportsTools: r.supportsTools } : {}),
        ...(typeof r.supportsVision === 'boolean' ? { supportsVision: r.supportsVision } : {}),
      });
    }
    return facts;
  } catch {
    return new Map(); // fail-open (spec'd): all unknown, request routes as today
  }
}

/** `cascade: escalated cheap→<served-tier>` (names the tier that actually served,
 * `default` on a reliable-core rescue). */
function escalatedReason(meta: readonly AttemptMeta[], servedIndex: number): string {
  return `cascade: escalated cheap→${meta[servedIndex]?.tierKey ?? 'model'}`;
}

function fmtQ(score: number | null): string {
  return score === null ? 'n/a' : score.toFixed(2);
}

/** Rough request size for the input-token estimate; never throws. */
function safeChars(body: unknown): number {
  try {
    return JSON.stringify(body)?.length ?? 0;
  } catch {
    return 0;
  }
}

function normalizeHeaders(
  headers: NodeJS.Dict<string | string[]>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
  }
  return out;
}
