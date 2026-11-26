// add-batch-bridge task 12.1 (design D16): every kind a bridged request can end in, raised over
// HTTP on `/v1/chat/completions` and `/v1/messages`, buffered and streaming (before the early
// commit), asserting for each: the status, the error type, the fixed message, the `code` in the
// OpenAI envelope only, and the SAME `Retry-After`, `x-should-retry` and `x-polyrouter-batch-id`
// in both envelopes. The sweep is a cross-protocol equality check over the whole kind table; the
// per-outcome mechanics are the delivery, admission and hold suites' own.
//
// Every run is its own tenant, so no case can attach to another's job or meet its caps.
import { ProviderError } from '@polyrouter/data-plane';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BATCH_CONFIG, type BatchConfig } from '../../src/batch/batch.config';
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from '../../src/batch/bridge-wake.bus';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { BRIDGE_MAP, bridgedItemError, providerErrorToProxy } from '../../src/proxy/proxy-errors';
import { PricingService } from '../../src/pricing/pricing.service';
import { PROXY_RUNTIME, type ProxyRuntime } from '../../src/proxy/proxy.config';
import { completeStubBatch, type StubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import { idOf, liveJob, untilTerminal } from './delivery-support';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  eventually,
  rawCall,
  runtime,
  wire,
  type Protocol,
  type RawCall,
  type RawResponse,
} from './support';

const POLL = { 'x-polyrouter-bridge-hold': '0' } as const;
const LONG_HOLD = { 'x-polyrouter-bridge-hold': '20' } as const;
/** For an answer that comes the moment it is decided (a refusal, a rejected create): the hold only
 * has to outlast a slow claim, because the answer is not given at the bound, so a loaded machine
 * cannot turn it into a `batch_pending`. */
const REFUSAL_HOLD = { 'x-polyrouter-bridge-hold': '15' } as const;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** What one raised kind must look like, in either envelope. */
interface Expected {
  readonly status: number;
  /** The Anthropic envelope's `error.type` (the OpenAI one carries the same `type`). */
  readonly type: string;
  /** The OpenAI envelope's `error.code`; the Anthropic one renders none. */
  readonly code: string;
  readonly message: string | RegExp;
  readonly shouldRetry: 'true' | 'false' | undefined;
  /** A `Retry-After` of exactly this many seconds, or none. */
  readonly retryAfterS: number | undefined;
  /** The answer names the caller's own job (it was given while bound to a committed row). */
  readonly id: boolean;
}

/** What a provider kind renders as, from the SAME mapping `/v1/batches` uses. */
const mapped = (kind: ConstructorParameters<typeof ProviderError>[0]) => {
  const e = providerErrorToProxy(new ProviderError(kind, 'x'));
  return {
    status: e.status,
    type: e.errorType,
    code: e.code ?? '',
    message: e.publicMessage,
  };
};

/** The fixed text of a bridge kind. */
const bridge = (kind: keyof typeof BRIDGE_MAP) => {
  const m = BRIDGE_MAP[kind];
  return { status: m.status, type: m.type, code: m.code, message: m.message };
};

interface Raised {
  readonly res: RawResponse;
  /** The job the answer should name, when it should name one. */
  readonly jobId: string | undefined;
}

interface Ctx {
  readonly t: Tenant;
  readonly protocol: Protocol;
  readonly stream: boolean;
  readonly label: string;
}

interface SweepCase {
  readonly name: string;
  readonly expected: Expected;
  raise(ctx: Ctx): Promise<Raised>;
}

describe('every bridge kind over HTTP in both envelopes (add-batch-bridge task 12.1)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  /** Every answer the sweep collected, for the cross-cutting checks at the end. */
  const collected: Array<{ name: string; protocol: Protocol; stream: boolean; res: RawResponse }> =
    [];
  const saved = { nonstreamHoldMs: 0, wakePollMs: 0, maxOpenPerAgent: 0 };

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
    saved.maxOpenPerAgent = bridgeRt().maxOpenPerAgent;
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
    // The early commit sits well past the time a pre-header answer takes, so a slow machine
    // cannot send a `200` ahead of a pre-header error.
    proxyRt().streamKeepalive = { heartbeatMs: 150, earlyCommitMs: 5_000 };
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    h.stub.heldCreates.release();
    bridgeRt().nonstreamHoldMs = saved.nonstreamHoldMs;
    bridgeRt().wakePollMs = saved.wakePollMs;
    bridgeRt().maxOpenPerAgent = saved.maxOpenPerAgent;
    (h.app.get<BatchConfig>(BATCH_CONFIG) as { enabled: boolean }).enabled = true;
    jest.restoreAllMocks();
  });

  const tenant = (
    label: string,
    opts: { ready?: boolean; budget?: { amount: number } | null } = {},
  ): Promise<Tenant> => bridgeTenant(h, userIds, label, opts);

  /** One call, buffered or a pre-header stream, over a real socket. */
  const ask = (
    { t, protocol, stream }: Ctx,
    body: Record<string, unknown>,
    headers: Record<string, string>,
  ): RawCall => {
    // Block-budget enforcement fails closed on a stale heartbeat; a loaded machine must not
    // make this suite's own wait the reason a budgeted request is refused.
    void h.redis.set(HEARTBEAT, String(Date.now()));
    const c = rawCall(server, t, protocol, stream ? { ...body, stream: true } : body, headers);
    open.push(c);
    return c;
  };

  /** A call that waits on a live job, then the transition it is waiting for. */
  async function heldUntil(
    ctx: Ctx,
    body: Record<string, unknown>,
    finish: () => Promise<unknown>,
  ) {
    const c = ask(ctx, body, LONG_HOLD);
    await eventually(() => h.waiters!.held > 0, 'the attempt to be waiting');
    await finish();
    return c.done;
  }

  const wake = (jobId: string): void =>
    h.app.get<BridgeWakeBus>(BRIDGE_WAKE_BUS).publish({ jobId, kind: 'finished' });

  /** The job row the poller writes for a terminal outcome that left no item, claim closed. */
  const failJob = async (
    jobId: string,
    status: 'failed' | 'expired',
    errorKind: string | null,
  ): Promise<void> => {
    await h.pool.query(
      `UPDATE batch_job SET status = $2, error_kind = $3, terminal_at = now(), settled_cost_micros = 0,
         bridge_closed_at = now() WHERE id = $1`,
      [jobId, status, errorKind],
    );
    wake(jobId);
  };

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

  /** A reserved tier on the tenant's no-seam provider. */
  async function noSeamTier(t: Tenant, key: string): Promise<string> {
    const tier = await h.port.tiers.insert(t.principal, { key });
    await h.port.routingEntries.replaceForTier(t.principal, tier.id, [
      { modelId: t.models['gpt-plain']!, mode: 'batch' },
    ]);
    await h.port.tiers.update(t.principal, tier.id, { interactiveMode: 'bridge' });
    return key;
  }

  const imageContent = (protocol: Protocol): unknown[] =>
    protocol === 'openai'
      ? [
          { type: 'text', text: 'what is this' },
          { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
        ]
      : [
          { type: 'text', text: 'what is this' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
          },
        ];

  /** A fresh request body per call, so no two calls share a fingerprint. */
  let nonce = 0;
  const fresh = (protocol: Protocol, tierKey: string, over: Record<string, unknown> = {}) =>
    wire(protocol, tierKey, {
      messages: [{ role: 'user', content: `request ${String((nonce += 1))}` }],
      ...over,
    });

  // ---------------------------------------------------------------------------------- the table
  const CASES: SweepCase[] = [
    {
      name: 'batch_pending: a hold that ends before its job finishes',
      expected: {
        ...bridge('batch_pending'),
        shouldRetry: 'true',
        retryAfterS: runtime.retryAfterS,
        id: true,
      },
      async raise(ctx) {
        const j = await liveJob(h, server, ctx.t, ctx.label, { protocol: ctx.protocol });
        return { res: await ask(ctx, j.body, POLL).done, jobId: j.job.id };
      },
    },
    {
      name: 'batch_pending: an attempt whose claim was released names no job',
      expected: {
        ...bridge('batch_pending'),
        shouldRetry: 'true',
        retryAfterS: runtime.retryAfterS,
        id: false,
      },
      async raise(ctx) {
        const j = await liveJob(h, server, ctx.t, ctx.label, { protocol: ctx.protocol });
        const res = await heldUntil(ctx, j.body, async () => {
          // The claim is released while the job still runs: its waiters' hold ends unbound.
          await h.pool.query('UPDATE batch_job SET bridge_closed_at = now() WHERE id = $1', [
            j.job.id,
          ]);
          wake(j.job.id);
        });
        return { res, jobId: undefined };
      },
    },
    {
      name: 'bridge_capacity: the agent already holds its open-job cap',
      expected: {
        ...bridge('bridge_capacity'),
        shouldRetry: 'true',
        retryAfterS: runtime.retryAfterS,
        id: false,
      },
      async raise(ctx) {
        await liveJob(h, server, ctx.t, ctx.label, { protocol: ctx.protocol });
        bridgeRt().maxOpenPerAgent = 1;
        const tier = `t-${ctx.label}`;
        return {
          res: await ask(ctx, fresh(ctx.protocol, tier), REFUSAL_HOLD).done,
          jobId: undefined,
        };
      },
    },
    {
      name: "batch_failed: the owner's cancel keeps answering, and is not retryable",
      expected: {
        ...bridge('batch_failed'),
        shouldRetry: 'false',
        retryAfterS: undefined,
        id: true,
      },
      async raise(ctx) {
        const j = await liveJob(h, server, ctx.t, ctx.label, { protocol: ctx.protocol });
        const cancelled = await request(server)
          .post(`/v1/batches/${j.job.id}/cancel`)
          .set('Authorization', `Bearer ${ctx.t.key}`);
        expect(cancelled.status).toBe(202);
        return { res: await ask(ctx, j.body, POLL).done, jobId: j.job.id };
      },
    },
    {
      name: 'batch_failed: a job lost upstream is retryable, with a Retry-After',
      expected: {
        ...bridge('batch_failed'),
        shouldRetry: 'true',
        retryAfterS: runtime.retryAfterS,
        id: true,
      },
      async raise(ctx) {
        const j = await liveJob(h, server, ctx.t, ctx.label, { protocol: ctx.protocol });
        const res = await heldUntil(ctx, j.body, () => failJob(j.job.id, 'failed', 'submit_lost'));
        return { res, jobId: j.job.id };
      },
    },
    {
      name: 'batch_expired: a job that expired before it completed',
      expected: {
        ...bridge('batch_expired'),
        shouldRetry: 'true',
        retryAfterS: runtime.retryAfterS,
        id: true,
      },
      async raise(ctx) {
        const j = await liveJob(h, server, ctx.t, ctx.label, { protocol: ctx.protocol });
        const res = await heldUntil(ctx, j.body, () => failJob(j.job.id, 'expired', null));
        return { res, jobId: j.job.id };
      },
    },
    {
      name: 'bridge_client_unconfigured: an agent not marked bridge-ready',
      expected: {
        ...bridge('bridge_client_unconfigured'),
        shouldRetry: undefined,
        retryAfterS: undefined,
        id: false,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'or',
          model: `${ctx.label}-model`,
        });
        await h.pool.query('UPDATE agent SET bridge_ready = false WHERE id = $1', [ctx.t.agentId]);
        return {
          res: await ask(ctx, fresh(ctx.protocol, tier.tier), REFUSAL_HOLD).done,
          jobId: undefined,
        };
      },
    },
    {
      name: 'batch_not_supported: batches are disabled on this instance',
      expected: {
        ...bridge('batch_not_supported_disabled'),
        shouldRetry: 'false',
        retryAfterS: undefined,
        id: false,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'or',
          model: `${ctx.label}-model`,
        });
        (h.app.get<BatchConfig>(BATCH_CONFIG) as { enabled: boolean }).enabled = false;
        return {
          res: await ask(ctx, fresh(ctx.protocol, tier.tier), REFUSAL_HOLD).done,
          jobId: undefined,
        };
      },
    },
    {
      name: 'batch_not_supported: the first reserved entry has no batch API',
      expected: {
        ...bridge('batch_not_supported_no_seam'),
        shouldRetry: 'false',
        retryAfterS: undefined,
        id: false,
      },
      async raise(ctx) {
        const key = await noSeamTier(ctx.t, `t-${ctx.label}`);
        return {
          res: await ask(ctx, fresh(ctx.protocol, key), REFUSAL_HOLD).done,
          jobId: undefined,
        };
      },
    },
    {
      name: 'batch_item_invalid: an image sent to a text-only batch API',
      expected: {
        ...bridge('batch_item_invalid_text_only'),
        shouldRetry: 'false',
        retryAfterS: undefined,
        id: false,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'or',
          model: `${ctx.label}-model`,
        });
        const body = wire(ctx.protocol, tier.tier, {
          messages: [{ role: 'user', content: imageContent(ctx.protocol) }],
        });
        return { res: await ask(ctx, body, REFUSAL_HOLD).done, jobId: undefined };
      },
    },
    {
      name: 'batch_item_invalid: max_tokens above the batch model’s output limit',
      expected: {
        ...bridge('batch_item_invalid_max_tokens'),
        shouldRetry: 'false',
        retryAfterS: undefined,
        id: false,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'or',
          model: `${ctx.label}-model`,
        });
        // The stub providers derive no catalog family, so the cap the pre-flight reads is stubbed.
        const pricing = h.app.get(PricingService);
        const original = pricing.resolveBatchPricing.bind(pricing);
        jest
          .spyOn(pricing, 'resolveBatchPricing')
          .mockImplementation(async (...args: Parameters<typeof original>) => ({
            ...(await original(...args)),
            maxOutputTokens: 100,
          }));
        const body = fresh(ctx.protocol, tier.tier, { max_tokens: 5_000 });
        return { res: await ask(ctx, body, REFUSAL_HOLD).done, jobId: undefined };
      },
    },
    {
      name: 'batch_unbounded: a block budget and a model with no batch rate',
      expected: {
        ...bridge('batch_unbounded'),
        shouldRetry: 'false',
        retryAfterS: undefined,
        id: false,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'or',
          model: `${ctx.label}-model`,
          priced: false,
        });
        return {
          res: await ask(ctx, fresh(ctx.protocol, tier.tier), REFUSAL_HOLD).done,
          jobId: undefined,
        };
      },
    },
    {
      name: 'a saturated block budget: the reservation is refused with 402',
      expected: {
        status: 402,
        type: 'invalid_request_error',
        code: 'budget_exceeded',
        message: /budget exceeded/,
        shouldRetry: undefined,
        retryAfterS: undefined,
        id: false,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'or',
          model: `${ctx.label}-model`,
        });
        return {
          res: await ask(ctx, fresh(ctx.protocol, tier.tier), REFUSAL_HOLD).done,
          jobId: undefined,
        };
      },
    },
    {
      name: 'batch_results_expired: results gone when the result is read',
      expected: {
        ...bridge('batch_results_expired'),
        shouldRetry: 'false',
        retryAfterS: undefined,
        id: true,
      },
      async raise(ctx) {
        const j = await liveJob(h, server, ctx.t, ctx.label, { protocol: ctx.protocol });
        completeStubBatch(j.upstream);
        await untilTerminal(h, ctx.t, j.job.id);
        // The upstream's retention lapsed after settlement: the result can no longer be read.
        j.upstream.gone = true;
        return { res: await ask(ctx, j.body, POLL).done, jobId: j.job.id };
      },
    },
    {
      name: 'a rejected create, transient (529): the mapped error, retryable, with a Retry-After',
      expected: {
        ...mapped('unavailable'),
        shouldRetry: 'true',
        retryAfterS: runtime.retryAfterS,
        id: true,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'or',
          model: `${ctx.label}-create529`,
        });
        const res = await ask(ctx, fresh(ctx.protocol, tier.tier), REFUSAL_HOLD).done;
        return { res, jobId: idOf(res) };
      },
    },
    {
      name: 'a rejected create, deterministic (400): the mapped error, not retryable, no Retry-After',
      expected: {
        ...mapped('bad_request'),
        shouldRetry: 'false',
        retryAfterS: undefined,
        id: true,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'or',
          model: `${ctx.label}-create400`,
        });
        const res = await ask(ctx, fresh(ctx.protocol, tier.tier), REFUSAL_HOLD).done;
        return { res, jobId: idOf(res) };
      },
    },
    {
      name: 'a failed item, deterministic (400): the mapped error, not retryable, redelivered',
      expected: {
        ...mapped('bad_request'),
        shouldRetry: 'false',
        retryAfterS: undefined,
        id: true,
      },
      async raise(ctx) {
        const j = await liveJob(h, server, ctx.t, ctx.label, { protocol: ctx.protocol });
        failItem(j.upstream, j.job.id, 400);
        await untilTerminal(h, ctx.t, j.job.id);
        return { res: await ask(ctx, j.body, POLL).done, jobId: j.job.id };
      },
    },
    {
      name: 'a failed item, transient (429): retryable and carrying no Retry-After',
      expected: {
        ...mapped('rate_limit'),
        shouldRetry: 'true',
        retryAfterS: undefined,
        id: true,
      },
      async raise(ctx) {
        const j = await liveJob(h, server, ctx.t, ctx.label, { protocol: ctx.protocol });
        // A transient failure closes its claim at its transition: only the attempt already
        // waiting on the job receives it.
        const res = await heldUntil(ctx, j.body, async () => {
          failItem(j.upstream, j.job.id, 429);
          await untilTerminal(h, ctx.t, j.job.id);
        });
        return { res, jobId: j.job.id };
      },
    },
    {
      name: 'batch_reserved_tier: the same wholly reserved tier left at refuse is still refused',
      expected: {
        status: 400,
        type: 'invalid_request_error',
        code: 'batch_reserved_tier',
        message: /reserved for batch/,
        shouldRetry: undefined,
        retryAfterS: undefined,
        id: false,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'or',
          model: `${ctx.label}-model`,
        });
        const stored = (await h.port.tiers.list(ctx.t.principal)).find((x) => x.key === tier.tier)!;
        await h.port.tiers.update(ctx.t.principal, stored.id, { interactiveMode: 'refuse' });
        return {
          res: await ask(ctx, fresh(ctx.protocol, tier.tier), REFUSAL_HOLD).done,
          jobId: undefined,
        };
      },
    },
  ];

  /** The part of an answer both envelopes must agree on. */
  const headersOf = (res: RawResponse) => ({
    retryAfter: res.headers['retry-after'],
    shouldRetry: res.headers['x-should-retry'],
    id: idOf(res),
  });

  describe.each(CASES)('$name', (c) => {
    it.each(PROTOCOLS.flatMap((protocol) => [false, true].map((stream) => ({ protocol, stream }))))(
      '$protocol, stream=$stream',
      async ({ protocol, stream }) => {
        const label = `${c.name
          .split(':')[0]!
          .replace(/[^a-z0-9]+/gi, '-')
          .slice(0, 22)}-${protocol}-${stream ? 's' : 'b'}`;
        const budget = c.name.startsWith('batch_unbounded')
          ? { amount: 100 }
          : c.name.startsWith('a saturated')
            ? { amount: 0.0001 }
            : null;
        const t = await tenant(label, { budget });
        const ctx: Ctx = { t, protocol, stream, label };
        const { res, jobId } = await c.raise(ctx);
        collected.push({ name: c.name, protocol, stream, res });

        // Before any byte of a stream: a plain JSON error with its status.
        expect(res.status).toBe(c.expected.status);
        expect(String(res.headers['content-type'])).toMatch(/json/);
        const body = JSON.parse(res.text) as {
          type?: string;
          error: { type: string; message: string; code?: string };
        };
        if (protocol === 'openai') {
          expect(body.error.code).toBe(c.expected.code);
        } else {
          // The Anthropic envelope: `{ type: 'error', error: { type, message } }`, no code.
          expect(body.type).toBe('error');
          expect(body.error.code).toBeUndefined();
        }
        expect(body.error.type).toBe(c.expected.type);
        if (typeof c.expected.message === 'string')
          expect(body.error.message).toBe(c.expected.message);
        else expect(body.error.message).toMatch(c.expected.message);

        // The headers: exactly the stated ones.
        expect(res.headers['x-should-retry']).toBe(c.expected.shouldRetry);
        expect(res.headers['retry-after']).toBe(
          c.expected.retryAfterS === undefined ? undefined : String(c.expected.retryAfterS),
        );
        if (c.expected.id) {
          expect(jobId).toBeDefined();
          expect(idOf(res)).toBe(jobId);
          // The id is the caller's own job: readable through that agent's own batch read.
          const own = await request(server)
            .get(`/v1/batches/${jobId!}`)
            .set(
              protocol === 'openai' ? { Authorization: `Bearer ${t.key}` } : { 'x-api-key': t.key },
            );
          expect(own.status).toBe(200);
        } else {
          expect(idOf(res)).toBeUndefined();
        }
      },
    );
  });

  it('is identical in both envelopes: the same headers, the same status, a message that tells the kinds apart', () => {
    // Every kind was raised for both protocols and both modes; the pairs must agree.
    for (const c of CASES) {
      const mine = collected.filter((x) => x.name === c.name);
      expect(mine).toHaveLength(4);
      for (const stream of [false, true]) {
        const [openai, anthropic] = ['openai', 'anthropic'].map(
          (p) => mine.find((x) => x.protocol === p && x.stream === stream)!.res,
        ) as [RawResponse, RawResponse];
        expect(openai.status).toBe(anthropic.status);
        // The job id differs between runs (each run is its own job); only its presence is shared.
        const strip = (r: RawResponse) => ({ ...headersOf(r), id: headersOf(r).id !== undefined });
        expect(strip(openai)).toEqual(strip(anthropic));
        // The budget refusal names the tenant's own budget and the request's own ceiling.
        const messageOf = (r: RawResponse): string =>
          (JSON.parse(r.text) as { error: { message: string } }).error.message
            .replace(/^budget exceeded: \S+ \(/, 'budget exceeded: <budget> (')
            .replace(/batch ceiling \$[\d.]+/, 'batch ceiling <ceiling>');
        expect(messageOf(openai)).toBe(messageOf(anthropic));
      }
    }
  });

  it('shapes no answer as a 529 or an Anthropic rate-limit header, and no body carries a tier, model, id, digest, spend or upstream text', () => {
    expect(collected.length).toBe(CASES.length * 4);
    for (const { name, protocol, res } of collected) {
      expect({ name, protocol, status: res.status === 529 }).toEqual({
        name,
        protocol,
        status: false,
      });
      expect(Object.keys(res.headers).filter((k) => k.startsWith('anthropic-ratelimit-'))).toEqual(
        [],
      );
      // Tier keys are `t-...`, models `...-model` / `...create...`, the derived item id `pr-...`
      // and the stub's own texts. A spend figure appears as `$`: the bridge's own messages carry
      // none (design D16), but the budget refusal is the existing `/v1/batches` message, which
      // names its budget and the batch ceiling and keeps it (D16: "keep their messages").
      expect(res.text).not.toMatch(/"t-|-model|create4|create5|pr-|custom_id|stub /);
      if (!name.startsWith('a saturated')) expect(res.text).not.toMatch(/\$\d/);
    }
  });

  it('tells `batch_pending` apart from every provider rate-limit-shaped answer by its message, in the Anthropic envelope too', () => {
    const pending = BRIDGE_MAP.batch_pending;
    const capacity = BRIDGE_MAP.bridge_capacity;
    const others = (['rate_limit', 'quota_exhausted', 'risk_control'] as const).map(
      (k) => bridgedItemError({ kind: k }).publicMessage,
    );
    expect(new Set([pending.message, capacity.message, ...others]).size).toBe(2 + others.length);
    // Same status, same type: the message is the only thing telling them apart.
    expect(pending.status).toBe(capacity.status);
    expect(pending.type).toBe(capacity.type);
    expect(pending.message).not.toBe(capacity.message);
  });

  it('an opted-in, wholly reserved tier named in model is not refused as batch_reserved_tier', async () => {
    const t = await tenant('optin');
    const tier = await addTier(h, t, { tier: 't-optin', shape: 'or', model: 'optin-model' });
    for (const protocol of PROTOCOLS) {
      const res = await rawCall(server, t, protocol, fresh(protocol, tier.tier), SUBMISSION_HOLD)
        .done;
      expect(res.text).not.toMatch(/reserved for batch/);
      expect(res.status).toBe(429);
    }
    expect(h.waiters!.held).toBe(0);
  });
});
