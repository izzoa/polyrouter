import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { REDIS_CLIENT } from '@polyrouter/shared/server';
import { Redis } from 'ioredis';
import { RedisModule } from '../../src/redis/redis.module';
import { StickyRoutingStore } from '../../src/proxy/sticky/sticky-routing.store';

const HMAC = 'e'.repeat(64);
const PIN = { target: 'tier:heavy', layer: 'structural' } as const;

/** add-sticky-auto-routing: the pin store against a real Redis. */
describe('StickyRoutingStore (real Redis)', () => {
  let app: INestApplication;
  let client: Redis;
  const stores: StickyRoutingStore[] = [];
  const keys: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [RedisModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    client = app.get<Redis>(REDIS_CLIENT);
    try {
      await client.ping();
    } catch (error) {
      throw new Error(
        `Dev redis unreachable — docker compose -f docker-compose.dev.yml up -d\n(${(error as Error).message})`,
      );
    }
  }, 30_000);

  afterAll(async () => {
    for (const s of stores) s.onApplicationShutdown();
    if (keys.length > 0) await client.del(...keys);
    await app.close();
  });

  async function newStore(ttlSeconds = 60, shared = client): Promise<StickyRoutingStore> {
    const s = new StickyRoutingStore(shared, HMAC, { ttlSeconds, timeoutMs: 100 });
    stores.push(s);
    if (shared === client) await s.waitReady();
    return s;
  }
  const key = (name: string): string => {
    const k = `sticky:v1:e2e-${String(Date.now())}:-:${name}`;
    keys.push(k);
    return k;
  };

  it('shares a pin between instances, first writer winning under NX', async () => {
    const [a, b] = [await newStore(), await newStore()];
    const k = key('shared');
    await expect(a.put(k, PIN, { overwrite: false })).resolves.toBe('written');
    await expect(
      b.put(k, { target: 'tier:other', layer: 'cascade' }, { overwrite: false }),
    ).resolves.toBe('exists');
    await expect(b.get(k)).resolves.toEqual({ kind: 'hit', pin: PIN });
  });

  it('expires a pin on its TTL, which a read does not extend', async () => {
    const s = await newStore(2);
    const k = key('ttl');
    await s.put(k, PIN, { overwrite: true });
    await new Promise((r) => setTimeout(r, 1_100));
    await expect(s.get(k)).resolves.toMatchObject({ kind: 'hit' });
    expect(await client.pttl(k)).toBeLessThanOrEqual(900);
    await new Promise((r) => setTimeout(r, 1_100));
    await expect(s.get(k)).resolves.toEqual({ kind: 'miss' });
  });

  it('returns a fault, within the timeout, when Redis is stopped', async () => {
    const dead = new Redis({ port: 1, lazyConnect: true, retryStrategy: () => null });
    dead.on('error', () => {});
    const s = await newStore(60, dead);
    const started = Date.now();
    await expect(s.get(key('dead'))).resolves.toEqual({ kind: 'fault' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
