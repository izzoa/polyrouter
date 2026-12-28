import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Link,
  type Span,
  type SpanContext,
} from '@opentelemetry/api';
import {
  ROUTE_CAPABILITIES,
  ROUTE_LEG_ENDS,
  ROUTE_LEG_LIST_MAX,
  ROUTE_LEG_NAMES,
  ROUTE_LEGS_MAX,
  type AttemptFailureEntry,
  type RouteCapability,
  type RouteClamp,
  type RouteDeferral,
  sanitizeThinkingTrace,
  type RouteLeg,
  type ThinkingTrace,
  type RouteLegEnd,
  type RouteStopper,
} from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  encryptSecret,
  type PersistencePort,
  type Principal,
  type RequestBodyInsertItem,
  type RequestLogInsertInput,
  type RequestAttemptInsertInput,
} from '@polyrouter/shared/server';
import {
  PROVIDER_ERROR_KINDS,
  computeCost,
  sanitizeRequestId,
  scrubSecrets,
  type ResolvedUsage,
  type NormalizedStopReason,
} from '@polyrouter/data-plane';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { TRACER_NAME } from '../observability/tracing';
import { BODY_CAPTURE_CONFIG, type BodyCaptureConfig } from '../body-capture/body-capture.config';
import { PricingService } from '../pricing/pricing.service';
import { cacheWrite1hOf } from './cache-write-1h';
import { parseClientTag } from '../proxy/client-tag';

/** Pricing inputs captured at request-completion time, resolved later in the
 * writer against the effective-dated catalog at `at` (so cost stays immutable). */
export interface DraftPricing {
  readonly externalModelId: string;
  readonly modelInputPricePer1m: number | null;
  readonly modelOutputPricePer1m: number | null;
  readonly modelIsFree: boolean;
  /** The model's captured provider-listed estimate (record-listed-price-fallback)
   * — the resolver's last-resort fallback when the catalog is unknown. */
  readonly listedInputPricePer1m: number | null;
  readonly listedOutputPricePer1m: number | null;
  /** The listed cache-read / cache-write rates captured beside the pair
   * (add-batch-cache-pricing). REQUIRED, like the resolver's input fields: a copying
   * site that left one out would record a listed-priced cached request as unknown. */
  readonly listedCacheReadPricePer1m: number | null;
  readonly listedCacheWritePricePer1m: number | null;
  readonly listedIsFree: boolean;
  readonly providerBaseUrl: string | null;
  readonly providerKind: string;
  /** The serving provider's billing mode captured at dispatch beside `providerKind`
   * (stop-pricing-subscriptions D3/D13). REQUIRED like `providerProtocol`: a drafting site that
   * left it out would silently record a flat-rate or free custom provider as per-token, so it must
   * fail to compile instead. Read by the resolver for a `custom` provider only. */
  readonly billingMode: string;
  /** The serving provider's WIRE protocol — the upstream's, never the client's. REQUIRED,
   * so a drafting site that left it out fails to compile instead of recording a wrong
   * cost: `computeCost` prices a cache write by it (add-batch-cache-pricing D5). */
  readonly providerProtocol: string;
  readonly at: Date;
}

/** One captured body direction (add-body-capture) — PLAINTEXT held only in
 * writer memory under the byte budget; encrypted at flush, never logged. */
export interface CapturedBodyDraft {
  readonly direction: 'request' | 'response';
  readonly content: string;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly partial: boolean;
  readonly epoch: number;
  readonly capturedAt: Date;
}

/** A metadata-only request-log job. `id` is pre-allocated so a retry is
 * idempotent; the owner is the `principal` (forced at insert, not client input). */
export interface RequestLogDraft {
  readonly finishReason?: NormalizedStopReason;
  readonly id: string;
  readonly principal: Principal;
  readonly agentId: string | null;
  /** The client's tag (add-request-id-echo-and-tag); absent = null column. */
  readonly clientTag?: string;
  readonly providerId: string | null;
  /** Provider display name — #21 metric label only, never persisted. */
  readonly providerName: string;
  readonly modelId: string | null;
  readonly tierAssigned: string | null;
  readonly decisionLayer: string;
  readonly routingReason: string;
  /** The header that chose the route (add-routing-header-visibility) — grouped
   * pair, split into the two columns only at the row mapping; absent ⇒ nulls. */
  readonly routingHeader?: { readonly name: string; readonly value: string | null };
  readonly durationMs: number;
  readonly status: 'success' | 'error' | 'fallback' | 'cancelled';
  /** The recorder's not-billed verdict (zero-cost-unbilled-errors D2) — ALWAYS
   * present. `false` asks the writer to record a known $0 for a request no
   * provider ran; the writer re-derives the (cost, billed) pair from it plus the
   * status (below), so a malformed draft degrades to billed instead of reaching
   * the `request_log_not_billed_consistent` CHECK. */
  readonly billed: boolean;
  readonly usage: ResolvedUsage;
  readonly pricing: DraftPricing;
  /** L1 decision telemetry (add-auto-decision-telemetry); absent = null columns. */
  readonly structuralBand?: string;
  readonly structuralScore?: number;
  readonly structuralBandSource?: string;
  /** Decision-time calibration epoch (add-auto-threshold-calibration). */
  readonly structuralEpoch?: number;
  /** Decision-time calibration SCOPE (add-per-agent-calibration): which
   * scope's pair decided the band. Travels with the epoch because both
   * counters default to 0 — the pair is the key, not the epoch alone. */
  readonly structuralScope?: string;
  /** L2 decision telemetry (add-semantic-routing); absent = null columns. */
  readonly semanticBand?: string;
  readonly semanticScore?: number;
  readonly semanticSource?: string;
  readonly semanticRevision?: string;
  /** Workload telemetry (add-workload-telemetry); absent = null columns. */
  readonly workloadClass?: string;
  readonly workloadScore?: number;
  readonly workloadSource?: string;
  readonly workloadRevision?: string;
  /** #14 cascade: whether the request escalated cheap→strong. */
  readonly escalated?: boolean;
  /** #14 cascade: the numeric quality score (or null on a fail-open error). */
  readonly qualitySignal?: number | null;
  /** Escalation provenance (add-auto-threshold-calibration); only on escalated drafts. */
  readonly escalationSource?: 'quality_gate' | 'cheap_error';
  /** Terminal provider-error detail (add-request-error-detail) — present only
   * on `status='error'` drafts (the recorder enforces exclusivity). The message
   * arrives factory-sanitized; the writer re-applies the CREDENTIAL-FREE scrub
   * defensively (no secret is ever queued to enable more). */
  readonly error?: {
    readonly kind: string;
    readonly status?: number;
    readonly providerMessage?: string;
    readonly requestId?: string;
    /** Retained classification values (fix-bad-request-dead-end) — allowlisted
     * identifiers, re-checked defensively at the write below. */
    readonly markers?: readonly string[];
  };
  /** Per-attempt failure metadata (add-fallback-attempt-detail) — present on
   * `error`, `fallback` and `cancelled` drafts (fix-bad-request-dead-end: the trail
   * follows the WALK, not the terminal outcome; record-route-legs D6: a cancel keeps
   * the members walked before the client left) and on an escalated `success` draft
   * (keep-cheap-leg-attempt-trail); the recorder enforces that split. Structure
   * only: the entry shape admits no free-text field. */
  readonly attemptFailures?: readonly AttemptFailureEntry[];
  /** The route record (record-route-legs) — present on any status when a chain walk
   * settled the row. The writer REBUILDS it through `routeLegsColumn` before the
   * insert, so a malformed record is narrowed or nulled and never fails the batch. */
  readonly routeLegs?: readonly RouteLeg[];
  readonly thinkingTrace?: ThinkingTrace;
  /** The commit time (record-commit-time) — whole ms from the request's start to the
   * served member's model commit, already normalized and clamped to `durationMs` by the
   * recorder. Present only on a row whose streamed walk committed. The writer maps it
   * through `committedMsColumn`, so a malformed value is nulled and never fails the batch. */
  readonly committedMs?: number;
  /** The originating request's span context (#21 `recording.write` link);
   * absent when tracing is off. Never persisted. */
  readonly spanContext?: SpanContext;
  /** Captured bodies (add-body-capture) riding their PARENT draft — flushed
   * only after the log row lands (parent-first by construction; a failed or
   * evicted parent takes its bodies with it, never orphans). MUTABLE seam:
   * queue-budget eviction strips this field (drops counted). */
  bodies?: readonly CapturedBodyDraft[];
}

/** A per-billable-call ledger job (#14 cascade) — the superseded cheap attempt.
 * `requestLogId` links it to its request's served `request_log` row. */
export interface RequestAttemptDraft {
  readonly id: string;
  readonly requestLogId: string;
  readonly principal: Principal;
  readonly attemptIndex: number;
  readonly tierKey: string | null;
  readonly providerId: string | null;
  /** Provider display name — #21 metric label only, never persisted. */
  readonly providerName: string;
  readonly modelId: string | null;
  readonly status: 'success' | 'error' | 'fallback' | 'cancelled';
  readonly usage: ResolvedUsage;
  readonly pricing: DraftPricing;
  /** The originating request's span context (#21); never persisted. */
  readonly spanContext?: SpanContext;
}

export interface LogWriterConfig {
  readonly intervalMs: number;
  readonly batchSize: number;
  readonly maxQueue: number;
  readonly maxRetries: number;
  readonly backoffMs: number;
  /** Per-batch DB deadline (price lookup + insert). Bounds the shutdown drain so a
   * hung database cannot leave it (and the drop accounting) blocked forever. */
  readonly opTimeoutMs: number;
}
export const LOG_WRITER_CONFIG = 'polyrouter:log-writer-config';
export const DEFAULT_LOG_WRITER_CONFIG: LogWriterConfig = {
  intervalMs: 1000,
  batchSize: 100,
  maxQueue: 10_000,
  maxRetries: 3,
  backoffMs: 200,
  opTimeoutMs: 5000,
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Retained plaintext bytes of a draft's bodies (the byte-ledger unit). */
const bodyBytesOf = (bodies: readonly CapturedBodyDraft[]): number =>
  bodies.reduce((n, b) => n + Buffer.byteLength(b.content, 'utf8'), 0);

/** Map a draft's terminal-error detail to the five columns. Defense in depth is
 * CREDENTIAL-FREE (add-request-error-detail): the capture layer already ran the
 * exact-credential redaction (no secret is queued), so the writer re-applies
 * only the idempotent generic scrub + cap + request-id allowlist — and, for the
 * retained markers, the same generic scrub plus a re-check of the identifier shape
 * (fix-bad-request-dead-end). A marker that fails the re-check is DROPPED rather
 * than stored: an array value must not ride the string path unchecked. */
const MARKER_SHAPE = /^[A-Za-z0-9_.:-]{1,64}$/;

function errorColumns(d: { readonly error?: RequestLogDraft['error'] }): {
  errorKind?: string;
  errorStatus?: number;
  errorMessage?: string;
  errorRequestId?: string;
  errorMarkers?: string[];
} {
  const e = d.error;
  if (e === undefined) return {};
  const message =
    e.providerMessage !== undefined ? scrubSecrets(e.providerMessage).slice(0, 300) : undefined;
  const requestId = sanitizeRequestId(e.requestId);
  const markers = (e.markers ?? [])
    .map((m: string) => scrubSecrets(m))
    .filter((m: string) => MARKER_SHAPE.test(m));
  return {
    errorKind: e.kind,
    ...(e.status !== undefined ? { errorStatus: e.status } : {}),
    ...(message !== undefined && message !== '' ? { errorMessage: message } : {}),
    ...(requestId !== undefined ? { errorRequestId: requestId } : {}),
    ...(markers.length > 0 ? { errorMarkers: markers } : {}),
  };
}

// --- The route record, rebuilt (record-route-legs design D6) ---
//
// `route_legs` has no CHECK (a violation would drop the owner's whole insert batch),
// so the writer is its gate: it REBUILDS the value from the D2 allowlist and never
// copies the draft's object. A leg that breaks a rule is dropped; a sequence that
// breaks the execution order is nulled; an empty result is null. It never throws and
// never logs a value (invariant 8), and the proxy, which builds the record from the
// walk, never produces what it rejects.

/** A Unicode control character — Postgres `jsonb` cannot store `\u0000` at all. */
const CONTROL_CHAR = /\p{Cc}/u;
/** A lone UTF-16 surrogate: `jsonb` rejects its `\ud800`-style escape, so it would
 * fail the insert like a control character. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ROUTE_MODEL_MAX = 256;
/** The ends whose leg produced an answer, and so carry `servedIndex`. */
const SERVED_ENDS: ReadonlySet<RouteLegEnd> = new Set(['served', 'gate_failed', 'replay_failed']);
/** The ends that can name the member being attempted (`stopped`). */
const STOPPER_ENDS: ReadonlySet<RouteLegEnd> = new Set(['stopped', 'deadline', 'cancelled']);
/** The ends only a cheap leg can have (the quality gate and the replay). */
const CHEAP_ONLY_ENDS: ReadonlySet<RouteLegEnd> = new Set(['gate_failed', 'replay_failed']);
/** The executed-leg sequences a walk can produce. */
const ROUTE_LEG_SEQUENCES: ReadonlySet<string> = new Set(['primary', 'cheap', 'cheap,escalation']);

type UnknownRecord = Readonly<Record<string, unknown>>;

const isRecord = (v: unknown): v is UnknownRecord =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** A non-negative integer (index, `endedMs`, `ask`, `cap`, `to`). */
const isCount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isOneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === 'string' && (list as readonly string[]).includes(v);
/** An external model id: 1–256 characters, no control character, well-formed UTF-16. */
const isModel = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= ROUTE_MODEL_MAX * 2 &&
  [...v].length <= ROUTE_MODEL_MAX &&
  !CONTROL_CHAR.test(v) &&
  !LONE_SURROGATE.test(v);
const isHttpStatus = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599;

/** The leg's stopper, or null when malformed for this end: `kind` (a provider-error
 * taxonomy value) is required on a `stopped` end and forbidden on every other, and
 * `status` is an HTTP status allowed on a `stopped` end only. */
function routeStopperOf(v: unknown, end: RouteLegEnd): RouteStopper | null {
  if (!isRecord(v)) return null;
  const { index, model, sent, kind, status } = v;
  if (!isCount(index) || !isModel(model) || typeof sent !== 'boolean') return null;
  if (end !== 'stopped') {
    return kind === undefined && status === undefined ? { index, model, sent } : null;
  }
  if (!isOneOf(PROVIDER_ERROR_KINDS, kind)) return null;
  if (status !== undefined && !isHttpStatus(status)) return null;
  return { index, model, sent, kind, ...(status !== undefined ? { status } : {}) };
}

function routeDeferralOf(v: unknown): RouteDeferral | null {
  if (!isRecord(v)) return null;
  const { index, model, reason, cap, capabilities } = v;
  if (!isCount(index) || !isModel(model)) return null;
  if (reason === 'output_cap') {
    return isCount(cap) ? { index, model, reason, cap } : null;
  }
  if (reason !== 'capability' || !Array.isArray(capabilities)) return null;
  const listed: readonly unknown[] = capabilities;
  const kept: RouteCapability[] = [];
  for (const c of listed) {
    if (!isOneOf(ROUTE_CAPABILITIES, c) || kept.includes(c)) return null;
    kept.push(c);
  }
  return kept.length > 0 ? { index, model, reason, capabilities: kept } : null;
}

function routeClampOf(v: unknown): RouteClamp | null {
  if (!isRecord(v)) return null;
  const { index, model, to } = v;
  return isCount(index) && isModel(model) && isCount(to) ? { index, model, to } : null;
}

/** A list field, truncated at `ROUTE_LEG_LIST_MAX`; null when it is not a list or
 * any kept entry is malformed (the leg is then malformed). Absent reads as empty. */
function routeListOf<T>(v: unknown, entry: (raw: unknown) => T | null): T[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return null;
  const items: readonly unknown[] = v;
  const out: T[] = [];
  for (const raw of items.slice(0, ROUTE_LEG_LIST_MAX)) {
    const kept = entry(raw);
    if (kept === null) return null;
    out.push(kept);
  }
  return out;
}

/** One leg rebuilt from the allowlist, or null when it breaks a rule of its own end:
 * `servedIndex` exactly on `served`/`gate_failed`/`replay_failed`; `stopped` only on
 * `stopped`/`deadline`/`cancelled` (always on `stopped`); `gate_failed`/`replay_failed`
 * only on a cheap leg. `ask` is kept only beside an output-cap deferral or a clamp, and an
 * output-cap deferral or a clamp without its `ask` drops the leg (the record states the cap
 * against the ask; record-route-legs, codex review). */
function routeLegOf(v: unknown): RouteLeg | null {
  if (!isRecord(v)) return null;
  const { leg, end, endedMs, servedIndex, stopped: rawStopped, ask } = v;
  if (!isOneOf(ROUTE_LEG_NAMES, leg) || !isOneOf(ROUTE_LEG_ENDS, end) || !isCount(endedMs)) {
    return null;
  }
  if (CHEAP_ONLY_ENDS.has(end) && leg !== 'cheap') return null;
  if (SERVED_ENDS.has(end) ? !isCount(servedIndex) : servedIndex !== undefined) return null;
  let stopped: RouteStopper | null = null;
  if (rawStopped !== undefined) {
    if (!STOPPER_ENDS.has(end)) return null;
    stopped = routeStopperOf(rawStopped, end);
    if (stopped === null) return null;
  } else if (end === 'stopped') {
    return null;
  }
  if (ask !== undefined && !isCount(ask)) return null;
  const deferred = routeListOf(v.deferred, routeDeferralOf);
  const clamps = routeListOf(v.clamps, routeClampOf);
  if (deferred === null || clamps === null) return null;
  const outputCapFact = clamps.length > 0 || deferred.some((d) => d.reason === 'output_cap');
  if (outputCapFact && !isCount(ask)) return null;
  return {
    leg,
    end,
    endedMs,
    ...(isCount(servedIndex) ? { servedIndex } : {}),
    ...(stopped !== null ? { stopped } : {}),
    ...(isCount(ask) && outputCapFact ? { ask } : {}),
    ...(deferred.length > 0 ? { deferred } : {}),
    ...(clamps.length > 0 ? { clamps } : {}),
  };
}

/**
 * The `route_legs` column value for a draft's route record (record-route-legs design
 * D6): every leg rebuilt from the allowlist, malformed legs dropped, at most
 * `ROUTE_LEGS_MAX` kept, and the result's leg sequence one a walk can produce
 * (`[primary]`, `[cheap]` or `[cheap, escalation]`) — otherwise, or when nothing
 * remains, null. Like `error_markers`, it can never fail an insert: it never throws.
 */
export function routeLegsColumn(value: unknown): RouteLeg[] | null {
  try {
    if (!Array.isArray(value)) return null;
    const items: readonly unknown[] = value;
    const legs: RouteLeg[] = [];
    for (const raw of items) {
      if (legs.length === ROUTE_LEGS_MAX) break;
      const leg = routeLegOf(raw);
      if (leg !== null) legs.push(leg);
    }
    if (legs.length === 0) return null;
    return ROUTE_LEG_SEQUENCES.has(legs.map((l) => l.leg).join(',')) ? legs : null;
  } catch {
    return null; // a hostile getter or proxy object: the row still inserts, without a record
  }
}

const FINISH_REASONS = {
  stop: true,
  length: true,
  tool_use: true,
  content_filter: true,
  pause: true,
  error: true,
  other: true,
} satisfies Record<NormalizedStopReason, true>;

export function finishReasonColumn(value: unknown): NormalizedStopReason | null {
  return typeof value === 'string' && Object.hasOwn(FINISH_REASONS, value)
    ? (value as NormalizedStopReason)
    : null;
}

/** The largest value a Postgres `integer` column holds. */
const PG_INTEGER_MAX = 2_147_483_647;

/**
 * The `committed_ms` column value for a draft's commit time (record-commit-time design
 * D3): a finite, non-negative integer within the `integer` range, otherwise null. The
 * recorder already normalizes the value it drafts (and observes in the histogram), so
 * that value always passes; this is defence in depth that can never fail an insert.
 */
export function committedMsColumn(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= PG_INTEGER_MAX
    ? value
    : null;
}

/** What a failed insert may say in a log line. A query error's own message lists every bound
 * parameter, the client tag among them (add-request-id-echo-and-tag), so it is never printed:
 * only the driver's cause, with its SQLSTATE. */
function describeWriteError(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  const source: unknown = err.cause ?? err;
  if (!(source instanceof Error) || source.message.startsWith('Failed query')) {
    return 'query failed';
  }
  const code = (source as { code?: unknown }).code;
  return typeof code === 'string' ? `${code} ${source.message}` : source.message;
}

/** Reject after `ms` if `op` hasn't settled. The underlying DB call keeps running
 * (no driver AbortSignal); a retry reuses the same idempotent row ids, so a late
 * commit is conflict-ignored, not double-counted. */
async function withTimeout<T>(op: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${String(ms)}ms`)), ms);
  });
  try {
    return await Promise.race([op, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Off-request-path, batched, failure-isolated request-log writer (#11, spec
 * §3.2.4; invariant 9). `enqueue` is O(1) and never throws. Flush resolves the
 * price snapshot + cost per draft, then batch-inserts PER PRINCIPAL with bounded
 * retry (so a transient DB failure doesn't create gaps and a deleted owner can't
 * poison another tenant). Best-effort durability: overflow / past-budget drops
 * are counted and logged, never silent.
 */
/**
 * Optional analytics-invalidation sink (phase2-add-dashboard-event-stream). Called
 * from a SUCCESSFUL flush — i.e. post-insert — so a pushed aggregate refetch can
 * actually observe the row. Best-effort and synchronous-O(1): it can never fail,
 * block, or delay the flush.
 */
export interface AnalyticsInvalidationSink {
  invalidated(principal: Principal): void;
}

export const ANALYTICS_INVALIDATION = 'polyrouter:analytics-invalidation';

@Injectable()
export class LogWriter implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(LogWriter.name);
  private readonly queue: RequestLogDraft[] = [];
  private readonly attemptQueue: RequestAttemptDraft[] = [];
  private dropped = 0;
  private flushing = false;
  private flushPromise: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Total PLAINTEXT bytes of queued body drafts (add-body-capture, D5) — the
   * body queue is bounded by BYTES, not draft count (a count bound alone
   * admits GiB at cap-sized bodies). */
  private bodyBytesQueued = 0;
  /** Per-owner body drops awaiting best-effort persistence (visible counter). */
  private readonly bodyDrops = new Map<string, { principal: Principal; n: number }>();

  constructor(
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
    private readonly pricing: PricingService,
    @Inject(LOG_WRITER_CONFIG) private readonly cfg: LogWriterConfig,
    private readonly metrics: ProxyMetrics,
    @Inject(BODY_CAPTURE_CONFIG) private readonly bodyCfg: BodyCaptureConfig,
    @Optional()
    @Inject(ANALYTICS_INVALIDATION)
    private readonly invalidation: AnalyticsInvalidationSink | null = null,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.flush(), this.cfg.intervalMs);
    this.timer.unref?.();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.drain();
  }

  /** Enqueue a draft — O(1) amortized, never throws, never awaits the DB. */
  enqueue(draft: RequestLogDraft): void {
    if (this.queue.length >= this.cfg.maxQueue) {
      const evicted = this.queue.shift();
      // Its bodies leave the ledger AND the visible drop counter (impl-Med-4).
      if (evicted) this.stripBodies(evicted, true);
      this.dropped += 1;
      this.metrics.logRowsDroppedBy(1);
    }
    // Byte-budgeted body admission (D5): evict OLDEST queued bodies until the
    // new draft's bodies fit; a single over-budget payload drops its own
    // bodies. The LOG ROW is never evicted for body pressure.
    if (draft.bodies !== undefined) {
      const incoming = bodyBytesOf(draft.bodies);
      if (incoming > this.bodyCfg.queueBudgetBytes) {
        this.countBodyDrop(draft.principal, draft.bodies.length);
        delete draft.bodies;
      } else {
        for (const queued of this.queue) {
          if (this.bodyBytesQueued + incoming <= this.bodyCfg.queueBudgetBytes) break;
          this.stripBodies(queued, true);
        }
        if (this.bodyBytesQueued + incoming > this.bodyCfg.queueBudgetBytes) {
          // Nothing left to evict (an in-flight flush holds the spliced batch's
          // bytes) — the NEW bodies drop rather than busting the budget
          // (impl-confirm-Med-a: the bound is a bound, not a suggestion).
          this.countBodyDrop(draft.principal, draft.bodies.length);
          delete draft.bodies;
        } else {
          this.bodyBytesQueued += incoming;
        }
      }
    }
    this.queue.push(draft);
    // Defer the threshold flush to a microtask: a cascade served-log and its attempt(s)
    // are enqueued back-to-back in the SAME synchronous tick (record() then
    // recordAttempt()). A synchronous flush here would splice the log queue mid-tick —
    // BEFORE the sibling attempt is enqueued — stranding that valid attempt in the next
    // cycle where its now-durable parent is absent from `writtenLogIds` and it would be
    // wrongly dropped as orphaned (A-14). The microtask runs after the tick completes,
    // so parent + attempts always flush in one cycle.
    if (this.queue.length >= this.cfg.batchSize) queueMicrotask(() => void this.flush());
  }

  /** Flush a batch. If a flush is already in flight, COALESCE onto it (await it)
   * rather than early-returning — so a shutdown flush racing a periodic one never
   * abandons the drafts enqueued after that flush's splice (E5.1). */
  async flush(): Promise<void> {
    if (this.flushing) {
      await this.flushPromise;
      return;
    }
    if (this.queue.length === 0 && this.attemptQueue.length === 0 && this.bodyDrops.size === 0)
      return;
    this.flushing = true;
    this.flushPromise = this.flushOnce().finally(() => {
      this.flushing = false;
      if (this.dropped > 0) {
        this.logger.warn(`request-log writer dropped ${this.dropped} row(s)`);
        this.dropped = 0;
      }
    });
    await this.flushPromise;
  }

  /** Drain both queues to completion — used on shutdown. Bounded by the per-op
   * timeout × retry budget (a hung DB times out and its rows are counted-as-
   * dropped), so it always terminates before the drop accounting is complete. */
  private async drain(): Promise<void> {
    while (this.flushing || this.queue.length > 0 || this.attemptQueue.length > 0) {
      await this.flush();
    }
    // Pending drop counts get ONE bounded shutdown attempt (impl-Med-4) — a
    // dead DB forfeits the counter update, never the shutdown.
    if (this.bodyDrops.size > 0) await this.flushBodyDropCounts();
  }

  private async flushOnce(): Promise<void> {
    // Snapshot BOTH queues before any await: a cascade log and its attempt
    // enqueued during a write must land in the SAME cycle, or the child attempt's
    // FK to its not-yet-written parent fails and the row is avoidably dropped.
    const batch = this.queue.splice(0, this.queue.length);
    const attempts = this.attemptQueue.splice(0, this.attemptQueue.length);
    const writtenLogIds = new Set<string>();
    for (const [, drafts] of groupByOwner(batch)) {
      await this.writeGroup(drafts, writtenLogIds);
    }
    // Attempt ledger AFTER the logs (FK: request_attempt.request_log_id → request_log.id).
    // Drop any attempt whose parent log was NOT written this cycle (its group's insert
    // gave up, or the parent draft was queue-evicted): it can't be inserted regardless,
    // and left in the batch its FK violation would fail the whole per-owner attempt
    // insert — dropping valid sibling rows whose parents WERE written (A-14). A served
    // log and its attempts enqueue in the same tick, so a non-orphan's parent is here.
    const insertable: RequestAttemptDraft[] = [];
    let orphaned = 0;
    for (const a of attempts) {
      if (writtenLogIds.has(a.requestLogId)) insertable.push(a);
      else orphaned += 1;
    }
    if (orphaned > 0) {
      this.dropped += orphaned;
      this.metrics.logRowsDroppedBy(orphaned);
      this.logger.warn(
        `dropped ${orphaned} orphaned attempt row(s): parent request_log not written this cycle`,
      );
    }
    for (const [, drafts] of groupByOwner(insertable)) {
      await this.writeAttemptGroup(drafts);
    }
    await this.flushBodyDropCounts();
  }

  /** Resolve prices + insert one principal's rows, with bounded retry wrapping
   * the WHOLE attempt (a pricing lookup can fail during a DB outage too). The
   * batch runs under a `recording.write` span LINKED to the originating request
   * spans (#21 — the spec's traced "DB write"); the cost counters are emitted
   * exactly once per row, only after ITS batch insert succeeded (a retry
   * rebuilds rows but must never re-emit; a dropped row emits no cost).
   *
   * A price lookup that fails for ONE draft must not take its resolved siblings
   * down with it (pricing-catalog, "Resolution that does not depend on the
   * catalog does not read it": a failing catalog reader cannot fail a row whose
   * price does not depend on the catalog — such a row must still be WRITTEN).
   * So the resolution of each draft is isolated, the resolved ones are inserted
   * together, and only the drafts that failed (or whose insert failed) are
   * retried. A draft already written is never re-inserted and never re-emits. */
  private async writeGroup(drafts: RequestLogDraft[], writtenLogIds: Set<string>): Promise<void> {
    const principal = drafts[0]!.principal;
    const span = writeSpan(drafts);
    try {
      let pending = drafts;
      for (let attempt = 0; ; attempt += 1) {
        // Each price lookup is per-op bounded and isolated: one throw resolves its
        // own draft into `failed` and leaves the others insertable.
        const resolved: { d: RequestLogDraft; row: RequestLogInsertInput }[] = [];
        const failed: RequestLogDraft[] = [];
        let lastErr: unknown = null;
        for (const d of pending) {
          try {
            resolved.push({ d, row: await this.toRow(d) });
          } catch (err) {
            failed.push(d);
            lastErr = err;
          }
        }
        const retry: RequestLogDraft[] = [...failed];
        if (resolved.length > 0) {
          try {
            await withTimeout(
              this.db.requestLogs.insertMany(
                principal,
                resolved.map((r) => r.row),
              ),
              this.cfg.opTimeoutMs,
              'request-log insert',
            );
            for (const { d, row } of resolved) {
              writtenLogIds.add(row.id); // parent is now durable → its attempts may insert (A-14)
              this.metrics.recordCost(d.providerName, d.pricing.externalModelId, row.cost ?? null);
            }
            // The aggregates for this owner are now genuinely stale (the rows are
            // durable), so nudge here and nowhere earlier. Best-effort: a broken sink
            // must be indistinguishable from no sink at all.
            if (this.invalidation !== null) {
              try {
                this.invalidation.invalidated(principal);
              } catch (err) {
                this.logger.warn(`analytics nudge failed: ${String((err as Error).message)}`);
              }
            }
            // Bodies flush ONLY after their parent rows landed (parent-first,
            // add-body-capture); a body failure never re-runs the log insert. Only the
            // drafts that landed are flushed: a draft still pending keeps its bodies.
            await this.flushBodies(
              principal,
              resolved.map((r) => r.d),
            );
          } catch (err) {
            // Nothing was emitted (the counters above never ran) and no body was
            // flushed, so these drafts are safe to retry as a whole.
            lastErr = err;
            retry.push(...resolved.map((r) => r.d));
          }
        }
        if (retry.length === 0) return;
        if (attempt >= this.cfg.maxRetries) {
          this.dropped += retry.length;
          this.metrics.logRowsDroppedBy(retry.length);
          // A dropped parent takes its bodies with it (counted, off the ledger).
          for (const d of retry) this.stripBodies(d, true);
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.setAttribute('polyrouter.dropped', retry.length);
          this.logger.warn(
            `request-log write failed after ${attempt + 1} attempts; dropped ${retry.length} row(s): ${describeWriteError(lastErr)}`,
          );
          return;
        }
        pending = retry;
        await sleep(this.cfg.backoffMs * (attempt + 1));
      }
    } finally {
      span.end();
    }
  }

  private async toRow(d: RequestLogDraft): Promise<RequestLogInsertInput> {
    const price = await withTimeout(
      this.pricing.resolveForModel(
        {
          externalModelId: d.pricing.externalModelId,
          inputPricePer1m: d.pricing.modelInputPricePer1m,
          outputPricePer1m: d.pricing.modelOutputPricePer1m,
          isFree: d.pricing.modelIsFree,
          listedInputPricePer1m: d.pricing.listedInputPricePer1m,
          listedOutputPricePer1m: d.pricing.listedOutputPricePer1m,
          listedCacheReadPricePer1m: d.pricing.listedCacheReadPricePer1m,
          listedCacheWritePricePer1m: d.pricing.listedCacheWritePricePer1m,
          listedIsFree: d.pricing.listedIsFree,
        },
        d.pricing.providerBaseUrl,
        d.pricing.providerKind,
        d.pricing.at,
        d.pricing.billingMode,
      ),
      this.cfg.opTimeoutMs,
      'price lookup',
    );
    // The (cost, billed) pair is derived TOGETHER so the not-billed CHECK can never
    // be violated from here (zero-cost-unbilled-errors D3): only an error/cancelled
    // draft that asked for not-billed is one, so a malformed draft (billed=false on a
    // success/fallback) degrades to billed with its computed cost — one bad row must
    // not poison its owner's whole insert group (a failed group is retried, then
    // dropped). The price snapshot is still resolved and stored below: it is the rate
    // that would have applied, and it keeps "snapshot null <=> unpriced" true. A
    // not-billed cost is a KNOWN 0, so it is 0 even when the model is unpriced (null
    // would read as "unknown").
    const notBilled = d.billed === false && (d.status === 'error' || d.status === 'cancelled');
    return {
      id: d.id,
      agentId: d.agentId,
      // Re-checked here because the column has no CHECK: an out-of-grammar value is nulled.
      clientTag: parseClientTag(d.clientTag),
      providerId: d.providerId,
      modelId: d.modelId,
      tierAssigned: d.tierAssigned,
      decisionLayer: d.decisionLayer,
      routingReason: d.routingReason,
      routingHeaderName: d.routingHeader?.name ?? null,
      routingHeaderValue: d.routingHeader?.value ?? null,
      inputTokens: d.usage.inputTokens,
      outputTokens: d.usage.outputTokens,
      cacheReadTokens: d.usage.cacheReadTokens ?? null,
      cacheWriteTokens: d.usage.cacheWriteTokens ?? null,
      cacheWrite1hTokens: cacheWrite1hOf(d.usage),
      inputPriceSnapshot: price?.inputPricePer1m ?? null,
      outputPriceSnapshot: price?.outputPricePer1m ?? null,
      cacheReadPriceSnapshot: price?.cacheReadPricePer1m ?? null,
      cacheWritePriceSnapshot: price?.cacheWritePricePer1m ?? null,
      cacheWrite1hPriceSnapshot: price?.cacheWrite1hPricePer1m ?? null,
      priceVersionId: price?.priceVersionId ?? null,
      priceSource: price?.source ?? null,
      // Immutable snapshot of the SERVING provider's kind — decides whether this row's
      // cost is money owed or prepaid subscription traffic. Taken from the same context
      // that priced the row, so it can never disagree with the price snapshot.
      providerKind: d.pricing.providerKind,
      usageEstimated: d.usage.estimated,
      cost: notBilled ? 0 : computeCost(d.usage, price, d.pricing.providerProtocol),
      billed: !notBilled,
      durationMs: d.durationMs,
      status: d.status,
      escalated: d.escalated ?? false,
      qualitySignal: d.qualitySignal ?? null,
      escalationSource: d.escalationSource ?? null,
      structuralBand: d.structuralBand ?? null,
      structuralScore: d.structuralScore ?? null,
      structuralBandSource: d.structuralBandSource ?? null,
      structuralEpoch: d.structuralEpoch ?? null,
      structuralScope: d.structuralScope ?? null,
      semanticBand: d.semanticBand ?? null,
      semanticScore: d.semanticScore ?? null,
      semanticSource: d.semanticSource ?? null,
      semanticRevision: d.semanticRevision ?? null,
      workloadClass: d.workloadClass ?? null,
      workloadScore: d.workloadScore ?? null,
      workloadSource: d.workloadSource ?? null,
      workloadRevision: d.workloadRevision ?? null,
      attemptFailures: d.attemptFailures !== undefined ? [...d.attemptFailures] : null,
      routeLegs: routeLegsColumn(d.routeLegs),
      thinkingTrace: sanitizeThinkingTrace(d.thinkingTrace),
      finishReason: finishReasonColumn(d.finishReason),
      committedMs: committedMsColumn(d.committedMs),
      ...errorColumns(d),
    };
  }

  /** Strip a queued draft's bodies (byte-budget eviction / queue eviction);
   * `count` marks it a visible body drop. */
  private stripBodies(draft: RequestLogDraft, count = false): void {
    if (draft.bodies === undefined) return;
    this.bodyBytesQueued -= bodyBytesOf(draft.bodies);
    if (count) this.countBodyDrop(draft.principal, draft.bodies.length);
    delete draft.bodies;
  }

  private countBodyDrop(principal: Principal, n: number): void {
    if (n <= 0) return;
    const key = principal.kind === 'user' ? `u:${principal.userId}` : `o:${principal.orgId}`;
    const cur = this.bodyDrops.get(key);
    if (cur) {
      cur.n += n;
    } else if (this.bodyDrops.size < 512) {
      this.bodyDrops.set(key, { principal, n });
    } else {
      // Bounded map (impl-Med-4): past the cap the count is forfeited to the
      // log rather than growing memory during a prolonged DB outage.
      this.logger.warn(`body-drop counter overflow: forfeited ${String(n)} drop(s)`);
    }
  }

  /** Encrypt + guarded-insert the batch's bodies, chunked by the batch byte
   * budget. NEVER throws (a throw would re-run the parent log insert); every
   * failure or guard-discard lands in the visible drop counter instead. */
  private async flushBodies(principal: Principal, drafts: RequestLogDraft[]): Promise<void> {
    const withBodies = drafts.filter((d) => d.bodies !== undefined && d.bodies.length > 0);
    if (withBodies.length === 0) return;
    // Counted BEFORE any stripping so the failure path can't undercount drops
    // (stripped drafts report zero bodies).
    const totalBodies = withBodies.reduce((n, d) => n + (d.bodies?.length ?? 0), 0);
    let settled = 0; // bodies whose insert call completed (inserted OR guard-discarded+counted)
    try {
      // ONE byte-limited chunk at a time: form → encrypt → insert → release
      // (impl-Med-4: the batch budget bounds ciphertext MATERIALIZATION, not
      // just DB round-trips). Plaintext references release per draft as its
      // last body is consumed.
      // Cursor iteration — no retained flat copy (impl-confirm-Med-a): the
      // ONLY live references to a body's plaintext are the draft's own, and
      // each draft is stripped the moment its last body's chunk settles.
      let di = 0;
      let bi = 0;
      while (di < withBodies.length) {
        const chunkRefs: { d: RequestLogDraft; b: CapturedBodyDraft }[] = [];
        let bytes = 0;
        while (di < withBodies.length) {
          const d = withBodies[di]!;
          const list = d.bodies ?? [];
          if (bi >= list.length) {
            di += 1;
            bi = 0;
            continue;
          }
          const b = list[bi]!;
          const cost = Buffer.byteLength(b.content, 'utf8');
          if (chunkRefs.length > 0 && bytes + cost > this.bodyCfg.batchBudgetBytes) break;
          chunkRefs.push({ d, b });
          bytes += cost;
          bi += 1;
        }
        if (chunkRefs.length === 0) break;
        const items: RequestBodyInsertItem[] = chunkRefs.map(({ d, b }) => ({
          requestLogId: d.id,
          direction: b.direction,
          contentEncrypted: encryptSecret(b.content, this.bodyCfg.credentialKey),
          bytes: b.bytes,
          truncated: b.truncated,
          partial: b.partial,
          epoch: b.epoch,
          capturedAt: b.capturedAt,
        }));
        const r = await withTimeout(
          this.db.bodyCapture.insertBodies(principal, items),
          this.cfg.opTimeoutMs,
          'request-body insert',
        );
        settled += items.length;
        if (r.discarded > 0) this.countBodyDrop(principal, r.discarded);
        // Release: strip every draft this chunk finished (its cursor moved past
        // the draft, or it is the current draft with all bodies consumed).
        for (const d of new Set(chunkRefs.map((c) => c.d))) {
          const isCurrent = withBodies[di] === d;
          if (!isCurrent || bi >= (d.bodies?.length ?? 0)) this.stripBodies(d);
        }
      }
    } catch (err) {
      // Bodies are debug data — count what never settled and continue; the log
      // rows already landed. NEVER rethrows (a throw would re-run the parent
      // log insert). The error string carries no body content.
      this.countBodyDrop(principal, totalBodies - settled);
      this.logger.warn(`request-body write failed: ${String(err)}`);
    } finally {
      for (const d of withBodies) this.stripBodies(d); // idempotent
    }
  }

  /** Best-effort persistence of accumulated body-drop counts (the settings
   * card's visible counter). Failures keep the counts for the next cycle. */
  private async flushBodyDropCounts(): Promise<void> {
    for (const [key, entry] of [...this.bodyDrops.entries()]) {
      // Deleted BEFORE the attempt: a timed-out increment is not cancelled and
      // may still commit, so retrying a kept count could DOUBLE-apply it
      // (impl-confirm-2). The counter is advisory — a failure forfeits the
      // delta (logged): undercount is acceptable, overcount is a lie.
      this.bodyDrops.delete(key);
      try {
        await withTimeout(
          this.db.bodyCapture.incrementDropped(entry.principal, entry.n),
          this.cfg.opTimeoutMs,
          'body-drop counter',
        );
      } catch {
        this.logger.warn(`body-drop counter update forfeited ${String(entry.n)} drop(s)`);
        break; // DB unhappy — later cycles handle later drops
      }
    }
  }

  /** Enqueue a per-attempt ledger row (#14) — O(1), never throws. */
  enqueueAttempt(draft: RequestAttemptDraft): void {
    if (this.attemptQueue.length >= this.cfg.maxQueue) {
      this.attemptQueue.shift();
      this.dropped += 1;
      this.metrics.logRowsDroppedBy(1);
    }
    this.attemptQueue.push(draft);
  }

  /** Resolve prices + insert one principal's attempt ledger rows (bounded retry;
   * same #21 persistence-span + exactly-once cost discipline as `writeGroup`,
   * including the per-draft price-resolution isolation: a lookup that fails for
   * one attempt row never drops its resolved siblings). */
  private async writeAttemptGroup(drafts: RequestAttemptDraft[]): Promise<void> {
    const principal = drafts[0]!.principal;
    const span = writeSpan(drafts);
    try {
      let pending = drafts;
      for (let attempt = 0; ; attempt += 1) {
        const resolved: { d: RequestAttemptDraft; row: RequestAttemptInsertInput }[] = [];
        const failed: RequestAttemptDraft[] = [];
        let lastErr: unknown = null;
        for (const d of pending) {
          try {
            resolved.push({ d, row: await this.toAttemptRow(d) }); // per-op bounded price lookup
          } catch (err) {
            failed.push(d);
            lastErr = err;
          }
        }
        const retry: RequestAttemptDraft[] = [...failed];
        if (resolved.length > 0) {
          try {
            await withTimeout(
              this.db.requestAttempts.insertMany(
                principal,
                resolved.map((r) => r.row),
              ),
              this.cfg.opTimeoutMs,
              'request-attempt insert',
            );
            for (const { d, row } of resolved) {
              this.metrics.recordCost(d.providerName, d.pricing.externalModelId, row.cost ?? null);
            }
          } catch (err) {
            // Nothing was emitted (the counters above never ran), so these rows are
            // safe to retry as a whole.
            lastErr = err;
            retry.push(...resolved.map((r) => r.d));
          }
        }
        if (retry.length === 0) return;
        if (attempt >= this.cfg.maxRetries) {
          this.dropped += retry.length;
          this.metrics.logRowsDroppedBy(retry.length);
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.setAttribute('polyrouter.dropped', retry.length);
          this.logger.warn(
            `request-attempt write failed after ${attempt + 1} attempts; dropped ${retry.length} row(s): ${describeWriteError(lastErr)}`,
          );
          return;
        }
        pending = retry;
        await sleep(this.cfg.backoffMs * (attempt + 1));
      }
    } finally {
      span.end();
    }
  }

  private async toAttemptRow(d: RequestAttemptDraft): Promise<RequestAttemptInsertInput> {
    const price = await withTimeout(
      this.pricing.resolveForModel(
        {
          externalModelId: d.pricing.externalModelId,
          inputPricePer1m: d.pricing.modelInputPricePer1m,
          outputPricePer1m: d.pricing.modelOutputPricePer1m,
          isFree: d.pricing.modelIsFree,
          listedInputPricePer1m: d.pricing.listedInputPricePer1m,
          listedOutputPricePer1m: d.pricing.listedOutputPricePer1m,
          listedCacheReadPricePer1m: d.pricing.listedCacheReadPricePer1m,
          listedCacheWritePricePer1m: d.pricing.listedCacheWritePricePer1m,
          listedIsFree: d.pricing.listedIsFree,
        },
        d.pricing.providerBaseUrl,
        d.pricing.providerKind,
        d.pricing.at,
        d.pricing.billingMode,
      ),
      this.cfg.opTimeoutMs,
      'price lookup',
    );
    return {
      id: d.id,
      requestLogId: d.requestLogId,
      attemptIndex: d.attemptIndex,
      tierKey: d.tierKey,
      providerId: d.providerId,
      modelId: d.modelId,
      inputTokens: d.usage.inputTokens,
      outputTokens: d.usage.outputTokens,
      cacheReadTokens: d.usage.cacheReadTokens ?? null,
      cacheWriteTokens: d.usage.cacheWriteTokens ?? null,
      cacheWrite1hTokens: cacheWrite1hOf(d.usage),
      inputPriceSnapshot: price?.inputPricePer1m ?? null,
      outputPriceSnapshot: price?.outputPricePer1m ?? null,
      cacheReadPriceSnapshot: price?.cacheReadPricePer1m ?? null,
      cacheWritePriceSnapshot: price?.cacheWritePricePer1m ?? null,
      cacheWrite1hPriceSnapshot: price?.cacheWrite1hPricePer1m ?? null,
      priceVersionId: price?.priceVersionId ?? null,
      priceSource: price?.source ?? null,
      // Each attempt records the kind of the provider that served THAT attempt — a
      // cascade can escalate from a subscription provider to an api_key one, and the
      // two rows must classify independently.
      providerKind: d.pricing.providerKind,
      usageEstimated: d.usage.estimated,
      cost: computeCost(d.usage, price, d.pricing.providerProtocol),
      status: d.status,
    };
  }
}

/** The #21 `recording.write` batch span: one per persist group, LINKED to each
 * draft's originating request span (one batch serves many requests — links,
 * not parenting). Started under ROOT_CONTEXT explicitly: a threshold-triggered
 * flush runs synchronously inside SOME request's ALS context, and the batch
 * must never become a child of that arbitrary request. A no-op when tracing is
 * off (no valid contexts collected). */
function writeSpan(drafts: readonly { readonly spanContext?: SpanContext }[]): Span {
  const links: Link[] = [];
  for (const d of drafts) {
    if (d.spanContext !== undefined) links.push({ context: d.spanContext });
  }
  return trace
    .getTracer(TRACER_NAME)
    .startSpan(
      'recording.write',
      { links, attributes: { 'polyrouter.rows': drafts.length } },
      ROOT_CONTEXT,
    );
}

function groupByOwner<T extends { readonly principal: Principal }>(batch: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const d of batch) {
    const key = d.principal.kind === 'user' ? `u:${d.principal.userId}` : `o:${d.principal.orgId}`;
    const group = groups.get(key);
    if (group) group.push(d);
    else groups.set(key, [d]);
  }
  return groups;
}
