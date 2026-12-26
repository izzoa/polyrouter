import { Module } from '@nestjs/common';
import { ObservabilityModule } from '../observability/observability.module';
import { PROXY_RUNTIME, type ProxyRuntime } from '../proxy/proxy.config';
import { ProxyRuntimeModule } from '../proxy/proxy-runtime.module';
import { RedisModule } from '../redis/redis.module';
import { AgentLimiter } from './agent-limiter';
import { AGENT_LIMITS_CONFIG, resolveAgentLimitsConfig } from './agent-limits.config';

/** Per-agent rate and concurrency limits (add-agent-rate-and-concurrency-caps): the admission
 * service the inference controllers inject. */
@Module({
  imports: [RedisModule, ObservabilityModule, ProxyRuntimeModule],
  providers: [
    {
      provide: AGENT_LIMITS_CONFIG,
      inject: [PROXY_RUNTIME],
      useFactory: (rt: ProxyRuntime) => resolveAgentLimitsConfig(rt.throttleRetryAfterS),
    },
    AgentLimiter,
  ],
  exports: [AgentLimiter],
})
export class AgentLimitsModule {}
