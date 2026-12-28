// Throttle `Retry-After` e2e (add-retry-after-on-throttle tasks 4.1, 4.2, 4.4): real Postgres,
// real Redis breaker store, the real agent-key guard and adapters, and a local stub upstream
// that always refuses with its OWN `Retry-After`, which must never reach the client.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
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
  RedisBreakerStore,
  createProviderAdapter,
} from '@polyrouter/data-plane';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import type { Redis } from 'ioredis';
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
  type ProxyRuntime,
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
import { RequestRecorder } from '../../src/recording/request-recorder';
import { BodyCaptureService } from '../../src/body-capture/body-capture.service';
import { ObservabilityModule } from '../../src/observability/observability.module';
import { StreamDrainRegistry } from '../../src/proxy/stream-drain.registry';
import { StructuralRouter } from '../../src/proxy/structural/structural-router';
import { WorkloadRouter } from '../../src/proxy/workload/workload-router';
import { CascadeRouter } from '../../src/proxy/cascade/cascade-router';
import { DatabaseModule } from '../../src/database/database.module';
import { SemanticModule } from '../../src/semantic/semantic.module';
import { RedisModule } from '../../src/redis/redis.module';
import { boundedBreakerRedis } from '../../src/redis/bounded-breaker-redis';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/auth/auth.config';

const HMAC = 'a'.repeat(64);
const UPSTREAM_DELAY = '86399';
const UPSTREAM_DATE = 'Wed, 21 Oct 2099 07:28:00 GMT';
const UPSTREAM_TEXT = 'UPSTREAM_MARKER_retry_zzz';

const msg = [{ role: 'user', content: 'hi' }];
/** Each inference endpoint with a minimal body for `model`. */
const ENDPOINTS = [
  ['/v1/chat/completions', (model: string) => ({ model, messages: msg })],
  ['/v1/messages', (model: string) => ({ model, messages: msg, max_tokens: 16 })],
  ['/v1/responses', (model: string) => ({ model, input: 'hi' })],
] as const;

describe('throttle Retry-After e2e (add-retry-after-on-throttle)', () => {
  let on: INestApplication;
  let off: INestApplication;
  let pool: Pool;
  let redis: Redis;
  let stub: Server;
  let userId: string;
  let principal: Principal;
  let key: string;
  let upstreamCalls = 0;
  /** provider ids by stub behaviour, so each breaker can be reset on its own. */
  const providers: Record<string, string> = {};

  const boot = async (throttleRetryAfterS: number | null): Promise<INestApplication> => {
    const moduleRef = await Test.createTestingModule({
      imports: [SemanticModule, DatabaseModule, RedisModule, ObservabilityModule],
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
        { provide: RequestRecorder, useValue: { record: () => 'req' } },
        {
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
        {
          provide: PROXY_RUNTIME,
          useFactory: (): ProxyRuntime => ({
            ...loadProxyRuntime(),
            ...(throttleRetryAfterS !== null ? { throttleRetryAfterS } : {}),
          }),
        },
        { provide: PROXY_ADAPTER_FACTORY, useValue: createProviderAdapter },
        {
          provide: PROXY_BREAKER,
          inject: [REDIS_CLIENT],
          useFactory: (r: Redis): CircuitBreaker =>
            new CircuitBreaker(new RedisBreakerStore(boundedBreakerRedis(r)), {
              fallback: new InMemoryBreakerStore(),
            }),
        },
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
    return app;
  };

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    process.env['API_KEY_HMAC_SECRET'] = HMAC;

    // The model name picks the status: `s429`, `s503`.
    stub = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        upstreamCalls += 1;
        const model = String((JSON.parse(raw || '{}') as { model?: string }).model);
        const status = model.startsWith('s503') ? 503 : 429;
        res.writeHead(status, {
          'content-type': 'application/json',
          'retry-after': model.endsWith('date')
            ? UPSTREAM_DATE
            : model.endsWith('junk')
              ? `${UPSTREAM_TEXT}-soon`
              : UPSTREAM_DELAY,
        });
        res.end(JSON.stringify({ error: { message: UPSTREAM_TEXT } }));
      });
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${String((stub.address() as AddressInfo).port)}`;

    pool = new Pool({
      connectionString: loadConfig<{ DATABASE_URL: string }>().DATABASE_URL,
      max: 2,
    });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    on = await boot(null);
    off = await boot(0);
    redis = on.get<Redis>(REDIS_CLIENT);
    const port = on.get<PersistencePort>(PERSISTENCE_PORT);
    const models: Record<string, string> = {};

    userId = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'ra', $1, true) RETURNING id`,
        [`retry-after-${Date.now()}@proxy.test`],
      )
    ).rows[0]!.id;
    principal = userPrincipal(userId);
    await port.ensureDefaultTier(principal);
    for (const ext of ['s429', 's429date', 's429junk', 's503', 's503open']) {
      const provider = await port.providers.insert(principal, {
        name: ext,
        kind: 'local',
        protocol: 'openai_compatible',
        baseUrl: url,
      });
      providers[ext] = provider.id;
      const model = await port.models.createForProvider(principal, provider.id, {
        externalModelId: ext,
      });
      models[ext] = model!.id;
      const tier = await port.tiers.insert(principal, { key: ext });
      await port.routingEntries.replaceForTier(principal, tier.id, [model!.id]);
    }
    const skipTier = await port.tiers.insert(principal, { key: 'limit-skip' });
    await port.routingEntries.replaceForTier(principal, skipTier.id, [
      models['s429']!,
      models['s503open']!,
    ]);
    const minted = mintAgentKey(HMAC);
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES (gen_random_uuid(), $1, 'a', $2, $3, 'curl')`,
      [userId, minted.hash, minted.prefix],
    );
    key = minted.key;
  }, 90_000);

  const resetBreakers = async (): Promise<void> => {
    await redis.del(...Object.values(providers).map((id) => `cb:${id}`));
  };
  beforeEach(resetBreakers);

  afterAll(async () => {
    await resetBreakers();
    await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
    await on.close();
    await off.close();
    await pool.end();
    await new Promise<void>((r) => stub.close(() => r()));
  });

  const send = (app: INestApplication, path: string, body: object): request.Test =>
    request(app.getHttpServer() as App)
      .post(path)
      .set('Authorization', `Bearer ${key}`)
      .send(body);

  const expectNoUpstreamValue = (res: request.Response): void => {
    const wire = JSON.stringify(res.headers) + res.text;
    for (const value of [UPSTREAM_DELAY, UPSTREAM_DATE, UPSTREAM_TEXT]) {
      expect(wire).not.toContain(value);
    }
  };

  it('answers an upstream 429 or 503 with its own delay, never the upstream value', async () => {
    const written: string[] = [];
    const spies = [process.stdout, process.stderr].map((out) =>
      jest.spyOn(out, 'write').mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      }),
    );
    try {
      for (const [model, status, code] of [
        ['s429', 429, 'rate_limited'],
        ['s429date', 429, 'rate_limited'],
        ['s429junk', 429, 'rate_limited'],
        ['s503', 503, 'upstream_unavailable'],
      ] as const) {
        for (const [path, body] of ENDPOINTS) {
          for (const stream of [false, true]) {
            await resetBreakers();
            const res = await send(on, path, { ...body(model), stream });
            expect(res.status).toBe(status);
            expect(res.headers['retry-after']).toBe('5');
            expect(res.headers['x-should-retry']).toBeUndefined();
            if (path === '/v1/messages') expect(res.body.type).toBe('error');
            else expect(res.body.error.code).toBe(code);
            expectNoUpstreamValue(res);
          }
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const logs = written.join('');
    expect(logs).not.toContain(UPSTREAM_DELAY);
    expect(logs).not.toContain(UPSTREAM_TEXT);
  });

  it('carries it under a /tier/<key>/v1 base URL too', async () => {
    for (const [path, body] of ENDPOINTS) {
      const res = await send(on, `/tier/s429${path}`, body('auto'));
      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBe('5');
    }
  });

  it('an open circuit reports the cooldown it has left, with no upstream call', async () => {
    const body = { model: 's503open', messages: msg };
    for (let i = 0; i < 5; i += 1) await send(on, '/v1/chat/completions', body).expect(503);
    const before = upstreamCalls;
    const fresh = await send(on, '/v1/chat/completions', body);
    expect(fresh.status).toBe(503);
    expect(['29', '30']).toContain(fresh.headers['retry-after']);
    // Age the record 12 s on the Redis server clock: 18 s remain.
    const [s, us] = await redis.time();
    const now = Number(s) * 1000 + Math.floor(Number(us) / 1000);
    await redis.hset(`cb:${providers['s503open']!}`, 'openedAt', now - 12_000);
    for (const [path, make] of ENDPOINTS) {
      const res = await send(on, path, make('s503open'));
      expect(res.status).toBe(503);
      expect(['17', '18']).toContain(res.headers['retry-after']);
    }
    expect(upstreamCalls).toBe(before);
  });

  it('preserves a dispatched rate limit over a final circuit skip on all inference endpoints', async () => {
    const prime = { model: 's503open', messages: msg };
    for (let i = 0; i < 5; i += 1) await send(on, '/v1/chat/completions', prime).expect(503);
    for (const [path, body] of ENDPOINTS) {
      for (const stream of [false, true]) {
        // Only the terminal provider stays tripped between cases.
        await redis.del(`cb:${providers['s429']!}`);
        const before = upstreamCalls;
        const res = await send(on, `/tier/limit-skip${path}`, { ...body('auto'), stream });
        expect(res.status).toBe(429);
        expect(res.headers['retry-after']).toBe('5');
        expect(upstreamCalls - before).toBe(1);
      }
    }
  });

  it('PROXY_THROTTLE_RETRY_AFTER_S=0 restores the answer as it was before the change', async () => {
    // The shape captured from the unchanged `PROVIDER_MAP` rendering: these header names, this
    // status and these body bytes, and nothing else.
    const HEADERS = [
      'connection',
      'content-length',
      'content-type',
      'date',
      'etag',
      'x-polyrouter-request-id',
      'x-powered-by',
    ];
    const bodyFor = (path: string, type: string, message: string, code: string): string =>
      path === '/v1/messages'
        ? JSON.stringify({ type: 'error', error: { type, message } })
        : JSON.stringify({ error: { message, type, code } });
    const check = async (
      model: string,
      status: number,
      type: string,
      message: string,
      code: string,
    ): Promise<void> => {
      for (const [path, make] of ENDPOINTS) {
        const res = await send(off, path, make(model));
        expect(res.status).toBe(status);
        expect(Object.keys(res.headers).sort()).toEqual(HEADERS);
        expect(res.text).toBe(bodyFor(path, type, message, code));
      }
    };
    await check('s429', 429, 'rate_limit_error', 'upstream rate limited', 'rate_limited');
    await resetBreakers();
    await check('s503', 503, 'api_error', 'upstream unavailable', 'upstream_unavailable');
    // And with the circuit open.
    for (let i = 0; i < 5; i += 1) {
      await send(off, '/v1/chat/completions', { model: 's503open', messages: msg });
    }
    const before = upstreamCalls;
    await check('s503open', 503, 'api_error', 'upstream unavailable', 'upstream_unavailable');
    expect(upstreamCalls).toBe(before);
  });
});
