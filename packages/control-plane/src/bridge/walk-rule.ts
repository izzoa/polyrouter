import type { ProviderErrorKind } from '@polyrouter/data-plane';
import type { BatchJobErrorKind } from '@polyrouter/shared';

// The walk's decisions (add-bridge-fallback, design D3, D4). PURE: an attempt's facts in, one
// decision out. The caller reads the facts, owns the clock and acts on the answer, so "which
// failures walk" and "why did the turn end" are each answered in one place.
//
// One rule: an outcome walks unless it describes the request, not the entry.

/**
 * The kinds that describe the REQUEST, or a policy boundary: another entry would only be paid,
 * in money and hours, to answer the same, and a `policy_block` is never walked around. Every
 * other kind walks, one the taxonomy gains later included: the test is the COMPLEMENT of this
 * short list, never a list of transient names.
 *
 * It is deliberately not `DETERMINISTIC_ITEM_KINDS`, which answers "would the SAME entry answer
 * a retry identically?". This one answers "would ANOTHER entry plausibly serve?", so
 * `permission` and `unknown_model` walk here and `oversized_response` stops.
 */
export const NON_WALKING_KINDS = [
  'bad_request',
  'content_policy',
  'policy_block',
  'oversized_response',
] as const satisfies readonly (ProviderErrorKind & BatchJobErrorKind)[];

const NON_WALKING: ReadonlySet<string> = new Set(NON_WALKING_KINDS);

/** The kind an attempt ended with: the one its job row records, or the provider's own for a
 * failed item or a rejected create. */
export type AttemptKind = ProviderErrorKind | BatchJobErrorKind;

/** How one attempt of a turn ended, as the walk needs it. Every field is REQUIRED, so a caller
 * that omits one is a type error rather than a silent default. */
export interface AttemptOutcome {
  /** The terminal status the job takes. */
  readonly status: 'completed' | 'failed' | 'expired' | 'cancelled';
  /** Items settled `ok`: a result. */
  readonly completed: number;
  /** Items settled as failed. */
  readonly failed: number;
  /** The attempt's kind, or null when nothing recorded one (an upstream-reported `failed`, an
   * expiry). */
  readonly kind: AttemptKind | null;
  /** The upstream refused the create, so no job ever ran. */
  readonly createRejected: boolean;
  /** The bridge's own deadline cancel (`isDeadlineCut`), never the owner's. */
  readonly deadlineCut: boolean;
  /** The row carries its owner's recorded cancel on a claim that is still open. */
  readonly ownerCancel: boolean;
  /** The claim was still open when the attempt ended. A released one (an ambiguous create past
   * its window) has already given the turn up. */
  readonly claimOpen: boolean;
}

export interface TurnStepFacts {
  readonly outcome: AttemptOutcome;
  /** A reserved entry exists above this attempt's position in the CURRENT stored chain.
   * Existence only: whether it can serve is judged by the waiter that holds the request. */
  readonly hasNextEntry: boolean;
  /** What is left of the turn's total; zero or less once its deadline has passed. */
  readonly remainingMs: number;
  /** `BRIDGE_HOP_MIN_REMAINING_MS`. */
  readonly minRemainingMs: number;
}

/** The fixed vocabulary of the hop metric's `trigger` label (design D15). */
export type HopTrigger =
  'rejected' | 'failed' | 'expired' | 'item_error' | 'deadline' | 'missing' | 'lost';

/** The fixed vocabulary of `bridge_failed`'s `reason` (design D12). */
export type TurnEndReason =
  'exhausted' | 'deadline' | 'terminal' | 'budget' | 'gated' | 'unattended';

/** How an ended turn ended, the turn metric's `outcome` label (design D15): why it ended without a
 * result, or that it has one, or that its owner cancelled it. */
export type TurnOutcome = TurnEndReason | 'delivered' | 'cancelled';

/** What ended a turn: the final attempt's own terminal transition, or one of the three things
 * that end a hop-due head. */
export type TurnEndFacts =
  | ({ readonly by: 'attempt' } & TurnStepFacts)
  /** A gate failed at the hop, the remaining time included. */
  | { readonly by: 'gate' }
  /** No remaining reserved entry can serve this request. */
  | { readonly by: 'no_serviceable_entry' }
  /** The hop's budget reservation was refused. */
  | { readonly by: 'budget' }
  /** The lane closed a head left hop-due at the turn's deadline: no client came back. */
  | { readonly by: 'abandoned' };

/** A cancel the bridge's deadline did not make is read as the owner's (design D8). */
const cancelledNotByDeadline = (outcome: AttemptOutcome): boolean =>
  outcome.status === 'cancelled' && !outcome.deadlineCut;

const describesRequest = (kind: AttemptKind | null): boolean =>
  kind !== null && NON_WALKING.has(kind);

/**
 * Whether an attempt's outcome is a fallback trigger. Never for the owner's cancel, a result, or
 * an attempt whose claim was already released (an ambiguous create cannot be hopped past without
 * risking two live jobs); otherwise for everything but the four kinds above.
 */
export function isWalkTrigger(outcome: AttemptOutcome): boolean {
  if (outcome.ownerCancel || outcome.completed > 0) return false;
  if (!outcome.claimOpen || cancelledNotByDeadline(outcome)) return false;
  return !describesRequest(outcome.kind);
}

/** The metric label of a trigger: what happened to the attempt the walk is leaving. */
export function hopTriggerLabel(outcome: AttemptOutcome): HopTrigger {
  if (outcome.createRejected) return 'rejected';
  if (outcome.kind === 'provider_missing') return 'missing';
  if (outcome.kind === 'submit_lost' || outcome.kind === 'submit_unresolved') return 'lost';
  if (outcome.status === 'expired') return 'expired';
  if (outcome.failed > 0) return 'item_error';
  if (outcome.deadlineCut) return 'deadline';
  // The upstream ended the job `failed`, or `completed` with no readable item.
  return 'failed';
}

/** What a terminal attempt does to its turn: leave the head hop-due, or end the turn with this
 * attempt as the final one. There is no third answer (design D4). */
export function decideTurnStep(facts: TurnStepFacts): 'hop_due' | 'end' {
  return isWalkTrigger(facts.outcome) &&
    facts.hasNextEntry &&
    facts.remainingMs >= facts.minRemainingMs
    ? 'hop_due'
    : 'end';
}

/**
 * Why a turn ended without a result, or null when it has one to report to nobody: a delivered
 * result and the owner's own cancel emit nothing.
 *
 * For a final attempt, the most specific cause wins: a failure of the request itself
 * (`terminal`), then the turn's total running out (`deadline`), then no later entry
 * (`exhausted`), and otherwise the walk was not allowed on (`gated`: too little time left for
 * another attempt, or a claim already released).
 */
export function endReasonOf(facts: TurnEndFacts): TurnEndReason | null {
  switch (facts.by) {
    case 'gate':
      return 'gated';
    case 'no_serviceable_entry':
      return 'exhausted';
    case 'budget':
      return 'budget';
    case 'abandoned':
      return 'unattended';
    case 'attempt': {
      const { outcome } = facts;
      if (outcome.ownerCancel || outcome.completed > 0) return null;
      if (outcome.claimOpen && cancelledNotByDeadline(outcome)) return null;
      if (describesRequest(outcome.kind)) return 'terminal';
      if (facts.remainingMs <= 0) return 'deadline';
      return facts.hasNextEntry ? 'gated' : 'exhausted';
    }
  }
}
