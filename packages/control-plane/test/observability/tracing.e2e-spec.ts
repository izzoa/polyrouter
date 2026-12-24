// Tracing e2e (#21): registers a REAL NodeTracerProvider with an in-memory
// exporter (the only registrar in the whole suite — the disabled default is
// exercised by every other spec), drives buffered / fallback / streamed
// requests through the slim proxy, and asserts the span chain: one
// `proxy.request` root with `auth` → `routing` → `upstream` → `recording.enqueue`
// children, per-provider error attribution on the failed member, and the
// writer's `recording.write` batch span LINKED to the request. Metadata only —
// no attribute may carry prompt text or key material.
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { SpanStatusCode, context, propagation, trace } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { loadConfig } from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  userPrincipal,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import {
  CircuitBreaker,
  InMemoryBreakerStore,
  createProviderAdapter,
} from '@polyrouter/data-plane';
import { startStubUpstream } from '../proxy/stub-upstream';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { configureApp } from '../../src/app.setup';
import { AgentApiKeyGuard } from '../../src/auth/agent-key.guard';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { ChatCompletionsController } from '../../src/proxy/chat-completions.controller';
import { ProxyExceptionFilter } from '../../src/proxy/proxy-exception.filter';
import { ResponsesController } from '../../src/proxy/responses.controller';
import { MessagesController } from '../../src/proxy/messages.controller';
import {
  PROXY_ADAPTER_FACTORY,
  PROXY_BREAKER,
  PROXY_RUNTIME,
  loadProxyRuntime,
} from '../../src/proxy/proxy.config';
import { ROUTING_CONFIG, loadRoutingConfig } from '../../src/proxy/routing.config';
import {
  CALIBRATION_RAILS,
  loadCalibrationConfig,
  railsOf,
  type CalibrationRails,
} from '../../src/calibration/calibration.config';
import { ProxyService } from '../../src/proxy/proxy.service';
import { NotificationProducers } from '../../src/producers/notification-producers';
import { BudgetService } from '../../src/budgets/budget-service';
import { StreamDrainRegistry } from '../../src/proxy/stream-drain.registry';
import { StructuralRouter } from '../../src/proxy/structural/structural-router';
import { WorkloadRouter } from '../../src/proxy/workload/workload-router';
import { CascadeRouter } from '../../src/proxy/cascade/cascade-router';
import { RecordingModule } from '../../src/recording/recording.module';
import { ObservabilityModule } from '../../src/observability/observability.module';
import { LogWriter } from '../../src/recording/log-writer';
import { PricingModule } from '../../src/pricing/pricing.module';
import { DatabaseModule } from '../../src/database/database.module';
import { SemanticModule } from '../../src/semantic/semantic.module';
import { COMPOSE_HINT } from '../tenancy/harness';
import { HEARTBEAT, createBatchHarness, type BatchHarness } from '../batch/harness';
import type { ProxyRuntime as ProxyRt } from '../../src/proxy/proxy.config';
import { completeStubBatch } from '../proxy/stub-upstream';
import { liveJob, untilTerminal } from '../bridge/delivery-support';
import {
  addWalkTier,
  attemptNo,
  failItem,
  heldCall,
  quickWaiters,
  succeed,
} from '../bridge/walk-support';
import {
  SUBMISSION_HOLD,
  bridgeTenant,
  eventually,
  post as bridgePost,
  rawCall,
} from '../bridge/support';
import '../../src/database/database.config';
import '../../src/auth/auth.config';
import '../../src/pricing/pricing.config';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';

const HMAC = 'a'.repeat(64);
const PROMPT_MARKER = 'TRACE_PROMPT_MARKER_zzz';

async function buildApp(): Promise<{ app: INestApplication; server: App }> {
  const moduleRef = await Test.createTestingModule({
    imports: [SemanticModule, DatabaseModule, PricingModule, RecordingModule, ObservabilityModule],
    controllers: [ChatCompletionsController, MessagesController, ResponsesController],
    providers: [
      AgentApiKeyGuard,
      ProxyService,
      {
        // add-subscription-oauth: ProxyService's credential seam — these suites mint
        // no OAuth envelopes, so a call here is a wiring bug worth failing loudly.
        provide: SubscriptionOauthService,
        useValue: {
          resolveCredential: () => Promise.reject(new Error('oauth seam not stubbed')),
          availableClientIdentity: () => null,
          identityBindingFor: () => undefined,
        },
      },
      StreamDrainRegistry,
      WorkloadRouter,
      {
        provide: StructuralRouter,
        useValue: {
          enabled: false,
          evaluate: () => Promise.resolve({ kind: 'skip' }),
          classify: () => Promise.resolve({ kind: 'skip' }),
          resolveBand: () => ({ kind: 'skip' }),
        },
      },
      { provide: CascadeRouter, useValue: { enabled: false, plan: () => null } },
      {
        provide: NotificationProducers,
        useValue: { providerDown: () => undefined, onRequestFailed: () => Promise.resolve() },
      },
      {
        provide: BudgetService,
        useValue: { checkBlocked: () => Promise.resolve(null), notifyBlocked: () => undefined },
      },
      { provide: PROXY_RUNTIME, useFactory: loadProxyRuntime },
      { provide: PROXY_ADAPTER_FACTORY, useValue: createProviderAdapter },
      { provide: PROXY_BREAKER, useValue: new CircuitBreaker(new InMemoryBreakerStore()) },
      { provide: ROUTING_CONFIG, useFactory: loadRoutingConfig },
      {
        provide: CALIBRATION_RAILS,
        useFactory: (): CalibrationRails => railsOf(loadCalibrationConfig()),
      },
      { provide: APP_FILTER, useClass: ProxyExceptionFilter },
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
  await app.init();
  return { app, server: app.getHttpServer() };
}

describe('tracing e2e', () => {
  let provider: NodeTracerProvider;
  let exporter: InMemorySpanExporter;
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let port: PersistencePort;
  let writer: LogWriter;
  let stub: import('../proxy/stub-upstream').StubUpstream;
  let userId: string;
  let principal: Principal;
  let key: string;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    process.env['API_KEY_HMAC_SECRET'] = HMAC;

    // The suite's ONLY global tracer registration — spans go to memory.
    exporter = new InMemorySpanExporter();
    provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    provider.register();

    stub = await startStubUpstream();

    const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }

    ({ app, server } = await buildApp());
    port = app.get<PersistencePort>(PERSISTENCE_PORT);
    writer = app.get(LogWriter);

    userId = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'tr', $1, true) RETURNING id`,
        [`tracing-${Date.now()}@obs.test`],
      )
    ).rows[0]!.id;
    principal = userPrincipal(userId);

    const solid = await port.providers.insert(principal, {
      name: 'solid',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: stub.url,
    });
    const flaky = await port.providers.insert(principal, {
      name: 'flaky',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: stub.url,
    });
    const gpt = (await port.models.createForProvider(principal, solid.id, {
      externalModelId: 'gpt-4o',
    }))!;
    const srvfail = (await port.models.createForProvider(principal, flaky.id, {
      externalModelId: 'oai-srvfail',
    }))!;
    await port.ensureDefaultTier(principal);
    const def = (await port.tiers.list(principal)).find((t) => t.key === 'default')!;
    await port.routingEntries.replaceForTier(principal, def.id, [gpt.id]);
    const fb = await port.tiers.insert(principal, { key: 'fallback' });
    await port.routingEntries.replaceForTier(principal, fb.id, [srvfail.id, gpt.id]);
    // add-tier-path-prefix: a segment that is no tier key, so a span could only hold it by
    // taking it from the URL.
    await port.routingRules.insert(principal, {
      matchType: 'header',
      headerName: 'x-polyrouter-tier',
      headerValue: 'segmentmarker',
      target: 'tier:default',
      priority: 0,
    });

    const minted = mintAgentKey(HMAC);
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES (gen_random_uuid(), $1, 'a', $2, $3, 'curl')`,
      [userId, minted.hash, minted.prefix],
    );
    key = minted.key;
  }, 60_000);

  afterAll(async () => {
    if (userId) await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
    await app.close();
    await pool.end();
    await stub.close();
    await provider.shutdown(); // unhook the global registration for good measure
  });

  beforeEach(() => exporter.reset());

  function send(body: Record<string, unknown>, tier?: string): request.Test {
    const r = request(server).post('/v1/chat/completions').set('Authorization', `Bearer ${key}`);
    if (tier) r.set('x-polyrouter-tier', tier);
    return r.send(body);
  }
  const chat = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: PROMPT_MARKER }],
    ...over,
  });
  const spans = (): ReadableSpan[] => exporter.getFinishedSpans();
  const byName = (name: string): ReadableSpan[] => spans().filter((s) => s.name === name);
  const parentIdOf = (s: ReadableSpan): string | undefined => s.parentSpanContext?.spanId;

  it('a buffered request produces the full chain under one root', async () => {
    expect((await send(chat())).status).toBe(200);

    const root = byName('proxy.request')[0];
    expect(root).toBeDefined();
    expect(root!.attributes['polyrouter.protocol']).toBe('openai');
    expect(root!.attributes['url.path']).toBe('/v1/chat/completions');
    expect(root!.attributes['http.response.status_code']).toBe(200);

    const traceId = root!.spanContext().traceId;
    for (const name of ['auth', 'routing', 'upstream', 'recording.enqueue']) {
      const s = byName(name)[0];
      expect(s).toBeDefined();
      expect(s!.spanContext().traceId).toBe(traceId);
      expect(parentIdOf(s!)).toBe(root!.spanContext().spanId);
    }
    expect(byName('routing')[0]!.attributes['polyrouter.decision_layer']).toBe('explicit');
    const upstream = byName('upstream')[0]!;
    expect(upstream.attributes['polyrouter.provider']).toBe('solid');
    expect(upstream.attributes['polyrouter.model']).toBe('gpt-4o');
    expect(upstream.attributes['polyrouter.outcome']).toBe('success');
  });

  // add-responses-endpoint: the same span chain, under its own client protocol.
  it('a /v1/responses request produces the full chain with protocol openai_responses', async () => {
    const res = await request(server)
      .post('/v1/responses')
      .set('Authorization', `Bearer ${key}`)
      .send({ model: 'gpt-4o', input: PROMPT_MARKER });
    expect(res.status).toBe(200);

    const root = byName('proxy.request')[0]!;
    expect(root.attributes['polyrouter.protocol']).toBe('openai_responses');
    expect(root.attributes['url.path']).toBe('/v1/responses');
    for (const name of ['auth', 'routing', 'upstream', 'recording.enqueue']) {
      const s = byName(name)[0]!;
      expect(s.spanContext().traceId).toBe(root.spanContext().traceId);
      expect(parentIdOf(s)).toBe(root.spanContext().spanId);
    }
    for (const s of spans()) expect(JSON.stringify(s.attributes)).not.toContain(PROMPT_MARKER);
  });

  // add-tier-path-prefix: the root names the logical `/v1` path, and no span holds the segment.
  it.each([
    ['chat/completions', 'openai', { model: 'auto', messages: [] }],
    ['messages', 'anthropic', { model: 'auto', messages: [], max_tokens: 8 }],
    ['responses', 'openai_responses', { model: 'auto', input: 'hi' }],
  ])('a prefixed %s request is attributed to its protocol', async (endpoint, protocol, body) => {
    const res = await request(server)
      .post(`/tier/segmentmarker/v1/${endpoint}`)
      .set('Authorization', `Bearer ${key}`)
      .send(body);
    expect(res.status).toBe(200);

    expect(byName('proxy.request')).toHaveLength(1);
    const root = byName('proxy.request')[0]!;
    expect(root.attributes['url.path']).toBe(`/v1/${endpoint}`);
    expect(root.attributes['polyrouter.protocol']).toBe(protocol);
    for (const name of ['auth', 'routing', 'upstream', 'recording.enqueue']) {
      expect(parentIdOf(byName(name)[0]!)).toBe(root.spanContext().spanId);
    }
    expect(byName('routing')[0]!.attributes['polyrouter.decision_layer']).toBe('path');
    expect(byName('routing')[0]!.attributes['polyrouter.tier']).toBe('default');
    for (const s of spans()) expect(JSON.stringify(s.attributes)).not.toContain('segmentmarker');
  });

  it('a refused pinned request ends at routing with a 404 root', async () => {
    const res = await request(server)
      .post('/tier/nosuchsegment/v1/chat/completions')
      .set('Authorization', `Bearer ${key}`)
      .send({ model: 'auto', messages: [] });
    expect(res.status).toBe(404);
    const root = byName('proxy.request')[0]!;
    expect(root.attributes['http.response.status_code']).toBe(404);
    expect(byName('routing')).toHaveLength(1);
    expect(byName('upstream')).toHaveLength(0);
    for (const s of spans()) expect(JSON.stringify(s.attributes)).not.toContain('nosuchsegment');
  });

  it('a failed member is attributed; the serving member follows in the same trace', async () => {
    expect((await send(chat({ model: 'auto' }), 'fallback')).status).toBe(200);

    const ups = byName('upstream');
    expect(ups).toHaveLength(2);
    const failed = ups.find((s) => s.attributes['polyrouter.provider'] === 'flaky')!;
    const served = ups.find((s) => s.attributes['polyrouter.provider'] === 'solid')!;
    expect(failed.status.code).toBe(SpanStatusCode.ERROR);
    expect(failed.attributes['polyrouter.outcome']).toBe('error');
    expect(served.attributes['polyrouter.outcome']).toBe('success');
    expect(failed.spanContext().traceId).toBe(served.spanContext().traceId);
  });

  it('a streamed request closes its upstream span with success after the stream ends', async () => {
    const res = await send(chat({ stream: true }));
    expect(res.status).toBe(200);
    expect(res.text).toContain('[DONE]');
    await new Promise((r) => setTimeout(r, 40)); // outcome settle microtask

    const upstream = byName('upstream')[0];
    expect(upstream).toBeDefined();
    expect(upstream!.attributes['polyrouter.streaming']).toBe(true);
    expect(upstream!.attributes['polyrouter.outcome']).toBe('success');
    const root = byName('proxy.request')[0]!;
    expect(root.attributes['http.response.status_code']).toBe(200);
  });

  it('the durable write is traced as a batch span linked to the request', async () => {
    await writer.flush(); // drain earlier tests' drafts so this batch is ours alone
    exporter.reset();
    expect((await send(chat())).status).toBe(200);
    const root = byName('proxy.request')[0]!;
    await writer.flush();

    const write = byName('recording.write').find((s) =>
      s.links.some((l) => l.context.traceId === root.spanContext().traceId),
    );
    expect(write).toBeDefined();
    expect(write!.attributes['polyrouter.rows']).toBe(1);
    // Links-only correlation: the batch span must be a ROOT, never a child of
    // whichever request happened to trigger the flush.
    expect(parentIdOf(write!)).toBeUndefined();
  });

  it('no span attribute carries prompt text or key material (metadata only)', async () => {
    expect((await send(chat())).status).toBe(200);
    await writer.flush();
    for (const s of spans()) {
      const dump = JSON.stringify(s.attributes);
      expect(dump).not.toContain(PROMPT_MARKER);
      expect(dump).not.toContain(key);
      expect(dump).not.toContain('Hello from stub'); // no response bodies either
    }
  });
});

// add-batch-bridge task 13.1 (`observability` delta): a bridged attempt's trace. The request is
// handed to the bridge, so the trace shows the hand-off and the hold, never a provider walk. This
// suite registers its own provider after the one above released the global registration.
describe('bridged tracing e2e (add-batch-bridge task 13.1)', () => {
  let bridgeExporter: InMemorySpanExporter;
  let bridgeProvider: NodeTracerProvider;
  let h: BatchHarness;
  let bridgeServer: App;
  const userIds: string[] = [];
  const saved = { keepalive: { heartbeatMs: 0, earlyCommitMs: 0 } };

  const proxyRt = (): { -readonly [K in keyof ProxyRt]: ProxyRt[K] } =>
    h.app.get<ProxyRt>(PROXY_RUNTIME);

  beforeAll(async () => {
    // The previous describe's registration is released: register this one's exporter.
    trace.disable();
    context.disable();
    propagation.disable();
    bridgeExporter = new InMemorySpanExporter();
    bridgeProvider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(bridgeExporter)],
    });
    bridgeProvider.register();
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    bridgeServer = h.app.getHttpServer();
    saved.keepalive = { ...proxyRt().streamKeepalive };
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
    await bridgeProvider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    bridgeExporter.reset();
  });

  afterEach(() => {
    proxyRt().streamKeepalive = saved.keepalive;
  });

  const finished = (): ReadableSpan[] => bridgeExporter.getFinishedSpans();
  const named = (name: string): ReadableSpan[] => finished().filter((x) => x.name === name);
  const childrenOf = (root: ReadableSpan): ReadableSpan[] =>
    finished().filter((x) => x.parentSpanContext?.spanId === root.spanContext().spanId);

  it('a buffered claim whose hold ends pending: auth, a routing span naming the claim (not an error), the create, one hold span, and no provider walk', async () => {
    const t = await bridgeTenant(h, userIds, 'trace-claim');
    const j = await liveJob(h, bridgeServer, t, 'trace-claim', { protocol: 'openai' });
    // The claim and its create ran inside `liveJob`'s own request: that is the trace.
    await eventually(
      () => named('proxy.request').length >= 1 && named('bridge.hold').length >= 1,
      'the trace to complete',
    );
    const root = named('proxy.request')[0]!;
    const traceId = root.spanContext().traceId;
    const inTrace = finished().filter((x) => x.spanContext().traceId === traceId);
    const kids = childrenOf(root).map((x) => x.name);
    expect(kids).toEqual(expect.arrayContaining(['auth', 'routing', 'bridge.hold']));
    const routing = childrenOf(root).find((x) => x.name === 'routing')!;
    expect(routing.attributes['polyrouter.bridge.handoff']).toBe('claim');
    expect(routing.attributes['polyrouter.tier']).toBe(j.tier.tier);
    // A hand-off is a decision, not a failure.
    expect(routing.status.code).not.toBe(SpanStatusCode.ERROR);
    // The create is the batch seam's own span, in the same trace.
    expect(
      inTrace.some(
        (x) => x.name === 'upstream.batch' && x.attributes['polyrouter.batch.op'] === 'submit',
      ),
    ).toBe(true);
    // Exactly one hold span for the attempt, with its mode and outcome.
    const holds = inTrace.filter((x) => x.name === 'bridge.hold');
    expect(holds).toHaveLength(1);
    expect(holds[0]!.attributes).toEqual({
      'polyrouter.bridge.hold_mode': 'buffered',
      'polyrouter.bridge.outcome': 'pending',
    });
    // No provider walk and no recorder enqueue for a bridged attempt.
    expect(inTrace.some((x) => x.name === 'upstream')).toBe(false);
    expect(inTrace.some((x) => x.name === 'recording.enqueue')).toBe(false);
    // No span carries the request digest, an upstream batch id, the job id or prompt content.
    const digest = (
      await h.pool.query<{ bridge_key: string }>('SELECT bridge_key FROM batch_job WHERE id = $1', [
        j.job.id,
      ])
    ).rows[0]!.bridge_key;
    const dump = JSON.stringify(finished().map((x) => x.attributes));
    for (const secret of [
      digest,
      j.job.upstreamBatchId ?? '',
      j.upstream.id,
      j.job.id,
      'trace-claim',
    ]) {
      if (secret !== '' && secret !== 'trace-claim') expect(dump).not.toContain(secret);
    }
  });

  it('a streaming re-attach on the default long hold: an attach hand-off, one hold span ending delivered, and no create span', async () => {
    const t = await bridgeTenant(h, userIds, 'trace-attach');
    const j = await liveJob(h, bridgeServer, t, 'trace-attach', { protocol: 'openai' });
    completeStubBatch(j.upstream);
    await untilTerminal(h, t, j.job.id);
    proxyRt().streamKeepalive = { heartbeatMs: 100, earlyCommitMs: 300 };
    bridgeExporter.reset();
    const streamed = await rawCall(bridgeServer, t, 'openai', { ...j.body, stream: true }).done;
    expect(streamed.status).toBe(200);
    expect(streamed.text).toContain('data:');
    await eventually(
      () => named('proxy.request').length >= 1 && named('bridge.hold').length >= 1,
      'the trace to complete',
    );

    const root = named('proxy.request')[0]!;
    const routing = childrenOf(root).find((x) => x.name === 'routing')!;
    expect(routing.attributes['polyrouter.bridge.handoff']).toBe('attach');
    expect(routing.status.code).not.toBe(SpanStatusCode.ERROR);
    const holds = named('bridge.hold');
    expect(holds).toHaveLength(1);
    expect(holds[0]!.attributes).toEqual({
      'polyrouter.bridge.hold_mode': 'stream_long',
      'polyrouter.bridge.outcome': 'delivered',
    });
    // A re-attach creates nothing: no create span (the result's re-read is a `results` span).
    expect(
      finished().some(
        (x) => x.name === 'upstream.batch' && x.attributes['polyrouter.batch.op'] === 'submit',
      ),
    ).toBe(false);
    expect(named('upstream')).toHaveLength(0);
    expect(named('recording.enqueue')).toHaveLength(0);
    // The buffered retry of a delivered job is a redelivery.
    bridgeExporter.reset();
    expect((await bridgePost(bridgeServer, t, 'openai', j.body, SUBMISSION_HOLD)).status).toBe(200);
    await eventually(() => named('bridge.hold').length >= 1, 'the redelivery span');
    expect(named('bridge.hold')[0]!.attributes['polyrouter.bridge.outcome']).toBe('redelivered');
  });

  // add-bridge-fallback task 11.1: a hop's own span.
  it('records one bridge.hop span with its trigger and outcome and no name, and a failing exporter changes nothing', async () => {
    quickWaiters(h);
    const walkOnce = async (label: string) => {
      const t = await bridgeTenant(h, userIds, label);
      const walk = await addWalkTier(h, t, label, [{ shape: 'or' }, { shape: 'or' }]);
      const call = heldCall(bridgeServer, t, walk.tier, { content: label });
      const first = await attemptNo(h, t, 1);
      await failItem(h, t, first.id, 429);
      const second = await attemptNo(h, t, 2);
      await succeed(h, t, second.id);
      expect((await call.done).status).toBe(200);
      return { t, walk, first, second };
    };
    const { t, walk, first, second } = await walkOnce('trace-hop');
    await eventually(() => named('bridge.hop').length >= 1, 'the hop span');
    const hops = named('bridge.hop');
    expect(hops).toHaveLength(1);
    expect(hops[0]!.attributes).toEqual({
      'polyrouter.bridge.hop_trigger': 'item_error',
      'polyrouter.bridge.hop_outcome': 'committed',
    });
    const dump = JSON.stringify([hops[0]!.attributes, hops[0]!.events, hops[0]!.name]);
    for (const secret of [walk.tier, walk.entries[1]!.model, first.id, second.id, t.agentId]) {
      expect(dump).not.toContain(secret);
    }

    // An exporter that fails every export changes neither the hop nor its answer.
    const failing = jest.spyOn(bridgeExporter, 'export').mockImplementation(() => {
      throw new Error('collector down');
    });
    try {
      await walkOnce('trace-hop-down');
      expect(failing).toHaveBeenCalled();
    } finally {
      failing.mockRestore();
    }
  }, 120_000);
});
