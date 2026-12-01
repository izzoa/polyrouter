// add-bridge-fallback task 13.2: who may hop, and what happens when it may not, over the real
// batch surface, bridge, budgets and poller. Only an attached waiter that holds the request
// submits a hop, gated like new work; racing waiters make exactly one; a budget refusal reaches
// the submitter itself; a hop-due claim answers retries as a live turn until its turn's deadline;
// and a turn nobody comes back for is closed there, having spent nothing more.
import { Logger } from '@nestjs/common';
import type { BatchJobRow } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { BATCH_CONFIG, type BatchConfig } from '../../src/batch/batch.config';
import { BatchService } from '../../src/batch/batch.service';
import { bridgedCustomId } from '../../src/batch/bridged-outcome';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { BudgetService, type BudgetHit } from '../../src/budgets/budget-service';
import { periodInfo } from '../../src/budgets/period';
import { bridgedItemError } from '../../src/proxy/proxy-errors';
import { PROXY_RUNTIME, type ProxyRuntime } from '../../src/proxy/proxy.config';
import {
  HEARTBEAT,
  HMAC,
  createBatchHarness,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import { errorBody, idOf, streamErrors } from './delivery-support';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  backdate,
  bridgeTenant,
  eventually,
  gate,
  holdReservations,
  jobOf,
  jobsOf,
  post,
  rawCall,
  runtime,
  sweepAll,
  wire,
  type Gate,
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
const POLL_MS = 150;

const answerOf = (jobId: string): string => `Hello ${bridgedCustomId(jobId)}`;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

describe('hop gates, races, refusals and the abandoned hop (add-bridge-fallback task 13.2)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  let saved: { rt: BridgeRuntime; keepalive: ProxyRuntime['streamKeepalive'] };
  /** Every line any logger wrote during the test. */
  let logged: string[] = [];

  const bridgeRt = (): Mutable<BridgeRuntime> => h.app.get<BridgeRuntime>(BRIDGE_RUNTIME);
  const proxyRt = (): { streamKeepalive: ProxyRuntime['streamKeepalive'] } =>
    h.app.get(PROXY_RUNTIME) as { streamKeepalive: ProxyRuntime['streamKeepalive'] };
  const batchConfig = (): { enabled: boolean } =>
    h.app.get<BatchConfig>(BATCH_CONFIG) as {
      enabled: boolean;
    };

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    quickWaiters(h, POLL_MS);
    saved = { rt: { ...bridgeRt() }, keepalive: proxyRt().streamKeepalive };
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
    proxyRt().streamKeepalive = { heartbeatMs: 100, earlyCommitMs: 5_000 };
    logged = [];
    for (const level of ['error', 'warn', 'log', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => String(a)).join(' '));
      });
    }
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    h.stub.heldCreates.release();
    Object.assign(bridgeRt(), saved.rt, { wakePollMs: POLL_MS });
    proxyRt().streamKeepalive = saved.keepalive;
    batchConfig().enabled = true;
    jest.restoreAllMocks();
  });

  const tenant = (label: string, budget: { amount: number } | null = null): Promise<Tenant> =>
    bridgeTenant(h, userIds, label, { budget });

  const track = (call: RawCall): RawCall => {
    open.push(call);
    return call;
  };

  const hold = (
    t: Tenant,
    tier: string,
    content: string,
    opts: { protocol?: Protocol; stream?: boolean; holdS?: number } = {},
  ): RawCall => track(heldCall(server, t, tier, { content, ...opts }));

  /** A retry of the request `hold` sends, with these headers beside a long declared hold. */
  const retryWith = (
    t: Tenant,
    tier: string,
    content: string,
    headers: Record<string, string>,
    protocol: Protocol = 'openai',
  ): RawCall =>
    track(
      rawCall(
        server,
        t,
        protocol,
        wire(protocol, tier, { messages: [{ role: 'user', content }] }),
        { 'x-polyrouter-bridge-hold': '120', ...headers },
      ),
    );

  /** One request answered `batch_pending` after a one-second hold, so its turn has no waiter. */
  async function leave(
    t: Tenant,
    tier: string,
    content: string,
    protocol: Protocol = 'openai',
  ): Promise<BatchJobRow> {
    const res = await post(
      server,
      t,
      protocol,
      wire(protocol, tier, { messages: [{ role: 'user', content }] }),
      SUBMISSION_HOLD,
    );
    expect(res.status).toBe(429);
    return attemptNo(h, t, 1);
  }

  /** A hop-due turn with nobody waiting for it: attempt 1 failed `rate_limit` after its client
   * had gone. */
  async function hopDue(
    t: Tenant,
    tier: string,
    content: string,
    protocol: Protocol = 'openai',
  ): Promise<BatchJobRow> {
    const a = await leave(t, tier, content, protocol);
    const done = await failItem(h, t, a.id, 429);
    expect(done.bridgeHopDueAt).not.toBeNull();
    expect(done.bridgeClosedAt).toBeNull();
    return done;
  }

  const walkOn = async (
    label: string,
    entries: number,
    budget: { amount: number } | null = null,
  ): Promise<{ t: Tenant; walk: WalkTier }> => {
    const t = await tenant(label, budget);
    const walk = await addWalkTier(
      h,
      t,
      label,
      Array.from({ length: entries }, () => ({ shape: 'or' as const })),
    );
    return { t, walk };
  };

  const logsOf = async (t: Tenant): Promise<Array<{ status: string; batch_id: string }>> =>
    (
      await h.pool.query<{ status: string; batch_id: string }>(
        'SELECT status, batch_id FROM request_log WHERE owner_user_id = $1',
        [t.userId],
      )
    ).rows;

  const pendingSpend = async (t: Tenant): Promise<number> =>
    (
      await h.counter.readWithPending([
        h.counter.key(
          t.userId,
          'global',
          'global',
          'month',
          periodInfo('month', new Date()).periodId,
          'notional',
        ),
      ])
    )[0]!.pending;

  /** The turn's rows are closed, written once, and its failure announced once with `reason`. */
  async function expectEnded(t: Tenant, finalJob: string, reason: string): Promise<void> {
    const final = await jobOf(h, t, finalJob);
    expect(final.bridgeHopDueAt).toBeNull();
    expect(final.bridgeClosedAt).not.toBeNull();
    expect(await logsOf(t)).toEqual([{ status: 'error', batch_id: finalJob }]);
    await eventually(() => h.bridgeFailures.length > 0, 'the announcement');
    expect(h.bridgeFailures.map((f) => f.reason)).toEqual([reason]);
  }

  /** No log line holds a database error. */
  const expectNoDatabaseError = (): void => {
    expect(logged.filter((l) => /duplicate key|23505|violates|SQLSTATE|deadlock/i.test(l))).toEqual(
      [],
    );
  };

  /** Holds the next call of `BatchService.preflightEntries` (a hop's pick, once its turn has
   * been read as hop-due) until released. */
  function holdNextPick(): Gate & { readonly reached: () => boolean } {
    const g = gate();
    const batch = h.app.get(BatchService);
    const real = batch.preflightEntries.bind(batch);
    let reached = false;
    jest.spyOn(batch, 'preflightEntries').mockImplementationOnce(async (...args) => {
      reached = true;
      await g.promise;
      return real(...args);
    });
    return { ...g, reached: () => reached };
  }

  describe('the gates', () => {
    it.each([
      ['batches are switched off', 'gated'],
      ['the agent is no longer bridge-ready', 'gated'],
      ['the tier is switched to refuse', 'gated'],
      ['the tier is no longer wholly reserved', 'gated'],
      ['less than the hop floor is left of the turn', 'gated'],
      ['no entry is left above the head', 'exhausted'],
    ] as const)(
      'a retry attaches and, with %s, ends the turn with the last attempt’s own answer',
      async (name, reason) => {
        const { t, walk } = await walkOn(`g-${String(name.length)}-${reason}`, 2, { amount: 100 });
        const a = await hopDue(t, walk.tier, name);
        const created = h.stub.batches.size;
        if (name === 'batches are switched off') batchConfig().enabled = false;
        if (name === 'the agent is no longer bridge-ready') {
          await h.pool.query(`UPDATE agent SET bridge_ready = false WHERE id = $1`, [t.agentId]);
        }
        if (name === 'the tier is switched to refuse') {
          await h.port.tiers.update(t.principal, walk.tierId, { interactiveMode: 'refuse' });
        }
        if (name === 'the tier is no longer wholly reserved') {
          await h.port.routingEntries.replaceForTier(t.principal, walk.tierId, [
            { modelId: walk.entries[0]!.modelId, mode: 'batch' },
            { modelId: walk.entries[1]!.modelId, mode: 'any' },
          ]);
        }
        if (name === 'less than the hop floor is left of the turn') {
          await backdate(h, a.id, runtime.turnTotalMs - runtime.hopMinRemainingMs / 2);
        }
        if (name === 'no entry is left above the head') {
          await h.pool.query(`DELETE FROM routing_entry WHERE tier_id = $1 AND position = 1`, [
            walk.tierId,
          ]);
        }
        const res = await hold(t, walk.tier, name).done;
        const rendered = bridgedItemError({ kind: 'rate_limit' });
        expect(res.status).toBe(rendered.status);
        expect(errorBody(res, 'openai').message).toBe(rendered.message);
        expect(idOf(res)).toBe(a.id);
        expect(await jobsOf(h, t)).toHaveLength(1);
        expect(h.stub.batches.size).toBe(created);
        expect(await pendingSpend(t)).toBe(0);
        await expectEnded(t, a.id, reason);
      },
      60_000,
    );

    it('treats a chain edit between the pick and the submission as an entry no longer there', async () => {
      const { t, walk } = await walkOn('g-edit', 2);
      const a = await hopDue(t, walk.tier, 'edited mid-hop');
      const batch = h.app.get(BatchService);
      const real = batch.submitOne.bind(batch);
      jest.spyOn(batch, 'submitOne').mockImplementationOnce(async (...args) => {
        await h.pool.query(`DELETE FROM routing_entry WHERE tier_id = $1 AND position = 1`, [
          walk.tierId,
        ]);
        return real(...args);
      });
      const res = await hold(t, walk.tier, 'edited mid-hop').done;
      expect(res.status).toBe(bridgedItemError({ kind: 'rate_limit' }).status);
      expect(await jobsOf(h, t)).toHaveLength(1);
      await expectEnded(t, a.id, 'exhausted');
    }, 60_000);

    it('ends the turn once when two waiters meet a failed gate together', async () => {
      const { t, walk } = await walkOn('g-single', 2);
      const a = await hopDue(t, walk.tier, 'two enders');
      await h.port.tiers.update(t.principal, walk.tierId, { interactiveMode: 'refuse' });
      // Both fail the gate before either ends the turn: a request arriving after the end would
      // be new work on a tier that refuses it.
      const both = gate();
      let arrived = 0;
      const won: boolean[] = [];
      const real = h.port.bridge.endHopDue.bind(h.port.bridge);
      jest.spyOn(h.port.bridge, 'endHopDue').mockImplementation(async (...args) => {
        arrived += 1;
        if (arrived === 2) both.release();
        await Promise.race([both.promise, new Promise((r) => setTimeout(r, 10_000))]);
        const row = await real(...args);
        won.push(row !== null);
        return row;
      });
      const calls = [hold(t, walk.tier, 'two enders'), hold(t, walk.tier, 'two enders')];
      for (const res of await Promise.all(calls.map((c) => c.done))) {
        expect(res.status).toBe(bridgedItemError({ kind: 'rate_limit' }).status);
        expect(idOf(res)).toBe(a.id);
      }
      expect(won.sort()).toEqual([false, true]);
      await expectEnded(t, a.id, 'gated');
      expectNoDatabaseError();
    }, 60_000);
  });

  describe('who hops, and when', () => {
    it.each([
      ['no marker', {}],
      ['x-polyrouter-bridge-fresh', { 'x-polyrouter-bridge-fresh': '1' }],
      ['a Stainless first call', { 'x-stainless-retry-count': '0' }],
    ] as const)(
      'a retry with %s attaches to a hop-due turn with no waiter, and hops',
      async (name, headers) => {
        const { t, walk } = await walkOn(`r-${String(name.length)}`, 2);
        const a = await hopDue(t, walk.tier, name);
        const call = retryWith(t, walk.tier, name, headers);
        const b = await attemptNo(h, t, 2);
        expect(b).toMatchObject({ bridgeTurnId: a.id, bridgeEntryPosition: 1 });
        await succeed(h, t, b.id);
        const res = await call.done;
        expect(res.status).toBe(200);
        expect(res.text).toContain(answerOf(b.id));
        expect(idOf(res)).toBe(a.id);
        expect(await jobsOf(h, t)).toHaveLength(2);
      },
      60_000,
    );

    it('answers the owner’s cancel before any hop', async () => {
      const { t, walk } = await walkOn('w-cancel', 2);
      const call = hold(t, walk.tier, 'cancelled by its owner');
      const a = await attemptNo(h, t, 1);
      const cancelled = await request(server)
        .post(`/v1/batches/${a.id}/cancel`)
        .set('Authorization', `Bearer ${t.key}`);
      expect(cancelled.status).toBe(202);
      // The upstream then reports a failure that would have walked.
      await failItem(h, t, a.id, 429);
      const res = await call.done;
      expect(res.status).toBe(502);
      expect(errorBody(res, 'openai').code).toBe('batch_failed');
      expect(res.headers['x-should-retry']).toBe('false');
      expect(await jobsOf(h, t)).toHaveLength(1);
      expect(h.bridgeFailures).toEqual([]);
    }, 60_000);

    it('ends in batch_pending, with no hop, when the claim is released under its waiter', async () => {
      const { t, walk } = await walkOn('w-released', 2);
      const call = hold(t, walk.tier, 'released claim');
      const a = await attemptNo(h, t, 1);
      await eventually(() => h.waiters!.held === 1, 'the waiter');
      const hops = jest.spyOn(h.port.bridge, 'hop');
      // What a release of the claim writes, while the job still runs.
      await h.pool.query(`UPDATE batch_job SET bridge_closed_at = now() WHERE id = $1`, [a.id]);
      const res = await call.done;
      expect(res.status).toBe(429);
      expect(errorBody(res, 'openai').code).toBe('batch_pending');
      expect(idOf(res)).toBeUndefined();
      await failItem(h, t, a.id, 429);
      expect(hops).not.toHaveBeenCalled();
      expect(await jobsOf(h, t)).toHaveLength(1);
    }, 60_000);

    it('moves the claim with the hop: the previous row is closed with no digest', async () => {
      const { t, walk } = await walkOn('w-move', 2);
      const a = await hopDue(t, walk.tier, 'moved claim');
      hold(t, walk.tier, 'moved claim');
      const b = await attemptNo(h, t, 2);
      const keys = (
        await h.pool.query<{ id: string; has_key: boolean; open: boolean }>(
          `SELECT id, bridge_key IS NOT NULL AS has_key, bridge_closed_at IS NULL AS open
           FROM batch_job WHERE owner_user_id = $1 ORDER BY bridge_attempt`,
          [t.userId],
        )
      ).rows;
      expect(keys).toEqual([
        { id: a.id, has_key: false, open: false },
        { id: b.id, has_key: true, open: true },
      ]);
    }, 60_000);

    it('makes exactly one hop when two waiters read the same hop-due head at once', async () => {
      const { t, walk } = await walkOn('w-race', 2);
      const a = await hopDue(t, walk.tier, 'racing');
      // Both reach the hop's transaction before either runs it.
      const both = gate();
      let arrived = 0;
      const real = h.port.bridge.hop.bind(h.port.bridge);
      jest.spyOn(h.port.bridge, 'hop').mockImplementation(async (...args) => {
        arrived += 1;
        if (arrived === 2) both.release();
        await Promise.race([both.promise, new Promise((r) => setTimeout(r, 10_000))]);
        return real(...args);
      });
      const calls = [hold(t, walk.tier, 'racing', { stream: true }), hold(t, walk.tier, 'racing')];
      const b = await attemptNo(h, t, 2);
      expect(arrived).toBe(2);
      await succeed(h, t, b.id);
      const [streamed, buffered] = await Promise.all(calls.map((c) => c.done));
      expect(streamed!.text).toContain(answerOf(b.id));
      expect(buffered!.text).toContain(answerOf(b.id));
      expect(idOf(buffered!)).toBe(a.id);
      expect(await jobsOf(h, t)).toHaveLength(2);
      expectNoDatabaseError();
    }, 60_000);

    it('commits the hop’s claim before it reserves for it', async () => {
      const { t, walk } = await walkOn('w-order', 2, { amount: 100 });
      hold(t, walk.tier, 'claim first');
      const a = await attemptNo(h, t, 1);
      const reservation = holdReservations(h);
      await failItem(h, t, a.id, 429);
      await eventually(() => reservation.reached(), 'the hop’s reservation');
      const rows = (await jobsOf(h, t)).sort((x, y) => x.bridgeAttempt! - y.bridgeAttempt!);
      expect(rows.map((r) => [r.bridgeAttempt, r.upstreamBatchId !== null])).toEqual([
        [1, true],
        [2, false],
      ]);
      reservation.release();
      await attemptNo(h, t, 2);
    }, 60_000);

    it('answers batch_pending within the hold while a slow create goes on, and the retry attaches to it', async () => {
      const t = await tenant('w-slow');
      const walk = await addWalkTier(h, t, 'slow', [
        { shape: 'or' },
        { shape: 'or', marker: 'createhold' },
      ]);
      const a = await hopDue(t, walk.tier, 'slow create');
      const res = await retryWith(t, walk.tier, 'slow create', {
        'x-polyrouter-bridge-hold': '2',
      }).done;
      expect(res.status).toBe(429);
      expect(errorBody(res, 'openai').code).toBe('batch_pending');
      expect(idOf(res)).toBe(a.id);
      await eventually(() => h.stub.heldCreates.count() > 0, 'the held create');
      expect(await jobsOf(h, t)).toHaveLength(2);
      h.stub.heldCreates.release();
      const call = hold(t, walk.tier, 'slow create');
      const b = await attemptNo(h, t, 2);
      await succeed(h, t, b.id);
      const answered = await call.done;
      expect(answered.text).toContain(answerOf(b.id));
      expect(await jobsOf(h, t)).toHaveLength(2);
    }, 60_000);

    it('a budget-refusal probe’s waiter never hops, and the next normal attempt does', async () => {
      const { t, walk } = await walkOn('w-probe', 2, { amount: 100 });
      const a = await hopDue(t, walk.tier, 'probed');
      const budgets = h.app.get(BudgetService);
      const hit: BudgetHit = {
        budget: (await h.port.budgets.list(t.principal))[0]!,
        spentMicros: 0,
        pendingMicros: 0,
        periodId: periodInfo('month', new Date()).periodId,
        periodStart: new Date(),
        resetAt: new Date(Date.now() + HOUR),
      };
      jest.spyOn(budgets, 'checkBlocked').mockResolvedValue(hit);
      const hops = jest.spyOn(h.port.bridge, 'hop');
      const res = await hold(t, walk.tier, 'probed').done;
      expect(res.status).toBe(429);
      expect(errorBody(res, 'openai').code).toBe('batch_pending');
      expect(res.headers['retry-after']).toBe(String(runtime.retryAfterS));
      expect(res.headers['x-should-retry']).toBe('true');
      expect(idOf(res)).toBe(a.id);
      expect(hops).not.toHaveBeenCalled();
      expect(await jobsOf(h, t)).toHaveLength(1);
      jest.spyOn(budgets, 'checkBlocked').mockResolvedValue(null);
      hold(t, walk.tier, 'probed');
      await attemptNo(h, t, 2);
    }, 60_000);
  });

  describe.each(PROTOCOLS)('a budget refusal at a hop (%s)', (protocol) => {
    /** A two-entry walk whose second ceiling a $1 block budget cannot absorb. */
    async function tight(label: string): Promise<{ t: Tenant; walk: WalkTier }> {
      const made = await walkOn(`${label}-${protocol[0]!}`, 2, { amount: 1 });
      await h.pool.query(
        `UPDATE model SET listed_output_price_per_1m = 1000000
         WHERE provider_id = $1 AND external_model_id = $2`,
        [made.walk.entries[1]!.providerId, `${made.walk.entries[1]!.model}:batch`],
      );
      return made;
    }

    /** The refused turn: the new row discarded, the previous attempt final, its claim closed, so
     * the next attempt is new work at the first entry. */
    async function expectRefused(t: Tenant, walk: WalkTier, a: string): Promise<void> {
      expect(await jobsOf(h, t)).toHaveLength(1);
      await expectEnded(t, a, 'budget');
      h.bridgeFailures.length = 0;
      await h.pool.query(`UPDATE budget SET amount = 1000 WHERE owner_user_id = $1`, [t.userId]);
      await h.redis.set(HEARTBEAT, String(Date.now()));
      hold(t, walk.tier, 'refused hop', { protocol });
      const fresh = await eventually(
        async () => (await jobsOf(h, t)).find((j) => j.id !== a) ?? null,
        'a new turn',
      );
      expect(fresh).toMatchObject({
        bridgeTurnId: fresh.id,
        bridgeAttempt: 1,
        bridgeEntryPosition: 0,
      });
    }

    it('reaches the submitter itself as 402, pre-header, and ends the turn', async () => {
      const { t, walk } = await tight('b-402');
      const call = hold(t, walk.tier, 'refused hop', { protocol });
      const a = await attemptNo(h, t, 1);
      await failItem(h, t, a.id, 429);
      const res = await call.done;
      expect(res.status).toBe(402);
      if (protocol === 'openai') expect(errorBody(res, protocol).code).toBe('budget_exceeded');
      expect(errorBody(res, protocol).message).toMatch(/^budget exceeded: /);
      expect(idOf(res)).toBeUndefined();
      await expectRefused(t, walk, a.id);
    }, 60_000);

    it('reaches a stream whose preamble was sent as one in-stream frame', async () => {
      const { t, walk } = await tight('b-sse');
      const call = hold(t, walk.tier, 'refused hop', { protocol, stream: true });
      const a = await attemptNo(h, t, 1);
      await eventually(
        () => call.snapshot().text.includes(': keep-alive'),
        'the transport preamble',
        30_000,
      );
      await failItem(h, t, a.id, 429);
      const res = await call.done;
      expect(res.status).toBe(200);
      const errors = streamErrors(res, protocol);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toMatch(/^budget exceeded: /);
      await expectRefused(t, walk, a.id);
    }, 60_000);

    it('fails closed as 503 when enforcement cannot be trusted', async () => {
      const { t, walk } = await tight('b-503');
      const call = hold(t, walk.tier, 'refused hop', { protocol });
      const a = await attemptNo(h, t, 1);
      await h.redis.del(HEARTBEAT);
      await failItem(h, t, a.id, 429);
      const res = await call.done;
      expect(res.status).toBe(503);
      if (protocol === 'openai') {
        expect(errorBody(res, protocol).code).toBe('budget_enforcement_unavailable');
      }
      await expectRefused(t, walk, a.id);
    }, 60_000);

    it('leaves the other waiters of the turn in batch_pending', async () => {
      const { t, walk } = await tight('b-two');
      const calls = [
        hold(t, walk.tier, 'refused hop', { protocol }),
        hold(t, walk.tier, 'refused hop', { protocol }),
      ];
      const a = await attemptNo(h, t, 1);
      await eventually(() => h.waiters!.held === 2, 'both attached');
      const reservation = holdReservations(h);
      await failItem(h, t, a.id, 429);
      await eventually(() => reservation.reached(), 'the hop’s reservation');
      // The other waiter reads the new row before it is discarded.
      await new Promise((resolve) => setTimeout(resolve, POLL_MS * 6));
      reservation.release();
      const answers = await Promise.all(calls.map((c) => c.done));
      expect(answers.map((r) => r.status).sort()).toEqual([402, 429]);
      const pending = answers.find((r) => r.status === 429)!;
      expect(errorBody(pending, protocol).message).toMatch(/still|pending|batch/i);
      if (protocol === 'openai') expect(errorBody(pending, protocol).code).toBe('batch_pending');
      await expectRefused(t, walk, a.id);
    }, 60_000);
  });

  describe('a hop-due turn nobody is waiting for', () => {
    it('spends nothing more, and the lane closes it at the turn’s deadline, once', async () => {
      const { t, walk } = await walkOn('a-left', 2, { amount: 100 });
      const a = await hopDue(t, walk.tier, 'abandoned');
      const created = h.stub.batches.size;
      for (let i = 0; i < 3; i += 1) await sweepAll(h);
      expect(await jobsOf(h, t)).toHaveLength(1);
      expect(h.stub.batches.size).toBe(created);
      expect(await pendingSpend(t)).toBe(0);
      expect(h.bridgeFailures).toEqual([]);
      await backdate(h, a.id, runtime.turnTotalMs);
      await sweepAll(h);
      await expectEnded(t, a.id, 'unattended');
      await sweepAll(h);
      expect(h.bridgeFailures).toHaveLength(1);
      expect(await logsOf(t)).toHaveLength(1);
    }, 60_000);

    it('keeps its claim past the fixed windows, until the turn’s deadline', async () => {
      const { t, walk } = await walkOn('a-windows', 2);
      const a = await hopDue(t, walk.tier, 'past the windows');
      await h.pool.query(
        `UPDATE batch_job SET terminal_at = terminal_at - ($2::double precision * interval '1 millisecond'),
           bridge_hop_due_at = bridge_hop_due_at - ($2::double precision * interval '1 millisecond'),
           results_expire_at = now() - interval '1 hour' WHERE id = $1`,
        [a.id, runtime.claimTtlMs + HOUR],
      );
      expect(await h.sweeps!.closeExpiredClaims(new Date())).toEqual([]);
      await sweepAll(h);
      expect((await jobOf(h, t, a.id)).bridgeClosedAt).toBeNull();
      const call = hold(t, walk.tier, 'past the windows');
      const b = await attemptNo(h, t, 2);
      expect(b.bridgeTurnId).toBe(a.id);
      await succeed(h, t, b.id);
      expect((await call.done).status).toBe(200);
    }, 60_000);

    it('is new work at the first entry for a lookup at the deadline, before the sweep, never a hop', async () => {
      const { t, walk } = await walkOn('a-deadline', 2);
      const a = await hopDue(t, walk.tier, 'at the deadline');
      await backdate(h, a.id, runtime.turnTotalMs);
      hold(t, walk.tier, 'at the deadline');
      const fresh = await eventually(
        async () => (await jobsOf(h, t)).find((j) => j.id !== a.id) ?? null,
        'a new turn',
      );
      expect(fresh).toMatchObject({
        bridgeTurnId: fresh.id,
        bridgeAttempt: 1,
        bridgeEntryPosition: 0,
      });
      expect((await jobsOf(h, t)).filter((j) => j.bridgeTurnId === a.id)).toHaveLength(1);
    }, 60_000);
  });

  describe('the caps', () => {
    it('counts a turn that hopped three times as one closed claim', async () => {
      const { t, walk } = await walkOn('c-once', 4);
      bridgeRt().maxResubmits = 2;
      const call = hold(t, walk.tier, 'three hops');
      for (let n = 1; n <= 4; n += 1) {
        const attempt = await attemptNo(h, t, n);
        await failItem(h, t, attempt.id, 429);
      }
      expect((await call.done).status).toBe(bridgedItemError({ kind: 'rate_limit' }).status);
      const [final] = (await jobsOf(h, t)).filter((j) => j.bridgeAttempt === 4);
      const closed = await h.pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM batch_job WHERE owner_user_id = $1
           AND bridge_closed_at IS NOT NULL
           AND bridge_key = (SELECT bridge_key FROM batch_job WHERE id = $2)`,
        [t.userId, final!.id],
      );
      expect(closed.rows[0]!.n).toBe('1');
      // Two claims of this request are allowed in the window: the turn counted once, so the
      // identical request is new work.
      hold(t, walk.tier, 'three hops');
      await eventually(
        async () => (await jobsOf(h, t)).length === 5,
        'the next turn’s first attempt',
      );
    }, 60_000);

    /** A hop-due turn whose own waiter is picking the next entry, and an unrelated identical
     * request (a Stainless first call, with every matched turn held) that starts new work in the
     * meantime, taking the turn's slot. */
    async function contested(label: string): Promise<{
      t: Tenant;
      a: BatchJobRow;
      mine: RawCall;
      other: BatchJobRow;
      release: () => void;
    }> {
      const { t, walk } = await walkOn(label, 2);
      const a = await hopDue(t, walk.tier, 'contested');
      const pick = holdNextPick();
      const mine = hold(t, walk.tier, 'contested');
      await eventually(() => pick.reached(), 'the hop’s pick');
      retryWith(t, walk.tier, 'contested', { 'x-stainless-retry-count': '0' });
      const other = await eventually(
        async () => (await jobsOf(h, t)).find((j) => j.id !== a.id) ?? null,
        'the unrelated claim',
      );
      expect(other).toMatchObject({ bridgeTurnId: other.id, bridgeAttempt: 1 });
      expect(other.bridgeSlot).toBe(a.bridgeSlot);
      return { t, a, mine, other, release: () => pick.release() };
    }

    it('gives the hop the next free slot when an unrelated request took its own', async () => {
      const { t, a, mine, release } = await contested('c-slot');
      release();
      const b = await eventually(
        async () =>
          (await jobsOf(h, t)).find((j) => j.bridgeTurnId === a.id && j.bridgeAttempt === 2) ??
          null,
        'the hop',
      );
      expect(b.bridgeSlot).toBe((a.bridgeSlot ?? 0) + 1);
      const sent = await attemptSent(t, b.id);
      await succeed(h, t, sent.id);
      expect((await mine.done).text).toContain(answerOf(b.id));
    }, 60_000);

    it('answers batch_pending, never bridge_capacity, when every slot is held', async () => {
      // Read when the hop's submission is built, which is after the held pick.
      const { t, a, mine, release } = await contested('c-full');
      bridgeRt().identicalSlots = 1;
      release();
      const res = await mine.done;
      expect(res.status).toBe(429);
      expect(errorBody(res, 'openai').code).toBe('batch_pending');
      expect(idOf(res)).toBe(a.id);
      expect((await jobsOf(h, t)).filter((j) => j.bridgeTurnId === a.id)).toHaveLength(1);
      expect((await jobOf(h, t, a.id)).bridgeHopDueAt).not.toBeNull();
      expectNoDatabaseError();
    }, 60_000);
  });

  // add-bridge-fallback task 13.4: tenancy across the walk.
  describe('two tenants, and two agents of one tenant, never meet', () => {
    /** A second bridge-ready agent of the same tenant, with its own key. */
    async function anotherAgent(t: Tenant): Promise<Tenant> {
      const minted = mintAgentKey(HMAC);
      const agentId = (
        await h.pool.query<{ id: string }>(
          `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type, bridge_ready)
           VALUES (gen_random_uuid(), $1, 'second', $2, $3, 'curl', true) RETURNING id`,
          [t.userId, minted.hash, minted.prefix],
        )
      ).rows[0]!.id;
      return { ...t, key: minted.key, agentId };
    }

    const turnsOf = async (t: Tenant): Promise<BatchJobRow[]> =>
      (await jobsOf(h, t)).filter((j) => j.agentId === t.agentId);

    it('gives each its own turn, attempts, reservations and rows, and no way into another’s', async () => {
      const first = await tenant('iso-a', { amount: 100 });
      const other = await tenant('iso-b', { amount: 100 });
      // The same tier key and model ids in both tenants, so the bodies are byte-identical.
      const entries = [{ shape: 'or' as const }, { shape: 'or' as const }];
      const walk = await addWalkTier(h, first, 'iso', entries);
      await addWalkTier(h, other, 'iso', entries);
      const second = await anotherAgent(first);
      const callers = [first, second, other];

      const turns: string[] = [];
      for (const t of callers) {
        const res = await post(
          server,
          t,
          'openai',
          wire('openai', walk.tier, { messages: [{ role: 'user', content: 'same words' }] }),
          SUBMISSION_HOLD,
        );
        expect(res.status).toBe(429);
        const own = await eventually(async () => {
          const [row] = await turnsOf(t);
          return row !== undefined && row.upstreamBatchId !== null ? row : null;
        }, 'the create');
        turns.push(own.id);
        expect(res.headers['x-polyrouter-batch-id']).toBe(own.id);
      }
      expect(new Set(turns).size).toBe(3);
      for (const [i, t] of callers.entries()) {
        const done = await failItem(h, t, turns[i]!, 429);
        expect(done.bridgeHopDueAt).not.toBeNull();
      }

      // The other tenant's retry hops its own turn alone, even naming the first's turn id.
      const theirs = retryWith(other, walk.tier, 'same words', {
        'x-polyrouter-batch-id': turns[0]!,
      });
      const second2 = await eventually(
        async () => (await turnsOf(other)).find((j) => j.bridgeAttempt === 2) ?? null,
        'its hop',
      );
      expect(second2.bridgeTurnId).toBe(turns[2]);
      expect(await turnsOf(first)).toHaveLength(1);
      expect(await turnsOf(second)).toHaveLength(1);

      // The first's turn id selects nothing for the other tenant, and its job cannot be read or
      // cancelled by it, nor by the first tenant's other agent.
      const listed = await request(server)
        .get(`/api/batches?turnId=${turns[0]!}`)
        .set('x-test-user', other.userId);
      expect(listed.status).toBe(200);
      expect((listed.body as { rows: unknown[] }).rows).toEqual([]);
      for (const stranger of [other, second]) {
        const auth = { Authorization: `Bearer ${stranger.key}` };
        expect((await request(server).get(`/v1/batches/${turns[0]!}`).set(auth)).status).toBe(404);
        expect(
          (await request(server).post(`/v1/batches/${turns[0]!}/cancel`).set(auth)).status,
        ).toBe(404);
        const page = await request(server).get('/v1/batches').set(auth);
        expect((page.body as { data: Array<{ id: string }> }).data.map((d) => d.id)).not.toContain(
          turns[0],
        );
      }
      expect((await jobOf(h, first, turns[0]!)).cancelRequested).toBe(false);

      // Each agent's own retry hops its own turn, with its own reservation and answer.
      const mine = hold(first, walk.tier, 'same words');
      const seconds = hold(second, walk.tier, 'same words');
      const calls = [mine, seconds, theirs];
      const hopped: string[] = [];
      for (const t of callers) {
        const b = await eventually(async () => {
          const row = (await turnsOf(t)).find((j) => j.bridgeAttempt === 2);
          return row !== undefined && row.upstreamBatchId !== null ? row : null;
        }, 'each hop');
        hopped.push(b.id);
      }
      expect(await pendingSpend(other)).toBe(
        (await jobOf(h, other, hopped[2]!)).reservedCeilingMicros,
      );
      for (const [i, t] of callers.entries()) await succeed(h, t, hopped[i]!);
      for (const [i, call] of calls.entries()) {
        const res = await call.done;
        expect(res.status).toBe(200);
        expect(res.text).toContain(answerOf(hopped[i]!));
        expect(idOf(res)).toBe(turns[i]);
      }
      // One redelivery each, from its own turn.
      const again = await hold(second, walk.tier, 'same words').done;
      expect(again.text).toContain(answerOf(hopped[1]!));
      expect(await jobsOf(h, first)).toHaveLength(4);
      expect(await jobsOf(h, other)).toHaveLength(2);
      expect((await logsOf(first)).map((r) => r.batch_id).sort()).toEqual(
        [hopped[0], hopped[1]].sort(),
      );
      expect((await logsOf(other)).map((r) => r.batch_id)).toEqual([hopped[2]]);
      expect(await pendingSpend(first)).toBe(0);
    }, 90_000);
  });

  const attemptSent = (t: Tenant, id: string): Promise<BatchJobRow> =>
    eventually(async () => {
      const row = await jobOf(h, t, id);
      return row.upstreamBatchId !== null ? row : null;
    }, 'the hop’s create');
});
