// add-batch-bridge task 4.6: what a lookup hit means (design D6), exhaustively. The rule is a
// pure function over the matched rows, the request's marker and the clock, so every cell of the
// design's table, every marker and every row state is a case here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROVIDER_ERROR_KINDS, type ProviderErrorKind } from '@polyrouter/data-plane';
import { BATCH_JOB_STATUSES, type BatchJobStatus } from '@polyrouter/shared';
import { DETERMINISTIC_ITEM_KINDS } from '../proxy/proxy-errors';
import {
  decideOnMatch,
  markerOf,
  type MatchDecision,
  type MatchRow,
  type RetryKnobs,
  type RetryMarker,
} from './retry-rule';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date('2026-12-01T12:00:00.000Z');
const KNOBS: RetryKnobs = {
  redeliveryGraceMs: 15 * MIN,
  claimTtlMs: 24 * HOUR,
  identicalSlots: 4,
  turnTotalMs: 24 * HOUR,
};
const MARKERS: readonly RetryMarker[] = ['none', 'stainless_fresh', 'fresh'];

type Action = MatchDecision['action'];
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const fromNow = (ms: number): Date => new Date(NOW.getTime() + ms);

let sequence = 0;
/** A running (non-terminal) claim, ten minutes old, in slot 0 with the client's 4096 budget. */
const row = (over: Partial<MatchRow> = {}): MatchRow => {
  sequence += 1;
  return {
    id: `job-${String(sequence).padStart(4, '0')}`,
    status: 'in_progress',
    submittedAt: ago(10 * MIN),
    terminalAt: null,
    resultsExpireAt: null,
    cancelRequested: false,
    bridgeSlot: 0,
    bridgeClosedAt: null,
    bridgeDeliveredAt: null,
    requestedMaxTokens: 4_096,
    completedCount: 0,
    failedCount: 0,
    bridgeTurnId: null,
    bridgeHopDueAt: null,
    bridgeDeadlineAt: null,
    ...over,
  };
};

interface TerminalOver extends Partial<MatchRow> {
  /** How long ago the job turned terminal (default 5 min). */
  terminalAgoMs?: number;
  /** How long ago it was delivered; absent = never. */
  deliveredAgoMs?: number | undefined;
}
const terminal = (status: BatchJobStatus, over: TerminalOver = {}): MatchRow => {
  const { terminalAgoMs = 5 * MIN, deliveredAgoMs, ...rest } = over;
  return row({
    status,
    terminalAt: ago(terminalAgoMs),
    bridgeDeliveredAt: deliveredAgoMs === undefined ? null : ago(deliveredAgoMs),
    ...rest,
  });
};
/** A completed job whose one item succeeded. */
const completedOk = (over: TerminalOver = {}): MatchRow =>
  terminal('completed', { completedCount: 1, ...over });
/** A completed job whose one item failed (`itemKind` absent = a deterministic one, by construction). */
const completedFailed = (
  over: TerminalOver & { itemKind?: ProviderErrorKind | null } = {},
): MatchRow => terminal('completed', { failedCount: 1, ...over });
/** A completed job whose results were gone at settlement: nothing settled. */
const resultsGone = (over: TerminalOver = {}): MatchRow => terminal('completed', over);

interface Context {
  marker?: RetryMarker;
  /** The ids with a live waiter. */
  waiting?: readonly string[];
  requestedMaxTokens?: number | null;
  now?: Date;
  knobs?: RetryKnobs;
}
const decide = (rows: readonly MatchRow[], ctx: Context = {}): MatchDecision =>
  decideOnMatch({
    rows,
    marker: ctx.marker ?? 'none',
    liveWaiter: (id) => (ctx.waiting ?? []).includes(id),
    requestedMaxTokens: ctx.requestedMaxTokens === undefined ? 4_096 : ctx.requestedMaxTokens,
    now: ctx.now ?? NOW,
    knobs: ctx.knobs ?? KNOBS,
  });

/** The decision's action, and the row or slot it names. */
const summary = (d: MatchDecision): { action: Action; id?: string; slot?: number } =>
  d.action === 'newWork' ? { action: d.action, slot: d.slot } : { action: d.action, id: d.row.id };
const whyOf = (d: MatchDecision): string | undefined =>
  d.action === 'redeliver' ? d.why : undefined;

const actionsOf = (build: () => MatchRow, ctx: Context = {}): Record<RetryMarker, Action> => ({
  none: decide([build()], { ...ctx, marker: 'none' }).action,
  stainless_fresh: decide([build()], { ...ctx, marker: 'stainless_fresh' }).action,
  fresh: decide([build()], { ...ctx, marker: 'fresh' }).action,
});
const expectCell = (
  build: () => MatchRow,
  expected: Record<RetryMarker, Action>,
  ctx: Context = {},
): void => {
  expect(actionsOf(build, ctx)).toEqual(expected);
};

const ATTACH_ALL = { none: 'attach', stainless_fresh: 'attach', fresh: 'attach' } as const;
const NEW_WORK_ALL = { none: 'newWork', stainless_fresh: 'newWork', fresh: 'newWork' } as const;
/** What an owner's cancel answers: the cancelled failure to no marker and a Stainless fresh
 * call (a redelivery of `502 batch_failed`, `x-should-retry: false`), new work only to `fresh`. */
const CANCELLED = { none: 'redeliver', stainless_fresh: 'redeliver', fresh: 'newWork' } as const;

describe("D6's table: one case per cell, under each of the three markers", () => {
  describe('a non-terminal match', () => {
    it('is attached to under every marker, never skipped, whatever its requested max_tokens', () => {
      expectCell(() => row(), ATTACH_ALL);
      expectCell(() => row({ requestedMaxTokens: 100 }), ATTACH_ALL);
      expectCell(() => row({ requestedMaxTokens: null }), ATTACH_ALL);
    });

    it('is attached to however old it is: a running job has no window', () => {
      expectCell(() => row({ submittedAt: ago(10 * 24 * HOUR) }), ATTACH_ALL);
    });

    it('with a live waiter: still attached (no marker, a deliberate repeat); a Stainless fresh call starts new work', () => {
      const r = row();
      expect(decide([r], { marker: 'none', waiting: [r.id] }).action).toBe('attach');
      expect(decide([r], { marker: 'fresh', waiting: [r.id] }).action).toBe('attach');
      expect(summary(decide([r], { marker: 'stainless_fresh', waiting: [r.id] }))).toEqual({
        action: 'newWork',
        slot: 1,
      });
    });

    it.each([
      'submitting',
      'submission_unknown',
      'validating',
      'in_progress',
      'finalizing',
      'cancelling',
    ] as const)('%s is attached to', (status) => {
      expectCell(() => row({ status }), ATTACH_ALL);
    });
  });

  describe('a completed match whose item succeeded', () => {
    it('not yet delivered: delivered to no marker and a Stainless fresh call, new work for a deliberate repeat', () => {
      expectCell(() => completedOk(), {
        none: 'deliver',
        stainless_fresh: 'deliver',
        fresh: 'newWork',
      });
    });

    it('delivered within the grace: redelivered to no marker, new work for the other two', () => {
      expectCell(() => completedOk({ deliveredAgoMs: 5 * MIN }), {
        none: 'redeliver',
        stainless_fresh: 'newWork',
        fresh: 'newWork',
      });
    });

    it('names the matched row in a delivery and a redelivery', () => {
      const undelivered = completedOk();
      const delivered = completedOk({ deliveredAgoMs: MIN });
      expect(summary(decide([undelivered]))).toEqual({ action: 'deliver', id: undelivered.id });
      expect(summary(decide([delivered]))).toEqual({ action: 'redeliver', id: delivered.id });
    });
  });

  describe('a redelivery names why', () => {
    it('the result, the deterministic failure, the 410 and the owner cancel are told apart', () => {
      expect(whyOf(decide([completedOk({ deliveredAgoMs: MIN })]))).toBe('result');
      expect(whyOf(decide([completedFailed()]))).toBe('deterministic_failure');
      expect(whyOf(decide([resultsGone()]))).toBe('results_gone');
      expect(whyOf(decide([terminal('cancelled')]))).toBe('owner_cancelled');
      // The owner's cancel outranks the rest: the same completed rows, once cancelled.
      expect(whyOf(decide([completedOk({ cancelRequested: true })]))).toBe('owner_cancelled');
      expect(whyOf(decide([completedFailed({ cancelRequested: true })]))).toBe('owner_cancelled');
      expect(whyOf(decide([resultsGone({ cancelRequested: true })]))).toBe('owner_cancelled');
    });
  });

  describe('a completed match whose item failed deterministically', () => {
    it('with the same requested_max_tokens: redelivered to no marker; a Stainless fresh call gets it unless already delivered; a deliberate repeat is new work', () => {
      expectCell(() => completedFailed(), {
        none: 'redeliver',
        stainless_fresh: 'redeliver',
        fresh: 'newWork',
      });
      expectCell(() => completedFailed({ deliveredAgoMs: 2 * MIN }), {
        none: 'redeliver',
        stainless_fresh: 'newWork',
        fresh: 'newWork',
      });
    });

    it('with a different requested_max_tokens (the context-limit retry) is new work under every marker', () => {
      for (const delivered of [undefined, 2 * MIN]) {
        expectCell(
          () => completedFailed({ deliveredAgoMs: delivered, requestedMaxTokens: 8_192 }),
          NEW_WORK_ALL,
        );
      }
      // The client now asks for less, or for nothing; the stored budget was 4096 either way.
      for (const requestedMaxTokens of [2_048, null]) {
        expectCell(() => completedFailed(), NEW_WORK_ALL, { requestedMaxTokens });
      }
      // And a stored null against a budget now sent is a different request too.
      expectCell(() => completedFailed({ requestedMaxTokens: null }), NEW_WORK_ALL, {
        requestedMaxTokens: 4_096,
      });
    });

    it('treats an unrecorded budget on both sides as the same request', () => {
      expectCell(
        () => completedFailed({ requestedMaxTokens: null }),
        { none: 'redeliver', stainless_fresh: 'redeliver', fresh: 'newWork' },
        { requestedMaxTokens: null },
      );
    });

    it.each(DETERMINISTIC_ITEM_KINDS)(
      'a known deterministic kind (%s) is redelivered like an unrecorded one',
      (kind) => {
        expectCell(() => completedFailed({ itemKind: kind }), {
          none: 'redeliver',
          stainless_fresh: 'redeliver',
          fresh: 'newWork',
        });
      },
    );
  });

  describe('a row its owner cancelled', () => {
    it('answers the cancelled failure to no marker and a Stainless fresh call; only a deliberate repeat is new work', () => {
      expectCell(() => terminal('cancelled'), CANCELLED);
      expectCell(() => terminal('cancelled', { deliveredAgoMs: MIN }), CANCELLED);
    });

    /** The owner's recorded cancel outranks every other state of the row (U5 A2). */
    const withCancel: Array<[string, () => MatchRow]> = [
      [
        'a non-terminal match-adopted row whose upstream cancel is withheld',
        () => row({ cancelRequested: true }),
      ],
      [
        'an unadopted submitting row (U6 Q1)',
        () => row({ status: 'submitting', cancelRequested: true }),
      ],
      [
        'an unadopted submission_unknown row (U6 Q1)',
        () => row({ status: 'submission_unknown', cancelRequested: true }),
      ],
      [
        'the same row once completed with its echo verified',
        () => completedOk({ cancelRequested: true }),
      ],
      ['the same, delivered', () => completedOk({ cancelRequested: true, deliveredAgoMs: MIN })],
      [
        'a deterministic item failure, same max_tokens',
        () => completedFailed({ cancelRequested: true }),
      ],
      [
        'a deterministic item failure, different max_tokens',
        () => completedFailed({ cancelRequested: true, requestedMaxTokens: 100 }),
      ],
      [
        'a transient item failure',
        () => completedFailed({ cancelRequested: true, itemKind: 'rate_limit' }),
      ],
      ['results gone at settlement', () => resultsGone({ cancelRequested: true })],
      ['an expiry', () => terminal('expired', { cancelRequested: true })],
      ['a failed submit_unresolved', () => terminal('failed', { cancelRequested: true })],
      ['a cancelling job', () => row({ status: 'cancelling', cancelRequested: true })],
      ['a cancelled job', () => terminal('cancelled', { cancelRequested: true })],
    ];
    it.each(withCancel)(
      '%s: batch_failed to no marker and a Stainless fresh call, new work to a deliberate repeat',
      (_label, build) => {
        expectCell(build, CANCELLED);
      },
    );

    it('is never an attach or a delivery, even with a live waiter or an unread result', () => {
      for (const [, build] of withCancel) {
        for (const marker of ['none', 'stainless_fresh'] as const) {
          const r = build();
          const d = decide([r], { marker, waiting: [r.id] });
          expect(d.action).not.toBe('attach');
          expect(d.action).not.toBe('deliver');
          expect(summary(d)).toEqual({ action: 'redeliver', id: r.id });
          expect(whyOf(d)).toBe('owner_cancelled');
        }
      }
    });

    it('a cancel on a row whose claim is CLOSED (the release window marked an id-echo row) is new work, never batch_failed', () => {
      for (const build of [
        () =>
          row({ status: 'submission_unknown', cancelRequested: true, bridgeClosedAt: ago(MIN) }),
        () => terminal('failed', { cancelRequested: true, bridgeClosedAt: ago(MIN) }),
        () => terminal('cancelled', { bridgeClosedAt: ago(MIN) }),
      ]) {
        expectCell(build, NEW_WORK_ALL);
      }
    });
  });

  describe('a completed match whose results were gone at settlement', () => {
    it('keeps its 410: redelivered to no marker and a Stainless fresh call, delivered or not; a deliberate repeat is new work', () => {
      const cell = { none: 'redeliver', stainless_fresh: 'redeliver', fresh: 'newWork' } as const;
      expectCell(() => resultsGone(), cell);
      expectCell(() => resultsGone({ deliveredAgoMs: MIN }), cell);
    });
  });
});

describe('every other outcome closes its claim at once, so the rule answers new work for it', () => {
  /** A claim that should have closed at its transition never reaches the rule, but if one does the
   * answer is new work: never a throw, an attach or a delivery. */
  it('covers every provider kind outside DETERMINISTIC_ITEM_KINDS as a failed item (U5 A1, U6 Q5)', () => {
    const deterministic = new Set<ProviderErrorKind>(DETERMINISTIC_ITEM_KINDS);
    const transient = PROVIDER_ERROR_KINDS.filter((k) => !deterministic.has(k));
    // The complement is real: more than the named kinds, and none of the named ones.
    expect(transient.length).toBe(PROVIDER_ERROR_KINDS.length - DETERMINISTIC_ITEM_KINDS.length);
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
    for (const kind of transient) {
      for (const delivered of [undefined, 2 * MIN]) {
        expectCell(
          () => completedFailed({ itemKind: kind, deliveredAgoMs: delivered }),
          NEW_WORK_ALL,
        );
      }
    }
  });

  it('redelivers exactly the DETERMINISTIC_ITEM_KINDS and nothing else, whatever kinds the taxonomy gains', () => {
    const redelivered = PROVIDER_ERROR_KINDS.filter(
      (kind) => decide([completedFailed({ itemKind: kind })]).action === 'redeliver',
    );
    expect([...redelivered].sort()).toEqual([...DETERMINISTIC_ITEM_KINDS].sort());
    expect([...DETERMINISTIC_ITEM_KINDS].sort()).toEqual(
      ['bad_request', 'content_policy', 'permission', 'policy_block', 'unknown_model'].sort(),
    );
  });

  it.each(['failed', 'expired'] as const)(
    'a %s job with no item is new work under every marker',
    (status) => {
      expectCell(() => terminal(status), NEW_WORK_ALL);
      expectCell(() => terminal(status, { deliveredAgoMs: MIN }), NEW_WORK_ALL);
    },
  );

  it('answers every (status, item outcome) with a defined action, so a status or kind added later has a case', () => {
    // Every BATCH_JOB_STATUSES value has an expectation here; a new status fails this list.
    const expected: Record<BatchJobStatus, Record<RetryMarker, Action>> = {
      submitting: ATTACH_ALL,
      submission_unknown: ATTACH_ALL,
      validating: ATTACH_ALL,
      in_progress: ATTACH_ALL,
      finalizing: ATTACH_ALL,
      cancelling: ATTACH_ALL,
      completed: { none: 'deliver', stainless_fresh: 'deliver', fresh: 'newWork' },
      failed: NEW_WORK_ALL,
      expired: NEW_WORK_ALL,
      cancelled: CANCELLED,
    };
    expect(Object.keys(expected).sort()).toEqual([...BATCH_JOB_STATUSES].sort());
    for (const status of BATCH_JOB_STATUSES) {
      const terminalStatus = ['completed', 'failed', 'expired', 'cancelled'].includes(status);
      expectCell(
        () =>
          terminalStatus
            ? terminal(status, status === 'completed' ? { completedCount: 1 } : {})
            : row({ status }),
        expected[status],
      );
    }
  });

  it('never throws and always answers a valid decision, over every status, outcome, marker and flag', () => {
    const items: Array<Partial<MatchRow> & { itemKind?: ProviderErrorKind | null }> = [
      {},
      { completedCount: 1 },
      { failedCount: 1 },
      ...PROVIDER_ERROR_KINDS.map((k) => ({ failedCount: 1, itemKind: k })),
    ];
    let seen = 0;
    for (const status of BATCH_JOB_STATUSES) {
      for (const item of items) {
        for (const cancelRequested of [false, true]) {
          for (const closed of [false, true]) {
            for (const delivered of [false, true]) {
              for (const marker of MARKERS) {
                const isTerminal = ['completed', 'failed', 'expired', 'cancelled'].includes(status);
                const r = row({
                  status,
                  cancelRequested,
                  bridgeClosedAt: closed ? ago(MIN) : null,
                  bridgeDeliveredAt: delivered ? ago(MIN) : null,
                  terminalAt: isTerminal ? ago(5 * MIN) : null,
                  ...item,
                });
                const d = decide([r], { marker });
                seen += 1;
                expect(['attach', 'deliver', 'redeliver', 'newWork']).toContain(d.action);
                if (d.action === 'newWork') {
                  expect(
                    Number.isInteger(d.slot) && d.slot >= 0 && d.slot <= KNOBS.identicalSlots,
                  ).toBe(true);
                } else {
                  expect(d.row).toBe(r);
                }
                // A closed claim answers nothing, whatever it says about its owner or its job.
                if (closed) expect(d.action).toBe('newWork');
              }
            }
          }
        }
      }
    }
    expect(seen).toBeGreaterThan(1_000);
  });
});

describe('the markers', () => {
  const CLAUDE_CODE_SESSION = { 'x-claude-code-session-id': 'sess-1' };
  const CLAUDE_CODE_UA = { 'user-agent': 'claude-cli/2.1.311 (external, cli)' };

  it('reads none, a Stainless fresh call, and the deliberate repeat from the request headers', () => {
    const cases: Array<[string, Record<string, string | string[] | undefined>, RetryMarker]> = [
      ['no headers', {}, 'none'],
      ['retry count 0', { 'x-stainless-retry-count': '0' }, 'stainless_fresh'],
      ['retry count 0, padded', { 'x-stainless-retry-count': ' 0 ' }, 'stainless_fresh'],
      ['retry count 1', { 'x-stainless-retry-count': '1' }, 'none'],
      ['retry count 3', { 'x-stainless-retry-count': '3' }, 'none'],
      ['retry count malformed', { 'x-stainless-retry-count': 'abc' }, 'none'],
      ['retry count negative', { 'x-stainless-retry-count': '-1' }, 'none'],
      ['retry count empty', { 'x-stainless-retry-count': '' }, 'none'],
      ['fresh header', { 'x-polyrouter-bridge-fresh': '1' }, 'fresh'],
      ['fresh header, true', { 'x-polyrouter-bridge-fresh': 'true' }, 'fresh'],
      ['fresh header, switched off', { 'x-polyrouter-bridge-fresh': '0' }, 'none'],
      ['fresh header, false', { 'x-polyrouter-bridge-fresh': 'false' }, 'none'],
      ['fresh header, empty', { 'x-polyrouter-bridge-fresh': '' }, 'none'],
      [
        'fresh beats a Stainless retry count of 0',
        { 'x-polyrouter-bridge-fresh': '1', 'x-stainless-retry-count': '0' },
        'fresh',
      ],
    ];
    for (const [label, headers, marker] of cases) {
      expect({ label, marker: markerOf(headers) }).toEqual({ label, marker });
    }
  });

  it('Claude Code is never treated as a fresh Stainless call: retry count 0 follows the no-marker column', () => {
    for (const client of [CLAUDE_CODE_SESSION, CLAUDE_CODE_UA]) {
      expect(markerOf({ ...client, 'x-stainless-retry-count': '0' })).toBe('none');
    }
    // The deliberate-repeat header still works for it.
    expect(markerOf({ ...CLAUDE_CODE_SESSION, 'x-polyrouter-bridge-fresh': '1' })).toBe('fresh');

    // So against a pending job that a live waiter holds, Claude Code attaches where a
    // Stainless fresh call would start new work.
    const r = row();
    const claudeCode = decide([r], {
      marker: markerOf({ ...CLAUDE_CODE_SESSION, 'x-stainless-retry-count': '0' }),
      waiting: [r.id],
    });
    expect(summary(claudeCode)).toEqual({ action: 'attach', id: r.id });
    const sdk = decide([r], {
      marker: markerOf({ 'x-stainless-retry-count': '0' }),
      waiting: [r.id],
    });
    expect(sdk.action).toBe('newWork');
    // And Claude Code's retry after a deterministic failure gets it again, never a new job.
    const failed = completedFailed({ deliveredAgoMs: MIN });
    expect(
      decide([failed], {
        marker: markerOf({ ...CLAUDE_CODE_SESSION, 'x-stainless-retry-count': '0' }),
      }).action,
    ).toBe('redeliver');
  });
});

describe('several matched rows', () => {
  it('attach prefers a row with no live waiter, else the oldest', () => {
    const oldest = row({ bridgeSlot: 0, submittedAt: ago(3 * HOUR) });
    const middle = row({ bridgeSlot: 1, submittedAt: ago(2 * HOUR) });
    const newest = row({ bridgeSlot: 2, submittedAt: ago(HOUR) });
    const rows = [newest, middle, oldest];
    for (const marker of ['none', 'fresh'] as const) {
      // Every row has a waiter: the oldest.
      expect(summary(decide(rows, { marker, waiting: [oldest.id, middle.id, newest.id] }))).toEqual(
        {
          action: 'attach',
          id: oldest.id,
        },
      );
      // One waiterless row, wherever it sits: that one.
      for (const free of [oldest, middle, newest]) {
        const waiting = rows.filter((r) => r !== free).map((r) => r.id);
        expect(summary(decide(rows, { marker, waiting }))).toEqual({
          action: 'attach',
          id: free.id,
        });
      }
      // Several waiterless rows: the oldest of them.
      expect(summary(decide(rows, { marker, waiting: [oldest.id] }))).toEqual({
        action: 'attach',
        id: middle.id,
      });
    }
  });

  it('a Stainless fresh call attaches to a waiterless row, and takes the next free slot only when every running row has a waiter', () => {
    const a = row({ bridgeSlot: 0, submittedAt: ago(3 * HOUR) });
    const b = row({ bridgeSlot: 1, submittedAt: ago(2 * HOUR) });
    expect(summary(decide([b, a], { marker: 'stainless_fresh', waiting: [a.id] }))).toEqual({
      action: 'attach',
      id: b.id,
    });
    expect(summary(decide([b, a], { marker: 'stainless_fresh', waiting: [a.id, b.id] }))).toEqual({
      action: 'newWork',
      slot: 2,
    });
  });

  it('best-of-n: each concurrent fresh call takes the next slot, and the slot past the last is the capacity refusal', () => {
    const waiters: string[] = [];
    const held: MatchRow[] = [];
    for (let n = 0; n < KNOBS.identicalSlots; n += 1) {
      const d = decide(held, { marker: 'stainless_fresh', waiting: waiters });
      expect(summary(d)).toEqual({ action: 'newWork', slot: n });
      const claimed = row({ bridgeSlot: n, submittedAt: ago(10 * MIN - n * 1_000) });
      held.push(claimed);
      waiters.push(claimed.id);
    }
    // Four slots held by four live waiters: the fifth gets slot 4, which the claim refuses.
    expect(summary(decide(held, { marker: 'stainless_fresh', waiting: waiters }))).toEqual({
      action: 'newWork',
      slot: KNOBS.identicalSlots,
    });
    // A retry (no marker) of any of them attaches instead.
    expect(decide(held, { marker: 'none', waiting: waiters }).action).toBe('attach');
  });

  it('takes the LOWEST free slot, ignoring terminal, closed and unslotted rows', () => {
    const slot0 = row({ bridgeSlot: 0 });
    const slot2 = row({ bridgeSlot: 2 });
    const done1 = completedOk({ bridgeSlot: 1, deliveredAgoMs: MIN }); // terminal: holds no slot
    const closed3 = row({ bridgeSlot: 3, bridgeClosedAt: ago(MIN) }); // closed: holds no slot
    const unslotted = row({ bridgeSlot: null });
    const waiting = [slot0.id, slot2.id, unslotted.id];
    expect(
      summary(
        decide([slot0, slot2, done1, closed3, unslotted], { marker: 'stainless_fresh', waiting }),
      ),
    ).toEqual({ action: 'newWork', slot: 1 });
  });

  it('a non-terminal row is preferred to a terminal one, in either order', () => {
    const running = row({ bridgeSlot: 1, submittedAt: ago(3 * HOUR) });
    const result = completedOk({ bridgeSlot: 0, submittedAt: ago(10 * MIN) }); // newer, but terminal
    for (const rows of [
      [result, running],
      [running, result],
    ]) {
      expect(summary(decide(rows))).toEqual({ action: 'attach', id: running.id });
    }
  });

  it('among terminal rows the newest governs', () => {
    const older = completedOk({ submittedAt: ago(5 * HOUR), deliveredAgoMs: MIN });
    const newer = completedOk({ submittedAt: ago(HOUR) });
    for (const rows of [
      [older, newer],
      [newer, older],
    ]) {
      expect(summary(decide(rows))).toEqual({ action: 'deliver', id: newer.id });
    }
  });

  it('does not depend on the order the rows arrive in', () => {
    const rows = [
      row({ bridgeSlot: 0, submittedAt: ago(3 * HOUR) }),
      row({ bridgeSlot: 1, submittedAt: ago(2 * HOUR) }),
      completedOk({ submittedAt: ago(HOUR), deliveredAgoMs: MIN }),
      terminal('cancelled', { submittedAt: ago(30 * MIN) }),
    ];
    const permutations = (xs: MatchRow[]): MatchRow[][] =>
      xs.length <= 1
        ? [xs]
        : xs.flatMap((x, i) =>
            permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
          );
    for (const marker of MARKERS) {
      for (const waiting of [[], [rows[0]!.id], [rows[0]!.id, rows[1]!.id]]) {
        const results = permutations(rows).map((p) => summary(decide(p, { marker, waiting })));
        expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1);
      }
    }
  });

  it('a closed claim is ignored, and with nothing else to answer the request is new work in slot 0', () => {
    const closedRunning = row({ bridgeClosedAt: ago(MIN) });
    const result = completedOk();
    expect(summary(decide([closedRunning, result]))).toEqual({ action: 'deliver', id: result.id });
    for (const marker of MARKERS) {
      expect(summary(decide([closedRunning], { marker }))).toEqual({ action: 'newWork', slot: 0 });
      expect(summary(decide([], { marker }))).toEqual({ action: 'newWork', slot: 0 });
    }
  });

  it("an owner's cancel on one row never hides a job still answering from another, but answers when nothing else can", () => {
    const cancelled = row({ bridgeSlot: 0, cancelRequested: true, submittedAt: ago(HOUR) });
    const sibling = row({ bridgeSlot: 1, submittedAt: ago(2 * HOUR) });
    const result = completedOk({ bridgeSlot: 1 });
    const closedSibling = row({ bridgeSlot: 1, bridgeClosedAt: ago(MIN) });
    expect(summary(decide([cancelled, sibling]))).toEqual({ action: 'attach', id: sibling.id });
    expect(summary(decide([cancelled, result]))).toEqual({ action: 'deliver', id: result.id });
    expect(summary(decide([cancelled, closedSibling]))).toEqual({
      action: 'redeliver',
      id: cancelled.id,
    });
    expect(summary(decide([cancelled]))).toEqual({ action: 'redeliver', id: cancelled.id });
    // A deliberate repeat is new work; the cancelled running job still holds slot 0.
    expect(summary(decide([cancelled], { marker: 'fresh' }))).toEqual({
      action: 'newWork',
      slot: 1,
    });
  });

  it('consults liveWaiter only for running rows', () => {
    const asked: string[] = [];
    const done = completedOk();
    decideOnMatch({
      rows: [done],
      marker: 'stainless_fresh',
      liveWaiter: (id) => {
        asked.push(id);
        return false;
      },
      requestedMaxTokens: 4_096,
      now: NOW,
      knobs: KNOBS,
    });
    expect(asked).toEqual([]);
  });
});

describe('the claim windows (a terminal claim answers until its window, even before the sweep closes it)', () => {
  it('a delivered result answers the grace after DELIVERY, not after the terminal transition', () => {
    expectCell(
      () => completedOk({ terminalAgoMs: 23 * HOUR, deliveredAgoMs: KNOBS.redeliveryGraceMs - 1 }),
      {
        none: 'redeliver',
        stainless_fresh: 'newWork',
        fresh: 'newWork',
      },
    );
    // At the grace, and past it, the claim has closed: a header-less repeat is new work.
    for (const deliveredAgoMs of [
      KNOBS.redeliveryGraceMs,
      KNOBS.redeliveryGraceMs + MIN,
      5 * HOUR,
    ]) {
      expectCell(() => completedOk({ deliveredAgoMs }), NEW_WORK_ALL);
    }
  });

  it('an undelivered result answers until the claim TTL after the terminal transition', () => {
    expectCell(() => completedOk({ terminalAgoMs: KNOBS.claimTtlMs - 1 }), {
      none: 'deliver',
      stainless_fresh: 'deliver',
      fresh: 'newWork',
    });
    for (const terminalAgoMs of [KNOBS.claimTtlMs, KNOBS.claimTtlMs + HOUR]) {
      expectCell(() => completedOk({ terminalAgoMs }), NEW_WORK_ALL);
    }
  });

  it("both windows are capped at the upstream's retention, and a later retention never extends them", () => {
    // Undelivered and inside its TTL, but retention ended.
    expectCell(() => completedOk({ resultsExpireAt: ago(1) }), NEW_WORK_ALL);
    // Delivered a minute ago, but retention ended.
    expectCell(() => completedOk({ deliveredAgoMs: MIN, resultsExpireAt: ago(MIN) }), NEW_WORK_ALL);
    // Retention still ahead and nothing else due: answers.
    expectCell(() => completedOk({ resultsExpireAt: fromNow(HOUR) }), {
      none: 'deliver',
      stainless_fresh: 'deliver',
      fresh: 'newWork',
    });
    // Retention far ahead does not keep a claim past its TTL.
    expectCell(
      () =>
        completedOk({
          terminalAgoMs: KNOBS.claimTtlMs + MIN,
          resultsExpireAt: fromNow(100 * HOUR),
        }),
      NEW_WORK_ALL,
    );
  });

  it('every terminal answer is windowed the same: a deterministic failure, results gone, a cancel', () => {
    for (const build of [
      (o: TerminalOver) => completedFailed(o),
      (o: TerminalOver) => resultsGone(o),
      (o: TerminalOver) => terminal('cancelled', o),
    ]) {
      expect(decide([build({})]).action).toBe('redeliver');
      expect(decide([build({ terminalAgoMs: KNOBS.claimTtlMs })]).action).toBe('newWork');
      expect(decide([build({ deliveredAgoMs: KNOBS.redeliveryGraceMs })]).action).toBe('newWork');
      expect(decide([build({ resultsExpireAt: ago(1) })]).action).toBe('newWork');
    }
  });

  it('a header-less identical repeat collapses within the window, and one after the close is new work', () => {
    const delivered = completedOk({ deliveredAgoMs: 14 * MIN });
    expect(decide([delivered]).action).toBe('redeliver');
    const afterClose = completedOk({ deliveredAgoMs: 14 * MIN, bridgeClosedAt: ago(MIN) });
    expect(decide([afterClose]).action).toBe('newWork');
    // A later `now` closes the same row by its window alone.
    expect(decide([delivered], { now: fromNow(2 * MIN) }).action).toBe('newWork');
    // The knobs are the instance's own: a longer grace keeps the same row answering.
    expect(
      decide([delivered], { now: fromNow(2 * MIN), knobs: { ...KNOBS, redeliveryGraceMs: HOUR } })
        .action,
    ).toBe('redeliver');
  });

  it('a running row has no window, however long its job takes', () => {
    expect(
      decide([row({ submittedAt: ago(30 * 24 * HOUR) })], { now: fromNow(30 * 24 * HOUR) }).action,
    ).toBe('attach');
  });
});

describe('the slot of new work', () => {
  it('is slot 0 with nothing held, and respects the instance slot count', () => {
    expect(summary(decide([]))).toEqual({ action: 'newWork', slot: 0 });
    const held = [row({ bridgeSlot: 0 }), row({ bridgeSlot: 1 })];
    expect(
      summary(
        decide(held, {
          marker: 'stainless_fresh',
          waiting: held.map((r) => r.id),
          knobs: { ...KNOBS, identicalSlots: 2 },
        }),
      ),
    ).toEqual({ action: 'newWork', slot: 2 });
    expect(
      summary(
        decide(held, {
          marker: 'stainless_fresh',
          waiting: held.map((r) => r.id),
          knobs: { ...KNOBS, identicalSlots: 16 },
        }),
      ),
    ).toEqual({ action: 'newWork', slot: 2 });
  });

  it('a terminal answer that is new work reuses the slot the running rows leave free', () => {
    const done = completedOk({ bridgeSlot: 1, deliveredAgoMs: MIN });
    // A deliberate repeat against a delivered row, while slot 0 is held by a cancelled running job.
    const cancelled = row({ bridgeSlot: 0, cancelRequested: true });
    expect(summary(decide([done, cancelled], { marker: 'fresh' }))).toEqual({
      action: 'newWork',
      slot: 1,
    });
    expect(summary(decide([done], { marker: 'fresh' }))).toEqual({ action: 'newWork', slot: 0 });
  });
});

// add-bridge-fallback task 3.5: a hop-due head, the turn's deadline and a deadline cut (design D4,
// D7, D8).
describe('a turn that is walking (add-bridge-fallback)', () => {
  /** A head that ended with a trigger the walk can follow: terminal, stamped, claim open. */
  const hopDue = (over: TerminalOver & { itemKind?: ProviderErrorKind | null } = {}): MatchRow => {
    const head = completedFailed({ itemKind: 'rate_limit', ...over });
    return { ...head, bridgeHopDueAt: head.terminalAt };
  };
  /** An attempt the lane cancelled at its deadline, ten minutes ago, ended five minutes ago. */
  const cut = (over: TerminalOver & { itemKind?: ProviderErrorKind | null } = {}): MatchRow =>
    terminal('cancelled', { bridgeDeadlineAt: ago(10 * MIN), ...over });

  describe('a hop-due head answers as a live turn', () => {
    it('is attached to under no marker and a deliberate repeat, never skipped', () => {
      for (const head of [
        () => hopDue(),
        () => hopDue({ requestedMaxTokens: 100 }),
        () => ({ ...terminal('expired'), bridgeHopDueAt: ago(5 * MIN) }),
        () => ({ ...terminal('failed'), bridgeHopDueAt: ago(5 * MIN) }),
        () => ({ ...cut(), bridgeHopDueAt: ago(5 * MIN) }),
      ]) {
        expectCell(head, ATTACH_ALL);
      }
    });

    it('a Stainless fresh call attaches to one with no live waiter, and starts new work only past a live one', () => {
      const head = hopDue({ bridgeSlot: 0 });
      expect(summary(decide([head], { marker: 'stainless_fresh' }))).toEqual({
        action: 'attach',
        id: head.id,
      });
      // A terminal head holds no slot, so the new work may take it; the hop takes the next one.
      expect(summary(decide([head], { marker: 'stainless_fresh', waiting: [head.id] }))).toEqual({
        action: 'newWork',
        slot: 0,
      });
      const running = row({ bridgeSlot: 0 });
      const other = hopDue({ bridgeSlot: 1 });
      expect(
        summary(
          decide([running, other], {
            marker: 'stainless_fresh',
            waiting: [running.id, other.id],
          }),
        ),
      ).toEqual({ action: 'newWork', slot: 1 });
      // Not every turn has a waiter: attach to the one without.
      expect(
        summary(decide([running, other], { marker: 'stainless_fresh', waiting: [running.id] })),
      ).toEqual({ action: 'attach', id: other.id });
    });

    it('is ordered with the live turns by age, not behind them for being terminal', () => {
      const olderRunning = row({ bridgeSlot: 0, submittedAt: ago(3 * HOUR) });
      const newerHopDue = hopDue({ bridgeSlot: 1, submittedAt: ago(HOUR) });
      for (const rows of [
        [olderRunning, newerHopDue],
        [newerHopDue, olderRunning],
      ]) {
        expect(summary(decide(rows, { waiting: [olderRunning.id, newerHopDue.id] }))).toEqual({
          action: 'attach',
          id: olderRunning.id,
        });
      }
    });

    it('is closed by no fixed window: not the claim TTL, not the results retention', () => {
      const knobs = { ...KNOBS, claimTtlMs: HOUR, turnTotalMs: 72 * HOUR };
      const head = (): MatchRow =>
        hopDue({
          submittedAt: ago(30 * HOUR),
          terminalAgoMs: 25 * HOUR,
          resultsExpireAt: ago(HOUR),
        });
      expectCell(head, ATTACH_ALL, { knobs });
      // The same row with no stamp is long past its window.
      expectCell(() => ({ ...head(), bridgeHopDueAt: null }), NEW_WORK_ALL, { knobs });
    });

    it("is closed at the turn's deadline, so a lookup before the sweep never hops a dead turn", () => {
      expectCell(() => hopDue({ submittedAt: ago(24 * HOUR - 1) }), ATTACH_ALL);
      expectCell(() => hopDue({ submittedAt: ago(24 * HOUR) }), NEW_WORK_ALL);
      expectCell(() => hopDue({ submittedAt: ago(30 * HOUR) }), NEW_WORK_ALL);
      expect(summary(decide([hopDue({ submittedAt: ago(30 * HOUR), bridgeSlot: 0 })]))).toEqual({
        action: 'newWork',
        slot: 0,
      });
    });

    it("counts the deadline from the turn's start when the lookup supplies one", () => {
      const later = (turnStart: Date | null): MatchRow => ({
        ...hopDue({ submittedAt: ago(HOUR), bridgeTurnId: 'turn-1' }),
        turnStart,
      });
      expectCell(() => later(ago(25 * HOUR)), NEW_WORK_ALL);
      expectCell(() => later(ago(23 * HOUR)), ATTACH_ALL);
      expectCell(() => later(null), ATTACH_ALL);
    });

    it("never attaches past the owner's cancel", () => {
      expectCell(() => hopDue({ cancelRequested: true }), CANCELLED);
    });

    it('never answers once its claim is closed', () => {
      expectCell(() => hopDue({ bridgeClosedAt: ago(MIN) }), NEW_WORK_ALL);
    });

    it.each(['permission', 'unknown_model'] as const)(
      'a %s item failure is redelivered only when no hop is possible',
      (itemKind) => {
        expectCell(() => hopDue({ itemKind }), ATTACH_ALL);
        const final = completedFailed({ itemKind });
        const decision = decide([final]);
        expect(decision.action).toBe('redeliver');
        expect(whyOf(decision)).toBe('deterministic_failure');
      },
    );
  });

  describe('a deadline cut is never the owner’s cancel', () => {
    it('a row still cancelling at its deadline is pending: attached, never batch_failed', () => {
      expectCell(() => row({ status: 'cancelling', bridgeDeadlineAt: ago(MIN) }), ATTACH_ALL);
    });

    it('with a settled result it is delivered, then redelivered within the grace', () => {
      expectCell(() => cut({ completedCount: 1 }), {
        none: 'deliver',
        stainless_fresh: 'deliver',
        fresh: 'newWork',
      });
      const delivered = decide([cut({ completedCount: 1, deliveredAgoMs: MIN })]);
      expect(delivered.action).toBe('redeliver');
      expect(whyOf(delivered)).toBe('result');
    });

    it('with no item it is transient: new work', () => {
      expectCell(() => cut(), NEW_WORK_ALL);
    });

    it('with a failed item it follows the item’s kind', () => {
      expectCell(() => cut({ failedCount: 1, itemKind: 'rate_limit' }), NEW_WORK_ALL);
      expect(whyOf(decide([cut({ failedCount: 1, itemKind: 'bad_request' })]))).toBe(
        'deterministic_failure',
      );
    });

    it('with a cancel recorded it is the owner’s, whatever its deadline says', () => {
      expectCell(() => cut({ cancelRequested: true }), CANCELLED);
      expectCell(() => cut({ cancelRequested: true, completedCount: 1 }), CANCELLED);
      expect(whyOf(decide([cut({ cancelRequested: true })]))).toBe('owner_cancelled');
    });

    it('a cancelled row that ended before its deadline still reads as the owner’s', () => {
      expectCell(() => cut({ bridgeDeadlineAt: fromNow(HOUR) }), CANCELLED);
    });
  });

  describe('a live waiter is looked up by turn', () => {
    it.each([
      ['hop due', () => hopDue({ bridgeTurnId: 'turn-1' })],
      ['running', () => row({ bridgeTurnId: 'turn-1' })],
    ])('a %s head of a later attempt', (_name, build) => {
      const head = build();
      const stainless = (waiting: string[]): Action =>
        decide([head], { marker: 'stainless_fresh', waiting }).action;
      expect(stainless(['turn-1'])).toBe('newWork');
      // The head's own job id is not what a waiter is bound to.
      expect(stainless([head.id])).toBe('attach');
    });
  });
});

describe('the retry rule is pure', () => {
  const source = readFileSync(join(__dirname, 'retry-rule.ts'), 'utf8');
  const specifiers = [
    ...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/gms),
  ].map((m) => m[1] as string);

  it('imports only types, the status vocabulary, the deterministic-kind list, the header readers and the deadline rule', () => {
    expect(specifiers.sort()).toEqual(
      [
        '../proxy/proxy-errors',
        './client-signals',
        './deadline-rule',
        '@polyrouter/data-plane',
        '@polyrouter/shared',
        '@polyrouter/shared/server',
      ].sort(),
    );
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/Date\.now\s*\(/);
    expect(source).not.toMatch(/new Date\s*\(/);
    expect(source).not.toMatch(/setTimeout|setInterval|Math\.random/);
  });

  it('does not mutate its rows (frozen input is read, never written)', () => {
    const rows = [
      row({ bridgeSlot: 0 }),
      completedOk({ bridgeSlot: 1 }),
      terminal('cancelled'),
    ].map((r) => Object.freeze({ ...r, submittedAt: Object.freeze(r.submittedAt) }));
    const frozen = Object.freeze([...rows]);
    for (const marker of MARKERS) {
      expect(() => decide(frozen as unknown as MatchRow[], { marker })).not.toThrow();
    }
  });

  it('reads the clock only through its `now` argument', () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2020-01-01T00:00:00.000Z'));
      const early = decide([completedOk({ deliveredAgoMs: 14 * MIN })]);
      jest.setSystemTime(new Date('2040-01-01T00:00:00.000Z'));
      const late = decide([completedOk({ deliveredAgoMs: 14 * MIN })]);
      expect([early.action, late.action]).toEqual(['redeliver', 'redeliver']);
    } finally {
      jest.useRealTimers();
    }
  });
});
