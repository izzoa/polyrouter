import { Module } from '@nestjs/common';
import { loadConfig, type AppConfig } from '@polyrouter/shared';
import { IDENTITY_PORT, type IdentityPort } from '@polyrouter/shared/server';
import { DatabaseModule } from '../database/database.module';
import { BreakerThresholdService } from './breaker-threshold.service';
import type { ProxyRawConfig } from './proxy.config';
import './proxy.config';

/** The one threshold holder, shared by the breaker (proxy) and the admin API. */
@Module({
  imports: [DatabaseModule],
  providers: [
    {
      provide: BreakerThresholdService,
      inject: [IDENTITY_PORT],
      useFactory: (identity: IdentityPort): BreakerThresholdService => {
        const config = loadConfig<ProxyRawConfig & Pick<AppConfig, 'MODE'>>();
        return new BreakerThresholdService(
          config.PROXY_BREAKER_THRESHOLD,
          config.MODE,
          identity.userAdmin,
        );
      },
    },
  ],
  exports: [BreakerThresholdService],
})
export class BreakerThresholdModule {}
