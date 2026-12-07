// Budget CRUD + tenant-isolation e2e. A slim module — it mounts the controller + service +
// cache over the real persistence port with a stub principal guard (`x-test-user`). CRUD
// itself needs only Postgres; Redis is wired too (no BullMQ) for the one thing a basis change
// does beyond Postgres, the counter seed (stop-pricing-subscriptions D8).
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
import { REDIS_CLIENT, userPrincipal } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { configureApp } from '../../src/app.setup';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import { DatabaseModule } from '../../src/database/database.module';
import { RedisModule } from '../../src/redis/redis.module';
import { BudgetsController } from '../../src/budgets/budgets.controller';
import { BudgetProgressService } from '../../src/budgets/budget-progress.service';
import { BudgetsCrudService } from '../../src/budgets/budgets.crud';
import { BudgetCache } from '../../src/budgets/budget-cache';
import { BUDGETS_CONFIG, resolveBudgetsConfig } from '../../src/budgets/budgets.config';
import { periodInfo } from '../../src/budgets/period';
import { SpendCounter } from '../../src/budgets/spend-counter';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';
import '../../src/redis/redis.config';
import '../../src/budgets/budgets.config';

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

const GLOBAL_BLOCK = {
  name: 'monthly cap',
  scope: 'global',
  window: 'month',
  action: 'block',
  amount: 100,
};

describe('budget CRUD + tenant isolation', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let redis: Redis;
  let counter: SpendCounter;
  let alice: string;
  let bob: string;

  const mkUser = async (): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'u', $1, false) RETURNING id`,
        [`budget-${Math.random().toString(36).slice(2)}@crud.test`],
      )
    ).rows[0]!.id;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, RedisModule],
      controllers: [BudgetsController],
      providers: [
        { provide: BUDGETS_CONFIG, useFactory: resolveBudgetsConfig },
        SpendCounter,
        BudgetCache,
        BudgetsCrudService,
        BudgetProgressService,
        { provide: APP_GUARD, useClass: TestPrincipalGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init();
    server = app.getHttpServer();
    redis = app.get<Redis>(REDIS_CLIENT);
    counter = app.get(SpendCounter);
    await counter.waitReady();
    await counter.waitWriteReady();
    alice = await mkUser();
    bob = await mkUser();
  }, 60_000);

  afterAll(async () => {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[alice, bob]]);
    await app.close();
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM budget WHERE owner_user_id = ANY($1)', [[alice, bob]]);
    await pool.query('DELETE FROM request_log WHERE owner_user_id = ANY($1)', [[alice, bob]]);
    await redis.del(...[cashKey(alice), notionalKey(alice)]);
  });

  const post = (user: string, body: unknown) =>
    request(server)
      .post('/api/budgets')
      .set('x-test-user', user)
      .send(body as object);

  const patch = (user: string, id: string, body: unknown) =>
    request(server)
      .patch(`/api/budgets/${id}`)
      .set('x-test-user', user)
      .send(body as object);

  const periodOf = () => periodInfo('month', new Date()).periodId;
  const cashKey = (owner: string): string =>
    counter.key(owner, 'global', 'global', 'month', periodOf(), 'cash');
  const notionalKey = (owner: string): string =>
    counter.key(owner, 'global', 'global', 'month', periodOf(), 'notional');
  const basisInDb = async (id: string): Promise<string> =>
    (
      await pool.query<{ metering_basis: string }>(
        'SELECT metering_basis FROM budget WHERE id = $1',
        [id],
      )
    ).rows[0]!.metering_basis;
  /** A budget as it stood before the upgrade: the column default, which is `notional`. */
  const legacyBudget = async (owner: string): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO budget (id, owner_user_id, name, scope, "window", action, amount)
         VALUES (gen_random_uuid(), $1, 'legacy', 'global', 'month', 'block', 3) RETURNING id`,
        [owner],
      )
    ).rows[0]!.id;
  /** $1.50 of cash and $5 of subscription value recorded at API rates, both in the current month. */
  async function seedMixedPeriod(owner: string): Promise<void> {
    for (const [cost, kind, source] of [
      [1.5, 'api_key', 'bundled'],
      [5, 'subscription', 'bundled'],
    ] as const) {
      await pool.query(
        `INSERT INTO request_log
          (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens, duration_ms, status, cost, price_source, provider_kind, billed, created_at)
         VALUES (gen_random_uuid(),$1,'default','test',0,0,1,'success',$2,$3,$4,true,now())`,
        [owner, cost, source, kind],
      );
    }
  }

  it('creates, lists, and reads a budget (owner-scoped)', async () => {
    const res = await post(alice, GLOBAL_BLOCK);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name: 'monthly cap',
      scope: 'global',
      window: 'month',
      action: 'block',
      amount: 100,
      agentId: null,
      enabled: true,
      notifyChannelIds: [],
    });
    const list = await request(server).get('/api/budgets').set('x-test-user', alice);
    expect(list.body).toHaveLength(1);
    const got = await request(server).get(`/api/budgets/${res.body.id}`).set('x-test-user', alice);
    expect(got.status).toBe(200);
    expect(got.body.id).toBe(res.body.id);
  });

  it('is tenant-isolated: B cannot read/update/delete A’s budget by id', async () => {
    const { body } = await post(alice, GLOBAL_BLOCK);
    expect(
      (await request(server).get(`/api/budgets/${body.id}`).set('x-test-user', bob)).status,
    ).toBe(404);
    expect(
      (
        await request(server)
          .patch(`/api/budgets/${body.id}`)
          .set('x-test-user', bob)
          .send({ amount: 1 })
      ).status,
    ).toBe(404);
    expect(
      (await request(server).delete(`/api/budgets/${body.id}`).set('x-test-user', bob)).status,
    ).toBe(404);
    // A's budget is unchanged
    const still = await request(server).get(`/api/budgets/${body.id}`).set('x-test-user', alice);
    expect(still.body.amount).toBe(100);
  });

  it('rejects an agent-scoped budget with no agentId (business rule → 422)', async () => {
    const res = await post(alice, { ...GLOBAL_BLOCK, scope: 'agent' });
    expect(res.status).toBe(422);
    expect((await request(server).get('/api/budgets').set('x-test-user', alice)).body).toHaveLength(
      0,
    );
  });

  it('rejects malformed input at the DTO (→ 400): non-positive/over-ceiling amount, unknown enum', async () => {
    expect((await post(alice, { ...GLOBAL_BLOCK, amount: 0 })).status).toBe(400);
    expect((await post(alice, { ...GLOBAL_BLOCK, amount: 2_000_000_000 })).status).toBe(400);
    expect((await post(alice, { ...GLOBAL_BLOCK, window: 'year' })).status).toBe(400);
    expect((await post(alice, { ...GLOBAL_BLOCK, action: 'throttle' })).status).toBe(400);
  });

  it('re-validates the merged state on update (global→agent without an agent → 422)', async () => {
    const { body } = await post(alice, GLOBAL_BLOCK);
    const res = await request(server)
      .patch(`/api/budgets/${body.id}`)
      .set('x-test-user', alice)
      .send({ scope: 'agent' });
    expect(res.status).toBe(422);
    // an ordinary field update succeeds and is reflected
    const ok = await request(server)
      .patch(`/api/budgets/${body.id}`)
      .set('x-test-user', alice)
      .send({ amount: 250 });
    expect(ok.status).toBe(200);
    expect(ok.body.amount).toBe(250);
  });

  it('deletes a budget; a second delete is 404', async () => {
    const { body } = await post(alice, GLOBAL_BLOCK);
    expect(
      (await request(server).delete(`/api/budgets/${body.id}`).set('x-test-user', alice)).status,
    ).toBe(200);
    expect(
      (await request(server).get(`/api/budgets/${body.id}`).set('x-test-user', alice)).status,
    ).toBe(404);
  });

  it('the DB check constraints are live (defense in depth behind the DTO)', async () => {
    // agent scope without an agent id ("window" is a reserved word — quote it)
    await expect(
      pool.query(
        `INSERT INTO budget (id, owner_user_id, name, scope, agent_id, "window", action, amount)
         VALUES (gen_random_uuid(), $1, 'x', 'agent', NULL, 'day', 'block', 5)`,
        [alice],
      ),
    ).rejects.toThrow(/budget_agent_iff_scope/);
    // non-positive amount
    await expect(
      pool.query(
        `INSERT INTO budget (id, owner_user_id, name, scope, agent_id, "window", action, amount)
         VALUES (gen_random_uuid(), $1, 'x', 'global', NULL, 'day', 'block', 0)`,
        [alice],
      ),
    ).rejects.toThrow(/budget_amount_range/);
  });

  describe('the metering basis (stop-pricing-subscriptions D8: notional is deprecated and stored as cash)', () => {
    it('stores a POST that carries notional as cash, and reports it as cash', async () => {
      const res = await post(alice, { ...GLOBAL_BLOCK, meteringBasis: 'notional' });
      expect(res.status).toBe(201);
      expect(res.body.meteringBasis).toBe('cash');
      expect(await basisInDb(res.body.id)).toBe('cash');
      // the reads agree
      const got = await request(server)
        .get(`/api/budgets/${res.body.id}`)
        .set('x-test-user', alice);
      expect(got.body.meteringBasis).toBe('cash');
    });

    it('stores a POST that says cash, and one that omits the basis, as cash', async () => {
      const a = await post(alice, { ...GLOBAL_BLOCK, meteringBasis: 'cash' });
      const b = await post(alice, GLOBAL_BLOCK);
      expect([a.body.meteringBasis, b.body.meteringBasis]).toEqual(['cash', 'cash']);
      expect([await basisInDb(a.body.id), await basisInDb(b.body.id)]).toEqual(['cash', 'cash']);
    });

    it('still rejects a basis that is neither value (400)', async () => {
      expect((await post(alice, { ...GLOBAL_BLOCK, meteringBasis: 'gold' })).status).toBe(400);
    });

    it('rejects an explicit null basis (400): it is not one of the two permitted values, and it must never convert a legacy budget', async () => {
      // `storedBasis` maps everything but `undefined` to `cash`, so a `null` that reached the
      // service on a threshold edit would silently convert a legacy notional budget — and could
      // release a block held by historical subscription value. The DTO rejects it instead.
      const id = await legacyBudget(alice);
      const seed = jest.spyOn(SpendCounter.prototype, 'reconcileMax');
      try {
        const res = await patch(alice, id, { meteringBasis: null, amount: 11 });
        expect(res.status).toBe(400);
        expect(await basisInDb(id)).toBe('notional');
        expect(seed).not.toHaveBeenCalled();
      } finally {
        seed.mockRestore();
      }
      expect((await post(alice, { ...GLOBAL_BLOCK, meteringBasis: null })).status).toBe(400);
    });

    it('stores a PATCH that carries notional on a cash budget as cash, without touching a counter', async () => {
      const { body } = await post(alice, GLOBAL_BLOCK);
      const seed = jest.spyOn(SpendCounter.prototype, 'reconcileMax');
      try {
        const res = await patch(alice, body.id, { meteringBasis: 'notional', amount: 7 });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ meteringBasis: 'cash', amount: 7 });
        expect(await basisInDb(body.id)).toBe('cash');
        // cash to cash is no basis change, so nothing is seeded
        expect(seed).not.toHaveBeenCalled();
      } finally {
        seed.mockRestore();
      }
    });

    it('keeps a legacy notional budget notional when a PATCH of another field omits the basis', async () => {
      const id = await legacyBudget(alice);
      expect(await basisInDb(id)).toBe('notional'); // the column default
      const seed = jest.spyOn(SpendCounter.prototype, 'reconcileMax');
      try {
        const res = await patch(alice, id, { amount: 11, name: 'renamed' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ meteringBasis: 'notional', amount: 11, name: 'renamed' });
        expect(await basisInDb(id)).toBe('notional');
        expect(seed).not.toHaveBeenCalled();
      } finally {
        seed.mockRestore();
      }
      // a read of it still reports the stored legacy basis
      const got = await request(server).get(`/api/budgets/${id}`).set('x-test-user', alice);
      expect(got.body.meteringBasis).toBe('notional');
    });

    it('seeds the cash counter with the complete cash total BEFORE a PATCH to cash lands on a legacy budget', async () => {
      const id = await legacyBudget(alice);
      await seedMixedPeriod(alice); // $1.50 cash + $5 subscription value
      expect(await redis.exists(cashKey(alice))).toBe(0); // unseeded: it would read as zero

      const res = await patch(alice, id, { meteringBasis: 'cash' });

      expect(res.status).toBe(200);
      expect(res.body.meteringBasis).toBe('cash');
      expect(await basisInDb(id)).toBe('cash');
      // the cash total ($1.50), not zero, and not the notional $6.50
      expect(await counter.read([cashKey(alice)])).toEqual([1_500_000]);
    });

    it('does not land the change when the seed fails: the budget stays notional (the seed comes first)', async () => {
      const id = await legacyBudget(alice);
      await seedMixedPeriod(alice);
      const seed = jest
        .spyOn(SpendCounter.prototype, 'reconcileMax')
        .mockRejectedValueOnce(new Error('redis down'));
      try {
        const res = await patch(alice, id, { meteringBasis: 'cash' });
        expect(res.status).toBe(503);
        expect(seed).toHaveBeenCalledTimes(1);
      } finally {
        seed.mockRestore();
      }
      // a write that came before its seed would have flipped the column here
      expect(await basisInDb(id)).toBe('notional');
      expect(await redis.exists(cashKey(alice))).toBe(0);
    });

    it('stores a PATCH that carries notional on a LEGACY budget as cash, through the same seeded change', async () => {
      const id = await legacyBudget(alice);
      await seedMixedPeriod(alice);
      const res = await patch(alice, id, { meteringBasis: 'notional' });
      expect(res.status).toBe(200);
      expect(res.body.meteringBasis).toBe('cash');
      expect(await basisInDb(id)).toBe('cash');
      expect(await counter.read([cashKey(alice)])).toEqual([1_500_000]);
      // the legacy counter is left exactly where it was (nothing is written to it)
      expect(await redis.exists(notionalKey(alice))).toBe(0);
    });

    it('leaves the column and its default unchanged: a row inserted without a basis is notional, notional is still valid', async () => {
      const def = await pool.query<{ column_default: string }>(
        `SELECT column_default FROM information_schema.columns
          WHERE table_name = 'budget' AND column_name = 'metering_basis'`,
      );
      expect(def.rows[0]!.column_default).toContain('notional');
      const id = await legacyBudget(alice);
      expect(await basisInDb(id)).toBe('notional');
      await expect(
        pool.query(
          `INSERT INTO budget (id, owner_user_id, name, scope, "window", action, amount, metering_basis)
           VALUES (gen_random_uuid(), $1, 'n', 'global', 'day', 'alert', 1, 'notional')`,
          [alice],
        ),
      ).resolves.toBeDefined();
      await expect(
        pool.query(
          `INSERT INTO budget (id, owner_user_id, name, scope, "window", action, amount, metering_basis)
           VALUES (gen_random_uuid(), $1, 'n', 'global', 'day', 'alert', 1, 'gold')`,
          [alice],
        ),
      ).rejects.toThrow(/budget_metering_basis_valid/);
    });

    it('is tenant-isolated: another owner cannot convert a legacy budget by id', async () => {
      const id = await legacyBudget(alice);
      const res = await patch(bob, id, { meteringBasis: 'cash' });
      expect(res.status).toBe(404);
      expect(await basisInDb(id)).toBe('notional');
    });
  });
});
