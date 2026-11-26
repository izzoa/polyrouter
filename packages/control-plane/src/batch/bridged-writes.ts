import { BATCH_JOB_ERROR_KINDS, type BatchJobErrorKind } from '@polyrouter/shared';

// Values a write to a BRIDGED row is brought within before the statement (add-batch-bridge,
// design D5 *Errors carry no digest*).
//
// A bridged row carries `bridge_key`, a keyed digest of the client's prompt. A CHECK violation
// (`batch_job_counts_bounded`, `batch_job_error_kind_valid`) makes Postgres print the failing
// row, digest included, to its server log, whatever the statement's own parameters are. An
// upstream that reports inconsistent counts is therefore an operating path to that log, and a
// constraint violation on such a row must be a defect, never a way the system behaves. So every
// status, count and settle write to a bridged row clamps its numbers and takes its error kind
// only from the fixed vocabulary. `/v1/batches` rows keep today's writes: they hold no digest.

/** The two counts a job carries. */
export interface ItemCounts {
  readonly completed: number;
  readonly failed: number;
}

const wholeNonNegative = (n: number): number =>
  Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;

/**
 * The counts, within `batch_job_counts_bounded`: each at least 0 and `completed + failed` at most
 * `itemCount`. A completed count above the item count is cut to it first, so an upstream that
 * reports more of both than the job holds keeps its successes and drops the surplus failures.
 */
export function clampBridgedCounts(counts: ItemCounts, itemCount: number): ItemCounts {
  const total = wholeNonNegative(itemCount);
  const completed = Math.min(wholeNonNegative(counts.completed), total);
  const failed = Math.min(wholeNonNegative(counts.failed), total - completed);
  return { completed, failed };
}

const KNOWN_KINDS: ReadonlySet<string> = new Set(BATCH_JOB_ERROR_KINDS);

/** The error kind, or null when it is not in `BATCH_JOB_ERROR_KINDS` (the CHECK's list). */
export function bridgedErrorKind(kind: string | null): BatchJobErrorKind | null {
  return kind !== null && KNOWN_KINDS.has(kind) ? (kind as BatchJobErrorKind) : null;
}
