// Sticky auto routing e2e (add-sticky-auto-routing) — real Postgres + Redis + a local stub
// upstream, with the tenant switch driven through the real API.
import { inspect } from 'node:util';
import {
  Injectable,
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  Logger,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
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
import { startStubUpstream } from './stub-upstream';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { configureApp } from '../../src/app.setup';
import { AgentApiKeyGuard } from '../../src/auth/agent-key.guard';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { ChatCompletionsController } from '../../src/proxy/chat-completions.controller';
import { ResponsesController } from '../../src/proxy/responses.controller';
import { ProxyMetrics } from '../../src/observability/proxy-metrics';
import { StickyRoutingStore } from '../../src/proxy/sticky/sticky-routing.store';
import { ProxyExceptionFilter } from '../../src/proxy/proxy-exception.filter';
import {
  PROXY_ADAPTER_FACTORY,
  PROXY_BREAKER,
  PROXY_RUNTIME,
  loadProxyRuntime,
} from '../../src/proxy/proxy.config';
import {
  ROUTING_CONFIG,
  loadRoutingConfig,
  type RoutingConfig,
} from '../../src/proxy/routing.config';
import {
  CALIBRATION_CONFIG,
  CALIBRATION_RAILS,
  loadCalibrationConfig,
  railsOf,
  type CalibrationRails,
} from '../../src/calibration/calibration.config';
import { ProxyService } from '../../src/proxy/proxy.service';
import { AutoLayersController } from '../../src/routing-config/auto-layers.controller';
import { AutoLayersService } from '../../src/routing-config/auto-layers.service';
import { SemanticModule } from '../../src/semantic/semantic.module';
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
import { PricingModule } from '../../src/pricing/pricing.module';
import { DatabaseModule } from '../../src/database/database.module';
import { RedisModule } from '../../src/redis/redis.module';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/auth/auth.config';
import '../../src/pricing/pricing.config';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';

const HMAC = 'a'.repeat(64);
const PROMPT = 'PROMPT-SENTINEL-7f3a';
const SESSION = 'SESSION-SENTINEL-91bc';

/** Global guard: resolves the session principal from `x-test-user` (the toggle
 * plane) but always allows — the proxy controller is guarded controller-scoped
 * by `AgentApiKeyGuard`, which sets its own principal from the Bearer key. */
@Injectable()
class PermissivePrincipalGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const u = req.headers['x-test-user'];
    if (typeof u === 'string' && u.length > 0) req.principal = userPrincipal(u);
    return true;
  }
}

/** `fake` swaps the hold's Redis connection (the degradation cases). */
async function buildApp(fake?: Redis): Promise<{ app: INestApplication; server: App }> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      DatabaseModule,
      PricingModule,
      RecordingModule,
      RedisModule,
      ObservabilityModule,
      // add-semantic-embedder: AutoLayersService reads the semantic capability.
      SemanticModule,
    ],
    controllers: [ChatCompletionsController, ResponsesController, AutoLayersController],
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
      AutoLayersService,
      StreamDrainRegistry,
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
      },
      { provide: PROXY_RUNTIME, useFactory: loadProxyRuntime },
      { provide: PROXY_ADAPTER_FACTORY, useValue: createProviderAdapter },
      { provide: PROXY_BREAKER, useValue: new CircuitBreaker(new InMemoryBreakerStore()) },
      { provide: ROUTING_CONFIG, useFactory: loadRoutingConfig },
      {
        provide: CALIBRATION_RAILS,
        useFactory: (): CalibrationRails => railsOf(loadCalibrationConfig()),
      },
      // add-per-agent-calibration: the read surface reports evidence against the
      // SAME acting floor the sweep uses, so it needs the config, not just the
      // rails derived from it.
      { provide: CALIBRATION_CONFIG, useFactory: loadCalibrationConfig },
      {
        provide: StructuralBaselineStore,
        inject: [REDIS_CLIENT],
        useFactory: (redis: Redis): StructuralBaselineStore =>
          new StructuralBaselineStore(redis, HMAC),
      },
      {
        provide: StickyRoutingStore,
        inject: [REDIS_CLIENT, ROUTING_CONFIG],
        useFactory: (redis: Redis, routing: RoutingConfig): StickyRoutingStore =>
          new StickyRoutingStore(fake ?? redis, HMAC, routing.sticky),
      },
      { provide: APP_FILTER, useClass: ProxyExceptionFilter },
      { provide: APP_GUARD, useClass: PermissivePrincipalGuard },
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
  await app.init();
  return { app, server: app.getHttpServer() };
}

interface Tenant {
  userId: string;
  principal: Principal;
  key: string;
  otherKey: string;
  tierIds: Record<'default' | 'premium' | 'cheap', string>;
  model: { default: string; strong: string; cheap: string; bad: string };
}

interface Row {
  modelId: string | null;
  tierAssigned: string | null;
  decisionLayer: string;
  routingReason: string;
  status: string;
  escalated: boolean;
  structuralBand: string | null;
  structuralScore: number | null;
  structuralBandSource: string | null;
  workloadClass: string | null;
  semanticBand: string | null;
  qualitySignal: number | null;
}

type Msg = Record<string, unknown>;

const TOOL = {
  type: 'function',
  function: { name: 'f', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
};
const manyTools = Array.from({ length: 8 }, (_, i) => ({
  type: 'function',
  function: { ...TOOL.function, name: `f${String(i)}` },
}));

/** A conversation's opening: the same user text every turn. */
const opening = (tag: string): string => `${PROMPT} ${tag} ${'Z'.repeat(8_000)}`;

/** Turn `n` of a tool loop: turns 1-3 score ambiguous, turns 4-8 structurally high. */
function turn(tag: string, n: number): Record<string, unknown> {
  const messages: Msg[] = [
    { role: 'system', content: `agent ${tag}` },
    { role: 'user', content: opening(tag) },
  ];
  for (let i = 1; i < n; i++) {
    messages.push(
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: `c${String(i)}`, type: 'function', function: { name: 'f', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: `c${String(i)}`, content: 'done' },
    );
  }
  if (n >= 4) {
    messages.push({
      role: 'user',
      content: 'Z'.repeat(9_000 + 2_000 * n) + '\n```\n' + 'x'.repeat(5_000 + 1_000 * n) + '\n```',
    });
  }
  return { model: 'auto', messages, tools: n >= 4 ? manyTools : [TOOL] };
}

/** A later turn of a short conversation (it carries an assistant message). */
function later(tag: string, extra: Msg[] = []): Record<string, unknown> {
  const t = turn(tag, 2) as { messages: Msg[] };
  return { ...t, messages: [...t.messages, ...extra] };
}

describe('sticky auto routing e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let redis: Redis;
  let port: PersistencePort;
  let writer: LogWriter;
  let stub: import('./stub-upstream').StubUpstream;
  let A: Tenant;
  let B: Tenant;

  async function seedTenant(label: string): Promise<Tenant> {
    const userId = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
        [label, `${label}-${String(Date.now())}@sticky.test`],
      )
    ).rows[0]!.id;
    const principal = userPrincipal(userId);
    const provider = await port.providers.insert(principal, {
      name: 'stub',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: stub.url,
    });
    const mk = async (ext: string): Promise<string> =>
      (await port.models.createForProvider(principal, provider.id, { externalModelId: ext }))!.id;
    const model = {
      default: await mk('gpt-4o'),
      strong: await mk('gpt-4o-hi'),
      cheap: await mk('gpt-4o-mini'),
      bad: await mk('oai-empty'),
    };
    await port.ensureDefaultTier(principal);
    const def = (await port.tiers.list(principal)).find((t) => t.key === 'default')!;
    const premium = await port.tiers.insert(principal, { key: 'premium' });
    const cheap = await port.tiers.insert(principal, { key: 'cheap' });
    const tierIds = { default: def.id, premium: premium.id, cheap: cheap.id };
    await port.routingEntries.replaceForTier(principal, def.id, [model.default]);
    await port.routingEntries.replaceForTier(principal, premium.id, [model.strong]);
    await port.routingEntries.replaceForTier(principal, cheap.id, [model.cheap]);
    for (const [matchType, target] of [
      ['auto_high', 'tier:premium'],
      ['auto_low', 'tier:cheap'],
    ] as const) {
      await port.routingRules.insert(principal, {
        matchType,
        headerName: 'x-polyrouter-tier',
        headerValue: null,
        target,
        priority: 0,
      });
    }
    const keys: string[] = [];
    for (const name of ['a', 'b']) {
      const minted = mintAgentKey(HMAC);
      await pool.query(
        `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'curl')`,
        [userId, name, minted.hash, minted.prefix],
      );
      keys.push(minted.key);
    }
    return { userId, principal, key: keys[0]!, otherKey: keys[1]!, tierIds, model };
  }

  async function pins(t: Tenant): Promise<string[]> {
    return redis.keys(`sticky:v1:${t.userId}:*`);
  }
  async function pinValues(t: Tenant): Promise<string[]> {
    const keys = await pins(t);
    return Promise.all(keys.map(async (k) => (await redis.get(k))!));
  }
  async function clearPins(t: Tenant): Promise<void> {
    const keys = await pins(t);
    if (keys.length > 0) await redis.del(...keys);
  }

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    process.env['API_KEY_HMAC_SECRET'] = HMAC;
    process.env['ROUTING_AUTO_LAYERS'] = 'structural';
    delete process.env['ROUTING_AUTO_STICKY'];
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
    redis = app.get<Redis>(REDIS_CLIENT).duplicate();
    await app.get(StickyRoutingStore).waitReady();
    A = await seedTenant('stickyA');
    B = await seedTenant('stickyB');
  }, 60_000);

  afterAll(async () => {
    for (const t of [A, B]) if (t) await clearPins(t);
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[A?.userId, B?.userId]]);
    await app.close();
    await redis.quit();
    await pool.end();
    await stub.close();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM request_log WHERE owner_user_id = ANY($1)', [
      [A.userId, B.userId],
    ]);
    for (const t of [A, B]) {
      await clearPins(t);
      await setSticky(t, true);
    }
  });

  async function setSticky(t: Tenant, sticky: boolean, on: App = server): Promise<void> {
    const res = await request(on)
      .put('/api/routing/auto-layers')
      .set('x-test-user', t.userId)
      .send({ structural: true, cascade: true, sticky });
    expect(res.status).toBe(200);
  }

  interface SendOpts {
    key?: string;
    headers?: Record<string, string>;
    path?: string;
    on?: { app: INestApplication; server: App };
    /** Collects each response body. */
    bodies?: string[];
  }

  /** Send, wait for the row and the fire-and-forget pin write, and return the row. */
  async function send(t: Tenant, b: Record<string, unknown>, o: SendOpts = {}): Promise<Row> {
    const target = o.on ?? { app, server };
    const res = await request(target.server)
      .post(o.path ?? '/v1/chat/completions')
      .set('Authorization', `Bearer ${o.key ?? t.key}`)
      .set(o.headers ?? {})
      .send(b);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(SESSION);
    o.bodies?.push(res.text);
    await target.app.get(LogWriter).flush();
    await writer.flush();
    await new Promise((r) => setTimeout(r, 25));
    const rows = await pool.query<Row>(
      `SELECT model_id AS "modelId", tier_assigned AS "tierAssigned",
              decision_layer AS "decisionLayer", routing_reason AS "routingReason", status,
              escalated, structural_band AS "structuralBand", structural_score AS "structuralScore",
              structural_band_source AS "structuralBandSource", workload_class AS "workloadClass",
              semantic_band AS "semanticBand", quality_signal AS "qualitySignal"
         FROM request_log WHERE owner_user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [t.userId],
    );
    return rows.rows[0]!;
  }

  async function loop(t: Tenant, tag: string, o: SendOpts = {}): Promise<Row[]> {
    const rows: Row[] = [];
    for (let n = 1; n <= 8; n++) rows.push(await send(t, turn(tag, n), o));
    return rows;
  }

  const shape = (r: Row): unknown => ({
    modelId: r.modelId,
    tier: r.tierAssigned,
    layer: r.decisionLayer,
    band: r.structuralBand,
    workload: r.workloadClass,
    status: r.status,
  });

  async function outcomes(of: INestApplication = app): Promise<Record<string, number>> {
    const metric = of
      .get(ProxyMetrics)
      .registry.getSingleMetric('polyrouter_sticky_routing_total')!;
    const data = (await metric.get()) as unknown as {
      values: { labels: { outcome: string }; value: number }[];
    };
    return Object.fromEntries(data.values.map((v) => [v.labels.outcome, v.value]));
  }
  async function delta(run: () => Promise<unknown>): Promise<Record<string, number>> {
    const before = await outcomes();
    await run();
    const after = await outcomes();
    return Object.fromEntries(
      Object.entries(after)
        .map(([k, v]) => [k, v - (before[k] ?? 0)] as const)
        .filter(([, v]) => v > 0),
    );
  }

  const spies = (of: INestApplication): jest.SpyInstance[] => {
    const store = of.get(StickyRoutingStore);
    return [jest.spyOn(store, 'keyFor'), jest.spyOn(store, 'get'), jest.spyOn(store, 'put')];
  };
  const untouched = (s: jest.SpyInstance[]): void => {
    for (const spy of s) expect(spy).not.toHaveBeenCalled();
    for (const spy of s) spy.mockRestore();
  };

  // ── 6.1: the tool loop ───────────────────────────────────────────────────

  it('rechecks the current agent effort on a held turn, with the same target', async () => {
    await setSticky(A, true);
    const first = await send(A, turn('auto-policy', 1));
    await pool.query("UPDATE agent SET auto_thinking_effort = 'high' WHERE owner_user_id = $1", [
      A.userId,
    ]);
    try {
      const held = await send(A, later('auto-policy'));
      expect(held).toMatchObject({ decisionLayer: 'sticky', modelId: first.modelId });
      expect(
        (await port.requestLogs.list(A.principal))[0]?.thinkingTrace?.attempts[0]?.policy,
      ).toEqual({
        source: 'agent',
        effort: 'high',
        disposition: 'unsupported_target',
      });
    } finally {
      await pool.query('UPDATE agent SET auto_thinking_effort = null WHERE owner_user_id = $1', [
        A.userId,
      ]);
    }
  });

  it('serves an 8-turn tool loop from one tier, the later rows sticky with no verdicts', async () => {
    const rows = await loop(A, 'on');
    expect(new Set(rows.map((r) => r.modelId)).size).toBe(1);
    expect(rows[0]!.decisionLayer).not.toBe('sticky');
    for (const r of rows.slice(1)) {
      expect(r).toMatchObject({
        decisionLayer: 'sticky',
        escalated: false,
        structuralBand: null,
        structuralScore: null,
        structuralBandSource: null,
        workloadClass: null,
        semanticBand: null,
        qualitySignal: null,
      });
      expect(r.routingReason).toBe('sticky: held tier:default (set by default)');
    }
  }, 30_000);

  it('flips mid-loop with the switch off, byte-identical to the kill switch, with no sticky call', async () => {
    await setSticky(A, false);
    const off = spies(app);
    let offRows: Row[] = [];
    expect(
      await delta(async () => {
        offRows = await loop(A, 'no');
      }),
    ).toEqual({}); // the switch off raises nothing
    untouched(off);
    expect(new Set(offRows.map((r) => r.modelId)).size).toBeGreaterThan(1);
    expect(offRows.map((r) => r.decisionLayer)).not.toContain('sticky');
    expect(await pins(A)).toEqual([]);

    await setSticky(A, true);
    process.env['ROUTING_AUTO_STICKY'] = 'off';
    const killed = await buildApp();
    try {
      const calls = spies(killed.app);
      const killRows = await loop(A, 'ks', { on: killed });
      untouched(calls);
      expect(killRows.map(shape)).toEqual(offRows.map(shape));
      expect(killRows.map((r) => r.routingReason)).toEqual(offRows.map((r) => r.routingReason));
      const view = await request(killed.server)
        .get('/api/routing/auto-layers')
        .set('x-test-user', A.userId);
      expect(view.body).toMatchObject({
        sticky: false,
        stickyAvailable: false,
        stickyFlagEnabled: false,
      });
    } finally {
      await killed.app.close();
      delete process.env['ROUTING_AUTO_STICKY'];
    }
    expect(await pins(A)).toEqual([]);
  }, 30_000);

  it('runs no classifier, baseline, workload or cascade step for a held turn', async () => {
    await send(A, turn('spy', 1));
    const spied = [
      jest.spyOn(app.get(StructuralRouter), 'classify'),
      jest.spyOn(app.get(StructuralBaselineStore), 'read'),
      jest.spyOn(app.get(StructuralBaselineStore), 'observe'),
      jest.spyOn(app.get(WorkloadRouter), 'claim'),
      jest.spyOn(app.get(CascadeRouter), 'plan'),
    ];
    expect((await send(A, turn('spy', 4))).decisionLayer).toBe('sticky');
    for (const spy of spied) expect(spy).not.toHaveBeenCalled();
    // The same spies do fire once the switch is off.
    await setSticky(A, false);
    await send(A, turn('spy', 4));
    expect(spied[0]).toHaveBeenCalled();
    for (const spy of spied) spy.mockRestore();
  });

  it('reclassifies the next turn once the switch is turned off mid-loop', async () => {
    await send(A, turn('mid', 1));
    expect((await send(A, turn('mid', 4))).decisionLayer).toBe('sticky');
    await setSticky(A, false);
    const row = await send(A, turn('mid', 6));
    expect(row.decisionLayer).toBe('structural');
    expect(row.structuralBand).toBe('high');
  });

  it('holds a /v1/responses tool loop the same way', async () => {
    const body = (n: number): Record<string, unknown> => ({
      model: 'auto',
      input: [
        { role: 'user', content: opening('resp') },
        ...Array.from({ length: n - 1 }, (_, i) => [
          { type: 'function_call', call_id: `c${String(i)}`, name: 'f', arguments: '{}' },
          { type: 'function_call_output', call_id: `c${String(i)}`, output: 'done' },
        ]).flat(),
      ],
      tools: [{ type: 'function', name: 'f', parameters: TOOL.function.parameters }],
    });
    const first = await send(A, body(1), { path: '/v1/responses' });
    const second = await send(A, body(2), { path: '/v1/responses' });
    expect(second.decisionLayer).toBe('sticky');
    expect(second.modelId).toBe(first.modelId);
  });

  it('pins and holds streamed turns', async () => {
    await send(A, { ...turn('stream', 1), stream: true });
    expect(await pinValues(A)).toHaveLength(1);
    expect((await send(A, { ...turn('stream', 2), stream: true })).decisionLayer).toBe('sticky');
  });

  it('never reads or writes a pin for a path-pinned, agent-pinned, header or explicit request', async () => {
    const calls = spies(app);
    await send(A, later('p1'), { path: '/tier/premium/v1/chat/completions' });
    await send(A, later('p2'), { headers: { 'x-polyrouter-tier': 'premium' } });
    await send(A, { ...later('p3'), model: 'premium' });
    await send(A, { ...later('p4'), model: 'gpt-4o' });
    await pool.query(
      `UPDATE agent SET default_tier_key = 'premium' WHERE owner_user_id = $1 AND name = 'b'`,
      [A.userId],
    );
    try {
      expect((await send(A, later('p5'), { key: A.otherKey })).decisionLayer).toBe('agent');
    } finally {
      await pool.query('UPDATE agent SET default_tier_key = NULL WHERE owner_user_id = $1', [
        A.userId,
      ]);
    }
    untouched(calls);
    expect(await pins(A)).toEqual([]);
  });

  // ── 6.2: isolation ───────────────────────────────────────────────────────

  it('keeps pins per owner and per agent', async () => {
    await send(A, turn('iso', 1));
    expect((await send(A, later('iso'))).decisionLayer).toBe('sticky');
    expect((await send(A, later('iso'), { key: A.otherKey })).decisionLayer).not.toBe('sticky');
    expect((await send(B, later('iso'))).decisionLayer).not.toBe('sticky');
    expect(await pins(A)).toHaveLength(2);
    expect(await pins(B)).toHaveLength(1);
  });

  it('keys on the session header over the opening, and ignores a malformed one', async () => {
    const h = { 'x-polyrouter-session': SESSION };
    await send(A, turn('h1', 1), { headers: h });
    expect((await send(A, later('h2'), { headers: h })).decisionLayer).toBe('sticky');
    expect((await send(A, later('h1'))).decisionLayer).not.toBe('sticky');
    await clearPins(A);
    await send(A, turn('h3', 1), { headers: { 'x-polyrouter-session': 'not valid' } });
    expect((await send(A, later('h3'))).decisionLayer).toBe('sticky');
  });

  // ── 6.3: degradation ─────────────────────────────────────────────────────

  it('serves normally, and writes no pin, against a stopped or slow Redis', async () => {
    const dead = new Redis({ port: 1, lazyConnect: true, retryStrategy: () => null });
    dead.on('error', () => {});
    const slow = {
      duplicate: () => ({
        status: 'ready',
        on: () => undefined,
        once: () => undefined,
        get: () => new Promise(() => undefined),
        set: () => new Promise(() => undefined),
        disconnect: () => undefined,
      }),
    } as unknown as Redis;
    for (const fake of [dead, slow]) {
      const broken = await buildApp(fake);
      try {
        await setSticky(A, true, broken.server);
        const get = jest.spyOn(broken.app.get(StickyRoutingStore), 'get');
        const row = await send(A, later('fault'), { on: broken });
        expect(row).toMatchObject({ status: 'success', decisionLayer: 'default' });
        await send(A, later('fault'), { on: broken });
        expect(get).toHaveBeenCalledTimes(2);
        await send(A, turn('fault-first', 1), { on: broken });
        const counted = await outcomes(broken.app);
        expect(counted['fault']).toBe(2);
        expect(counted['pin_fault']).toBe(1);
      } finally {
        await broken.app.close();
      }
    }
    expect(await pins(A)).toEqual([]);
  }, 30_000);

  it('reclassifies and replaces a pin whose tier was deleted or emptied', async () => {
    const extra = await port.tiers.insert(A.principal, { key: 'extra' });
    await port.routingEntries.replaceForTier(A.principal, extra.id, [A.model.cheap]);
    await send(A, turn('dead', 1));
    const [key] = await pins(A);
    for (const gone of ['gone-tier', 'extra']) {
      await redis.set(
        key!,
        JSON.stringify({ v: 1, t: `tier:${gone}`, l: 'structural' }),
        'EX',
        600,
      );
      if (gone === 'extra') await port.routingEntries.replaceForTier(A.principal, extra.id, []);
      let row: Row | undefined;
      const counted = await delta(async () => {
        row = await send(A, later('dead'));
      });
      expect(row!.decisionLayer).not.toBe('sticky');
      expect(counted).toMatchObject({ unresolvable: 1, pinned: 1 });
      expect(await pinValues(A)).toEqual([
        JSON.stringify({ v: 1, t: `tier:${row!.tierAssigned!}`, l: row!.decisionLayer }),
      ]);
    }
    await port.tiers.remove(A.principal, extra.id);
  });

  it('bypasses the hold for an image mid-conversation and leaves the pin', async () => {
    await send(A, turn('img', 1));
    const before = await pinValues(A);
    const counted = await delta(async () => {
      const row = await send(
        A,
        later('img', [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }],
          },
        ]),
      );
      expect(row.decisionLayer).not.toBe('sticky');
    });
    expect(counted).toEqual({ vision_bypass: 1 });
    expect(await pinValues(A)).toEqual(before);
  });

  // ── 6.4: cascade and concurrency ─────────────────────────────────────────

  it('pins the leg that served a cascade, and holds it without a cheap attempt', async () => {
    process.env['ROUTING_AUTO_LAYERS'] = 'cascade';
    const casc = await buildApp();
    process.env['ROUTING_AUTO_LAYERS'] = 'structural';
    const attempts = async (): Promise<number> =>
      (
        await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM request_attempt WHERE owner_user_id = $1',
          [A.userId],
        )
      ).rows[0]!.n;
    try {
      await setSticky(A, true, casc.server);
      for (const [cheap, tier, escalated] of [
        [A.model.cheap, 'cheap', false],
        [A.model.bad, 'premium', true],
      ] as const) {
        for (const stream of [false, true]) {
          await clearPins(A);
          await port.routingEntries.replaceForTier(A.principal, A.tierIds.cheap, [cheap]);
          const tag = `casc-${tier}`;
          const first = await send(
            A,
            { ...turn(`${tag}-${String(stream)}`, 1), stream },
            { on: casc },
          );
          expect(first).toMatchObject({ decisionLayer: 'cascade', escalated });
          expect(await pinValues(A)).toEqual([
            JSON.stringify({ v: 1, t: `tier:${tier}`, l: 'cascade' }),
          ]);
          const ledger = await attempts();
          const upstream = stub.requests.length;
          const held = await send(
            A,
            { ...turn(`${tag}-${String(stream)}`, 2), stream },
            { on: casc },
          );
          expect(held).toMatchObject({
            decisionLayer: 'sticky',
            tierAssigned: tier,
            escalated: false,
          });
          expect(stub.requests.length - upstream).toBe(1);
          expect(await attempts()).toBe(ledger);
        }
      }
    } finally {
      await port.routingEntries.replaceForTier(A.principal, A.tierIds.cheap, [A.model.cheap]);
      await casc.app.close();
    }
  }, 30_000);

  it('keeps one pin across concurrent mid-conversation misses', async () => {
    const counted = await delta(() =>
      Promise.all([send(A, later('race')), send(A, later('race')), send(A, later('race'))]),
    );
    expect(await pins(A)).toHaveLength(1);
    expect(counted['pinned']).toBe(1);
  });

  // ── 6.5: privacy ─────────────────────────────────────────────────────────

  it('keeps the prompt and the session value out of logs, responses, Postgres, metrics, upstream headers and Redis', async () => {
    // Every way this process can write a log line.
    const lines: string[] = [];
    const capture = (...args: unknown[]): boolean => {
      lines.push(args.map((a) => inspect(a, { depth: 8, maxStringLength: null })).join(' '));
      return true;
    };
    const levels = ['log', 'error', 'warn', 'debug', 'verbose'] as const;
    const logSpies: jest.SpyInstance[] = [
      ...levels.map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(capture)),
      ...levels.map((m) => jest.spyOn(Logger, m).mockImplementation(capture)),
      ...(['log', 'info', 'error', 'warn', 'debug', 'trace'] as const).map((m) =>
        jest.spyOn(console, m).mockImplementation(capture),
      ),
      jest.spyOn(process.stdout, 'write').mockImplementation(capture),
      jest.spyOn(process.stderr, 'write').mockImplementation(capture),
    ];
    const bodies: string[] = [];
    const h = { 'x-polyrouter-session': SESSION };
    const o = { headers: h, bodies };
    const from = stub.requests.length;
    let counted: Record<string, number> = {};
    let digest = '';
    try {
      counted = await delta(async () => {
        await send(A, turn('priv', 1), o); // first turn
        digest = (await pins(A))[0]!.split(':').at(-1)!;
        await send(A, later('priv'), o); // held
        await clearPins(A);
        await send(A, later('priv'), o); // missed
        const image = { type: 'image_url', image_url: { url: 'https://example.com/a.png' } };
        await send(
          A,
          later('priv', [{ role: 'user', content: [{ type: 'text', text: PROMPT }, image] }]),
          o,
        ); // bypassed
        await redis.pexpire((await pins(A))[0]!, 1);
        await new Promise((r) => setTimeout(r, 20));
        await send(A, later('priv'), o); // expired
      });
    } finally {
      for (const spy of logSpies) spy.mockRestore();
    }
    expect(counted).toMatchObject({ first_turn: 1, hit: 1, miss: 2, vision_bypass: 1 });
    expect(digest).toMatch(/^[0-9a-f]{32}$/);
    for (const needle of [PROMPT, SESSION, digest]) {
      expect(lines.filter((l) => l.includes(needle))).toEqual([]);
      expect(bodies.filter((b) => b.includes(needle))).toEqual([]);
    }
    const tables = (
      await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
      )
    ).rows;
    const [key] = await pins(A);
    for (const { table_name } of tables) {
      for (const needle of [PROMPT, SESSION, digest]) {
        const hit = await pool.query(
          `SELECT 1 FROM "${table_name}" AS t WHERE strpos(t::text, $1) > 0 LIMIT 1`,
          [needle],
        );
        expect({ table_name, found: hit.rowCount }).toEqual({ table_name, found: 0 });
      }
    }
    const metrics = await app.get(ProxyMetrics).registry.metrics();
    for (const needle of [PROMPT, SESSION, digest]) expect(metrics).not.toContain(needle);
    // The series carries one label, from the closed set.
    const series = metrics
      .split('\n')
      .filter((l) => l.startsWith('polyrouter_sticky_routing_total{'));
    expect(series.length).toBeGreaterThan(0);
    for (const line of series) {
      expect(line).toMatch(
        /^polyrouter_sticky_routing_total\{outcome="(hit|miss|first_turn|no_key|vision_bypass|unresolvable|fault|pinned|pin_fault)"\} \d+$/,
      );
    }
    for (const r of stub.requests.slice(from)) {
      expect(r.polyrouterHeaders).toEqual([]);
    }
    const all = await pins(A);
    expect(all).toHaveLength(1);
    expect(key).toMatch(/^sticky:v1:[^:]+:[^:]+:[0-9a-f]{32}$/);
    const value = (await redis.get(key!))!;
    expect(value).not.toContain(PROMPT);
    expect(value).not.toContain(SESSION);
    expect(await redis.ttl(key!)).toBeGreaterThan(3_500);
  });
});
