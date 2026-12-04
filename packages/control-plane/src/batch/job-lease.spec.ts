// add-batch-bridge task 8.2: the per-job lease the two poll lanes take before advancing a bridged
// job (design D12). Over a fake Redis that implements `SET ... PX ... NX` and the release script,
// so the lease's contract is proven without a server: one holder at a time, a holder never
// releases its successor's lease, the key is hash-tagged on the job id, and a Redis that cannot
// answer means no lease.
import {
  CANCEL_REFUSED_PAUSE_MS,
  JobLeases,
  JOB_LEASE_TTL_MS,
  cancelRefusedKey,
  deadlineCountedKey,
  jobLeaseKey,
} from './job-lease';

function fakeRedis(opts: { failSet?: boolean; failEval?: boolean } = {}) {
  const store = new Map<string, { value: string; expiresAt: number }>();
  let now = 1_000;
  const live = (key: string) => {
    const entry = store.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= now) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };
  const redis = {
    set: jest.fn((key: string, value: string, _px: 'PX', ttl: number, _nx: 'NX') => {
      if (opts.failSet === true) return Promise.reject(new Error('redis down'));
      if (live(key) !== undefined) return Promise.resolve(null);
      store.set(key, { value, expiresAt: now + ttl });
      return Promise.resolve('OK' as const);
    }),
    // The release script: delete only when the stored token is the caller's.
    eval: jest.fn((_script: string, _n: number, key: string, token: string) => {
      if (opts.failEval === true) return Promise.reject(new Error('redis down'));
      const entry = live(key);
      if (entry !== undefined && entry.value === token) {
        store.delete(key);
        return Promise.resolve(1);
      }
      return Promise.resolve(0);
    }),
  };
  return {
    redis: redis as unknown as ConstructorParameters<typeof JobLeases>[0],
    mocks: redis,
    store,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('JobLeases', () => {
  it('hash-tags the key on the job id, so it maps to one Redis Cluster slot', () => {
    expect(jobLeaseKey('job-1')).toBe('batch:bridge:lease:{job-1}');
  });

  it('gives the lease to one holder at a time, and to the next once it is released', async () => {
    const { redis } = fakeRedis();
    const leases = new JobLeases(redis);
    const first = await leases.acquire('job-1');
    expect(first).not.toBeNull();
    expect(await leases.acquire('job-1')).toBeNull();
    // Another job is independent.
    expect(await leases.acquire('job-2')).not.toBeNull();
    await first!.release();
    expect(await leases.acquire('job-1')).not.toBeNull();
  });

  it('takes the lease with a TTL, so a crashed holder blocks its job for at most that long', async () => {
    const { redis, mocks, advance } = fakeRedis();
    const leases = new JobLeases(redis);
    await leases.acquire('job-1');
    expect(mocks.set).toHaveBeenCalledWith(
      jobLeaseKey('job-1'),
      expect.any(String),
      'PX',
      JOB_LEASE_TTL_MS,
      'NX',
    );
    expect(await leases.acquire('job-1')).toBeNull();
    advance(JOB_LEASE_TTL_MS + 1);
    expect(await leases.acquire('job-1')).not.toBeNull();
  });

  it('a holder whose lease expired never releases its successor’s', async () => {
    const { redis, advance } = fakeRedis();
    const leases = new JobLeases(redis);
    const slow = await leases.acquire('job-1');
    advance(JOB_LEASE_TTL_MS + 1);
    const successor = await leases.acquire('job-1');
    expect(successor).not.toBeNull();
    await slow!.release();
    // The late release deleted nothing: the successor's lease still holds.
    expect(await leases.acquire('job-1')).toBeNull();
    await successor!.release();
    expect(await leases.acquire('job-1')).not.toBeNull();
  });

  it('fails closed: a Redis that cannot answer means no lease, and never throws', async () => {
    const down = fakeRedis({ failSet: true });
    expect(await new JobLeases(down.redis).acquire('job-1')).toBeNull();
  });

  it('a release that cannot reach Redis is swallowed: the lease expires on its own', async () => {
    const flaky = fakeRedis({ failEval: true });
    const lease = await new JobLeases(flaky.redis).acquire('job-1');
    expect(lease).not.toBeNull();
    await expect(lease!.release()).resolves.toBeUndefined();
  });
});

// fix-openrouter-batch-visibility-lag D8: the per-job marker of a refused poller cancel.
describe('cancelRefusedKey', () => {
  it('is hash-tagged on the job id, so it maps to one Redis Cluster slot, and holds the id only', () => {
    expect(cancelRefusedKey('job-1')).toBe('batch:bridge:cancel-refused:{job-1}');
  });

  it('is its own key: not the lease and not the deadline-counted marker', () => {
    const keys = [cancelRefusedKey('job-1'), jobLeaseKey('job-1'), deadlineCountedKey('job-1')];
    expect(new Set(keys).size).toBe(3);
  });

  it('pauses for 15 minutes', () => {
    expect(CANCEL_REFUSED_PAUSE_MS).toBe(900_000);
  });
});
