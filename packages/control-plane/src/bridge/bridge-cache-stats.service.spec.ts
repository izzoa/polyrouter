// add-bridge-cache-policy task 10.4 (design D14): the owner's counters summed across days, built
// only from the owner's own index. The route, the session guard and tenant isolation against
// real Redis are `test/bridge/bridge-cache-stats.e2e-spec.ts`.
import { userPrincipal, type Principal } from '@polyrouter/shared/server';
import type { Redis } from 'ioredis';
import { BridgeCacheStatsService } from './bridge-cache-stats.service';
import { bucketKey, indexKey } from './bridge-cache.keys';

const NOW = new Date('2026-12-01T10:00:00.000Z');

/** A Redis holding these sets and hashes, recording every key it was asked for. */
function service(
  sets: Record<string, string[]>,
  hashes: Record<string, Record<string, string>> = {},
): { stats: BridgeCacheStatsService; asked: string[] } {
  const asked: string[] = [];
  const redis = {
    smembers: (key: string) => {
      asked.push(key);
      return Promise.resolve(sets[key] ?? []);
    },
    hgetall: (key: string) => {
      asked.push(key);
      return Promise.resolve(hashes[key] ?? {});
    },
  } as unknown as Redis;
  return { stats: new BridgeCacheStatsService(redis), asked };
}

const bucket = (over: Record<string, number> = {}): Record<string, string> =>
  Object.fromEntries(
    Object.entries({
      turns: 3,
      reported: 2,
      small: 1,
      input: 100,
      read: 60,
      write5m: 10,
      write1h: 5,
      gap_le5m: 1,
      gap_le1h: 1,
      gap_gt1h: 1,
      alerted: 1,
      ...over,
    }).map(([k, v]) => [k, String(v)]),
  );

const row = (agentId: string, modelId: string, ttl: string, times: number) => ({
  agentId,
  modelId,
  ttl,
  turns: 3 * times,
  reported: 2 * times,
  small: times,
  inputTokens: 100 * times,
  cacheReadTokens: 60 * times,
  cacheWrite5mTokens: 10 * times,
  cacheWrite1hTokens: 5 * times,
  gap: { le5m: times, le1h: times, gt1h: times },
});

describe('BridgeCacheStatsService', () => {
  it('merges two days into one row per agent, entry and TTL, in a stable order', async () => {
    const { stats } = service(
      {
        [indexKey('u1', '20261201')]: ['ag|mo|1h', 'ag|mo|none'],
        [indexKey('u1', '20261130')]: ['ag|mo|1h', 'ab|mo|5m'],
        // Outside a two-day window.
        [indexKey('u1', '20261129')]: ['ag|mo|1h'],
      },
      {
        [bucketKey('u1', 'ag', 'mo', '1h', '20261201')]: bucket(),
        [bucketKey('u1', 'ag', 'mo', 'none', '20261201')]: bucket(),
        [bucketKey('u1', 'ag', 'mo', '1h', '20261130')]: bucket(),
        [bucketKey('u1', 'ab', 'mo', '5m', '20261130')]: bucket(),
        [bucketKey('u1', 'ag', 'mo', '1h', '20261129')]: bucket(),
      },
    );
    const out = await stats.read(userPrincipal('u1'), 2, NOW);
    expect(out).toEqual({
      days: 2,
      rows: [row('ab', 'mo', '5m', 1), row('ag', 'mo', '1h', 2), row('ag', 'mo', 'none', 1)],
    });
    // `alerted` is a field of the bucket and never of a response.
    expect(JSON.stringify(out)).not.toContain('alerted');
  });

  it('answers no rows for an owner with nothing indexed', async () => {
    const { stats, asked } = service({});
    expect(await stats.read(userPrincipal('u2'), 7, NOW)).toEqual({ days: 7, rows: [] });
    // Seven days of the caller's own index, and not one other key.
    expect(asked).toEqual(
      ['01', '30', '29', '28', '27', '26', '25'].map((d, i) =>
        indexKey('u2', i === 0 ? `202612${d}` : `202611${d}`),
      ),
    );
  });

  it("builds every key from the principal's own id, an organisation's included", async () => {
    const org: Principal = { kind: 'org', orgId: 'org-1' };
    const { stats, asked } = service({ [indexKey('org-1', '20261201')]: ['ag|mo|1h'] });
    await stats.read(org, 1, NOW);
    expect(asked.every((key) => key.startsWith('bridge:cache:v1:{org-1}:'))).toBe(true);
  });

  it('skips a member it did not write and a bucket that is gone', async () => {
    const { stats } = service({ [indexKey('u1', '20261201')]: ['garbage', 'ag|mo|1h'] });
    expect(await stats.read(userPrincipal('u1'), 1, NOW)).toEqual({ days: 1, rows: [] });
  });
});
