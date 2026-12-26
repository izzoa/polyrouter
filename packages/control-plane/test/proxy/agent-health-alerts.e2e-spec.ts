// The per-agent failure alert from the real proxy path (add-agent-health-alerts tasks 3.3, 5.3):
// real Postgres, Redis, agent-key guard, recorder and producers, a local stub upstream, and a
// captured (or wedged) notification service.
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
import { Pool } from 'pg';
import { Redis } from 'ioredis';
import { configureApp } from '../../src/app.setup';
import { AgentApiKeyGuard } from '../../src/auth/agent-key.guard';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { ChatCompletionsController } from '../../src/proxy/chat-completions.controller';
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
import { AgentLimitsModule } from '../../src/agent-limits/agent-limits.module';
import { RecordingModule } from '../../src/recording/recording.module';
import { InflightModule } from '../../src/inflight/inflight.module';
import { startStubUpstream, type StubUpstream } from './stub-upstream';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';
import { PRODUCERS_CONFIG, type ProducersConfig } from '../../src/producers/producers.config';
import { NotificationService } from '../../src/notifications/notification.service';
import type { NotificationEvent } from '../../src/notifications/notification.types';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/auth/auth.config';

const HMAC = 'a'.repeat(64);
const msg = [{ role: 'user', content: 'hi' }];
const CONFIG: ProducersConfig = {
  mode: 'selfhosted',
  allowedEndpoints: [],
  systemSmtp: undefined,
  failureThreshold: 1000,
  failureWindowMs: 3_600_000,
  weeklyEnabled: false,
  weeklyCron: '0 8 * * 1',
  agentFailureThreshold: 2,
  agentFailureWindowMs: 3_600_000,
  agentSilentSweepMs: 0,
};

describe('per-agent failure alert through the proxy (add-agent-health-alerts)', () => {
  let app: INestApplication;
  let baseUrl: string;
  let pool: Pool;
  let redis: Redis;
  let stub: StubUpstream;
  let userId: string;
  const events: NotificationEvent[] = [];
  /** A notification path that never answers, as a wedged queue would. */
  let wedged = false;
  const emit = (event: NotificationEvent): Promise<void> => {
    if (wedged) return new Promise<void>(() => undefined);
    events.push(event);
    return Promise.resolve();
  };

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    process.env['API_KEY_HMAC_SECRET'] = HMAC;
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
    const moduleRef = await Test.createTestingModule({
      imports: [
        SemanticModule,
        DatabaseModule,
        RedisModule,
        ObservabilityModule,
        RecordingModule,
        InflightModule,
        AgentLimitsModule,
      ],
      controllers: [ChatCompletionsController],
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
        NotificationProducers,
        { provide: NotificationService, useValue: { emit } },
        { provide: PRODUCERS_CONFIG, useValue: CONFIG },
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
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
    redis = app.get<Redis>(REDIS_CLIENT);
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);

    userId = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'ah', $1, true) RETURNING id`,
        [`agent-health-${Date.now()}@proxy.test`],
      )
    ).rows[0]!.id;
    const principal: Principal = userPrincipal(userId);
    await port.ensureDefaultTier(principal);
    const tiers = await port.tiers.list(principal);
    // One provider per upstream behaviour, so the failing one's breaker opens alone.
    for (const ext of ['gpt-4o', 'oai-neverend', 'oai-srvfail']) {
      const provider = await port.providers.insert(principal, {
        name: ext,
        kind: 'local',
        protocol: 'openai_compatible',
        baseUrl: stub.url,
      });
      const model = await port.models.createForProvider(principal, provider.id, {
        externalModelId: ext,
      });
      const tier =
        ext === 'gpt-4o'
          ? tiers.find((t) => t.key === 'default')!
          : await port.tiers.insert(principal, { key: ext });
      await port.routingEntries.replaceForTier(principal, tier.id, [model!.id]);
    }
  }, 90_000);

  afterAll(async () => {
    await app.close();
    await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
    await pool.end();
    await stub.close();
  });

  const newAgent = async (name: string): Promise<{ id: string; key: string }> => {
    const minted = mintAgentKey(HMAC);
    const id = (
      await pool.query<{ id: string }>(
        `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'curl') RETURNING id`,
        [userId, name, minted.hash, minted.prefix],
      )
    ).rows[0]!.id;
    return { id, key: minted.key };
  };
  const call = (key: string, model: string, extra: object = {}, signal?: AbortSignal) =>
    fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: msg, ...extra }),
      ...(signal !== undefined ? { signal } : {}),
    });
  const counterKeys = (agentId: string): Promise<string[]> =>
    redis.keys(`spike:agent:${userId}:${agentId}:*`);
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 500));
  const spikes = (agentId: string): NotificationEvent[] =>
    events.filter((e) => e.type === 'agent_failures_spike' && e.scope.agentId === agentId);

  it('counts the calling agent’s recorded errors and alerts it once', async () => {
    const failing = await newAgent('nightly');
    const healthy = await newAgent('healthy');
    for (let i = 0; i < 4; i += 1)
      expect((await call(failing.key, 'oai-srvfail')).status).toBe(503);
    expect((await call(healthy.key, 'oai-srvfail')).status).toBe(503);
    await settle();
    expect(spikes(failing.id)).toEqual([
      {
        type: 'agent_failures_spike',
        scope: { ownerUserId: userId, agentId: failing.id, lifecycleId: expect.any(String) },
        fields: { agentName: 'nightly', count: 2 },
      },
    ]);
    expect(spikes(healthy.id)).toEqual([]);
    expect(events.filter((e) => e.type === 'request_failures_spike')).toEqual([]);
  });

  it('counts nothing for a client that aborts', async () => {
    const agent = await newAgent('aborter');
    for (let i = 0; i < 3; i += 1) {
      const abort = new AbortController();
      const res = await call(agent.key, 'oai-neverend', { stream: true }, abort.signal);
      expect(res.status).toBe(200);
      await res.body!.getReader().read();
      abort.abort();
    }
    await settle();
    expect(await counterKeys(agent.id)).toEqual([]);
    expect(spikes(agent.id)).toEqual([]);
  });

  it('leaves requests unaffected while the notification path is wedged', async () => {
    wedged = true;
    try {
      const agent = await newAgent('wedged');
      const results = await Promise.all([
        call(agent.key, 'oai-srvfail'),
        call(agent.key, 'oai-srvfail'),
        call(agent.key, 'gpt-4o'),
        call(agent.key, 'oai-srvfail'),
      ]);
      expect(results.map((r) => r.status)).toEqual([503, 503, 200, 503]);
      for (const r of results) await r.text();
      expect((await call(agent.key, 'gpt-4o')).status).toBe(200);
    } finally {
      wedged = false;
    }
  }, 20_000);
});
