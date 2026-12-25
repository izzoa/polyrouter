// Inference-proxy e2e (real Postgres + a local stub upstream). Boots a slim
// module with the REAL AgentApiKeyGuard (which needs only IDENTITY_PORT, not
// better-auth) so agent-key auth is exercised end-to-end.
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  POLYROUTER_USER_AGENT,
  userPrincipal,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import {
  CircuitBreaker,
  InMemoryBreakerStore,
  createProviderAdapter,
} from '@polyrouter/data-plane';
import { startStubUpstream } from './stub-upstream';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { configureApp } from '../../src/app.setup';
import { AgentApiKeyGuard } from '../../src/auth/agent-key.guard';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { ChatCompletionsController } from '../../src/proxy/chat-completions.controller';
import { MessagesController } from '../../src/proxy/messages.controller';
import { ModelsController } from '../../src/proxy/models.controller';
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
import {
  RequestRecorder,
  type RecordOutcome,
  type RecordingContext,
} from '../../src/recording/request-recorder';
import { BodyCaptureService } from '../../src/body-capture/body-capture.service';
import { ObservabilityModule } from '../../src/observability/observability.module';
import { StreamDrainRegistry } from '../../src/proxy/stream-drain.registry';
import { StructuralRouter } from '../../src/proxy/structural/structural-router';
import { WorkloadRouter } from '../../src/proxy/workload/workload-router';
import { CascadeRouter } from '../../src/proxy/cascade/cascade-router';
import { DatabaseModule } from '../../src/database/database.module';
import { SemanticModule } from '../../src/semantic/semantic.module';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/auth/auth.config';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';

const HMAC = 'a'.repeat(64);

interface Tenant {
  principal: Principal;
  userId: string;
  key: string;
  models: Record<string, string>; // externalId -> model id
  /** The provider of the `stopper` chain (record-route-legs), its own so no other
   * test's failures can open its breaker and turn a dispatch into a skip. */
  stopperProviderId: string;
}

/** What the proxy handed the recorder (record-route-legs task 6.2). This suite asserts
 * routing, so the recorder writes nothing; it only keeps the context and the outcome
 * every settled request was recorded with, which is everything the row's provider and
 * model columns, price snapshot, cost and `billed` are computed from. */
const recorded: { ctx: RecordingContext; outcome: RecordOutcome; at: number }[] = [];

/** The `stopper` chain's per-member model-own prices: distinct, so a snapshot taken
 * from the stopping member instead of member 0 would be visible. */
const STOPPER_PRICES = {
  'oai-ratelimit-stop': { inputPricePer1m: 2, outputPricePer1m: 10 },
  'oai-legal-stop': { inputPricePer1m: 7, outputPricePer1m: 70 },
  'oai-after-stop': { inputPricePer1m: 5, outputPricePer1m: 50 },
} as const;

/** The global (NON-tenant) catalog rows the capability ladder is asserted against
 * (honest-model-capabilities). Seeded ONCE, not per tenant: `model_price` has no
 * owner, so a per-tenant insert collides on `(model_key, valid_from)` the moment a
 * second tenant is seeded. The EXACT key describes the first model; only the
 * NATIVE-FAMILY key describes the second, so its entry must come back marked. */
const CATALOG_KEYS = {
  exact: 'openai:gpt-5-described',
  native: 'anthropic:claude-described',
} as const;

async function seedCatalog(port: PersistencePort): Promise<void> {
  const at = new Date('2020-01-01T00:00:00.000Z');
  await port.pricing.insertVersion({
    modelKey: CATALOG_KEYS.exact,
    inputPricePer1m: 1,
    outputPricePer1m: 2,
    contextWindow: 400_000,
    supportsTools: true,
    supportsVision: false, // an ASSERTED negative, distinct from silence
    // supportsReasoning deliberately omitted -> unknown
    source: 'manual',
    validFrom: at,
  });
  await port.pricing.insertVersion({
    modelKey: CATALOG_KEYS.native, // native family only; exact key misses
    inputPricePer1m: 3,
    outputPricePer1m: 15,
    contextWindow: 200_000,
    supportsVision: true,
    source: 'manual',
    validFrom: at,
  });
}

async function seedTenant(
  port: PersistencePort,
  pool: Pool,
  label: string,
  stubUrl: string,
): Promise<Tenant> {
  const userId = (
    await pool.query<{ id: string }>(
      `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
      [label, `${label}-${Date.now()}@proxy.test`],
    )
  ).rows[0]!.id;
  const principal = userPrincipal(userId);
  const openai = await port.providers.insert(principal, {
    name: 'openai-stub',
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: stubUrl,
  });
  const anthropic = await port.providers.insert(principal, {
    name: 'anthropic-stub',
    kind: 'local',
    protocol: 'anthropic_compatible',
    baseUrl: stubUrl,
  });
  // A SECOND provider for the breaker-bound measurement: the breaker is per-provider,
  // so sharing one with the other 402 tests would let their failures pollute the count.
  const dryProvider = await port.providers.insert(principal, {
    name: 'openai-dry',
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: stubUrl,
  });
  const models: Record<string, string> = {};
  const add = async (providerId: string, ext: string): Promise<void> => {
    const m = await port.models.createForProvider(principal, providerId, { externalModelId: ext });
    models[ext] = m!.id;
  };
  await add(openai.id, 'gpt-4o');
  await add(openai.id, 'oai-miderror');
  await add(openai.id, 'oai-srvfail');
  await add(anthropic.id, 'claude-x');
  await add(anthropic.id, 'anthro-miderror');
  await add(anthropic.id, 'anthro-firsterror');
  // fix-4xx-error-taxonomy fixtures
  await add(openai.id, 'oai-nofunds0');
  await add(openai.id, 'oai-nofunds1');
  await add(openai.id, 'oai-modblock');
  await add(openai.id, 'oai-noperm');
  await add(openai.id, 'oai-legal');
  await add(openai.id, 'oai-teapot');
  // fix-bad-request-dead-end fixtures
  await add(openai.id, 'oai-badreq');
  await add(openai.id, 'oai-badreq2');
  await add(openai.id, 'oai-oversized');
  await add(openai.id, `${label}-secret`);
  // add-model-variant-detection fixtures. `variant` is set explicitly here because
  // these rows are created directly (no sync runs in this suite).
  const addVariant = async (providerId: string, ext: string, variant: string): Promise<void> => {
    const m = await port.models.createForProvider(principal, providerId, {
      externalModelId: ext,
      variant,
    });
    models[ext] = m!.id;
  };
  await addVariant(openai.id, 'openai/gpt-6-astra:batch', 'batch');
  await add(openai.id, 'openai/gpt-6-astra');
  await addVariant(openai.id, 'anthropic/claude-opus-5:batch', 'batch'); // orphan twin
  await addVariant(openai.id, 'meta/llama:free', 'free'); // routable variant (control)
  // expand-models-listing: one bare id on TWO providers, so the listing must
  // withhold the bare form and advertise only the two qualified ones.
  await add(openai.id, 'dup-model');
  await add(dryProvider.id, 'dup-model');

  // honest-model-capabilities: the stub's localhost base_url derives NO catalog
  // family, so every fixture above resolves to unknown capabilities — correct,
  // and exactly why two providers with real, derivable hosts are needed to
  // exercise the ladder. Neither is ever dispatched to; they exist to be listed.
  const catalogued = await port.providers.insert(principal, {
    name: 'openai-catalogued',
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.openai.com/v1', // -> family `openai`
  });
  await add(catalogued.id, 'gpt-5-described');
  const aggregator = await port.providers.insert(principal, {
    name: 'openrouter-aggregator',
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1', // -> family `openrouter`
  });
  await add(aggregator.id, 'anthropic/claude-described');

  await port.ensureDefaultTier(principal);
  const tiers = await port.tiers.list(principal);
  const defaultTier = tiers.find((t) => t.key === 'default')!;
  await port.routingEntries.replaceForTier(principal, defaultTier.id, [models['gpt-4o']!]);
  const fast = await port.tiers.insert(principal, { key: 'fast' });
  await port.routingEntries.replaceForTier(principal, fast.id, [models['claude-x']!]);
  // #12 fallback chains: primary 500s, second serves.
  const fb = await port.tiers.insert(principal, { key: 'fallback' });
  await port.routingEntries.replaceForTier(principal, fb.id, [
    models['oai-srvfail']!,
    models['gpt-4o']!,
  ]);
  const mid = await port.tiers.insert(principal, { key: 'midchain' });
  await port.routingEntries.replaceForTier(principal, mid.id, [
    models['anthro-miderror']!,
    models['gpt-4o']!,
  ]);
  // fix-4xx-error-taxonomy tiers. Each is a two-member chain whose FIRST member
  // returns the status under test and whose second would serve — so the test reads
  // the routing decision, not just the label.
  for (const [key, head] of [
    ['nofunds', 'oai-nofunds0'],
    ['modblock', 'oai-modblock'],
    ['noperm', 'oai-noperm'],
    ['legal', 'oai-legal'],
    ['teapot', 'oai-teapot'],
    // fix-bad-request-dead-end: THE reported incident, and the transport bound.
    ['badreqchain', 'oai-badreq'],
    ['oversizedchain', 'oai-oversized'],
  ] as const) {
    const tier = await port.tiers.insert(principal, { key });
    await port.routingEntries.replaceForTier(principal, tier.id, [
      models[head]!,
      models['gpt-4o']!,
    ]);
  }
  // fix-bad-request-dead-end: a chain every member of which 400s. This is the shape
  // whose cost the change DISCLOSES — one upstream call per member — so it is pinned.
  {
    const t = await port.tiers.insert(principal, { key: 'allbadreq' });
    await port.routingEntries.replaceForTier(principal, t.id, [
      models['oai-badreq']!,
      models['oai-badreq2']!,
    ]);
  }
  // A chain whose members ALL sit on the dry provider — nothing can rescue it, so the
  // whole chain exhausts and the client sees the terminal mapping.
  // Five members — the chain maximum — ALL on the isolated dry provider, so one
  // request measures the real dispatch bound against the breaker threshold.
  for (let i = 0; i < 5; i += 1) await add(dryProvider.id, `oai-nofundsx${String(i)}`);
  const bound = await port.tiers.insert(principal, { key: 'drybound' });
  await port.routingEntries.replaceForTier(
    principal,
    bound.id,
    [0, 1, 2, 3, 4].map((i) => models[`oai-nofundsx${String(i)}`]!),
  );
  const dry = await port.tiers.insert(principal, { key: 'alldry' });
  await port.routingEntries.replaceForTier(principal, dry.id, [
    models['oai-nofunds0']!,
    models['oai-nofunds1']!,
  ]);
  await port.tiers.insert(principal, { key: 'empty' }); // no entries
  // clarify-batch-reserved-tier-refusal: every entry reserved for batch, so no synchronous
  // request can be served from it — and, unlike `empty`, it DOES hold models.
  {
    const t = await port.tiers.insert(principal, { key: 'batchonly' });
    await port.routingEntries.replaceForTier(principal, t.id, [
      { modelId: models['gpt-4o']!, mode: 'batch' },
      { modelId: models['claude-x']!, mode: 'batch' },
    ]);
  }
  // add-honest-user-agent: a chain whose first member fails before its first token,
  // so both upstream attempts of one request are recorded by the stub.
  {
    const t = await port.tiers.insert(principal, { key: 'uafallback' });
    await port.routingEntries.replaceForTier(principal, t.id, [
      models['anthro-firsterror']!,
      models['gpt-4o']!,
    ]);
  }

  // record-route-legs: `[429, 451, ok]` on a provider of its own — member 0 fails
  // retryably, member 1's legal denial stops the walk, member 2 is never tried.
  const stopperProvider = await port.providers.insert(principal, {
    name: 'openai-stopper',
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: stubUrl,
  });
  for (const [ext, price] of Object.entries(STOPPER_PRICES)) {
    const m = await port.models.createForProvider(principal, stopperProvider.id, {
      externalModelId: ext,
      ...price,
    });
    models[ext] = m!.id;
  }
  {
    const t = await port.tiers.insert(principal, { key: 'stopper' });
    await port.routingEntries.replaceForTier(
      principal,
      t.id,
      Object.keys(STOPPER_PRICES).map((ext) => models[ext]!),
    );
  }

  const minted = mintAgentKey(HMAC);
  await pool.query(
    `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
     VALUES (gen_random_uuid(), $1, 'agent', $2, $3, 'curl')`,
    [userId, minted.hash, minted.prefix],
  );
  return {
    principal,
    userId,
    key: minted.key,
    models,
    stopperProviderId: stopperProvider.id,
  };
}

describe('inference proxy e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let stub: import('./stub-upstream').StubUpstream;
  let A: Tenant;
  let B: Tenant;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    process.env['API_KEY_HMAC_SECRET'] = HMAC;
    stub = await startStubUpstream();

    const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }

    const moduleRef = await Test.createTestingModule({
      imports: [SemanticModule, DatabaseModule, ObservabilityModule],
      controllers: [
        ChatCompletionsController,
        MessagesController,
        ResponsesController,
        ModelsController,
      ],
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
        {
          // #10 doesn't assert logging: nothing is written. record-route-legs only keeps
          // what each settled request was recorded with (see `recorded`).
          provide: RequestRecorder,
          useValue: {
            record: (ctx: RecordingContext, outcome: RecordOutcome): void =>
              void recorded.push({ ctx, outcome, at: Date.now() }),
          },
        },
        {
          // add-body-capture: capture disarmed — these suites assert routing, not capture.
          provide: BodyCaptureService,
          useValue: {
            maxBytes: 262_144,
            contextFor: () =>
              Promise.resolve({ mode: 'off', override: null, retentionDays: null, epoch: 0 }),
          },
        },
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
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init();
    server = app.getHttpServer();
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);
    await seedCatalog(port);
    A = await seedTenant(port, pool, 'proxyA', stub.url);
    B = await seedTenant(port, pool, 'proxyB', stub.url);
  }, 60_000);

  afterAll(async () => {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[A.userId, B.userId]]);
    // The catalog is global and outlives the tenants, so it is cleaned up
    // explicitly — otherwise a second run collides on (model_key, valid_from).
    await pool.query('DELETE FROM model_price WHERE model_key = ANY($1)', [
      [CATALOG_KEYS.exact, CATALOG_KEYS.native],
    ]);
    await app.close();
    await pool.end();
    await stub.close();
  });

  const chat = (key: string | null, body: unknown) => {
    let r = request(server).post('/v1/chat/completions');
    if (key) r = r.set('Authorization', `Bearer ${key}`);
    return r.send(body as object);
  };

  // --- auth ---

  it('authenticates via Bearer and x-api-key; rejects invalid with a protocol error', async () => {
    expect((await chat(A.key, { model: 'auto', messages: [] })).status).toBe(200);
    const viaXApiKey = await request(server)
      .post('/v1/messages')
      .set('x-api-key', A.key)
      .send({ model: 'auto', messages: [], max_tokens: 16 });
    expect(viaXApiKey.status).toBe(200);
    const bad = await chat('poly_notarealkey000', { model: 'auto', messages: [] });
    expect(bad.status).toBe(401);
    expect(bad.body.error.type).toBe('authentication_error'); // OpenAI-shaped
    // Two credential headers that disagree → 401 (one identity per request).
    const conflict = await request(server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${A.key}`)
      .set('x-api-key', `${A.key}x`)
      .send({ model: 'auto', messages: [] });
    expect(conflict.status).toBe(401);
  });

  // --- add-request-id-echo-and-tag ---

  it('echoes the id the request is recorded under, buffered, streamed and fallback-served', async () => {
    const cases: Array<[string, object]> = [
      ['/v1/chat/completions', { model: 'gpt-4o', messages: [] }],
      ['/v1/chat/completions', { model: 'gpt-4o', messages: [], stream: true }],
      ['/v1/messages', { model: 'gpt-4o', messages: [], max_tokens: 16 }],
      ['/v1/messages', { model: 'gpt-4o', messages: [], max_tokens: 16, stream: true }],
      ['/v1/responses', { model: 'gpt-4o', input: 'hi' }],
      ['/v1/responses', { model: 'gpt-4o', input: 'hi', stream: true }],
      ['/v1/chat/completions', { model: 'fallback', messages: [] }],
    ];
    for (const [path, body] of cases) {
      const before = recorded.length;
      const res = await request(server)
        .post(path)
        .set('Authorization', `Bearer ${A.key}`)
        .set('x-polyrouter-tag', 'cron-a')
        .send(body);
      expect(res.status).toBe(200);
      const deadline = Date.now() + 5_000;
      while (recorded.length === before && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const { ctx } = recorded[before]!;
      expect(res.headers['x-polyrouter-request-id']).toBe(ctx.requestId);
      expect(ctx.clientTag).toBe('cron-a');
    }
  });

  it('echoes no id on a route that is not an inference endpoint', async () => {
    const res = await request(server).get('/v1/models').set('Authorization', `Bearer ${A.key}`);
    expect(res.status).toBe(200);
    expect(res.headers['x-polyrouter-request-id']).toBeUndefined();
  });

  // --- routing ---

  it('routes auto/explicit/tier-key/header and errors on unknown', async () => {
    expect((await chat(A.key, { model: 'auto', messages: [] })).body.model).toBeDefined();
    expect((await chat(A.key, { model: 'gpt-4o', messages: [] })).status).toBe(200);
    // tier key in the model field → the fast tier (Anthropic provider, cross-protocol)
    const viaTier = await chat(A.key, { model: 'fast', messages: [] });
    expect(viaTier.status).toBe(200);
    expect(viaTier.body.object).toBe('chat.completion'); // OpenAI-shaped back to the client
    // header forces the tier
    const viaHeader = await request(server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${A.key}`)
      .set('x-polyrouter-tier', 'fast')
      .send({ model: 'auto', messages: [] });
    expect(viaHeader.status).toBe(200);
    // unknown model → 404, not a silent default
    const unknown = await chat(A.key, { model: 'no-such-model', messages: [] });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('model_not_found');
    // prepare-bridge-seams: only the draining refusal carries Retry-After / x-should-retry.
    expect(unknown.headers['retry-after']).toBeUndefined();
    expect(unknown.headers['x-should-retry']).toBeUndefined();
  });

  it('routes an empty tier to a clear 4xx', async () => {
    const res = await chat(A.key, { model: 'empty', messages: [] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('empty_tier');
  });

  // --- a wholly batch-reserved tier (clarify-batch-reserved-tier-refusal) ---

  describe('a wholly batch-reserved tier', () => {
    const BATCH_RESERVED_MESSAGE =
      'the resolved routing tier is reserved for batch requests; submit them through POST /v1/batches';

    const anthropicChat = (key: string, body: object) =>
      request(server).post('/v1/messages').set('x-api-key', key).send(body);

    const requestLogRows = async (userId: string): Promise<string> =>
      (
        await pool.query<{ n: string }>(
          'SELECT count(*)::text AS n FROM request_log WHERE owner_user_id = $1',
          [userId],
        )
      ).rows[0]!.n;

    it.each([false, true])(
      'refuses an OpenAI request with its own 400 (stream=%s), before any upstream call',
      async (stream) => {
        const before = stub.requests.length;
        const res = await chat(A.key, { model: 'batchonly', stream, messages: [] });
        expect(res.status).toBe(400);
        expect(res.body.error).toEqual({
          message: BATCH_RESERVED_MESSAGE,
          type: 'invalid_request_error',
          code: 'batch_reserved_tier',
        });
        // The tier is configuration; the message is a constant and never echoes its key.
        expect(JSON.stringify(res.body)).not.toContain('batchonly');
        expect(stub.requests.length).toBe(before);
      },
    );

    it.each([false, true])(
      'refuses an Anthropic request with the same message and no code (stream=%s)',
      async (stream) => {
        const before = stub.requests.length;
        const res = await anthropicChat(A.key, {
          model: 'batchonly',
          stream,
          messages: [],
          max_tokens: 16,
        });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({
          type: 'error',
          error: { type: 'invalid_request_error', message: BATCH_RESERVED_MESSAGE },
        });
        // The Anthropic envelope renders no `code`, so the message is the only carrier.
        expect(JSON.stringify(res.body)).not.toContain('code');
        expect(JSON.stringify(res.body)).not.toContain('batchonly');
        expect(stub.requests.length).toBe(before);
      },
    );

    it('refuses it through the x-polyrouter-tier header with model auto, on both protocols', async () => {
      const before = stub.requests.length;
      const oai = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${A.key}`)
        .set('x-polyrouter-tier', 'batchonly')
        .send({ model: 'auto', messages: [] });
      expect(oai.status).toBe(400);
      expect(oai.body.error.code).toBe('batch_reserved_tier');
      expect(oai.body.error.message).toBe(BATCH_RESERVED_MESSAGE);

      const ant = await request(server)
        .post('/v1/messages')
        .set('x-api-key', A.key)
        .set('x-polyrouter-tier', 'batchonly')
        .send({ model: 'auto', messages: [], max_tokens: 16 });
      expect(ant.status).toBe(400);
      expect(ant.body.error.message).toBe(BATCH_RESERVED_MESSAGE);
      expect(JSON.stringify(ant.body)).not.toContain('code');
      expect(stub.requests.length).toBe(before);
    });

    it('records nothing for a refused request: no request_log row, no recorder call', async () => {
      const rowsBefore = await requestLogRows(A.userId);
      const recordedBefore = recorded.length;
      expect((await chat(A.key, { model: 'batchonly', messages: [] })).status).toBe(400);
      expect(
        (
          await anthropicChat(A.key, {
            model: 'batchonly',
            stream: true,
            messages: [],
            max_tokens: 16,
          })
        ).status,
      ).toBe(400);
      // Give the async log writer the same chance it would get for a real request.
      await new Promise((r) => setTimeout(r, 250));
      expect(await requestLogRows(A.userId)).toBe(rowsBefore); // nothing recorded as traffic
      expect(recorded.length).toBe(recordedBefore); // and nothing reached the recorder
    });

    it('still lets n > 1 win, and does not change what an empty tier or a named model does', async () => {
      const both = await chat(A.key, { model: 'batchonly', messages: [], n: 2 });
      expect(both.status).toBe(400);
      expect(both.body.error.code).not.toBe('batch_reserved_tier'); // rejected before routing

      // Naming a reserved model directly is still served: the reservation is not an ACL.
      expect((await chat(A.key, { model: 'gpt-4o', messages: [] })).status).toBe(200);

      // A tier with NO entries keeps its own code — the two causes are told apart.
      const empty = await chat(A.key, { model: 'empty', messages: [] });
      expect(empty.status).toBe(400);
      expect(empty.body.error.code).toBe('empty_tier');
    });

    it('refuses an auto request that falls through to a wholly reserved default tier', async () => {
      // Tenant B, so the other tests' `default` tier is untouched. A stated mode: a bare
      // id would keep the stored one when it is restored.
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const defaultTier = (await port.tiers.list(B.principal)).find((t) => t.key === 'default')!;
      const gpt = B.models['gpt-4o']!;
      const setMode = (mode: 'batch' | 'any') =>
        port.routingEntries.replaceForTier(B.principal, defaultTier.id, [{ modelId: gpt, mode }]);
      const before = stub.requests.length;
      try {
        await setMode('batch');
        const refused = await chat(B.key, { model: 'auto', messages: [] });
        expect(refused.status).toBe(400);
        expect(refused.body.error.code).toBe('batch_reserved_tier');
        expect(refused.body.error.message).toBe(BATCH_RESERVED_MESSAGE);
        // Refused at Layer 0, before any automatic-routing layer or upstream call.
        expect(stub.requests.length).toBe(before);
      } finally {
        await setMode('any');
      }
      // Restored: the same request serves again.
      expect((await chat(B.key, { model: 'auto', messages: [] })).status).toBe(200);
    });
  });

  it('rejects n>1 with a protocol-shaped 400 and makes no upstream call (E2.10)', async () => {
    const before = stub.requests.length;
    const res = await chat(A.key, { model: 'gpt-4o', n: 2, messages: [] });
    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe('invalid_request_error'); // OpenAI-shaped
    expect(String(res.body.error.message)).toMatch(/n>1|single choice/);
    // prepare-bridge-seams: only the draining refusal carries Retry-After / x-should-retry.
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.headers['x-should-retry']).toBeUndefined();
    expect(stub.requests.length).toBe(before); // rejected before any upstream call
    // n:1 / absent is unaffected.
    expect((await chat(A.key, { model: 'gpt-4o', n: 1, messages: [] })).status).toBe(200);
  });

  // --- #12 fallback + mid-stream safety ---

  it('falls back to the next member when the primary fails (non-streaming)', async () => {
    const res = await chat(A.key, { model: 'fallback', messages: [] });
    expect(res.status).toBe(200); // primary (oai-srvfail) 500s → gpt-4o serves
    expect(res.body.choices[0].message.content).toContain('Hello from stub');
  });

  it('falls back pre-commit while streaming and delivers one clean stream', async () => {
    const res = await chat(A.key, { model: 'fallback', stream: true, messages: [] });
    expect(res.status).toBe(200);
    expect(res.text).toContain('data: [DONE]');
    expect(res.text).not.toContain('"upstream_error"'); // fell back before committing
  });

  it('a post-commit failure terminates the stream without swapping to the fallback', async () => {
    // midchain = [anthro-miderror, gpt-4o]: the first commits then fails mid-stream.
    const res = await chat(A.key, { model: 'midchain', stream: true, messages: [] });
    expect(res.status).toBe(200);
    expect(res.text).toContain('"upstream_error"'); // terminal error, not a second model
    expect(res.text).not.toContain('Hello from stub'); // gpt-4o (the fallback) never served
  });

  // --- add-honest-user-agent: the upstream always sees polyrouter's own UA ---

  describe('outbound User-Agent', () => {
    const AGENT_UA = 'claude-cli/2.0.0 (external, cli)';
    const expectOnlyPolyrouterUa = (from: number): void => {
      const seen = stub.requests.slice(from);
      expect(seen.length).toBeGreaterThan(0);
      for (const r of seen) {
        expect(r.userAgentCount).toBe(1);
        expect(r.userAgent).toBe(POLYROUTER_USER_AGENT);
        expect(r.userAgent).not.toContain('claude-cli');
      }
    };
    const chatAs = (body: object) =>
      request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${A.key}`)
        .set('User-Agent', AGENT_UA)
        .send(body);
    const messagesAs = (body: object) =>
      request(server)
        .post('/v1/messages')
        .set('x-api-key', A.key)
        .set('User-Agent', AGENT_UA)
        .send(body);

    it.each([
      ['chat, non-streaming', false],
      ['chat, streaming', true],
    ])('does not forward the agent UA on /v1/chat/completions (%s)', async (_n, stream) => {
      const from = stub.requests.length;
      const res = await chatAs({ model: 'gpt-4o', stream, messages: [] });
      expect(res.status).toBe(200);
      expect(stub.requests.length - from).toBe(1);
      expectOnlyPolyrouterUa(from);
    });

    it.each([
      ['messages, non-streaming', false],
      ['messages, streaming', true],
    ])('does not forward the agent UA on /v1/messages (%s)', async (_n, stream) => {
      const from = stub.requests.length;
      const res = await messagesAs({
        model: 'claude-x',
        max_tokens: 16,
        stream,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(res.status).toBe(200);
      expect(stub.requests.length - from).toBe(1);
      expectOnlyPolyrouterUa(from);
    });

    it('sends polyrouter on both attempts of a pre-first-token fallback', async () => {
      const from = stub.requests.length;
      const res = await chatAs({ model: 'uafallback', stream: true, messages: [] });
      expect(res.status).toBe(200);
      expect(res.text).toContain('data: [DONE]');
      // The first member (`anthro-firsterror`) failed, the second served.
      expect(stub.requests.length - from).toBe(2);
      expectOnlyPolyrouterUa(from);
    });
  });

  // --- fix-4xx-error-taxonomy: the reported incident, end to end ---

  describe('4xx taxonomy routing', () => {
    // THE regression. Before this change a 402 was classified `bad_request`, the
    // chain was abandoned without trying member 2, and the agent got a 400
    // `invalid_request_error` — the one class it will never retry.
    it('an out-of-credit 402 falls back instead of failing the request', async () => {
      const before = stub.requests.length;
      const res = await chat(A.key, { model: 'nofunds', messages: [] });
      expect(res.status).toBe(200);
      expect(res.body.choices[0].message.content).toContain('Hello from stub');
      expect(stub.requests.length).toBe(before + 2); // BOTH members were dispatched
    });

    it('the same 402 falls back pre-commit while streaming', async () => {
      const res = await chat(A.key, { model: 'nofunds', stream: true, messages: [] });
      expect(res.status).toBe(200);
      expect(res.text).toContain('data: [DONE]');
      expect(res.text).not.toContain('"upstream_error"');
    });

    // fix-bad-request-dead-end: THE headline. A router-chosen 400 is evidence that
    // THIS model refused, not that the request is malformed — so the chain is walked
    // and the request succeeds, where before it died on member 1.
    it('a router-chosen 400 walks the chain and a later member serves', async () => {
      const before = stub.requests.length;
      const res = await chat(A.key, { model: 'badreqchain', messages: [] });
      expect(res.status).toBe(200);
      expect(res.body.choices[0].message.content).toContain('Hello from stub');
      expect(stub.requests.length).toBe(before + 2); // BOTH members were dispatched
    });

    // The transport byte bound, proven at the proxy boundary and not just in units:
    // ONE member is contacted, so a hostile endpoint cannot be made to flood once per
    // chain member. This is the guarantee that would have been silently deleted had
    // `oversized_response` not been given its own kind.
    it('an over-cap response body stops the walk after exactly one member', async () => {
      const before = stub.requests.length;
      const res = await chat(A.key, { model: 'oversizedchain', messages: [] });
      expect(res.status).toBe(502); // the upstream misbehaved — not the caller's 400
      expect(res.body.error.code).toBe('upstream_oversized');
      expect(stub.requests.length).toBe(before + 1); // ONLY the flooding member
    }, 20_000);

    // The DISCLOSED cost of the widened eligibility, pinned so it cannot grow
    // silently: one upstream call per configured member, bounded by chain length and
    // NOT by the breaker — a malformed request must never take a provider offline.
    it('a malformed request costs one call per member and trips no breaker', async () => {
      const before = stub.requests.length;
      const res = await chat(A.key, { model: 'allbadreq', messages: [] });
      expect(res.status).toBe(400); // the terminal rejection, in the caller's envelope
      expect(stub.requests.length).toBe(before + 2); // exactly one per member, no more
      // the breaker stays closed: a later request still reaches the SAME provider
      const after = stub.requests.length;
      const again = await chat(A.key, { model: 'allbadreq', messages: [] });
      expect(again.status).toBe(400);
      expect(stub.requests.length).toBe(after + 2); // dispatched again — never skipped
    });

    it.each([
      ['modblock', 'a moderation 403'],
      ['noperm', 'a marker-free permission 403'],
      ['teapot', 'an unrecognized 4xx'],
    ])('%s (%s) walks the chain', async (tier) => {
      const res = await chat(A.key, { model: tier, messages: [] });
      expect(res.status).toBe(200);
      expect(res.body.choices[0].message.content).toContain('Hello from stub');
    });

    // The one deliberate walk STOP. A fallback here would be a circumvention bug,
    // not a routing improvement — so the second member must never be contacted.
    it('a 451 stops the walk and never dispatches the next member', async () => {
      const before = stub.requests.length;
      const res = await chat(A.key, { model: 'legal', messages: [] });
      expect(res.status).toBe(451);
      expect(stub.requests.length).toBe(before + 1); // ONLY the blocked member
    });

    // record-route-legs task 6.2 (request-logging "A non-retryable stop names the member
    // that stopped the walk"; design D8). `stopper` = [429, 451, ok]: member 0 fails
    // retryably, member 1's legal denial stops the walk, member 2 is never tried. The
    // route record names member 1; everything the row's provider/model columns, price
    // snapshot, cost and `billed` are computed from still names member 0, as before.
    it.each([[false], [true]])(
      'a 451 at chain member 1 is recorded as the stopping member, and the row still names member 0 (stream=%s)',
      async (stream) => {
        recorded.length = 0;
        const before = stub.requests.length;
        const res = await chat(A.key, { model: 'stopper', stream, messages: [] });
        expect(res.status).toBe(451);
        expect(stub.requests.length - before).toBe(2); // member 2 was never tried
        const mine = recorded.filter((r) => r.ctx.tierAssigned === 'stopper');
        expect(mine).toHaveLength(1);
        const { ctx, outcome, at } = mine[0]!;

        expect(ctx.routeLegs).toEqual([
          {
            leg: 'primary',
            end: 'stopped',
            endedMs: expect.any(Number) as number,
            stopped: {
              index: 1,
              model: 'oai-legal-stop',
              sent: true,
              kind: 'policy_block',
              status: 451,
            },
          },
        ]);
        const endedMs = ctx.routeLegs![0]!.endedMs;
        expect(Number.isInteger(endedMs)).toBe(true);
        expect(endedMs).toBeGreaterThanOrEqual(0);
        expect(endedMs).toBeLessThanOrEqual(at - ctx.startedAt); // read before the record

        // The columns and the price inputs name member 0, never the stopper.
        expect(ctx.providerId).toBe(A.stopperProviderId);
        expect(ctx.modelId).toBe(A.models['oai-ratelimit-stop']);
        expect(ctx.model).toMatchObject({
          externalModelId: 'oai-ratelimit-stop',
          ...STOPPER_PRICES['oai-ratelimit-stop'],
        });
        // The outcome is the stop's own: `error`, the 451's detail, no usage, and the
        // walk's billing evidence (a 429 and a 451, both provider rejections) as before.
        expect(outcome).toMatchObject({
          status: 'error',
          outputChars: 0,
          unbilledWalk: true,
          error: { kind: 'policy_block', status: 451 },
        });
        expect(outcome.providerUsage).toBeUndefined();
        // A non-retryable stop's terminal error never enters the trail: member 0 alone.
        expect(ctx.attemptFailures).toHaveLength(1);
        expect(ctx.attemptFailures![0]).toMatchObject({
          index: 0,
          providerId: A.stopperProviderId,
          model: 'oai-ratelimit-stop',
          kind: 'rate_limit',
          status: 429,
          dispatched: true,
        });
        expect(ctx.routingReason).not.toContain('oai-after-stop');
      },
    );

    // design.md D4: the breaker does NOT bound a single request. It opens on a
    // THRESHOLD of failures (5), not the first — so a five-member chain on one dry
    // provider dispatches to all five. The bound is chain × cascade length; the
    // breaker bounds the NEXT request. This test measures that rather than assuming it.
    it('measures the real dispatch bound: chain length, then the breaker', async () => {
      const before = stub.requests.length;
      const first = await chat(A.key, { model: 'drybound', messages: [] });
      expect(first.status).toBe(502);
      expect(stub.requests.length - before).toBe(5); // all five dispatched, not one

      // the fifth failure opened the breaker — the next request contacts nobody
      const mid = stub.requests.length;
      const second = await chat(A.key, { model: 'drybound', messages: [] });
      expect(second.status).toBeGreaterThanOrEqual(500);
      expect(stub.requests.length).toBe(mid); // zero upstream calls
      // add-retry-after-on-throttle: the open breaker's remaining 30 s cooldown; still no
      // x-should-retry.
      expect(['29', '30']).toContain(second.headers['retry-after']);
      expect(second.headers['x-should-retry']).toBeUndefined();
    });

    it('a whole-chain 402 exhaustion is a 502, never a bare 400', async () => {
      const res = await chat(A.key, { model: 'alldry', messages: [] });
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('upstream_credits');
      expect(res.body.error.type).not.toBe('invalid_request_error');
    });

    // The Anthropic envelope renders no `code`, so the distinction has to survive in
    // status + message alone.
    it('carries the distinction in the Anthropic envelope too', async () => {
      const res = await request(server)
        .post('/v1/messages')
        .set('x-api-key', A.key)
        .send({ model: 'alldry', max_tokens: 16, messages: [] });
      expect(res.status).toBe(502);
      expect(res.body.type).toBe('error');
      expect(String(res.body.error.message)).toMatch(/credit/i);
      const legal = await request(server)
        .post('/v1/messages')
        .set('x-api-key', A.key)
        .send({ model: 'legal', max_tokens: 16, messages: [] });
      expect(legal.status).toBe(451);
      expect(String(legal.body.error.message)).toMatch(/legal/i);
    });
  });

  it('shapes a malformed JSON body as a protocol 4xx', async () => {
    const res = await request(server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${A.key}`)
      .set('Content-Type', 'application/json')
      .send('{ "model": "auto" ,,, }');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(res.body.error).toBeDefined(); // OpenAI-shaped, not Nest's default
    // prepare-bridge-seams: only the draining refusal carries Retry-After / x-should-retry.
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.headers['x-should-retry']).toBeUndefined();
  });

  // --- cross-protocol ---

  it('OpenAI client ⟷ Anthropic upstream round-trips (non-streaming)', async () => {
    const res = await chat(A.key, {
      model: 'claude-x',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toContain('Hello from stub');
  });

  // add-batch-cache-pricing (design D5): cost prices a cache write by the UPSTREAM's wire
  // protocol, so the proxy must hand the recorder the SERVING provider's protocol, never the
  // client's. The two differ exactly on the cross-protocol walks below, where a client-keyed
  // rule would price an Anthropic upstream's write as an OpenAI one (and the reverse).
  it.each([
    [
      'an OpenAI client served by an Anthropic upstream',
      'openai',
      'claude-x',
      'anthropic_compatible',
    ],
    [
      'an Anthropic client served by an OpenAI upstream',
      'anthropic',
      'gpt-4o',
      'openai_compatible',
    ],
    ['an OpenAI client served by an OpenAI upstream', 'openai', 'gpt-4o', 'openai_compatible'],
    [
      'an Anthropic client served by an Anthropic upstream',
      'anthropic',
      'claude-x',
      'anthropic_compatible',
    ],
  ] as const)(
    "records the serving provider's protocol, never the client's: %s",
    async (_label, client, model, upstreamProtocol) => {
      for (const stream of [false, true]) {
        recorded.length = 0;
        const res =
          client === 'openai'
            ? await chat(A.key, { model, stream, messages: [{ role: 'user', content: 'hi' }] })
            : await request(server)
                .post('/v1/messages')
                .set('x-api-key', A.key)
                .send({
                  model,
                  stream,
                  max_tokens: 16,
                  messages: [{ role: 'user', content: 'hi' }],
                });
        expect(res.status).toBe(200);
        const mine = recorded.filter((r) => r.ctx.modelId === A.models[model]);
        expect(mine).toHaveLength(1);
        const { ctx } = mine[0]!;
        expect(ctx.protocol).toBe(client); // the client's: a metric label
        expect(ctx.provider.protocol).toBe(upstreamProtocol); // the upstream's: what cost reads
      }
    },
  );

  // --- streaming ---

  it('streams SSE and terminates with [DONE]', async () => {
    const res = await chat(A.key, { model: 'gpt-4o', stream: true, messages: [] });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.text).toContain('data: [DONE]');
    expect(res.text).toContain('"content":"Hello"');
  });

  it('emits a sanitized terminal error on a mid-stream upstream failure (no swap, no leak)', async () => {
    const res = await chat(A.key, { model: 'anthro-miderror', stream: true, messages: [] });
    expect(res.status).toBe(200); // committed before the failure
    expect(res.text).toContain('"upstream_error"');
    expect(res.text).not.toContain('SECRET');
  });

  it('a first-event upstream error stays pre-commit (clean HTTP error, no stream)', async () => {
    const res = await chat(A.key, { model: 'anthro-firsterror', stream: true, messages: [] });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.headers['content-type']).toContain('application/json');
  });

  // --- streamed /v1/messages (Anthropic client wire; exercises ant.streamSerialize, E2.6) ---

  const messages = (key: string | null, body: unknown) => {
    let r = request(server).post('/v1/messages');
    if (key) r = r.set('x-api-key', key);
    return r.send(body as object);
  };

  it('streams an OpenAI upstream to an Anthropic client as conformant frames (one usage-bearing message_delta)', async () => {
    const res = await messages(A.key, {
      model: 'gpt-4o',
      stream: true,
      max_tokens: 64,
      messages: [],
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.text).toContain('event: message_start');
    expect(res.text).toContain('event: message_stop');
    // Exactly one message_delta, and it carries usage.output_tokens (Anthropic SDKs require it).
    const deltas = res.text.split('\n\n').filter((b) => b.startsWith('event: message_delta'));
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toContain('"output_tokens"');
    expect(deltas[0]).not.toContain('"stop_reason":null'); // never null-clobbered
  });

  it('renders a 401 on /v1/messages in the Anthropic error envelope', async () => {
    const res = await messages('poly_notarealkey000', {
      model: 'auto',
      max_tokens: 16,
      messages: [],
    });
    expect(res.status).toBe(401);
    expect(res.body.type).toBe('error'); // Anthropic-shaped {type:'error', error:{…}}
    expect(res.body.error.type).toBeDefined();
  });

  it('emits an Anthropic terminal error frame on a mid-stream failure (no swap, no leak)', async () => {
    const res = await messages(A.key, {
      model: 'oai-miderror',
      stream: true,
      max_tokens: 64,
      messages: [],
    });
    expect(res.status).toBe(200); // committed before the failure
    expect(res.text).toContain('event: error'); // Anthropic terminal error shape
    expect(res.text).not.toContain('SECRET'); // raw upstream detail never leaks
  });

  // add-batch-admission-limits task 14.14 (design D18): a `role: "system"` entry inside an
  // Anthropic client's `messages` (the shape Claude Code 2.1.333 sends, probe P-K1) reaches the
  // upstream as a system message in its place, never as an `assistant` turn. The module-level
  // contracts are the goldens in the translate module's own specs; this proves the proxy hands
  // the serializers exactly that, on the live path, and that a role the wire does not define is
  // answered the generic 400 before any upstream call.
  describe('a role-system message inside messages (BR-8)', () => {
    const MARKER = { type: 'ephemeral' };
    const REMINDER = 'Reminder: the working tree is clean.';
    /** What Claude Code sends: three top-level system blocks (markers on 2 and 3), a `user`
     * turn, then a `system` entry that is the LAST message and carries a marker. */
    const claudeCode = (model: string, stream: boolean): Record<string, unknown> => ({
      model,
      stream,
      max_tokens: 64,
      system: [
        { type: 'text', text: 'x-billing: plan=pro' },
        { type: 'text', text: 'You are a code reviewer.', cache_control: MARKER },
        { type: 'text', text: 'Answer in short sentences.', cache_control: MARKER },
      ],
      messages: [
        { role: 'user', content: 'Review the diff.' },
        { role: 'system', content: [{ type: 'text', text: REMINDER, cache_control: MARKER }] },
      ],
    });
    /** A system entry in the MIDDLE of the conversation, string content and a marked one. */
    const conversation = (model: string): Record<string, unknown> => ({
      model,
      max_tokens: 64,
      system: 'You are a code reviewer.',
      messages: [
        { role: 'user', content: 'one' },
        { role: 'system', content: 'The reviewer is on call.' },
        { role: 'assistant', content: 'two' },
        { role: 'user', content: 'three' },
        { role: 'system', content: [{ type: 'text', text: REMINDER, cache_control: MARKER }] },
      ],
    });
    const post = (body: object) =>
      request(server).post('/v1/messages').set('x-api-key', A.key).send(body);

    /** The one chat body the stub received after `from`, on the given upstream path. */
    const upstreamBody = (from: number, suffix: string): Record<string, unknown> => {
      const seen = stub.requests
        .slice(from)
        .filter((r) => r.path.split('?')[0]!.endsWith(suffix) && r.body !== undefined);
      expect(seen).toHaveLength(1);
      return seen[0]!.body as Record<string, unknown>;
    };
    const roles = (body: Record<string, unknown>): unknown[] =>
      (body['messages'] as Array<{ role: string }>).map((m) => m.role);

    // (1) Anthropic client, Anthropic upstream.
    it.each([false, true])(
      'an Anthropic upstream receives it last, as role system, with its marker, never as assistant (stream: %s)',
      async (stream) => {
        const from = stub.requests.length;
        const res = await post(claudeCode('claude-x', stream));
        expect(res.status).toBe(200);
        const sent = upstreamBody(from, '/messages');
        expect(sent['stream'] === true).toBe(stream);
        expect(roles(sent)).toEqual(['user', 'system']);
        expect((sent['messages'] as unknown[]).at(-1)).toEqual({
          role: 'system',
          content: [{ type: 'text', text: REMINDER, cache_control: MARKER }],
        });
        // The top-level prompt is untouched: three blocks, the markers where the client put them.
        expect(sent['system']).toEqual([
          { type: 'text', text: 'x-billing: plan=pro' },
          { type: 'text', text: 'You are a code reviewer.', cache_control: MARKER },
          { type: 'text', text: 'Answer in short sentences.', cache_control: MARKER },
        ]);
        // The request does not end with an assistant turn (a prefill, a 400 where the provider
        // documents one).
        expect(JSON.stringify(sent['messages'])).not.toContain('"assistant"');
      },
    );

    it('an Anthropic upstream receives a mid-conversation entry in place, between its neighbours', async () => {
      const from = stub.requests.length;
      const res = await post(conversation('claude-x'));
      expect(res.status).toBe(200);
      const sent = upstreamBody(from, '/messages');
      expect(roles(sent)).toEqual(['user', 'system', 'assistant', 'user', 'system']);
      expect((sent['messages'] as Array<{ content: unknown }>)[1]!.content).toEqual([
        { type: 'text', text: 'The reviewer is on call.' },
      ]);
    });

    // (2) Anthropic client, OpenAI upstream.
    it.each([false, true])(
      'an OpenAI upstream receives it as a system message in place, with no marker and no user stand-in (stream: %s)',
      async (stream) => {
        const from = stub.requests.length;
        const res = await post({ ...conversation('gpt-4o'), stream });
        expect(res.status).toBe(200);
        const sent = upstreamBody(from, '/chat/completions');
        // The top-level prompt leads; the two entries keep their places, as `system` messages.
        expect(sent['messages']).toEqual([
          { role: 'system', content: 'You are a code reviewer.' },
          { role: 'user', content: 'one' },
          { role: 'system', content: 'The reviewer is on call.' },
          { role: 'assistant', content: 'two' },
          { role: 'user', content: 'three' },
          { role: 'system', content: REMINDER },
        ]);
        // The cache marker is a documented drop on this wire: nothing of it is sent.
        expect(JSON.stringify(sent)).not.toContain('cache_control');
        expect(JSON.stringify(sent)).not.toContain('ephemeral');
      },
    );

    it('an OpenAI upstream omits an entry that holds nothing, and fabricates nothing', async () => {
      const from = stub.requests.length;
      const res = await post({
        model: 'gpt-4o',
        max_tokens: 64,
        messages: [
          { role: 'user', content: 'one' },
          { role: 'system', content: [] },
          { role: 'assistant', content: 'two' },
          { role: 'user', content: 'three' },
        ],
      });
      expect(res.status).toBe(200);
      expect(roles(upstreamBody(from, '/chat/completions'))).toEqual(['user', 'assistant', 'user']);
    });

    // (3) OpenAI client: a mid-conversation system or developer message is still hoisted.
    it.each([
      ['an Anthropic upstream', 'claude-x', '/messages'],
      ['an OpenAI upstream', 'gpt-4o', '/chat/completions'],
    ] as const)(
      "an OpenAI client's late system and developer messages are hoisted into the prompt for %s",
      async (_label, model, suffix) => {
        const from = stub.requests.length;
        const res = await chat(A.key, {
          model,
          max_tokens: 64,
          messages: [
            { role: 'system', content: 'You are a code reviewer.' },
            { role: 'user', content: 'one' },
            { role: 'assistant', content: 'two' },
            { role: 'system', content: 'Reminder: answer in one word.' },
            { role: 'developer', content: 'Never use markdown.' },
            { role: 'user', content: 'three' },
          ],
        });
        expect(res.status).toBe(200);
        const sent = upstreamBody(from, suffix);
        if (suffix === '/messages') {
          // The three texts are the top-level `system` array, in order; `messages` hold no
          // entry for either late message.
          expect(sent['system']).toEqual([
            { type: 'text', text: 'You are a code reviewer.' },
            { type: 'text', text: 'Reminder: answer in one word.' },
            { type: 'text', text: 'Never use markdown.' },
          ]);
          expect(roles(sent)).toEqual(['user', 'assistant', 'user']);
        } else {
          // One leading system message of three text parts, and no system or developer
          // message anywhere after it.
          expect(roles(sent)).toEqual(['system', 'user', 'assistant', 'user']);
          expect((sent['messages'] as Array<{ content: unknown }>)[0]!.content).toEqual([
            { type: 'text', text: 'You are a code reviewer.' },
            { type: 'text', text: 'Reminder: answer in one word.' },
            { type: 'text', text: 'Never use markdown.' },
          ]);
        }
      },
    );

    // (4) An unknown role is refused, not re-roled to assistant.
    it.each([
      ['developer', false],
      ['developer', true],
      ['tool', false],
      ['an empty string', false],
    ] as const)(
      'a message role of %s (stream: %s) is the generic 400, with nothing sent upstream and nothing recorded',
      async (label, stream) => {
        const role = label === 'an empty string' ? '' : label;
        const fromStub = stub.requests.length;
        const fromRecorded = recorded.length;
        const res = await post({
          model: 'claude-x',
          stream,
          max_tokens: 64,
          messages: [
            { role: 'user', content: 'one' },
            { role, content: 'a message the wire does not define' },
          ],
        });
        expect(res.status).toBe(400);
        expect(res.body.type).toBe('error'); // the Anthropic envelope
        expect(res.body.error.type).toBe('invalid_request_error');
        expect(res.body.error.message).toBe('invalid request body');
        expect(JSON.stringify(res.body)).not.toContain('a message the wire does not define');
        // Give an async writer the chance a served request would get.
        await new Promise((r) => setTimeout(r, 150));
        expect(stub.requests.length).toBe(fromStub); // no upstream call at all
        expect(recorded.length).toBe(fromRecorded); // no served request recorded
      },
    );
  });

  // --- /v1/models & isolation ---

  it('lists routable ids and isolates tenants', async () => {
    const models = await request(server).get('/v1/models').set('Authorization', `Bearer ${A.key}`);
    const ids = models.body.data.map((m: { id: string }) => m.id);
    expect(ids).toContain('auto');
    expect(ids).toContain('default');
    expect(ids).toContain('gpt-4o');
    expect(ids).not.toContain('proxyB-secret'); // never another tenant's model
    // add-model-variant-detection: a batch twin is advertised under NEITHER form,
    // while the base model it prices is listed exactly as before.
    expect(ids).not.toContain('openai/gpt-6-astra:batch');
    expect(ids.some((id: string) => id.endsWith(':openai/gpt-6-astra:batch'))).toBe(false);
    expect(ids).toContain('openai/gpt-6-astra');
    expect(ids).toContain('meta/llama:free'); // a ROUTABLE variant stays advertised

    // A's key cannot reach B's model id — it isn't in A's config → unknown_model.
    const cross = await chat(A.key, { model: 'proxyB-secret', messages: [] });
    expect(cross.status).toBe(404);
  });

  // --- expand-models-listing: envelopes, metadata, retrieve ---

  const AV = '2023-06-01'; // any anthropic-version value selects that envelope
  const list = (key: string, anthropic = false) => {
    const r = request(server).get('/v1/models').set('Authorization', `Bearer ${key}`);
    return anthropic ? r.set('anthropic-version', AV) : r;
  };
  const retrieve = (key: string, id: string, anthropic = false) => {
    const r = request(server).get(`/v1/models/${id}`).set('Authorization', `Bearer ${key}`);
    return anthropic ? r.set('anthropic-version', AV) : r;
  };
  const idsOf = (body: { data: { id: string }[] }): string[] => body.data.map((m) => m.id);

  // add-model-listing-scope: an `all` key's body is compared BYTE for byte with a literal
  // captured before the narrowing existed. One model and one tier, because the port orders
  // both by random ids.
  describe('byte-identity of an unnarrowed listing', () => {
    let userId: string;
    let key: string;
    let providerId: string;

    beforeAll(async () => {
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      userId = (
        await pool.query<{ id: string }>(
          `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'bytes', $1, true) RETURNING id`,
          [`bytes-${Date.now()}@proxy.test`],
        )
      ).rows[0]!.id;
      const principal = userPrincipal(userId);
      const provider = await port.providers.insert(principal, {
        name: 'bytes-stub',
        kind: 'local',
        protocol: 'openai_compatible',
        baseUrl: stub.url,
      });
      providerId = provider.id;
      await port.models.createForProvider(principal, providerId, {
        externalModelId: 'bytes-model',
        inputPricePer1m: 1.5,
        outputPricePer1m: 3,
      });
      await port.ensureDefaultTier(principal);
      const minted = mintAgentKey(HMAC);
      key = minted.key;
      await port.agents.insert(principal, {
        name: 'bytes',
        harnessType: 'curl',
        apiKeyHash: minted.hash,
        apiKeyPrefix: minted.prefix,
      });
    });

    afterAll(async () => {
      await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
    });

    const PRICING =
      '"pricing":{"input_per_1m":1.5,"output_per_1m":3,"is_free":false,"source":"model","estimated":false}';
    const oaiEntry = (id: string, extra = ''): string =>
      `{"id":"${id}","object":"model","created":0,"owned_by":"polyrouter"${extra}}`;
    const antEntry = (id: string, extra = ''): string =>
      `{"type":"model","id":"${id}","display_name":"${id}","created_at":"1970-01-01T00:00:00.000Z"${extra}}`;

    it('is byte-identical to the pre-change body in both envelopes', async () => {
      const oai = await list(key);
      expect(oai.text.split(providerId).join('PID')).toBe(
        `{"object":"list","data":[${[
          oaiEntry('auto'),
          oaiEntry('default'),
          oaiEntry('PID:bytes-model', `,${PRICING}`),
          oaiEntry('bytes-model', `,${PRICING}`),
        ].join(',')}]}`,
      );
      const ant = await list(key, true);
      expect(ant.text.split(providerId).join('PID')).toBe(
        `{"data":[${[
          antEntry('auto'),
          antEntry('default'),
          antEntry('PID:bytes-model', `,${PRICING}`),
          antEntry('bytes-model', `,${PRICING}`),
        ].join(',')}],"has_more":false,"first_id":"auto","last_id":"bytes-model"}`,
      );
    });
  });

  // add-model-listing-scope: the narrowed listing, its `scope` parameter and what it never does.
  describe('a narrowed listing', () => {
    let tiersKey: string;
    let allKey: string;

    beforeAll(async () => {
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const addAgent = async (modelListing: 'all' | 'tiers'): Promise<string> => {
        const minted = mintAgentKey(HMAC);
        const agent = await port.agents.insert(A.principal, {
          name: `listing-${modelListing}`,
          harnessType: 'curl',
          apiKeyHash: minted.hash,
          apiKeyPrefix: minted.prefix,
        });
        await port.agents.update(A.principal, agent.id, { modelListing });
        return minted.key;
      };
      tiersKey = await addAgent('tiers');
      allKey = await addAgent('all');
    });

    const query = (key: string, qs: string, anthropic = false) => {
      const r = request(server).get(`/v1/models${qs}`).set('Authorization', `Bearer ${key}`);
      return anthropic ? r.set('anthropic-version', AV) : r;
    };
    /** `auto` then every one of A's tier keys, as the full listing orders them. */
    const shortList = async (): Promise<string[]> => {
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      return ['auto', ...(await port.tiers.list(A.principal)).map((t) => t.key)];
    };

    it('lists auto and the tier keys for a tiers-only key, in both envelopes', async () => {
      const short = await shortList();
      expect(short.length).toBeGreaterThan(2);
      expect(idsOf((await list(tiersKey)).body)).toEqual(short);
      const ant = (await list(tiersKey, true)).body;
      expect(idsOf(ant)).toEqual(short);
      expect(ant).toMatchObject({
        has_more: false,
        first_id: 'auto',
        last_id: short[short.length - 1],
      });
    });

    it('only ever removes entries', async () => {
      for (const anthropic of [false, true]) {
        const full = (await list(allKey, anthropic)).body.data as { id: string }[];
        const narrowed = (await query(allKey, '?scope=tiers', anthropic)).body.data;
        const kept = new Set(idsOf({ data: narrowed }));
        expect(narrowed).toEqual(full.filter((e) => kept.has(e.id)));
      }
    });

    it('narrows an all key for one call with scope=tiers, storing nothing', async () => {
      const full = idsOf((await list(allKey)).body);
      expect(full).toContain('gpt-4o');
      expect(idsOf((await query(allKey, '?scope=tiers')).body)).toEqual(await shortList());
      expect(idsOf((await list(allKey)).body)).toEqual(full);
    });

    it('never widens, and ignores any other scope value', async () => {
      const full = idsOf((await list(allKey)).body);
      const short = await shortList();
      for (const qs of ['?scope=all', '?scope=', '?scope=models', '?scope=TIERS']) {
        expect(idsOf((await query(tiersKey, qs)).body)).toEqual(short);
        expect(idsOf((await query(allKey, qs)).body)).toEqual(full);
      }
      // A repeated parameter is not the exact value either.
      expect(idsOf((await query(tiersKey, '?scope=tiers&scope=all')).body)).toEqual(short);
      expect(idsOf((await query(allKey, '?scope=tiers&scope=all')).body)).toEqual(full);
    });

    it('answers 200 to unknown query parameters, with and without scope', async () => {
      const extra = 'limit=5&after_id=x&_=1730000000&unknown=1';
      for (const anthropic of [false, true]) {
        const plain = await query(allKey, `?${extra}`, anthropic);
        expect(plain.status).toBe(200);
        expect(plain.body).toEqual((await list(allKey, anthropic)).body);
        const narrowed = await query(allKey, `?scope=tiers&${extra}`, anthropic);
        expect(narrowed.status).toBe(200);
        expect(narrowed.body).toEqual((await query(allKey, '?scope=tiers', anthropic)).body);
      }
    });

    it('still routes and retrieves an id the listing hides', async () => {
      const full = idsOf((await list(allKey)).body);
      const qualified = full.find((id) => id.endsWith(':gpt-4o'))!;
      expect(idsOf((await list(tiersKey)).body)).not.toContain(qualified);

      const routed = await chat(tiersKey, { model: qualified, messages: [] });
      expect(routed.status).toBe(200);
      expect(routed.body.model).toBe(
        (await chat(allKey, { model: qualified, messages: [] })).body.model,
      );

      const wanted = (await retrieve(allKey, qualified)).body;
      for (const id of [qualified, `${qualified}?scope=tiers`]) {
        const res = await retrieve(tiersKey, id);
        expect(res.status).toBe(200);
        expect(res.body).toEqual(wanted);
      }
      expect((await retrieve(tiersKey, 'auto')).status).toBe(200);
      expect((await retrieve(tiersKey, 'fast')).status).toBe(200);
    });

    it('is one key’s setting over its own tenant’s catalog only', async () => {
      expect(idsOf((await list(allKey)).body)).toContain('gpt-4o');
      expect(idsOf((await list(tiersKey)).body)).not.toContain('gpt-4o');
      const theirs = `proxyB-secret`;
      for (const key of [tiersKey, allKey]) {
        for (const qs of ['', '?scope=tiers', '?scope=all']) {
          expect(idsOf((await query(key, qs)).body)).not.toContain(theirs);
        }
      }
      // A third tenant sees none of A's ids under any scope.
      for (const qs of ['', '?scope=tiers', '?scope=all']) {
        const ids = idsOf((await query(B.key, qs)).body);
        // Provider-qualified ids only: the two tenants share bare model names.
        const owned = idsOf((await list(allKey)).body).filter((id) => /^[0-9a-f-]{36}:/.test(id));
        expect(ids.filter((id) => owned.includes(id))).toEqual([]);
        expect(ids).not.toContain('proxyA-secret');
      }
    });
  });

  // add-tier-limits-to-models-listing: tier and `auto` floors. Two tenants of their own, so the
  // rules here touch no other case. A's catalogued models sit on the real OpenAI host (they
  // derive catalog keys) and are only ever LISTED, never dispatched to; B's `default` member
  // sits on the stub and has a listed window, for the dispatch case.
  describe('tier and auto floors', () => {
    interface Floored {
      principal: Principal;
      userId: string;
      key: string;
      agentId: string;
    }
    let one: Floored;
    let two: Floored;
    // [context window, output cap, vision]; every row asserts tools and reasoning.
    const ROWS: Record<string, [number, number, boolean]> = {
      'floor-a': [200_000, 16_000, true],
      'floor-b': [128_000, 8000, false],
      'floor-c': [1_000_000, 32_000, true],
      'floor-d': [64_000, 4000, true],
      'floor-e': [96_000, 12_000, true],
      'floor-tiny': [4000, 100, true],
      'floor-x': [32_000, 2000, true],
    };
    const FLOOR_KEYS = Object.keys(ROWS).map((ext) => `openai:${ext}`);

    const tenant = async (port: PersistencePort, label: string): Promise<Floored> => {
      const userId = (
        await pool.query<{ id: string }>(
          `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
          [label, `${label}-${Date.now()}@proxy.test`],
        )
      ).rows[0]!.id;
      const principal = userPrincipal(userId);
      const minted = mintAgentKey(HMAC);
      const agent = await port.agents.insert(principal, {
        name: label,
        harnessType: 'curl',
        apiKeyHash: minted.hash,
        apiKeyPrefix: minted.prefix,
      });
      await port.ensureDefaultTier(principal);
      return { principal, userId, key: minted.key, agentId: agent.id };
    };

    const provider = async (
      port: PersistencePort,
      t: Floored,
      kind: string,
      baseUrl: string,
    ): Promise<string> =>
      (
        await port.providers.insert(t.principal, {
          name: `floors-${kind}`,
          kind,
          protocol: 'openai_compatible',
          baseUrl,
        })
      ).id;

    const tier = async (
      port: PersistencePort,
      t: Floored,
      key: string,
      modelIds: string[],
    ): Promise<void> => {
      const existing = (await port.tiers.list(t.principal)).find((x) => x.key === key);
      const row = existing ?? (await port.tiers.insert(t.principal, { key }));
      await port.routingEntries.replaceForTier(t.principal, row.id, modelIds);
    };

    const rule = (
      port: PersistencePort,
      t: Floored,
      matchType: string,
      target: string,
      over: { headerName?: string; headerValue?: string; workloadClass?: string } = {},
    ): Promise<unknown> =>
      port.routingRules.insert(t.principal, {
        matchType,
        headerName: 'x-polyrouter-tier',
        headerValue: null,
        target,
        priority: 0,
        ...over,
      });

    beforeAll(async () => {
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      await pool.query('DELETE FROM model_price WHERE model_key = ANY($1)', [FLOOR_KEYS]);
      for (const [ext, [contextWindow, maxOutputTokens, supportsVision]] of Object.entries(ROWS)) {
        await port.pricing.insertVersion({
          modelKey: `openai:${ext}`,
          inputPricePer1m: 1,
          outputPricePer1m: 2,
          contextWindow,
          maxOutputTokens,
          supportsTools: true,
          supportsVision,
          supportsReasoning: true,
          source: 'manual',
          validFrom: new Date('2020-01-01T00:00:00.000Z'),
        });
      }
      one = await tenant(port, 'floors-one');
      two = await tenant(port, 'floors-two');
      const seed = async (t: Floored, names: string[]): Promise<Record<string, string>> => {
        const host = await provider(port, t, 'api_key', 'https://api.openai.com/v1');
        const ids: Record<string, string> = {};
        for (const ext of names) {
          const m = await port.models.createForProvider(t.principal, host, {
            externalModelId: ext,
          });
          ids[ext] = m!.id;
        }
        return ids;
      };

      const a = await seed(
        one,
        Object.keys(ROWS).filter((n) => n !== 'floor-x'),
      );
      const local = await provider(port, one, 'local', stub.url);
      const unknown = await port.models.createForProvider(one.principal, local, {
        externalModelId: 'floor-unknown',
      });
      await tier(port, one, 'default', [a['floor-a']!, a['floor-b']!]);
      await tier(port, one, 'high', [a['floor-c']!]);
      await tier(port, one, 'low', [a['floor-d']!]);
      await tier(port, one, 'tiny', [a['floor-tiny']!]);
      await tier(port, one, 'partly', [a['floor-a']!, unknown!.id]);
      await rule(port, one, 'auto_high', 'tier:high');
      await rule(port, one, 'auto_low', 'tier:low');
      await rule(port, one, 'auto_workload', `model:${a['floor-e']!}`, { workloadClass: 'code' });
      // `tiny` is reachable only through a header: a tier remap and another header's rule.
      await rule(port, one, 'header', 'tier:tiny', { headerValue: 'shopping' });
      await rule(port, one, 'header', 'tier:tiny', { headerName: 'x-env', headerValue: 'ci' });

      const b = await seed(two, ['floor-x']);
      const stubbed = await provider(port, two, 'local', stub.url);
      const small = await port.models.createForProvider(two.principal, stubbed, {
        externalModelId: 'gpt-floor-stub',
        listedContextWindow: 100,
      });
      await tier(port, two, 'default', [small!.id]);
      await tier(port, two, 'heavy', [b['floor-x']!]);
      await tier(port, one, 'heavy', [a['floor-c']!]);
    });

    afterAll(async () => {
      await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[one.userId, two.userId]]);
      await pool.query('DELETE FROM model_price WHERE model_key = ANY($1)', [FLOOR_KEYS]);
    });

    const entryOf = (
      body: { data: Record<string, unknown>[] },
      id: string,
    ): Record<string, unknown> => body.data.find((m) => m['id'] === id)!;

    const flat = (window: number): Record<string, unknown> => ({
      context_window: window,
      supports_tools: true,
      supports_reasoning: true,
    });
    const openAiFloor = (window: number, output: number): Record<string, unknown> => ({
      ...flat(window),
      context_length: window,
      max_input_tokens: window,
      top_provider: { max_completion_tokens: output },
      max_output_tokens: output,
      supported_parameters: ['tools', 'tool_choice', 'reasoning', 'include_reasoning'],
    });
    const anthropicFloor = (window: number, output: number): Record<string, unknown> => ({
      ...flat(window),
      max_input_tokens: window,
      max_tokens: output,
    });
    const openAiHead = (id: string): Record<string, unknown> => ({
      id,
      object: 'model',
      created: 0,
      owned_by: 'polyrouter',
    });
    const anthropicHead = (id: string): Record<string, unknown> => ({
      type: 'model',
      id,
      display_name: id,
      created_at: '1970-01-01T00:00:00.000Z',
    });

    it('serves each tier and auto its floor in both envelopes, and retrieves the same', async () => {
      const openai = (await list(one.key)).body;
      const anthropic = (await list(one.key, true)).body;
      // `default` mixes vision (absent, never false); `auto` is the minimum over default, high,
      // low and the workload model. `tiny` is header-only, so it is not counted.
      const expected: [string, number, number, boolean?][] = [
        ['default', 128_000, 8000],
        ['auto', 64_000, 4000],
        ['high', 1_000_000, 32_000, true],
        ['tiny', 4000, 100, true],
      ];
      for (const [id, window, output, vision] of expected) {
        const seen =
          vision === undefined
            ? { openai: {}, anthropic: {} }
            : {
                openai: {
                  supports_vision: vision,
                  architecture: { input_modalities: ['text', 'image'] },
                },
                anthropic: { supports_vision: vision },
              };
        expect(entryOf(openai, id)).toEqual({
          ...openAiHead(id),
          ...openAiFloor(window, output),
          ...seen.openai,
        });
        expect(entryOf(anthropic, id)).toEqual({
          ...anthropicHead(id),
          ...anthropicFloor(window, output),
          ...seen.anthropic,
        });
        expect((await retrieve(one.key, id)).body).toEqual(entryOf(openai, id));
        expect((await retrieve(one.key, id, true)).body).toEqual(entryOf(anthropic, id));
      }
      // One member nothing is known about withholds every figure.
      expect(entryOf(openai, 'partly')).toEqual(openAiHead('partly'));
      expect(entryOf(anthropic, 'partly')).toEqual(anthropicHead('partly'));
    });

    it('keeps the floors on the narrowed list, and a path pin changes none of them', async () => {
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const full = (await list(one.key)).body;
      const get = (path: string) =>
        request(server).get(path).set('Authorization', `Bearer ${one.key}`);
      const short = (await get('/v1/models?scope=tiers')).body;
      expect(short.data.length).toBeLessThan(full.data.length);
      for (const e of short.data as { id: string }[]) expect(e).toEqual(entryOf(full, e.id));
      // `auto` is not the pinned tier's figure: a path pin is client-chosen and not counted.
      expect((await get('/tier/tiny/v1/models')).body).toEqual(full);
      expect((await get('/tier/tiny/v1/models/auto')).body).toEqual(entryOf(full, 'auto'));
      expect((await get('/tier/tiny/v1/models?scope=tiers')).body).toEqual(short);
      try {
        await port.agents.update(one.principal, one.agentId, { modelListing: 'tiers' });
        expect((await get('/v1/models')).body).toEqual(short);
        expect((await get('/tier/high/v1/models')).body).toEqual(short);
      } finally {
        await port.agents.update(one.principal, one.agentId, { modelListing: 'all' });
      }
    });

    it("gives each tenant's same-keyed tier and auto only that tenant's floors", async () => {
      const mine = (await list(one.key)).body;
      const theirs = (await list(two.key)).body;
      expect(entryOf(mine, 'heavy')).toMatchObject({
        context_window: 1_000_000,
        max_output_tokens: 32_000,
      });
      expect(entryOf(theirs, 'heavy')).toMatchObject({
        context_window: 32_000,
        max_output_tokens: 2000,
      });
      // B's default is its stub model: a listed window, no cap, and no rule of A's.
      expect(entryOf(theirs, 'auto')).toEqual({
        ...openAiHead('auto'),
        context_window: 100,
        capabilities_estimated: true,
        context_length: 100,
        max_input_tokens: 100,
      });
      expect(entryOf(mine, 'auto')).toMatchObject({ context_window: 64_000 });
    });

    // Display only: the advertised window gates nothing.
    it('dispatches a prompt larger than the advertised floor exactly as a small one', async () => {
      for (const model of ['default', 'auto']) {
        const run = async (
          content: string,
        ): Promise<{ status: number; upstream: number; ctx: RecordingContext }> => {
          const calls = stub.requests.length;
          const rows = recorded.length;
          const res = await chat(two.key, { model, messages: [{ role: 'user', content }] });
          await new Promise((r) => setTimeout(r, 50));
          return {
            status: res.status,
            upstream: stub.requests.length - calls,
            ctx: recorded[rows]!.ctx,
          };
        };
        const short = await run('hi');
        const long = await run('x'.repeat(20_000));
        expect([short.status, short.upstream]).toEqual([200, 1]);
        expect([long.status, long.upstream]).toEqual([200, 1]);
        expect(Object.keys(long.ctx).sort()).toEqual(Object.keys(short.ctx).sort());
        for (const k of ['modelId', 'tierAssigned', 'decisionLayer', 'routingReason'] as const) {
          expect(long.ctx[k]).toBe(short.ctx[k]);
        }
      }
    });
  });

  it('chooses the envelope from anthropic-version, never the credential header', async () => {
    // The guard accepts EITHER credential header for either SDK, so the protocol
    // choice must not ride on it — otherwise drop-in and protocol contradict.
    for (const cred of ['bearer', 'x-api-key'] as const) {
      const base = () =>
        cred === 'bearer'
          ? request(server).get('/v1/models').set('Authorization', `Bearer ${A.key}`)
          : request(server).get('/v1/models').set('x-api-key', A.key);

      const oai = await base();
      expect(oai.status).toBe(200);
      expect(oai.body.object).toBe('list');
      expect(oai.body).not.toHaveProperty('has_more');

      const ant = await base().set('anthropic-version', AV);
      expect(ant.status).toBe(200);
      expect(ant.body.has_more).toBe(false);
      expect(ant.body.first_id).toBe('auto');
      expect(ant.body).not.toHaveProperty('object');
      expect(ant.body.data[0].type).toBe('model');
      expect(ant.body.data[0]).not.toHaveProperty('owned_by');
    }
  });

  it('advertises the identical id set in both envelopes', async () => {
    const oai = idsOf((await list(A.key)).body);
    const ant = idsOf((await list(A.key, true)).body);
    expect(ant).toEqual(oai);
    for (const ids of [oai, ant]) {
      // The same batch exclusion and the same ambiguity outcome under both shapes.
      expect(ids).not.toContain('openai/gpt-6-astra:batch');
      expect(ids.some((id) => id.endsWith(':openai/gpt-6-astra:batch'))).toBe(false);
      expect(ids).toContain('openai/gpt-6-astra');
      expect(ids).not.toContain('dup-model'); // on two providers → bare id withheld
      expect(ids.filter((id) => id.endsWith(':dup-model'))).toHaveLength(2);
      expect(ids).not.toContain('proxyB-secret');
    }
  });

  it('keeps every pre-change OpenAI key and adds metadata without nulls', async () => {
    const data = (await list(A.key)).body.data as Record<string, unknown>[];
    const entry = data.find((m) => m.id === 'gpt-4o')!;
    expect(entry).toMatchObject({ id: 'gpt-4o', object: 'model', owned_by: 'polyrouter' });
    expect(typeof entry.created).toBe('number');
    // These fixture providers are kind `local`, so the SHARED resolver prices them
    // free — the same figure the dashboard shows for them.
    expect(entry.pricing).toMatchObject({ is_free: true, source: 'local', estimated: false });
    // honest-model-capabilities: this fixture's provider is a localhost stub, so
    // it derives no catalog family and NO tier of the ladder describes it. That
    // is unknown, and unknown is ABSENT — a rendered `false` would assert the
    // model is known to lack tools, which is what this surface used to claim for
    // every model in existence.
    expect(entry).not.toHaveProperty('supports_tools');
    expect(entry).not.toHaveProperty('supports_vision');
    expect(entry).not.toHaveProperty('supports_reasoning');
    expect(entry).not.toHaveProperty('capabilities_estimated');
    // Never stored for these fixtures → absent, not null.
    expect(entry).not.toHaveProperty('context_window');

    // `auto` is bare here: its default tier's one member states no limit at all.
    expect(data.find((m) => m.id === 'auto')).toEqual({
      id: 'auto',
      object: 'model',
      created: entry.created,
      owned_by: 'polyrouter',
    });
  });

  // stop-pricing-subscriptions (task 2.2, 3.1): the listing resolves a custom provider's price under
  // its billing mode, through the same shared context the dashboard uses, in EVERY shape the catalog
  // is served in: the OpenAI list, the Anthropic list, the by-id route in both, and a model a later
  // sync adds.
  it("prices a custom provider's models under its billing mode in every envelope, by id and for a later-synced model, and every other entry as before", async () => {
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);
    const made: string[] = [];
    const providerIds = new Map<string, string>();
    try {
      const addCustom = async (billingMode: string, ext: string, own = false): Promise<void> => {
        const provider = await port.providers.insert(A.principal, {
          name: `custom-${billingMode}-${ext}`,
          kind: 'custom',
          protocol: 'openai_compatible',
          baseUrl: 'https://1.1.1.1/v1',
          billingMode,
        });
        made.push(provider.id);
        providerIds.set(ext, provider.id);
        await port.models.createForProvider(A.principal, provider.id, {
          externalModelId: ext,
          ...(own ? { inputPricePer1m: 1.5, outputPricePer1m: 3 } : {}),
        });
      };
      await addCustom('flat_rate', 'bm-flat');
      await addCustom('free', 'bm-free');
      await addCustom('per_token', 'bm-per-token');
      await addCustom('flat_rate', 'bm-flat-own', true);
      // A model a LATER sync adds to each plan-like provider: the sync path's own upsert, with no
      // per-model action (the suite runs no sync of its own; `/api/models` has the real-sync case).
      for (const ext of ['bm-flat', 'bm-free']) {
        await port.models.upsertForProvider(A.principal, providerIds.get(ext)!, {
          externalModelId: `${ext}-late`,
          lastSyncedAt: new Date(),
        });
      }
      const FLAT = {
        input_per_1m: 0,
        output_per_1m: 0,
        is_free: false,
        source: 'included',
        estimated: false,
      };
      const FREE = {
        input_per_1m: 0,
        output_per_1m: 0,
        is_free: true,
        source: 'provider',
        estimated: false,
      };
      // Every shape the catalog is served in, each asserted the same way.
      for (const anthropic of [false, true]) {
        const data = (await list(A.key, anthropic)).body.data as Record<string, unknown>[];
        const pricing = (id: string): unknown => data.find((m) => m.id === id)!.pricing;
        expect(pricing('bm-flat')).toEqual(FLAT);
        expect(pricing('bm-flat-late')).toEqual(FLAT);
        expect(pricing('bm-free')).toEqual(FREE);
        expect(pricing('bm-free-late')).toEqual(FREE);
        // The owner's own price wins over the provider's mode; a per-token provider has no price.
        expect(pricing('bm-flat-own')).toMatchObject({
          input_per_1m: 1.5,
          output_per_1m: 3,
          source: 'model',
        });
        expect(data.find((m) => m.id === 'bm-per-token')).not.toHaveProperty('pricing');
        // An entry on a provider with no mode is exactly as before.
        expect(pricing('gpt-4o')).toMatchObject({
          is_free: true,
          source: 'local',
          estimated: false,
        });
        // GET /v1/models/{id} carries the same pricing as the list entry, in this envelope, for the
        // bare id and the provider-qualified one.
        for (const [ext, expected] of [
          ['bm-flat', FLAT],
          ['bm-flat-late', FLAT],
          ['bm-free', FREE],
          ['bm-free-late', FREE],
        ] as const) {
          for (const id of [ext, `${providerIds.get(ext.replace('-late', ''))!}:${ext}`]) {
            const res = await retrieve(A.key, id, anthropic);
            expect(res.status).toBe(200);
            expect(res.body.pricing).toEqual(expected);
            expect(res.body).toEqual(data.find((m) => m.id === id));
          }
        }
        const own = await retrieve(A.key, 'bm-flat-own', anthropic);
        expect(own.body.pricing).toMatchObject({ source: 'model', input_per_1m: 1.5 });
        expect((await retrieve(A.key, 'bm-per-token', anthropic)).body).not.toHaveProperty(
          'pricing',
        );
      }
    } finally {
      for (const id of made) await port.providers.remove(A.principal, id);
    }
  });

  // stop-pricing-subscriptions (task 3.1, inference-proxy): a subscription provider's models carry the
  // included zero, never a figure from the catalog, the native-family row, the provider's listing or a
  // stale model-own price, in both envelopes, in the list and by id, and every other entry is untouched.
  it("prices a subscription provider's models as included, never from the catalog, in both envelopes and by id; an api_key provider on the same host still reports the catalog", async () => {
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);
    const made: string[] = [];
    const providerIds = new Map<string, string>();
    const OPENAI_HOST = 'https://api.openai.com/v1'; // family `openai`: exact key openai:gpt-5-described
    const AGGREGATOR_HOST = 'https://openrouter.ai/api/v1'; // family `openrouter`: native key anthropic:claude-described
    const LISTED = { listedInputPricePer1m: 7.5, listedOutputPricePer1m: 8.5, listedIsFree: false };
    const addProvider = async (
      name: string,
      kind: string,
      baseUrl: string,
      models: Record<string, object>,
    ): Promise<void> => {
      const provider = await port.providers.insert(A.principal, {
        name,
        kind,
        protocol: 'openai_compatible',
        baseUrl,
      });
      made.push(provider.id);
      providerIds.set(name, provider.id);
      for (const [externalModelId, extra] of Object.entries(models)) {
        await port.models.createForProvider(A.principal, provider.id, {
          externalModelId,
          ...extra,
        });
      }
    };
    const INCLUDED = {
      input_per_1m: 0,
      output_per_1m: 0,
      is_free: false,
      source: 'included',
      estimated: false,
    };
    try {
      // Every entry the suite already holds, before the new providers exist (the byte-identical
      // baseline for "every other entry").
      const baselines = new Map<boolean, Map<string, string>>();
      for (const anthropic of [false, true]) {
        const bytes = new Map<string, string>();
        for (const e of (await list(A.key, anthropic)).body.data as { id: string }[]) {
          bytes.set(e.id, JSON.stringify(e));
        }
        baselines.set(anthropic, bytes);
      }
      await addProvider('sub-direct', 'subscription', OPENAI_HOST, {
        // the exact catalog key (1 / 2) AND a listed claim (7.5 / 8.5)
        'gpt-5-described': LISTED,
      });
      await addProvider('sub-aggregator', 'subscription', AGGREGATOR_HOST, {
        // only the native-family row (3 / 15) describes it, beside a listed claim
        'anthropic/claude-described': LISTED,
      });
      await addProvider('sub-stale', 'subscription', OPENAI_HOST, {
        // a model-own price left from a former custom kind (11 / 12): never honoured on a plan
        'sub-stale-own': { inputPricePer1m: 11, outputPricePer1m: 12 },
      });
      await addProvider('control-direct', 'api_key', OPENAI_HOST, { 'gpt-5-described': LISTED });
      await addProvider('control-aggregator', 'api_key', AGGREGATOR_HOST, {
        'anthropic/claude-described': LISTED,
      });
      const q = (provider: string, ext: string): string => `${providerIds.get(provider)!}:${ext}`;

      for (const anthropic of [false, true]) {
        const data = (await list(A.key, anthropic)).body.data as Record<string, unknown>[];
        const entry = (id: string): Record<string, unknown> => {
          const e = data.find((m) => m.id === id);
          if (e === undefined) throw new Error(`entry ${id} is not listed`);
          return e;
        };
        const planIds = [
          q('sub-direct', 'gpt-5-described'),
          q('sub-aggregator', 'anthropic/claude-described'),
          q('sub-stale', 'sub-stale-own'),
          'sub-stale-own', // unambiguous, so the bare id is advertised too
        ];
        for (const id of planIds) {
          const pricing = entry(id)['pricing'] as Record<string, unknown>;
          expect(pricing).toEqual(INCLUDED);
          // No subscription entry carries a number from the catalog, the native-family row, the
          // provider's own listing or a stale model-own price: every figure on it is zero.
          expect(Object.values(pricing).filter((v) => typeof v === 'number')).toEqual([0, 0]);
          // ...and it is the same entry `GET /v1/models/{id}` returns.
          const res = await retrieve(A.key, id, anthropic);
          expect(res.status).toBe(200);
          expect(res.body).toEqual(entry(id));
        }
        // The plan model is still DESCRIBED by the catalog row it keys to.
        expect(entry(q('sub-direct', 'gpt-5-described'))).toMatchObject({
          context_window: 400_000,
          supports_tools: true,
          supports_vision: false,
        });
        expect(entry(q('sub-direct', 'gpt-5-described'))).not.toHaveProperty(
          'capabilities_estimated',
        );
        expect(entry(q('sub-aggregator', 'anthropic/claude-described'))).toMatchObject({
          supports_vision: true,
          context_window: 200_000,
          capabilities_estimated: true,
        });
        // An api_key provider on the same hosts with the same ids still reports the catalog figure
        // with its own provenance, estimate marking included.
        expect(entry(q('control-direct', 'gpt-5-described'))['pricing']).toEqual({
          input_per_1m: 1,
          output_per_1m: 2,
          is_free: false,
          source: 'manual',
          estimated: false,
        });
        expect(entry(q('control-aggregator', 'anthropic/claude-described'))['pricing']).toEqual({
          input_per_1m: 3,
          output_per_1m: 15,
          is_free: false,
          source: 'native_family',
          estimated: true,
        });
        // Whole-entry goldens, so a field added to or dropped from either shape fails here: the
        // plan entry differs from its api_key twin in `pricing` alone, and the twin is the entry an
        // api_key provider always had.
        const envelope = anthropic
          ? (id: string) => ({
              type: 'model',
              id,
              display_name: id,
              created_at: '1970-01-01T00:00:00.000Z',
            })
          : (id: string) => ({ id, object: 'model', created: 0, owned_by: 'polyrouter' });
        // add-tier-limits-to-models-listing: each envelope's own names beside the flat fields.
        const described = {
          context_window: 400_000,
          supports_tools: true,
          supports_vision: false,
          max_input_tokens: 400_000,
          ...(anthropic
            ? {}
            : {
                context_length: 400_000,
                architecture: { input_modalities: ['text'] },
                supported_parameters: ['tools', 'tool_choice'],
              }),
        };
        expect(entry(q('control-direct', 'gpt-5-described'))).toEqual({
          ...envelope(q('control-direct', 'gpt-5-described')),
          ...described,
          pricing: {
            input_per_1m: 1,
            output_per_1m: 2,
            is_free: false,
            source: 'manual',
            estimated: false,
          },
        });
        expect(entry(q('sub-direct', 'gpt-5-described'))).toEqual({
          ...envelope(q('sub-direct', 'gpt-5-described')),
          ...described,
          pricing: INCLUDED,
        });
        // Every OTHER entry is byte-identical to before the providers existed. The only entries
        // that left the listing are the two bare ids the new providers made ambiguous.
        const baseline = baselines.get(anthropic)!;
        const now = new Map(data.map((e) => [e.id as string, JSON.stringify(e)]));
        const vanished = [...baseline.keys()].filter((id) => !now.has(id)).sort();
        expect(vanished).toEqual(['anthropic/claude-described', 'gpt-5-described']);
        for (const [id, bytes] of baseline) {
          if (now.has(id)) expect(now.get(id)).toBe(bytes);
        }
      }
    } finally {
      for (const id of made) await port.providers.remove(A.principal, id);
    }
  });

  it('retrieves an id with separators, in either spelling, matching the listing', async () => {
    const data = (await list(A.key)).body.data as { id: string }[];
    const qualified = data.find((m) => m.id.endsWith(':openai/gpt-6-astra'))!.id;
    expect(qualified).toContain(':'); // "<providerId>:openai/gpt-6-astra" — spans segments

    const direct = await retrieve(A.key, qualified);
    expect(direct.status).toBe(200);
    expect(direct.body).toEqual(data.find((m) => m.id === qualified));

    // Percent-encoded and literal separators must not diverge.
    const encoded = await retrieve(A.key, encodeURIComponent(qualified));
    expect(encoded.status).toBe(200);
    expect(encoded.body).toEqual(direct.body);
  });

  it('reports a catalog-described model exactly as the catalog states it', async () => {
    const data = (await list(A.key)).body.data as Record<string, unknown>[];
    const entry = data.find((m) => m.id === 'gpt-5-described')!;
    expect(entry).toMatchObject({
      context_window: 400_000,
      supports_tools: true,
      supports_vision: false, // the catalog ASSERTS the negative
    });
    // …and says nothing about reasoning, so neither do we.
    expect(entry).not.toHaveProperty('supports_reasoning');
    // Everything came from the EXACT key, so nothing is marked an estimate.
    expect(entry).not.toHaveProperty('capabilities_estimated');
  });

  it('marks a model described only by its native-family row as estimated', async () => {
    const data = (await list(A.key)).body.data as Record<string, unknown>[];
    const entry = data.find((m) => m.id === 'anthropic/claude-described')!;
    expect(entry).toMatchObject({
      supports_vision: true,
      context_window: 200_000,
      capabilities_estimated: true,
    });
    expect(entry).not.toHaveProperty('supports_tools'); // the native row is silent
  });

  it('describes a model identically in both envelopes', async () => {
    const openaiBody = (await list(A.key)).body.data as Record<string, unknown>[];
    const anthropicBody = (await list(A.key, true)).body.data as Record<string, unknown>[];
    for (const id of ['gpt-5-described', 'anthropic/claude-described']) {
      const o = openaiBody.find((m) => m.id === id)!;
      const a = anthropicBody.find((m) => m.id === id)!;
      for (const k of [
        'context_window',
        'supports_tools',
        'supports_vision',
        'supports_reasoning',
        'capabilities_estimated',
      ]) {
        expect(a[k]).toEqual(o[k]); // same value, or absent in both
      }
    }
    // `auto` is bare in either envelope: nothing states its default member's limits.
    for (const body of [openaiBody, anthropicBody]) {
      const auto = body.find((m) => m.id === 'auto')!;
      expect(auto).not.toHaveProperty('supports_tools');
      expect(auto).not.toHaveProperty('capabilities_estimated');
    }
  });

  it('retrieves a virtual id whose members state nothing with no descriptive metadata', async () => {
    for (const id of ['auto', 'default', 'fast']) {
      const res = await retrieve(A.key, id);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id, object: 'model', owned_by: 'polyrouter' });
      expect(res.body).not.toHaveProperty('pricing');
      expect(res.body).not.toHaveProperty('supports_tools');
      expect(res.body).not.toHaveProperty('context_window');
    }
  });

  it('404s every id the listing hides, never a 400 batch_only_model', async () => {
    const ids = idsOf((await list(A.key)).body);
    const openaiProviderId = ids.find((id) => id.endsWith(':gpt-4o'))!.split(':')[0]!;
    const hidden = [
      'openai/gpt-6-astra:batch', // batch twin, bare
      `${openaiProviderId}:openai/gpt-6-astra:batch`, // batch twin, qualified
      'dup-model', // ambiguous bare id
      'proxyB-secret', // another tenant's model (invariant 5)
      'nope-not-a-model',
    ];
    for (const id of hidden) {
      const res = await retrieve(A.key, id);
      expect(res.status).toBe(404); // the catalog reports what IS in it…
      expect(res.body.error.code).toBe('model_not_found'); // …never batch_only_model
      expect(res.body.error.message).not.toMatch(/batch-priced variant/);
    }
    // Another tenant's row is indistinguishable from one that never existed.
    const other = await retrieve(A.key, 'proxyB-secret');
    const absent = await retrieve(A.key, 'nope-not-a-model');
    expect(other.body).toEqual(absent.body);
  });

  it("renders a retrieve failure in the caller's own error envelope", async () => {
    const ant = await retrieve(A.key, 'nope-not-a-model', true);
    expect(ant.status).toBe(404);
    expect(ant.body.type).toBe('error'); // Anthropic shape, not the OpenAI one
    expect(ant.body).not.toHaveProperty('error.code');
  });

  it('retrieves every listed id, in both envelopes', async () => {
    for (const anthropic of [false, true]) {
      const data = (await list(A.key, anthropic)).body.data as { id: string }[];
      expect(data.length).toBeGreaterThan(5);
      for (const entry of data) {
        const res = await retrieve(A.key, entry.id, anthropic);
        expect(res.status).toBe(200);
        expect(res.body).toEqual(entry); // list and retrieve agree, field for field
      }
    }
  });

  // --- batch-only variants (add-model-variant-detection) ---

  it('refuses a batch-only model with a 400 that names the base, in BOTH protocols', async () => {
    const oai = await chat(A.key, { model: 'openai/gpt-6-astra:batch', messages: [] });
    expect(oai.status).toBe(400); // NOT the 404 an unknown model gets
    expect(oai.body.error.code).toBe('batch_only_model');
    expect(oai.body.error.message).toMatch(/batch-priced variant/);
    expect(oai.body.error.message).toContain('openai/gpt-6-astra');

    const anthropic = await request(server)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${A.key}`)
      .send({ model: 'openai/gpt-6-astra:batch', messages: [], max_tokens: 16 });
    // The Anthropic envelope renders no `code`, so the distinction has to survive
    // in the STATUS and the message — both of which it does.
    expect(anthropic.status).toBe(400);
    expect(anthropic.body.type).toBe('error');
    expect(anthropic.body.error.message).toMatch(/batch-priced variant/);
    expect(anthropic.body.error.message).toContain('openai/gpt-6-astra');

    // The base model, asked for the same way, still routes.
    expect((await chat(A.key, { model: 'openai/gpt-6-astra', messages: [] })).status).toBe(200);
  });

  it("names each twin's OWN base, and does not promise a route for an orphan", async () => {
    const withBase = await chat(A.key, { model: 'openai/gpt-6-astra:batch', messages: [] });
    const orphan = await chat(A.key, { model: 'anthropic/claude-opus-5:batch', messages: [] });
    expect(withBase.body.error.message).toContain('use "openai/gpt-6-astra" instead');
    // No routable base on that provider → the base is STATED, never offered.
    expect(orphan.body.error.message).toContain('its base model is "anthropic/claude-opus-5"');
    expect(orphan.body.error.message).not.toContain('instead');
  });

  it('refuses pre-admission: no request_log row, and n > 1 still takes precedence', async () => {
    const before = await pool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM request_log WHERE owner_user_id = $1',
      [A.userId],
    );
    const refused = await chat(A.key, { model: 'openai/gpt-6-astra:batch', messages: [] });
    expect(refused.status).toBe(400);
    // Give the async log writer the same chance it would get for a real request.
    await new Promise((r) => setTimeout(r, 250));
    const after = await pool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM request_log WHERE owner_user_id = $1',
      [A.userId],
    );
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n); // nothing recorded as traffic

    // `n > 1` is rejected BEFORE routing, so it wins even on a batch-only model.
    const both = await chat(A.key, { model: 'openai/gpt-6-astra:batch', messages: [], n: 2 });
    expect(both.status).toBe(400);
    expect(both.body.error.message).toMatch(/n/);
    expect(both.body.error.code).not.toBe('batch_only_model');
  });

  it('keeps a routable variant fully routable', async () => {
    expect((await chat(A.key, { model: 'meta/llama:free', messages: [] })).status).toBe(200);
  });
});
