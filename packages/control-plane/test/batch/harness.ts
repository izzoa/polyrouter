// Shared composition for the batch e2e suites (add-batch-inference Phase B).
// Boots the real batch surface against the dev Postgres/Redis and a local stub
// upstream serving OpenRouter- and Anthropic-shaped batch routes.
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from '@polyrouter/shared';
import {
  PERSISTENCE_MAINTENANCE,
  PERSISTENCE_PORT,
  REDIS_CLIENT,
  userPrincipal,
  type PersistenceMaintenance,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import {
  CircuitBreaker,
  InMemoryBreakerStore,
  createAnthropicBatchAdapter,
  createOpenAiBatchAdapter,
  createOpenRouterBatchAdapter,
  createProviderAdapter,
} from '@polyrouter/data-plane';
import type { AdmissionFamily, BatchFactory } from '@polyrouter/data-plane';
import { Queue } from 'bullmq';
import { Pool } from 'pg';
import { Redis } from 'ioredis';
import { configureApp } from '../../src/app.setup';
import { AgentApiKeyGuard } from '../../src/auth/agent-key.guard';
import { mountBodyParsing } from '../../src/auth/mount';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { AnalyticsController } from '../../src/analytics/analytics.controller';
import { AnalyticsService } from '../../src/analytics/analytics.service';
import {
  BODY_CAPTURE_CONFIG,
  loadBodyCaptureConfig,
} from '../../src/body-capture/body-capture.config';
import {
  BATCH_ADMISSION_RUNTIME,
  loadAdmissionRuntime,
} from '../../src/admission/admission.config';
import { BATCH_ADMISSION_FAMILY_OF } from '../../src/admission/admission.family';
import { BatchAdmission } from '../../src/admission/batch-admission.service';
import { BatchAdminController } from '../../src/batch/batch-admin.controller';
import { BatchController } from '../../src/batch/batch.controller';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import { BatchService } from '../../src/batch/batch.service';
import { BatchSettlement } from '../../src/batch/batch-settlement';
import { BRIDGE_QUEUE_NAME, BRIDGE_SCHEDULER_ID, BatchPoller } from '../../src/batch/batch.poller';
import {
  BATCH_ADAPTER_FACTORY,
  BATCH_CONFIG,
  BATCH_RUNTIME,
  loadBatchRuntime,
  resolveBatchConfig,
  type BatchAdapterFactory,
} from '../../src/batch/batch.config';
import {
  BATCH_UPSTREAM_RUNTIME,
  resolveBatchUpstreamRuntime,
} from '../../src/batch/upstream.config';
import { BRIDGE_RUNTIME, loadBridgeRuntime } from '../../src/bridge/bridge.config';
import {
  BRIDGE_CACHE_RUNTIME,
  bridgeCacheConfigSchema,
  resolveBridgeCacheRuntime,
} from '../../src/bridge/bridge-cache.config';
import { BridgeCacheMeter } from '../../src/bridge/bridge-cache.meter';
import { BridgeService } from '../../src/bridge/bridge.service';
import { BridgeSweeps } from '../../src/bridge/bridge-sweeps';
import { turnEndEffects } from '../../src/bridge/turn-end';
import { JobLeases } from '../../src/batch/job-lease';
import { BridgeWaiterRegistry } from '../../src/bridge/bridge-waiter.registry';
import { BRIDGE_WAKE_BUS, InProcessBridgeWakeBus } from '../../src/batch/bridge-wake.bus';
import { InflightRegistry } from '../../src/inflight/inflight-registry';
import { ChatCompletionsController } from '../../src/proxy/chat-completions.controller';
import { MessagesController } from '../../src/proxy/messages.controller';
import { ResponsesController } from '../../src/proxy/responses.controller';
import { ModelsController } from '../../src/proxy/models.controller';
import { ProxyExceptionFilter } from '../../src/proxy/proxy-exception.filter';
import { PROXY_ADAPTER_FACTORY, PROXY_BREAKER } from '../../src/proxy/proxy.config';
import { ROUTING_CONFIG, loadRoutingConfig } from '../../src/proxy/routing.config';
import {
  CALIBRATION_CONFIG,
  CALIBRATION_RAILS,
  loadCalibrationConfig,
  railsOf,
  type CalibrationRails,
} from '../../src/calibration/calibration.config';
import { ProxyService } from '../../src/proxy/proxy.service';
import { RequestRecorder } from '../../src/recording/request-recorder';
import { LogWriter } from '../../src/recording/log-writer';
import { RecordingModule } from '../../src/recording/recording.module';
import { BodyCaptureService } from '../../src/body-capture/body-capture.service';
import { ObservabilityModule } from '../../src/observability/observability.module';
import { ProxyMetrics } from '../../src/observability/proxy-metrics';
import { StreamDrainRegistry } from '../../src/proxy/stream-drain.registry';
import { StructuralRouter } from '../../src/proxy/structural/structural-router';
import { WorkloadRouter } from '../../src/proxy/workload/workload-router';
import { CascadeRouter } from '../../src/proxy/cascade/cascade-router';
import { NotificationProducers } from '../../src/producers/notification-producers';
import { DashboardEvents } from '../../src/events/dashboard-events';
import { BudgetService } from '../../src/budgets/budget-service';
import { BudgetCache } from '../../src/budgets/budget-cache';
import { SpendCounter } from '../../src/budgets/spend-counter';
import { BUDGETS_CONFIG, resolveBudgetsConfig } from '../../src/budgets/budgets.config';
import { PRICING_FETCH, PRICING_RUNTIME, PricingService } from '../../src/pricing/pricing.service';
import { DatabaseModule } from '../../src/database/database.module';
import { DatabaseMaintenanceModule } from '../../src/database/maintenance.module';
import { SemanticModule } from '../../src/semantic/semantic.module';
import { RedisModule } from '../../src/redis/redis.module';
import { AgentLimitsModule } from '../../src/agent-limits/agent-limits.module';
import { ProxyRuntimeModule } from '../../src/proxy/proxy-runtime.module';
import { COMPOSE_HINT } from '../tenancy/harness';
import { startStubUpstream, type StubUpstream } from '../proxy/stub-upstream';
import { SubscriptionOauthService } from '../../src/subscription-oauth/subscription-oauth.service';
import '../../src/database/database.config';
import '../../src/redis/redis.config';
import '../../src/auth/auth.config';
import '../../src/budgets/budgets.config';
import '../../src/batch/batch.config';
import '../../src/admission/admission.config';
import '../../src/bridge/bridge.config';
import '../../src/pricing/pricing.config';

/**
 * Stands in for `SessionGuard` on the `/api` plane only — exactly as the real one
 * does, it early-returns for every other path so `/v1` keeps going through the
 * agent-key guard.
 */
@Injectable()
export class TestSessionGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    if (!req.path.toLowerCase().startsWith('/api')) return true;
    const u = req.headers['x-test-user'];
    if (typeof u === 'string' && u.length > 0) {
      req.principal = userPrincipal(u);
      return true;
    }
    throw new UnauthorizedException();
  }
}

export const HMAC = 'd'.repeat(64);
export const HEARTBEAT = 'budget:reconcile:heartbeat';
/** The `/v1` mount limit for these suites: a batch body legitimately exceeds it. */
export const PROXY_LIMIT = 2_048;
export const BATCH_LIMIT = 262_144;

export interface Tenant {
  /** Provider ids the mode/servicing tests address directly. */
  providers?: { ant: string; plain: string; or: string; oai: string };
  principal: Principal;
  userId: string;
  key: string;
  agentId: string;
  models: Record<string, string>;
}

/** One `bridge_failed` the bridge's enders handed the (stubbed) producers. */
export type BridgeFailedRecord = Parameters<NotificationProducers['bridgeFailed']>[0];

/** One break-even alert the cache meter handed the (stubbed) producers. */
export type CacheAlertRecord = Parameters<NotificationProducers['bridgeCacheBelowBreakeven']>[0];

export interface StallRecord {
  ownerUserId: string;
  jobId: string;
  kind: string;
  status: string;
  stalledMinutes: number;
}

/**
 * Attach the OpenRouter / Anthropic batch seams by base-URL suffix. The stub
 * serves both shapes from one host, so the production family rule (host-derived)
 * cannot pick between them here; a `/plain` provider carries no seam at all —
 * the `batch_not_supported` case.
 */
const seamBySuffix = (baseUrl: string): BatchFactory | undefined => {
  if (baseUrl.endsWith('/or')) return createOpenRouterBatchAdapter;
  if (baseUrl.endsWith('/ant')) return createAnthropicBatchAdapter;
  if (baseUrl.endsWith('/oai')) return createOpenAiBatchAdapter;
  return undefined;
};

/**
 * The admission family of a stub provider, by the same suffix `seamBySuffix` picks its seam by
 * (add-batch-admission-limits D16). Every stub provider shares ONE host, so the production rule
 * (`admissionFamilyOfHost`, host-derived) maps none of them to a family; the heal reads a row's
 * family through this substitute instead, exactly as the factory reads its seam.
 */
export const admissionFamilyBySuffix = (baseUrl: string): AdmissionFamily | null => {
  if (baseUrl.endsWith('/or')) return 'openrouter';
  if (baseUrl.endsWith('/ant')) return 'anthropic';
  if (baseUrl.endsWith('/oai')) return 'openai';
  return null;
};

export const e2eBatchFactory: BatchAdapterFactory = (config, deps = {}) => {
  const suffix = seamBySuffix(config.baseUrl);
  // Mirror the production predicate SPLIT (add-batch-mode-routing). The stub serves
  // every shape from one host, so the real family rule cannot pick between them here
  // and the suffix stands in for it — but the `kind` half of that rule is real and
  // must be honoured, or the subscription refusal would be untestable end-to-end. A
  // `servicing` purpose keeps the seam for a job that was already accepted.
  const gated =
    config.kind === 'subscription' && deps.batchPurpose !== 'servicing' ? undefined : suffix;
  return createProviderAdapter(config, gated !== undefined ? { ...deps, batch: gated } : deps);
};

export async function seedTenant(
  port: PersistencePort,
  pool: Pool,
  label: string,
  stubUrl: string,
  budget: { amount: number } | null,
): Promise<Tenant> {
  const userId = (
    await pool.query<{ id: string }>(
      `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
      [label, `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@batch.test`],
    )
  ).rows[0]!.id;
  const principal = userPrincipal(userId);
  const or = await port.providers.insert(principal, {
    name: `openrouter-${label}`,
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: `${stubUrl}/or`,
  });
  const ant = await port.providers.insert(principal, {
    name: `anthropic-${label}`,
    kind: 'local',
    protocol: 'anthropic_compatible',
    baseUrl: `${stubUrl}/ant`,
  });
  const oai = await port.providers.insert(principal, {
    name: `openai-${label}`,
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: `${stubUrl}/oai`,
  });
  const plain = await port.providers.insert(principal, {
    name: `plain-${label}`,
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: `${stubUrl}/plain`,
  });
  // A flat-rate SUBSCRIPTION provider on the Anthropic-shaped route
  // (add-batch-mode-routing task 1.3). Its suffix WOULD attach a seam, so a refusal
  // here can only come from the `kind` rule — the shape that shipped carrying one.
  const models: Record<string, string> = {};
  const add = async (
    providerId: string,
    ext: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> => {
    const m = await port.models.createForProvider(principal, providerId, {
      externalModelId: ext,
      ...extra,
    });
    models[ext] = m!.id;
  };
  await add(or.id, 'gpt-4o');
  // The aggregator twin: a price row wearing a model's clothes — its captured
  // listed rate is the batch rate's last-resort fallback (B-1 + Phase A).
  await add(or.id, 'gpt-4o:batch', {
    variant: 'batch',
    listedInputPricePer1m: 1.25,
    listedOutputPricePer1m: 5,
  });
  await add(or.id, 'gpt-4o-norate');
  await add(or.id, 'batch-srvfail');
  await add(or.id, 'batch-srvfail:batch', {
    variant: 'batch',
    listedInputPricePer1m: 1,
    listedOutputPricePer1m: 1,
  });
  await add(or.id, 'batch-batchreject');
  await add(or.id, 'batch-batchreject:batch', {
    variant: 'batch',
    listedInputPricePer1m: 1,
    listedOutputPricePer1m: 1,
  });
  await add(ant.id, 'claude-x');
  // Behaviour markers for the results route (see the stub's id marker rule).
  await add(ant.id, 'claude-bigresults');
  await add(ant.id, 'claude-bigresults:batch', {
    variant: 'batch',
    listedInputPricePer1m: 1,
    listedOutputPricePer1m: 1,
  });
  await add(ant.id, 'claude-midfail');
  await add(ant.id, 'claude-midfail:batch', {
    variant: 'batch',
    listedInputPricePer1m: 1,
    listedOutputPricePer1m: 1,
  });
  await add(ant.id, 'claude-x:batch', {
    variant: 'batch',
    listedInputPricePer1m: 1.5,
    listedOutputPricePer1m: 7.5,
  });
  // The OpenAI file plane (Phase C): a direct provider whose batch surface is
  // files + batches rather than an inline array.
  await add(oai.id, 'oai-gpt-4o');
  await add(oai.id, 'oai-gpt-4o:batch', {
    variant: 'batch',
    listedInputPricePer1m: 1.25,
    listedOutputPricePer1m: 5,
  });
  await add(oai.id, 'oai-batchreject');
  await add(oai.id, 'oai-batchreject:batch', {
    variant: 'batch',
    listedInputPricePer1m: 1,
    listedOutputPricePer1m: 1,
  });
  await add(plain.id, 'gpt-plain');
  await port.ensureDefaultTier(principal);
  const def = (await port.tiers.list(principal)).find((t) => t.key === 'default')!;
  await port.routingEntries.replaceForTier(principal, def.id, [models['gpt-4o']!]);
  const tier = await port.tiers.insert(principal, { key: 'nightly' });
  await port.routingEntries.replaceForTier(principal, tier.id, [models['gpt-4o']!]);
  if (budget !== null) {
    await port.budgets.insert(principal, {
      name: `${label}-cap`,
      scope: 'global',
      agentId: null,
      window: 'month',
      action: 'block',
      amount: budget.amount,
      notifyChannelIds: '',
      enabled: true,
    });
  }
  const minted = mintAgentKey(HMAC);
  const agentId = (
    await pool.query<{ id: string }>(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES (gen_random_uuid(), $1, 'agent', $2, $3, 'curl') RETURNING id`,
      [userId, minted.hash, minted.prefix],
    )
  ).rows[0]!.id;
  return {
    principal,
    userId,
    key: minted.key,
    agentId,
    models,
    providers: { ant: ant.id, plain: plain.id, or: or.id, oai: oai.id },
  };
}

export const item = (id: string, body: Record<string, unknown> = {}): Record<string, unknown> => ({
  custom_id: id,
  body: { messages: [{ role: 'user', content: `hi ${id}` }], max_tokens: 8, ...body },
});

/** `endpoint` and `model` FIRST — the ordering the API requires. */
export const doc = (model: string, items: unknown[], over: Record<string, unknown> = {}): string =>
  JSON.stringify({ endpoint: '/v1/chat/completions', model, ...over, requests: items });

export interface BatchHarness {
  app: INestApplication;
  pool: Pool;
  redis: Redis;
  port: PersistencePort;
  maintenance: PersistenceMaintenance;
  counter: SpendCounter;
  metrics: ProxyMetrics;
  events: DashboardEvents;
  stub: StubUpstream;
  /** Present only when `withPoller` was requested. */
  poller?: BatchPoller;
  settlement?: BatchSettlement;
  /** Present only when `withBridge` was requested (add-batch-bridge). */
  bridge?: BridgeService;
  /** The bridge's maintenance sweeps, built over this harness's own services (task 6.2). */
  sweeps?: BridgeSweeps;
  waiters?: BridgeWaiterRegistry;
  /** The live in-flight registry, so a test can assert a bridged refusal published nothing. */
  inflight?: InflightRegistry;
  /** Present only when `withAdmission` was requested (add-batch-admission-limits). */
  admission?: BatchAdmission;
  /** Present only when `withBodyCapture` was requested: the real log writer, to flush. */
  writer?: LogWriter;
  stalls: StallRecord[];
  /** The stubbed producers every ender and the poller are wired with, so a suite can make one of
   * them fail. */
  producers: NotificationProducers;
  /** Every `bridge_failed` they were handed, in order. */
  bridgeFailures: BridgeFailedRecord[];
  /** Every `bridge_cache_below_breakeven` they were handed, in order. */
  alerts: CacheAlertRecord[];
  /** The external ids of the models priced as first-party Anthropic ones (see
   * `supplyAnthropicRow`). */
  anthropicModels: Set<string>;
  close(userIds: string[]): Promise<void>;
}

/**
 * Removes the bridged lane's scheduler (and any occurrence it already queued), once the poller has
 * installed it, so no background occurrence of the lane races a suite that drives it by hand.
 * The poller installs its schedulers asynchronously after boot, and BullMQ runs a repeating job's
 * first occurrence at once, so this waits for the scheduler to exist, removes it, and lets an
 * occurrence that already started finish.
 */
async function quiesceBridgeLane(redis: Redis): Promise<void> {
  const connection = redis.duplicate({ maxRetriesPerRequest: null });
  connection.on('error', () => {});
  const queue = new Queue(BRIDGE_QUEUE_NAME, { connection });
  try {
    const installBy = Date.now() + 15_000;
    while (Date.now() < installBy) {
      if ((await queue.getJobScheduler(BRIDGE_SCHEDULER_ID)) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await queue.removeJobScheduler(BRIDGE_SCHEDULER_ID);
    const idleBy = Date.now() + 30_000;
    while (Date.now() < idleBy) {
      const c = await queue.getJobCounts('active', 'waiting', 'delayed', 'prioritized');
      if (
        (c['active'] ?? 0) + (c['waiting'] ?? 0) + (c['delayed'] ?? 0) + (c['prioritized'] ?? 0) ===
        0
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await queue.close();
    connection.disconnect();
  }
}

/** Boot the batch surface. `withPoller` additionally wires the real poller +
 * settlement (its BullMQ scheduler is never started — tests drive `sweep()`).
 * `withBridge` (add-batch-bridge) additionally wires the batch bridge's services and the
 * `/v1/messages` controller beside `/v1/chat/completions`, both passing the bridge to the
 * proxy exactly as production's `ProxyModule` does, plus the real in-flight registry so a test
 * can prove a refused bridged request published nothing. Without it the proxy is assembled
 * WITHOUT the bridge (the controllers inject it `@Optional()`), as the existing suites expect. */
export async function createBatchHarness(
  opts: {
    withPoller?: boolean;
    withBridge?: boolean;
    /**
     * Wire the REAL recorder, log writer and body capture (`RecordingModule`) instead of the
     * stubs that record nothing and never capture, so a suite can prove what a bridged request
     * does and does not leave in `request_body` beside a synchronous one (add-batch-bridge
     * task 11.2). The `/api/body-capture` controller then answers through `TestSessionGuard`.
     */
    withBodyCapture?: boolean;
    failOpen?: boolean;
    /**
     * The bridged poll lane's interval (`BATCH_BRIDGE_POLL_INTERVAL_MS`) AND a request that the
     * lane's scheduler keep running. Left out, the harness removes the lane's scheduler once the
     * poller has installed it (the worker stays up), so a suite that drives bridged rows by hand
     * (`sweepBridged`) is never raced by a background occurrence that advances, releases or closes
     * rows under it, which BullMQ would otherwise run once at boot and then every interval. A
     * suite about the lane itself passes the interval it needs (at least 1 000).
     */
    bridgePollMs?: number;
    /** The bridge cache policy's environment (add-bridge-cache-policy D16), resolved as a boot
     * resolves it. Left out, its defaults apply: no beta header and no cache key. */
    bridgeCache?: Record<string, string>;
    /**
     * The dashboard's `/api/analytics` surface (add-bridge-dashboard): the real controller and
     * service over the same persistence, behind `TestSessionGuard` like every `/api` route.
     */
    withAnalytics?: boolean;
    /**
     * Provide `BATCH_UPSTREAM_RUNTIME` (add-batch-admission-limits): the OpenAI input-file expiry,
     * the bridged output-file expiry and the two deletes, resolved from `process.env` as a boot
     * resolves them, so a suite sets its variables before booting. Left out, the service and the
     * poller are built without it (the arguments are optional), so every existing suite keeps
     * today's bytes and request counts.
     */
    withUpstream?: boolean;
    /**
     * Provide the batch admission gate (add-batch-admission-limits, design D16): its runtime
     * (`BATCH_ADMISSION_*`, resolved from `process.env` as a boot resolves them, so a suite sets
     * its variables before booting), the family rule keyed on the stub's URL suffix, and the
     * counter itself over the harness's own Redis. Left out, nothing provides it, and the
     * services that take it as a trailing `@Optional()` argument (task 9.2) are built without it,
     * so every existing suite keeps today's behaviour: no cap, no Redis round trip.
     */
    withAdmission?: boolean;
    /** `GET /v1/models` beside the inference routes (add-tier-path-prefix). */
    withModels?: boolean;
    /** The `/v1` mount limit, for a suite that needs a body over the 100 kb `/api` default.
     * Left out, `PROXY_LIMIT`. */
    proxyLimit?: number;
  } = {},
): Promise<BatchHarness> {
  process.env['NODE_ENV'] = 'test';
  process.env['MODE'] = 'selfhosted';
  process.env['BIND_ADDRESS'] = '127.0.0.1';
  process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
  process.env['API_KEY_HMAC_SECRET'] = HMAC;
  process.env['BUDGET_FAIL_OPEN'] = opts.failOpen === true ? 'true' : 'false';
  const proxyLimit = opts.proxyLimit ?? PROXY_LIMIT;
  process.env['PROXY_MAX_BODY_BYTES'] = String(proxyLimit);
  process.env['BATCH_MAX_BODY_BYTES'] = String(BATCH_LIMIT);
  process.env['BATCH_MAX_ITEMS'] = '2000';
  process.env['BATCH_BRIDGE_POLL_INTERVAL_MS'] = String(opts.bridgePollMs ?? 3_600_000);
  const bridgeLaneScheduled = opts.bridgePollMs !== undefined;
  const stub = await startStubUpstream();

  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  try {
    await pool.query('SELECT 1');
  } catch (error) {
    throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
  }

  const stalls: StallRecord[] = [];
  const bridgeFailures: BridgeFailedRecord[] = [];
  const alerts: CacheAlertRecord[] = [];
  const producers = {
    providerDown: () => undefined,
    onRequestFailed: () => Promise.resolve(),
    budgetAlert: () => undefined,
    budgetBlock: () => undefined,
    batchStalled: (a: StallRecord) => {
      stalls.push(a);
    },
    bridgeFailed: (a: BridgeFailedRecord) => {
      bridgeFailures.push(a);
    },
    bridgeCacheBelowBreakeven: (a: CacheAlertRecord) => {
      alerts.push(a);
    },
  } as unknown as NotificationProducers;

  const moduleRef = await Test.createTestingModule({
    imports: [
      SemanticModule,
      DatabaseModule,
      DatabaseMaintenanceModule,
      RedisModule,
      ObservabilityModule,
      // The ONE runtime, as production wires it: a second provider would leave a test's
      // `app.get(PROXY_RUNTIME)` mutating an object the controllers do not read.
      ProxyRuntimeModule,
      // add-agent-rate-and-concurrency-caps: beside the bridge, as production wires it. It
      // does nothing for an agent with no limit.
      ...(opts.withBridge === true ? [AgentLimitsModule] : []),
      ...(opts.withBodyCapture === true ? [RecordingModule] : []),
    ],
    controllers: [
      BatchController,
      BatchAdminController,
      ChatCompletionsController,
      ...(opts.withBridge === true ? [MessagesController, ResponsesController] : []),
      ...(opts.withAnalytics === true ? [AnalyticsController] : []),
      ...(opts.withModels === true ? [ModelsController] : []),
    ],
    providers: [
      AgentApiKeyGuard,
      BatchService,
      { provide: BATCH_CONFIG, useFactory: resolveBatchConfig },
      { provide: BATCH_RUNTIME, useFactory: loadBatchRuntime },
      { provide: BATCH_ADAPTER_FACTORY, useValue: e2eBatchFactory },
      PricingService,
      {
        provide: PRICING_RUNTIME,
        useValue: {
          mode: 'selfhosted',
          refreshUrl: 'http://127.0.0.1:9/none',
          timeoutMs: 1_000,
          maxBytes: 1_024,
        },
      },
      { provide: PRICING_FETCH, useValue: () => Promise.reject(new Error('no refresh here')) },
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
      ...(opts.withBodyCapture === true
        ? []
        : [
            {
              provide: BodyCaptureService,
              useValue: {
                maxBytes: 262_144,
                contextFor: () =>
                  Promise.resolve({ mode: 'off', override: null, retentionDays: null, epoch: 0 }),
              },
            },
            {
              provide: RequestRecorder,
              useValue: { record: () => undefined, recordAttempt: () => undefined },
            },
          ]),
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
      { provide: NotificationProducers, useValue: producers },
      { provide: BUDGETS_CONFIG, useFactory: resolveBudgetsConfig },
      SpendCounter,
      BudgetCache,
      BudgetService,
      DashboardEvents,
      { provide: PROXY_ADAPTER_FACTORY, useValue: createProviderAdapter },
      { provide: PROXY_BREAKER, useValue: new CircuitBreaker(new InMemoryBreakerStore()) },
      { provide: ROUTING_CONFIG, useFactory: loadRoutingConfig },
      {
        provide: CALIBRATION_RAILS,
        useFactory: (): CalibrationRails => railsOf(loadCalibrationConfig()),
      },
      { provide: APP_FILTER, useClass: ProxyExceptionFilter },
      { provide: APP_GUARD, useClass: TestSessionGuard },
      ...(opts.withPoller === true ? [BatchSettlement, BatchPoller, BridgeCacheMeter] : []),
      // The module graph's `BatchModule` provides the wake bus and `BridgeRuntimeModule` the
      // runtime; this harness flattens both, as it flattens every other module. The poller reads
      // both (it runs the bridged lane), so a poller without the bridge needs them too.
      ...(opts.withBridge === true || opts.withPoller === true
        ? [
            { provide: BRIDGE_WAKE_BUS, useClass: InProcessBridgeWakeBus },
            { provide: BRIDGE_RUNTIME, useFactory: loadBridgeRuntime },
            {
              provide: BRIDGE_CACHE_RUNTIME,
              useValue: resolveBridgeCacheRuntime(
                bridgeCacheConfigSchema.parse(opts.bridgeCache ?? {}),
              ),
            },
          ]
        : []),
      ...(opts.withBridge === true ? [BridgeWaiterRegistry, BridgeService, InflightRegistry] : []),
      ...(opts.withUpstream === true
        ? [{ provide: BATCH_UPSTREAM_RUNTIME, useFactory: resolveBatchUpstreamRuntime }]
        : []),
      ...(opts.withAdmission === true
        ? [
            { provide: BATCH_ADMISSION_RUNTIME, useFactory: loadAdmissionRuntime },
            { provide: BATCH_ADMISSION_FAMILY_OF, useValue: admissionFamilyBySuffix },
            BatchAdmission,
          ]
        : []),
      ...(opts.withAnalytics === true
        ? [
            AnalyticsService,
            { provide: BODY_CAPTURE_CONFIG, useFactory: loadBodyCaptureConfig },
            { provide: CALIBRATION_CONFIG, useFactory: loadCalibrationConfig },
            // The controller injects it; the bridge already brings one.
            ...(opts.withBridge === true ? [] : [InflightRegistry]),
          ]
        : []),
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
  app.enableShutdownHooks();
  configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
  // The production mount, at this suite's tiny `/v1` limit — the carve-out is
  // what lets a batch body exceed it (task 3.1).
  mountBodyParsing((app as NestExpressApplication).getHttpAdapter().getInstance(), proxyLimit);
  await app.init();

  // The price-family rule is host-derived and the stub's host maps to no family, so a model a
  // suite gives a catalog row of its own (`supplyAnthropicRow`) is looked up as a first-party
  // Anthropic one: its host and its kind, since a `local` provider's synchronous price is free
  // by rule and would hide the row's (the batch rates ignore the kind). The catalog read, the
  // resolver and the documented rule are the real ones.
  const anthropicModels = new Set<string>();
  const pricing = app.get(PricingService);
  const resolveBatch = pricing.resolveBatchPricing.bind(pricing);
  pricing.resolveBatchPricing = (model, baseUrl, kind, at, twin) => {
    const supplied = anthropicModels.has(model.externalModelId);
    return resolveBatch(
      model,
      supplied ? 'https://api.anthropic.com' : baseUrl,
      supplied ? 'api_key' : kind,
      at,
      twin,
    );
  };

  const counter = app.get(SpendCounter);
  await counter.waitReady();
  const redis = app.get<Redis>(REDIS_CLIENT);
  // Before the heartbeat, so the seconds it can take (a loaded machine) are not taken out of the
  // window the heartbeat keeps block-budget enforcement fresh for.
  if (opts.withPoller === true && !bridgeLaneScheduled) await quiesceBridgeLane(redis);
  await redis.set(HEARTBEAT, String(Date.now()));

  return {
    app,
    pool,
    redis,
    port: app.get<PersistencePort>(PERSISTENCE_PORT),
    maintenance: app.get<PersistenceMaintenance>(PERSISTENCE_MAINTENANCE),
    counter,
    metrics: app.get(ProxyMetrics),
    events: app.get(DashboardEvents),
    stub,
    ...(opts.withPoller === true
      ? { poller: app.get(BatchPoller), settlement: app.get(BatchSettlement) }
      : {}),
    ...(opts.withBodyCapture === true ? { writer: app.get(LogWriter) } : {}),
    ...(opts.withAdmission === true ? { admission: app.get(BatchAdmission) } : {}),
    ...(opts.withBridge === true
      ? {
          bridge: app.get(BridgeService),
          // The scheduler that runs the sweeps in production builds them from what it holds;
          // the suites build them the same way and call them directly with back-dated rows.
          sweeps: new BridgeSweeps({
            db: app.get<PersistencePort>(PERSISTENCE_PORT),
            maintenance: app.get<PersistenceMaintenance>(PERSISTENCE_MAINTENANCE),
            batch: app.get(BatchService),
            rt: app.get(BRIDGE_RUNTIME),
            metrics: app.get(ProxyMetrics),
            leases: new JobLeases(app.get<Redis>(REDIS_CLIENT)),
            turnEnd: turnEndEffects({
              db: app.get<PersistencePort>(PERSISTENCE_PORT),
              producers,
              metrics: app.get(ProxyMetrics),
            }),
          }),
          waiters: app.get(BridgeWaiterRegistry),
          inflight: app.get(InflightRegistry),
        }
      : {}),
    stalls,
    producers,
    bridgeFailures,
    alerts,
    anthropicModels,
    async close(userIds: string[]) {
      if (userIds.length > 0) {
        await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [userIds]);
      }
      await app.close();
      await pool.end();
      await stub.close();
    },
  };
}
