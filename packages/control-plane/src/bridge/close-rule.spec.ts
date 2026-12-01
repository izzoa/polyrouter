// add-batch-bridge task 8.1: whether a bridged job's claim closes at its terminal transition
// (design D6), exhaustively. The rule is a pure function over how the job ended, so every
// outcome, every provider kind and the owner's cancel are cases here; the store's half (one write
// that makes the job terminal and closes its claim) is proven against the database in
// `test/bridge/bridge-windows.e2e-spec.ts`.
import { PROVIDER_ERROR_KINDS, type ProviderErrorKind } from '@polyrouter/data-plane';
import { DETERMINISTIC_ITEM_KINDS } from '../proxy/proxy-errors';
import { closesAtTransition, type TerminalFacts } from './close-rule';

const facts = (over: Partial<TerminalFacts>): TerminalFacts => ({
  status: 'completed',
  completed: 0,
  failed: 0,
  itemKind: null,
  resultsGone: false,
  ownerCancel: false,
  hopDue: false,
  deadlineCut: false,
  ...over,
});

const failedItem = (itemKind: ProviderErrorKind | null, over: Partial<TerminalFacts> = {}) =>
  facts({ failed: 1, itemKind, ...over });

describe('closesAtTransition (add-batch-bridge design D6)', () => {
  describe('the job-level outcomes', () => {
    it.each(['failed', 'expired'] as const)(
      'a %s job closes its claim at its transition, with or without a settled item',
      (status) => {
        expect(closesAtTransition(facts({ status }))).toBe(true);
        expect(closesAtTransition(facts({ status, failed: 1, itemKind: 'rate_limit' }))).toBe(true);
        expect(closesAtTransition(facts({ status, completed: 1 }))).toBe(true);
      },
    );

    it('a cancel keeps its claim: the owner’s is never closed here, and a bridge-initiated one closed at its own write', () => {
      expect(closesAtTransition(facts({ status: 'cancelled' }))).toBe(false);
      expect(closesAtTransition(facts({ status: 'cancelled', completed: 1 }))).toBe(false);
    });
  });

  describe('a completed job', () => {
    it('keeps its claim for a delivered result: the answer is owed to the retry', () => {
      expect(closesAtTransition(facts({ completed: 1 }))).toBe(false);
    });

    it('closes when the readable results held no line for its custom_id', () => {
      expect(closesAtTransition(facts({}))).toBe(true);
    });

    it('keeps its claim when the results were gone at settlement: a retry would be new paid work the agent must choose', () => {
      expect(closesAtTransition(facts({ resultsGone: true }))).toBe(false);
    });
  });

  describe('a failed item (U5 A1, U6 Q5)', () => {
    const deterministic = new Set<ProviderErrorKind>(DETERMINISTIC_ITEM_KINDS);
    const transient = PROVIDER_ERROR_KINDS.filter((k) => !deterministic.has(k));

    it.each(DETERMINISTIC_ITEM_KINDS)(
      'a deterministic %s keeps its claim, so a retry is redelivered the failure',
      (kind) => {
        expect(closesAtTransition(failedItem(kind))).toBe(false);
      },
    );

    it('closes for every kind OUTSIDE the deterministic list, however many the taxonomy has', () => {
      // The complement is real: the plan kinds, `insufficient_funds` and `upstream_rejected`
      // included, never a hand-kept list of transient names.
      for (const kind of [
        'insufficient_funds',
        'upstream_rejected',
        'quota_exhausted',
        'risk_control',
        'plan_entitlement',
        'plan_inactive',
        'rate_limit',
        'unavailable',
        'oversized_response',
        'auth',
        'credential',
      ] as const) {
        expect(transient).toContain(kind);
      }
      for (const kind of transient) expect(closesAtTransition(failedItem(kind))).toBe(true);
    });

    it('keeps the claim for exactly the DETERMINISTIC_ITEM_KINDS and for nothing else', () => {
      const kept = PROVIDER_ERROR_KINDS.filter((kind) => !closesAtTransition(failedItem(kind)));
      expect([...kept].sort()).toEqual([...DETERMINISTIC_ITEM_KINDS].sort());
    });

    it('a failed item whose kind is unknown closes: a failure nobody can classify is not redelivered for a day', () => {
      expect(closesAtTransition(failedItem(null))).toBe(true);
    });
  });

  describe('the owner’s cancel outranks every outcome (U5 A2)', () => {
    it('never closes at once, whatever the job ended in', () => {
      const outcomes: TerminalFacts[] = [
        facts({ status: 'failed' }),
        facts({ status: 'expired' }),
        facts({ status: 'cancelled' }),
        facts({ status: 'completed' }),
        facts({ status: 'completed', completed: 1 }),
        failedItem('rate_limit'),
        failedItem('insufficient_funds'),
        failedItem('bad_request'),
        facts({ resultsGone: true }),
      ];
      for (const outcome of outcomes) {
        expect(closesAtTransition({ ...outcome, ownerCancel: true })).toBe(false);
      }
    });
  });
});

// add-bridge-fallback task 3.4: the walk's two facts (design D4, D8).
describe('closesAtTransition with the walk (add-bridge-fallback design D4, D8)', () => {
  describe('a hop-due head keeps its claim for the hop', () => {
    it.each([
      facts({ status: 'failed' }),
      facts({ status: 'expired' }),
      failedItem('rate_limit'),
      failedItem('permission'),
      failedItem(null),
      facts({ status: 'completed' }),
      facts({ status: 'cancelled', deadlineCut: true }),
    ])('$status, $failed failed ($itemKind) stays open', (outcome) => {
      expect(closesAtTransition({ ...outcome, hopDue: true })).toBe(false);
    });

    it('and the same outcomes close once the walk cannot continue', () => {
      for (const outcome of [
        facts({ status: 'failed' }),
        facts({ status: 'expired' }),
        failedItem('rate_limit'),
      ]) {
        expect(closesAtTransition(outcome)).toBe(true);
      }
    });

    it('keeps a deterministic final attempt on its claim: redelivered, as before the walk', () => {
      for (const kind of ['permission', 'unknown_model'] as const) {
        expect(closesAtTransition(failedItem(kind))).toBe(false);
      }
      // Not on the bridge's deterministic list, though the walk stops on it.
      expect(closesAtTransition(failedItem('oversized_response'))).toBe(true);
    });
  });

  describe('a deadline cut (a cancelled row that is not the owner’s)', () => {
    const cut = (over: Partial<TerminalFacts> = {}) =>
      facts({ status: 'cancelled', deadlineCut: true, ...over });

    it('with no item closes at once, like an expiry', () => {
      expect(closesAtTransition(cut())).toBe(true);
      expect(closesAtTransition(cut({ resultsGone: true }))).toBe(true);
    });

    it('with a settled result keeps its claim: the result beat the cancel and is owed', () => {
      expect(closesAtTransition(cut({ completed: 1 }))).toBe(false);
    });

    it('with a failed item follows the item’s kind, as a completed job does', () => {
      expect(closesAtTransition(cut({ failed: 1, itemKind: 'upstream_rejected' }))).toBe(true);
      expect(closesAtTransition(cut({ failed: 1, itemKind: null }))).toBe(true);
      expect(closesAtTransition(cut({ failed: 1, itemKind: 'bad_request' }))).toBe(false);
    });

    it("never closes under the owner's cancel, with a deadline that has also passed", () => {
      expect(closesAtTransition(cut({ ownerCancel: true }))).toBe(false);
      expect(closesAtTransition(cut({ ownerCancel: true, completed: 1 }))).toBe(false);
    });

    it('a cancelled row that is not a deadline cut never closes, whatever it settled', () => {
      for (const over of [{}, { completed: 1 }, { failed: 1, itemKind: 'rate_limit' as const }]) {
        expect(closesAtTransition(facts({ status: 'cancelled', ...over }))).toBe(false);
      }
    });
  });
});
