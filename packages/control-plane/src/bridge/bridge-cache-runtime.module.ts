import { Module } from '@nestjs/common';
import { BRIDGE_CACHE_RUNTIME, loadBridgeCacheRuntime } from './bridge-cache.config';

/**
 * The bridge cache policy's resolved configuration, and nothing else (add-bridge-cache-policy).
 *
 * A module of its own, like `BridgeRuntimeModule`: the bridge reads it to build a submission,
 * the batch poller to meter a settled item, and the stats read to answer, and the poller's
 * module must never import `BridgeModule`. This is how all of them read ONE runtime, provided
 * exactly once in the graph.
 */
@Module({
  providers: [{ provide: BRIDGE_CACHE_RUNTIME, useFactory: loadBridgeCacheRuntime }],
  exports: [BRIDGE_CACHE_RUNTIME],
})
export class BridgeCacheRuntimeModule {}
