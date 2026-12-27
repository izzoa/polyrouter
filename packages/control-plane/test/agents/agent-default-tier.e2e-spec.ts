// The default-tier owner endpoint (add-agent-default-tier task 2.1; real Postgres). A stub
// principal guard stands in for the session plane, as in agent-silence-alert.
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
import { AgentsController } from '../../src/agents/agents.controller';
import { configureApp } from '../../src/app.setup';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import { DatabaseModule } from '../../src/database/database.module';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/auth/auth.config';
import '../../src/database/database.config';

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

interface AgentView {
  id: string;
  prefix: string;
  defaultTierKey: string | null;
}

describe('agent default tier owner endpoint e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let A: string;
  let B: string;
  const userIds: string[] = [];

  const seedUser = async (label: string): Promise<string> => {
    const id = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
        [label, `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@deftier.test`],
      )
    ).rows[0]!.id;
    userIds.push(id);
    return id;
  };
  const addTier = (user: string, key: string): Promise<unknown> =>
    pool.query(`INSERT INTO tier (id, owner_user_id, key) VALUES (gen_random_uuid(), $1, $2)`, [
      user,
      key,
    ]);
  const create = async (user: string): Promise<AgentView> => {
    const res = await request(server)
      .post('/api/agents')
      .set('x-test-user', user)
      .send({ name: 'agent', harness: 'curl' });
    expect(res.status).toBe(201);
    return res.body as AgentView;
  };
  const put = (user: string, id: string, body: object) =>
    request(server).put(`/api/agents/${id}/default-tier`).set('x-test-user', user).send(body);
  const listed = async (user: string, id: string): Promise<AgentView> =>
    ((await request(server).get('/api/agents').set('x-test-user', user)).body as AgentView[]).find(
      (a) => a.id === id,
    )!;
  const stored = async (id: string): Promise<Record<string, unknown>> =>
    (await pool.query('SELECT * FROM agent WHERE id = $1', [id])).rows[0] as Record<
      string,
      unknown
    >;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['API_KEY_HMAC_SECRET'] = 'd'.repeat(64);
    const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
    pool = new Pool({ connectionString: databaseUrl, max: 3 });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule],
      controllers: [AgentsController],
      providers: [{ provide: APP_GUARD, useClass: TestPrincipalGuard }],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init(); // runs migrations
    server = app.getHttpServer() as App;
    A = await seedUser('A');
    B = await seedUser('B');
    await addTier(A, 'heavy');
    await addTier(B, 'bobs-tier');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    if (userIds.length > 0) await pool.query(`DELETE FROM "user" WHERE id = ANY($1)`, [userIds]);
    await pool?.end();
  });

  it('sets auto thinking effort per agent and validates its owner-scoped endpoint', async () => {
    const agent = await create(A);
    const other = await create(A);
    const set = (user: string, body: object) =>
      request(server)
        .put(`/api/agents/${agent.id}/auto-thinking-effort`)
        .set('x-test-user', user)
        .send(body);
    expect(agent).toHaveProperty('autoThinkingEffort', null);
    expect((await set(A, { effort: 'medium' }).expect(200)).body).toHaveProperty(
      'autoThinkingEffort',
      'medium',
    );
    await set(B, { effort: 'high' }).expect(404);
    for (const body of [{}, { effort: 'max' }, { effort: 'low', extra: true }]) {
      await set(A, body).expect(400);
    }
    expect(await listed(A, other.id)).toHaveProperty('autoThinkingEffort', null);
    const rotated = await request(server)
      .post(`/api/agents/${agent.id}/rotate-key`)
      .set('x-test-user', A);
    expect(rotated.body).toHaveProperty('autoThinkingEffort', 'medium');
    expect((await set(A, { effort: null }).expect(200)).body).toHaveProperty(
      'autoThinkingEffort',
      null,
    );
    expect(await listed(A, agent.id)).toHaveProperty('autoThinkingEffort', null);
  });

  it('sets and clears the pin, in the list too and across a rotation', async () => {
    const agent = await create(A);
    expect(agent.defaultTierKey).toBeNull();
    expect((await listed(A, agent.id)).defaultTierKey).toBeNull();

    const set = await put(A, agent.id, { tierKey: 'heavy' });
    expect(set.status).toBe(200);
    expect(set.headers['cache-control']).toBe('no-store');
    expect((set.body as AgentView).defaultTierKey).toBe('heavy');
    expect(set.body).not.toHaveProperty('key');
    expect((await listed(A, agent.id)).defaultTierKey).toBe('heavy');

    const rotated = await request(server)
      .post(`/api/agents/${agent.id}/rotate-key`)
      .set('x-test-user', A);
    expect((rotated.body as AgentView).defaultTierKey).toBe('heavy');

    const cleared = await put(A, agent.id, { tierKey: null });
    expect(cleared.status).toBe(200);
    expect((cleared.body as AgentView).defaultTierKey).toBeNull();
    expect((await listed(A, agent.id)).defaultTierKey).toBeNull();
  });

  it('accepts only an owned tier key, in a strict body, changing nothing otherwise', async () => {
    const agent = await create(A);
    await put(A, agent.id, { tierKey: 'heavy' });
    const before = await stored(agent.id);

    const absent = await put(A, agent.id, { tierKey: 'no-such-tier' });
    for (const tierKey of ['bobs-tier', 'auto']) {
      const res = await put(A, agent.id, { tierKey });
      expect(res.status).toBe(422);
      expect(res.body).toEqual(absent.body);
    }
    expect(absent.status).toBe(422);
    for (const body of [
      {},
      { tierKey: '' },
      { tierKey: 'Heavy!' },
      { tierKey: 3 },
      { tierKey: 'heavy', name: 'x' },
    ]) {
      expect((await put(A, agent.id, body)).status).toBe(400);
    }
    expect(await stored(agent.id)).toEqual(before);
  });

  it('answers another owner’s agent as not found and changes nothing', async () => {
    const agent = await create(B);
    await put(B, agent.id, { tierKey: 'bobs-tier' });
    const before = await stored(agent.id);
    for (const tierKey of ['heavy', 'bobs-tier', 'no-such-tier', null]) {
      expect((await put(A, agent.id, { tierKey })).status).toBe(404);
    }
    expect(await stored(agent.id)).toEqual(before);
  });

  it('PATCH still refuses the field', async () => {
    const agent = await create(A);
    for (const body of [{ defaultTierKey: 'heavy' }, { bridgeReady: true, defaultTierKey: null }]) {
      const res = await request(server)
        .patch(`/api/agents/${agent.id}`)
        .set('x-test-user', A)
        .send(body);
      expect(res.status).toBe(400);
    }
    expect((await stored(agent.id))['default_tier_key']).toBeNull();
  });
});
