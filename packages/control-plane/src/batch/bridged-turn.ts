import { computeCost, type ResolvedUsage } from '@polyrouter/data-plane';
import { ATTEMPT_FAILURES_MAX, turnOf, type AttemptFailureEntry } from '@polyrouter/shared';
import {
  userPrincipal,
  type BatchJobTurnRow,
  type PersistencePort,
  type Principal,
  type RequestAttemptInsertInput,
} from '@polyrouter/shared/server';
import { isDeadlineCut } from '../bridge/deadline-rule';
import type { AttemptOutcome } from '../bridge/walk-rule';
import { itemRowId, reasonFor, snapshotOf, type TurnParentFields } from './batch-settlement';
import {
  bridgedCustomId,
  bridgedOutcomeOf,
  recordBridgedJobOutcome,
  type BridgedFinishFacts,
  type BridgedOutcome,
} from './bridged-outcome';

// What a bridged TURN records (add-bridge-fallback, design D10). One client request is one turn of
// up to five batch jobs, and it is recorded ONCE, at its end:
//
// - one parent `request_log` row, the FINAL attempt's (id `hash(jobId, 'pr-' + jobId)`), carrying
//   the earlier attempts as its failure trail;
// - one `request_attempt` row per BILLED earlier attempt, at that attempt's own price snapshot,
//   dated when that attempt ended;
// - nothing at all while the walk continues.
//
// Every figure comes from the attempt's own job row. No function here takes a price source, so a
// price change between an attempt and the turn's end cannot reach a recorded cost (invariant 4).
// The builders are pure; only `turnParentFields` and `recordBridgedTurn` read or write, always
// under the principal of the row's owner (invariant 5).

/** A row's attempt number; a row from before the walk is its turn's only attempt. */
const attemptOf = (row: Pick<BatchJobTurnRow, 'bridgeAttempt'>): number => row.bridgeAttempt ?? 1;

/** The kinds the poller records for a job it could not follow upstream. None is a create the
 * upstream rejected, though such a row too may hold no upstream id. */
const LOST_KINDS: ReadonlySet<string> = new Set([
  'provider_missing',
  'submit_lost',
  'submit_unresolved',
]);

/** Whether the upstream refused this attempt's create, so no job ever ran: `failed`, never given an
 * upstream id, with the rejection's own kind. */
export function rejectedCreate(
  row: Pick<BatchJobTurnRow, 'status' | 'upstreamBatchId' | 'errorKind'>,
): boolean {
  return (
    row.status === 'failed' &&
    row.upstreamBatchId === null &&
    row.errorKind !== null &&
    !LOST_KINDS.has(row.errorKind)
  );
}

/**
 * An attempt's recorded kind, in the fixed vocabulary the trail and `bridge_failed` share: the kind
 * its row records (a taxonomy kind, `submit_lost`, `submit_unresolved`, `provider_missing`,
 * `bridge_deadline`), else `expired`, else `upstream_rejected` for a job the upstream ended with no
 * kind. `upstream_status_unknown` describes a job that has not ended, so it never names one.
 */
export function attemptKindOf(row: Pick<BatchJobTurnRow, 'status' | 'errorKind'>): string {
  if (row.errorKind !== null && row.errorKind !== 'upstream_status_unknown') return row.errorKind;
  return row.status === 'expired' ? 'expired' : 'upstream_rejected';
}

/** A terminal attempt, read back from its row, as the walk judges it. */
export function attemptOutcomeOfRow(row: BatchJobTurnRow): AttemptOutcome {
  return {
    status: row.status as AttemptOutcome['status'],
    completed: row.completedCount,
    failed: row.failedCount,
    kind: row.errorKind as AttemptOutcome['kind'],
    createRejected: rejectedCreate(row),
    deadlineCut: isDeadlineCut(row),
    ownerCancel: row.cancelRequested && row.bridgeClosedAt === null,
    claimOpen: row.bridgeClosedAt === null,
  };
}

/** The usage an attempt with no result is recorded at: the routing-grade `chars/4` estimate the
 * job row holds, never a tokenizer's (invariant 9). A bridged job holds one item. */
const estimateOf = (row: Pick<BatchJobTurnRow, 'estimatedInputTokens'>): ResolvedUsage => ({
  inputTokens: row.estimatedInputTokens,
  outputTokens: 0,
  estimated: true,
});

const microsOf = (cost: number | null): number =>
  cost === null ? 0 : Math.round(cost * 1_000_000);

/** What an attempt with no result adds to its job's `settled_cost_micros`: the estimate when the
 * provider may have run it, else zero. This is how the job row says "billed" to a turn that ends
 * later, when nothing else holds the facts that decided it. */
export function billedEstimateMicros(row: BatchJobTurnRow, billed: boolean): number {
  return billed ? microsOf(computeCost(estimateOf(row), snapshotOf(row), row.protocol)) : 0;
}

/**
 * Whether the provider may have charged for a terminal attempt that is not its turn's result, read
 * from its job row. A recorded cost says so. A zero says "not billed" wherever the estimate has a
 * price; at a free or unknown price it says nothing, and then only an attempt with no item can be
 * judged, by what happened to the job (design D15's table).
 */
export function attemptBilled(row: BatchJobTurnRow): boolean {
  if ((row.settledCostMicros ?? 0) > 0) return true;
  if (billedEstimateMicros(row, true) > 0) return false;
  if (row.completedCount + row.failedCount > 0 || rejectedCreate(row)) return false;
  return bridgedOutcomeOf({
    status: row.status as 'completed' | 'failed' | 'expired' | 'cancelled',
    errorKind: row.errorKind as BridgedFinishFacts['errorKind'],
    // A hop-due `submit_lost` comes from an upstream 404, which proves the job never ran.
    absenceProven: row.errorKind === 'submit_lost',
  }).billed;
}

/** The attempts before the final one, in attempt order: the final attempt is the parent row
 * itself, never a member of its own trail or ledger. */
function earlierThanFinal(attempts: readonly BatchJobTurnRow[]): BatchJobTurnRow[] {
  return [...attempts].sort((a, b) => attemptOf(a) - attemptOf(b)).slice(0, -1);
}

/**
 * The parent's `attempt_failures`: one entry for each attempt before the final one, in order.
 * Identifiers and fixed vocabulary only (invariant 8). No entry carries the terminal marker,
 * because the final attempt is the row itself, and none carries an upstream status: a job row
 * holds none. `modelNames` maps a model id to its external id; a model that is gone reads
 * `unknown`.
 */
export function buildTurnTrail(
  attempts: readonly BatchJobTurnRow[],
  modelNames: ReadonlyMap<string, string>,
): AttemptFailureEntry[] {
  return earlierThanFinal(attempts)
    .map((row): AttemptFailureEntry => ({
      index: attemptOf(row) - 1,
      providerId: row.providerId,
      model: modelNames.get(row.modelId) ?? 'unknown',
      kind: attemptKindOf(row),
      dispatched: true,
    }))
    .slice(0, ATTEMPT_FAILURES_MAX);
}

/** The trail as the routing reason carries it, in the existing `<kind>@<model>` form. */
export function turnReasonSuffix(trail: readonly AttemptFailureEntry[]): string {
  if (trail.length === 0) return '';
  return `; fell back after: ${trail.map((e) => `${e.kind}@${e.model}`).join(', ')}`;
}

/** The turn's wall time: from its first submission to its final attempt's end. */
export function turnDurationMs(turnStart: Date, endedAt: Date): number {
  return Math.max(0, endedAt.getTime() - turnStart.getTime());
}

/** The id of a non-final attempt's ledger row: derived from its job, so a replay, a racing waiter
 * and the lane write one id. */
export const ledgerRowId = (jobId: string): string => itemRowId(jobId, 'request_attempt');

/**
 * The turn's ledger rows: one `request_attempt` row for each BILLED attempt before the final one,
 * under the final attempt's parent row. Each carries its own provider and model, the price
 * snapshot copied verbatim from its job row, and the instant ITS job ended, so spend is attributed
 * to the period it was incurred in. An unbilled attempt has only its trail entry.
 */
export function ledgerRowsOf(attempts: readonly BatchJobTurnRow[]): RequestAttemptInsertInput[] {
  const ordered = [...attempts].sort((a, b) => attemptOf(a) - attemptOf(b));
  const final = ordered[ordered.length - 1];
  if (final === undefined) return [];
  const requestLogId = itemRowId(final.id, bridgedCustomId(final.id));
  return earlierThanFinal(ordered)
    .filter(attemptBilled)
    .map((row) => {
      const usage = estimateOf(row);
      return {
        id: ledgerRowId(row.id),
        requestLogId,
        attemptIndex: attemptOf(row) - 1,
        tierKey: row.tierAssigned,
        providerId: row.providerId,
        modelId: row.modelId,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        cacheWrite1hTokens: null,
        inputPriceSnapshot: row.inputPriceSnapshot,
        outputPriceSnapshot: row.outputPriceSnapshot,
        cacheReadPriceSnapshot: row.cacheReadPriceSnapshot,
        cacheWritePriceSnapshot: row.cacheWritePriceSnapshot,
        cacheWrite1hPriceSnapshot: row.cacheWrite1hPriceSnapshot,
        cacheWrite1hBasis: row.cacheWrite1hBasis,
        cacheWrite1hBasisUrl: row.cacheWrite1hBasisUrl,
        priceVersionId: row.priceVersionId,
        priceSource: row.priceSource,
        providerKind: row.providerKind,
        usageEstimated: true,
        cost: computeCost(usage, snapshotOf(row), row.protocol),
        status: 'error',
        createdAt: row.terminalAt ?? row.submittedAt,
      };
    });
}

/** The turn's attempts up to this one, read owner-scoped by turn id (at most five rows). */
async function attemptsUpTo(
  db: Pick<PersistencePort, 'bridge'>,
  principal: Principal,
  final: BatchJobTurnRow,
): Promise<BatchJobTurnRow[]> {
  const rows = await db.bridge.listTurn(principal, turnOf(final));
  return rows.filter((row) => attemptOf(row) <= attemptOf(final));
}

/** What the parent row of a turn records about the turn: its trail, its reason and its wall time.
 * The model names are resolved owner-scoped now, at write time. */
async function parentFieldsOf(
  db: Pick<PersistencePort, 'models'>,
  principal: Principal,
  final: BatchJobTurnRow,
  attempts: readonly BatchJobTurnRow[],
  endedAt: Date,
): Promise<TurnParentFields> {
  const names = new Map<string, string>();
  for (const { modelId } of earlierThanFinal(attempts)) {
    const model = await db.models.findById(principal, modelId);
    if (model !== null) names.set(modelId, model.externalModelId);
  }
  const trail = buildTurnTrail(attempts, names);
  const start = attempts.find((row) => attemptOf(row) === 1)?.submittedAt ?? final.submittedAt;
  return {
    attemptFailures: trail.length > 0 ? trail : null,
    routingReason: `${reasonFor(final)}${turnReasonSuffix(trail)}`,
    durationMs: turnDurationMs(start, endedAt),
  };
}

/** The turn's fields for the item row settlement writes for an attempt after the first, which is
 * then the turn's parent. */
export async function turnParentFields(
  db: Pick<PersistencePort, 'bridge' | 'models'>,
  final: BatchJobTurnRow,
  endedAt: Date,
): Promise<TurnParentFields> {
  const principal = userPrincipal(final.ownerUserId);
  const attempts = await attemptsUpTo(db, principal, final);
  return parentFieldsOf(db, principal, final, attempts, endedAt);
}

/** Where a turn's parent row comes from. */
export type TurnParentSource =
  /** Settlement already wrote the final attempt's item row, the turn's fields included. */
  | { readonly source: 'settlement' }
  /** The item row settlement withheld, for a walk that turned out not to continue. */
  | { readonly source: 'withheld'; readonly write: () => Promise<unknown> }
  /** The final attempt ended with no settled item: this is what happened to it. */
  | { readonly source: 'outcome'; readonly outcome: BridgedOutcome }
  /** A hop-due head ended without another attempt: its row was never written, so it is rebuilt
   * from what its job row holds. */
  | { readonly source: 'row' };

export type TurnStore = Pick<
  PersistencePort,
  'bridge' | 'models' | 'requestLogs' | 'requestAttempts'
>;

/**
 * Writes a turn's rows, once, at its end: the parent, then the ledger rows that reference it
 * (`request_attempt.request_log_id` is NOT NULL, so the parent goes first). Every id is derived
 * from a job and every insert is `ON CONFLICT DO NOTHING`, so a replay, a racing waiter and the
 * lane together insert nothing twice. A single-attempt turn writes exactly the one row it always
 * did.
 */
export async function recordBridgedTurn(
  db: TurnStore,
  final: BatchJobTurnRow,
  parent: TurnParentSource,
): Promise<void> {
  const principal = userPrincipal(final.ownerUserId);
  const later = attemptOf(final) > 1;
  const attempts = later ? await attemptsUpTo(db, principal, final) : [final];
  const endedAt = final.terminalAt ?? new Date();
  if (parent.source === 'withheld') {
    await parent.write();
  } else if (parent.source === 'outcome') {
    const fields = later
      ? await parentFieldsOf(db, principal, final, attempts, endedAt)
      : undefined;
    await recordBridgedJobOutcome(db, final, parent.outcome, new Date(), fields);
  } else if (parent.source === 'row') {
    // The turn may end hours after its last attempt did, so the duration is counted to that
    // attempt's end, not to now.
    await recordBridgedJobOutcome(
      db,
      final,
      { status: 'error', kind: attemptKindOf(final), billed: attemptBilled(final) },
      new Date(),
      await parentFieldsOf(db, principal, final, attempts, endedAt),
    );
  }
  const ledger = ledgerRowsOf(attempts);
  if (ledger.length > 0) await db.requestAttempts.insertMany(principal, ledger);
}
