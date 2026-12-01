/**
 * The bridge cache counters' Redis layout and the rules for one item (add-bridge-cache-policy
 * D12). Pure. Every key sits under its owner, hash-tagged so a cluster keeps one script's keys
 * in one slot, and nothing but the owner, the agent and model row ids, a closed TTL word and a
 * UTC day is ever a key or a field: no tier key, digest, prompt text, request id or job id.
 */
import { BATCH_JOB_CACHE_TTLS, type BatchJobCacheTtl } from '@polyrouter/shared';
import { minCacheableTokens } from '@polyrouter/data-plane';

/** The TTL a bucket counts: what the job's item carried, or `none` (no marker, or no lever). */
export type CacheTtlLabel = BatchJobCacheTtl | 'none';
const TTL_LABELS: readonly string[] = [...BATCH_JOB_CACHE_TTLS, 'none'];

const NAMESPACE = 'bridge:cache:v1';
const ownerSpace = (owner: string): string => `${NAMESPACE}:{${owner}}`;

/** The UTC day of an instant, `yyyymmdd`. */
export const utcDay = (at: Date): string => at.toISOString().slice(0, 10).replaceAll('-', '');

/** One day's counters of one agent, entry and TTL: a hash. */
export const bucketKey = (
  owner: string,
  agentId: string,
  modelId: string,
  ttl: CacheTtlLabel,
  day: string,
): string => `${ownerSpace(owner)}:${agentId}:${modelId}:${ttl}:${day}`;

/** When this agent's latest bridged item on this entry ended, in epoch milliseconds. */
export const lastKey = (owner: string, agentId: string, modelId: string): string =>
  `${ownerSpace(owner)}:${agentId}:${modelId}:last`;

/** The owner's buckets of one day, so a read needs no `SCAN`: a set of index members. */
export const indexKey = (owner: string, day: string): string => `${ownerSpace(owner)}:idx:${day}`;

export const indexMember = (agentId: string, modelId: string, ttl: CacheTtlLabel): string =>
  `${agentId}|${modelId}|${ttl}`;

export interface BucketId {
  readonly agentId: string;
  readonly modelId: string;
  readonly ttl: CacheTtlLabel;
}

/** An index member back into its parts; null for anything this layout did not write. */
export function parseIndexMember(member: string): BucketId | null {
  const [agentId, modelId, ttl, ...rest] = member.split('|');
  if (!agentId || !modelId || ttl === undefined || rest.length > 0) return null;
  if (!TTL_LABELS.includes(ttl)) return null;
  return { agentId, modelId, ttl: ttl as CacheTtlLabel };
}

/** The two lifetimes an idle gap is compared with, in milliseconds. */
export const GAP_5M_MS = 300_000;
export const GAP_1H_MS = 3_600_000;

export type GapBucket = 'le5m' | 'le1h' | 'gt1h';

/** The bucket of an agent's idle gap before a turn. A first turn (no gap known) and a concurrent
 * one (a negative gap) kept the cache warm, so both are `le5m`. The meter's script applies this
 * rule over the same two bounds. */
export function gapBucket(gapMs: number | null | undefined): GapBucket {
  if (gapMs === null || gapMs === undefined || gapMs <= GAP_5M_MS) return 'le5m';
  return gapMs <= GAP_1H_MS ? 'le1h' : 'gt1h';
}

/** What one settled item adds to: nothing but the turn count (`unreported`), the excluded
 * count (`small`), or the token sums the share is read from (`counted`). */
export type CacheItemClass = 'unreported' | 'small' | 'counted';

/** `reported`: the item's usage carried a cache-read figure, so a provider that reports none
 * never counts as a miss. `small`: its REPORTED total input is below the model's minimum
 * cacheable length; an unknown model id is never small, and no tokenizer runs. */
export function classifyItem(
  item: { readonly reported: boolean; readonly totalInputTokens: number },
  externalModelId: string | null,
): CacheItemClass {
  if (!item.reported) return 'unreported';
  const minimum = externalModelId === null ? null : minCacheableTokens(externalModelId);
  return minimum !== null && item.totalInputTokens < minimum ? 'small' : 'counted';
}

/** One bucket's counters as read back. */
export interface BucketTotals {
  readonly turns: number;
  readonly reported: number;
  readonly small: number;
  /** Fresh, cache-read and cache-write tokens of the reported, not-small items. */
  readonly input: number;
  readonly read: number;
  readonly write5m: number;
  readonly write1h: number;
  readonly gapLe5m: number;
  readonly gapLe1h: number;
  readonly gapGt1h: number;
  /** The bucket's one break-even alert has been claimed. */
  readonly alerted: boolean;
}

/** A bucket's hash as `HGETALL` answers it; a field never written reads as zero. */
export function bucketTotals(fields: Readonly<Record<string, string>>): BucketTotals {
  const count = (name: string): number => {
    const value = Number(fields[name] ?? 0);
    return Number.isFinite(value) ? value : 0;
  };
  return {
    turns: count('turns'),
    reported: count('reported'),
    small: count('small'),
    input: count('input'),
    read: count('read'),
    write5m: count('write5m'),
    write1h: count('write1h'),
    gapLe5m: count('gap_le5m'),
    gapLe1h: count('gap_le1h'),
    gapGt1h: count('gap_gt1h'),
    alerted: fields['alerted'] !== undefined,
  };
}
