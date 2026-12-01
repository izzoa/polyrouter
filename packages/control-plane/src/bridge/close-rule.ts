import type { ProviderErrorKind } from '@polyrouter/data-plane';
import { DETERMINISTIC_ITEM_KINDS } from '../proxy/proxy-errors';

// Whether a bridged job's claim closes AT ITS TERMINAL TRANSITION (add-batch-bridge, design D6).
// PURE: the outcome's facts in, one decision out. The poller reads the facts, the store applies
// the decision in the same write that makes the job terminal, and the lookup (`retry-rule.ts`)
// never has to meet a transient outcome: it reads open claims only.
//
// A claim answers a retry with something the retry was OWED: a delivered result, a deterministic
// failure, the owner's cancel. A transient outcome owes nothing (a retry may well succeed), so
// leaving its claim open would turn a 529 on create or a rate-limited item into a dead turn for
// a day. It closes at once, and the next identical request is new work, bounded by the
// per-fingerprint resubmission cap.

const DETERMINISTIC: ReadonlySet<ProviderErrorKind> = new Set(DETERMINISTIC_ITEM_KINDS);

/** A failed item closes the claim unless a retry would get the same answer. */
const closesForItem = (itemKind: ProviderErrorKind | null): boolean =>
  itemKind === null || !DETERMINISTIC.has(itemKind);

/** How a bridged job ended, as the close rule needs it. */
export interface TerminalFacts {
  /** The terminal status the job is about to take. */
  readonly status: 'completed' | 'failed' | 'expired' | 'cancelled';
  /** Items settled `ok`: the delivered result. */
  readonly completed: number;
  /** Items settled as failed. */
  readonly failed: number;
  /** The provider kind of the failed item, when one settled (`null` when none did). */
  readonly itemKind: ProviderErrorKind | null;
  /** The upstream ended the job `completed`, but its results were gone when settlement read
   * them (`BatchUpstreamNotFoundError`), so nothing could be settled. */
  readonly resultsGone: boolean;
  /** The row carries its owner's recorded cancel on a claim that is still open. */
  readonly ownerCancel: boolean;
  /** The walk continues from this attempt (add-bridge-fallback, `decideTurnStep`): the head is
   * left hop-due, and the hop is what closes its claim. */
  readonly hopDue: boolean;
  /** The row ends `cancelled` by the bridge's own deadline cancel (`isDeadlineCut`), not by its
   * owner. */
  readonly deadlineCut: boolean;
}

/**
 * Whether the claim closes at this transition.
 *
 * - **Never when the owner cancelled** (`ownerCancel`), whatever the outcome (U5 A2): the claim
 *   answers `502 batch_failed` with `x-should-retry: false` until the fixed windows close it, so
 *   a retry cannot buy new paid work against the owner's decision.
 * - **Never while the walk continues** (`hopDue`, add-bridge-fallback D4): the claim stays open
 *   for the hop, which closes it as it inserts the next attempt. Every rule below is about the
 *   turn's FINAL attempt.
 * - **A cancel keeps its claim.** A job the owner cancelled is the case above; a bridge-initiated
 *   cancel (design D10) closed its claim when it set the flag, so there is nothing left to close.
 * - **A deadline cut is not a cancel of that kind** (`deadlineCut`, add-bridge-fallback D8). With
 *   a result it keeps its claim: the item beat the cancel and is owed to the retry. With a failed
 *   item it follows the item's kind, as a completed job does. With no item it closes at once,
 *   like an expiry.
 * - **`failed` and `expired` always close.** That covers a rejected create, `submit_lost`,
 *   `submit_unresolved`, `provider_missing`, an upstream-reported `failed` with no settled item
 *   and an expiry.
 * - **`completed` with a result keeps its claim**, and so does one whose results were gone at
 *   settlement (a retry would be new paid work the agent must choose, so it answers `410`).
 * - **`completed` with a failed item closes unless the kind is deterministic.** The test is the
 *   COMPLEMENT of `DETERMINISTIC_ITEM_KINDS`, never a list of transient names, so a kind the
 *   provider taxonomy gains later closes by default instead of falling between "redelivered" and
 *   "closed" (U6 Q5). A failed item whose kind is unknown is transient: redelivering a failure
 *   nobody can classify would be the dead turn this rule exists to prevent.
 * - **`completed` with no item at all closes**: the readable results held no line carrying the
 *   job's `custom_id`.
 */
export function closesAtTransition(facts: TerminalFacts): boolean {
  if (facts.ownerCancel || facts.hopDue) return false;
  switch (facts.status) {
    case 'cancelled':
      if (!facts.deadlineCut || facts.completed > 0) return false;
      return facts.failed === 0 || closesForItem(facts.itemKind);
    case 'failed':
    case 'expired':
      return true;
    case 'completed':
      if (facts.completed > 0) return false;
      if (facts.failed > 0) return closesForItem(facts.itemKind);
      return !facts.resultsGone;
  }
}
