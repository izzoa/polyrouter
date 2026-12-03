// add-batch-bridge task 12.1 (design D16): every kind a bridged request can end in, raised over
// HTTP on `/v1/chat/completions` and `/v1/messages`, buffered and streaming (before the early
// commit), asserting for each: the status, the error type, the fixed message, the `code` in the
// OpenAI envelope only, and the SAME `Retry-After`, `x-should-retry` and `x-polyrouter-batch-id`
// in both envelopes. The sweep is a cross-protocol equality check over the whole kind table; the
// per-outcome mechanics are the delivery, admission and hold suites' own.
//
// Every run is its own tenant, so no case can attach to another's job or meet its caps.
//
// add-batch-admission-limits (task 9.1): the sweep also raises `batch_provider_limit` over HTTP, by
// the REAL admission gate: the OpenAI creates window is set to two an hour for this suite, and each
// case fills its own owner's window before the request, so the refusal comes from the counter, not
// from a stub.
import { OPENAI_ADMISSION_PROFILE, ProviderError } from '@polyrouter/data-plane';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BATCH_CONFIG, type BatchConfig } from '../../src/batch/batch.config';
import { BatchService } from '../../src/batch/batch.service';
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from '../../src/batch/bridge-wake.bus';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { BRIDGE_MAP, bridgedItemError, providerErrorToProxy } from '../../src/proxy/proxy-errors';
import { PricingService } from '../../src/pricing/pricing.service';
import { PROXY_RUNTIME, type ProxyRuntime } from '../../src/proxy/proxy.config';
import { completeStubBatch, type StubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import { errorBody, idOf, liveJob, streamErrors, untilTerminal } from './delivery-support';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  eventually,
  jobOf,
  jobsOf,
  rawCall,
  runtime,
  settle,
  stubOf,
  wire,
  type Protocol,
  type RawCall,
  type RawResponse,
} from './support';
import {
  addWalkTier,
  attemptNo,
  endUpstream,
  failItem,
  heldCall,
  quickWaiters,
  succeed,
  type WalkTier,
} from './walk-support';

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
  /** The OpenAI creates window this suite sets, before the harness resolves its runtime. */
  const CREATES_CAP = 2;
  const CREATES_KNOB = 'BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR';
  const savedCreatesCap = process.env[CREATES_KNOB];

  const bridgeRt = (): Mutable<BridgeRuntime> =>
    h.app.get<BridgeRuntime>(BRIDGE_RUNTIME) as Mutable<BridgeRuntime>;
  const proxyRt = (): Mutable<ProxyRuntime> =>
    h.app.get<ProxyRuntime>(PROXY_RUNTIME) as Mutable<ProxyRuntime>;

  beforeAll(async () => {
    process.env[CREATES_KNOB] = String(CREATES_CAP);
    h = await createBatchHarness({ withBridge: true, withPoller: true, withAdmission: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    saved.nonstreamHoldMs = bridgeRt().nonstreamHoldMs;
    saved.wakePollMs = bridgeRt().wakePollMs;
    saved.maxOpenPerAgent = bridgeRt().maxOpenPerAgent;
  }, 90_000);

  afterAll(async () => {
    // The shared Redis is never flushed: only the keys of this suite's own owners go. One pass over
    // the admission keys (their owner is the first id inside the hash tag), not one scan per owner.
    const owned = new Set(userIds);
    let cursor = '0';
    do {
      const [next, keys] = await h.redis.scan(cursor, 'MATCH', 'batch:adm:{*', 'COUNT', 1000);
      const mine = keys.filter((key) => owned.has(/^batch:adm:\{([^:}]+)/.exec(key)?.[1] ?? ''));
      if (mine.length > 0) await h.redis.del(...mine);
      cursor = next;
    } while (cursor !== '0');
    await h.close(userIds);
    if (savedCreatesCap === undefined) delete process.env[CREATES_KNOB];
    else process.env[CREATES_KNOB] = savedCreatesCap;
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

  /** Fills the owner's OpenAI `creates` window, so the next new bridged request on the tenant's
   * `oai` provider is refused by the real counter: it is admitted through the same service the
   * submission path calls, with ids and integers only. */
  async function fillCreatesWindow(t: Tenant): Promise<void> {
    for (let i = 0; i < CREATES_CAP; i += 1) {
      const res = await h.admission!.admit({
        ownerUserId: t.userId,
        providerId: t.providers!.oai,
        modelId: 'model-fill',
        jobId: `fill-${t.userId}-${String(i)}`,
        itemCount: 1,
        estimatedInputTokens: 1,
        profile: OPENAI_ADMISSION_PROFILE,
      });
      expect(res.kind).toBe('admitted');
    }
  }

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
      // A window refusal's Retry-After is the time until its oldest event leaves, rounded up and
      // clamped to 60: the window is an hour, so the clamp is what a client sees.
      name: "batch_provider_limit: the provider's admission gate refuses new work",
      expected: {
        ...bridge('batch_provider_limit'),
        shouldRetry: 'true',
        retryAfterS: 60,
        id: false,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'oai',
          model: `${ctx.label}-model`,
        });
        await fillCreatesWindow(ctx.t);
        return {
          res: await ask(ctx, fresh(ctx.protocol, tier.tier), REFUSAL_HOLD).done,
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
      name: 'batch_item_invalid: a cache layout the provider would reject',
      expected: {
        ...bridge('batch_item_invalid_cache_control'),
        shouldRetry: 'false',
        retryAfterS: undefined,
        id: false,
      },
      async raise(ctx) {
        const tier = await addTier(h, ctx.t, {
          tier: `t-${ctx.label}`,
          shape: 'ant',
          model: `${ctx.label}-model`,
        });
        if (ctx.protocol === 'openai') {
          // Only the Anthropic intake carries cache markers into the IR, so a chat-completions
          // request cannot break the rules itself: the entry's judgment is given for it, and
          // the refusal is raised and rendered by the real admission.
          jest
            .spyOn(h.app.get(BatchService), 'preflight')
            .mockResolvedValue({ reason: 'cache_layout' });
          return {
            res: await ask(ctx, fresh(ctx.protocol, tier.tier), REFUSAL_HOLD).done,
            jobId: undefined,
          };
        }
        const content = Array.from({ length: 5 }, (_, i) => ({
          type: 'text',
          text: `block ${String(i)}`,
          cache_control: { type: 'ephemeral' },
        }));
        const body = wire(ctx.protocol, tier.tier, { messages: [{ role: 'user', content }] });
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

  it("gives every bridge kind's message to one kind only", () => {
    const messages = Object.values(BRIDGE_MAP).map((m) => m.message);
    expect(new Set(messages).size).toBe(messages.length);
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
    const providerLimit = BRIDGE_MAP.batch_provider_limit;
    const others = (['rate_limit', 'quota_exhausted', 'risk_control'] as const).map(
      (k) => bridgedItemError({ kind: k }).publicMessage,
    );
    expect(
      new Set([pending.message, capacity.message, providerLimit.message, ...others]).size,
    ).toBe(3 + others.length);
    // Same status, same type: the message is the only thing telling them apart.
    expect(pending.status).toBe(capacity.status);
    expect(pending.type).toBe(capacity.type);
    expect(pending.message).not.toBe(capacity.message);
    expect(providerLimit.status).toBe(pending.status);
    expect(providerLimit.type).toBe(pending.type);
    expect(providerLimit.message).not.toBe(pending.message);
    expect(providerLimit.message).not.toBe(capacity.message);
  });

  // add-batch-admission-limits (batch-admission › "The message names nothing"): which provider and
  // which dimension refused are in the metrics and the log, never on the wire.
  it.each(PROTOCOLS)(
    'a provider-limit refusal names no provider, model, tier, dimension or figure (%s)',
    async (protocol) => {
      const t = await tenant(`names-${protocol}`);
      await h.pool.query(`UPDATE provider SET name = 'OpenAI work' WHERE id = $1`, [
        t.providers!.oai,
      ]);
      const tier = await addTier(h, t, {
        tier: 'deep-batch',
        shape: 'oai',
        model: 'gpt-6.2-sol',
      });
      await fillCreatesWindow(t);
      const res = await rawCall(server, t, protocol, fresh(protocol, tier.tier), REFUSAL_HOLD).done;
      expect(res.status).toBe(429);
      const body = JSON.parse(res.text) as { error: { message: string; code?: string } };
      expect(body.error.message).toBe(BRIDGE_MAP.batch_provider_limit.message);
      const everything = `${res.text}\n${JSON.stringify(res.headers)}`;
      for (const named of ['OpenAI work', 'gpt-6.2-sol', 'deep-batch', 'openai work']) {
        expect(everything).not.toContain(named);
      }
      // No dimension name, and no figure in the message (the delay is a header).
      expect(body.error.message).not.toMatch(
        /creates|requests|queued|concurrent|window|per hour|per minute/i,
      );
      expect(body.error.message).not.toMatch(/\d/);
      expect(idOf(res)).toBeUndefined();
    },
  );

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

// add-bridge-fallback task 13.4: the walk's answers. The header names the turn's first job on every
// answer of the turn, buffered or streamed, first or redelivered; the owner's cancel of the current
// attempt ends the turn; and an attempt whose head vanished or whose claim was released ends in
// `batch_pending` without attaching anywhere else. A single-attempt turn is the suite above,
// unchanged.
describe('a walked turn’s answers over HTTP (add-bridge-fallback task 13.4)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];

  const proxyRt = (): { streamKeepalive: ProxyRuntime['streamKeepalive'] } =>
    h.app.get(PROXY_RUNTIME) as { streamKeepalive: ProxyRuntime['streamKeepalive'] };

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
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0,
         terminal_at = now(), bridge_hop_due_at = NULL, bridge_closed_at = COALESCE(bridge_closed_at, now())
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND (status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')
              OR bridge_hop_due_at IS NOT NULL)`,
      [userIds],
    );
    proxyRt().streamKeepalive = { heartbeatMs: 100, earlyCommitMs: 5_000 };
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    jest.restoreAllMocks();
  });

  const track = (call: RawCall): RawCall => {
    open.push(call);
    return call;
  };

  const ask = (
    t: Tenant,
    tier: string,
    protocol: Protocol,
    content: string,
    opts: { stream?: boolean; holdS?: number } = {},
  ): RawCall => track(heldCall(server, t, tier, { protocol, content, ...opts }));

  const walkOn = async (
    label: string,
    third: { shape?: 'or' | 'oai'; marker?: string } = {},
  ): Promise<{ t: Tenant; walk: WalkTier }> => {
    const t = await bridgeTenant(h, userIds, label);
    const walk = await addWalkTier(h, t, label, [
      { shape: 'or' },
      { shape: 'or' },
      { shape: 'oai', ...third },
    ]);
    return { t, walk };
  };

  /** A held turn walked to its third attempt. */
  async function toThird(
    t: Tenant,
    walk: WalkTier,
    protocol: Protocol,
    content: string,
  ): Promise<{ call: RawCall; a: string; c: string }> {
    const call = ask(t, walk.tier, protocol, content);
    const a = await attemptNo(h, t, 1);
    await failItem(h, t, a.id, 429);
    const b = await attemptNo(h, t, 2);
    await failItem(h, t, b.id, 429);
    return { call, a: a.id, c: (await attemptNo(h, t, 3)).id };
  }

  /** The header names the turn's first job, which the caller's agent can read and nobody else. */
  async function expectNamesTurn(
    res: RawResponse,
    t: Tenant,
    a: string,
    stranger: Tenant,
  ): Promise<void> {
    expect(idOf(res)).toBe(a);
    const read = await request(server)
      .get(`/v1/batches/${a}`)
      .set('Authorization', `Bearer ${t.key}`);
    expect(read.status).toBe(200);
    const other = await request(server)
      .get(`/v1/batches/${a}`)
      .set('Authorization', `Bearer ${stranger.key}`);
    expect(other.status).toBe(404);
  }

  describe.each(PROTOCOLS)('%s client', (protocol) => {
    const p = protocol[0]!;

    it('names the first job on a result, a pending answer, and each redelivery', async () => {
      const { t, walk } = await walkOn(`h-res-${p}`);
      const stranger = await bridgeTenant(h, userIds, `h-res-x-${p}`);
      const { call, a, c } = await toThird(t, walk, protocol, 'a result');
      const pending = await ask(t, walk.tier, protocol, 'a result', { holdS: 1 }).done;
      expect(pending.status).toBe(429);
      await expectNamesTurn(pending, t, a, stranger);
      await succeed(h, t, c);
      const first = await call.done;
      expect(first.status).toBe(200);
      await expectNamesTurn(first, t, a, stranger);
      const again = await ask(t, walk.tier, protocol, 'a result').done;
      expect(again.text).toBe(first.text);
      expect(idOf(again)).toBe(a);
    }, 60_000);

    it('names it on a stream’s headers, sent before any hop', async () => {
      const { t, walk } = await walkOn(`h-sse-${p}`);
      const call = ask(t, walk.tier, protocol, 'streamed', { stream: true });
      const a = await attemptNo(h, t, 1);
      const head = await call.head;
      expect(head.status).toBe(200);
      expect(idOf(head)).toBe(a.id);
      await failItem(h, t, a.id, 429);
      await succeed(h, t, (await attemptNo(h, t, 2)).id);
      expect(idOf(await call.done)).toBe(a.id);
    }, 60_000);

    it('names it on an item failure, redelivered alike, and on a rejected create', async () => {
      for (const kind of ['item', 'create'] as const) {
        // An item's error code reaches the classifier from the inline-results shape; the file
        // plane's stub writes every error line as a rate limit.
        const { t, walk } = await walkOn(
          `h-${kind}-${p}`,
          kind === 'create' ? { marker: 'create400' } : { shape: 'or' },
        );
        let a: string;
        let res: RawResponse;
        if (kind === 'item') {
          const turn = await toThird(t, walk, protocol, kind);
          a = turn.a;
          await failItem(h, t, turn.c, 400);
          res = await turn.call.done;
        } else {
          const call = ask(t, walk.tier, protocol, kind);
          const first = await attemptNo(h, t, 1);
          a = first.id;
          await failItem(h, t, first.id, 429);
          await failItem(h, t, (await attemptNo(h, t, 2)).id, 429);
          res = await call.done;
        }
        expect(res.status).toBe(400);
        expect(idOf(res)).toBe(a);
        expect(await jobsOf(h, t)).toHaveLength(3);
        // A deterministic item failure is redelivered; a rejected create closed its claim.
        if (kind === 'item') {
          const again = await ask(t, walk.tier, protocol, kind).done;
          expect(again.status).toBe(400);
          expect(idOf(again)).toBe(a);
        }
      }
    }, 90_000);

    it.each([
      ['failed', 502, 'batch_failed'],
      ['expired', 504, 'batch_expired'],
    ] as const)(
      'names it when the last job ends %s with no item',
      async (status, code, kind) => {
        const { t, walk } = await walkOn(`h-${status}-${p}`);
        const turn = await toThird(t, walk, protocol, status);
        await endUpstream(h, t, turn.c, status);
        const res = await turn.call.done;
        expect(res.status).toBe(code);
        if (protocol === 'openai') expect(errorBody(res, protocol).code).toBe(kind);
        expect(idOf(res)).toBe(turn.a);
      },
      60_000,
    );

    it('names it on 410 batch_results_expired, on every redelivery', async () => {
      const { t, walk } = await walkOn(`h-gone-${p}`);
      const turn = await toThird(t, walk, protocol, 'gone');
      turn.call.abort();
      await eventually(() => h.waiters!.held === 0, 'the client to be gone');
      await settle(h, t, turn.c);
      (await stubOf(h, t, turn.c)).gone = true;
      for (let i = 0; i < 2; i += 1) {
        const res = await ask(t, walk.tier, protocol, 'gone').done;
        expect(res.status).toBe(410);
        expect(idOf(res)).toBe(turn.a);
      }
      expect(await jobsOf(h, t)).toHaveLength(3);
    }, 60_000);

    it('answers the owner’s cancel of the current attempt 502 batch_failed, and a terminal one changes nothing', async () => {
      const { t, walk } = await walkOn(`h-cancel-${p}`);
      const call = ask(t, walk.tier, protocol, 'cancel me');
      const a = await attemptNo(h, t, 1);
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      const auth = { Authorization: `Bearer ${t.key}` };
      // The finished attempt: the existing no-op, and the turn is unchanged.
      const noop = await request(server).post(`/v1/batches/${a.id}/cancel`).set(auth);
      expect(noop.status).toBe(200);
      expect(await jobOf(h, t, a.id)).toMatchObject({ cancelRequested: false });
      const cancelled = await request(server).post(`/v1/batches/${b.id}/cancel`).set(auth);
      expect(cancelled.status).toBe(202);
      const res = await call.done;
      expect(res.status).toBe(502);
      expect(res.headers['x-should-retry']).toBe('false');
      expect(res.headers['retry-after']).toBeUndefined();
      expect(idOf(res)).toBe(a.id);
      expect(errorBody(res, protocol).message).toBe(BRIDGE_MAP.batch_failed.message);
      if (protocol === 'openai') expect(errorBody(res, protocol).code).toBe('batch_failed');
      expect((JSON.parse(res.text) as { error: { type: string } }).error.type).toBe('api_error');
      // The cancelled attempt ends however it ends: no third job.
      (await stubOf(h, t, b.id)).status = 'cancelled';
      await untilTerminal(h, t, b.id);
      expect(await jobsOf(h, t)).toHaveLength(2);
    }, 60_000);

    it('ends in batch_pending when the head vanishes, attaching nowhere else', async () => {
      const { t, walk } = await walkOn(`h-vanish-${p}`);
      const call = ask(t, walk.tier, protocol, 'vanishing');
      const a = await attemptNo(h, t, 1);
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      const lookups = jest.spyOn(h.port.bridge, 'lookupOpen');
      await h.pool.query(`DELETE FROM batch_job WHERE id = $1`, [b.id]);
      const res = await call.done;
      expect(res.status).toBe(429);
      expect(errorBody(res, protocol).message).toBe(BRIDGE_MAP.batch_pending.message);
      expect(idOf(res)).toBeUndefined();
      expect(lookups).not.toHaveBeenCalled();
    }, 60_000);

    it('ends a stream whose headers were sent in one retryable frame when the claim is released', async () => {
      const { t, walk } = await walkOn(`h-released-${p}`);
      const call = ask(t, walk.tier, protocol, 'released', { stream: true });
      const a = await attemptNo(h, t, 1);
      await call.head;
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      const lookups = jest.spyOn(h.port.bridge, 'lookupOpen');
      await h.pool.query(`UPDATE batch_job SET bridge_closed_at = now() WHERE id = $1`, [b.id]);
      const res = await call.done;
      const errors = streamErrors(res, protocol);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toBe(BRIDGE_MAP.batch_pending.message);
      expect(lookups).not.toHaveBeenCalled();
    }, 60_000);
  });
});
