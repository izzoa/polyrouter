import { Module } from '@nestjs/common';
import { BridgeCacheRuntimeModule } from '../bridge/bridge-cache-runtime.module';
import { BridgeCacheMeter } from '../bridge/bridge-cache.meter';
import { BudgetsModule } from '../budgets/budgets.module';
import { DatabaseModule } from '../database/database.module';
import { DatabaseMaintenanceModule } from '../database/maintenance.module';
import { EventsBusModule } from '../events/events-bus.module';
import { ObservabilityModule } from '../observability/observability.module';
import { BridgeRuntimeModule } from '../bridge/bridge-runtime.module';
import { ProducersModule } from '../producers/producers.module';
import { RedisModule } from '../redis/redis.module';
import { BatchModule } from './batch.module';
import { BatchPoller } from './batch.poller';
import { BatchSettlement } from './batch-settlement';

/**
 * The batch poller's own module (add-batch-inference D19): controller-free, so it
 * may import the persistence module's maintenance half — a request-handling
 * module never does. It consumes `BatchService` (the adapter seam) and the
 * budget service through their modules' exports.
 *
 * It also runs the bridged poll lane (add-batch-bridge, design D12), so it reads the bridge's
 * intervals and windows through `BridgeRuntimeModule` and publishes on the wake bus `BatchModule`
 * exports. It never imports `BridgeModule`, which imports `BatchModule`.
 *
 * Settlement meters a bridged item's cache usage (add-bridge-cache-policy D12), so the meter is
 * provided here, beside it, and reads the policy's knobs through `BridgeCacheRuntimeModule`.
 */
@Module({
  imports: [
    BatchModule,
    DatabaseModule,
    DatabaseMaintenanceModule,
    BudgetsModule,
    ProducersModule,
    ObservabilityModule,
    EventsBusModule,
    RedisModule,
    BridgeRuntimeModule,
    BridgeCacheRuntimeModule,
  ],
  providers: [BatchPoller, BatchSettlement, BridgeCacheMeter],
  exports: [BatchSettlement],
})
export class BatchPollerModule {}
