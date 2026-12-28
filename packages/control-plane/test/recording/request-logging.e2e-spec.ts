// Request-logging e2e (real Postgres + a local stub upstream). Boots the proxy
// with the recording + pricing modules so a real request produces an immutable
// RequestLog, and drives the recorder directly for the catalog-price immutability
// DoD (a loopback stub is a `local`/free provider, so a catalog-priced case uses
// a known host in the recording context — no network, deriveModelKey is pure).
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  encryptSecret,
  serializePlainCredential,
  userPrincipal,
  type PersistencePort,
  type Principal,
  type ProviderRow,
} from '@polyrouter/shared/server';
import {
  CircuitBreaker,
  InMemoryBreakerStore,
  createProviderAdapter,
  type ProviderConfig,
} from '@polyrouter/data-plane';
import { startStubUpstream } from '../proxy/stub-upstream';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { configureApp } from '../../src/app.setup';
import { AgentApiKeyGuard } from '../../src/auth/agent-key.guard';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { ChatCompletionsController } from '../../src/proxy/chat-completions.controller';
import { MessagesController } from '../../src/proxy/messages.controller';
import { ResponsesController } from '../../src/proxy/responses.controller';
import { ProxyExceptionFilter } from '../../src/proxy/proxy-exception.filter';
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
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { runMigrations } from '../../src/database/migrations-runner';
import { RequestRecorder, type RecordingContext } from '../../src/recording/request-recorder';
import { InflightModule } from '../../src/inflight/inflight.module';
import { InflightRegistry } from '../../src/inflight/inflight-registry';
import { LogWriter } from '../../src/recording/log-writer';
import { PricingModule } from '../../src/pricing/pricing.module';
import { PricingService } from '../../src/pricing/pricing.service';
import { DatabaseModule } from '../../src/database/database.module';
import { SemanticModule } from '../../src/semantic/semantic.module';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/auth/auth.config';
import '../../src/pricing/pricing.config';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';
import { BUDGET_READER, type BudgetReader } from '../../src/database/budget.reader';
import {
  KIMI_CODE_PRESET,
  MINIMAX_M_PLAN_PRESET,
  OPENCODE_GO_PRESET,
  ZAI_CODING_PLAN_PRESET,
  keyPresetForRow,
} from '../../src/subscription-presets/key-presets';

const HMAC = 'a'.repeat(64);

// add-key-subscription-presets (task 8.2): the adapter factory every `subscription` provider is
// built through. A key-preset row is pinned to a real provider host, so the factory records the
// config the proxy built (proving the pinned endpoint was dispatched) and then serves it from
// the loopback stub: no request ever leaves the machine. Every other provider is built for real.
const subscriptionConfigs: ProviderConfig[] = [];
// stop-pricing-subscriptions (task 2.3): a `custom` provider is a public endpoint (the SSRF gate
// would refuse the loopback stub), so it is served the same way, and the configs it was built
// with are kept so a case can prove the dispatch reached the provider it meant to. An `api_key`
// provider is too (task 1.5: a kind edited while a request is in flight dispatches as it now is).
const customConfigs: ProviderConfig[] = [];
const apiKeyConfigs: ProviderConfig[] = [];
let stubUrl = '';
const stubAdapterFactory: typeof createProviderAdapter = (config, deps) => {
  if (config.kind === 'custom' || config.kind === 'api_key') {
    (config.kind === 'custom' ? customConfigs : apiKeyConfigs).push(config);
    return createProviderAdapter(
      { ...config, baseUrl: stubUrl, kind: 'local', mode: 'selfhosted', credential: '' },
      deps,
    );
  }
  if (config.kind !== 'subscription') return createProviderAdapter(config, deps);
  subscriptionConfigs.push(config);
  return createProviderAdapter(
    { ...config, baseUrl: stubUrl, kind: 'local', mode: 'selfhosted', credential: '' },
    deps,
  );
};
const PLAIN_KEY = 'sk-keypreset-e2e';

/** The five unit-price snapshots of a plan or provider-free zero (never NULL: the cache rates and the
 * 1-hour write rate are zero too, so no cache token can make a plan row's cost unknown). */
const ZERO_SNAPSHOTS = {
  inputPriceSnapshot: 0,
  outputPriceSnapshot: 0,
  cacheReadPriceSnapshot: 0,
  cacheWritePriceSnapshot: 0,
  cacheWrite1hPriceSnapshot: 0,
} as const;

/** What was true of the provider AT DISPATCH, the only thing a row's price source may follow
 * (design D3). A test states it beside the row it asserts on; the closing case of this file then
 * proves the whole ledger obeys the iff rule below. */
interface DispatchFact {
  readonly kind: 'api_key' | 'subscription' | 'custom' | 'local';
  /** A `custom` provider's billing mode at dispatch; absent reads `per_token`. */
  readonly billingMode?: string;
  /** The dispatched model carried a price of its own (a Free tick counts). */
  readonly ownPrice?: boolean;
}

/** The ledger rows tests have stated the dispatch-time facts of, by row id (`request_log` and
 * `request_attempt` ids never collide). */
const dispatchFacts = new Map<string, DispatchFact>();
const noteDispatch = (rowId: string, fact: DispatchFact): void =>
  void dispatchFacts.set(rowId, fact);

/** The source a row MUST record for a dispatch-time fact, when the rule names one (design D3, D13):
 * `included` iff a `subscription` provider, or a `custom` one billed `flat_rate` whose model has no
 * price of its own; `provider` iff a `custom` one billed `free` with none; `model` when a `custom`
 * model's own price decided. Everything else is "some other source" (`null` when unpriced, a catalog
 * label, `local`), which is `undefined` here: it must be neither plan label. */
function ruledSource(f: DispatchFact): 'included' | 'provider' | 'model' | undefined {
  if (f.kind === 'subscription') return 'included';
  if (f.kind !== 'custom') return undefined;
  if (f.ownPrice === true) return 'model';
  if (f.billingMode === 'flat_rate') return 'included';
  if (f.billingMode === 'free') return 'provider';
  return undefined;
}

/** record-route-legs D4: a leg's `endedMs` is a non-negative integer of ms from the
 * request's start, read before `duration_ms` from the same origin, so it never exceeds it. */
function expectEndedWithin(endedMs: number, durationMs: number): void {
  expect(Number.isInteger(endedMs)).toBe(true);
  expect(endedMs).toBeGreaterThanOrEqual(0);
  expect(endedMs).toBeLessThanOrEqual(durationMs);
}

describe('request-logging e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let port: PersistencePort;
  let recorder: RequestRecorder;
  let writer: LogWriter;
  let pricing: PricingService;
  let stub: import('../proxy/stub-upstream').StubUpstream;
  let userId: string;
  let principal: Principal;
  let key: string;
  let gpt4oModelId: string;
  let skipProviderId: string;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    process.env['API_KEY_HMAC_SECRET'] = HMAC;
    // zero-cost-unbilled-errors: the stub's 5s pre-headers delay (`slowheadlong`) must trip
    // the instance first-byte bound so a REAL timeout (an attempt the provider may
    // still be working on) is reachable. Every other model answers in milliseconds; the
    // bound is 1.5s, not tighter, so a loaded machine cannot time out an ordinary call.
    process.env['PROXY_FIRST_EVENT_TIMEOUT_MS'] = '1500';
    stub = await startStubUpstream();
    stubUrl = stub.url;

    const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }

    const moduleRef = await Test.createTestingModule({
      imports: [
        SemanticModule,
        DatabaseModule,
        PricingModule,
        RecordingModule,
        ObservabilityModule,
        // add-inflight-requests: the REAL registry, so the admit→settle wiring is
        // asserted end-to-end against the real recorder (not a stub).
        InflightModule,
      ],
      controllers: [ChatCompletionsController, MessagesController, ResponsesController],
      providers: [
        AgentApiKeyGuard,
        ProxyService,
        {
          // add-subscription-oauth: ProxyService's credential seam — these suites mint
          // no OAuth envelopes, so a call here is a wiring bug worth failing loudly.
          provide: SubscriptionOauthService,
          useValue: {
            // Only a plain pasted key resolves here: a key-preset row, or an "Other
            // subscription" row (stop-pricing-subscriptions task 1.5). Anything else is a
            // wiring bug worth failing loudly.
            resolveCredential: (_principal: Principal, row: ProviderRow) =>
              row.keyPreset !== null || row.kind === 'subscription'
                ? Promise.resolve({
                    credential: PLAIN_KEY,
                    authScheme: 'api_key' as const,
                    envelope: row.encryptedCredentials,
                  })
                : Promise.reject(new Error('oauth seam not stubbed')),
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
        }, // #13 off here
        { provide: CascadeRouter, useValue: { enabled: false, plan: () => null } }, // #14 off here
        {
          provide: NotificationProducers,
          useValue: { providerDown: () => undefined, onRequestFailed: () => Promise.resolve() },
        },
        {
          provide: BudgetService,
          useValue: { checkBlocked: () => Promise.resolve(null), notifyBlocked: () => undefined },
        }, // #16 budgets: allow-all (enforcement asserted in the budgets e2e) // #15b notifications not asserted here
        { provide: PROXY_RUNTIME, useFactory: loadProxyRuntime },
        { provide: PROXY_ADAPTER_FACTORY, useValue: stubAdapterFactory },
        { provide: PROXY_BREAKER, useValue: new CircuitBreaker(new InMemoryBreakerStore()) },
        { provide: ROUTING_CONFIG, useFactory: loadRoutingConfig },
        {
          provide: CALIBRATION_RAILS,
          useFactory: (): CalibrationRails => railsOf(loadCalibrationConfig()),
        },
        { provide: APP_FILTER, useClass: ProxyExceptionFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init(); // migrations + pricing seed-on-boot
    server = app.getHttpServer();
    port = app.get<PersistencePort>(PERSISTENCE_PORT);
    recorder = app.get(RequestRecorder);
    writer = app.get(LogWriter);
    pricing = app.get(PricingService);

    userId = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'log', $1, true) RETURNING id`,
        [`log-${Date.now()}@rl.test`],
      )
    ).rows[0]!.id;
    principal = userPrincipal(userId);
    const provider = await port.providers.insert(principal, {
      name: 'stub',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: stub.url,
    });
    const model = await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'gpt-4o',
    });
    gpt4oModelId = model!.id;
    const srvfail = await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'oai-srvfail',
    });
    // add-request-error-detail: a 400-mode and a mid-stream-error-mode model.
    await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'oai-badreq',
    });
    // fix-4xx-error-taxonomy fixtures: 402 (rescued and exhausted) and a 403.
    const nofunds = await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'oai-nofunds',
    });
    const noperm = await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'oai-noperm',
    });
    await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'oai-miderror',
    });
    // add-inflight-requests: commits then finishes after ~400ms — a deterministic
    // window in which the live entry must be observable.
    await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'oai-slowtail',
    });
    await port.ensureDefaultTier(principal);
    const tier = (await port.tiers.list(principal)).find((t) => t.key === 'default')!;
    await port.routingEntries.replaceForTier(principal, tier.id, [gpt4oModelId]);
    const fb = await port.tiers.insert(principal, { key: 'fallback' });
    await port.routingEntries.replaceForTier(principal, fb.id, [srvfail!.id, gpt4oModelId]);
    // an all-dry chain: nothing rescues it, so the terminal 402 detail is recorded
    const drytier = await port.tiers.insert(principal, { key: 'alldry' });
    await port.routingEntries.replaceForTier(principal, drytier.id, [nofunds!.id]);
    // a rescued 402: member 1 is dry, member 2 serves → status=fallback
    const rescued = await port.tiers.insert(principal, { key: 'rescued' });
    await port.routingEntries.replaceForTier(principal, rescued.id, [nofunds!.id, gpt4oModelId]);
    // fix-bad-request-dead-end: THE reported incident — the primary 400s with a
    // classification code and a prompt-echoing message, and a later member serves.
    const badreqModel = await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'oai-badreq-rescued',
    });
    const badreqModel2 = await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'oai-badreq-allfail',
    });
    const allBad = await port.tiers.insert(principal, { key: 'rescued-badreq-allfail' });
    await port.routingEntries.replaceForTier(principal, allBad.id, [
      badreqModel!.id,
      badreqModel2!.id,
    ]);
    const rescuedBad = await port.tiers.insert(principal, { key: 'rescued-badreq' });
    await port.routingEntries.replaceForTier(principal, rescuedBad.id, [
      badreqModel!.id,
      gpt4oModelId,
    ]);
    const permtier = await port.tiers.insert(principal, { key: 'nopermtier' });
    await port.routingEntries.replaceForTier(principal, permtier.id, [noperm!.id]);
    // add-fallback-attempt-detail: a SECOND provider whose breaker the mixed-chain
    // test opens — its member must be SKIPPED (never dispatched), not failed.
    const skipProv = await port.providers.insert(principal, {
      name: 'skip-stub',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: stub.url,
    });
    skipProviderId = skipProv.id;
    const skipModel = await port.models.createForProvider(principal, skipProv.id, {
      externalModelId: 'oai-skip',
    });
    const mixed = await port.tiers.insert(principal, { key: 'mixed-fail' });
    await port.routingEntries.replaceForTier(principal, mixed.id, [srvfail!.id, skipModel!.id]);
    const minted = mintAgentKey(HMAC);
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES (gen_random_uuid(), $1, 'a', $2, $3, 'curl')`,
      [userId, minted.hash, minted.prefix],
    );
    key = minted.key;
  }, 60_000);

  afterAll(async () => {
    delete process.env['PROXY_FIRST_EVENT_TIMEOUT_MS']; // never leak into later suites
    await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
    await app.close();
    await pool.end();
    await stub.close();
  });

  it('a routed request writes exactly one metadata RequestLog (no body)', async () => {
    const before = (await port.requestLogs.list(principal)).length;
    const prompt = 'private-request-logging-probe';
    const res = await request(server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key}`)
      .send({ model: 'gpt-4o', messages: [{ role: 'user', content: prompt }] });
    expect(res.status).toBe(200);
    await writer.flush();

    const logs = await port.requestLogs.list(principal);
    expect(logs.length).toBe(before + 1);
    const row = logs[0]!;
    expect(row).toMatchObject({
      status: 'success',
      decisionLayer: 'explicit',
      modelId: gpt4oModelId,
    });
    expect(row.inputTokens).toBeGreaterThan(0);
    expect(row.durationMs).toBeGreaterThanOrEqual(0);
    // record-route-legs: one served primary leg, and nothing else — a client-named model
    // is never deferred or clamped, and nothing stopped the walk. The whole-row guard
    // below runs over the route record too.
    expect(row.routeLegs).toEqual([
      { leg: 'primary', end: 'served', servedIndex: 0, endedMs: expect.any(Number) as number },
    ]);
    expectEndedWithin(row.routeLegs![0]!.endedMs, row.durationMs);
    // record-commit-time: a buffered request has no upstream commit.
    expect(row.committedMs).toBeNull();
    expect(JSON.stringify(row)).not.toContain(prompt);
    expect(row.attemptFailures).toBeNull(); // add-fallback-attempt-detail: success rows carry none
    expect(row.billed).toBe(true); // zero-cost-unbilled-errors: a served row is always billed
  });

  it('records status=fallback against the SERVED model with a failure trail (#12)', async () => {
    const res = await request(server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key}`)
      .send({ model: 'fallback', messages: [] }); // primary 500s → gpt-4o serves
    expect(res.status).toBe(200);
    await writer.flush();
    const row = (await port.requestLogs.list(principal)).find((r) => r.status === 'fallback');
    expect(row).toBeDefined();
    expect(row!.modelId).toBe(gpt4oModelId); // the served member, not the failed primary
    expect(row!.finishReason).toBe('stop');
    expect(row!.routingReason).toContain('fell back'); // sanitized trail
    expect(row!.billed).toBe(true); // zero-cost-unbilled-errors: a fallback row is always billed
    // add-request-error-detail decision 2: a SERVED request carries no error detail —
    // it has no TERMINAL error.
    expect(row!.errorKind).toBeNull();
    expect(row!.errorStatus).toBeNull();
    expect(row!.errorMessage).toBeNull();
    expect(row!.errorRequestId).toBeNull();
    expect(row!.errorMarkers).toBeNull();
    // fix-bad-request-dead-end: the per-attempt column follows the WALK, not the
    // terminal status — a served-with-bumps row DOES carry its trail, because its
    // earlier members genuinely failed and this is the only record of why it moved.
    expect(row!.attemptFailures).not.toBeNull();
    expect(row!.attemptFailures!.length).toBeGreaterThan(0);
  });

  describe('the request id and the client tag (add-request-id-echo-and-tag)', () => {
    const ID = 'x-polyrouter-request-id';
    const send = (path: string, body: object, headers: Record<string, string> = {}) =>
      request(server).post(path).set('Authorization', `Bearer ${key}`).set(headers).send(body);
    const chatBody = (model: string, stream = false): object => ({ model, stream, messages: [] });

    /** The one row with this id, once durable (a stream records when it settles). */
    async function rowById(id: string) {
      const deadline = Date.now() + 10_000;
      for (;;) {
        await writer.flush();
        const found = (await port.requestLogs.list(principal)).filter((r) => r.id === id);
        if (found.length > 0 || Date.now() > deadline) {
          expect(found).toHaveLength(1);
          return found[0]!;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    it.each([
      ['/v1/chat/completions', { model: 'gpt-4o', messages: [] }],
      ['/v1/messages', { model: 'gpt-4o', messages: [], max_tokens: 16 }],
      ['/v1/responses', { model: 'gpt-4o', input: 'hi' }],
      ['/tier/fallback/v1/chat/completions', { model: 'auto', messages: [] }],
      ['/tier/fallback/v1/responses', { model: 'auto', input: 'hi' }],
    ])(
      '%s: the echoed id is the row’s, buffered and streamed, with the tag',
      async (path, body) => {
        for (const stream of [false, true]) {
          const res = await send(path, { ...body, stream }, { 'x-polyrouter-tag': 'cron:a' });
          expect(res.status).toBe(200);
          const row = await rowById(res.headers[ID]!);
          expect(row.clientTag).toBe('cron:a');
          expect(row.status).toBe(path.startsWith('/tier/') ? 'fallback' : 'success');
        }
      },
    );

    it('records the tag on a terminal error, and echoes the id beside it', async () => {
      for (const stream of [false, true]) {
        const res = await send('/v1/chat/completions', chatBody('alldry', stream), {
          'x-polyrouter-tag': 'cron-a',
        });
        expect(res.status).toBe(502);
        const row = await rowById(res.headers[ID]!);
        expect(row).toMatchObject({ status: 'error', clientTag: 'cron-a' });
      }
    });

    it('records the tag on a client cancel', async () => {
      const model = 'oai-tag-neverend';
      const provider = (await port.providers.list(principal)).find((p) => p.name === 'stub')!;
      await port.models.createForProvider(principal, provider.id, { externalModelId: model });
      const gone = new AbortController();
      const frames = await app
        .get(ProxyService)
        .stream(
          principal,
          'openai',
          chatBody(model, true),
          { 'x-polyrouter-tag': 'cron-cancel' },
          gone.signal,
          null,
        );
      const it = frames[Symbol.asyncIterator]();
      expect((await it.next()).done).toBe(false);
      gone.abort();
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !(await it.next()).done) {
        /* drain to the terminal frame */
      }
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.clientTag === 'cron-cancel',
      );
      expect(row?.status).toBe('cancelled');
    });

    it.each([
      ['no header', {}],
      ['an out-of-grammar tag', { 'x-polyrouter-tag': 'has space' }],
      ['an over-long tag', { 'x-polyrouter-tag': 'x'.repeat(65) }],
      ['an empty tag', { 'x-polyrouter-tag': '' }],
    ])('serves a request with %s and records null', async (_name, headers) => {
      const res = await send('/v1/chat/completions', chatBody('gpt-4o'), headers);
      expect(res.status).toBe(200);
      expect((await rowById(res.headers[ID]!)).clientTag).toBeNull();
    });

    it('echoes an id for an admitted request that writes no row, and none before admission', async () => {
      const before = (await port.requestLogs.list(principal)).length;
      const unknown = await send('/v1/chat/completions', chatBody('no-such-model'));
      expect(unknown.status).toBe(404);
      expect(unknown.headers[ID]).toBeDefined();
      const many = await send('/v1/chat/completions', { ...chatBody('gpt-4o'), n: 2 });
      expect(many.status).toBe(400);
      expect(many.headers[ID]).toBeDefined();
      const unauthorised = await request(server)
        .post('/v1/chat/completions')
        .send(chatBody('gpt-4o'));
      expect(unauthorised.status).toBe(401);
      expect(unauthorised.headers[ID]).toBeUndefined();
      const unparseable = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .set('Content-Type', 'application/json')
        .send('{not json');
      expect(unparseable.status).toBe(400);
      expect(unparseable.headers[ID]).toBeUndefined();
      await writer.flush();
      expect(await port.requestLogs.list(principal)).toHaveLength(before);
    });
  });

  describe('per-attempt failure metadata (add-fallback-attempt-detail)', () => {
    it('an exhausted mixed chain records skip@ in the trail and ordered structural entries', async () => {
      // Open the SECOND provider's breaker (threshold 5) so its member is
      // skipped without ever being dispatched.
      const breaker = app.get<CircuitBreaker>(PROXY_BREAKER);
      for (let i = 0; i < 5; i += 1) {
        const { token } = await breaker.before(skipProviderId);
        await breaker.complete(token, 'trip');
      }
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'mixed-fail', messages: [] });
      expect(res.status).toBeGreaterThanOrEqual(500);
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.status === 'error' && r.routingReason.includes('skip@'),
      );
      expect(row).toBeDefined();
      // The trail distinguishes contact from silence (delta: skip@ grammar).
      expect(row!.routingReason).toContain('unavailable@oai-srvfail, skip@oai-skip');
      // Terminal = the skip (last member): kind only, no upstream HTTP status.
      expect(row!.errorKind).toBe('unavailable');
      expect(row!.errorStatus).toBeNull();
      const entries = row!.attemptFailures!;
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({
        index: 0,
        model: 'oai-srvfail',
        kind: 'unavailable',
        dispatched: true,
        status: 500,
      });
      expect(entries[1]).toMatchObject({
        index: 1,
        model: 'oai-skip',
        kind: 'unavailable',
        dispatched: false,
        terminal: true,
      });
      expect(entries[1]!.status).toBeUndefined();
      // Structure only — no free-text field anywhere (invariant 8).
      const allowed = new Set([
        'index',
        'providerId',
        'model',
        'kind',
        'status',
        'dispatched',
        'leg',
        'terminal',
      ]);
      for (const e of entries) {
        for (const k of Object.keys(e)) expect(allowed.has(k)).toBe(true);
        for (const v of Object.values(e)) expect(typeof v).not.toBe('object');
      }
    });
  });

  describe('matched routing header (add-routing-header-visibility)', () => {
    it('a built-in-header request records the header name + the matched tier key', async () => {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .set('x-polyrouter-tier', 'default')
        .send({ model: 'auto', messages: [] });
      expect(res.status).toBe(200);
      await writer.flush();
      const row = (await port.requestLogs.list(principal))[0]!;
      expect(row).toMatchObject({
        decisionLayer: 'header',
        routingHeaderName: 'x-polyrouter-tier',
        routingHeaderValue: 'default',
        tierAssigned: 'default',
      });
    });

    it('a custom-rule request records the header NAME only — the configured value lands in no column', async () => {
      // A credential-bearing header (cookie won't collide with the agent-key
      // auth headers) with a secret-shaped configured value.
      const secret = 'session=sk-live-EXTREMELY-SECRET-token';
      await port.routingRules.insert(principal, {
        matchType: 'header',
        headerName: 'cookie',
        headerValue: secret,
        target: 'tier:default',
        priority: 0,
      });
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .set('cookie', secret)
        .send({ model: 'auto', messages: [] });
      expect(res.status).toBe(200);
      await writer.flush();
      const row = (await port.requestLogs.list(principal))[0]!;
      expect(row).toMatchObject({
        decisionLayer: 'header',
        routingHeaderName: 'cookie',
        routingHeaderValue: null,
      });
      // Fail-closed (invariant 8 / never log secrets): the configured value is
      // in NO column of the recorded row.
      expect(JSON.stringify(row)).not.toContain('EXTREMELY-SECRET');
    });

    it('an explicit x-polyrouter-tier beats a higher-priority rule on another header (add-tier-header-precedence)', async () => {
      // High-priority rule on a different header targeting the fallback tier
      // (whose primary 500s) — if it won, the row would show tier 'fallback'.
      await port.routingRules.insert(principal, {
        matchType: 'header',
        headerName: 'x-env',
        headerValue: 'prod',
        target: 'tier:fallback',
        priority: 100,
      });
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .set('x-env', 'prod')
        .set('x-polyrouter-tier', 'default')
        .send({ model: 'auto', messages: [] });
      expect(res.status).toBe(200);
      await writer.flush();
      const row = (await port.requestLogs.list(principal))[0]!;
      expect(row).toMatchObject({
        status: 'success',
        decisionLayer: 'header',
        tierAssigned: 'default', // the tier header won, not the x-env rule
        routingHeaderName: 'x-polyrouter-tier',
        routingHeaderValue: 'default',
      });
    });

    it('a tier-header REMAP rule records the sent tier-ask value (record-tier-header-value)', async () => {
      // A dashboard Header rule on x-polyrouter-tier remapping a category ('shopping',
      // not a tier key) to a tier. The recorded value is the tier-ask, distinct from
      // the assigned tier — the useful bit the inspector now shows.
      await port.routingRules.insert(principal, {
        matchType: 'header',
        headerName: 'x-polyrouter-tier',
        headerValue: 'shopping',
        target: 'tier:default',
        priority: 0,
      });
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .set('x-polyrouter-tier', 'shopping')
        .send({ model: 'auto', messages: [] });
      expect(res.status).toBe(200);
      await writer.flush();
      const row = (await port.requestLogs.list(principal))[0]!;
      expect(row).toMatchObject({
        decisionLayer: 'header',
        routingReason: 'header rule x-polyrouter-tier',
        tierAssigned: 'default',
        routingHeaderName: 'x-polyrouter-tier',
        routingHeaderValue: 'shopping', // the remap's owned value is now recorded
      });
    });

    it('non-header decisions (explicit AND auto/default) record null for both columns', async () => {
      const explicit = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'gpt-4o', messages: [] });
      expect(explicit.status).toBe(200);
      // auto with NO matching header falls through to the default tier.
      const auto = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'auto', messages: [] });
      expect(auto.status).toBe(200);
      await writer.flush();
      // Same-batch rows share one now() timestamp — select by layer, not index.
      const rows = await port.requestLogs.list(principal);
      expect(rows.find((r) => r.decisionLayer === 'explicit')).toMatchObject({
        routingHeaderName: null,
        routingHeaderValue: null,
      });
      expect(rows.find((r) => r.decisionLayer === 'default')).toMatchObject({
        routingHeaderName: null,
        routingHeaderValue: null,
      });
    });
  });

  describe('a tier path pin (add-tier-path-prefix)', () => {
    const pinned = (pin: string, over: Record<string, unknown> = {}) =>
      request(server)
        .post(`/tier/${pin}/v1/chat/completions`)
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'auto', messages: [], ...over });
    /** The one row the request just wrote. */
    async function rowOfOne(send: () => Promise<unknown>) {
      await writer.flush();
      const before = new Set((await port.requestLogs.list(principal)).map((r) => r.id));
      await send();
      await writer.flush();
      const added = (await port.requestLogs.list(principal)).filter((r) => !before.has(r.id));
      expect(added).toHaveLength(1);
      return added[0]!;
    }
    const nothingSmart = {
      routingHeaderName: null,
      routingHeaderValue: null,
      structuralScore: null,
      structuralBand: null,
      semanticBand: null,
      workloadClass: null,
    };

    it('a direct pin records the path layer and no header fields', async () => {
      const row = await rowOfOne(() => pinned('fallback'));
      expect(row).toMatchObject({
        decisionLayer: 'path',
        tierAssigned: 'fallback',
        ...nothingSmart,
      });
      expect(row.routingReason.startsWith('tier path: fallback')).toBe(true);
    });

    it('a remap pin records the matched owned value and the served tier', async () => {
      await port.routingRules.insert(principal, {
        matchType: 'header',
        headerName: 'x-polyrouter-tier',
        headerValue: 'pinremap',
        target: 'tier:default',
        priority: 0,
      });
      const row = await rowOfOne(() => pinned('pinremap'));
      expect(row).toMatchObject({
        decisionLayer: 'path',
        tierAssigned: 'default',
        routingReason: 'tier path rule: pinremap',
        ...nothingSmart,
      });
    });

    it('a header ask still records the header layer', async () => {
      const row = await rowOfOne(() =>
        request(server)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${key}`)
          .set('x-polyrouter-tier', 'fallback')
          .send({ model: 'auto', messages: [] }),
      );
      expect(row).toMatchObject({
        decisionLayer: 'header',
        routingHeaderName: 'x-polyrouter-tier',
        routingHeaderValue: 'fallback',
      });
    });

    it('a refused pin writes no row and stores the segment nowhere', async () => {
      await writer.flush();
      const before = (await port.requestLogs.list(principal)).length;
      expect((await pinned('unmatchedsegment')).status).toBe(404);
      await writer.flush();
      const rows = await port.requestLogs.list(principal);
      expect(rows).toHaveLength(before);
      expect(JSON.stringify(rows)).not.toContain('unmatchedsegment');
    });

    it('its in-flight entry carries the path layer', async () => {
      const slow = (await port.models.listForPrincipal(principal)).find(
        (m) => m.externalModelId === 'oai-slowtail',
      )!;
      const tier = await port.tiers.insert(principal, { key: 'slowpin' });
      await port.routingEntries.replaceForTier(principal, tier.id, [slow.id]);
      const reg = app.get(InflightRegistry);
      const pending = pinned('slowpin', { stream: true }).then((r) => r);
      const deadline = Date.now() + 4_000;
      let live = (await reg.list(principal)).items[0];
      while (live === undefined && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
        live = (await reg.list(principal)).items[0];
      }
      expect(live).toMatchObject({ decisionLayer: 'path', modelLabel: 'oai-slowtail' });
      expect((await pending).status).toBe(200);
    });
  });

  // add-agent-default-tier: the row shape of a pinned request, and of a degraded one.
  describe('the agent default tier', () => {
    const pin = async (defaultTierKey: string | null): Promise<void> => {
      const [agent] = await port.agents.list(principal);
      await port.agents.update(principal, agent!.id, { defaultTierKey });
    };
    afterAll(() => pin(null));

    async function rowOfAuto() {
      await writer.flush();
      const before = new Set((await port.requestLogs.list(principal)).map((r) => r.id));
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'auto', messages: [] });
      expect(res.status).toBe(200);
      await writer.flush();
      const added = (await port.requestLogs.list(principal)).filter((r) => !before.has(r.id));
      expect(added).toHaveLength(1);
      return added[0]!;
    }

    it('a pinned request records the agent layer and no header or smart-layer column', async () => {
      await pin('fallback');
      const row = await rowOfAuto();
      expect(row).toMatchObject({
        decisionLayer: 'agent',
        tierAssigned: 'fallback',
        routingHeaderName: null,
        routingHeaderValue: null,
        structuralScore: null,
        structuralBand: null,
        semanticBand: null,
        workloadClass: null,
      });
      expect(row.routingReason.startsWith('agent default tier fallback')).toBe(true);
    });

    it('a degraded pin records the layer that served and names the pin in the reason', async () => {
      await pin('vanished');
      const row = await rowOfAuto();
      expect(row.tierAssigned).toBe('default');
      expect(row.routingReason).toContain('(agent default tier "vanished" unavailable)');
      expect(JSON.stringify({ ...row, routingReason: '' })).not.toContain('vanished');
    });
  });

  describe('terminal error detail (add-request-error-detail)', () => {
    it('a whole-chain failure records kind/status and the provider-verbatim operational message', async () => {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'oai-srvfail', messages: [] }); // single-member chain → 500
      expect(res.status).toBeGreaterThanOrEqual(500);
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.status === 'error' && r.errorStatus === 500,
      );
      expect(row).toBeDefined();
      expect(row!.errorKind).toBe('unavailable');
      expect(row!.errorMessage).toBe('stub failure'); // the provider's own words
    });

    it('a validation (bad_request) failure withholds the message by fixed marker', async () => {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'oai-badreq', messages: [] });
      expect(res.status).toBe(400);
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.status === 'error' && r.errorKind === 'bad_request',
      );
      expect(row).toBeDefined();
      expect(row!.errorStatus).toBe(400);
      expect(row!.errorMessage).toBe('[validation message withheld]'); // never the echo-prone text
    });

    // fix-4xx-error-taxonomy. The reported incident's row: explicable from KIND +
    // STATUS alone, with no provider text — invariant 8 is the acceptance criterion
    // here, not diagnosability. (The kind is what the operator reads; the body would
    // add only provider phrasing, at a privacy cost 402 cannot justify.)
    it('an out-of-credit 402 records diagnosable metadata and withholds the body', async () => {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'alldry', messages: [] });
      expect(res.status).toBe(502); // never a bare 400 for a well-formed request
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.status === 'error' && r.errorKind === 'insufficient_funds',
      );
      expect(row).toBeDefined();
      expect(row!.errorStatus).toBe(402);
      expect(row!.errorMessage).toBe('[insufficient-funds message withheld]');
      expect(row!.errorMessage).not.toMatch(/Insufficient credits/i); // the provider's own words
    });

    it('a permission 403 withholds under its own marker, not the validation one', async () => {
      await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'nopermtier', messages: [] });
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.status === 'error' && r.errorKind === 'permission',
      );
      expect(row).toBeDefined();
      expect(row!.errorStatus).toBe(403);
      expect(row!.errorMessage).toBe('[permission message withheld]');
    });

    // fix-bad-request-dead-end: a successful fallback now carries the structural trail
    // AS WELL AS the routing_reason summary — the five terminal columns stay null.
    it('a rescued 402 records status=fallback with its trail in routing_reason', async () => {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'rescued', messages: [] });
      expect(res.status).toBe(200);
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.status === 'fallback' && r.routingReason?.includes('insufficient_funds@'),
      );
      expect(row).toBeDefined();
      expect(row!.errorKind).toBeNull(); // no TERMINAL error on a recovered request
      expect(row!.errorMarkers).toBeNull();
      // …but the trail survives, naming the member that refused and its kind
      expect(row!.attemptFailures).not.toBeNull();
      expect(row!.attemptFailures!.map((e) => e.kind)).toContain('insufficient_funds');
    });

    // The other half of the disclosed cost: row COUNT is unchanged. A failed
    // pre-commit member writes no billable ledger row of its own, so widening the walk
    // does not multiply a refused request's recorded cost — an earlier draft of this
    // change claimed it did, and that claim was false. Pinned here so it stays false.
    it('an all-400 chain still records exactly ONE request-log row', async () => {
      const before = (await port.requestLogs.list(principal)).length;
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'rescued-badreq-allfail', messages: [] });
      expect(res.status).toBe(400);
      await writer.flush();
      const rows = await port.requestLogs.list(principal);
      expect(rows.length).toBe(before + 1); // ONE row, however many members were walked
      const row = rows[0]!;
      expect(row.status).toBe('error');
      // …and its trail names every member that was dispatched
      expect(row.attemptFailures!.length).toBeGreaterThanOrEqual(2);
    });

    // fix-bad-request-dead-end, END TO END: the incident this change exists for. The
    // chain is walked instead of abandoned, the request succeeds, and the row explains
    // WHY it moved — with the provider's classification retained and its prompt-echoing
    // message still withheld. Both halves of the defect, on one row.
    it('a rescued bad_request records the trail, the marker, and NO terminal detail', async () => {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'rescued-badreq', messages: [] });
      expect(res.status).toBe(200); // the chain was WALKED, not abandoned
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.status === 'fallback' && r.routingReason?.includes('bad_request@'),
      );
      expect(row).toBeDefined();
      // the five terminal columns stay null — a recovered request has no terminal error
      expect(row!.errorKind).toBeNull();
      expect(row!.errorMarkers).toBeNull();
      // …and the trail carries the refusing member, its kind, its status and its marker
      const entry = row!.attemptFailures!.find((e) => e.kind === 'bad_request');
      expect(entry).toBeDefined();
      expect(entry!.status).toBe(400);
      expect(entry!.markers).toEqual(['context_length_exceeded']);
      // invariant 8: the prompt fragment the provider echoed reaches NOTHING
      expect(JSON.stringify(row)).not.toContain('my secret plan');
    });

    // invariant 8 under the marker path specifically: a provider that puts prose in a
    // classification field gets it dropped, and the message policy is unchanged.
    it('prose in a classification field is never persisted as a marker', async () => {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'oai-badreq', messages: [] });
      expect(res.status).toBe(400);
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.status === 'error' && r.errorKind === 'bad_request',
      );
      expect(row).toBeDefined();
      expect(row!.errorMessage).toBe('[validation message withheld]');
      expect(row!.errorMarkers).toEqual(['context_length_exceeded']);
      expect(JSON.stringify(row!.errorMarkers)).not.toContain(' '); // identifiers only
      expect(JSON.stringify(row)).not.toContain('my secret plan');
    });

    it('a post-commit stream failure records the wire error event’s own message', async () => {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'oai-miderror', stream: true, messages: [] });
      expect(res.status).toBe(200);
      expect(res.text).toContain('"upstream_error"'); // committed, then the terminal frame
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.status === 'error' && r.errorMessage === 'SECRET mid',
      );
      expect(row).toBeDefined();
      expect(row!.errorKind).toBe('unavailable');
      // The client saw the FIXED terminal message, never the provider text.
      expect(res.text).not.toContain('SECRET mid');
    });

    it('a success row carries all-null error detail', async () => {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'gpt-4o', messages: [{ role: 'user', content: 'ok' }] });
      expect(res.status).toBe(200);
      await writer.flush();
      const row = (await port.requestLogs.list(principal))
        .filter((r) => r.status === 'success')
        .at(0);
      expect(row).toBeDefined();
      expect(row!.errorKind).toBeNull();
      expect(row!.errorMessage).toBeNull();
    });
  });

  /** add-inflight-requests §3.1/3.2: the admit→settle WIRING through the real
   * proxy and the real recorder — presence appears once the route resolves and is
   * gone once the parent row records, sharing the row's id. */
  it('publishes live presence at admission and clears it at settle, sharing the row id', async () => {
    const reg = app.get(InflightRegistry);
    const waitFor = async (cond: () => Promise<boolean>, ms = 4_000): Promise<boolean> => {
      const deadline = Date.now() + ms;
      for (;;) {
        if (await cond()) return true;
        if (Date.now() > deadline) return false;
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    expect((await reg.list(principal)).items).toEqual([]); // clean slate
    // Fire WITHOUT awaiting: `oai-slowtail` commits then finishes ~400ms later.
    // `.then()` is what DISPATCHES a supertest request (they are lazy) — the
    // promise must be created here, not just the builder.
    const pending = request(server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key}`)
      .send({ model: 'oai-slowtail', stream: true, messages: [] })
      .then((r) => r);

    const appeared = await waitFor(async () => (await reg.list(principal)).items.length === 1);
    expect(appeared).toBe(true); // mark fired at admission
    const live = (await reg.list(principal)).items[0]!;
    expect(live).toMatchObject({
      status: 'running',
      modelLabel: 'oai-slowtail',
      protocol: 'openai',
      decisionLayer: 'explicit',
    });

    await pending; // stream completes → record() → onSettle
    expect(await waitFor(async () => (await reg.list(principal)).items.length === 0)).toBe(true);

    // The live entry's id IS the durable row's id (the shared-id handoff).
    await writer.flush();
    const row = await port.requestLogs.findById(principal, live.id);
    expect(row).not.toBeNull();
    expect(row!.status).toBe('success');
  });

  it('cost is immutable: a later catalog price change does not move a recorded cost', async () => {
    // Record via the pipeline with a KNOWN-host provider so the bundled catalog
    // price (openai:gpt-4o) resolves — deriveModelKey is pure (no network).
    const ctx: RecordingContext = {
      principal,
      requestId: randomUUID(),
      agentId: null,
      protocol: 'openai',
      providerId: 'p-known',
      providerName: 'openai-known',
      modelId: gpt4oModelId,
      tierAssigned: null,
      decisionLayer: 'explicit',
      routingReason: 'explicit model',
      provider: {
        baseUrl: 'https://api.openai.com/v1',
        kind: 'api_key',
        billingMode: 'per_token',
        protocol: 'openai_compatible',
      },
      model: {
        externalModelId: 'gpt-4o',
        inputPricePer1m: null,
        outputPricePer1m: null,
        isFree: false,
        listedInputPricePer1m: null,
        listedOutputPricePer1m: null,
        listedCacheReadPricePer1m: null,
        listedCacheWritePricePer1m: null,
        listedIsFree: null,
      },
      startedAt: Date.now(),
      requestChars: 0,
    };
    recorder.record(ctx, {
      status: 'success',
      providerUsage: { inputTokens: 1_000_000, outputTokens: 0 },
      outputChars: 0,
    });
    await writer.flush();

    const priced = (await port.requestLogs.list(principal)).find(
      (r) => r.decisionLayer === 'explicit' && r.tierAssigned === null && r.cost !== null,
    );
    expect(priced).toBeDefined();
    const recordedCost = priced!.cost;
    const recordedSnapshot = priced!.inputPriceSnapshot;
    expect(recordedCost).toBeGreaterThan(0); // 1M input tokens × the bundled gpt-4o rate

    // Change the catalog price for the model, then re-read the SAME row.
    await pricing.override(
      'openai:gpt-4o',
      { inputPricePer1m: 999, outputPricePer1m: 999 },
      new Date(),
    );
    const again = await port.requestLogs.findById(principal, priced!.id);
    expect(again!.cost).toBe(recordedCost); // unchanged
    expect(again!.inputPriceSnapshot).toBe(recordedSnapshot);
  });

  it('a listing is read-only and a changed listed window moves no recorded cost (add-tier-limits-to-models-listing)', async () => {
    const before = await port.requestLogs.list(principal);
    const prices = await pool.query('SELECT count(*) FROM model_price');
    await pool.query('UPDATE model SET listed_context_window = 1234 WHERE id = $1', [gpt4oModelId]);
    try {
      await app.get(ProxyService).listModels(principal);
      await writer.flush();
      expect(await port.requestLogs.list(principal)).toEqual(before);
      expect((await pool.query('SELECT count(*) FROM model_price')).rows).toEqual(prices.rows);
    } finally {
      await pool.query('UPDATE model SET listed_context_window = NULL WHERE id = $1', [
        gpt4oModelId,
      ]);
    }
    expect(before.some((r) => r.cost !== null)).toBe(true);
  });

  it('native-family fallback prices an aggregator request — flagged, immutable, race-correct (add-native-price-fallback)', async () => {
    // The catalog is GLOBAL (not owner-scoped): the exact-key override this test
    // appends later would survive into a rerun and hijack `first`'s resolution
    // (priceSource 'manual'). Reset both keys so the test is idempotent.
    await pool.query(`DELETE FROM model_price WHERE model_key IN ($1, $2)`, [
      'minimax:minimax-m3',
      'openrouter:minimax/minimax-m3',
    ]);
    // Seed ONLY the native-family key: the openrouter channel key is absent.
    await pricing.override(
      'minimax:minimax-m3',
      { inputPricePer1m: 0.3, outputPricePer1m: 1.2 },
      new Date(),
    );
    const mkCtx = (externalModelId: string): RecordingContext => ({
      principal,
      requestId: randomUUID(),
      agentId: null,
      protocol: 'openai',
      providerId: 'p-openrouter',
      providerName: 'openrouter',
      modelId: gpt4oModelId,
      tierAssigned: null,
      decisionLayer: 'native-family-e2e',
      routingReason: 'native-family e2e',
      provider: {
        baseUrl: 'https://openrouter.ai/api/v1',
        kind: 'api_key',
        billingMode: 'per_token',
        protocol: 'openai_compatible',
      },
      model: {
        externalModelId,
        inputPricePer1m: null,
        outputPricePer1m: null,
        isFree: false,
        listedInputPricePer1m: null,
        listedOutputPricePer1m: null,
        listedCacheReadPricePer1m: null,
        listedCacheWritePricePer1m: null,
        listedIsFree: null,
      },
      startedAt: Date.now(),
      requestChars: 0,
    });
    recorder.record(mkCtx('minimax/minimax-m3'), {
      status: 'success',
      providerUsage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      outputChars: 0,
    });
    await writer.flush();
    const rows = () => port.requestLogs.list(principal);
    const first = (await rows()).find(
      (r) => r.decisionLayer === 'native-family-e2e' && r.cost !== null,
    );
    expect(first).toBeDefined();
    expect(first!.priceSource).toBe('native_family'); // flagged, never impersonating
    expect(first!.inputPriceSnapshot).toBe(0.3);
    expect(first!.outputPriceSnapshot).toBe(1.2);
    expect(first!.cost).toBeCloseTo(1.5, 6); // 1M in + 1M out at the native rates

    // A LATER exact-key append: the recorded row is immutable...
    await pricing.override(
      'openrouter:minimax/minimax-m3',
      { inputPricePer1m: 9, outputPricePer1m: 9 },
      new Date(),
    );
    const again = await port.requestLogs.findById(principal, first!.id);
    expect(again!.cost).toBe(first!.cost);
    expect(again!.priceSource).toBe('native_family');
    // ...while a NEW request completing after the append records the EXACT row.
    recorder.record(mkCtx('minimax/minimax-m3'), {
      status: 'success',
      providerUsage: { inputTokens: 1_000_000, outputTokens: 0 },
      outputChars: 0,
    });
    await writer.flush();
    const second = (await rows()).find(
      (r) => r.decisionLayer === 'native-family-e2e' && r.id !== first!.id && r.cost !== null,
    );
    expect(second).toBeDefined();
    expect(second!.priceSource).toBe('manual'); // the exact override row's own source
    expect(second!.inputPriceSnapshot).toBe(9);

    // An unmapped vendor stays honestly unpriced (null cost, null provenance).
    recorder.record(mkCtx('somevendor/model-1'), {
      status: 'success',
      providerUsage: { inputTokens: 10, outputTokens: 10 },
      outputChars: 0,
    });
    await writer.flush();
    const unmapped = (await rows()).find(
      (r) => r.decisionLayer === 'native-family-e2e' && r.cost === null,
    );
    expect(unmapped).toBeDefined();
    expect(unmapped!.priceSource).toBeNull();
  });

  it('listed fallback prices an aggregator model the catalog does not cover — flagged, immutable (record-listed-price-fallback)', async () => {
    // The catalog is GLOBAL — clear the key so a rerun can't hijack the resolution.
    await pool.query(`DELETE FROM model_price WHERE model_key = $1`, [
      'openrouter:sakana/fugu-ultra',
    ]);
    // An unmapped vendor (`sakana` is not in the native allowlist) → exact AND
    // native-family both miss; but the model carries a captured listed price.
    const listedCtx: RecordingContext = {
      principal,
      requestId: randomUUID(),
      agentId: null,
      protocol: 'openai',
      providerId: 'p-openrouter',
      providerName: 'openrouter',
      modelId: gpt4oModelId,
      tierAssigned: null,
      decisionLayer: 'listed-fallback-e2e',
      routingReason: 'listed fallback e2e',
      provider: {
        baseUrl: 'https://openrouter.ai/api/v1',
        kind: 'api_key',
        billingMode: 'per_token',
        protocol: 'openai_compatible',
      },
      model: {
        externalModelId: 'sakana/fugu-ultra',
        inputPricePer1m: null,
        outputPricePer1m: null,
        isFree: false,
        listedInputPricePer1m: 4,
        listedOutputPricePer1m: 16,
        listedCacheReadPricePer1m: null,
        listedCacheWritePricePer1m: null,
        listedIsFree: false,
      },
      startedAt: Date.now(),
      requestChars: 0,
    };
    recorder.record(listedCtx, {
      status: 'success',
      providerUsage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      outputChars: 0,
    });
    await writer.flush();
    const row = (await port.requestLogs.list(principal)).find(
      (r) => r.decisionLayer === 'listed-fallback-e2e' && r.cost !== null,
    );
    expect(row).toBeDefined();
    expect(row!.priceSource).toBe('listed'); // the provider's own estimate, marked
    expect(row!.inputPriceSnapshot).toBe(4);
    expect(row!.outputPriceSnapshot).toBe(16);
    expect(row!.cost).toBeCloseTo(20, 6); // 1M in ×4 + 1M out ×16
    expect(row!.priceVersionId).toBeNull(); // a captured estimate, not a catalog version

    // A LATER catalog append never rewrites the recorded listed cost (immutable);
    // AND it means the catalog now WINS for a fresh request (listed is last-resort).
    await pricing.override(
      'openrouter:sakana/fugu-ultra',
      { inputPricePer1m: 99, outputPricePer1m: 99 },
      new Date(),
    );
    const again = await port.requestLogs.findById(principal, row!.id);
    expect(again!.cost).toBe(row!.cost);
    expect(again!.priceSource).toBe('listed');
    recorder.record(
      { ...listedCtx, requestId: randomUUID() },
      {
        status: 'success',
        providerUsage: { inputTokens: 1_000_000, outputTokens: 0 },
        outputChars: 0,
      },
    );
    await writer.flush();
    const afterCatalog = (await port.requestLogs.list(principal)).find(
      (r) => r.decisionLayer === 'listed-fallback-e2e' && r.id !== row!.id && r.cost !== null,
    );
    expect(afterCatalog!.priceSource).toBe('manual'); // catalog beats listed once present
  });

  it("listed fallback prices a CACHED request at the model's listed cache rates — flagged, snapshotted (add-batch-cache-pricing)", async () => {
    // The catalog is GLOBAL — clear the key so a rerun can't hijack the resolution.
    await pool.query(`DELETE FROM model_price WHERE model_key = $1`, [
      'openrouter:sakana/fugu-cached',
    ]);
    // An unmapped vendor: the exact AND native-family catalog paths both miss, so only
    // the model's captured listed price (and its listed cache rates) can price it.
    const mkCtx = (cache: { read: number | null; write: number | null }): RecordingContext => ({
      principal,
      requestId: randomUUID(),
      agentId: null,
      protocol: 'openai',
      providerId: 'p-openrouter',
      providerName: 'openrouter',
      modelId: gpt4oModelId,
      tierAssigned: null,
      decisionLayer: 'listed-cache-e2e',
      routingReason: 'listed cache e2e',
      provider: {
        baseUrl: 'https://openrouter.ai/api/v1',
        kind: 'api_key',
        billingMode: 'per_token',
        protocol: 'openai_compatible',
      },
      model: {
        externalModelId: 'sakana/fugu-cached',
        inputPricePer1m: null,
        outputPricePer1m: null,
        isFree: false,
        listedInputPricePer1m: 4,
        listedOutputPricePer1m: 16,
        listedCacheReadPricePer1m: cache.read,
        listedCacheWritePricePer1m: cache.write,
        listedIsFree: false,
      },
      startedAt: Date.now(),
      requestChars: 0,
    });
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    };
    const withCacheRates = mkCtx({ read: 0.4, write: 5 });
    recorder.record(withCacheRates, {
      status: 'success',
      providerUsage: usage,
      outputChars: 0,
    });
    // The same model when the provider listed no cache rates: the cached tokens have
    // no rate, so the cost is an honest null rather than an understated number.
    const withoutCacheRates = mkCtx({ read: null, write: null });
    recorder.record(withoutCacheRates, {
      status: 'success',
      providerUsage: usage,
      outputChars: 0,
    });
    await writer.flush();

    const rows = (await port.requestLogs.list(principal)).filter(
      (r) => r.decisionLayer === 'listed-cache-e2e',
    );
    const priced = rows.find((r) => r.cost !== null);
    const unpriced = rows.find((r) => r.cost === null);
    expect(priced).toBeDefined();
    expect(unpriced).toBeDefined();

    expect(priced!.priceSource).toBe('listed'); // the provider's own estimate, marked
    expect(priced!.priceVersionId).toBeNull();
    expect(priced!.cacheReadTokens).toBe(1_000_000);
    expect(priced!.cacheWriteTokens).toBe(1_000_000);
    expect(priced!.inputPriceSnapshot).toBe(4);
    expect(priced!.outputPriceSnapshot).toBe(16);
    expect(priced!.cacheReadPriceSnapshot).toBe(0.4);
    expect(priced!.cacheWritePriceSnapshot).toBe(5);
    expect(priced!.cost).toBeCloseTo(25.4, 6); // 4 + 16 + 0.4 (read) + 5 (write)

    // No listed cache rate, so the snapshot's cache rates are null and the cost unknown.
    expect(unpriced!.priceSource).toBe('listed');
    expect(unpriced!.inputPriceSnapshot).toBe(4);
    expect(unpriced!.cacheReadPriceSnapshot).toBeNull();
    expect(unpriced!.cacheWritePriceSnapshot).toBeNull();
  });

  // add-batch-cache-pricing (design D5): a cache write's 1-hour part is priced at its own
  // rate, and an OpenAI-protocol write with no write rate is priced at the input rate. Every
  // case drives the real recorder, writer and pricing service against real Postgres, with a
  // KNOWN-host provider so the bundled catalog resolves (deriveModelKey is pure, no network).
  describe('cache-write TTL and the OpenAI-protocol write rule (add-batch-cache-pricing)', () => {
    type Protocol = 'openai_compatible' | 'anthropic_compatible' | 'openai_responses';
    const OPENAI_HOST = 'https://api.openai.com/v1';
    const ANTHROPIC_HOST = 'https://api.anthropic.com';
    let seq = 0;

    /** The catalog is GLOBAL and the database outlives a run: an earlier test overrides
     * `openai:gpt-4o` to a manual 999, and a seed skips a key whose latest row is manual. So
     * every key a case reads is cleared and re-seeded to the BUNDLED rows it is about. */
    const resetBundled = async (...keys: string[]): Promise<void> => {
      await pool.query(`DELETE FROM model_price WHERE model_key = ANY($1::text[])`, [keys]);
      await pricing.seed();
    };

    const ctxFor = (o: {
      baseUrl: string;
      externalModelId: string;
      providerProtocol: Protocol;
      /** The CLIENT's protocol: a metric label that must never decide a cost. */
      clientProtocol?: 'openai' | 'anthropic';
      kind?: 'api_key' | 'custom';
      /** The provider's billing mode captured at dispatch (stop-pricing-subscriptions D13),
       * read for a `custom` provider only. */
      billingMode?: 'per_token' | 'flat_rate' | 'free';
      /** A model-own price, honored for a `custom` provider only. */
      own?: { input: number; output: number };
    }): RecordingContext & { decisionLayer: string } => ({
      principal,
      requestId: randomUUID(),
      agentId: null,
      protocol: o.clientProtocol ?? 'openai',
      providerId: 'p-known',
      providerName: 'known',
      modelId: gpt4oModelId,
      tierAssigned: null,
      // One decision layer per context, so every recorded row is found by its own label.
      decisionLayer: `cache-ttl-e2e-${String(seq++)}`,
      routingReason: 'cache ttl e2e',
      provider: {
        baseUrl: o.baseUrl,
        kind: o.kind ?? 'api_key',
        billingMode: o.billingMode ?? 'per_token',
        protocol: o.providerProtocol,
      },
      model: {
        externalModelId: o.externalModelId,
        inputPricePer1m: o.own?.input ?? null,
        outputPricePer1m: o.own?.output ?? null,
        isFree: false,
        listedInputPricePer1m: null,
        listedOutputPricePer1m: null,
        listedCacheReadPricePer1m: null,
        listedCacheWritePricePer1m: null,
        listedIsFree: null,
      },
      startedAt: Date.now(),
      requestChars: 0,
    });

    type Row = Awaited<ReturnType<PersistencePort['requestLogs']['list']>>[number];
    const recordRow = async (
      ctx: RecordingContext & { decisionLayer: string },
      usage: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        cacheWrite1hTokens?: number;
      },
    ): Promise<Row> => {
      recorder.record(ctx, { status: 'success', providerUsage: usage, outputChars: 0 });
      await writer.flush();
      const row = (await port.requestLogs.list(principal)).find(
        (r) => r.decisionLayer === ctx.decisionLayer,
      );
      expect(row).toBeDefined();
      return row!;
    };

    // The 2048 / 1800 / 248 (148 five-minute + 100 one-hour) / 503 scenario.
    const SPLIT = {
      inputTokens: 2048,
      outputTokens: 503,
      cacheReadTokens: 1800,
      cacheWriteTokens: 248,
      cacheWrite1hTokens: 100,
    };

    it('a 1-hour cache write is priced at its own rate, recorded on both columns, and immutable', async () => {
      await resetBundled('anthropic:claude-sonnet-5-5');
      const row = await recordRow(
        ctxFor({
          baseUrl: ANTHROPIC_HOST,
          externalModelId: 'claude-sonnet-5-5',
          providerProtocol: 'anthropic_compatible',
          clientProtocol: 'anthropic',
        }),
        SPLIT,
      );
      // The bundled row: input 2, output 10, cache-read 0.10, write 2.50, 1-hour 4 per 1M.
      // 2048*2 + 503*10 + 1800*0.1 + 148*2.5 + 100*4 = 10076 micro-dollars.
      expect(row.priceSource).toBe('bundled');
      expect(row.cost).toBeCloseTo(0.010076, 9);
      expect(row.cacheWriteTokens).toBe(248);
      expect(row.cacheWrite1hTokens).toBe(100);
      expect(row.cacheWritePriceSnapshot).toBeCloseTo(2.5, 9);
      expect(row.cacheWrite1hPriceSnapshot).toBeCloseTo(4, 9);
      // Never the old shape: pricing all 248 writes at the default-TTL rate would cost 0.009926.
      expect(row.cost).not.toBeCloseTo(0.009926, 9);

      // A later catalog change to either rate leaves the recorded row untouched.
      await pricing.override(
        'anthropic:claude-sonnet-5-5',
        {
          inputPricePer1m: 999,
          outputPricePer1m: 999,
          cacheReadPricePer1m: 999,
          cacheWritePricePer1m: 999,
          cacheWrite1hPricePer1m: 999,
        },
        new Date(),
      );
      const again = await port.requestLogs.findById(principal, row.id);
      expect(again).toMatchObject({
        cost: row.cost,
        cacheWriteTokens: 248,
        cacheWrite1hTokens: 100,
        cacheWritePriceSnapshot: row.cacheWritePriceSnapshot,
        cacheWrite1hPriceSnapshot: row.cacheWrite1hPriceSnapshot,
        priceVersionId: row.priceVersionId,
      });
      await resetBundled('anthropic:claude-sonnet-5-5'); // leave the global catalog as seeded
    });

    it('a 1-hour write with no 1-hour rate is a null cost the row explains; no breakdown prices as before', async () => {
      const key = 'anthropic:cache-1h-norate-e2e';
      await pool.query(`DELETE FROM model_price WHERE model_key = $1`, [key]);
      // A row with every rate EXCEPT the 1-hour one (an override restates the whole set).
      await pricing.override(
        key,
        {
          inputPricePer1m: 2,
          outputPricePer1m: 10,
          cacheReadPricePer1m: 0.1,
          cacheWritePricePer1m: 2.5,
        },
        new Date(Date.now() - 60_000),
      );
      const mk = () =>
        ctxFor({
          baseUrl: ANTHROPIC_HOST,
          externalModelId: 'cache-1h-norate-e2e',
          providerProtocol: 'anthropic_compatible',
          clientProtocol: 'anthropic',
        });
      const split = await recordRow(mk(), SPLIT);
      expect(split.cost).toBeNull(); // never the understated cost of pricing the 1-hour part at 2.50
      expect(split.cacheWrite1hTokens).toBe(100); // non-zero tokens ...
      expect(split.cacheWrite1hPriceSnapshot).toBeNull(); // ... and no rate: the missing rate is on the row
      expect(split.cacheWritePriceSnapshot).toBe(2.5);

      // The same model when the provider reported no TTL breakdown: every write is a
      // default-TTL write, priced exactly as before this change.
      const { cacheWrite1hTokens: _omitted, ...noBreakdown } = SPLIT;
      void _omitted;
      const plain = await recordRow(mk(), noBreakdown);
      expect(plain.cacheWrite1hTokens).toBeNull();
      expect(plain.cacheWrite1hPriceSnapshot).toBeNull();
      // 2048*2 + 503*10 + 1800*0.1 + 248*2.5 = 9926 micro-dollars.
      expect(plain.cost).toBeCloseTo(0.009926, 9);
    });

    it('the OpenAI-protocol write rule: priced at the input rate with no write rate, at the snapshot write rate when there is one', async () => {
      await resetBundled('openai:gpt-4o', 'openai:gpt-6.2-sol');
      // Cache-write tokens only, so the rule is the one thing under test.
      const writes = { inputTokens: 1000, outputTokens: 5, cacheWriteTokens: 7000 };

      // gpt-4o's bundled row has NO write rate (input 2.50, output 10): the 7000 write tokens
      // are priced at the input rate, so the cost is non-null and the snapshot stays null.
      const gpt4o = await recordRow(
        ctxFor({
          baseUrl: OPENAI_HOST,
          externalModelId: 'gpt-4o',
          providerProtocol: 'openai_compatible',
        }),
        writes,
      );
      // 1000*2.5 + 5*10 + 7000*2.5 = 20050 micro-dollars.
      expect(gpt4o.cost).toBeCloseTo(0.02005, 9);
      expect(gpt4o.cacheWriteTokens).toBe(7000);
      expect(gpt4o.cacheWritePriceSnapshot).toBeNull(); // a cost rule, not a price: no snapshot gains a rate
      expect(gpt4o.cacheWrite1hTokens).toBeNull();
      expect(gpt4o.cacheWrite1hPriceSnapshot).toBeNull();
      expect(gpt4o.inputPriceSnapshot).toBeCloseTo(2.5, 9);
      expect(gpt4o.usageEstimated).toBe(false);
      expect(gpt4o.priceSource).toBe('bundled'); // the rule changes neither source nor estimate flag

      // The SAME usage on an Anthropic-protocol upstream with a model-own price and no cache
      // rates is an unknown cost: Anthropic charges a premium, so an unknown rate is unknown.
      const own = { input: 2.5, output: 10 };
      const anthropicOwn = await recordRow(
        ctxFor({
          baseUrl: 'https://llm.example.test/v1',
          externalModelId: 'own-priced-e2e',
          providerProtocol: 'anthropic_compatible',
          clientProtocol: 'anthropic',
          kind: 'custom',
          own,
        }),
        writes,
      );
      expect(anthropicOwn.cost).toBeNull();
      expect(anthropicOwn.cacheWriteTokens).toBe(7000);
      expect(anthropicOwn.cacheWritePriceSnapshot).toBeNull();
      // ... and on an OpenAI-protocol upstream the model-own price takes the rule too.
      const openaiOwn = await recordRow(
        ctxFor({
          baseUrl: 'https://llm.example.test/v1',
          externalModelId: 'own-priced-e2e',
          providerProtocol: 'openai_compatible',
          kind: 'custom',
          own,
        }),
        writes,
      );
      expect(openaiOwn.cost).toBeCloseTo(0.02005, 9);

      // gpt-6.2-sol HAS a write rate (2.50 against an input rate of 2): the snapshot's rate
      // always wins, so the writes are priced at it and never at the input rate.
      const sol = await recordRow(
        ctxFor({
          baseUrl: OPENAI_HOST,
          externalModelId: 'gpt-6.2-sol',
          providerProtocol: 'openai_compatible',
        }),
        writes,
      );
      expect(sol.cacheWritePriceSnapshot).toBeCloseTo(2.5, 9);
      expect(sol.inputPriceSnapshot).toBeCloseTo(2, 9);
      // 1000*2 + 5*10 + 7000*2.5 = 19550 micro-dollars (at the input rate it would be 16050).
      expect(sol.cost).toBeCloseTo(0.01955, 9);
      expect(sol.cost).not.toBeCloseTo(0.01605, 9);
      await resetBundled('openai:gpt-4o', 'openai:gpt-6.2-sol'); // leave the catalog as seeded
    });

    it("the rule follows the UPSTREAM provider's protocol: flipping the client's changes nothing, flipping the provider's does", async () => {
      await resetBundled('openai:gpt-4o', 'openai:gpt-6.2-sol');
      const writes = { inputTokens: 1000, outputTokens: 5, cacheWriteTokens: 7000 };
      const cost = async (
        model: string,
        providerProtocol: Protocol,
        clientProtocol: 'openai' | 'anthropic',
      ): Promise<number | null> =>
        (
          await recordRow(
            ctxFor({
              baseUrl: OPENAI_HOST,
              externalModelId: model,
              providerProtocol,
              clientProtocol,
            }),
            writes,
          )
        ).cost;

      // gpt-4o (no write rate): the PROVIDER's protocol decides, in both client protocols.
      expect(await cost('gpt-4o', 'openai_compatible', 'openai')).toBeCloseTo(0.02005, 9);
      expect(await cost('gpt-4o', 'openai_compatible', 'anthropic')).toBeCloseTo(0.02005, 9);
      expect(await cost('gpt-4o', 'openai_responses', 'anthropic')).toBeCloseTo(0.02005, 9);
      expect(await cost('gpt-4o', 'anthropic_compatible', 'openai')).toBeNull();
      expect(await cost('gpt-4o', 'anthropic_compatible', 'anthropic')).toBeNull();
      // gpt-6.2-sol (a write rate): the snapshot's rate wins on every protocol and client.
      for (const [providerProtocol, clientProtocol] of [
        ['openai_compatible', 'openai'],
        ['openai_compatible', 'anthropic'],
        ['anthropic_compatible', 'openai'],
        ['anthropic_compatible', 'anthropic'],
      ] as const) {
        expect(await cost('gpt-6.2-sol', providerProtocol, clientProtocol)).toBeCloseTo(0.01955, 9);
      }
      await resetBundled('openai:gpt-4o', 'openai:gpt-6.2-sol');
    });
  });

  // zero-cost-unbilled-errors: a request no provider ran is recorded at cost 0 and
  // `billed = false`; any attempt the provider MAY have run keeps today's estimate.
  // Real requests through the real proxy, recorder and writer against the stub.
  describe('not-billed rows (zero-cost-unbilled-errors)', () => {
    type LogRow = Awaited<ReturnType<PersistencePort['requestLogs']['list']>>[number];
    // Every member is PRICED (a model-own 2 / 10 per 1M on a local provider), so a row
    // that was wrongly billed carries a visibly non-zero estimate rather than a free 0.
    const PRICE = { inputPricePer1m: 2, outputPricePer1m: 10 };
    const PROMPT = 'y'.repeat(400); // ~100 estimated input tokens (chars/4)
    const estimate = (tokens: number): number => (tokens * PRICE.inputPricePer1m) / 1_000_000;
    let seq = 0;

    /** One chain member on its OWN fresh provider: a breaker is per provider, so one
     * test's failures can never turn a later test's attempt into a circuit-open skip. */
    async function member(
      externalModelId: string,
    ): Promise<{ providerId: string; modelId: string }> {
      seq += 1;
      const provider = await port.providers.insert(principal, {
        name: `zc-${String(seq)}`,
        kind: 'local',
        protocol: 'openai_compatible',
        baseUrl: stub.url,
      });
      const model = await port.models.createForProvider(principal, provider.id, {
        externalModelId,
        ...PRICE,
      });
      return { providerId: provider.id, modelId: model!.id };
    }
    /** A tier whose key is unique per call, so a row is found by `tier_assigned`. */
    async function tierOf(members: readonly { modelId: string }[]): Promise<string> {
      seq += 1;
      const key = `zc-tier-${String(seq)}`;
      const tier = await port.tiers.insert(principal, { key });
      await port.routingEntries.replaceForTier(
        principal,
        tier.id,
        members.map((m) => m.modelId),
      );
      return key;
    }
    async function openCircuit(providerId: string): Promise<void> {
      const breaker = app.get<CircuitBreaker>(PROXY_BREAKER);
      for (let i = 0; i < 5; i += 1) {
        const { token } = await breaker.before(providerId);
        await breaker.complete(token, 'trip');
      }
    }
    const chat = (model: string, stream = false) =>
      request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model, stream, messages: [{ role: 'user', content: PROMPT }] });
    /** The tier's row. A streamed outcome records in a microtask after the stream ends,
     * so poll rather than assume the first flush sees it. */
    async function rowOf(tierKey: string): Promise<LogRow> {
      const deadline = Date.now() + 5_000;
      for (;;) {
        await writer.flush();
        const row = (await port.requestLogs.list(principal)).find(
          (r) => r.tierAssigned === tierKey,
        );
        if (row !== undefined) return row;
        if (Date.now() > deadline) throw new Error(`no request_log row for tier ${tierKey}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    /** What every NOT-billed row must keep besides its zero cost: the routing-grade
     * estimate and the price snapshot (the rate that would have applied). */
    function expectNotBilled(row: LogRow): void {
      expect(row).toMatchObject({
        billed: false,
        cost: 0,
        usageEstimated: true,
        inputPriceSnapshot: PRICE.inputPricePer1m,
        outputPriceSnapshot: PRICE.outputPricePer1m,
        priceSource: 'model',
      });
      expect(row.inputTokens).toBeGreaterThanOrEqual(100);
      // The cost this row WOULD have booked before the change — non-zero, so `cost: 0`
      // above is a real decision and not a free model's coincidence.
      expect(estimate(row.inputTokens!)).toBeGreaterThan(0);
    }
    /** A BILLED error row: today's behavior, the estimate priced at the snapshot. */
    function expectBilledEstimate(row: LogRow): void {
      expect(row).toMatchObject({ billed: true, usageEstimated: true });
      expect(row.inputPriceSnapshot).toBe(PRICE.inputPricePer1m);
      expect(row.cost).toBeGreaterThan(0);
      // A post-commit row also carries the estimate of the tokens already streamed.
      const outputCost = ((row.outputTokens ?? 0) * PRICE.outputPricePer1m) / 1_000_000;
      expect(row.cost).toBeCloseTo(estimate(row.inputTokens!) + outputCost, 10);
    }

    it('every member skipped by an open circuit records $0, keeping the estimate, the snapshot and the trail', async () => {
      const a = await member('oai-zc-open-a');
      const b = await member('oai-zc-open-b');
      await openCircuit(a.providerId);
      await openCircuit(b.providerId);
      const tierKey = await tierOf([a, b]);
      const contacted = stub.requests.length;

      const res = await chat(tierKey);
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(stub.requests.length).toBe(contacted); // the provider was never contacted

      const row = await rowOf(tierKey);
      expect(row.status).toBe('error');
      expectNotBilled(row);
      expect(row.errorKind).toBe('unavailable'); // the terminal error detail is untouched
      expect(row.attemptFailures).toHaveLength(2);
      for (const e of row.attemptFailures!) expect(e).toMatchObject({ dispatched: false });
    });

    it('a chain mixing a skip and a rejection records not billed (not_sent + rejected)', async () => {
      const open = await member('oai-zc-mix-open');
      const limited = await member('oai-zc-ratelimit-mix');
      await openCircuit(open.providerId);
      // The rejection FIRST and the skip last, and the reverse order in the next test.
      const tierKey = await tierOf([limited, open]);
      const res = await chat(tierKey);
      expect(res.status).toBeGreaterThanOrEqual(400);
      const row = await rowOf(tierKey);
      expectNotBilled(row);
      expect(row.attemptFailures).toHaveLength(2);
    });

    it('the skip FIRST and the rejection last records not billed too', async () => {
      const open = await member('oai-zc-mix-open2');
      const limited = await member('oai-zc-ratelimit-mix2');
      await openCircuit(open.providerId);
      const tierKey = await tierOf([open, limited]);
      await chat(tierKey);
      expectNotBilled(await rowOf(tierKey));
    });

    it.each([[false], [true]])(
      'an all-429 chain (stream=%s) records not billed — every attempt got an error response',
      async (stream) => {
        const a = await member('oai-zc-ratelimit-a');
        const b = await member('oai-zc-ratelimit-b');
        const tierKey = await tierOf([a, b]);
        const contacted = stub.requests.length;

        const res = await chat(tierKey, stream);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(stub.requests.length).toBe(contacted + 2); // both members really answered

        const row = await rowOf(tierKey);
        expect(row.status).toBe('error');
        expectNotBilled(row);
        expect(row.errorStatus).toBe(429);
        expect(row.attemptFailures).toHaveLength(2);
        for (const e of row.attemptFailures!) {
          expect(e).toMatchObject({ dispatched: true, status: 429 });
        }
      },
    );

    it.each([[false], [true]])(
      'a non-retryable 451 stop after a 429 records not billed (stream=%s)',
      async (stream) => {
        const limited = await member('oai-zc-ratelimit-451');
        const legal = await member('oai-zc-legal');
        const never = await member('oai-zc-after-legal');
        const tierKey = await tierOf([limited, legal, never]);
        const contacted = stub.requests.length;

        const res = await chat(tierKey, stream);
        expect(res.status).toBe(451);
        expect(stub.requests.length).toBe(contacted + 2); // the third member was never tried

        const row = await rowOf(tierKey);
        expect(row.status).toBe('error');
        expectNotBilled(row);
        expect(row.errorKind).toBe('policy_block');
        // record-route-legs: the route record names the member that stopped the walk
        // (index 1, sent, its kind and status), while the row's provider and model columns
        // still name the leg's member 0 — the price snapshot and the not-billed verdict
        // above are taken from them exactly as before (design D8).
        expect(row.routeLegs).toEqual([
          {
            leg: 'primary',
            end: 'stopped',
            endedMs: expect.any(Number) as number,
            stopped: {
              index: 1,
              model: 'oai-zc-legal',
              sent: true,
              kind: 'policy_block',
              status: 451,
            },
          },
        ]);
        expectEndedWithin(row.routeLegs![0]!.endedMs, row.durationMs);
        // record-commit-time: a walk that stopped before any commit records none.
        expect(row.committedMs).toBeNull();
        expect(row.modelId).toBe(limited.modelId);
        expect(row.providerId).toBe(limited.providerId);
        // A non-retryable stop's terminal error never enters the trail: member 0 alone.
        expect(row.attemptFailures).toHaveLength(1);
        expect(row.attemptFailures![0]).toMatchObject({
          index: 0,
          model: 'oai-zc-ratelimit-451',
          kind: 'rate_limit',
          status: 429,
          dispatched: true,
        });
        expect(row.attemptFailures![0]).not.toHaveProperty('terminal');
      },
    );

    it('a 400 rejection records not billed', async () => {
      const bad = await member('oai-zc-badreq');
      const tierKey = await tierOf([bad]);
      const res = await chat(tierKey);
      expect(res.status).toBe(400);
      const row = await rowOf(tierKey);
      expectNotBilled(row);
      expect(row.errorKind).toBe('bad_request');
    });

    it('a first-byte timeout keeps today’s estimate (the provider may still be working)', async () => {
      const slow = await member('oai-zc-slowheadlong');
      const tierKey = await tierOf([slow]);
      const res = await chat(tierKey);
      expect(res.status).toBeGreaterThanOrEqual(500);
      const row = await rowOf(tierKey);
      expect(row.status).toBe('error');
      expectBilledEstimate(row);
      expect(row.errorStatus).toBeNull(); // locally synthesized: no upstream status
    });

    it('a STREAMED first-event timeout keeps today’s estimate', async () => {
      // `hang`: 200 headers, then no bytes — the stream's first event never arrives.
      const hung = await member('oai-zc-hang');
      const tierKey = await tierOf([hung]);
      const res = await chat(tierKey, true);
      expect(res.status).toBeGreaterThanOrEqual(500);
      const row = await rowOf(tierKey);
      expect(row.status).toBe('error');
      expectBilledEstimate(row);
    });

    it('a non-retryable over-cap body after a 429 stays billed — the terminal attempt joins the fold', async () => {
      // `oversized` ends the walk WITHOUT entering `failures` (a non-retryable stop), so
      // a fold over the failures alone would see only the 429 and wrongly zero the row.
      const limited = await member('oai-zc-ratelimit-cap');
      const big = await member('oai-zc-oversized');
      const tierKey = await tierOf([limited, big]);
      const res = await chat(tierKey);
      expect(res.status).toBe(502);
      const row = await rowOf(tierKey);
      expect(row.errorKind).toBe('oversized_response');
      expectBilledEstimate(row);
    }, 20_000);

    // ONE uncertain attempt anywhere in the walk keeps the whole row billed, however
    // many other members were rejected. The timeout sits at EVERY position so a fold
    // that only reads the first (or last) member fails.
    it.each([
      { layout: 'TRR', stream: false },
      { layout: 'RTR', stream: false },
      { layout: 'RRT', stream: false },
      { layout: 'RTR', stream: true },
    ])('a mixed chain $layout (stream=$stream) stays billed', async ({ layout, stream }) => {
      const members = [];
      for (const c of layout) {
        members.push(await member(c === 'T' ? 'oai-zc-slowheadlong' : 'oai-zc-ratelimit-mixed'));
      }
      const tierKey = await tierOf(members);
      const contacted = stub.requests.length;
      const res = await chat(tierKey, stream);
      expect(res.status).toBeGreaterThanOrEqual(400);
      // Every member was walked: the timeout did not stop the chain.
      expect(stub.requests.length).toBe(contacted + layout.length);
      const row = await rowOf(tierKey);
      expect(row.status).toBe('error');
      expectBilledEstimate(row);
    });

    it.each(['completion', 'stream'] as const)(
      'a client abort before the first member is dispatched records not billed (%s)',
      async (mode) => {
        const m = await member('oai-zc-gone');
        const tierKey = await tierOf([m]);
        const contacted = stub.requests.length;
        const gone = new AbortController();
        gone.abort(); // the client left before the walk reached member 0
        const svc = app.get(ProxyService);
        const wire = { model: tierKey, messages: [{ role: 'user', content: PROMPT }] };
        const call =
          mode === 'completion'
            ? svc.completion(principal, 'openai', wire, {}, null, gone.signal)
            : svc.stream(principal, 'openai', wire, {}, gone.signal, null);
        await expect(call).rejects.toBeDefined();
        expect(stub.requests.length).toBe(contacted); // nothing was in flight

        const row = await rowOf(tierKey);
        expect(row.status).toBe('cancelled');
        expectNotBilled(row);
        // record-route-legs: the cancel landed before the walk reached any member, so the
        // leg ends `cancelled` naming none, and there is no trail to keep.
        expect(row.routeLegs).toEqual([
          { leg: 'primary', end: 'cancelled', endedMs: expect.any(Number) as number },
        ]);
        expect(row.attemptFailures).toBeNull();
      },
    );

    // record-route-legs (request-logging "A cancelled row keeps the walk it ran before the
    // client left"; fallback-routing "A client cancel names the member in flight"): the
    // client leaves while member 1 is in flight, before (`hang`) or after (`stallhdr`) its
    // response headers, on both walkers. Member 0's 429 is kept in the trail; member 1 did
    // not fail, so it has no entry and the reason's trail does not list it — the route
    // record's `stopped` names it instead.
    it.each([
      { mode: 'completion', stall: 'hang' },
      { mode: 'completion', stall: 'stallhdr' },
      { mode: 'stream', stall: 'hang' },
      { mode: 'stream', stall: 'stallhdr' },
    ] as const)(
      'a client cancel while member 1 is in flight ($mode, $stall) keeps the trail before it and names the member in flight',
      async ({ mode, stall }) => {
        const limited = await member('oai-zc-ratelimit-cx');
        const target = `oai-zc-cx-${stall}`;
        const inFlight = await member(target);
        const tierKey = await tierOf([limited, inFlight]);
        const before = stub.requests.length;
        const gone = new AbortController();
        const svc = app.get(ProxyService);
        const wire = { model: tierKey, messages: [{ role: 'user', content: PROMPT }] };
        const call =
          mode === 'completion'
            ? svc.completion(principal, 'openai', wire, {}, null, gone.signal)
            : svc.stream(principal, 'openai', wire, {}, gone.signal, null);
        const settled = call.then(
          () => 'resolved',
          () => 'rejected',
        );
        // Leave only once member 1 is on the wire — and, after headers, once its headers
        // are too (well inside the suite's 1.5s first-byte bound).
        const deadline = Date.now() + 5_000;
        for (;;) {
          const sent = stub.requests
            .slice(before)
            .find((r) => (r.body as { model?: string } | undefined)?.model === target);
          if (sent !== undefined && (stall === 'hang' || sent.headersFlushed === true)) break;
          if (Date.now() > deadline) throw new Error(`${target} never reached the stub`);
          await new Promise((r) => setTimeout(r, 5));
        }
        if (stall === 'stallhdr') await new Promise((r) => setTimeout(r, 50)); // headers land
        gone.abort();
        expect(await settled).toBe('rejected');
        expect(stub.requests.length - before).toBe(2); // member 0, then member 1 in flight

        const row = await rowOf(tierKey);
        expect(row.status).toBe('cancelled');
        // The walk before the client left: member 0's 429, and nothing for member 1.
        expect(row.attemptFailures).toHaveLength(1);
        expect(row.attemptFailures![0]).toMatchObject({
          index: 0,
          providerId: limited.providerId,
          model: 'oai-zc-ratelimit-cx',
          kind: 'rate_limit',
          status: 429,
          dispatched: true,
        });
        expect(row.attemptFailures![0]).not.toHaveProperty('terminal');
        expect(row.attemptFailures![0]).not.toHaveProperty('stopReason');
        expect(row.routingReason).not.toContain(`@${target}`);
        // The member in flight, named by the route record — no kind, no status.
        expect(row.routeLegs).toEqual([
          {
            leg: 'primary',
            end: 'cancelled',
            endedMs: expect.any(Number) as number,
            stopped: { index: 1, model: target, sent: true },
          },
        ]);
        expectEndedWithin(row.routeLegs![0]!.endedMs, row.durationMs);
        // Keeping the trail moves nothing else: no terminal error detail, member 0 in the
        // provider and model columns, and billed — an attempt was in flight (uncertain).
        expect([
          row.errorKind,
          row.errorStatus,
          row.errorMessage,
          row.errorRequestId,
          row.errorMarkers,
        ]).toEqual([null, null, null, null, null]);
        expect(row.modelId).toBe(limited.modelId);
        expectBilledEstimate(row);
      },
    );

    it('a post-commit stream error stays billed', async () => {
      const mid = await member('oai-zc-miderror');
      const tierKey = await tierOf([mid]);
      const res = await chat(tierKey, true);
      expect(res.status).toBe(200); // committed, then the terminal frame
      const row = await rowOf(tierKey);
      expect(row.status).toBe('error');
      expectBilledEstimate(row);
      // record-route-legs: a leg's end is not the row's status — the committed member served.
      expect(row.routeLegs).toEqual([
        { leg: 'primary', end: 'served', servedIndex: 0, endedMs: expect.any(Number) as number },
      ]);
      // record-commit-time: the stream committed before it failed — the error row keeps it.
      expect(row.committedMs).not.toBeNull();
      expectEndedWithin(row.committedMs!, row.durationMs);
    });

    it('a client cancel AFTER the first token stays billed', async () => {
      // `neverend`: role + one token, then the upstream holds the stream open.
      const open = await member('oai-zc-neverend');
      const tierKey = await tierOf([open]);
      const gone = new AbortController();
      const frames = await app
        .get(ProxyService)
        .stream(
          principal,
          'openai',
          { model: tierKey, messages: [{ role: 'user', content: PROMPT }] },
          {},
          gone.signal,
          null,
        );
      const it = frames[Symbol.asyncIterator]();
      expect((await it.next()).done).toBe(false); // the first token reached the client
      gone.abort(); // …then the client hangs up
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !(await it.next()).done) {
        /* drain to the terminal frame */
      }
      const row = await rowOf(tierKey);
      expect(row.status).toBe('cancelled');
      expectBilledEstimate(row);
      // record-route-legs: a cancel after commit leaves the leg `served`, naming no stopper.
      expect(row.routeLegs).toEqual([
        { leg: 'primary', end: 'served', servedIndex: 0, endedMs: expect.any(Number) as number },
      ]);
      expectEndedWithin(row.routeLegs![0]!.endedMs, row.durationMs);
      // record-commit-time: the commit preceded the hang-up — the cancelled row keeps it.
      expect(row.committedMs).not.toBeNull();
      expectEndedWithin(row.committedMs!, row.durationMs);
    });

    // record-commit-time (request-logging "A streamed row records when its model
    // committed"): the commit time is measured from the request's start, so a member
    // that answers its headers 1s late commits no earlier than that, and a fallback
    // stream's commit includes the 700ms the failed member before it took.
    it('a streamed success records its commit time, no earlier than the upstream’s first event', async () => {
      const slow = await member('oai-zc-slowhead');
      const tierKey = await tierOf([slow]);
      const res = await chat(tierKey, true);
      expect(res.status).toBe(200);
      const row = await rowOf(tierKey);
      expect(row.status).toBe('success');
      expect(row.committedMs).not.toBeNull();
      expect(row.committedMs!).toBeGreaterThanOrEqual(1_000);
      expectEndedWithin(row.committedMs!, row.durationMs);
    });

    it('a fallback stream’s commit time includes the member that failed before it', async () => {
      const failing = await member('oai-zc-slowfail');
      const ok = await member('oai-zc-commit-ok');
      const tierKey = await tierOf([failing, ok]);
      const res = await chat(tierKey, true);
      expect(res.status).toBe(200);
      const row = await rowOf(tierKey);
      expect(row.status).toBe('fallback');
      expect(row.committedMs!).toBeGreaterThanOrEqual(700);
      expectEndedWithin(row.committedMs!, row.durationMs);
    });

    it('a not-billed row is immutable: a later catalog price change leaves $0 and its snapshot', async () => {
      // A KNOWN-host provider so the catalog price resolves (deriveModelKey is pure — no
      // network). A fresh key keeps the test idempotent: the catalog is global.
      const modelKey = 'openai:zc-unbilled-e2e';
      await pool.query(`DELETE FROM model_price WHERE model_key = $1`, [modelKey]);
      await pricing.override(
        modelKey,
        { inputPricePer1m: 3, outputPricePer1m: 6 },
        new Date(Date.now() - 60_000),
      );
      const ctx: RecordingContext = {
        principal,
        requestId: randomUUID(),
        agentId: null,
        protocol: 'openai',
        providerId: 'p-known',
        providerName: 'openai-known',
        modelId: gpt4oModelId,
        tierAssigned: null,
        decisionLayer: 'unbilled-immutable-e2e',
        routingReason: 'unbilled immutable e2e',
        provider: {
          baseUrl: 'https://api.openai.com/v1',
          kind: 'api_key',
          billingMode: 'per_token',
          protocol: 'openai_compatible',
        },
        model: {
          externalModelId: 'zc-unbilled-e2e',
          inputPricePer1m: null,
          outputPricePer1m: null,
          isFree: false,
          listedInputPricePer1m: null,
          listedOutputPricePer1m: null,
          listedCacheReadPricePer1m: null,
          listedCacheWritePricePer1m: null,
          listedIsFree: null,
        },
        startedAt: Date.now(),
        requestChars: 4_000, // ~1000 estimated input tokens
      };
      recorder.record(ctx, {
        status: 'error',
        outputChars: 0,
        unbilledWalk: true,
        error: { kind: 'unavailable', status: 429, providerMessage: 'rate limited' },
      });
      await writer.flush();
      const find = async (): Promise<LogRow> =>
        (await port.requestLogs.list(principal)).find(
          (r) => r.decisionLayer === 'unbilled-immutable-e2e',
        )!;
      const recorded = await find();
      expect(recorded).toMatchObject({
        billed: false,
        cost: 0,
        usageEstimated: true,
        inputPriceSnapshot: 3,
        outputPriceSnapshot: 6,
      });
      expect(recorded.inputTokens).toBeGreaterThan(0);
      // record-route-legs: a context no chain walk built carries no route record.
      expect(recorded.routeLegs).toBeNull();
      // record-commit-time: nor a commit time.
      expect(recorded.committedMs).toBeNull();

      await pricing.override(modelKey, { inputPricePer1m: 999, outputPricePer1m: 999 }, new Date());
      const again = await port.requestLogs.findById(principal, recorded.id);
      expect(again).toMatchObject({
        billed: false,
        cost: 0,
        inputPriceSnapshot: 3,
        outputPriceSnapshot: 6,
        priceVersionId: recorded.priceVersionId,
      });
    });
  });

  // add-key-subscription-presets (task 8.2), reversed by stop-pricing-subscriptions (task 1.5,
  // design D1/D3): a key preset's traffic is PLAN traffic, so every request records a known zero
  // labelled `included` against zero snapshots, on EVERY host: the host-to-family map no longer
  // prices it (a catalog row for the model never matters) and an unmapped host is no longer an
  // unknown cost. Real requests through the real proxy, builder, recorder and writer; the adapter
  // factory above serves them from the stub, so nothing reaches a provider.
  // (The builder gates each pinned host with a DNS-only SSRF resolve, as the connect suite does.)
  describe('key-preset cost (add-key-subscription-presets, stop-pricing-subscriptions)', () => {
    const PRICED = 'zai:glm-kp-priced';
    const MM_PRICED = 'minimax:minimax-kp-priced';
    const range = (): { from: Date; to: Date } => ({
      from: new Date(0),
      to: new Date(Date.now() + 3_600_000),
    });
    type KeyRow = Awaited<ReturnType<PersistencePort['requestLogs']['list']>>[number];

    async function seedKeyPresetRoute(
      tierKey: string,
      preset: typeof ZAI_CODING_PLAN_PRESET,
      externalModelId: string,
      regionId?: string,
    ): Promise<ProviderRow> {
      const region =
        regionId === undefined
          ? preset.regions[0]!
          : preset.regions.find((r) => r.id === regionId)!;
      const row = await port.providers.insert(principal, {
        name: `${preset.id}-${tierKey}`,
        kind: 'subscription',
        protocol: region.protocol,
        baseUrl: region.baseUrl,
        keyPreset: preset.id,
        encryptedCredentials: encryptSecret(serializePlainCredential(PLAIN_KEY), 'c'.repeat(64)),
      });
      // The fixture is a genuine key-preset row: the coherence gate matches it.
      expect(keyPresetForRow(row)?.preset.id).toBe(preset.id);
      const model = await port.models.createForProvider(principal, row.id, { externalModelId });
      const tier = await port.tiers.insert(principal, { key: tierKey });
      await port.routingEntries.replaceForTier(principal, tier.id, [model!.id]);
      return row;
    }
    const send = (tierKey: string) =>
      request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: tierKey, messages: [{ role: 'user', content: 'hi' }] });
    const logFor = async (tierKey: string): Promise<KeyRow> => {
      await writer.flush();
      const rows = (await port.requestLogs.list(principal)).filter(
        (r) => r.tierAssigned === tierKey,
      );
      expect(rows).toHaveLength(1);
      noteDispatch(rows[0]!.id, { kind: 'subscription' });
      return rows[0]!;
    };
    const spend = async (): Promise<{
      cash: number;
      notionalMicros: number;
      cashMicros: number;
      subscription: number;
    }> => {
      const summary = await port.analytics.summary(principal, range());
      const reader = app.get<BudgetReader>(BUDGET_READER);
      const r = range();
      return {
        cash: summary.spend,
        subscription: summary.subscriptionSpend,
        cashMicros: (await reader.spendMicrosFor(userId, null, r.from, r.to, 'cash')).micros,
        notionalMicros: (await reader.spendMicrosFor(userId, null, r.from, r.to, 'notional'))
          .micros,
      };
    };
    /** A plan request adds nothing to ANY spend total: not cash, not the subscription component,
     * not a cash budget and not a notional one (all four deltas are exactly zero). */
    const expectNoSpend = (
      before: Awaited<ReturnType<typeof spend>>,
      after: Awaited<ReturnType<typeof spend>>,
    ): void => {
      expect(after.cash - before.cash).toBeCloseTo(0, 9);
      expect(after.subscription - before.subscription).toBeCloseTo(0, 9);
      expect(after.cashMicros - before.cashMicros).toBe(0);
      expect(after.notionalMicros - before.notionalMicros).toBe(0);
    };
    /** The row every plan request records, whatever the host, the model or the catalog. */
    const INCLUDED_ROW = {
      status: 'success',
      providerKind: 'subscription',
      priceSource: 'included',
      priceVersionId: null,
      cost: 0, // a known zero, never NULL
      billed: true,
      ...ZERO_SNAPSHOTS,
    } as const;

    beforeAll(async () => {
      // The catalog is GLOBAL: clear first so an aborted earlier run cannot hijack the key.
      await pool.query(`DELETE FROM model_price WHERE model_key = ANY($1::text[])`, [
        [PRICED, MM_PRICED],
      ]);
      await pricing.override(PRICED, { inputPricePer1m: 100, outputPricePer1m: 300 }, new Date());
      await pricing.override(
        MM_PRICED,
        { inputPricePer1m: 100, outputPricePer1m: 300 },
        new Date(),
      );
    });
    afterAll(async () => {
      await pool.query(`DELETE FROM model_price WHERE model_key = ANY($1::text[])`, [
        [PRICED, MM_PRICED],
      ]);
    });
    beforeEach(() => {
      subscriptionConfigs.length = 0;
    });

    it('a Z.ai key-preset request records included, zero cost and zero snapshots though the zai: catalog prices the model, immutably', async () => {
      await seedKeyPresetRoute('kp-zai-priced', ZAI_CODING_PLAN_PRESET, 'glm-kp-priced');
      const before = await spend();
      const res = await send('kp-zai-priced');
      expect(res.status).toBe(200);
      // The proxy dispatched the PINNED coding endpoint (the factory then served it locally),
      // with no preset-declared identity (the switch is off) and no listing override.
      expect(subscriptionConfigs.map((c) => c.baseUrl)).toEqual([
        ZAI_CODING_PLAN_PRESET.regions[0]!.baseUrl,
      ]);
      expect('extraHeaders' in subscriptionConfigs[0]!).toBe(false);

      const row = await logFor('kp-zai-priced');
      // The `zai:` row (100 / 300 per 1M) exists and the host map still maps api.z.ai to it, yet
      // the subscription kind comes first: nothing from the catalog prices a plan row.
      expect(row).toMatchObject(INCLUDED_ROW);
      expect(row.inputTokens).toBeGreaterThan(0); // real usage, priced at a known zero
      expect(row.cost).toBe(0);

      // Plan traffic adds nothing to any spend total: not cash, not a cash budget, and (the
      // reversal of the notional rule) not the subscription component or a notional budget.
      expectNoSpend(before, await spend());

      // A later catalog change neither moves the recorded row ...
      await pricing.override(PRICED, { inputPricePer1m: 999, outputPricePer1m: 999 }, new Date());
      const again = await port.requestLogs.findById(principal, row.id);
      expect(again).toMatchObject(INCLUDED_ROW);
      // ... nor prices the NEXT plan request: the catalog is irrelevant to a plan.
      expect((await send('kp-zai-priced')).status).toBe(200);
      await writer.flush();
      const rows = (await port.requestLogs.list(principal)).filter(
        (r) => r.tierAssigned === 'kp-zai-priced',
      );
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r).toMatchObject(INCLUDED_ROW);
        noteDispatch(r.id, { kind: 'subscription' });
      }
      await pricing.override(PRICED, { inputPricePer1m: 100, outputPricePer1m: 300 }, new Date());
    });

    it('a Z.ai key-preset model with no zai: catalog row records included too, not an unknown cost', async () => {
      await seedKeyPresetRoute('kp-zai-unpriced', ZAI_CODING_PLAN_PRESET, 'glm-kp-unpriced');
      const before = await spend();
      expect((await send('kp-zai-unpriced')).status).toBe(200);
      const row = await logFor('kp-zai-unpriced');
      // The old unknown signal (cost NULL, no provenance, no snapshot) is gone for a plan row.
      expect(row).toMatchObject(INCLUDED_ROW);
      expect(row.inputTokens).toBeGreaterThan(0);
      expectNoSpend(before, await spend());
    });

    it('an OpenCode Go request records included, and no other host family lends a price', async () => {
      // The decoy is the point: a `zai:` row for the SAME model id exists, and the opencode.ai
      // host maps to no family, so nothing could be borrowed from it; the answer is still a zero.
      const row = await seedKeyPresetRoute('kp-ocg', OPENCODE_GO_PRESET, 'glm-kp-priced');
      expect(row.baseUrl).toBe('https://opencode.ai/inference/go/openai/v1');
      const before = await spend();
      expect((await send('kp-ocg')).status).toBe(200);
      expect(subscriptionConfigs.map((c) => c.baseUrl)).toEqual([row.baseUrl]);
      // The preset's listing override rode the same build, and no identity (it declares none).
      expect(subscriptionConfigs[0]!.modelsUrl).toBe('https://opencode.ai/inference/go/v1/models');
      expect('extraHeaders' in subscriptionConfigs[0]!).toBe(false);
      const log = await logFor('kp-ocg');
      expect(log).toMatchObject(INCLUDED_ROW);
      expectNoSpend(before, await spend());
    });

    it('a Kimi key-preset request records included in both regions', async () => {
      for (const region of ['intl', 'cn']) {
        const tier = `kp-kimi-${region}`;
        await seedKeyPresetRoute(tier, KIMI_CODE_PRESET, 'glm-kp-priced', region);
        const before = await spend();
        expect((await send(tier)).status).toBe(200);
        expect(await logFor(tier)).toMatchObject(INCLUDED_ROW);
        expectNoSpend(before, await spend());
      }
    });

    it('a MiniMax M Plan request records included on api.minimax.io and on the China-region host', async () => {
      // International: the host maps to the `minimax` family and the catalog knows the model
      // (100 / 300 per 1M), which is exactly what used to price it as notional subscription cost.
      const intl = await seedKeyPresetRoute(
        'kp-mm-intl',
        MINIMAX_M_PLAN_PRESET,
        'minimax-kp-priced',
        'intl',
      );
      expect(intl.baseUrl).toBe('https://api.minimax.io/v1');
      expect(await pricing.priceAt(MM_PRICED, new Date())).toMatchObject({
        inputPricePer1m: 100,
        outputPricePer1m: 300,
      });
      let before = await spend();
      expect((await send('kp-mm-intl')).status).toBe(200);
      expect(await logFor('kp-mm-intl')).toMatchObject(INCLUDED_ROW);
      expectNoSpend(before, await spend());

      // China region: an unmapped host, an unknown cost before, the same zero now.
      const cn = await seedKeyPresetRoute(
        'kp-mm-cn',
        MINIMAX_M_PLAN_PRESET,
        'minimax-kp-priced',
        'cn',
      );
      expect(cn.baseUrl).toBe('https://api.minimaxi.com/v1');
      before = await spend();
      expect((await send('kp-mm-cn')).status).toBe(200);
      expect(await logFor('kp-mm-cn')).toMatchObject(INCLUDED_ROW);
      expectNoSpend(before, await spend());
      // Both dispatches reached their pinned hosts.
      expect(subscriptionConfigs.map((c) => c.baseUrl)).toEqual([
        'https://api.minimax.io/v1',
        'https://api.minimaxi.com/v1',
      ]);
    });

    it('a China-region Z.ai request records included as well', async () => {
      await seedKeyPresetRoute('kp-zai-cn', ZAI_CODING_PLAN_PRESET, 'glm-kp-priced', 'cn');
      expect((await send('kp-zai-cn')).status).toBe(200);
      expect(await logFor('kp-zai-cn')).toMatchObject(INCLUDED_ROW);
    });

    it('a key preset and an api_key provider on the same host family differ: only the api_key row borrows the catalog', async () => {
      // The `api_key` row is recorded directly (the host map is what prices it), beside the real
      // preset row: same family, same `zai:` row, opposite answers by KIND.
      await seedKeyPresetRoute('kp-zai-kind', ZAI_CODING_PLAN_PRESET, 'glm-kp-priced');
      expect((await send('kp-zai-kind')).status).toBe(200);
      const planRow = await logFor('kp-zai-kind');
      expect(planRow).toMatchObject(INCLUDED_ROW);

      const ctx: RecordingContext = {
        principal,
        requestId: randomUUID(),
        agentId: null,
        protocol: 'openai',
        providerId: 'p-zai-api-key',
        providerName: 'zai-api-key',
        modelId: gpt4oModelId,
        tierAssigned: null,
        decisionLayer: 'kp-zai-api-key-sibling',
        routingReason: 'api_key sibling on the zai host family',
        provider: {
          baseUrl: ZAI_CODING_PLAN_PRESET.regions[0]!.baseUrl,
          kind: 'api_key',
          billingMode: 'per_token',
          protocol: 'openai_compatible',
        },
        model: {
          externalModelId: 'glm-kp-priced',
          inputPricePer1m: null,
          outputPricePer1m: null,
          isFree: false,
          listedInputPricePer1m: null,
          listedOutputPricePer1m: null,
          listedCacheReadPricePer1m: null,
          listedCacheWritePricePer1m: null,
          listedIsFree: null,
        },
        startedAt: Date.now(),
        requestChars: 0,
      };
      recorder.record(ctx, {
        status: 'success',
        providerUsage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
        outputChars: 0,
      });
      await writer.flush();
      const apiRow = (await port.requestLogs.list(principal)).find(
        (r) => r.decisionLayer === 'kp-zai-api-key-sibling',
      )!;
      noteDispatch(apiRow.id, { kind: 'api_key' });
      expect(apiRow).toMatchObject({
        providerKind: 'api_key',
        priceSource: 'manual', // the catalog row seeded for this suite
        inputPriceSnapshot: 100,
        outputPriceSnapshot: 300,
      });
      expect(apiRow.cost).toBeCloseTo(400, 6); // (100 + 300) per 1M each
    });
  });

  // stop-pricing-subscriptions (task 2.3, design D3/D13): a `custom` provider's billing mode rides the
  // dispatch-time provider row into the recorded price. Real requests through the real proxy,
  // recorder, writer and pricing service against real Postgres, the endpoint served by the stub.
  describe('billing mode (stop-pricing-subscriptions)', () => {
    type BillingRow = Awaited<ReturnType<PersistencePort['requestLogs']['list']>>[number];
    let seq = 0;
    /** The dispatch-time facts of each seeded tier's provider, stated to the closing ledger case. */
    const tierFacts = new Map<string, DispatchFact>();

    /** One custom provider on its OWN fresh row (a breaker is per provider), one model, one tier. */
    async function seedCustomRoute(opts: {
      billingMode: string;
      externalModelId?: string;
      own?: { inputPricePer1m: number; outputPricePer1m: number };
    }): Promise<{ tierKey: string; providerId: string }> {
      seq += 1;
      const provider = await port.providers.insert(principal, {
        name: `cu-${String(seq)}`,
        kind: 'custom',
        protocol: 'openai_compatible',
        baseUrl: 'https://1.1.1.1/v1',
        billingMode: opts.billingMode,
        // A non-local provider is built only with a credential; a plain paste, so the OAuth
        // seam this harness stubs is never reached.
        encryptedCredentials: encryptSecret(serializePlainCredential(PLAIN_KEY), 'c'.repeat(64)),
      });
      const model = await port.models.createForProvider(principal, provider.id, {
        externalModelId: opts.externalModelId ?? `cu-model-${String(seq)}`,
        ...(opts.own ?? {}),
      });
      const tierKey = `cu-tier-${String(seq)}`;
      const tier = await port.tiers.insert(principal, { key: tierKey });
      await port.routingEntries.replaceForTier(principal, tier.id, [model!.id]);
      tierFacts.set(tierKey, {
        kind: 'custom',
        billingMode: opts.billingMode,
        ownPrice: opts.own !== undefined,
      });
      return { tierKey, providerId: provider.id };
    }
    const send = (tierKey: string, stream = false) =>
      request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: tierKey, stream, messages: [{ role: 'user', content: 'hi' }] });
    const logFor = async (tierKey: string): Promise<BillingRow> => {
      await writer.flush();
      const rows = (await port.requestLogs.list(principal)).filter(
        (r) => r.tierAssigned === tierKey,
      );
      expect(rows).toHaveLength(1);
      noteDispatch(rows[0]!.id, tierFacts.get(tierKey)!);
      return rows[0]!;
    };
    const ZERO = {
      inputPriceSnapshot: 0,
      outputPriceSnapshot: 0,
      cacheReadPriceSnapshot: 0,
      cacheWritePriceSnapshot: 0,
      cacheWrite1hPriceSnapshot: 0,
    };

    beforeEach(() => {
      customConfigs.length = 0;
    });

    it('a flat-rate custom request records included, kind custom, zero snapshots and a zero cost (not NULL)', async () => {
      const { tierKey } = await seedCustomRoute({ billingMode: 'flat_rate' });
      expect((await send(tierKey)).status).toBe(200);
      expect(customConfigs).toHaveLength(1); // dispatched to the custom provider
      const row = await logFor(tierKey);
      expect(row).toMatchObject({
        status: 'success',
        providerKind: 'custom',
        priceSource: 'included',
        priceVersionId: null,
        cost: 0,
        billed: true,
        ...ZERO,
      });
      expect(row.inputTokens).toBeGreaterThan(0); // real usage, priced at a known zero
    });

    it('a free custom request records provider, kind custom, zero snapshots and a zero cost', async () => {
      const { tierKey } = await seedCustomRoute({ billingMode: 'free' });
      expect((await send(tierKey)).status).toBe(200);
      const row = await logFor(tierKey);
      expect(row).toMatchObject({
        status: 'success',
        providerKind: 'custom',
        priceSource: 'provider',
        cost: 0,
        ...ZERO,
      });
    });

    it('a model with its own price on a flat-rate or free provider records model: the explicit statement wins', async () => {
      for (const billingMode of ['flat_rate', 'free']) {
        const { tierKey } = await seedCustomRoute({
          billingMode,
          own: { inputPricePer1m: 100, outputPricePer1m: 300 },
        });
        expect((await send(tierKey)).status).toBe(200);
        const row = await logFor(tierKey);
        expect(row).toMatchObject({
          providerKind: 'custom',
          priceSource: 'model',
          inputPriceSnapshot: 100,
          outputPriceSnapshot: 300,
        });
        // The stub reports 3 prompt and 2 completion tokens: (3 x 100 + 2 x 300) / 1e6.
        expect(row.cost).toBeCloseTo(0.0009, 9);
      }
    });

    it('a per-token custom provider (the default, and an unrecognised stored value) still records an unknown cost', async () => {
      for (const billingMode of ['per_token', 'bogus']) {
        const { tierKey } = await seedCustomRoute({ billingMode });
        expect((await send(tierKey)).status).toBe(200);
        const row = await logFor(tierKey);
        expect(row).toMatchObject({
          providerKind: 'custom',
          priceSource: null,
          cost: null,
          inputPriceSnapshot: null,
        });
      }
    });

    it('is written from the DISPATCH-TIME provider row: a mode edited while the request is in flight changes nothing', async () => {
      const reg = app.get(InflightRegistry);
      const waitFor = async (cond: () => Promise<boolean>, ms = 4_000): Promise<boolean> => {
        const deadline = Date.now() + ms;
        for (;;) {
          if (await cond()) return true;
          if (Date.now() > deadline) return false;
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      // `oai-slowtail` commits at once then finishes ~400ms later: a window in which the
      // provider is edited AFTER dispatch and BEFORE the row is written.
      const cases: [from: string, to: string, expected: Record<string, unknown>][] = [
        ['flat_rate', 'per_token', { priceSource: 'included', cost: 0, ...ZERO }],
        ['free', 'flat_rate', { priceSource: 'provider', cost: 0, ...ZERO }],
        ['per_token', 'flat_rate', { priceSource: null, cost: null }],
      ];
      for (const [from, to, expected] of cases) {
        const { tierKey, providerId } = await seedCustomRoute({
          billingMode: from,
          externalModelId: `cu-slowtail-${from}-${to}`,
        });
        const pending = send(tierKey, true).then((r) => r);
        expect(await waitFor(async () => (await reg.list(principal)).items.length === 1)).toBe(
          true,
        );
        await pool.query(`UPDATE provider SET billing_mode = $2 WHERE id = $1`, [providerId, to]);
        expect((await pending).status).toBe(200);
        const row = await logFor(tierKey);
        expect(row).toMatchObject({ status: 'success', providerKind: 'custom', ...expected });
        // The edit really landed: the stored mode is the NEW one, the row the OLD one.
        const stored = await pool.query<{ billing_mode: string }>(
          `SELECT billing_mode FROM provider WHERE id = $1`,
          [providerId],
        );
        expect(stored.rows[0]!.billing_mode).toBe(to);
        // And the NEXT request, dispatched after the edit, is priced by the new mode.
        expect((await send(tierKey, true)).status).toBe(200);
        await writer.flush();
        const next = (await port.requestLogs.list(principal)).filter(
          (r) => r.tierAssigned === tierKey && r.id !== row.id,
        );
        expect(next).toHaveLength(1);
        expect(next[0]!.priceSource).toBe(to === 'flat_rate' ? 'included' : null);
        noteDispatch(next[0]!.id, { kind: 'custom', billingMode: to });
      }
    });
  });

  // stop-pricing-subscriptions (task 1.5, design D1/D2/D3/D13): the recorder wiring of the two zero
  // sources, through the real proxy, recorder, writer and pricing service against real Postgres, the
  // upstream served by the stub. A plan row is a KNOWN zero (`included`) against zero snapshots, for
  // every usage shape (cached Anthropic reads and writes, estimated usage), on both ledgers, and it
  // follows the DISPATCH-TIME provider, never the providers table at write time.
  describe('plan-served rows (stop-pricing-subscriptions task 1.5)', () => {
    type PlanRow = Awaited<ReturnType<PersistencePort['requestLogs']['list']>>[number];
    type Kind = 'subscription' | 'custom' | 'api_key';
    type Protocol = 'openai_compatible' | 'anthropic_compatible';
    let seq = 0;

    /** One provider on its OWN fresh row (a breaker is per provider), one model, one tier. The base
     * URL is a public IP literal (no DNS), so the SSRF gate passes and the factory serves the stub. */
    async function seedRoute(opts: {
      kind: Kind;
      protocol?: Protocol;
      billingMode?: string;
      externalModelId?: string;
      own?: { inputPricePer1m: number; outputPricePer1m: number };
    }): Promise<{ tierKey: string; providerId: string }> {
      seq += 1;
      const provider = await port.providers.insert(principal, {
        name: `pl-${String(seq)}`,
        kind: opts.kind,
        protocol: opts.protocol ?? 'openai_compatible',
        baseUrl: 'https://1.1.1.1/v1',
        ...(opts.billingMode !== undefined ? { billingMode: opts.billingMode } : {}),
        encryptedCredentials: encryptSecret(serializePlainCredential(PLAIN_KEY), 'c'.repeat(64)),
      });
      const model = await port.models.createForProvider(principal, provider.id, {
        externalModelId: opts.externalModelId ?? `pl-model-${String(seq)}`,
        ...(opts.own ?? {}),
      });
      const tierKey = `pl-tier-${String(seq)}`;
      const tier = await port.tiers.insert(principal, { key: tierKey });
      await port.routingEntries.replaceForTier(principal, tier.id, [model!.id]);
      return { tierKey, providerId: provider.id };
    }
    const send = (tierKey: string, stream = false) =>
      request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: tierKey, stream, messages: [{ role: 'user', content: 'hi' }] });
    const rowsFor = async (tierKey: string): Promise<PlanRow[]> => {
      await writer.flush();
      return (await port.requestLogs.list(principal)).filter((r) => r.tierAssigned === tierKey);
    };
    const logFor = async (tierKey: string, fact: DispatchFact): Promise<PlanRow> => {
      const rows = await rowsFor(tierKey);
      expect(rows).toHaveLength(1);
      noteDispatch(rows[0]!.id, fact);
      return rows[0]!;
    };
    const INCLUDED = {
      status: 'success',
      priceSource: 'included',
      priceVersionId: null,
      cost: 0,
      billed: true,
      ...ZERO_SNAPSHOTS,
    } as const;

    it('a served subscription request records included, cost 0 (not NULL) and zero snapshots, streamed or not', async () => {
      for (const stream of [false, true]) {
        const { tierKey } = await seedRoute({ kind: 'subscription' });
        expect((await send(tierKey, stream)).status).toBe(200);
        const row = await logFor(tierKey, { kind: 'subscription' });
        expect(row).toMatchObject({ ...INCLUDED, providerKind: 'subscription' });
        // The OpenAI-shaped stub reports usage on the buffered call only, so the streamed row's
        // tokens are an ESTIMATE: the flag is kept and the cost is still a known zero.
        expect(row.usageEstimated).toBe(stream);
        expect(row.inputTokens).toBeGreaterThan(0);
      }
    });

    it('a cached request on the Anthropic protocol costs 0, never NULL, with the 1-hour split kept', async () => {
      for (const stream of [false, true]) {
        const { tierKey } = await seedRoute({
          kind: 'subscription',
          protocol: 'anthropic_compatible',
          externalModelId: 'claude-cached-plan',
        });
        expect((await send(tierKey, stream)).status).toBe(200);
        const row = await logFor(tierKey, { kind: 'subscription' });
        expect(row).toMatchObject({
          ...INCLUDED,
          providerKind: 'subscription',
          usageEstimated: false, // the upstream reported its own usage, cache split included
          cacheReadTokens: 4000,
          cacheWriteTokens: 248,
          cacheWrite1hTokens: 100,
        });
      }
    });

    it('the same cached usage on a per-token custom provider with only a model-own pair is an unknown cost (the trap the zeros avoid)', async () => {
      const { tierKey } = await seedRoute({
        kind: 'custom',
        protocol: 'anthropic_compatible',
        externalModelId: 'claude-cached-own',
        own: { inputPricePer1m: 3, outputPricePer1m: 15 },
      });
      expect((await send(tierKey)).status).toBe(200);
      const row = await logFor(tierKey, { kind: 'custom', ownPrice: true });
      expect(row).toMatchObject({
        providerKind: 'custom',
        priceSource: 'model',
        cacheReadTokens: 4000,
        cacheWriteTokens: 248,
        cacheReadPriceSnapshot: null,
        cost: null, // cache tokens with no cache rate: unknown, never understated
      });
    });

    it('cached and estimated usage on a flat-rate or free custom provider costs 0 on the Anthropic protocol too', async () => {
      const expected = { flat_rate: 'included', free: 'provider' } as const;
      for (const billingMode of ['flat_rate', 'free'] as const) {
        for (const stream of [false, true]) {
          const { tierKey } = await seedRoute({
            kind: 'custom',
            protocol: 'anthropic_compatible',
            billingMode,
            externalModelId: 'claude-cached-custom',
          });
          expect((await send(tierKey, stream)).status).toBe(200);
          const row = await logFor(tierKey, { kind: 'custom', billingMode });
          expect(row).toMatchObject({
            providerKind: 'custom',
            priceSource: expected[billingMode],
            cost: 0,
            cacheReadTokens: 4000,
            cacheWrite1hTokens: 100,
            ...ZERO_SNAPSHOTS,
          });
        }
      }
    });

    // A cascade's superseded cheap leg is a `request_attempt` row priced by the same writer from the
    // same kind of context. Driven through the recorder (the real cascade is proved end to end in
    // `cascade-routing`, where the structural router and the cascade router are live).
    describe('a cascade attempt', () => {
      type CtxOpts = {
        kind: Kind;
        billingMode?: string;
        own?: { input: number; output: number };
        baseUrl?: string;
        protocol?: Protocol;
        layer: string;
      };
      const ctxOf = (o: CtxOpts): RecordingContext => ({
        principal,
        requestId: randomUUID(),
        agentId: null,
        protocol: 'openai',
        providerId: `p-${o.layer}`,
        providerName: `provider-${o.layer}`,
        modelId: gpt4oModelId,
        tierAssigned: o.layer,
        decisionLayer: o.layer,
        routingReason: `cascade attempt e2e ${o.layer}`,
        provider: {
          baseUrl: o.baseUrl ?? 'https://1.1.1.1/v1',
          kind: o.kind,
          billingMode: o.billingMode ?? 'per_token',
          protocol: o.protocol ?? 'openai_compatible',
        },
        model: {
          externalModelId: 'cascade-plan-e2e',
          inputPricePer1m: o.own?.input ?? null,
          outputPricePer1m: o.own?.output ?? null,
          isFree: false,
          listedInputPricePer1m: null,
          listedOutputPricePer1m: null,
          listedCacheReadPricePer1m: null,
          listedCacheWritePricePer1m: null,
          listedIsFree: null,
        },
        startedAt: Date.now(),
        requestChars: 0,
      });
      const CACHED = {
        inputTokens: 2048,
        outputTokens: 503,
        cacheReadTokens: 1800,
        cacheWriteTokens: 248,
        cacheWrite1hTokens: 100,
      };

      it('records the same zero as its parent row would, on both ledgers, each with its own kind', async () => {
        // [the cheap leg's provider, the source it must record, whether the write rate trap applies]
        const cheapLegs: [CtxOpts, DispatchFact, string | null][] = [
          [{ kind: 'subscription', layer: 'ca-sub' }, { kind: 'subscription' }, 'included'],
          [
            { kind: 'subscription', protocol: 'anthropic_compatible', layer: 'ca-sub-ant' },
            { kind: 'subscription' },
            'included',
          ],
          [
            { kind: 'custom', billingMode: 'flat_rate', layer: 'ca-flat' },
            { kind: 'custom', billingMode: 'flat_rate' },
            'included',
          ],
          [
            { kind: 'custom', billingMode: 'free', layer: 'ca-free' },
            { kind: 'custom', billingMode: 'free' },
            'provider',
          ],
          [
            {
              kind: 'custom',
              billingMode: 'flat_rate',
              own: { input: 2, output: 10 },
              layer: 'ca-flat-own',
            },
            { kind: 'custom', billingMode: 'flat_rate', ownPrice: true },
            'model',
          ],
          // Controls: the parents' own kind, and a metered one, are never a plan label.
          [{ kind: 'api_key', layer: 'ca-api' }, { kind: 'api_key' }, null],
        ];
        for (const [cheap, fact, source] of cheapLegs) {
          // The strong leg that finally served: a metered `api_key` provider (an unknown host, so an
          // unknown cost), whose parent row records its OWN kind beside the cheap leg's.
          const parentCtx = ctxOf({ kind: 'api_key', layer: `${cheap.layer}-parent` });
          const parentId = recorder.record(parentCtx, {
            status: 'success',
            escalated: true,
            providerUsage: { inputTokens: 5, outputTokens: 4 },
            outputChars: 0,
          });
          recorder.recordAttempt(
            parentId,
            ctxOf(cheap),
            { status: 'success', providerUsage: CACHED, outputChars: 0 },
            0,
          );
          await writer.flush();
          const parent = (await port.requestLogs.list(principal)).find((r) => r.id === parentId)!;
          const attempts = await port.requestAttempts.listForRequest(principal, parentId);
          expect(attempts).toHaveLength(1);
          const attempt = attempts[0]!;
          noteDispatch(parent.id, { kind: 'api_key' });
          noteDispatch(attempt.id, fact);

          // Each row records its OWN serving provider's kind.
          expect(parent).toMatchObject({ providerKind: 'api_key', priceSource: null, cost: null });
          expect(attempt.providerKind).toBe(cheap.kind);
          expect(attempt.priceSource).toBe(source);
          if (source === 'included' || source === 'provider') {
            // Cost 0 (not NULL) against zero snapshots, though the attempt reports cached reads
            // and a 1-hour write on a protocol whose catalog rate would be an unknown cost.
            expect(attempt).toMatchObject({
              cost: 0,
              priceVersionId: null,
              cacheReadTokens: 1800,
              cacheWrite1hTokens: 100,
              ...ZERO_SNAPSHOTS,
            });
          } else if (source === 'model') {
            expect(attempt.cost).toBeNull(); // own pair, no cache rates: unknown, never a plan zero
          }
        }
      });
    });

    // Design D3: the row is written from the dispatch-time provider row, never re-read. The edit is
    // made by SQL while the request is in flight (a stream that has committed and finishes ~400 ms
    // later), so it lands after dispatch and before the row is written. Lane B's billing-mode
    // describe edits the billing mode alone; here the KIND changes too.
    it('is written from the DISPATCH-TIME kind and billing mode: editing both while a request is in flight changes nothing', async () => {
      const reg = app.get(InflightRegistry);
      const waitFor = async (cond: () => Promise<boolean>, ms = 4_000): Promise<boolean> => {
        const deadline = Date.now() + ms;
        for (;;) {
          if (await cond()) return true;
          if (Date.now() > deadline) return false;
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      type Edit = { kind: Kind; billingMode: string };
      interface FlightCase {
        readonly name: string;
        readonly from: { kind: Kind; billingMode?: string };
        readonly to: Edit;
        /** What the row written for the in-flight request must hold, from the FROM values. */
        readonly flight: Record<string, unknown>;
        readonly flightFact: DispatchFact;
        /** What the NEXT request, dispatched after the edit, holds, from the TO values. */
        readonly next: Record<string, unknown>;
        readonly nextFact: DispatchFact;
      }
      const cases: FlightCase[] = [
        {
          name: 'a subscription provider edited to api_key',
          from: { kind: 'subscription' },
          to: { kind: 'api_key', billingMode: 'per_token' },
          flight: {
            providerKind: 'subscription',
            priceSource: 'included',
            cost: 0,
            ...ZERO_SNAPSHOTS,
          },
          flightFact: { kind: 'subscription' },
          next: {
            providerKind: 'api_key',
            priceSource: null,
            cost: null,
            inputPriceSnapshot: null,
          },
          nextFact: { kind: 'api_key' },
        },
        {
          name: 'a flat-rate custom provider edited to api_key (its mode reset, as the service does)',
          from: { kind: 'custom', billingMode: 'flat_rate' },
          to: { kind: 'api_key', billingMode: 'per_token' },
          flight: { providerKind: 'custom', priceSource: 'included', cost: 0, ...ZERO_SNAPSHOTS },
          flightFact: { kind: 'custom', billingMode: 'flat_rate' },
          next: { providerKind: 'api_key', priceSource: null, cost: null },
          nextFact: { kind: 'api_key' },
        },
        {
          name: 'a free-billed custom provider edited to subscription',
          from: { kind: 'custom', billingMode: 'free' },
          to: { kind: 'subscription', billingMode: 'per_token' },
          flight: { providerKind: 'custom', priceSource: 'provider', cost: 0, ...ZERO_SNAPSHOTS },
          flightFact: { kind: 'custom', billingMode: 'free' },
          next: {
            providerKind: 'subscription',
            priceSource: 'included',
            cost: 0,
            ...ZERO_SNAPSHOTS,
          },
          nextFact: { kind: 'subscription' },
        },
        {
          // The reverse trap: a metered row must never be recorded as a plan one by a late edit.
          name: 'a per-token custom provider edited to subscription',
          from: { kind: 'custom', billingMode: 'per_token' },
          to: { kind: 'subscription', billingMode: 'per_token' },
          flight: {
            providerKind: 'custom',
            priceSource: null,
            cost: null,
            inputPriceSnapshot: null,
          },
          flightFact: { kind: 'custom', billingMode: 'per_token' },
          next: {
            providerKind: 'subscription',
            priceSource: 'included',
            cost: 0,
            ...ZERO_SNAPSHOTS,
          },
          nextFact: { kind: 'subscription' },
        },
      ];
      for (const c of cases) {
        try {
          const { tierKey, providerId } = await seedRoute({
            kind: c.from.kind,
            ...(c.from.billingMode !== undefined ? { billingMode: c.from.billingMode } : {}),
            externalModelId: `pl-slowtail-${c.from.kind}-${c.to.kind}-${String(seq)}`,
          });
          // Prove the edit lands between DISPATCH and the row WRITE, rather than assuming it:
          //  - the request is registered in flight (dispatch has happened);
          //  - the edit is committed while the stream is still held by the stub's tail;
          //  - the row is written only after the stream ends, which is when the recorder runs.
          // `reg.list` is read again AFTER the edit and must still show the request in flight,
          // so a 400 ms tail that finished early cannot let the edit slip past the write.
          const pending = send(tierKey, true).then((r) => r);
          expect(await waitFor(async () => (await reg.list(principal)).items.length === 1)).toBe(
            true,
          );
          await pool.query(`UPDATE provider SET kind = $2, billing_mode = $3 WHERE id = $1`, [
            providerId,
            c.to.kind,
            c.to.billingMode,
          ]);
          // The edit is committed and the request has NOT finished: the write is still ahead.
          const committed = await pool.query<{ kind: string; billing_mode: string }>(
            `SELECT kind, billing_mode FROM provider WHERE id = $1`,
            [providerId],
          );
          expect(committed.rows[0]).toEqual({ kind: c.to.kind, billing_mode: c.to.billingMode });
          expect((await reg.list(principal)).items.length).toBe(1);
          expect((await pending).status).toBe(200);
          const flight = await rowsFor(tierKey);
          expect(flight).toHaveLength(1);
          expect(flight[0]).toMatchObject({ status: 'success', ...c.flight });
          noteDispatch(flight[0]!.id, c.flightFact);
          // The edit really landed: the table holds the NEW values, the row the OLD ones.
          const stored = await pool.query<{ kind: string; billing_mode: string }>(
            `SELECT kind, billing_mode FROM provider WHERE id = $1`,
            [providerId],
          );
          expect(stored.rows[0]).toEqual({ kind: c.to.kind, billing_mode: c.to.billingMode });
          // And the NEXT request, dispatched after the edit, follows the new values.
          expect((await send(tierKey, true)).status).toBe(200);
          const all = await rowsFor(tierKey);
          const next = all.filter((r) => r.id !== flight[0]!.id);
          expect(next).toHaveLength(1);
          expect(next[0]).toMatchObject({ status: 'success', ...c.next });
          noteDispatch(next[0]!.id, c.nextFact);
        } catch (e) {
          throw new Error(`${c.name}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    });
  });

  it('a log-write failure never fails the request or throws', async () => {
    const spy = jest
      .spyOn(port.requestLogs, 'insertMany')
      .mockRejectedValue(new Error('db unavailable'));
    try {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send({ model: 'gpt-4o', messages: [] });
      expect(res.status).toBe(200); // request unaffected
      await expect(writer.flush()).resolves.toBeUndefined(); // writer isolates the failure
    } finally {
      spy.mockRestore();
    }
  });

  it('tenant isolation: another tenant cannot read these logs', async () => {
    const otherId = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'o', $1, true) RETURNING id`,
        [`other-${Date.now()}@rl.test`],
      )
    ).rows[0]!.id;
    try {
      expect(await port.requestLogs.list(userPrincipal(otherId))).toHaveLength(0);
    } finally {
      await pool.query('DELETE FROM "user" WHERE id = $1', [otherId]);
    }
  });
  // stop-pricing-subscriptions task 1.6 (invariant 4; `request-logging` "Rows recorded before the
  // change are never rewritten"): the rows a subscription provider recorded BEFORE this change keep
  // their catalog snapshot, source and cost, and a legacy NULL cost stays NULL. They belong to a
  // SECOND tenant so the iff scan below (the main user's rows) is not asked about them. "Running the
  // upgraded code" is everything this change added around such rows: new plan traffic written beside
  // them, a provider kind edited back and forth, a catalog append and a re-seed, the boot-time
  // migration runner re-run, and every read the dashboard makes. The guard is the byte-identical
  // compare. It covers the RUNTIME paths only: the legacy rows are inserted after the app has booted
  // and applied every migration, so no migration FILE ever sees them here. A migration file that
  // rewrote legacy rows is guarded where the rows exist before the migration runs: the
  // `provider.billing_mode migration` describe in `test/migrations.e2e-spec.ts` seeds a catalog-priced
  // and a NULL-cost subscription row and attempt, applies the migration over them on a scratch
  // database and compares every ledger row afterwards (the only migration this change adds).
  describe('legacy subscription rows are never rewritten (stop-pricing-subscriptions task 1.6)', () => {
    const FROM = new Date('2026-02-10T00:00:00.000Z');
    const TO = new Date('2026-02-11T00:00:00.000Z');
    const AT = '2026-02-10T12:00:00.000Z';
    const LEGACY_KEY = 'zai:glm-legacy-immutable';
    let otherId: string;
    let other: Principal;
    let otherKey: string;
    let providerId: string;
    let legacyModelId: string;
    let tierKey: string;
    const ids = {
      priced: `legacy-priced-${randomUUID()}`,
      nullCost: `legacy-null-${randomUUID()}`,
      apiKey: `legacy-apikey-${randomUUID()}`,
      attempt: `legacy-attempt-${randomUUID()}`,
      nullAttempt: `legacy-null-attempt-${randomUUID()}`,
    };

    /** The whole of every legacy row, as the database stores it: one JSON text per row, so a rewrite
     * of ANY column (not just the ones named here) shows as a different string. */
    const legacyRows = async (): Promise<{ logs: string[]; attempts: string[] }> => {
      const logs = await pool.query<{ j: string }>(
        `SELECT to_jsonb(r)::text AS j FROM request_log r WHERE r.id = ANY($1::text[]) ORDER BY r.id`,
        [[ids.priced, ids.nullCost, ids.apiKey]],
      );
      const attempts = await pool.query<{ j: string }>(
        `SELECT to_jsonb(r)::text AS j FROM request_attempt r WHERE r.id = ANY($1::text[]) ORDER BY r.id`,
        [[ids.attempt, ids.nullAttempt]],
      );
      return { logs: logs.rows.map((r) => r.j), attempts: attempts.rows.map((r) => r.j) };
    };
    const totals = async (
      from: Date,
      to: Date,
    ): Promise<{
      subscriptionSpend: number;
      cashSpend: number;
      spend: number;
      unknownSpend: number;
      cashMicros: number;
      notionalMicros: number;
    }> => {
      const summary = await port.analytics.summary(other, { from, to });
      const reader = app.get<BudgetReader>(BUDGET_READER);
      return {
        subscriptionSpend: summary.subscriptionSpend,
        cashSpend: summary.cashSpend,
        spend: summary.spend,
        unknownSpend: summary.unknownSpend,
        cashMicros: (await reader.spendMicrosFor(otherId, null, from, to, 'cash')).micros,
        notionalMicros: (await reader.spendMicrosFor(otherId, null, from, to, 'notional')).micros,
      };
    };

    beforeAll(async () => {
      otherId = (
        await pool.query<{ id: string }>(
          `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'legacy', $1, true) RETURNING id`,
          [`legacy-${Date.now()}@rl.test`],
        )
      ).rows[0]!.id;
      other = userPrincipal(otherId);
      const minted = mintAgentKey(HMAC);
      await pool.query(
        `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
         VALUES (gen_random_uuid(), $1, 'legacy-agent', $2, $3, 'curl')`,
        [otherId, minted.hash, minted.prefix],
      );
      otherKey = minted.key;
      const provider = await port.providers.insert(other, {
        name: 'legacy-plan',
        kind: 'subscription',
        protocol: 'openai_compatible',
        baseUrl: 'https://1.1.1.1/v1',
        encryptedCredentials: encryptSecret(serializePlainCredential(PLAIN_KEY), 'c'.repeat(64)),
      });
      providerId = provider.id;
      const model = await port.models.createForProvider(other, provider.id, {
        externalModelId: 'glm-legacy-immutable',
      });
      legacyModelId = model!.id;
      tierKey = `legacy-tier-${randomUUID().slice(0, 8)}`;
      const tier = await port.tiers.insert(other, { key: tierKey });
      await port.routingEntries.replaceForTier(other, tier.id, [model!.id]);
      // The legacy catalog row the old code snapshotted from (a real bundled version id).
      const versionId = (
        await pool.query<{ id: string }>(
          `SELECT id FROM model_price WHERE source = 'bundled' LIMIT 1`,
        )
      ).rows[0]!.id;
      const cols = `id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
         duration_ms, status, created_at, provider_kind, cost, price_source, price_version_id,
         input_price_snapshot, output_price_snapshot, cache_read_price_snapshot,
         cache_write_price_snapshot, cache_write_1h_price_snapshot`;
      const log = (
        id: string,
        kind: string,
        cost: number | null,
        source: string | null,
        snaps: (number | null)[],
      ): Promise<unknown> =>
        pool.query(
          `INSERT INTO request_log (${cols}) VALUES ($1, $2, 'explicit', 'explicit model', 1000, 500,
             250, 'success', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [id, otherId, AT, kind, cost, source, source === null ? null : versionId, ...snaps],
        );
      // 1. the headline legacy row: a subscription request priced from the catalog (source bundled,
      //    cost above 0, five real snapshots).
      await log(ids.priced, 'subscription', 0.5, 'bundled', [3, 15, 0.3, 3.75, 6]);
      // 2. a legacy NULL-cost subscription row: nothing could be priced, so cost and source are NULL.
      await log(ids.nullCost, 'subscription', null, null, [null, null, null, null, null]);
      // 3. a legacy metered row: cash that must stay cash.
      await log(ids.apiKey, 'api_key', 1.25, 'bundled', [2.5, 10, 0.25, 3.125, 5]);
      const attemptCols = `id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
         status, created_at, provider_kind, cost, price_source, price_version_id,
         input_price_snapshot, output_price_snapshot, cache_read_price_snapshot,
         cache_write_price_snapshot, cache_write_1h_price_snapshot`;
      // 4. a legacy superseded cascade attempt on a subscription provider, priced from the catalog.
      await pool.query(
        `INSERT INTO request_attempt (${attemptCols}) VALUES ($1, $2, $3, 0, 400, 200, 'success', $4,
           'subscription', 0.25, 'bundled', $5, 3, 15, 0.3, 3.75, 6)`,
        [ids.attempt, ids.priced, otherId, AT, versionId],
      );
      // 5. a legacy NULL-cost attempt.
      await pool.query(
        `INSERT INTO request_attempt (id, request_log_id, owner_user_id, attempt_index, input_tokens,
           output_tokens, status, created_at, provider_kind)
         VALUES ($1, $2, $3, 1, 10, 5, 'success', $4, 'subscription')`,
        [ids.nullAttempt, ids.nullCost, otherId, AT],
      );
    });

    afterAll(async () => {
      await pool.query('DELETE FROM "user" WHERE id = $1', [otherId]);
      await pool.query(`DELETE FROM model_price WHERE model_key = $1`, [LEGACY_KEY]);
    });

    it('keeps both legacy subscription rows, the legacy attempts and the closed-range totals byte-identical across everything the upgraded code does', async () => {
      const rowsBefore = await legacyRows();
      expect(rowsBefore.logs).toHaveLength(3);
      expect(rowsBefore.attempts).toHaveLength(2);
      // The fixtures are what they claim: a catalog-priced subscription row and a NULL-cost one.
      const [nullCost, priced] = await Promise.all([
        port.requestLogs.findById(other, ids.nullCost),
        port.requestLogs.findById(other, ids.priced),
      ]);
      expect(priced).toMatchObject({
        providerKind: 'subscription',
        priceSource: 'bundled',
        cost: 0.5,
        inputPriceSnapshot: 3,
      });
      expect(nullCost).toMatchObject({
        providerKind: 'subscription',
        priceSource: null,
        cost: null,
        inputPriceSnapshot: null,
      });
      const before = await totals(FROM, TO);
      // The headline figure: 0.5 (row) + 0.25 (attempt) of subscription money, 1.25 of cash.
      expect(before.subscriptionSpend).toBeCloseTo(0.75, 9);
      expect(before.cashSpend).toBeCloseTo(1.25, 9);
      expect(before.notionalMicros).toBeGreaterThan(0);

      // 1. new plan traffic written BESIDE the legacy rows, buffered and streamed.
      for (const stream of [false, true]) {
        const res = await request(server)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${otherKey}`)
          .send({ model: tierKey, stream, messages: [{ role: 'user', content: 'hi' }] });
        expect(res.status).toBe(200);
      }
      await writer.flush();
      const fresh = (await port.requestLogs.list(other)).filter((r) => r.tierAssigned === tierKey);
      expect(fresh).toHaveLength(2);
      for (const r of fresh) {
        expect(r).toMatchObject({ providerKind: 'subscription', priceSource: 'included', cost: 0 });
      }
      // 1b. a new cascade attempt on the same plan provider, written beside the legacy attempts.
      const ctx: RecordingContext = {
        principal: other,
        requestId: randomUUID(),
        agentId: null,
        protocol: 'openai',
        providerId,
        providerName: 'legacy-plan',
        modelId: legacyModelId,
        tierAssigned: tierKey,
        decisionLayer: 'cascade',
        routingReason: 'legacy immutability e2e',
        provider: {
          baseUrl: 'https://1.1.1.1/v1',
          kind: 'subscription',
          billingMode: 'per_token',
          protocol: 'openai_compatible',
        },
        model: {
          externalModelId: 'glm-legacy-immutable',
          inputPricePer1m: null,
          outputPricePer1m: null,
          isFree: false,
          listedInputPricePer1m: null,
          listedOutputPricePer1m: null,
          listedCacheReadPricePer1m: null,
          listedCacheWritePricePer1m: null,
          listedIsFree: null,
        },
        startedAt: Date.now(),
        requestChars: 0,
      };
      const parentId = recorder.record(ctx, {
        status: 'success',
        escalated: true,
        providerUsage: { inputTokens: 5, outputTokens: 4 },
        outputChars: 0,
      });
      recorder.recordAttempt(
        parentId,
        ctx,
        { status: 'success', providerUsage: { inputTokens: 50, outputTokens: 20 }, outputChars: 0 },
        0,
      );
      await writer.flush();
      expect(await port.requestAttempts.listForRequest(other, parentId)).toMatchObject([
        { providerKind: 'subscription', priceSource: 'included', cost: 0 },
      ]);
      // 2. the provider's kind edited away and back (a row never re-reads it after the fact).
      for (const kind of ['api_key', 'custom', 'subscription']) {
        await pool.query(`UPDATE provider SET kind = $2 WHERE id = $1`, [providerId, kind]);
        await writer.flush();
      }
      // 3. a catalog append for a model key of the same family, and the boot seed re-applied.
      await pricing.override(
        LEGACY_KEY,
        { inputPricePer1m: 999, outputPricePer1m: 999 },
        new Date(),
      );
      await pricing.seed();
      // 4. the boot-time migration runner re-run over the already-migrated database. Every journal
      //    entry is recorded, so this applies nothing: it proves the RUNNER itself writes no ledger
      //    row, not that a migration file would not (see the describe's header).
      await runMigrations(drizzle(pool));
      // 5. every read a dashboard makes over those rows.
      await port.requestLogs.list(other);
      await port.requestAttempts.listForRequest(other, ids.priced);
      await port.analytics.summary(other, { from: FROM, to: TO });
      await port.analytics.summary(other, {
        from: new Date(0),
        to: new Date(Date.now() + 3_600_000),
      });

      const rowsAfter = await legacyRows();
      expect(rowsAfter.logs).toEqual(rowsBefore.logs); // every column of every legacy row
      expect(rowsAfter.attempts).toEqual(rowsBefore.attempts);
      expect(await totals(FROM, TO)).toEqual(before); // the same closed range, the same sums
      // The new plan rows add exactly nothing to the subscription total either: a range reaching
      // now still reads the legacy 0.75 (its extra rows are zero, not an API-equivalent figure).
      const open = await totals(FROM, new Date(Date.now() + 3_600_000));
      expect(open.subscriptionSpend).toBeCloseTo(before.subscriptionSpend, 9);
      expect(open.cashSpend).toBeCloseTo(before.cashSpend, 9);
      expect(open.notionalMicros).toBe(before.notionalMicros);
    });
  });

  // stop-pricing-subscriptions task 1.5 (design D3, D13; `request-logging` "The two zero sources pair
  // with the dispatch-time provider"): over EVERY row this file wrote to either ledger, in every
  // describe above, `price_source = 'included'` holds IF AND ONLY IF the dispatch-time provider was a
  // `subscription`, or a `custom` provider billed `flat_rate` whose model had no price of its own;
  // `provider` iff a `custom` one billed `free` with none. Placed last, so it reads the whole run.
  it('every ledger row written here pairs its price source with the dispatch-time provider (the iff rule)', async () => {
    await writer.flush();
    const { rows } = await pool.query<{
      ledger: string;
      id: string;
      provider_kind: string | null;
      price_source: string | null;
      cost: number | null;
      price_version_id: string | null;
      snapshots: (number | null)[];
    }>(
      `SELECT 'log' AS ledger, id, provider_kind, price_source, cost, price_version_id,
              ARRAY[input_price_snapshot, output_price_snapshot, cache_read_price_snapshot,
                    cache_write_price_snapshot, cache_write_1h_price_snapshot] AS snapshots
         FROM request_log WHERE owner_user_id = $1
       UNION ALL
       SELECT 'attempt', id, provider_kind, price_source, cost, price_version_id,
              ARRAY[input_price_snapshot, output_price_snapshot, cache_read_price_snapshot,
                    cache_write_price_snapshot, cache_write_1h_price_snapshot]
         FROM request_attempt WHERE owner_user_id = $1`,
      [userId],
    );
    expect(rows.length).toBeGreaterThan(60);
    const PLAN = ['included', 'provider'];
    const seen = new Set<string>();
    // Jest's `expect` takes no message, so every violation is collected with the row it names and the
    // list asserted empty once: the failure output then lists the offending rows, not one assertion.
    const bad: string[] = [];
    const check = (ok: boolean, where: string, rule: string): void => {
      if (!ok) bad.push(`${where}: ${rule}`);
    };
    let plan = 0;
    let stated = 0;
    for (const r of rows) {
      const where = `${r.ledger} ${r.id} (${String(r.provider_kind)} / ${String(r.price_source)})`;
      seen.add(r.id);
      const isPlan = PLAN.includes(r.price_source ?? '');
      // For EVERY row, stated or not, the pairing is structural: a plan label only ever sits beside
      // a plan-capable kind; the metered and local kinds never carry one; and every row written
      // since the change by a subscription provider is `included`.
      if (r.price_source === 'included') {
        check(
          r.provider_kind === 'subscription' || r.provider_kind === 'custom',
          where,
          'included needs a plan-capable kind',
        );
      }
      if (r.price_source === 'provider')
        check(r.provider_kind === 'custom', where, 'provider needs a custom kind');
      if (r.provider_kind === 'subscription')
        check(r.price_source === 'included', where, 'a subscription row is included');
      if (r.provider_kind === 'api_key' || r.provider_kind === 'local') {
        check(!isPlan, where, 'a metered or local row never carries a plan label');
      }
      // A plan label is a KNOWN zero: cost 0 and five zero snapshots, never NULL, no catalog version.
      if (isPlan) {
        plan += 1;
        check(r.cost === 0, where, 'plan cost is 0');
        check(
          JSON.stringify(r.snapshots) === JSON.stringify([0, 0, 0, 0, 0]),
          where,
          'five zero snapshots',
        );
        check(r.price_version_id === null, where, 'no catalog version');
      }
      // The rows a test stated the dispatch-time facts of obey the iff rule exactly, both ways.
      const fact = dispatchFacts.get(r.id);
      if (fact === undefined) continue;
      stated += 1;
      const ruled = ruledSource(fact);
      check(r.provider_kind === fact.kind, where, `dispatch kind was ${fact.kind}`);
      check(
        (r.price_source === 'included') === (ruled === 'included'),
        where,
        `included iff (ruled ${ruled})`,
      );
      check(
        (r.price_source === 'provider') === (ruled === 'provider'),
        where,
        `provider iff (ruled ${ruled})`,
      );
      if (ruled === 'model') check(r.price_source === 'model', where, 'the model own price wins');
    }
    expect(bad).toEqual([]);
    // Not vacuous: every stated row was found on a ledger, and the run wrote plenty of both labels.
    expect([...dispatchFacts.keys()].filter((id) => !seen.has(id))).toEqual([]);
    expect(stated).toBe(dispatchFacts.size);
    expect(stated).toBeGreaterThan(40);
    expect(plan).toBeGreaterThan(25);
  });
});
