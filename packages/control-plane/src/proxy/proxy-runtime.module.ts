import { Module } from '@nestjs/common';
import { PROXY_RUNTIME, loadProxyRuntime } from './proxy.config';

/**
 * The ONE `PROXY_RUNTIME` in the graph (prepare-bridge-seams, design D1): the validated `/v1`
 * bounds and the drain knobs, resolved from config once and shared by everything that reads
 * them — the inference proxy, the drain registry, and `auth/mount.ts`'s non-strict lookup for
 * the body limit. It is a module of its own so the drain registry can read it without importing
 * the inference proxy (which would make the batch bridge's module graph a cycle), and so no
 * second runtime object can appear for that non-strict lookup to pick arbitrarily.
 */
@Module({
  providers: [{ provide: PROXY_RUNTIME, useFactory: loadProxyRuntime }],
  exports: [PROXY_RUNTIME],
})
export class ProxyRuntimeModule {}
