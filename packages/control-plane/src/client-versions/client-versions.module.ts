import { Inject, Injectable, Logger, Module, type OnModuleDestroy } from '@nestjs/common';
import { loadConfig, type AppConfig } from '@polyrouter/shared';
import { IDENTITY_PORT, REDIS_CLIENT, type IdentityPort } from '@polyrouter/shared/server';
import type { Redis } from 'ioredis';
import { DatabaseModule } from '../database/database.module';
import { RedisModule, installRedisErrorLog } from '../redis/redis.module';
import { ClientVersionResolver } from './client-version-resolver';
import './client-versions.config';
import type { ClientVersionsConfig } from './client-versions.config';
import { ClientVersionsService } from './client-versions.service';

@Injectable()
class ClientVersionsCache implements OnModuleDestroy {
  readonly connection: Redis;

  constructor(@Inject(REDIS_CLIENT) redis: Redis) {
    this.connection = redis.duplicate({
      lazyConnect: true,
      connectTimeout: 1_000,
      commandTimeout: 1_000,
      maxRetriesPerRequest: 0,
    });
    installRedisErrorLog(this.connection, new Logger(ClientVersionsService.name));
  }

  onModuleDestroy(): void {
    this.connection.disconnect();
  }
}

@Module({
  imports: [DatabaseModule, RedisModule],
  providers: [
    ClientVersionsCache,
    {
      provide: ClientVersionsService,
      inject: [IDENTITY_PORT, ClientVersionsCache],
      useFactory: (identity: IdentityPort, cache: ClientVersionsCache) =>
        new ClientVersionsService(
          loadConfig<ClientVersionsConfig & Pick<AppConfig, 'MODE'>>(),
          identity.userAdmin,
          cache.connection,
          new ClientVersionResolver(cache.connection),
        ),
    },
  ],
  exports: [ClientVersionsService],
})
export class ClientVersionsModule {}
