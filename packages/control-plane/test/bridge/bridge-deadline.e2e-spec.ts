// add-bridge-fallback task 13.3: the per-attempt deadline end to end, over the real batch surface,
// bridge and poller. The lane alone cancels an attempt at its deadline and keeps its claim; the
// turn waits for the provider's own end before it hops; a result that lands first is the turn's
// answer; a cancel that cannot be sent safely is not sent; and a final attempt cut at the turn's
// deadline reads as an expiry.
import type { BatchJobRow } from '@polyrouter/shared/server';
import type { App } from 'supertest/types';
import { bridgedCustomId } from '../../src/batch/bridged-outcome';
import {
  BRIDGE_RUNTIME,
  bridgeConfigSchema,
  resolveBridgeRuntime,
  type BridgeRuntime,
} from '../../src/bridge/bridge.config';
import { batchExpired } from '../../src/proxy/proxy-errors';
import { completeStubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import { errorBody, idOf, untilTerminal } from './delivery-support';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  bridgeTenant,
  eventually,
  jobOf,
  jobsOf,
  post,
  rawCall,
  runtime,
  stubOf,
  sweepAll,
  wire,
  type Protocol,
  type RawCall,
} from './support';
import {
  addWalkTier,
  attemptNo,
  failItem,
  heldCall,
  quickWaiters,
  succeed,
  type WalkTier,
} from './walk-support';

const HOUR = 3_600_000;

const answerOf = (jobId: string): string => `Hello ${bridgedCustomId(jobId)}`;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Makes an attempt overdue: its submission (and so the turn's start, for attempt 1) moves back,
 * and its stored deadline is past. */
const overdue = (h: BatchHarness, id: string, ageMs = 3 * HOUR): Promise<unknown> =>
  h.pool.query(
    `UPDATE batch_job SET submitted_at = submitted_at - ($2::double precision * interval '1 millisecond'),
       bridge_deadline_at = now() - interval '1 second' WHERE id = $1`,
    [id, ageMs],
  );

describe('the per-attempt deadline end to end (add-bridge-fallback task 13.3)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  let saved: BridgeRuntime;

  const bridgeRt = (): Mutable<BridgeRuntime> => h.app.get<BridgeRuntime>(BRIDGE_RUNTIME);

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    quickWaiters(h);
    saved = { ...bridgeRt() };
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0,
         terminal_at = now(), bridge_hop_due_at = NULL, bridge_closed_at = COALESCE(bridge_closed_at, now())
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND (status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')
              OR bridge_hop_due_at IS NOT NULL)`,
      [userIds],
    );
    h.bridgeFailures.length = 0;
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    Object.assign(bridgeRt(), saved);
    jest.restoreAllMocks();
  });

  const track = (call: RawCall): RawCall => {
    open.push(call);
    return call;
  };

  const hold = (
    t: Tenant,
    tier: string,
    content: string,
    opts: { protocol?: Protocol; holdS?: number } = {},
  ): RawCall => track(heldCall(server, t, tier, { content, ...opts }));

  const walkOn = async (
    label: string,
    shapes: ReadonlyArray<{ shape: 'or' | 'ant' | 'oai'; marker?: string }>,
  ): Promise<{ t: Tenant; walk: WalkTier }> => {
    const t = await bridgeTenant(h, userIds, label);
    return { t, walk: await addWalkTier(h, t, label, shapes) };
  };

  /** The upstream cancels sent for this upstream job. */
  const cancelsOf = (upstreamId: string): number =>
    h.stub.requests.filter((r) => r.path.includes(`/${upstreamId}/cancel`)).length;

  const trailOf = async (
    t: Tenant,
    jobId: string,
  ): Promise<{ status: string; billed: boolean; error_kind: string | null; trail: string[] }> => {
    const [row] = (
      await h.pool.query<{
        status: string;
        billed: boolean;
        cost: number | null;
        error_kind: string | null;
        attempt_failures: Array<{ kind: string }> | null;
      }>(
        'SELECT status, billed, cost, error_kind, attempt_failures FROM request_log WHERE owner_user_id = $1 AND batch_id = $2',
        [t.userId, jobId],
      )
    ).rows;
    return {
      status: row!.status,
      billed: row!.billed,
      error_kind: row!.error_kind,
      trail: (row!.attempt_failures ?? []).map((f) => f.kind),
    };
  };

  it('cancels an attempt past its deadline, keeps its claim and hops only once the upstream confirms', async () => {
    const { t, walk } = await walkOn('d-cut', [{ shape: 'or' }, { shape: 'oai' }]);
    const call = hold(t, walk.tier, 'cut me');
    const a = await attemptNo(h, t, 1);
    const upstream = await stubOf(h, t, a.id);
    await overdue(h, a.id);
    await sweepAll(h);
    expect(cancelsOf(upstream.id)).toBeGreaterThan(0);
    expect(await jobOf(h, t, a.id)).toMatchObject({
      status: 'cancelling',
      cancelRequested: false,
      bridgeClosedAt: null,
      bridgeHopDueAt: null,
    });
    // A poll that reports it still running resets the status: the cancel is issued again.
    const sent = cancelsOf(upstream.id);
    upstream.status = 'in_progress';
    await sweepAll(h);
    await sweepAll(h);
    expect(cancelsOf(upstream.id)).toBeGreaterThan(sent);
    expect(await jobsOf(h, t)).toHaveLength(1);
    // A matching request attaches and waits; the cut is never read as the owner's cancel.
    const attached = await hold(t, walk.tier, 'cut me', { holdS: 2 }).done;
    expect(attached.status).toBe(429);
    expect(errorBody(attached, 'openai').code).toBe('batch_pending');
    upstream.status = 'cancelled';
    const cut = await untilTerminal(h, t, a.id);
    expect(cut).toMatchObject({ status: 'cancelled', errorKind: 'bridge_deadline' });
    const b = await attemptNo(h, t, 2);
    expect(b.bridgeTurnId).toBe(a.id);
    await succeed(h, t, b.id);
    const res = await call.done;
    expect(res.status).toBe(200);
    expect(res.text).toContain(answerOf(b.id));
    // The cut attempt is a trail entry, billed nothing: no ledger row.
    expect(await trailOf(t, b.id)).toMatchObject({ trail: ['bridge_deadline'] });
    const ledger = await h.pool.query('SELECT 1 FROM request_attempt WHERE owner_user_id = $1', [
      t.userId,
    ]);
    expect(ledger.rowCount).toBe(0);
    expect((await jobOf(h, t, a.id)).settledCostMicros).toBe(0);
  }, 60_000);

  it.each(['failed', 'expired'] as const)(
    'keeps its own kind for an attempt the upstream ended %s just after its deadline',
    async (status) => {
      const { t, walk } = await walkOn(`d-${status}`, [{ shape: 'or' }, { shape: 'oai' }]);
      const call = hold(t, walk.tier, status);
      const a = await attemptNo(h, t, 1);
      await overdue(h, a.id);
      (await stubOf(h, t, a.id)).status = status;
      const ended = await untilTerminal(h, t, a.id);
      expect(ended.status).toBe(status);
      expect(ended.errorKind).not.toBe('bridge_deadline');
      const b = await attemptNo(h, t, 2);
      await succeed(h, t, b.id);
      expect((await call.done).status).toBe(200);
    },
    60_000,
  );

  it('delivers a result that beats the cancel: billed, no hop, the claim kept for redelivery', async () => {
    const { t, walk } = await walkOn('d-beat', [{ shape: 'ant' }, { shape: 'or' }]);
    const left = await post(
      server,
      t,
      'openai',
      wire('openai', walk.tier, { messages: [{ role: 'user', content: 'beat it' }] }),
      SUBMISSION_HOLD,
    );
    expect(left.status).toBe(429);
    const a = await attemptNo(h, t, 1);
    await overdue(h, a.id);
    await sweepAll(h);
    expect((await jobOf(h, t, a.id)).status).toBe('cancelling');
    completeStubBatch(await stubOf(h, t, a.id), { status: 'cancelled' });
    const done = await untilTerminal(h, t, a.id);
    expect(done).toMatchObject({
      status: 'cancelled',
      cancelRequested: false,
      completedCount: 1,
      errorKind: null,
      bridgeHopDueAt: null,
      bridgeClosedAt: null,
    });
    expect(done.settledCostMicros).toBeGreaterThan(0);
    expect(await trailOf(t, a.id)).toMatchObject({ status: 'success', billed: true });
    const first = await hold(t, walk.tier, 'beat it').done;
    expect(first.status).toBe(200);
    expect(first.text).toContain(answerOf(a.id));
    const again = await hold(t, walk.tier, 'beat it').done;
    expect(again.text).toBe(first.text);
    expect(await jobsOf(h, t)).toHaveLength(1);
  }, 60_000);

  it('waits for the provider however long its cancel takes, and encodes no cancel latency', async () => {
    const { t, walk } = await walkOn('d-wait', [{ shape: 'or' }, { shape: 'oai' }]);
    hold(t, walk.tier, 'never confirms');
    const a = await attemptNo(h, t, 1);
    await overdue(h, a.id);
    for (let i = 0; i < 4; i += 1) {
      await sweepAll(h);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(await jobOf(h, t, a.id)).toMatchObject({
      status: 'cancelling',
      terminalAt: null,
      bridgeClosedAt: null,
      bridgeHopDueAt: null,
    });
    expect(await jobsOf(h, t)).toHaveLength(1);
    const knobs = Object.keys(resolveBridgeRuntime(bridgeConfigSchema.parse({})));
    expect(knobs.filter((k) => /cancel/i.test(k))).toEqual([]);
  }, 60_000);

  it('sends no cancel for an attempt with no upstream id, which falls to the claim release', async () => {
    const { t, walk } = await walkOn('d-noid', [
      { shape: 'oai', marker: 'createlost' },
      { shape: 'or' },
    ]);
    const requestsBefore = h.stub.requests.length;
    hold(t, walk.tier, 'no upstream id');
    const a = await eventually(async () => (await jobsOf(h, t))[0] ?? null, 'the claim');
    // Past the grace a create may still be running in.
    await overdue(h, a.id, 150_000);
    for (let i = 0; i < 3; i += 1) await sweepAll(h);
    expect(await jobOf(h, t, a.id)).toMatchObject({
      status: 'submission_unknown',
      upstreamBatchId: null,
      bridgeClosedAt: null,
    });
    await overdue(h, a.id, runtime.submissionUnknownMs);
    await sweepAll(h);
    expect((await jobOf(h, t, a.id)).bridgeClosedAt).not.toBeNull();
    expect(h.stub.requests.slice(requestsBefore).filter((r) => r.path.includes('/cancel'))).toEqual(
      [],
    );
  }, 60_000);

  it('sends no cancel for an id adopted by match whose echo has not verified', async () => {
    const { t, walk } = await walkOn('d-echo', [{ shape: 'or' }, { shape: 'oai' }]);
    hold(t, walk.tier, 'unverified echo');
    const a = await attemptNo(h, t, 1);
    const upstream = await stubOf(h, t, a.id);
    // The state a match adoption leaves: an id that may be a stranger's batch.
    await h.pool.query(`UPDATE batch_job SET bridge_echo_unverified = true WHERE id = $1`, [a.id]);
    await overdue(h, a.id);
    for (let i = 0; i < 3; i += 1) await sweepAll(h);
    expect(cancelsOf(upstream.id)).toBe(0);
    expect(upstream.cancel_initiated).toBe(false);
    const row = await jobOf(h, t, a.id);
    expect(row.status).not.toBe('cancelling');
    expect(row.cancelRequested).toBe(false);
    expect(await jobsOf(h, t)).toHaveLength(1);
  }, 60_000);

  describe.each(PROTOCOLS)('a final attempt cut at the turn’s deadline (%s)', (protocol) => {
    it('closes its claim at once, reads as an expiry and announces the deadline', async () => {
      const { t, walk } = await walkOn(`d-final-${protocol[0]!}`, [
        { shape: 'or' },
        { shape: 'oai' },
      ]);
      const call = hold(t, walk.tier, 'to the end', { protocol });
      const a = await attemptNo(h, t, 1);
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      // The turn's total has passed: attempt 1's start moves back, and the final attempt's
      // stored deadline, which is the turn's, is past.
      await h.pool.query(
        `UPDATE batch_job SET submitted_at = submitted_at - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
        [a.id, runtime.turnTotalMs],
      );
      await h.pool.query(
        `UPDATE batch_job SET bridge_deadline_at = now() - interval '1 second' WHERE id = $1`,
        [b.id],
      );
      await sweepAll(h);
      (await stubOf(h, t, b.id)).status = 'cancelled';
      const cut = await untilTerminal(h, t, b.id);
      expect(cut).toMatchObject({
        status: 'cancelled',
        errorKind: 'bridge_deadline',
        bridgeHopDueAt: null,
      });
      expect(cut.bridgeClosedAt).not.toBeNull();
      const res = await call.done;
      const expired = batchExpired(runtime.retryAfterS);
      expect(res.status).toBe(504);
      expect(res.headers['x-should-retry']).toBe('true');
      expect(res.headers['retry-after']).toBe(String(runtime.retryAfterS));
      expect(idOf(res)).toBe(a.id);
      expect(errorBody(res, protocol).message).toBe(expired.message);
      if (protocol === 'openai') expect(errorBody(res, protocol).code).toBe('batch_expired');
      else {
        expect((JSON.parse(res.text) as { error: { type: string } }).error.type).toBe('api_error');
      }
      expect(await trailOf(t, b.id)).toMatchObject({
        status: 'error',
        billed: false,
        error_kind: 'bridge_deadline',
        trail: ['rate_limit'],
      });
      await eventually(() => h.bridgeFailures.length > 0, 'the announcement');
      expect(h.bridgeFailures.map((f) => f.reason)).toEqual(['deadline']);
    }, 60_000);
  });

  it('computes each deadline at submission, from the tier’s value then, and never rewrites it', async () => {
    const { t, walk } = await walkOn('d-computed', [
      { shape: 'or' },
      { shape: 'or' },
      { shape: 'or' },
    ]);
    await h.port.tiers.update(t.principal, walk.tierId, { bridgeAttemptDeadlineMs: 2 * HOUR });
    hold(t, walk.tier, 'deadlines');
    const a = await attemptNo(h, t, 1);
    const after = (row: BatchJobRow): number =>
      row.bridgeDeadlineAt!.getTime() - row.submittedAt.getTime();
    expect(after(a)).toBeCloseTo(2 * HOUR, -3);
    // A later change applies to later submissions only.
    await h.port.tiers.update(t.principal, walk.tierId, { bridgeAttemptDeadlineMs: 5 * HOUR });
    await failItem(h, t, a.id, 429);
    const b = await attemptNo(h, t, 2);
    expect(after(b)).toBeCloseTo(5 * HOUR, -3);
    bridgeRt().turnTotalMs = 48 * HOUR;
    expect((await jobOf(h, t, a.id)).bridgeDeadlineAt).toEqual(a.bridgeDeadlineAt);
    expect((await jobOf(h, t, b.id)).bridgeDeadlineAt).toEqual(b.bridgeDeadlineAt);
    bridgeRt().turnTotalMs = saved.turnTotalMs;
    await failItem(h, t, b.id, 429);
    // The final attempt runs to the turn's deadline.
    const c = await attemptNo(h, t, 3);
    expect(c.bridgeDeadlineAt!.getTime()).toBe(a.submittedAt.getTime() + runtime.turnTotalMs);
  }, 60_000);

  it('clamps a stored deadline above a lowered total to the turn’s deadline, never refusing it', async () => {
    const { t, walk } = await walkOn('d-clamp', [{ shape: 'or' }, { shape: 'or' }]);
    await h.pool.query(`UPDATE tier SET bridge_attempt_deadline_ms = $2 WHERE id = $1`, [
      walk.tierId,
      20 * HOUR,
    ]);
    bridgeRt().turnTotalMs = 12 * HOUR;
    const left = await post(
      server,
      t,
      'openai',
      wire('openai', walk.tier, { messages: [{ role: 'user', content: 'clamped' }] }),
      SUBMISSION_HOLD,
    );
    expect(left.status).toBe(429);
    const a = await attemptNo(h, t, 1);
    expect(a.bridgeDeadlineAt!.getTime() - a.submittedAt.getTime()).toBeCloseTo(12 * HOUR, -3);
  }, 60_000);
});

describe('shutdown cancels no attempt, and a restarted poller resumes the cancel (add-bridge-fallback task 13.3)', () => {
  it('leaves an overdue attempt running at drain and cancels it from the next instance', async () => {
    const first = await createBatchHarness({ withBridge: true, withPoller: true });
    await first.app.listen(0, '127.0.0.1');
    const userIds: string[] = [];
    let second: BatchHarness | undefined;
    let closed = false;
    try {
      const t = await bridgeTenant(first, userIds, 'd-drain');
      const walk = await addWalkTier(first, t, 'd-drain', [{ shape: 'or' }, { shape: 'or' }]);
      const call = rawCall(first.app.getHttpServer(), t, 'openai', wire('openai', walk.tier), {
        'x-polyrouter-bridge-hold': '40',
      });
      const a = await attemptNo(first, t, 1);
      const upstream = await stubOf(first, t, a.id);
      await overdue(first, a.id);
      closed = true;
      await first.app.close();
      expect((await call.done).status).toBe(503);
      expect(upstream.cancel_initiated).toBe(false);
      const kept = await first.pool.query(
        `SELECT status, cancel_requested, bridge_closed_at FROM batch_job WHERE id = $1`,
        [a.id],
      );
      expect(kept.rows[0]).toMatchObject({ cancel_requested: false, bridge_closed_at: null });
      expect((kept.rows[0] as { status: string }).status).not.toBe('cancelling');

      second = await createBatchHarness({ withBridge: true, withPoller: true });
      await sweepAll(second);
      expect(upstream.cancel_initiated).toBe(true);
      expect((await jobOf(second, t, a.id)).status).toBe('cancelling');
      expect(await jobsOf(second, t)).toHaveLength(1);
    } finally {
      if (userIds.length > 0) {
        await first.pool.query('DELETE FROM "user" WHERE id = ANY($1)', [userIds]);
      }
      if (!closed) await first.app.close();
      if (second !== undefined) await second.close([]);
      await first.pool.end();
      await first.stub.close();
    }
  }, 120_000);
});
