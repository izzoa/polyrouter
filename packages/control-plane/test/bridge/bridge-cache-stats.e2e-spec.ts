// add-bridge-cache-policy task 10.4 (design D14, invariant 5): `GET /api/bridge/cache-stats`
// behind the REAL session guard, over the dev Redis, with the counters written by the real
// meter. Session lookup is the one stand-in (Better Auth is ESM-only): a header names the
// signed-in user, and everything the guard does with the answer is its own.
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from '@polyrouter/shared';
import { PERSISTENCE_PORT, REDIS_CLIENT, type PersistencePort } from '@polyrouter/shared/server';
import type { Redis } from 'ioredis';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { configureApp } from '../../src/app.setup';
import { AuthModule } from '../../src/auth/auth.module';
import { AUTH_INSTANCE } from '../../src/auth/auth.tokens';
import { SessionGuard } from '../../src/auth/session.guard';
import {
  bridgeCacheConfigSchema,
  resolveBridgeCacheRuntime,
} from '../../src/bridge/bridge-cache.config';
import { BridgeCacheMeter, type BridgeCacheItem } from '../../src/bridge/bridge-cache.meter';
import { BridgeCacheModule } from '../../src/bridge/bridge-cache.module';
import { DatabaseModule } from '../../src/database/database.module';
import type { NotificationProducers } from '../../src/producers/notification-producers';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/redis/redis.config';
import '../../src/auth/auth.config';

const HMAC = 'e'.repeat(64);
const DAY_MS = 86_400_000;
const ROUTE = '/api/bridge/cache-stats';
/** Every field a row may carry. */
const ROW_FIELDS = [
  'agentId',
  'modelId',
  'ttl',
  'turns',
  'reported',
  'small',
  'inputTokens',
  'cacheReadTokens',
  'cacheWrite5mTokens',
  'cacheWrite1hTokens',
  'gap',
];

describe('the bridge cache statistics (add-bridge-cache-policy task 10.4)', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let redis: Redis;
  let a: string;
  let b: string;
  /** A real agent key of A's, presented to the session plane. */
  let agentKey: string;
  const ids = {
    agentA: `agent-a-${randomUUID()}`,
    modelA: `model-a-${randomUUID()}`,
    oldModelA: `model-old-${randomUUID()}`,
    agentB: `agent-b-${randomUUID()}`,
    modelB: `model-b-${randomUUID()}`,
  };

  const mkUser = async (): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified)
         VALUES (gen_random_uuid(), 'u', $1, true) RETURNING id`,
        [`cs-${randomUUID()}@stats.test`],
      )
    ).rows[0]!.id;

  const keysOf = async (owner: string): Promise<string[]> => {
    const found: string[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(
        cursor,
        'MATCH',
        `bridge:cache:v1:{${owner}}:*`,
        'COUNT',
        1_000,
      );
      found.push(...keys);
      cursor = next;
    } while (cursor !== '0');
    return found;
  };

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['API_KEY_HMAC_SECRET'] = HMAC;
    pool = new Pool({
      connectionString: loadConfig<{ DATABASE_URL: string }>().DATABASE_URL,
      max: 2,
    });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, AuthModule, BridgeCacheModule],
      providers: [{ provide: APP_GUARD, useClass: SessionGuard }],
    })
      .overrideProvider(AUTH_INSTANCE)
      .useValue({
        getSession: (headers: Record<string, unknown>) => {
          const user = headers['x-test-session'];
          return Promise.resolve(
            typeof user === 'string' ? { user: { id: user, role: null } } : null,
          );
        },
      })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.enableShutdownHooks();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init();
    server = app.getHttpServer();
    redis = app.get<Redis>(REDIS_CLIENT);

    a = await mkUser();
    b = await mkUser();
    const minted = mintAgentKey(HMAC);
    agentKey = minted.key;
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES (gen_random_uuid(), $1, 'agent', $2, $3, 'curl')`,
      [a, minted.hash, minted.prefix],
    );

    // Both owners are seeded through the meter that settlement uses.
    const meter = new BridgeCacheMeter(
      redis,
      app.get<PersistencePort>(PERSISTENCE_PORT),
      {} as NotificationProducers,
      resolveBridgeCacheRuntime(bridgeCacheConfigSchema.parse({})),
    );
    const now = Date.now();
    const settled = async (owner: string, over: Partial<BridgeCacheItem>): Promise<void> => {
      const settledAt = over.settledAt ?? new Date(now);
      const totals = await meter.record({
        owner,
        agentId: ids.agentA,
        modelId: ids.modelA,
        ttl: '1h',
        settledAt,
        submittedAt: new Date(settledAt.getTime() - 10_000),
        fresh: 500,
        read: 8_000,
        write5m: 1_000,
        write1h: 2_000,
        reported: true,
        small: false,
        tierKey: 'night',
        batchInputPricePer1m: null,
        batchCacheReadPricePer1m: null,
        ...over,
      });
      expect(totals).not.toBeNull();
    };
    const yesterday = new Date(now - DAY_MS);
    await settled(a, {});
    await settled(a, {});
    await settled(a, { settledAt: yesterday });
    await settled(a, { ttl: 'none', reported: false, read: 0, write5m: 0, write1h: 0 });
    // Six days old: inside the seven-day window, outside a two-day one. Eight days: neither.
    await settled(a, { modelId: ids.oldModelA, settledAt: new Date(now - 6 * DAY_MS) });
    await settled(a, { modelId: ids.oldModelA, settledAt: new Date(now - 8 * DAY_MS) });
    await settled(b, { agentId: ids.agentB, modelId: ids.modelB, small: true });
  }, 90_000);

  afterAll(async () => {
    for (const owner of [a, b]) {
      const keys = await keysOf(owner);
      if (keys.length > 0) await redis.del(...keys);
    }
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[a, b]]);
    await app.close();
    await pool.end();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** A signed-in dashboard request. */
  const as = (user: string, query = ''): request.Test =>
    request(server).get(`${ROUTE}${query}`).set('x-test-session', user);

  const oneHour = (times: number) => ({
    agentId: ids.agentA,
    modelId: ids.modelA,
    ttl: '1h',
    turns: times,
    reported: times,
    small: 0,
    inputTokens: 11_500 * times,
    cacheReadTokens: 8_000 * times,
    cacheWrite5mTokens: 1_000 * times,
    cacheWrite1hTokens: 2_000 * times,
    gap: { le5m: times, le1h: 0, gt1h: 0 },
  });

  // "An owner reads its own rows".
  it('sums the requested days into one row per agent, entry and TTL', async () => {
    const res = await as(a, '?days=2');
    expect(res.status).toBe(200);
    expect(res.body.days).toBe(2);
    expect(res.body.rows).toHaveLength(2);
    // The gap buckets of a turn depend on the one before it; their sum is the turn count.
    const [first, second] = res.body.rows as Array<Record<string, unknown>>;
    expect(first).toEqual({ ...oneHour(3), gap: expect.any(Object) });
    expect(
      Object.values((first as { gap: Record<string, number> }).gap).reduce((x, y) => x + y, 0),
    ).toBe(3);
    expect(second).toMatchObject({
      agentId: ids.agentA,
      modelId: ids.modelA,
      ttl: 'none',
      turns: 1,
      reported: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
    });
  });

  it('reads seven days without the parameter', async () => {
    const res = await as(a);
    expect(res.status).toBe(200);
    expect(res.body.days).toBe(7);
    const old = (res.body.rows as Array<{ modelId: string; turns: number }>).filter(
      (r) => r.modelId === ids.oldModelA,
    );
    // The six-day-old item and not the eight-day-old one.
    expect(old).toEqual([expect.objectContaining({ turns: 1 })]);
    expect(res.body.rows).toHaveLength(3);
  });

  // "Another tenant's counters cannot be read by guessing".
  it("gives another tenant none of the owner's rows, whatever id it supplies", async () => {
    const indexes = jest.spyOn(redis, 'smembers');
    const hashes = jest.spyOn(redis, 'hgetall');
    const own = await as(b);
    expect(own.status).toBe(200);
    expect(own.body.rows).toEqual([
      expect.objectContaining({ agentId: ids.agentB, modelId: ids.modelB, small: 1 }),
    ]);
    const asked = [
      '',
      `?agentId=${ids.agentA}`,
      `?modelId=${ids.modelA}`,
      `?owner=${a}`,
      `?userId=${a}&days=7`,
    ];
    for (const query of asked) {
      const res = await as(b, query).set('x-owner', a).set('x-user-id', a);
      // An unknown parameter is refused outright; a plain read answers B's own rows.
      expect(res.status).toBe(query === '' ? 200 : 400);
      const body = JSON.stringify(res.body.rows ?? []);
      expect(body).not.toContain(ids.agentA);
      expect(body).not.toContain(ids.modelA);
      expect(body).not.toContain(ids.oldModelA);
    }
    // Every key B's reads touched, its index sets included, sits in B's own namespace.
    const touched = [...indexes.mock.calls, ...hashes.mock.calls].map(([key]) => String(key));
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.filter((key) => !key.startsWith(`bridge:cache:v1:{${b}}:`))).toEqual([]);
  });

  // "The window is bounded".
  it.each(['0', '8', '-1', '1.5', 'abc', ''])('refuses days=%p and reads nothing', async (days) => {
    const read = jest.spyOn(redis, 'smembers');
    const res = await as(a, `?days=${days}`);
    expect(res.status).toBe(400);
    expect(read).not.toHaveBeenCalled();
  });

  // "Only a session may read it".
  it('refuses an agent key and no credential with a 401, reading nothing', async () => {
    const read = jest.spyOn(redis, 'smembers');
    // A forwarding header refuses the self-host localhost auto-login, so only a session counts.
    const none = await request(server).get(ROUTE).set('x-forwarded-for', '203.0.113.9');
    expect(none.status).toBe(401);
    const bearer = await request(server)
      .get(ROUTE)
      .set('x-forwarded-for', '203.0.113.9')
      .set('Authorization', `Bearer ${agentKey}`);
    expect(bearer.status).toBe(401);
    const apiKey = await request(server)
      .get(ROUTE)
      .set('x-forwarded-for', '203.0.113.9')
      .set('x-api-key', agentKey);
    expect(apiKey.status).toBe(401);
    expect(read).not.toHaveBeenCalled();
  });

  // "The response is metadata only".
  it('answers ids and counts, with no field outside the list', async () => {
    const res = await as(a);
    expect(Object.keys(res.body).sort()).toEqual(['days', 'rows']);
    for (const row of res.body.rows as Array<Record<string, unknown>>) {
      expect(Object.keys(row).sort()).toEqual([...ROW_FIELDS].sort());
      expect(Object.keys(row['gap'] as object).sort()).toEqual(['gt1h', 'le1h', 'le5m']);
    }
    expect(JSON.stringify(res.body)).not.toMatch(/night|alerted|digest|prompt|job/i);
  });
});
