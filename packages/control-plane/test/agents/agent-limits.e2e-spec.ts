// The owner endpoint for per-agent limits (add-agent-rate-and-concurrency-caps; real Postgres).
// A stub principal guard stands in for the session plane, as in agent-bridge-ready.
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
  maxRequestsPerMinute: number | null;
  maxConcurrent: number | null;
}

const NONE = { maxRequestsPerMinute: null, maxConcurrent: null };

describe('agent limits owner endpoint e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  const userIds: string[] = [];

  const seedUser = async (label: string): Promise<string> => {
    const id = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
        [label, `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@limits.test`],
      )
    ).rows[0]!.id;
    userIds.push(id);
    return id;
  };
  const create = async (user: string): Promise<AgentView> => {
    const res = await request(server)
      .post('/api/agents')
      .set('x-test-user', user)
      .send({ name: 'agent', harness: 'curl' });
    expect(res.status).toBe(201);
    return res.body as AgentView;
  };
  const put = (user: string, id: string, body: object) =>
    request(server).put(`/api/agents/${id}/limits`).set('x-test-user', user).send(body);
  const get = (user: string, id: string) =>
    request(server).get(`/api/agents/${id}/limits`).set('x-test-user', user);
  const listed = async (user: string, id: string): Promise<AgentView> =>
    ((await request(server).get('/api/agents').set('x-test-user', user)).body as AgentView[]).find(
      (a) => a.id === id,
    )!;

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
    server = app.getHttpServer();
  }, 60_000);

  afterAll(async () => {
    if (userIds.length > 0) {
      await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [userIds]);
    }
    await app.close();
    await pool.end();
  });

  it('a new agent has no limits', async () => {
    const user = await seedUser('fresh');
    const agent = await create(user);
    expect(agent).toMatchObject(NONE);
    expect((await get(user, agent.id).expect(200)).body).toEqual(NONE);
  });

  it('sets and clears both, returned as stored, in the list too and across a key rotation', async () => {
    const user = await seedUser('owner');
    const agent = await create(user);
    const set = { maxRequestsPerMinute: 30, maxConcurrent: 2 };
    expect((await put(user, agent.id, set).expect(200)).body).toEqual(set);
    expect(await listed(user, agent.id)).toMatchObject(set);
    const rotated = await request(server)
      .post(`/api/agents/${agent.id}/rotate-key`)
      .set('x-test-user', user)
      .expect(201);
    expect(rotated.body).toMatchObject(set);
    const bounds = { maxRequestsPerMinute: 100_000, maxConcurrent: 1 };
    expect((await put(user, agent.id, bounds).expect(200)).body).toEqual(bounds);
    expect((await put(user, agent.id, NONE).expect(200)).body).toEqual(NONE);
    expect((await get(user, agent.id).expect(200)).body).toEqual(NONE);
  });

  it('answers another owner’s agent as not found and changes nothing', async () => {
    const [owner, other] = [await seedUser('mine'), await seedUser('theirs')];
    const agent = await create(owner);
    await put(other, agent.id, { maxRequestsPerMinute: 1, maxConcurrent: 1 }).expect(404);
    await get(other, agent.id).expect(404);
    expect((await get(owner, agent.id).expect(200)).body).toEqual(NONE);
  });

  it.each([
    ['zero', { maxRequestsPerMinute: 0, maxConcurrent: null }],
    ['negative', { maxRequestsPerMinute: null, maxConcurrent: -1 }],
    ['a fraction', { maxRequestsPerMinute: 1.5, maxConcurrent: null }],
    ['too large', { maxRequestsPerMinute: null, maxConcurrent: 100_001 }],
    ['a string', { maxRequestsPerMinute: '5', maxConcurrent: null }],
    ['a missing field', { maxRequestsPerMinute: 5 }],
    ['an unknown field', { maxRequestsPerMinute: 5, maxConcurrent: 1, bridgeReady: true }],
  ])('rejects %s with 400 and stores nothing', async (_name, body) => {
    const user = await seedUser('bad');
    const agent = await create(user);
    await put(user, agent.id, body).expect(400);
    expect((await get(user, agent.id).expect(200)).body).toEqual(NONE);
  });

  it('PATCH still refuses the limits', async () => {
    const user = await seedUser('patch');
    const agent = await create(user);
    await request(server)
      .patch(`/api/agents/${agent.id}`)
      .set('x-test-user', user)
      .send({ maxConcurrent: 1 })
      .expect(400);
  });

  it.each(['max_requests_per_minute', 'max_concurrent'])(
    'the database refuses an out-of-range %s',
    async (column) => {
      const agent = await create(await seedUser('db'));
      for (const value of [0, -1, 100_001]) {
        await expect(
          pool.query(`UPDATE agent SET ${column} = $2 WHERE id = $1`, [agent.id, value]),
        ).rejects.toThrow(/range/);
      }
    },
  );
});
