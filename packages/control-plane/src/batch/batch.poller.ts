import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import {
  BatchCancelRefusedError,
  BatchUpstreamNotFoundError,
  CallCancelledError,
  ProviderError,
  type BatchAdapter,
  type BatchListEntry,
  type BatchStatusView,
  type ProviderErrorKind,
} from '@polyrouter/data-plane';
import {
  isBatchJobTerminal,
  turnOf,
  type BatchJobErrorKind,
  type BatchJobOrigin,
  type BatchJobStatus,
  type BatchJobTerminalStatus,
} from '@polyrouter/shared';
import {
  PERSISTENCE_MAINTENANCE,
  PERSISTENCE_PORT,
  REDIS_CLIENT,
  nextBatchReservedEntry,
  userPrincipal,
  type BatchJobRow,
  type PersistenceMaintenance,
  type PersistencePort,
  type Principal,
  type ProviderRow,
  type RequestLogInsertInput,
} from '@polyrouter/shared/server';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { BatchAdmission } from '../admission/batch-admission.service';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../bridge/bridge.config';
import { BridgeSweeps } from '../bridge/bridge-sweeps';
import { closesAtTransition } from '../bridge/close-rule';
import { deadlineReached, isDeadlineCut, turnDeadlineOf } from '../bridge/deadline-rule';
import {
  attemptTurnOutcome,
  concludeTurn,
  turnEndEffects,
  type TurnEndEffects,
} from '../bridge/turn-end';
import { decideTurnStep, isWalkTrigger, type AttemptOutcome } from '../bridge/walk-rule';
import { DashboardEvents } from '../events/dashboard-events';
import { jobFailureReason, withDeadline } from '../notifications/notify.queue';
import { ProxyMetrics, type BatchCleanupOutcome } from '../observability/proxy-metrics';
import { NotificationProducers } from '../producers/notification-producers';
import { loadRoutingSnapshot } from '../proxy/routing-snapshot';
import { BudgetService } from '../budgets/budget-service';
import { BatchService } from './batch.service';
import { BATCH_KIND_OF } from './batch-error-kind';
import { BatchSettlement } from './batch-settlement';
import { BATCH_CONFIG, SUBMITTING_GRACE_MS, type BatchConfig } from './batch.config';
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from './bridge-wake.bus';
import { bridgedOutcomeOf } from './bridged-outcome';
import { billedEstimateMicros, turnParentFields, type TurnParentSource } from './bridged-turn';
import { bridgedErrorKind, clampBridgedCounts } from './bridged-writes';
import {
  CANCEL_REFUSED_PAUSE_MS,
  JobLeases,
  cancelRefusedKey,
  deadlineCountedKey,
  type JobLease,
} from './job-lease';
import { insideVisibilityGrace } from './visibility-grace';
import { BATCH_UPSTREAM_RUNTIME, type BatchUpstreamRuntime } from './upstream.config';

const QUEUE_NAME = 'batch-poll';
const SCHEDULER_ID = 'batch-poll';
const JOB_NAME = 'batch_poll';
/** The bridged poll lane (add-batch-bridge, design D12): its own queue, so the serial worker of
 * `batch-poll` (one long `/v1/batches` settlement) can never delay a bridged turn. Exported so a
 * test can address the scheduler. */
export const BRIDGE_QUEUE_NAME = 'batch-bridge-poll';
export const BRIDGE_SCHEDULER_ID = 'batch-bridge-poll';
const BRIDGE_JOB_NAME = 'batch_bridge_poll';
/** The main sweep leaves a bridged row to its lane unless it was last polled more than this many
 * bridge intervals ago (design D12): a lane that stopped still never strands a job or its
 * reservation. */
const BRIDGE_BACKSTOP_INTERVALS = 3;
const RECONCILE_TIMEOUT_MS = 3_000;
const RECONCILE_RETRY_MS = 30_000;
/** How long an attempt's counted deadline cancel is remembered: far past the longest a turn or a
 * provider's batch can run, so a re-issue is never counted again. */
const DEADLINE_COUNTED_TTL_MS = 30 * 86_400_000;
/** Jobs advanced per sweep. Bounds one occurrence's upstream calls; the next
 * sweep continues from the oldest-updated rows (the accessor's order). */
const SWEEP_LIMIT = 200;
/** The most non-terminal rows the admission heal will reconcile against (add-batch-admission-limits
 * D5). The heal removes a hold no row backs, so a TRUNCATED read would drain the holds of every row
 * left out: it reads one row more than this and, past it, skips the heal and says so. The live set
 * is a few hundred rows at most; this is a ceiling that keeps the read bounded, not a working size. */
const ADMISSION_HEAL_MAX_ROWS = 20_000;
/** How long a job may stay unresolved before the operator is told, and — for
 * `submission_unknown` — before it is finally failed as `submit_unresolved`. */
const STALL_NOTIFY_MS = 900_000;
const SUBMISSION_UNKNOWN_WINDOW_MS = 6 * 3_600_000;
/** How far a listed batch's creation time may sit outside `[submitted_at, submitted_at + create
 * timeout]` and still be the bridged job's own (add-batch-bridge D10): clock skew between
 * polyrouter and the upstream, and the time the request took to land. */
const MATCH_SKEW_MS = 60_000;
/** Every state a job can be terminated FROM when it has nothing to settle. */
const NON_TERMINAL: readonly BatchJobStatus[] = [
  'submitting',
  'submission_unknown',
  'validating',
  'in_progress',
  'finalizing',
  'cancelling',
];

/**
 * The status a bridged row takes when it adopts a listed upstream batch. It is NEVER terminal,
 * even when the batch has already ended: a terminal status is written only by settlement (so its
 * items are recorded and its reservation released), and the sweep reads only non-terminal rows,
 * so a job adopted as `completed` would never be settled. An ended batch is adopted as
 * `in_progress`, and the next poll reads its real end and settles it (add-batch-bridge D10).
 */
function adoptedStatus(entry: BatchListEntry): BatchJobStatus {
  return entry.status === null || isBatchJobTerminal(entry.status) ? 'in_progress' : entry.status;
}

/**
 * Whether an id-echoing upstream's listing reaches back past `submittedAt` (design D15): it holds
 * an entry created before the job was submitted, so every batch created since is in it, and a
 * job the upstream had would be listed under its echoed id. Only then is the job's absence
 * PROVEN. The listing is the newest page of batches, so one that does not reach that far proves
 * nothing, and an entry with no creation time is never evidence. The same clock-skew margin the
 * match adoption allows is taken off `submittedAt`, so skew can only make the proof harder.
 */
function listingReachesBack(entries: readonly BatchListEntry[], submittedAt: Date): boolean {
  const cutoff = submittedAt.getTime() - MATCH_SKEW_MS;
  return entries.some((e) => e.createdAt !== null && e.createdAt.getTime() < cutoff);
}

/**
 * The bridged lane's order within one occurrence (add-batch-bridge, design D12): never-polled rows
 * first, then the longest-unpolled, and among rows polled at the same instant (every row of a
 * fresh lane has none) the one submitted FIRST. The accessor's own tiebreak is the row id, which
 * is arbitrary; two rows that could both adopt the same unclaimed upstream batch (design D10)
 * must not meet it in an order that changes from one occurrence to the next.
 */
function oldestPolledFirst(rows: readonly BatchJobRow[]): BatchJobRow[] {
  const polledAt = (r: BatchJobRow): number =>
    r.lastPolledAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  return [...rows].sort(
    (a, b) =>
      Math.sign(polledAt(a) - polledAt(b)) ||
      a.submittedAt.getTime() - b.submittedAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** What a terminal attempt does to its turn: left hop-due, with the turn's start its deadline
 * is counted from, or the turn ends with it. */
type TurnDecision =
  | {
      readonly step: Extract<ReturnType<typeof decideTurnStep>, 'hop_due'>;
      readonly turnStart: Date;
    }
  | { readonly step: Extract<ReturnType<typeof decideTurnStep>, 'end'> };

const TURN_ENDS: TurnDecision = { step: 'end' };

/**
 * The status a settled job ends in. A job asked to be cancelled ends `cancelled` whatever the
 * upstream calls it, so what it completed is recorded under the cancel, with one exception: a
 * bridged attempt cut at its deadline (no owner's cancel) that the upstream ended `failed` or
 * `expired` of its own accord keeps that reading (add-bridge-fallback D8).
 */
function settledStatus(job: BatchJobRow, upstream: BatchJobTerminalStatus): BatchJobTerminalStatus {
  if (upstream === 'cancelled') return 'cancelled';
  if (job.status !== 'cancelling') return upstream;
  const deadlineCancel =
    job.origin === 'bridge' && !job.cancelRequested && deadlineReached(job, new Date());
  return deadlineCancel && upstream !== 'completed' ? upstream : 'cancelled';
}

/** What a terminal bridged attempt settled, as its kind and its walk are judged from. */
interface AttemptEnd {
  readonly status: 'completed' | 'failed' | 'expired' | 'cancelled';
  readonly completed: number;
  readonly failed: number;
  /** The provider kind of its failed item, null when none settled. */
  readonly itemKind: ProviderErrorKind | null;
  /** It ends by the bridge's own deadline cancel (`isDeadlineCut`). */
  readonly cut: boolean;
}

/**
 * The kind a bridged attempt's row records (add-bridge-fallback D3, D8): the one the caller found
 * (`provider_missing`, `submit_lost`...); else a failed item's own batch kind, for a job that
 * completed (or was cut) with no result, which the retry rule, the close rule and the walk's later
 * readers use; else `bridge_deadline` for a cut that settled nothing. A `/v1/batches` job records
 * only what its caller found.
 */
function bridgedAttemptKind(
  found: BatchJobErrorKind | null,
  end: AttemptEnd,
): BatchJobErrorKind | null {
  const known = bridgedErrorKind(found);
  if (known !== null) return known;
  const failedItem = end.completed === 0 && end.failed > 0;
  if (failedItem && end.itemKind !== null && (end.status === 'completed' || end.cut)) {
    return BATCH_KIND_OF[end.itemKind];
  }
  return end.cut && end.completed + end.failed === 0 ? 'bridge_deadline' : null;
}

/** A terminal attempt as the walk judges it: the item's own kind before the row's. */
function attemptOutcomeOf(
  job: BatchJobRow,
  end: AttemptEnd,
  recorded: BatchJobErrorKind | null,
): AttemptOutcome {
  return {
    status: end.status,
    completed: end.completed,
    failed: end.failed,
    kind: end.itemKind ?? recorded,
    createRejected: false,
    deadlineCut: end.cut,
    ownerCancel: job.cancelRequested && job.bridgeClosedAt === null,
    claimOpen: job.bridgeClosedAt === null,
  };
}

/** Whether a job ending `status` now ends by the bridge's own deadline cancel. */
const endsCut = (job: BatchJobRow, status: AttemptEnd['status'], at: Date): boolean =>
  job.origin === 'bridge' &&
  isDeadlineCut({
    status,
    cancelRequested: job.cancelRequested,
    bridgeDeadlineAt: job.bridgeDeadlineAt,
    terminalAt: at,
  });

/** The class a terminal job's input cleanup is logged under when its own bound ended it. */
class InputCleanupTimeoutError extends Error {
  constructor() {
    super('input file cleanup exceeded its bound');
    this.name = 'InputCleanupTimeoutError';
  }
}

/** The class the admission heal is logged under when the live set outgrew what it reads whole: a
 * heal given part of the rows would remove the holds of the rest, so it does not run. */
class AdmissionRowsTruncatedError extends Error {
  constructor() {
    super('the non-terminal job set exceeds what the admission heal reads in one pass');
    this.name = 'AdmissionRowsTruncatedError';
  }
}

/**
 * Races a call against a bound, so the bound stands even for a seam that ignores its signal. The
 * loser's later settlement is observed, so an abandoned call that fails afterwards is never an
 * unhandled rejection, and the timer never outlives the call. Un-refed, as `withDeadline`'s is:
 * a cleanup must not be what keeps a process alive.
 */
function withinBound<T>(call: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new InputCleanupTimeoutError()), ms);
    timer.unref();
    call.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** The class of an error, and nothing else: a message may quote a body, a file id or a counter key
 * (which names an owner and a provider). */
function errorClass(err: unknown): string {
  return err instanceof Error ? err.constructor.name : typeof err;
}

/** The class of a failed cleanup, and nothing else: a message may quote a body or a file id. The
 * one abort source on the call is its own bound, so a cancelled call is the bound's. */
function cleanupFailureClass(err: unknown): string {
  if (err instanceof CallCancelledError || err instanceof InputCleanupTimeoutError) {
    return InputCleanupTimeoutError.name;
  }
  return errorClass(err);
}

/** What one job's advance produced, for the sweep's accounting. */
interface Advance {
  readonly settled: boolean;
  readonly terminal: BatchJobStatus | null;
}

/**
 * The batch poller (add-batch-inference task 4.1): a Redis-backed scheduler that
 * drives every non-terminal job to a terminal state, resuming from the DATABASE
 * after a restart and draining on shutdown (invariant 12).
 *
 * It sweeps through the instance-level maintenance accessor because it has no
 * principal of its own; every write it performs goes through the OWNER-SCOPED
 * accessors under the principal derived from each row (tenant-isolation, D19).
 *
 * Two rules keep a budget honest (D21): a status polyrouter cannot map is NOT
 * terminal — the job keeps its reservation and keeps polling — and a job past its
 * local completion window is `expired` only when the UPSTREAM says so. Releasing
 * on a guess is how a budget stays wrong.
 *
 * Its upstream calls never touch the synchronous circuit breaker (task 4.2): a
 * status probe failing says nothing about the provider's ability to serve a
 * request, and counting it would open a breaker for traffic that is fine.
 */
@Injectable()
export class BatchPoller implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('BatchPoller');
  private readonly producerConn: Redis;
  private readonly workerConn: Redis | undefined;
  private readonly queue: Queue;
  private readonly worker: Worker | undefined;
  /** The bridged lane's queue and worker (design D12). */
  private readonly bridgeQueue: Queue;
  private readonly bridgeWorkerConn: Redis;
  private readonly bridgeWorker: Worker;
  private readonly leases: JobLeases;
  private readonly sweeps: BridgeSweeps;
  /** What the one winner of a turn's end does (add-bridge-fallback D4, D10): the same effects for
   * a turn that ends at an attempt's terminal transition and for the lane's abandoned hop. */
  private readonly turnEnd: TurnEndEffects;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private reconciling = false;
  private reconciled = false;
  private shuttingDown = false;
  /** Jobs this instance is mid-advance on: one sweep never doubles up on a job,
   * and a settlement in flight is not restarted by the next occurrence. */
  private readonly inFlight = new Set<string>();
  /** The sweep in progress, awaited by the shutdown drain. */
  private sweeping: Promise<void> | null = null;
  /** The bridged lane's occurrence in progress, awaited by the shutdown drain likewise. */
  private bridgeSweeping: Promise<void> | null = null;

  constructor(
    @Inject(REDIS_CLIENT) redis: Redis,
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
    @Inject(PERSISTENCE_MAINTENANCE) private readonly maintenance: PersistenceMaintenance,
    @Inject(BATCH_CONFIG) private readonly cfg: BatchConfig,
    private readonly batches: BatchService,
    private readonly settlement: BatchSettlement,
    private readonly budgets: BudgetService,
    private readonly producers: NotificationProducers,
    private readonly metrics: ProxyMetrics,
    private readonly events: DashboardEvents,
    @Inject(BRIDGE_RUNTIME) private readonly bridgeRt: BridgeRuntime,
    @Inject(BRIDGE_WAKE_BUS) private readonly wake: BridgeWakeBus,
    // What polyrouter asks OpenAI to keep of a job (add-batch-admission-limits D11, D14). Optional:
    // a poller assembled without it never deletes an input file, exactly as before.
    @Optional()
    @Inject(BATCH_UPSTREAM_RUNTIME)
    private readonly upstream?: BatchUpstreamRuntime,
    // The provider admission gate (add-batch-admission-limits D5, D16). Optional and trailing: a
    // poller assembled without it releases nothing and heals nothing, exactly as before.
    @Optional() private readonly admission?: BatchAdmission,
  ) {
    this.producerConn = redis.duplicate({
      maxRetriesPerRequest: 3,
      connectTimeout: 2_000,
      commandTimeout: 2_000,
    });
    this.producerConn.on('error', () => {});
    if (this.producerConn.status === 'wait') void this.producerConn.connect().catch(() => {});
    this.queue = new Queue(QUEUE_NAME, { connection: this.producerConn });
    this.queue.on('error', () => {});
    // The poller runs even when submissions are disabled: in-flight jobs must
    // drain to a terminal state and release their reservations (D23).
    this.workerConn = redis.duplicate({ maxRetriesPerRequest: null });
    this.workerConn.on('error', () => {});
    if (this.workerConn.status === 'wait') void this.workerConn.connect().catch(() => {});
    this.worker = new Worker(QUEUE_NAME, (job) => this.process(job), {
      connection: this.workerConn,
    });
    this.worker.on('error', () => {});
    this.worker.on('failed', (job, err) =>
      this.logger.warn(`batch poll ${job?.id ?? '?'} failed: ${jobFailureReason(err)}`),
    );

    // The bridged lane (design D12): its own queue, worker and connection, started whether or not
    // new submissions are enabled, because a bridged job already paid for must still settle.
    this.bridgeQueue = new Queue(BRIDGE_QUEUE_NAME, { connection: this.producerConn });
    this.bridgeQueue.on('error', () => {});
    this.bridgeWorkerConn = redis.duplicate({ maxRetriesPerRequest: null });
    this.bridgeWorkerConn.on('error', () => {});
    if (this.bridgeWorkerConn.status === 'wait')
      void this.bridgeWorkerConn.connect().catch(() => {});
    this.bridgeWorker = new Worker(BRIDGE_QUEUE_NAME, (job) => this.processBridge(job), {
      connection: this.bridgeWorkerConn,
    });
    this.bridgeWorker.on('error', () => {});
    this.bridgeWorker.on('failed', (job, err) =>
      this.logger.warn(`batch bridge poll ${job?.id ?? '?'} failed: ${jobFailureReason(err)}`),
    );
    // The lease rides the fail-fast connection: a Redis that cannot answer in two seconds means
    // no lease, and the job waits for the next occurrence.
    this.leases = new JobLeases(this.producerConn);
    this.turnEnd = turnEndEffects({
      db: this.db,
      producers: this.producers,
      metrics: this.metrics,
    });
    // The bridge's maintenance sweeps, built from what this poller already holds: they read the
    // instance-level maintenance accessors, which only a controller-free module may import.
    this.sweeps = new BridgeSweeps({
      db: this.db,
      maintenance: this.maintenance,
      batch: this.batches,
      rt: this.bridgeRt,
      metrics: this.metrics,
      leases: this.leases,
      turnEnd: this.turnEnd,
    });
  }

  onApplicationBootstrap(): void {
    void this.reconcile();
  }

  private async reconcile(): Promise<void> {
    if (this.reconciled || this.reconciling || this.shuttingDown) return;
    this.reconciling = true;
    try {
      await withDeadline(this.applySchedule(), RECONCILE_TIMEOUT_MS, 'reconcile_timeout');
      this.reconciled = true;
    } catch (err) {
      this.logger.warn(
        `batch poll scheduler reconcile deferred: ${String((err as Error).message)}`,
      );
      if (!this.shuttingDown) {
        this.reconcileTimer = setTimeout(() => {
          this.reconcileTimer = undefined;
          void this.reconcile();
        }, RECONCILE_RETRY_MS);
        this.reconcileTimer.unref();
      }
    } finally {
      this.reconciling = false;
    }
  }

  private async applySchedule(): Promise<void> {
    const opts = { removeOnComplete: { age: 3_600 }, removeOnFail: { age: 86_400 } };
    // Both schedulers, together: upserting is idempotent, so a retry after one of them failed
    // simply applies both again.
    await Promise.all([
      this.queue.upsertJobScheduler(
        SCHEDULER_ID,
        { every: this.cfg.pollIntervalMs },
        { name: JOB_NAME, opts },
      ),
      this.bridgeQueue.upsertJobScheduler(
        BRIDGE_SCHEDULER_ID,
        { every: this.bridgeRt.pollIntervalMs },
        { name: BRIDGE_JOB_NAME, opts },
      ),
    ]);
  }

  private async process(job: Job): Promise<void> {
    if (job.name !== JOB_NAME) return;
    await this.sweep();
  }

  private async processBridge(job: Job): Promise<void> {
    if (job.name !== BRIDGE_JOB_NAME) return;
    await this.sweepBridged();
  }

  /**
   * One occurrence: advance every non-terminal job it can, oldest-updated first.
   * A single job's failure is contained — the sweep continues — because one bad
   * provider must not stall every other tenant's jobs.
   */
  async sweep(): Promise<void> {
    if (this.shuttingDown) return;
    const run = this.runSweep();
    this.sweeping = run;
    try {
      await run;
    } finally {
      if (this.sweeping === run) this.sweeping = null;
    }
  }

  private async runSweep(): Promise<void> {
    let rows: BatchJobRow[];
    try {
      // A bridged row is the bridged lane's (design D12): this sweep takes it only when the lane
      // has not polled it for three of ITS intervals, so a lane that stopped never strands a
      // bridged job or its reservation.
      rows = await this.maintenance.batchJobs.listNonTerminal(SWEEP_LIMIT, {
        bridgedPolledBefore: new Date(
          Date.now() - BRIDGE_BACKSTOP_INTERVALS * this.bridgeRt.pollIntervalMs,
        ),
      });
    } catch (err) {
      this.logger.warn(`batch sweep could not read jobs: ${jobFailureReason(err)}`);
      return;
    }
    const now = Date.now();
    const lag = rows.map((r) => (now - (r.lastPolledAt ?? r.submittedAt).getTime()) / 1000);
    // `batch_active` counts only `/v1/batches` jobs: a bridged job the backstop picked up is
    // `polyrouter_bridge_open_jobs`' (design D19), so no job is ever counted twice.
    this.metrics.observeBatchSweep(rows.filter((r) => r.origin !== 'bridge').length, lag);
    await this.advanceAll(rows);
  }

  /**
   * One occurrence of the BRIDGED lane (design D12): advance every non-terminal bridged job,
   * longest-unpolled first, then run the bridge's claim maintenance. It runs on its own queue
   * and worker, so a long `/v1/batches` settlement on the main sweep can never delay a bridged
   * turn; both lanes share `advance()`, the in-process `inFlight` set and the per-job lease.
   */
  async sweepBridged(): Promise<void> {
    if (this.shuttingDown) return;
    const run = this.runBridgeSweep();
    this.bridgeSweeping = run;
    try {
      await run;
    } finally {
      if (this.bridgeSweeping === run) this.bridgeSweeping = null;
    }
  }

  private async runBridgeSweep(): Promise<void> {
    try {
      const rows = await this.maintenance.batchJobs.bridgeLaneRows(SWEEP_LIMIT);
      this.metrics.setBridgeOpenJobs(rows.length);
      await this.advanceAll(oldestPolledFirst(rows));
    } catch (err) {
      this.logger.warn(`batch bridge sweep could not read jobs: ${jobFailureReason(err)}`);
    }
    if (this.shuttingDown) return;
    // The maintenance runs even when the lane read failed: each sweep is independent, and each
    // is contained, because one failing must not skip the others.
    await this.runBridgeMaintenance();
  }

  /**
   * The bridge's claim maintenance, once per lane occurrence (design D6, D10, D12): release the
   * claim of an ambiguous create past its window, close every terminal claim past its fixed
   * window, close every turn left hop-due past its deadline (add-bridge-fallback D4), and NULL the
   * digest of a claim closed for a resubmission window. Each is idempotent and acts on what the
   * database says now.
   *
   * A fifth step reconciles the provider admission gauges with the job rows
   * (add-batch-admission-limits D5): the heal is the guarantee that a leaked hold lasts at most one
   * interval, and it runs here because this lane runs whether or not a bridged job exists, on every
   * occurrence, on one instance at a time. It is the LAST step, so nothing it does can delay the
   * four claim sweeps, and an exception in it is contained like any other step's.
   */
  private async runBridgeMaintenance(): Promise<void> {
    const now = new Date();
    const steps: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
      ['release', () => this.sweeps.releaseUnadopted(now)],
      ['close', () => this.sweeps.closeExpiredClaims(now)],
      ['abandon', () => this.sweeps.closeAbandonedHops(now)],
      ['erase', () => this.sweeps.eraseDigests(now)],
      ['admission', () => this.healAdmission()],
    ];
    for (const [name, run] of steps) {
      try {
        await run();
      } catch (err) {
        // Ids and the failure class only: none of these reads a digest into an error, and the
        // sanitized text is all that is ever logged. The admission step logs the class ALONE: its
        // work touches counter keys, and a key is an owner's and a provider's id.
        this.logger.warn(
          `batch bridge ${name} sweep failed: ${
            name === 'admission' ? errorClass(err) : jobFailureReason(err)
          }`,
        );
      }
    }
  }

  /**
   * The admission heal, handed what it reads and nothing more (add-batch-admission-limits D5): the
   * non-terminal rows as ids and integers through the instance-level accessor, and an OWNER-SCOPED
   * provider lookup (invariant 5: the row's own owner derives the principal, no by-id read crosses
   * tenants). `healIfDue` reads no row while the gate is off or the heal is not yet due, and it
   * contains its own faults; this method adds the bound on the read. The heal REMOVES a hold no row
   * backs, so a read cut short by its limit must never reach it: one row more than the bound is
   * asked for, and a longer answer ends the attempt as truncated (the next interval asks again).
   */
  private async healAdmission(): Promise<void> {
    if (this.admission === undefined) return;
    await this.admission.healIfDue({
      readRows: async () => {
        const rows = await this.maintenance.batchJobs.admissionHolds(ADMISSION_HEAL_MAX_ROWS + 1);
        if (rows.length > ADMISSION_HEAL_MAX_ROWS) throw new AdmissionRowsTruncatedError();
        return rows;
      },
      providerOf: async (ownerUserId, providerId) => {
        const provider = await this.db.providers.findById(userPrincipal(ownerUserId), providerId);
        return provider === null ? null : { name: provider.name, baseUrl: provider.baseUrl };
      },
    });
  }

  /** Advance each row in turn; one job's failure is contained and never stalls the others. */
  private async advanceAll(rows: readonly BatchJobRow[]): Promise<void> {
    for (const row of rows) {
      if (this.shuttingDown) return;
      if (this.inFlight.has(row.id)) continue;
      this.inFlight.add(row.id);
      let lease: JobLease | null = null;
      try {
        let current = row;
        if (row.origin === 'bridge') {
          // At most one advance of a bridged job runs at a time, across instances and
          // overlapping occurrences (design D12). The per-process `inFlight` set above is the
          // in-process guard; this is the cross-process one.
          lease = await this.leases.acquire(row.id);
          if (lease === null) continue;
          // The row was read before the lease was taken: the holder before us may have just
          // finished it, so act on what is stored now, never on a stale snapshot.
          const fresh = await this.db.batchJobs.findById(userPrincipal(row.ownerUserId), row.id);
          if (fresh === null || isBatchJobTerminal(fresh.status as BatchJobStatus)) continue;
          current = fresh;
        }
        await this.advance(current);
      } catch (err) {
        // Contained per job: an unreachable provider, a deleted credential, a
        // malformed upstream object. The job stays non-terminal and is retried
        // on the next sweep; nothing is released on a failure.
        this.logger.warn(`batch ${row.id} advance failed: ${jobFailureReason(err)}`);
      } finally {
        this.inFlight.delete(row.id);
        if (lease !== null) await lease.release();
      }
    }
  }

  /** Advance ONE job under the principal derived from its own row. */
  private async advance(row: BatchJobRow): Promise<Advance> {
    const principal = userPrincipal(row.ownerUserId);
    const status = row.status as BatchJobStatus;
    const provider = await this.db.providers.findById(principal, row.providerId);
    if (provider === null) {
      // The provider was deleted while the job was in flight: nothing can advance
      // it, so it is definitively failed and its reservation released.
      return this.finish(principal, row, 'failed', 'provider_missing');
    }
    await this.db.batchJobs.update(principal, row.id, { lastPolledAt: new Date() });
    if (row.origin === 'bridge') await this.keepDrainHintAhead(principal, row);

    if (status === 'submitting') {
      // Before the grace elapses the submit call may simply still be running.
      if (Date.now() - row.submittedAt.getTime() < SUBMITTING_GRACE_MS) {
        return { settled: false, terminal: null };
      }
      const moved = await this.db.batchJobs.update(
        principal,
        row.id,
        { status: 'submission_unknown', errorKind: null, stalledSince: new Date() },
        { whenStatusIn: ['submitting'] },
      );
      if (moved !== null) this.publish(principal, moved);
      return { settled: false, terminal: null };
    }

    const batch = await this.batches.batchFor(principal, provider);
    if (status === 'submission_unknown' || row.upstreamBatchId === null) {
      return this.reconcileSubmission(principal, row, provider, batch);
    }
    // A cancel recorded before an upstream id existed is honoured now that one does, EXCEPT for a
    // bridged id adopted by match whose echo has not verified: it may be a stranger's batch, so
    // no upstream cancel is sent for it by any door (add-batch-bridge D10).
    if (row.cancelRequested && status !== 'cancelling' && !row.bridgeEchoUnverified) {
      // The row is set `cancelling` only once the upstream took the cancel. A refused one (the
      // provider has cancellation off for the account) or one paused after a refusal leaves the
      // row exactly as it was: the job is not cancelling, and ends as the provider ends it
      // (fix-openrouter-batch-visibility-lag D7).
      if ((await this.tryCancel(batch, row.id, row.upstreamBatchId)) === 'sent') {
        const moved = await this.db.batchJobs.update(
          principal,
          row.id,
          { status: 'cancelling' },
          { whenStatusIn: ['validating', 'in_progress', 'finalizing'] },
        );
        if (moved !== null) this.publish(principal, moved);
      }
    }
    // add-bridge-fallback (D8): an attempt past its deadline is cancelled upstream, again on every
    // poll until it is terminal, because a poll that reports it in progress resets its status. It
    // is never recorded as a cancel request (on an open claim that flag IS the owner's), never
    // closes the claim, and is never sent for an id that may be a stranger's (an unverified echo; a
    // row with no id went to reconciliation above). The turn then waits for the upstream's own
    // terminal state, however long that takes. The lane's alone: shutdown cancels nothing.
    if (
      row.origin === 'bridge' &&
      !row.cancelRequested &&
      !row.bridgeEchoUnverified &&
      deadlineReached(row, new Date())
    ) {
      const outcome = await this.tryCancel(batch, row.id, row.upstreamBatchId);
      // Counts the first cancel the lane ISSUED, accepted or not (the series says "requested").
      await this.countDeadlineCancel(row.id, provider.name);
      // A refused cancel leaves the attempt to the provider: the row is not set `cancelling`, no
      // `bridge_deadline` is recorded and no hop is taken, so the turn waits for the provider's own
      // end and a result it completes is still delivered (fix-openrouter-batch-visibility-lag D7).
      if (outcome === 'sent') {
        const moved = await this.db.batchJobs.update(
          principal,
          row.id,
          { status: 'cancelling' },
          { whenStatusIn: ['validating', 'in_progress', 'finalizing'] },
        );
        if (moved !== null) this.publish(principal, moved);
      }
    }

    let view: BatchStatusView;
    try {
      view = await batch.status(row.upstreamBatchId);
    } catch (err) {
      if (err instanceof BatchUpstreamNotFoundError) {
        // A job the upstream has only just accepted can be invisible by id for a short while (the
        // seam declares how long: OpenRouter's is a `404` for about four seconds after the create).
        // Inside that grace the not-found is not evidence of anything: the job stays as it is,
        // reserved and polled again, with no terminal write, hop or outcome row
        // (fix-openrouter-batch-visibility-lag D1).
        if (this.notYetVisible(row, provider, batch)) {
          this.logger.log(`batch ${row.id}: not found inside the visibility grace, read again`);
          return { settled: false, terminal: null };
        }
        // From the grace's end on the upstream's `404` is its own word: past the local window it IS
        // the confirmation the expiry rule waits for; before it, the job was never really created
        // and is provably lost.
        return this.expiredOrLost(principal, row, provider, batch);
      }
      throw err;
    }
    return this.applyStatus(principal, row, provider, batch, view);
  }

  /**
   * Each advance of a non-terminal bridged job keeps its tier's drain hint at least
   * `BRIDGE_CLAIM_TTL_MS` ahead of now (add-batch-bridge, design D5 *horizon*, D7). The hint
   * stands for "an open claim made on this tier may still answer", and the horizon set at the
   * claim's commit covers a job that ends inside its completion window; a job the upstream still
   * reports in progress past that (OpenRouter can queue a batch for about three days) would
   * outlive it, and a retry on a tier since switched to `refuse` would then be refused or answered
   * synchronously: the strand, or the double payment, the hint exists to prevent. The write
   * lands about once a day per tier and otherwise matches no row.
   *
   * Best-effort: a failure here is logged and never blocks the advance, whose settlement and
   * release must not wait on a hint.
   */
  private async keepDrainHintAhead(principal: Principal, row: BatchJobRow): Promise<void> {
    if (row.tierAssigned === null) return;
    const horizonMs =
      row.completionWindowMs +
      this.cfg.windowMarginMs +
      this.bridgeRt.claimTtlMs +
      this.bridgeRt.redeliveryGraceMs;
    try {
      await this.db.bridge.keepDrainHintAhead(
        principal,
        row.tierAssigned,
        this.bridgeRt.claimTtlMs,
        horizonMs,
      );
    } catch (err) {
      this.logger.warn(
        `batch ${row.id}: could not keep the tier's drain hint ahead: ${jobFailureReason(err)}`,
      );
    }
  }

  /** `submission_unknown`: find the job upstream by the id polyrouter attached, or
   * fail it only when it is provably absent / the window has elapsed (D6). */
  private async reconcileSubmission(
    principal: Principal,
    row: BatchJobRow,
    provider: ProviderRow,
    batch: BatchAdapter,
  ): Promise<Advance> {
    const entries = await batch.list();
    const found = entries.find((e) => e.jobId === row.id);
    if (found !== undefined) {
      const adopted = await this.db.batchJobs.update(principal, row.id, {
        status: row.origin === 'bridge' ? adoptedStatus(found) : (found.status ?? 'in_progress'),
        upstreamBatchId: found.upstreamId,
        errorKind: null,
        stalledSince: null,
      });
      if (adopted !== null) {
        this.logger.log(`batch ${row.id}: adopted upstream id after reconciliation`);
        this.publish(principal, adopted);
        // A cancel recorded while the id was unknown applies the moment it is adopted.
        if (adopted.cancelRequested) await this.tryCancel(batch, row.id, found.upstreamId);
      }
      return { settled: false, terminal: null };
    }
    // A bridged row on an adapter whose listing echoes nothing can only be found by match.
    if (
      row.origin === 'bridge' &&
      !batch.limits.echoesJobId &&
      (await this.reconcileBridgedByMatch(principal, row, provider, entries))
    ) {
      // Adopted: the row is non-terminal and the next occurrence polls its status. No match
      // falls through to the unchanged reconciliation window below.
      return { settled: false, terminal: null };
    }
    const stalledFor = Date.now() - (row.stalledSince ?? row.submittedAt).getTime();
    if (stalledFor >= SUBMISSION_UNKNOWN_WINDOW_MS) {
      // The upstream has not shown this job for the whole window. A bridged row's one row
      // records whether that proves the provider did not run it (design D15): only an id-echo
      // listing that reaches back past `submitted_at` without the row's id says so, and a
      // `cancel_requested` row recorded `submit_lost` is judged by the same evidence.
      return this.finish(
        principal,
        row,
        'failed',
        row.cancelRequested ? 'submit_lost' : 'submit_unresolved',
        undefined,
        {
          absenceProven:
            row.origin === 'bridge' &&
            batch.limits.echoesJobId &&
            listingReachesBack(entries, row.submittedAt),
          provider,
          batch,
        },
      );
    }
    this.notifyStall(row, 'submission_unknown', stalledFor);
    return { settled: false, terminal: null };
  }

  /**
   * Reconcile a bridged `submission_unknown` row by MATCH where the upstream's listing echoes no
   * job id (Anthropic, OpenRouter; add-batch-bridge D10). It adopts the SINGLE listed batch that
   * holds exactly one item, was created from 60 s before `submitted_at` to 60 s after
   * `submitted_at` plus the create timeout, and is held by NO row on the instance, of any owner
   * or provider row (the all-owner test returns a boolean and nothing else). Zero or several
   * such candidates adopt nothing and the row keeps waiting.
   *
   * A match is not proof of identity, so the adoption sets `bridge_echo_unverified`: from then
   * on no upstream cancel is sent for the id, no read exposes it, and nothing is settled from it
   * until settlement sees the item's `custom_id` echo equal the derived token. A create still
   * running in this process is never matched: its own answer is the identity.
   *
   * Returns whether it adopted.
   */
  private async reconcileBridgedByMatch(
    principal: Principal,
    row: BatchJobRow,
    provider: ProviderRow,
    entries: readonly BatchListEntry[],
  ): Promise<boolean> {
    if (this.batches.inFlightCreateIds().has(row.id)) return false;
    const from = row.submittedAt.getTime() - MATCH_SKEW_MS;
    const to = row.submittedAt.getTime() + this.batches.createTimeoutMs(provider) + MATCH_SKEW_MS;
    const candidates: BatchListEntry[] = [];
    for (const entry of entries) {
      if (entry.total !== 1 || entry.createdAt === null) continue;
      const at = entry.createdAt.getTime();
      if (at < from || at > to) continue;
      if (await this.maintenance.batchJobs.upstreamIdHeld(entry.upstreamId)) continue;
      candidates.push(entry);
    }
    const [only] = candidates;
    if (candidates.length !== 1 || only === undefined) return false;
    const adopted = await this.db.batchJobs.update(
      principal,
      row.id,
      {
        status: adoptedStatus(only),
        upstreamBatchId: only.upstreamId,
        errorKind: null,
        stalledSince: null,
        bridgeEchoUnverified: true,
      },
      // Only the row the sweep read: a create that persisted its own id meanwhile keeps it.
      { whenStatusIn: ['submitting', 'submission_unknown'] },
    );
    if (adopted === null) return false;
    // Ids only: the id is withheld from every read and may be a stranger's.
    this.logger.log(`batch ${row.id}: adopted a listed upstream batch by match (echo unverified)`);
    this.publish(principal, adopted);
    return true;
  }

  /** Map the upstream's view onto the job, settling when it is definitive. */
  private async applyStatus(
    principal: Principal,
    row: BatchJobRow,
    provider: ProviderRow,
    batch: BatchAdapter,
    view: BatchStatusView,
  ): Promise<Advance> {
    const upstream = view.status;
    if (upstream === null) {
      // Unmapped: NOT terminal. The reservation is held and the job re-polled;
      // after a bound the operator is told (D21).
      const since = row.stalledSince ?? new Date();
      const updated = await this.db.batchJobs.update(principal, row.id, {
        errorKind: 'upstream_status_unknown',
        stalledSince: since,
        ...(view.resultsExpireAt !== null ? { resultsExpireAt: view.resultsExpireAt } : {}),
      });
      if (updated !== null) this.publish(principal, updated);
      this.notifyStall(row, 'upstream_status_unknown', Date.now() - since.getTime());
      return { settled: false, terminal: null };
    }
    // A bridged row carries the request's digest, so a constraint violation on it would print
    // the row in the database's server log: its counts are brought within the CHECK first, so an
    // upstream that reports inconsistent counts can never be a way the system fails (design D5).
    const counts =
      view.counts === null
        ? null
        : row.origin === 'bridge'
          ? clampBridgedCounts(view.counts, row.itemCount)
          : view.counts;
    const patch = {
      status: upstream,
      errorKind: null,
      stalledSince: null,
      ...(counts !== null ? { completedCount: counts.completed, failedCount: counts.failed } : {}),
      ...(view.resultsExpireAt !== null ? { resultsExpireAt: view.resultsExpireAt } : {}),
    };
    if (!isBatchJobTerminal(upstream)) {
      const updated = await this.db.batchJobs.update(principal, row.id, patch, {
        whenStatusIn: [
          'validating',
          'in_progress',
          'finalizing',
          'cancelling',
          'submission_unknown',
        ],
      });
      if (updated !== null) this.publish(principal, updated);
      return { settled: false, terminal: null };
    }
    // Definitive. Hold `finalizing` (reservation kept) while settlement runs, then
    // flip terminal and release — never the other way round (D9).
    const finalizing = await this.db.batchJobs.update(
      principal,
      row.id,
      {
        status:
          row.status === 'cancelling' || upstream === 'cancelled' ? 'cancelling' : 'finalizing',
        errorKind: null,
        stalledSince: null,
        ...(view.resultsExpireAt !== null ? { resultsExpireAt: view.resultsExpireAt } : {}),
      },
      {
        whenStatusIn: [
          'validating',
          'in_progress',
          'finalizing',
          'cancelling',
          'submission_unknown',
        ],
      },
    );
    const job = finalizing ?? row;
    if (finalizing !== null) this.publish(principal, finalizing);
    return this.settleAndFinish(principal, job, provider, batch, upstream);
  }

  /** Stream the results once, record them durably, then flip terminal + release. */
  private async settleAndFinish(
    principal: Principal,
    job: BatchJobRow,
    provider: ProviderRow,
    batch: BatchAdapter,
    terminal: BatchJobTerminalStatus,
  ): Promise<Advance> {
    const status = settledStatus(job, terminal);
    let completed = 0;
    let failed = 0;
    let settledCostMicros = 0;
    // No settlement, no estimate (add-bridge-dashboard D5): it stays null.
    let syncEquivalentMicros: number | null = null;
    // What a bridged job's claim needs to know about how it ended (design D6): the failed item's
    // provider kind, and whether the upstream ended the job `completed` but its results were gone
    // when settlement read them. The two read differently from "no line carried its custom_id".
    let failedItemKind: ProviderErrorKind | null = null;
    let resultsGone = false;
    // add-bridge-fallback: the walk's decision for a failed item is taken once, before its row
    // would be written, and `finish` applies that same decision.
    let decision: TurnDecision | undefined;
    let withheld: RequestLogInsertInput | null = null;
    if (job.upstreamBatchId !== null) {
      try {
        const settledAt = new Date();
        const outcome = await this.settlement.settle(
          job,
          batch.results(job.upstreamBatchId),
          settledAt,
          provider.name,
          {
            // Read only for an attempt after the turn's first: its item row is the parent.
            turnParent: () => turnParentFields(this.db, job, settledAt),
            walkContinues: async (itemKind) => {
              const end: AttemptEnd = {
                status,
                completed: 0,
                failed: 1,
                itemKind,
                cut: endsCut(job, status, new Date()),
              };
              const recorded = bridgedAttemptKind(null, end);
              decision = await this.decideTurn(
                principal,
                job,
                attemptOutcomeOf(job, end, recorded),
              );
              return decision.step === 'hop_due';
            },
          },
        );
        if (outcome.echoMismatch) {
          // The upstream batch is not this bridged job's: nothing was settled from it. The job
          // fails `submit_unresolved` and keeps its unverified mark, so its id stays withheld
          // (add-batch-bridge, design D10). Ids only are logged.
          this.logger.warn(`batch ${job.id}: the upstream batch is not this job's; failing it`);
          return this.finish(principal, job, 'failed', 'submit_unresolved', undefined, {
            provider,
            batch,
          });
        }
        completed = outcome.completed;
        failed = outcome.failed;
        settledCostMicros = outcome.settledCostMicros;
        syncEquivalentMicros = outcome.syncEquivalentMicros;
        failedItemKind = outcome.failedItemKind;
        withheld = outcome.withheld;
      } catch (err) {
        if (!(err instanceof BatchUpstreamNotFoundError)) throw err;
        // Results are gone (retention lapsed while we finalized). Nothing ran that
        // we can price; the job still terminates and releases.
        this.logger.warn(`batch ${job.id}: results unavailable at settlement`);
        resultsGone = true;
      }
    }
    return this.finish(
      principal,
      job,
      status,
      null,
      { completed, failed, settledCostMicros, syncEquivalentMicros },
      {
        itemKind: failedItemKind,
        resultsGone,
        providerName: provider.name,
        ...(decision !== undefined ? { decision } : {}),
        withheld,
        provider,
        batch,
      },
    );
  }

  /**
   * The single place a job becomes terminal and its reservation is released.
   *
   * For a BRIDGED job (add-batch-bridge) it also decides, in the same write, what the transition
   * does to the job's claim and its turn. Either the walk continues (add-bridge-fallback D4) and
   * the row is left hop-due with its claim open, or the turn ends with this attempt and a
   * transient outcome closes the claim at once (`closesAtTransition`), so the next identical
   * request is new work under the resubmission cap, while every other outcome leaves it open to
   * close on its fixed window. Its numbers are brought within the row's CHECKs first
   * (`bridged-writes.ts`). Once the job is terminal and its reservation released, a claim that
   * stays open raises its tier's drain hint past its last possible answer, and the waiters are
   * woken. The poller never submits a hop: it holds no body.
   *
   * A turn that ends here writes its rows once, before its waiters are woken, is announced if it
   * ended without a result, and is counted (add-bridge-fallback D10, D12, D15). While the walk
   * continues nothing is recorded.
   */
  private async finish(
    principal: Principal,
    job: BatchJobRow,
    status: 'completed' | 'failed' | 'expired' | 'cancelled',
    errorKind: BatchJobErrorKind | null,
    counts: {
      completed: number;
      failed: number;
      settledCostMicros: number;
      syncEquivalentMicros: number | null;
    } = {
      completed: 0,
      failed: 0,
      settledCostMicros: 0,
      // A job nothing was settled for (a confirmed expiry, a lost submission, a cancel before
      // any result, a stranger's batch) has no estimate.
      syncEquivalentMicros: null,
    },
    facts: {
      itemKind?: ProviderErrorKind | null;
      resultsGone?: boolean;
      /** The provider provably did not run this bridged job (design D15). */
      absenceProven?: boolean;
      /** The serving provider's display name: the bridge's turnaround series is labelled by it. */
      providerName?: string;
      /** The walk's decision when settlement already had to take it. */
      decision?: TurnDecision;
      /** The item row settlement withheld because the walk continues. */
      withheld?: RequestLogInsertInput | null;
      /** The job's provider row and its seam, for the input-file cleanup that ends the call. A
       * caller that has none (a job whose provider is gone) passes neither. */
      provider?: ProviderRow;
      batch?: BatchAdapter;
    } = {},
  ): Promise<Advance> {
    const bridged = job.origin === 'bridge';
    const items = bridged
      ? clampBridgedCounts({ completed: counts.completed, failed: counts.failed }, job.itemCount)
      : { completed: counts.completed, failed: counts.failed };
    const terminalAt = new Date();
    const end: AttemptEnd = {
      status,
      completed: items.completed,
      failed: items.failed,
      itemKind: facts.itemKind ?? null,
      cut: endsCut(job, status, terminalAt),
    };
    const kind = bridged ? bridgedAttemptKind(errorKind, end) : errorKind;
    const decision = bridged
      ? (facts.decision ??
        (await this.decideTurn(principal, job, attemptOutcomeOf(job, end, kind))))
      : TURN_ENDS;
    const noItem = items.completed + items.failed === 0;
    const absenceProven = facts.absenceProven === true;
    // An attempt the walk leaves writes no row now, and nothing else records whether the provider
    // may have run it: its job row says so, as the estimate it is billed or zero (D10).
    const settledCostMicros =
      bridged && noItem && decision.step === 'hop_due'
        ? billedEstimateMicros(
            job,
            bridgedOutcomeOf({ status, errorKind: kind, absenceProven }).billed,
          )
        : counts.settledCostMicros;
    const settlement = {
      status,
      completedCount: items.completed,
      failedCount: items.failed,
      settledCostMicros,
      syncEquivalentMicros: counts.syncEquivalentMicros,
      terminalAt,
      ...(kind !== null ? { errorKind: kind } : {}),
      // The upstream's retention deadline survives the terminal write for a bridged job: its
      // claim's last answer and its tier's drain hint are both capped at it (design D6, D5).
      ...(bridged && job.resultsExpireAt !== null ? { resultsExpireAt: job.resultsExpireAt } : {}),
      // A walk that continues leaves the head hop-due and closes nothing: the hop does.
      ...(decision.step === 'hop_due' ? { hopDue: true } : {}),
      ...(bridged &&
      decision.step === 'end' &&
      closesAtTransition({
        status,
        completed: items.completed,
        failed: items.failed,
        itemKind: end.itemKind,
        resultsGone: facts.resultsGone ?? false,
        // An open claim carrying the owner's recorded cancel is never closed at once; the store
        // re-tests it in the same write, so a cancel that landed after this row was read counts.
        ownerCancel: job.cancelRequested && job.bridgeClosedAt === null,
        hopDue: false,
        deadlineCut: end.cut,
      })
        ? { closeClaim: true }
        : {}),
    };
    // A job that ran items flips terminal only from the state its settlement held
    // it in; one with nothing to settle (a confirmed expiry, a lost submission, a
    // deleted provider) may finish from any non-terminal state.
    const done = await this.db.batchJobs.settle(
      principal,
      job.id,
      settlement,
      noItem ? { whenStatusIn: NON_TERMINAL } : {},
    );
    if (done === null) return { settled: false, terminal: null };
    if (job.reservedCeilingMicros !== null) {
      await this.budgets.releaseForBatch(
        principal,
        job.agentId,
        job.submittedAt,
        job.reservedCeilingMicros,
      );
    }
    // The job's gauge holds go with its terminal status (add-batch-admission-limits D5): for EVERY
    // terminal kind, `provider_missing` included, which has no adapter, because the release needs
    // only the row's own owner, provider and model ids. After the settle won (a lost race released
    // nothing here, so it never takes another instance's hold) and after the budget reservation,
    // and never able to block the transition, the waiters' wake or the cleanup.
    await this.releaseAdmission(job);
    this.metrics.recordBatch(job.providerId, status);
    this.publish(principal, done);
    if (bridged) {
      // Observed once per job: the settle above is a check-and-set, so only the finish that made
      // the job terminal reaches here (design D19).
      if (status === 'completed' && facts.providerName !== undefined) {
        this.metrics.observeBridgeTurnaround(
          facts.providerName,
          ((done.terminalAt ?? new Date()).getTime() - job.submittedAt.getTime()) / 1000,
        );
      }
      // The ROW says whether the walk goes on: the store refuses the stamp over an owner's cancel
      // or a released claim recorded since the job was read. While it does, nothing is recorded
      // (D10); a turn that ends here writes its rows, once, before the waiters are woken.
      if (done.bridgeHopDueAt === null) {
        // A cancel the owner recorded while this attempt ran, on a claim still open: a cut the
        // owner then cancelled is the owner's cancel too.
        const ownerCancel = done.cancelRequested && done.bridgeClosedAt === null;
        const withheld = facts.withheld ?? null;
        const parent: TurnParentSource =
          withheld !== null
            ? {
                source: 'withheld',
                write: () =>
                  this.settlement.insertItemRows(
                    principal,
                    [withheld],
                    facts.providerName ?? 'unknown',
                  ),
              }
            : noItem
              ? {
                  // A job with no settled item still owes its caller's request one row (BR-4
                  // D15): settlement wrote none, so the outcome helper writes it, after the
                  // terminal transition (a job that finishes with items leaves its item row,
                  // which shares the id).
                  source: 'outcome',
                  outcome: bridgedOutcomeOf({
                    status,
                    errorKind: done.cancelRequested && kind === 'bridge_deadline' ? null : kind,
                    absenceProven,
                  }),
                }
              : { source: 'settlement' };
        const reason = await attemptTurnOutcome(
          this.db,
          done,
          { ...attemptOutcomeOf(job, end, kind), ownerCancel },
          {
            minRemainingMs: this.bridgeRt.hopMinRemainingMs,
            turnDeadline: async () =>
              turnDeadlineOf(await this.turnStartOf(principal, done), this.bridgeRt.turnTotalMs),
          },
        );
        await concludeTurn(this.turnEnd, { principal, final: done, reason, parent });
      }
      await this.afterBridgedFinish(
        principal,
        done,
        decision.step === 'hop_due' ? decision.turnStart : null,
      );
    }
    // LAST, once the terminal row is committed, the reservation released, the event published and
    // a bridged job's waiters woken, so no delivery ever waits on a network call to the provider
    // (add-batch-admission-limits D11, layer 3).
    await this.cleanupInput(done, facts);
    return { settled: items.completed + items.failed > 0, terminal: status };
  }

  /**
   * Ends a terminal job's admission holds (add-batch-admission-limits D5): the generic release of
   * the job's gauge holds under the keys its own owner, provider and model ids name, the same keys
   * the submission reserved them under. Idempotent and best-effort by the gate's own contract; this
   * guard exists for a gate that still throws (a fake, a bug): the job is already terminal, so a
   * failure is logged by job id and error class only and the heal removes the hold later.
   */
  private async releaseAdmission(job: BatchJobRow): Promise<void> {
    if (this.admission === undefined) return;
    try {
      await this.admission.releaseTerminal({
        ownerUserId: job.ownerUserId,
        providerId: job.providerId,
        modelId: job.modelId,
        jobId: job.id,
      });
    } catch (err) {
      this.logger.warn(`batch ${job.id} admission release failed: ${errorClass(err)}`);
    }
  }

  /**
   * Deletes a finished OpenAI job's INPUT file, once per terminal job, and counts how that ended
   * (add-batch-admission-limits D11, D15). Off the critical path and never able to fail the job:
   * it throws nothing, writes no row, raises no notification and trips no breaker (the poller's
   * seam calls never go through the synchronous breaker). The seam reads the batch object for its
   * input file id and deletes only that, never an output or error file, which a bridged delivery
   * and a `/v1/batches` results request still read.
   *
   * Only a file this row provably owns is touched: a job with no upstream id, or whose id was
   * adopted by match and never verified (a stranger's batch is possible), has none, and neither
   * has one whose provider is gone or whose seam has no delete (every family but OpenAI). Each
   * of those is `skipped`. A failure, and a call that outruns `BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS`,
   * is `failed`, logged by job id and error class alone; the file is left to its own expiry.
   */
  private async cleanupInput(
    done: BatchJobRow,
    facts: { provider?: ProviderRow; batch?: BatchAdapter },
  ): Promise<void> {
    // A shutdown loses nothing: the job is terminal and settled, and the file expires on its own.
    if (this.shuttingDown) return;
    const provider = facts.provider?.name ?? '(removed)';
    const count = (outcome: BatchCleanupOutcome): void => {
      this.metrics.recordBatchUpstreamCleanup(provider, outcome);
    };
    const rt = this.upstream;
    const batch = facts.batch;
    const upstreamId = done.upstreamBatchId;
    if (
      rt === undefined ||
      !rt.deleteInputFile ||
      upstreamId === null ||
      done.bridgeEchoUnverified ||
      facts.provider === undefined ||
      batch?.deleteInput === undefined
    ) {
      count('skipped');
      return;
    }
    let outcome: BatchCleanupOutcome;
    try {
      outcome = await withinBound(
        batch.deleteInput(upstreamId, { signal: AbortSignal.timeout(rt.cleanupTimeoutMs) }),
        rt.cleanupTimeoutMs,
      );
    } catch (err) {
      this.logger.warn(`batch ${done.id} input cleanup failed: ${cleanupFailureClass(err)}`);
      outcome = 'failed';
    }
    count(outcome);
  }

  /**
   * Whether the walk continues from this attempt (add-bridge-fallback D3, D4): from its outcome,
   * from whether a reserved entry exists above its position in the owner's CURRENT stored chain,
   * and from what is left of the turn. Existence only: whether that entry can serve the request is
   * judged by the waiter that holds it, at the hop. A read that fails leaves the job for the next
   * occurrence rather than ending the turn on a guess.
   */
  private async decideTurn(
    principal: Principal,
    job: BatchJobRow,
    outcome: AttemptOutcome,
  ): Promise<TurnDecision> {
    const position = job.bridgeEntryPosition;
    // Only an outcome that walks needs the chain read; a row from before the walk has no position
    // to go above.
    if (!isWalkTrigger(outcome) || position === null) return TURN_ENDS;
    const { snapshot } = await loadRoutingSnapshot(this.db, principal);
    const tier = snapshot.tiers.find((t) => t.key === job.tierAssigned);
    const entries = tier === undefined ? [] : (snapshot.entriesByTierId.get(tier.id) ?? []);
    const turnStart = await this.turnStartOf(principal, job);
    const step = decideTurnStep({
      outcome,
      hasNextEntry: nextBatchReservedEntry(entries, position) !== null,
      remainingMs: turnDeadlineOf(turnStart, this.bridgeRt.turnTotalMs).getTime() - Date.now(),
      minRemainingMs: this.bridgeRt.hopMinRemainingMs,
    });
    return step === 'hop_due' ? { step, turnStart } : { step };
  }

  /** The turn's start, attempt 1's `submitted_at`: the job's own when it is attempt 1, so a
   * single-attempt turn reads nothing more. */
  private async turnStartOf(principal: Principal, job: BatchJobRow): Promise<Date> {
    if ((job.bridgeAttempt ?? 1) <= 1) return job.submittedAt;
    return (await this.db.bridge.turnStart(principal, turnOf(job))) ?? job.submittedAt;
  }

  /**
   * A bridged job just became terminal and its reservation is released (design D5, D7, D12).
   *
   * A claim that stays open raises its tier's drain hint past the claim's last possible answer:
   * an undelivered result answers until `terminal_at + BRIDGE_CLAIM_TTL_MS`, and a delivery just
   * before that has its grace after it; either is capped at the upstream's retention. A hop-due
   * head is a live turn whose claim no fixed window closes, so its tier answers it until at least
   * the turn's deadline (add-bridge-fallback D4), however short the claim TTL is. The hint only
   * ever rises. Without it a retry on a tier since switched to `refuse` would meet
   * `batch_reserved_tier` instead of the turn it paid for. A claim already closed needs none.
   *
   * Then the job's waiters are woken, a latency hint only: each also re-reads its turn every
   * `BRIDGE_WAKE_POLL_MS`, so a lost wake costs one re-read, never a result. Neither step may
   * fail the transition that already committed.
   */
  private async afterBridgedFinish(
    principal: Principal,
    done: BatchJobRow,
    hopTurnStart: Date | null,
  ): Promise<void> {
    if (done.bridgeClosedAt === null && done.tierAssigned !== null && done.terminalAt !== null) {
      const lastAnswer =
        done.terminalAt.getTime() + this.bridgeRt.claimTtlMs + this.bridgeRt.redeliveryGraceMs;
      const answered =
        done.resultsExpireAt !== null
          ? Math.min(lastAnswer, done.resultsExpireAt.getTime())
          : lastAnswer;
      // The stamp is on the row only where the decision was a hop, which carries the start.
      const until =
        done.bridgeHopDueAt === null || hopTurnStart === null
          ? answered
          : Math.max(answered, turnDeadlineOf(hopTurnStart, this.bridgeRt.turnTotalMs).getTime());
      try {
        await this.db.bridge.raiseDrainHint(principal, done.tierAssigned, new Date(until));
      } catch (err) {
        this.logger.warn(
          `batch ${done.id}: could not raise the tier's drain hint: ${jobFailureReason(err)}`,
        );
      }
    }
    this.wake.publish({ jobId: done.id, kind: 'finished' });
  }

  /**
   * Whether a not-found status read of this job is still inside its seam's visibility grace
   * (design D1, D2): `submitted_at` plus the provider's create timeout plus the lag the seam
   * declares. The grace never reaches past the job's own window: a not-found at or after the
   * window's end plus margin is the expiry confirmation, so the grace delays nothing there. A seam
   * that declares no lag (or a fake that omits it) is never inside one.
   */
  private notYetVisible(row: BatchJobRow, provider: ProviderRow, batch: BatchAdapter): boolean {
    const now = Date.now();
    if (now >= row.submittedAt.getTime() + row.completionWindowMs + this.cfg.windowMarginMs) {
      return false;
    }
    return insideVisibilityGrace(
      now,
      row.submittedAt,
      this.batches.createTimeoutMs(provider),
      batch.limits.idVisibilityLagMs,
    );
  }

  /** The upstream cannot find the job, and it is past its visibility grace (`notYetVisible`): past
   * its local window that confirms expiry; before it, the create never really landed. */
  private async expiredOrLost(
    principal: Principal,
    row: BatchJobRow,
    provider: ProviderRow,
    batch: BatchAdapter,
  ): Promise<Advance> {
    const deadline = row.submittedAt.getTime() + row.completionWindowMs + this.cfg.windowMarginMs;
    if (Date.now() >= deadline) {
      return this.finish(principal, row, 'expired', null, undefined, { provider, batch });
    }
    // The upstream answered 404 for the job: it provably never ran it (design D15).
    return this.finish(principal, row, 'failed', 'submit_lost', undefined, {
      absenceProven: true,
      provider,
      batch,
    });
  }

  /**
   * Counts an attempt's deadline cancel once (add-bridge-fallback D15). The cancel is re-issued on
   * every poll while the job runs, and an `in_progress` answer resets the row's status, so the row
   * cannot tell a first cancel from a re-issue: a marker in Redis does, atomic across instances
   * (invariant 10). Redis that cannot answer counts nothing and never delays the poll.
   */
  private async countDeadlineCancel(jobId: string, provider: string): Promise<void> {
    try {
      const first = await this.producerConn.set(
        deadlineCountedKey(jobId),
        '1',
        'PX',
        DEADLINE_COUNTED_TTL_MS,
        'NX',
      );
      if (first === 'OK') this.metrics.recordBridgeAttemptDeadline(provider);
    } catch (err) {
      this.logger.warn(`batch ${jobId}: deadline cancel not counted: ${jobFailureReason(err)}`);
    }
  }

  /**
   * Best-effort upstream cancel: a failure here never blocks the sweep — the next occurrence
   * retries, and the job's own status is the record. It says what came of it, because only a cancel
   * the upstream took moves a row to `cancelling` (fix-openrouter-batch-visibility-lag D7, D8):
   *
   * - `sent`: the cancel went out and the upstream did not refuse it. A not-found, a transient
   *   `ProviderError` or a cancelled call count as sent, as they always did.
   * - `refused`: the seam reported the provider's refusal (`BatchCancelRefusedError`: batch
   *   cancellation is off for the account). A Redis marker pauses further cancels for the job.
   * - `paused`: a refusal was recorded within `CANCEL_REFUSED_PAUSE_MS`; no upstream call is made.
   *
   * Anything else still rethrows, as before.
   */
  private async tryCancel(
    batch: BatchAdapter,
    jobId: string,
    upstreamId: string,
  ): Promise<'sent' | 'refused' | 'paused'> {
    if (await this.cancelPaused(jobId)) return 'paused';
    try {
      await batch.cancel(upstreamId);
      return 'sent';
    } catch (err) {
      if (err instanceof BatchCancelRefusedError) {
        await this.pauseCancels(jobId);
        return 'refused';
      }
      if (err instanceof BatchUpstreamNotFoundError) return 'sent';
      if (err instanceof ProviderError || err instanceof CallCancelledError) return 'sent';
      throw err;
    }
  }

  /** Whether a refused cancel for this job is still inside its pause. A Redis that cannot answer
   * says no and the poll sends as it did before the marker existed (invariant 11): the marker is a
   * courtesy to the provider, never a gate on a poll. Logged by job id and error class only. */
  private async cancelPaused(jobId: string): Promise<boolean> {
    try {
      return (await this.producerConn.exists(cancelRefusedKey(jobId))) > 0;
    } catch (err) {
      this.logger.warn(`batch ${jobId}: cancel pause not read, sending: error=${errorClass(err)}`);
      return false;
    }
  }

  /** Records that the provider refused this job's cancel: one marker per job, atomic across
   * instances (`SET NX`, invariant 10), holding the job id and nothing of the response (invariant
   * 8). One log line, by job id only, is how an operator sees it. A failure to set it is logged and
   * swallowed: the next poll sends again, which is today's behaviour. */
  private async pauseCancels(jobId: string): Promise<void> {
    try {
      const first = await this.producerConn.set(
        cancelRefusedKey(jobId),
        jobId,
        'PX',
        CANCEL_REFUSED_PAUSE_MS,
        'NX',
      );
      if (first === 'OK') {
        this.logger.log(
          `batch ${jobId}: the provider refused the cancel; not re-sent for ${String(CANCEL_REFUSED_PAUSE_MS / 60_000)} minutes`,
        );
      }
    } catch (err) {
      this.logger.warn(`batch ${jobId}: cancel refusal not recorded: error=${errorClass(err)}`);
    }
  }

  /** The owner-scoped, metadata-only nudge (D18). Best-effort and synchronous-
   * bounded: the bus never awaits a consumer. */
  private publish(principal: Principal, row: BatchJobRow): void {
    try {
      this.events.publishToOwner(principal, {
        type: 'batch.updated',
        id: row.id,
        status: row.status,
        completed: row.completedCount,
        failed: row.failedCount,
        total: row.itemCount,
        updatedAt: row.updatedAt.toISOString(),
        origin: row.origin as BatchJobOrigin,
      });
    } catch {
      /* a broken consumer must never affect the sweep */
    }
  }

  /** Tell the operator once per `(job, kind)` stall, past the bound. */
  private notifyStall(row: BatchJobRow, kind: string, stalledForMs: number): void {
    if (stalledForMs < STALL_NOTIFY_MS) return;
    this.producers.batchStalled({
      ownerUserId: row.ownerUserId,
      agentId: row.agentId,
      jobId: row.id,
      kind,
      status: row.status,
      stalledMinutes: Math.round(stalledForMs / 60_000),
      modelId: row.modelId,
    });
  }

  async onApplicationShutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    const bounded = (p: Promise<unknown>): Promise<void> =>
      Promise.race([
        p.then(
          () => {},
          () => {},
        ),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 5_000);
          t.unref();
        }),
      ]);
    // Let an in-flight settlement finish: its chunks are durable, but a job left
    // in `finalizing` holds its reservation until the next boot's sweep.
    if (this.sweeping !== null) await bounded(this.sweeping);
    if (this.bridgeSweeping !== null) await bounded(this.bridgeSweeping);
    // Both workers and both queues are closed, so no connection or timer outlives the poller.
    if (this.worker) await bounded(this.worker.close());
    await bounded(this.bridgeWorker.close());
    await bounded(this.queue.close());
    await bounded(this.bridgeQueue.close());
    this.producerConn.disconnect();
    this.workerConn?.disconnect();
    this.bridgeWorkerConn.disconnect();
  }
}
