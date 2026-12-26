// add-batch-bridge task 10.1 (design D14), against the real batch surface (Postgres, Redis, a stub
// upstream) with the bridge wired as production's ProxyModule wires it: a shutdown drain releases
// every waiter that has not begun its result AT ONCE, buffered ones included, lets a response that
// is writing its result finish under the drain's own deadline, gives an upstream create already
// on the wire a moment to persist its id, and cancels no job.
//
// Each case boots its own application, because each closes it: `app.close()` IS the drain, and the
// stub, the pool and the database rows outlive it, so a second application booted on the same
// Postgres and Redis shows what a restart finds.
import { loadConfig } from '@polyrouter/shared';
import { Redis } from 'ioredis';
import { agentLimitKeys } from '../../src/agent-limits/agent-limiter';
import { periodInfo } from '../../src/budgets/period';
import { PROXY_RUNTIME, type ProxyRuntime } from '../../src/proxy/proxy.config';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { completeStubBatch } from '../proxy/stub-upstream';
import { createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import { afterPreamble, holdResultReads, idOf, liveJob, streamErrors } from './delivery-support';
import {
  PROTOCOLS,
  addTier,
  bridgeTenant,
  eventually,
  holdClaims,
  jobOf,
  jobsOf,
  rawCall,
  runtime,
  settle,
  wire,
  type Protocol,
  type RawCall,
} from './support';
import { addWalkTier, attemptNo, failItem, heldCall } from './walk-support';

const POLL = { 'x-polyrouter-bridge-hold': '0' } as const;
const LONG = { 'x-polyrouter-bridge-hold': '40' } as const;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

interface Booted {
  readonly h: BatchHarness;
  readonly userIds: string[];
  readonly calls: RawCall[];
}

describe('shutdown releases bridged waiters and cancels no job (add-batch-bridge task 10.1)', () => {
  const booted: Booted[] = [];
  const closedApps = new WeakSet<BatchHarness>();

  async function boot(): Promise<Booted> {
    const h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    (h.app.get<BridgeRuntime>(BRIDGE_RUNTIME) as Mutable<BridgeRuntime>).nonstreamHoldMs = 30_000;
    (h.app.get<BridgeRuntime>(BRIDGE_RUNTIME) as Mutable<BridgeRuntime>).wakePollMs = 150;
    (h.app.get<ProxyRuntime>(PROXY_RUNTIME) as Mutable<ProxyRuntime>).streamKeepalive = {
      heartbeatMs: 150,
      // Well past the time a re-attach takes to bind its waiter, so the preamble names the job
      // even on a loaded machine.
      earlyCommitMs: 1_500,
    };
    const b: Booted = { h, userIds: [], calls: [] };
    booted.push(b);
    return b;
  }

  const closeApp = async (h: BatchHarness): Promise<void> => {
    closedApps.add(h);
    await h.app.close();
  };

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const b of booted.splice(0)) {
      for (const c of b.calls) c.abort();
      b.h.stub.heldCreates.release();
      if (closedApps.has(b.h)) {
        // The application is closed: what is left is the test's own pool and the stub. The users
        // go with their rows.
        if (b.userIds.length > 0) {
          await b.h.pool.query('DELETE FROM "user" WHERE id = ANY($1)', [b.userIds]);
        }
        await b.h.pool.end();
        await b.h.stub.close();
      } else {
        await b.h.close(b.userIds);
      }
    }
  });

  const tenant = (
    b: Booted,
    label: string,
    budget: { amount: number } | null = null,
  ): Promise<Tenant> => bridgeTenant(b.h, b.userIds, label, { budget });

  const call = (
    b: Booted,
    t: Tenant,
    protocol: Protocol,
    body: object,
    headers: Record<string, string> = {},
  ): RawCall => {
    const c = rawCall(b.h.app.getHttpServer(), t, protocol, body, headers);
    b.calls.push(c);
    return c;
  };

  const spendKey = (h: BatchHarness, t: Tenant): string =>
    h.counter.key(
      t.userId,
      'global',
      'global',
      'month',
      periodInfo('month', new Date()).periodId,
      'notional',
    );
  const pendingOf = async (h: BatchHarness, t: Tenant): Promise<number> =>
    (await h.counter.readWithPending([spendKey(h, t)]))[0]!.pending;

  const drainRetryAfter = (h: BatchHarness): string =>
    String(h.app.get<ProxyRuntime>(PROXY_RUNTIME).drainRetryAfterS);

  describe.each(PROTOCOLS)('%s client', (protocol) => {
    it('releases every pre-result waiter at once, lets a delivering stream finish, refuses new work, cancels nothing, and a restart re-attaches', async () => {
      const b = await boot();
      const { h } = b;
      const t = await tenant(b, `drain-${protocol}`, { amount: 100 });

      // A job whose result is ready to deliver, and two that still run.
      const delivering = await liveJob(h, h.app.getHttpServer(), t, 'drain-d', { protocol });
      await settle(h, t, delivering.job.id);
      const buffered = await liveJob(h, h.app.getHttpServer(), t, 'drain-b', { protocol });
      const committed = await liveJob(h, h.app.getHttpServer(), t, 'drain-e', { protocol });
      const claimTier = await addTier(h, t, {
        tier: 't-drain-c',
        shape: 'or',
        model: 'drain-c-model',
      });
      const claimBody = wire(protocol, claimTier.tier);
      const jobsBefore = (await jobsOf(h, t)).length;

      // The delivering stream's upstream read is held open: its waiter has left the registry, and
      // its response is mid-build when the drain starts.
      const reads = holdResultReads(h);
      const cD = call(b, t, protocol, { ...delivering.body, stream: true }, POLL);
      await eventually(() => reads.reads() === 1, 'the delivery to start its upstream read');

      // A buffered waiter bound to its committed job, an early-committed stream bound to its own,
      // and a buffered claimer whose claim has NOT committed (held by a hook): no job to name.
      const cB = call(b, t, protocol, buffered.body, LONG);
      const cE = call(b, t, protocol, { ...committed.body, stream: true });
      const eHead = await cE.head;
      expect(eHead.status).toBe(200);
      expect(idOf(eHead)).toBe(committed.job.id);
      const claims = holdClaims(h);
      const cC = call(b, t, protocol, claimBody, LONG);
      await eventually(() => h.waiters!.held === 3, 'the three waiters to hold');

      // ---- the drain starts
      const startedAt = Date.now();
      let closed = false;
      const closing = closeApp(h).then(() => {
        closed = true;
      });

      const buf = await cB.done;
      expect(Date.now() - startedAt).toBeLessThan(8_000); // far below the 15 s drain deadline
      expect(buf.status).toBe(503);
      expect(buf.headers['retry-after']).toBe(drainRetryAfter(h));
      expect(buf.headers['x-should-retry']).toBe('true');
      expect(idOf(buf)).toBe(buffered.job.id); // bound to its committed job
      expect(buf.headers['content-type']).toMatch(/application\/json/);

      const claimer = await cC.done;
      expect(claimer.status).toBe(503);
      expect(claimer.headers['retry-after']).toBe(drainRetryAfter(h));
      expect(claimer.headers['x-should-retry']).toBe('true');
      expect(idOf(claimer)).toBeUndefined(); // its claim never committed

      const stream = await cE.done;
      expect(stream.ended).toBe(true);
      const errors = streamErrors(stream, protocol);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toBe('server is shutting down');
      // Nothing model-shaped came before the one in-stream frame.
      expect(afterPreamble(stream.text)).toMatch(
        protocol === 'openai' ? /^data: \{"error"/ : /^event: error/,
      );

      // The delivering stream is NOT released: it has not ended, and the drain is still waiting.
      expect(cD.snapshot().ended).toBe(false);
      expect(closed).toBe(false);
      expect(h.waiters!.held).toBe(0);

      // A bridged request after the drain started gets the draining refusal: no claim, no job.
      const refused = await call(b, t, protocol, claimBody, POLL).done;
      expect(refused.status).toBe(503);
      expect(refused.headers['retry-after']).toBe(drainRetryAfter(h));
      expect(refused.headers['x-should-retry']).toBe('true');
      expect(idOf(refused)).toBeUndefined();

      // The delivering stream completes under the drain, and so does the drain.
      reads.release();
      const result = await cD.done;
      expect(result.ended).toBe(true);
      expect(result.status).toBe(200);
      expect(result.text).toContain(`Hello pr-${delivering.job.id}`);
      await closing;
      expect(closed).toBe(true);
      void claims;

      // ---- nothing was cancelled, and every claim and reservation remains (read on the test's
      // own pool, the application being closed)
      expect([...h.stub.requests].filter((r) => /cancel/.test(r.path))).toEqual([]);
      for (const up of h.stub.batches.values()) expect(up.cancel_initiated).toBe(false);
      for (const j of [buffered.job, committed.job]) {
        const row = (
          await h.pool.query(
            `SELECT status, cancel_requested, bridge_closed_at FROM batch_job WHERE id = $1`,
            [j.id],
          )
        ).rows[0] as { status: string; cancel_requested: boolean; bridge_closed_at: Date | null };
        expect(row.cancel_requested).toBe(false);
        expect(row.bridge_closed_at).toBeNull();
        expect(['validating', 'in_progress', 'submitting']).toContain(row.status);
      }
      const total = (
        await h.pool.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM batch_job WHERE owner_user_id = $1`,
          [t.userId],
        )
      ).rows[0]!.n;
      expect(Number(total)).toBe(jobsBefore); // the refused request made no claim

      // ---- a restart: a new application on the same Postgres and Redis finds both jobs, still
      // reserved, and a retry re-attaches and is delivered the result, with no second job
      const h2 = await createBatchHarness({ withBridge: true, withPoller: true });
      const b2: Booted = { h: h2, userIds: b.userIds, calls: [] };
      booted.push(b2);
      await h2.app.listen(0, '127.0.0.1');
      const pending = await pendingOf(h2, t);
      expect(pending).toBe(
        (buffered.job.reservedCeilingMicros ?? 0) + (committed.job.reservedCeilingMicros ?? 0),
      );
      expect(pending).toBeGreaterThan(0);
      (h2.app.get<BridgeRuntime>(BRIDGE_RUNTIME) as Mutable<BridgeRuntime>).wakePollMs = 150;

      const reattached = await call(b2, t, protocol, buffered.body, POLL).done;
      expect(reattached.status).toBe(429);
      expect(idOf(reattached)).toBe(buffered.job.id);
      expect((await jobsOf(h2, t)).length).toBe(jobsBefore);

      // The upstream finishes it (the stub outlived the first application) and the new
      // application's poller settles it, exactly once.
      completeStubBatch(buffered.upstream);
      for (let i = 0; i < 8; i += 1) {
        await h2.poller!.sweepBridged();
        await h2.poller!.sweep();
        const row = await jobOf(h2, t, buffered.job.id);
        if (row.status === 'completed') break;
      }
      const redelivered = await call(b2, t, protocol, buffered.body, POLL).done;
      expect(redelivered.status).toBe(200);
      expect(redelivered.text).toContain(`Hello pr-${buffered.job.id}`);
      expect(idOf(redelivered)).toBe(buffered.job.id);
      expect((await jobsOf(h2, t)).length).toBe(jobsBefore);
      // One job and one reservation: the committed job's alone remains pending.
      expect(await pendingOf(h2, t)).toBe(committed.job.reservedCeilingMicros ?? 0);
    });
  });

  /** A held request walked to a second attempt whose create the upstream has not answered. */
  async function hopInFlight(label: string): Promise<{
    b: Booted;
    t: Tenant;
    call: RawCall;
    first: string;
  }> {
    const b = await boot();
    const t = await tenant(b, label);
    const walk = await addWalkTier(b.h, t, label, [
      { shape: 'or' },
      { shape: 'or', marker: 'createhold' },
    ]);
    const held = heldCall(b.h.app.getHttpServer(), t, walk.tier, { holdS: 40 });
    b.calls.push(held);
    const a = await attemptNo(b.h, t, 1);
    await failItem(b.h, t, a.id, 429);
    await eventually(() => b.h.stub.heldCreates.count() === 1, 'the hop’s create to be parked');
    return { b, t, call: held, first: a.id };
  }

  const secondAttempt = async (
    b: Booted,
    t: Tenant,
  ): Promise<{ status: string; upstream_batch_id: string | null; cancel_requested: boolean }> =>
    (
      await b.h.pool.query<{
        status: string;
        upstream_batch_id: string | null;
        cancel_requested: boolean;
      }>(
        `SELECT status, upstream_batch_id, cancel_requested FROM batch_job
         WHERE owner_user_id = $1 AND bridge_attempt = 2`,
        [t.userId],
      )
    ).rows[0]!;

  it('awaits a hop in flight at drain start, so its upstream id is persisted', async () => {
    const { b, t, call: held, first } = await hopInFlight('hop-drain');
    const startedAt = Date.now();
    setTimeout(() => b.h.stub.heldCreates.release(), 1_500);
    await closeApp(b.h);
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(1_400);
    expect(elapsed).toBeLessThan(5_000 + 4_000);
    expect(await secondAttempt(b, t)).toMatchObject({
      status: 'validating',
      cancel_requested: false,
    });
    expect((await secondAttempt(b, t)).upstream_batch_id).not.toBeNull();
    const res = await held.done;
    expect(res.status).toBe(503);
    expect(res.headers['x-should-retry']).toBe('true');
    expect(idOf(res)).toBe(first);
    expect(b.h.stub.requests.filter((r) => /cancel/.test(r.path))).toEqual([]);
  });

  it('leaves a hop cut by exit as an ambiguous create, and cancels nothing', async () => {
    const { b, t } = await hopInFlight('hop-cut');
    const startedAt = Date.now();
    await closeApp(b.h);
    // The drain waits for it at most 5 s.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4_500);
    expect(await secondAttempt(b, t)).toEqual({
      status: 'submitting',
      upstream_batch_id: null,
      cancel_requested: false,
    });
    expect(b.h.stub.requests.filter((r) => /cancel/.test(r.path))).toEqual([]);
  }, 60_000);

  it('releases a walking turn’s waiter with the retryable 503, and a restart resumes the turn and hops', async () => {
    const b = await boot();
    const t = await tenant(b, 'walk-restart');
    const walk = await addWalkTier(b.h, t, 'walk-restart', [
      { shape: 'or' },
      { shape: 'or' },
      { shape: 'or' },
    ]);
    const held = heldCall(b.h.app.getHttpServer(), t, walk.tier, { holdS: 40 });
    b.calls.push(held);
    const a = await attemptNo(b.h, t, 1);
    await failItem(b.h, t, a.id, 429);
    const second = await attemptNo(b.h, t, 2);
    await closeApp(b.h);
    const released = await held.done;
    expect(released.status).toBe(503);
    expect(released.headers['retry-after']).toBe(drainRetryAfter(b.h));
    expect(released.headers['x-should-retry']).toBe('true');
    // The turn's first job, on the draining answer of its second attempt.
    expect(idOf(released)).toBe(a.id);
    expect(b.h.stub.requests.filter((r) => /cancel/.test(r.path))).toEqual([]);

    // The upstream ends the second attempt with a failure while nothing is running.
    const up = b.h.stub.batches.get(second.upstreamBatchId!)!;
    completeStubBatch(up, {
      results: [
        {
          custom_id: up.requests[0]!.custom_id,
          response: null,
          error: { code: 429, message: 'stub item failure' },
        },
      ],
    });
    const h2 = await createBatchHarness({ withBridge: true, withPoller: true });
    const b2: Booted = { h: h2, userIds: b.userIds, calls: [] };
    booted.push(b2);
    await h2.app.listen(0, '127.0.0.1');
    (h2.app.get<BridgeRuntime>(BRIDGE_RUNTIME) as Mutable<BridgeRuntime>).wakePollMs = 150;
    for (let i = 0; i < 8; i += 1) {
      await h2.poller!.sweepBridged();
      if ((await jobOf(h2, t, second.id)).status === 'completed') break;
    }
    expect((await jobOf(h2, t, second.id)).bridgeHopDueAt).not.toBeNull();

    const retry = heldCall(h2.app.getHttpServer(), t, walk.tier, { holdS: 40 });
    b2.calls.push(retry);
    const third = await attemptNo(h2, t, 3);
    expect(third.bridgeTurnId).toBe(a.id);
    // The upstream jobs live in the first application's stub, which outlives it.
    completeStubBatch(b.h.stub.batches.get(third.upstreamBatchId!)!);
    for (let i = 0; i < 8; i += 1) {
      await h2.poller!.sweepBridged();
      if ((await jobOf(h2, t, third.id)).status === 'completed') break;
    }
    const res = await retry.done;
    expect(res.status).toBe(200);
    expect(res.text).toContain(`Hello pr-${third.id}`);
    expect(idOf(res)).toBe(a.id);
    expect(await jobsOf(h2, t)).toHaveLength(3);
  }, 90_000);

  // add-agent-rate-and-concurrency-caps task 5.2 (design D9): a held bridged request occupies
  // its agent's slot, and the drain that releases it frees the slot.
  it.each(PROTOCOLS)(
    'counts a held %s bridged request toward concurrency and releases it at drain',
    async (protocol) => {
      const b = await boot();
      const { h } = b;
      const t = await tenant(b, `drain-limit-${protocol}`);
      await h.pool.query(`UPDATE agent SET max_concurrent = 1 WHERE id = $1`, [t.agentId]);
      const tier = await addTier(h, t, { tier: 't-limit', shape: 'or', model: 'drain-limit' });
      const key = agentLimitKeys(t.agentId).conc;
      const redis = new Redis(loadConfig<{ REDIS_URL: string }>().REDIS_URL);
      try {
        const held = call(b, t, protocol, wire(protocol, tier.tier), LONG);
        await eventually(() => h.waiters!.held === 1, 'the waiter to hold');
        expect(await redis.zcard(key)).toBe(1);

        const refused = await call(b, t, protocol, wire(protocol, tier.tier), LONG).done;
        expect(refused.status).toBe(429);
        expect(refused.text).toContain('this agent has reached its concurrent request limit');
        expect(refused.headers['x-polyrouter-request-id']).toBeUndefined();

        await closeApp(h);
        expect((await held.done).status).toBe(503);
        expect(await redis.zcard(key)).toBe(0);
      } finally {
        await redis.del(key);
        await redis.quit();
      }
    },
  );

  it('a create in flight at drain start is awaited, so its upstream id is persisted', async () => {
    const b = await boot();
    const { h } = b;
    const t = await tenant(b, 'drain-create');
    const tier = await addTier(h, t, { tier: 't-create', shape: 'or', model: 'drain-createhold' });
    const body = wire('openai', tier.tier);
    const c = call(b, t, 'openai', body, LONG);
    // The claim has committed and its create is parked upstream: no id has been returned yet.
    await eventually(() => h.stub.heldCreates.count() === 1, 'the create to be parked');
    const [row] = await jobsOf(h, t);
    expect(row!.upstreamBatchId).toBeNull();

    // The create answers ~1.5 s into the drain.
    const startedAt = Date.now();
    setTimeout(() => h.stub.heldCreates.release(), 1_500);
    await closeApp(h);
    const elapsed = Date.now() - startedAt;
    // The drain waited for it (at most 5 s), and so its id is in the database.
    expect(elapsed).toBeGreaterThanOrEqual(1_400);
    expect(elapsed).toBeLessThan(5_000 + 4_000);
    const persisted = (
      await h.pool.query(`SELECT status, upstream_batch_id FROM batch_job WHERE id = $1`, [row!.id])
    ).rows[0] as { status: string; upstream_batch_id: string | null };
    expect(persisted.upstream_batch_id).not.toBeNull();
    expect(persisted.status).toBe('validating');
    // The waiter that was released at drain start was answered, not stranded.
    expect((await c.done).status).toBe(503);
    expect(runtime.retryAfterS).toBeGreaterThan(0);
  });
});
