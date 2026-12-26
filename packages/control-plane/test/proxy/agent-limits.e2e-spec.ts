// Per-agent rate and concurrency limits end to end (add-agent-rate-and-concurrency-caps task
// 5.1): real Postgres and Redis, the real agent-key guard, recorder and in-flight registry, and a
// local stub upstream.
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  REDIS_CLIENT,
  userPrincipal,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import {
  CircuitBreaker,
  InMemoryBreakerStore,
  createProviderAdapter,
} from '@polyrouter/data-plane';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { Redis } from 'ioredis';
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
import { ObservabilityModule } from '../../src/observability/observability.module';
import { StreamDrainRegistry } from '../../src/proxy/stream-drain.registry';
import { StructuralRouter } from '../../src/proxy/structural/structural-router';
import { WorkloadRouter } from '../../src/proxy/workload/workload-router';
import { CascadeRouter } from '../../src/proxy/cascade/cascade-router';
import { DatabaseModule } from '../../src/database/database.module';
import { SemanticModule } from '../../src/semantic/semantic.module';
import { RedisModule } from '../../src/redis/redis.module';
import { AgentLimiter, agentLimitKeys } from '../../src/agent-limits/agent-limiter';
import { AgentLimitsModule } from '../../src/agent-limits/agent-limits.module';
import { RecordingModule } from '../../src/recording/recording.module';
import { InflightModule } from '../../src/inflight/inflight.module';
import { ProxyMetrics } from '../../src/observability/proxy-metrics';
import { startStubUpstream, type StubUpstream } from './stub-upstream';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/auth/auth.config';

const HMAC = 'a'.repeat(64);
const ID = 'x-polyrouter-request-id';
const msg = [{ role: 'user', content: 'hi' }];

/** One inference route: where to send for `model`, and what. */
interface Endpoint {
  readonly name: string;
  readonly path: (model: string) => string;
  readonly body: (model: string) => object;
}
const route = (name: string, body: Endpoint['body']): Endpoint => ({
  name,
  path: () => name,
  body,
});
const CHAT = route('/v1/chat/completions', (model) => ({ model, messages: msg }));
const MESSAGES = route('/v1/messages', (model) => ({ model, messages: msg, max_tokens: 16 }));
const RESPONSES = route('/v1/responses', (model) => ({ model, input: 'hi' }));
/** Every inference route, plain and under a tier path prefix (one tier per stub model, keyed
 * by the model's id, so the prefix picks the same upstream behaviour). */
const ROUTES: Endpoint[] = [CHAT, MESSAGES, RESPONSES].flatMap((e) => [
  e,
  {
    name: `/tier/<key>${e.name}`,
    path: (model: string) => `/tier/${model}${e.name}`,
    body: () => e.body('auto'),
  },
]);

describe('agent limits e2e (add-agent-rate-and-concurrency-caps)', () => {
  let app: INestApplication;
  /** The same application with its limiter pointed at a Redis that is not there. */
  let down: INestApplication;
  let downRedis: Redis;
  let baseUrl: string;
  let pool: Pool;
  let redis: Redis;
  let stub: StubUpstream;
  let userId: string;
  let agentId: string;
  let key: string;

  const boot = async (limiterRedis: Redis | null): Promise<INestApplication> => {
    let builder = Test.createTestingModule({
      imports: [
        SemanticModule,
        DatabaseModule,
        RedisModule,
        ObservabilityModule,
        RecordingModule,
        InflightModule,
        AgentLimitsModule,
      ],
      controllers: [ChatCompletionsController, MessagesController, ResponsesController],
      providers: [
        AgentApiKeyGuard,
        ProxyService,
        {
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
        {
          provide: PROXY_BREAKER,
          useFactory: (): CircuitBreaker => new CircuitBreaker(new InMemoryBreakerStore()),
        },
        { provide: ROUTING_CONFIG, useFactory: loadRoutingConfig },
        {
          provide: CALIBRATION_RAILS,
          useFactory: (): CalibrationRails => railsOf(loadCalibrationConfig()),
        },
        { provide: APP_FILTER, useClass: ProxyExceptionFilter },
      ],
    });
    if (limiterRedis !== null) {
      builder = builder.overrideProvider(AgentLimiter).useFactory({
        inject: [ProxyMetrics],
        factory: (metrics: ProxyMetrics) =>
          new AgentLimiter(
            limiterRedis,
            { redisTimeoutMs: 50, leaseMs: 60_000, concurrencyRetryAfterS: 5 },
            metrics,
          ),
      });
    }
    const made = (await builder.compile()).createNestApplication<NestExpressApplication>();
    configureApp(made, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await made.init();
    return made;
  };

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    process.env['API_KEY_HMAC_SECRET'] = HMAC;
    // Not the default, so the concurrency refusal is seen to read this setting.
    process.env['PROXY_THROTTLE_RETRY_AFTER_S'] = '17';
    stub = await startStubUpstream();
    pool = new Pool({
      connectionString: loadConfig<{ DATABASE_URL: string }>().DATABASE_URL,
      max: 2,
    });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    app = await boot(null);
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
    downRedis = new Redis('redis://127.0.0.1:1', { lazyConnect: true, retryStrategy: () => 100 });
    downRedis.on('error', () => undefined);
    down = await boot(downRedis);
    redis = app.get<Redis>(REDIS_CLIENT);
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);

    userId = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'al', $1, true) RETURNING id`,
        [`agent-limits-${Date.now()}@proxy.test`],
      )
    ).rows[0]!.id;
    const principal: Principal = userPrincipal(userId);
    await port.ensureDefaultTier(principal);
    const provider = await port.providers.insert(principal, {
      name: 'stub',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: stub.url,
    });
    const ids: Record<string, string> = {};
    for (const ext of ['gpt-4o', 'oai-slowtail', 'oai-neverend', 'oai-srvfail']) {
      const model = await port.models.createForProvider(principal, provider.id, {
        externalModelId: ext,
      });
      ids[ext] = model!.id;
    }
    const tiers = await port.tiers.list(principal);
    const fallbackTier = tiers.find((t) => t.key === 'default')!;
    await port.routingEntries.replaceForTier(principal, fallbackTier.id, [ids['gpt-4o']!]);
    for (const [ext, id] of Object.entries(ids)) {
      const tier = await port.tiers.insert(principal, { key: ext });
      await port.routingEntries.replaceForTier(principal, tier.id, [id]);
    }
    const minted = mintAgentKey(HMAC);
    agentId = (
      await pool.query<{ id: string }>(
        `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
         VALUES (gen_random_uuid(), $1, 'a', $2, $3, 'curl') RETURNING id`,
        [userId, minted.hash, minted.prefix],
      )
    ).rows[0]!.id;
    key = minted.key;
  }, 90_000);

  beforeEach(async () => {
    await redis.del(...Object.values(agentLimitKeys(agentId)));
  });

  afterAll(async () => {
    await redis.del(...Object.values(agentLimitKeys(agentId)));
    await app.close();
    await down.close();
    downRedis.disconnect();
    await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
    await pool.end();
    await stub.close();
  });

  const limit = (rpm: number | null, concurrent: number | null): Promise<unknown> =>
    pool.query(`UPDATE agent SET max_requests_per_minute = $2, max_concurrent = $3 WHERE id = $1`, [
      agentId,
      rpm,
      concurrent,
    ]);
  const send = (path: string, body: object, on: INestApplication = app): request.Test =>
    request(on.getHttpServer() as App)
      .post(path)
      .set('Authorization', `Bearer ${key}`)
      .send(body);
  const call = (e: Endpoint, model: string, extra: object = {}, on = app): request.Test =>
    send(e.path(model), { ...e.body(model), ...extra }, on);
  /** A live stream the test can hold and cut. */
  const open = async (e: Endpoint, model: string) => {
    const abort = new AbortController();
    const res = await fetch(`${baseUrl}${e.path(model)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...e.body(model), stream: true }),
      signal: abort.signal,
    });
    return { res, abort: () => abort.abort() };
  };
  const leases = (): Promise<number> => redis.zcard(agentLimitKeys(agentId).conc);
  const freed = async (): Promise<void> => {
    for (let i = 0; i < 200 && (await leases()) > 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(await leases()).toBe(0);
  };
  const rows = async (): Promise<number> =>
    Number(
      (
        await pool.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM request_log WHERE agent_id = $1`,
          [agentId],
        )
      ).rows[0]!.n,
    );
  const settledRows = async (atLeast: number): Promise<number> => {
    for (let i = 0; i < 200 && (await rows()) < atLeast; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 500));
    return rows();
  };

  const expectRefusal = (path: string, res: request.Response, code: string): string => {
    expect(res.status).toBe(429);
    expect(res.headers[ID]).toBeUndefined();
    expect(res.headers['x-should-retry']).toBeUndefined();
    const error = res.body.error as { type: string; message: string; code?: string };
    expect(error.type).toBe('rate_limit_error');
    if (path.endsWith('/v1/messages')) expect(res.body.type).toBe('error');
    else expect(error.code).toBe(code);
    return error.message;
  };

  it('caps the rate on every inference route, leaving no row for a refusal', async () => {
    await limit(2, null);
    const before = await rows();
    for (const e of [CHAT, MESSAGES]) {
      const res = await call(e, 'gpt-4o').expect(200);
      expect(res.headers[ID]).toBeDefined();
    }
    for (const e of ROUTES) {
      for (const stream of [false, true]) {
        const res = await call(e, 'gpt-4o', { stream });
        expect(expectRefusal(e.name, res, 'agent_rate_limit')).toBe(
          'this agent has reached its request rate limit',
        );
        const after = Number(res.headers['retry-after']);
        expect(after).toBeGreaterThanOrEqual(1);
        expect(after).toBeLessThanOrEqual(60);
      }
    }
    // The two admitted rows land through the async writer; the 12 refusals add none.
    expect(await settledRows(before + 2)).toBe(before + 2);
  });

  it('caps concurrency across every route, and frees the slot when the stream ends', async () => {
    await limit(null, 1);
    for (const holder of ROUTES) {
      const held = await open(holder, 'oai-slowtail');
      expect(held.res.status).toBe(200);
      for (const e of ROUTES) {
        const res = await call(e, 'gpt-4o');
        expectRefusal(e.name, res, 'agent_concurrency_limit');
        expect(res.headers['retry-after']).toBe('17');
      }
      await held.res.text(); // runs to completion
      await freed();
    }
  });

  it.each(ROUTES.map((e) => [e.name, e] as const))(
    'frees the slot when the client aborts %s mid-stream',
    async (name, e) => {
      await limit(null, 1);
      const held = await open(e, 'oai-neverend');
      expect(held.res.status).toBe(200);
      expectRefusal(name, await call(e, 'gpt-4o'), 'agent_concurrency_limit');
      held.abort();
      await freed();
      await call(e, 'gpt-4o').expect(200);
    },
  );

  it('frees the slot when the upstream fails', async () => {
    await limit(null, 1);
    await call(CHAT, 'oai-srvfail').expect(503);
    await freed();
    await call(CHAT, 'gpt-4o').expect(200);
  });

  it('applies a cleared limit to the next request, with no limiter keys for an unlimited agent', async () => {
    await limit(1, 1);
    await call(CHAT, 'gpt-4o').expect(200);
    await call(CHAT, 'gpt-4o').expect(429);
    await limit(null, null);
    await redis.del(...Object.values(agentLimitKeys(agentId)));
    for (let i = 0; i < 3; i += 1) await call(CHAT, 'gpt-4o').expect(200);
    expect(await redis.exists(...Object.values(agentLimitKeys(agentId)))).toBe(0);
  });

  it('admits and serves while the limiter’s Redis is down, counting the faults', async () => {
    await limit(1, 1);
    for (const e of ROUTES) await call(e, 'gpt-4o', {}, down).expect(200);
    const text = await down.get(ProxyMetrics).metricsText();
    expect(text).toContain(`polyrouter_agent_limit_faults_total ${String(ROUTES.length)}`);
  });
});
