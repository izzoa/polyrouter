import { Module } from '@nestjs/common';
import { createProviderAdapter } from '@polyrouter/data-plane';
import { AdmissionModule } from '../admission/admission.module';
import { AuthModule } from '../auth/auth.module';
import { BudgetsModule } from '../budgets/budgets.module';
import { DatabaseModule } from '../database/database.module';
import { ObservabilityModule } from '../observability/observability.module';
import { PricingModule } from '../pricing/pricing.module';
import { SubscriptionOauthModule } from '../subscription-oauth/subscription-oauth.module';
import { StreamDrainModule } from '../proxy/stream-drain.module';
import { BatchAdminController } from './batch-admin.controller';
import { BatchController } from './batch.controller';
import { BatchService } from './batch.service';
import { BRIDGE_WAKE_BUS, InProcessBridgeWakeBus } from './bridge-wake.bus';
import {
  BATCH_ADAPTER_FACTORY,
  BATCH_CONFIG,
  BATCH_RUNTIME,
  loadBatchRuntime,
  resolveBatchConfig,
} from './batch.config';
import { BATCH_UPSTREAM_RUNTIME, resolveBatchUpstreamRuntime } from './upstream.config';

/**
 * Batch inference (add-batch-inference): the agent-key-plane batch routes and
 * the submit/read/cancel service. Reads persistence through the scoped port only
 * (a request-handling module — the poller, which needs the maintenance half,
 * lives in its own controller-free module). `BATCH_ADAPTER_FACTORY` defaults to
 * the data-plane factory and is overridable in tests, like the proxy's.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    BudgetsModule,
    PricingModule,
    SubscriptionOauthModule,
    // The shared `StreamDrainRegistry`: a results stream drains on shutdown exactly like a
    // proxied SSE stream, through the same one deadline. Imported from its own module, never
    // through `ProxyModule`, so the bridge (BR-4) can sit between the two without a cycle.
    StreamDrainModule,
    // The refusal counter the service raises when a provider rate-limits a batch-seam call
    // (add-batch-admission-limits D15). It imports nothing, so it adds no cycle.
    ObservabilityModule,
    // The provider admission gate (add-batch-admission-limits D2, D16): controller-free and
    // importing no maintenance module, so a request-handling module may hold it. The service takes
    // it as a trailing `@Optional()` argument, so a surface built without it never asks it.
    AdmissionModule,
  ],
  controllers: [BatchController, BatchAdminController],
  providers: [
    BatchService,
    { provide: BATCH_CONFIG, useFactory: resolveBatchConfig },
    { provide: BATCH_RUNTIME, useFactory: loadBatchRuntime },
    { provide: BATCH_ADAPTER_FACTORY, useValue: createProviderAdapter },
    // What polyrouter asks OpenAI to keep of a job (add-batch-admission-limits D14). A factory,
    // so the two cross-field minimums are asserted when Nest builds this module: a violation is
    // a boot failure, before any port binds.
    { provide: BATCH_UPSTREAM_RUNTIME, useFactory: resolveBatchUpstreamRuntime },
    // The in-process wake the poller (which imports this module) publishes on and the batch
    // bridge's waiters subscribe to (add-batch-bridge D12). It is PROVIDED here and exported,
    // never in the bridge's module, so the graph keeps its one direction: the poller and this
    // module never import the bridge.
    { provide: BRIDGE_WAKE_BUS, useClass: InProcessBridgeWakeBus },
  ],
  // `BATCH_CONFIG` is exported, not just provided: `BatchPollerModule` imports this
  // module and injects the config into `BatchPoller`. Providing without exporting kept it
  // private to this module, so the poller resolved it in the e2e harness — which declares
  // its own copy of all three tokens — and nowhere else. The production graph could not
  // boot at all, which is what `prod-topology.e2e-spec.ts` caught.
  // `BATCH_UPSTREAM_RUNTIME` is exported for the same reason: `BatchPollerModule` imports this
  // module and injects it into `BatchPoller`, which deletes a terminal job's input file.
  exports: [BatchService, BATCH_CONFIG, BRIDGE_WAKE_BUS, BATCH_UPSTREAM_RUNTIME],
})
export class BatchModule {}
