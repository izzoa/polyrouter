// Pricing-catalog e2e. Stub principal guard (no better-auth); PRICING_FETCH is
// overridden with a fake so the litellm path is exercised without a network.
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
import { userPrincipal } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { configureApp } from '../../src/app.setup';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import { BUNDLED_CATALOG_VERSION } from '../../src/pricing/bundled-catalog';
import { PRICING_FETCH, type PricingFetch } from '../../src/pricing/pricing.service';
import { PricingModule } from '../../src/pricing/pricing.module';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/pricing/pricing.config';
import '../../src/database/database.config';

const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;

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

const fakeFetch: PricingFetch = () =>
  Promise.resolve({
    'refreshed-model': {
      litellm_provider: 'openai',
      mode: 'chat',
      input_cost_per_token: 0.000009,
      output_cost_per_token: 0.00001,
    },
  });

async function buildApp(mode: 'selfhosted' | 'cloud'): Promise<INestApplication> {
  process.env['NODE_ENV'] = 'test';
  process.env['MODE'] = mode;
  process.env['BIND_ADDRESS'] = '127.0.0.1';
  const probe = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    await probe.query('SELECT 1');
    // Reset the GLOBAL catalog so boot re-seeds fresh — it isn't owned by a
    // user, so it survives cross-run and would otherwise leak prior overrides.
    await probe.query('DELETE FROM model_price');
    await probe.query('DELETE FROM pricing_refresh_run'); // the run ledger is instance-global too (r3-Med-5b)
  } catch (error) {
    throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
  } finally {
    await probe.end();
  }
  const moduleRef = await Test.createTestingModule({
    imports: [PricingModule],
    providers: [{ provide: APP_GUARD, useClass: TestPrincipalGuard }],
  })
    .overrideProvider(PRICING_FETCH)
    .useValue(fakeFetch)
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
  await app.init(); // runs migrations + seeds the bundled catalog
  return app;
}

describe('pricing catalog (self-host)', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let admin: string;
  let user: string;

  beforeAll(async () => {
    app = await buildApp('selfhosted');
    server = app.getHttpServer();
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
    admin = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified, role) VALUES (gen_random_uuid(), 'a', $1, true, 'admin') RETURNING id`,
        [`admin-${Date.now()}@pricing.test`],
      )
    ).rows[0]!.id;
    user = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'u', $1, true) RETURNING id`,
        [`user-${Date.now()}@pricing.test`],
      )
    ).rows[0]!.id;
  }, 60_000);
  afterAll(async () => {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[admin, user]]);
    await app.close();
    await pool.end();
  });

  it('boot seeds the bundled catalog including the free set', async () => {
    const res = await request(server).get('/api/pricing').set('x-test-user', user);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(5);
    expect(res.body.some((r: { modelKey: string }) => r.modelKey === 'openai:gpt-4o')).toBe(true);
    expect(res.body.some((r: { isFree: boolean }) => r.isFree === true)).toBe(true);
    // add-batch-inference: the bundled snapshot carries LiteLLM's batch-tier pair
    // for the OpenAI family (LiteLLM has none for `anthropic` — nothing is invented).
    const gpt4o = res.body.find((r: { modelKey: string }) => r.modelKey === 'openai:gpt-4o');
    expect(gpt4o).toMatchObject({ batchInputPricePer1m: 1.25, batchOutputPricePer1m: 5 });
  });

  it('boot seeds the re-vendored Claude Sonnet 5.5 with the cache-TTL and batch cache rates (add-batch-cache-pricing)', async () => {
    const list = await request(server).get('/api/pricing').set('x-test-user', user);
    expect(list.status).toBe(200);
    const sonnet = list.body.find(
      (r: { modelKey: string }) => r.modelKey === 'anthropic:claude-sonnet-5-5',
    );
    expect(sonnet).toBeDefined();
    expect(sonnet).toMatchObject({
      source: 'bundled',
      inputPricePer1m: 2,
      outputPricePer1m: 10,
      cacheWritePricePer1m: 2.5,
      cacheWrite1hPricePer1m: 4,
      batchInputPricePer1m: 1,
      batchOutputPricePer1m: 5,
      batchCacheWritePricePer1m: 1.25,
      // Published by no source: the key is PRESENT and null (unknown), not absent.
      batchCacheWrite1hPricePer1m: null,
    });
    expect(sonnet.batchCacheReadPricePer1m).toBeCloseTo(0.05, 12);
    // The by-key read returns the same four fields.
    const one = await request(server)
      .get('/api/pricing/anthropic:claude-sonnet-5-5')
      .set('x-test-user', user);
    expect(one.status).toBe(200);
    expect(one.body).toHaveProperty('cacheWrite1hPricePer1m', 4);
    expect(one.body).toHaveProperty('batchCacheWrite1hPricePer1m', null);
    expect(one.body.batchCacheReadPricePer1m).toBeCloseTo(0.05, 12);
    expect(one.body).toHaveProperty('batchCacheWritePricePer1m', 1.25);
    // The synchronous-only OpenAI row carries all four as null, not as 0.
    const gpt4o = list.body.find((r: { modelKey: string }) => r.modelKey === 'openai:gpt-4o');
    expect(gpt4o).toMatchObject({
      cacheWrite1hPricePer1m: null,
      batchCacheReadPricePer1m: null,
      batchCacheWritePricePer1m: null,
      batchCacheWrite1hPricePer1m: null,
    });
  });

  it('status starts at the seed truth: bundled newest, NEVER refreshed (add-pricing-refresh-ui)', async () => {
    // Ordered BEFORE any refresh in this suite — provable because setup
    // resets BOTH global tables (model_price + pricing_refresh_run).
    const res = await request(server).get('/api/pricing/status').set('x-test-user', user);
    expect(res.status).toBe(200);
    expect(res.body.entryCount).toBeGreaterThan(0);
    expect(res.body.newest.source).toBe('bundled');
    expect(res.body.lastRefresh).toBeNull(); // the literal never-refreshed state
  });

  it('seeds ≥1 priced row per §8 BYOK family, resolvable to a USD price (E5.3)', async () => {
    const res = await request(server).get('/api/pricing').set('x-test-user', user);
    expect(res.status).toBe(200);
    const keys = (res.body as { modelKey: string }[]).map((r) => r.modelKey);
    for (const prefix of ['dashscope:', 'moonshot:', 'minimax:', 'zai:']) {
      expect(keys.some((k) => k.startsWith(prefix))).toBe(true);
    }
    // A Qwen (dashscope) row resolves to its non-null bundled USD price.
    const qwen = await request(server)
      .get('/api/pricing/dashscope:qwen-max')
      .set('x-test-user', user);
    expect(qwen.status).toBe(200);
    expect(qwen.body.inputPricePer1m).toBeCloseTo(1.6, 6);
  });

  it('priceAt is effective-dated', async () => {
    const before = BUNDLED_CATALOG_VERSION.getTime() - 1000;
    const notYet = await request(server)
      .get('/api/pricing/openai:gpt-4o')
      .query({ at: new Date(before).toISOString() })
      .set('x-test-user', user);
    expect(notYet.status).toBe(404); // before valid_from
    const nowRow = await request(server).get('/api/pricing/openai:gpt-4o').set('x-test-user', user);
    expect(nowRow.body.inputPricePer1m).toBe(2.5);
  });

  it('a manual override (admin) appends; a past lookup still returns the old price', async () => {
    const ov = await request(server)
      .post('/api/pricing/openai:gpt-4o/override')
      .set('x-test-user', admin)
      .send({ inputPricePer1m: 99, outputPricePer1m: 199 });
    expect(ov.status).toBe(200);
    expect(ov.body.added).toBe(1);

    const current = await request(server)
      .get('/api/pricing/openai:gpt-4o')
      .set('x-test-user', user);
    expect(current.body).toMatchObject({ source: 'manual', inputPricePer1m: 99 });

    const past = await request(server)
      .get('/api/pricing/openai:gpt-4o')
      .query({ at: BUNDLED_CATALOG_VERSION.toISOString() })
      .set('x-test-user', user);
    expect(past.body).toMatchObject({ source: 'bundled', inputPricePer1m: 2.5 }); // immutable
  });

  it('a litellm refresh (admin, injected fetch) appends a new model', async () => {
    const res = await request(server)
      .post('/api/pricing/refresh')
      .set('x-test-user', admin)
      .send({ source: 'litellm' });
    expect(res.status).toBe(200);
    expect(res.body.added).toBeGreaterThanOrEqual(1);
    const row = await request(server)
      .get('/api/pricing/openai:refreshed-model')
      .set('x-test-user', user);
    expect(row.body.inputPricePer1m).toBe(9);
  });

  it('status reports the catalog truth: seed shape, run-ledger kinds, litellm-only lastRefresh (add-pricing-refresh-ui)', async () => {
    // NOTE: ordered after the litellm-refresh test above — a litellm-kind run
    // exists by now; the body/bundled kinds must not move lastRefresh further.
    const before = await request(server).get('/api/pricing/status').set('x-test-user', user);
    expect(before.status).toBe(200);
    expect(before.body.entryCount).toBeGreaterThan(0);
    expect(before.body.scheduler).toMatchObject({
      configuredEnabled: true, // DEFAULT ON — the recorded user decision
      modePermitted: true,
      effectiveEnabled: true,
    });
    const lastRefreshAt = before.body.lastRefresh?.at as string;
    expect(lastRefreshAt).toBeTruthy(); // the earlier litellm test completed a run
    // A BODY-sourced apply moves `newest` (stored source `refresh`, the
    // archived vocabulary) and records a body-kind run — lastRefresh stays.
    const body = await request(server)
      .post('/api/pricing/refresh')
      .set('x-test-user', admin)
      .send({
        source: 'body',
        entries: [{ modelKey: 'openai:status-probe', inputPricePer1m: 1, outputPricePer1m: 2 }],
      });
    expect(body.status).toBe(200);
    const after = await request(server).get('/api/pricing/status').set('x-test-user', user);
    expect(after.body.newest.source).toBe('refresh');
    expect(after.body.lastRefresh.at).toBe(lastRefreshAt); // body kind ≠ live pull
    // An endpoint bundled re-apply records a bundled-kind run — likewise inert.
    await request(server)
      .post('/api/pricing/refresh')
      .set('x-test-user', admin)
      .send({ source: 'bundled' });
    const after2 = await request(server).get('/api/pricing/status').set('x-test-user', user);
    expect(after2.body.lastRefresh.at).toBe(lastRefreshAt);
    // Unauthenticated status is refused; any session may read.
    expect((await request(server).get('/api/pricing/status')).status).toBe(401);
  });

  it('an admin refresh body adding a batch cache rate appends a version, and one removing it appends a null (add-batch-cache-pricing)', async () => {
    const key = 'anthropic:e2e-cache-probe';
    const entry = {
      modelKey: key,
      inputPricePer1m: 2,
      outputPricePer1m: 10,
      batchInputPricePer1m: 1,
      batchOutputPricePer1m: 5,
    };
    const tick = () => new Promise((r) => setTimeout(r, 10)); // distinct valid_from per apply
    const post = (entries: unknown[]) =>
      request(server)
        .post('/api/pricing/refresh')
        .set('x-test-user', admin)
        .send({ source: 'body', entries });

    const first = await post([entry]);
    expect(first.status).toBe(200);
    expect(first.body.added).toBe(1);
    await tick();

    // Same prices, plus a batch cache-read rate: a new version, not a no-op.
    const added = await post([{ ...entry, batchCacheReadPricePer1m: 0.05 }]);
    expect(added.status).toBe(200);
    expect(added.body.added).toBe(1);
    const withRate = await request(server).get(`/api/pricing/${key}`).set('x-test-user', user);
    expect(withRate.body).toMatchObject({ batchCacheReadPricePer1m: 0.05, source: 'refresh' });
    await tick();

    // The same body again changes nothing.
    expect((await post([{ ...entry, batchCacheReadPricePer1m: 0.05 }])).body.added).toBe(0);
    await tick();

    // The rate is gone from the next body: a further version carrying null.
    const removed = await post([entry]);
    expect(removed.status).toBe(200);
    expect(removed.body.added).toBe(1);
    const without = await request(server).get(`/api/pricing/${key}`).set('x-test-user', user);
    expect(without.body.batchCacheReadPricePer1m).toBeNull();
    expect(without.body).toMatchObject({ batchInputPricePer1m: 1, batchOutputPricePer1m: 5 });

    // History is intact: the version that carried the rate is still the row of record
    // for a lookup at its own time, and three versions exist (never updated in place).
    const rows = await pool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM model_price WHERE model_key = $1',
      [key],
    );
    expect(rows.rows[0]!.n).toBe('3');
    const past = await request(server)
      .get(`/api/pricing/${key}`)
      .query({ at: new Date(Date.parse(withRate.body.validFrom) + 1).toISOString() })
      .set('x-test-user', user);
    expect(past.body.batchCacheReadPricePer1m).toBe(0.05);
  });

  it('the four new rates round-trip through an admin body entry and a manual override (add-batch-cache-pricing)', async () => {
    const key = 'anthropic:e2e-cache-roundtrip';
    const body = await request(server)
      .post('/api/pricing/refresh')
      .set('x-test-user', admin)
      .send({
        source: 'body',
        entries: [
          {
            modelKey: key,
            inputPricePer1m: 2,
            outputPricePer1m: 10,
            cacheWrite1hPricePer1m: 4,
            batchInputPricePer1m: 1,
            batchOutputPricePer1m: 5,
            batchCacheReadPricePer1m: 0.05,
            batchCacheWritePricePer1m: 1.25,
            batchCacheWrite1hPricePer1m: 2,
          },
        ],
      });
    expect(body.status).toBe(200);
    expect(body.body.added).toBe(1);
    const row = await request(server).get(`/api/pricing/${key}`).set('x-test-user', user);
    expect(row.body).toMatchObject({
      cacheWrite1hPricePer1m: 4,
      batchCacheReadPricePer1m: 0.05,
      batchCacheWritePricePer1m: 1.25,
      batchCacheWrite1hPricePer1m: 2,
    });

    // An override supplying the batch pair with batch cache rates is accepted as a
    // manual version, and a 1-hour rate alone (no batch pair at all) is accepted too.
    const pair = await request(server)
      .post(`/api/pricing/${key}/override`)
      .set('x-test-user', admin)
      .send({
        inputPricePer1m: 2,
        outputPricePer1m: 10,
        batchInputPricePer1m: 1,
        batchOutputPricePer1m: 5,
        batchCacheWrite1hPricePer1m: 2.5,
      });
    expect(pair.status).toBe(200);
    expect(pair.body.added).toBe(1);
    const overridden = await request(server).get(`/api/pricing/${key}`).set('x-test-user', user);
    // An override restates the WHOLE set: every rate it omitted is now unknown.
    expect(overridden.body).toMatchObject({
      source: 'manual',
      batchCacheWrite1hPricePer1m: 2.5,
      batchCacheReadPricePer1m: null,
      cacheWrite1hPricePer1m: null,
    });
    const hourOnly = await request(server)
      .post('/api/pricing/anthropic:e2e-hour-only/override')
      .set('x-test-user', admin)
      .send({ inputPricePer1m: 2, outputPricePer1m: 10, cacheWrite1hPricePer1m: 4 });
    expect(hourOnly.status).toBe(200);
    expect(
      (await request(server).get('/api/pricing/anthropic:e2e-hour-only').set('x-test-user', user))
        .body,
    ).toMatchObject({ source: 'manual', cacheWrite1hPricePer1m: 4, batchInputPricePer1m: null });

    // A later refresh body for a manual-latest key is skipped (never clobbers it).
    const skipped = await request(server)
      .post('/api/pricing/refresh')
      .set('x-test-user', admin)
      .send({
        source: 'body',
        entries: [
          {
            modelKey: key,
            inputPricePer1m: 2,
            outputPricePer1m: 10,
            batchInputPricePer1m: 1,
            batchOutputPricePer1m: 5,
            batchCacheReadPricePer1m: 0.05,
          },
        ],
      });
    expect(skipped.body.added).toBe(0);
    expect(
      (await request(server).get(`/api/pricing/${key}`).set('x-test-user', user)).body.source,
    ).toBe('manual');
  });

  it('an override carrying a batch cache rate without a pair is a 422 and writes nothing (add-batch-cache-pricing)', async () => {
    const key = 'anthropic:e2e-no-pair';
    const count = async (): Promise<number> =>
      Number(
        (
          await pool.query<{ n: string }>(
            'SELECT count(*)::text AS n FROM model_price WHERE model_key = $1',
            [key],
          )
        ).rows[0]!.n,
      );
    const runsBefore = (
      await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM pricing_refresh_run')
    ).rows[0]!.n;

    for (const field of [
      'batchCacheReadPricePer1m',
      'batchCacheWritePricePer1m',
      'batchCacheWrite1hPricePer1m',
    ]) {
      const res = await request(server)
        .post(`/api/pricing/${key}/override`)
        .set('x-test-user', admin)
        .send({ inputPricePer1m: 2, outputPricePer1m: 10, [field]: 1 });
      expect(res.status).toBe(422);
    }
    // An admin body entry fails the same way, as one whole body: nothing is written
    // for the valid entry beside it, and no run is recorded.
    const body = await request(server)
      .post('/api/pricing/refresh')
      .set('x-test-user', admin)
      .send({
        source: 'body',
        entries: [
          { modelKey: 'anthropic:e2e-valid-sibling', inputPricePer1m: 1, outputPricePer1m: 2 },
          { modelKey: key, inputPricePer1m: 2, outputPricePer1m: 10, batchCacheReadPricePer1m: 1 },
        ],
      });
    expect(body.status).toBe(422);

    expect(await count()).toBe(0);
    expect((await request(server).get(`/api/pricing/${key}`).set('x-test-user', user)).status).toBe(
      404,
    );
    expect(
      (
        await request(server)
          .get('/api/pricing/anthropic:e2e-valid-sibling')
          .set('x-test-user', user)
      ).status,
    ).toBe(404);
    expect(
      (await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM pricing_refresh_run'))
        .rows[0]!.n,
    ).toBe(runsBefore);

    // A negative rate never reaches the service: the DTO refuses it.
    const negative = await request(server)
      .post(`/api/pricing/${key}/override`)
      .set('x-test-user', admin)
      .send({
        inputPricePer1m: 2,
        outputPricePer1m: 10,
        batchInputPricePer1m: 1,
        batchOutputPricePer1m: 5,
        batchCacheReadPricePer1m: -0.05,
      });
    expect(negative.status).toBeGreaterThanOrEqual(400);
    expect(negative.status).toBeLessThan(500);
    expect(await count()).toBe(0);
  });

  it('a non-admin cannot mutate; reads still work', async () => {
    expect(
      (
        await request(server)
          .post('/api/pricing/openai:gpt-4o/override')
          .set('x-test-user', user)
          .send({ inputPricePer1m: 1, outputPricePer1m: 1 })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(server)
          .post('/api/pricing/refresh')
          .set('x-test-user', user)
          .send({ source: 'bundled' })
      ).status,
    ).toBe(403);
    // The new cache-rate fields open no side door: a non-admin is refused on both
    // mutation routes, and the refused body writes nothing (add-batch-cache-pricing).
    expect(
      (
        await request(server)
          .post('/api/pricing/anthropic:e2e-non-admin/override')
          .set('x-test-user', user)
          .send({
            inputPricePer1m: 1,
            outputPricePer1m: 1,
            batchInputPricePer1m: 1,
            batchOutputPricePer1m: 1,
            batchCacheReadPricePer1m: 0.1,
            cacheWrite1hPricePer1m: 2,
          })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(server)
          .post('/api/pricing/refresh')
          .set('x-test-user', user)
          .send({
            source: 'body',
            entries: [
              {
                modelKey: 'anthropic:e2e-non-admin',
                inputPricePer1m: 1,
                outputPricePer1m: 1,
                batchCacheWritePricePer1m: 1,
              },
            ],
          })
      ).status,
    ).toBe(403);
    expect(
      (await request(server).get('/api/pricing/anthropic:e2e-non-admin').set('x-test-user', user))
        .status,
    ).toBe(404);
    expect((await request(server).get('/api/pricing').set('x-test-user', user)).status).toBe(200);
  });
});

describe('pricing catalog (cloud disables mutations)', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let admin: string;

  beforeAll(async () => {
    app = await buildApp('cloud');
    server = app.getHttpServer();
    pool = new Pool({ connectionString: databaseUrl, max: 1 });
    admin = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified, role) VALUES (gen_random_uuid(), 'a', $1, true, 'admin') RETURNING id`,
        [`cadmin-${Date.now()}@pricing.test`],
      )
    ).rows[0]!.id;
  }, 60_000);
  afterAll(async () => {
    await pool.query('DELETE FROM "user" WHERE id = $1', [admin]);
    await app.close();
    await pool.end();
  });

  it('even an admin cannot mutate the global catalog in cloud mode', async () => {
    const res = await request(server)
      .post('/api/pricing/openai:gpt-4o/override')
      .set('x-test-user', admin)
      .send({ inputPricePer1m: 1, outputPricePer1m: 1 });
    expect(res.status).toBe(403);
  });

  it('cloud still SEEDS on boot, and status reports the mode-blocked schedule (add-pricing-refresh-ui)', async () => {
    // Boot seeding ran in this cloud app's init — the exemption holds.
    const status = await request(server).get('/api/pricing/status').set('x-test-user', admin);
    expect(status.status).toBe(200);
    expect(status.body.entryCount).toBeGreaterThan(0); // seeded in cloud
    expect(status.body.scheduler).toMatchObject({
      configuredEnabled: true,
      modePermitted: false,
      effectiveEnabled: false, // flag ∧ mode — cloud never schedules
    });
  });
});
