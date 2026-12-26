import type { Redis } from 'ioredis';
import { STICKY_SKIP_WINDOW_MS, StickyRoutingStore } from './sticky-routing.store';

interface Fake {
  status: string;
  on: () => void;
  get: jest.Mock;
  set: jest.Mock;
  disconnect: jest.Mock;
}

function harness(): { store: StickyRoutingStore; redis: Fake } {
  const redis: Fake = {
    status: 'ready',
    on: () => undefined,
    get: jest.fn(() => Promise.resolve(null)),
    set: jest.fn(() => Promise.resolve('OK')),
    disconnect: jest.fn(),
  };
  const shared = { duplicate: () => redis } as unknown as Redis;
  return {
    redis,
    store: new StickyRoutingStore(shared, 'secret', { ttlSeconds: 90, timeoutMs: 20 }),
  };
}

const pin = { target: 'tier:heavy', layer: 'structural' } as const;

describe('StickyRoutingStore', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reads a hit and a miss', async () => {
    const { store, redis } = harness();
    await expect(store.get('k')).resolves.toEqual({ kind: 'miss' });
    redis.get.mockResolvedValueOnce(JSON.stringify({ v: 1, t: 'tier:heavy', l: 'structural' }));
    await expect(store.get('k')).resolves.toEqual({ kind: 'hit', pin });
  });

  it.each([
    'nope',
    'null',
    '{"v":2,"t":"tier:a","l":"structural"}',
    '{"v":1,"t":"tier:a","l":"x"}',
  ])('reads %j as invalid', async (raw) => {
    const { store, redis } = harness();
    redis.get.mockResolvedValueOnce(raw);
    await expect(store.get('k')).resolves.toEqual({ kind: 'invalid' });
  });

  it('writes with a TTL, NX unless overwriting', async () => {
    const { store, redis } = harness();
    const value = JSON.stringify({ v: 1, t: pin.target, l: pin.layer });
    await expect(store.put('k', pin, { overwrite: true })).resolves.toBe('written');
    expect(redis.set).toHaveBeenLastCalledWith('k', value, 'EX', 90);
    redis.set.mockResolvedValueOnce(null);
    await expect(store.put('k', pin, { overwrite: false })).resolves.toBe('exists');
    expect(redis.set).toHaveBeenLastCalledWith('k', value, 'EX', 90, 'NX');
  });

  it.each([
    ['an error', (): Promise<never> => Promise.reject(new Error('down'))],
    ['a timeout', (): Promise<never> => new Promise<never>(() => undefined)],
  ])('reports %s as a fault, then skips Redis for the window and recovers', async (_n, fail) => {
    const { store, redis } = harness();
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    redis.get.mockImplementationOnce(fail);
    await expect(store.get('k')).resolves.toEqual({ kind: 'fault' });
    now += STICKY_SKIP_WINDOW_MS - 1;
    await expect(store.get('k')).resolves.toEqual({ kind: 'fault' });
    await expect(store.put('k', pin, { overwrite: true })).resolves.toBe('fault');
    expect(redis.get).toHaveBeenCalledTimes(1);
    expect(redis.set).not.toHaveBeenCalled();
    now += 2;
    await expect(store.get('k')).resolves.toEqual({ kind: 'miss' });
  });

  it('disconnects on shutdown', () => {
    const { store, redis } = harness();
    store.onApplicationShutdown();
    expect(redis.disconnect).toHaveBeenCalled();
  });
});
