// Cascade (Layer 3) routing e2e — real Postgres + Redis + a local stub upstream.
// Drives AMBIGUOUS `model=auto` requests (each with a unique system prompt so the
// per-agent baseline stays fresh → ambiguous) through the full cascade: cheap
// buffered → quality gate → deliver or escalate `strong ++ default`, with a
// per-billable-call cost ledger and the mid-stream commit boundary preserved.
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig, type AttemptFailureEntry, type RouteLeg } from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  POLYROUTER_USER_AGENT,
  REDIS_CLIENT,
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
} from '@polyrouter/data-plane';
import { startStubUpstream } from './stub-upstream';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { Redis } from 'ioredis';
import { Pool } from 'pg';
import { configureApp } from '../../src/app.setup';
import { AgentApiKeyGuard } from '../../src/auth/agent-key.guard';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { ChatCompletionsController } from '../../src/proxy/chat-completions.controller';
import { ResponsesController } from '../../src/proxy/responses.controller';
import { ProxyExceptionFilter } from '../../src/proxy/proxy-exception.filter';
import {
  InflightRegistry,
  type InflightEntry,
  type InflightLabels,
} from '../../src/inflight/inflight-registry';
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
import { StructuralBaselineStore } from '../../src/proxy/structural/structural-baseline.store';
import { StructuralRouter } from '../../src/proxy/structural/structural-router';
import { WorkloadRouter } from '../../src/proxy/workload/workload-router';
import { CascadeRouter } from '../../src/proxy/cascade/cascade-router';
import { RecordingModule } from '../../src/recording/recording.module';
import { ObservabilityModule } from '../../src/observability/observability.module';
import { LogWriter } from '../../src/recording/log-writer';
import { RequestRecorder } from '../../src/recording/request-recorder';
import { PricingModule } from '../../src/pricing/pricing.module';
import { DatabaseModule } from '../../src/database/database.module';
import { SemanticModule } from '../../src/semantic/semantic.module';
import { RedisModule } from '../../src/redis/redis.module';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/auth/auth.config';
import '../../src/pricing/pricing.config';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';

const HMAC = 'a'.repeat(64);
let stubUrl = '';
/** stop-pricing-subscriptions: a plan-served cheap leg needs a `subscription` / `custom` provider and
 * its escalation an `api_key` one. Those kinds reach the network (and the SSRF gate) in production, so
 * the test re-points them at the loopback stub as a `local` adapter, exactly as the request-logging e2e
 * does; the PROVIDER ROW the proxy loaded (kind, billing mode) is untouched, and it is the row that
 * decides the price source. `local` and every other config pass through unchanged, so the existing
 * cascade cases are unaffected. */
const planAdapterFactory: typeof createProviderAdapter = (config, deps) =>
  config.kind === 'subscription' || config.kind === 'custom' || config.kind === 'api_key'
    ? createProviderAdapter(
        { ...config, baseUrl: stubUrl, kind: 'local', mode: 'selfhosted', credential: '' },
        deps,
      )
    : createProviderAdapter(config, deps);
const PLAIN_KEY = 'sk-cascade-plan-e2e';
/** The model-own rate every fixture model carries (zero-cost-unbilled-errors). */
const PRICE = { inputPricePer1m: 2, outputPricePer1m: 10 } as const;

/** An AMBIGUOUS `auto` request (size ~.3 + one tool schema ~.13 → between the
 * low/high thresholds). A unique `system` keeps the baseline bucket fresh. */
function body(system: string, stream = false): Record<string, unknown> {
  return {
    model: 'auto',
    stream,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: 'Z'.repeat(8_000) },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'f',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      },
    ],
  };
}

/** add-stream-keepalive: a recording in-flight registry, so the escalation relabel is
 * asserted through the REAL cascade wiring (ProxyService treats the registry as
 * optional; this harness otherwise has none). */
const inflightCalls: Array<
  | { op: 'mark'; entry: InflightEntry }
  | { op: 'relabel'; labels: InflightLabels }
  | { op: 'firstToken'; at: number }
  | { op: 'settle' }
> = [];
const recordingInflight = {
  mark: (_p: unknown, entry: InflightEntry) => {
    inflightCalls.push({ op: 'mark', entry });
    return {
      settle: (): void => void inflightCalls.push({ op: 'settle' }),
      relabel: (labels: InflightLabels): void => void inflightCalls.push({ op: 'relabel', labels }),
      firstToken: (at: number): void => void inflightCalls.push({ op: 'firstToken', at }),
    };
  },
};
const firstTokens = (): number[] =>
  inflightCalls.flatMap((c) => (c.op === 'firstToken' ? [c.at] : []));
const relabels = (): InflightLabels[] =>
  inflightCalls.flatMap((c) => (c.op === 'relabel' ? [c.labels] : []));

async function buildApp(): Promise<{ app: INestApplication; server: App }> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      SemanticModule,
      DatabaseModule,
      PricingModule,
      RecordingModule,
      RedisModule,
      ObservabilityModule,
    ],
    controllers: [ChatCompletionsController, ResponsesController],
    providers: [
      AgentApiKeyGuard,
      ProxyService,
      {
        // add-subscription-oauth: ProxyService's credential seam — these suites mint
        // no OAuth envelopes, so a call here is a wiring bug worth failing loudly.
        provide: SubscriptionOauthService,
        useValue: {
          // Only a plain pasted key resolves (the plan-served cheap leg's `subscription` row);
          // an OAuth envelope here is a wiring bug worth failing loudly.
          resolveCredential: (_principal: Principal, row: ProviderRow) =>
            row.kind === 'subscription'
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
      { provide: InflightRegistry, useValue: recordingInflight },
      StructuralRouter,
      WorkloadRouter,
      CascadeRouter,
      {
        provide: NotificationProducers,
        useValue: { providerDown: () => undefined, onRequestFailed: () => Promise.resolve() },
      },
      {
        provide: BudgetService,
        useValue: { checkBlocked: () => Promise.resolve(null), notifyBlocked: () => undefined },
      }, // #16 budgets: allow-all (enforcement asserted in the budgets e2e)
      { provide: PROXY_RUNTIME, useFactory: loadProxyRuntime },
      { provide: PROXY_ADAPTER_FACTORY, useValue: planAdapterFactory },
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
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
  await app.init();
  return { app, server: app.getHttpServer() };
}

describe('cascade routing e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let port: PersistencePort;
  let writer: LogWriter;
  let stub: import('./stub-upstream').StubUpstream;
  let userId: string;
  let principal: Principal;
  let key: string;
  const modelId: Record<string, string> = {};

  async function setBand(matchType: 'auto_high' | 'auto_low', tierKey: string): Promise<void> {
    for (const r of (await port.routingRules.list(principal)).filter(
      (r) => r.matchType === matchType,
    )) {
      await port.routingRules.remove(principal, r.id);
    }
    await port.routingRules.insert(principal, {
      matchType,
      headerName: 'x-polyrouter-tier',
      headerValue: null,
      target: `tier:${tierKey}`,
      priority: 0,
    });
  }

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    process.env['API_KEY_HMAC_SECRET'] = HMAC;
    process.env['ROUTING_AUTO_LAYERS'] = 'structural,cascade';
    process.env['ROUTING_CASCADE_CHEAP_TIMEOUT_MS'] = '600'; // fast timeout for the hang test
    stub = await startStubUpstream();
    stubUrl = stub.url;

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
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'c', $1, true) RETURNING id`,
        [`casc-${Date.now()}@cr.test`],
      )
    ).rows[0]!.id;
    principal = userPrincipal(userId);
    const provider = await port.providers.insert(principal, {
      name: 'stub',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: stub.url,
    });
    // externalModelId drives the stub's behavior.
    const external: Record<string, string> = {
      default: 'gpt-4o',
      strong: 'gpt-4o-hi',
      cheapGood: 'gpt-4o-mini',
      cheapBad: 'oai-empty',
      cheapHang: 'oai-hang',
      cheapStallHdr: 'oai-stallhdr',
      strongDown: 'oai-srvfail',
      strongMid: 'oai-miderror',
      cheapBadReq: 'oai-badreq',
      // fix-4xx-error-taxonomy: a dry cheap leg (retryable → escalates) and a legal
      // denial (non-retryable → surfaced, on principle rather than futility).
      cheapNoFunds: 'oai-nofunds',
      cheapLegal: 'oai-legal',
      // fix-bad-request-dead-end: the transport byte bound's cheap-leg fixture.
      cheapOversized: 'oai-oversized',
      cheapLenstop: 'oai-lenstop',
    };
    for (const [k, ext] of Object.entries(external)) {
      modelId[k] = (await port.models.createForProvider(principal, provider.id, {
        externalModelId: ext,
        // zero-cost-unbilled-errors: every model is PRICED (a model-own rate on the local
        // provider), so a row recorded as billed carries a visibly non-zero estimate and
        // a not-billed row's `cost = 0` is a decision, not a free model's coincidence.
        ...PRICE,
      }))!.id;
    }
    await port.ensureDefaultTier(principal);
    const tiers = new Map((await port.tiers.list(principal)).map((t) => [t.key, t.id]));
    const tier = async (keyName: string): Promise<string> => {
      const existing = tiers.get(keyName);
      if (existing !== undefined) return existing;
      const t = await port.tiers.insert(principal, { key: keyName });
      tiers.set(keyName, t.id);
      return t.id;
    };
    await port.routingEntries.replaceForTier(principal, await tier('default'), [
      modelId['default']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('premium'), [
      modelId['strong']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('cheap-good'), [
      modelId['cheapGood']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('cheap-bad'), [
      modelId['cheapBad']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('cheap-hang'), [
      modelId['cheapHang']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('cheap-stallhdr'), [
      modelId['cheapStallHdr']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('strong-down'), [
      modelId['strongDown']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('strong-mid'), [
      modelId['strongMid']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('cheap-nofunds'), [
      modelId['cheapNoFunds']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('cheap-oversized'), [
      modelId['cheapOversized']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('cheap-legal'), [
      modelId['cheapLegal']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('cheap-badreq'), [
      modelId['cheapBadReq']!,
    ]);
    await port.routingEntries.replaceForTier(principal, await tier('cheap-lenstop'), [
      modelId['cheapLenstop']!,
    ]);
    await setBand('auto_high', 'premium');
    await setBand('auto_low', 'cheap-bad');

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

  beforeEach(async () => {
    await pool.query('DELETE FROM request_log WHERE owner_user_id = $1', [userId]);
  });

  async function send(system: string, stream = false): Promise<request.Response> {
    const res = await request(server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key}`)
      .send(body(system, stream));
    // Streaming records on the settled outcome (a microtask after the stream is
    // consumed); let it run before flushing.
    if (stream) await new Promise((r) => setTimeout(r, 40));
    await writer.flush();
    return res;
  }
  async function log(): Promise<{
    id: string;
    modelId: string | null;
    decisionLayer: string;
    escalated: boolean;
    qualitySignal: number | null;
    escalationSource: string | null;
    tierAssigned: string | null;
    inputTokens: number | null;
    structuralBand: string | null;
    structuralScore: number | null;
    structuralBandSource: string | null;
    errorKind: string | null;
    errorStatus: number | null;
    errorMessage: string | null;
    errorRequestId: string | null;
    errorMarkers: string[] | null;
    attemptFailures: AttemptFailureEntry[] | null;
    routingReason: string;
    workloadClass: string | null;
    workloadScore: number | null;
    workloadSource: string | null;
    workloadRevision: string | null;
    status: string;
    billed: boolean | null;
    cost: number | null;
    usageEstimated: boolean;
    inputPriceSnapshot: number | null;
    priceSource: string | null;
    providerKind: string | null;
    durationMs: number;
    routeLegs: RouteLeg[] | null;
    committedMs: number | null;
  }> {
    const logs = await port.requestLogs.list(principal);
    return logs[logs.length - 1]!;
  }
  type Row = Awaited<ReturnType<typeof log>>;

  /** One expected route-record leg (record-route-legs); its `endedMs` is checked by
   * `expectLegTimes`, so any number matches here. */
  const leg = (l: Omit<RouteLeg, 'endedMs'>): RouteLeg => ({
    ...l,
    endedMs: expect.any(Number) as number,
  });
  /** record-route-legs D4: every leg's `endedMs` is a non-negative integer, the legs end
   * in execution order — `endedMs(cheap) <= endedMs(escalation)` — and no leg ends after
   * the row's `duration_ms`, which is read later from the same origin. */
  function expectLegTimes(row: Row): void {
    const legs = row.routeLegs ?? [];
    expect(legs.length).toBeGreaterThan(0);
    let previous = 0;
    for (const l of legs) {
      expect(Number.isInteger(l.endedMs)).toBe(true);
      expect(l.endedMs).toBeGreaterThanOrEqual(previous);
      previous = l.endedMs;
    }
    expect(previous).toBeLessThanOrEqual(row.durationMs);
  }

  async function sendWith(
    system: string,
    over: Record<string, unknown>,
    stream = false,
  ): Promise<request.Response> {
    const res = await request(server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key}`)
      .send({ ...body(system, stream), ...over });
    if (stream) await new Promise((r) => setTimeout(r, 40));
    await writer.flush();
    return res;
  }

  // add-responses-endpoint (5.5): the cascade decides a Responses request as it does a chat one.
  it('resolves a cascade request on /v1/responses exactly as on chat', async () => {
    await setBand('auto_low', 'cheap-good');
    expect((await send('sysRespChat')).status).toBe(200);
    const chat = await log();
    await pool.query('DELETE FROM request_log WHERE owner_user_id = $1', [userId]);

    const res = await request(server)
      .post('/v1/responses')
      .set('Authorization', `Bearer ${key}`)
      .send({
        model: 'auto',
        instructions: 'sysRespResponses',
        input: 'Z'.repeat(8_000),
        tools: [
          {
            type: 'function',
            name: 'f',
            parameters: { type: 'object', properties: { q: { type: 'string' } } },
          },
        ],
      });
    await writer.flush();
    expect(res.status).toBe(200);
    const row = await log();
    const route = (r: Row) => [r.decisionLayer, r.tierAssigned, r.modelId, r.escalated];
    expect(route(row)).toEqual(route(chat));
    expect(row.decisionLayer).toBe('cascade');
    await setBand('auto_low', 'cheap-bad');
  });

  // add-request-id-echo-and-tag task 3.2: the tag is a label. Every routing path decides the
  // same with and without it, and nothing about it goes upstream.
  describe('the client tag changes no decision and is never sent upstream', () => {
    const TAG = 'nightly:summarize';
    /** A distinct, equal-length system prompt per send: each gets a fresh baseline bucket. */
    let sends = 0;
    const system = (): string => `tag-probe-${String((sends += 1)).padStart(4, '0')}`;
    const plain = (model: string): Record<string, unknown> => ({
      model,
      messages: [{ role: 'user', content: 'hi' }],
    });

    beforeAll(async () => {
      await port.routingRules.insert(principal, {
        matchType: 'header',
        headerName: 'x-team',
        headerValue: 'strong',
        target: 'tier:premium',
        priority: 0,
      });
      await port.routingRules.insert(principal, {
        matchType: 'auto_workload',
        headerName: 'x-polyrouter-tier',
        headerValue: null,
        workloadClass: 'structured',
        target: 'tier:premium',
        priority: 0,
      });
    });

    afterAll(async () => {
      for (const r of await port.routingRules.list(principal)) {
        if (r.headerName === 'x-team' || r.matchType === 'auto_workload') {
          await port.routingRules.remove(principal, r.id);
        }
      }
    });

    async function observe(make: () => Record<string, unknown>, headers: Record<string, string>) {
      await pool.query('DELETE FROM request_log WHERE owner_user_id = $1', [userId]);
      const from = stub.requests.length;
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .set(headers)
        .send(make());
      await new Promise((r) => setTimeout(r, 40));
      await writer.flush();
      const row = (await port.requestLogs.list(principal))[0]!;
      const upstream = stub.requests.slice(from);
      expect(upstream.length).toBeGreaterThan(0);
      for (const call of upstream) {
        expect(call.polyrouterHeaders).toEqual([]);
        expect(JSON.stringify(call.body)).not.toContain(TAG);
      }
      expect(res.headers['x-polyrouter-tag']).toBeUndefined();
      expect(res.headers['x-polyrouter-request-id']).toBe(row.id);
      return {
        status: res.status,
        headerNames: Object.keys(res.headers).sort(),
        clientTag: row.clientTag,
        decided: {
          decisionLayer: row.decisionLayer,
          routingReason: row.routingReason,
          tierAssigned: row.tierAssigned,
          modelId: row.modelId,
          escalated: row.escalated,
          chain: upstream.map((c) => (c.body as { model: string }).model),
        },
      };
    }

    const stream = (): Record<string, unknown> => body(system(), true);
    // The semantic layer is not driven here (it needs an embedder): the tag is read only into
    // the recording context, so no layer can see it.
    it.each<[string, () => Record<string, unknown>, Record<string, string>, string, boolean]>([
      ['explicit', () => plain('gpt-4o-hi'), {}, 'explicit', false],
      ['tier header', () => plain('auto'), { 'x-polyrouter-tier': 'premium' }, 'header', false],
      ['rule', () => plain('auto'), { 'x-team': 'strong' }, 'header', false],
      [
        'auto',
        () => ({ ...plain('auto'), messages: [{ role: 'system', content: system() }] }),
        {},
        'structural',
        false,
      ],
      [
        'workload',
        () => ({ ...plain('auto'), response_format: { type: 'json_object' } }),
        {},
        'workload',
        false,
      ],
      ['cascade (escalating)', () => body(system()), {}, 'cascade', true],
      ['cascade (escalating, streamed)', stream, {}, 'cascade', true],
    ])('%s', async (_name, make, headers, layer, escalated) => {
      const without = await observe(make, headers);
      const tagged = await observe(make, { ...headers, 'x-polyrouter-tag': TAG });
      expect(without.decided).toMatchObject({ decisionLayer: layer, escalated });
      expect(tagged.decided).toEqual(without.decided);
      expect(tagged.status).toBe(without.status);
      expect(tagged.headerNames).toEqual(without.headerNames);
      expect(without.clientTag).toBeNull();
      expect(tagged.clientTag).toBe(TAG);
      // A cascade records the tag on the parent only: the ledger has no such column.
      const columns = await pool.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_name = 'request_attempt' AND column_name = 'client_tag'`,
      );
      expect(columns.rowCount).toBe(0);
    });
  });

  it('demanded-JSON prose escalates buffered; the same request without the demand serves cheap (harden-cascade-quality-gate)', async () => {
    await setBand('auto_low', 'cheap-good'); // stub prose 'Hello from stub' — valid answer, invalid JSON
    const demanded = await sendWith('sysConf', { response_format: { type: 'json_object' } });
    expect(demanded.status).toBe(200);
    const row1 = await log();
    expect(row1.escalated).toBe(true); // prose where JSON was demanded → strong serves
    expect(row1.qualitySignal).toBe(0);
    expect(row1.escalationSource).toBe('quality_gate'); // scored verdict (add-auto-threshold-calibration)
    expect(row1.modelId).toBe(modelId['strong']);
    expect(row1).toHaveProperty('finishReason', 'stop');

    await pool.query('DELETE FROM request_log WHERE owner_user_id = $1', [userId]);
    const plain = await send('sysConf2');
    expect(plain.status).toBe(200);
    const row2 = await log();
    expect(row2.decisionLayer).toBe('cascade'); // PROVES the gate ran (not an L1-low shortcut)
    expect(row2.escalated).toBe(false); // the identical prose without the demand passes
    expect(row2.qualitySignal).toBe(1);
    expect(row2.escalationSource).toBeNull(); // provenance only ever on escalated rows
    expect(row2.modelId).toBe(modelId['cheapGood']);
    await setBand('auto_low', 'cheap-bad');
  });

  it('demanded-JSON prose escalates on the STREAMED path too (the second proxy site)', async () => {
    await setBand('auto_low', 'cheap-good');
    const res = await sendWith('sysConfS', { response_format: { type: 'json_object' } }, true);
    expect(res.status).toBe(200);
    expect(res.text).toContain('data:'); // a served SSE stream
    const row = await log();
    expect(row.escalated).toBe(true);
    expect(row.escalationSource).toBe('quality_gate'); // the streamed gate scored it too
    expect(row.modelId).toBe(modelId['strong']);
    expect(row).toHaveProperty('finishReason', 'stop');
    await setBand('auto_low', 'cheap-bad');
  });

  it.each([false, true])(
    'records the length reason when the cheap leg serves (stream=%s)',
    async (mode) => {
      await setBand('auto_low', 'cheap-lenstop');
      try {
        const res = await send(mode ? 'sysLenStream' : 'sysLenBuffered', mode);
        expect(res.status).toBe(200);
        const row = await log();
        expect(row).toMatchObject({
          decisionLayer: 'cascade',
          escalated: false,
          qualitySignal: 0.5,
          escalationSource: null,
          modelId: modelId['cheapLenstop'],
          finishReason: 'length',
        });
      } finally {
        await setBand('auto_low', 'cheap-bad');
      }
    },
  );

  it('a resolved plan whose strong target is missing falls through with the verdict recorded (add-auto-decision-telemetry)', async () => {
    // Remove the auto_high rule: cascade.plan() returns null (no strong target)
    // → the ambiguous request falls through to default WITH its verdict.
    const rules = await port.routingRules.list(principal);
    const high = rules.find((r) => r.matchType === 'auto_high')!;
    await port.routingRules.remove(principal, high.id);
    try {
      const res = await send('sysPlanNull');
      expect(res.status).toBe(200);
      const row = await log();
      expect(row.decisionLayer).toBe('default');
      expect(row.structuralBand).toBe('ambiguous');
      expect(row.routingReason).toContain('; structural:ambiguous');
      // add-workload-telemetry: the plan-null fall-through carries the quad too.
      expect(row.workloadClass).toBe('none');
      expect(row.workloadSource).toBe('structural');
      expect(row.workloadRevision).toMatch(/^structural\/v1\/c1\/[0-9a-f]{12}$/);
    } finally {
      await setBand('auto_high', 'premium');
    }
  });

  it('a good cheap answer is served without escalation (one row, no ledger)', async () => {
    await setBand('auto_low', 'cheap-good');
    inflightCalls.length = 0;
    const res = await send('sysGood');
    // add-stream-keepalive: admitted on the cheap tier, never relabelled.
    expect(inflightCalls.filter((c) => c.op === 'mark')).toHaveLength(1);
    expect(relabels()).toEqual([]);
    // add-live-concurrency-view: a buffered request never has a first token.
    expect(inflightCalls.find((c) => c.op === 'mark')).toMatchObject({
      entry: { stream: false, agentId: expect.any(String) },
    });
    expect(firstTokens()).toEqual([]);
    expect(res.status).toBe(200);
    const row = await log();
    expect(row.modelId).toBe(modelId['cheapGood']);
    expect(row.decisionLayer).toBe('cascade');
    expect(row.escalated).toBe(false);
    expect(row.qualitySignal).toBe(1);
    // The full two-layer story on one row (add-auto-decision-telemetry).
    expect(row.structuralBand).toBe('ambiguous');
    expect(row.structuralBandSource).toBe('threshold');
    expect(row.structuralScore).not.toBeNull();
    expect(await port.requestAttempts.listForRequest(principal, row.id)).toHaveLength(0);
    // record-route-legs: the kept cheap answer is the cheap leg's `served` end — one leg.
    expect(row.routeLegs).toEqual([leg({ leg: 'cheap', end: 'served', servedIndex: 0 })]);
    expectLegTimes(row);
    await setBand('auto_low', 'cheap-bad');
  });

  it('a bad cheap answer escalates; the served row is strong + a cheap ledger row records the spend', async () => {
    inflightCalls.length = 0;
    // add-batch-cache-pricing: both cascade context builders hand the recorder the SERVING
    // provider's wire protocol (what cost prices a cache write by), never the client's.
    const recorder = app.get(RequestRecorder);
    const recordSpy = jest.spyOn(recorder, 'record');
    const attemptSpy = jest.spyOn(recorder, 'recordAttempt');
    let res: request.Response;
    try {
      res = await send('sysBad');
      const contexts = [
        ...recordSpy.mock.calls.map((c) => c[0]),
        ...attemptSpy.mock.calls.map((c) => c[1]),
      ];
      expect(contexts.length).toBeGreaterThanOrEqual(2); // the served row and the cheap ledger row
      for (const ctx of contexts) {
        expect(ctx.protocol).toBe('openai'); // the client's
        expect(ctx.provider.protocol).toBe('openai_compatible'); // the upstream's
      }
    } finally {
      recordSpy.mockRestore();
      attemptSpy.mockRestore();
    }
    // add-stream-keepalive: admitted on the cheap member, relabelled ONCE to the strong
    // tier's first member — explicit labels, never `undefined` (buffered path).
    const marks = inflightCalls.flatMap((c) => (c.op === 'mark' ? [c.entry] : []));
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ modelLabel: 'oai-empty', providerLabel: 'stub' });
    expect(relabels()).toEqual([
      { tierAssigned: 'premium', modelLabel: 'gpt-4o-hi', providerLabel: 'stub' },
    ]);
    expect(res.status).toBe(200);
    const row = await log();
    expect(row.modelId).toBe(modelId['strong']); // served by strong
    expect(row.escalated).toBe(true);
    expect(row.qualitySignal).toBe(0);
    expect(row.escalationSource).toBe('quality_gate'); // the answer was judged bad
    // record-route-legs: both legs in execution order. `gate_failed` is the cheap end
    // `quality_gate` projects from, and the strong tier's first member served.
    expect(row.routeLegs).toEqual([
      leg({ leg: 'cheap', end: 'gate_failed', servedIndex: 0 }),
      leg({ leg: 'escalation', end: 'served', servedIndex: 0 }),
    ]);
    expectLegTimes(row);
    const attempts = await port.requestAttempts.listForRequest(principal, row.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.modelId).toBe(modelId['cheapBad']); // the superseded cheap call
    expect(attempts[0]!.inputTokens).toBeGreaterThan(0); // its own billed usage
    // add-workload-telemetry: the PARENT (served) row carries the quad; the
    // attempt ledger row carries none of it (no such columns).
    expect(row.workloadClass).toBe('none');
    expect(row.workloadScore).toBe(0);
    expect(row.workloadSource).toBe('structural');
    expect((attempts[0] as unknown as Record<string, unknown>)['workloadClass']).toBeUndefined();
  });

  // stop-pricing-subscriptions task 1.5 (design D3; `request-logging` "a cascade attempt prices from its
  // own provider"): the superseded cheap leg is its own provider call, so its ledger row carries ITS
  // kind and ITS zero while the served parent, on a metered `api_key` provider, keeps a real cost.
  it('checks auto effort separately for the cheap and escalation legs', async () => {
    const provider = await port.providers.insert(principal, {
      name: 'policy-native-luna',
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.openai.com/v1',
      encryptedCredentials: encryptSecret(serializePlainCredential(PLAIN_KEY), 'c'.repeat(64)),
    });
    const native = (await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'gpt-6-luna',
    }))!;
    const tier = await port.tiers.insert(principal, { key: 'policy-strong' });
    await port.routingEntries.replaceForTier(principal, tier.id, [native.id]);
    await pool.query("UPDATE agent SET auto_thinking_effort = 'medium' WHERE owner_user_id = $1", [
      userId,
    ]);
    await setBand('auto_low', 'cheap-bad');
    await setBand('auto_high', tier.key);
    try {
      const res = await send('auto-thinking-cascade');
      expect(res.status).toBe(200);
      const row = await port.requestLogs.findById(
        principal,
        String(res.headers['x-polyrouter-request-id']),
      );
      expect(row).toMatchObject({
        escalated: true,
        modelId: native.id,
        thinkingTrace: {
          attempts: [
            {
              leg: 'cheap',
              policy: { source: 'agent', effort: 'medium', disposition: 'unsupported_target' },
              sent: {},
            },
            {
              leg: 'escalation',
              policy: { source: 'agent', effort: 'medium', disposition: 'incompatible_request' },
              sent: {},
            },
          ],
        },
      });
    } finally {
      await pool.query('UPDATE agent SET auto_thinking_effort = null WHERE owner_user_id = $1', [
        userId,
      ]);
      await setBand('auto_low', 'cheap-bad');
      await setBand('auto_high', 'premium');
    }
  });

  describe('a plan-served cheap leg escalating to a metered api_key provider', () => {
    const ZERO = {
      inputPriceSnapshot: 0,
      outputPriceSnapshot: 0,
      cacheReadPriceSnapshot: 0,
      cacheWritePriceSnapshot: 0,
      cacheWrite1hPriceSnapshot: 0,
    } as const;
    const cases = [
      { name: 'subscription', kind: 'subscription', billingMode: 'per_token', source: 'included' },
      { name: 'custom flat_rate', kind: 'custom', billingMode: 'flat_rate', source: 'included' },
      { name: 'custom free', kind: 'custom', billingMode: 'free', source: 'provider' },
    ] as const;

    for (const c of cases) {
      it(`${c.name}: the cheap attempt records ${c.source} against zero snapshots, the served api_key row its own price`, async () => {
        const credentials = encryptSecret(serializePlainCredential(PLAIN_KEY), 'c'.repeat(64));
        // A plan model carries NO price of its own (a model-own price would win as `model`).
        const planProvider = await port.providers.insert(principal, {
          name: `plan-${c.name}`,
          kind: c.kind,
          protocol: 'openai_compatible',
          baseUrl: 'https://1.1.1.1/v1',
          billingMode: c.billingMode,
          encryptedCredentials: credentials,
        });
        const cheapModel = (await port.models.createForProvider(principal, planProvider.id, {
          externalModelId: 'oai-empty', // an empty answer: the gate fails it and the cascade escalates
        }))!;
        const meteredProvider = await port.providers.insert(principal, {
          name: `metered-${c.name}`,
          kind: 'api_key',
          protocol: 'openai_compatible',
          baseUrl: 'https://api.openai.com/v1', // a catalog host: the metered parent has a real price
          encryptedCredentials: credentials,
        });
        const strongModel = (await port.models.createForProvider(principal, meteredProvider.id, {
          externalModelId: 'gpt-4o', // a bundled-catalog model, no model-own rate
        }))!;
        const cheapTier = await port.tiers.insert(principal, {
          key: `cheap-plan-${c.kind}-${c.billingMode}`,
        });
        await port.routingEntries.replaceForTier(principal, cheapTier.id, [cheapModel.id]);
        const strongTier = await port.tiers.insert(principal, {
          key: `strong-metered-${c.kind}-${c.billingMode}`,
        });
        await port.routingEntries.replaceForTier(principal, strongTier.id, [strongModel.id]);
        await setBand('auto_low', cheapTier.key);
        await setBand('auto_high', strongTier.key);
        try {
          const res = await send(`sysPlanCascade-${c.name}`);
          expect(res.status).toBe(200);
          const row = await log();
          // The parent: served by the metered api_key provider, escalated, priced by its own kind.
          expect(row).toMatchObject({
            modelId: strongModel.id,
            escalated: true,
            status: 'success',
          });
          // Priced from the catalog (bundled, or a later refresh/override row), never as a plan.
          expect(['bundled', 'refresh', 'manual']).toContain(row.priceSource);
          expect(row.inputPriceSnapshot).toBeGreaterThan(0);
          expect(row.cost).toBeGreaterThan(0);
          expect(row.providerKind).toBe('api_key');
          // The superseded cheap call: its OWN kind, its OWN source, a known zero.
          const attempts = await port.requestAttempts.listForRequest(principal, row.id);
          expect(attempts).toHaveLength(1);
          expect(attempts[0]).toMatchObject({
            modelId: cheapModel.id,
            providerKind: c.kind,
            priceSource: c.source,
            priceVersionId: null,
            cost: 0,
            ...ZERO,
          });
          expect(attempts[0]!.inputTokens).toBeGreaterThan(0); // real usage, zero price
        } finally {
          await setBand('auto_low', 'cheap-bad');
          await setBand('auto_high', 'premium');
        }
      });
    }
  });

  it('rescues to the default tier when the strong tier is down', async () => {
    await setBand('auto_high', 'strong-down');
    const res = await send('sysRescue');
    expect(res.status).toBe(200);
    const row = await log();
    expect(row.tierAssigned).toBe('default'); // strong failed → default served
    expect(row.modelId).toBe(modelId['default']);
    expect(row.escalated).toBe(true);
    // record-route-legs: the escalation chain is strong ++ default, so the rescue is the
    // escalation leg's member 1; the cheap answer was judged bad.
    expect(row.escalationSource).toBe('quality_gate');
    expect(row.routeLegs).toEqual([
      leg({ leg: 'cheap', end: 'gate_failed', servedIndex: 0 }),
      leg({ leg: 'escalation', end: 'served', servedIndex: 1 }),
    ]);
    expectLegTimes(row);
    await setBand('auto_high', 'premium');
  });

  it("an all-legs-exhausted cascade records BOTH legs' attempt entries (add-fallback-attempt-detail)", async () => {
    // Cheap = strong = default = the 500-mode model, so the cheap leg exhausts,
    // escalation walks strong ++ default, and everything fails.
    await setBand('auto_low', 'strong-down');
    await setBand('auto_high', 'strong-down');
    const defaultTierId = (await port.tiers.list(principal)).find((t) => t.key === 'default')!.id;
    await port.routingEntries.replaceForTier(principal, defaultTierId, [modelId['strongDown']!]);
    try {
      const res = await send('sysAllLegsDown');
      expect(res.status).toBeGreaterThanOrEqual(500);
      const logs = await port.requestLogs.list(principal);
      const row = logs[logs.length - 1]!;
      expect(row.status).toBe('error');
      expect(row.escalated).toBe(true);
      const entries = row.attemptFailures ?? [];
      const firstEsc = entries.findIndex((e) => e.leg === 'escalation');
      // Both executed legs appear, cheap first — the superseded cheap leg's
      // failures are not dropped at escalation.
      expect(entries.filter((e) => e.leg === 'cheap').length).toBeGreaterThanOrEqual(1);
      expect(entries.filter((e) => e.leg === 'escalation').length).toBeGreaterThanOrEqual(1);
      expect(entries[0]!.leg).toBe('cheap');
      expect(firstEsc).toBeGreaterThan(0);
      expect(entries.slice(firstEsc).every((e) => e.leg === 'escalation')).toBe(true);
      // The terminal marker sits on the FINAL walked leg's tail only.
      expect(entries[entries.length - 1]).toMatchObject({ leg: 'escalation', terminal: true });
      expect(entries.filter((e) => e.terminal === true)).toHaveLength(1);
      for (const e of entries) expect(e).toMatchObject({ kind: 'unavailable', dispatched: true });
      // record-route-legs: both legs exhausted, neither naming a stopping member.
      expect(row.escalationSource).toBe('cheap_error');
      expect(row.routeLegs).toEqual([
        leg({ leg: 'cheap', end: 'exhausted' }),
        leg({ leg: 'escalation', end: 'exhausted' }),
      ]);
      expectLegTimes(row);
    } finally {
      await port.routingEntries.replaceForTier(principal, defaultTierId, [modelId['default']!]);
      await setBand('auto_low', 'cheap-bad');
      await setBand('auto_high', 'premium');
    }
  });

  it('escalates when the cheap upstream hangs past the deadline', async () => {
    await setBand('auto_low', 'cheap-hang');
    const res = await send('sysHang');
    expect(res.status).toBe(200);
    const row = await log();
    expect(row.modelId).toBe(modelId['strong']); // cheap timed out → strong served
    expect(row.escalated).toBe(true);
    // Provider fault, never quality evidence (add-auto-threshold-calibration):
    // a timeout escalation is cheap_error even though quality_signal reads 0.
    expect(row.escalationSource).toBe('cheap_error');
    expect(row.qualitySignal).toBe(0); // the unchanged legacy semantics
    // keep-cheap-leg-attempt-trail: the cut is BEFORE response headers (the stub never
    // puts them on the wire), and the strong tier served cleanly — the row is `success`
    // and still keeps the cheap call the deadline cut off.
    expectDeadlineCutRow(row, 'oai-hang');
    await setBand('auto_low', 'cheap-bad');
  });

  // keep-cheap-leg-attempt-trail: the after-headers case — the stub flushes its 200
  // headers, then stalls mid body, so the deadline aborts the buffered body read.
  it('records the cheap call cut AFTER its headers the same way', async () => {
    await setBand('auto_low', 'cheap-stallhdr');
    try {
      const before = stub.requests.length;
      const res = await send('sysStallHdr');
      expect(res.status).toBe(200);
      const cheapCall = stub.requests
        .slice(before)
        .find((r) => (r.body as { model?: string } | undefined)?.model === 'oai-stallhdr');
      expect(cheapCall?.headersFlushed).toBe(true); // the headers were on the wire
      const row = await log();
      expect(row.modelId).toBe(modelId['strong']);
      expectDeadlineCutRow(row, 'oai-stallhdr');
    } finally {
      await setBand('auto_low', 'cheap-bad');
    }
  });

  // keep-cheap-leg-attempt-trail (codex proposal review): the STREAMED path walks the
  // cheap leg buffered too, but records the row in `escalateStream`'s outcome callback
  // after the drain — a separate recording site.
  it('records the cheap call the deadline cut off on a STREAMED escalation too', async () => {
    await setBand('auto_low', 'cheap-hang');
    try {
      const res = await send('sysHangStream', true);
      expect(res.status).toBe(200);
      expect(res.text).toContain('data:');
      const row = await log();
      expect(row.modelId).toBe(modelId['strong']);
      expect(row.escalationSource).toBe('cheap_error');
      expectDeadlineCutRow(row, 'oai-hang');
    } finally {
      await setBand('auto_low', 'cheap-bad');
    }
  });

  /** The row a cheap deadline cut leaves when the strong tier then serves cleanly. */
  function expectDeadlineCutRow(row: Row, cheapModel: string): void {
    expect(row.status).toBe('success'); // status reads the escalation leg alone
    expect(row.escalated).toBe(true);
    expect(row.attemptFailures).toHaveLength(1);
    const [entry] = row.attemptFailures!;
    expect(entry).toMatchObject({
      leg: 'cheap',
      index: 0,
      model: cheapModel,
      kind: 'unavailable',
      dispatched: true,
      stopReason: 'deadline',
    });
    expect(entry).not.toHaveProperty('status');
    expect(entry).not.toHaveProperty('terminal');
    expect(row.errorKind).toBeNull(); // a served row carries no terminal error detail
    // record-route-legs: the cut ends the cheap walk at once — `deadline`, never
    // `exhausted`, even on the only cheap member — and its `stopped` field names the
    // member the RT-2 entry records, at the same index (sent, no kind or status). The
    // deadline adds no second trail entry, and `cheap_error` projects from it.
    expect(row.escalationSource).toBe('cheap_error');
    expect(row.routeLegs).toEqual([
      leg({
        leg: 'cheap',
        end: 'deadline',
        stopped: { index: entry!.index, model: entry!.model, sent: true },
      }),
      leg({ leg: 'escalation', end: 'served', servedIndex: 0 }),
    ]);
    expectLegTimes(row);
  }

  it('cancelled and post-commit rows carry the verdict too (add-auto-decision-telemetry)', async () => {
    // The streamed escalation to strong-mid commits then fails post-commit: the
    // deferred outcome-callback row must carry the request-level verdict.
    await setBand('auto_low', 'cheap-bad');
    await setBand('auto_high', 'strong-mid');
    try {
      const res = await send('sysMidTel', true);
      expect(res.status).toBe(200);
      await new Promise((r) => setTimeout(r, 60));
      await writer.flush();
      const row = await log();
      expect(row.structuralBand).toBe('ambiguous');
      expect(row.structuralBandSource).toBe('threshold');
      // add-workload-telemetry: the deferred post-commit outcome row carries the quad.
      expect(row.workloadClass).toBe('none');
      expect(row.workloadRevision).toMatch(/^structural\/v1\/c1\//);
    } finally {
      await setBand('auto_high', 'premium');
    }
  });

  it('records exactly one cancelled row when the client disconnects during the cheap leg (E5.2/A-3)', async () => {
    await setBand('auto_low', 'cheap-hang'); // cheap upstream hangs; ~600ms cheap deadline
    // A UNIQUE system prompt → no per-agent baseline → guaranteed ambiguous → cascade.
    const req = request(server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key}`)
      .send(body('sysClientAbortDuringCheapLeg', false));
    setTimeout(() => {
      req.abort();
    }, 150); // client goes away mid-cheap-leg (well before the deadline)
    await expect(req).rejects.toThrow(); // aborted client
    await new Promise((r) => setTimeout(r, 150)); // let the server observe the abort + record
    await writer.flush();
    const logs = await port.requestLogs.list(principal);
    expect(logs).toHaveLength(1); // NOT invisible — exactly one row (§7.5 completeness)
    const row = logs[0]!;
    // A-3: a CLIENT disconnect is `cancelled`, not a provider `error` — so it never
    // inflates the error rate or a failure-spike alert. Still exactly one recorded row.
    expect(row.status).toBe('cancelled');
    // zero-cost-unbilled-errors: a cancel while the cheap attempt was IN FLIGHT is not
    // provably unbilled, so the row is billed exactly as before (this site passes no
    // billing evidence).
    expect(row.billed).toBe(true);
    expect(row.escalated).toBe(false);
    expect(row.decisionLayer).toBe('cascade');
    expect(row.modelId).toBe(modelId['cheapHang']); // the cheap model — NO strong-tier escalation
    // record-route-legs: the cheap member in flight is named by the route record (sent,
    // no kind or status), never by a trail entry — it did not fail, so the trail is empty.
    expect(row.routeLegs).toEqual([
      leg({ leg: 'cheap', end: 'cancelled', stopped: { index: 0, model: 'oai-hang', sent: true } }),
    ]);
    expectLegTimes(row);
    expect(row.attemptFailures).toBeNull();
    expect(row.routingReason).not.toContain('@oai-hang');
    // The verdict existed before the outcome — a cancelled row carries it too
    // (add-auto-decision-telemetry).
    expect(row.structuralBand).toBe('ambiguous');
    expect(row.structuralScore).not.toBeNull();
    expect(row.structuralBandSource).toBe('threshold');
    // add-workload-telemetry: the cancelled row carries the full workload quad.
    expect(row.workloadClass).toBe('none');
    expect(row.workloadScore).toBe(0);
    expect(row.workloadSource).toBe('structural');
    expect(row.workloadRevision).toMatch(/^structural\/v1\/c1\/[0-9a-f]{12}$/);
    // No billable-attempt ledger rows (the cheap leg itself was aborted); the branch
    // also does not notifyFailed (a client disconnect is breaker-neutral, not a fault).
    expect(await port.requestAttempts.listForRequest(principal, row.id)).toHaveLength(0);
    await setBand('auto_low', 'cheap-bad');
  });

  it('a RESOLVED cascade plan whose cheap bundle fails to materialize falls through to default with the quad recorded (add-workload-telemetry)', async () => {
    // Both band targets are configured, so cascade.plan() resolves; the cheap
    // bundle then materializes EMPTY (simulated one-shot at the bundle seam for
    // the cheap decision only — the snapshot and the bundle build share one
    // prepare() call). `cascade` stays undefined → the Layer-0 default serves,
    // the fall-through suffix + the workload quad ride the row.
    const svc = app.get(ProxyService);
    const seam = svc as unknown as {
      buildBundle: (...args: unknown[]) => Promise<{ attempts: unknown[]; meta: unknown[] }>;
    };
    const original = seam.buildBundle.bind(svc);
    const spy = jest.spyOn(seam, 'buildBundle').mockImplementation((...args: unknown[]) => {
      const decision = args[1] as { tierKey: string | null };
      return decision.tierKey === 'cheap-bad'
        ? Promise.resolve({ attempts: [], meta: [] })
        : original(...args);
    });
    try {
      const res = await send('sysCheapBundleEmpty');
      expect(res.status).toBe(200);
      const row = await log();
      expect(row.decisionLayer).toBe('default');
      expect(row.modelId).toBe(modelId['default']);
      expect(row.escalated).toBe(false);
      expect(row.structuralBand).toBe('ambiguous');
      expect(row.routingReason).toContain('; structural:ambiguous');
      expect(row.workloadClass).toBe('none');
      expect(row.workloadScore).toBe(0);
      expect(row.workloadSource).toBe('structural');
      expect(row.workloadRevision).toMatch(/^structural\/v1\/c1\/[0-9a-f]{12}$/);
      expect(await port.requestAttempts.listForRequest(principal, row.id)).toHaveLength(0);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('streams only the strong tier on escalation (no cheap output, no swap)', async () => {
    inflightCalls.length = 0;
    const res = await send('sysStream', true);
    // add-stream-keepalive: the streaming escalation relabels once, too.
    expect(relabels()).toEqual([
      { tierAssigned: 'premium', modelLabel: 'gpt-4o-hi', providerLabel: 'stub' },
    ]);
    expect(res.status).toBe(200);
    expect(res.text).toContain('[DONE]'); // one clean stream
    const row = await log();
    expect(row.modelId).toBe(modelId['strong']);
    expect(row.escalated).toBe(true);
    // record-route-legs: the streamed path walks the cheap leg buffered, then commits the
    // strong stream — its `endedMs` is the commit instant, after the cheap leg's.
    expect(row.routeLegs).toEqual([
      leg({ leg: 'cheap', end: 'gate_failed', servedIndex: 0 }),
      leg({ leg: 'escalation', end: 'served', servedIndex: 0 }),
    ]);
    expectLegTimes(row);
    // record-commit-time: the strong stream's commit, from the request's start — so it
    // includes the whole buffered cheap leg — and never past the row's duration.
    expect(row.committedMs).not.toBeNull();
    expect(Number.isInteger(row.committedMs)).toBe(true);
    expect(row.committedMs!).toBeGreaterThanOrEqual(row.routeLegs![0]!.endedMs);
    expect(row.committedMs!).toBeLessThanOrEqual(row.durationMs);
    // add-live-concurrency-view: the live entry's first token is the SAME commit instant the
    // row records (not a cheap-leg event), written exactly once, and the entry says it streams.
    const mark = inflightCalls.find((c) => c.op === 'mark');
    expect(mark).toMatchObject({
      entry: { stream: true, firstTokenAt: null, agentId: expect.any(String) },
    });
    expect(firstTokens()).toHaveLength(1);
    const startedAt = (mark as { entry: InflightEntry }).entry.startedAt;
    expect(Math.round(firstTokens()[0]! - startedAt)).toBe(row.committedMs);
  });

  // fix-bad-request-dead-end INVERTS A-21 for `bad_request`. The strong tier is
  // typically a DIFFERENT provider running a different model, and a 400 is the status
  // under which providers report per-model capability limits — so suppressing
  // escalation withheld the escalation path from exactly the requests a stronger model
  // is most likely to serve. `policy_block` and `oversized_response` still surface.
  // fix-bad-request-dead-end: the OTHER non-retryable kind at the cascade boundary.
  // Escalating would drain a second over-cap body from the strong tier, so the cascade
  // declines for resource protection — a different reason from the legal denial above,
  // and the two branches must not be collapsed.
  it('does NOT escalate when the cheap leg returns an over-cap body', async () => {
    await setBand('auto_low', 'cheap-oversized');
    const res = await send('sysCheapOversizedUnique', false);
    expect(res.status).toBe(502); // the upstream misbehaved — not the caller's 400
    const row = await log();
    expect(row.modelId).toBe(modelId['cheapOversized']); // never reached the strong tier
    expect(row.escalated).toBe(false);
    expect(row.errorKind).toBe('oversized_response');
    // record-route-legs: the one cheap leg, stopped by the over-cap member (sent).
    expect(row.routeLegs).toHaveLength(1);
    expect(row.routeLegs![0]).toMatchObject({
      leg: 'cheap',
      end: 'stopped',
      stopped: { index: 0, model: 'oai-oversized', sent: true, kind: 'oversized_response' },
    });
    expectLegTimes(row);
    await setBand('auto_low', 'cheap-bad');
  }, 20_000);

  it('DOES escalate when the cheap leg fails with a bad_request — A-21 inverted', async () => {
    await setBand('auto_low', 'cheap-badreq'); // cheap tier returns a 400
    const res = await send('sysCheapBadReqUnique', false);
    expect(res.status).toBe(200); // the strong tier served what the cheap model refused
    const row = await log();
    expect(row.modelId).toBe(modelId['strong']);
    expect(row.escalated).toBe(true);
    // the provenance rule is unchanged and exhaustive: a bad_request is now a
    // RETRYABLE cheap-chain failure, so it records `cheap_error` — no new value.
    expect(row.escalationSource).toBe('cheap_error');
    // keep-cheap-leg-attempt-trail: the strong tier served cleanly, so the row is
    // `success` — and it keeps the cheap refusal, the only record of that leg.
    expect(row.status).toBe('success');
    expect(row.attemptFailures).toHaveLength(1);
    expect(row.attemptFailures![0]).toMatchObject({
      leg: 'cheap',
      kind: 'bad_request',
      status: 400,
      dispatched: true,
      markers: ['context_length_exceeded'],
    });
    expect(row.attemptFailures![0]).not.toHaveProperty('stopReason');
    expect(row.attemptFailures![0]).not.toHaveProperty('terminal');
    expect([
      row.errorKind,
      row.errorStatus,
      row.errorMessage,
      row.errorRequestId,
      row.errorMarkers,
    ]).toEqual([null, null, null, null, null]);
    // record-route-legs: the only cheap member failed retryably — `exhausted`, with no
    // served or stopping member — and `cheap_error` projects from it.
    expect(row.routeLegs).toEqual([
      leg({ leg: 'cheap', end: 'exhausted' }),
      leg({ leg: 'escalation', end: 'served', servedIndex: 0 }),
    ]);
    expectLegTimes(row);
    await setBand('auto_low', 'cheap-bad');
  });

  // fix-4xx-error-taxonomy. The intended behavior CHANGE: a dry cheap provider is
  // retryable, and the strong tier is usually a different provider — so escalating is
  // right where surfacing a 400 was wrong. No escalation code changed; `shouldFallback`
  // moved underneath it.
  it('DOES escalate when the cheap leg is out of credit (402)', async () => {
    await setBand('auto_low', 'cheap-nofunds');
    const res = await send('sysCheapNoFundsUnique', false);
    expect(res.status).toBe(200);
    const row = await log();
    expect(row.modelId).toBe(modelId['strong']); // rescued by the strong tier
    expect(row.escalated).toBe(true);
    await setBand('auto_low', 'cheap-bad');
  });

  // The other new non-retryable kind. Unlike a bad_request this is NOT futility — the
  // strong tier might well serve it, and escalating would route around a legal denial.
  it('does NOT escalate a cheap 451, and records the kind in the reason', async () => {
    await setBand('auto_low', 'cheap-legal');
    const res = await send('sysCheapLegalUnique', false);
    expect(res.status).toBe(451);
    const row = await log();
    expect(row.modelId).toBe(modelId['cheapLegal']); // never reached the strong tier
    expect(row.escalated).toBe(false);
    expect(row.routingReason).toContain('cheap failed non-retryably (policy_block)');
    // record-route-legs (cascade-routing "A stopped cheap leg escalates only on a kind
    // shouldFallback allows"): one cheap leg, stopped with its kind and status.
    expect(row.escalationSource).toBeNull();
    expect(row.routeLegs).toEqual([
      leg({
        leg: 'cheap',
        end: 'stopped',
        stopped: { index: 0, model: 'oai-legal', sent: true, kind: 'policy_block', status: 451 },
      }),
    ]);
    expectLegTimes(row);
    await setBand('auto_low', 'cheap-bad');
  });

  it('does NOT escalate a STREAMED cheap 451 either (the streaming cascade path)', async () => {
    await setBand('auto_low', 'cheap-legal');
    const res = await send('sysStreamCheapLegalUnique', true);
    expect(res.status).toBe(451);
    const row = await log();
    expect(row.modelId).toBe(modelId['cheapLegal']);
    expect(row.escalated).toBe(false);
    expect(row.routeLegs).toEqual([
      leg({
        leg: 'cheap',
        end: 'stopped',
        stopped: { index: 0, model: 'oai-legal', sent: true, kind: 'policy_block', status: 451 },
      }),
    ]);
    expectLegTimes(row);
    await setBand('auto_low', 'cheap-bad');
  });

  it('DOES escalate a STREAMED cheap bad_request too — A-21 inverted (streaming path)', async () => {
    await setBand('auto_low', 'cheap-badreq'); // cheap tier 400s PRE-commit (no bytes)
    const res = await send('sysStreamCheapBadReqUnique', true);
    expect(res.status).toBe(200);
    expect(res.text).toContain('[DONE]'); // one clean stream from the strong tier
    const row = await log();
    expect(row.modelId).toBe(modelId['strong']);
    expect(row.escalated).toBe(true);
    await setBand('auto_low', 'cheap-bad');
  });

  it('a cascade escalation whose strong stream errors post-commit terminates — no swap, no leak (A-22, invariant 3)', async () => {
    // Drive the seeded `strong-mid` (oai-miderror) fixture THROUGH the real cascade:
    // the cheap answer is empty (fails quality) → escalate → the strong tier streams a
    // token then errors mid-stream (post-commit). `setBand` is matchType-scoped, so
    // setting auto_high leaves auto_low intact.
    await setBand('auto_low', 'cheap-bad'); // empty cheap answer → fails the quality gate
    await setBand('auto_high', 'strong-mid'); // escalation target commits then errors mid-stream
    try {
      const res = await send('sysMidErrorEscalateUnique', true);
      expect(res.status).toBe(200); // committed before the upstream error
      expect(res.text).not.toContain('SECRET'); // the upstream error text never leaks (invariant 8)
      const mine = (await port.requestLogs.list(principal)).find(
        (l) => l.modelId === modelId['strongMid'] && l.decisionLayer === 'cascade',
      );
      expect(mine).toBeDefined(); // escalated into the seeded mid-error strong model, via cascade
      expect(mine!.escalated).toBe(true);
      expect(mine!.status).toBe('error'); // post-commit terminal error, not a silent swap
      // record-route-legs: a leg's end is not the row's status — the committed strong
      // member served; what happened after the commit is the row's `error`.
      expect(mine!.routeLegs).toEqual([
        leg({ leg: 'cheap', end: 'gate_failed', servedIndex: 0 }),
        leg({ leg: 'escalation', end: 'served', servedIndex: 0 }),
      ]);
    } finally {
      await setBand('auto_high', 'premium'); // restore the fixture's default strong band
    }
  });

  it('replays a good cheap answer as the client stream', async () => {
    await setBand('auto_low', 'cheap-good');
    const res = await send('sysReplay', true);
    expect(res.status).toBe(200);
    expect(res.text).toContain('[DONE]');
    const row = await log();
    expect(row.modelId).toBe(modelId['cheapGood']);
    expect(row.escalated).toBe(false);
    expect(row.inputTokens).toBeGreaterThan(0); // billed from the buffered cheap response
    // record-route-legs: a kept cheap answer replayed as the client stream is `served`.
    expect(row.routeLegs).toEqual([leg({ leg: 'cheap', end: 'served', servedIndex: 0 })]);
    expectLegTimes(row);
    // record-commit-time: a replay is no upstream commit — the row records none.
    expect(row.committedMs).toBeNull();
    await setBand('auto_low', 'cheap-bad');
  });

  it('ledgers the superseded cheap call even when EVERY escalation member fails (§7.7)', async () => {
    // Cheap succeeds (bad quality -> escalate); strong AND default both 500 ->
    // the request errors, but the cheap spend must still get its attempt row.
    const tiers = new Map((await port.tiers.list(principal)).map((t) => [t.key, t.id]));
    await setBand('auto_high', 'strong-down');
    await port.routingEntries.replaceForTier(principal, tiers.get('default')!, [
      modelId['strongDown']!,
    ]);
    try {
      const res = await request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send(body('sysLedgerAllFail'));
      expect(res.status).toBeGreaterThanOrEqual(500);
      await writer.flush();
      const row = await log();
      expect(row.decisionLayer).toBe('cascade');
      expect(row.escalated).toBe(true);
      expect(row.routeLegs).toEqual([
        leg({ leg: 'cheap', end: 'gate_failed', servedIndex: 0 }),
        leg({ leg: 'escalation', end: 'exhausted' }),
      ]);
      expectLegTimes(row);
      const attempts = await port.requestAttempts.listForRequest(principal, row.id);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.modelId).toBe(modelId['cheapBad']); // the billed cheap call
    } finally {
      await port.routingEntries.replaceForTier(principal, tiers.get('default')!, [
        modelId['default']!,
      ]);
      await setBand('auto_high', 'premium');
    }
  });

  it('with cascade disabled, an ambiguous auto request serves via the default tier', async () => {
    process.env['ROUTING_AUTO_LAYERS'] = 'structural';
    const off = await buildApp();
    inflightCalls.length = 0;
    try {
      const res = await request(off.server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key}`)
        .send(body('sysDisabled'));
      expect(res.status).toBe(200);
      await off.app.get(LogWriter).flush();
      const row = await log();
      expect(row.decisionLayer).toBe('default');
      expect(row.tierAssigned).toBe('default');
      // add-stream-keepalive: a plain (non-cascade) chain is never relabelled.
      expect(relabels()).toEqual([]);
    } finally {
      await off.app.close();
      process.env['ROUTING_AUTO_LAYERS'] = 'structural,cascade';
    }
  });

  it('a workload-routed request never cascades: no cheap call, no ledger row (add-workload-routing)', async () => {
    // Both bands configured (cascade eligible) AND a code rule → the claim
    // pre-empts the cascade plan entirely: one upstream call to the claimed
    // target, no cheap leg, no billable-attempt ledger row.
    await setBand('auto_low', 'cheap-good');
    const rule = await port.routingRules.insert(principal, {
      matchType: 'auto_workload',
      headerName: 'x-polyrouter-tier',
      headerValue: null,
      workloadClass: 'code',
      target: 'tier:premium',
      priority: 0,
    });
    const upstreamBefore = stub.requests.length;
    try {
      const res = await sendWith('sysWlCasc', {
        messages: [
          { role: 'system', content: 'sysWlCasc' },
          // ~8k window chars with ≥30% fenced → the structural `code` class.
          { role: 'user', content: 'Z'.repeat(5_000) + '\n```\n' + 'x'.repeat(3_000) + '\n```' },
        ],
      });
      expect(res.status).toBe(200);
      const row = await log();
      expect(row.decisionLayer).toBe('workload');
      expect(row.modelId).toBe(modelId['strong']);
      expect(row.escalated).toBe(false);
      expect(row.qualitySignal).toBeNull(); // no cheap leg was judged
      expect(row.workloadClass).toBe('code');
      expect(row.structuralBand).not.toBeNull(); // the band is classified, just never resolved
      expect(stub.requests.length - upstreamBefore).toBe(1); // exactly ONE upstream call — no cheap leg
      expect(await port.requestAttempts.listForRequest(principal, row.id)).toHaveLength(0);
    } finally {
      await port.routingRules.remove(principal, rule.id);
      await setBand('auto_low', 'cheap-bad');
    }
  });

  // ── add-workload-scoped-bands: cascade within a class ───────────────────────

  describe('class-scoped cascade (add-workload-scoped-bands)', () => {
    /** An L1-AMBIGUOUS code request: ~8k window chars with ≥30% fenced code, one tool. */
    const codeBody = (system: string): Record<string, unknown> => ({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: 'Z'.repeat(5_000) + '\n```\n' + 'x'.repeat(3_000) + '\n```' },
      ],
    });
    // log() reads ONE row — clear between sends inside a scenario.
    const clearLogs = (): Promise<unknown> =>
      pool.query('DELETE FROM request_log WHERE owner_user_id = $1', [userId]);
    async function withScoped(
      rules: Array<{ matchType: 'auto_high' | 'auto_low'; cls: string; target: string }>,
      fn: () => Promise<void>,
    ): Promise<void> {
      const ids: string[] = [];
      for (const r of rules) {
        const row = await port.routingRules.insert(principal, {
          matchType: r.matchType,
          headerName: 'x-polyrouter-tier',
          headerValue: null,
          workloadClass: r.cls,
          target: r.target,
          priority: 0,
        });
        ids.push(row.id);
      }
      try {
        await fn();
      } finally {
        for (const id of ids) await port.routingRules.remove(principal, id);
      }
    }

    it('cheap-code → strong-code: the scoped cheap serves a good answer; a bad one escalates to the scoped strong — reasons carry scope=code on the served row AND the attempt context', async () => {
      // Generic pair: cheap-bad (escalates) + premium. Code scope: cheap-good (served) — a code
      // request served by cheap-good proves the scoped cheap leg was used.
      await setBand('auto_low', 'cheap-bad');
      await withScoped(
        [
          { matchType: 'auto_low', cls: 'code', target: 'tier:cheap-good' },
          { matchType: 'auto_high', cls: 'code', target: 'tier:premium' },
        ],
        async () => {
          await pool.query(
            "UPDATE agent SET auto_thinking_effort = 'low' WHERE owner_user_id = $1",
            [userId],
          );
          try {
            const res = await sendWith('sysScopedCheapGood', codeBody('sysScopedCheapGood'));
            expect(res.status).toBe(200);
            const traced = await port.requestLogs.findById(
              principal,
              String(res.headers['x-polyrouter-request-id']),
            );
            expect(traced?.thinkingTrace?.attempts[0]?.policy).toEqual({
              source: 'agent',
              effort: 'low',
              disposition: 'unsupported_target',
            });
          } finally {
            await pool.query(
              'UPDATE agent SET auto_thinking_effort = null WHERE owner_user_id = $1',
              [userId],
            );
          }
          const row = await log();
          expect(row.decisionLayer).toBe('cascade');
          expect(row.modelId).toBe(modelId['cheapGood']); // the SCOPED cheap leg
          expect(row.escalated).toBe(false);
          expect(row.workloadClass).toBe('code');
          expect(row.structuralBand).toBe('ambiguous');
          // the scope is the TERMINAL fragment — after the quality marker and any trail
          expect(row.routingReason).toMatch(/^cascade: cheap served \(q=[^)]*\).* scope=code$/);
          // a NON-code ambiguous request still cascades through the generic cheap-bad → premium
          await clearLogs();
          const prose = await send('sysGenericStillBad');
          expect(prose.status).toBe(200);
          const prow = await log();
          expect(prow.escalated).toBe(true);
          expect(prow.modelId).toBe(modelId['strong']);
          expect(prow.routingReason).not.toContain('scope=');
        },
      );
      // Escalation within the class: scoped cheap is BAD (cheap-bad), scoped strong is premium.
      const recorder = app.get(RequestRecorder);
      const attemptSpy = jest.spyOn(recorder, 'recordAttempt');
      try {
        await withScoped(
          [
            { matchType: 'auto_low', cls: 'code', target: 'tier:cheap-bad' },
            { matchType: 'auto_high', cls: 'code', target: 'tier:premium' },
          ],
          async () => {
            await clearLogs();
            const res = await sendWith('sysScopedEscalate', codeBody('sysScopedEscalate'));
            expect(res.status).toBe(200);
            const row = await log();
            expect(row.escalated).toBe(true);
            expect(row.modelId).toBe(modelId['strong']);
            expect(row.routingReason).toMatch(
              /^cascade: escalated cheap→premium \(q=.* scope=code$/,
            ); // terminal
            const ctxReasons = attemptSpy.mock.calls.map(
              (c) => (c[1] as { routingReason: string }).routingReason,
            );
            expect(
              ctxReasons.some((r) => r === 'cascade: cheap attempt (escalated) scope=code'),
            ).toBe(true);
          },
        );
      } finally {
        attemptSpy.mockRestore();
      }
    });

    it('hybrids fall back per band: only a scoped cheap → scoped cheap + generic strong; only a scoped strong → generic cheap + scoped strong', async () => {
      await setBand('auto_low', 'cheap-bad');
      await setBand('auto_high', 'premium');
      // only scoped cheap (good) → served by the scoped cheap
      await withScoped(
        [{ matchType: 'auto_low', cls: 'code', target: 'tier:cheap-good' }],
        async () => {
          await sendWith('sysHybridCheap', codeBody('sysHybridCheap'));
          const row = await log();
          expect(row.modelId).toBe(modelId['cheapGood']);
          expect(row.escalated).toBe(false);
        },
      );
      // only scoped strong: the generic cheap-bad escalates to the SCOPED strong (strong-mid behaves
      // differently from premium, so it is observable: mid-stream error → rescue to default) — use the
      // buffered path: strong-down fails → escalation continues to the default tier.
      await withScoped(
        [{ matchType: 'auto_high', cls: 'code', target: 'tier:strong-down' }],
        async () => {
          await clearLogs();
          await sendWith('sysHybridStrong', codeBody('sysHybridStrong'));
          const row = await log();
          expect(row.escalated).toBe(true);
          expect(row.modelId).toBe(modelId['default']); // scoped strong (down) → rescued by default
          expect(row.routingReason).toMatch(/ scope=code$/); // terminal on the rescued row too
        },
      );
    });

    it('the scoped TERMINAL branches end with scope=code too — all legs failed, non-retryable cheap, client disconnect (r5)', async () => {
      // ALL FAILED: scoped cheap = scoped strong = default = the 500-mode model.
      await setBand('auto_low', 'cheap-bad');
      await setBand('auto_high', 'premium');
      const defaultTierId = (await port.tiers.list(principal)).find((t) => t.key === 'default')!.id;
      await port.routingEntries.replaceForTier(principal, defaultTierId, [modelId['strongDown']!]);
      try {
        await withScoped(
          [
            { matchType: 'auto_low', cls: 'code', target: 'tier:strong-down' },
            { matchType: 'auto_high', cls: 'code', target: 'tier:strong-down' },
          ],
          async () => {
            await clearLogs();
            const res = await sendWith('sysScopedAllDown', codeBody('sysScopedAllDown'));
            expect(res.status).toBeGreaterThanOrEqual(500);
            expect((await port.requestLogs.list(principal))[0]!.status).toBe('error');
            const row = await log();
            expect(row.escalated).toBe(true);
            expect(row.routingReason).toMatch(/^cascade: escalated, all failed.* scope=code$/);
          },
        );
      } finally {
        await port.routingEntries.replaceForTier(principal, defaultTierId, [modelId['default']!]);
      }
      // NON-RETRYABLE: the scoped cheap leg is LEGALLY denied → surfaced (no
      // escalation), scope still terminal. fix-bad-request-dead-end moved
      // `bad_request` out of the non-retryable set, so this case now uses
      // `policy_block` — the coverage that matters here is that the scope fragment
      // stays TERMINAL on the non-retryable reason form, whichever kind carries it.
      await withScoped(
        [{ matchType: 'auto_low', cls: 'code', target: 'tier:cheap-legal' }],
        async () => {
          await clearLogs();
          const res = await sendWith('sysScopedLegal', codeBody('sysScopedLegal'));
          expect(res.status).toBe(451);
          const row = await log();
          expect(row.escalated).toBe(false);
          expect(row.modelId).toBe(modelId['cheapLegal']);
          expect(row.routingReason).toMatch(
            /^cascade: cheap failed non-retryably \(policy_block\).* scope=code$/,
          );
        },
      );

      // …and the scoped cheap 400 now ESCALATES, keeping its scope fragment terminal
      // on the escalated reason form instead.
      await withScoped(
        [{ matchType: 'auto_low', cls: 'code', target: 'tier:cheap-badreq' }],
        async () => {
          await clearLogs();
          const res = await sendWith('sysScopedBadReq', codeBody('sysScopedBadReq'));
          expect(res.status).toBe(200);
          const row = await log();
          expect(row.escalated).toBe(true);
          expect(row.routingReason).toMatch(/ scope=code$/);
        },
      );
      // CLIENT DISCONNECT during the scoped cheap leg: exactly one cancelled row, scope terminal.
      await withScoped(
        [{ matchType: 'auto_low', cls: 'code', target: 'tier:cheap-hang' }],
        async () => {
          await clearLogs();
          const req = request(server)
            .post('/v1/chat/completions')
            .set('Authorization', `Bearer ${key}`)
            .send({ ...body('sysScopedClientAbort', false), ...codeBody('sysScopedClientAbort') });
          setTimeout(() => {
            req.abort();
          }, 150);
          await expect(req).rejects.toThrow();
          await new Promise((r) => setTimeout(r, 150));
          await writer.flush();
          expect((await port.requestLogs.list(principal))[0]!.status).toBe('cancelled');
          const row = await log();
          expect(row.escalated).toBe(false);
          expect(row.modelId).toBe(modelId['cheapHang']);
          expect(row.routingReason).toMatch(
            /^cascade: client disconnected during cheap attempt.* scope=code$/,
          );
        },
      );
    });

    it('a scoped cheap rule with an empty tier leaves the class without a plan — the default serves, no cheap call', async () => {
      await setBand('auto_low', 'cheap-good');
      const empty = await port.tiers.insert(principal, { key: 'empty-cheap' });
      try {
        await withScoped(
          [{ matchType: 'auto_low', cls: 'code', target: 'tier:empty-cheap' }],
          async () => {
            const before = stub.requests.length;
            await sendWith('sysScopedEmptyCheap', codeBody('sysScopedEmptyCheap'));
            const row = await log();
            expect(row.decisionLayer).toBe('default');
            expect(row.modelId).toBe(modelId['default']);
            expect(stub.requests.length - before).toBe(1); // one call — no cheap leg
            expect(await port.requestAttempts.listForRequest(principal, row.id)).toHaveLength(0);
          },
        );
      } finally {
        await port.tiers.remove(principal, empty.id);
        await setBand('auto_low', 'cheap-bad');
      }
    });
  });
  // zero-cost-unbilled-errors: the four cascade sites that end a request BEFORE the first
  // token fold the billing evidence of EVERY executed leg — the failed cheap leg and the
  // failed escalation leg — but never a cheap call that SERVED and was superseded (it has
  // its own request_attempt row). `billed` is the recorded verdict; each fixture model is
  // priced, so a billed row's cost is visibly non-zero.
  describe('billing of cascade rows that end before the first token (zero-cost-unbilled-errors)', () => {
    const estimate = (tokens: number): number => (tokens * PRICE.inputPricePer1m) / 1_000_000;
    let seq = 0;

    /** A FRESH provider and model per call. A circuit breaker is per provider and opens
     * after a few consecutive failures, so models that fail on purpose must never share
     * a provider with another request: a tripped breaker would turn a later request's
     * real 429 or timeout into a circuit-open skip and change the verdict under test. */
    async function fresh(externalModelId: string): Promise<string> {
      seq += 1;
      const provider = await port.providers.insert(principal, {
        name: `zc-casc-${String(seq)}`,
        kind: 'local',
        protocol: 'openai_compatible',
        baseUrl: stub.url,
      });
      return (await port.models.createForProvider(principal, provider.id, {
        externalModelId,
        ...PRICE,
      }))!.id;
    }
    /** A tier of fresh models, bound to a band; the tier key is unique per call. */
    async function bindBand(
      matchType: 'auto_high' | 'auto_low',
      externalModelIds: readonly string[],
    ): Promise<void> {
      seq += 1;
      const key = `zc-casc-tier-${String(seq)}`;
      const ids: string[] = [];
      for (const ext of externalModelIds) ids.push(await fresh(ext));
      const t = await port.tiers.insert(principal, { key });
      await port.routingEntries.replaceForTier(principal, t.id, ids);
      await setBand(matchType, key);
    }
    /** Run `fn` with the strong tier AND the default tier each answering 500, so an
     * escalation walk (strong ++ default) is rejected end to end; restore the fixtures
     * afterwards. */
    async function withDeadEscalation(fn: () => Promise<void>): Promise<void> {
      const defaultTierId = (await port.tiers.list(principal)).find((t) => t.key === 'default')!.id;
      await bindBand('auto_high', ['oai-srvfail']);
      await port.routingEntries.replaceForTier(principal, defaultTierId, [
        await fresh('oai-srvfail'),
      ]);
      try {
        await fn();
      } finally {
        await port.routingEntries.replaceForTier(principal, defaultTierId, [modelId['default']!]);
        await setBand('auto_high', 'premium');
        await setBand('auto_low', 'cheap-bad');
      }
    }
    function expectNotBilled(row: Awaited<ReturnType<typeof log>>): void {
      expect(row).toMatchObject({
        status: 'error',
        billed: false,
        cost: 0,
        usageEstimated: true,
        inputPriceSnapshot: PRICE.inputPricePer1m,
      });
      expect(row.inputTokens).toBeGreaterThan(0);
      expect(estimate(row.inputTokens!)).toBeGreaterThan(0); // what it would have booked
    }
    function expectBilled(row: Awaited<ReturnType<typeof log>>): void {
      expect(row).toMatchObject({ status: 'error', billed: true, usageEstimated: true });
      expect(row.cost).toBeCloseTo(estimate(row.inputTokens!), 10);
      expect(row.cost).toBeGreaterThan(0);
    }

    it.each([[false], [true]])(
      'a cheap 429 then an all-rejected escalation records a not-billed parent (stream=%s)',
      async (stream) => {
        await bindBand('auto_low', ['oai-ratelimit']);
        await withDeadEscalation(async () => {
          const before = stub.requests.length;
          const res = await send(`sysCheap429EscRejected${String(stream)}`, stream);
          expect(res.status).toBeGreaterThanOrEqual(500);
          expect(stub.requests.length - before).toBe(3); // cheap + both escalation members answered
          const row = await log();
          expectNotBilled(row);
          expect(row.escalated).toBe(true);
          expect(row.escalationSource).toBe('cheap_error');
          expect(await port.requestAttempts.listForRequest(principal, row.id)).toHaveLength(0);
        });
      },
    );

    // add-honest-user-agent: every leg of a cascade — the cheap attempt and each
    // escalated attempt — announces polyrouter, never the calling agent.
    it.each([[false], [true]])(
      'every cascade leg sends polyrouter/<version> and never the agent UA (stream=%s)',
      async (stream) => {
        await bindBand('auto_low', ['oai-ratelimit']);
        await withDeadEscalation(async () => {
          const before = stub.requests.length;
          const res = await request(server)
            .post('/v1/chat/completions')
            .set('Authorization', `Bearer ${key}`)
            .set('User-Agent', 'claude-cli/2.0.0 (external, cli)')
            .send(body(`sysCascadeUa${String(stream)}`, stream));
          if (stream) await new Promise((r) => setTimeout(r, 40));
          await writer.flush();
          expect(res.status).toBeGreaterThanOrEqual(500);
          const legs = stub.requests.slice(before);
          expect(legs).toHaveLength(3); // cheap + both escalation members
          for (const leg of legs) {
            expect(leg.userAgentCount).toBe(1);
            expect(leg.userAgent).toBe(POLYROUTER_USER_AGENT);
            expect(leg.userAgent).not.toContain('claude-cli');
          }
        });
      },
    );

    it.each([[false], [true]])(
      'a cheap timeout then an all-rejected escalation stays billed (stream=%s)',
      async (stream) => {
        // The hung cheap call may still be running when the deadline cuts it: uncertain,
        // so the rejected escalation does not make the whole request provably unbilled.
        await bindBand('auto_low', ['oai-hang']);
        await withDeadEscalation(async () => {
          const res = await send(`sysCheapTimeoutEscRejected${String(stream)}`, stream);
          expect(res.status).toBeGreaterThanOrEqual(500);
          const row = await log();
          expectBilled(row);
          expect(row.escalated).toBe(true);
          // record-route-legs: the deadline cut names the hung member; the escalation exhausted.
          expect(row.routeLegs).toEqual([
            leg({
              leg: 'cheap',
              end: 'deadline',
              stopped: { index: 0, model: 'oai-hang', sent: true },
            }),
            leg({ leg: 'escalation', end: 'exhausted' }),
          ]);
          expectLegTimes(row);
        });
      },
    );

    it.each([
      // A non-retryable stop: the over-cap body ends the walk without entering `failures`.
      { stream: false, strong: 'oai-oversized', kind: 'oversized_response' },
      // A retryable pre-commit failure that DOES enter `failures`: a stream with no output.
      { stream: true, strong: 'oai-noout', kind: 'unavailable' },
    ])(
      'a cheap 429 then an escalation that ends uncertain stays billed (stream=$stream)',
      async ({ stream, strong, kind }) => {
        // The ESCALATION side of the fold: the strong tier ends on an attempt the provider
        // may have been working on, so the cheap leg's lone rejection must not decide it.
        await bindBand('auto_low', ['oai-ratelimit']);
        await bindBand('auto_high', [strong]);
        const defaultTierId = (await port.tiers.list(principal)).find(
          (t) => t.key === 'default',
        )!.id;
        // The default tier is walked after the strong one: keep it rejected, not serving.
        await port.routingEntries.replaceForTier(principal, defaultTierId, [
          await fresh('oai-srvfail'),
        ]);
        try {
          const res = await send(`sysCheap429EscUncertain${String(stream)}`, stream);
          expect(res.status).toBeGreaterThanOrEqual(500);
          const row = await log();
          expect(row.errorKind).toBe(kind);
          expect(row).toHaveProperty('finishReason', null);
          expectBilled(row);
        } finally {
          await port.routingEntries.replaceForTier(principal, defaultTierId, [modelId['default']!]);
          await setBand('auto_high', 'premium');
          await setBand('auto_low', 'cheap-bad');
        }
      },
      20_000,
    );

    it.each([[false], [true]])(
      'a superseded cheap call then an all-rejected escalation: the parent is not billed, the cheap attempt keeps its real cost (stream=%s)',
      async (stream) => {
        await setBand('auto_low', 'cheap-bad'); // an empty answer: served, then superseded
        await withDeadEscalation(async () => {
          const res = await send(`sysSupersededEscRejected${String(stream)}`, stream);
          expect(res.status).toBeGreaterThanOrEqual(500);
          const row = await log();
          expectNotBilled(row);
          expect(row.escalated).toBe(true);
          expect(row.escalationSource).toBe('quality_gate');
          const attempts = await port.requestAttempts.listForRequest(principal, row.id);
          expect(attempts).toHaveLength(1);
          expect(attempts[0]!.modelId).toBe(modelId['cheapBad']);
          // The stub reports 3 in / 2 out tokens at 2 / 10 per 1M: real spend, untouched.
          expect(attempts[0]!.usageEstimated).toBe(false);
          expect(attempts[0]!.cost).toBeCloseTo((3 * 2 + 2 * 10) / 1_000_000, 10);
        });
      },
    );

    it.each([[false], [true]])(
      'a non-retryable cheap 451 records not billed (stream=%s)',
      async (stream) => {
        await bindBand('auto_low', ['oai-legal']);
        try {
          const before = stub.requests.length;
          const res = await send(`sysCheapLegalNotBilled${String(stream)}`, stream);
          expect(res.status).toBe(451);
          expect(stub.requests.length - before).toBe(1); // no escalation
          const row = await log();
          expectNotBilled(row);
          expect(row.escalated).toBe(false);
          expect(row.errorKind).toBe('policy_block');
        } finally {
          await setBand('auto_low', 'cheap-bad');
        }
      },
    );

    it.each([[false], [true]])(
      'a non-retryable cheap over-cap body stays billed (stream=%s)',
      async (stream) => {
        await bindBand('auto_low', ['oai-oversized']);
        try {
          const res = await send(`sysCheapOversizedBilled${String(stream)}`, stream);
          expect(res.status).toBe(502);
          const row = await log();
          expect(row.errorKind).toBe('oversized_response');
          expect(row.escalated).toBe(false);
          expectBilled(row);
        } finally {
          await setBand('auto_low', 'cheap-bad');
        }
      },
      20_000,
    );

    it.each(['completion', 'stream'] as const)(
      'a client abort before any cheap member is dispatched records a not-billed cancelled row (%s)',
      async (mode) => {
        // The cheap leg's walker stamps a loop-start abort `not_sent`; both cancel sites must
        // fold that evidence (an abort that lands IN FLIGHT stays billed: the tests above/below).
        await bindBand('auto_low', ['oai-ratelimit']);
        try {
          const before = stub.requests.length;
          const gone = new AbortController();
          gone.abort(); // the client left before the cheap walk reached member 0
          const svc = app.get(ProxyService);
          const wire = body(`sysPreAbortedCheapLeg${mode}`, mode === 'stream');
          const call =
            mode === 'completion'
              ? svc.completion(principal, 'openai', wire, {}, null, gone.signal)
              : svc.stream(principal, 'openai', wire, {}, gone.signal, null);
          await expect(call).rejects.toBeDefined();
          expect(stub.requests.length).toBe(before); // nothing was dispatched
          await writer.flush();
          const row = await log();
          expect(row).toMatchObject({
            status: 'cancelled',
            billed: false,
            cost: 0,
            escalated: false,
            usageEstimated: true,
            inputPriceSnapshot: PRICE.inputPricePer1m,
          });
          expect(row.inputTokens).toBeGreaterThan(0);
          expect(await port.requestAttempts.listForRequest(principal, row.id)).toHaveLength(0);
          // record-route-legs: the cancel landed before the first cheap member: no stopper.
          expect(row.routeLegs).toEqual([leg({ leg: 'cheap', end: 'cancelled' })]);
          expect(row.attemptFailures).toBeNull();
        } finally {
          await setBand('auto_low', 'cheap-bad');
        }
      },
    );

    it('a STREAMED client disconnect during the cheap leg records one billed cancelled row', async () => {
      await bindBand('auto_low', ['oai-hang']); // cheap upstream hangs; ~600ms cheap deadline
      try {
        const req = request(server)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${key}`)
          .send(body('sysStreamedClientAbortDuringCheapLeg', true));
        setTimeout(() => {
          req.abort();
        }, 150);
        await expect(req).rejects.toThrow();
        await new Promise((r) => setTimeout(r, 150));
        await writer.flush();
        const logs = await port.requestLogs.list(principal);
        expect(logs).toHaveLength(1);
        // An attempt was in flight when the client left: not provably unbilled.
        expect(logs[0]).toMatchObject({ status: 'cancelled', billed: true, escalated: false });
        expect(logs[0]!.cost).toBeGreaterThan(0);
        // record-route-legs: the hung cheap member in flight is the leg's stopper, not a
        // trail entry (the fresh fixture's model is `oai-hang` on its own provider).
        expect(logs[0]!.routeLegs).toEqual([
          leg({
            leg: 'cheap',
            end: 'cancelled',
            stopped: { index: 0, model: 'oai-hang', sent: true },
          }),
        ]);
        expect(logs[0]!.attemptFailures).toBeNull();
      } finally {
        await setBand('auto_low', 'cheap-bad');
      }
    });
  });
});
