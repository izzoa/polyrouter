// High-effort output raise e2e (raise-output-limit-for-high-effort): real Postgres, real
// routing and recording, and the REAL provider adapters against a local stub upstream, so the
// assertions are on wire bodies and call counts. Providers carry family-host base_urls (they
// resolve exact catalog keys); the adapter factory re-points each at the stub, which dials
// nothing public. The SSRF guard still DNS-resolves those hosts at adapter build.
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
  encryptSecret,
  serializePlainCredential,
  userPrincipal,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import {
  CircuitBreaker,
  InMemoryBreakerStore,
  createProviderAdapter,
  type ProviderConfig,
} from '@polyrouter/data-plane';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { configureApp } from '../../src/app.setup';
import { mountBodyParsing } from '../../src/auth/mount';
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
import { BodyCaptureService } from '../../src/body-capture/body-capture.service';
import { ObservabilityModule } from '../../src/observability/observability.module';
import { ProxyMetrics } from '../../src/observability/proxy-metrics';
import { StreamDrainRegistry } from '../../src/proxy/stream-drain.registry';
import { StructuralRouter } from '../../src/proxy/structural/structural-router';
import { StructuralBaselineStore } from '../../src/proxy/structural/structural-baseline.store';
import { WorkloadRouter } from '../../src/proxy/workload/workload-router';
import { CascadeRouter } from '../../src/proxy/cascade/cascade-router';
import { LogWriter } from '../../src/recording/log-writer';
import { RecordingModule } from '../../src/recording/recording.module';
import { DatabaseModule } from '../../src/database/database.module';
import { SemanticModule } from '../../src/semantic/semantic.module';
import { RedisModule } from '../../src/redis/redis.module';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/auth/auth.config';

const HMAC = 'a'.repeat(64);
const CAP = 943_718;

interface Call {
  readonly model: string;
  readonly limit: number | undefined;
  readonly raw: string;
  readonly body: Record<string, unknown>;
}

/** Every call that reached the stub. */
const calls: Call[] = [];

/** What the stub refuses, by model: a status for a call carrying this limit, or null. */
function refusal(model: string, limit: number): number | null {
  if (model === 'oraise-picky') return limit > 1024 ? 400 : null;
  if (model === 'oraise-broken') return limit > 1024 ? 400 : 422;
  if (model === 'oraise-cheap') return 429;
  return null;
}

function startStub(): Server {
  return createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      const model = String(body['model']);
      const limit = (body['max_completion_tokens'] ?? body['max_tokens']) as number | undefined;
      calls.push({ model, limit, raw, body });
      const status = refusal(model, limit ?? 0);
      if (status !== null) {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `refused-${String(status)}`,
              ...(status === 422 ? { code: 'context_length_exceeded' } : {}),
            },
          }),
        );
        return;
      }
      const usage = { prompt_tokens: 100, completion_tokens: 900, total_tokens: 1000 };
      if ((req.url ?? '').endsWith('/messages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'm1',
            type: 'message',
            role: 'assistant',
            model,
            content: [{ type: 'text', text: '{"ok":true}' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 100, output_tokens: 900 },
          }),
        );
        return;
      }
      if (body['stream'] === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (choices: unknown[], extra: object = {}): void => {
          res.write(
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model, choices, ...extra })}\n\n`,
          );
        };
        chunk([{ index: 0, delta: { role: 'assistant', content: '{"ok":true}' } }]);
        chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]);
        chunk([], { usage });
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: '{"ok":true}' },
              finish_reason: 'stop',
            },
          ],
          usage,
        }),
      );
    });
  });
}

describe('high-effort output raise e2e (raise-output-limit-for-high-effort)', () => {
  let on: INestApplication;
  let off: INestApplication;
  let pool: Pool;
  let stub: Server;
  let port: PersistencePort;
  let userId: string;
  let otherUserId: string;
  let principal: Principal;
  let key: string;

  const boot = async (outputLimitRaise: boolean): Promise<INestApplication> => {
    const stubUrl = `http://127.0.0.1:${String((stub.address() as AddressInfo).port)}`;
    const moduleRef = await Test.createTestingModule({
      imports: [SemanticModule, DatabaseModule, RecordingModule, RedisModule, ObservabilityModule],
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
        StructuralRouter,
        WorkloadRouter,
        CascadeRouter,
        {
          provide: BodyCaptureService,
          useValue: {
            maxBytes: 262_144,
            contextFor: () =>
              Promise.resolve({ mode: 'off', override: null, retentionDays: null, epoch: 0 }),
          },
        },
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
          useFactory: (): ProxyRuntime => ({ ...loadProxyRuntime(), outputLimitRaise }),
        },
        {
          provide: PROXY_ADAPTER_FACTORY,
          useValue: (config: ProviderConfig) =>
            // `local` is what lets the guard reach a loopback stub; the ROW keeps its billed kind.
            createProviderAdapter({ ...config, baseUrl: stubUrl, kind: 'local' }),
        },
        { provide: PROXY_BREAKER, useValue: new CircuitBreaker(new InMemoryBreakerStore()) },
        { provide: ROUTING_CONFIG, useFactory: loadRoutingConfig },
        {
          provide: CALIBRATION_RAILS,
          useFactory: (): CalibrationRails => railsOf(loadCalibrationConfig()),
        },
        {
          provide: StructuralBaselineStore,
          inject: [REDIS_CLIENT],
          useFactory: (redis: Redis): StructuralBaselineStore =>
            new StructuralBaselineStore(redis, HMAC),
        },
        { provide: APP_FILTER, useClass: ProxyExceptionFilter },
      ],
    }).compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    mountBodyParsing(
      app.getHttpAdapter().getInstance(),
      app.get<ProxyRuntime>(PROXY_RUNTIME).maxBodyBytes,
    );
    await app.init();
    return app;
  };

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    process.env['API_KEY_HMAC_SECRET'] = HMAC;
    process.env['ROUTING_AUTO_LAYERS'] = 'structural,cascade';

    pool = new Pool({
      connectionString: loadConfig<{ DATABASE_URL: string }>().DATABASE_URL,
      max: 2,
    });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    stub = startStub();
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
    on = await boot(true);
    off = await boot(false);
    port = on.get<PersistencePort>(PERSISTENCE_PORT);

    const newUser = async (): Promise<string> =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'or', $1, true) RETURNING id`,
          [`oraise-${Date.now()}-${Math.random()}@proxy.test`],
        )
      ).rows[0]!.id;
    userId = await newUser();
    otherUserId = await newUser();
    principal = userPrincipal(userId);

    const provider = async (
      owner: Principal,
      name: string,
      protocol: 'openai_compatible' | 'anthropic_compatible' = 'openai_compatible',
    ): Promise<string> =>
      (
        await port.providers.insert(owner, {
          name,
          // A billed kind, so the recorded row carries the catalog unit prices.
          kind: 'api_key',
          encryptedCredentials: encryptSecret(serializePlainCredential('sk-stub'), 'c'.repeat(64)),
          protocol,
          baseUrl:
            protocol === 'openai_compatible'
              ? 'https://api.openai.com'
              : 'https://api.anthropic.com',
        })
      ).id;
    const modelId: Record<string, string> = {};
    const add = async (
      owner: Principal,
      providerId: string,
      ext: string,
      listedWindow?: number,
    ): Promise<string> => {
      const model = (await port.models.createForProvider(owner, providerId, {
        externalModelId: ext,
      }))!;
      if (listedWindow !== undefined) {
        await pool.query('UPDATE model SET listed_context_window = $1 WHERE id = $2', [
          listedWindow,
          model.id,
        ]);
      }
      return model.id;
    };

    const openai = await provider(principal, 'oraise-openai');
    modelId['oraise-flash'] = await add(principal, openai, 'oraise-flash', 1_048_576);
    for (const ext of ['oraise-picky', 'oraise-strong']) {
      modelId[ext] = await add(principal, openai, ext);
    }
    // The failing members sit on providers of their own, so no breaker is shared.
    for (const ext of ['oraise-broken', 'oraise-cheap']) {
      modelId[ext] = await add(principal, await provider(principal, ext), ext);
    }
    const anthropic = await provider(principal, 'oraise-anthropic', 'anthropic_compatible');
    modelId['oraise-claude'] = await add(principal, anthropic, 'oraise-claude');
    // Another tenant's row for the same external id states a tiny window.
    const theirs = userPrincipal(otherUserId);
    await add(theirs, await provider(theirs, 'theirs'), 'oraise-flash', 2_000);

    const price = async (
      modelKey: string,
      maxOutputTokens: number,
      contextWindow: number,
    ): Promise<void> => {
      await port.pricing.insertVersion({
        modelKey,
        inputPricePer1m: 1,
        outputPricePer1m: 2,
        maxOutputTokens,
        contextWindow,
        source: 'manual',
        validFrom: new Date('2026-01-01T00:00:00Z'),
      });
    };
    modelId['oraise-narrow'] = await add(principal, openai, 'oraise-narrow', 10_000);
    await price('openai:oraise-narrow', 64_000, 200_000);
    await price('openai:oraise-flash', CAP, 1_310_720);
    await price('openai:oraise-picky', 100_000, 200_000);
    await price('openai:oraise-broken', 100_000, 200_000);
    await price('openai:oraise-cheap', 32_000, 128_000);
    await price('openai:oraise-strong', 64_000, 200_000);
    await price('anthropic:oraise-claude', 64_000, 200_000);

    await port.ensureDefaultTier(principal);
    const tiers = new Map((await port.tiers.list(principal)).map((t) => [t.key, t.id]));
    const setTier = async (name: string, exts: string[]): Promise<void> => {
      const id = tiers.get(name) ?? (await port.tiers.insert(principal, { key: name })).id;
      tiers.set(name, id);
      await port.routingEntries.replaceForTier(
        principal,
        id,
        exts.map((e) => modelId[e]!),
      );
    };
    await setTier('default', ['oraise-flash']);
    await setTier('flash-t', ['oraise-flash']);
    await setTier('picky-t', ['oraise-picky']);
    await setTier('claude-t', ['oraise-claude']);
    await setTier('cheap-t', ['oraise-cheap']);
    await setTier('strong-t', ['oraise-strong']);
    for (const [matchType, tierKey] of [
      ['auto_high', 'strong-t'],
      ['auto_low', 'cheap-t'],
    ] as const) {
      await port.routingRules.insert(principal, {
        matchType,
        headerName: 'x-polyrouter-tier',
        headerValue: null,
        target: `tier:${tierKey}`,
        priority: 0,
      });
    }

    const minted = mintAgentKey(HMAC);
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES (gen_random_uuid(), $1, 'a', $2, $3, 'curl')`,
      [userId, minted.hash, minted.prefix],
    );
    key = minted.key;
  }, 90_000);

  afterAll(async () => {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[userId, otherUserId]]);
    await pool.query(`DELETE FROM model_price WHERE model_key LIKE '%:oraise-%'`);
    await on.close();
    await off.close();
    await pool.end();
    await new Promise<void>((r) => stub.close(() => r()));
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM request_log WHERE owner_user_id = $1', [userId]);
    calls.length = 0;
  });

  const post = async (
    path: string,
    body: object,
    app: INestApplication = on,
  ): Promise<request.Response> => {
    const res = await request(app.getHttpServer() as App)
      .post(path)
      .set('Authorization', `Bearer ${key}`)
      .send(body);
    await app.get(LogWriter).flush();
    return res;
  };
  const rows = async (): Promise<Record<string, unknown>[]> =>
    (await port.requestLogs.list(principal)) as unknown as Record<string, unknown>[];
  const onlyRow = async (): Promise<Record<string, unknown>> => {
    const all = await rows();
    expect(all).toHaveLength(1);
    return all[0]!;
  };
  const limits = (): (number | undefined)[] => calls.map((c) => c.limit);
  const metric = async (outcome: string): Promise<number> => {
    const text = await on.get(ProxyMetrics).registry.metrics();
    const line = new RegExp(
      `^polyrouter_output_cap_raise_total\\{outcome="${outcome}"\\} (\\d+)$`,
      'm',
    ).exec(text);
    return line === null ? 0 : Number(line[1]);
  };

  /** The motivating request: 1024, `max`, JSON mode. */
  const live = (model: string, extra: object = {}): Record<string, unknown> => ({
    model,
    max_tokens: 1024,
    reasoning_effort: 'max',
    response_format: { type: 'json_object' },
    messages: [{ role: 'user', content: 'Answer in JSON.' }],
    ...extra,
  });

  it.each([false, true])(
    'the live case (stream=%s) is sent the model maximum, and recorded and priced from that call',
    async (stream) => {
      const raisedBefore = await metric('raised');
      const res = await post('/v1/chat/completions', live('flash-t', { stream }));
      expect(res.status).toBe(200);
      expect(limits()).toEqual([CAP]);
      expect(calls[0]!.body['reasoning_effort']).toBe('max');
      const row = await onlyRow();
      expect(row['status']).toBe('success');
      expect(row['routingReason']).toContain(`output_cap_raised 1024→${CAP} (oraise-flash)`);
      expect(row['outputTokens']).toBe(900);
      // Invariant 4: the catalog unit prices snapshotted on the row, the served call's usage.
      expect(Number(row['inputPriceSnapshot'])).toBe(1);
      expect(Number(row['outputPriceSnapshot'])).toBe(2);
      expect(Number(row['cost'])).toBeCloseTo((100 * 1 + 900 * 2) / 1_000_000, 10);
      expect(await metric('raised')).toBe(raisedBefore + 1);
    },
  );

  it.each([false, true])(
    'a refused raise (stream=%s) serves at the client limit on the same member',
    async (stream) => {
      const before = await metric('refused_retried');
      const res = await post('/v1/chat/completions', live('picky-t', { stream }));
      expect(res.status).toBe(200);
      expect(limits()).toEqual([100_000, 1024]);
      const row = await onlyRow();
      expect(row['status']).toBe('success');
      expect(row['attemptFailures']).toBeNull();
      expect(row['outputTokens']).toBe(900);
      expect(row['thinkingTrace']).toMatchObject({
        requestedOutputLimit: 1024,
        attempts: [{ outputLimitsSent: [100_000, 1024] }],
      });
      expect(row['routingReason']).toContain(
        'output_cap_raised 1024→100000 (oraise-picky); ' +
          'output_cap_raise_refused 100000→1024 (oraise-picky, bad_request)',
      );
      expect(await metric('refused_retried')).toBe(before + 1);
    },
  );

  it("a client-named model's refused raise makes two calls and returns the second error", async () => {
    const res = await post('/v1/chat/completions', live('oraise-broken'));
    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error.message');
    expect(limits()).toEqual([100_000, 1024]);
    const row = await onlyRow();
    expect(row['status']).toBe('error');
    // The SECOND call's refusal is the one recorded and mapped to the client.
    expect(row['errorStatus']).toBe(422);
    expect(row['routingReason']).toContain('output_cap_raise_refused 100000→1024');
  });

  it('records the requested limit and structured refusal for a synthetic million-token request', async () => {
    const prompt = 'synthetic-private-probe-' + 'Z'.repeat(4_075_000);
    const res = await post('/v1/chat/completions', {
      model: 'oraise-broken',
      max_completion_tokens: 1024,
      messages: [{ role: 'user', content: prompt }],
    });
    expect(res.status).toBe(400);
    expect(limits()).toEqual([1024]);
    const row = await onlyRow();
    expect(row).toMatchObject({
      errorKind: 'bad_request',
      errorStatus: 422,
      usageEstimated: true,
      attemptFailures: [{ contextSizeCode: 'context_length_exceeded', status: 422 }],
      thinkingTrace: { requestedOutputLimit: 1024, attempts: [{ outputLimitsSent: [1024] }] },
    });
    expect(row['inputTokens']).toEqual(expect.any(Number));
    expect(Number(row['inputTokens'])).toBeGreaterThanOrEqual(1_000_000);
    expect(JSON.stringify(row)).not.toContain('synthetic-private-probe-');
  });

  it('a client-named model is raised too', async () => {
    await post('/v1/chat/completions', live('oraise-flash'));
    expect(limits()).toEqual([CAP]);
  });

  it("the model row's listed window bounds the raise when the catalog states a larger one", async () => {
    await post('/v1/chat/completions', live('oraise-narrow'));
    expect(limits()).toHaveLength(1);
    expect(limits()[0]).toBeLessThan(10_000 - 1024);
    expect(limits()[0]).toBeGreaterThan(8_000);
  });

  it('cascade raises the cheap leg and the escalation leg by the same rule', async () => {
    // `persistent` qualifies here and is off the structural layer's table, so `auto` stays
    // ambiguous and cascades.
    const res = await post('/v1/chat/completions', {
      model: 'auto',
      max_completion_tokens: 2,
      reasoning_effort: 'persistent',
      messages: [
        { role: 'system', content: `uniq-${String(Date.now())}` },
        { role: 'user', content: 'Z'.repeat(8_000) },
      ],
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    });
    expect(res.status).toBe(200);
    // The cheap member refuses both calls; the escalation member serves raised.
    expect(calls.map((c) => [c.model, c.limit])).toEqual([
      ['oraise-cheap', 32_000],
      ['oraise-cheap', 2],
      ['oraise-strong', 64_000],
    ]);
    const reason = String((await onlyRow())['routingReason']);
    expect(reason).toContain(
      'cheap[output_cap_raised 2→32000 (oraise-cheap); ' +
        'output_cap_raise_refused 32000→2 (oraise-cheap, rate_limit)]',
    );
    expect(reason).toContain('esc[output_cap_raised 2→64000 (oraise-strong)]');
  });

  it('eligibility follows the client, not the value mapped for another wire family', async () => {
    const res = await post(
      '/v1/chat/completions',
      live('claude-t', { reasoning_effort: 'persistent', response_format: undefined }),
    );
    expect(res.status).toBe(200);
    expect(limits()).toEqual([64_000]);
    expect(JSON.stringify(calls[0]!.body)).not.toContain('persistent');
  });

  it('/v1/messages raises on output_config.effort, and not on thinking alone', async () => {
    const base = {
      model: 'claude-t',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
    };
    expect(
      (await post('/v1/messages', { ...base, output_config: { effort: 'high' } })).status,
    ).toBe(200);
    expect(
      (await post('/v1/messages', { ...base, thinking: { type: 'enabled', budget_tokens: 1000 } }))
        .status,
    ).toBe(200);
    expect(limits()).toEqual([64_000, 1024]);
  });

  it('/v1/responses raises on reasoning.effort', async () => {
    const res = await post('/v1/responses', {
      model: 'flash-t',
      input: 'hi',
      max_output_tokens: 1024,
      reasoning: { effort: 'xhigh' },
    });
    expect(res.status).toBe(200);
    expect(limits()).toEqual([CAP]);
  });

  it('a lower effort, or no client limit, is left alone', async () => {
    const raised = await metric('raised');
    const refused = await metric('refused_retried');
    await post('/v1/chat/completions', live('flash-t', { reasoning_effort: 'medium' }));
    await post('/v1/chat/completions', live('flash-t', { max_tokens: undefined }));
    expect(limits()).toEqual([1024, undefined]);
    for (const row of await rows()) {
      expect(row['routingReason']).not.toContain('output_cap_raise');
    }
    expect([await metric('raised'), await metric('refused_retried')]).toEqual([raised, refused]);
  });

  it('switched off, the wire body and the reason are those of an unraised request', async () => {
    // The raised path's retry body IS the unraised request; compare the switch against it.
    await post('/v1/chat/completions', live('picky-t'));
    const unraised = calls[1]!.raw;
    calls.length = 0;
    await pool.query('DELETE FROM request_log WHERE owner_user_id = $1', [userId]);
    const res = await post('/v1/chat/completions', live('picky-t'), off);
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.raw)).toEqual([unraised]);
    expect((await onlyRow())['routingReason']).not.toContain('output_cap_raise');
  });
});
