// A tier's cache lifetime over HTTP (add-bridge-cache-policy task 6.3; real Postgres). Stub
// principal guard (no better-auth). Providers are rows only and are never contacted: the gate
// picks the batch seam from the row's base URL through the data plane's real selector. Prices
// are the real catalog's: the bundled snapshot and operator overrides.
import { randomUUID } from 'node:crypto';
import {
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  deriveModelKey,
  userPrincipal,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { configureApp } from '../../src/app.setup';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import { PRICING_FETCH } from '../../src/pricing/pricing.service';
import { ProvidersModule } from '../../src/providers/providers.module';
import { RoutingConfigModule } from '../../src/routing-config/routing-config.module';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';

const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;

const ANTHROPIC_URL = 'https://api.anthropic.com';
const OPENAI_URL = 'https://api.openai.com/v1';
/** Model ids the bundled catalog does not carry, unique to this run: an override is a row in
 * the instance-wide catalog, removed again below. */
const RUN = `cache-ttl-e2e-${randomUUID().slice(0, 8)}`;
const UNPRICED = `claude-${RUN}-unpriced`;
const OWN_FIGURE = `claude-${RUN}-own`;
const SECOND = `claude-${RUN}-second`;

@Injectable()
class TestPrincipalGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const u = req.headers['x-test-user'];
    if (typeof u === 'string' && u.length > 0) {
      req.principal = userPrincipal(u);
      return true;
    }
    throw new UnauthorizedException();
  }
}

interface TierRead {
  id: string;
  key: string;
  interactiveMode: string;
  bridgeCacheTtl: string;
}

interface ModelRead {
  id: string;
  externalModelId: string;
  batchEffectivePrice: {
    inputPricePer1m: number;
    cacheWrite1hPricePer1m: number | null;
    cacheWrite1hBasis: string | null;
  } | null;
}

describe("a tier's cache lifetime e2e (add-bridge-cache-policy)", () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let port: PersistencePort;
  let adminId: string;
  let otherId: string;
  let admin: Principal;
  let antProviderId: string;
  /** Model row ids by external model id. */
  const models = new Map<string, string>();

  const seedUser = async (label: string, role: 'admin' | null): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified, role) VALUES (gen_random_uuid(), $1, $2, true, $3) RETURNING id`,
        [label, `${label}-${RUN}@routing.test`, role],
      )
    ).rows[0]!.id;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    const moduleRef = await Test.createTestingModule({
      imports: [RoutingConfigModule, ProvidersModule],
      providers: [{ provide: APP_GUARD, useClass: TestPrincipalGuard }],
    })
      .overrideProvider(PRICING_FETCH)
      .useValue(() => Promise.reject(new Error('no catalog refresh in this suite')))
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init(); // runs migrations + seeds the bundled catalog
    server = app.getHttpServer();
    port = app.get<PersistencePort>(PERSISTENCE_PORT);

    adminId = await seedUser('ttlA', 'admin');
    otherId = await seedUser('ttlB', null);
    admin = userPrincipal(adminId);
    await port.ensureDefaultTier(admin);
    await port.ensureDefaultTier(userPrincipal(otherId));

    const ant = await port.providers.insert(admin, {
      name: 'ant',
      kind: 'api_key',
      protocol: 'anthropic_compatible',
      baseUrl: ANTHROPIC_URL,
    });
    antProviderId = ant.id;
    const oai = await port.providers.insert(admin, {
      name: 'oai',
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: OPENAI_URL,
    });
    for (const [providerId, externalModelId, displayName] of [
      [ant.id, UNPRICED, 'Claude Unpriced'],
      [ant.id, OWN_FIGURE, null],
      [ant.id, SECOND, null],
      [ant.id, 'claude-sonnet-5-5', 'Claude Sonnet 5.5'],
      [oai.id, 'gpt-4o', null],
    ] as const) {
      const row = await port.models.createForProvider(admin, providerId, {
        externalModelId,
        displayName,
      });
      models.set(externalModelId, row!.id);
    }
  }, 60_000);

  afterAll(async () => {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[adminId, otherId]]);
    await pool.query('DELETE FROM model_price WHERE model_key LIKE $1', [`%${RUN}%`]);
    await app.close();
    await pool.end();
  });

  const asA = (m: 'get' | 'post' | 'patch' | 'put', path: string) =>
    request(server)[m](path).set('x-test-user', adminId);
  const asB = (m: 'get' | 'patch', path: string) =>
    request(server)[m](path).set('x-test-user', otherId);

  const tiersOfA = async (): Promise<TierRead[]> =>
    (await asA('get', '/api/routing/tiers')).body as TierRead[];
  const readTier = async (id: string): Promise<TierRead> =>
    (await asA('get', `/api/routing/tiers/${id}`)).body as TierRead;
  const setTtl = (id: string, bridgeCacheTtl: string) =>
    asA('patch', `/api/routing/tiers/${id}`).send({ bridgeCacheTtl });

  /** A new tier of A's whose chain reserves exactly these models for batch. */
  async function reservedTier(key: string, externalIds: readonly string[]): Promise<string> {
    const created = await asA('post', '/api/routing/tiers').send({ key });
    expect(created.status).toBe(201);
    const id = (created.body as TierRead).id;
    await reserve(id, externalIds);
    return id;
  }
  async function reserve(tierId: string, externalIds: readonly string[]): Promise<void> {
    const put = await asA('put', `/api/routing/tiers/${tierId}/entries`).send({
      entries: externalIds.map((e) => ({ modelId: models.get(e)!, mode: 'batch' })),
    });
    expect(put.status).toBe(200);
  }

  const override = async (
    externalModelId: string,
    prices: Record<string, number>,
  ): Promise<void> => {
    const key = deriveModelKey(ANTHROPIC_URL, externalModelId)!;
    const res = await asA('post', `/api/pricing/${encodeURIComponent(key)}/override`).send({
      inputPricePer1m: 2,
      outputPricePer1m: 10,
      ...prices,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ added: 1 });
  };

  const batchPriceOf = async (
    externalModelId: string,
  ): Promise<ModelRead['batchEffectivePrice']> => {
    const res = await asA('get', `/api/models?providerId=${antProviderId}`);
    expect(res.status).toBe(200);
    return (res.body as ModelRead[]).find((m) => m.externalModelId === externalModelId)!
      .batchEffectivePrice;
  };

  // "A tier reads keep until it is set"; "A tier is always created on keep".
  it('reads keep until set, and a create naming the field is a 400 that creates nothing', async () => {
    const before = await tiersOfA();
    expect(before.map((t) => t.bridgeCacheTtl)).toEqual(['keep']);
    for (const bridgeCacheTtl of ['keep', '1h']) {
      const refused = await asA('post', '/api/routing/tiers').send({
        key: 'ttl-at-create',
        bridgeCacheTtl,
      });
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toContain('bridgeCacheTtl');
    }
    expect(await tiersOfA()).toHaveLength(before.length);
    const created = await asA('post', '/api/routing/tiers').send({ key: 'ttl-plain' });
    expect(created.status).toBe(201);
    expect((created.body as TierRead).bridgeCacheTtl).toBe('keep');
    // A value outside the vocabulary, or an explicit null, is a 400 on the PATCH.
    for (const value of ['5m', null]) {
      const bad = await asA('patch', `/api/routing/tiers/${(created.body as TierRead).id}`).send({
        bridgeCacheTtl: value,
      });
      expect(bad.status).toBe(400);
    }
  });

  // "Each unmet condition is a 422 that names it".
  it('refuses 1h on the default tier, in the handler and in the database', async () => {
    const defaultId = (await tiersOfA()).find((t) => t.key === 'default')!.id;
    await reserve(defaultId, ['claude-sonnet-5-5']);
    const refused = await setTtl(defaultId, '1h');
    expect(refused.status).toBe(422);
    expect(String(refused.body.message)).toMatch(/default tier/);
    expect((await readTier(defaultId)).bridgeCacheTtl).toBe('keep');
    // A write that bypasses the handler cannot store it either.
    await expect(
      pool.query(`UPDATE tier SET bridge_cache_ttl = '1h' WHERE id = $1`, [defaultId]),
    ).rejects.toMatchObject({ constraint: 'tier_default_never_cache_ttl' });
    // "Turning it back is always accepted", the default tier included.
    expect((await setTtl(defaultId, 'keep')).status).toBe(200);
  });

  // "Each unmet condition is a 422 that names it".
  it('refuses a tier reserved only to a seam with no TTL lever, naming the lever', async () => {
    const id = await reservedTier('ttl-openai', ['gpt-4o']);
    const refused = await setTtl(id, '1h');
    expect(refused.status).toBe(422);
    expect(String(refused.body.message)).toMatch(/cache lifetime \(Anthropic\)/);
    expect((await readTier(id)).bridgeCacheTtl).toBe('keep');
    expect((await setTtl(id, 'keep')).status).toBe(200);
  });

  // "Each unmet condition is a 422 that names it"; "A tier moves to one hour only when every
  // reserved lever entry has a rate" (an override's own batch input is enough: the documented
  // rule computes the rate).
  it('refuses an entry with no batch price, then accepts it once an override supplies the pair', async () => {
    const id = await reservedTier('ttl-night', [UNPRICED]);
    const refused = await asA('patch', `/api/routing/tiers/${id}`).send({
      bridgeCacheTtl: '1h',
      displayName: 'Never written',
    });
    expect(refused.status).toBe(422);
    expect(String(refused.body.message)).toContain('"Claude Unpriced"');
    expect(String(refused.body.message)).toContain('docs/batch-bridge.md');
    expect(String(refused.body.message)).toContain('"Cache lifetime"');
    const after = await asA('get', `/api/routing/tiers/${id}`);
    expect(after.body).toMatchObject({ bridgeCacheTtl: 'keep', displayName: null });

    // The batch pair only, and no 1-hour figure: no override is needed for the rate itself.
    await override(UNPRICED, { batchInputPricePer1m: 1.5, batchOutputPricePer1m: 5 });
    const accepted = await setTtl(id, '1h');
    expect(accepted.status).toBe(200);
    expect((accepted.body as TierRead).bridgeCacheTtl).toBe('1h');
    expect((await readTier(id)).bridgeCacheTtl).toBe('1h');
    expect((await tiersOfA()).find((t) => t.id === id)!.bridgeCacheTtl).toBe('1h');
    expect(await batchPriceOf(UNPRICED)).toMatchObject({
      inputPricePer1m: 1.5,
      cacheWrite1hPricePer1m: 3,
      cacheWrite1hBasis: 'documented_rule',
    });
  });

  // "A tier moves to one hour only when every reserved lever entry has a rate": no override is
  // required to enable the setting.
  it('accepts a model the bundled catalog already prices for batch, with no override', async () => {
    const id = await reservedTier('ttl-sonnet', ['claude-sonnet-5-5']);
    const accepted = await setTtl(id, '1h');
    expect(accepted.status).toBe(200);
    expect((accepted.body as TierRead).bridgeCacheTtl).toBe('1h');
    const price = await batchPriceOf('claude-sonnet-5-5');
    expect(price).toMatchObject({ cacheWrite1hBasis: 'documented_rule' });
    expect(price!.cacheWrite1hPricePer1m).toBeCloseTo(2 * price!.inputPricePer1m, 9);
  });

  // "A tier moves to one hour only when every reserved lever entry has a rate": a sourced or
  // operator figure counts, and wins over the rule. Every reserved lever entry is judged.
  it("accepts an override's own 1-hour figure, and refuses while any reserved lever entry has none", async () => {
    const id = await reservedTier('ttl-own', [OWN_FIGURE, SECOND]);
    await override(OWN_FIGURE, {
      batchInputPricePer1m: 1,
      batchOutputPricePer1m: 5,
      batchCacheWrite1hPricePer1m: 2.5,
    });
    const refused = await setTtl(id, '1h');
    expect(refused.status).toBe(422);
    expect(String(refused.body.message)).toContain(`"${SECOND}"`);
    await reserve(id, [OWN_FIGURE]);
    expect((await setTtl(id, '1h')).status).toBe(200);
    expect(await batchPriceOf(OWN_FIGURE)).toMatchObject({
      cacheWrite1hPricePer1m: 2.5,
      cacheWrite1hBasis: null,
    });
  });

  // "An entry the bridge never serves does not block the setting".
  it('ignores an unreserved entry with no price and a reserved entry with no lever', async () => {
    const created = await asA('post', '/api/routing/tiers').send({ key: 'ttl-mixed' });
    const id = (created.body as TierRead).id;
    const put = await asA('put', `/api/routing/tiers/${id}/entries`).send({
      entries: [
        { modelId: models.get('claude-sonnet-5-5')!, mode: 'batch' },
        { modelId: models.get(SECOND)!, mode: 'any' },
        { modelId: models.get('gpt-4o')!, mode: 'batch' },
      ],
    });
    expect(put.status).toBe(200);
    expect((await setTtl(id, '1h')).status).toBe(200);
  });

  // "The setting is independent of the bridge switch and stays when it is switched off";
  // "Turning it back is always accepted".
  it('keeps the setting across the bridge switch, and keep is always accepted', async () => {
    const id = await reservedTier('ttl-switch', ['claude-sonnet-5-5']);
    const set = await setTtl(id, '1h');
    expect(set.body).toMatchObject({ interactiveMode: 'refuse', bridgeCacheTtl: '1h' });
    for (const interactiveMode of ['bridge', 'refuse']) {
      const switched = await asA('patch', `/api/routing/tiers/${id}`).send({ interactiveMode });
      expect(switched.status).toBe(200);
      expect(switched.body).toMatchObject({ interactiveMode, bridgeCacheTtl: '1h' });
      expect((await readTier(id)).bridgeCacheTtl).toBe('1h');
    }
    const back = await setTtl(id, 'keep');
    expect(back.status).toBe(200);
    expect((back.body as TierRead).bridgeCacheTtl).toBe('keep');
  });

  // "A later chain or price change never fails on the setting".
  it('accepts a later chain write and a price change that leave the tier stored 1h', async () => {
    await override(UNPRICED, { batchInputPricePer1m: 1.5, batchOutputPricePer1m: 6 });
    const id = await reservedTier('ttl-later', [UNPRICED]);
    expect((await setTtl(id, '1h')).status).toBe(200);

    // A reserved Anthropic entry with no batch pair joins the chain.
    await reserve(id, [UNPRICED, SECOND]);
    expect((await readTier(id)).bridgeCacheTtl).toBe('1h');

    // A second override replaces the whole row, so the batch pair is gone.
    await override(UNPRICED, {});
    expect(await batchPriceOf(UNPRICED)).toBeNull();
    expect((await readTier(id)).bridgeCacheTtl).toBe('1h');
    const renamed = await asA('patch', `/api/routing/tiers/${id}`).send({ displayName: 'Later' });
    expect(renamed.body).toMatchObject({ bridgeCacheTtl: '1h', displayName: 'Later' });
  });

  // "Another tenant's tier is invisible".
  it("answers 404 to another tenant's PATCH and leaves the tier unchanged", async () => {
    const id = await reservedTier('ttl-owned', ['claude-sonnet-5-5']);
    for (const bridgeCacheTtl of ['1h', 'keep']) {
      expect((await asB('patch', `/api/routing/tiers/${id}`).send({ bridgeCacheTtl })).status).toBe(
        404,
      );
    }
    expect((await readTier(id)).bridgeCacheTtl).toBe('keep');
    expect((await setTtl(id, '1h')).status).toBe(200);
    expect(
      (await asB('patch', `/api/routing/tiers/${id}`).send({ bridgeCacheTtl: 'keep' })).status,
    ).toBe(404);
    expect((await readTier(id)).bridgeCacheTtl).toBe('1h');
  });
});
