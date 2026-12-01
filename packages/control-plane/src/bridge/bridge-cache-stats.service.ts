import { Inject, Injectable } from '@nestjs/common';
import { REDIS_CLIENT, type Principal } from '@polyrouter/shared/server';
import { Redis } from 'ioredis';
import {
  bucketKey,
  bucketTotals,
  indexKey,
  parseIndexMember,
  utcDay,
  type BucketId,
  type BucketTotals,
  type CacheTtlLabel,
} from './bridge-cache.keys';

const DAY_MS = 86_400_000;

/** One agent, entry and TTL across the requested days: ids and counts, nothing else. */
export interface CacheStatsRow {
  agentId: string;
  modelId: string;
  ttl: CacheTtlLabel;
  turns: number;
  reported: number;
  small: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  gap: { le5m: number; le1h: number; gt1h: number };
}

export interface CacheStats {
  days: number;
  rows: CacheStatsRow[];
}

/** One day's bucket as read back. */
export interface DayBucket {
  readonly id: BucketId;
  readonly totals: BucketTotals;
}

/** The day buckets summed per (agent, entry, TTL), in that order. A row names each counter it
 * carries, so nothing else a bucket holds (`alerted`) can reach a response. */
export function sumBuckets(buckets: readonly DayBucket[]): CacheStatsRow[] {
  const rows = new Map<string, CacheStatsRow>();
  for (const { id, totals } of buckets) {
    const name = `${id.agentId}|${id.modelId}|${id.ttl}`;
    let row = rows.get(name);
    if (row === undefined) {
      row = {
        agentId: id.agentId,
        modelId: id.modelId,
        ttl: id.ttl,
        turns: 0,
        reported: 0,
        small: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        gap: { le5m: 0, le1h: 0, gt1h: 0 },
      };
      rows.set(name, row);
    }
    row.turns += totals.turns;
    row.reported += totals.reported;
    row.small += totals.small;
    row.inputTokens += totals.input;
    row.cacheReadTokens += totals.read;
    row.cacheWrite5mTokens += totals.write5m;
    row.cacheWrite1hTokens += totals.write1h;
    row.gap.le5m += totals.gapLe5m;
    row.gap.le1h += totals.gapLe1h;
    row.gap.gt1h += totals.gapGt1h;
  }
  return [...rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row);
}

/**
 * The owner's cache counters (add-bridge-cache-policy D14). Every key is built from the
 * PRINCIPAL'S own id and from what that owner's own day indexes name, never from anything a
 * request supplies, so no id can be guessed into another tenant's counters (invariant 5).
 */
@Injectable()
export class BridgeCacheStatsService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** The last `days` UTC days, today included. */
  async read(principal: Principal, days: number, now: Date = new Date()): Promise<CacheStats> {
    const owner = principal.kind === 'user' ? principal.userId : principal.orgId;
    const perDay = await Promise.all(
      Array.from({ length: days }, (_, back) =>
        this.day(owner, utcDay(new Date(now.getTime() - back * DAY_MS))),
      ),
    );
    return { days, rows: sumBuckets(perDay.flat()) };
  }

  /** One day's buckets, listed through the owner's index set (no `SCAN`). */
  private async day(owner: string, day: string): Promise<DayBucket[]> {
    const members = await this.redis.smembers(indexKey(owner, day));
    const buckets = await Promise.all(
      members.map(async (member): Promise<DayBucket | null> => {
        const id = parseIndexMember(member);
        if (id === null) return null;
        const fields = await this.redis.hgetall(
          bucketKey(owner, id.agentId, id.modelId, id.ttl, day),
        );
        const totals = bucketTotals(fields);
        return totals.turns > 0 ? { id, totals } : null;
      }),
    );
    return buckets.filter((b): b is DayBucket => b !== null);
  }
}
