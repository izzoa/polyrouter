import {
  computeCost,
  sanitizeRequestId,
  scrubSecrets,
  type ResolvedUsage,
} from '@polyrouter/data-plane';
import type { BatchJobErrorKind } from '@polyrouter/shared';
import {
  userPrincipal,
  type BatchJobTurnRow,
  type PersistencePort,
  type RequestLogInsertInput,
} from '@polyrouter/shared/server';
import { itemRowId, reasonFor, snapshotOf, type TurnParentFields } from './batch-settlement';

/** The derived item id a bridged job carries (design D9): computable from the row, so it is
 * stored nowhere, and never client-authored. Settlement verifies the upstream echoes exactly
 * this. */
export const bridgedCustomId = (jobId: string): string => `pr-${jobId}`;

const MARKER_SHAPE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** What ended a bridged job with no settled item, as its one parent row records it. */
export interface BridgedOutcome {
  /** `cancelled` for a cancel with no item; `error` for everything else. */
  readonly status: 'error' | 'cancelled';
  /** The provider-error taxonomy kind (`unavailable` for a 529, `expired` for an expiry...).
   * Recorded on an `error` row only. */
  readonly kind?: string;
  /** The upstream's HTTP status, when it answered one. */
  readonly errorStatus?: number;
  /** The factory-admitted provider message (`ProviderError.providerMessage`): already
   * sanitized at the capture layer, never free text, never a prompt. */
  readonly providerMessage?: string;
  readonly requestId?: string;
  readonly markers?: readonly string[];
  /** False only where the provider provably did not run the job (design D15's table); true
   * where it may have, which keeps the `chars/4` estimate as the row's cost. */
  readonly billed: boolean;
}

/** What `finish()` knows when a bridged job becomes terminal with no settled item. */
export interface BridgedFinishFacts {
  /** The terminal status the job takes. */
  readonly status: 'completed' | 'failed' | 'expired' | 'cancelled';
  /** The kind the job row records: null for an upstream-reported `failed` (which records none),
   * `bridge_deadline` for a cut at the bridge's own deadline. */
  readonly errorKind: BatchJobErrorKind | null;
  /** The provider PROVABLY did not run the job: an id-echo listing that reaches back past
   * `submitted_at` without the row's id, or an upstream 404 (design D15). False is the safe
   * default: it bills the estimate, because the provider may have run it. */
  readonly absenceProven: boolean;
}

/**
 * The outcome row of a bridged job that ends with NO settled item (design D15's table), decided
 * by what happened to the JOB and by provability, never by walking a chain and never by which
 * kind the row recorded: `submit_lost` and `submit_unresolved` are not billed only where the
 * absence was proven, and a `cancel_requested` row recorded `submit_lost` is billed or not by
 * the same evidence.
 *
 * - `cancelled`: status `cancelled`, not billed (no provider bills an unprocessed request).
 * - a deadline cut (`bridge_deadline`, add-bridge-fallback D10): `error`, never `cancelled`, and
 *   not billed: the provider does not bill a cancelled request it never ran.
 * - `expired`: `error` / `expired`, not billed.
 * - `completed` with no settled item (results unreadable, or no line carrying the job's
 *   `custom_id`): `error` / `upstream_rejected`, BILLED at the estimate: the provider completed
 *   and charged for the job.
 * - `failed` with no kind (the upstream ended it `failed`): `error` / `upstream_rejected`, not
 *   billed: the upstream reports it ran no item.
 * - `provider_missing`: BILLED at the estimate; the provider may have run it.
 * - `submit_lost` / `submit_unresolved`: billed exactly when absence is not proven.
 * - Any other recorded kind: billed, because nothing says the provider did not run it.
 */
export function bridgedOutcomeOf(facts: BridgedFinishFacts): BridgedOutcome {
  switch (facts.status) {
    case 'cancelled':
      return facts.errorKind === 'bridge_deadline'
        ? { status: 'error', kind: 'bridge_deadline', billed: false }
        : { status: 'cancelled', billed: false };
    case 'expired':
      return { status: 'error', kind: 'expired', billed: false };
    case 'completed':
      return { status: 'error', kind: 'upstream_rejected', billed: true };
    case 'failed': {
      if (facts.errorKind === null) {
        return { status: 'error', kind: 'upstream_rejected', billed: false };
      }
      if (facts.errorKind === 'submit_lost' || facts.errorKind === 'submit_unresolved') {
        return { status: 'error', kind: facts.errorKind, billed: !facts.absenceProven };
      }
      return { status: 'error', kind: facts.errorKind, billed: true };
    }
  }
}

/**
 * The ONE writer of a bridged job's parent `request_log` row when the job ends with NO settled
 * item (add-batch-bridge design D15). Insert-once, keyed `hash(jobId, 'pr-' + jobId)`: the id
 * settlement's item row would carry for the same job, so whichever lands first is the job's only
 * row and a replay (a second `finish()`, a re-run) inserts nothing.
 *
 * The row carries the job's price snapshot VERBATIM and the `chars/4` estimate flagged
 * `usage_estimated`, never a re-resolved price (invariant 4). A not-billed outcome has cost
 * exactly 0 (`request_log_not_billed_consistent`); a billed one prices the estimate through
 * `computeCost(usage, snapshot, job.protocol)`, the job's snapshotted upstream protocol.
 *
 * Nothing prompt-shaped is written: the reason carries the tier key, the estimate is a number,
 * and the error detail is whatever the capture layer already admitted.
 *
 * For a turn's final attempt after its first (add-bridge-fallback D10), `turn` carries what the
 * parent records about the turn in place of the job's own: its trail, its reason and its wall time.
 *
 * Returns whether THIS call inserted the row.
 */
export async function recordBridgedJobOutcome(
  db: Pick<PersistencePort, 'requestLogs'>,
  job: BatchJobTurnRow,
  outcome: BridgedOutcome,
  now: Date = new Date(),
  turn?: TurnParentFields,
): Promise<boolean> {
  const snapshot = snapshotOf(job);
  const usage: ResolvedUsage = {
    inputTokens: job.estimatedInputTokens,
    outputTokens: 0,
    estimated: true,
  };
  const cost = outcome.billed ? computeCost(usage, snapshot, job.protocol) : 0;
  const isError = outcome.status === 'error';
  // The same defensive floor the asynchronous log writer applies to a draft's error detail: the
  // message was admitted at the capture layer, and is scrubbed and capped again here; the
  // request id is allow-listed; a marker that is not an identifier is dropped.
  const message =
    outcome.providerMessage !== undefined
      ? scrubSecrets(outcome.providerMessage).slice(0, 300)
      : undefined;
  const requestId = sanitizeRequestId(outcome.requestId);
  const markers = (outcome.markers ?? [])
    .map((m) => scrubSecrets(m))
    .filter((m) => MARKER_SHAPE.test(m));
  const row: RequestLogInsertInput = {
    id: itemRowId(job.id, bridgedCustomId(job.id)),
    agentId: job.agentId,
    providerId: job.providerId,
    modelId: job.modelId,
    tierAssigned: job.tierAssigned,
    decisionLayer: 'explicit',
    routingReason: reasonFor(job),
    inputTokens: usage.inputTokens,
    outputTokens: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cacheWrite1hTokens: null,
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
    usageEstimated: true,
    cost,
    billed: outcome.billed,
    // The time the caller's request was alive: submission to now.
    durationMs: Math.max(0, now.getTime() - job.submittedAt.getTime()),
    status: outcome.status,
    ...(isError && outcome.kind !== undefined ? { errorKind: outcome.kind } : {}),
    ...(isError && outcome.errorStatus !== undefined ? { errorStatus: outcome.errorStatus } : {}),
    ...(isError && message !== undefined && message !== '' ? { errorMessage: message } : {}),
    ...(isError && requestId !== undefined ? { errorRequestId: requestId } : {}),
    ...(isError && markers.length > 0 ? { errorMarkers: markers } : {}),
    escalated: false,
    ...turn,
  };
  const { insertedIds } = await db.requestLogs.insertManyReturning(userPrincipal(job.ownerUserId), [
    row,
  ]);
  return insertedIds.includes(row.id);
}
