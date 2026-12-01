import { Module } from '@nestjs/common';
import { BatchModule } from '../batch/batch.module';
import { DatabaseModule } from '../database/database.module';
import { ObservabilityModule } from '../observability/observability.module';
import { ProducersModule } from '../producers/producers.module';
import { StreamDrainModule } from '../proxy/stream-drain.module';
import { BridgeCacheRuntimeModule } from './bridge-cache-runtime.module';
import { BridgeRuntimeModule } from './bridge-runtime.module';
import { BridgeService } from './bridge.service';
import { BridgeWaiterRegistry } from './bridge-waiter.registry';

/**
 * The batch bridge (add-batch-bridge): interactive clients served by the real batch API.
 *
 * The module graph keeps one direction. `BridgeModule` imports `BatchModule` (the submission
 * service, the batch config and the wake bus it exports) and `StreamDrainModule` (the one drain
 * registry, which a delivering stream and the waiters' release share), and `ProxyModule`
 * imports `BridgeModule`; neither `BatchModule` nor the poller ever imports it, so there is no
 * edge up into `ProxyModule` from below. Exactly this module provides `BridgeService`, which
 * the two inference controllers inject `@Optional()` so a proxy assembled without it (the
 * hand-wired harnesses) behaves exactly as it did.
 *
 * It declares no controller: the bridge answers requests the proxy's own controllers hand it.
 */
@Module({
  // `ObservabilityModule` supplies the bridge series' registry (design D19), `ProducersModule`
  // the `bridge_failed` producer (add-bridge-fallback D12), `BridgeCacheRuntimeModule` the
  // cache policy's knobs (add-bridge-cache-policy D16).
  imports: [
    DatabaseModule,
    BatchModule,
    StreamDrainModule,
    BridgeRuntimeModule,
    BridgeCacheRuntimeModule,
    ObservabilityModule,
    ProducersModule,
  ],
  providers: [BridgeWaiterRegistry, BridgeService],
  // The runtime module is re-exported, so a consumer of the bridge still reads `BRIDGE_RUNTIME`
  // through it; its one provider lives in `BridgeRuntimeModule`, which the batch poller imports
  // too (it must not import this module).
  exports: [BridgeService, BridgeWaiterRegistry, BridgeRuntimeModule],
})
export class BridgeModule {}
