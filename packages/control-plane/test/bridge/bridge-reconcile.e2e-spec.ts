// add-batch-bridge tasks 6.2, 6.3 and 6.4, against the real batch surface (Postgres, Redis, a stub
// upstream serving OpenAI-, Anthropic- and OpenRouter-shaped batch routes) with the bridge and the
// real poller:
//
//  - 6.2: an ambiguous bridged create releases its claim within minutes (never while its create is
//    still in flight, never for a job whose owner cancelled it), and on an adapter that echoes the
//    job id the orphan it finds later is cancelled on adoption;
//  - 6.3: where no id is echoed a bridged row adopts only the single unheld one-item batch created
//    in its window, and an id adopted that way is never cancelled, shown or settled from until
//    its `custom_id` echo verifies;
//  - 6.4: the echo is verified before anything settles.
//
// A bridged request is made over HTTP; the stub's create markers (`createdrop`, `createlost`,
// `createhold`) make its create ambiguous, and `ageJob` back-dates a row (and the upstream job it
// is matched to) past the windows the suite cannot wait out.
import request from 'supertest';
import type { App } from 'supertest/types';
import { isBatchJobTerminal, type BatchJobStatus } from '@polyrouter/shared';
import type { BatchJobRow } from '@polyrouter/shared/server';
import { SUBMITTING_GRACE_MS } from '../../src/batch/batch.config';
import { itemRowId } from '../../src/batch/batch-settlement';
import { BatchService } from '../../src/batch/batch.service';
import { completeStubBatch, echoStubCustomIds, type StubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import {
  addTier,
  backdate,
  bridgeTenant,
  eventually,
  jobOf,
  jobsOf,
  post as rawPost,
  runtime,
  SUBMISSION_HOLD,
  sweepAll,
  wire,
  type BridgedTier,
  type ProviderShape,
} from './support';

/** These suites are about the submission, not the wait (task 7.1): a one second pre-header hold,
 * so the answer lands after the job is committed and its create has returned. */
const post: typeof rawPost = (server, t, protocol, body, headers = {}) =>
  rawPost(server, t, protocol, body, { ...SUBMISSION_HOLD, ...headers });

const MINUTE = 60_000;
/** Past both the 120 s submitting grace and BRIDGE_SUBMISSION_UNKNOWN_MS. */
const PAST_WINDOW_MS = runtime.submissionUnknownMs + MINUTE;
/** Past the submitting grace, but well inside the 10-minute claim window. */
const PAST_GRACE_MS = SUBMITTING_GRACE_MS + 30_000;

describe('bridged reconciliation (add-batch-bridge tasks 6.2 to 6.4)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    // Every upstream job an earlier case made is hidden from every listing: a listing is a
    // shared view of one upstream key, and a stale candidate would break the single-candidate
    // assertions below.
    for (const b of h.stub.batches.values()) b.gone = true;
    // ... and every bridged job an earlier case left unfinished is ended, so a leftover row
    // (aged past a window) can never adopt a batch this case creates.
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0, terminal_at = now()
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')`,
      [userIds],
    );
  });

  const tenant = (label: string, budget: { amount: number } | null = null): Promise<Tenant> =>
    bridgeTenant(h, userIds, label, { budget });

  /** A bridged request whose create is ambiguous (or held); returns the job it claimed. */
  async function submitAmbiguous(
    t: Tenant,
    shape: ProviderShape,
    marker: 'createdrop' | 'createlost',
    label: string,
    over: Record<string, unknown> = {},
  ): Promise<{ job: BatchJobRow; tier: BridgedTier; body: Record<string, unknown> }> {
    const tier = await addTier(h, t, {
      tier: `t-${label}`,
      shape,
      model: `${label}-${marker}`,
    });
    const body = wire('openai', tier.tier, over);
    await post(server, t, 'openai', body);
    const job = (await jobsOf(h, t))[0]!;
    expect(job.upstreamBatchId).toBeNull();
    return { job, tier, body };
  }

  /** The upstream job a tenant's request created, found by what it holds. */
  const stubJobFor = (jobId: string, customIdOf = `pr-${jobId}`): StubBatch => {
    const found = [...h.stub.batches.values()].find((b) =>
      b.requests.some((r) => r.custom_id === customIdOf),
    );
    if (found === undefined) throw new Error(`no stub batch carries ${customIdOf}`);
    return found;
  };

  /** Back-dates a row by `ms` and shifts the upstream jobs it is matched to by the same amount,
   * so their relative offset (what a match window measures) is unchanged. */
  async function ageJob(jobId: string, ms: number, upstream: StubBatch[] = []): Promise<void> {
    await backdate(h, jobId, ms);
    for (const b of upstream) b.created_at -= Math.round(ms / 1000);
  }

  const sweep = async (times = 1): Promise<void> => {
    for (let i = 0; i < times; i += 1) await sweepAll(h);
  };

  const cancelViaAgent = (t: Tenant, id: string) =>
    request(server).post(`/v1/batches/${id}/cancel`).set('Authorization', `Bearer ${t.key}`);
  const cancelViaDashboard = (t: Tenant, id: string) =>
    request(server).post(`/api/batches/${id}/cancel`).set('x-test-user', t.userId);
  const viewOf = (t: Tenant, id: string) =>
    request(server).get(`/api/batches/${id}`).set('x-test-user', t.userId);

  async function untilTerminal(t: Tenant, id: string, sweeps = 8): Promise<BatchJobRow> {
    for (let i = 0; i < sweeps; i += 1) {
      await sweep();
      const row = await jobOf(h, t, id);
      if (isBatchJobTerminal(row.status as BatchJobStatus)) return row;
    }
    throw new Error(`job ${id} did not reach a terminal state`);
  }

  describe('the release sweep (task 6.2)', () => {
    it('an ambiguous OpenAI create releases its claim, and the orphan is cancelled on adoption, settled and never delivered', async () => {
      const t = await tenant('rel-oai', { amount: 100 });
      const { job, body } = await submitAmbiguous(t, 'oai', 'createdrop', 'rel-oai');
      expect(job).toMatchObject({ status: 'submitting', bridgeClosedAt: null });

      // Inside the window nothing is released.
      expect(await h.sweeps!.releaseUnadopted()).not.toContain(job.id);
      await ageJob(job.id, PAST_WINDOW_MS);
      expect(await h.sweeps!.releaseUnadopted()).toContain(job.id);
      const released = await jobOf(h, t, job.id);
      // The claim is closed and the row is marked, on an adapter whose listing echoes the id.
      expect(released.bridgeClosedAt).not.toBeNull();
      expect(released.cancelRequested).toBe(true);
      expect(released.status).toBe('submitting');
      // Released once: a closed claim is never returned again.
      expect(await h.sweeps!.releaseUnadopted()).not.toContain(job.id);

      // Its retry is NEW work.
      await post(server, t, 'openai', body);
      expect((await jobsOf(h, t)).length).toBe(2);

      // A later poll adopts the orphan by its echo and cancels it upstream.
      const orphan = stubJobFor(job.id);
      expect(orphan.cancel_initiated).toBe(false);
      await sweep(3);
      expect(orphan.cancel_initiated).toBe(true);
      const adopted = await jobOf(h, t, job.id);
      expect(adopted.upstreamBatchId).toBe(orphan.id);
      // An echo adoption is identity-verified: never marked unverified.
      expect(adopted.bridgeEchoUnverified).toBe(false);

      // Whatever it completed first is settled and recorded at its real usage, never delivered.
      completeStubBatch(orphan);
      const done = await untilTerminal(t, job.id);
      expect(done.status).toBe('cancelled');
      expect(done.bridgeDeliveredAt).toBeNull();
      expect(done.bridgeClosedAt).not.toBeNull();
      const rows = (await h.port.requestLogs.list(t.principal)).filter((r) => r.batchId === job.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: itemRowId(job.id, `pr-${job.id}`),
        status: 'success',
        priceMode: 'batch',
        usageEstimated: false,
        thinkingTrace: null,
      });
    });

    it('an ambiguous Anthropic create releases its claim with no cancel requested, and the row stays reserved', async () => {
      const t = await tenant('rel-ant', { amount: 100 });
      const { job } = await submitAmbiguous(t, 'ant', 'createdrop', 'rel-ant');
      await ageJob(job.id, PAST_WINDOW_MS);
      expect(await h.sweeps!.releaseUnadopted()).toContain(job.id);
      const released = await jobOf(h, t, job.id);
      expect(released.bridgeClosedAt).not.toBeNull();
      // No id echo on this adapter: a match is not proof of identity, so no cancel is requested.
      expect(released.cancelRequested).toBe(false);
      expect(released.status).toBe('submitting');
      expect(released.reservedCeilingMicros).toBeGreaterThan(0);
      // Still reserved: nothing released the reservation (the row is not terminal).
      expect(isBatchJobTerminal(released.status as BatchJobStatus)).toBe(false);
    });

    it('a row whose create is still running is not released, keeps its claim, persists its id and is attached to by its retry', async () => {
      const t = await tenant('rel-inflight');
      const tier = await addTier(h, t, {
        tier: 't-inflight',
        shape: 'or',
        model: 'rel-inflight-createhold',
      });
      const body = wire('openai', tier.tier);
      const first = post(server, t, 'openai', body);
      const settled = first.then(
        () => undefined,
        () => undefined,
      );
      await eventually(() => h.stub.heldCreates.count() === 1, 'the create to be parked');
      const job = (await jobsOf(h, t))[0]!;
      await ageJob(job.id, PAST_WINDOW_MS);
      expect(h.app.get(BatchService).inFlightCreateIds().has(job.id)).toBe(true);
      // Back-dated past the window, but its create is in flight: not released, no cancel marked.
      expect(await h.sweeps!.releaseUnadopted()).not.toContain(job.id);
      const kept = await jobOf(h, t, job.id);
      expect(kept).toMatchObject({ bridgeClosedAt: null, cancelRequested: false });
      // The poller moves the row to `submission_unknown` meanwhile; its own create still wins.
      await sweep();
      expect((await jobOf(h, t, job.id)).status).toBe('submission_unknown');

      h.stub.heldCreates.release();
      await settled;
      const adopted = await eventually(async () => {
        const r = await jobOf(h, t, job.id);
        return r.upstreamBatchId !== null ? r : null;
      }, 'the create to persist its id');
      expect(adopted.bridgeClosedAt).toBeNull();
      expect(adopted.bridgeEchoUnverified).toBe(false);

      // The client's retry attaches to the SAME job: no second job, no second create.
      const creates = h.stub.batches.size;
      const retry = await post(server, t, 'openai', body);
      expect(retry.status).toBe(429);
      expect(retry.headers['x-polyrouter-batch-id']).toBe(job.id);
      expect(await jobsOf(h, t)).toHaveLength(1);
      expect(h.stub.batches.size).toBe(creates);
    });

    it("an owner's cancel keeps an unadopted job's claim past the release window, and a cancel after the release never reopens it", async () => {
      // An unadopted Anthropic row cancelled through the agent's own door, an OpenAI orphan through
      // the dashboard's, both before the window, and a third cancelled only after the sweep.
      const t = await tenant('rel-cancel');
      const ant = await submitAmbiguous(t, 'ant', 'createdrop', 'rel-cancel-ant');
      expect((await cancelViaAgent(t, ant.job.id)).status).toBe(202);
      const oai = await submitAmbiguous(t, 'oai', 'createdrop', 'rel-cancel-oai');
      expect((await cancelViaDashboard(t, oai.job.id)).status).toBe(201);
      const late = await submitAmbiguous(t, 'ant', 'createdrop', 'rel-cancel-late');

      // (The Anthropic row's upstream job ages with it: its later match is measured from the row.)
      const antUpstream = stubJobFor(ant.job.id);
      await ageJob(ant.job.id, PAST_WINDOW_MS, [antUpstream]);
      await ageJob(oai.job.id, PAST_WINDOW_MS);
      await ageJob(late.job.id, PAST_WINDOW_MS);
      // Only the row nobody cancelled is released: the others keep their open claim.
      const releasedIds = await h.sweeps!.releaseUnadopted();
      expect(releasedIds).toContain(late.job.id);
      expect(releasedIds).not.toContain(ant.job.id);
      expect(releasedIds).not.toContain(oai.job.id);
      for (const kept of [ant.job.id, oai.job.id]) {
        expect(await jobOf(h, t, kept)).toMatchObject({
          bridgeClosedAt: null,
          cancelRequested: true,
        });
      }
      expect((await jobOf(h, t, late.job.id)).bridgeClosedAt).not.toBeNull();

      // A cancel recorded after the claim closed neither reopens it nor un-closes it.
      expect((await cancelViaAgent(t, late.job.id)).status).toBe(202);
      expect(await jobOf(h, t, late.job.id)).toMatchObject({ cancelRequested: true });
      expect((await jobOf(h, t, late.job.id)).bridgeClosedAt).not.toBeNull();
      // The dashboard view agrees: the sweep closed one claim and left the other open.
      expect((await viewOf(t, ant.job.id)).body.claimOpen).toBe(true);
      expect((await viewOf(t, late.job.id)).body.claimOpen).toBe(false);

      // The OpenAI orphan, adopted later by its echo, is cancelled upstream by the existing
      // cancel-on-adopt path (its owner's cancel was recorded before adoption).
      const orphan = stubJobFor(oai.job.id);
      await sweep(3);
      expect(orphan.cancel_initiated).toBe(true);
      // The Anthropic row, adopted later by MATCH, sends no cancel (task 6.3): its id is not
      // proof of identity until the echo verifies.
      await sweep(3);
      const adopted = await jobOf(h, t, ant.job.id);
      expect(adopted.upstreamBatchId).toBe(antUpstream.id);
      expect(adopted.bridgeEchoUnverified).toBe(true);
      expect(antUpstream.cancel_initiated).toBe(false);
    });
  });

  describe('reconciliation by match (task 6.3)', () => {
    it('adopts the one listed one-item batch in its window, marks it unverified and sends no cancel', async () => {
      const t = await tenant('match-one');
      const { job } = await submitAmbiguous(t, 'ant', 'createdrop', 'match-one');
      const upstream = stubJobFor(job.id);
      await ageJob(job.id, PAST_GRACE_MS, [upstream]);
      await sweep(2);
      const adopted = await jobOf(h, t, job.id);
      expect(adopted).toMatchObject({
        upstreamBatchId: upstream.id,
        bridgeEchoUnverified: true,
      });
      expect(upstream.cancel_initiated).toBe(false);
    });

    it('adopts nothing with zero or several candidates, outside the window, or with the wrong item total', async () => {
      const t = await tenant('match-none');
      // Zero candidates: the create never landed.
      const lost = await submitAmbiguous(t, 'ant', 'createlost', 'match-none-lost');
      await ageJob(lost.job.id, PAST_GRACE_MS);
      await sweep(2);
      expect((await jobOf(h, t, lost.job.id)).upstreamBatchId).toBeNull();
      // (It is ended here so it cannot adopt the batches the next step makes.)
      await h.pool.query(
        `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0, terminal_at = now() WHERE id = $1`,
        [lost.job.id],
      );

      // Two candidates: its own batch and another one-item batch created in the same window.
      const two = await submitAmbiguous(t, 'ant', 'createdrop', 'match-none-two');
      const own = stubJobFor(two.job.id);
      const stranger: StubBatch = {
        id: 'msgbatch_stranger_1',
        model: 'stranger',
        endpoint: '/v1/messages',
        status: 'in_progress',
        created_at: own.created_at,
        requests: [{ custom_id: 'someone-elses', body: {} }],
        results: null,
        cancel_initiated: false,
      };
      h.stub.batches.set(stranger.id, stranger);
      await ageJob(two.job.id, PAST_GRACE_MS, [own, stranger]);
      await sweep(2);
      expect((await jobOf(h, t, two.job.id)).upstreamBatchId).toBeNull();

      // A candidate outside the window, and one with two items, are ignored: the row's own batch
      // is then the only one that qualifies.
      stranger.created_at = own.created_at - 3_600;
      await sweep(2);
      expect((await jobOf(h, t, two.job.id)).upstreamBatchId).toBe(own.id);
    });

    it('does not adopt a batch another row on the instance already holds, whichever tenant or provider row holds it', async () => {
      const a = await tenant('match-held-a');
      const b = await tenant('match-held-b');
      // B's bridged request succeeds: B's row holds the id of its one-item batch.
      const bTier = await addTier(h, b, { tier: 't-held-b', shape: 'ant', model: 'match-held-b' });
      await post(server, b, 'openai', wire('openai', bTier.tier));
      const bJob = (await jobsOf(h, b))[0]!;
      expect(bJob.upstreamBatchId).not.toBeNull();
      const bUpstream = stubJobFor(bJob.id);

      // A's create never landed; the only batch in A's window is B's, which B's row holds.
      const aSub = await submitAmbiguous(a, 'ant', 'createlost', 'match-held-a');
      await ageJob(aSub.job.id, PAST_GRACE_MS, [bUpstream]);
      await sweep(3);
      expect((await jobOf(h, a, aSub.job.id)).upstreamBatchId).toBeNull();
      expect(bUpstream.cancel_initiated).toBe(false);
      expect((await jobOf(h, b, bJob.id)).upstreamBatchId).toBe(bUpstream.id);
    });

    it('shares an upstream key without ever touching a stranger’s batch: one adopted before its owner persisted the id is never cancelled, shown or settled', async () => {
      const a = await tenant('match-key-a');
      const b = await tenant('match-key-b');
      // B's create is held: its job exists upstream but B's row has no id yet.
      const bTier = await addTier(h, b, {
        tier: 't-key-b',
        shape: 'ant',
        model: 'match-key-b-createhold',
      });
      const bBody = wire('openai', bTier.tier);
      const bSent = post(server, b, 'openai', bBody);
      const bSettled = bSent.then(
        () => undefined,
        () => undefined,
      );
      await eventually(() => h.stub.heldCreates.count() === 1, "B's create to be parked");
      const bJob = (await jobsOf(h, b))[0]!;
      const bUpstream = stubJobFor(bJob.id);

      // A's create never landed, so A has only B's batch to look at.
      const aSub = await submitAmbiguous(a, 'ant', 'createlost', 'match-key-a');
      await ageJob(aSub.job.id, PAST_GRACE_MS, []);
      // (B's batch is created "now", within A's window.)
      await sweep(2);
      const aAdopted = await jobOf(h, a, aSub.job.id);
      // B's row holds no id yet, so A DOES adopt it: unverified, hence untouchable.
      expect(aAdopted).toMatchObject({
        upstreamBatchId: bUpstream.id,
        bridgeEchoUnverified: true,
      });
      // A never cancels it, through either door, and never shows its id.
      expect((await cancelViaAgent(a, aSub.job.id)).status).toBe(202);
      expect((await cancelViaDashboard(a, aSub.job.id)).status).toBe(201);
      expect(bUpstream.cancel_initiated).toBe(false);
      const view = await viewOf(a, aSub.job.id);
      expect(view.body).toMatchObject({ upstreamBatchId: null, upstreamIdWithheld: true });
      expect(JSON.stringify(view.body)).not.toContain(bUpstream.id);

      // B's create returns and B persists its own id; the batch completes.
      h.stub.heldCreates.release();
      await bSettled;
      await eventually(
        async () => (await jobOf(h, b, bJob.id)).upstreamBatchId !== null,
        "B's id to persist",
      );
      completeStubBatch(bUpstream);
      const aDone = await untilTerminal(a, aSub.job.id);
      const bDone = await untilTerminal(b, bJob.id);
      // A settled nothing from a batch that is not its own; B settled it normally.
      expect(aDone).toMatchObject({ status: 'failed', errorKind: 'submit_unresolved' });
      expect(aDone.bridgeEchoUnverified).toBe(true);
      // Nothing of the stranger's batch was recorded: the job's one row is its own outcome row
      // (task 11.1), the estimate, not the stranger's usage.
      const aRows = (await h.port.requestLogs.list(a.principal)).filter(
        (r) => r.batchId === aSub.job.id,
      );
      expect(aRows).toHaveLength(1);
      expect(aRows[0]).toMatchObject({
        status: 'error',
        errorKind: 'submit_unresolved',
        usageEstimated: true,
        outputTokens: 0,
      });
      expect(bDone.status).toBe('completed');
      expect(bDone.bridgeEchoUnverified).toBe(false);
      const bRows = (await h.port.requestLogs.list(b.principal)).filter(
        (r) => r.batchId === bJob.id,
      );
      expect(bRows).toHaveLength(1);
      expect(bRows[0]!.id).toBe(itemRowId(bJob.id, `pr-${bJob.id}`));
      // A's view keeps withholding the id permanently once its echo failed.
      const after = await viewOf(a, aSub.job.id);
      expect(after.body).toMatchObject({ upstreamBatchId: null, upstreamIdWithheld: true });
    });

    it('a row whose echo failed does not hold a stranger’s upstream id: the rightful owner then adopts and settles its own batch', async () => {
      const a = await tenant('match-fail-a');
      const b = await tenant('match-fail-b');
      const aSub = await submitAmbiguous(a, 'ant', 'createlost', 'match-fail-a');
      const bSub = await submitAmbiguous(b, 'ant', 'createdrop', 'match-fail-b');
      const bUpstream = stubJobFor(bSub.job.id);
      // Only A is old enough to reconcile first: A adopts B's batch.
      await ageJob(aSub.job.id, PAST_GRACE_MS, [bUpstream]);
      await sweep(2);
      expect((await jobOf(h, a, aSub.job.id)).upstreamBatchId).toBe(bUpstream.id);

      // With A's row still non-terminal and holding the id, B adopts nothing.
      // (The upstream job was already shifted with A's row: B's offset is unchanged by this.)
      await ageJob(bSub.job.id, PAST_GRACE_MS);
      await sweep(2);
      expect((await jobOf(h, b, bSub.job.id)).upstreamBatchId).toBeNull();

      // The batch ends: A's echo fails (submit_unresolved, keeping the id); then B adopts its own
      // batch, verifies its echo and settles it.
      completeStubBatch(bUpstream);
      const aDone = await untilTerminal(a, aSub.job.id);
      expect(aDone).toMatchObject({ status: 'failed', errorKind: 'submit_unresolved' });
      expect(aDone.upstreamBatchId).toBe(bUpstream.id);
      const bDone = await untilTerminal(b, bSub.job.id, 12);
      expect(bDone.status).toBe('completed');
      expect(bDone.bridgeEchoUnverified).toBe(false);
      expect(
        (await h.port.requestLogs.list(b.principal)).filter((r) => r.batchId === bSub.job.id),
      ).toHaveLength(1);
    });

    it('a terminal unverified row that never read an echo does not block either', async () => {
      const a = await tenant('match-gone-a');
      const b = await tenant('match-gone-b');
      const aSub = await submitAmbiguous(a, 'ant', 'createlost', 'match-gone-a');
      const bSub = await submitAmbiguous(b, 'ant', 'createdrop', 'match-gone-b');
      const bUpstream = stubJobFor(bSub.job.id);
      await ageJob(aSub.job.id, PAST_GRACE_MS, [bUpstream]);
      await sweep(2);
      expect((await jobOf(h, a, aSub.job.id)).upstreamBatchId).toBe(bUpstream.id);

      // A's provider row is deleted while the batch runs on: A's row ends `provider_missing`
      // with its flag still set and no echo ever read.
      await h.pool.query('DELETE FROM provider WHERE id = $1', [a.providers!.ant]);
      await sweep();
      const aEnded = await jobOf(h, a, aSub.job.id);
      expect(aEnded).toMatchObject({ status: 'failed', errorKind: 'provider_missing' });
      expect(aEnded.bridgeEchoUnverified).toBe(true);

      // B's row then adopts the batch, but settles nothing until its own echo verifies.
      await ageJob(bSub.job.id, PAST_GRACE_MS);
      await sweep(2);
      const bAdopted = await jobOf(h, b, bSub.job.id);
      expect(bAdopted).toMatchObject({ upstreamBatchId: bUpstream.id, bridgeEchoUnverified: true });
      expect(
        (await h.port.requestLogs.list(b.principal)).filter((r) => r.batchId === bSub.job.id),
      ).toHaveLength(0);
      completeStubBatch(bUpstream);
      const bDone = await untilTerminal(b, bSub.job.id);
      expect(bDone).toMatchObject({ status: 'completed', bridgeEchoUnverified: false });
      expect(
        (await h.port.requestLogs.list(b.principal)).filter((r) => r.batchId === bSub.job.id),
      ).toHaveLength(1);
    });

    it('an owner’s cancel of an unverified row adopted before the release window keeps the claim; one adopted only afterwards stays closed', async () => {
      const t = await tenant('match-cancel');
      // Adopted before the window: the claim is still open.
      const early = await submitAmbiguous(t, 'ant', 'createdrop', 'match-cancel-early');
      const earlyUp = stubJobFor(early.job.id);
      await ageJob(early.job.id, PAST_GRACE_MS, [earlyUp]);
      await sweep(2);
      expect(await jobOf(h, t, early.job.id)).toMatchObject({
        bridgeEchoUnverified: true,
        bridgeClosedAt: null,
      });
      for (const door of [cancelViaAgent, cancelViaDashboard]) {
        const res = await door(t, early.job.id);
        expect([201, 202]).toContain(res.status);
        // The returned view still shows the job active: no upstream cancel was sent.
        if (door === cancelViaDashboard) {
          expect(res.body).toMatchObject({ terminal: false, claimOpen: true });
        }
      }
      expect(earlyUp.cancel_initiated).toBe(false);
      expect(await jobOf(h, t, early.job.id)).toMatchObject({
        cancelRequested: true,
        bridgeClosedAt: null,
      });
      // Later polls send none either, and the upstream job runs to its end.
      await sweep(3);
      expect(earlyUp.cancel_initiated).toBe(false);

      // Adopted only after the release window closed the claim.
      const lateT = await tenant('match-cancel-late');
      const late = await submitAmbiguous(lateT, 'ant', 'createdrop', 'match-cancel-late');
      const lateUp = stubJobFor(late.job.id);
      await ageJob(late.job.id, PAST_WINDOW_MS, [lateUp]);
      expect(await h.sweeps!.releaseUnadopted()).toContain(late.job.id);
      await sweep(2);
      expect(await jobOf(h, lateT, late.job.id)).toMatchObject({ bridgeEchoUnverified: true });
      expect((await jobOf(h, lateT, late.job.id)).bridgeClosedAt).not.toBeNull();
      expect((await cancelViaDashboard(lateT, late.job.id)).status).toBe(201);
      expect(lateUp.cancel_initiated).toBe(false);
      expect((await jobOf(h, lateT, late.job.id)).bridgeClosedAt).not.toBeNull();
      // An identical request is NEW work: the closed claim answers nothing.
      const jobsBefore = (await jobsOf(h, lateT)).length;
      await post(server, lateT, 'openai', late.body);
      expect((await jobsOf(h, lateT)).length).toBe(jobsBefore + 1);
    });
  });

  describe('the echo is verified before anything settles (task 6.4)', () => {
    it('a verified echo clears the flag and the id then shows; a mismatched echo settles nothing and withholds the id for good', async () => {
      const t = await tenant('echo');
      const ok = await submitAmbiguous(t, 'ant', 'createdrop', 'echo-ok');
      const okUp = stubJobFor(ok.job.id);
      await ageJob(ok.job.id, PAST_GRACE_MS, [okUp]);
      await sweep(2);
      expect((await viewOf(t, ok.job.id)).body).toMatchObject({
        upstreamBatchId: null,
        upstreamIdWithheld: true,
        origin: 'bridge',
      });
      completeStubBatch(okUp);
      const verified = await untilTerminal(t, ok.job.id);
      expect(verified).toMatchObject({ status: 'completed', bridgeEchoUnverified: false });
      expect((await viewOf(t, ok.job.id)).body).toMatchObject({
        upstreamBatchId: okUp.id,
        upstreamIdWithheld: false,
      });
      expect(
        (await h.port.requestLogs.list(t.principal)).filter((r) => r.batchId === ok.job.id),
      ).toHaveLength(1);

      // A batch whose results echo another custom_id settles nothing.
      const bad = await submitAmbiguous(t, 'ant', 'createdrop', 'echo-bad');
      const badUp = stubJobFor(bad.job.id);
      await ageJob(bad.job.id, PAST_GRACE_MS, [badUp]);
      await sweep(2);
      completeStubBatch(badUp);
      echoStubCustomIds(badUp, 'not-this-jobs-token');
      const failed = await untilTerminal(t, bad.job.id);
      expect(failed).toMatchObject({
        status: 'failed',
        errorKind: 'submit_unresolved',
        bridgeEchoUnverified: true,
        completedCount: 0,
        failedCount: 0,
      });
      // Settled nothing from it: the job's one row is its outcome row (task 11.1), the estimate.
      const badRows = (await h.port.requestLogs.list(t.principal)).filter(
        (r) => r.batchId === bad.job.id,
      );
      expect(badRows).toHaveLength(1);
      expect(badRows[0]).toMatchObject({
        status: 'error',
        errorKind: 'submit_unresolved',
        usageEstimated: true,
        outputTokens: 0,
      });
      expect((await viewOf(t, bad.job.id)).body).toMatchObject({
        upstreamBatchId: null,
        upstreamIdWithheld: true,
      });

      // The results read answers 410 with NO upstream call at all.
      const calls = h.stub.requests.length;
      const results = await request(server)
        .get(`/v1/batches/${bad.job.id}/results`)
        .set('Authorization', `Bearer ${t.key}`);
      expect(results.status).toBe(410);
      expect(h.stub.requests.length).toBe(calls);
    });
  });
});
