import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional, UnprocessableEntityException } from '@nestjs/common';
import {
  CallCancelledError,
  ProviderError,
  getAdapter,
  isRouteError,
  resolveRoute,
  violatesBatchLimits,
  type BatchAdapter,
  type BatchLimits,
  type NormalizedRequest,
  type ProviderAdapter,
  type ProviderConfig,
  type RouteDecision,
} from '@polyrouter/data-plane';
import {
  isBatchJobTerminal,
  parseModelVariant,
  type BatchEndpoint,
  type BatchJobStatus,
} from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  type BatchJobRow,
  type BridgeClaimLimits,
  type BridgeClaimResult,
  type ModelRow,
  type PersistencePort,
  type Principal,
  type ProviderRow,
} from '@polyrouter/shared/server';
import { decodeBatchJobsCursor } from '../database/batch-jobs.cursor';
import { BudgetEnforcementUnavailableError, BudgetService } from '../budgets/budget-service';
import { PricingService } from '../pricing/pricing.service';
import { AdapterBuildError, ProviderAdapterBuilder } from '../providers/adapter-builder';
import { observeBatch } from '../observability/observe-adapter';
import { loadRoutingSnapshot } from '../proxy/routing-snapshot';
import {
  bridgedItemError,
  budgetEnforcementUnavailable,
  providerErrorToProxy,
  routeError,
  serviceUnavailable,
  toProxyError,
  type ClientProtocol,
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
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from './bridge-wake.bus';
import { recordBridgedJobOutcome } from './bridged-outcome';
import {
  BATCH_ADAPTER_FACTORY,
  BATCH_CONFIG,
  BATCH_RUNTIME,
  type BatchAdapterFactory,
  type BatchConfig,
  type BatchRuntime,
} from './batch.config';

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
}

/** What a bridged request's pre-flight learns about the candidate it WOULD be submitted to
 * (add-batch-bridge D8.5): the batch seam's limits (null when the provider carries no seam) and
 * the catalog's output cap for the model (null when unknown). Nothing is written or reserved. */
export interface BatchPreflight {
  readonly limits: BatchLimits | null;
  readonly maxOutputTokens: number | null;
}

/**
 * What a bridged submission carries beyond the item itself (add-batch-bridge design D5, D9):
 * the claim it makes in place of the plain job-row insert, and the one constant the failure
 * path needs. Passing it makes `submitOne` take the bridge's path; without it `submitOne` is
 * exactly what `prepare-bridge-seams` shipped.
 */
export interface BridgeSubmission {
  /** The request's fingerprint (64 hex characters). It is never logged, labelled or thrown. */
  readonly bridgeKey: string;
  readonly bridgeSlot: number;
  /** The output budget the client asked for, kept outside the digest; null when it sent none. */
  readonly requestedMaxTokens: number | null;
  /** The caps the claim is admitted under. `drainHorizonMs` is derived HERE, because only the
   * submission knows the resolved candidate's completion window. */
  readonly limits: Omit<BridgeClaimLimits, 'drainHorizonMs'>;
  /** `BRIDGE_CLAIM_TTL_MS + BRIDGE_REDELIVERY_GRACE_MS`: how far the tier's drain hint outlives
   * the job's completion window and margin (design D5 *horizon*). */
  readonly drainHintTailMs: number;
  /** `BRIDGE_RETRY_AFTER_S`: the `Retry-After` of a transiently rejected create (U6 Q6). */
  readonly retryAfterS: number;
  /** Binds the claimer's waiter to its new row, INSIDE the claim's transaction and before the
   * commit. Synchronous and non-throwing; the caller undoes it on any rejection. */
  readonly onInserted: (row: BatchJobRow) => void;
  /** Runs once the claim has COMMITTED, before the reservation: the claimer is bound to a
   * committed row from here (its `x-polyrouter-batch-id` may be set). Synchronous. */
  readonly onCommitted: (row: BatchJobRow) => void;
  /** Runs when the reservation is refused and the row discarded: the claimer is bound to no job
   * again, and its refusal carries no job id. Synchronous. */
  readonly onDiscarded: () => void;
  /** Runs once the reservation is HELD (or none applies) and the create is about to be sent: a
   * refusal can no longer happen, so a claimer held only for its refusal (a pure-polling
   * client's declared hold of 0) may answer now. Optional and synchronous. */
  readonly onReserved?: () => void;
}

export interface BatchListPage {
  readonly rows: readonly BatchJobRow[];
  readonly nextCursor: string | null;
}

/** The synthesized `max_tokens` default the Anthropic adapter uses when an item
 * omits its own — the same value the proxy runtime carries. */
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

/** A batch seam whose every call is an `upstream.batch` span (add-batch-inference D4; a bridged
 * claim's create is one, add-batch-bridge D19). The seam is absent for a provider with none. */
function spanned(batch: BatchAdapter, provider: string): BatchAdapter;
function spanned(batch: BatchAdapter | undefined, provider: string): BatchAdapter | undefined;
function spanned(batch: BatchAdapter | undefined, provider: string): BatchAdapter | undefined {
  return batch === undefined
    ? undefined
    : observeBatch(batch, { provider, clientAborted: () => false });
}

/** The values of one job row insert, as the persistence seam takes them. */
type BatchJobInsert = Parameters<PersistencePort['batchJobs']['insert']>[1];

/** The aggregator twin's captured listed rates for a model (add-batch-inference D7): the batch
 * price's last resort when the catalog has none. Null when the model has no `:batch` twin on its
 * provider. Shared by the submit path and the bridge's pre-flight, so the two read one twin. */
function listedTwinOf(
  models: readonly ModelRow[],
  provider: ProviderRow,
  model: ModelRow,
): {
  inputPricePer1m: number | null;
  outputPricePer1m: number | null;
  cacheReadPricePer1m: number | null;
  cacheWritePricePer1m: number | null;
} | null {
  const twin = models.find(
    (m) =>
      m.providerId === provider.id &&
      m.variant === 'batch' &&
      parseModelVariant(m.externalModelId)?.base === model.externalModelId,
  );
  return twin !== undefined
    ? {
        inputPricePer1m: twin.listedInputPricePer1m,
        outputPricePer1m: twin.listedOutputPricePer1m,
        cacheReadPricePer1m: twin.listedCacheReadPricePer1m,
        cacheWritePricePer1m: twin.listedCacheWritePricePer1m,
      }
    : null;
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
    input: SubmitOneInput,
    opts: { claim: BridgeSubmission },
  ): Promise<BridgeClaimResult>;
  async submitOne(
    principal: Principal,
    agentId: string | null,
    input: SubmitOneInput,
    opts: { signal?: AbortSignal; claim?: BridgeSubmission } = {},
  ): Promise<BatchJobRow | BridgeClaimResult> {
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
    const target = await this.resolveTarget(principal, modelField);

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
    const job = {
      endpoint: input.endpoint,
      items: [
        {
          customId,
          request,
          chars: input.chars,
          maxOutputTokens: outputCapOf(request),
        },
      ],
    };
    if (opts.claim !== undefined) {
      // A bridged create never follows a caller's signal (design D9): a client that gives up
      // mid-create must not leave the job ambiguous.
      return this.submitClaimed(principal, agentId, target, jobId, job, opts.claim);
    }
    return this.submitResolved(principal, agentId, target, jobId, job, opts.signal);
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
    // (1) The job row — BEFORE the reservation and the create (D6/D8).
    const row = await this.db.batchJobs.insert(principal, values);
    return this.reserveAndCreate(principal, agentId, target, row, job, ceiling, { signal });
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
    bridge: BridgeSubmission,
  ): Promise<BridgeClaimResult> {
    const { values, ceiling } = await this.priceJob(agentId, target, jobId, job);
    const claimed = await this.db.bridge.claim(
      principal,
      {
        job: values,
        bridgeKey: bridge.bridgeKey,
        bridgeSlot: bridge.bridgeSlot,
        requestedMaxTokens: bridge.requestedMaxTokens,
        limits: {
          ...bridge.limits,
          // The longest the claim can stay answerable when its job ends within its window.
          drainHorizonMs:
            target.batch.limits.completionWindowMs +
            this.cfg.windowMarginMs +
            bridge.drainHintTailMs,
        },
      },
      bridge.onInserted,
    );
    if (!('row' in claimed)) return claimed;
    bridge.onCommitted(claimed.row);
    // Tracked from the moment the claim exists until the create has returned, failed or been
    // persisted: the release sweep never frees a claim whose create is still running (D10).
    let finished!: () => void;
    this.creates.set(
      jobId,
      new Promise<void>((resolve) => {
        finished = resolve;
      }),
    );
    try {
      const row = await this.reserveAndCreate(
        principal,
        agentId,
        target,
        claimed.row,
        job,
        ceiling,
        { bridge },
      );
      return { row };
    } finally {
      this.creates.delete(jobId);
      finished();
    }
  }

  /** The submit-time snapshot (batch mode, D7): exact pair, then native-family pair, then the
   * aggregator twin's captured listed rate, then unknown, never a sync rate; the honest ceiling
   * over it; and the job row's insert values. Pure of any write. */
  private async priceJob(
    agentId: string,
    target: ResolvedTarget,
    jobId: string,
    job: Pick<ParsedBatchSubmission, 'endpoint' | 'items'>,
  ): Promise<{ values: BatchJobInsert; ceiling: ReturnType<typeof computeCeiling> }> {
    const { decision, provider, model, models, batch } = target;
    const now = new Date();
    const { snapshot, maxOutputTokens } = await this.pricing.resolveBatchPricing(
      model,
      provider.baseUrl,
      provider.kind,
      now,
      listedTwinOf(models, provider, model),
    );
    const ceiling = computeCeiling(
      job.items.map((i) => ({ chars: i.chars, maxOutputTokens: i.maxOutputTokens })),
      snapshot !== null
        ? {
            inputPricePer1m: snapshot.inputPricePer1m,
            outputPricePer1m: snapshot.outputPricePer1m,
            cacheWritePricePer1m: snapshot.cacheWritePricePer1m,
          }
        : null,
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
        priceVersionId: snapshot?.priceVersionId ?? null,
        priceSource: snapshot?.source ?? null,
        reservedCeilingMicros: ceiling.kind === 'bounded' ? ceiling.micros : null,
        completionWindowMs: batch.limits.completionWindowMs,
      },
    };
  }

  /**
   * Steps (2) to (4) of the D6 order, after the row exists: the atomic check-and-reserve, the
   * upstream create, and the persisted id. Shared by `/v1/batches` and the bridge, so neither
   * can reserve, release or persist differently; every bridged difference is a branch on
   * `opts.bridge`, which `/v1/batches` never passes.
   */
  private async reserveAndCreate(
    principal: Principal,
    agentId: string,
    target: ResolvedTarget,
    row: BatchJobRow,
    job: Pick<ParsedBatchSubmission, 'endpoint' | 'items'>,
    ceiling: ReturnType<typeof computeCeiling>,
    opts: { signal?: AbortSignal | undefined; bridge?: BridgeSubmission },
  ): Promise<BatchJobRow> {
    const { model, batch } = target;
    const jobId = row.id;
    const bridge = opts.bridge;

    // A refusal before the create removes the row, so the job never existed for its caller. A
    // bridged row may have waiters attached, so they are told at once instead of waiting for
    // their next re-read of a row that is gone (design D5, *The vanished row*).
    const refuse = async (): Promise<void> => {
      await this.db.batchJobs.discard(principal, jobId);
      if (bridge !== undefined) {
        bridge.onDiscarded();
        this.wake?.publish({ jobId, kind: 'discarded' });
      }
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
          items: job.items.map((i) => ({ customId: i.customId, request: i.request })),
          model: model.externalModelId,
          jobId,
        },
        opts.signal !== undefined ? { signal: opts.signal } : undefined,
      );
    } catch (err) {
      // The upstream ANSWERED with a rejection: definitive — fail the row, release.
      if (err instanceof ProviderError && err.status !== undefined) {
        const failed = await this.db.batchJobs.fail(principal, jobId, BATCH_KIND_OF[err.kind]);
        if (reserved) {
          await this.budgets.releaseForBatch(
            principal,
            agentId,
            row.submittedAt,
            ceiling.kind === 'bounded' ? ceiling.micros : 0,
          );
        }
        if (bridge !== undefined) {
          await this.endRejectedBridgedCreate(principal, failed ?? row, err);
          // The caller's own client (and every waiter the wake reaches) gets the status, type
          // and message `/v1/batches` gives this kind, with `x-should-retry` set by kind and,
          // for a transient kind, the bridge's fixed `Retry-After`, never the upstream's.
          throw bridgedItemError(err, { retryAfterS: bridge.retryAfterS });
        }
        throw providerErrorToProxy(err);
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

  /** A bridged create the upstream rejected (design D9, D15): the row is already failed and the
   * reservation released. Write the job's ONE parent row (not billed: the upstream refused the
   * job), close its claim so the next retry is new, capped work, and wake every attached
   * waiter. The poller never sweeps a row that failed on create, so nothing else would. */
  private async endRejectedBridgedCreate(
    principal: Principal,
    failed: BatchJobRow,
    err: ProviderError,
  ): Promise<void> {
    await recordBridgedJobOutcome(this.db, failed, {
      status: 'error',
      kind: err.kind,
      ...(err.status !== undefined ? { errorStatus: err.status } : {}),
      ...(err.providerMessage !== undefined ? { providerMessage: err.providerMessage } : {}),
      ...(err.requestId !== undefined ? { requestId: err.requestId } : {}),
      ...(err.markers !== undefined ? { markers: err.markers } : {}),
      billed: false,
    });
    await this.db.bridge.closeClaim(principal, failed.id);
    this.wake?.publish({ jobId: failed.id, kind: 'finished' });
  }

  /** ONE explicit decision through the shared resolver (D3, task 3.2); a tier
   * resolves to its primary; the provider must carry the batch seam. */
  private async resolveTarget(principal: Principal, modelField: string): Promise<ResolvedTarget> {
    const candidate = await this.resolveCandidate(principal, modelField);
    if (candidate.batch === undefined) throw batchError('batch_not_supported');
    return { ...candidate, batch: candidate.batch };
  }

  /**
   * Pre-flight for a bridged request (add-batch-bridge D8.5): resolves the candidate exactly as
   * a batch naming `modelField` would (the same resolver, in batch mode, so the lowest-position
   * reserved entry of a wholly reserved tier) and reports its seam limits and catalog output
   * cap, so the bridge can refuse a doomed request in milliseconds instead of after hours. It
   * reads only: no row, no reservation, no upstream call. A route failure (the tier changed
   * since the hand-off) is thrown as the same mapped error `/v1/batches` would give.
   */
  async preflight(principal: Principal, modelField: string): Promise<BatchPreflight> {
    const { provider, model, models, batch } = await this.resolveCandidate(principal, modelField);
    // The cap the batch ceiling uses: exact catalog row, else the native family's.
    const { maxOutputTokens } = await this.pricing.resolveBatchPricing(
      model,
      provider.baseUrl,
      provider.kind,
      new Date(),
      listedTwinOf(models, provider, model),
    );
    return { limits: batch?.limits ?? null, maxOutputTokens };
  }

  /** The resolved route, provider, model and adapter; `batch` is undefined when the provider
   * carries no seam (a caller decides whether that is a refusal). */
  private async resolveCandidate(
    principal: Principal,
    modelField: string,
  ): Promise<Omit<ResolvedTarget, 'batch'> & { readonly batch: BatchAdapter | undefined }> {
    const { snapshot, models } = await loadRoutingSnapshot(this.db, principal);
    // No headers: the tier header and every smart layer are outside the batch
    // path by construction (invariant 1); `auto` was refused by the ingress.
    // `mode: 'batch'` is not cosmetic: the resolver's SYNCHRONOUS composition
    // excludes batch-reserved entries, so reusing it here would refuse a wholly
    // reserved tier with `batch_reserved_tier` — the one configuration a batch is
    // entitled to use (that kind is what a synchronous request gets for it).
    // It also selects the single never-promoted candidate (add-batch-mode-routing D3).
    const decision = resolveRoute(snapshot, { modelField, headers: {}, mode: 'batch' });
    if (isRouteError(decision)) throw routeError(decision);
    const provider = await this.db.providers.findById(principal, decision.providerId);
    const model = models.find((m) => m.id === decision.modelId);
    if (provider === null || model === undefined) throw routeError({ error: 'unresolved_target' });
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
    const adapter = this.factory(config);
    return {
      decision,
      provider,
      model,
      models,
      adapter,
      batch: spanned(adapter.batch, provider.name),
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

  /** The dashboard's listing: active jobs first, then terminal newest-first, over
   * the whole owner. `active` returns only the live rows (the band's read). */
  async listForOwner(
    principal: Principal,
    query: { limit: number; cursor?: string; active?: boolean },
  ): Promise<BatchListPage> {
    if (query.active === true) {
      return { rows: await this.db.batchJobs.listActive(principal), nextCursor: null };
    }
    const cursor = query.cursor !== undefined ? decodeBatchJobsCursor(query.cursor) : null;
    if (query.cursor !== undefined && cursor === null) {
      throw new UnprocessableEntityException('invalid cursor');
    }
    return this.db.batchJobs.list(principal, {
      limit: query.limit,
      ...(cursor !== null ? { cursor } : {}),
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
    if (status === 'cancelling') return { row, changed: false };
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
    return spanned(adapter.batch, provider.name);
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
