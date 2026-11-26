import { Module } from '@nestjs/common';
import { ProxyRuntimeModule } from './proxy-runtime.module';
import { StreamDrainRegistry } from './stream-drain.registry';

/**
 * The ONE `StreamDrainRegistry` in the graph (prepare-bridge-seams, design D1). A results stream
 * and a proxied SSE stream are both in-flight streams, so shutdown must drain them through one
 * state and one deadline; every module that registers a stream or reads the draining state
 * imports THIS module instead of reaching the registry through another feature's module (the
 * batch module used to import the whole inference proxy for it). Nest builds a module once per
 * application, so a single provider here means a single registry.
 *
 * `stream-drain.module.spec.ts` guards the graph: exactly one provider of the registry and of
 * `PROXY_RUNTIME` from `AppModule`, and neither feature module providing either itself.
 */
@Module({
  imports: [ProxyRuntimeModule],
  providers: [StreamDrainRegistry],
  exports: [StreamDrainRegistry],
})
export class StreamDrainModule {}
