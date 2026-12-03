import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { DataPlaneModule } from '@polyrouter/data-plane';
import { AccountModule } from './account/account.module';
import { AdminModule } from './admin/admin.module';
import { AgentsController } from './agents/agents.controller';
import { AnalyticsModule } from './analytics/analytics.module';
import { EventsModule } from './events/events.module';
import { AuthModule } from './auth/auth.module';
import { BatchModule } from './batch/batch.module';
// add-batch-bridge: imported for its side effect, which registers the BRIDGE_* and
// BATCH_BRIDGE_POLL_INTERVAL_MS knobs with the config registry so that an out-of-bound value
// fails boot by name even before the bridge module (which reads them) is wired in.
import './bridge/bridge.config';
// add-bridge-cache-policy: the same for the bridge's cache-policy knobs, which live in a schema
// of their own.
import './bridge/bridge-cache.config';
// add-batch-admission-limits (Phase B): the same for the admission gate's knobs, so an out-of-bound
// BATCH_ADMISSION_* value fails boot by name whether or not a module that reads them is wired in.
import './admission/admission.config';
import { BatchPollerModule } from './batch/batch-poller.module';
import { BridgeCacheModule } from './bridge/bridge-cache.module';
import { BodyCaptureModule } from './body-capture/body-capture.module';
import { BudgetsModule } from './budgets/budgets.module';
import { BudgetSchedulerModule } from './budgets/budget-scheduler.module';
import { OauthRefreshSchedulerModule } from './subscription-oauth/oauth-refresh-scheduler.module';
import { ModelCatalogSchedulerModule } from './providers/model-catalog-scheduler.module';
import { PlanUsageSchedulerModule } from './plan-usage/plan-usage-scheduler.module';
import { CalibrationModule } from './calibration/calibration.module';
import { SemanticLearningModule } from './semantic/semantic-learning.module';
import { LearningContributionModule } from './semantic/learning-contribution.module';
import { SessionGuard } from './auth/session.guard';
import { DatabaseModule } from './database/database.module';
import { HealthController } from './health/health.controller';
import { NotificationsModule } from './notifications/notifications.module';
import { ObservabilityModule } from './observability/observability.module';
import { PricingModule } from './pricing/pricing.module';
import { ProducersModule } from './producers/producers.module';
import { ProvidersModule } from './providers/providers.module';
import { VariantClassificationModule } from './providers/variant-classification.module';
import { ProxyModule } from './proxy/proxy.module';
import { RecordingModule } from './recording/recording.module';
import { RedisModule } from './redis/redis.module';
import { RoutingConfigModule } from './routing-config/routing-config.module';
import { SubscriptionPresetsModule } from './subscription-presets/subscription-presets.module';

@Module({
  imports: [
    DatabaseModule,
    RedisModule,
    AuthModule,
    DataPlaneModule,
    ProvidersModule,
    SubscriptionPresetsModule,
    VariantClassificationModule,
    PricingModule,
    RoutingConfigModule,
    ProxyModule,
    BatchModule,
    BatchPollerModule,
    BridgeCacheModule,
    RecordingModule,
    NotificationsModule,
    ObservabilityModule,
    ProducersModule,
    BudgetsModule,
    BudgetSchedulerModule,
    OauthRefreshSchedulerModule,
    ModelCatalogSchedulerModule,
    PlanUsageSchedulerModule,
    CalibrationModule,
    SemanticLearningModule,
    LearningContributionModule,
    BodyCaptureModule,
    AccountModule,
    AnalyticsModule,
    EventsModule,
    AdminModule,
  ],
  controllers: [HealthController, AgentsController],
  providers: [
    // Global registration, but the guard itself early-returns for non-`/api`
    // paths, so `/v1` stays on the agent-key plane.
    { provide: APP_GUARD, useClass: SessionGuard },
  ],
})
export class AppModule {}
