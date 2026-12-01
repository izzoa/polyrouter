// add-batch-inference task 4.9: the dashboard's owner-scoped batch surface —
// `GET /api/batches`, `GET /api/batches/:id` and the cancel, as safe views that
// carry metadata only and are indistinguishable from missing across tenants.
import request from 'supertest';
import type { App } from 'supertest/types';
import { BatchPoller } from '../../src/batch/batch.poller';
import { completeStubBatch } from '../proxy/stub-upstream';
import {
  addTier,
  backdate,
  bridgeTenant,
  eventually,
  jobsOf,
  post,
  runtime,
  wire,
  type RawCall,
} from '../bridge/support';
import { untilTerminal } from '../bridge/delivery-support';
import {
  addWalkTier,
  attemptNo,
  failItem,
  heldCall,
  quickWaiters,
  succeed,
} from '../bridge/walk-support';
import {
  createBatchHarness,
  doc,
  item,
  seedTenant,
  type BatchHarness,
  type Tenant,
} from './harness';

describe('dashboard batch surface — Phase B §4 (add-batch-inference)', () => {
  let h: BatchHarness;
  let server: App;
  let poller: BatchPoller;
  const userIds: string[] = [];
  let owner: Tenant;
  let other: Tenant;

  const submit = (t: Tenant, items: unknown[]) =>
    request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${t.key}`)
      .set('Content-Type', 'application/json')
      .send(doc('gpt-4o', items));
  const asOwner = (t: Tenant, path: string) =>
    request(server).get(path).set('x-test-user', t.userId);

  beforeAll(async () => {
    // `withBridge` (add-batch-bridge task 6.4): the bridged jobs the view cases read are made over
    // HTTP, through the bridge.
    h = await createBatchHarness({ withPoller: true, withBridge: true });
    server = h.app.getHttpServer();
    poller = h.poller!;
    owner = await seedTenant(h.port, h.pool, 'dash-owner', h.stub.url, null);
    other = await seedTenant(h.port, h.pool, 'dash-other', h.stub.url, null);
    userIds.push(owner.userId, other.userId);
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  it('lists the owner’s jobs as safe views: labels with an id fallback, counts, and no body-shaped field', async () => {
    const live = (await submit(owner, [item('d1'), item('d2')])).body.id as string;
    const done = (await submit(owner, [item('d3')])).body.id as string;
    const upstream = h.stub.batches.get(
      (await h.port.batchJobs.findById(owner.principal, done))!.upstreamBatchId!,
    )!;
    completeStubBatch(upstream);
    await poller.sweep();

    const res = await asOwner(owner, '/api/batches?limit=50');
    expect(res.status).toBe(200);
    const rows = res.body.rows as Record<string, unknown>[];
    const byId = new Map(rows.map((r) => [r['id'] as string, r]));
    expect(byId.has(live)).toBe(true);
    expect(byId.has(done)).toBe(true);
    // Active first, then terminal — the order the band and the page both read.
    expect(rows.findIndex((r) => r['id'] === live)).toBeLessThan(
      rows.findIndex((r) => r['id'] === done),
    );

    const liveRow = byId.get(live)!;
    expect(liveRow).toMatchObject({
      terminal: false,
      endpoint: '/v1/chat/completions',
      modelLabel: 'gpt-4o',
      counts: { total: 2, completed: 0, failed: 0 },
      settledCostMicros: null, // a reservation is never rendered as spend (D13)
    });
    expect(liveRow['providerLabel']).toMatch(/^openrouter-/);
    expect(typeof liveRow['reservedCeilingMicros']).not.toBe('undefined');
    const doneRow = byId.get(done)!;
    expect(doneRow).toMatchObject({ terminal: true, status: 'completed' });
    expect(doneRow['reservedCeilingMicros']).toBeNull();
    expect(doneRow['settledCostMicros']).not.toBeNull();
    // The upstream's retention deadline, nullable — never invented.
    expect(Object.prototype.hasOwnProperty.call(doneRow, 'resultsExpireAt')).toBe(true);
    // A safe view: no ownership columns, and no field that could hold content.
    for (const row of rows) {
      expect(row['ownerUserId']).toBeUndefined();
      expect(row['orgId']).toBeUndefined();
      expect(JSON.stringify(row)).not.toMatch(/custom_id|messages|content|prompt/i);
    }
  });

  it('projects only live jobs for the band, and pages the full listing by cursor', async () => {
    const active = await asOwner(owner, '/api/batches?active=1');
    expect(active.status).toBe(200);
    expect((active.body.rows as { terminal: boolean }[]).every((r) => !r.terminal)).toBe(true);
    expect(active.body.nextCursor).toBeNull();

    const first = await asOwner(owner, '/api/batches?limit=1');
    expect((first.body.rows as unknown[]).length).toBe(1);
    expect(first.body.nextCursor).not.toBeNull();
    const next = await asOwner(
      owner,
      `/api/batches?limit=1&cursor=${encodeURIComponent(first.body.nextCursor as string)}`,
    );
    expect(next.status).toBe(200);
    expect((next.body.rows as { id: string }[])[0]!.id).not.toBe(
      (first.body.rows as { id: string }[])[0]!.id,
    );
    const bad = await asOwner(owner, '/api/batches?cursor=not-a-cursor');
    expect(bad.status).toBe(422);
  });

  it('reads and cancels one job, and another tenant’s id is a 404 on every surface', async () => {
    const id = (await submit(owner, [item('c1')])).body.id as string;
    const mine = await asOwner(owner, `/api/batches/${id}`);
    expect(mine.status).toBe(200);
    expect(mine.body.id).toBe(id);

    expect((await asOwner(other, `/api/batches/${id}`)).status).toBe(404);
    expect((await asOwner(owner, '/api/batches/nope')).status).toBe(404);
    const foreignCancel = await request(server)
      .post(`/api/batches/${id}/cancel`)
      .set('x-test-user', other.userId);
    expect(foreignCancel.status).toBe(404);
    // The victim's job is untouched.
    expect((await h.port.batchJobs.findById(owner.principal, id))!.status).toBe('validating');

    const cancel = await request(server)
      .post(`/api/batches/${id}/cancel`)
      .set('x-test-user', owner.userId);
    expect(cancel.status).toBe(201);
    expect(cancel.body.status).toBe('cancelling');
    expect((await h.port.batchJobs.findById(owner.principal, id))!.cancelRequested).toBe(true);
  });

  it('shows a bridged job with its origin and claimOpen and no claim column, and an api job reads claimOpen false', async () => {
    const t = await bridgeTenant(h, userIds, 'dash-bridged');
    const stranger = await bridgeTenant(h, userIds, 'dash-bridged-stranger');
    const open = await addTier(h, t, { tier: 't-open', shape: 'or', model: 'dash-open-model' });
    const lost = await addTier(h, t, {
      tier: 't-lost',
      shape: 'ant',
      model: 'dash-lost-createdrop',
    });
    await post(server, t, 'openai', wire('openai', open.tier));
    await post(server, t, 'openai', wire('openai', lost.tier));
    const apiId = (await submit(t, [item('api-1')])).body.id as string;
    const jobs = await jobsOf(h, t);
    const openJob = jobs.find((j) => j.origin === 'bridge' && j.upstreamBatchId !== null)!;
    const lostJob = jobs.find((j) => j.origin === 'bridge' && j.upstreamBatchId === null)!;

    // The release window closes the unadopted job's claim while the job is still active.
    await backdate(h, lostJob.id, runtime.submissionUnknownMs + 60_000);
    expect(await h.sweeps!.releaseUnadopted()).toContain(lostJob.id);

    const list = await asOwner(t, '/api/batches?limit=50');
    expect(list.status).toBe(200);
    const byId = new Map(
      (list.body.rows as Record<string, unknown>[]).map((r) => [r['id'] as string, r]),
    );
    expect(byId.get(openJob.id)).toMatchObject({
      origin: 'bridge',
      claimOpen: true,
      terminal: false,
      upstreamIdWithheld: false,
    });
    // Active, but its claim was released: the agent's retries no longer reach it.
    expect(byId.get(lostJob.id)).toMatchObject({
      origin: 'bridge',
      claimOpen: false,
      terminal: false,
    });
    expect(byId.get(apiId)).toMatchObject({ origin: 'api', claimOpen: false });

    // No claim column beyond `claimOpen`, and the digest appears nowhere in any view.
    const digests = (
      await h.pool.query<{ bridge_key: string }>(
        `SELECT bridge_key FROM batch_job WHERE owner_user_id = $1 AND bridge_key IS NOT NULL`,
        [t.userId],
      )
    ).rows.map((r) => r.bridge_key);
    expect(digests.length).toBeGreaterThan(0);
    for (const view of byId.values()) {
      for (const column of [
        'bridgeKey',
        'bridgeSlot',
        'bridgeClosedAt',
        'bridgeDeliveredAt',
        'requestedMaxTokens',
      ]) {
        expect(view).not.toHaveProperty(column);
      }
      for (const digest of digests) expect(JSON.stringify(view)).not.toContain(digest);
    }

    // An owner's cancel of the open one never closes its claim: the returned view still reads open.
    const cancelled = await request(server)
      .post(`/api/batches/${openJob.id}/cancel`)
      .set('x-test-user', t.userId);
    expect(cancelled.status).toBe(201);
    expect(cancelled.body).toMatchObject({ origin: 'bridge', claimOpen: true });

    // Another tenant reads or cancels none of it: a 404 on every surface.
    for (const id of [openJob.id, lostJob.id]) {
      expect((await asOwner(stranger, `/api/batches/${id}`)).status).toBe(404);
      const foreign = await request(server)
        .post(`/api/batches/${id}/cancel`)
        .set('x-test-user', stranger.userId);
      expect(foreign.status).toBe(404);
    }
  });

  it('requires a session on the /api plane while leaving /v1 to the agent key', async () => {
    expect((await request(server).get('/api/batches')).status).toBe(401);
    expect(
      (await request(server).get('/v1/batches').set('Authorization', `Bearer ${owner.key}`)).status,
    ).toBe(200);
  });
});

// add-bridge-fallback task 10.2 (`analytics-api`, design D14): a bridged turn's attempts through
// the owner-scoped job read, and the owner's cancel of the current one.
describe('a bridged turn on the dashboard batch surface (add-bridge-fallback)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];

  const asOwner = (t: Tenant, path: string) =>
    request(server).get(path).set('x-test-user', t.userId);
  const cancel = (t: Tenant, id: string) =>
    request(server).post(`/api/batches/${id}/cancel`).set('x-test-user', t.userId);
  const turnFields = ['turnId', 'attempt', 'entryPosition', 'deadlineAt', 'hopDueAt'];

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true, withBridge: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    quickWaiters(h);
  }, 90_000);

  afterAll(async () => {
    for (const call of open.splice(0)) call.abort();
    await h.close(userIds);
  });

  const digestsOf = async (t: Tenant): Promise<string[]> =>
    (
      await h.pool.query<{ bridge_key: string }>(
        `SELECT bridge_key FROM batch_job WHERE owner_user_id = $1 AND bridge_key IS NOT NULL`,
        [t.userId],
      )
    ).rows.map((r) => r.bridge_key);

  it('lists a three-attempt turn in attempt order with the five fields, and nothing of the claim', async () => {
    const t = await bridgeTenant(h, userIds, 'dash-turn');
    const stranger = await bridgeTenant(h, userIds, 'dash-turn-stranger');
    const walk = await addWalkTier(h, t, 'dash-turn', [
      { shape: 'or' },
      { shape: 'or' },
      { shape: 'or' },
    ]);
    // Nobody holds the request at first, so the failed attempt stays hop-due.
    const body = wire('openai', walk.tier, { messages: [{ role: 'user', content: 'dash turn' }] });
    await post(server, t, 'openai', body, { 'x-polyrouter-bridge-hold': '1' });
    const first = await attemptNo(h, t, 1);
    await failItem(h, t, first.id, 429);
    const due = await asOwner(t, `/api/batches/${first.id}`);
    expect(due.body).toMatchObject({
      origin: 'bridge',
      turnId: first.id,
      attempt: 1,
      entryPosition: 0,
      claimOpen: true,
    });
    expect(due.body.deadlineAt).toEqual(expect.any(String));
    expect(due.body.hopDueAt).toEqual(expect.any(String));

    const call = heldCall(server, t, walk.tier, { content: 'dash turn' });
    open.push(call);
    const second = await attemptNo(h, t, 2);
    await failItem(h, t, second.id, 429);
    const third = await attemptNo(h, t, 3);
    await succeed(h, t, third.id);
    expect((await call.done).status).toBe(200);

    const listed = await asOwner(t, `/api/batches?turnId=${first.id}`);
    expect(listed.status).toBe(200);
    expect(listed.body.nextCursor).toBeNull();
    const rows = listed.body.rows as Record<string, unknown>[];
    expect(rows.map((r) => [r['id'], r['attempt'], r['entryPosition'], r['turnId']])).toEqual([
      [first.id, 1, 0, first.id],
      [second.id, 2, 1, first.id],
      [third.id, 3, 2, first.id],
    ]);
    // Hop-due only while it was due: every hop cleared its stamp.
    expect(rows.map((r) => r['hopDueAt'])).toEqual([null, null, null]);
    for (const row of rows) {
      const one = await asOwner(t, `/api/batches/${String(row['id'])}`);
      expect(one.body).toEqual(row);
      for (const field of turnFields) expect(one.body).toHaveProperty(field);
      for (const column of [
        'bridgeKey',
        'bridgeSlot',
        'bridgeClosedAt',
        'bridgeDeliveredAt',
        'requestedMaxTokens',
      ]) {
        expect(one.body).not.toHaveProperty(column);
      }
    }
    const digests = await digestsOf(t);
    expect(digests.length).toBeGreaterThan(0);
    for (const digest of digests) expect(listed.text).not.toContain(digest);
    expect(listed.text).not.toContain('dash turn "');

    // Another tenant's turn lists nothing, and its attempt is a 404 like an unknown id.
    const foreign = await asOwner(stranger, `/api/batches?turnId=${first.id}`);
    expect(foreign.body).toEqual({ rows: [], nextCursor: null });
    const theirs = await asOwner(stranger, `/api/batches/${second.id}`);
    const unknown = await asOwner(stranger, '/api/batches/no-such-job');
    expect([theirs.status, unknown.status]).toEqual([404, 404]);
    expect(theirs.body).toEqual(unknown.body);

    // A job from before the walk reads as its own single-attempt turn.
    await h.pool.query(
      `UPDATE batch_job SET bridge_turn_id = NULL, bridge_attempt = NULL,
         bridge_entry_position = NULL, bridge_deadline_at = NULL WHERE id = $1`,
      [third.id],
    );
    expect((await asOwner(t, `/api/batches/${third.id}`)).body).toMatchObject({
      turnId: third.id,
      attempt: 1,
      entryPosition: null,
      deadlineAt: null,
      hopDueAt: null,
    });
    expect((await asOwner(t, `/api/batches?turnId=${third.id}`)).body.rows).toHaveLength(1);

    // A `/v1/batches` job carries none of the five, on the dashboard or the agent plane; nor does
    // a bridged job's agent-plane object.
    const api = await request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${t.key}`)
      .set('content-type', 'application/json')
      .send(doc('gpt-4o', [item('turn-api')]));
    expect(api.status).toBe(202);
    const apiId = api.body.id as string;
    const apiView = (await asOwner(t, `/api/batches/${apiId}`)).body as Record<string, unknown>;
    for (const field of turnFields) expect(apiView).not.toHaveProperty(field);
    expect((await asOwner(t, `/api/batches?turnId=${apiId}`)).body.rows).toEqual([]);
    for (const id of [apiId, second.id]) {
      const agentView = await request(server)
        .get(`/v1/batches/${id}`)
        .set('Authorization', `Bearer ${t.key}`);
      expect(agentView.status).toBe(200);
      for (const field of [...turnFields, 'turn_id', 'entry_position', 'deadline_at']) {
        expect(agentView.body).not.toHaveProperty(field);
      }
    }
  }, 120_000);

  it("the owner's cancel of the current attempt ends the turn; of an ended one, does nothing", async () => {
    const t = await bridgeTenant(h, userIds, 'dash-turn-cancel');
    const walk = await addWalkTier(h, t, 'dash-turn-cancel', [{ shape: 'or' }, { shape: 'or' }]);
    const call = heldCall(server, t, walk.tier, { content: 'dash cancel' });
    open.push(call);
    const first = await attemptNo(h, t, 1);
    await failItem(h, t, first.id, 429);
    const second = await attemptNo(h, t, 2);

    const ended = await cancel(t, first.id);
    expect(ended.status).toBe(201);
    expect(ended.body).toMatchObject({ id: first.id, status: 'completed', attempt: 1 });
    expect((await h.port.batchJobs.findById(t.principal, second.id))!.cancelRequested).toBe(false);

    const cancelled = await cancel(t, second.id);
    expect(cancelled.status).toBe(201);
    expect(cancelled.body).toMatchObject({ id: second.id, attempt: 2, turnId: first.id });
    const held = await call.done;
    expect(held.status).toBe(502);
    expect(held.headers['x-should-retry']).toBe('false');
    expect(held.headers['retry-after']).toBeUndefined();
    const retry = await post(
      server,
      t,
      'openai',
      wire('openai', walk.tier, { messages: [{ role: 'user', content: 'dash cancel' }] }),
      { 'x-polyrouter-bridge-hold': '1' },
    );
    expect(retry.status).toBe(502);
    expect(retry.headers['x-should-retry']).toBe('false');

    const upstream = h.stub.batches.get(second.upstreamBatchId!)!;
    upstream.status = 'cancelled';
    await untilTerminal(h, t, second.id);
    await eventually(async () => (await h.port.requestLogs.list(t.principal)).length > 0, 'a row');
    // No hop followed the cancel.
    expect(await jobsOf(h, t)).toHaveLength(2);
  }, 120_000);
});
