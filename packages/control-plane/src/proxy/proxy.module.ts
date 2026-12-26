import { Logger, Module, type Provider } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import {
  CircuitBreaker,
  InMemoryBreakerStore,
  RedisBreakerStore,
  createProviderAdapter,
  type PlanCooldownStore,
  type PlanUsageRecorder,
} from '@polyrouter/data-plane';
import { REDIS_CLIENT } from '@polyrouter/shared/server';
import type { Redis } from 'ioredis';
import { AgentLimitsModule } from '../agent-limits/agent-limits.module';
import { AuthModule } from '../auth/auth.module';
import { loadAuthConfig, resolveAuthSecrets } from '../auth/auth.config';
import { BudgetsModule } from '../budgets/budgets.module';
import { DatabaseModule } from '../database/database.module';
import { SubscriptionOauthModule } from '../subscription-oauth/subscription-oauth.module';
import { ObservabilityModule } from '../observability/observability.module';
import { ProducersModule } from '../producers/producers.module';
import { BodyCaptureModule } from '../body-capture/body-capture.module';
import { BreakerThresholdModule } from './breaker-threshold.module';
import { BreakerThresholdService } from './breaker-threshold.service';
import { BridgeModule } from '../bridge/bridge.module';
import { RecordingModule } from '../recording/recording.module';
import { SemanticModule } from '../semantic/semantic.module';
import { RedisModule } from '../redis/redis.module';
import { boundedBreakerRedis } from '../redis/bounded-breaker-redis';
import { PLAN_COOLDOWN_STORE, PlanCooldownModule } from '../plan-cooldown/plan-cooldown.module';
import { PLAN_USAGE_RECORDER, PlanUsageModule } from '../plan-usage/plan-usage.module';
import { InflightModule } from '../inflight/inflight.module';
import { ChatCompletionsController } from './chat-completions.controller';
import { MessagesController } from './messages.controller';
import { ModelsController } from './models.controller';
import { ProxyExceptionFilter } from './proxy-exception.filter';
import { ResponsesController } from './responses.controller';
import { PROXY_ADAPTER_FACTORY, PROXY_BREAKER } from './proxy.config';
import { ROUTING_CONFIG, loadRoutingConfig, type RoutingConfig } from './routing.config';
import {
  CALIBRATION_RAILS,
  loadCalibrationConfig,
  railsOf,
  type CalibrationRails,
} from '../calibration/calibration.config';
import { ProxyService } from './proxy.service';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { breakerStoreErrorHandler } from './breaker-observability';
import { ProxyRuntimeModule } from './proxy-runtime.module';
import { StreamDrainModule } from './stream-drain.module';
import { StructuralBaselineStore } from './structural/structural-baseline.store';
import { StructuralRouter } from './structural/structural-router';
import { StickyRoutingStore } from './sticky/sticky-routing.store';
import { WorkloadRouter } from './workload/workload-router';
import { CascadeRouter } from './cascade/cascade-router';

/**
 * The ONE circuit breaker, backed by Redis behind the 150 ms fail-fast race, with an in-memory
 * fallback and the shared plan-cooldown store (classify-plan-quota-errors). Exported so a test
 * can build the REAL factory against the real modules instead of a copy of it.
 */
export const PROXY_BREAKER_PROVIDER: Provider = {
  provide: PROXY_BREAKER,
  inject: [
    REDIS_CLIENT,
    ProxyMetrics,
    PLAN_COOLDOWN_STORE,
    PLAN_USAGE_RECORDER,
    BreakerThresholdService,
  ],
  useFactory: (
    redis: Redis,
    metrics: ProxyMetrics,
    planCooldowns: PlanCooldownStore,
    planUsage: PlanUsageRecorder,
    threshold: BreakerThresholdService,
  ): CircuitBreaker =>
    new CircuitBreaker(new RedisBreakerStore(boundedBreakerRedis(redis)), {
      fallback: new InMemoryBreakerStore(),
      // The operator's trip threshold (add-breaker-threshold-setting): an in-memory read.
      threshold: () => threshold.current(),
      // The shared plan-cooldown store (classify-plan-quota-errors): the SAME instance
      // the provider view and the lift read; it owns its own degradation (design D6a).
      planCooldowns,
      // The shared plan-usage recorder (add-subscription-quota-display, design D6): the SAME
      // instance every consumer of PLAN_USAGE_STORE shares; the breaker only hosts it.
      planUsage,
      // Surface a Redis breaker-store fault instead of silently degrading to the
      // per-instance fallback (A-10): meter every fault + throttled WARN.
      onError: breakerStoreErrorHandler(metrics, new Logger('ProxyBreaker')),
    }),
};

/**
 * The inference proxy (#10, Layer 0). `AuthModule` supplies the agent-key guard
 * the controllers use; `DatabaseModule` the persistence port. The exception
 * filter is registered globally (it protocol-shapes only `/v1`).
 */
@Module({
  imports: [
    DatabaseModule,
    SubscriptionOauthModule,
    AuthModule,
    RecordingModule,
    BodyCaptureModule,
    RedisModule,
    PlanCooldownModule,
    PlanUsageModule,
    InflightModule,
    ProducersModule,
    BudgetsModule,
    ObservabilityModule,
    BreakerThresholdModule,
    // Layer 2 (add-semantic-routing): supplies SemanticRouter +
    // SemanticClassifierService to ProxyService.
    SemanticModule,
    // The ONE `PROXY_RUNTIME` and the ONE drain registry live in their own modules
    // (prepare-bridge-seams): a results stream and a proxied stream drain through one
    // deadline, and the batch surface reaches the registry without importing this module.
    ProxyRuntimeModule,
    StreamDrainModule,
    // The batch bridge (add-batch-bridge): the two inference controllers inject its service
    // `@Optional()` and pass its hook to the proxy. The edge points one way: the bridge never
    // imports this module.
    BridgeModule,
    // Per-agent admission limits (add-agent-rate-and-concurrency-caps): injected `@Optional()`
    // by the three inference controllers.
    AgentLimitsModule,
  ],
  controllers: [
    ChatCompletionsController,
    MessagesController,
    ResponsesController,
    ModelsController,
  ],
  providers: [
    ProxyService,
    StructuralRouter,
    WorkloadRouter,
    CascadeRouter,
    { provide: PROXY_ADAPTER_FACTORY, useValue: createProviderAdapter },
    { provide: ROUTING_CONFIG, useFactory: loadRoutingConfig },
    // The hot path re-validates stored calibrated pairs against the ACTIVE
    // rails on every read (add-auto-threshold-calibration).
    {
      provide: CALIBRATION_RAILS,
      useFactory: (): CalibrationRails => railsOf(loadCalibrationConfig()),
    },
    {
      // Structural baseline (#13): a dedicated fail-fast Redis connection, keyed
      // by an HMAC derived from the resolved agent-key secret.
      provide: StructuralBaselineStore,
      inject: [REDIS_CLIENT],
      useFactory: (redis: Redis): StructuralBaselineStore => {
        const { auth, base } = loadAuthConfig();
        const { apiKeyHmacSecret } = resolveAuthSecrets(auth, base);
        return new StructuralBaselineStore(redis, apiKeyHmacSecret);
      },
    },
    {
      // Sticky auto routing (add-sticky-auto-routing): the same fail-fast construction, keyed
      // from the same secret under its own label.
      provide: StickyRoutingStore,
      inject: [REDIS_CLIENT, ROUTING_CONFIG],
      useFactory: (redis: Redis, routing: RoutingConfig): StickyRoutingStore => {
        const { auth, base } = loadAuthConfig();
        const { apiKeyHmacSecret } = resolveAuthSecrets(auth, base);
        return new StickyRoutingStore(redis, apiKeyHmacSecret, routing.sticky);
      },
    },
    PROXY_BREAKER_PROVIDER,
    { provide: APP_FILTER, useClass: ProxyExceptionFilter },
  ],
})
export class ProxyModule {}
