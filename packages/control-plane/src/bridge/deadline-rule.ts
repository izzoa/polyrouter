import type { BatchJobRow } from '@polyrouter/shared/server';

// The walk's deadlines (add-bridge-fallback, design D8, D13). PURE: instants and durations in,
// an instant or a yes/no out; the caller owns the clock.
//
// A deadline is computed once, at submission, and stored on the attempt's row; a later change to
// the tier's value or to `BRIDGE_TURN_TOTAL_MS` never rewrites it. The turn's total is a hard
// bound on every attempt, the final one included.

/** The instant the whole turn must be over by: the first attempt's `submitted_at` plus
 * `BRIDGE_TURN_TOTAL_MS`. */
export function turnDeadlineOf(turnStart: Date, totalMs: number): Date {
  return new Date(turnStart.getTime() + totalMs);
}

export interface AttemptDeadlineInput {
  /** This attempt's own submission. */
  readonly submittedAt: Date;
  /** The tier's `bridge_attempt_deadline_ms` at this submission. */
  readonly perAttemptMs: number;
  /** The first attempt's `submitted_at`. */
  readonly turnStart: Date;
  /** `BRIDGE_TURN_TOTAL_MS`. */
  readonly totalMs: number;
  /** No later reserved entry exists in the chain at this submission. */
  readonly final: boolean;
}

/**
 * The `bridge_deadline_at` of an attempt being submitted. A non-final attempt gets the tier's
 * per-attempt deadline, never past the turn's; a final one has nowhere to walk to, so it runs
 * until the turn's. A tier value above the instance's total is clamped, never refused.
 */
export function attemptDeadlineAt(input: AttemptDeadlineInput): Date {
  const turnDeadline = turnDeadlineOf(input.turnStart, input.totalMs);
  if (input.final) return turnDeadline;
  return new Date(
    Math.min(input.submittedAt.getTime() + input.perAttemptMs, turnDeadline.getTime()),
  );
}

/** The columns that tell a deadline cut apart. A `BatchJobRow` satisfies it as it is. */
export type DeadlineCutRow = Pick<
  BatchJobRow,
  'status' | 'cancelRequested' | 'bridgeDeadlineAt' | 'terminalAt'
>;

/**
 * Whether a row is the bridge's own deadline cancel, as opposed to the owner's cancel: it ended
 * `cancelled`, no cancel is recorded on it, and its deadline had passed when it ended. Derived,
 * never stored, because `cancel_requested` on an open claim IS the owner's cancel and the
 * deadline cancel must not set it (design D8).
 *
 * Only a bridged row can answer true: an `api` row's deadline is NULL by the database's CHECK,
 * as is a bridged row's from before the walk. A row that ended `failed` or `expired` just after
 * its deadline keeps its natural reading.
 */
export function isDeadlineCut(row: DeadlineCutRow): boolean {
  return (
    row.status === 'cancelled' &&
    !row.cancelRequested &&
    row.bridgeDeadlineAt !== null &&
    row.terminalAt !== null &&
    row.bridgeDeadlineAt.getTime() <= row.terminalAt.getTime()
  );
}

/** Whether the lane is due to cancel this attempt. Never for a row with no deadline. */
export function deadlineReached(row: Pick<BatchJobRow, 'bridgeDeadlineAt'>, now: Date): boolean {
  return row.bridgeDeadlineAt !== null && now.getTime() >= row.bridgeDeadlineAt.getTime();
}
