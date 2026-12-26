// /metrics e2e (#21, real Postgres + a local stub upstream). Drives a success,
// a cross-provider fallback, a streamed request, and a breaker trip through the
// slim proxy, flushes the writer, and asserts the Prometheus scrape: request/
// token/cost counters with bounded provider/model/layer labels, per-provider
// error attribution, duration histograms, breaker state + opens, and the
// METRICS_ENABLED=false kill-switch (404).
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { isBatchJobTerminal, loadConfig, type BatchJobStatus } from '@polyrouter/shared';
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
import { ProxyMetrics } from '../../src/observability/proxy-metrics';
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
import {
  HEARTBEAT,
  createBatchHarness,
  doc,
  item,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from '../../src/batch/bridge-wake.bus';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import type { ProxyRuntime as ProxyRt } from '../../src/proxy/proxy.config';
import { completeStubBatch } from '../proxy/stub-upstream';
import { SUBMITTING_GRACE_MS } from '../../src/batch/batch.config';
import {
  CLEANUP,
  REFUSALS,
  cleanupCounts,
  refusalCounts,
  resetOpenAiStub,
  restoreUpstream,
  snapshotUpstream,
  submitV1,
  uploadOf,
  v1Job,
  deletesOf,
} from '../batch/upstream-support';
import { liveJob, untilTerminal } from '../bridge/delivery-support';
import { BudgetCache } from '../../src/budgets/budget-cache';
import {
  addWalkTier,
  attemptNo,
  endUpstream,
  failItem,
  heldCall,
  quickWaiters,
  succeed,
} from '../bridge/walk-support';
import {
  SUBMISSION_HOLD,
  addTier,
  backdate,
  bridgeTenant,
  eventually,
  gate,
  holdReservations,
  jobOf,
  jobsOf,
  pastVisibilityGrace,
  post as bridgePost,
  rawCall,
  runtime as bridgeDefaults,
  settle,
  stubOf,
  sweepAll,
  wire,
  type RawCall,
} from '../bridge/support';
import '../../src/database/database.config';
import '../../src/auth/auth.config';
import '../../src/pricing/pricing.config';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';

const HMAC = 'a'.repeat(64);

async function buildApp(): Promise<{ app: INestApplication; server: App }> {
  const moduleRef = await Test.createTestingModule({
    imports: [SemanticModule, DatabaseModule, PricingModule, RecordingModule, ObservabilityModule],
    controllers: [ChatCompletionsController, ResponsesController],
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

describe('/metrics e2e', () => {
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
    delete process.env['METRICS_ENABLED']; // default on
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
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'mx', $1, true) RETURNING id`,
        [`metrics-${Date.now()}@obs.test`],
      )
    ).rows[0]!.id;
    principal = userPrincipal(userId);

    // Distinct provider names so per-provider attribution is assertable:
    // `solid` serves; `flaky` always 500s; `tripper` exists only to trip its breaker.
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
    const tripper = await port.providers.insert(principal, {
      name: 'tripper',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: stub.url,
    });
    // Model-own prices beat the local-free rule → a real snapshot cost.
    const gpt = (await port.models.createForProvider(principal, solid.id, {
      externalModelId: 'gpt-4o',
      inputPricePer1m: 2.5,
      outputPricePer1m: 10,
    }))!;
    const srvfail = (await port.models.createForProvider(principal, flaky.id, {
      externalModelId: 'oai-srvfail',
    }))!;
    const tripfail = (await port.models.createForProvider(principal, tripper.id, {
      externalModelId: 'oai-srvfail',
    }))!;

    await port.ensureDefaultTier(principal);
    const def = (await port.tiers.list(principal)).find((t) => t.key === 'default')!;
    await port.routingEntries.replaceForTier(principal, def.id, [gpt.id]);
    const fb = await port.tiers.insert(principal, { key: 'fallback' });
    await port.routingEntries.replaceForTier(principal, fb.id, [srvfail.id, gpt.id]);
    const down = await port.tiers.insert(principal, { key: 'down' });
    await port.routingEntries.replaceForTier(principal, down.id, [tripfail.id]);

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
  });

  function send(body: Record<string, unknown>, tier?: string): request.Test {
    const r = request(server).post('/v1/chat/completions').set('Authorization', `Bearer ${key}`);
    if (tier) r.set('x-polyrouter-tier', tier);
    return r.send(body);
  }
  const chat = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'hello metrics' }],
    ...over,
  });

  it('scrapes request/token/cost counters and histograms after traffic', async () => {
    expect((await send(chat())).status).toBe(200); // explicit → solid/gpt-4o
    const res = await send(chat({ model: 'auto' }), 'fallback'); // flaky fails → solid serves
    expect(res.status).toBe(200);
    const streamed = await send(chat({ stream: true }));
    expect(streamed.status).toBe(200);
    expect(streamed.text).toContain('[DONE]');
    await new Promise((r) => setTimeout(r, 40)); // stream settle microtask
    await writer.flush(); // cost is emitted post-insert

    const scrape = await request(server).get('/metrics');
    expect(scrape.status).toBe(200);
    expect(scrape.headers['content-type']).toContain('text/plain');
    const text = scrape.text;

    // requests_total with protocol/layer/status; histograms present.
    expect(text).toMatch(
      /polyrouter_requests_total\{protocol="openai",decision_layer="explicit",status="success"\} \d+/,
    );
    expect(text).toMatch(
      /polyrouter_requests_total\{protocol="openai",decision_layer="header",status="fallback"\} 1/,
    );
    expect(text).toContain('polyrouter_request_duration_seconds_bucket');
    expect(text).toContain('polyrouter_upstream_duration_seconds_bucket');

    // Per-provider attribution: the failed member and the serving member.
    expect(text).toMatch(
      /polyrouter_upstream_requests_total\{provider="flaky",model="oai-srvfail",outcome="error"\} 1/,
    );
    expect(text).toMatch(
      /polyrouter_upstream_requests_total\{provider="solid",model="gpt-4o",outcome="success"\} \d+/,
    );

    // Tokens + snapshot cost, labeled by the SERVING provider/model.
    expect(text).toMatch(
      /polyrouter_tokens_total\{provider="solid",model="gpt-4o",direction="input"\} \d+/,
    );
    expect(text).toMatch(
      /polyrouter_tokens_total\{provider="solid",model="gpt-4o",direction="output"\} \d+/,
    );
    expect(text).toMatch(/polyrouter_cost_microusd_total\{provider="solid",model="gpt-4o"\} \d+/);

    // No tenant/agent identifiers in any label.
    expect(text).not.toContain(userId);
  });

  // add-responses-endpoint (observability "A Responses request appears under its own
  // protocol label").
  it('labels a /v1/responses request protocol="openai_responses", adding no label', async () => {
    const res = await request(server)
      .post('/v1/responses')
      .set('Authorization', `Bearer ${key}`)
      .send({ model: 'gpt-4o', input: 'hi', stream: true });
    expect(res.status).toBe(200);
    expect(res.text).toContain('event: response.completed');
    await new Promise((r) => setTimeout(r, 40)); // stream settle microtask
    await writer.flush();

    const text = (await request(server).get('/metrics')).text;
    expect(text).toMatch(
      /polyrouter_requests_total\{protocol="openai_responses",decision_layer="explicit",status="success"\} 1/,
    );
    expect(text).toContain(
      'polyrouter_stream_commit_seconds_count{protocol="openai_responses",decision_layer="explicit"} 1',
    );
  });

  // record-commit-time (observability "A commit-time histogram shows how long streamed
  // requests waited for their model"): a committed stream observes once under its
  // request-level labels; a buffered request observes nothing.
  it('observes a committed stream in the commit-time histogram, and a buffered request not at all', async () => {
    const countOf = async (): Promise<number> => {
      const text = (await request(server).get('/metrics')).text;
      const m = text.match(
        /polyrouter_stream_commit_seconds_count\{protocol="openai",decision_layer="explicit"\} (\d+)/,
      );
      return m === null ? 0 : Number(m[1]);
    };
    const before = await countOf();
    expect((await send(chat())).status).toBe(200); // buffered: no upstream commit
    await writer.flush();
    expect(await countOf()).toBe(before);

    const streamed = await send(chat({ stream: true }));
    expect(streamed.status).toBe(200);
    expect(streamed.text).toContain('[DONE]');
    await new Promise((r) => setTimeout(r, 40)); // stream settle microtask
    expect(await countOf()).toBe(before + 1);

    // Only the two request-level labels: never a provider, model, tenant or request id.
    const text = (await request(server).get('/metrics')).text;
    const series = text.split('\n').filter((l) => l.startsWith('polyrouter_stream_commit_seconds'));
    expect(series.length).toBeGreaterThan(0);
    for (const line of series) {
      expect(line).not.toMatch(/provider=|model=/);
      expect(line).not.toContain(userId);
    }
  });

  it('exposes breaker opens + last-observed state after a trip', async () => {
    // DEFAULT threshold is 5 consecutive failures → open on the 5th; the 6th
    // admission observes the open state (short-circuit).
    for (let i = 0; i < 6; i += 1) {
      const res = await send(chat({ model: 'auto' }), 'down');
      expect(res.status).toBeGreaterThanOrEqual(500);
    }
    const text = (await request(server).get('/metrics')).text;
    expect(text).toMatch(/polyrouter_breaker_opens_total\{provider="tripper"\} 1/);
    expect(text).toMatch(/polyrouter_breaker_state\{provider="tripper"\} 2/);
  });

  it('exposes the sticky routing series with its one label (add-sticky-auto-routing)', async () => {
    const series = async (): Promise<string[]> =>
      (await request(server).get('/metrics')).text
        .split('\n')
        .filter((l) => l.startsWith('polyrouter_sticky_routing_total{'));
    // No hold is effective here, so nothing has been raised.
    expect(await series()).toEqual([]);
    app.get(ProxyMetrics).recordStickyRouting('hit');
    expect(await series()).toEqual(['polyrouter_sticky_routing_total{outcome="hit"} 1']);
  });

  it('hides the endpoint entirely when METRICS_ENABLED=false', async () => {
    process.env['METRICS_ENABLED'] = 'false';
    try {
      const moduleRef = await Test.createTestingModule({
        imports: [ObservabilityModule],
      }).compile();
      const off = moduleRef.createNestApplication<NestExpressApplication>();
      configureApp(off as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
      await off.init();
      expect((await request(off.getHttpServer()).get('/metrics')).status).toBe(404);
      await off.close();
    } finally {
      delete process.env['METRICS_ENABLED'];
    }
  });
});

// add-batch-bridge task 13.1 (`observability` delta): the bridge series, scraped from the same
// registry `/metrics` serves, over the real batch surface with the bridge and the real poller.
describe('bridge series e2e (add-batch-bridge task 13.1)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  const saved = {
    nonstreamHoldMs: 0,
    wakePollMs: 0,
    keepalive: { heartbeatMs: 0, earlyCommitMs: 0 },
  };

  const bridgeRt = (): { -readonly [K in keyof BridgeRuntime]: BridgeRuntime[K] } =>
    h.app.get<BridgeRuntime>(BRIDGE_RUNTIME);
  const proxyRt = (): { -readonly [K in keyof ProxyRt]: ProxyRt[K] } =>
    h.app.get<ProxyRt>(PROXY_RUNTIME);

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
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    h.stub.heldCreates.release();
    bridgeRt().nonstreamHoldMs = saved.nonstreamHoldMs;
    bridgeRt().wakePollMs = saved.wakePollMs;
    proxyRt().streamKeepalive = saved.keepalive;
    jest.restoreAllMocks();
  });

  const tenant = (label: string, budget: { amount: number } | null = null) =>
    bridgeTenant(h, userIds, label, { budget });

  const scrape = async (): Promise<string> => (await request(server).get('/metrics')).text;

  /** One series' value, or 0 when it has none yet. */
  const valueOf = (text: string, series: string): number => {
    const line = text.split('\n').find((l) => l.startsWith(`${series} `));
    return line === undefined ? 0 : Number(line.slice(series.length + 1));
  };
  const bridgeCount = (text: string, outcome: string): number =>
    valueOf(text, `polyrouter_bridge_requests_total{outcome="${outcome}"}`);
  const OUTCOMES = [
    'submitted',
    'attached',
    'delivered',
    'redelivered',
    'pending',
    'released',
    'aborted',
    'refused',
    'capacity',
  ] as const;
  const countsOf = (text: string): Record<string, number> =>
    Object.fromEntries(OUTCOMES.map((o) => [o, bridgeCount(text, o)]));
  const deltas = (before: string, after: string): Record<string, number> => {
    const b = countsOf(before);
    const a = countsOf(after);
    return Object.fromEntries(OUTCOMES.map((o) => [o, a[o]! - b[o]!]));
  };
  /** Every synchronous-request series line: they must never move for bridged traffic. */
  const syncLines = (text: string): string =>
    text
      .split('\n')
      .filter((l) =>
        /^polyrouter_(requests_total|request_duration_seconds|upstream_requests_total|upstream_duration_seconds)/.test(
          l,
        ),
      )
      .join('\n');

  const call = (
    t: Awaited<ReturnType<typeof tenant>>,
    body: object,
    headers: Record<string, string>,
  ) => {
    const c = rawCall(server, t, 'openai', body, headers);
    open.push(c);
    return c;
  };

  it('counts claim, pending, attach and delivery once each, one finite turnaround, and leaves the synchronous series alone', async () => {
    const t = await tenant('metrics-flow');
    const before = await scrape();
    const itemsBefore = valueOf(
      before,
      'polyrouter_batch_items_total{provider="openrouter-metrics-flow",status="success"}',
    );

    // The claim, and its hold ending in `batch_pending`.
    const j = await liveJob(h, server, t, 'metrics-flow', { protocol: 'openai' });
    const afterClaim = await scrape();
    expect(deltas(before, afterClaim)).toMatchObject({
      submitted: 1,
      pending: 1,
      attached: 0,
      delivered: 0,
    });

    // The retry re-attaches and waits; the job completes and it is delivered to that retry.
    const retry = call(t, j.body, { 'x-polyrouter-bridge-hold': '20' });
    await eventually(() => h.waiters!.held > 0, 'the retry to hold');
    completeStubBatch(j.upstream);
    await untilTerminal(h, t, j.job.id);
    expect((await retry.done).status).toBe(200);
    await eventually(
      async () =>
        (await h.port.batchJobs.findById(t.principal, j.job.id))?.bridgeDeliveredAt !== null,
      'the delivery',
    );

    const after = await scrape();
    expect(deltas(before, after)).toMatchObject({
      submitted: 1,
      pending: 1,
      attached: 1,
      delivered: 1,
      redelivered: 0,
      released: 0,
      aborted: 0,
      refused: 0,
      capacity: 0,
    });
    // One turnaround for the serving provider, in a finite bucket (the job took seconds).
    expect(
      valueOf(
        after,
        'polyrouter_bridge_turnaround_seconds_count{provider="openrouter-metrics-flow"}',
      ),
    ).toBe(1);
    expect(
      valueOf(
        after,
        'polyrouter_bridge_turnaround_seconds_bucket{le="60",provider="openrouter-metrics-flow"}',
      ),
    ).toBe(1);
    // The job's item counts as a batch item, and the synchronous series did not move.
    expect(
      valueOf(
        after,
        'polyrouter_batch_items_total{provider="openrouter-metrics-flow",status="success"}',
      ),
    ).toBe(itemsBefore + 1);
    expect(syncLines(after)).toBe(syncLines(before));
    // No bridge series names a job, agent, tier, model or digest.
    const bridgeText = after
      .split('\n')
      .filter((l) => l.startsWith('polyrouter_bridge_'))
      .join('\n');
    for (const secret of [j.job.id, t.agentId, t.userId, j.tier.tier, j.tier.model]) {
      expect(bridgeText).not.toContain(secret);
    }
  });

  it('a redelivery counts `redelivered`, and a later sweep of the same claim adds nothing', async () => {
    const t = await tenant('metrics-redeliver');
    const j = await liveJob(h, server, t, 'metrics-redeliver', { protocol: 'openai' });
    completeStubBatch(j.upstream);
    await untilTerminal(h, t, j.job.id);
    expect((await bridgePost(server, t, 'openai', j.body, SUBMISSION_HOLD)).status).toBe(200);
    await eventually(
      async () =>
        (await h.port.batchJobs.findById(t.principal, j.job.id))?.bridgeDeliveredAt !== null,
      'the first delivery',
    );
    const before = await scrape();
    expect((await bridgePost(server, t, 'openai', j.body, SUBMISSION_HOLD)).status).toBe(200);
    expect(deltas(before, await scrape())).toMatchObject({
      redelivered: 1,
      delivered: 0,
      attached: 1,
    });
  });

  it('paid work no client received is counted once, however often the closing sweep runs', async () => {
    const t = await tenant('metrics-undelivered');
    const j = await liveJob(h, server, t, 'metrics-undelivered', { protocol: 'openai' });
    completeStubBatch(j.upstream);
    const done = await untilTerminal(h, t, j.job.id);
    expect(done.status).toBe('completed');
    const series = 'polyrouter_bridge_undelivered_total{provider="openrouter-metrics-undelivered"}';
    const before = valueOf(await scrape(), series);
    // Never collected: its claim closes at terminal_at + BRIDGE_CLAIM_TTL_MS.
    await h.pool.query(
      `UPDATE batch_job SET terminal_at = terminal_at - interval '26 hours' WHERE id = $1`,
      [j.job.id],
    );
    const first = await h.sweeps!.closeExpiredClaims();
    expect(first.find((c) => c.id === j.job.id)?.undeliveredSuccess).toBe(true);
    expect(valueOf(await scrape(), series)).toBe(before + 1);
    // A second sweep over the same closed claim raises it no further.
    expect((await h.sweeps!.closeExpiredClaims()).map((c) => c.id)).not.toContain(j.job.id);
    expect(valueOf(await scrape(), series)).toBe(before + 1);
  });

  it('counts one open /v1/batches job and two open bridged jobs apart', async () => {
    const t = await tenant('metrics-open');
    // What the poller's own reads see now (a shared database may hold rows this suite did not make).
    const nonTerminal = await h.maintenance.batchJobs.listNonTerminal(1_000);
    const baseApi = nonTerminal.filter((r) => r.origin !== 'bridge').length;
    const baseBridge = (await h.maintenance.batchJobs.bridgeLaneRows(1_000)).length;

    const created = await request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${t.key}`)
      .set('content-type', 'application/json')
      .send(doc('gpt-4o', [item('open-1')]));
    expect(created.status).toBe(202);
    await liveJob(h, server, t, 'metrics-open-a', { protocol: 'openai' });
    await liveJob(h, server, t, 'metrics-open-b', { protocol: 'openai' });

    await sweepAll(h);
    const text = await scrape();
    expect(valueOf(text, 'polyrouter_batch_active')).toBe(baseApi + 1);
    expect(valueOf(text, 'polyrouter_bridge_open_jobs')).toBe(baseBridge + 2);
  });

  it('a buffered attempt whose claim is released counts `pending` once, and no further entry event', async () => {
    const t = await tenant('metrics-released-buffered');
    const j = await liveJob(h, server, t, 'metrics-released-buffered', { protocol: 'openai' });
    const before = await scrape();
    const attempt = call(t, j.body, { 'x-polyrouter-bridge-hold': '20' });
    await eventually(() => h.waiters!.held > 0, 'the attempt to hold');
    await h.pool.query('UPDATE batch_job SET bridge_closed_at = now() WHERE id = $1', [j.job.id]);
    h.app.get<BridgeWakeBus>(BRIDGE_WAKE_BUS).publish({ jobId: j.job.id, kind: 'finished' });
    expect((await attempt.done).status).toBe(429);
    // Its entry (`attached`) and its one exit (`pending`); never a second claim or attach.
    expect(deltas(before, await scrape())).toMatchObject({
      attached: 1,
      pending: 1,
      submitted: 0,
      refused: 0,
      capacity: 0,
    });
  });

  it('a long-held stream whose claim is released after its preamble counts `pending` once, and no further entry event', async () => {
    const t = await tenant('metrics-released-stream');
    const j = await liveJob(h, server, t, 'metrics-released-stream', { protocol: 'openai' });
    proxyRt().streamKeepalive = { heartbeatMs: 100, earlyCommitMs: 300 };
    const before = await scrape();
    const stream = call(t, { ...j.body, stream: true }, {});
    await eventually(() => stream.snapshot().status === 200, 'the preamble');
    await h.pool.query('UPDATE batch_job SET bridge_closed_at = now() WHERE id = $1', [j.job.id]);
    h.app.get<BridgeWakeBus>(BRIDGE_WAKE_BUS).publish({ jobId: j.job.id, kind: 'finished' });
    const res = await stream.done;
    expect(res.text).toContain('batch_pending');
    expect(deltas(before, await scrape())).toMatchObject({
      attached: 1,
      pending: 1,
      submitted: 0,
      refused: 0,
      capacity: 0,
    });
  });

  it('a late loser whose winner was refused counts `pending` once and no entry event; the winner counts `refused`', async () => {
    const t = await tenant('metrics-late-loser', { amount: 0.0001 });
    const tier = await addTier(h, t, { tier: 't-late', shape: 'or', model: 'late-loser-model' });
    const body = wire('openai', tier.tier);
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
          // A re-read after a lost insert: held until the winner's row is discarded.
          await reread.promise;
        }
        return realLookup(...args);
      });
    const reservations = holdReservations(h);
    const before = await scrape();
    const first = call(t, body, SUBMISSION_HOLD);
    const second = call(t, body, SUBMISSION_HOLD);
    await eventually(() => reservations.reached(), 'the winner’s reservation to be held');
    await eventually(() => lookup.mock.calls.length === 3, 'the loser to re-read');
    reservations.release();
    await eventually(async () => (await jobsOf(h, t)).length === 0, 'the row to be discarded');
    reread.release();
    const answers = await Promise.all([first.done, second.done]);
    expect(answers.map((r) => r.status).sort()).toEqual([402, 429]);
    expect(deltas(before, await scrape())).toMatchObject({
      refused: 1,
      pending: 1,
      attached: 0,
      submitted: 0,
      capacity: 0,
    });
  });

  it('a client that leaves a hold counts `aborted`', async () => {
    const t = await tenant('metrics-aborted');
    const j = await liveJob(h, server, t, 'metrics-aborted', { protocol: 'openai' });
    const before = await scrape();
    const attempt = call(t, j.body, { 'x-polyrouter-bridge-hold': '20' });
    await eventually(() => h.waiters!.hasLiveWaiter(j.job.id), 'the attempt to hold');
    attempt.abort();
    await eventually(
      async () => bridgeCount(await scrape(), 'aborted') === bridgeCount(before, 'aborted') + 1,
      'the abort to count',
    );
    expect(deltas(before, await scrape())).toMatchObject({ attached: 1, aborted: 1, pending: 0 });
  });
});

// add-bridge-fallback task 11.1 (`observability` delta): the walk's series over real walks. Each
// is labelled by a fixed vocabulary (the deadline counter by the provider's name), and none by an
// id, a tier, a model or a digest.
describe('walk series e2e (add-bridge-fallback task 11.1)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  /** Every id, tier key, model and digest the walks made: none may reach a series. */
  const secrets = new Set<string>();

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
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    jest.restoreAllMocks();
  });

  const scrape = async (): Promise<string> => (await request(server).get('/metrics')).text;
  /** Every `name{labels} value` line of the walk's series. */
  const seriesOf = (text: string): Map<string, number> =>
    new Map(
      text
        .split('\n')
        .filter((l) => /^polyrouter_bridge_(hops|turns|attempt_deadlines)_total\{/.test(l))
        .map((l) => {
          const at = l.lastIndexOf(' ');
          return [l.slice(0, at), Number(l.slice(at + 1))];
        }),
    );
  /** What changed between two scrapes, by series. */
  const changed = (before: string, after: string): Record<string, number> => {
    const was = seriesOf(before);
    return Object.fromEntries(
      [...seriesOf(after)]
        .map(([series, value]) => [series, value - (was.get(series) ?? 0)] as const)
        .filter(([, delta]) => delta !== 0),
    );
  };
  const hop = (trigger: string): string => `polyrouter_bridge_hops_total{trigger="${trigger}"}`;
  const turn = (outcome: string): string => `polyrouter_bridge_turns_total{outcome="${outcome}"}`;
  const deadlines = (provider: string): string =>
    `polyrouter_bridge_attempt_deadlines_total{provider="${provider}"}`;

  const walkOn = async (
    label: string,
    entries: ReadonlyArray<{ shape: 'or' | 'oai' | 'ant'; marker?: string }>,
    budget: { amount: number } | null = null,
  ) => {
    const t = await bridgeTenant(h, userIds, label, { budget });
    const walk = await addWalkTier(h, t, label, entries);
    for (const s of [t.userId, t.agentId, walk.tier, ...walk.entries.map((e) => e.model)]) {
      secrets.add(s);
    }
    return { t, walk };
  };
  const hold = (t: Awaited<ReturnType<typeof walkOn>>['t'], tier: string): RawCall => {
    const call = heldCall(server, t, tier);
    open.push(call);
    return call;
  };
  /** A client that asks once and leaves: nobody holds the request. */
  const askAndLeave = (t: Awaited<ReturnType<typeof walkOn>>['t'], tier: string) =>
    bridgePost(server, t, 'openai', wire('openai', tier, {}), SUBMISSION_HOLD);
  const dueNow = (jobId: string) =>
    h.pool.query(
      `UPDATE batch_job SET bridge_deadline_at = now() - interval '1 second' WHERE id = $1`,
      [jobId],
    );
  const seeJobs = async (t: Awaited<ReturnType<typeof walkOn>>['t']): Promise<void> => {
    const rows = await h.pool.query<{ id: string; key: string | null; up: string | null }>(
      `SELECT id, bridge_key AS key, upstream_batch_id AS up FROM batch_job WHERE owner_user_id = $1`,
      [t.userId],
    );
    for (const r of rows.rows) {
      secrets.add(r.id);
      if (r.key !== null) secrets.add(r.key);
    }
  };

  it('counts each hop once by what ended the attempt it left, and the delivered turn once', async () => {
    const expectOneHop = async (
      label: string,
      trigger: string,
      entries: ReadonlyArray<{ shape: 'or' | 'oai' | 'ant'; marker?: string }>,
      end: (
        t: Awaited<ReturnType<typeof walkOn>>['t'],
        first: () => Promise<string>,
      ) => Promise<void>,
    ): Promise<void> => {
      const { t, walk } = await walkOn(label, entries);
      const before = await scrape();
      const call = hold(t, walk.tier);
      await end(t, async () => (await attemptNo(h, t, 1)).id);
      const second = await attemptNo(h, t, 2);
      await succeed(h, t, second.id);
      expect((await call.done).status).toBe(200);
      await seeJobs(t);
      const delta = changed(before, await scrape());
      // A deadline cut also raises its own counter, asserted by its own case below.
      for (const series of Object.keys(delta)) {
        if (series.startsWith('polyrouter_bridge_attempt_deadlines_total')) delete delta[series];
      }
      expect(delta).toEqual({ [hop(trigger)]: 1, [turn('delivered')]: 1 });
    };
    const two = [{ shape: 'or' as const }, { shape: 'or' as const }];

    await expectOneHop(
      'm-rejected',
      'rejected',
      [{ shape: 'or', marker: '-create529' }, { shape: 'or' }],
      () => Promise.resolve(),
    );
    await expectOneHop('m-failed', 'failed', two, async (t, first) => {
      await endUpstream(h, t, await first(), 'failed');
    });
    await expectOneHop('m-expired', 'expired', two, async (t, first) => {
      await endUpstream(h, t, await first(), 'expired');
    });
    await expectOneHop('m-item', 'item_error', two, async (t, first) => {
      await failItem(h, t, await first(), 429);
    });
    await expectOneHop('m-deadline', 'deadline', two, async (t, first) => {
      const id = await first();
      await dueNow(id);
      await sweepAll(h);
      await endUpstream(h, t, id, 'cancelled');
    });
    await expectOneHop(
      'm-missing',
      'missing',
      [{ shape: 'ant' }, { shape: 'or' }],
      async (t, first) => {
        const id = await first();
        await h.pool.query('DELETE FROM provider WHERE id = $1', [t.providers!.ant]);
        await untilTerminal(h, t, id);
      },
    );
    await expectOneHop('m-lost', 'lost', two, async (t, first) => {
      const row = await jobOf(h, t, await first());
      // OpenRouter-shaped first entry: back-dated past the visibility grace before it is forgotten.
      await pastVisibilityGrace(h, row.id);
      h.stub.batches.get(row.upstreamBatchId!)!.gone = true;
      await untilTerminal(h, t, row.id);
    });
  }, 240_000);

  it('counts a deadline cancel once per attempt, under the provider name, however often it is re-sent', async () => {
    const { t, walk } = await walkOn('m-cancel-twice', [{ shape: 'oai' }, { shape: 'or' }]);
    const call = hold(t, walk.tier);
    const first = await attemptNo(h, t, 1);
    const before = await scrape();
    await dueNow(first.id);
    await sweepAll(h);
    expect(changed(before, await scrape())).toEqual({ [deadlines('openai-m-cancel-twice')]: 1 });
    // The upstream answers in progress again, which resets the row's status: the cancel is re-sent.
    h.stub.batches.get(first.upstreamBatchId!)!.status = 'in_progress';
    await h.pool.query(`UPDATE batch_job SET status = 'in_progress' WHERE id = $1`, [first.id]);
    await sweepAll(h);
    expect((await jobOf(h, t, first.id)).status).toBe('cancelling');
    expect(changed(before, await scrape())).toEqual({ [deadlines('openai-m-cancel-twice')]: 1 });
    await endUpstream(h, t, first.id, 'cancelled');
    const second = await attemptNo(h, t, 2);
    await succeed(h, t, second.id);
    expect((await call.done).status).toBe(200);
    await seeJobs(t);
  }, 120_000);

  it('counts every other ended turn once by how it ended, and a lost or refused hop as no hop', async () => {
    const two = [{ shape: 'or' as const }, { shape: 'or' as const }];

    // Exhausted, after one hop.
    const exhausted = await walkOn('m-exhausted', two);
    let before = await scrape();
    const walked = hold(exhausted.t, exhausted.walk.tier);
    await failItem(h, exhausted.t, (await attemptNo(h, exhausted.t, 1)).id, 429);
    await failItem(h, exhausted.t, (await attemptNo(h, exhausted.t, 2)).id, 429);
    expect((await walked.done).status).toBe(429);
    expect(changed(before, await scrape())).toEqual({
      [hop('item_error')]: 1,
      [turn('exhausted')]: 1,
    });
    await seeJobs(exhausted.t);

    // A request-class failure.
    const terminal = await walkOn('m-terminal', two);
    before = await scrape();
    await askAndLeave(terminal.t, terminal.walk.tier);
    await failItem(h, terminal.t, (await attemptNo(h, terminal.t, 1)).id, 400);
    expect(changed(before, await scrape())).toEqual({ [turn('terminal')]: 1 });
    await seeJobs(terminal.t);

    // The turn's own deadline: the final attempt is cut at it.
    const overdue = await walkOn('m-overdue', [{ shape: 'or' }]);
    before = await scrape();
    await askAndLeave(overdue.t, overdue.walk.tier);
    const last = await attemptNo(h, overdue.t, 1);
    await backdate(h, last.id, bridgeDefaults.turnTotalMs);
    await dueNow(last.id);
    await sweepAll(h);
    await endUpstream(h, overdue.t, last.id, 'cancelled');
    expect(changed(before, await scrape())).toEqual({
      [turn('deadline')]: 1,
      [deadlines('openrouter-m-overdue')]: 1,
    });
    await seeJobs(overdue.t);

    // A hop refused by the budget: no hop is counted.
    const poor = await walkOn('m-budget', two, { amount: 100 });
    before = await scrape();
    const refused = hold(poor.t, poor.walk.tier);
    const reserved = await attemptNo(h, poor.t, 1);
    await h.pool.query(`UPDATE budget SET amount = 0.000001 WHERE owner_user_id = $1`, [
      poor.t.userId,
    ]);
    h.app.get(BudgetCache).invalidate(poor.t.principal);
    await h.redis.set(HEARTBEAT, String(Date.now()));
    await failItem(h, poor.t, reserved.id, 429);
    expect((await refused.done).status).toBe(402);
    expect(changed(before, await scrape())).toEqual({ [turn('budget')]: 1 });
    await seeJobs(poor.t);

    // A failed gate, with two retries racing to end the turn: counted once.
    const gated = await walkOn('m-gated', two);
    before = await scrape();
    await askAndLeave(gated.t, gated.walk.tier);
    await failItem(h, gated.t, (await attemptNo(h, gated.t, 1)).id, 429);
    await h.port.tiers.update(gated.t.principal, gated.walk.tierId, { interactiveMode: 'refuse' });
    await Promise.all([
      askAndLeave(gated.t, gated.walk.tier),
      askAndLeave(gated.t, gated.walk.tier),
    ]);
    expect(changed(before, await scrape())).toEqual({ [turn('gated')]: 1 });
    await seeJobs(gated.t);

    // Abandoned: no client came back.
    const abandoned = await walkOn('m-abandoned', two);
    before = await scrape();
    await askAndLeave(abandoned.t, abandoned.walk.tier);
    const due = await attemptNo(h, abandoned.t, 1);
    await failItem(h, abandoned.t, due.id, 429);
    await backdate(h, due.id, bridgeDefaults.turnTotalMs);
    await sweepAll(h);
    await sweepAll(h);
    expect(changed(before, await scrape())).toEqual({ [turn('unattended')]: 1 });
    await seeJobs(abandoned.t);

    // The owner's cancel of the current attempt.
    const cancelled = await walkOn('m-cancelled', two);
    before = await scrape();
    await askAndLeave(cancelled.t, cancelled.walk.tier);
    const current = await attemptNo(h, cancelled.t, 1);
    await request(server)
      .post(`/v1/batches/${current.id}/cancel`)
      .set('Authorization', `Bearer ${cancelled.t.key}`)
      .expect(202);
    await endUpstream(h, cancelled.t, current.id, 'cancelled');
    expect(changed(before, await scrape())).toEqual({ [turn('cancelled')]: 1 });
    await seeJobs(cancelled.t);
  }, 240_000);

  it('measures the hop wait on batch-scale buckets, and names nothing in any series', async () => {
    const waitOf = (text: string, suffix: 'sum' | 'count'): number => {
      const line = text
        .split('\n')
        .find((l) => l.startsWith(`polyrouter_bridge_hop_wait_seconds_${suffix} `));
      return line === undefined ? 0 : Number(line.split(' ')[1]);
    };
    const before = await scrape();
    for (const [label, seconds] of [
      ['m-wait-short', 4],
      ['m-wait-long', 21_600],
    ] as const) {
      const { t, walk } = await walkOn(label, [{ shape: 'or' }, { shape: 'or' }]);
      await askAndLeave(t, walk.tier);
      const first = await attemptNo(h, t, 1);
      await failItem(h, t, first.id, 429);
      await h.pool.query(
        `UPDATE batch_job SET bridge_hop_due_at = now() - ($2::int * interval '1 second') WHERE id = $1`,
        [first.id, seconds],
      );
      // The client comes back: its waiter hops.
      const back = bridgePost(server, t, 'openai', wire('openai', walk.tier, {}), SUBMISSION_HOLD);
      await back;
      await attemptNo(h, t, 2);
      await seeJobs(t);
    }
    const text = await scrape();
    expect(waitOf(text, 'count') - waitOf(before, 'count')).toBe(2);
    const waited = waitOf(text, 'sum') - waitOf(before, 'sum');
    expect(waited).toBeGreaterThanOrEqual(21_604);
    expect(waited).toBeLessThan(21_604 + 60);
    // Both landed in finite buckets.
    const bucket = (le: string): string =>
      text
        .split('\n')
        .find((l) => l.startsWith(`polyrouter_bridge_hop_wait_seconds_bucket{le="${le}"}`))!;
    expect(bucket('172800').split(' ')[1]).toBe(bucket('+Inf').split(' ')[1]);

    // No walk series names a job, turn, agent, tenant, tier, model or digest.
    const walkSeries = text
      .split('\n')
      .filter((l) => /^polyrouter_bridge_(hops|turns|attempt_deadlines|hop_wait)/.test(l));
    expect(walkSeries.length).toBeGreaterThan(10);
    for (const line of walkSeries) {
      expect(line).toMatch(
        /^polyrouter_bridge_(hops_total\{trigger="[a-z_]+"\}|turns_total\{outcome="[a-z]+"\}|attempt_deadlines_total\{provider="[^"]+"\}|hop_wait_seconds_(bucket\{le="[^"]+"\}|sum|count)) /,
      );
    }
    const dump = walkSeries.join('\n');
    expect(secrets.size).toBeGreaterThan(30);
    for (const secret of secrets) {
      // A provider's display name is its label by design and carries the test's own label.
      if (secret.startsWith('t-m-') || secret.length >= 16) expect(dump).not.toContain(secret);
    }
  }, 120_000);
});

// add-batch-admission-limits task 3.7 (`observability` delta): the refusal evidence signal and the
// cleanup counter, over real refusals and real terminal jobs on the OpenAI-shaped stub provider.
// Both series are labelled by the provider's display name and a closed set, never an id, and
// neither feeds the synchronous request series.
describe('refusal and cleanup series e2e (add-batch-admission-limits task 3.7)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  /** Every provider display name the cases made: the only `provider` label values allowed. */
  const names = new Set<string>(['(removed)']);
  /** Every id, key and file id the cases made: none may reach a series. */
  const secrets = new Set<string>();
  let booted: ReturnType<typeof snapshotUpstream>;
  let seq = 0;

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true, withUpstream: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    booted = snapshotUpstream(h);
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    // Every upstream job an earlier case left is hidden and ended without the poller, so the
    // sweeps of this case advance, count and clean up only what this case made.
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0, terminal_at = now()
       WHERE owner_user_id = ANY($1)
         AND status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')`,
      [userIds],
    );
  });

  afterEach(async () => {
    resetOpenAiStub(h);
    restoreUpstream(h, booted);
    await h.pool.query(
      `UPDATE provider SET first_byte_timeout_ms = NULL WHERE owner_user_id = ANY($1)`,
      [userIds],
    );
    jest.restoreAllMocks();
  });

  type Seeded = Tenant & { readonly oai: string; readonly ant: string; readonly or: string };
  /** A tenant whose provider display names carry a label unique to this case. */
  const tenant = async (name: string): Promise<Seeded> => {
    seq += 1;
    const label = `ms${String(seq)}-${name}`;
    const t = await bridgeTenant(h, userIds, label);
    const seeded = {
      ...t,
      oai: `openai-${label}`,
      ant: `anthropic-${label}`,
      or: `openrouter-${label}`,
    };
    for (const n of [seeded.oai, seeded.ant, seeded.or]) names.add(n);
    for (const s of [t.userId, t.agentId, t.key, ...Object.values(t.providers!)]) secrets.add(s);
    for (const id of Object.values(t.models)) secrets.add(id);
    return seeded;
  };

  const scrape = async (): Promise<string> => (await request(server).get('/metrics')).text;
  const NONE = { submit: 0, status: 0, results: 0, cancel: 0, list: 0 };
  const refusals = async (t: Seeded): Promise<Record<string, number>> =>
    refusalCounts(await scrape(), t.oai);
  /** The synchronous series: they must never move for a batch seam call. */
  const syncLines = (text: string): string =>
    text
      .split('\n')
      .filter((l) =>
        /^polyrouter_(requests_total|request_duration_seconds|upstream_requests_total|upstream_duration_seconds)/.test(
          l,
        ),
      )
      .join('\n');
  /** The batch job and item counters, which only the poller's terminal transition moves. */
  const batchLines = (text: string): string =>
    text
      .split('\n')
      .filter((l) => /^polyrouter_(batches_total|batch_items_total)\{/.test(l))
      .join('\n');
  const auth = (t: Tenant): Record<string, string> => ({ Authorization: `Bearer ${t.key}` });
  const statusOf = async (t: Tenant, id: string): Promise<BatchJobStatus> =>
    (await jobOf(h, t, id)).status as BatchJobStatus;

  it('a create the provider refuses is counted once, fails its job as before, and moves no batch or synchronous series', async () => {
    const t = await tenant('create');
    const before = await scrape();

    const tier = await addTier(h, t, { tier: 't-ms-create', shape: 'oai', model: 'ms-create429' });
    const bridged = await bridgePost(
      server,
      t,
      'openai',
      wire('openai', tier.tier),
      SUBMISSION_HOLD,
    );
    expect(bridged.status).toBe(429);
    await addTier(h, t, { tier: 't-ms-v1', shape: 'oai', model: 'ms-v1-create429' });
    expect((await submitV1(server, t, 'ms-v1-create429')).status).toBe(429);

    const after = await scrape();
    expect(refusalCounts(after, t.oai)).toEqual({ ...NONE, submit: 2 });
    const jobs = await jobsOf(h, t);
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      expect(job).toMatchObject({ status: 'failed', errorKind: 'rate_limit' });
      // The adapter deleted each rejected create's file, and that delete is no series.
      expect(deletesOf(h, uploadOf(h, job.id)!.fileId)).toHaveLength(1);
    }
    expect(cleanupCounts(after, t.oai)).toEqual({
      deleted: 0,
      already_gone: 0,
      failed: 0,
      skipped: 0,
    });
    // The job never became terminal through the poller, and no request was a served one.
    expect(batchLines(after)).toBe(batchLines(before));
    expect(syncLines(after)).toBe(syncLines(before));
  });

  it('a create refused for any other reason raises nothing', async () => {
    const t = await tenant('other-create');
    for (const marker of ['create529', 'create400']) {
      const tier = await addTier(h, t, {
        tier: `t-ms-${marker}`,
        shape: 'oai',
        model: `ms-${marker}`,
      });
      const res = await bridgePost(server, t, 'openai', wire('openai', tier.tier), SUBMISSION_HOLD);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    expect(await refusals(t)).toEqual(NONE);
  });

  it('a refused poll is counted under op=status, the job stays non-terminal, and the next sweep polls it again', async () => {
    const t = await tenant('poll');
    const id = await v1Job(h, server, t, 'oai', 'ms-poll-model');
    const before = await scrape();

    h.stub.statusFault = 429;
    await h.poller!.sweep();
    const refused = await scrape();
    expect(refusalCounts(refused, t.oai)).toEqual({ ...NONE, status: 1 });
    expect(isBatchJobTerminal(await statusOf(t, id))).toBe(false);
    expect(batchLines(refused)).toBe(batchLines(before));
    expect(syncLines(refused)).toBe(syncLines(before));

    // The provider answers again: the same job is polled afresh and goes on to its end.
    h.stub.statusFault = null;
    completeStubBatch(await stubOf(h, t, id));
    expect(await untilTerminal(h, t, id)).toMatchObject({ status: 'completed' });
    expect(await refusals(t)).toEqual({ ...NONE, status: 1 });
  });

  it('a refused results, cancel or list is counted under its own op', async () => {
    const t = await tenant('ops');
    const before = await scrape();

    const done = await v1Job(h, server, t, 'oai', 'ms-ops-results');
    await settle(h, t, done);
    h.stub.resultsFault = 429;
    await request(server).get(`/v1/batches/${done}/results`).set(auth(t));
    h.stub.resultsFault = null;
    expect(await refusals(t)).toEqual({ ...NONE, results: 1 });

    const live = await v1Job(h, server, t, 'oai', 'ms-ops-cancel');
    h.stub.cancelFault = 429;
    await request(server).post(`/v1/batches/${live}/cancel`).set(auth(t));
    h.stub.cancelFault = null;
    expect(await refusals(t)).toEqual({ ...NONE, results: 1, cancel: 1 });

    // A lost submission is reconciled by listing the provider's batches.
    await addTier(h, t, { tier: 't-ms-lost', shape: 'oai', model: 'ms-ops-createlost' });
    expect((await submitV1(server, t, 'ms-ops-createlost')).status).toBe(503);
    const lost = (await jobsOf(h, t)).find((j) => j.upstreamBatchId === null)!;
    await backdate(h, lost.id, SUBMITTING_GRACE_MS + 60_000);
    await sweepAll(h);
    expect(await statusOf(t, lost.id)).toBe('submission_unknown');
    h.stub.listFault = 429;
    await sweepAll(h);
    h.stub.listFault = null;
    expect(await statusOf(t, lost.id)).toBe('submission_unknown');
    expect(await refusals(t)).toEqual({ ...NONE, results: 1, cancel: 1, list: 1 });

    // None of the three touched the synchronous series or fed a terminal-job counter.
    const after = await scrape();
    expect(syncLines(after)).toBe(syncLines(before));
  });

  it.each([
    { what: 'a 401', fault: 401 as const },
    { what: 'a 500', fault: 500 as const },
    { what: 'a malformed body', fault: 'malformed' as const },
    { what: 'a timeout', fault: 'hang' as const },
  ])(
    '$what from the provider raises nothing',
    async ({ fault }) => {
      const t = await tenant('quiet');
      const id = await v1Job(h, server, t, 'oai', 'ms-quiet-model');
      // The poller's call is bounded by the provider's own first-byte timeout (1 s at least).
      if (fault === 'hang') {
        await h.pool.query(`UPDATE provider SET first_byte_timeout_ms = 1000 WHERE id = $1`, [
          t.providers!.oai,
        ]);
      }
      h.stub.statusFault = fault;
      await h.poller!.sweep();
      expect(await refusals(t)).toEqual(NONE);
      expect(await jobOf(h, t, id)).toBeDefined();
    },
    30_000,
  );

  it('states in its help text that a refusal of any cause is counted', async () => {
    const text = await scrape();
    const help = text.split('\n').find((l) => l.startsWith(`# HELP ${REFUSALS} `)) ?? '';
    expect(help).toMatch(/ANY cause/);
    expect(help).toMatch(/request_log/);
  });

  it('a completed job, a 404 delete, a failing delete and a skipped job each raise their outcome once', async () => {
    const t = await tenant('cleanup');
    const before = await scrape();
    for (const mode of ['ok', 'gone', 'fail'] as const) {
      h.stub.fileDelete = mode;
      await settle(h, t, await v1Job(h, server, t, 'oai', `ms-clean-${mode}`));
    }
    h.stub.fileDelete = 'ok';
    await settle(h, t, await v1Job(h, server, t, 'ant', 'ms-clean-ant'));

    // Once per terminal job: later sweeps of those same terminal rows add nothing.
    for (let i = 0; i < 2; i += 1) await sweepAll(h);
    const text = await scrape();
    expect(cleanupCounts(text, t.oai)).toEqual({
      deleted: 1,
      already_gone: 1,
      failed: 1,
      skipped: 0,
    });
    expect(cleanupCounts(text, t.ant)).toEqual({
      deleted: 0,
      already_gone: 0,
      failed: 0,
      skipped: 1,
    });
    // The synchronous series did not move for any of it.
    expect(syncLines(text)).toBe(syncLines(before));
  }, 60_000);

  it('no refusal or cleanup series carries an owner, agent, job, provider, model or file id, a key or a digest', async () => {
    const owners = [await tenant('ids-a'), await tenant('ids-b')];
    for (const t of owners) {
      // A bridged job and a /v1/batches job to completion (a delete each), an Anthropic job (a
      // skip), a refused create and a refused poll.
      const bridged = await liveJob(h, server, t, `ms-ids-${t.userId.slice(0, 8)}`, {
        shape: 'oai',
      });
      await settle(h, t, bridged.job.id);
      await settle(h, t, await v1Job(h, server, t, 'oai', `ms-ids-v1-${t.userId.slice(0, 8)}`));
      await settle(h, t, await v1Job(h, server, t, 'ant', `ms-ids-ant-${t.userId.slice(0, 8)}`));
      await addTier(h, t, {
        tier: `t-ms-r-${t.userId.slice(0, 8)}`,
        shape: 'oai',
        model: 'ms-r-create429',
      });
      expect((await submitV1(server, t, 'ms-r-create429')).status).toBe(429);
      await v1Job(h, server, t, 'oai', `ms-ids-live-${t.userId.slice(0, 8)}`);
      h.stub.statusFault = 429;
      await h.poller!.sweep();
      h.stub.statusFault = null;
    }
    const rows = await h.pool.query<{ id: string; key: string | null; up: string | null }>(
      `SELECT id, bridge_key AS key, upstream_batch_id AS up FROM batch_job WHERE owner_user_id = ANY($1)`,
      [owners.map((o) => o.userId)],
    );
    for (const r of rows.rows) for (const v of [r.id, r.key, r.up]) if (v !== null) secrets.add(v);
    for (const u of h.stub.uploads) secrets.add(u.fileId);

    const text = await scrape();
    const lines = text
      .split('\n')
      .filter((l) => l.startsWith(`${REFUSALS}{`) || l.startsWith(`${CLEANUP}{`));
    // Both series, for both owners, were exercised.
    expect(lines.length).toBeGreaterThanOrEqual(8);
    for (const line of lines) {
      expect(line).toMatch(
        /^polyrouter_batch_(provider_refusals_total\{provider="[^"]+",op="(?:submit|status|results|cancel|list)"\}|upstream_cleanup_total\{provider="[^"]+",outcome="(?:deleted|already_gone|failed|skipped)"\}) \d+$/,
      );
      expect(names.has(/provider="([^"]+)"/.exec(line)![1]!)).toBe(true);
    }
    const dump = lines.join('\n');
    expect(secrets.size).toBeGreaterThan(40);
    for (const secret of secrets) expect(dump).not.toContain(secret);
  }, 120_000);
});
