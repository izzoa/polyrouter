import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { BridgeCacheStatsController } from './bridge-cache-stats.controller';
import { BridgeCacheStatsService } from './bridge-cache-stats.service';

/**
 * The read of the bridge's cache counters (add-bridge-cache-policy D14). A module of its own,
 * which no batch module imports: the counters are written by the meter beside settlement and
 * read here, so the batch module graph keeps its one direction.
 */
@Module({
  imports: [AuthModule, RedisModule],
  controllers: [BridgeCacheStatsController],
  providers: [BridgeCacheStatsService],
})
export class BridgeCacheModule {}
