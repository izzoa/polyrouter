import type { ProviderErrorKind } from '@polyrouter/data-plane';
import { BATCH_JOB_TERMINAL_STATUSES, turnOf } from '@polyrouter/shared';
import type { BatchJobRow } from '@polyrouter/shared/server';
import { DETERMINISTIC_ITEM_KINDS } from '../proxy/proxy-errors';
import {
  declaresFresh,
  isClaudeCode,
  stainlessRetryCount,
  type RequestHeaders,
} from './client-signals';
import { isDeadlineCut, turnDeadlineOf } from './deadline-rule';

// What a lookup hit means (add-batch-bridge, design D6): a retry attaches to a job still
// running, is handed a result or failure it was owed, or starts new work. PURE: the matched rows
// and the request's facts in, one decision out; the caller reads the rows, owns the clock and
// acts on the answer. The rule is total: every row state and every marker has an answer, and it
// never throws.

/**
 * Whether the request says this is a brand-new call.
 *
 * - `none`: a header-less client, a retry, a re-send or a re-issue. The default column.
 * - `stainless_fresh`: `x-stainless-retry-count: 0` from a client that is not Claude Code, the
 *   one signal an SDK sends that tells a new call from a retry (best-of-n).
 * - `fresh`: `x-polyrouter-bridge-fresh`, a deliberate repeat.
 */
export type RetryMarker = 'none' | 'stainless_fresh' | 'fresh';

/**
 * The request's marker. `x-polyrouter-bridge-fresh` wins; a Stainless retry count of `0` counts
 * only from a client that is NOT Claude Code, whose own retry loop may send `0` on every attempt
 * and whose identical-body concurrency the fingerprint already splits by session and agent.
 */
export function markerOf(headers: RequestHeaders): RetryMarker {
  if (declaresFresh(headers)) return 'fresh';
  if (!isClaudeCode(headers) && stainlessRetryCount(headers) === 0) return 'stainless_fresh';
  return 'none';
}

/** The columns of a matched claim the rule reads. A `BatchJobRow` satisfies it as it is. */
export type MatchRow = Pick<
  BatchJobRow,
  | 'id'
  | 'status'
  | 'submittedAt'
  | 'terminalAt'
  | 'resultsExpireAt'
  | 'cancelRequested'
  | 'bridgeSlot'
  | 'bridgeClosedAt'
  | 'bridgeDeliveredAt'
  | 'requestedMaxTokens'
  | 'completedCount'
  | 'failedCount'
  | 'bridgeTurnId'
  | 'bridgeHopDueAt'
  | 'bridgeDeadlineAt'
> & {
  /**
   * The turn's start, attempt 1's `submitted_at` (add-bridge-fallback), which the lookup supplies
   * for a later attempt: a hop-due claim answers until the turn's deadline, counted from here.
   * Absent or null means this row IS its turn's first attempt, so its own `submittedAt` is the
   * start.
   */
  readonly turnStart?: Date | null;
  /**
   * The provider kind of a failed item, when the caller knows it. The job row records only that
   * its one item failed, because a transient failure closes its claim at settlement and so never
   * reaches a lookup: an open claim on a failed item is a deterministic failure by construction,
   * and an absent or null kind reads that way. A kind that is NOT deterministic marks a row that
   * should have closed (the rule answers new work, never a redelivery).
   */
  readonly itemKind?: ProviderErrorKind | null;
};

/** The instance's knobs the rule reads. */
export interface RetryKnobs {
  /** `BRIDGE_REDELIVERY_GRACE_MS`: how long after a delivery the claim keeps answering. */
  readonly redeliveryGraceMs: number;
  /** `BRIDGE_CLAIM_TTL_MS`: how long after a job turns terminal an undelivered claim answers. */
  readonly claimTtlMs: number;
  /** `BRIDGE_IDENTICAL_SLOTS`: the slots one fingerprint's concurrent claims may occupy. */
  readonly identicalSlots: number;
  /** `BRIDGE_TURN_TOTAL_MS`: how long after its start a turn may still be walked. */
  readonly turnTotalMs: number;
}

export interface MatchInput<R extends MatchRow = MatchRow> {
  /** The lookup's rows: normally the open claims, newest first with non-terminal rows first. The
   * rule orders them itself, so it does not depend on the caller's order, and it ignores any row
   * whose claim is closed. */
  readonly rows: readonly R[];
  readonly marker: RetryMarker;
  /** Whether a live waiter is attached to this TURN in this process (design D6, *Live waiter*;
   * add-bridge-fallback: a waiter is bound to its turn, which is the job for a turn of one
   * attempt). */
  readonly liveWaiter: (turnId: string) => boolean;
  /** The output budget this request asks for; null when it sent none. */
  readonly requestedMaxTokens: number | null;
  readonly now: Date;
  readonly knobs: RetryKnobs;
}

/**
 * What the lookup hit means:
 *
 * - `attach`: wait on this running job.
 * - `deliver`: this job completed and no response has carried its result yet.
 * - `redeliver`: answer again with this row's recorded outcome, named by `why`: its result
 *   within the grace, its deterministic failure, its `410` when the results were gone at
 *   settlement, or its owner's cancel (`502 batch_failed`, `x-should-retry: false`). The
 *   delivery path still renders from the row itself, testing the owner's cancel first.
 * - `newWork`: claim afresh in this slot. A slot at or past `BRIDGE_IDENTICAL_SLOTS` means none
 *   is free, and the claim answers `bridge_capacity`.
 */
export type MatchDecision<R extends MatchRow = MatchRow> =
  | { readonly action: 'attach'; readonly row: R }
  | { readonly action: 'deliver'; readonly row: R }
  | { readonly action: 'redeliver'; readonly row: R; readonly why: RedeliverReason }
  | { readonly action: 'newWork'; readonly slot: number };

/** What a redelivery carries: the row's result, its deterministic item failure, the `410` for
 * results that were gone at settlement, or its owner's cancel. */
export type RedeliverReason =
  'result' | 'deterministic_failure' | 'results_gone' | 'owner_cancelled';

const DETERMINISTIC: ReadonlySet<ProviderErrorKind> = new Set(DETERMINISTIC_ITEM_KINDS);

/** A row's `status` column is text, so the terminal test reads it as a string: a value the
 * vocabulary does not list is simply not terminal. */
const isTerminal = (status: string): boolean =>
  (BATCH_JOB_TERMINAL_STATUSES as readonly string[]).includes(status);

/**
 * How a row answers, from its state alone:
 *
 * - `closed`: it answers nothing: its claim is closed, or its window has run out, or its
 *   outcome closes the claim at its transition (a transient failure, an expiry, an upstream
 *   `failed`, a deadline cut with no result). Such a row never reaches the rule in practice (the
 *   lookup reads open claims only), and is new work here.
 * - `cancelled`: its owner cancelled it. This is read before every other state of the row, so it
 *   outranks a pending job, a result, an item failure and every closed outcome while the claim
 *   is open (U5 A2). A `cancelled` row that is the bridge's own deadline cut is NOT this.
 * - `pending`: not terminal, or hop due: the turn is still live (add-bridge-fallback D4). A
 *   hop-due row is closed by no fixed window, only by the turn's deadline, so a lookup landing
 *   just before the lane's sweep never starts a hop on a dead turn.
 * - `ok`, `deterministic`, `gone`: a completed job (or a deadline cut that still settled an
 *   item) whose item succeeded, whose item failed in a way a retry cannot change, or a completed
 *   job whose results were gone at settlement.
 */
type RowClass = 'closed' | 'cancelled' | 'pending' | 'ok' | 'deterministic' | 'gone';

/** The instant a terminal claim stops answering: `delivered + grace`, or `terminal + ttl` when
 * it was never delivered, each capped at the upstream's retention. Null when nothing bounds it. */
function answersUntil(row: MatchRow, knobs: RetryKnobs): number | null {
  const window =
    row.bridgeDeliveredAt !== null
      ? row.bridgeDeliveredAt.getTime() + knobs.redeliveryGraceMs
      : row.terminalAt !== null
        ? row.terminalAt.getTime() + knobs.claimTtlMs
        : null;
  const retention = row.resultsExpireAt?.getTime() ?? null;
  if (window === null) return retention;
  return retention === null ? window : Math.min(window, retention);
}

function classify(row: MatchRow, now: Date, knobs: RetryKnobs): RowClass {
  if (row.bridgeClosedAt !== null) return 'closed';
  // `cancel_requested` on an OPEN claim is always the owner's: the bridge's own cancel closes
  // its claim as it sets the flag, and its deadline cancel never sets it. A closed claim never
  // gets here. A `cancelled` row the deadline did not make reads as the owner's too.
  const cut = isDeadlineCut(row);
  const ownerCancel = row.cancelRequested || (row.status === 'cancelled' && !cut);
  if (row.bridgeHopDueAt !== null && !ownerCancel) {
    const deadline = turnDeadlineOf(row.turnStart ?? row.submittedAt, knobs.turnTotalMs);
    return now.getTime() >= deadline.getTime() ? 'closed' : 'pending';
  }
  const terminal = isTerminal(row.status);
  if (terminal) {
    // The sweep closes a terminal claim at this instant, so a lookup that lands just before the
    // sweep must already treat it as closed.
    const until = answersUntil(row, knobs);
    if (until !== null && now.getTime() >= until) return 'closed';
  }
  if (ownerCancel) return 'cancelled';
  if (!terminal) return 'pending';
  // An upstream `failed`, an `expired`: transient outcomes whose claim closes at once.
  if (row.status !== 'completed' && !cut) return 'closed';
  if (row.completedCount > 0) return 'ok';
  if (row.failedCount > 0) {
    const kind = row.itemKind ?? null;
    return kind === null || DETERMINISTIC.has(kind) ? 'deterministic' : 'closed';
  }
  // Nothing settled: a deadline cut is transient, like an expiry. A completed job whose claim is
  // still open had its results gone at settlement (the other no-item outcomes close at once).
  return cut ? 'closed' : 'gone';
}

/** A row whose work is over: terminal, and not a hop-due head, which is a live turn. */
const isOver = (row: MatchRow): boolean => isTerminal(row.status) && row.bridgeHopDueAt === null;

/** Live rows first, then newest first; `id` makes the order total. */
function ordered<R extends MatchRow>(rows: readonly R[]): R[] {
  return [...rows].sort(
    (a, b) =>
      Number(isOver(a)) - Number(isOver(b)) ||
      b.submittedAt.getTime() - a.submittedAt.getTime() ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
}

/** The lowest slot no open, non-terminal claim holds (a terminal claim does not hold its slot,
 * like the claim index). `identicalSlots` when every slot is held: the claim then refuses. */
function nextFreeSlot(rows: readonly MatchRow[], knobs: RetryKnobs): number {
  const held = new Set<number>();
  for (const row of rows) {
    if (row.bridgeClosedAt === null && !isTerminal(row.status) && row.bridgeSlot !== null) {
      held.add(row.bridgeSlot);
    }
  }
  for (let slot = 0; slot < knobs.identicalSlots; slot += 1) if (!held.has(slot)) return slot;
  return knobs.identicalSlots;
}

/**
 * Decides what the lookup hit means (design D6).
 *
 * The rows are read newest first with live rows first, and the first live row governs:
 *
 * - A pending row, non-terminal or hop due, is attached to and never skipped (the waiter that
 *   reads a hop-due head performs the hop). With no marker or `x-polyrouter-bridge-fresh` the
 *   attach prefers a turn with no live waiter, else the oldest. A Stainless fresh call attaches
 *   to a turn with no live waiter, and starts new work only when every pending turn has one.
 * - A completed row with a successful item is delivered when nobody received it, and
 *   redelivered within the grace after a delivery, to no marker; a Stainless fresh call is
 *   delivered an undelivered result and starts new work after a delivery; a deliberate repeat
 *   (`x-polyrouter-bridge-fresh`) is always new work.
 * - A deterministic item failure is redelivered, not resubmitted, to no marker (and to a
 *   Stainless fresh call unless it was already delivered), for the same `requested_max_tokens`;
 *   a different one is the context-limit retry and is new work under every marker.
 * - Results that were gone at settlement keep their `410` for no marker and a Stainless fresh
 *   call, delivered or not.
 * - A row its owner cancelled answers `502 batch_failed` with `x-should-retry: false` to no
 *   marker and a Stainless fresh call, whatever else is true of it. Only `fresh` starts new
 *   work. It only governs when no other live row can answer, so a cancelled sibling never
 *   hides a job still running.
 *
 * A closed claim, a terminal claim past its window, and an outcome that closes at once all
 * answer nothing: with no other row, the request is new work.
 */
export function decideOnMatch<R extends MatchRow>(input: MatchInput<R>): MatchDecision<R> {
  const { marker, liveWaiter, now, knobs } = input;
  const all = ordered(input.rows);
  const answering = all
    .map((row) => ({ row, cls: classify(row, now, knobs) }))
    .filter((c) => c.cls !== 'closed');
  const newWork = (): MatchDecision<R> => ({ action: 'newWork', slot: nextFreeSlot(all, knobs) });

  const live = answering.filter((c) => c.cls !== 'cancelled');
  const pending = live.filter((c) => c.cls === 'pending').map((c) => c.row);
  if (pending.length > 0) {
    const waiterless = pending.filter((row) => !liveWaiter(turnOf(row)));
    if (marker === 'stainless_fresh' && waiterless.length === 0) return newWork();
    // Oldest first among the candidates: the job most likely to finish first.
    const candidates = waiterless.length > 0 ? waiterless : pending;
    return { action: 'attach', row: candidates[candidates.length - 1] as R };
  }

  const governing = live[0];
  if (governing !== undefined) {
    const { row, cls } = governing;
    const delivered = row.bridgeDeliveredAt !== null;
    switch (cls) {
      case 'ok':
        if (marker === 'fresh') return newWork();
        if (!delivered) return { action: 'deliver', row };
        // Redelivered within the grace to a client that is not saying "new call".
        return marker === 'none' ? { action: 'redeliver', row, why: 'result' } : newWork();
      case 'deterministic':
        if (marker === 'fresh' || row.requestedMaxTokens !== input.requestedMaxTokens) {
          return newWork();
        }
        return marker === 'stainless_fresh' && delivered
          ? newWork()
          : { action: 'redeliver', row, why: 'deterministic_failure' };
      case 'gone':
        return marker === 'fresh' ? newWork() : { action: 'redeliver', row, why: 'results_gone' };
      default:
        return newWork();
    }
  }

  const cancelled = answering.find((c) => c.cls === 'cancelled');
  if (cancelled !== undefined && marker !== 'fresh') {
    return { action: 'redeliver', row: cancelled.row, why: 'owner_cancelled' };
  }
  return newWork();
}
