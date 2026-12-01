// add-bridge-fallback task 3.3: the deadline arithmetic and the derived "deadline cut" state
// (design D8, D13). Both are pure; that a stored deadline is never rewritten is the store's half.
import { BATCH_JOB_STATUSES } from '@polyrouter/shared';
import {
  attemptDeadlineAt,
  deadlineReached,
  isDeadlineCut,
  turnDeadlineOf,
  type AttemptDeadlineInput,
  type DeadlineCutRow,
} from './deadline-rule';

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = new Date('2026-12-01T00:00:00.000Z');
const at = (ms: number): Date => new Date(START.getTime() + ms);

const input = (over: Partial<AttemptDeadlineInput> = {}): AttemptDeadlineInput => ({
  submittedAt: START,
  perAttemptMs: 3 * HOUR,
  turnStart: START,
  totalMs: 24 * HOUR,
  final: false,
  ...over,
});

/** A row the lane cancelled at its deadline: ended five minutes after it. */
const cutRow = (over: Partial<DeadlineCutRow> = {}): DeadlineCutRow => ({
  status: 'cancelled',
  cancelRequested: false,
  bridgeDeadlineAt: at(3 * HOUR),
  terminalAt: at(3 * HOUR + 5 * MIN),
  ...over,
});

describe('turnDeadlineOf', () => {
  it("is the first attempt's submission plus the turn total", () => {
    expect(turnDeadlineOf(START, 24 * HOUR)).toEqual(at(24 * HOUR));
  });
});

describe('attemptDeadlineAt (design D8)', () => {
  it('gives a non-final attempt its submission plus the per-attempt deadline', () => {
    expect(attemptDeadlineAt(input())).toEqual(at(3 * HOUR));
    expect(attemptDeadlineAt(input({ submittedAt: at(5 * HOUR) }))).toEqual(at(8 * HOUR));
  });

  it('caps a late non-final attempt at the turn deadline, not past it', () => {
    // Submitted 22 h into the turn on a 3 h tier: cut at 24 h, never 25 h.
    expect(attemptDeadlineAt(input({ submittedAt: at(22 * HOUR) }))).toEqual(at(24 * HOUR));
  });

  it("gives the final attempt the turn deadline, whatever the tier's value", () => {
    for (const perAttemptMs of [10 * MIN, 3 * HOUR, 24 * HOUR]) {
      expect(attemptDeadlineAt(input({ final: true, perAttemptMs }))).toEqual(at(24 * HOUR));
      expect(
        attemptDeadlineAt(input({ final: true, perAttemptMs, submittedAt: at(7 * HOUR) })),
      ).toEqual(at(24 * HOUR));
    }
  });

  it('clamps a tier value above a lowered total, never refusing the attempt', () => {
    const lowered = input({ perAttemptMs: 20 * HOUR, totalMs: 12 * HOUR });
    expect(attemptDeadlineAt(lowered)).toEqual(at(12 * HOUR));
    expect(attemptDeadlineAt({ ...lowered, submittedAt: at(2 * HOUR) })).toEqual(at(12 * HOUR));
  });
});

describe('isDeadlineCut (the derived state)', () => {
  it('is a cancelled row with no recorded cancel whose deadline had passed when it ended', () => {
    expect(isDeadlineCut(cutRow())).toBe(true);
    expect(isDeadlineCut(cutRow({ terminalAt: at(3 * HOUR) }))).toBe(true);
  });

  it("is never the owner's cancel, whatever the deadline says", () => {
    expect(isDeadlineCut(cutRow({ cancelRequested: true }))).toBe(false);
  });

  it('is not a row that ended before its deadline: the deadline did not cancel it', () => {
    expect(isDeadlineCut(cutRow({ terminalAt: at(3 * HOUR - 1) }))).toBe(false);
  });

  it('is never a row without a deadline (a row from before the walk)', () => {
    expect(isDeadlineCut(cutRow({ bridgeDeadlineAt: null }))).toBe(false);
  });

  it('is never a row with no terminal instant', () => {
    expect(isDeadlineCut(cutRow({ terminalAt: null }))).toBe(false);
  });

  it.each(BATCH_JOB_STATUSES.filter((s) => s !== 'cancelled'))(
    'is never a %s row, even past its deadline: it keeps its natural reading',
    (status) => {
      expect(isDeadlineCut(cutRow({ status }))).toBe(false);
    },
  );
});

describe('deadlineReached (the lane)', () => {
  const row = { bridgeDeadlineAt: at(3 * HOUR) };

  it('is due at the deadline and after it, not before', () => {
    expect(deadlineReached(row, at(3 * HOUR - 1))).toBe(false);
    expect(deadlineReached(row, at(3 * HOUR))).toBe(true);
    expect(deadlineReached(row, at(4 * HOUR))).toBe(true);
  });

  it('is never due for a row without a deadline', () => {
    expect(deadlineReached({ bridgeDeadlineAt: null }, at(400 * HOUR))).toBe(false);
  });
});
