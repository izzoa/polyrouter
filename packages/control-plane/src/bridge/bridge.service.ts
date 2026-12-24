import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { assertNever, type RouteEntry, type RouteTier } from '@polyrouter/data-plane';
import {
  isBatchJobTerminal,
  turnOf,
  type BatchEndpoint,
  type BatchJobStatus,
} from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  batchReservedEntries,
  isWhollyBatchReserved,
  nextBatchReservedEntry,
  type BatchJobRow,
  type BatchJobTurnRow,
  type BridgeClaimResult,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import { loadAuthConfig, resolveAuthSecrets } from '../auth/auth.config';
import { attemptOutcomeOfRow } from '../batch/bridged-turn';
import { ProxyMetrics, type BridgeOutcome } from '../observability/proxy-metrics';
import { TRACER_NAME } from '../observability/tracing';
import { NotificationProducers } from '../producers/notification-producers';
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from '../batch/bridge-wake.bus';
import { bridgedCustomId } from '../batch/bridged-outcome';
import {
  BatchService,
  type BridgeCacheInputs,
  type BridgeHopSubmission,
  type BridgeSubmission,
  type BridgeWalkKnobs,
  type BridgedItemInput,
  type EntryRefusal,
} from '../batch/batch.service';
import { loadRoutingSnapshot } from '../proxy/routing-snapshot';
import {
  BridgeRequired,
  ProxyError,
  batchFailed,
  bridgeCapacity,
  bridgeClientUnconfigured,
  bridgeError,
  bridgePending,
  internalError,
  isFixedBridgeError,
  routeError,
} from '../proxy/proxy-errors';
import { StreamDrainRegistry } from '../proxy/stream-drain.registry';
import {
  BRIDGE_CACHE_RUNTIME,
  bridgeCacheConfigSchema,
  resolveBridgeCacheRuntime,
  type BridgeCacheRuntime,
} from './bridge-cache.config';
import { BRIDGE_RUNTIME, type BridgeRuntime } from './bridge.config';
import { BridgeAttempt, type HeldRequest, type SubOutcome } from './bridge-attempt';
import { deliverTerminal, type DeliveryDeps } from './bridge-delivery';
import { promptCacheKeyFor } from './cache-key';
import { isDeadlineCut, turnDeadlineOf } from './deadline-rule';
import { BridgeWaiterRegistry } from './bridge-waiter.registry';
import { declaresCacheKeep } from './client-signals';
import { bridgeKeys, canonicalWireBody } from './fingerprint';
import { chooseHold, type HoldDecision, type HoldKind } from './hold-rule';
import { decideOnMatch, markerOf } from './retry-rule';
import {
  closesOnTurnEnd,
  concludeTurn,
  endHopDueTurn,
  turnEndEffects,
  type TurnEndEffects,
} from './turn-end';
import { hopTriggerLabel, type HopTrigger, type TurnEndReason } from './walk-rule';
import type {
  BridgeHandoff,
  BridgeHook,
  BridgeLookupInput,
  BridgeLookupResult,
  BridgeProtocol,
  BridgeRequestContext,
  BridgeRequestHeaders,
  HoldControl,
} from './bridge.types';

/** What a bridged attempt ends in when it is served: a buffered wire body, or the frames of a
 * stream (design D13). */
export type BridgeDelivery =
  { readonly wire: unknown } | { readonly frames: AsyncGenerator<string> };

/** What `waitOn` and a delivery need of the HTTP call beyond the request context. */
interface BridgeCall {
  readonly hold: HoldControl;
  readonly stream: boolean;
}

/**
 * What one attempt's `bridge.hold` span reports (add-batch-bridge design D19): how it waited and
 * how it ended. The outcome is one of the exit events the metrics count, set where the attempt's
 * answer is decided; it stays undefined for an answer that is none of them (a failed READ of a
 * result, which the client's retry repeats).
 */
interface HoldTrace {
  mode: HoldKind;
  outcome: BridgeOutcome | undefined;
}

/** The batch endpoint a held request's client protocol submits to. */
function endpointFor(protocol: BridgeProtocol): BatchEndpoint {
  switch (protocol) {
    case 'openai':
      return '/v1/chat/completions';
    case 'anthropic':
      return '/v1/messages';
    default:
      return assertNever(protocol);
  }
}

/** This attempt's own `stream_options.include_usage` (an OpenAI client's opt-in to the terminal
 * usage chunk). Read from the wire body the attempt sent, never from the job: a stream's usage
 * frame follows the DELIVERING attempt, which may differ from the one that claimed. */
function wantsUsage(wireBody: unknown): boolean {
  if (typeof wireBody !== 'object' || wireBody === null) return false;
  const options = (wireBody as { stream_options?: unknown }).stream_options;
  return (
    typeof options === 'object' &&
    options !== null &&
    (options as { include_usage?: unknown }).include_usage === true
  );
}

/** What one hop step tells its waiter (add-bridge-fallback D5). */
type HopStep =
  /** A hop was started, or the waiter is leaving: keep waiting. */
  | { readonly kind: 'wait' }
  /** A gate failed: no hop is taken, and the turn ends with the head as its final attempt (D4). */
  | { readonly kind: 'end'; readonly reason: Extract<TurnEndReason, 'gated' | 'exhausted'> };

/** How one hop went, as its `bridge.hop` span reports it: taken, refused at its reservation, lost
 * to another hopper, refused for a free slot, passed over for an entry that stopped serving, or
 * failed before it could be taken. */
type HopOutcome = 'committed' | 'refused' | 'lost' | 'capacity' | 'skipped' | 'error';

/** What a hop's passed gates hand its submission. */
interface HopPlan {
  readonly tier: RouteTier;
  readonly position: number;
  readonly turnStart: Date;
}

/** The longest shutdown waits for a create that is already on the wire (design D14). */
export const SHUTDOWN_CREATES_WAIT_MS = 5_000;

const ownerOf = (principal: Principal): string =>
  principal.kind === 'user' ? principal.userId : principal.orgId;

/**
 * The batch bridge's entry from the inference proxy (add-batch-bridge, design D3, D7, D8, D11).
 *
 * The proxy hands an attempt over by throwing `BridgeRequired` at its branch point; `proxy-http`
 * catches it and calls `serve` (buffered) or `serveStream`, which rethrow anything else. The
 * hand-off carries one of two typed payloads:
 *
 * - **attach**: an open claim answers the request. The attempt registers as a waiter bound to
 *   that row. Lookup, attach and delivery are NEVER gated on the agent's readiness, the instance
 *   switch or the tier's current mode (D7).
 * - **claim**: nothing answers it, and its tier is eligible, so it is new work. It is admitted in
 *   D8's fixed order, each refusal immediate and typed and raised before any row, reservation or
 *   upstream call.
 *
 * Every attempt then WAITS (design D11), bounded per client by the fixed hold rule. The wait
 * races the attempt's own claim and create (which run detached and never extend it), its job's
 * wake, a re-read of the row every `BRIDGE_WAKE_POLL_MS`, its bound, the client's abort and a
 * drain release. An attempt is bound to AT MOST ONE turn, ever (U6 Q11; add-bridge-fallback D7):
 * it watches the turn's newest job, a same-turn hop adding one changes neither its binding nor
 * its response, and when the turn's claim is released or its newest row vanishes it ends in
 * `batch_pending` and never runs claim-or-attach again.
 */
@Injectable()
export class BridgeService implements BeforeApplicationShutdown {
  /** The per-call hook the controllers pass to the proxy. */
  readonly hook: BridgeHook;
  private readonly hmacSecret: string;
  private readonly logger = new Logger(BridgeService.name);
  /** What a delivery reads through: the owner-scoped provider lookup and the batch adapter. */
  private readonly deliveryDeps: DeliveryDeps;
  /** The shutdown wait on in-flight creates, started once (design D14). */
  private createsWait: Promise<boolean> | undefined;
  /** What the one winner of a turn's end does (add-bridge-fallback D4, D10). */
  private readonly turnEnd: TurnEndEffects;

  constructor(
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
    @Inject(BRIDGE_RUNTIME) private readonly rt: BridgeRuntime,
    private readonly batch: BatchService,
    private readonly registry: BridgeWaiterRegistry,
    @Inject(BRIDGE_WAKE_BUS) private readonly bus: BridgeWakeBus,
    // The ONE drain registry, for the refusal a released waiter is answered with. Optional so a
    // bridge assembled without it still holds and ends; the drain wiring is task 10.1's.
    @Optional() private readonly drain?: StreamDrainRegistry,
    // The bridge series (design D19). Optional, so a bridge assembled without metrics (a unit
    // rig) still serves; every emission is exception-safe and never reaches a request.
    @Optional() private readonly metrics?: ProxyMetrics,
    // `bridge_failed` for a turn a waiter ends (add-bridge-fallback D12). Optional likewise; an
    // emission is fire-and-forget and never reaches a request.
    @Optional() producers?: NotificationProducers,
    // The cache policy's knobs (add-bridge-cache-policy D16). Optional, and a bridge assembled
    // without them (a unit rig) runs on the defaults: no beta header and no cache key.
    @Optional()
    @Inject(BRIDGE_CACHE_RUNTIME)
    private readonly cacheRt: BridgeCacheRuntime = resolveBridgeCacheRuntime(
      bridgeCacheConfigSchema.parse({}),
    ),
  ) {
    this.turnEnd = turnEndEffects({ db, producers, metrics });
    // The fingerprint's HMAC is keyed from the agent-key secret (design D4), resolved exactly as
    // the agent-key guard resolves it.
    const { auth, base } = loadAuthConfig();
    this.hmacSecret = resolveAuthSecrets(auth, base).apiKeyHmacSecret;
    this.hook = {
      isActive: (tier, entries, now) => isBridgeActive(tier, entries, now),
      lookup: (input) => this.lookup(input),
    };
    this.deliveryDeps = { db, batch };
  }

  /**
   * Shutdown (design D14): an upstream create that is already in flight is awaited for at most
   * 5 s, so its upstream id is persisted instead of left to reconciliation. No path cancels a
   * job: each stays durable with its claim and its reservation, the poller resumes it after the
   * restart, and its client's retry re-attaches.
   *
   * Releasing the waiters is the drain's job: `BridgeWaiterRegistry` listens at drain start. This
   * hook releases them too, first, because Nest runs `beforeApplicationShutdown` module by module
   * from the shallowest, so in the real graph THIS hook runs before the drain registry's (the
   * registry sits deeper): without the release a waiter would be held through the create wait
   * below. Releasing is a signal to each waiter and is idempotent, so a second release finds
   * nothing left to signal.
   */
  async beforeApplicationShutdown(): Promise<void> {
    this.registry.releaseAll('drain');
    this.createsWait ??= this.batch.awaitCreates(SHUTDOWN_CREATES_WAIT_MS).catch(() => false);
    await this.createsWait;
  }

  /**
   * The claim lookup (design D6): the owner's open claims of this agent under the request's
   * fingerprint, read newest first with non-terminal rows first, and the fixed retry rule's
   * answer for them. A hit that is not new work is an attach; anything else is a miss, with the
   * slot new work would take. The digest never leaves this call: it is computed, used as a bind
   * parameter, and dropped, and a failure of the read carries only a SQLSTATE (task 4.3).
   */
  private async lookup(input: BridgeLookupInput): Promise<BridgeLookupResult> {
    const read = await this.reread(input);
    // No open claim at all: new work in the first slot.
    return read.kind === 'none' ? { kind: 'miss', slot: 0 } : read;
  }

  /**
   * The lookup, keeping apart the two ways it can miss: NO open claim answers the fingerprint
   * (`none`), or open claims exist and the rule says this request is new work in a slot (`miss`).
   * A claimer that LOST its insert needs the difference (design D5, U6 (vi)): a re-read that finds
   * nothing ends its attempt, while one that finds only busy slots may claim the next.
   */
  private async reread(
    input: BridgeLookupInput,
  ): Promise<BridgeLookupResult | { readonly kind: 'none' }> {
    const now = new Date();
    const keys = bridgeKeys({
      secret: this.hmacSecret,
      owner: ownerOf(input.principal),
      agent: input.agentId,
      tierKey: input.tierKey,
      protocol: input.protocol,
      wireBody: input.wireBody,
      headers: input.headers,
      now,
    });
    const rows = await this.db.bridge.lookupOpen(
      input.principal,
      input.agentId,
      keys,
      this.rt.identicalSlots,
    );
    if (rows.length === 0) return { kind: 'none' };
    const decision = decideOnMatch({
      rows: await this.withTurnStarts(input.principal, rows),
      marker: markerOf(input.headers),
      liveWaiter: (turnId) => this.registry.hasLiveWaiter(turnId),
      requestedMaxTokens: canonicalWireBody(input.wireBody).requestedMaxTokens,
      now,
      knobs: {
        redeliveryGraceMs: this.rt.redeliveryGraceMs,
        claimTtlMs: this.rt.claimTtlMs,
        identicalSlots: this.rt.identicalSlots,
        turnTotalMs: this.rt.turnTotalMs,
      },
    });
    if (decision.action === 'newWork') return { kind: 'miss', slot: decision.slot };
    return { kind: 'attach', decision };
  }

  /**
   * A hop-due claim answers until its turn's deadline, counted from attempt 1's `submitted_at`
   * (add-bridge-fallback D4), which a later attempt's row does not carry: it is read for each such
   * row, owner-scoped, so the rule never counts the deadline from the later attempt.
   */
  private withTurnStarts(
    principal: Principal,
    rows: readonly BatchJobRow[],
  ): Promise<Array<BatchJobRow & { readonly turnStart?: Date | null }>> {
    return Promise.all(
      rows.map(async (row) =>
        row.bridgeHopDueAt !== null && (row.bridgeAttempt ?? 1) > 1
          ? { ...row, turnStart: await this.db.bridge.turnStart(principal, turnOf(row)) }
          : row,
      ),
    );
  }

  /** A buffered attempt: the wire body a delivery gives, or a thrown, mapped error. Anything
   * that is not the bridge's hand-off is rethrown untouched. */
  async serve(err: unknown, ctx: BridgeRequestContext, hold: HoldControl): Promise<unknown> {
    const delivery = await this.run(err, ctx, hold, false);
    if ('wire' in delivery) return delivery.wire;
    throw internalError(); // a buffered attempt is never given a stream: not reachable
  }

  /** A streaming attempt: the frames a delivery gives, or a thrown, mapped error. */
  async serveStream(
    err: unknown,
    ctx: BridgeRequestContext,
    hold: HoldControl,
  ): Promise<AsyncGenerator<string>> {
    const delivery = await this.run(err, ctx, hold, true);
    if ('frames' in delivery) return delivery.frames;
    throw internalError(); // a streaming attempt is never given a wire body: not reachable
  }

  private async run(
    err: unknown,
    ctx: BridgeRequestContext,
    hold: HoldControl,
    stream: boolean,
  ): Promise<BridgeDelivery> {
    if (!(err instanceof BridgeRequired)) throw err;
    const handoff = err.payload as BridgeHandoff;
    // One `bridge.hold` span per attempt, from the hand-off to its answer or its client's
    // departure (design D19). It carries the hold mode and the exit outcome, and nothing that
    // names a job, a tier or a digest.
    const span = trace.getTracer(TRACER_NAME).startSpan('bridge.hold');
    const tr: HoldTrace = { mode: this.holdKindOf(ctx, hold, stream), outcome: undefined };
    try {
      return handoff.kind === 'attach'
        ? await this.attach(handoff, ctx, hold, stream, tr)
        : await this.admitNew(handoff, ctx, hold, stream, tr);
    } catch (error) {
      // A typed refusal no site named (a sanitized persistence failure arrives untyped) is a
      // refusal of new work all the same.
      if (
        tr.outcome === undefined &&
        error instanceof ProxyError &&
        error.code === 'batch_pending'
      ) {
        tr.outcome = 'pending';
      }
      throw error;
    } finally {
      span.setAttribute('polyrouter.bridge.hold_mode', tr.mode);
      if (tr.outcome !== undefined) span.setAttribute('polyrouter.bridge.outcome', tr.outcome);
      span.end();
    }
  }

  /** Counts one bridge event, exactly when it happens (design D19). */
  private count(outcome: BridgeOutcome): void {
    this.metrics?.recordBridge(outcome);
  }

  /** Counts an event that ENDS the attempt and records it as the span's outcome. */
  private exit(tr: HoldTrace, outcome: BridgeOutcome): void {
    this.count(outcome);
    tr.outcome = outcome;
  }

  /** The hold mode the span reports: the pure rule's answer for this request, before any
   * decision has side effects. `decideHold` overwrites it with the decision the attempt acts on. */
  private holdKindOf(ctx: BridgeRequestContext, hold: HoldControl, stream: boolean): HoldKind {
    return chooseHold({
      stream,
      headers: ctx.headers,
      knobs: {
        nonstreamHoldMs: this.rt.nonstreamHoldMs,
        earlyCommitMs: ctx.keepalive?.earlyCommitMs ?? 0,
        heartbeatMs: ctx.keepalive?.heartbeatMs ?? 0,
      },
      earlyCommitFired: hold.headersSent(),
      arrivedAt: ctx.arrivedAt,
    }).kind;
  }

  /**
   * A request an open claim answers (design D7, D11). It registers as a waiter bound to the
   * matched row's turn, over `BRIDGE_MAX_HELD` like every waiter, but an over-cap re-attach asks
   * for no new work, so it is answered `batch_pending` at once, never `bridge_capacity`. The
   * binding decides the `x-polyrouter-batch-id` header (D13; add-bridge-fallback D7): the turn is
   * committed from the start, so every answer this attempt gives names its first job until the
   * binding ends.
   */
  private async attach(
    handoff: Extract<BridgeHandoff, { kind: 'attach' }>,
    ctx: BridgeRequestContext,
    hold: HoldControl,
    stream: boolean,
    tr: HoldTrace,
  ): Promise<BridgeDelivery> {
    const attempt = this.begin(hold);
    if (attempt === null) throw this.pending(tr);
    try {
      const decision = this.decideHold(ctx, hold, stream, tr);
      attempt.arm({
        signal: ctx.signal,
        wakePollMs: this.rt.wakePollMs,
        boundAt: decision.boundAt,
      });
      // The request, when the proxy had parsed it, is what lets this waiter hop.
      if (handoff.request !== undefined && handoff.chars !== undefined) {
        attempt.held = {
          tierKey: handoff.tier.key,
          request: handoff.request,
          chars: handoff.chars,
        };
      }
      this.bindCommitted(attempt, handoff.job);
      this.count('attached');
      return await this.waitOn(attempt, ctx, decision, { hold, stream }, tr);
    } finally {
      this.end(attempt);
    }
  }

  /**
   * New bridged work, after the lookup missed (design D8). In order, each refusal immediate and
   * typed, and each raised before any waiter bound to a job, row, reservation or upstream call:
   *
   * 1. the draining refusal (already given at ingress, unchanged);
   * 2. `BATCH_ENABLED`: `batch_not_supported`, the batches-disabled message;
   * 3. the agent's `bridge_ready`: `bridge_client_unconfigured`. A client-declared
   *    `x-polyrouter-bridge-hold` never satisfies it, because the gate is the operator's
   *    acknowledgement, not the client's;
   * 4. waiter registration under `BRIDGE_MAX_HELD`: `bridge_capacity`;
   * 5. pre-flight of the tier's reserved entries in position order (add-bridge-fallback D2): no
   *    batch seam, a text-only batch API asked for an image, a `max_tokens` above the model's
   *    catalog output cap, a cache layout the provider would reject (add-bridge-cache-policy
   *    D3), or an unbounded ceiling under a `block` budget. The attempt starts at the first
   *    serviceable entry, so a doomed request fails in milliseconds instead of after hours.
   *
   * Then the claim, the reservation and the create (design D5, D9) run DETACHED, on a signal no
   * client can abort, while this attempt waits on them under its hold (design D11): a pending
   * claim or create never extends the hold, and a client that gives up cannot orphan the job.
   */
  private async admitNew(
    handoff: Extract<BridgeHandoff, { kind: 'claim' }>,
    ctx: BridgeRequestContext,
    hold: HoldControl,
    stream: boolean,
    tr: HoldTrace,
  ): Promise<BridgeDelivery> {
    if (!this.batch.enabled) {
      this.exit(tr, 'refused');
      throw bridgeError('batch_not_supported_disabled');
    }
    if (!ctx.bridgeReady) {
      this.exit(tr, 'refused');
      throw bridgeClientUnconfigured();
    }
    const attempt = this.begin(hold);
    if (attempt === null) {
      this.exit(tr, 'capacity');
      throw bridgeCapacity(this.rt.retryAfterS);
    }
    try {
      // Decided as soon as the waiter exists, so a short hold cancels the pending early commit
      // within milliseconds of admission, far below `PROXY_STREAM_EARLY_COMMIT_MS`.
      const decision = this.decideHold(ctx, hold, stream, tr);
      attempt.arm({
        signal: ctx.signal,
        wakePollMs: this.rt.wakePollMs,
        boundAt: decision.boundAt,
      });
      let position: number;
      try {
        position = await this.preflight(handoff, ctx);
      } catch (refusal) {
        // A doomed request is refused before any job, row or reservation exists.
        this.exit(tr, 'refused');
        throw refusal;
      }
      // The claimer holds its request, so it can hop (add-bridge-fallback D5).
      attempt.held = { tierKey: handoff.tier.key, request: handoff.request, chars: handoff.chars };
      attempt.beginSubmission();
      void this.driveClaim(handoff, ctx, attempt, position).then((outcome) =>
        attempt.settle(outcome),
      );
      return await this.waitOn(attempt, ctx, decision, { hold, stream }, tr);
    } finally {
      this.end(attempt);
    }
  }

  /** Registers this attempt as a waiter, or null over `BRIDGE_MAX_HELD`. The release handle is
   * what a shutdown drain signals (design D14); a release only signals the attempt. */
  private begin(hold: HoldControl): BridgeAttempt | null {
    const attempt = new BridgeAttempt(this.bus, hold);
    const id = this.registry.register({ onRelease: () => attempt.release() });
    if (id === null) return null;
    attempt.adopt(id);
    return attempt;
  }

  /** Ends an attempt: its clocks and subscription go, and the registry forgets the waiter and
   * its binding. A detached claim that is still running may keep going; it can no longer touch
   * the response or the registry. */
  private end(attempt: BridgeAttempt): void {
    attempt.dispose();
    this.registry.deregister(attempt.waiter);
  }

  /** The hold for this attempt (design D11), by the fixed rule: the bound, its kind and whether
   * the pending early commit must be cancelled, which is done here. */
  private decideHold(
    ctx: BridgeRequestContext,
    hold: HoldControl,
    stream: boolean,
    tr: HoldTrace,
  ): HoldDecision {
    const decision = chooseHold({
      stream,
      headers: ctx.headers,
      knobs: {
        nonstreamHoldMs: this.rt.nonstreamHoldMs,
        earlyCommitMs: ctx.keepalive?.earlyCommitMs ?? 0,
        heartbeatMs: ctx.keepalive?.heartbeatMs ?? 0,
      },
      earlyCommitFired: hold.headersSent(),
      arrivedAt: ctx.arrivedAt,
    });
    if (decision.cancelEarlyCommit) hold.cancelEarlyCommit();
    tr.mode = decision.kind;
    return decision;
  }

  /**
   * Binds the attempt to the TURN of a row it found committed (a re-attach, or a lost claim's
   * attach), starting its watch from that row, and names the turn's first job on the response
   * (add-bridge-fallback D7). The header is set once here and never moves while the turn walks.
   * Refused for a waiter that was ever bound.
   */
  private bindCommitted(
    attempt: BridgeAttempt,
    job: Pick<BatchJobRow, 'id' | 'bridgeTurnId' | 'bridgeAttempt'>,
  ): void {
    const turnId = turnOf(job);
    if (!this.registry.bind(attempt.waiter, turnId)) return;
    attempt.seeHead(job);
    attempt.header(turnId);
  }

  /**
   * The wait (design D11), shared by every attempt. Each pass tests, in this order: the client's
   * abort (nothing is written), a drain release, this attempt's own submission, the newest job of
   * its turn (re-read owner-scoped, no digest), and the hold bound. The row decides; the wake and
   * the poll only say when to look.
   *
   * A hop changes nothing here (add-bridge-fallback D7): the binding, the header, the hold bound
   * and the response all stay, and the watch moves to the new job.
   */
  private async waitOn(
    attempt: BridgeAttempt,
    ctx: BridgeRequestContext,
    decision: HoldDecision,
    call: BridgeCall,
    tr: HoldTrace,
  ): Promise<BridgeDelivery> {
    for (;;) {
      // A client abort ends only this waiter: it writes nothing, and the job keeps running.
      if (attempt.aborted) {
        this.exit(tr, 'aborted');
        throw bridgePending(this.rt.retryAfterS);
      }
      if (attempt.released) {
        this.exit(tr, 'released');
        throw this.drainRefusal();
      }

      const sub = attempt.sub;
      // A submitter whose own submission is refused (a claim, or a hop) receives that refusal
      // itself, pre-header or, once its preamble is out, as one in-stream frame: never
      // `batch_pending`, never a re-bind.
      if (sub?.kind === 'failed') {
        this.failedSubmission(attempt, sub.error, tr);
        throw sub.error;
      }
      if (sub?.kind === 'ended') throw this.endUnbound(attempt, tr);
      // A hop with no slot free left the turn hop-due: the client's retry hops it.
      if (sub?.kind === 'pending') throw this.pending(tr);

      const turnId = this.registry.jobOf(attempt.waiter);
      // A submitter reads its turn only once its submission has settled: until then its own
      // submission owns the outcome (a refusal discards the row; a rejected create fails it).
      const settled = !attempt.claiming || sub !== undefined;
      if (settled && turnId !== null && !this.registry.isProvisional(attempt.waiter)) {
        // Subscribed before the read, so a finish in between still wakes this waiter.
        attempt.watch(attempt.head?.id ?? turnId);
        const head = await this.db.bridge.turnHead(ctx.principal, turnId);
        // A read that lands after the attempt ended, or after its binding changed, decides
        // nothing: the loop re-tests from the top.
        if (attempt.done || attempt.aborted || attempt.released) continue;
        if (this.registry.jobOf(attempt.waiter) !== turnId) continue;
        const delivery = await this.onRow(attempt, head, ctx, call, tr);
        if (delivery !== null) return delivery;
      }

      // The hold bound. A declared 0 means pure polling: the answer comes at once after the
      // claim or attach. A submitter's poll waits only until its row has committed AND its
      // reservation is decided (milliseconds: the create, which can take hours, is not waited
      // for), so it names its job, and a budget refusal still reaches it instead of a
      // `batch_pending` its client would retry forever. Every other bound answers when it
      // passes, whatever the submission has done.
      const claimPending = attempt.claiming && sub === undefined && !attempt.reserved;
      if (attempt.boundReached && !(decision.kind === 'poll' && claimPending)) {
        throw this.pending(tr);
      }
      await attempt.next();
    }
  }

  /**
   * What the turn's newest job says (design D6, D11, D13; add-bridge-fallback D4, D5, D8). Returns
   * null while the turn is still waited on; otherwise its delivery, or it throws the attempt's
   * answer. The tests are ordered:
   *
   * 1. the owner's cancel on an OPEN claim answers `502 batch_failed`, `x-should-retry: false`,
   *    whatever the row's status or later outcome (U5 A2): a retry must not undo the decision, and
   *    no hop follows it. A row the bridge's own deadline cut is not one;
   * 2. a vanished head (none, or one older than a head already seen: a refused hop discarded it),
   *    or a running row whose claim was released, ends the attempt;
   * 3. a hop-due head is hopped past, by this waiter or another, before anything else is done with
   *    its terminal state;
   * 4. a running row is waited on, one cancelling at its deadline included;
   * 5. a terminal row is the turn's final attempt and is delivered, except one whose claim is
   *    closed and that carries a cancel, which is the bridge's own (design D10): nothing from such
   *    a job is ever delivered, so the attempt ends and its client's next attempt is new work.
   *
   * A released claim outranks a recorded cancel, because the bridge's own cancel closes its claim
   * as it sets the flag, and only an OPEN claim carries its owner's cancel (U5 A2, U6 Q1).
   */
  private async onRow(
    attempt: BridgeAttempt,
    head: BatchJobTurnRow | null,
    ctx: BridgeRequestContext,
    call: BridgeCall,
    tr: HoldTrace,
  ): Promise<BridgeDelivery | null> {
    if (head === null || !attempt.seeHead(head)) throw this.endUnbound(attempt, tr);
    attempt.watch(head.id);
    const terminal = isBatchJobTerminal(head.status as BatchJobStatus);
    const cancelled = head.cancelRequested || (head.status === 'cancelled' && !isDeadlineCut(head));
    if (cancelled && head.bridgeClosedAt === null) {
      // The job's own answer, written to a client: the first time or a later one.
      this.exit(tr, head.bridgeDeliveredAt === null ? 'delivered' : 'redelivered');
      // Only a TERMINAL row's answer is a delivery: stamping one given while the job still runs
      // would start the redelivery grace before the terminal transition and close the claim the
      // owner's cancel is meant to keep open.
      if (terminal) this.stampOnFinish(call.hold, ctx.principal, head.id);
      throw batchFailed({ retry: false });
    }
    if (!terminal && head.bridgeClosedAt !== null) throw this.endUnbound(attempt, tr);
    if (head.bridgeHopDueAt !== null && head.bridgeClosedAt === null) {
      return this.hopOrEnd(attempt, head, ctx, call, tr);
    }
    if (!terminal) return null;
    if (cancelled) throw this.endUnbound(attempt, tr);
    return this.deliver(attempt, head, ctx, call, tr);
  }

  /**
   * A hop-due head (add-bridge-fallback D4, D5). With every gate passing the hop is started and the
   * waiter goes on waiting. A failed gate ends the turn with this head as its final attempt, by
   * the single-winner step every ender takes, and the waiter then answers from the head as it is
   * now: the final attempt's own rendering, or, when another waiter hopped first, the new job.
   */
  private async hopOrEnd(
    attempt: BridgeAttempt,
    head: BatchJobTurnRow,
    ctx: BridgeRequestContext,
    call: BridgeCall,
    tr: HoldTrace,
  ): Promise<BridgeDelivery | null> {
    const step = await this.hop(attempt, head, ctx, tr);
    if (step.kind === 'wait') return null;
    await endHopDueTurn(this.db, this.turnEnd, ctx.principal, head, {
      reason: step.reason,
      closeClaim: closesOnTurnEnd(head),
    });
    // Read again at once, not at the next wake: a short hold must still get the turn's answer.
    const after = await this.db.bridge.turnHead(ctx.principal, turnOf(head));
    if (attempt.aborted || attempt.released) return null;
    return this.onRow(attempt, after, ctx, call, tr);
  }

  /**
   * A terminal row's outcome: its result rendered exactly as a synchronous answer, or the failure
   * it ends in, as a fixed protocol-shaped error with an honest retry signal (design D13, D16,
   * tasks 9.1 and 9.2). The attempt is bound to its committed job, so every answer carries the
   * job's id through the binding, never a delivery-local header.
   *
   * The waiter leaves the bridge's waiter set BEFORE the upstream is read and before the first
   * result byte, so a response writing its result is an ordinary active response, which the drain
   * lets finish under its deadline instead of releasing it (design D13, D14).
   *
   * `bridge_delivered_at` is stamped when the response finishes, never earlier, and only for an
   * answer that is the job's own outcome: a failed READ of the result is not a delivery, so the
   * claim keeps owing it and the client's retry reads again.
   */
  private async deliver(
    attempt: BridgeAttempt,
    row: BatchJobTurnRow,
    ctx: BridgeRequestContext,
    call: BridgeCall,
    tr: HoldTrace,
  ): Promise<BridgeDelivery> {
    this.registry.deregister(attempt.waiter);
    let result;
    try {
      result = await deliverTerminal(this.deliveryDeps, {
        principal: ctx.principal,
        job: row,
        protocol: ctx.protocol,
        stream: call.stream,
        includeUsage: wantsUsage(ctx.wireBody),
        retryAfterS: this.rt.retryAfterS,
        signal: ctx.signal,
      });
    } catch (err) {
      // Only the client's own abort is rethrown by the delivery: nobody is left to answer.
      if (attempt.aborted || ctx.signal.aborted) throw bridgePending(this.rt.retryAfterS);
      throw err;
    }
    // A result or a job-level error answers for the job; the first write is `delivered`, every
    // later one `redelivered` (design D19). A failed READ of the result answers for nothing: the
    // claim still owes it, and the retry reads again.
    if (result.kind === 'error') {
      if (result.delivery) {
        this.exit(tr, row.bridgeDeliveredAt === null ? 'delivered' : 'redelivered');
        this.stampOnFinish(call.hold, ctx.principal, row.id);
      }
      throw result.error;
    }
    this.exit(tr, row.bridgeDeliveredAt === null ? 'delivered' : 'redelivered');
    this.stampOnFinish(call.hold, ctx.principal, row.id);
    return result.kind === 'wire' ? { wire: result.wire } : { frames: result.frames };
  }

  /** Stamps `bridge_delivered_at` once the response that answers this job has finished
   * (design D6): a connection cut mid-write never fires `finish`, so the next retry is given the
   * result again. Fire and forget: a failed stamp is logged by class and costs one redelivery
   * window's accuracy, never the answer. */
  private stampOnFinish(hold: HoldControl, principal: Principal, jobId: string): void {
    hold.onFinish(() => {
      this.db.bridge.stampDelivered(principal, jobId).catch((err: unknown) => {
        this.logger.warn(
          `batch ${jobId}: could not stamp the delivery (${
            err instanceof Error ? err.constructor.name : typeof err
          })`,
        );
      });
    });
  }

  /**
   * The turn's newest job is gone, or its claim was released: the attempt ENDS (U6 Q11). It is
   * bound to no turn any more, so its answer names none (the header is removed while the headers
   * are unsent), and it never runs claim-or-attach again and never attaches to another turn, an
   * identical request's open slot included. A stream whose headers are sent ends with the same
   * error as one retryable in-stream frame. The client's next attempt runs the lookup afresh.
   */
  private endUnbound(attempt: BridgeAttempt, tr: HoldTrace): ProxyError {
    // An attempt that never held a binding (a lost claim insert that found nothing) set no
    // header, so there is none to remove.
    if (this.registry.jobOf(attempt.waiter) !== null) attempt.header(null);
    this.registry.unbind(attempt.waiter);
    return this.pending(tr);
  }

  /** A hold that ended before its job finished: counted `pending` (design D19), whether the bound
   * passed, the claim was released, the row vanished or a re-attach met `BRIDGE_MAX_HELD`. */
  private pending(tr: HoldTrace): ProxyError {
    this.exit(tr, 'pending');
    return bridgePending(this.rt.retryAfterS);
  }

  /**
   * What a claimer's own failed submission is, as this attempt's span outcome (the event itself
   * was counted by the detached claim, whether or not an attempt was left to tell): a cap
   * refusal is `capacity`, and so is provider admission's refusal of new work, which is a cap too
   * (add-batch-admission-limits D7: the cause is carried by the admission series, not by a new
   * outcome value); anything else refused before the reservation was decided is `refused`; a
   * create the upstream rejected after it is the new job's own error, written to its claimer for
   * the first time, so `delivered`.
   */
  private failedSubmission(attempt: BridgeAttempt, error: unknown, tr: HoldTrace): void {
    if (isCapacityRefusal(error)) tr.outcome = 'capacity';
    else if (!attempt.reserved) tr.outcome = 'refused';
    else {
      this.count('delivered');
      tr.outcome = 'delivered';
    }
  }

  /** What a released waiter (a shutdown drain) is answered with. */
  private drainRefusal(): ProxyError {
    return this.drain !== undefined
      ? this.drain.drainingRefusal()
      : bridgePending(this.rt.retryAfterS);
  }

  /**
   * The claim, the reservation and the create of new work (design D5, D8.6, D9), as ONE
   * submission through `BatchService.submitOne`, detached from the HTTP attempt: it never
   * rejects (its outcome is a value), and it runs on past an attempt that has already answered.
   *
   * The claimer is a live waiter from the moment its insert returns its row: it is bound,
   * provisionally, inside the claim's transaction, confirmed once that commits, and its
   * `x-polyrouter-batch-id` is set only then (design D11, D13). A claim that never committed
   * unbinds it; a claim whose reservation is refused discards the row and unbinds it, so that
   * refusal reaches its client with no id (design D13, D16).
   *
   * A LOST claim insert is not a binding: the attempt re-reads the open claims after each lost
   * insert and applies the retry rule until its first binding, an attach or, for a Stainless
   * fresh call, the claim of the next free slot (bounded by `BRIDGE_IDENTICAL_SLOTS`). A re-read
   * that finds NO open claim (the winner's row was discarded, or its claim closed, in between)
   * ends the attempt in `batch_pending`, never in a second claim (U6 Q11, (vi)).
   */
  private async driveClaim(
    handoff: Extract<BridgeHandoff, { kind: 'claim' }>,
    ctx: BridgeRequestContext,
    attempt: BridgeAttempt,
    position: number,
  ): Promise<SubOutcome> {
    const lookupInput: BridgeLookupInput = {
      principal: ctx.principal,
      agentId: ctx.agentId,
      tierKey: handoff.tier.key,
      protocol: handoff.protocol,
      wireBody: handoff.wireBody,
      headers: ctx.headers,
    };
    try {
      let slot = handoff.slot;
      for (let claims = 0; claims <= this.rt.identicalSlots; claims += 1) {
        const outcome = await this.claimAndSubmit(handoff, ctx, attempt, slot, position);
        if ('row' in outcome) return { kind: 'committed' };
        if ('refused' in outcome) {
          this.count('capacity');
          return { kind: 'failed', error: bridgeCapacity(outcome.retryAfterS) };
        }
        // Lost: another attempt holds this slot. Look the claims up again.
        const again = await this.reread(lookupInput);
        if (again.kind === 'none') return { kind: 'ended' };
        if (again.kind === 'attach') {
          this.bindCommitted(attempt, again.decision.row);
          this.count('attached');
          return { kind: 'attach' };
        }
        slot = again.slot;
      }
      this.count('capacity');
      return { kind: 'failed', error: bridgeCapacity(this.rt.retryAfterS) };
    } catch (error) {
      // Provider admission refused new work before any row, claim or reservation existed: a cap
      // refused it, so it is `capacity` like `bridge_capacity`, never `refused`
      // (add-batch-admission-limits D7).
      if (isProviderLimit(error)) this.count('capacity');
      // A typed refusal raised before the reservation was decided (a budget refusal, the
      // unbounded ceiling, enforcement unavailable) refused new work before any job existed.
      else if (!attempt.reserved && error instanceof ProxyError) this.count('refused');
      this.logUnheard(attempt, error);
      return { kind: 'failed', error };
    }
  }

  /** A detached submission that failed after its attempt answered has nobody to tell: say what
   * failed, by class only, because the error may be the sanitized persistence error, which
   * carries no digest, or a provider's. */
  private logUnheard(attempt: BridgeAttempt, error: unknown): void {
    if (!attempt.done) return;
    this.logger.warn(
      `a detached bridged submission failed after its attempt ended (${
        error instanceof Error ? error.constructor.name : typeof error
      })`,
    );
  }

  /**
   * The hop (add-bridge-fallback D5, D6): the waiter that reads its turn's head hop-due submits
   * the next attempt itself, from the request it holds. The gates are read first, in order. When
   * they pass, the submission runs DETACHED, like a claim's, on a signal no client can abort,
   * while the waiter keeps its hold, and its outcome reaches the waiter the way a claim's does. A
   * waiter that holds no request cannot hop: it is answered `batch_pending`, and the client's
   * next attempt carries the request.
   */
  private async hop(
    attempt: BridgeAttempt,
    head: BatchJobTurnRow,
    ctx: BridgeRequestContext,
    tr: HoldTrace,
  ): Promise<HopStep> {
    const held = attempt.held;
    if (held === undefined) throw this.pending(tr);
    const gate = await this.hopGate(held, head, ctx, attempt.passedOver);
    if ('reason' in gate) return { kind: 'end', reason: gate.reason };
    // A waiter that is leaving (its client gone, or released by a drain) starts no paid work.
    if (attempt.aborted || attempt.released) return { kind: 'wait' };
    attempt.beginSubmission();
    void this.driveHop(held, head, ctx, attempt, gate).then((outcome) => attempt.settle(outcome));
    return { kind: 'wait' };
  }

  /**
   * A hop is new paid work, admitted like a claim (add-bridge-fallback D5, Q4), in order: batches
   * on; the agent `bridge_ready`, read again rather than from the request's copy; the tier STORED
   * `bridge` and still wholly reserved (not merely a live drain hint); enough of the turn's total
   * left; and a serviceable reserved entry above the head's position in the CURRENT stored chain,
   * so a chain edit made since the pick counts. Each is a fixed test over what is read here; a
   * failed one is `gated`, or `exhausted` when no entry is left that can serve. An entry this
   * waiter's own submission already found no longer serving (`passedOver`) is not picked again.
   */
  private async hopGate(
    held: HeldRequest,
    head: BatchJobTurnRow,
    ctx: BridgeRequestContext,
    passedOver: ReadonlySet<number>,
  ): Promise<HopPlan | { readonly reason: 'gated' | 'exhausted' }> {
    if (!this.batch.enabled) return { reason: 'gated' };
    const agent = await this.db.agents.findById(ctx.principal, ctx.agentId);
    if (agent?.bridgeReady !== true) return { reason: 'gated' };
    const { snapshot } = await loadRoutingSnapshot(this.db, ctx.principal);
    const tier = snapshot.tiers.find((t) => t.key === held.tierKey);
    const entries = tier === undefined ? [] : (snapshot.entriesByTierId.get(tier.id) ?? []);
    if (tier?.interactiveMode !== 'bridge' || !isWhollyBatchReserved(entries)) {
      return { reason: 'gated' };
    }
    const turnStart = await this.turnStartOf(ctx.principal, head);
    const remainingMs = turnDeadlineOf(turnStart, this.rt.turnTotalMs).getTime() - Date.now();
    if (remainingMs < this.rt.hopMinRemainingMs) return { reason: 'gated' };
    const after = head.bridgeEntryPosition;
    // A head with no position (a row from before the walk) has nothing above it to go to.
    if (after === null || nextBatchReservedEntry(entries, after) === null) {
      return { reason: 'exhausted' };
    }
    const walk = await this.batch.preflightEntries(ctx.principal, {
      agentId: ctx.agentId,
      modelField: held.tierKey,
      request: held.request,
      chars: held.chars,
      positions: batchReservedEntries(entries)
        .map((e) => e.position)
        .filter((position) => position > after && !passedOver.has(position)),
      firstAttempt: false,
    });
    return 'position' in walk
      ? { tier, position: walk.position, turnStart }
      : { reason: 'exhausted' };
  }

  /** The turn's start, attempt 1's `submitted_at`: the head's own when it is attempt 1. */
  private async turnStartOf(principal: Principal, head: BatchJobTurnRow): Promise<Date> {
    if ((head.bridgeAttempt ?? 1) <= 1) return head.submittedAt;
    return (await this.db.bridge.turnStart(principal, turnOf(head))) ?? head.submittedAt;
  }

  /**
   * The hop's claim move, reservation and create (add-bridge-fallback D6), detached from the HTTP
   * attempt like `driveClaim`: it never rejects (its outcome is a value), and runs on past an
   * attempt that has already answered.
   *
   * A refusal after the move discards the new row, so the submitter is bound to no job and
   * receives that refusal itself, with no job id; the turn ends with the attempt it hopped from.
   * A refusal before anything is written, of the entry the gates had just picked (a chain edit
   * made in between), is no answer for the client: the entry is passed over and the gates are
   * walked again.
   */
  private async driveHop(
    held: HeldRequest,
    head: BatchJobTurnRow,
    ctx: BridgeRequestContext,
    attempt: BridgeAttempt,
    plan: HopPlan,
  ): Promise<SubOutcome> {
    let committed = false;
    let discarded = false;
    let committedAt = 0;
    // What ended the attempt left, and how this hop went (design D15): one span, naming no tier,
    // model, job or digest.
    const trigger = hopTriggerLabel(attemptOutcomeOfRow(head));
    let outcome: HopOutcome = 'error';
    const span = trace.getTracer(TRACER_NAME).startSpan('bridge.hop');
    const hop: BridgeHopSubmission = {
      previousJobId: head.id,
      turnId: turnOf(head),
      turnStart: plan.turnStart,
      identicalSlots: this.rt.identicalSlots,
      walk: this.walkKnobs(plan.tier),
      cache: this.cacheInputs(plan.tier, ctx.principal, ctx.headers),
      drainHintTailMs: this.rt.claimTtlMs + this.rt.redeliveryGraceMs,
      retryAfterS: this.rt.retryAfterS,
      turnEnd: this.turnEnd,
      onCommitted: () => {
        committed = true;
        committedAt = Date.now();
        attempt.notify();
      },
      onDiscarded: () => {
        discarded = true;
        attempt.header(null);
        this.registry.unbind(attempt.waiter);
        attempt.notify();
      },
      onReserved: () => {
        attempt.reserved = true;
        // Nothing can refuse this hop from here on: it is counted now, once.
        outcome = 'committed';
        this.countHop(trigger, head, committedAt);
        attempt.notify();
      },
    };
    try {
      const result = await this.batch.submitOne(
        ctx.principal,
        ctx.agentId,
        this.itemFor(held, ctx.protocol, plan.position),
        { hop },
      );
      if ('row' in result) return { kind: 'committed' };
      outcome = 'refused' in result ? 'capacity' : 'lost';
      return 'refused' in result ? { kind: 'pending' } : { kind: 'lost' };
    } catch (err) {
      if (discarded) {
        // The move had closed the previous claim and cleared its hop-due stamp, and only this hop
        // made the move: no other ender can reach the turn, so this one ends it.
        outcome = 'refused';
        await concludeTurn(this.turnEnd, {
          principal: ctx.principal,
          final: await this.refusedHopFinal(ctx.principal, head),
          reason: 'budget',
        });
      } else if (isProviderLimit(err)) {
        // Provider admission refused the hop before anything was written: no row, claim change,
        // reservation or upstream call, so the head stays hop-due and the turn alive. It is a cap,
        // so `capacity` like a refused new claim. The entry is NOT passed over, so the walk never
        // goes to a later one because of a cap (add-batch-admission-limits D9, OQ6): the answer
        // below reaches this waiter, whose retry attaches and tries the hop again.
        outcome = 'capacity';
        this.count('capacity');
      } else if (!committed && refusesTheEntry(err)) {
        outcome = 'skipped';
        attempt.passedOver.add(plan.position);
        return { kind: 'lost' };
      }
      const error = this.rendered(err);
      this.logUnheard(attempt, error);
      return { kind: 'failed', error };
    } finally {
      span.setAttribute('polyrouter.bridge.hop_trigger', trigger);
      span.setAttribute('polyrouter.bridge.hop_outcome', outcome);
      span.end();
    }
  }

  /** Counts a committed hop and how long its turn had been due for it (add-bridge-fallback D15).
   * Every recorder is exception-safe, so a metric never changes a hop or its answer. */
  private countHop(trigger: HopTrigger, head: BatchJobTurnRow, committedAt: number): void {
    this.metrics?.recordBridgeHop(trigger);
    if (head.bridgeHopDueAt !== null) {
      this.metrics?.observeBridgeHopWait((committedAt - head.bridgeHopDueAt.getTime()) / 1000);
    }
  }

  /** The turn's final attempt once a hop's refusal has discarded the new row: the one it hopped
   * from, READ again, because the move changed it after `head` was read. A read that fails keeps
   * `head`: what a record reads of it did not change. */
  private async refusedHopFinal(
    principal: Principal,
    head: BatchJobTurnRow,
  ): Promise<BatchJobTurnRow> {
    try {
      const row = await this.db.bridge.turnHead(principal, turnOf(head));
      return row !== null && row.id === head.id ? row : head;
    } catch (err) {
      this.logger.warn(
        `batch ${head.id}: could not re-read the turn after a refused hop (${
          err instanceof Error ? err.constructor.name : typeof err
        })`,
      );
      return head;
    }
  }

  /** The one item an attempt submits, a claim's or a hop's: the held request on one reserved
   * entry, its item id derived from the new job's own. */
  private itemFor(
    held: HeldRequest,
    protocol: BridgeProtocol,
    entryPosition: number,
  ): BridgedItemInput {
    return {
      endpoint: endpointFor(protocol),
      modelField: held.tierKey,
      request: held.request,
      chars: held.chars,
      customIdFor: bridgedCustomId,
      entryPosition,
    };
  }

  /** One `submitOne` with the bridge's claim, on the entry pre-flight picked. Raises the bridge's
   * mapped error for anything the submission refuses, and returns the claim's value for a lost
   * race or a cap. */
  private async claimAndSubmit(
    handoff: Extract<BridgeHandoff, { kind: 'claim' }>,
    ctx: BridgeRequestContext,
    attempt: BridgeAttempt,
    slot: number,
    position: number,
  ): Promise<BridgeClaimResult> {
    const key = bridgeKeys({
      secret: this.hmacSecret,
      owner: ownerOf(ctx.principal),
      agent: ctx.agentId,
      tierKey: handoff.tier.key,
      protocol: handoff.protocol,
      wireBody: handoff.wireBody,
      headers: ctx.headers,
      now: new Date(),
    })[0];
    if (key === undefined) throw internalError();
    const waiter = attempt.waiter;
    const claim: BridgeSubmission = {
      bridgeKey: key,
      bridgeSlot: slot,
      requestedMaxTokens: canonicalWireBody(handoff.wireBody).requestedMaxTokens,
      walk: this.walkKnobs(handoff.tier),
      cache: this.cacheInputs(handoff.tier, ctx.principal, ctx.headers),
      limits: {
        maxOpenPerAgent: this.rt.maxOpenPerAgent,
        maxResubmits: this.rt.maxResubmits,
        resubmitWindowMs: this.rt.resubmitWindowMs,
        identicalSlots: this.rt.identicalSlots,
        retryAfterS: this.rt.retryAfterS,
      },
      drainHintTailMs: this.rt.claimTtlMs + this.rt.redeliveryGraceMs,
      retryAfterS: this.rt.retryAfterS,
      turnEnd: this.turnEnd,
      // Inside the claim's transaction, before the commit: a concurrent identical call that
      // loses the race and looks up again always finds the winner already waited on.
      onInserted: (row) => {
        this.registry.bind(waiter, row.id, { provisional: true });
      },
      onCommitted: (row) => {
        this.registry.confirm(waiter);
        attempt.header(row.id);
        attempt.notify();
      },
      onDiscarded: () => {
        attempt.header(null);
        this.registry.unbind(waiter);
        attempt.notify();
      },
      onReserved: () => {
        attempt.reserved = true;
        // The reservation is decided: this claim created a job (design D19).
        this.count('submitted');
        attempt.notify();
      },
    };
    try {
      return await this.batch.submitOne(
        ctx.principal,
        ctx.agentId,
        this.itemFor(
          { tierKey: handoff.tier.key, request: handoff.request, chars: handoff.chars },
          handoff.protocol,
          position,
        ),
        { claim },
      );
    } catch (err) {
      // A binding that is still provisional never saw its commit: the claim itself failed
      // (sanitized, carrying only a SQLSTATE), so the waiter is bound to nothing.
      if (this.registry.isProvisional(waiter)) this.registry.unbind(waiter);
      throw this.rendered(err);
    }
  }

  /** What one attempt's item is shaped with (add-bridge-cache-policy D5, D8, D9): the tier's
   * cache setting as read for this attempt, the owner's pseudonymous cache key while the knob is
   * on, the configured beta values, and the series the policy's decision is counted in. It is
   * read from the tier and from configuration, and from the submitting waiter's headers only one
   * boolean: whether the request declared `x-polyrouter-cache-ttl: keep`
   * (add-batch-admission-limits D17). The header's value never leaves this method, and nothing
   * from the client's body is read. A claim passes its claimer's headers, a hop the headers of
   * the waiter that drives it, so each attempt reads the request that submits it. */
  private cacheInputs(
    tier: Pick<RouteTier, 'bridgeCacheTtl'>,
    principal: Principal,
    headers: BridgeRequestHeaders,
  ): BridgeCacheInputs {
    return {
      ttl: tier.bridgeCacheTtl,
      cacheKey: this.cacheRt.openAiCacheKey
        ? promptCacheKeyFor(this.hmacSecret, ownerOf(principal))
        : null,
      betaHeaders: this.cacheRt.anthropicBeta,
      onOutcome: (outcome) => this.metrics?.recordBridgeCachePolicy(outcome),
      requestKeep: declaresCacheKeep(headers),
    };
  }

  /** The walk's knobs a bridged attempt is submitted with (add-bridge-fallback D13): the tier's
   * per-attempt deadline, as read with the tier, and the instance's turn bounds. */
  private walkKnobs(tier: Pick<RouteTier, 'bridgeAttemptDeadlineMs'>): BridgeWalkKnobs {
    return {
      attemptDeadlineMs: tier.bridgeAttemptDeadlineMs,
      turnTotalMs: this.rt.turnTotalMs,
      hopMinRemainingMs: this.rt.hopMinRemainingMs,
    };
  }

  /** A refusal `submitOne` raises after pre-flight (the tier or its provider changed in
   * between) is re-rendered with the bridge's fixed message: BR-3's single-item refusal names the
   * derived item id, which a bridged client must never see (design D16). Anything else passes
   * through unchanged: the budget refusals, a rejected create, a sanitized persistence error,
   * and a refusal already in the bridge's words, such as the cache-layout one, which shares the
   * `batch_item_invalid` code (add-bridge-cache-policy D3). */
  private rendered(err: unknown): unknown {
    if (!(err instanceof ProxyError)) return err;
    switch (err.code) {
      case 'batch_item_invalid':
        return isFixedBridgeError(err) ? err : bridgeError('batch_item_invalid_text_only');
      case 'batch_not_supported':
        return bridgeError(
          this.batch.enabled ? 'batch_not_supported_no_seam' : 'batch_not_supported_disabled',
        );
      case 'batch_unbounded':
        return bridgeError('batch_unbounded');
      default:
        return err;
    }
  }

  /**
   * Pre-flight of the tier's reserved entries (add-bridge-fallback D2), in position order over
   * the STORED chain the hand-off carries, each resolved as the submission would. The attempt
   * starts at the first serviceable entry; when none is, the request is refused with the first
   * reserved entry's own refusal, so a one-entry tier behaves as it did without the walk. It
   * reads, and writes nothing. A refusal for the cache layout is also counted in the cache
   * policy's series, on any tier (add-bridge-cache-policy D15); an entry merely passed over for
   * it counts nothing, because nothing was refused.
   */
  private async preflight(
    handoff: Extract<BridgeHandoff, { kind: 'claim' }>,
    ctx: BridgeRequestContext,
  ): Promise<number> {
    const walk = await this.batch.preflightEntries(ctx.principal, {
      agentId: ctx.agentId,
      modelField: handoff.tier.key,
      request: handoff.request,
      chars: handoff.chars,
      positions: batchReservedEntries(handoff.entries).map((e) => e.position),
      firstAttempt: true,
    });
    if ('position' in walk) return walk.position;
    if (walk.refusal?.reason === 'cache_layout') {
      this.metrics?.recordBridgeCachePolicy('refused_layout');
    }
    throw preflightRefusal(walk.refusal);
  }
}

/** Whether a submission that wrote nothing refused the ENTRY it was given (no seam, a text-only
 * API asked for an image, a route that no longer resolves): a client-class refusal. A server fault
 * is not one: it stays the submitter's error and the turn stays hop-due. */
function refusesTheEntry(err: unknown): boolean {
  // Provider admission's refusal is a `429`, but it is a verdict on the provider's load, not on
  // the entry: passing the entry over would send the turn to a later one, which changes the model
  // served and its price because of a cap (add-batch-admission-limits D9, OQ6).
  return (
    err instanceof ProxyError && err.status >= 400 && err.status < 500 && !isProviderLimit(err)
  );
}

/** Whether `err` is provider admission's refusal of new work (`batch_provider_limit`), thrown by
 * `BatchService` before anything is written (add-batch-admission-limits D7). */
function isProviderLimit(err: unknown): boolean {
  return err instanceof ProxyError && err.code === 'batch_provider_limit';
}

/** Whether `err` is a refusal by a cap: the bridge's own (an agent, slot, fingerprint or held cap,
 * `bridge_capacity`) or provider admission's. Each is a `capacity` event, never a `refused` one. */
function isCapacityRefusal(err: unknown): boolean {
  return (err instanceof ProxyError && err.code === 'bridge_capacity') || isProviderLimit(err);
}

/** The bridge's fixed answer for the first reserved entry's refusal (design D16): no message
 * names an item id or a `custom_id`. */
function preflightRefusal(refusal: EntryRefusal | null): ProxyError {
  switch (refusal?.reason) {
    case 'no_seam':
      return bridgeError('batch_not_supported_no_seam');
    case 'text_only':
      return bridgeError('batch_item_invalid_text_only');
    case 'max_tokens':
      return bridgeError('batch_item_invalid_max_tokens');
    case 'cache_layout':
      return bridgeError('batch_item_invalid_cache_control');
    case 'unbounded':
      return bridgeError('batch_unbounded');
    case 'unroutable':
    case 'unbuildable':
      return refusal.error;
    default:
      // No reserved entry to try: the chain changed under the hand-off.
      return routeError({ error: 'unresolved_target' });
  }
}

/**
 * Whether the lookup runs for a tier (design D3, D7): it is stored `bridge` with a wholly
 * reserved STORED chain, or its drain hint is still ahead of `now` because an open claim made on
 * it may still answer. Exported so the proxy's seam and the dashboard cannot drift from it. A
 * stored `bridge` left inert by a chain edit, once its drain hint has passed, costs synchronous
 * traffic nothing: no fingerprint and no lookup.
 */
export function isBridgeActive(
  tier: RouteTier,
  entries: readonly RouteEntry[],
  now: Date,
): boolean {
  if (tier.interactiveMode === 'bridge' && isWhollyBatchReserved(entries)) return true;
  return tier.bridgeDrainUntil !== null && tier.bridgeDrainUntil.getTime() > now.getTime();
}
