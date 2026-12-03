// add-batch-admission-limits task 10.1 (Phase B), over HTTP on both protocols against the real batch
// surface (Postgres, Redis, a stub upstream) wired as production wires it, including the REAL
// admission gate on its own dedicated connection: the bridge's refusal by provider admission, in
// the order the spec fixes, in both envelopes, and what every path out of a submission leaves in
// the counters.
//
// Hygiene: the compose Redis is shared with every other suite and is NEVER flushed. Every test is
// its own tenant (so its own owner id, so its own counters), and `afterAll` deletes only the
// admission keys of the owners this file created.
//
// Caps (set before the harness resolves its runtime): OpenAI `creates` 10 an hour and a one
// million queued-token gauge per model, Anthropic `queued_requests` 5, and a gauge refusal's
// `Retry-After` of 7 s, a figure no other delay in these cases can be mistaken for.
import { context, propagation, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { isBatchJobTerminal, type BatchJobStatus } from '@polyrouter/shared';
import type { BatchJobRow } from '@polyrouter/shared/server';
import type request from 'supertest';
import type { App } from 'supertest/types';
import { periodInfo } from '../../src/budgets/period';
import { BATCH_CONFIG, type BatchConfig } from '../../src/batch/batch.config';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { PricingService } from '../../src/pricing/pricing.service';
import { BRIDGE_MAP, bridgedItemError } from '../../src/proxy/proxy-errors';
import { PROXY_RUNTIME, type ProxyRuntime } from '../../src/proxy/proxy.config';
import { StreamDrainRegistry } from '../../src/proxy/stream-drain.registry';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import {
  afterPreamble,
  idOf,
  liveJob,
  streamErrors,
  untilTerminal,
} from '../bridge/delivery-support';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  captureLogs,
  eventually,
  gate,
  holdClaims,
  jobOf,
  jobsOf,
  rawCall,
  runtime as bridgeDefaults,
  wire,
  type Protocol,
  type RawCall,
  type RawResponse,
} from '../bridge/support';
import { endUpstream, succeed } from '../bridge/walk-support';
import {
  ageHold,
  closedPortClient,
  deleteOwnerKeys,
  dumpOwner,
  eventsOf,
  healThroughLane,
  hold,
  holdsOf,
  keysFor,
  ownerKeys,
  serverNowMs,
  swapCounterConnection,
  totalOf,
} from './support';

/** The fixed text of the refusal, spelled out: a reworded message must fail here. */
const LIMIT_MESSAGE =
  "the provider's batch capacity for this request is not available right now; retry after the indicated delay";
/** For an answer that comes the moment it is decided: the hold only has to outlast a slow claim. */
const REFUSAL_HOLD = { 'x-polyrouter-bridge-hold': '15' } as const;

/** The caps this suite sets. */
const CREATES = 10;
const ANT_QUEUED = 5;
const GAUGE_RETRY_S = 7;
const ENV: Readonly<Record<string, string>> = {
  BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: String(CREATES),
  BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '1000000',
  BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: String(ANT_QUEUED),
  BATCH_ADMISSION_RETRY_AFTER_S: String(GAUGE_RETRY_S),
};

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

describe('the bridge refuses new work by provider admission (add-batch-admission-limits task 10.1)', () => {
  let h: BatchHarness;
  let server: App;
  let exporter: InMemorySpanExporter;
  let provider: NodeTracerProvider;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  const savedEnv = new Map<string, string | undefined>();
  const saved = {
    nonstreamHoldMs: 0,
    wakePollMs: 0,
    keepalive: { heartbeatMs: 0, earlyCommitMs: 0 },
  };

  const bridgeRt = (): Mutable<BridgeRuntime> => h.app.get<BridgeRuntime>(BRIDGE_RUNTIME);
  const proxyRt = (): Mutable<ProxyRuntime> => h.app.get<ProxyRuntime>(PROXY_RUNTIME);

  beforeAll(async () => {
    for (const [name, value] of Object.entries(ENV)) {
      savedEnv.set(name, process.env[name]);
      process.env[name] = value;
    }
    // The suite's own tracer: spans go to memory, so a refusal's `bridge.hold` outcome can be read.
    trace.disable();
    context.disable();
    propagation.disable();
    exporter = new InMemorySpanExporter();
    provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    provider.register();
    h = await createBatchHarness({
      withBridge: true,
      withPoller: true,
      withUpstream: true,
      withAdmission: true,
    });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    saved.nonstreamHoldMs = bridgeRt().nonstreamHoldMs;
    saved.wakePollMs = bridgeRt().wakePollMs;
    saved.keepalive = { ...proxyRt().streamKeepalive };
  }, 90_000);

  afterAll(async () => {
    await deleteOwnerKeys(h.redis, userIds);
    await h.close(userIds);
    await provider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    exporter.reset();
    // Jobs a previous case left running are ended (its stub batch is forgotten), so none of them
    // is polled, hopped or matched under this one.
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0,
         terminal_at = now(), bridge_hop_due_at = NULL, bridge_closed_at = COALESCE(bridge_closed_at, now())
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND (status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')
              OR bridge_hop_due_at IS NOT NULL)`,
      [userIds],
    );
    bridgeRt().nonstreamHoldMs = 8_000;
    bridgeRt().wakePollMs = 150;
    // The early commit sits well past the time a pre-header answer takes, so a slow machine cannot
    // send a `200` ahead of a pre-header error.
    proxyRt().streamKeepalive = { heartbeatMs: 150, earlyCommitMs: 5_000 };
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    h.stub.heldCreates.release();
    bridgeRt().nonstreamHoldMs = saved.nonstreamHoldMs;
    bridgeRt().wakePollMs = saved.wakePollMs;
    proxyRt().streamKeepalive = saved.keepalive;
    (h.app.get<BatchConfig>(BATCH_CONFIG) as { enabled: boolean }).enabled = true;
    jest.restoreAllMocks();
  });

  const tenant = (
    label: string,
    opts: { ready?: boolean; budget?: { amount: number } | null } = {},
  ): Promise<Tenant> => bridgeTenant(h, userIds, label, opts);

  /** A fresh request body per call, so no two calls share a fingerprint. */
  let counter = 0;
  const fresh = (protocol: Protocol, tier: string, over: Record<string, unknown> = {}) =>
    wire(protocol, tier, {
      messages: [{ role: 'user', content: `admission request ${String((counter += 1))}` }],
      ...over,
    });

  /** One call over a real socket (a held answer can be read as it arrives). */
  const call = (
    t: Tenant,
    protocol: Protocol,
    body: Record<string, unknown>,
    headers: Record<string, string> = REFUSAL_HOLD,
  ): RawCall => {
    void h.redis.set(HEARTBEAT, String(Date.now()));
    const c = rawCall(server, t, protocol, body, headers);
    open.push(c);
    return c;
  };

  const pendingOf = async (t: Tenant): Promise<number> =>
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

  /** Everything a refusal must leave exactly as it found it. */
  const footprint = async (t: Tenant) => ({
    jobs: (await jobsOf(h, t)).length,
    keys: (
      await h.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM batch_job WHERE owner_user_id = $1 AND bridge_key IS NOT NULL',
        [t.userId],
      )
    ).rows[0]!.n,
    pending: await pendingOf(t),
    logs: (await h.port.requestLogs.list(t.principal)).length,
    inflight: (await h.inflight!.list(t.principal)).items.length,
    creates: h.stub.batches.size,
    requests: h.stub.requests.length,
    held: h.waiters!.held,
  });

  /** The refusal is exactly the admission one, in the client's own envelope. */
  function expectLimit(
    res: RawResponse | request.Response,
    protocol: Protocol,
    retryAfterS?: number,
  ): void {
    const body =
      'text' in res && typeof res.text === 'string' && !('body' in res)
        ? (JSON.parse(res.text) as unknown)
        : (res as request.Response).body;
    expect(res.status).toBe(429);
    expect(body).toEqual(
      protocol === 'openai'
        ? {
            error: {
              message: LIMIT_MESSAGE,
              type: 'rate_limit_error',
              code: 'batch_provider_limit',
            },
          }
        : { type: 'error', error: { type: 'rate_limit_error', message: LIMIT_MESSAGE } },
    );
    expect(res.headers['x-should-retry']).toBe('true');
    const after = Number(res.headers['retry-after']);
    expect(Number.isInteger(after)).toBe(true);
    expect(after).toBeGreaterThanOrEqual(1);
    expect(after).toBeLessThanOrEqual(60);
    if (retryAfterS !== undefined) expect(after).toBe(retryAfterS);
    expect(res.headers['x-polyrouter-batch-id']).toBeUndefined();
  }

  const holdSpans = (): ReadableSpan[] =>
    exporter.getFinishedSpans().filter((s) => s.name === 'bridge.hold');

  describe.each(PROTOCOLS)('%s protocol', (protocol) => {
    it('refuses new work at the cap before any row, claim, reservation, log, create or waiter, again on a retry (Admission follows pre-flight and precedes the claim, A refusal leaves nothing behind)', async () => {
      const t = await tenant(`order-${protocol}`, { budget: { amount: 100 } });
      const tier = await addTier(h, t, {
        tier: 't-order',
        shape: 'oai',
        model: `order-${protocol}-model`,
      });
      await hold(h, t, 'oai', { n: CREATES });
      const before = await footprint(t);
      const counters = await dumpOwner(h.redis, t.userId);
      expect(before).toMatchObject({ jobs: 0, keys: 0, pending: 0, logs: 0, inflight: 0, held: 0 });
      const admit = jest.spyOn(h.admission!, 'admit');

      const body = fresh(protocol, tier.tier);
      const first = await call(t, protocol, body).done;
      expectLimit(first, protocol, undefined);
      // A retry of the SAME request is refused again, never attached and never turned into a claim.
      const retry = await call(t, protocol, body).done;
      expectLimit(retry, protocol, undefined);

      expect(admit).toHaveBeenCalledTimes(2);
      expect(await footprint(t)).toEqual(before);
      // The refusal wrote nothing to the counter either: no event, no hold.
      expect(await dumpOwner(h.redis, t.userId)).toEqual(counters);
    });
  });

  it('keeps the other gates ahead of admission: each refuses with its own answer and no counter is read (the order of Admission follows pre-flight)', async () => {
    // Every case runs with the cap reached for the provider the request is bound for, so a gate
    // that admitted first would be refused as a provider limit instead of its own.
    const t = await tenant('gates', { budget: { amount: 100 } });
    const tier = await addTier(h, t, { tier: 't-gates', shape: 'ant', model: 'gates-model' });
    await hold(h, t, 'ant', { itemCount: ANT_QUEUED });
    const admit = jest.spyOn(h.admission!, 'admit');
    const counters = await dumpOwner(h.redis, t.userId);

    // `bridge_ready` is the first gate a new request meets.
    await h.pool.query(`UPDATE agent SET bridge_ready = false WHERE id = $1`, [t.agentId]);
    for (const protocol of PROTOCOLS) {
      const res = await call(t, protocol, fresh(protocol, tier.tier)).done;
      expect(res.status).toBe(400);
      expect(res.text).toMatch(/not marked bridge-ready/);
    }
    await h.pool.query(`UPDATE agent SET bridge_ready = true WHERE id = $1`, [t.agentId]);

    // `BATCH_ENABLED` off.
    const cfg = h.app.get<BatchConfig>(BATCH_CONFIG) as { enabled: boolean };
    cfg.enabled = false;
    for (const protocol of PROTOCOLS) {
      const res = await call(t, protocol, fresh(protocol, tier.tier)).done;
      expect(res.status).toBe(400);
      expect(res.text).toMatch(/batches are disabled on this instance/);
    }
    cfg.enabled = true;

    // The held cap: a new request over `BRIDGE_MAX_HELD` is `bridge_capacity`.
    const registry = h.waiters as unknown as { maxHeld: number };
    const maxHeld = registry.maxHeld;
    registry.maxHeld = 0;
    try {
      for (const protocol of PROTOCOLS) {
        const res = await call(t, protocol, fresh(protocol, tier.tier)).done;
        expect(res.status).toBe(429);
        expect(res.text).toContain(BRIDGE_MAP.bridge_capacity.message);
        expect(res.text).not.toContain(LIMIT_MESSAGE);
      }
    } finally {
      registry.maxHeld = maxHeld;
    }
    expect(admit).not.toHaveBeenCalled();
    expect(await dumpOwner(h.redis, t.userId)).toEqual(counters);
  });

  it('gives a doomed request pre-flight own error and takes no admission slot (A doomed request takes no admission slot)', async () => {
    const t = await tenant('doomed', { budget: { amount: 100 } });
    // The cap is reached on both gated providers the doomed requests are bound for.
    const oai = await addTier(h, t, { tier: 't-doomed-oai', shape: 'oai', model: 'doomed-oai' });
    const ant = await addTier(h, t, { tier: 't-doomed-ant', shape: 'ant', model: 'doomed-ant' });
    const unpriced = await addTier(h, t, {
      tier: 't-doomed-unpriced',
      shape: 'oai',
      model: 'doomed-unpriced',
      priced: false,
    });
    const plain = await h.port.tiers.insert(t.principal, { key: 't-doomed-plain' });
    await h.port.routingEntries.replaceForTier(t.principal, plain.id, [
      { modelId: t.models['gpt-plain']!, mode: 'batch' },
    ]);
    await h.port.tiers.update(t.principal, plain.id, { interactiveMode: 'bridge' });
    await hold(h, t, 'oai', { n: CREATES });
    await hold(h, t, 'ant', { itemCount: ANT_QUEUED });
    const admit = jest.spyOn(h.admission!, 'admit');
    const counters = await dumpOwner(h.redis, t.userId);
    const before = await footprint(t);

    // A requested output above the model's catalog cap.
    const pricing = h.app.get(PricingService);
    const original = pricing.resolveBatchPricing.bind(pricing);
    jest
      .spyOn(pricing, 'resolveBatchPricing')
      .mockImplementation(async (...args: Parameters<typeof original>) => ({
        ...(await original(...args)),
        maxOutputTokens: 100,
      }));
    const layout = Array.from({ length: 5 }, (_, i) => ({
      type: 'text',
      text: `block ${String(i)}`,
      cache_control: { type: 'ephemeral' },
    }));

    for (const protocol of PROTOCOLS) {
      const noSeam = await call(t, protocol, fresh(protocol, 't-doomed-plain')).done;
      expect(noSeam.status).toBe(400);
      expect(noSeam.text).toMatch(/has no batch API/);

      const tooLong = await call(t, protocol, fresh(protocol, oai.tier, { max_tokens: 5_000 }))
        .done;
      expect(tooLong.status).toBe(400);
      expect(tooLong.text).toMatch(/output limit/);

      const unbounded = await call(t, protocol, fresh(protocol, unpriced.tier)).done;
      expect(unbounded.status).toBe(400);
      expect(unbounded.text).not.toContain(LIMIT_MESSAGE);
    }
    // Only the Anthropic intake carries cache markers into the IR.
    const cache = await call(
      t,
      'anthropic',
      wire('anthropic', ant.tier, { messages: [{ role: 'user', content: layout }] }),
    ).done;
    expect(cache.status).toBe(400);
    expect(cache.text).not.toContain(LIMIT_MESSAGE);

    for (const res of [cache]) expect(res.headers['retry-after']).toBeUndefined();
    expect(admit).not.toHaveBeenCalled();
    expect(await dumpOwner(h.redis, t.userId)).toEqual(counters);
    expect(await footprint(t)).toEqual(before);
  });

  // ---------------------------------------------------------------------- a stream's refusal
  describe.each(PROTOCOLS)('%s protocol: a streaming client', (protocol) => {
    const streamTier = async (label: string) => {
      const t = await tenant(`${label}-${protocol}`);
      const tier = await addTier(h, t, {
        tier: `t-${label}`,
        shape: 'oai',
        model: `${label}-${protocol}-model`,
      });
      await hold(h, t, 'oai', { n: CREATES });
      return { t, tier };
    };

    it('is refused with a plain pre-header 429, before any byte (A streaming client is refused before any model output)', async () => {
      const { t, tier } = await streamTier('stream-plain');
      const creates = h.stub.requests.length;
      const res = await call(t, protocol, { ...fresh(protocol, tier.tier), stream: true }, {}).done;
      expect(String(res.headers['content-type'])).toMatch(/^application\/json/);
      expect(res.chunks).toHaveLength(1);
      expect(res.text).not.toMatch(/^(event|data|:)/m);
      expectLimit(res, protocol);
      // Nothing went upstream, and no other model was tried.
      expect(h.stub.requests.length).toBe(creates);
    });

    it('is told in one protocol-shaped frame, never model output, when the transport preamble was already sent', async () => {
      const { t, tier } = await streamTier('stream-frame');
      // The early commit fires after 100 ms, and admission is held past it, so the `200` and its
      // SSE headers are out before the counter answers.
      proxyRt().streamKeepalive = { heartbeatMs: 50, earlyCommitMs: 100 };
      const real = h.admission!.admit.bind(h.admission!);
      jest
        .spyOn(h.admission!, 'admit')
        .mockImplementation(async (...args: Parameters<typeof real>) => {
          await new Promise((resolve) => setTimeout(resolve, 700));
          return real(...args);
        });
      const requests = h.stub.requests.length;
      const res = await call(t, protocol, { ...fresh(protocol, tier.tier), stream: true }, {}).done;

      expect(res.status).toBe(200);
      expect(String(res.headers['content-type'])).toMatch(/text\/event-stream/);
      expect(res.ended).toBe(true);
      const frames = streamErrors(res, protocol);
      expect(frames).toHaveLength(1);
      expect(frames[0]!.message).toBe(LIMIT_MESSAGE);
      expect(frames[0]!.code).toBe(protocol === 'openai' ? 'batch_provider_limit' : undefined);
      // The preamble is comment keepalives; what follows is the error and nothing model-shaped.
      expect(afterPreamble(res.text)).toMatch(
        protocol === 'openai' ? /^data: \{"error"/ : /^(event: error\n)?data: \{"type":"error"/,
      );
      expect(res.text).not.toMatch(/choices|content_block|message_start|delta/);
      expect(res.headers['x-polyrouter-batch-id']).toBeUndefined();
      expect(h.stub.requests.length).toBe(requests);
    });
  });

  // ---------------------------------------------------------------------- the retry delay
  it('gives the delay of the dimension that refused, and never the provider’s own (The retry delay follows the dimension that refused)', async () => {
    const HOUR = 3_600_000;
    const seedCreates = async (t: Tenant, oldestLeavesInMs: number) => {
      const key = keysFor(t, 'oai').creates;
      const now = await serverNowMs(h.redis);
      const members: Array<string | number> = [];
      for (let i = 0; i < CREATES; i += 1) {
        const at = i === 0 ? now - (HOUR - oldestLeavesInMs) : now - 1_000 * (i + 1);
        members.push(at, `seed-${String(i)}`);
      }
      await h.redis.zadd(key, ...members);
      await h.redis.pexpire(key, HOUR + 60_000);
      return { leavesAt: now - (HOUR - oldestLeavesInMs) + HOUR };
    };

    for (const protocol of PROTOCOLS) {
      // A window refusal: the oldest event leaves in 37.2 s (a moment less by the time the
      // request is judged, so the whole seconds are bounded by the server's clock around it).
      const a = await tenant(`delay-window-${protocol}`);
      const aTier = await addTier(h, a, { tier: 't-dw', shape: 'oai', model: `dw-${protocol}` });
      const { leavesAt } = await seedCreates(a, 37_200);
      const before = await serverNowMs(h.redis);
      const near = await call(a, protocol, fresh(protocol, aTier.tier)).done;
      const after = await serverNowMs(h.redis);
      expectLimit(near, protocol);
      const delay = Number(near.headers['retry-after']);
      expect(delay).toBeGreaterThanOrEqual(Math.ceil((leavesAt - after) / 1_000));
      expect(delay).toBeLessThanOrEqual(Math.ceil((leavesAt - before) / 1_000));
      expect(delay).toBeLessThanOrEqual(38);
      expect(delay).toBeGreaterThanOrEqual(36);
      // Rounded UP, never down to the 37 s the provider's own 429 carries: a request answered
      // within 190 ms of the seed still has at least 37.0 s of the event's 37.2 s to wait.
      if (after - before < 190) expect(delay).toBe(38);

      // A far event: 340 s is clamped to the 60 s ceiling.
      const b = await tenant(`delay-far-${protocol}`);
      const bTier = await addTier(h, b, { tier: 't-df', shape: 'oai', model: `df-${protocol}` });
      await seedCreates(b, 340_000);
      expectLimit(await call(b, protocol, fresh(protocol, bTier.tier)).done, protocol, 60);

      // A gauge refusal: nobody knows when a running job ends, so the configured delay.
      const c = await tenant(`delay-gauge-${protocol}`);
      const cTier = await addTier(h, c, { tier: 't-dg', shape: 'ant', model: `dg-${protocol}` });
      await hold(h, c, 'ant', { itemCount: ANT_QUEUED });
      expectLimit(
        await call(c, protocol, fresh(protocol, cTier.tier)).done,
        protocol,
        GAUGE_RETRY_S,
      );
    }

    // The provider's own 429 of a create is not the gate's refusal, and its `Retry-After: 37` is
    // never forwarded: the bridge answers with its own fixed delay.
    const p = await tenant('delay-provider');
    const pTier = await addTier(h, p, {
      tier: 't-dp',
      shape: 'oai',
      model: 'delay-provider-create429',
    });
    const own = await call(p, 'openai', fresh('openai', pTier.tier), SUBMISSION_HOLD).done;
    expect(own.status).toBe(429);
    expect(own.headers['retry-after']).not.toBe('37');
  });

  // ---------------------------------------------------------------------- what the message names
  it.each(PROTOCOLS)(
    'names no provider, model, tier, dimension or figure, on the wire or in a header (The message names nothing) (%s)',
    async (protocol) => {
      const t = await tenant(`names-${protocol}`);
      await h.pool.query(`UPDATE provider SET name = 'OpenAI work' WHERE id = $1`, [
        t.providers!.oai,
      ]);
      const tier = await addTier(h, t, { tier: 'deep-batch', shape: 'oai', model: 'gpt-6.2-sol' });
      await hold(h, t, 'oai', { n: CREATES });
      const res = await call(t, protocol, fresh(protocol, tier.tier)).done;
      expectLimit(res, protocol);
      const everything = `${res.text}\n${JSON.stringify(res.headers)}`;
      for (const named of ['OpenAI work', 'gpt-6.2-sol', 'deep-batch', 'creates', 'queued']) {
        expect(everything.toLowerCase()).not.toContain(named.toLowerCase());
      }
      expect(String(JSON.parse(res.text).error.message)).not.toMatch(/\d/);
    },
  );

  // ---------------------------------------------------------------------- the three retryable 429s
  it.each(PROTOCOLS)(
    'tells batch_pending, bridge_capacity and batch_provider_limit apart by message in both envelopes (The three retryable 429s are told apart in both envelopes) (%s)',
    async (protocol) => {
      // batch_pending: a retry of a request whose job has not finished.
      const a = await tenant(`three-pending-${protocol}`);
      const live = await liveJob(h, server, a, `three-pending-${protocol}`, {
        shape: 'or',
        protocol,
      });
      const pending = await call(a, protocol, live.body, { 'x-polyrouter-bridge-hold': '0' }).done;

      // bridge_capacity: the agent's open-claim cap, reached by its second distinct request.
      const b = await tenant(`three-capacity-${protocol}`);
      const bTier = await addTier(h, b, {
        tier: 't-three-cap',
        shape: 'or',
        model: `three-cap-${protocol}`,
      });
      await call(b, protocol, fresh(protocol, bTier.tier), SUBMISSION_HOLD).done;
      const maxOpen = bridgeRt().maxOpenPerAgent;
      bridgeRt().maxOpenPerAgent = 1;
      let capacity: RawResponse;
      try {
        capacity = await call(b, protocol, fresh(protocol, bTier.tier)).done;
      } finally {
        bridgeRt().maxOpenPerAgent = maxOpen;
      }

      // batch_provider_limit: provider admission.
      const c = await tenant(`three-limit-${protocol}`);
      const cTier = await addTier(h, c, {
        tier: 't-three-lim',
        shape: 'oai',
        model: `three-lim-${protocol}`,
      });
      await hold(h, c, 'oai', { n: CREATES });
      const limit = await call(c, protocol, fresh(protocol, cTier.tier)).done;

      const messageOf = (res: RawResponse): string =>
        String((JSON.parse(res.text) as { error: { message: string } }).error.message);
      for (const res of [pending, capacity, limit]) {
        expect(res.status).toBe(429);
        expect(res.headers['x-should-retry']).toBe('true');
      }
      expect(messageOf(pending)).toBe(BRIDGE_MAP.batch_pending.message);
      expect(messageOf(capacity)).toBe(BRIDGE_MAP.bridge_capacity.message);
      expect(messageOf(limit)).toBe(BRIDGE_MAP.batch_provider_limit.message);
      expect(new Set([messageOf(pending), messageOf(capacity), messageOf(limit)]).size).toBe(3);
      // The provider's own rate limit is a fourth, distinct message.
      expect(bridgedItemError({ kind: 'rate_limit' }).message).not.toBe(messageOf(limit));
      expect(idOf(pending)).toBe(live.job.id);
      expect(idOf(capacity)).toBeUndefined();
      expect(idOf(limit)).toBeUndefined();
    },
  );

  // ---------------------------------------------------------------------- refusals and the resubmission cap
  it.each(PROTOCOLS)(
    'never lets three refusals consume the resubmission cap: once the cap clears the fourth attempt is submitted (Refusals never consume the resubmission cap) (%s)',
    async (protocol) => {
      const t = await tenant(`resubmit-${protocol}`);
      const tier = await addTier(h, t, {
        tier: 't-resubmit',
        shape: 'oai',
        model: `resubmit-${protocol}`,
      });
      await hold(h, t, 'oai', { n: CREATES });
      expect(bridgeDefaults.maxResubmits).toBe(3);
      const body = fresh(protocol, tier.tier);
      for (let i = 0; i < bridgeDefaults.maxResubmits; i += 1) {
        expectLimit(await call(t, protocol, body).done, protocol);
      }
      expect(await jobsOf(h, t)).toHaveLength(0);

      // The cap clears (the window empties): the same request is admitted and submitted, and is
      // answered as a pending job, not as `bridge_capacity`.
      await h.redis.del(keysFor(t, 'oai').creates);
      const fourth = await call(t, protocol, body, SUBMISSION_HOLD).done;
      expect(fourth.status).toBe(429);
      expect(fourth.text).toContain(BRIDGE_MAP.batch_pending.message);
      expect(fourth.text).not.toContain(BRIDGE_MAP.bridge_capacity.message);
      const [job] = await jobsOf(h, t);
      expect(idOf(fourth)).toBe(job!.id);
      expect(h.stub.creates.filter((c) => c.shape === 'openai').length).toBeGreaterThan(0);
    },
  );

  // ---------------------------------------------------------------------- a draining instance
  it.each(PROTOCOLS)(
    'answers the draining 503 with its headers at ingress and reads no counter (A draining instance refuses with the draining answer first) (%s)',
    async (protocol) => {
      const t = await tenant(`draining-${protocol}`);
      const tier = await addTier(h, t, {
        tier: 't-draining',
        shape: 'oai',
        model: `draining-${protocol}`,
      });
      await hold(h, t, 'oai', { n: CREATES });
      const admit = jest.spyOn(h.admission!, 'admit');
      const commands = jest.spyOn(
        (h.admission as unknown as { conn: { sendCommand: () => unknown } }).conn,
        'sendCommand',
      );
      jest.spyOn(h.app.get(StreamDrainRegistry), 'isDraining').mockReturnValue(true);

      const res = await call(t, protocol, fresh(protocol, tier.tier)).done;
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe(String(proxyRt().drainRetryAfterS));
      expect(res.headers['x-should-retry']).toBe('true');
      expect(res.headers['x-polyrouter-batch-id']).toBeUndefined();
      expect(res.text).toContain('server is shutting down');
      expect(res.text).not.toContain(LIMIT_MESSAGE);
      expect(admit).not.toHaveBeenCalled();
      expect(commands).not.toHaveBeenCalled();
    },
  );

  // ---------------------------------------------------------------------- what admission never touches
  it('adds no admission call to a synchronous request on either endpoint (Synchronous inference gains no admission work)', async () => {
    const t = await tenant('sync');
    const admit = jest.spyOn(h.admission!, 'admit');
    const commands = jest.spyOn(
      (h.admission as unknown as { conn: { sendCommand: () => unknown } }).conn,
      'sendCommand',
    );
    for (const protocol of PROTOCOLS) {
      const res = await call(
        t,
        protocol,
        wire(protocol, 'default', { messages: [{ role: 'user', content: 'sync please' }] }),
        {},
      ).done;
      expect(res.status).toBe(200);
    }
    expect(admit).not.toHaveBeenCalled();
    expect(commands).not.toHaveBeenCalled();
    expect(await ownerKeys(h.redis, t.userId)).toEqual([]);
  });

  it.each(PROTOCOLS)(
    'makes no Redis call for a cap-less family or a provider with no batch seam, and behaves as without admission (Admission is inert when it cannot apply) (%s)',
    async (protocol) => {
      const t = await tenant(`inert-${protocol}`);
      // OpenRouter has no default cap, so its profile has nothing enabled.
      const orTier = await addTier(h, t, {
        tier: 't-inert-or',
        shape: 'or',
        model: `inert-or-${protocol}`,
      });
      const plain = await h.port.tiers.insert(t.principal, { key: 't-inert-plain' });
      await h.port.routingEntries.replaceForTier(t.principal, plain.id, [
        { modelId: t.models['gpt-plain']!, mode: 'batch' },
      ]);
      await h.port.tiers.update(t.principal, plain.id, { interactiveMode: 'bridge' });
      const commands = jest.spyOn(
        (h.admission as unknown as { conn: { sendCommand: () => unknown } }).conn,
        'sendCommand',
      );

      const served = await call(t, protocol, fresh(protocol, orTier.tier), SUBMISSION_HOLD).done;
      expect(served.status).toBe(429);
      expect(served.text).toContain(BRIDGE_MAP.batch_pending.message);
      const [job] = await jobsOf(h, t);
      expect(idOf(served)).toBe(job!.id);

      const doomed = await call(t, protocol, fresh(protocol, 't-inert-plain')).done;
      expect(doomed.status).toBe(400);
      expect(doomed.text).toMatch(/has no batch API/);

      expect(commands).not.toHaveBeenCalled();
      expect(await ownerKeys(h.redis, t.userId)).toEqual([]);
    },
  );

  // ---------------------------------------------------------------------- what is never admitted again
  it.each(PROTOCOLS)(
    'admits new work once: an attach, a wait and a redelivery are never admitted again, and a fresh repeat is refused like new work (%s)',
    async (protocol) => {
      const t = await tenant(`once-${protocol}`);
      const tier = await addTier(h, t, {
        tier: 't-once',
        shape: 'oai',
        model: `once-${protocol}-model`,
      });
      const keys = keysFor(t, 'oai', tier.modelId);
      const body = fresh(protocol, tier.tier);
      const admit = jest.spyOn(h.admission!, 'admit');

      // New work: admitted once, one create event and one queued-token hold.
      const first = await call(t, protocol, body, SUBMISSION_HOLD).done;
      expect(first.status).toBe(429);
      expect(first.text).toContain(BRIDGE_MAP.batch_pending.message);
      const id = idOf(first)!;
      expect(admit).toHaveBeenCalledTimes(1);
      expect(await eventsOf(h.redis, keys.creates)).toBe(1);
      expect(await holdsOf(h.redis, keys.queued_tokens!)).toEqual([id]);

      // The provider is now at its cap.
      await hold(h, t, 'oai', { n: CREATES - 1 });
      admit.mockClear();

      // An attach (a poll of the pending job) is answered as pending, never as a refusal.
      const attach = await call(t, protocol, body, { 'x-polyrouter-bridge-hold': '0' }).done;
      expect(attach.status).toBe(429);
      expect(attach.text).toContain(BRIDGE_MAP.batch_pending.message);
      expect(idOf(attach)).toBe(id);

      // A wait: attached and held, then delivered when the job completes.
      const waiter = call(t, protocol, body, { 'x-polyrouter-bridge-hold': '30' });
      await eventually(() => h.waiters!.held === 1, 'the wait to attach');
      await succeed(h, t, id);
      const delivered = await waiter.done;
      expect(delivered.status).toBe(200);
      expect(delivered.text).not.toContain(LIMIT_MESSAGE);

      // A redelivery of the finished result.
      const again = await call(t, protocol, body, { 'x-polyrouter-bridge-hold': '0' }).done;
      expect(again.status).toBe(200);
      expect(admit).not.toHaveBeenCalled();

      // The same request marked fresh is new work: the cap refuses it like any other.
      const repeat = await call(t, protocol, body, {
        ...REFUSAL_HOLD,
        'x-polyrouter-bridge-fresh': '1',
      }).done;
      expectLimit(repeat, protocol);
      expect(admit).toHaveBeenCalledTimes(1);
      expect(await eventsOf(h.redis, keys.creates)).toBe(CREATES);
    },
  );

  // ---------------------------------------------------------------------- the series and the span
  it('counts a refusal as capacity, never refused, and ends the hold span capacity (A bridged refusal is a capacity event)', async () => {
    const all = async (): Promise<Record<string, number>> => {
      const out: Record<string, number> = {};
      for (const line of (await h.metrics.metricsText()).split('\n')) {
        const m = /^polyrouter_bridge_requests_total\{[^}]*outcome="([^"]+)"[^}]*\}\s+(\S+)$/.exec(
          line,
        );
        if (m !== null) out[m[1]!] = (out[m[1]!] ?? 0) + Number(m[2]);
      }
      return out;
    };
    for (const protocol of PROTOCOLS) {
      const t = await tenant(`capacity-${protocol}`);
      const tier = await addTier(h, t, {
        tier: 't-capacity',
        shape: 'oai',
        model: `capacity-${protocol}-model`,
      });
      await hold(h, t, 'oai', { n: CREATES });
      exporter.reset();
      const before = await all();
      expectLimit(await call(t, protocol, fresh(protocol, tier.tier)).done, protocol);
      const after = await all();
      expect((after.capacity ?? 0) - (before.capacity ?? 0)).toBe(1);
      for (const outcome of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (outcome !== 'capacity') expect(after[outcome] ?? 0).toBe(before[outcome] ?? 0);
      }
      const spans = await eventually(
        () => (holdSpans().length >= 1 ? holdSpans() : null),
        'the bridge.hold span',
      );
      expect(spans).toHaveLength(1);
      expect(spans[0]!.attributes['polyrouter.bridge.outcome']).toBe('capacity');
    }
  });

  // ---------------------------------------------------------------------- what each exit releases
  describe('the release of a hold on every exit of a submission', () => {
    const OAI_RELEASED = async (t: Tenant): Promise<string[]> => ownerKeys(h.redis, t.userId);

    it('releases a lost claim as unused: nothing of the attempt stays in the counters (A lost claim releases as unused)', async () => {
      const t = await tenant('lost-claim');
      const tier = await addTier(h, t, { tier: 't-lost', shape: 'oai', model: 'lost-claim-model' });
      // Another claim holds the slot, and what it left is not there to attach to.
      jest.spyOn(h.port.bridge, 'claim').mockResolvedValueOnce({ lost: true });
      const admit = jest.spyOn(h.admission!, 'admit');

      const res = await call(t, 'openai', fresh('openai', tier.tier), SUBMISSION_HOLD).done;
      expect(res.status).toBe(429);
      expect(res.text).toContain(BRIDGE_MAP.batch_pending.message);
      expect(admit).toHaveBeenCalledTimes(1);
      expect(await jobsOf(h, t)).toHaveLength(0);
      // The create event and the queued-token hold it made were both refunded.
      expect(await ownerKeys(h.redis, t.userId)).toEqual([]);
    });

    it('releases a claim refused by the per-agent cap as unused (A claim refused by a cap releases as unused)', async () => {
      const t = await tenant('cap-claim');
      const tier = await addTier(h, t, { tier: 't-capc', shape: 'oai', model: 'cap-claim-model' });
      const keys = keysFor(t, 'oai', tier.modelId);
      const first = await call(t, 'openai', fresh('openai', tier.tier), SUBMISSION_HOLD).done;
      expect(first.text).toContain(BRIDGE_MAP.batch_pending.message);
      const maxOpen = bridgeRt().maxOpenPerAgent;
      bridgeRt().maxOpenPerAgent = 1;
      try {
        const second = await call(t, 'openai', fresh('openai', tier.tier)).done;
        expect(second.status).toBe(429);
        expect(second.text).toContain(BRIDGE_MAP.bridge_capacity.message);
      } finally {
        bridgeRt().maxOpenPerAgent = maxOpen;
      }
      const [only] = await jobsOf(h, t);
      expect(await eventsOf(h.redis, keys.creates)).toBe(1);
      expect(await holdsOf(h.redis, keys.queued_tokens!)).toEqual([only!.id]);
    });

    it('releases a budget refusal as unused (A budget refusal releases as unused)', async () => {
      const t = await tenant('budget', { budget: { amount: 0.0001 } });
      const tier = await addTier(h, t, { tier: 't-budget', shape: 'oai', model: 'budget-model' });
      const res = await call(t, 'openai', fresh('openai', tier.tier)).done;
      expect(res.status).toBe(402);
      expect(res.text).not.toContain(LIMIT_MESSAGE);
      expect(await jobsOf(h, t)).toHaveLength(0);
      expect(await OAI_RELEASED(t)).toEqual([]);
    });

    it('releases a persistence error before the row as unused, and a release that fails never replaces the error (A pre-row persistence error releases as unused)', async () => {
      const t = await tenant('pre-row');
      const tier = await addTier(h, t, { tier: 't-prerow', shape: 'oai', model: 'pre-row-model' });
      const claim = jest.spyOn(h.port.bridge, 'claim');
      claim.mockRejectedValueOnce(new Error('the claim could not be written'));
      const admit = jest.spyOn(h.admission!, 'admit');
      const res = await call(t, 'openai', fresh('openai', tier.tier)).done;
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.text).not.toContain(LIMIT_MESSAGE);
      expect(admit).toHaveBeenCalledTimes(1);
      expect(await jobsOf(h, t)).toHaveLength(0);
      expect(await OAI_RELEASED(t)).toEqual([]);

      // The same error with a counter that died after it admitted: the release fails, is logged
      // by class, and the caller is told exactly what it was told above.
      const logs = captureLogs();
      let restore: (() => void) | undefined;
      claim.mockImplementationOnce(() => {
        restore = swapCounterConnection(h, closedPortClient(300));
        return Promise.reject(new Error('the claim could not be written'));
      });
      const again = await call(t, 'openai', fresh('openai', tier.tier)).done;
      restore?.();
      expect(again.status).toBe(res.status);
      expect((JSON.parse(again.text) as { error: unknown }).error).toEqual(
        (JSON.parse(res.text) as { error: unknown }).error,
      );
      expect(logs.text()).toMatch(/admission release failed/);
      // The counter kept that hold: the heal's business, not the release's.
      expect((await ownerKeys(h.redis, t.userId)).length).toBeGreaterThan(0);
    });

    it('leaves the counters matching the claims that landed when two identical calls race for one claim (A claim lost to a concurrent identical call)', async () => {
      const t = await tenant('claim-race');
      const tier = await addTier(h, t, { tier: 't-race', shape: 'oai', model: 'claim-race-model' });
      const keys = keysFor(t, 'oai', tier.modelId);
      const claims = holdClaims(h);
      const body = fresh('openai', tier.tier);
      const a = call(t, 'openai', body, SUBMISSION_HOLD);
      const b = call(t, 'openai', body, SUBMISSION_HOLD);
      // Both are admitted, and both stand at their claim.
      await eventually(
        async () => (await eventsOf(h.redis, keys.creates)) === 2,
        'both calls to be admitted',
      );
      claims.release();
      await Promise.all([a.done, b.done]);

      // However the loser went on (it attached, or took a slot of its own and was admitted again),
      // the counters hold exactly what the rows that landed hold.
      const rows = await jobsOf(h, t);
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(await eventsOf(h.redis, keys.creates)).toBe(rows.length);
      expect(await holdsOf(h.redis, keys.queued_tokens!)).toEqual(rows.map((r) => r.id).sort());
    });

    it.each([
      ['oai', 'creates', 'queued_tokens'],
      ['ant', 'requests', 'queued_requests'],
    ] as const)(
      'keeps the window event and releases the gauge when the provider answers the create with a 429 (%s) (A create answered 429 keeps its window event)',
      async (shape, windowId, gaugeId) => {
        const t = await tenant(`create429-${shape}`);
        const tier = await addTier(h, t, {
          tier: 't-c429',
          shape,
          model: `${shape}-create429`,
        });
        const keys = keysFor(t, shape, tier.modelId);
        const res = await call(t, 'openai', fresh('openai', tier.tier), SUBMISSION_HOLD).done;
        expect(res.status).toBe(429);
        expect(res.text).not.toContain(LIMIT_MESSAGE);
        expect(res.text).not.toContain(BRIDGE_MAP.batch_pending.message);
        // The provider may have counted the attempt, so its event stays; it holds no queue share.
        expect(await eventsOf(h.redis, keys[windowId])).toBe(1);
        expect(await h.redis.exists(keys[gaugeId]!)).toBe(0);
        expect(await ownerKeys(h.redis, t.userId)).toEqual([keys[windowId]]);
      },
    );

    it.each(['createlost', 'createdrop'] as const)(
      'releases nothing when the outcome of the create is unknown (%s) (An ambiguous create keeps both)',
      async (marker) => {
        const t = await tenant(`ambiguous-${marker}`);
        const tier = await addTier(h, t, {
          tier: 't-amb',
          shape: 'oai',
          model: `ambiguous-${marker}`,
        });
        const keys = keysFor(t, 'oai', tier.modelId);
        const res = await call(t, 'openai', fresh('openai', tier.tier), SUBMISSION_HOLD).done;
        expect(res.status).toBe(429);
        const [job] = await jobsOf(h, t);
        expect(job).toMatchObject({ status: 'submitting' });
        expect(await eventsOf(h.redis, keys.creates)).toBe(1);
        expect(await holdsOf(h.redis, keys.queued_tokens!)).toEqual([job!.id]);
      },
    );
  });

  it.each([
    'completed',
    'failed',
    'expired',
    'cancelled',
    'provider_missing',
    'submit_lost',
  ] as const)(
    'releases the gauge holds when a job ends %s and keeps its create event (Every terminal status releases the gauge holds)',
    async (ending) => {
      const t = await tenant(`ends-${ending}`);
      const j = await liveJob(h, server, t, `ends-${ending}`, { shape: 'oai' });
      const keys = keysFor(t, 'oai', j.tier.modelId);
      expect(await holdsOf(h.redis, keys.queued_tokens!)).toEqual([j.job.id]);
      expect(await eventsOf(h.redis, keys.creates)).toBe(1);

      if (ending === 'completed') await succeed(h, t, j.job.id);
      else if (ending === 'provider_missing') {
        await h.pool.query('DELETE FROM provider WHERE id = $1', [j.job.providerId]);
        await untilTerminal(h, t, j.job.id);
      } else if (ending === 'submit_lost') {
        j.upstream.gone = true;
        await untilTerminal(h, t, j.job.id);
      } else await endUpstream(h, t, j.job.id, ending);

      const row = await jobOf(h, t, j.job.id);
      expect(isBatchJobTerminal(row.status as BatchJobStatus)).toBe(true);
      if (ending === 'provider_missing' || ending === 'submit_lost') {
        expect(row.errorKind).toBe(ending);
      }
      expect(await h.redis.exists(keys.queued_tokens!)).toBe(0);
      expect(await eventsOf(h.redis, keys.creates)).toBe(1);
    },
  );

  it('treats a second release of a job as a no-op that takes no other job’s hold (A second release is a no-op)', async () => {
    const t = await tenant('release-twice');
    const a = await liveJob(h, server, t, 'release-twice', { shape: 'oai' });
    // A second job on the same model, so both holds share one gauge.
    const other = await call(
      t,
      'openai',
      wire('openai', a.tier.tier, { messages: [{ role: 'user', content: 'a second job' }] }),
      SUBMISSION_HOLD,
    ).done;
    const b = idOf(other)!;
    const keys = keysFor(t, 'oai', a.tier.modelId);
    expect(await holdsOf(h.redis, keys.queued_tokens!)).toEqual([a.job.id, b].sort());

    await succeed(h, t, a.job.id);
    const afterTerminal = await dumpOwner(h.redis, t.userId);
    expect(await holdsOf(h.redis, keys.queued_tokens!)).toEqual([b]);
    const ref = {
      ownerUserId: t.userId,
      providerId: a.job.providerId,
      modelId: a.job.modelId,
      jobId: a.job.id,
    };
    await expect(h.admission!.releaseTerminal(ref)).resolves.toBeUndefined();
    await expect(h.admission!.releaseTerminal(ref)).resolves.toBeUndefined();
    expect(await dumpOwner(h.redis, t.userId)).toEqual(afterTerminal);
    expect(await totalOf(h.redis, keys.queued_tokens!)).toBe(
      Number((await h.redis.hget(keys.queued_tokens!, b))?.split(':')[0]),
    );
  });

  it('leaves a hold whose release failed for the heal, which spares it while young and removes it past the grace (A failed release is healed)', async () => {
    const t = await tenant('release-fails');
    const j = await liveJob(h, server, t, 'release-fails', { shape: 'oai' });
    const keys = keysFor(t, 'oai', j.tier.modelId);
    const logs = captureLogs();
    const restore = swapCounterConnection(h, closedPortClient(500));
    let ended: BatchJobRow;
    try {
      ended = await succeed(h, t, j.job.id);
    } finally {
      restore();
    }
    // The transition was never blocked by the failing release, which logged its class only.
    expect(ended.status).toBe('completed');
    expect(logs.text()).toMatch(/admission release failed/);
    expect(await holdsOf(h.redis, keys.queued_tokens!)).toEqual([j.job.id]);

    await healThroughLane(h);
    expect(await holdsOf(h.redis, keys.queued_tokens!)).toEqual([j.job.id]);
    await ageHold(h.redis, keys.queued_tokens!, j.job.id, 61_000);
    await healThroughLane(h);
    expect(await h.redis.exists(keys.queued_tokens!)).toBe(0);
  });

  // ---------------------------------------------------------------------- an admitted request that stops
  it('leaves nothing durable when the process stops after admission, and the heal removes the hold within one interval plus the grace (An admitted request that stops leaves nothing durable)', async () => {
    const t = await tenant('stopped');
    const tier = await addTier(h, t, { tier: 't-stopped', shape: 'oai', model: 'stopped-model' });
    const keys = keysFor(t, 'oai', tier.modelId);
    const before = await footprint(t);
    // The process dies after the gate admitted the request and before its claim returned.
    const stop = gate();
    jest.spyOn(h.port.bridge, 'claim').mockImplementation(async () => {
      await stop.promise;
      throw new Error('the process stopped');
    });
    const c = call(t, 'openai', fresh('openai', tier.tier));
    try {
      const [jobId] = await eventually(async () => {
        const holds = await holdsOf(h.redis, keys.queued_tokens!);
        return holds.length === 1 ? holds : null;
      }, 'the gate to admit the request');

      // Nothing durable exists: no row, claim, reservation, request log, in-flight entry or job.
      expect(await footprint(t)).toMatchObject({
        jobs: 0,
        keys: 0,
        pending: 0,
        logs: 0,
        inflight: 0,
        creates: before.creates,
        requests: before.requests,
      });

      // A heal inside the grace leaves a hold a row might still be about to back.
      await healThroughLane(h);
      expect(await holdsOf(h.redis, keys.queued_tokens!)).toEqual([jobId]);
      // Past the grace, the very next heal removes it, and the key with it.
      await ageHold(h.redis, keys.queued_tokens!, jobId!, 61_000);
      await healThroughLane(h);
      expect(await h.redis.exists(keys.queued_tokens!)).toBe(0);
      // Its window event is not healed: it ages out by itself, and the key is bounded by its TTL.
      expect(await eventsOf(h.redis, keys.creates)).toBe(1);
      expect(await h.redis.pttl(keys.creates)).toBeLessThanOrEqual(3_600_000 + 60_000);
    } finally {
      stop.release();
      await c.done;
    }
  });

  // ---------------------------------------------------------------------- the heal, through the lane
  describe('the heal, run by the real bridged lane', () => {
    it('removes a leaked hold, spares a young one and deletes a key it has emptied (A leaked hold, a young hold and a drained key)', async () => {
      const t = await tenant('heal-leak');
      const [leaked] = await hold(h, t, 'oai', { modelId: 'm-leaked' });
      const [young] = await hold(h, t, 'oai', { modelId: 'm-young' });
      const leakedKey = keysFor(t, 'oai', 'm-leaked').queued_tokens!;
      const youngKey = keysFor(t, 'oai', 'm-young').queued_tokens!;
      await ageHold(h.redis, leakedKey, leaked!, 61_000);

      await healThroughLane(h);
      // Emptied, so deleted rather than left behind at zero.
      expect(await h.redis.exists(leakedKey)).toBe(0);
      expect(await holdsOf(h.redis, youngKey)).toEqual([young]);
      expect(await totalOf(h.redis, youngKey)).toBe(1);
      // Windows are never healed.
      expect(await eventsOf(h.redis, keysFor(t, 'oai').creates)).toBe(2);
    });

    it.each([
      ['oai', 'queued_tokens'],
      ['ant', 'queued_requests'],
    ] as const)(
      'puts back a hold a flush took and corrects a drifted total (%s) (A flushed hold and a drifted total)',
      async (shape, gauge) => {
        const t = await tenant(`heal-flush-${shape}`);
        const j = await liveJob(h, server, t, `heal-flush-${shape}`, { shape });
        const key = keysFor(t, shape, j.tier.modelId)[gauge]!;
        const amount = gauge === 'queued_tokens' ? j.job.estimatedInputTokens : j.job.itemCount;
        expect(await holdsOf(h.redis, key)).toEqual([j.job.id]);

        // A Redis flush took the hold; its job is still running.
        await h.redis.del(key);
        await healThroughLane(h);
        expect(await holdsOf(h.redis, key)).toEqual([j.job.id]);
        expect(await totalOf(h.redis, key)).toBe(amount);

        // A total that drifted from its holds is recomputed from them.
        await h.redis.hset(key, '__t', '999999');
        await healThroughLane(h);
        expect(await totalOf(h.redis, key)).toBe(amount);
        expect(await h.redis.pttl(key)).toBeGreaterThan(71 * 3_600_000);
      },
    );

    it('reads the rows of every owner as ids and integers alone (The heal reads other owners’ rows only as ids and integers)', async () => {
      const a = await tenant('heal-ids-a');
      const b = await tenant('heal-ids-b');
      const ja = await liveJob(h, server, a, 'heal-ids-a', { shape: 'oai' });
      const jb = await liveJob(h, server, b, 'heal-ids-b', { shape: 'ant' });
      const digests = (
        await h.pool.query<{ k: string }>(
          'SELECT bridge_key AS k FROM batch_job WHERE id = ANY($1) AND bridge_key IS NOT NULL',
          [[ja.job.id, jb.job.id]],
        )
      ).rows.map((r) => r.k);
      expect(digests).toHaveLength(2);
      const heal = jest.spyOn(h.admission!, 'heal');
      await healThroughLane(h);
      expect(heal).toHaveBeenCalledTimes(1);
      const { rows } = heal.mock.calls[0]![0];
      expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining([ja.job.id, jb.job.id]));
      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual([
          'estimatedInputTokens',
          'id',
          'itemCount',
          'modelId',
          'ownerUserId',
          'providerId',
        ]);
        for (const id of [row.id, row.ownerUserId, row.providerId, row.modelId]) {
          expect(typeof id).toBe('string');
        }
        expect(Number.isInteger(row.itemCount)).toBe(true);
        expect(Number.isInteger(row.estimatedInputTokens)).toBe(true);
      }
      const read = JSON.stringify(rows);
      for (const digest of digests) expect(read).not.toContain(digest);
    });
  });

  // ---------------------------------------------------------------------- what the counters can hold
  it.each(PROTOCOLS)(
    'leaves no prompt text, tier key, model name or digest in any admission key or value, and gives every key a lifetime (A request leaves nothing prompt-derived in the counters) (%s)',
    async (protocol) => {
      const SENTINEL = `sentinel-4f9c1e7a-${protocol}-never-stored`;
      const t = await tenant(`sentinel-${protocol}`);
      const oai = await addTier(h, t, {
        tier: `t-${SENTINEL}-oai`,
        shape: 'oai',
        model: `${SENTINEL}-oai-model`,
      });
      const ant = await addTier(h, t, {
        tier: `t-${SENTINEL}-ant`,
        shape: 'ant',
        model: `${SENTINEL}-ant-model`,
      });
      const admit = jest.spyOn(h.admission!, 'admit');
      const bodyFor = (tier: string): Record<string, unknown> =>
        protocol === 'openai'
          ? wire(protocol, tier, {
              messages: [
                { role: 'system', content: `system ${SENTINEL}` },
                { role: 'user', content: `question ${SENTINEL}` },
              ],
            })
          : wire(protocol, tier, {
              system: `system ${SENTINEL}`,
              messages: [{ role: 'user', content: `question ${SENTINEL}` }],
            });
      for (const tier of [oai.tier, ant.tier]) {
        const res = await call(t, protocol, bodyFor(tier), SUBMISSION_HOLD).done;
        expect(res.text).toContain(BRIDGE_MAP.batch_pending.message);
      }
      const jobs = await jobsOf(h, t);
      expect(jobs).toHaveLength(2);

      // What the gate was handed: ids and integers, and the provider's static profile.
      expect(admit).toHaveBeenCalledTimes(2);
      for (const [input] of admit.mock.calls) {
        expect(Object.keys(input).sort()).toEqual([
          'estimatedInputTokens',
          'itemCount',
          'jobId',
          'modelId',
          'ownerUserId',
          'profile',
          'providerId',
          'providerName',
        ]);
        const { profile: _profile, providerName: _name, ...rest } = input;
        for (const [name, value] of Object.entries(rest)) {
          if (name === 'itemCount' || name === 'estimatedInputTokens') {
            expect(Number.isInteger(value)).toBe(true);
          } else expect(typeof value).toBe('string');
        }
        expect(JSON.stringify(input)).not.toContain(SENTINEL);
      }

      // What it stored: every key is the gate's own, has a lifetime, and holds ids and numbers.
      const stored = await dumpOwner(h.redis, t.userId);
      const keys = Object.keys(stored);
      expect(keys).toHaveLength(4);
      const digests = jobs
        .map((j) => j.bridgeKey)
        .filter((k): k is string => typeof k === 'string');
      expect(digests).toHaveLength(2);
      for (const key of keys) {
        expect(key).toMatch(
          /^batch:adm:\{[^:{}]+:[^:{}]+\}:(creates|requests|concurrent_jobs|queued_requests|queued_tokens)(:[^:{}]+)?$/,
        );
        const ttl = await h.redis.pttl(key);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(72 * 3_600_000);
      }
      const everything = JSON.stringify(stored) + keys.join('\n');
      expect(everything).not.toContain(SENTINEL);
      for (const digest of digests) expect(everything).not.toContain(digest);
      // The raw values too, not only their time-stripped form.
      for (const key of await ownerKeys(h.redis, t.userId)) {
        const type = await h.redis.type(key);
        const raw =
          type === 'zset'
            ? JSON.stringify(await h.redis.zrange(key, 0, -1, 'WITHSCORES'))
            : JSON.stringify(await h.redis.hgetall(key));
        expect(raw).not.toContain(SENTINEL);
      }
    },
  );
});

// ---------------------------------------------------------------------------------------------
// With the gate off, nothing runs: the caps set below are ignored, and no counter is touched.
describe('the bridge with provider admission switched off (add-batch-admission-limits task 10.1)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  const savedEnv = new Map<string, string | undefined>();
  const OFF_ENV: Readonly<Record<string, string>> = {
    BATCH_ADMISSION_ENABLED: 'false',
    BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '2',
  };

  beforeAll(async () => {
    for (const [name, value] of Object.entries(OFF_ENV)) {
      savedEnv.set(name, process.env[name]);
      process.env[name] = value;
    }
    h = await createBatchHarness({
      withBridge: true,
      withPoller: true,
      withUpstream: true,
      withAdmission: true,
    });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    for (const c of open.splice(0)) c.abort();
    await deleteOwnerKeys(h.redis, userIds);
    await h.close(userIds);
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('applies no cap and makes no counter call, whatever the caps say (Admission off runs nothing)', async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    const t = await bridgeTenant(h, userIds, 'off', {});
    const tier = await addTier(h, t, { tier: 't-off', shape: 'oai', model: 'off-model' });
    // No connection exists to call: the gate was built without one.
    expect((h.admission as unknown as { conn: unknown }).conn).toBeNull();
    const admit = jest.spyOn(h.admission!, 'admit');
    const calls: RawCall[] = [];
    // Four requests against a cap of two: every one is served.
    for (let i = 0; i < 4; i += 1) {
      const c = rawCall(
        server,
        t,
        'openai',
        wire('openai', tier.tier, { messages: [{ role: 'user', content: `off ${String(i)}` }] }),
        SUBMISSION_HOLD,
      );
      open.push(c);
      calls.push(c);
      const res = await c.done;
      expect(res.status).toBe(429);
      expect(res.text).toContain(BRIDGE_MAP.batch_pending.message);
      expect(res.text).not.toContain(LIMIT_MESSAGE);
    }
    expect(await jobsOf(h, t)).toHaveLength(4);
    // Every decision was the inert one: nothing held, so nothing to release.
    expect(admit).toHaveBeenCalledTimes(4);
    for (const result of await Promise.all(
      admit.mock.results.map((r) => r.value as Promise<unknown>),
    )) {
      expect(result).toMatchObject({ kind: 'admitted', hold: { inert: true } });
    }
    expect(await ownerKeys(h.redis, t.userId)).toEqual([]);
    // Not counted either: a decision the gate never made has no series.
    const text = await h.metrics.metricsText();
    expect(text).not.toMatch(/polyrouter_batch_admission_total\{[^}]*openai-/);
    jest.restoreAllMocks();
  });
});
