// add-batch-bridge task 7.1, over a real socket against the real batch surface (Postgres, Redis, a
// stub upstream) with the bridge wired as production's ProxyModule wires it: every bridged attempt
// is a WAITER held under a per-client bound (design D11). A buffered request, and a stream held
// like one, get a pre-header `429 batch_pending`; a stream on the default long hold gets only the
// transport preamble (`200`, SSE headers, comment keepalives) and, at a declared bound, one
// in-stream frame. The attempt is bound to AT MOST ONE job, ever: a released or discarded claim
// ends it, and it never claims or attaches again (U6 Q11).
//
// The knobs a case needs short (the hold bound, the backstop re-read, the early commit) are set on
// the live runtime objects and restored after each case, so a 50 s hold is exercised as a 0.7 s
// one: the SHAPE of every answer is the production one, the clock is what is scaled. The 60 s
// declared hold is the one case that really waits.
import request from 'supertest';
import type { App } from 'supertest/types';
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from '../../src/batch/bridge-wake.bus';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { PROXY_RUNTIME, type ProxyRuntime } from '../../src/proxy/proxy.config';
import type { StubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  addTier,
  backdate,
  bridgeTenant,
  eventually,
  holdClaims as holdClaimsOf,
  holdReservations as holdReservationsOf,
  jobOf,
  jobsOf,
  rawCall,
  runtime,
  settle,
  sweepAll,
  wire,
  type Protocol,
  type RawCall,
  type RawResponse,
} from './support';

/** What a wall-clock bound may overshoot by on a loaded machine: an upper bound is asserted, never
 * dropped. */
const SLACK_MS = 2_500;
/** A timer may fire a few milliseconds before the client's own clock says the bound passed. */
const EARLY_MS = 60;
const MINUTE = 60_000;
const PAST_WINDOW_MS = runtime.submissionUnknownMs + MINUTE;
const POLL = { 'x-polyrouter-bridge-hold': '0' } as const;
const CLAUDE_CODE = { 'user-agent': 'claude-cli/2.1.0 (external, cli)' } as const;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

describe('bridged holds over HTTP (add-batch-bridge task 7.1)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];

  const bridgeRt = (): Mutable<BridgeRuntime> =>
    h.app.get<BridgeRuntime>(BRIDGE_RUNTIME) as Mutable<BridgeRuntime>;
  const proxyRt = (): Mutable<ProxyRuntime> =>
    h.app.get<ProxyRuntime>(PROXY_RUNTIME) as Mutable<ProxyRuntime>;
  const registryCap = (): { maxHeld: number } => h.waiters as unknown as { maxHeld: number };
  const saved = {
    nonstreamHoldMs: 0,
    wakePollMs: 0,
    keepalive: { heartbeatMs: 0, earlyCommitMs: 0 },
    maxHeld: 0,
  };

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    // A real socket: a streamed answer is read as it arrives.
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    saved.nonstreamHoldMs = bridgeRt().nonstreamHoldMs;
    saved.wakePollMs = bridgeRt().wakePollMs;
    saved.keepalive = { ...proxyRt().streamKeepalive };
    saved.maxHeld = registryCap().maxHeld;
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    // A shared listing must not carry an earlier case's upstream jobs, and no earlier bridged row
    // may be left unfinished where a later match could adopt it.
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0, terminal_at = now()
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')`,
      [userIds],
    );
    setKnobs({
      nonstreamHoldMs: 700,
      wakePollMs: 150,
      keepalive: { heartbeatMs: 150, earlyCommitMs: 250 },
    });
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    h.stub.heldCreates.release();
    bridgeRt().nonstreamHoldMs = saved.nonstreamHoldMs;
    bridgeRt().wakePollMs = saved.wakePollMs;
    proxyRt().streamKeepalive = saved.keepalive;
    registryCap().maxHeld = saved.maxHeld;
    jest.restoreAllMocks();
  });

  function setKnobs(k: {
    nonstreamHoldMs?: number;
    wakePollMs?: number;
    keepalive?: { heartbeatMs: number; earlyCommitMs: number };
    maxHeld?: number;
  }): void {
    if (k.nonstreamHoldMs !== undefined) bridgeRt().nonstreamHoldMs = k.nonstreamHoldMs;
    if (k.wakePollMs !== undefined) bridgeRt().wakePollMs = k.wakePollMs;
    if (k.keepalive !== undefined) proxyRt().streamKeepalive = k.keepalive;
    if (k.maxHeld !== undefined) registryCap().maxHeld = k.maxHeld;
  }

  const tenant = (label: string, budget: { amount: number } | null = null): Promise<Tenant> =>
    bridgeTenant(h, userIds, label, { budget });

  const call = (
    t: Tenant,
    protocol: Protocol,
    body: object,
    headers: Record<string, string> = {},
  ): RawCall => {
    const c = rawCall(server, t, protocol, body, headers);
    open.push(c);
    return c;
  };

  /** The envelope's error body of a buffered response, in the client's protocol. */
  const bodyOf = (
    res: RawResponse,
  ): { error: { message: string; type?: string; code?: string } } => {
    const parsed = JSON.parse(res.text) as { error?: unknown; type?: string };
    return parsed as { error: { message: string; type?: string; code?: string } };
  };

  /** A pre-header `429 batch_pending` in the client's own envelope, with the fixed headers. */
  function expectPending(res: RawResponse, protocol: Protocol): void {
    expect(res.status).toBe(429);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    const body = bodyOf(res);
    if (protocol === 'openai') expect(body.error.code).toBe('batch_pending');
    else expect((JSON.parse(res.text) as { type: string }).type).toBe('error');
    expect(body.error.message).toMatch(/has not finished/);
    // No spend, limit or credit wording, and nothing a client would read as a plan limit.
    expect(body.error.message).not.toMatch(/spend|limit|credit|budget/i);
    expect(Object.keys(res.headers).filter((k) => k.startsWith('anthropic-ratelimit'))).toEqual([]);
    expect(res.headers['retry-after']).toBe(String(runtime.retryAfterS));
    expect(res.headers['x-should-retry']).toBe('true');
    expect(res.status).not.toBe(529);
  }

  /** Every error the stream carried in-stream, parsed, in the client's protocol. */
  function streamErrors(
    res: RawResponse,
    protocol: Protocol,
  ): Array<{ message: string; code?: string }> {
    const found: Array<{ message: string; code?: string }> = [];
    for (const block of res.text.split('\n\n')) {
      const data = block
        .split('\n')
        .find((l) => l.startsWith('data: '))
        ?.slice('data: '.length);
      if (data === undefined || data === '[DONE]') continue;
      const parsed = JSON.parse(data) as {
        type?: string;
        error?: { message: string; code?: string };
      };
      if (protocol === 'anthropic' ? parsed.type === 'error' : parsed.error !== undefined) {
        found.push({
          message: parsed.error?.message ?? '',
          ...(parsed.error?.code !== undefined ? { code: parsed.error.code } : {}),
        });
      }
    }
    return found;
  }

  const idOf = (res: RawResponse): string | undefined => {
    const v = res.headers['x-polyrouter-batch-id'];
    return typeof v === 'string' ? v : undefined;
  };

  const holdClaims = () => holdClaimsOf(h);
  const holdReservations = () => holdReservationsOf(h);

  const stubJobFor = (jobId: string): StubBatch => {
    const found = [...h.stub.batches.values()].find((b) =>
      b.requests.some((r) => r.custom_id === `pr-${jobId}`),
    );
    if (found === undefined) throw new Error(`no stub batch carries pr-${jobId}`);
    return found;
  };

  const cancelViaAgent = (t: Tenant, id: string) =>
    request(server).post(`/v1/batches/${id}/cancel`).set('Authorization', `Bearer ${t.key}`);

  describe.each(PROTOCOLS)('%s protocol', (protocol) => {
    /** A bridged tier on the OpenRouter-shaped stub, and its wire body. */
    async function jobFor(
      t: Tenant,
      label: string,
      model = `${label}-model`,
      shape: 'or' | 'ant' | 'oai' = 'or',
    ) {
      const tier = await addTier(h, t, { tier: `t-${label}`, shape, model });
      return { tier, body: wire(protocol, tier.tier) };
    }

    /** An ambiguous create answered after the one second hold: the row is open and has no waiter. */
    async function ambiguous(
      t: Tenant,
      shape: 'ant' | 'oai',
      label: string,
      over: Record<string, unknown> = {},
      headers: Record<string, string> = {},
    ) {
      const tier = await addTier(h, t, { tier: `t-${label}`, shape, model: `${label}-createdrop` });
      const body = wire(protocol, tier.tier, over);
      const first = await call(t, protocol, body, { ...SUBMISSION_HOLD, ...headers }).done;
      const jobs = await jobsOf(h, t);
      const job = jobs.find((j) => j.id === idOf(first)) ?? jobs[0]!;
      return { tier, body, job, first };
    }

    // ---------------------------------------------------------------- the pre-header hold
    describe('a pre-header hold', () => {
      it('a create that outlasts the bound still yields a 429 within it, while the create continues, and the retry attaches', async () => {
        const t = await tenant(`slow-${protocol}`);
        const { body } = await jobFor(t, 'slow', 'slow-createhold');
        setKnobs({ nonstreamHoldMs: 700 });
        const res = await call(t, protocol, body).done;

        expectPending(res, protocol);
        // No earlier byte: one write, at the bound, measured from arrival.
        expect(res.chunks).toHaveLength(1);
        expect(res.headMs!).toBeGreaterThanOrEqual(700 - EARLY_MS);
        expect(res.headMs!).toBeLessThan(700 + SLACK_MS);
        const [job] = await jobsOf(h, t);
        expect(idOf(res)).toBe(job!.id);
        expect(job).toMatchObject({ status: 'submitting', upstreamBatchId: null });
        expect(h.stub.heldCreates.count()).toBe(1);

        // The retry attaches to the submitting row: no second job, no second create.
        const retry = await call(t, protocol, body, POLL).done;
        expectPending(retry, protocol);
        expect(idOf(retry)).toBe(job!.id);
        expect(await jobsOf(h, t)).toHaveLength(1);
        expect(h.stub.heldCreates.count()).toBe(1);

        // The id is the caller's own: it reads back through this agent's door and is a 404 for
        // another tenant.
        const mine = await request(server)
          .get(`/v1/batches/${job!.id}`)
          .set('Authorization', `Bearer ${t.key}`);
        expect(mine.status).toBe(200);
        const stranger = await tenant(`stranger-${protocol}`);
        const theirs = await request(server)
          .get(`/v1/batches/${job!.id}`)
          .set('Authorization', `Bearer ${stranger.key}`);
        expect(theirs.status).toBe(404);

        // The detached create finishes and persists its id: nothing was orphaned.
        h.stub.heldCreates.release();
        await eventually(
          async () => (await jobOf(h, t, job!.id)).upstreamBatchId !== null,
          'the create to persist its id',
        );
      });

      it('a claim held past the bound answers the same 429 WITHOUT the id; the claim continues and the retry attaches to its row', async () => {
        const t = await tenant(`claimheld-${protocol}`);
        const { body } = await jobFor(t, 'claimheld');
        const claims = holdClaims();
        const res = await call(t, protocol, body).done;
        expectPending(res, protocol);
        // No row of its own may exist yet, so no id.
        expect(idOf(res)).toBeUndefined();
        expect(await jobsOf(h, t)).toHaveLength(0);

        claims.release();
        const job = await eventually(async () => (await jobsOf(h, t))[0], 'the claim to land');
        const retry = await call(t, protocol, body, POLL).done;
        expectPending(retry, protocol);
        expect(idOf(retry)).toBe(job.id);
        expect(await jobsOf(h, t)).toHaveLength(1);
      });

      it.each([
        ['the heartbeat', { heartbeatMs: 0, earlyCommitMs: 250 }],
        ['the early commit', { heartbeatMs: 150, earlyCommitMs: 0 }],
      ])(
        'with %s at 0 a stream is held pre-header: no byte until the 429',
        async (_name, keepalive) => {
          const t = await tenant(`zero-${protocol}-${keepalive.heartbeatMs}`);
          const { body } = await jobFor(t, 'zero');
          setKnobs({ keepalive, nonstreamHoldMs: 700 });
          const res = await call(t, protocol, { ...body, stream: true }).done;
          expectPending(res, protocol);
          expect(res.chunks).toHaveLength(1);
          expect(res.headMs!).toBeGreaterThanOrEqual(700 - EARLY_MS);
          const [job] = await jobsOf(h, t);
          expect(idOf(res)).toBe(job!.id);
        },
      );

      it.each([
        ['its User-Agent', CLAUDE_CODE],
        ['its session header', { 'x-claude-code-session-id': 'sess-1' }],
      ])(
        'Claude Code by %s gets the short hold whatever the early-commit delay',
        async (_n, headers) => {
          const t = await tenant(`cc-${protocol}-${Object.keys(headers)[0]}`);
          const { body } = await jobFor(t, 'cc');
          // The early commit (250 ms) is SHORTER than the bound (700 ms): it must be cancelled.
          setKnobs({ nonstreamHoldMs: 700, keepalive: { heartbeatMs: 150, earlyCommitMs: 250 } });
          const res = await call(t, protocol, { ...body, stream: true }, headers).done;
          expectPending(res, protocol);
          expect(res.chunks).toHaveLength(1);
          expect(res.headMs!).toBeGreaterThanOrEqual(700 - EARLY_MS);
        },
      );

      it('a declared 50 s hold on a stream is a pre-header hold, clamped to the instance’s own bound', async () => {
        const t = await tenant(`d50-${protocol}`);
        const { body } = await jobFor(t, 'd50');
        setKnobs({ nonstreamHoldMs: 600 });
        const res = await call(
          t,
          protocol,
          { ...body, stream: true },
          {
            'x-polyrouter-bridge-hold': '50',
          },
        ).done;
        expectPending(res, protocol);
        expect(res.headMs!).toBeGreaterThanOrEqual(600 - EARLY_MS);
        expect(res.headMs!).toBeLessThan(600 + SLACK_MS);
      });

      it('a malformed or negative hold header is ignored as absent, and the request is never refused for it', async () => {
        const t = await tenant(`bad-${protocol}`);
        const { body } = await jobFor(t, 'bad');
        setKnobs({ nonstreamHoldMs: 700 });
        // Buffered: held the full bound, whatever the garbage says.
        for (const headers of [
          { 'x-stainless-timeout': '-5' },
          { 'x-stainless-read-timeout': '' },
          { 'x-polyrouter-bridge-hold': 'abc' },
        ]) {
          const res = await call(t, protocol, body, headers).done;
          expectPending(res, protocol);
          expect(res.headMs!).toBeGreaterThanOrEqual(700 - EARLY_MS);
        }
        // Claude Code with a negative hold keeps its short hold (no headers, then the 429).
        const cc = await call(
          t,
          protocol,
          { ...body, stream: true },
          {
            ...CLAUDE_CODE,
            'x-polyrouter-bridge-hold': '-1',
          },
        ).done;
        expectPending(cc, protocol);
        expect(cc.chunks).toHaveLength(1);
        // A non-Claude-Code stream with a malformed hold takes the long hold: the preamble.
        const long = call(
          t,
          protocol,
          { ...body, stream: true },
          {
            'x-polyrouter-bridge-hold': 'abc',
          },
        );
        const head = await long.head;
        expect(head.status).toBe(200);
        expect(head.headers['content-type']).toMatch(/text\/event-stream/);
        long.abort();
        expect(await jobsOf(h, t)).toHaveLength(1);
      });

      it('a declared 0 answers at once, after the claim (or the attach)', async () => {
        const t = await tenant(`poll-${protocol}`);
        const { body } = await jobFor(t, 'poll', 'poll-createhold');
        setKnobs({ nonstreamHoldMs: 5_000 });
        const first = await call(t, protocol, body, POLL).done;
        expectPending(first, protocol);
        expect(first.headMs!).toBeLessThan(2_500);
        const [job] = await jobsOf(h, t);
        // The claim had committed, so it names its job, while the create is still parked.
        expect(idOf(first)).toBe(job!.id);
        const again = await call(t, protocol, body, POLL).done;
        expect(idOf(again)).toBe(job!.id);
        expect(await jobsOf(h, t)).toHaveLength(1);
      });
    });

    // ---------------------------------------------------------------- the long hold
    describe('the long hold', () => {
      it('sends only the transport preamble: 200, SSE headers, comment keepalives, naming the job the claim committed first', async () => {
        const t = await tenant(`long-${protocol}`);
        const { body } = await jobFor(t, 'long');
        // The early commit comes well after the claim commits.
        setKnobs({ keepalive: { heartbeatMs: 150, earlyCommitMs: 1_200 } });
        const c = call(t, protocol, { ...body, stream: true });
        const head = await c.head;
        expect(head.status).toBe(200);
        expect(head.headers['content-type']).toMatch(/text\/event-stream/);
        expect(head.headers['x-accel-buffering']).toBe('no');
        const [job] = await jobsOf(h, t);
        expect(idOf(head)).toBe(job!.id);
        await sleep(700);
        const mid = c.snapshot();
        expect(mid.text.length).toBeGreaterThan(0);
        // Comments only: never an `event: ping`, a `message_start` or any data frame.
        expect(mid.text).toMatch(/^(: keep-alive\n\n)+$/);
        expect(mid.text).not.toMatch(/ping|message_start|data:/);
        expect(mid.ended).toBe(false);

        // A client abort ends only the waiter: nothing is written or stamped, and the job runs on.
        c.abort();
        await eventually(() => h.waiters!.held === 0, 'the waiter to end');
        expect(await jobOf(h, t, job!.id)).toMatchObject({
          cancelRequested: false,
          bridgeDeliveredAt: null,
          bridgeClosedAt: null,
        });
        expect((await h.port.requestLogs.list(t.principal)).length).toBe(0);
        const done = await settle(h, t, job!.id);
        expect(done.status).toBe('completed');
        expect(done.bridgeDeliveredAt).toBeNull();
      });

      it('a claimer whose claim is held past the early commit sends its preamble without the id', async () => {
        const t = await tenant(`longheld-${protocol}`);
        const { body } = await jobFor(t, 'longheld');
        setKnobs({ keepalive: { heartbeatMs: 150, earlyCommitMs: 250 } });
        const claims = holdClaims();
        const c = call(t, protocol, { ...body, stream: true });
        const head = await c.head;
        expect(head.status).toBe(200);
        expect(idOf(head)).toBeUndefined();
        claims.release();
        const job = await eventually(async () => (await jobsOf(h, t))[0], 'the claim to land');
        // Its preamble is out, so the id can never be added: the stream still holds on the job.
        expect(idOf(c.snapshot())).toBeUndefined();
        await sleep(300);
        expect(c.snapshot().ended).toBe(false);
        expect(h.waiters!.hasLiveWaiter(job.id)).toBe(true);
        c.abort();
      });

      it('a re-attach sends a preamble that carries the id', async () => {
        const t = await tenant(`longattach-${protocol}`);
        const { body } = await jobFor(t, 'longattach');
        const first = await call(t, protocol, body, SUBMISSION_HOLD).done;
        const jobId = idOf(first)!;
        const c = call(t, protocol, { ...body, stream: true });
        const head = await c.head;
        expect(head.status).toBe(200);
        expect(idOf(head)).toBe(jobId);
        c.abort();
      });

      it('an early commit that fired before the bridge decided leaves the long hold, with one in-stream frame at the bound', async () => {
        const t = await tenant(`firstcommit-${protocol}`);
        const { body } = await jobFor(t, 'firstcommit');
        setKnobs({ nonstreamHoldMs: 700, keepalive: { heartbeatMs: 100, earlyCommitMs: 1 } });
        // The decision comes 300 ms in, long after the 1 ms early commit.
        const real = h.bridge!.hook.lookup.bind(h.bridge!.hook);
        jest.spyOn(h.bridge!.hook, 'lookup').mockImplementation(async (...args) => {
          await sleep(300);
          return real(...args);
        });
        const res = await call(t, protocol, { ...body, stream: true }, CLAUDE_CODE).done;
        // Claude Code would have been held pre-header; the preamble is already out, so it is the
        // long hold with an in-stream bound at the pre-header bound.
        expect(res.status).toBe(200);
        expect(res.ended).toBe(true);
        const errors = streamErrors(res, protocol);
        expect(errors).toHaveLength(1);
        expect(errors[0]!.message).toMatch(/has not finished/);
        if (protocol === 'openai') expect(errors[0]!.code).toBe('batch_pending');
        const last = res.chunks[res.chunks.length - 1]!;
        expect(last.atMs).toBeGreaterThanOrEqual(700 - EARLY_MS);
        expect(last.atMs).toBeLessThan(700 + SLACK_MS);
      });

      it('Claude Code that declares 120 s takes the long hold: the preamble, not a pre-header 429', async () => {
        const t = await tenant(`cc120-${protocol}`);
        const { body } = await jobFor(t, 'cc120');
        const c = call(
          t,
          protocol,
          { ...body, stream: true },
          {
            ...CLAUDE_CODE,
            'x-polyrouter-bridge-hold': '120',
          },
        );
        const head = await c.head;
        expect(head.status).toBe(200);
        expect(head.headers['content-type']).toMatch(/text\/event-stream/);
        c.abort();
      });
    });

    // ---------------------------------------------------------------- the held cap
    it('BRIDGE_MAX_HELD refuses new work with bridge_capacity at once, and a re-attach with batch_pending, never capacity', async () => {
      const t = await tenant(`held-${protocol}`);
      const tier = await addTier(h, t, {
        tier: 't-held',
        shape: 'or',
        model: 'held-createhold',
      });
      const body = (n: number) =>
        wire(protocol, tier.tier, { messages: [{ role: 'user', content: `question ${n}` }] });
      setKnobs({ nonstreamHoldMs: 8_000, maxHeld: 2 });
      const a = call(t, protocol, body(1));
      const b = call(t, protocol, body(2));
      await eventually(() => h.waiters!.held === 2, 'two held waiters');
      // Both claims have landed (a waiter registers before its claim commits).
      await eventually(async () => (await jobsOf(h, t)).length === 2, 'both claims to commit');

      // New work: refused at once, retryable, before any claim or create.
      const jobsBefore = (await jobsOf(h, t)).length;
      const refused = await call(t, protocol, body(3)).done;
      expect(refused.status).toBe(429);
      expect(refused.headMs!).toBeLessThan(2_500);
      if (protocol === 'openai') expect(bodyOf(refused).error.code).toBe('bridge_capacity');
      expect(refused.headers['retry-after']).toBe(String(runtime.retryAfterS));
      expect(refused.headers['x-should-retry']).toBe('true');
      expect((await jobsOf(h, t)).length).toBe(jobsBefore);

      // A re-attach asks for no new work: batch_pending, with the same Retry-After.
      const reattach = await call(t, protocol, body(1)).done;
      expect(reattach.status).toBe(429);
      expect(reattach.headMs!).toBeLessThan(2_500);
      if (protocol === 'openai') expect(bodyOf(reattach).error.code).toBe('batch_pending');
      expect(reattach.headers['retry-after']).toBe(String(runtime.retryAfterS));
      expect(h.waiters!.held).toBe(2);

      a.abort();
      b.abort();
      await eventually(() => h.waiters!.held === 0, 'the held waiters to end');
    });

    // ---------------------------------------------------------------- what ends a waiter
    it('a client abort writes no row and stamps nothing, and the job keeps advancing', async () => {
      const t = await tenant(`abort-${protocol}`);
      const { body } = await jobFor(t, 'abort');
      setKnobs({ nonstreamHoldMs: 8_000 });
      const first = await call(t, protocol, body, SUBMISSION_HOLD).done;
      const jobId = idOf(first)!;
      // The create runs detached; settle() below needs the upstream job to exist.
      await eventually(
        async () => (await jobOf(h, t, jobId)).upstreamBatchId !== null,
        'the create to land',
      );
      const logs = (await h.port.requestLogs.list(t.principal)).length;

      const c = call(t, protocol, body);
      await eventually(() => h.waiters!.hasLiveWaiter(jobId), 'the attached waiter');
      c.abort();
      await eventually(() => h.waiters!.held === 0, 'the waiter to end');
      expect((await h.port.requestLogs.list(t.principal)).length).toBe(logs);
      expect(await jobOf(h, t, jobId)).toMatchObject({
        bridgeDeliveredAt: null,
        cancelRequested: false,
      });
      // The job runs on to its end, and a later retry attaches to it.
      const done = await settle(h, t, jobId);
      expect(done.status).toBe('completed');
      expect(done.bridgeDeliveredAt).toBeNull();
      expect(await jobsOf(h, t)).toHaveLength(1);
    });

    it('an owner’s cancel of an unverified match-adopted job a waiter holds on answers batch_failed at its next re-read', async () => {
      const t = await tenant(`mcancel-${protocol}`);
      const { body, job } = await ambiguous(t, 'ant', 'mcancel');
      const upstream = stubJobFor(job.id);
      // Adopted by match, before the release window: the row's upstream id is unverified.
      await backdate(h, job.id, 150_000);
      upstream.created_at -= 150;
      for (let i = 0; i < 2; i += 1) await sweepAll(h);
      expect(await jobOf(h, t, job.id)).toMatchObject({
        bridgeEchoUnverified: true,
        bridgeClosedAt: null,
      });

      setKnobs({ nonstreamHoldMs: 8_000 });
      const waiter = call(t, protocol, body);
      await eventually(() => h.waiters!.hasLiveWaiter(job.id), 'the waiter to attach');
      expect((await cancelViaAgent(t, job.id)).status).toBe(202);
      const res = await waiter.done;
      expect(res.status).toBe(502);
      expect(res.headMs!).toBeLessThan(2_500);
      if (protocol === 'openai') expect(bodyOf(res).error.code).toBe('batch_failed');
      expect(res.headers['x-should-retry']).toBe('false');
      expect(res.headers['retry-after']).toBeUndefined();
      expect(idOf(res)).toBe(job.id);
      // No upstream cancel was sent for an id that is not proven to be this job's, and no second
      // job was made.
      expect(upstream.cancel_initiated).toBe(false);
      expect(await jobsOf(h, t)).toHaveLength(1);
    });

    it('an owner’s cancel of an unadopted job keeps its claim past the release window: a waiter, and a later attempt, get batch_failed, never new work', async () => {
      const t = await tenant(`ucancel-${protocol}`);
      const { body, job } = await ambiguous(t, 'ant', 'ucancel');
      setKnobs({ nonstreamHoldMs: 8_000 });
      const waiter = call(t, protocol, body);
      await eventually(() => h.waiters!.hasLiveWaiter(job.id), 'the waiter to attach');
      expect((await cancelViaAgent(t, job.id)).status).toBe(202);
      const res = await waiter.done;
      expect(res.status).toBe(502);
      expect(res.headers['x-should-retry']).toBe('false');
      expect(idOf(res)).toBe(job.id);

      // Past the window the release sweep SKIPS the row: its claim stays open.
      await backdate(h, job.id, PAST_WINDOW_MS);
      expect(await h.sweeps!.releaseUnadopted()).not.toContain(job.id);
      const creates = h.stub.batches.size;
      const later = await call(t, protocol, body, POLL).done;
      expect(later.status).toBe(502);
      expect(later.headers['x-should-retry']).toBe('false');
      expect(idOf(later)).toBe(job.id);
      expect(await jobsOf(h, t)).toHaveLength(1);
      expect(h.stub.batches.size).toBe(creates);
    });

    // ---------------------------------------------------- a vanished or released claim
    describe('a vanished or released claim ends the attempt, and it never claims or attaches again', () => {
      const WAITERS = [
        { name: 'a buffered waiter', stream: false, headers: {} as Record<string, string> },
        { name: 'a pre-header stream (Claude Code)', stream: true, headers: CLAUDE_CODE },
      ] as const;
      const WAKES = [
        { name: 'on the discarded wake', suppress: false },
        { name: 'with the wake suppressed, at the next re-read', suppress: true },
      ] as const;

      for (const w of WAITERS) {
        for (const wake of WAKES) {
          it(`a discarded row ends ${w.name} ${wake.name}: batch_pending with no id, no second claim`, async () => {
            const t = await tenant(`vanish-${protocol}-${w.stream}-${wake.suppress}`, {
              amount: 0.0001,
            });
            const { body } = await jobFor(t, 'vanish');
            setKnobs({ nonstreamHoldMs: 8_000 });
            const reservations = holdReservations();
            const claimer = call(t, protocol, body);
            await eventually(() => reservations.reached(), 'the reservation to be held');
            const [row] = await jobsOf(h, t);
            expect(row).toBeDefined();

            const waiter = call(
              t,
              protocol,
              w.stream ? { ...body, stream: true } : body,
              w.headers,
            );
            await eventually(() => h.waiters!.held === 2, 'the waiter to attach');
            const lookup = jest.spyOn(h.port.bridge, 'lookupOpen');
            const claim = jest.spyOn(h.port.bridge, 'claim');
            if (wake.suppress) {
              const bus = h.app.get<BridgeWakeBus>(BRIDGE_WAKE_BUS);
              const publish = bus.publish.bind(bus);
              jest.spyOn(bus, 'publish').mockImplementation((e) => {
                if (e.kind !== 'discarded') publish(e);
              });
            }
            const creates = h.stub.batches.size;
            reservations.release();
            const [a, b] = await Promise.all([claimer.done, waiter.done]);

            // The claimer meets its own refusal, with no id.
            expect(a.status).toBe(402);
            expect(idOf(a)).toBeUndefined();
            // The attached waiter is no longer bound to a live job: the pre-header 429, no id.
            expectPending(b, protocol);
            expect(idOf(b)).toBeUndefined();
            expect(b.chunks).toHaveLength(1);
            // It never ran claim-or-attach again, and nothing was bought.
            expect(lookup).not.toHaveBeenCalled();
            expect(claim).not.toHaveBeenCalled();
            expect(await jobsOf(h, t)).toHaveLength(0);
            expect(h.stub.batches.size).toBe(creates);
            expect(h.waiters!.held).toBe(0);

            // Its client's next attempt runs the lookup afresh and meets the refusal itself.
            const next = await call(t, protocol, body, POLL).done;
            expect(next.status).toBe(402);
            expect(idOf(next)).toBeUndefined();
          });
        }
      }

      it('a claim released by the ambiguity window ends a buffered OpenAI waiter in batch_pending, never batch_failed, and its next attempt claims new work', async () => {
        const t = await tenant(`release-${protocol}`);
        const { body, job } = await ambiguous(t, 'oai', 'release');
        setKnobs({ nonstreamHoldMs: 8_000 });
        const waiter = call(t, protocol, body);
        await eventually(() => h.waiters!.hasLiveWaiter(job.id), 'the waiter to attach');
        const lookup = jest.spyOn(h.port.bridge, 'lookupOpen');
        const claim = jest.spyOn(h.port.bridge, 'claim');
        const creates = h.stub.batches.size;

        await backdate(h, job.id, PAST_WINDOW_MS);
        expect(await h.sweeps!.releaseUnadopted()).toContain(job.id);
        // The sweep closes the claim AND marks the row cancelled in one go: released outranks it.
        expect(await jobOf(h, t, job.id)).toMatchObject({ cancelRequested: true });
        const res = await waiter.done;
        expectPending(res, protocol);
        expect(idOf(res)).toBeUndefined();
        expect(lookup).not.toHaveBeenCalled();
        expect(claim).not.toHaveBeenCalled();
        expect(await jobsOf(h, t)).toHaveLength(1);
        expect(h.stub.batches.size).toBe(creates);

        // Its client's next attempt claims NEW work Y, whose answer names Y, never the released row.
        lookup.mockRestore();
        claim.mockRestore();
        const next = await call(t, protocol, body, SUBMISSION_HOLD).done;
        const jobs = await jobsOf(h, t);
        expect(jobs).toHaveLength(2);
        const fresh = jobs.find((j) => j.id !== job.id)!;
        expect(idOf(next)).toBe(fresh.id);
        expectPending(next, protocol);
      });

      it('a released waiter never takes another identical request’s open slot', async () => {
        const t = await tenant(`slot-${protocol}`);
        const tier = await addTier(h, t, {
          tier: 't-slot',
          shape: 'ant',
          model: 'slot-createdrop',
        });
        const body = wire(protocol, tier.tier);
        // Two concurrent fresh calls: X in slot 0 and Z in slot 1.
        const fresh = { ...SUBMISSION_HOLD, 'x-stainless-retry-count': '0' };
        await Promise.all([
          call(t, protocol, body, fresh).done,
          call(t, protocol, body, fresh).done,
        ]);
        const jobs = await jobsOf(h, t);
        expect(jobs.map((j) => j.bridgeSlot).sort()).toEqual([0, 1]);

        setKnobs({ nonstreamHoldMs: 8_000 });
        const waiter = call(t, protocol, body);
        const x = await eventually(
          () => jobs.find((j) => h.waiters!.hasLiveWaiter(j.id)),
          'the waiter to attach to one slot',
        );
        const z = jobs.find((j) => j.id !== x.id)!;
        const lookup = jest.spyOn(h.port.bridge, 'lookupOpen');
        await backdate(h, x.id, PAST_WINDOW_MS);
        expect(await h.sweeps!.releaseUnadopted()).toEqual([x.id]);
        const res = await waiter.done;
        expectPending(res, protocol);
        expect(idOf(res)).toBeUndefined();
        // Z's live-waiter count never moved, and nothing of Z's reached that attempt.
        expect(h.waiters!.hasLiveWaiter(z.id)).toBe(false);
        expect(lookup).not.toHaveBeenCalled();
        lookup.mockRestore();

        // The client's next attempt runs the lookup afresh and attaches to Z, naming Z.
        const next = await call(t, protocol, body, POLL).done;
        expect(idOf(next)).toBe(z.id);
        expect(await jobsOf(h, t)).toHaveLength(2);
      });

      it('a stream whose headers are sent never re-binds: a release after the preamble ends it with one retryable frame', async () => {
        const t = await tenant(`afterpre-${protocol}`);
        const { body, job } = await ambiguous(t, 'ant', 'afterpre');
        const c = call(t, protocol, { ...body, stream: true });
        const head = await c.head;
        expect(head.status).toBe(200);
        // A re-attach: the preamble names X.
        expect(idOf(head)).toBe(job.id);
        const lookup = jest.spyOn(h.port.bridge, 'lookupOpen');
        const claim = jest.spyOn(h.port.bridge, 'claim');
        const creates = h.stub.batches.size;

        await backdate(h, job.id, PAST_WINDOW_MS);
        expect(await h.sweeps!.releaseUnadopted()).toContain(job.id);
        const res = await c.done;
        expect(res.ended).toBe(true);
        const errors = streamErrors(res, protocol);
        expect(errors).toHaveLength(1);
        expect(errors[0]!.message).toMatch(/has not finished/);
        // It claimed and attached to nothing, and no other job's answer was written.
        expect(lookup).not.toHaveBeenCalled();
        expect(claim).not.toHaveBeenCalled();
        expect(h.stub.batches.size).toBe(creates);
        expect(await jobsOf(h, t)).toHaveLength(1);
        lookup.mockRestore();
        claim.mockRestore();

        // Its next attempt claims new work Y, whose own headers name Y.
        const next = await call(t, protocol, body, SUBMISSION_HOLD).done;
        const jobs = await jobsOf(h, t);
        expect(jobs).toHaveLength(2);
        expect(idOf(next)).toBe(jobs.find((j) => j.id !== job.id)!.id);
      });

      it('a long-held stream whose preamble went out before any binding ends the same way when its job is released', async () => {
        const t = await tenant(`prebind-${protocol}`);
        const tier = await addTier(h, t, {
          tier: 't-prebind',
          shape: 'ant',
          model: 'prebind-createdrop',
        });
        const body = wire(protocol, tier.tier);
        // Claimer A: a long-held stream whose claim is held past the early commit (no id sent).
        const claims = holdClaims();
        const c = call(t, protocol, { ...body, stream: true });
        const head = await c.head;
        expect(head.status).toBe(200);
        expect(idOf(head)).toBeUndefined();
        claims.release();
        const job = await eventually(async () => (await jobsOf(h, t))[0], 'the claim to land');
        // The create is ambiguous (createdrop): the row stays unadopted and its claim open.
        await eventually(
          async () => (await jobOf(h, t, job.id)).status === 'submitting',
          'the create to end ambiguously',
        );
        await backdate(h, job.id, PAST_WINDOW_MS);
        expect(await h.sweeps!.releaseUnadopted()).toContain(job.id);
        const res = await c.done;
        expect(res.ended).toBe(true);
        const errors = streamErrors(res, protocol);
        expect(errors).toHaveLength(1);
        expect(errors[0]!.message).toMatch(/has not finished/);
      });
    });

    // ----------------------------------------- a claimer's own refusal after its preamble
    it('a claimer refused after its preamble receives the refusal itself; an attached stream ends in batch_pending; the next attempt meets the 402', async () => {
      const t = await tenant(`refused-${protocol}`, { amount: 0.0001 });
      const { body } = await jobFor(t, 'refused');
      // The preamble goes out at 400 ms, after the claim commits and while the reservation is held.
      setKnobs({ keepalive: { heartbeatMs: 150, earlyCommitMs: 400 } });
      const reservations = holdReservations();
      const claimer = call(t, protocol, { ...body, stream: true });
      await eventually(() => reservations.reached(), 'the reservation to be held');
      const attached = call(t, protocol, { ...body, stream: true });
      const [aHead, bHead] = await Promise.all([claimer.head, attached.head]);
      const [row] = await jobsOf(h, t);
      // Both preambles name the committed job.
      expect(aHead.status).toBe(200);
      expect(idOf(aHead)).toBe(row!.id);
      expect(bHead.status).toBe(200);
      expect(idOf(bHead)).toBe(row!.id);

      reservations.release();
      const [a, b] = await Promise.all([claimer.done, attached.done]);
      // The claimer: exactly one in-stream budget refusal, never batch_pending.
      const aErrors = streamErrors(a, protocol);
      expect(aErrors).toHaveLength(1);
      expect(aErrors[0]!.message).toMatch(/budget exceeded/);
      expect(a.text).not.toMatch(/has not finished/);
      // The attached stream: exactly one retryable in-stream batch_pending.
      const bErrors = streamErrors(b, protocol);
      expect(bErrors).toHaveLength(1);
      expect(bErrors[0]!.message).toMatch(/has not finished/);
      expect(b.text).not.toMatch(/budget exceeded/);
      expect(await jobsOf(h, t)).toHaveLength(0);

      // The next attempt gets the 402 itself, pre-header and without an id.
      const next = await call(t, protocol, body, POLL).done;
      expect(next.status).toBe(402);
      expect(idOf(next)).toBeUndefined();
    });

    it('a refused claimer whose claim was held past its preamble (no id sent) ends the same way', async () => {
      const t = await tenant(`refused2-${protocol}`, { amount: 0.0001 });
      const { body } = await jobFor(t, 'refused2');
      setKnobs({ keepalive: { heartbeatMs: 150, earlyCommitMs: 250 } });
      const claims = holdClaims();
      const c = call(t, protocol, { ...body, stream: true });
      const head = await c.head;
      expect(head.status).toBe(200);
      expect(idOf(head)).toBeUndefined();
      claims.release();
      const res = await c.done;
      const errors = streamErrors(res, protocol);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toMatch(/budget exceeded/);
      expect(res.text).not.toMatch(/has not finished/);
      expect(await jobsOf(h, t)).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------- the declared 60 s hold
  it('a declared hold of 60 s or more bounds the long hold at that many seconds, ending in one in-stream batch_pending frame', async () => {
    const t = await tenant('d60');
    const tier = await addTier(h, t, { tier: 't-d60', shape: 'or', model: 'd60-model' });
    // Few keepalives: the case really waits a minute.
    setKnobs({ keepalive: { heartbeatMs: 5_000, earlyCommitMs: 250 } });
    const calls = PROTOCOLS.map((protocol) =>
      call(
        t,
        protocol,
        { ...wire(protocol, tier.tier), stream: true },
        {
          'x-polyrouter-bridge-hold': '60',
        },
      ),
    );
    const results = await Promise.all(calls.map((c) => c.done));
    results.forEach((res, i) => {
      const protocol = PROTOCOLS[i]!;
      expect(res.status).toBe(200);
      expect(res.ended).toBe(true);
      const errors = streamErrors(res, protocol);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toMatch(/has not finished/);
      const last = res.chunks[res.chunks.length - 1]!;
      expect(last.atMs).toBeGreaterThanOrEqual(60_000 - EARLY_MS);
      expect(last.atMs).toBeLessThan(60_000 + 10_000);
    });
  }, 120_000);
});
