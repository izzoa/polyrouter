// add-batch-bridge task 7.2, over a real socket against the real batch surface (Postgres, Redis, a
// stub upstream) with the bridge wired as production's ProxyModule wires it: ONE paid job per
// bridged request however many attempts reach it, and a re-attach that no later change of the
// tier, the instance, the agent or the budget can block (design D5 to D7).
//
// Concurrency is ordered by holding one step open (the claim, the reservation or the re-read of
// the open claims) and releasing it in the order a case needs, never by sleeping, so each order a
// race can take is exercised on purpose. Hold bounds are scaled down on the live runtime and
// restored after each case, exactly as `bridge-hold.e2e-spec.ts` does.
import { randomUUID } from 'node:crypto';
import { getAdapter } from '@polyrouter/data-plane';
import type { App } from 'supertest/types';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { BATCH_CONFIG, type BatchConfig } from '../../src/batch/batch.config';
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from '../../src/batch/bridge-wake.bus';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { bridgeKeys } from '../../src/bridge/fingerprint';
import { BudgetCache } from '../../src/budgets/budget-cache';
import { periodInfo } from '../../src/budgets/period';
import {
  HEARTBEAT,
  HMAC,
  createBatchHarness,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  eventually,
  gate,
  holdReservations as holdReservationsOf,
  jobOf,
  jobsOf,
  rawCall,
  runtime,
  settle,
  wire,
  type Protocol,
  type RawCall,
  type RawResponse,
} from './support';

const POLL = { 'x-polyrouter-bridge-hold': '0' } as const;
const FRESH = { 'x-stainless-retry-count': '0' } as const;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

describe('bridged re-attach over HTTP (add-batch-bridge task 7.2)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  const closers: Array<() => Promise<void>> = [];
  const saved = { nonstreamHoldMs: 0, wakePollMs: 0, maxOpenPerAgent: 0, maxHeld: 0 };

  const bridgeRt = (): Mutable<BridgeRuntime> =>
    h.app.get<BridgeRuntime>(BRIDGE_RUNTIME) as Mutable<BridgeRuntime>;

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    saved.nonstreamHoldMs = bridgeRt().nonstreamHoldMs;
    saved.wakePollMs = bridgeRt().wakePollMs;
    saved.maxOpenPerAgent = bridgeRt().maxOpenPerAgent;
    saved.maxHeld = (h.waiters as unknown as { maxHeld: number }).maxHeld;
  }, 90_000);

  afterAll(async () => {
    for (const close of closers.splice(0)) await close();
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0, terminal_at = now()
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')`,
      [userIds],
    );
    bridgeRt().nonstreamHoldMs = 8_000;
    bridgeRt().wakePollMs = 150;
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    h.stub.heldCreates.release();
    bridgeRt().nonstreamHoldMs = saved.nonstreamHoldMs;
    bridgeRt().wakePollMs = saved.wakePollMs;
    bridgeRt().maxOpenPerAgent = saved.maxOpenPerAgent;
    (h.waiters as unknown as { maxHeld: number }).maxHeld = saved.maxHeld;
    jest.restoreAllMocks();
  });

  const tenant = (label: string, budget: { amount: number } | null = null): Promise<Tenant> =>
    bridgeTenant(h, userIds, label, { budget });
  const holdReservations = () => holdReservationsOf(h);

  const call = (
    t: Tenant,
    protocol: Protocol,
    body: object,
    headers: Record<string, string> = {},
    on: App = server,
  ): RawCall => {
    const c = rawCall(on, t, protocol, body, headers);
    open.push(c);
    return c;
  };

  const idOf = (res: RawResponse): string | undefined => {
    const v = res.headers['x-polyrouter-batch-id'];
    return typeof v === 'string' ? v : undefined;
  };
  const codeOf = (res: RawResponse): string | undefined =>
    (JSON.parse(res.text) as { error?: { code?: string } }).error?.code;

  const spendKey = (t: Tenant): string =>
    h.counter.key(
      t.userId,
      'global',
      'global',
      'month',
      periodInfo('month', new Date()).periodId,
      'notional',
    );
  const pendingOf = async (t: Tenant): Promise<number> =>
    (await h.counter.readWithPending([spendKey(t)]))[0]!.pending;

  /** Synchronous chat calls the stub has served (a batch create or a poll is not one). */
  const chatCalls = (): number =>
    h.stub.requests.filter((r) => /\/(?:chat\/completions|messages)$/.test(r.path.split('?')[0]!))
      .length;

  /** A pre-header `429 batch_pending`, in either envelope, naming `id` unless it is undefined. */
  function expectPending(res: RawResponse, protocol: Protocol, id: string | undefined): void {
    expect(res.status).toBe(429);
    if (protocol === 'openai') expect(codeOf(res)).toBe('batch_pending');
    expect(res.headers['retry-after']).toBe(String(runtime.retryAfterS));
    expect(res.headers['x-should-retry']).toBe('true');
    expect(idOf(res)).toBe(id);
  }

  describe.each(PROTOCOLS)('%s protocol', (protocol) => {
    /** A bridged tier on the OpenRouter-shaped stub with a block budget, so a reservation counts. */
    async function budgeted(label: string, over: { amount?: number; shape?: 'or' | 'ant' } = {}) {
      const t = await tenant(`${label}-${protocol}`, { amount: over.amount ?? 100 });
      const tier = await addTier(h, t, {
        tier: `t-${label}`,
        shape: over.shape ?? 'or',
        model: `${label}-model`,
      });
      return { t, tier, body: wire(protocol, tier.tier) };
    }

    // -------------------------------------------------------------------- one paid job
    describe('one job per request', () => {
      it('eight concurrent identical requests make one job and one reservation', async () => {
        const { t, body } = await budgeted('eight');
        const answers = await Promise.all(
          Array.from({ length: 8 }, () => call(t, protocol, body, SUBMISSION_HOLD).done),
        );
        const jobs = await jobsOf(h, t);
        expect(jobs).toHaveLength(1);
        const [job] = jobs;
        for (const res of answers) expectPending(res, protocol, job!.id);
        // One reservation, not eight, and one create upstream.
        expect(await pendingOf(t)).toBe(job!.reservedCeilingMicros);
        expect(job!.reservedCeilingMicros).toBeGreaterThan(0);
        await eventually(
          async () => (await jobOf(h, t, job!.id)).upstreamBatchId !== null,
          'the one create to land',
        );
        expect(h.waiters!.held).toBe(0);
      });

      it('a stream re-send, an added stream_options and a lower max_tokens all attach', async () => {
        const { t, body } = await budgeted('resend');
        const first = await call(t, protocol, body, SUBMISSION_HOLD).done;
        const jobId = idOf(first)!;
        const resends: object[] = [
          { ...body, stream: true },
          ...(protocol === 'openai'
            ? [{ ...body, stream: true, stream_options: { include_usage: true } }]
            : []),
          { ...body, max_tokens: 16 },
        ];
        for (const resend of resends) {
          expectPending(await call(t, protocol, resend, POLL).done, protocol, jobId);
        }
        expect(await jobsOf(h, t)).toHaveLength(1);
        expect(await pendingOf(t)).toBe((await jobOf(h, t, jobId)).reservedCeilingMicros);
      });

      it('N concurrent fresh calls make N jobs in slots 0..N-1 at the defaults, none refused by the resubmission cap, and their retries attach', async () => {
        const { t, body } = await budgeted('fresh');
        // A slow commit acknowledgement: the claim has COMMITTED in Postgres, but its caller has
        // not heard yet. A racing call that re-reads in that gap finds the committed row, so the
        // claimer must already be a live waiter from its INSERT (bound inside the transaction),
        // not from the callback that follows the commit, or the fresh call would attach to it.
        const realClaim = h.port.bridge.claim.bind(h.port.bridge);
        jest
          .spyOn(h.port.bridge, 'claim')
          .mockImplementation(async (...args: Parameters<typeof realClaim>) => {
            const result = await realClaim(...args);
            if ('row' in result) await new Promise((resolve) => setTimeout(resolve, 250));
            return result;
          });
        const four = await Promise.all(
          Array.from(
            { length: runtime.identicalSlots },
            () => call(t, protocol, body, { 'x-polyrouter-bridge-hold': '4', ...FRESH }).done,
          ),
        );
        const jobs = await jobsOf(h, t);
        expect(jobs).toHaveLength(runtime.identicalSlots);
        expect(jobs.map((j) => j.bridgeSlot).sort()).toEqual([0, 1, 2, 3]);
        // Every answer names its own job, and no two name the same one.
        expect(new Set(four.map(idOf)).size).toBe(runtime.identicalSlots);
        for (const res of four) expect(res.status).toBe(429);
        for (const res of four) {
          if (protocol === 'openai') expect(codeOf(res)).toBe('batch_pending');
        }
        // One reservation per job.
        const ceilings = jobs.reduce((sum, j) => sum + (j.reservedCeilingMicros ?? 0), 0);
        expect(await pendingOf(t)).toBe(ceilings);

        // A retry (not a fresh call) attaches to one of them: no fifth job.
        const retry = await call(t, protocol, body, { ...POLL, 'x-stainless-retry-count': '1' })
          .done;
        expect(jobs.map((j) => j.id)).toContain(idOf(retry));
        expect(await jobsOf(h, t)).toHaveLength(runtime.identicalSlots);
      });

      it('slot exhaustion answers bridge_capacity over HTTP, with Retry-After equal to BRIDGE_RETRY_AFTER_S', async () => {
        const { t, body } = await budgeted('slots');
        // Four concurrent fresh calls, each holding its job: every slot has a live waiter.
        const holders = Array.from({ length: runtime.identicalSlots }, () =>
          call(t, protocol, body, { 'x-polyrouter-bridge-hold': '6', ...FRESH }),
        );
        await eventually(
          async () => (await jobsOf(h, t)).length === runtime.identicalSlots,
          'every slot to be claimed',
        );
        await eventually(() => h.waiters!.held === runtime.identicalSlots, 'every waiter to hold');
        const fifth = await call(t, protocol, body, { ...POLL, ...FRESH }).done;
        expect(fifth.status).toBe(429);
        if (protocol === 'openai') expect(codeOf(fifth)).toBe('bridge_capacity');
        expect(fifth.headers['retry-after']).toBe(String(runtime.retryAfterS));
        expect(fifth.headers['x-should-retry']).toBe('true');
        expect(await jobsOf(h, t)).toHaveLength(runtime.identicalSlots);
        for (const c of holders) c.abort();
      });

      it('BRIDGE_MAX_OPEN_PER_AGENT answers bridge_capacity over HTTP with the same Retry-After', async () => {
        const { t, tier } = await budgeted('peragent');
        bridgeRt().maxOpenPerAgent = 2;
        for (const n of [1, 2]) {
          const res = await call(
            t,
            protocol,
            wire(protocol, tier.tier, { messages: [{ role: 'user', content: `question ${n}` }] }),
            SUBMISSION_HOLD,
          ).done;
          expect(res.status).toBe(429);
          expect(idOf(res)).toBeDefined();
        }
        const third = await call(
          t,
          protocol,
          wire(protocol, tier.tier, { messages: [{ role: 'user', content: 'question 3' }] }),
          POLL,
        ).done;
        expect(third.status).toBe(429);
        if (protocol === 'openai') expect(codeOf(third)).toBe('bridge_capacity');
        expect(third.headers['retry-after']).toBe(String(runtime.retryAfterS));
        expect(third.headers['x-should-retry']).toBe('true');
        expect(idOf(third)).toBeUndefined();
        expect(await jobsOf(h, t)).toHaveLength(2);
      });
    });

    // ------------------------------------------------------ the vanished row, the losers
    describe('the vanished row and the claim losers', () => {
      it.each([
        ['on the discarded wake', false],
        ['with the wake suppressed, at the next re-read', true],
      ])(
        'concurrent retries under a saturated block budget: the claimer gets the 402, the attached retry answers batch_pending with no id %s',
        async (_n, suppress) => {
          const { t, body } = await budgeted(`sat-${suppress}`, { amount: 0.0001 });
          const reservations = holdReservations();
          const claimer = call(t, protocol, body);
          await eventually(() => reservations.reached(), 'the reservation to be held');
          const attached = call(t, protocol, body);
          await eventually(() => h.waiters!.held === 2, 'the retry to attach');
          const lookup = jest.spyOn(h.port.bridge, 'lookupOpen');
          const claim = jest.spyOn(h.port.bridge, 'claim');
          if (suppress) {
            const bus = h.app.get<BridgeWakeBus>(BRIDGE_WAKE_BUS);
            const publish = bus.publish.bind(bus);
            jest.spyOn(bus, 'publish').mockImplementation((e) => {
              if (e.kind !== 'discarded') publish(e);
            });
          }
          const creates = h.stub.batches.size;
          reservations.release();
          const [a, b] = await Promise.all([claimer.done, attached.done]);

          expect(a.status).toBe(402);
          expect(idOf(a)).toBeUndefined();
          expectPending(b, protocol, undefined);
          // It made no lookup or claim of its own, and nothing remains or is recorded.
          expect(lookup).not.toHaveBeenCalled();
          expect(claim).not.toHaveBeenCalled();
          expect(await jobsOf(h, t)).toHaveLength(0);
          expect(await pendingOf(t)).toBe(0);
          expect((await h.port.requestLogs.list(t.principal)).length).toBe(0);
          expect(h.stub.batches.size).toBe(creates);

          // Its client's next attempt runs the lookup afresh and gets the 402 itself, with no id.
          const next = await call(t, protocol, body, POLL).done;
          expect(next.status).toBe(402);
          expect(idOf(next)).toBeUndefined();
          expect(await pendingOf(t)).toBe(0);
        },
      );

      it.each([
        ['after the claimer’s discard', 'after'],
        ['before the claimer’s discard', 'before'],
      ] as const)(
        'a concurrent request that lost the claim insert and re-reads %s ends in batch_pending with no id, and makes no second claim',
        async (_n, order) => {
          const { t, body } = await budgeted(`late-${order}`, { amount: 0.0001 });
          const claim = jest.spyOn(h.port.bridge, 'claim');
          const realLookup = h.port.bridge.lookupOpen.bind(h.port.bridge);
          const initial = gate();
          const reread = gate();
          let calls = 0;
          const lookup = jest
            .spyOn(h.port.bridge, 'lookupOpen')
            .mockImplementation(async (...args: Parameters<typeof realLookup>) => {
              calls += 1;
              if (calls <= 2) {
                // The two requests' first lookups both MISS: neither claim exists yet.
                if (calls === 2) initial.release();
                await initial.promise;
              } else {
                // A re-read after a lost insert: held until the case lets it through.
                await reread.promise;
              }
              return realLookup(...args);
            });
          const reservations = holdReservations();
          const bind = jest.spyOn(h.waiters!, 'bind');
          const first = call(t, protocol, body);
          const second = call(t, protocol, body);
          await eventually(() => reservations.reached(), 'the winner’s reservation to be held');
          await eventually(() => lookup.mock.calls.length === 3, 'the loser to re-read');
          expect(claim).toHaveBeenCalledTimes(2);

          if (order === 'after') {
            reservations.release();
            await eventually(
              async () => (await jobsOf(h, t)).length === 0,
              'the row to be discarded',
            );
            reread.release();
          } else {
            // The loser re-reads while the winner's row exists: it attaches to it (a committed
            // binding, unlike the claimer's provisional one) ...
            reread.release();
            await eventually(
              () => bind.mock.calls.some((c) => c[2] === undefined),
              'the loser to attach',
            );
            // ... and the winner's refusal then discards the row under it.
            reservations.release();
          }
          const answers = await Promise.all([first.done, second.done]);
          const refused = answers.find((r) => r.status === 402);
          const pending = answers.find((r) => r.status === 429);
          // One claimer meets its refusal; the loser ends in the same answer whichever order.
          expect(refused).toBeDefined();
          expect(pending).toBeDefined();
          expectPending(pending!, protocol, undefined);
          expect(idOf(refused!)).toBeUndefined();
          // No second claim, no row or reservation, nothing recorded.
          expect(claim).toHaveBeenCalledTimes(2);
          expect(await jobsOf(h, t)).toHaveLength(0);
          expect(await pendingOf(t)).toBe(0);
          expect((await h.port.requestLogs.list(t.principal)).length).toBe(0);
        },
      );

      it('the repeated loser: three concurrent fresh calls end in three jobs in slots 0..2, each with one reservation, each answered with its own job', async () => {
        const { t, body } = await budgeted('repeat');
        const realLookup = h.port.bridge.lookupOpen.bind(h.port.bridge);
        const barriers = [gate(), gate()];
        let calls = 0;
        const lookup = jest
          .spyOn(h.port.bridge, 'lookupOpen')
          .mockImplementation(async (...args: Parameters<typeof realLookup>) => {
            calls += 1;
            // Round 1: all three first lookups miss. Round 2: the two losers of slot 0 both
            // re-read with only the winner visible, so both pick slot 1 and one loses AGAIN.
            if (calls <= 3) {
              if (calls === 3) barriers[0]!.release();
              await barriers[0]!.promise;
            } else if (calls <= 5) {
              if (calls === 5) barriers[1]!.release();
              await barriers[1]!.promise;
            }
            return realLookup(...args);
          });
        const claim = jest.spyOn(h.port.bridge, 'claim');
        const answers = await Promise.all(
          Array.from(
            { length: 3 },
            () => call(t, protocol, body, { ...SUBMISSION_HOLD, ...FRESH }).done,
          ),
        );
        const jobs = await jobsOf(h, t);
        expect(jobs.map((j) => j.bridgeSlot).sort()).toEqual([0, 1, 2]);
        // slot 0 by three, slot 1 by two, slot 2 by one: the repeated loser claimed three times.
        expect(claim.mock.calls.map((c) => c[1].bridgeSlot).sort()).toEqual([0, 0, 0, 1, 1, 2]);
        expect(lookup.mock.calls.length).toBeGreaterThanOrEqual(6);
        expect(new Set(answers.map(idOf))).toEqual(new Set(jobs.map((j) => j.id)));
        for (const res of answers) expect(res.status).toBe(429);
        const ceilings = jobs.reduce((sum, j) => sum + (j.reservedCeilingMicros ?? 0), 0);
        expect(await pendingOf(t)).toBe(ceilings);
      });
    });

    // ---------------------------------------------------------------- IR stability
    it('the fingerprint is stable across an IR change: the stored key is bridgeKeys over the wire body alone, and a restarted app with a changed requestIn attaches', async () => {
      const { t, tier, body } = await budgeted('ir');
      const first = await call(t, protocol, body, SUBMISSION_HOLD).done;
      const jobId = idOf(first)!;
      const stored = await h.pool.query<{ bridge_key: string }>(
        `SELECT bridge_key FROM batch_job WHERE id = $1`,
        [jobId],
      );
      const expected = bridgeKeys({
        secret: HMAC,
        owner: t.userId,
        agent: t.agentId,
        tierKey: tier.tier,
        protocol,
        wireBody: body,
        headers: {},
        now: new Date(),
      })[0];
      expect(stored.rows[0]!.bridge_key).toBe(expected);

      // "Restart" the app: a second application on the same Postgres and Redis, with the
      // protocol translator's IR changed to carry a field the first never produced.
      const restarted = await createBatchHarness({ withBridge: true });
      closers.push(() => restarted.close([]));
      await restarted.app.listen(0, '127.0.0.1');
      const adapter = getAdapter(protocol === 'openai' ? 'openai' : 'anthropic');
      const requestIn = adapter.requestIn.bind(adapter);
      jest
        .spyOn(adapter, 'requestIn')
        .mockImplementation((b: unknown) => ({ ...requestIn(b), futureIrField: 'v2' }));
      const retry = await call(t, protocol, body, POLL, restarted.app.getHttpServer()).done;
      expectPending(retry, protocol, jobId);
      expect(await jobsOf(h, t)).toHaveLength(1);
    }, 60_000);

    // ------------------------------------------------- re-attach is reachable, whatever now holds
    describe('re-attach is reachable', () => {
      /** A tenant with one open job and a block budget, its reservation counted. */
      async function withJob(label: string) {
        const ctx = await budgeted(label);
        const first = await call(ctx.t, protocol, ctx.body, SUBMISSION_HOLD).done;
        const jobId = idOf(first)!;
        // The create runs detached: on a loaded machine it can land after the hold's answer, and
        // a later stub-request count must not see it.
        const job = await eventually(async () => {
          const row = await jobOf(h, ctx.t, jobId);
          return row.upstreamBatchId !== null ? row : null;
        }, 'the create to land');
        return { ...ctx, jobId, job, pending: await pendingOf(ctx.t) };
      }

      async function expectAttaches(
        ctx: Awaited<ReturnType<typeof withJob>>,
        headers: Record<string, string> = POLL,
      ): Promise<void> {
        const sync = chatCalls();
        const res = await call(ctx.t, protocol, ctx.body, headers).done;
        expectPending(res, protocol, ctx.jobId);
        expect(await jobsOf(h, ctx.t)).toHaveLength(1);
        expect(await pendingOf(ctx.t)).toBe(ctx.pending);
        // Never served synchronously, whatever the chain now holds.
        expect(chatCalls()).toBe(sync);
      }

      it('the tier switched to refuse', async () => {
        const ctx = await withJob('torefuse');
        const tier = (await h.port.tiers.list(ctx.t.principal)).find(
          (x) => x.key === ctx.tier.tier,
        )!;
        await h.port.tiers.update(ctx.t.principal, tier.id, { interactiveMode: 'refuse' });
        await expectAttaches(ctx);
        // A request nothing answers meets today's refusal.
        const other = await call(
          ctx.t,
          protocol,
          wire(protocol, ctx.tier.tier, { messages: [{ role: 'user', content: 'something new' }] }),
          POLL,
        ).done;
        expect(other.status).toBe(400);
        if (protocol === 'openai') expect(codeOf(other)).toBe('batch_reserved_tier');
      });

      it('an unreserved routable entry added: the retry never runs synchronously, an unmatched request does', async () => {
        const ctx = await withJob('unreserved');
        const tier = (await h.port.tiers.list(ctx.t.principal)).find(
          (x) => x.key === ctx.tier.tier,
        )!;
        await h.port.routingEntries.replaceForTier(ctx.t.principal, tier.id, [
          { modelId: ctx.tier.modelId, mode: 'batch' },
          { modelId: ctx.t.models['gpt-plain']!, mode: 'any' },
        ]);
        await expectAttaches(ctx);
        // An unmatched request is served synchronously by the unreserved entry (a stub chat call).
        const before = chatCalls();
        const sync = await call(
          ctx.t,
          protocol,
          wire(protocol, ctx.tier.tier, { messages: [{ role: 'user', content: 'sync please' }] }),
          POLL,
        ).done;
        expect(sync.status).toBe(200);
        expect(chatCalls()).toBe(before + 1);
      });

      it('BATCH_ENABLED switched off refuses only new claims', async () => {
        const ctx = await withJob('batchoff');
        const cfg = h.app.get<BatchConfig>(BATCH_CONFIG) as { enabled: boolean };
        cfg.enabled = false;
        try {
          await expectAttaches(ctx);
          const fresh = await call(
            ctx.t,
            protocol,
            wire(protocol, ctx.tier.tier, { messages: [{ role: 'user', content: 'new work' }] }),
            POLL,
          ).done;
          expect(fresh.status).toBe(400);
          if (protocol === 'openai') expect(codeOf(fresh)).toBe('batch_not_supported');
        } finally {
          cfg.enabled = true;
        }
      });

      it('the agent switched unready still attaches, and new work is refused', async () => {
        const ctx = await withJob('unready');
        await h.pool.query(`UPDATE agent SET bridge_ready = false WHERE id = $1`, [ctx.t.agentId]);
        await expectAttaches(ctx);
        const fresh = await call(
          ctx.t,
          protocol,
          wire(protocol, ctx.tier.tier, { messages: [{ role: 'user', content: 'new work' }] }),
          POLL,
        ).done;
        expect(fresh.status).toBe(400);
        if (protocol === 'openai') expect(codeOf(fresh)).toBe('bridge_client_unconfigured');
      });

      it('a block budget saturated by the job’s own reservation: the retry gets batch_pending, not 402 or 503, pending still holds one ceiling, an unmatched request gets the 402', async () => {
        const ctx = await withJob('ownbudget');
        // Shrink the budget so ONE ceiling fits and a second does not: the job's own reservation
        // saturates it.
        const ceiling = ctx.job.reservedCeilingMicros!;
        await h.pool.query(`UPDATE budget SET amount = $2 WHERE owner_user_id = $1`, [
          ctx.t.userId,
          (ceiling * 1.5) / 1_000_000,
        ]);
        // The budgets are cached per owner; a CRUD write invalidates them, and so does this.
        h.app.get(BudgetCache).invalidate(ctx.t.principal);
        await expectAttaches(ctx);
        const unmatched = await call(
          ctx.t,
          protocol,
          wire(protocol, ctx.tier.tier, { messages: [{ role: 'user', content: 'a second job' }] }),
          POLL,
        ).done;
        expect(unmatched.status).toBe(402);
        expect(idOf(unmatched)).toBeUndefined();
        expect(await pendingOf(ctx.t)).toBe(ctx.pending);
        expect(await jobsOf(h, ctx.t)).toHaveLength(1);
      });
    });

    // ------------------------------------------------------------- inert and deleted tiers
    describe('inert and deleted tiers', () => {
      it('a stored bridge that gained an unreserved entry, with no open claim and its hint past, serves synchronously and never reads the claims', async () => {
        const { t, tier } = await budgeted('inert');
        const row = (await h.port.tiers.list(t.principal)).find((x) => x.key === tier.tier)!;
        await h.port.routingEntries.replaceForTier(t.principal, row.id, [
          { modelId: t.models['gpt-plain']!, mode: 'any' },
        ]);
        expect(row.bridgeDrainUntil).toBeNull();
        const lookup = jest.spyOn(h.port.bridge, 'lookupOpen');
        const before = chatCalls();
        const res = await call(t, protocol, wire(protocol, tier.tier)).done;
        expect(res.status).toBe(200);
        expect(chatCalls()).toBe(before + 1);
        // No fingerprint, no lookup: synchronous traffic pays nothing for a stale opt-in.
        expect(lookup).not.toHaveBeenCalled();
        expect(await jobsOf(h, t)).toHaveLength(0);
      });

      it('deleting a tier with an open job ends its re-attach as an unknown name, with no lookup, and the job still settles and records its row', async () => {
        const ctx = await budgeted('deleted');
        const first = await call(ctx.t, protocol, ctx.body, SUBMISSION_HOLD).done;
        const jobId = idOf(first)!;
        const row = (await h.port.tiers.list(ctx.t.principal)).find(
          (x) => x.key === ctx.tier.tier,
        )!;
        await h.port.routingEntries.replaceForTier(ctx.t.principal, row.id, []);
        await h.port.tiers.remove(ctx.t.principal, row.id);

        const lookup = jest.spyOn(h.port.bridge, 'lookupOpen');
        const retry = await call(ctx.t, protocol, ctx.body, POLL).done;
        // An unknown model name, as any deleted tier is.
        expect(retry.status).toBe(404);
        expect(idOf(retry)).toBeUndefined();
        expect(lookup).not.toHaveBeenCalled();

        // The job is not cancelled by it: it settles and records its one row.
        const done = await settle(h, ctx.t, jobId);
        expect(done.status).toBe('completed');
        const rows = (await h.port.requestLogs.list(ctx.t.principal)).filter(
          (r) => r.batchId === jobId,
        );
        expect(rows).toHaveLength(1);
      });
    });

    // ------------------------------------------------------------------------- triggers
    describe('what triggers the bridge', () => {
      it('the same tier reached by x-polyrouter-tier or by a rule answers batch_reserved_tier, never bridged', async () => {
        const { t, tier } = await budgeted('triggers');
        await h.port.routingRules.insert(t.principal, {
          matchType: 'header',
          headerName: 'x-team',
          headerValue: 'night',
          target: `tier:${tier.tier}`,
          priority: 0,
        });
        const body = wire(protocol, 'auto');
        for (const headers of [{ 'x-polyrouter-tier': tier.tier }, { 'x-team': 'night' }]) {
          const res = await call(t, protocol, body, headers).done;
          expect(res.status).toBe(400);
          if (protocol === 'openai') expect(codeOf(res)).toBe('batch_reserved_tier');
        }
        expect(await jobsOf(h, t)).toHaveLength(0);
      });

      it('a tier left at refuse answers batch_reserved_tier with no row', async () => {
        const { t, tier } = await budgeted('refuse');
        const row = (await h.port.tiers.list(t.principal)).find((x) => x.key === tier.tier)!;
        await h.port.tiers.update(t.principal, row.id, { interactiveMode: 'refuse' });
        const res = await call(t, protocol, wire(protocol, tier.tier), POLL).done;
        expect(res.status).toBe(400);
        if (protocol === 'openai') expect(codeOf(res)).toBe('batch_reserved_tier');
        expect(await jobsOf(h, t)).toHaveLength(0);
      });

      it('identical bodies from two tenants, or from two agents, make separate jobs and never attach to each other’s', async () => {
        const a = await budgeted('iso-a');
        const bTenant = await tenant(`iso-b-${protocol}`, { amount: 100 });
        await addTier(h, bTenant, { tier: 't-iso-a', shape: 'or', model: 'iso-b-model' });
        // A second agent of the first tenant.
        const minted = mintAgentKey(HMAC);
        const second = (
          await h.pool.query<{ id: string }>(
            `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type, bridge_ready)
             VALUES ($1, $2, 'second', $3, $4, 'curl', true) RETURNING id`,
            [randomUUID(), a.t.userId, minted.hash, minted.prefix],
          )
        ).rows[0]!.id;
        const secondAgent: Tenant = { ...a.t, key: minted.key, agentId: second };

        const body = wire(protocol, a.tier.tier);
        const first = await call(a.t, protocol, body, SUBMISSION_HOLD).done;
        const otherTenant = await call(bTenant, protocol, body, SUBMISSION_HOLD).done;
        const otherAgent = await call(secondAgent, protocol, body, SUBMISSION_HOLD).done;
        const ids = [first, otherTenant, otherAgent].map(idOf);
        expect(ids.every((id) => id !== undefined)).toBe(true);
        expect(new Set(ids).size).toBe(3);
        const mine = await jobsOf(h, a.t);
        expect(mine).toHaveLength(2);
        expect(new Set(mine.map((j) => j.agentId))).toEqual(new Set([a.t.agentId, second]));
        expect(await jobsOf(h, bTenant)).toHaveLength(1);
      });
    });
  });
});
