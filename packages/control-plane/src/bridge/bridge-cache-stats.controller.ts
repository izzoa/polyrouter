import { Controller, Get, Query } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import type { Principal } from '@polyrouter/shared/server';
import { CurrentPrincipal } from '../auth/principal.decorator';
import { BridgeCacheStatsService, type CacheStats } from './bridge-cache-stats.service';

/** The counters live seven days, so no wider window holds anything. */
const MAX_DAYS = 7;

const toInt = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' && value.trim() !== '' ? Number(value) : value;

export class CacheStatsQueryDto {
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(MAX_DAYS)
  days?: number;
}

/**
 * The owner's bridge cache statistics (add-bridge-cache-policy D14): the session plane only,
 * guarded by the global guard, and answered for the principal that guard resolved. Ids and
 * counts, never a prompt, a body, a digest, a job id or a tier key.
 */
@Controller('api/bridge')
export class BridgeCacheStatsController {
  constructor(private readonly stats: BridgeCacheStatsService) {}

  @Get('cache-stats')
  read(
    @CurrentPrincipal() principal: Principal,
    @Query() q: CacheStatsQueryDto,
  ): Promise<CacheStats> {
    return this.stats.read(principal, q.days ?? MAX_DAYS);
  }
}
