import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { BatchJobCacheTtl } from '@polyrouter/shared';
import {
  computeCost,
  type BatchItemOutcome,
  type ProviderErrorKind,
  type ResolvedUsage,
  reportedFinishReason,
} from '@polyrouter/data-plane';
import {
  PERSISTENCE_PORT,
  userPrincipal,
  type BatchJobRow,
  type BatchJobTurnRow,
  type CacheWrite1hBasis,
  type PersistencePort,
  type PriceSnapshot,
  type Principal,
  type RequestLogInsertInput,
} from '@polyrouter/shared/server';
import { BridgeCacheMeter } from '../bridge/bridge-cache.meter';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { cacheWrite1hOf } from '../recording/cache-write-1h';
import { bridgedCustomId } from './bridged-outcome';

/** Rows per confirmed insert. Small enough that a crash loses little work,
 * large enough that a 100k-item batch is a few hundred round trips. */
const CHUNK_SIZE = 250;

/**
 * A settled item's identity is `hash(jobId, custom_id)` — derived from the
 * upstream's OWN echo, so a re-run after a crash produces the same ids and the
 * insert-once semantics absorb it. The `custom_id` is hashed, never stored
 * (invariant 8): the digest is one-way and the plaintext never reaches a column.
 */
export function itemRowId(jobId: string, customId: string): string {
  return createHash('sha256').update(jobId).update('|').update(customId).digest('hex').slice(0, 32);
}

/** The job's stored snapshot, read back as a `PriceSnapshot` for the cost math.
 * Copied VERBATIM onto every item row, never re-resolved (D7). */
export function snapshotOf(job: BatchJobTurnRow): PriceSnapshot | null {
  if (job.inputPriceSnapshot === null || job.outputPriceSnapshot === null) return null;
  return {
    priceVersionId: job.priceVersionId,
    modelKey: null,
    inputPricePer1m: job.inputPriceSnapshot,
    outputPricePer1m: job.outputPriceSnapshot,
    cacheReadPricePer1m: job.cacheReadPriceSnapshot,
    cacheWritePricePer1m: job.cacheWritePriceSnapshot,
    cacheWrite1hPricePer1m: job.cacheWrite1hPriceSnapshot,
    cacheWrite1hBasis: job.cacheWrite1hBasis as CacheWrite1hBasis | null,
    isFree: job.inputPriceSnapshot === 0 && job.outputPriceSnapshot === 0,
    source: (job.priceSource ?? 'bundled') as PriceSnapshot['source'],
    validFrom: null,
    mode: 'batch',
  };
}

/** The job's stored SYNCHRONOUS snapshot (add-bridge-dashboard D5), the twin of `snapshotOf`: it
 * prices the estimate only, never a cost. Null when the synchronous price was unknown at
 * submission, or the job predates the columns: no price is ever resolved for it again. */
export function syncSnapshotOf(job: BatchJobTurnRow): PriceSnapshot | null {
  if (job.syncInputPriceSnapshot === null || job.syncOutputPriceSnapshot === null) return null;
  return {
    priceVersionId: null,
    modelKey: null,
    inputPricePer1m: job.syncInputPriceSnapshot,
    outputPricePer1m: job.syncOutputPriceSnapshot,
    cacheReadPricePer1m: job.syncCacheReadPriceSnapshot,
    cacheWritePricePer1m: job.syncCacheWritePriceSnapshot,
    cacheWrite1hPricePer1m: job.syncCacheWrite1hPriceSnapshot,
    // No synchronous rate is ever computed: the documented rule is a batch rate's.
    cacheWrite1hBasis: null,
    isFree: job.syncInputPriceSnapshot === 0 && job.syncOutputPriceSnapshot === 0,
    source: job.syncPriceSource as PriceSnapshot['source'],
    validFrom: null,
    mode: 'sync',
  };
}

export interface SettlementOutcome {
  /** Items seen in the result stream, after de-duplication by `custom_id`. */
  readonly seen: number;
  readonly completed: number;
  readonly failed: number;
  /** Sum of every item's immutable cost in micro-USD: `settled_cost_micros`. */
  readonly settledCostMicros: number;
  /** What the COMPLETED items would have cost at the job's synchronous snapshot, in micro-USD
   * (`sync_equivalent_micros`, add-bridge-dashboard D5). An estimate and never a cost. Null when
   * no item completed, or when any completed item cannot be compared: never zero for unknown and
   * never a partial sum. */
  readonly syncEquivalentMicros: number | null;
  /** The provider-error kind of the first item that settled as failed, `null` when none did. A
   * bridged job holds one item, so this is THE item's kind: the poller reads it to decide
   * whether the job's claim closes at once or keeps answering (add-batch-bridge, design D6). */
  readonly failedItemKind: ProviderErrorKind | null;
  /** Rows this run actually inserted (a replay reports zero). */
  readonly inserted: number;
  /** True ONLY for a bridged job whose results carried an item that is not the job's derived
   * `custom_id` (add-batch-bridge, design D10): the upstream batch is not this job's, so NOTHING
   * from it was settled, recorded or kept (everything read was discarded in memory) and the
   * caller must fail the row `submit_unresolved`. */
  readonly echoMismatch: boolean;
  /** A bridged attempt's item row that was NOT inserted because the walk continues past its
   * failure (add-bridge-fallback D10): the caller inserts it after all only when the walk turns
   * out not to continue. Null otherwise. */
  readonly withheld: RequestLogInsertInput | null;
}

/** What the row of a turn served or ended by a LATER attempt records about the turn: its trail of
 * earlier attempts, its reason and its wall time (add-bridge-fallback D10). */
export type TurnParentFields = Pick<
  RequestLogInsertInput,
  'attemptFailures' | 'routingReason' | 'durationMs'
>;

/** What a bridged job's settlement is asked about its turn. A `/v1/batches` job is never a turn,
 * so none of it is read for one. */
export interface SettleOptions {
  /** Whether the walk continues past a bridged job's failed item of this kind: asked once, before
   * the item's row would be inserted. True withholds the row. */
  readonly walkContinues?: (kind: ProviderErrorKind) => Promise<boolean>;
  /** The turn's fields for the row of an attempt after the first; read only for one. */
  readonly turnParent?: () => Promise<TurnParentFields>;
}

/**
 * Durable, awaited, chunked settlement (add-batch-inference D9, task 4.3).
 *
 * NOT the asynchronous audit writer: its queue eviction and retry-exhaustion drops
 * are acceptable for a synchronous request's audit row, but these rows carry a
 * batch's ONLY record of cost. Each chunk is inserted owner-scoped and confirmed
 * before the next; the insert reports which ids actually landed, so per-row cost
 * metrics fire once per row across any number of replays.
 */
@Injectable()
export class BatchSettlement {
  private readonly logger = new Logger('BatchSettlement');

  constructor(
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
    private readonly metrics: ProxyMetrics,
    // The cache counters of a bridged item (add-bridge-cache-policy D11). Optional, so a
    // settlement assembled without Redis records exactly as before; the poller's module
    // provides it.
    @Optional() private readonly cacheMeter?: BridgeCacheMeter,
  ) {}

  /**
   * Consume the job's result stream ONCE and record it. Counts come from the
   * STREAM (not from the insert), so a replay that lands no new rows still
   * reports the job's true totals; `settledAt` fixes the wall-time `duration_ms`
   * every item of one job shares.
   *
   * A bridged attempt is one member of its TURN (add-bridge-fallback D10): a failed item the walk
   * goes on past writes no row yet, and an item row written for a later attempt carries the turn's
   * fields, with `status = fallback` when it succeeded.
   */
  async settle(
    job: BatchJobRow,
    results: AsyncIterable<BatchItemOutcome>,
    settledAt: Date,
    providerName: string,
    options: SettleOptions = {},
  ): Promise<SettlementOutcome> {
    const principal: Principal = userPrincipal(job.ownerUserId);
    const snapshot = snapshotOf(job);
    const syncSnapshot = syncSnapshotOf(job);
    // Missing usage falls back to the job's routing-grade aggregate, divided
    // evenly: a number on the job row, never a body (D9).
    const perItemInput =
      job.itemCount > 0 ? Math.ceil(job.estimatedInputTokens / job.itemCount) : 0;
    const durationMs = Math.max(0, settledAt.getTime() - job.submittedAt.getTime());

    // A bridged job's one item carries the derived token, and the upstream must echo exactly it
    // (design D10): the proof that this batch is the job's own, whatever way its id was adopted.
    const bridged = job.origin === 'bridge';
    const expectedCustomId = bridged ? bridgedCustomId(job.id) : null;
    // A bridged job holds ONE item, so its rows are inserted once, at the end of the stream,
    // after the echo is verified: nothing of an unverified batch is ever written.
    const chunkSize = bridged ? Number.POSITIVE_INFINITY : CHUNK_SIZE;
    // An attempt after the turn's first: its success was served by a fallback.
    const later = bridged && (job.bridgeAttempt ?? 1) > 1;

    const seen = new Set<string>();
    let completed = 0;
    let failed = 0;
    let costMicros = 0;
    // The synchronous-equivalent estimate over the completed items, kept apart from the cost:
    // nothing below ever adds one to the other.
    let syncMicros = 0;
    let syncUnknown = false;
    let inserted = 0;
    let failedItemKind: ProviderErrorKind | null = null;
    let pending: RequestLogInsertInput[] = [];

    const flush = async (): Promise<void> => {
      if (pending.length === 0) return;
      const chunk = pending;
      pending = [];
      inserted += await this.insertItemRows(
        principal,
        chunk,
        providerName,
        bridged ? (row) => this.meterBridgedItem(job, row, settledAt) : undefined,
      );
    };

    for await (const outcome of results) {
      if (expectedCustomId !== null && outcome.customId !== expectedCustomId) {
        // Not this job's item: the batch is a stranger's (or the upstream's echo is broken).
        // Discard everything read so far, in memory, and settle nothing.
        pending = [];
        this.logger.warn(`batch ${job.id}: custom_id echo mismatch; nothing settled from it`);
        return {
          seen: 0,
          completed: 0,
          failed: 0,
          settledCostMicros: 0,
          syncEquivalentMicros: null,
          failedItemKind: null,
          inserted: 0,
          echoMismatch: true,
          withheld: null,
        };
      }
      // An upstream that yields a `custom_id` twice must neither double-count nor
      // trip `completed + failed <= item_count` and strand the job in `finalizing`.
      if (seen.has(outcome.customId)) continue;
      seen.add(outcome.customId);
      const usage: ResolvedUsage = outcome.ok
        ? usageOf(outcome, perItemInput)
        : { inputTokens: perItemInput, outputTokens: 0, estimated: true };
      // A failed item is NOT BILLED only when its result positively reports the failure
      // (`reportedFailed`, set by the adapter, design D7): an item-level error result, a
      // non-2xx item response, or an error object. It keeps its per-item input estimate,
      // flagged `usage_estimated`, and the job's snapshot, but costs exactly zero. A failed
      // item that reports no failure (a 2xx body polyrouter could not read, or a line in no
      // recognised shape) stays BILLED at the estimate: the provider completed, or may have
      // completed, it. Billing is never read from `statusCode`: a null status covers both an
      // error-file line and an unrecognised line, so it cannot tell them apart.
      const notBilled = !outcome.ok && outcome.reportedFailed;
      // The job's snapshotted UPSTREAM wire protocol prices a cache write, so a replay
      // prices under the protocol the items were sent in, whatever the provider says later.
      const cost = notBilled ? 0 : computeCost(usage, snapshot, job.protocol);
      if (outcome.ok) {
        completed += 1;
        // The same usage through the same cost function and cache-write rule, at the rates a
        // synchronous call was priced at when the job was submitted. One item that cannot be
        // compared (no synchronous rate for what it recorded, an unknown batch cost, usage the
        // provider omitted) makes the whole estimate unknown.
        const syncCost = computeCost(usage, syncSnapshot, job.protocol);
        if (syncCost === null || cost === null || usage.estimated) syncUnknown = true;
        else syncMicros += Math.round(syncCost * 1_000_000);
      } else {
        failed += 1;
        failedItemKind ??= outcome.kind;
      }
      if (cost !== null) costMicros += Math.round(cost * 1_000_000);
      pending.push({
        id: itemRowId(job.id, outcome.customId),
        agentId: job.agentId,
        providerId: job.providerId,
        modelId: job.modelId,
        tierAssigned: job.tierAssigned,
        // A batch is never produced by `auto` (D3/D12): the decision is explicit,
        // and the recorded reason carries the fixed ` batch` fragment.
        decisionLayer: 'explicit',
        routingReason: reasonFor(job),
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens ?? null,
        cacheWriteTokens: usage.cacheWriteTokens ?? null,
        cacheWrite1hTokens: cacheWrite1hOf(usage),
        inputPriceSnapshot: job.inputPriceSnapshot,
        outputPriceSnapshot: job.outputPriceSnapshot,
        cacheReadPriceSnapshot: job.cacheReadPriceSnapshot,
        cacheWritePriceSnapshot: job.cacheWritePriceSnapshot,
        cacheWrite1hPriceSnapshot: job.cacheWrite1hPriceSnapshot,
        cacheWrite1hBasis: job.cacheWrite1hBasis,
        cacheWrite1hBasisUrl: job.cacheWrite1hBasisUrl,
        priceVersionId: job.priceVersionId,
        priceSource: job.priceSource,
        priceMode: 'batch',
        batchId: job.id,
        providerKind: job.providerKind,
        usageEstimated: usage.estimated,
        cost,
        // Written explicitly so no new row is NULL (zero-cost-unbilled-errors): false only
        // for a failed item whose result reports the failure, whose cost is then exactly 0
        // (the `request_log_not_billed_consistent` CHECK); true for everything else.
        billed: !notBilled,
        // The time the CALLER actually waited: the job's wall time. Latency
        // aggregates exclude batch rows precisely because of this (D10).
        durationMs,
        status: outcome.ok ? (later ? 'fallback' : 'success') : 'error',
        finishReason: outcome.ok
          ? (reportedFinishReason(outcome.response.stopReason, outcome.response.rawStopReason) ??
            null)
          : null,
        ...(outcome.ok ? {} : { errorKind: outcome.kind, errorStatus: outcome.statusCode ?? null }),
        escalated: false,
      });
      if (pending.length >= chunkSize) await flush();
    }
    // A bridged job's one row is decided here, after its whole stream: what it records of its
    // turn, and whether the walk goes on past it.
    let withheld: RequestLogInsertInput | null = null;
    if (later && pending.length > 0 && options.turnParent !== undefined) {
      const turn = await options.turnParent();
      pending = pending.map((row) => ({ ...row, ...turn }));
    }
    if (
      bridged &&
      completed === 0 &&
      failedItemKind !== null &&
      options.walkContinues !== undefined &&
      (await options.walkContinues(failedItemKind))
    ) {
      withheld = pending[0] ?? null;
      pending = [];
    }
    await flush();
    // The echo verified (a bridged job saw its own item): the match adoption's mark is cleared
    // and the job reads and settles as any job (design D10).
    if (bridged && seen.size > 0 && job.bridgeEchoUnverified) {
      await this.db.batchJobs.update(principal, job.id, { bridgeEchoUnverified: false });
    }
    if (inserted > 0) {
      this.logger.log(`batch ${job.id}: settled ${String(inserted)} new item row(s)`);
    }
    return {
      seen: seen.size,
      completed,
      failed,
      settledCostMicros: costMicros,
      syncEquivalentMicros: syncUnknown || completed === 0 ? null : syncMicros,
      failedItemKind,
      inserted,
      echoMismatch: false,
      withheld,
    };
  }

  /**
   * Inserts item rows owner-scoped, insert-once, and counts each row that LANDED in the cost
   * metrics, so a replay cannot double-count. `onLanded` is told each of those rows once, on the
   * same terms. Resolves how many landed.
   */
  async insertItemRows(
    principal: Principal,
    rows: RequestLogInsertInput[],
    providerName: string,
    onLanded?: (row: RequestLogInsertInput) => void,
  ): Promise<number> {
    const { insertedIds } = await this.db.requestLogs.insertManyReturning(principal, rows);
    const landed = new Set(insertedIds);
    for (const row of rows) {
      if (!landed.has(row.id)) continue;
      this.metrics.recordBatchItem(providerName, row.status);
      this.metrics.recordCost(providerName, 'batch', row.cost ?? null);
      onLanded?.(row);
    }
    return insertedIds.length;
  }

  /**
   * A landed bridged item's cache usage (add-bridge-cache-policy D11, D15): a success, by the
   * turn's first attempt or a fallback, whose usage the provider reported. A failed or estimated
   * item counts nowhere. The token series is raised here, in process, so a Redis fault cannot
   * lose it; the Redis counters are advisory and never awaited, so nothing about them reaches
   * settlement.
   */
  private meterBridgedItem(job: BatchJobRow, row: RequestLogInsertInput, settledAt: Date): void {
    if (row.status === 'error' || row.usageEstimated === true) return;
    const write1h = row.cacheWrite1hTokens ?? 0;
    // The split `computeCost` makes: the 1-hour part is a subset of the writes.
    const write5m = Math.max(0, (row.cacheWriteTokens ?? 0) - write1h);
    const fresh = row.inputTokens;
    const read = row.cacheReadTokens ?? 0;
    this.metrics.recordBridgeCacheTokens('fresh', fresh);
    this.metrics.recordBridgeCacheTokens('read', read);
    this.metrics.recordBridgeCacheTokens('write_5m', write5m);
    this.metrics.recordBridgeCacheTokens('write_1h', write1h);
    this.cacheMeter
      ?.record({
        owner: job.ownerUserId,
        agentId: job.agentId,
        modelId: job.modelId,
        ttl: (job.cacheTtl as BatchJobCacheTtl | null) ?? 'none',
        settledAt,
        submittedAt: job.submittedAt,
        fresh,
        read,
        write5m,
        write1h,
        reported: row.cacheReadTokens !== null && row.cacheReadTokens !== undefined,
        tierKey: job.tierAssigned,
        batchInputPricePer1m: job.inputPriceSnapshot,
        batchCacheReadPricePer1m: job.cacheReadPriceSnapshot,
      })
      .catch((err: unknown) => {
        const name = err instanceof Error ? err.name : 'error';
        this.logger.warn(`batch ${job.id}: cache meter failed (${name})`);
      });
  }
}

/** The recorded decision, with the fixed ` batch` fragment appended; a bridged job's carries the
 * fixed ` batch bridge` fragment (add-batch-bridge D15). Shared with the outcome writer so a
 * bridged job's one row reads the same whichever path writes it. */
export function reasonFor(job: BatchJobTurnRow): string {
  const base = job.tierAssigned === null ? 'explicit model' : `explicit tier ${job.tierAssigned}`;
  return job.origin === 'bridge' ? `${base} batch bridge` : `${base} batch`;
}

/** A successful item's usage, with the job's aggregate estimate standing in when
 * the upstream reported none (flagged `usage_estimated`, never a silent zero). */
function usageOf(outcome: BatchItemOutcome & { ok: true }, perItemInput: number): ResolvedUsage {
  const u = outcome.response.usage;
  if (u === undefined) {
    return { inputTokens: perItemInput, outputTokens: 0, estimated: true };
  }
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    ...(u.cacheReadTokens !== undefined ? { cacheReadTokens: u.cacheReadTokens } : {}),
    ...(u.cacheWriteTokens !== undefined ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
    ...(u.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: u.cacheWrite1hTokens } : {}),
    estimated: false,
  };
}
