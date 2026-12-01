// add-bridge-fallback task 3.2: which failures walk, what a terminal attempt does to its turn and
// why a turn ended without a result (design D3, D4, D12), exhaustively. The rule is a pure
// function over how an attempt ended, so every kind of both taxonomies is a case here.
import { PROVIDER_ERROR_KINDS } from '@polyrouter/data-plane';
import { BATCH_JOB_ERROR_KINDS } from '@polyrouter/shared';
import {
  NON_WALKING_KINDS,
  decideTurnStep,
  endReasonOf,
  hopTriggerLabel,
  isWalkTrigger,
  type AttemptKind,
  type AttemptOutcome,
  type TurnStepFacts,
} from './walk-rule';

const MIN = 60_000;
const FLOOR = 15 * MIN;

/** A completed job whose one item failed transiently, its claim open: the plain trigger. */
const outcome = (over: Partial<AttemptOutcome> = {}): AttemptOutcome => ({
  status: 'completed',
  completed: 0,
  failed: 1,
  kind: 'rate_limit',
  createRejected: false,
  deadlineCut: false,
  ownerCancel: false,
  claimOpen: true,
  ...over,
});

const rejected = (kind: AttemptKind): AttemptOutcome =>
  outcome({ status: 'failed', failed: 0, kind, createRejected: true });
const jobEnded = (over: Partial<AttemptOutcome> = {}): AttemptOutcome =>
  outcome({ status: 'failed', failed: 0, kind: null, ...over });
const cut = (over: Partial<AttemptOutcome> = {}): AttemptOutcome =>
  outcome({
    status: 'cancelled',
    failed: 0,
    kind: 'bridge_deadline',
    deadlineCut: true,
    ...over,
  });

const facts = (over: Partial<TurnStepFacts> = {}): TurnStepFacts => ({
  outcome: outcome(),
  hasNextEntry: true,
  remainingMs: 60 * MIN,
  minRemainingMs: FLOOR,
  ...over,
});

const STOP = ['bad_request', 'content_policy', 'policy_block', 'oversized_response'];
/** A kind no list names: what a later taxonomy addition looks like to this rule. */
const ADDED_LATER = 'a_kind_added_later' as AttemptKind;
const EVERY_KIND: readonly AttemptKind[] = [
  ...new Set<AttemptKind>([...BATCH_JOB_ERROR_KINDS, ...PROVIDER_ERROR_KINDS, ADDED_LATER]),
];

describe('which failures walk (design D3)', () => {
  it('stops on exactly the four kinds that describe the request', () => {
    expect([...NON_WALKING_KINDS].sort()).toEqual([...STOP].sort());
  });

  it.each(EVERY_KIND)('%s: stops if it describes the request, otherwise walks', (kind) => {
    const walks = !STOP.includes(kind);
    // A failed item, a rejected create and a job the upstream ended: one rule for all three.
    expect(isWalkTrigger(outcome({ kind }))).toBe(walks);
    expect(isWalkTrigger(rejected(kind))).toBe(walks);
    expect(isWalkTrigger(jobEnded({ kind }))).toBe(walks);
    expect(decideTurnStep(facts({ outcome: outcome({ kind }) }))).toBe(walks ? 'hop_due' : 'end');
  });

  it('walks the entry kinds the same-entry retry rule calls deterministic', () => {
    for (const kind of ['permission', 'unknown_model'] as const) {
      expect(isWalkTrigger(outcome({ kind }))).toBe(true);
    }
  });

  it('walks every job-level end that has no result', () => {
    expect(isWalkTrigger(jobEnded())).toBe(true); // upstream `failed`, no settled item
    expect(isWalkTrigger(jobEnded({ status: 'expired' }))).toBe(true);
    expect(isWalkTrigger(jobEnded({ status: 'completed' }))).toBe(true); // no readable item
    for (const kind of ['provider_missing', 'submit_lost', 'submit_unresolved'] as const) {
      expect(isWalkTrigger(jobEnded({ kind }))).toBe(true);
    }
    expect(isWalkTrigger(outcome({ kind: null }))).toBe(true); // an item nobody can classify
    expect(isWalkTrigger(cut())).toBe(true);
  });

  it('never walks a result, however the job ended', () => {
    for (const status of ['completed', 'failed', 'expired', 'cancelled'] as const) {
      expect(isWalkTrigger(outcome({ status, completed: 1, failed: 0, kind: null }))).toBe(false);
    }
    // A result that beat the deadline cancel.
    expect(isWalkTrigger(cut({ completed: 1, kind: null }))).toBe(false);
  });

  it("never walks the owner's cancel, whatever the attempt then ended in", () => {
    for (const ended of [outcome(), jobEnded(), jobEnded({ status: 'expired' }), cut()]) {
      expect(isWalkTrigger({ ...ended, ownerCancel: true })).toBe(false);
    }
  });

  it('reads a cancel the deadline did not make as the owner’s', () => {
    expect(isWalkTrigger(cut({ deadlineCut: false, kind: null }))).toBe(false);
    expect(isWalkTrigger(cut({ deadlineCut: false, failed: 1, kind: 'upstream_rejected' }))).toBe(
      false,
    );
  });

  it('never walks past a released claim: an ambiguous create is not hopped', () => {
    for (const kind of ['submit_unresolved', 'submit_lost', 'rate_limit'] as const) {
      const released = jobEnded({ kind, claimOpen: false });
      expect(isWalkTrigger(released)).toBe(false);
      expect(decideTurnStep(facts({ outcome: released }))).toBe('end');
    }
  });
});

describe('decideTurnStep (design D4)', () => {
  it('is hop-due for a trigger with a next entry and time left', () => {
    expect(decideTurnStep(facts())).toBe('hop_due');
  });

  it('ends the turn when no reserved entry is left', () => {
    expect(decideTurnStep(facts({ hasNextEntry: false }))).toBe('end');
  });

  it('ends the turn below the time floor, and hops at exactly the floor', () => {
    expect(decideTurnStep(facts({ remainingMs: FLOOR - 1 }))).toBe('end');
    expect(decideTurnStep(facts({ remainingMs: FLOOR }))).toBe('hop_due');
    expect(decideTurnStep(facts({ remainingMs: -1 }))).toBe('end');
  });

  it("ends the turn on the owner's cancel", () => {
    expect(decideTurnStep(facts({ outcome: outcome({ ownerCancel: true }) }))).toBe('end');
  });

  it('ends the turn on a result', () => {
    expect(
      decideTurnStep(facts({ outcome: outcome({ completed: 1, failed: 0, kind: null }) })),
    ).toBe('end');
  });
});

describe('hopTriggerLabel (the metric vocabulary, design D15)', () => {
  it.each([
    ['rejected', rejected('unavailable')],
    ['failed', jobEnded()],
    ['failed', jobEnded({ status: 'completed' })],
    ['expired', jobEnded({ status: 'expired' })],
    ['expired', jobEnded({ status: 'expired', failed: 1, kind: 'upstream_rejected' })],
    ['item_error', outcome()],
    ['item_error', cut({ failed: 1, kind: 'upstream_rejected' })],
    ['deadline', cut()],
    ['missing', jobEnded({ kind: 'provider_missing' })],
    ['lost', jobEnded({ kind: 'submit_lost' })],
    ['lost', jobEnded({ kind: 'submit_unresolved' })],
  ] as const)('labels %s', (label, ended) => {
    expect(hopTriggerLabel(ended)).toBe(label);
  });
});

describe('endReasonOf (design D12)', () => {
  const final = (over: Partial<TurnStepFacts> = {}) =>
    endReasonOf({ by: 'attempt', ...facts({ hasNextEntry: false, ...over }) });

  it('is exhausted when a walking failure left no later entry', () => {
    expect(final()).toBe('exhausted');
    expect(final({ outcome: outcome({ kind: 'permission' }) })).toBe('exhausted');
  });

  it.each(NON_WALKING_KINDS)('is terminal for %s, with or without a later entry', (kind) => {
    expect(final({ outcome: outcome({ kind }) })).toBe('terminal');
    expect(final({ outcome: rejected(kind), hasNextEntry: true })).toBe('terminal');
  });

  it("is deadline once the turn's total has run out", () => {
    expect(final({ outcome: cut(), remainingMs: 0 })).toBe('deadline');
    expect(final({ outcome: cut(), remainingMs: -5 * MIN })).toBe('deadline');
  });

  it('is gated when too little time, or a released claim, stops a walk with entries left', () => {
    expect(final({ hasNextEntry: true, remainingMs: FLOOR - 1 })).toBe('gated');
    expect(
      final({
        hasNextEntry: true,
        outcome: jobEnded({ kind: 'submit_unresolved', claimOpen: false }),
      }),
    ).toBe('gated');
  });

  it('names how a hop-due turn was ended', () => {
    expect(endReasonOf({ by: 'gate' })).toBe('gated');
    expect(endReasonOf({ by: 'no_serviceable_entry' })).toBe('exhausted');
    expect(endReasonOf({ by: 'budget' })).toBe('budget');
    expect(endReasonOf({ by: 'abandoned' })).toBe('unattended');
  });

  it("has no reason for a result or for the owner's cancel", () => {
    expect(final({ outcome: outcome({ completed: 1, failed: 0, kind: null }) })).toBeNull();
    expect(final({ outcome: outcome({ ownerCancel: true }) })).toBeNull();
    expect(final({ outcome: cut({ deadlineCut: false, kind: null }) })).toBeNull();
  });
});
