import { Module } from '@nestjs/common';
import { BRIDGE_RUNTIME, loadBridgeRuntime } from './bridge.config';

/**
 * The batch bridge's resolved configuration, and nothing else (add-batch-bridge, design D12).
 *
 * `BridgeModule` imports it, and so does the batch poller's module: the poller reads the bridge's
 * intervals, windows and the digest's retention, but it must never import `BridgeModule` itself,
 * which imports the batch module the poller already imports (the graph keeps one direction,
 * `batch.module.spec.ts`). A module of its own is how both read ONE `BridgeRuntime`, provided
 * exactly once in the graph.
 */
@Module({
  providers: [{ provide: BRIDGE_RUNTIME, useFactory: loadBridgeRuntime }],
  exports: [BRIDGE_RUNTIME],
})
export class BridgeRuntimeModule {}
