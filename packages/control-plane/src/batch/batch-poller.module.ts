import { Module } from '@nestjs/common';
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
  ],
  providers: [BatchPoller, BatchSettlement],
  exports: [BatchSettlement],
})
export class BatchPollerModule {}
