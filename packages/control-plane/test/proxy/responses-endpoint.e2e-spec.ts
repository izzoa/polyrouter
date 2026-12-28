// `POST /v1/responses` e2e (add-responses-endpoint tasks 5.2-5.8): real Postgres, the real
// agent-key guard and recording pipeline, the stub upstream for the Chat and Anthropic wires,
// and an injected transport for the OAuth-only `openai_responses` provider.
import { randomUUID } from 'node:crypto';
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
  type AdapterDeps,
  type HttpInit,
  type ProviderConfig,
} from '@polyrouter/data-plane';
import { startStubUpstream, type StubUpstream } from './stub-upstream';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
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
import { RecordingModule } from '../../src/recording/recording.module';
import { LogWriter } from '../../src/recording/log-writer';
import { PricingModule } from '../../src/pricing/pricing.module';
import { BodyCaptureService } from '../../src/body-capture/body-capture.service';
import { ObservabilityModule } from '../../src/observability/observability.module';
import { StreamDrainRegistry } from '../../src/proxy/stream-drain.registry';
import { StructuralRouter } from '../../src/proxy/structural/structural-router';
import { WorkloadRouter } from '../../src/proxy/workload/workload-router';
import { CascadeRouter } from '../../src/proxy/cascade/cascade-router';
import { DatabaseModule } from '../../src/database/database.module';
import { SemanticModule } from '../../src/semantic/semantic.module';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/auth/auth.config';
import '../../src/pricing/pricing.config';

const HMAC = 'a'.repeat(64);
const PROMPT = 'RESPONSES_PROMPT_MARKER_zzz';
const BODY_LIMIT = 16_384;

/** What the injected transport of the `openai_responses` provider was sent. */
const responsesWire: Array<{ url: string; body: Record<string, unknown> }> = [];

/** The ChatGPT backend's answer: a streaming-only Responses SSE body. */
function responsesUpstreamSse(): string {
  const item = {
    type: 'message',
    id: 'msg_up',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'Hello from responses' }],
  };
  const events: Array<Record<string, unknown>> = [
    { type: 'response.created', response: { id: 'resp_up', model: 'codex-x' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'Hello from responses' },
    { type: 'response.output_text.done', output_index: 0, text: 'Hello from responses' },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'resp_up',
        model: 'codex-x',
        status: 'completed',
        output: [item],
        usage: { input_tokens: 3, output_tokens: 2 },
      },
    },
  ];
  return events.map((e) => `event: ${String(e['type'])}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

const lunaWire: Record<string, unknown>[] = [];
let rejectLuna = false;

const adapterFactory = (config: ProviderConfig, deps: AdapterDeps = {}) =>
  config.protocol === 'openai_responses'
    ? createProviderAdapter(config, {
        ...deps,
        httpClient: (url: string, init: HttpInit) => {
          responsesWire.push({
            url,
            body: JSON.parse(init.body as string) as Record<string, unknown>,
          });
          return Promise.resolve(
            new Response(responsesUpstreamSse(), {
              headers: { 'content-type': 'text/event-stream' },
            }),
          );
        },
      })
    : config.baseUrl === 'https://api.openai.com/v1'
      ? createProviderAdapter(config, {
          ...deps,
          httpClient: (_url: string, init: HttpInit) => {
            const body = JSON.parse(init.body as string) as Record<string, unknown>;
            lunaWire.push(body);
            if (rejectLuna) {
              return Promise.resolve(
                Response.json({ error: { message: 'fixture unavailable' } }, { status: 503 }),
              );
            }
            return Promise.resolve(
              Response.json({
                id: 'chatcmpl-luna-test',
                model: 'gpt-6-luna',
                choices: [
                  {
                    index: 0,
                    message: { role: 'assistant', content: 'Done' },
                    finish_reason: 'stop',
                  },
                ],
                usage: {
                  prompt_tokens: 3,
                  completion_tokens: 4,
                  completion_tokens_details: { reasoning_tokens: 2 },
                },
              }),
            );
          },
        })
      : createProviderAdapter(config, deps);

interface Tenant {
  principal: Principal;
  userId: string;
  key: string;
  models: Record<string, string>;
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
      [label, `${label}-${Date.now()}@responses.test`],
    )
  ).rows[0]!.id;
  const principal = userPrincipal(userId);
  const models: Record<string, string> = {};
  // One provider per model, so one test's failures never open another's breaker.
  const add = async (ext: string, protocol: string): Promise<void> => {
    const oauth = protocol === 'openai_responses';
    const provider = await port.providers.insert(principal, {
      name: `p-${ext}`,
      kind: oauth ? 'subscription' : 'local',
      protocol,
      baseUrl: oauth ? 'https://2.2.2.2/' : stubUrl,
      ...(oauth ? { encryptedCredentials: 'opaque-e2e-envelope' } : {}),
    });
    const model = await port.models.createForProvider(principal, provider.id, {
      externalModelId: ext,
      inputPricePer1m: 2,
      outputPricePer1m: 10,
    });
    models[ext] = model!.id;
  };
  for (const ext of [
    'gpt-4o',
    'oai-toolcall',
    'oai-withusage',
    'oai-withusage-lenstop-reasonusage',
    'oai-miderror',
    'oai-slowfail',
  ]) {
    await add(ext, 'openai_compatible');
  }
  for (const ext of ['claude-x', 'anthro-toolcall', 'anthro-miderror', 'anthro-firsterror']) {
    await add(ext, 'anthropic_compatible');
  }
  await add('codex-x', 'openai_responses');
  await add(`${label}-secret`, 'openai_compatible');

  await port.ensureDefaultTier(principal);
  const defaultTier = (await port.tiers.list(principal)).find((t) => t.key === 'default')!;
  await port.routingEntries.replaceForTier(principal, defaultTier.id, [models['gpt-4o']!]);
  const tier = async (key: string, members: string[]): Promise<void> => {
    const row = await port.tiers.insert(principal, { key });
    await port.routingEntries.replaceForTier(
      principal,
      row.id,
      members.map((ext) => models[ext]!),
    );
  };
  await tier(`${label}-heavy`, ['claude-x']);
  await tier('research', ['oai-withusage']);
  await tier('firstfail', ['anthro-firsterror', 'gpt-4o']);
  await tier('midfail', ['anthro-miderror', 'gpt-4o']);
  await tier('oaimidfail', ['oai-miderror', 'gpt-4o']);

  const minted = mintAgentKey(HMAC);
  await pool.query(
    `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
     VALUES (gen_random_uuid(), $1, 'agent', $2, $3, 'curl')`,
    [userId, minted.hash, minted.prefix],
  );
  return { principal, userId, key: minted.key, models };
}

interface Frame {
  event: string;
  data: Record<string, unknown>;
}

/** The SSE body's events, comments dropped. */
function framesOf(text: string): Frame[] {
  return text
    .split('\n\n')
    .filter((block) => block.startsWith('event: '))
    .map((block) => {
      const [head, data] = block.split('\n');
      return {
        event: head!.slice('event: '.length),
        data: JSON.parse(data!.slice('data: '.length)) as Record<string, unknown>,
      };
    });
}

const TEXT_STREAM = [
  'response.created',
  'response.in_progress',
  'response.output_item.added',
  'response.content_part.added',
  'response.output_text.delta',
  'response.output_text.done',
  'response.content_part.done',
  'response.output_item.done',
  'response.completed',
];

const LOOKUP_TOOL = {
  type: 'function',
  name: 'lookup',
  parameters: { type: 'object', properties: { q: { type: 'string' } } },
};

describe('POST /v1/responses e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let port: PersistencePort;
  let writer: LogWriter;
  let stub: StubUpstream;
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
      imports: [
        SemanticModule,
        DatabaseModule,
        PricingModule,
        RecordingModule,
        ObservabilityModule,
      ],
      controllers: [ChatCompletionsController, MessagesController, ResponsesController],
      providers: [
        AgentApiKeyGuard,
        ProxyService,
        {
          provide: SubscriptionOauthService,
          useValue: {
            // Only the Responses provider's row resolves; no token or identity provider exists.
            resolveCredential: (_principal: Principal, row: ProviderRow) =>
              row.protocol === 'openai_responses'
                ? Promise.resolve({
                    credential: 'oauth-e2e-token',
                    authScheme: 'oauth_bearer' as const,
                    oauthAccountId: 'acct-e2e',
                    envelope: row.encryptedCredentials,
                  })
                : Promise.reject(new Error('oauth seam not stubbed')),
            availableClientIdentity: () => null,
            identityBindingFor: () => undefined,
          },
        },
        StreamDrainRegistry,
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
        { provide: PROXY_RUNTIME, useFactory: loadProxyRuntime },
        { provide: PROXY_ADAPTER_FACTORY, useValue: adapterFactory },
        { provide: PROXY_BREAKER, useValue: new CircuitBreaker(new InMemoryBreakerStore()) },
        { provide: ROUTING_CONFIG, useFactory: loadRoutingConfig },
        {
          provide: CALIBRATION_RAILS,
          useFactory: (): CalibrationRails => railsOf(loadCalibrationConfig()),
        },
        { provide: APP_FILTER, useClass: ProxyExceptionFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
    // Match production ordering so the tier path is rewritten before the `/v1` parsers.
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    mountBodyParsing((app as NestExpressApplication).getHttpAdapter().getInstance(), BODY_LIMIT);
    await app.init();
    server = app.getHttpServer();
    port = app.get<PersistencePort>(PERSISTENCE_PORT);
    writer = app.get(LogWriter);
    A = await seedTenant(port, pool, 'respA', stub.url);
    B = await seedTenant(port, pool, 'respB', stub.url);
  }, 180_000);

  afterAll(async () => {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[A.userId, B.userId]]);
    await app.close();
    await pool.end();
    await stub.close();
  });

  const post = (path: string, key: string, body: unknown, headers: Record<string, string> = {}) =>
    request(server)
      .post(path)
      .set('Authorization', `Bearer ${key}`)
      .set(headers)
      .send(body as object);
  const responses = (body: unknown, key = A.key, headers: Record<string, string> = {}) =>
    post('/v1/responses', key, body, headers);

  /** The tenant's rows once at least `atLeast` are durable: a stream records on settle, and a
   * loaded machine can have the writer mid-batch when `flush` returns. */
  async function rows(t: Tenant = A, atLeast = 0) {
    const deadline = Date.now() + 30_000;
    for (;;) {
      await new Promise((r) => setTimeout(r, 100));
      await writer.flush();
      const found = await port.requestLogs.list(t.principal);
      if (found.length >= atLeast || Date.now() > deadline) return found;
    }
  }
  async function clearRows(t: Tenant = A): Promise<void> {
    await rows(t);
    await pool.query('DELETE FROM request_log WHERE owner_user_id = $1', [t.userId]);
  }
  async function lastRow(t: Tenant = A) {
    const all = await rows(t, 1);
    return all[all.length - 1]!;
  }
  const lastSent = () => stub.requests[stub.requests.length - 1]!.body as Record<string, unknown>;

  // --- 5.2 buffered ---

  it('serves a string input, retargeted to the provider model, stateless', async () => {
    const res = await responses({ model: 'auto', input: PROMPT, instructions: 'be brief' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      object: 'response',
      status: 'completed',
      error: null,
      store: false,
      instructions: 'be brief',
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Hello from stub' }],
        },
      ],
    });
    expect((res.body as { id: string }).id).toMatch(/^resp_/);
    expect(lastSent()['model']).toBe('gpt-4o');
    expect(lastSent()['messages']).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: PROMPT },
    ]);
  });

  const history = (model: string) => ({
    model,
    tools: [LOOKUP_TOOL],
    input: [
      { role: 'user', content: 'look up a' },
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"a"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'A found' },
    ],
  });

  it('round-trips a function tool against an OpenAI-compatible upstream', async () => {
    const res = await responses(history('oai-toolcall'));
    expect(res.status).toBe(200);
    expect((res.body as { output: unknown[] }).output).toEqual([
      expect.objectContaining({
        type: 'function_call',
        call_id: 'call_stub_2',
        name: 'lookup',
        arguments: '{"q":"b"}',
      }),
    ]);
    const sent = lastSent();
    expect(sent['model']).toBe('oai-toolcall');
    expect(sent['messages']).toEqual([
      { role: 'user', content: 'look up a' },
      expect.objectContaining({
        role: 'assistant',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } },
        ],
      }),
      { role: 'tool', tool_call_id: 'call_1', content: 'A found' },
    ]);
    expect(sent['tools']).toEqual([expect.objectContaining({ type: 'function' })]);
  });

  it('round-trips a function tool against an Anthropic-compatible upstream', async () => {
    const res = await responses(history('anthro-toolcall'));
    expect(res.status).toBe(200);
    expect((res.body as { output: unknown[] }).output).toEqual([
      expect.objectContaining({ type: 'function_call', call_id: 'toolu_stub_2', name: 'lookup' }),
    ]);
    const sent = lastSent();
    expect(sent['model']).toBe('anthro-toolcall');
    const messages = sent['messages'] as Array<{ role: string; content: unknown }>;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[1]!.content).toEqual([
      expect.objectContaining({ type: 'tool_use', id: 'call_1', input: { q: 'a' } }),
    ]);
    expect(messages[2]!.content).toEqual([
      expect.objectContaining({ type: 'tool_result', tool_use_id: 'call_1' }),
    ]);
  });

  it('sends a reasoning effort to an OpenAI-compatible upstream as reasoning_effort', async () => {
    const res = await responses({ model: 'gpt-4o', input: 'hi', reasoning: { effort: 'high' } });
    expect(res.status).toBe(200);
    expect(lastSent()['reasoning_effort']).toBe('high');
    // An Anthropic model whose effort levels are unknown gets no effort control at all.
    const ant = await responses({ model: 'claude-x', input: 'hi', reasoning: { effort: 'high' } });
    expect(ant.status).toBe(200);
    for (const control of ['reasoning_effort', 'reasoning', 'thinking', 'output_config']) {
      expect(lastSent()).not.toHaveProperty(control);
    }
    const logged = await rows();
    expect(
      logged.find((r) => r.id === res.headers['x-polyrouter-request-id'])?.thinkingTrace,
    ).toEqual({
      requested: { effort: 'high' },
      attempts: [
        {
          leg: 'primary',
          index: 0,
          sent: { effort: 'high' },
          mapping: 'passed',
          outputLimitsSent: [null],
        },
      ],
    });
    expect(
      logged.find((r) => r.id === ant.headers['x-polyrouter-request-id'])?.thinkingTrace,
    ).toEqual({
      requested: { effort: 'high' },
      attempts: [
        {
          leg: 'primary',
          index: 0,
          sent: {},
          mapping: 'dropped_unknown',
          outputLimitsSent: [4096],
        },
      ],
    });
  });

  it('answers a buffered request from an openai_responses provider', async () => {
    const res = await responses({ model: 'codex-x', input: 'hi' });
    expect(res.status).toBe(200);
    expect((res.body as { output: unknown[] }).output).toEqual([
      expect.objectContaining({
        content: [expect.objectContaining({ text: 'Hello from responses' })],
      }),
    ]);
    expect(responsesWire[responsesWire.length - 1]!.body['model']).toBe('codex-x');
  });

  it('accepts either credential header and rejects a bad one in the OpenAI envelope', async () => {
    const viaXApiKey = await request(server)
      .post('/v1/responses')
      .set('x-api-key', A.key)
      .send({ model: 'auto', input: 'hi' });
    expect(viaXApiKey.status).toBe(200);
    const sent = stub.requests.length;
    const bad = await responses({ model: 'auto', input: 'hi' }, 'poly_notarealkey000');
    expect(bad.status).toBe(401);
    expect(bad.body).toEqual({
      error: {
        message: 'invalid API key',
        type: 'authentication_error',
        code: 'invalid_api_key',
      },
    });
    expect(stub.requests.length).toBe(sent);
  });

  it('stamps last_used_at and refuses two different credentials', async () => {
    const used = async (): Promise<Date | null> =>
      (
        await pool.query<{ last_used_at: Date | null }>(
          'SELECT last_used_at FROM agent WHERE owner_user_id = $1',
          [B.userId],
        )
      ).rows[0]!.last_used_at;
    await pool.query('UPDATE agent SET last_used_at = NULL WHERE owner_user_id = $1', [B.userId]);
    const sent = stub.requests.length;
    const conflict = await responses({ model: 'auto', input: 'hi' }, B.key, { 'x-api-key': A.key });
    expect(conflict.status).toBe(401);
    expect(stub.requests.length).toBe(sent);
    expect(await used()).toBeNull();
    const ok = await responses({ model: 'auto', input: 'hi' }, B.key);
    // The body rides the assertion so a refusal names itself.
    expect([ok.status, ok.status === 200 ? null : ok.body]).toEqual([200, null]);
    const deadline = Date.now() + 30_000;
    while ((await used()) === null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await used()).not.toBeNull();
  });

  // --- 5.3 streaming ---

  it.each([
    ['a Chat', 'oai-withusage', 'Hello'],
    ['an Anthropic', 'claude-x', 'Hello'],
    ['a Responses', 'codex-x', 'Hello from responses'],
  ])('streams from %s upstream as the Responses event sequence', async (_name, model, text) => {
    const res = await responses({ model, input: 'hi', stream: true });
    // The body rides the assertion so a refusal names itself.
    expect([res.status, res.status === 200 ? '' : res.text]).toEqual([200, '']);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const frames = framesOf(res.text);
    expect(frames.map((f) => f.event)).toEqual(TEXT_STREAM);
    expect(frames.map((f) => f.data['type'])).toEqual(TEXT_STREAM);
    expect(frames.map((f) => f.data['sequence_number'])).toEqual(TEXT_STREAM.map((_, i) => i));
    expect(frames[4]!.data['delta']).toBe(text);
    expect(frames[5]!.data['text']).toBe(text);
    expect(frames[8]!.data['response']).toMatchObject({
      status: 'completed',
      store: false,
      usage: { input_tokens: 3, output_tokens: 2 },
      output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
    });
    expect(res.text).not.toContain('[DONE]');
  });

  it('echoes the client fields in every response object of a live stream', async () => {
    const echoed = {
      instructions: 'be brief',
      metadata: { run: '7' },
      reasoning: { effort: 'high' },
      temperature: 0.5,
    };
    // The Anthropic upstream gets no effort control for this model; the echo keeps the client's.
    const res = await responses({ model: 'claude-x', input: 'hi', stream: true, ...echoed });
    expect(res.status).toBe(200);
    expect(lastSent()).not.toHaveProperty('reasoning');
    const objects = framesOf(res.text).filter((f) => f.data['response'] !== undefined);
    expect(objects.map((f) => f.event)).toEqual([
      'response.created',
      'response.in_progress',
      'response.completed',
    ]);
    for (const f of objects) {
      expect(f.data['response']).toMatchObject(echoed);
      expect(f.data['response']).not.toHaveProperty('top_p');
    }
  });

  // --- 5.4 invariant 3 ---

  it('falls back when the first member fails before any event', async () => {
    await clearRows();
    const res = await responses({ model: 'firstfail', input: 'hi', stream: true });
    expect(res.status).toBe(200);
    const events = framesOf(res.text).map((f) => f.event);
    expect(events).toEqual(TEXT_STREAM);
    expect(res.text).not.toContain('SECRET');
    const row = await lastRow();
    expect(row.status).toBe('fallback');
    expect(row.modelId).toBe(A.models['gpt-4o']);
  });

  it.each([
    ['midfail', 'anthro-miderror'],
    ['oaimidfail', 'oai-miderror'],
  ])(
    'ends the committed %s stream with one error event and no second model',
    async (tier, model) => {
      await clearRows();
      const before = stub.requests.length;
      const res = await responses({ model: tier, input: 'hi', stream: true });
      const frames = framesOf(res.text);
      expect(frames.filter((f) => f.event === 'error')).toHaveLength(1);
      expect(frames[frames.length - 1]!.data).toMatchObject({ type: 'error', param: null });
      // The mapped code of the failure's kind, not the generic one.
      expect(frames[frames.length - 1]!.data['code']).toBe('upstream_unavailable');
      expect(frames.map((f) => f.event)).not.toContain('response.completed');
      expect(res.text).not.toContain('SECRET');
      expect(res.text).not.toContain('[DONE]');
      expect(stub.requests.length).toBe(before + 1); // the second member was never called
      const row = await lastRow();
      expect(row.status).toBe('error');
      expect(row.modelId).toBe(A.models[model]);
    },
  );

  it('delivers a failure after an early commit as one in-stream error', async () => {
    await clearRows();
    const rt = app.get<{ -readonly [K in keyof ProxyRuntime]: ProxyRuntime[K] }>(PROXY_RUNTIME);
    const saved = rt.streamKeepalive;
    rt.streamKeepalive = { heartbeatMs: 100, earlyCommitMs: 150 };
    try {
      const res = await responses({ model: 'oai-slowfail', input: 'hi', stream: true });
      expect(res.status).toBe(200);
      expect(res.text.startsWith(': keep-alive\n\n')).toBe(true);
      const frames = framesOf(res.text);
      expect(frames.map((f) => f.event)).toEqual(['error']);
      expect(Object.keys(frames[0]!.data).sort()).toEqual(['code', 'message', 'param', 'type']);
      expect(res.text).not.toContain('[DONE]');
      expect((await lastRow()).status).toBe('error');
    } finally {
      rt.streamKeepalive = saved;
    }
  });

  // --- 5.5 routing parity ---

  it.each<[string, string, Record<string, string>]>([
    ['a tier id', 'respA-heavy', {}],
    ['an explicit model id', 'claude-x', {}],
    ['auto with the tier header', 'auto', { 'x-polyrouter-tier': 'research' }],
    ['the default tier', 'auto', {}],
  ])('resolves %s exactly as chat does', async (_name, model, headers) => {
    await clearRows();
    const chat = await post(
      '/v1/chat/completions',
      A.key,
      { model, messages: [{ role: 'user', content: 'hi' }] },
      headers,
    );
    expect(chat.status).toBe(200);
    const res = await responses({ model, input: 'hi' }, A.key, headers);
    expect(res.status).toBe(200);
    const [first, second] = await rows(A, 2);
    const route = (r: typeof first) => ({
      tier: r!.tierAssigned,
      model: r!.modelId,
      layer: r!.decisionLayer,
    });
    expect(route(second)).toEqual(route(first));
  });

  it('answers an unknown model with the same error as chat', async () => {
    const chat = await post('/v1/chat/completions', A.key, {
      model: 'no-such-model',
      messages: [{ role: 'user', content: 'hi' }],
    });
    const res = await responses({ model: 'no-such-model', input: 'hi' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual(chat.body);
  });

  // --- 5.6 tenant isolation ---

  it("resolves key B only over B's own tiers, models and providers", async () => {
    const sent = stub.requests.length;
    for (const model of ['respA-heavy', 'respA-secret', A.models['gpt-4o']!]) {
      const res = await responses({ model, input: 'hi' }, B.key);
      expect(res.status).toBe(404);
      expect((res.body as { error: { code: string } }).error.code).toBe('model_not_found');
    }
    expect(stub.requests.length).toBe(sent);
    // A tier name both own resolves to B's own member; nothing lands on A.
    await clearRows(A);
    await clearRows(B);
    expect((await responses({ model: 'research', input: 'hi' }, B.key)).status).toBe(200);
    expect((await lastRow(B)).modelId).toBe(B.models['oai-withusage']);
    expect(await rows(A)).toHaveLength(0);
  });

  it('adds effort only for the opted-in agent and persists the policy with body capture off', async () => {
    await clearRows();
    const provider = await port.providers.insert(A.principal, {
      name: 'native-luna',
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.openai.com/v1',
      encryptedCredentials: encryptSecret(
        serializePlainCredential('synthetic-luna-key'),
        'c'.repeat(64),
      ),
    });
    const model = (await port.models.createForProvider(A.principal, provider.id, {
      externalModelId: 'gpt-6-luna',
    }))!;
    const tier = (await port.tiers.list(A.principal)).find((row) => row.key === 'default')!;
    const update = (effort: string | null, pin: string | null = null) =>
      pool.query(
        `UPDATE agent SET auto_thinking_effort = $2, default_tier_key = $3
         WHERE owner_user_id = $1 AND name = 'agent'`,
        [A.userId, effort, pin],
      );
    const comparison = mintAgentKey(HMAC);
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES (gen_random_uuid(), $1, 'comparison', $2, $3, 'curl')`,
      [A.userId, comparison.hash, comparison.prefix],
    );
    const requestIds: string[] = [];
    const send = async (
      key: string,
      modelName: string,
      params: Record<string, unknown>,
      expectedEffort?: string,
      headers: Record<string, string> = {},
      path = '/v1/chat/completions',
    ) => {
      const res = await post(
        path,
        key,
        {
          model: modelName,
          messages: [{ role: 'user', content: PROMPT }],
          ...params,
        },
        headers,
      );
      expect({ model: modelName, status: res.status }).toEqual({ model: modelName, status: 200 });
      expect(lunaWire.at(-1)?.['reasoning_effort']).toBe(expectedEffort);
      requestIds.push(String(res.headers['x-polyrouter-request-id']));
    };
    const forceRule = await port.routingRules.insert(A.principal, {
      matchType: 'header',
      headerName: 'x-polyrouter-tier',
      headerValue: 'luna-explicit',
      target: 'tier:default',
      priority: 0,
    });
    try {
      await port.routingEntries.replaceForTier(A.principal, tier.id, [model.id]);
      await update('medium');
      await send(A.key, 'auto', {}, 'medium');
      const defaultBody = { ...lunaWire.at(-1) };
      delete defaultBody['reasoning_effort'];
      await send(comparison.key, 'auto', {});
      expect(lunaWire.at(-1)).toEqual(defaultBody);
      await pool.query("UPDATE agent SET auto_thinking_effort = 'high' WHERE api_key_prefix = $1", [
        comparison.prefix,
      ]);
      await send(comparison.key, 'auto', {}, 'high');
      await send(A.key, 'auto', { reasoning_effort: 'none' }, 'none');
      await send(A.key, 'auto', { temperature: 0.5 });
      await send(A.key, model.externalModelId, {});
      await send(A.key, 'auto', {}, undefined, { 'x-polyrouter-tier': 'luna-explicit' });
      await send(A.key, 'auto', {}, undefined, {}, '/tier/default/v1/chat/completions');
      await update('medium', 'default');
      await send(A.key, 'auto', {});
      await update(null);
      await send(A.key, 'auto', {});

      const all = await rows(A, 10);
      const snapshots = requestIds.map(
        (id) => all.find((row) => row.id === id)?.thinkingTrace?.attempts[0],
      );
      expect(snapshots.map((attempt) => attempt?.policy?.disposition)).toEqual([
        'applied',
        undefined,
        'applied',
        'client_precedence',
        'incompatible_request',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      expect(snapshots[0]).toMatchObject({
        sent: { effort: 'medium' },
        policy: { source: 'agent', effort: 'medium' },
        reasoningTokens: 2,
      });
      expect(JSON.stringify(snapshots)).not.toContain(PROMPT);

      const sessionRequest = randomUUID();
      await app
        .get(ProxyService)
        .completion(
          A.principal,
          'openai',
          { model: 'auto', messages: [{ role: 'user', content: PROMPT }] },
          {},
          null,
          new AbortController().signal,
          null,
          undefined,
          { autoThinkingEffort: 'high' },
          sessionRequest,
        );
      expect(lunaWire.at(-1)).toEqual(defaultBody);
      const session = (await rows(A, 11)).find((row) => row.id === sessionRequest);
      expect(session).toMatchObject({ agentId: null });
      expect(session?.thinkingTrace?.attempts[0]?.policy).toBeUndefined();

      await update('low');
      await port.routingEntries.replaceForTier(A.principal, tier.id, [
        model.id,
        A.models['gpt-4o']!,
      ]);
      rejectLuna = true;
      await send(A.key, 'auto', {}, 'low');
      expect(lastSent()).not.toHaveProperty('reasoning_effort');
      const fallback = (await rows(A, 12)).find((row) => row.id === requestIds.at(-1));
      expect(fallback?.thinkingTrace?.attempts).toMatchObject([
        { leg: 'primary', index: 0, sent: { effort: 'low' }, policy: { disposition: 'applied' } },
        { leg: 'primary', index: 1, sent: {}, policy: { disposition: 'unsupported_target' } },
      ]);
    } finally {
      rejectLuna = false;
      await port.routingRules.remove(A.principal, forceRule.id);
      await pool.query('DELETE FROM agent WHERE owner_user_id = $1 AND api_key_prefix = $2', [
        A.userId,
        comparison.prefix,
      ]);
      await update(null);
      await port.routingEntries.replaceForTier(A.principal, tier.id, [A.models['gpt-4o']!]);
      await clearRows();
    }
  }, 120_000);

  it.each([false, true])(
    'returns reasoning usage and records why the reply ended (stream=%s)',
    async (stream) => {
      await clearRows();
      const res = await post('/v1/chat/completions', A.key, {
        model: 'oai-withusage-lenstop-reasonusage',
        messages: [{ role: 'user', content: 'hello' }],
        stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
      });
      expect(res.status).toBe(200);
      if (stream) {
        expect(res.text).toContain('"finish_reason":"length"');
        expect(res.text).toContain('"completion_tokens_details":{"reasoning_tokens":1}');
      } else {
        expect(res.body).toMatchObject({
          choices: [{ finish_reason: 'length' }],
          usage: {
            completion_tokens: 2,
            total_tokens: 5,
            completion_tokens_details: { reasoning_tokens: 1 },
          },
        });
      }
      expect(await lastRow(A)).toMatchObject({ finishReason: 'length', outputTokens: 2 });
    },
  );

  // --- 5.7 recording and cost ---

  it('records the same row over either endpoint, unchanged by a later price change', async () => {
    await clearRows();
    await post('/v1/chat/completions', A.key, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: PROMPT }],
    });
    await responses({ model: 'gpt-4o', input: PROMPT });
    const [chat, resp] = await rows(A, 2);
    const facts = (r: NonNullable<typeof chat>) => ({
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
      cacheWriteTokens: r.cacheWriteTokens,
      usageEstimated: r.usageEstimated,
      inputPriceSnapshot: r.inputPriceSnapshot,
      outputPriceSnapshot: r.outputPriceSnapshot,
      priceSource: r.priceSource,
      cost: r.cost,
      billed: r.billed,
      status: r.status,
      modelId: r.modelId,
      providerId: r.providerId,
      tierAssigned: r.tierAssigned,
      decisionLayer: r.decisionLayer,
      routingReason: r.routingReason,
    });
    expect(facts(resp!)).toEqual(facts(chat!));
    expect(resp!.cost).toBeGreaterThan(0);
    expect(resp!.usageEstimated).toBe(false);
    expect(JSON.stringify([chat, resp])).not.toContain(PROMPT);
    expect(JSON.stringify(resp)).not.toContain('Hello from stub');

    await pool.query(
      'UPDATE model SET input_price_per_1m = 999, output_price_per_1m = 999 WHERE id = $1',
      [A.models['gpt-4o']],
    );
    try {
      const again = await port.requestLogs.findById(A.principal, resp!.id);
      expect(again!.cost).toBe(resp!.cost);
      expect(again!.inputPriceSnapshot).toBe(resp!.inputPriceSnapshot);
    } finally {
      await pool.query(
        'UPDATE model SET input_price_per_1m = 2, output_price_per_1m = 10 WHERE id = $1',
        [A.models['gpt-4o']],
      );
    }
  });

  it('flags a stream whose upstream reported no usage as estimated, never zero', async () => {
    await clearRows();
    const res = await responses({ model: 'gpt-4o', input: PROMPT, stream: true });
    expect(res.status).toBe(200);
    const row = await lastRow();
    expect(row.usageEstimated).toBe(true);
    expect(row.inputTokens).toBeGreaterThan(0);
    expect(row.outputTokens).toBeGreaterThan(0);
  });

  // --- 5.8 stateless contract and refusals ---

  it.each<[string, Record<string, unknown>, string]>([
    ['previous_response_id', { previous_response_id: 'resp_abc' }, 'previous_response_id'],
    ['conversation', { conversation: 'conv_abc' }, 'conversation'],
    ['background', { background: true }, 'background'],
    ['store: true', { store: true }, 'store'],
    ['a built-in tool', { tools: [{ type: 'web_search' }] }, 'tool'],
  ])('refuses %s with no upstream call and no row', async (_name, extra, field) => {
    await clearRows();
    const sent = stub.requests.length;
    for (const stream of [false, true]) {
      const res = await responses({ model: 'auto', input: 'hi', stream, ...extra });
      expect(res.status).toBe(400);
      expect(res.headers['content-type']).toContain('application/json');
      const { error } = res.body as { error: { message: string; type: string; code: string } };
      expect(error.type).toBe('invalid_request_error');
      expect(error.code).toBe('unsupported_parameter');
      expect(error.message).toContain(field);
      expect(error.message).not.toContain('abc');
    }
    expect(stub.requests.length).toBe(sent);
    expect(await rows()).toHaveLength(0);
  });

  it('serves the same fields when null, and store: false', async () => {
    const res = await responses({
      model: 'auto',
      input: 'hi',
      previous_response_id: null,
      conversation: null,
      background: false,
      store: false,
    });
    expect(res.status).toBe(200);
  });

  it('answers malformed JSON and an over-limit body in the envelope', async () => {
    const sent = stub.requests.length;
    const malformed = await request(server)
      .post('/v1/responses')
      .set('Authorization', `Bearer ${A.key}`)
      .set('content-type', 'application/json')
      .send('{"model":');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toEqual({
      error: {
        message: 'invalid request body',
        type: 'invalid_request_error',
        code: 'bad_request',
      },
    });
    const large = await responses({ model: 'auto', input: 'x'.repeat(BODY_LIMIT) });
    expect(large.status).toBe(413);
    expect((large.body as { error: { code: string } }).error.code).toBe('request_too_large');
    expect(stub.requests.length).toBe(sent);
  });

  it.each([
    ['get', '/v1/responses/resp_x'],
    ['delete', '/v1/responses/resp_x'],
    ['get', '/v1/responses/resp_x/input_items'],
    ['post', '/v1/responses/resp_x/cancel'],
  ] as const)('has no %s %s route', async (method, path) => {
    const res = await request(server)[method](path).set('Authorization', `Bearer ${A.key}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: { message: 'invalid request', type: 'invalid_request_error', code: null },
    });
  });
});
