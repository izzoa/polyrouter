// add-bridge-cache-policy task 10.1 (design D12): the counters' key layout and the rules that
// decide what one item adds to. The meter's script is exercised against Redis in
// `test/bridge/bridge-cache-meter.e2e-spec.ts`.
import {
  GAP_1H_MS,
  GAP_5M_MS,
  bucketKey,
  bucketTotals,
  classifyItem,
  gapBucket,
  indexKey,
  indexMember,
  lastKey,
  parseIndexMember,
  utcDay,
} from './bridge-cache.keys';

const OWNER = '0b7e2c1a-owner';

describe('the key layout', () => {
  it('namespaces the bucket, the last-ended key and the day index by the hash-tagged owner', () => {
    expect(bucketKey(OWNER, 'ag', 'mo', '1h', '20261201')).toBe(
      'bridge:cache:v1:{0b7e2c1a-owner}:ag:mo:1h:20261201',
    );
    expect(lastKey(OWNER, 'ag', 'mo')).toBe('bridge:cache:v1:{0b7e2c1a-owner}:ag:mo:last');
    expect(indexKey(OWNER, '20261201')).toBe('bridge:cache:v1:{0b7e2c1a-owner}:idx:20261201');
  });

  it('names a TTL `5m`, `1h` or, for a job that carried none, `none`', () => {
    for (const ttl of ['5m', '1h', 'none'] as const) {
      expect(bucketKey(OWNER, 'ag', 'mo', ttl, 'd')).toBe(
        `bridge:cache:v1:{${OWNER}}:ag:mo:${ttl}:d`,
      );
      expect(parseIndexMember(indexMember('ag', 'mo', ttl))).toEqual({
        agentId: 'ag',
        modelId: 'mo',
        ttl,
      });
    }
    expect(indexMember('ag', 'mo', 'none')).toBe('ag|mo|none');
  });

  it.each(['', 'ag', 'ag|mo', 'ag|mo|2h', 'ag|mo|1h|extra', '|mo|1h', 'ag||1h'])(
    'reads nothing from the index member %p it did not write',
    (member) => {
      expect(parseIndexMember(member)).toBeNull();
    },
  );

  it('buckets by the UTC day, on both sides of midnight and of a year', () => {
    expect(utcDay(new Date('2026-12-01T00:00:00.000Z'))).toBe('20261201');
    expect(utcDay(new Date('2026-12-01T23:59:59.999Z'))).toBe('20261201');
    expect(utcDay(new Date('2026-12-02T00:00:00.000Z'))).toBe('20261202');
    // An offset is converted, never read as a local date.
    expect(utcDay(new Date('2026-12-31T23:30:00-02:00'))).toBe('20270101');
  });
});

describe('gapBucket', () => {
  it.each<[number | null | undefined, string]>([
    [0, 'le5m'],
    [GAP_5M_MS, 'le5m'],
    [GAP_5M_MS + 1, 'le1h'],
    [GAP_1H_MS, 'le1h'],
    [GAP_1H_MS + 1, 'gt1h'],
    [-1, 'le5m'],
    [-86_400_000, 'le5m'],
    [null, 'le5m'],
    [undefined, 'le5m'],
  ])('puts a gap of %p ms in %s', (gap, bucket) => {
    expect(gapBucket(gap)).toBe(bucket);
  });

  it('compares with the two cache lifetimes', () => {
    expect([GAP_5M_MS, GAP_1H_MS]).toEqual([5 * 60_000, 60 * 60_000]);
  });
});

describe('classifyItem', () => {
  it('counts a reported item at or above its model minimum', () => {
    expect(classifyItem({ reported: true, totalInputTokens: 512 }, 'claude-sonnet-5-5')).toBe(
      'counted',
    );
    expect(classifyItem({ reported: true, totalInputTokens: 11_500 }, 'claude-sonnet-5-5')).toBe(
      'counted',
    );
  });

  it('never classifies an item that reported no cache figure, however short', () => {
    expect(classifyItem({ reported: false, totalInputTokens: 1 }, 'claude-sonnet-5-5')).toBe(
      'unreported',
    );
    expect(classifyItem({ reported: false, totalInputTokens: 1_000_000 }, null)).toBe('unreported');
  });

  it('calls a reported item below its model minimum small', () => {
    expect(classifyItem({ reported: true, totalInputTokens: 511 }, 'claude-sonnet-5-5')).toBe(
      'small',
    );
    // A longer minimum, matched at a hyphen boundary on a dated id.
    expect(
      classifyItem({ reported: true, totalInputTokens: 4_095 }, 'claude-haiku-4-5-20251001'),
    ).toBe('small');
    expect(
      classifyItem({ reported: true, totalInputTokens: 4_096 }, 'claude-haiku-4-5-20251001'),
    ).toBe('counted');
  });

  it('never calls an unknown or unreadable model small', () => {
    expect(classifyItem({ reported: true, totalInputTokens: 1 }, 'gpt-5.5')).toBe('counted');
    expect(classifyItem({ reported: true, totalInputTokens: 1 }, null)).toBe('counted');
  });
});

describe('bucketTotals', () => {
  it('reads every field, a missing one as zero, and `alerted` by its presence', () => {
    expect(bucketTotals({})).toEqual({
      turns: 0,
      reported: 0,
      small: 0,
      input: 0,
      read: 0,
      write5m: 0,
      write1h: 0,
      gapLe5m: 0,
      gapLe1h: 0,
      gapGt1h: 0,
      alerted: false,
    });
    expect(
      bucketTotals({
        turns: '3',
        reported: '2',
        small: '1',
        input: '11500',
        read: '8000',
        write5m: '1000',
        write1h: '2000',
        gap_le5m: '1',
        gap_le1h: '1',
        gap_gt1h: '1',
        alerted: '1',
      }),
    ).toEqual({
      turns: 3,
      reported: 2,
      small: 1,
      input: 11_500,
      read: 8_000,
      write5m: 1_000,
      write1h: 2_000,
      gapLe5m: 1,
      gapLe1h: 1,
      gapGt1h: 1,
      alerted: true,
    });
  });
});
