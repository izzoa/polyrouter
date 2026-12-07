import { Inject, Injectable, Logger } from '@nestjs/common';
import { breakEvenShare } from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  REDIS_CLIENT,
  userPrincipal,
  type ModelRow,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import { Redis } from 'ioredis';
import { loadPriceContext, toEffectivePrice } from '../pricing/model-price-context';
import { NotificationProducers } from '../producers/notification-producers';
import { alertDecision, alertShares, eligibleTurns } from './bridge-cache.alert';
import {
  BRIDGE_CACHE_RUNTIME,
  BRIDGE_CACHE_STATS_TTL_S,
  type BridgeCacheRuntime,
} from './bridge-cache.config';
import {
  GAP_1H_MS,
  GAP_5M_MS,
  bucketKey,
  bucketTotals,
  classifyItem,
  indexKey,
  indexMember,
  lastKey,
  utcDay,
  type BucketTotals,
  type CacheTtlLabel,
} from './bridge-cache.keys';

/**
 * One settled item, counted in one step (add-bridge-cache-policy D12, invariant 10): no
 * read-modify-write runs in application code, so instances settling together sum exactly.
 *
 * KEYS: the day's hash, the agent-and-entry's `last`, the owner's day index.
 * ARGV: 1 reported, 2 small (`1` or `0`), 3-6 input, read, write5m, write1h, 7 submitted and
 * 8 settled in epoch milliseconds, 9 the expiry in seconds, 10 the index member, 11 and 12 the
 * 5-minute and 1-hour gap bounds in milliseconds.
 * Returns the day's hash (`HGETALL`).
 */
export const BRIDGE_CACHE_METER_LUA = `
local hash, last, idx = KEYS[1], KEYS[2], KEYS[3]
redis.call('HINCRBY', hash, 'turns', 1)
if ARGV[1] == '1' then
  redis.call('HINCRBY', hash, 'reported', 1)
  if ARGV[2] == '1' then
    redis.call('HINCRBY', hash, 'small', 1)
  else
    redis.call('HINCRBY', hash, 'input', ARGV[3])
    redis.call('HINCRBY', hash, 'read', ARGV[4])
    redis.call('HINCRBY', hash, 'write5m', ARGV[5])
    redis.call('HINCRBY', hash, 'write1h', ARGV[6])
  end
end
local previous = tonumber(redis.call('GET', last))
local bucket = 'gap_le5m'
if previous then
  local gap = tonumber(ARGV[7]) - previous
  if gap > tonumber(ARGV[12]) then
    bucket = 'gap_gt1h'
  elseif gap > tonumber(ARGV[11]) then
    bucket = 'gap_le1h'
  end
end
redis.call('HINCRBY', hash, bucket, 1)
local ended = tonumber(ARGV[8])
if previous and previous > ended then ended = previous end
redis.call('SET', last, string.format('%.0f', ended), 'EX', ARGV[9])
if redis.call('TTL', hash) < 0 then redis.call('EXPIRE', hash, ARGV[9]) end
redis.call('SADD', idx, ARGV[10])
if redis.call('TTL', idx) < 0 then redis.call('EXPIRE', idx, ARGV[9]) end
return redis.call('HGETALL', hash)
`;

/** One landed bridged item that succeeded with reported usage. */
export interface BridgeCacheItem {
  /** The owning principal's id: it namespaces every key. */
  readonly owner: string;
  readonly agentId: string;
  /** The model row the item was served by. */
  readonly modelId: string;
  /** What the job's item carried (`batch_job.cache_ttl`), or `none`. */
  readonly ttl: CacheTtlLabel;
  /** When the item ended: its UTC day is the bucket's. */
  readonly settledAt: Date;
  /** When its job was submitted: the end of the agent's idle gap. */
  readonly submittedAt: Date;
  /** The row's token counts: uncached input, cache reads, and cache writes by lifetime. */
  readonly fresh: number;
  readonly read: number;
  readonly write5m: number;
  readonly write1h: number;
  /** The usage carried a cache-read figure. */
  readonly reported: boolean;
  /** The reported total input is below the model's minimum cacheable length. Left out, the
   * meter classifies the item from its model row, as settlement relies on. */
  readonly small?: boolean;
  /** For the break-even alert: the job's tier, and the batch input and cache-read rates of its
   * own submission snapshot (null = unknown). */
  readonly tierKey: string | null;
  readonly batchInputPricePer1m: number | null;
  readonly batchCacheReadPricePer1m: number | null;
}

const whole = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0);

/** An error's class and nothing of its text: a Redis or driver message can carry an endpoint. */
const errorClass = (err: unknown): string => (err instanceof Error ? err.name : 'error');

/** `HGETALL` as a script answers it: a flat field, value list. */
function fieldsOf(reply: unknown): Record<string, string> {
  const flat = reply as readonly string[];
  const fields: Record<string, string> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) fields[flat[i]!] = flat[i + 1]!;
  return fields;
}

/**
 * Meters bridged cache usage per agent, entry and TTL for seven days, and raises the break-even
 * alert from the day's totals. Both are advisory (the ledger row is the record), so a fault skips
 * them and never reaches the caller.
 *
 * Provided where `BatchSettlement` lives (`BatchPollerModule`), which never imports the bridge.
 */
@Injectable()
export class BridgeCacheMeter {
  private readonly logger = new Logger('BridgeCacheMeter');

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
    private readonly producers: NotificationProducers,
    @Inject(BRIDGE_CACHE_RUNTIME) private readonly rt: BridgeCacheRuntime,
  ) {}

  /** Counts one item and answers its bucket's totals, or null when it could not be counted.
   * Never rejects. */
  async record(item: BridgeCacheItem): Promise<BucketTotals | null> {
    const day = utcDay(item.settledAt);
    const bucket = bucketKey(item.owner, item.agentId, item.modelId, item.ttl, day);
    // The owner-scoped model row, read at most once per item (invariant 5).
    let modelRead: Promise<ModelRow | null> | undefined;
    const model = (): Promise<ModelRow | null> =>
      (modelRead ??= this.db.models.findById(userPrincipal(item.owner), item.modelId));
    let totals: BucketTotals;
    try {
      totals = await this.count(item, bucket, day, item.small ?? (await this.isSmall(item, model)));
    } catch (err) {
      this.logger.warn(`bridge cache count skipped (${errorClass(err)})`);
      return null;
    }
    try {
      await this.judge(item, totals, bucket, day, model);
    } catch (err) {
      this.logger.warn(`bridge cache alert skipped (${errorClass(err)})`);
    }
    return totals;
  }

  private async count(
    item: BridgeCacheItem,
    bucket: string,
    day: string,
    small: boolean,
  ): Promise<BucketTotals> {
    const read = whole(item.read);
    const write5m = whole(item.write5m);
    const write1h = whole(item.write1h);
    const reply = await this.redis.eval(
      BRIDGE_CACHE_METER_LUA,
      3,
      bucket,
      lastKey(item.owner, item.agentId, item.modelId),
      indexKey(item.owner, day),
      item.reported ? '1' : '0',
      small ? '1' : '0',
      String(whole(item.fresh) + read + write5m + write1h),
      String(read),
      String(write5m),
      String(write1h),
      String(item.submittedAt.getTime()),
      String(item.settledAt.getTime()),
      String(BRIDGE_CACHE_STATS_TTL_S),
      indexMember(item.agentId, item.modelId, item.ttl),
      String(GAP_5M_MS),
      String(GAP_1H_MS),
    );
    return bucketTotals(fieldsOf(reply));
  }

  /**
   * Raises the bucket's break-even alert, at most once (D13). Only a bucket with its minimum
   * turns and no alert yet pays for the pricing read, so an ordinary settlement reads no price.
   * The producer is fire-and-forget (invariant 11).
   */
  private async judge(
    item: BridgeCacheItem,
    totals: BucketTotals,
    bucket: string,
    day: string,
    model: () => Promise<ModelRow | null>,
  ): Promise<void> {
    const minTurns = this.rt.alertMinTurns;
    if (!this.rt.alertEnabled || totals.alerted || eligibleTurns(totals) < minTurns) return;
    const row = await model();
    if (row === null) return;
    // The batch rates are the job's own snapshot; the live rate is the one in force now.
    const breakEven = breakEvenShare({
      ...(await this.liveSync(userPrincipal(item.owner), row)),
      batchInput: item.batchInputPricePer1m,
      batchCacheRead: item.batchCacheReadPricePer1m,
    });
    if (!alertDecision({ totals, breakEven, minTurns })) return;
    // Only the caller that sets the field emits, so instances settling together send one.
    if ((await this.redis.hsetnx(bucket, 'alerted', '1')) !== 1) return;
    this.producers.bridgeCacheBelowBreakeven({
      ownerUserId: item.owner,
      agentId: item.agentId,
      tier: item.tierKey ?? '',
      modelId: item.modelId,
      model: row.externalModelId,
      ttl: item.ttl,
      day,
      breakEvenPercent: breakEven.kind === 'share' ? breakEven.percent : 'never',
      ...alertShares(totals),
    });
  }

  /** The model's synchronous cache-read rate in force now, resolved as the dashboard shows it,
   * and whether that price is a plan zero (stop-pricing-subscriptions D14): an `included` live
   * call has no per-token rate, so the break-even does not apply to it. The provider's billing
   * mode is passed like every other caller passes it — without it a flat-rate `custom` provider
   * resolved from the catalog here while the dialog read `included`. */
  private async liveSync(
    principal: Principal,
    row: ModelRow,
  ): Promise<{ syncCacheRead: number | null; syncIncluded: boolean }> {
    const prices = await loadPriceContext(this.db, principal, [row]);
    const effective = toEffectivePrice(
      row,
      prices.kindOf(row),
      prices.catalogRowOf(row),
      prices.nativeRowOf(row),
      null,
      prices.billingModeOf(row),
    );
    return {
      syncCacheRead: effective?.cacheReadPricePer1m ?? null,
      // The resolver's explicit source, never a zero figure alone: a free-billed or local
      // provider's zero is a real rate and still breaks even at zero.
      syncIncluded: effective?.source === 'included',
    };
  }

  /** Whether the item's reported total input is below its model's minimum cacheable length. An
   * item that reported no cache figure is never small, so no row is read for one. */
  private async isSmall(
    item: BridgeCacheItem,
    model: () => Promise<ModelRow | null>,
  ): Promise<boolean> {
    if (!item.reported) return false;
    const total = item.fresh + item.read + item.write5m + item.write1h;
    const externalModelId = (await model())?.externalModelId ?? null;
    return classifyItem({ reported: true, totalInputTokens: total }, externalModelId) === 'small';
  }
}
