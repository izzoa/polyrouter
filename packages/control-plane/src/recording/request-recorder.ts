import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { trace, type SpanContext } from '@opentelemetry/api';
import {
  resolveUsage,
  serializeResponseContent,
  type CapturedText,
  type ContentBlock,
  type PartialUsage,
  type ResolvedUsage,
  type NormalizedStopReason,
} from '@polyrouter/data-plane';
import type { AttemptFailureEntry, RouteLeg, ThinkingTrace } from '@polyrouter/shared';
import type {
  BodyCaptureMode,
  BodyCaptureOverride,
  ModelRow,
  Principal,
  ProviderRow,
} from '@polyrouter/shared/server';
import { shouldPersistBodies } from '../body-capture/effective-mode';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { TRACER_NAME } from '../observability/tracing';
import type { ClientProtocol } from '../proxy/proxy-errors';
import {
  LogWriter,
  type CapturedBodyDraft,
  type DraftPricing,
  type RequestLogDraft,
} from './log-writer';

/** Per-request capture state (add-body-capture), carried on the recording
 * context so EVERY record path — plain, fallback, cascade — makes the persist
 * decision at ONE site (below), at outcome time. `responseBlocks` is a closure
 * over the proxy's per-request state (collector or buffered content). */
export interface RequestCaptureState {
  readonly mode: BodyCaptureMode;
  readonly override: BodyCaptureOverride | null;
  readonly epoch: number;
  readonly capturedAt: Date;
  readonly maxBytes: number;
  readonly request: CapturedText;
  readonly responseBlocks: () => {
    blocks: readonly ContentBlock[];
    truncated: boolean;
  } | null;
}

/** The status recorded on a RequestLog. `fallback` = a later chain member served
 * after a predecessor failed (#12). `cancelled` = the CLIENT aborted (disconnected),
 * which is neither a provider error nor an alertable failure (A-3). */
export type RecordStatus = 'success' | 'error' | 'fallback' | 'cancelled';

/** Everything needed to record a request, captured by the proxy for the SERVED
 * member (which may differ from the primary when a fallback served, #12). */
export interface RecordingContext {
  readonly principal: Principal;
  /** The row id, pre-allocated at admission (add-inflight-requests) so the served
   * request_log row and its in-flight registry entry share one id. */
  readonly requestId: string;
  /** Fires once at settle (add-inflight-requests): clears the in-flight registry
   * entry + stops its lease. Set by the proxy; invoked by `record()` only (never
   * `recordAttempt`, which is a sub-attempt, not a request-settle point). */
  readonly onSettle?: () => void;
  readonly agentId: string | null;
  /** The client's validated `x-polyrouter-tag` (add-request-id-echo-and-tag). */
  readonly clientTag?: string;
  /** Client protocol — a #21 metric label, never persisted. */
  readonly protocol: ClientProtocol;
  readonly providerId: string | null;
  /** Provider display name — a #21 metric label, never persisted. */
  readonly providerName: string;
  readonly modelId: string | null;
  readonly tierAssigned: string | null;
  readonly decisionLayer: string;
  /** Human-readable reason, including the fallback trail (#12). */
  readonly routingReason: string;
  /** The header that CHOSE the route (add-routing-header-visibility) — one
   * grouped pair so a value can never be drafted without its name; absent for
   * every non-`header` layer. `value` is null for custom rules (their
   * configured value can be a credential — never recorded). */
  readonly routingHeader?: { readonly name: string; readonly value: string | null };
  /** L1 decision telemetry (add-auto-decision-telemetry) — the request-level
   * verdict; all absent when the layer did not evaluate. */
  readonly structuralBand?: string;
  readonly structuralScore?: number;
  readonly structuralBandSource?: string;
  /** The tenant's calibration epoch at DECISION time (add-auto-threshold-
   * calibration) — the calibrator's freshness stamp; absent when unevaluated. */
  readonly structuralEpoch?: number;
  /** L2 decision telemetry (add-semantic-routing) — the request-level semantic
   * verdict; all four absent when Layer 2 did not evaluate. */
  readonly semanticBand?: string;
  readonly semanticScore?: number;
  readonly semanticSource?: string;
  readonly semanticRevision?: string;
  /** Workload telemetry (add-workload-telemetry) — the request-level workload
   * verdict; all four absent when the classifier did not evaluate. */
  readonly workloadClass?: string;
  readonly workloadScore?: number;
  readonly workloadSource?: string;
  readonly workloadRevision?: string;
  /** `protocol` is the UPSTREAM's wire protocol (the serving provider's), not this
   * context's client `protocol`: cost prices a cache write by it (add-batch-cache-pricing).
   * `kind` and `billingMode` are the DISPATCH-TIME provider row's values, never re-read at write
   * time (stop-pricing-subscriptions D3/D13): they decide the recorded price source. */
  readonly provider: Pick<ProviderRow, 'baseUrl' | 'kind' | 'billingMode' | 'protocol'>;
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
  readonly startedAt: number;
  /** Character count of the request body (for the input-token estimate). */
  readonly requestChars: number;
  /** Armed body capture (add-body-capture); absent = nothing is ever stored.
   * The recorder — not the call sites — decides persistence from the outcome.
   * Attempt-ledger rows (`recordAttempt`) deliberately ignore it: only the
   * served exchange is ever captured. */
  readonly capture?: RequestCaptureState;
  /** Per-attempt failure metadata (add-fallback-attempt-detail): the pre-commit
   * walked failure/skip trail across every executed leg, composed by the proxy's
   * context builders (leg-qualified for cascade legs, terminal marker set by
   * error identity). Persisted on `error`, `fallback` and `cancelled` rows and on
   * an escalated `success` row; discarded only on a `success` that did not escalate.
   * The recorder gates centrally below, separately from the terminal error detail. */
  readonly attemptFailures?: readonly AttemptFailureEntry[];
  /** The route record (record-route-legs): one entry per executed leg of the walk
   * that settled this row, in execution order, built by the proxy's context
   * builders (`routeLegsOf`). Persisted on EVERY status when non-empty, `cancelled`
   * included; absent on rows no walk produced (batch settlement). */
  readonly routeLegs?: readonly RouteLeg[];
  /** Read after the stream settles, when any final upstream usage has arrived. */
  readonly thinkingTrace?: () => ThinkingTrace;
  /** The commit time (record-commit-time design D2/D3): ms from `startedAt` to the
   * instant the served member's first successful upstream event passed the commit
   * gate. Set ONLY by the two streamed sites whose walk committed (the primary stream
   * and the streamed escalation) — never by a buffered builder, a pre-commit failure,
   * the cascade replay or batch settlement, so every other row records null. The
   * recorder normalizes it once (`normalizeCommittedMs`) for both the draft and the
   * `polyrouter_stream_commit_seconds` histogram. */
  readonly committedMs?: number;
  /** The L2-ambiguous request's IN-MEMORY embedding + its decision-time learning
   * gate (add-semantic-learning D1/D3). Set ONLY by the proxy's `servedFrom()`
   * (cascade-settle) — NEVER by any other context builder — and consumed ONLY by
   * the learning sink below; the vector never enters the draft, a log, or a
   * metric (invariant 8). */
  readonly learning?: {
    readonly evidence: Float32Array;
    readonly enabled: boolean;
    readonly epoch: number;
    readonly revision: string;
  };
}

/** Terminal provider-error detail (add-request-error-detail). `providerMessage`
 * arrives pre-sanitized from the capture factory (the adapter layer); the writer
 * re-applies the credential-free scrub defensively. */
export interface RecordedError {
  readonly kind: string;
  readonly status?: number;
  readonly providerMessage?: string;
  readonly requestId?: string;
  /** The provider's retained classification values (fix-bad-request-dead-end).
   * Allowlisted identifiers, never prose — this is what makes a WITHHELD message
   * diagnosable, which is the half of the reported incident the message policy
   * cannot solve. */
  readonly markers?: readonly string[];
}

export interface RecordOutcome {
  readonly finishReason?: NormalizedStopReason;
  readonly status: RecordStatus;
  readonly providerUsage?: PartialUsage;
  readonly outputChars: number;
  /** #14 cascade: whether the request escalated cheap→strong. */
  readonly escalated?: boolean;
  /** #14 cascade: the numeric quality score (or null on a fail-open error). */
  readonly qualitySignal?: number | null;
  /** WHY an escalated request escalated (add-auto-threshold-calibration):
   * `quality_gate` = the gate scored the cheap answer bad; `cheap_error` =
   * every other pre-commit escalation. Recorded only with `escalated=true`
   * (the recorder gates centrally — the DB CHECK backstops). */
  readonly escalationSource?: 'quality_gate' | 'cheap_error';
  /** Terminal error detail — persisted ONLY when `status === 'error'` (the
   * recorder centrally discards it otherwise; a served or cancelled request
   * records no provider fault). */
  readonly error?: RecordedError;
  /** The proxy's fold of the walk's billing evidence (zero-cost-unbilled-errors
   * D2): true iff EVERY executed attempt was never sent or provider-rejected (the
   * data-plane's `walkUnbilled`). It is only an INPUT to the recorder's central
   * not-billed gate below — never the decision itself — and absent means "no
   * evidence", which records billed exactly as before this change (fail-safe). */
  readonly unbilledWalk?: boolean;
}

/** DI token for the OPTIONAL learning-evidence sink (add-semantic-learning task
 * 3.3). The flag-gated semantic module binds it globally; when absent the
 * recorder simply never contributes. Kept as an interface of PRIMITIVES so the
 * recording module never depends on the semantic module. */
export const LEARNING_EVIDENCE_SINK = 'polyrouter:learning-evidence-sink';

/** Contributes a served L2-ambiguous request's embedding to per-tenant learning
 * evidence. Implementations MUST be bounded-synchronous, never throw, never
 * await, and never persist/log the vector (invariant 8). */
export interface LearningEvidenceSink {
  contribute(
    principal: Principal,
    epoch: number,
    evidence: Float32Array,
    revision: string,
    outcome: RecordOutcome,
  ): void;
}

/**
 * Builds a metadata-only request-log draft and enqueues it (#11). Fire-and-forget:
 * does NO DB work (no price lookup here — the writer resolves price under bounded
 * concurrency) and NEVER throws into the caller or the request path. For cascade
 * (#14), `record` returns the request id so `recordAttempt` can link a per-call
 * ledger row for a superseded cheap attempt.
 */
@Injectable()
export class RequestRecorder {
  private readonly logger = new Logger(RequestRecorder.name);

  constructor(
    private readonly writer: LogWriter,
    private readonly metrics: ProxyMetrics,
    @Optional()
    @Inject(LEARNING_EVIDENCE_SINK)
    private readonly learningSink?: LearningEvidenceSink,
  ) {}

  /** Record the served `request_log` row; returns its pre-allocated id. */
  record(ctx: RecordingContext, outcome: RecordOutcome): string {
    // Pre-allocated at admission (add-inflight-requests); still exactly one parent
    // request_log row per request, so this id never collides.
    const id = ctx.requestId;
    // #21 `recording.enqueue` span — explicitly the request-path enqueue; the
    // durable batch insert is traced separately in the writer.
    const span = trace.getTracer(TRACER_NAME).startSpan('recording.enqueue', {
      attributes: {
        'polyrouter.status': outcome.status,
        'polyrouter.decision_layer': ctx.decisionLayer,
      },
    });
    try {
      const durationMs = Math.max(0, Date.now() - ctx.startedAt);
      // record-commit-time D3: ONE normalized value feeds both the draft and the
      // histogram, so the row and the metric can never disagree.
      const committedMs = normalizeCommittedMs(ctx.committedMs, durationMs);
      const usage = this.usageOf(ctx, outcome);
      // THE not-billed decision site (zero-cost-unbilled-errors D2): one place, every
      // path, like the error-detail and body-capture gates. A success/fallback row —
      // or one carrying provider-reported usage — can never be not-billed even if a
      // call site passed the flag wrongly; the DB CHECK backstops the status half.
      const notBilled =
        outcome.unbilledWalk === true &&
        (outcome.status === 'error' || outcome.status === 'cancelled') &&
        outcome.providerUsage === undefined;
      const draft: RequestLogDraft = {
        id,
        principal: ctx.principal,
        agentId: ctx.agentId,
        ...(ctx.clientTag !== undefined ? { clientTag: ctx.clientTag } : {}),
        providerId: ctx.providerId,
        providerName: ctx.providerName,
        modelId: ctx.modelId,
        tierAssigned: ctx.tierAssigned,
        decisionLayer: ctx.decisionLayer,
        routingReason: ctx.routingReason,
        ...(ctx.routingHeader !== undefined ? { routingHeader: ctx.routingHeader } : {}),
        ...(ctx.structuralBand !== undefined ? { structuralBand: ctx.structuralBand } : {}),
        ...(ctx.structuralScore !== undefined ? { structuralScore: ctx.structuralScore } : {}),
        ...(ctx.structuralBandSource !== undefined
          ? { structuralBandSource: ctx.structuralBandSource }
          : {}),
        ...(ctx.structuralEpoch !== undefined ? { structuralEpoch: ctx.structuralEpoch } : {}),
        ...(ctx.semanticBand !== undefined ? { semanticBand: ctx.semanticBand } : {}),
        ...(ctx.semanticScore !== undefined ? { semanticScore: ctx.semanticScore } : {}),
        ...(ctx.semanticSource !== undefined ? { semanticSource: ctx.semanticSource } : {}),
        ...(ctx.semanticRevision !== undefined ? { semanticRevision: ctx.semanticRevision } : {}),
        ...(ctx.workloadClass !== undefined ? { workloadClass: ctx.workloadClass } : {}),
        ...(ctx.workloadScore !== undefined ? { workloadScore: ctx.workloadScore } : {}),
        ...(ctx.workloadSource !== undefined ? { workloadSource: ctx.workloadSource } : {}),
        ...(ctx.workloadRevision !== undefined ? { workloadRevision: ctx.workloadRevision } : {}),
        durationMs,
        status: outcome.status,
        // The token estimate, `usage_estimated`, error detail and trail ride the draft
        // unchanged: a not-billed row keeps its evidence, only its cost is zeroed (by
        // the writer, which still resolves the price snapshot).
        billed: !notBilled,
        usage,
        pricing: pricingOf(ctx),
        ...(outcome.escalated !== undefined ? { escalated: outcome.escalated } : {}),
        ...(outcome.qualitySignal !== undefined ? { qualitySignal: outcome.qualitySignal } : {}),
        // Provenance only ever rides an escalated row (fail-closed; DB CHECK
        // backstops the same rule).
        ...(outcome.escalated === true && outcome.escalationSource !== undefined
          ? { escalationSource: outcome.escalationSource }
          : {}),
        // Central exclusivity gate (add-request-error-detail): error detail is
        // dropped here unless the row IS an error — belt and suspenders over
        // the call sites.
        ...(outcome.status === 'error' && outcome.error !== undefined
          ? { error: outcome.error }
          : {}),
        // The trail follows the WALK, not the terminal outcome
        // (fix-bad-request-dead-end). This is a SEPARATE rule from the error-detail
        // gate above, deliberately: the five columns describe a TERMINAL error, which
        // a recovered request does not have, while the trail describes what the walk
        // DID, which it very much does. Gating the trail on `status === 'error'` would
        // discard the evidence for exactly the failures the widened `bad_request`
        // eligibility now works around — the walk's own success would erase the record
        // of why it was needed. An ESCALATED `success` keeps it too
        // (keep-cheap-leg-attempt-trail design D1): its status reads the escalation leg
        // alone, so a cheap leg that failed before the strong tier served cleanly is
        // `success`, and the trail is the only record of that leg. A `cancelled` row
        // keeps the members its walk recorded before the client left (record-route-legs
        // design D6): the member in flight did not fail, so by design it is never a
        // trail entry — the route record's `stopped` names it — and the trail is whole.
        // Only a `success` that did not escalate (no member failed) keeps null.
        ...((outcome.status === 'error' ||
          outcome.status === 'fallback' ||
          outcome.status === 'cancelled' ||
          (outcome.status === 'success' && outcome.escalated === true)) &&
        ctx.attemptFailures !== undefined &&
        ctx.attemptFailures.length > 0
          ? { attemptFailures: ctx.attemptFailures }
          : {}),
        // The route record rides EVERY status (record-route-legs design D6): how each
        // leg ended is the walk's fact whatever the row's status says. Each leg's
        // `endedMs` is clamped to this row's `duration_ms` — both are wall-clock reads
        // from `startedAt`, so a backward clock step could otherwise invert them.
        ...(ctx.routeLegs !== undefined && ctx.routeLegs.length > 0
          ? { routeLegs: clampEndedMs(ctx.routeLegs, durationMs) }
          : {}),
        ...(outcome.finishReason !== undefined ? { finishReason: outcome.finishReason } : {}),
        ...(ctx.thinkingTrace !== undefined ? { thinkingTrace: ctx.thinkingTrace() } : {}),
        // The commit time rides EVERY status its committed walk settles (record-commit-
        // time D2): a stream that failed or lost its client after commit keeps it.
        ...(committedMs !== undefined ? { committedMs } : {}),
        ...spanContextOf(),
      };
      // THE capture decision site (add-body-capture): one place, every path.
      const bodies = bodiesFor(ctx, outcome);
      if (bodies !== undefined) draft.bodies = bodies;
      this.writer.enqueue(draft);
      // Learning contribution (add-semantic-learning task 3.3): the ONE
      // cascade-settle site. The vector rode `ctx.learning` (set only by
      // servedFrom, never in the draft above); the sink labels the outcome and
      // accumulates, then drops it. Gated on the decision-time toggle; a fault
      // must never touch the request.
      if (ctx.learning?.enabled === true && this.learningSink !== undefined) {
        try {
          this.learningSink.contribute(
            ctx.principal,
            ctx.learning.epoch,
            ctx.learning.evidence,
            ctx.learning.revision,
            outcome,
          );
        } catch (err) {
          this.logger.warn(`learning contribution skipped: ${String(err)}`);
        }
      }
      // #21: emitted at ENQUEUE time so traffic stays visible during a DB
      // outage; exactly once per finalized inference request.
      this.metrics.recordRequest(
        ctx.protocol,
        ctx.decisionLayer,
        outcome.status,
        durationMs / 1000,
      );
      // record-commit-time D8: the SAME normalized value the draft carries, so the
      // histogram and the row can never disagree; a row without one observes nothing.
      if (committedMs !== undefined) {
        this.metrics.recordStreamCommit(ctx.protocol, ctx.decisionLayer, committedMs / 1000);
      }
      this.metrics.recordTokens(
        ctx.providerName,
        ctx.model.externalModelId,
        usage.inputTokens,
        usage.outputTokens,
      );
    } catch (err) {
      // Recording must never affect the request; swallow and log.
      this.logger.warn(`failed to record request log: ${String(err)}`);
    } finally {
      // Settle the in-flight registry entry (add-inflight-requests): fires exactly
      // once per request — record() is the single parent-row site — and never
      // throws into recording.
      try {
        ctx.onSettle?.();
      } catch {
        /* best-effort; settle must never affect recording */
      }
      span.end();
    }
    return id;
  }

  /** Record an additional billable call (a superseded cheap cascade attempt) as a
   * `request_attempt` ledger row linked to `requestLogId`. */
  recordAttempt(
    requestLogId: string,
    ctx: RecordingContext,
    outcome: RecordOutcome,
    attemptIndex: number,
  ): void {
    try {
      const usage = this.usageOf(ctx, outcome);
      this.writer.enqueueAttempt({
        id: randomUUID(),
        requestLogId,
        principal: ctx.principal,
        attemptIndex,
        tierKey: ctx.tierAssigned,
        providerId: ctx.providerId,
        providerName: ctx.providerName,
        modelId: ctx.modelId,
        status: outcome.status,
        usage,
        pricing: pricingOf(ctx),
        ...spanContextOf(),
      });
      // #21: a superseded cascade cheap call consumed real provider tokens —
      // billing counts it, so do token metrics (never `requests_total`).
      this.metrics.recordTokens(
        ctx.providerName,
        ctx.model.externalModelId,
        usage.inputTokens,
        usage.outputTokens,
      );
    } catch (err) {
      this.logger.warn(`failed to record request attempt: ${String(err)}`);
    }
  }

  private usageOf(ctx: RecordingContext, outcome: RecordOutcome): ResolvedUsage {
    return resolveUsage({
      ...(outcome.providerUsage !== undefined ? { providerUsage: outcome.providerUsage } : {}),
      requestChars: ctx.requestChars,
      outputChars: outcome.outputChars,
    });
  }
}

/** Build body drafts when the effective mode says this OUTCOME persists
 * (spec: master kill / override / errors_only matrix). Request always rides
 * when persisting; the response rides when any content assembled — flagged
 * `partial` for a cancelled or post-commit-error termination. */
function bodiesFor(ctx: RecordingContext, outcome: RecordOutcome): CapturedBodyDraft[] | undefined {
  const cap = ctx.capture;
  if (cap === undefined) return undefined;
  const persist = shouldPersistBodies({
    mode: cap.mode,
    override: cap.override,
    status: outcome.status,
    escalated: outcome.escalated === true,
  });
  if (!persist) return undefined;
  const partial = outcome.status === 'cancelled' || outcome.status === 'error';
  const drafts: CapturedBodyDraft[] = [
    {
      direction: 'request',
      content: cap.request.content,
      bytes: cap.request.bytes,
      truncated: cap.request.truncated,
      partial: false, // the request always arrived whole
      epoch: cap.epoch,
      capturedAt: cap.capturedAt,
    },
  ];
  const resp = cap.responseBlocks();
  if (resp !== null && resp.blocks.length > 0) {
    const serialized = serializeResponseContent(resp.blocks, cap.maxBytes);
    drafts.push({
      direction: 'response',
      content: serialized.content,
      bytes: serialized.bytes,
      truncated: serialized.truncated || resp.truncated,
      partial,
      epoch: cap.epoch,
      capturedAt: cap.capturedAt,
    });
  }
  return drafts;
}

/** The route record with each leg's `endedMs` no later than the row's `duration_ms`
 * (record-route-legs design D6): `endedMs <= duration_ms` holds for every row even
 * across a backward wall-clock step between the two reads. */
function clampEndedMs(legs: readonly RouteLeg[], durationMs: number): RouteLeg[] {
  return legs.map((l) => (l.endedMs > durationMs ? { ...l, endedMs: durationMs } : l));
}

/** The commit time a row records (record-commit-time design D3): rounded to whole ms
 * and clamped to `[0, durationMs]` — the backward-clock-step guard `clampEndedMs`
 * applies — or `undefined` when the context carries none or a non-finite value. */
export function normalizeCommittedMs(
  committedMs: number | undefined,
  durationMs: number,
): number | undefined {
  if (committedMs === undefined || !Number.isFinite(committedMs)) return undefined;
  return Math.min(Math.max(0, Math.round(committedMs)), durationMs);
}

function pricingOf(ctx: RecordingContext): DraftPricing {
  return {
    externalModelId: ctx.model.externalModelId,
    modelInputPricePer1m: ctx.model.inputPricePer1m,
    modelOutputPricePer1m: ctx.model.outputPricePer1m,
    modelIsFree: ctx.model.isFree,
    listedInputPricePer1m: ctx.model.listedInputPricePer1m,
    listedOutputPricePer1m: ctx.model.listedOutputPricePer1m,
    listedCacheReadPricePer1m: ctx.model.listedCacheReadPricePer1m,
    listedCacheWritePricePer1m: ctx.model.listedCacheWritePricePer1m,
    listedIsFree: ctx.model.listedIsFree ?? false,
    providerBaseUrl: ctx.provider.baseUrl,
    providerKind: ctx.provider.kind,
    billingMode: ctx.provider.billingMode,
    providerProtocol: ctx.provider.protocol,
    at: new Date(), // request-completion time — used for the immutable price lookup
  };
}

/** The active request span's context (for the writer's `recording.write` links,
 * #21). Empty when tracing is off — a no-op span has an invalid context. */
function spanContextOf(): { spanContext?: SpanContext } {
  const sc = trace.getActiveSpan()?.spanContext();
  return sc !== undefined && trace.isSpanContextValid(sc) ? { spanContext: sc } : {};
}
