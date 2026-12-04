// fix-openrouter-batch-visibility-lag tasks 7.3, 7.4 and 7.9, over the real batch surface, bridge
// and poller, against a stub that behaves as the 2026-12-03 live probes saw OpenRouter behave:
//
//  - the by-id status read of a job it has just accepted is a `404` for a few seconds, and
//  - a cancel of an organization without batch cancellation is refused `403`.
//
// A `404` inside the seam's declared visibility grace is "not visible yet": the job stays as it
// was, nothing hops, nothing is submitted twice. A refused deadline cancel leaves the attempt to
// the provider: it is never `cancelling`, never cut as `bridge_deadline`, never hopped.
import request from 'supertest';
import { bridgedCustomId } from '../../src/batch/bridged-outcome';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import { liveJob, untilTerminal } from './delivery-support';
import {
  PROTOCOLS,
  bridgeTenant,
  jobOf,
  jobsOf,
  pastVisibilityGrace,
  stubOf,
  sweepAll,
  type RawCall,
} from './support';
import {
  addWalkTier,
  attemptNo,
  heldCall,
  quickWaiters,
  succeed,
  type WalkTier,
} from './walk-support';
import type { App } from 'supertest/types';

const HOUR = 3_600_000;
/** Invisible for the whole test: far longer than any case here runs. */
const INVISIBLE_MS = 10 * 60_000;

const answerOf = (jobId: string): string => `Hello ${bridgedCustomId(jobId)}`;

describe('an OpenRouter bridged job and the probed lag and cancel refusal (fix-openrouter-batch-visibility-lag)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    quickWaiters(h);
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    // Earlier tests' jobs are ended, so a sweep here advances only this test's own.
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0,
         terminal_at = now(), bridge_hop_due_at = NULL, bridge_closed_at = COALESCE(bridge_closed_at, now())
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND (status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')
              OR bridge_hop_due_at IS NOT NULL)`,
      [userIds],
    );
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    h.stub.visibleAfterMs = 0;
    h.stub.cancelRefused = false;
    h.stub.heldCreates.release();
    jest.restoreAllMocks();
  });

  const walkOn = async (
    label: string,
    shapes: ReadonlyArray<{ shape: 'or' | 'ant' | 'oai' }>,
  ): Promise<{ t: Tenant; walk: WalkTier }> => {
    const t = await bridgeTenant(h, userIds, label);
    return { t, walk: await addWalkTier(h, t, label, shapes) };
  };

  const hold = (t: Tenant, tier: string, content: string): RawCall => {
    const call = heldCall(server, t, tier, { content });
    open.push(call);
    return call;
  };

  /** The status reads (`GET`, no cancel) the stub received for one upstream job. */
  const statusReads = (upstreamId: string): number =>
    h.stub.requests.filter(
      (r) => r.method === 'GET' && r.path.split('?')[0]!.endsWith(`/batches/${upstreamId}`),
    ).length;

  /** The cancels the stub received for one upstream job, refused or not. */
  const cancelsOf = (upstreamId: string): number =>
    h.stub.requests.filter(
      (r) => r.method === 'POST' && r.path.split('?')[0]!.endsWith(`/batches/${upstreamId}/cancel`),
    ).length;

  const requestLogRows = async (t: Tenant): Promise<number> =>
    Number(
      (
        await h.pool.query<{ n: string }>(
          'SELECT count(*) AS n FROM request_log WHERE owner_user_id = $1',
          [t.userId],
        )
      ).rows[0]!.n,
    );

  // --- 7.3 and 7.4: the status read lands inside the lag -----------------------------------

  it('does not fail a bridged job whose first status reads land in the lag: it delivers, once (task 7.3)', async () => {
    const { t, walk } = await walkOn('lag-deliver', [{ shape: 'or' }]);
    h.stub.visibleAfterMs = INVISIBLE_MS;
    const call = hold(t, walk.tier, 'inside the lag');
    const a = await attemptNo(h, t, 1);
    const upstream = await stubOf(h, t, a.id);

    for (let i = 0; i < 3; i += 1) await sweepAll(h);
    // The reads happened, each answered 404 by the stub, and none of them ended the job.
    expect(statusReads(upstream.id)).toBeGreaterThanOrEqual(1);
    const inside = await jobOf(h, t, a.id);
    expect(inside.errorKind).toBeNull();
    expect(['submitting', 'validating', 'in_progress']).toContain(inside.status);
    expect(inside.bridgeClosedAt).toBeNull();
    expect(await requestLogRows(t)).toBe(0);

    // The provider catches up and finishes.
    upstream.visibleAt = 0;
    await succeed(h, t, a.id);
    const res = await call.done;
    expect(res.status).toBe(200);
    expect(res.text).toContain(answerOf(a.id));
    expect(res.text).not.toContain('batch_failed');
    expect(await jobsOf(h, t)).toHaveLength(1);
    expect(await requestLogRows(t)).toBe(1);
  }, 60_000);

  it('takes no hop and submits no second job inside the lag, and the first job is the turn’s answer (task 7.4)', async () => {
    const { t, walk } = await walkOn('lag-walk', [{ shape: 'or' }, { shape: 'oai' }]);
    h.stub.visibleAfterMs = INVISIBLE_MS;
    const call = hold(t, walk.tier, 'walk inside the lag');
    const a = await attemptNo(h, t, 1);
    const upstream = await stubOf(h, t, a.id);
    const created = h.stub.batches.size;

    for (let i = 0; i < 3; i += 1) await sweepAll(h);
    expect(await jobsOf(h, t)).toHaveLength(1);
    expect(h.stub.batches.size).toBe(created);
    expect(await jobOf(h, t, a.id)).toMatchObject({
      errorKind: null,
      bridgeClosedAt: null,
      bridgeHopDueAt: null,
    });

    upstream.visibleAt = 0;
    await succeed(h, t, a.id);
    const res = await call.done;
    expect(res.status).toBe(200);
    expect(res.text).toContain(answerOf(a.id));
    expect(await jobsOf(h, t)).toHaveLength(1);
  }, 60_000);

  it('reads the same 404 as absence once the job is past its grace: submit_lost, and the walk hops (task 7.4, contrast)', async () => {
    const { t, walk } = await walkOn('lag-contrast', [{ shape: 'or' }, { shape: 'oai' }]);
    h.stub.visibleAfterMs = INVISIBLE_MS;
    const call = hold(t, walk.tier, 'contrast');
    const a = await attemptNo(h, t, 1);
    await sweepAll(h);
    expect((await jobOf(h, t, a.id)).errorKind).toBeNull();

    // A real wait of three minutes is not usable: the row is back-dated, the upstream still 404s.
    await pastVisibilityGrace(h, a.id);
    const ended = await untilTerminal(h, t, a.id);
    expect(ended).toMatchObject({ status: 'failed', errorKind: 'submit_lost' });
    const b = await attemptNo(h, t, 2);
    expect(b.bridgeEntryPosition).toBe(1);
    await succeed(h, t, b.id);
    const res = await call.done;
    expect(res.status).toBe(200);
    expect(res.text).toContain(answerOf(b.id));
  }, 60_000);

  // --- 7.9: a deadline cancel the provider refuses -----------------------------------------

  it('leaves an attempt the provider will not cancel to the provider: not cancelling, no cut, no hop, one cancel (task 7.9)', async () => {
    const { t, walk } = await walkOn('refused-deadline', [{ shape: 'or' }, { shape: 'oai' }]);
    h.stub.cancelRefused = true;
    const call = hold(t, walk.tier, 'refused deadline');
    const a = await attemptNo(h, t, 1);
    const upstream = await stubOf(h, t, a.id);
    // The attempt is past its deadline (and, by the 3 hours, past any visibility grace).
    await h.pool.query(
      `UPDATE batch_job SET submitted_at = submitted_at - ($2::double precision * interval '1 millisecond'),
         bridge_deadline_at = now() - interval '1 second' WHERE id = $1`,
      [a.id, 3 * HOUR],
    );

    for (let i = 0; i < 4; i += 1) await sweepAll(h);
    // The lane asked once; the refusal paused the asking, so the next polls did not repeat it.
    expect(cancelsOf(upstream.id)).toBe(1);
    const row = await jobOf(h, t, a.id);
    expect(row.status).not.toBe('cancelling');
    expect(row).toMatchObject({
      errorKind: null,
      cancelRequested: false,
      bridgeClosedAt: null,
      bridgeHopDueAt: null,
    });
    expect(await jobsOf(h, t)).toHaveLength(1);

    // The provider ends the attempt itself, and that is the turn's answer.
    await succeed(h, t, a.id);
    const res = await call.done;
    expect(res.status).toBe(200);
    expect(res.text).toContain(answerOf(a.id));
    expect(await jobsOf(h, t)).toHaveLength(1);
    expect((await jobOf(h, t, a.id)).errorKind).toBeNull();
  }, 60_000);

  // --- 7.7: the owner's cancel of a job whose provider refuses it --------------------------

  it.each(PROTOCOLS)(
    'answers the owner’s refused cancel 403 permission_error batch_cancel_refused in the job’s own protocol (%s), records nothing, and is a 404 to another tenant (task 7.7)',
    async (protocol) => {
      const t = await bridgeTenant(h, userIds, `cancel-refused-${protocol}`);
      const stranger = await bridgeTenant(h, userIds, `cancel-refused-other-${protocol}`);
      const j = await liveJob(h, server, t, `cancel-refused-${protocol}`, {
        protocol,
        shape: 'or',
      });
      h.stub.cancelRefused = true;

      const res = await request(server)
        .post(`/v1/batches/${j.job.id}/cancel`)
        .set('Authorization', `Bearer ${t.key}`);
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({
        type: 'permission_error',
        message: expect.stringMatching(/does not allow this batch to be cancelled/),
      });
      if (protocol === 'openai') expect(res.body.error.code).toBe('batch_cancel_refused');
      else expect(res.body.type).toBe('error');
      // The fixed message names no upstream words.
      expect(JSON.stringify(res.body)).not.toMatch(/organization|not enabled/i);

      // The owner's refused cancel recorded nothing and left the claim open.
      expect(await jobOf(h, t, j.job.id)).toMatchObject({
        cancelRequested: false,
        bridgeClosedAt: null,
      });
      expect((await jobOf(h, t, j.job.id)).status).not.toBe('cancelling');
      expect(cancelsOf(j.upstream.id)).toBe(1);

      // Another tenant's cancel of the same id is a 404 and reaches no upstream.
      const foreign = await request(server)
        .post(`/v1/batches/${j.job.id}/cancel`)
        .set('Authorization', `Bearer ${stranger.key}`);
      expect(foreign.status).toBe(404);
      expect(cancelsOf(j.upstream.id)).toBe(1);
    },
    60_000,
  );
});
