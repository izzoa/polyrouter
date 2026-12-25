// add-batch-bridge tasks 9.1 and 9.2 (design D13, D16), over a real socket against the real batch
// surface (Postgres, Redis, a stub upstream) with the bridge wired as production's ProxyModule
// wires it: a finished job's result is re-read from the upstream and rendered exactly like a
// synchronous answer, and every failure is delivered as a fixed, protocol-shaped error with an
// honest retry signal, each naming the caller's own job while the attempt is bound to it.
import type { ServerResponse } from 'node:http';
import { BatchUpstreamNotFoundError } from '@polyrouter/data-plane';
import type { BatchJobRow } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BatchService } from '../../src/batch/batch.service';
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from '../../src/batch/bridge-wake.bus';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { PROXY_RUNTIME, type ProxyRuntime } from '../../src/proxy/proxy.config';
import { StreamDrainRegistry } from '../../src/proxy/stream-drain.registry';
import type { StubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import {
  afterPreamble,
  errorBody,
  holdResultReads,
  idOf,
  liveJob,
  streamErrors,
  untilTerminal,
} from './delivery-support';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  addTier,
  backdate,
  bridgeTenant,
  eventually,
  holdClaims as holdClaimsOf,
  jobOf,
  jobsOf,
  post,
  rawCall,
  runtime,
  settle,
  stubOf,
  sweepAll,
  wire,
  type Protocol,
  type ProviderShape,
  type RawCall,
  type RawResponse,
} from './support';

const POLL = { 'x-polyrouter-bridge-hold': '0' } as const;
const CLAUDE_CODE = { 'user-agent': 'claude-cli/2.1.0 (external, cli)' } as const;
const FRESH = { 'x-polyrouter-bridge-fresh': '1' } as const;
const SHAPES: readonly ProviderShape[] = ['or', 'ant'];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PAST_GRACE_MS = 150_000;
const PAST_RELEASE_MS = runtime.submissionUnknownMs + MINUTE;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

describe('bridged delivery over HTTP (add-batch-bridge tasks 9.1 and 9.2)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  const saved = {
    nonstreamHoldMs: 0,
    wakePollMs: 0,
    keepalive: { heartbeatMs: 0, earlyCommitMs: 0 },
  };

  const bridgeRt = (): Mutable<BridgeRuntime> =>
    h.app.get<BridgeRuntime>(BRIDGE_RUNTIME) as Mutable<BridgeRuntime>;
  const proxyRt = (): Mutable<ProxyRuntime> =>
    h.app.get<ProxyRuntime>(PROXY_RUNTIME) as Mutable<ProxyRuntime>;

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    saved.nonstreamHoldMs = bridgeRt().nonstreamHoldMs;
    saved.wakePollMs = bridgeRt().wakePollMs;
    saved.keepalive = { ...proxyRt().streamKeepalive };
  }, 90_000);

  afterAll(async () => {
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
    // The early commit sits well past the time a pre-header attempt takes to reach the bridge, so
    // a slow machine cannot send the preamble (a `200`) ahead of a pre-header answer; the cases
    // that want the preamble wait for it.
    proxyRt().streamKeepalive = { heartbeatMs: 150, earlyCommitMs: 1_500 };
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    h.stub.heldCreates.release();
    bridgeRt().nonstreamHoldMs = saved.nonstreamHoldMs;
    bridgeRt().wakePollMs = saved.wakePollMs;
    proxyRt().streamKeepalive = saved.keepalive;
    jest.restoreAllMocks();
  });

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

  const job = (t: Tenant, label: string, protocol: Protocol, shape: ProviderShape = 'or') =>
    liveJob(h, server, t, label, { protocol, shape });

  /** Synchronous chat calls the stub has served (a batch create or a poll is not one). */
  const chatCalls = (): number =>
    h.stub.requests.filter((r) => /\/(?:chat\/completions|messages)$/.test(r.path.split('?')[0]!))
      .length;

  const delivered = async (t: Tenant, id: string): Promise<Date | null> =>
    (await jobOf(h, t, id)).bridgeDeliveredAt;

  /** The text of the result a stub completion carries, in the client's own protocol. */
  const resultText = (protocol: Protocol, res: { text: string }): string =>
    protocol === 'openai'
      ? (JSON.parse(res.text) as { choices: Array<{ message: { content: string } }> }).choices[0]!
          .message.content
      : (JSON.parse(res.text) as { content: Array<{ text: string }> }).content[0]!.text;

  /** A completed upstream batch whose one item FAILED with this upstream status. */
  const failItem = (upstream: StubBatch, jobId: string, status: number): void => {
    upstream.results = [
      {
        custom_id: `pr-${jobId}`,
        response: null,
        error: { code: status, message: 'stub item failure' },
      },
    ];
    upstream.status = 'completed';
  };

  // =============================================================================== 9.1: the result
  describe.each(PROTOCOLS)('%s client: a delivered result', (protocol) => {
    it.each(SHAPES)(
      'on the %s provider shape: a normal response, no synchronous call, naming its job, identical on redelivery',
      async (shape) => {
        const t = await tenant(`res-${protocol}-${shape}`);
        const j = await job(t, `res-${shape}`, protocol, shape);
        const done = await settle(h, t, j.job.id);
        expect(done).toMatchObject({ status: 'completed', completedCount: 1 });
        const before = chatCalls();

        const first = await call(t, protocol, j.body, POLL).done;
        expect(first.status).toBe(200);
        expect(first.headers['content-type']).toMatch(/application\/json/);
        expect(resultText(protocol, first)).toBe(`Hello pr-${j.job.id}`);
        // It names its own job, and the whole header set is the synchronous path's plus that one.
        expect(idOf(first)).toBe(j.job.id);
        expect(Object.keys(first.headers).filter((k) => k.startsWith('x-polyrouter'))).toEqual([
          'x-polyrouter-batch-id',
        ]);
        // No synchronous call to any entry: the result was re-read from the batch upstream.
        expect(chatCalls()).toBe(before);

        // A redelivery is byte-identical and carries the same id.
        const again = await call(t, protocol, j.body, POLL).done;
        expect(again.text).toBe(first.text);
        expect(idOf(again)).toBe(j.job.id);
        expect(chatCalls()).toBe(before);

        // The id reads back through that agent's own batch read, and is a 404 for another tenant.
        const own = await request(server)
          .get(`/v1/batches/${j.job.id}`)
          .set(
            protocol === 'openai' ? { Authorization: `Bearer ${t.key}` } : { 'x-api-key': t.key },
          );
        expect(own.status).toBe(200);
        expect((own.body as { id: string }).id).toBe(j.job.id);
        const other = await tenant(`res-other-${protocol}-${shape}`);
        const theirs = await request(server)
          .get(`/v1/batches/${j.job.id}`)
          .set(
            protocol === 'openai'
              ? { Authorization: `Bearer ${other.key}` }
              : { 'x-api-key': other.key },
          );
        expect(theirs.status).toBe(404);

        // One job, one row: a delivery never re-records.
        expect(await jobsOf(h, t)).toHaveLength(1);
      },
    );

    it('has the synchronous path’s content type and header set, plus only the job id', async () => {
      const t = await tenant(`sync-${protocol}`);
      const j = await job(t, 'sync', protocol);
      await settle(h, t, j.job.id);
      // add-request-id-echo-and-tag: a bridged answer names no request row, and a bridged
      // turn's row records no tag.
      const bridged = await call(t, protocol, j.body, { ...POLL, 'x-polyrouter-tag': 'cron-a' })
        .done;
      expect(bridged.headers['x-polyrouter-request-id']).toBeUndefined();
      const turnRows = await h.pool.query<{ client_tag: string | null }>(
        'SELECT client_tag FROM request_log WHERE owner_user_id = $1',
        [t.userId],
      );
      expect(turnRows.rows).toEqual([{ client_tag: null }]);
      // The same request shape to an ordinary (unreserved) model: the synchronous path.
      const model = protocol === 'openai' ? 'gpt-4o' : 'claude-x';
      const sync = await post(server, t, protocol, wire(protocol, model));
      expect(sync.status).toBe(200);
      expect(bridged.headers['content-type']).toBe(sync.headers['content-type']);
      // The synchronous path's one extra header is the request id (add-request-id-echo-and-tag).
      expect(sync.headers['x-polyrouter-request-id']).toBeDefined();
      const names = (headers: Record<string, unknown>): string[] =>
        Object.keys(headers)
          .filter((k) => !['x-polyrouter-batch-id', 'x-polyrouter-request-id', 'date'].includes(k))
          .sort();
      expect(names(bridged.headers)).toEqual(names(sync.headers));
    });

    it('streams the result as a complete frame sequence whose first byte is the result’s own', async () => {
      const t = await tenant(`stream-${protocol}`);
      const j = await job(t, 'stream', protocol);
      await settle(h, t, j.job.id);
      const res = await call(t, protocol, { ...j.body, stream: true }, POLL).done;
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/event-stream/);
      expect(idOf(res)).toBe(j.job.id);
      expect(res.ended).toBe(true);
      // Pre-header hold: nothing was sent before the result, so the very first byte is a frame.
      expect(res.text.startsWith(': keep-alive')).toBe(false);
      expect(res.text).toContain(`Hello pr-${j.job.id}`);
      if (protocol === 'openai') {
        expect(res.text.startsWith('data: {')).toBe(true);
        expect(res.text.trimEnd().endsWith('data: [DONE]')).toBe(true);
      } else {
        expect(res.text.startsWith('event: message_start')).toBe(true);
        expect(res.text).toContain('event: message_stop');
      }
    });

    it('a long-held stream sends only comments until the result, then the result’s frames, naming its job', async () => {
      const t = await tenant(`long-${protocol}`);
      const j = await job(t, 'long', protocol);
      // The early commit (1.5 s) comes well after the re-attach has bound its waiter and still
      // fires while the job runs: the preamble then names the job the attempt is bound to.
      const c = call(t, protocol, { ...j.body, stream: true });
      const head = await c.head;
      expect(head.status).toBe(200);
      expect(idOf(head)).toBe(j.job.id);
      await eventually(() => c.snapshot().text.length > 0, 'the preamble keepalives');
      expect(c.snapshot().text).toMatch(/^(: keep-alive\n\n)+$/);
      expect(c.snapshot().text).not.toMatch(/message_start|ping|data:/);

      await settle(h, t, j.job.id);
      const res = await c.done;
      expect(res.ended).toBe(true);
      // The first model byte is a frame of the result, after nothing but comments.
      const body = afterPreamble(res.text);
      expect(body.startsWith(protocol === 'openai' ? 'data: {' : 'event: message_start')).toBe(
        true,
      );
      expect(body).toContain(`Hello pr-${j.job.id}`);
      await eventually(async () => (await delivered(t, j.job.id)) !== null, 'the delivery stamp');
    });

    it('a long-held stream whose early commit fired BEFORE its claim committed delivers the same result without the id', async () => {
      const t = await tenant(`early-${protocol}`);
      const tier = await addTier(h, t, {
        tier: `t-early-${protocol}`,
        shape: 'or',
        model: `early-${protocol}-m`,
      });
      const body = wire(protocol, tier.tier);
      // The claim is held past the early commit: the preamble goes out with no job to name.
      const claims = holdClaimsOf(h);
      const c = call(t, protocol, { ...body, stream: true });
      const head = await c.head;
      expect(head.status).toBe(200);
      expect(idOf(head)).toBeUndefined();
      claims.release();
      const row = await eventually(
        async () => (await jobsOf(h, t))[0] ?? null,
        'the claim to land',
      );
      await eventually(
        async () => (await jobOf(h, t, row.id)).upstreamBatchId !== null,
        'the create to land',
      );
      await settle(h, t, row.id);
      const res = await c.done;
      expect(res.ended).toBe(true);
      expect(idOf(res)).toBeUndefined();
      expect(afterPreamble(res.text)).toContain(`Hello pr-${row.id}`);
      expect(streamErrors(res, protocol)).toEqual([]);
    });

    it('a delivering stream has left the waiter set and is an ordinary active stream', async () => {
      const t = await tenant(`active-${protocol}`);
      const j = await job(t, 'active', protocol);
      await settle(h, t, j.job.id);
      const reads = holdResultReads(h);
      const active = (): number =>
        (h.app.get(StreamDrainRegistry) as unknown as { active: Set<unknown> }).active.size;
      const c = call(t, protocol, { ...j.body, stream: true }, POLL);
      await eventually(() => reads.reads() === 1, 'the delivery to start its upstream read');
      // Before the first result byte: out of the bridge's waiter set, yet tracked by the drain.
      expect(h.waiters!.held).toBe(0);
      expect(active()).toBe(1);
      expect(c.snapshot().text).toBe('');
      reads.release();
      const res = await c.done;
      expect(res.ended).toBe(true);
      expect(res.text).toContain(`Hello pr-${j.job.id}`);
      await eventually(() => active() === 0, 'the stream to leave the drain registry');
    });
  });

  // ======================================================================= delivery is stamped
  describe('bridge_delivered_at', () => {
    it('is stamped once, when the response finishes, and a later delivery never overwrites it', async () => {
      const t = await tenant('stamp-once');
      const j = await job(t, 'stamp-once', 'openai');
      await settle(h, t, j.job.id);
      expect(await delivered(t, j.job.id)).toBeNull();
      const first = await call(t, 'openai', j.body, POLL).done;
      expect(first.status).toBe(200);
      const stamp = await eventually(() => delivered(t, j.job.id), 'the first delivery’s stamp');
      await call(t, 'openai', j.body, POLL).done;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await delivered(t, j.job.id))!.getTime()).toBe(stamp.getTime());
    });

    it('is not stamped when the socket is destroyed mid-write, and the retry receives the result again', async () => {
      const t = await tenant('stamp-cut');
      const j = await job(t, 'stamp-cut', 'openai');
      await settle(h, t, j.job.id);
      // The first delivery's socket is destroyed instead of ended: the client never gets a full
      // response, and the response's `finish` never fires.
      const http = await import('node:http');
      // eslint-disable-next-line @typescript-eslint/unbound-method -- re-applied with the response as `this` below
      const realEnd = http.ServerResponse.prototype.end;
      let cut = 0;
      jest.spyOn(http.ServerResponse.prototype, 'end').mockImplementation(function (
        this: ServerResponse,
        ...args: unknown[]
      ) {
        if (cut === 0 && this.hasHeader('x-polyrouter-batch-id')) {
          cut += 1;
          this.socket?.destroy();
          return this;
        }
        return (realEnd as (...a: unknown[]) => ServerResponse).apply(this, args);
      } as never);
      const first = await call(t, 'openai', j.body, POLL).done;
      expect(cut).toBe(1);
      expect(first.ended).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await delivered(t, j.job.id)).toBeNull();

      jest.restoreAllMocks();
      const retry = await call(t, 'openai', j.body, POLL).done;
      expect(retry.status).toBe(200);
      expect(resultText('openai', retry)).toBe(`Hello pr-${j.job.id}`);
      await eventually(
        async () => (await delivered(t, j.job.id)) !== null,
        'the stamp after the retry',
      );
      expect(await jobsOf(h, t)).toHaveLength(1);
    });
  });

  // ============================================================== 9.2: every failure, honestly
  describe.each(PROTOCOLS)('%s client: failures carry an honest retry signal', (protocol) => {
    /** A held call (a pre-header hold) is answered when the job finishes. */
    async function heldUntil(
      t: Tenant,
      body: object,
      finish: () => Promise<unknown>,
      headers: Record<string, string> = { 'x-polyrouter-bridge-hold': '20' },
    ): Promise<RawResponse> {
      const c = call(t, protocol, body, headers);
      await eventually(() => h.waiters!.held > 0, 'the attempt to be waiting');
      await finish();
      return c.done;
    }

    describe('an item failure, by kind (U5 A1, U6 Q9)', () => {
      it.each([
        { status: 400, retry: false, kind: 'bad_request' },
        { status: 451, retry: false, kind: 'policy_block' },
        { status: 429, retry: true, kind: 'rate_limit' },
        { status: 402, retry: true, kind: 'insufficient_funds' },
        { status: 418, retry: true, kind: 'upstream_rejected' },
      ])(
        'an item answered $status ($kind) is x-should-retry $retry, never a Retry-After, naming its job',
        async ({ status, retry }) => {
          const t = await tenant(`item-${protocol}-${status}`);
          const j = await job(t, `item-${status}`, protocol);
          if (retry) {
            // A transient failure closes its claim AT its transition, so only the attempt already
            // waiting on the job receives it: the next retry is new work (U5 A1).
            const res = call(t, protocol, j.body, { 'x-polyrouter-bridge-hold': '20' });
            await eventually(() => h.waiters!.held > 0, 'the attempt to be waiting');
            failItem(j.upstream, j.job.id, status);
            const done = await untilTerminal(h, t, j.job.id);
            expect(done).toMatchObject({ status: 'completed', failedCount: 1, completedCount: 0 });
            expect(done.bridgeClosedAt).not.toBeNull();
            const answered = await res.done;
            expect(answered.headers['x-should-retry']).toBe('true');
            // Neither the bridge's nor the provider's own value, whatever the kind.
            expect(answered.headers['retry-after']).toBeUndefined();
            expect(idOf(answered)).toBe(j.job.id);
            expect(answered.status).toBeGreaterThanOrEqual(400);
            // Its retry is NEW work.
            const before = (await jobsOf(h, t)).length;
            await call(t, protocol, j.body, SUBMISSION_HOLD).done;
            await eventually(async () => (await jobsOf(h, t)).length === before + 1, 'new work');
          } else {
            failItem(j.upstream, j.job.id, status);
            const done = await untilTerminal(h, t, j.job.id);
            expect(done).toMatchObject({ status: 'completed', failedCount: 1, completedCount: 0 });
            // A deterministic failure keeps its claim open: it is redelivered, and resubmits nothing.
            expect(done.bridgeClosedAt).toBeNull();
            const res = await call(t, protocol, j.body, POLL).done;
            expect(res.headers['x-should-retry']).toBe('false');
            expect(res.headers['retry-after']).toBeUndefined();
            expect(idOf(res)).toBe(j.job.id);
            expect(res.status).toBeGreaterThanOrEqual(400);
            const again = await call(t, protocol, j.body, POLL).done;
            expect(again.status).toBe(res.status);
            expect(again.text).toBe(res.text);
            expect(await jobsOf(h, t)).toHaveLength(1);
            // A lower max_tokens after it is new work (a context-limit retry).
            const lowered = { ...j.body, max_tokens: 8 };
            await call(t, protocol, lowered, SUBMISSION_HOLD).done;
            await eventually(async () => (await jobsOf(h, t)).length === 2, 'new work');
          }
        },
      );

      /** A held call to a fresh job whose one item fails with `status`, answered when it settles. */
      async function heldUntilItem(
        t: Tenant,
        label: string,
        status: number,
        how: { stream: boolean; headers?: Record<string, string> },
      ): Promise<{ res: RawResponse; id: string }> {
        const live = await job(t, label, protocol);
        const res = await heldUntil(
          t,
          how.stream ? { ...live.body, stream: true } : live.body,
          async () => {
            failItem(live.upstream, live.job.id, status);
            await untilTerminal(h, t, live.job.id);
          },
          how.headers,
        );
        return { res, id: live.job.id };
      }

      it('carries the id and its retry signal buffered and on a pre-header stream (Claude Code)', async () => {
        const t = await tenant(`item-hdr-${protocol}`);
        const stream = await heldUntilItem(t, 'item-hdr-stream', 429, {
          stream: true,
          headers: { ...CLAUDE_CODE, 'x-polyrouter-bridge-hold': '20' },
        });
        expect(stream.res.status).toBe(429);
        expect(stream.res.headers['x-should-retry']).toBe('true');
        expect(stream.res.headers['retry-after']).toBeUndefined();
        expect(idOf(stream.res)).toBe(stream.id);
        const buffered = await heldUntilItem(t, 'item-hdr-buffered', 429, { stream: false });
        expect(buffered.res.status).toBe(429);
        expect(buffered.res.headers['x-should-retry']).toBe('true');
        expect(buffered.res.headers['retry-after']).toBeUndefined();
        expect(idOf(buffered.res)).toBe(buffered.id);
      });
    });

    describe('job-level outcomes are fixed bridge errors', () => {
      it('an upstream `failed` with no item is 502 batch_failed, retryable, with a Retry-After and the id', async () => {
        const t = await tenant(`failed-${protocol}`);
        const j = await job(t, 'failed', protocol);
        const res = await heldUntil(t, j.body, async () => {
          j.upstream.status = 'failed';
          await untilTerminal(h, t, j.job.id);
        });
        expect(res.status).toBe(502);
        expect(errorBody(res, protocol).message).toMatch(/batch job serving this request failed/);
        if (protocol === 'openai') expect(errorBody(res, protocol).code).toBe('batch_failed');
        expect(res.headers['x-should-retry']).toBe('true');
        expect(res.headers['retry-after']).toBe(String(runtime.retryAfterS));
        expect(idOf(res)).toBe(j.job.id);
      });

      it('a `completed` job whose results hold no line for its custom_id is 502 batch_failed, retryable', async () => {
        const t = await tenant(`noline-${protocol}`);
        const j = await job(t, 'noline', protocol);
        const res = await heldUntil(t, j.body, async () => {
          j.upstream.results = [];
          j.upstream.status = 'completed';
          await untilTerminal(h, t, j.job.id);
        });
        expect(res.status).toBe(502);
        expect(res.headers['x-should-retry']).toBe('true');
        expect(res.headers['retry-after']).toBe(String(runtime.retryAfterS));
        expect(idOf(res)).toBe(j.job.id);
        expect(await jobOf(h, t, j.job.id)).toMatchObject({ completedCount: 0, failedCount: 0 });
      });

      it('an expired job is 504 batch_expired, retryable, with a Retry-After and the id', async () => {
        const t = await tenant(`expired-${protocol}`);
        const j = await job(t, 'expired', protocol);
        const res = await heldUntil(t, j.body, async () => {
          j.upstream.gone = true;
          await backdate(h, j.job.id, 26 * HOUR);
          await untilTerminal(h, t, j.job.id);
        });
        expect(res.status).toBe(504);
        expect(errorBody(res, protocol).message).toMatch(/expired before it completed/);
        if (protocol === 'openai') expect(errorBody(res, protocol).code).toBe('batch_expired');
        expect(res.headers['x-should-retry']).toBe('true');
        expect(res.headers['retry-after']).toBe(String(runtime.retryAfterS));
        expect(idOf(res)).toBe(j.job.id);
      });

      it.each(['submit_lost', 'submit_unresolved', 'provider_missing'])(
        'a job failed %s is 502 batch_failed, retryable, with a Retry-After and the id',
        async (errorKind) => {
          const t = await tenant(`kind-${protocol}-${errorKind}`);
          const j = await job(t, `kind-${errorKind}`, protocol);
          const res = await heldUntil(t, j.body, async () => {
            // The row the poller writes for each kind, and the wake `finish()` publishes.
            await h.pool.query(
              `UPDATE batch_job SET status = 'failed', error_kind = $2, terminal_at = now(),
                 settled_cost_micros = 0, bridge_closed_at = now() WHERE id = $1`,
              [j.job.id, errorKind],
            );
            h.app
              .get<BridgeWakeBus>(BRIDGE_WAKE_BUS)
              .publish({ jobId: j.job.id, kind: 'finished' });
          });
          expect(res.status).toBe(502);
          expect(res.headers['x-should-retry']).toBe('true');
          expect(res.headers['retry-after']).toBe(String(runtime.retryAfterS));
          expect(idOf(res)).toBe(j.job.id);
        },
      );

      it('results gone at settlement are 410 batch_results_expired, not retryable, redelivered with no new job', async () => {
        const t = await tenant(`gone-${protocol}`);
        const j = await job(t, 'gone', protocol);
        const batch = h.app.get(BatchService);
        const real = batch.batchFor.bind(batch);
        jest.spyOn(batch, 'batchFor').mockImplementation(async (...args) => {
          const inner = await real(...args);
          return {
            ...inner,
            results: () => ({
              [Symbol.asyncIterator]: () => ({
                next: () => Promise.reject(new BatchUpstreamNotFoundError()),
              }),
            }),
          };
        });
        const res = await heldUntil(t, j.body, async () => {
          j.upstream.status = 'completed';
          j.upstream.results = [];
          await untilTerminal(h, t, j.job.id);
        });
        expect(res.status).toBe(410);
        if (protocol === 'openai')
          expect(errorBody(res, protocol).code).toBe('batch_results_expired');
        expect(res.headers['x-should-retry']).toBe('false');
        expect(res.headers['retry-after']).toBeUndefined();
        expect(idOf(res)).toBe(j.job.id);
        jest.restoreAllMocks();
        // Redelivered to a retry with no marker, and starts no new job.
        const again = await call(t, protocol, j.body, POLL).done;
        expect(again.status).toBe(410);
        expect(idOf(again)).toBe(j.job.id);
        expect(await jobsOf(h, t)).toHaveLength(1);
      });

      it('results gone at DELIVERY (past the upstream’s retention) are the same 410', async () => {
        const t = await tenant(`gone-late-${protocol}`);
        const j = await job(t, 'gone-late', protocol);
        await settle(h, t, j.job.id);
        j.upstream.gone = true;
        const res = await call(t, protocol, j.body, POLL).done;
        expect(res.status).toBe(410);
        expect(res.headers['x-should-retry']).toBe('false');
        expect(idOf(res)).toBe(j.job.id);
        // The same answer on a pre-header stream (Claude Code): the id rides it too.
        const streamed = await call(
          t,
          protocol,
          { ...j.body, stream: true },
          { ...POLL, ...CLAUDE_CODE },
        ).done;
        expect(streamed.status).toBe(410);
        expect(streamed.headers['x-should-retry']).toBe('false');
        expect(idOf(streamed)).toBe(j.job.id);
      });

      it('a rejected create names its job and carries x-should-retry by kind, on a buffered and a pre-header stream answer', async () => {
        const t = await tenant(`reject-${protocol}`);
        for (const { marker, status, retry } of [
          { marker: 'create529', status: 503, retry: true },
          { marker: 'create400', status: 400, retry: false },
        ]) {
          const tier = await addTier(h, t, {
            tier: `t-${marker}`,
            shape: 'or',
            model: `d-${marker}`,
          });
          for (const headers of [{}, CLAUDE_CODE]) {
            const body =
              Object.keys(headers).length === 0
                ? wire(protocol, tier.tier, {
                    messages: [{ role: 'user', content: `${marker}-b` }],
                  })
                : wire(protocol, tier.tier, {
                    stream: true,
                    messages: [{ role: 'user', content: `${marker}-s` }],
                  });
            const res = await call(t, protocol, body, headers).done;
            expect(res.status).toBe(status);
            expect(res.headers['x-should-retry']).toBe(String(retry));
            expect(res.headers['retry-after']).toBe(
              retry ? String(runtime.retryAfterS) : undefined,
            );
            const named = idOf(res);
            expect(named).toBeDefined();
            // Readable through that agent's own batch read.
            const read = await request(server)
              .get(`/v1/batches/${named!}`)
              .set(
                protocol === 'openai'
                  ? { Authorization: `Bearer ${t.key}` }
                  : { 'x-api-key': t.key },
              );
            expect(read.status).toBe(200);
          }
        }
      });
    });

    describe('an owner’s cancel answers 502 batch_failed with x-should-retry false (U5 A2, U6 Q1)', () => {
      const cancel = (t: Tenant, id: string) =>
        request(server).post(`/v1/batches/${id}/cancel`).set('Authorization', `Bearer ${t.key}`);

      it('a running job: a waiting request, a Claude Code retry and a Stainless fresh retry all get it with no new job; only the fresh header starts new work', async () => {
        const t = await tenant(`cancel-${protocol}`);
        const j = await job(t, 'cancel', protocol);
        const waiting = call(t, protocol, j.body, { 'x-polyrouter-bridge-hold': '20' });
        await eventually(() => h.waiters!.held > 0, 'the attempt to be waiting');
        expect((await cancel(t, j.job.id)).status).toBe(202);
        const res = await waiting.done;
        expect(res.status).toBe(502);
        expect(res.headers['x-should-retry']).toBe('false');
        expect(res.headers['retry-after']).toBeUndefined();
        expect(idOf(res)).toBe(j.job.id);

        for (const headers of [CLAUDE_CODE, { 'x-stainless-retry-count': '0' }, POLL]) {
          const retry = await call(t, protocol, j.body, { ...POLL, ...headers }).done;
          expect(retry.status).toBe(502);
          expect(retry.headers['x-should-retry']).toBe('false');
          expect(idOf(retry)).toBe(j.job.id);
        }
        expect(await jobsOf(h, t)).toHaveLength(1);

        // The job ends upstream, cancelled: still the same answer, still no new job.
        j.upstream.status = 'cancelled';
        await untilTerminal(h, t, j.job.id);
        const after = await call(t, protocol, j.body, { ...POLL, ...CLAUDE_CODE }).done;
        expect(after.status).toBe(502);
        expect(after.headers['x-should-retry']).toBe('false');
        expect(await jobsOf(h, t)).toHaveLength(1);

        // Only the deliberate repeat starts new work.
        await call(t, protocol, j.body, { ...SUBMISSION_HOLD, ...FRESH }).done;
        await eventually(async () => (await jobsOf(h, t)).length === 2, 'the deliberate repeat');
      });

      it('a completed job cancelled by its owner is never delivered: its result is not the answer', async () => {
        const t = await tenant(`cancel-done-${protocol}`);
        const j = await job(t, 'cancel-done', protocol);
        await settle(h, t, j.job.id);
        // The owner's cancel recorded on a job that already completed: its decision outranks.
        await h.pool.query(`UPDATE batch_job SET cancel_requested = true WHERE id = $1`, [
          j.job.id,
        ]);
        const res = await call(t, protocol, j.body, POLL).done;
        expect(res.status).toBe(502);
        expect(res.headers['x-should-retry']).toBe('false');
        expect(res.text).not.toContain('Hello pr-');
        expect(await jobsOf(h, t)).toHaveLength(1);
      });

      it('an unadopted row cancelled before the release window keeps answering after the sweep, and only the fresh header starts new work (U6 Q1)', async () => {
        const t = await tenant(`cancel-unadopted-${protocol}`);
        const tier = await addTier(h, t, {
          tier: 't-cancel-unadopted',
          shape: 'oai',
          model: 'cancel-unadopted-createlost',
        });
        const body = wire(protocol, tier.tier);
        await post(server, t, protocol, body, SUBMISSION_HOLD);
        const row = await eventually(async () => (await jobsOf(h, t))[0] ?? null, 'the claim');
        expect((await cancel(t, row.id)).status).toBe(202);
        await backdate(h, row.id, PAST_RELEASE_MS);
        await h.sweeps!.releaseUnadopted();
        expect((await jobOf(h, t, row.id)).bridgeClosedAt).toBeNull();
        for (const headers of [{}, { 'x-stainless-retry-count': '0' }]) {
          const res = await call(t, protocol, body, { ...POLL, ...headers }).done;
          expect(res.status).toBe(502);
          expect(res.headers['x-should-retry']).toBe('false');
          expect(idOf(res)).toBe(row.id);
        }
        expect(await jobsOf(h, t)).toHaveLength(1);
        await call(t, protocol, body, { ...SUBMISSION_HOLD, ...FRESH }).done;
        await eventually(async () => (await jobsOf(h, t)).length === 2, 'the deliberate repeat');
      });

      it('an unverified match-adopted job that runs on keeps answering batch_failed after its echo verifies, never its result', async () => {
        const t = await tenant(`cancel-adopted-${protocol}`);
        const tier = await addTier(h, t, {
          tier: 't-cancel-adopted',
          shape: 'ant',
          model: 'cancel-adopted-createdrop',
        });
        const body = wire(protocol, tier.tier);
        await post(server, t, protocol, body, SUBMISSION_HOLD);
        const row = await eventually(async () => (await jobsOf(h, t))[0] ?? null, 'the claim');
        const upstream = [...h.stub.batches.values()].find((b) =>
          b.requests.some((r) => r.custom_id === `pr-${row.id}`),
        )!;
        await backdate(h, row.id, PAST_GRACE_MS);
        upstream.created_at -= Math.round(PAST_GRACE_MS / 1000);
        await sweepAll(h);
        await sweepAll(h);
        expect(await jobOf(h, t, row.id)).toMatchObject({
          bridgeEchoUnverified: true,
          bridgeClosedAt: null,
        });
        expect((await cancel(t, row.id)).status).toBe(202);
        expect(upstream.cancel_initiated).toBe(false);
        const running = await call(t, protocol, body, { ...POLL, ...CLAUDE_CODE }).done;
        expect(running.status).toBe(502);
        expect(running.headers['x-should-retry']).toBe('false');
        // The stub completes it and its echo verifies: its result is still never delivered.
        const done = await settle(h, t, row.id);
        expect(done.status).toBe('completed');
        for (const headers of [{}, { 'x-stainless-retry-count': '0' }, CLAUDE_CODE]) {
          const res = await call(t, protocol, body, { ...POLL, ...headers }).done;
          expect(res.status).toBe(502);
          expect(res.headers['x-should-retry']).toBe('false');
          expect(res.text).not.toContain('Hello pr-');
        }
        expect(await jobsOf(h, t)).toHaveLength(1);
      });
    });

    it('a failed or expired job on the first reserved entry calls no other entry and records no fallback', async () => {
      const t = await tenant(`first-only-${protocol}`);
      const first = await addTier(h, t, {
        tier: 't-first-only',
        shape: 'or',
        model: 'first-only-a',
      });
      // A second reserved entry on ANOTHER provider: it must never be tried.
      const second = await h.port.models.createForProvider(t.principal, t.providers!.ant, {
        externalModelId: 'first-only-b',
      });
      await h.port.models.createForProvider(t.principal, t.providers!.ant, {
        externalModelId: 'first-only-b:batch',
        variant: 'batch',
        listedInputPricePer1m: 1,
        listedOutputPricePer1m: 1,
      });
      const tierRow = (await h.port.tiers.list(t.principal)).find((x) => x.key === first.tier)!;
      await h.port.routingEntries.replaceForTier(t.principal, tierRow.id, [
        { modelId: first.modelId, mode: 'batch' },
        { modelId: second!.id, mode: 'batch' },
      ]);
      const body = wire(protocol, first.tier);
      const seen = h.stub.requests.length;
      await post(server, t, protocol, body, SUBMISSION_HOLD);
      const row = await eventually(async () => (await jobsOf(h, t))[0] ?? null, 'the claim');
      const up = await stubOf(h, t, row.id);
      const syncBefore = chatCalls();
      const res = await heldUntil(t, body, async () => {
        up.gone = true;
        await backdate(h, row.id, 26 * HOUR);
        await untilTerminal(h, t, row.id);
      });
      expect(res.status).toBe(504);
      // Nothing was ever sent to the second entry's provider, and no synchronous call was made.
      const mine = h.stub.requests.slice(seen);
      expect(mine.filter((r) => r.path.startsWith('/ant/'))).toEqual([]);
      // Only the first entry's own batch routes were called.
      expect(mine.map((r) => r.path).filter((p) => p.startsWith('/api/beta/batches'))).not.toEqual(
        [],
      );
      expect(chatCalls()).toBe(syncBefore);
      const trail = await h.pool.query(
        `SELECT count(*)::int AS n FROM request_log WHERE batch_id = $1 AND status = 'fallback'`,
        [row.id],
      );
      expect((trail.rows[0] as { n: number }).n).toBe(0);
      expect(await jobsOf(h, t)).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------- how a failed item is recorded
  describe('a failed bridged item settles its one row by BR-2’s batch-item rule', () => {
    const rows = async (id: string): Promise<Array<{ billed: boolean; cost: number | null }>> =>
      (await h.pool.query(`SELECT billed, cost FROM request_log WHERE batch_id = $1`, [id]))
        .rows as Array<{ billed: boolean; cost: number | null }>;

    it('an item the provider reports as an error with no usage is billed false at cost 0', async () => {
      const t = await tenant('billing-err');
      const j = await job(t, 'billing-err', 'openai');
      failItem(j.upstream, j.job.id, 400);
      await untilTerminal(h, t, j.job.id);
      expect(await rows(j.job.id)).toEqual([{ billed: false, cost: 0 }]);
    });

    it('an item answered 2xx with an unreadable body stays billed at the estimate', async () => {
      const t = await tenant('billing-2xx');
      const j = await job(t, 'billing-2xx', 'openai');
      j.upstream.results = [
        {
          custom_id: `pr-${j.job.id}`,
          response: { status_code: 200, body: { unexpected: 'shape' } },
          error: null,
        },
      ];
      j.upstream.status = 'completed';
      await untilTerminal(h, t, j.job.id);
      const only = await rows(j.job.id);
      expect(only).toHaveLength(1);
      expect(only[0]!.billed).toBe(true);
    });
  });

  // ------------------------------------------- a bridged item is delivered, never a fresh one
  it('an in-stream error after an early commit is one frame, then the stream ends', async () => {
    const t = await tenant('inband');
    const j = await job(t, 'inband', 'openai');
    const c = call(t, 'openai', { ...j.body, stream: true });
    const head = await c.head;
    expect(head.status).toBe(200);
    failItem(j.upstream, j.job.id, 400);
    await untilTerminal(h, t, j.job.id);
    const res = await c.done;
    expect(res.ended).toBe(true);
    const errors = streamErrors(res, 'openai');
    expect(errors).toHaveLength(1);
    // The one in-stream frame carries the mapped error, and nothing model-shaped came before it.
    expect(afterPreamble(res.text)).toMatch(/^data: \{"error":/);
    expect(res.text).not.toContain('chat.completion.chunk');
    const row: BatchJobRow = await jobOf(h, t, j.job.id);
    expect(row.status).toBe('completed');
  });
});
