// add-batch-inference task 4.9: the dashboard's owner-scoped batch surface —
// `GET /api/batches`, `GET /api/batches/:id` and the cancel, as safe views that
// carry metadata only and are indistinguishable from missing across tenants.
import request from 'supertest';
import type { App } from 'supertest/types';
import { BatchPoller } from '../../src/batch/batch.poller';
import { holdsDigest, secondsAgo, seedJob, seedLedger } from '../analytics/bridge-insights-support';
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

  it('a cancel the provider refuses is a 409 with a fixed message, records nothing, and another tenant’s id is still a 404 (fix-openrouter-batch-visibility-lag task 7.6)', async () => {
    const id = (await submit(owner, [item('rf1')])).body.id as string;
    const upstream = h.stub.batches.get(
      (await h.port.batchJobs.findById(owner.principal, id))!.upstreamBatchId!,
    )!;
    const before = (await h.port.batchJobs.findById(owner.principal, id))!;
    h.stub.cancelRefused = true;
    try {
      const refused = await request(server)
        .post(`/api/batches/${id}/cancel`)
        .set('x-test-user', owner.userId);
      expect(refused.status).toBe(409);
      expect(refused.body.message).toMatch(/does not allow this batch to be cancelled/);
      // The text names no upstream words: it is fixed, whatever the provider said.
      expect(JSON.stringify(refused.body)).not.toMatch(/organization|not enabled/i);

      const after = (await h.port.batchJobs.findById(owner.principal, id))!;
      expect(after.cancelRequested).toBe(false);
      expect(after.status).toBe(before.status);
      expect(upstream.cancel_initiated).toBe(false);

      // Another tenant's id is a 404 and sends nothing upstream.
      const sent = h.stub.requests.length;
      const foreign = await request(server)
        .post(`/api/batches/${id}/cancel`)
        .set('x-test-user', other.userId);
      expect(foreign.status).toBe(404);
      expect(h.stub.requests.length).toBe(sent);
    } finally {
      h.stub.cancelRefused = false;
    }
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

  describe('the origin filter (add-bridge-dashboard task 3.5)', () => {
    interface Listed {
      id: string;
      origin: string;
      terminal: boolean;
      submittedAt: string;
    }
    const listOf = async (t: Tenant, query: string) => {
      const res = await asOwner(t, `/api/batches${query}`);
      expect(res.status).toBe(200);
      return res.body as { rows: Listed[]; nextCursor: string | null };
    };
    const mine: Tenant[] = [];
    const tenant = async (label: string): Promise<Tenant> => {
      const t = await bridgeTenant(h, userIds, `dash-origin-${label}`);
      mine.push(t);
      return t;
    };
    // Seeded jobs name no upstream batch: removed, so no later sweep of this file meets them.
    afterEach(async () => {
      for (const t of mine.splice(0)) {
        await h.pool.query(`DELETE FROM batch_job WHERE owner_user_id = $1`, [t.userId]);
      }
    });

    it('selects one origin before it pages, keeping the listing’s order', async () => {
      const t = await tenant('page');
      // Ten /v1/batches jobs, then sixty bridged ones, all newer; one of each ten is live.
      const api: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        const job = await seedJob(h, t, {
          origin: 'api',
          status: i === 0 ? 'in_progress' : 'completed',
          submittedAt: secondsAgo(10_000 - i),
        });
        api.push(job.id);
      }
      const bridged: string[] = [];
      for (let i = 0; i < 60; i += 1) {
        const job = await seedJob(h, t, {
          status: i === 0 ? 'in_progress' : 'completed',
          submittedAt: secondsAgo(1_000 - i),
        });
        bridged.push(job.id);
      }
      // Active first, then terminal newest first.
      const ordered = (ids: string[]): string[] => [ids[0]!, ...ids.slice(1).reverse()];

      const onlyApi = await listOf(t, '?origin=api&limit=50');
      expect(onlyApi.rows.map((r) => r.id)).toEqual(ordered(api));
      expect(onlyApi.nextCursor).toBeNull();

      const paged: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { rows: Listed[]; nextCursor: string | null } = await listOf(
          t,
          `?origin=bridge&limit=25${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
        );
        expect(page.rows.every((r) => r.origin === 'bridge')).toBe(true);
        paged.push(...page.rows.map((r) => r.id));
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect(paged).toEqual(ordered(bridged));

      const every = await listOf(t, '?limit=100');
      expect(every.rows.map((r) => r.id)).toEqual([
        bridged[0]!,
        api[0]!,
        ...bridged.slice(1).reverse(),
        ...api.slice(1).reverse(),
      ]);
    });

    it('honours the filter in the active projection', async () => {
      const t = await tenant('active');
      const bridged = await seedJob(h, t);
      const api = await seedJob(h, t, { origin: 'api' });
      await seedJob(h, t, { status: 'completed' });

      expect((await listOf(t, '?active=1&origin=bridge')).rows.map((r) => r.id)).toEqual([
        bridged.id,
      ]);
      expect((await listOf(t, '?active=1&origin=api')).rows.map((r) => r.id)).toEqual([api.id]);
      expect((await listOf(t, '?active=1')).rows).toHaveLength(2);
    });

    it('rejects an unknown origin before any read', async () => {
      const t = await tenant('unknown');
      const list = jest.spyOn(h.port.batchJobs, 'list');
      const active = jest.spyOn(h.port.batchJobs, 'listActive');
      try {
        for (const query of ['?origin=other', '?origin=other&active=1', '?origin=']) {
          expect((await asOwner(t, `/api/batches${query}`)).status).toBe(400);
        }
        expect(list).not.toHaveBeenCalled();
        expect(active).not.toHaveBeenCalled();
      } finally {
        list.mockRestore();
        active.mockRestore();
      }
    });

    it('never widens the owner scope', async () => {
      const a = await tenant('scope-a');
      const b = await tenant('scope-b');
      const theirs = await seedJob(h, b);
      await seedJob(h, b, { status: 'completed' });

      expect((await listOf(a, '?origin=bridge')).rows).toEqual([]);
      expect((await listOf(a, '?origin=bridge&active=1')).rows).toEqual([]);
      expect((await asOwner(a, `/api/batches/${theirs.id}`)).status).toBe(404);
    });
  });

  describe('delivery and what was charged (add-bridge-dashboard task 3.6)', () => {
    interface Viewed {
      id: string;
      origin: string;
      deliveredAt: string | null;
      settledCostMicros: number | null;
      costEstimated: boolean;
    }
    const viewsOf = async (t: Tenant): Promise<Map<string, Viewed>> => {
      const res = await asOwner(t, '/api/batches?limit=50');
      expect(res.status).toBe(200);
      return new Map((res.body.rows as Viewed[]).map((r) => [r.id, r]));
    };
    const mine: Tenant[] = [];
    const tenant = async (label: string): Promise<Tenant> => {
      const t = await bridgeTenant(h, userIds, `dash-charge-${label}`);
      mine.push(t);
      return t;
    };
    afterEach(async () => {
      for (const t of mine.splice(0)) {
        await h.pool.query(`DELETE FROM batch_job WHERE owner_user_id = $1`, [t.userId]);
      }
    });

    /** A bridged job that ended with no settled item: its column reads zero. */
    const noItem = (t: Tenant, over: Parameters<typeof seedJob>[2] = {}) =>
      seedJob(h, t, {
        status: 'failed',
        failed: 0,
        claim: 'closed',
        settledMicros: 0,
        ...over,
      });

    it('reads a bridged job’s delivery, and keeps a settled item’s cost without a ledger read', async () => {
      const t = await tenant('delivery');
      const delivered = await seedJob(h, t, {
        status: 'completed',
        claim: 'closed',
        delivered: true,
        settledMicros: 500,
      });
      const undelivered = await seedJob(h, t, {
        status: 'completed',
        claim: 'closed',
        settledMicros: 700,
      });
      const api = await seedJob(h, t, { origin: 'api', status: 'completed', settledMicros: 900 });
      // A ledger row that disagrees with the column: a job with an item never reads it.
      await seedLedger(h, t.userId, { batchId: delivered.id, cost: 9 });
      const stamped = (
        await h.pool.query<{ at: Date }>(
          `SELECT bridge_delivered_at AS at FROM batch_job WHERE id = $1`,
          [delivered.id],
        )
      ).rows[0]!.at;
      const ledger = jest.spyOn(h.port.bridgeInsights, 'chargeForJobs');
      try {
        const views = await viewsOf(t);

        expect(views.get(delivered.id)).toMatchObject({
          deliveredAt: stamped.toISOString(),
          settledCostMicros: 500,
          costEstimated: false,
        });
        expect(views.get(undelivered.id)).toMatchObject({
          deliveredAt: null,
          settledCostMicros: 700,
          costEstimated: false,
        });
        expect(views.get(api.id)).toMatchObject({
          origin: 'api',
          deliveredAt: null,
          settledCostMicros: 900,
          costEstimated: false,
        });
        expect(ledger).not.toHaveBeenCalled();
      } finally {
        ledger.mockRestore();
      }
    });

    it('reads the ledger’s estimate for a no-item job, and zero where nothing was charged', async () => {
      const t = await tenant('estimate');
      const lost = await noItem(t, { errorKind: 'submit_lost' });
      await seedLedger(h, t.userId, {
        batchId: lost.id,
        cost: 0.0031,
        estimated: true,
        billed: true,
        status: 'error',
      });
      const expired = await noItem(t, { status: 'expired' });
      await seedLedger(h, t.userId, {
        batchId: expired.id,
        cost: 0,
        estimated: true,
        billed: false,
        status: 'error',
      });
      const unwritten = await noItem(t);

      const views = await viewsOf(t);

      expect(views.get(lost.id)).toMatchObject({ settledCostMicros: 3_100, costEstimated: true });
      expect(views.get(expired.id)).toMatchObject({ settledCostMicros: 0, costEstimated: false });
      expect(views.get(unwritten.id)).toMatchObject({
        settledCostMicros: null,
        costEstimated: false,
      });
      // The single-job read and the cancel response apply the same rule.
      expect((await asOwner(t, `/api/batches/${lost.id}`)).body).toMatchObject({
        settledCostMicros: 3_100,
        costEstimated: true,
      });
      const cancel = await request(server)
        .post(`/api/batches/${lost.id}/cancel`)
        .set('x-test-user', t.userId);
      expect(cancel.body).toMatchObject({ settledCostMicros: 3_100, costEstimated: true });

      // The row written late is read by the next one.
      await seedLedger(h, t.userId, { batchId: unwritten.id, cost: 0.000_042 });
      expect((await viewsOf(t)).get(unwritten.id)).toMatchObject({
        settledCostMicros: 42,
        costEstimated: false,
      });
    });

    it('reads the ledger once for the page’s ids, owner-scoped, and carries no claim column', async () => {
      const t = await tenant('once');
      const stranger = await tenant('once-stranger');
      const jobs = [await noItem(t), await noItem(t), await noItem(t, { status: 'expired' })];
      await seedLedger(h, t.userId, { batchId: jobs[0]!.id, cost: 0.001 });
      // Another tenant's ledger rows naming two of the owner's job ids.
      await seedLedger(h, stranger.userId, { batchId: jobs[0]!.id, cost: 9, estimated: true });
      await seedLedger(h, stranger.userId, { batchId: jobs[1]!.id, cost: 9, estimated: true });
      const ledger = jest.spyOn(h.port.bridgeInsights, 'chargeForJobs');
      try {
        const res = await asOwner(t, '/api/batches?limit=50');
        const views = new Map((res.body.rows as Viewed[]).map((r) => [r.id, r]));

        expect(ledger).toHaveBeenCalledTimes(1);
        expect([...ledger.mock.calls[0]![1]].sort()).toEqual(jobs.map((j) => j.id).sort());
        expect(views.get(jobs[0]!.id)).toMatchObject({
          settledCostMicros: 1_000,
          costEstimated: false,
        });
        expect(views.get(jobs[1]!.id)).toMatchObject({
          settledCostMicros: null,
          costEstimated: false,
        });
        for (const view of views.values()) {
          for (const column of ['bridgeClosedAt', 'bridgeKey', 'bridgeSlot', 'closedAt']) {
            expect(view).not.toHaveProperty(column);
          }
        }
        expect(holdsDigest(res.body)).toBe(false);
        for (const job of jobs) expect(res.text).not.toContain(job.digest!);
      } finally {
        ledger.mockRestore();
      }
    });

    it('keeps the list readable when the ledger read fails', async () => {
      const t = await tenant('failed');
      const lost = await noItem(t);
      const settled = await seedJob(h, t, {
        status: 'completed',
        claim: 'closed',
        settledMicros: 500,
      });
      await seedLedger(h, t.userId, { batchId: lost.id, cost: 0.001 });
      const ledger = jest
        .spyOn(h.port.bridgeInsights, 'chargeForJobs')
        .mockRejectedValueOnce(new Error('unreadable'));
      try {
        const views = await viewsOf(t);

        expect(views.get(lost.id)).toMatchObject({
          settledCostMicros: null,
          costEstimated: false,
        });
        expect(views.get(settled.id)).toMatchObject({ settledCostMicros: 500 });
        expect(views.size).toBe(2);
      } finally {
        ledger.mockRestore();
      }
    });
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
