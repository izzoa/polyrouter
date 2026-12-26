// The silence-alert owner endpoint (add-agent-health-alerts task 4.2; real Postgres). A stub
// principal guard stands in for the session plane, as in agent-limits.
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
  name: string;
  harness: string;
  prefix: string;
  bridgeReady: boolean;
  silentAfterMinutes: number | null;
}

describe('agent silence alert owner endpoint e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  const userIds: string[] = [];

  const seedUser = async (label: string): Promise<string> => {
    const id = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
        [label, `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@silence.test`],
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
    request(server).put(`/api/agents/${id}/silence-alert`).set('x-test-user', user).send(body);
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
    server = app.getHttpServer();
  }, 60_000);

  afterAll(async () => {
    if (userIds.length > 0) {
      await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [userIds]);
    }
    await app.close();
    await pool.end();
  });

  it('sets and clears the threshold, in the list too and across a rotation', async () => {
    const user = await seedUser('owner');
    const agent = await create(user);
    expect(agent.silentAfterMinutes).toBeNull();
    const before = await stored(agent.id);

    const set = await put(user, agent.id, { afterMinutes: 60 }).expect(200);
    expect(set.body).toMatchObject({
      silentAfterMinutes: 60,
      name: agent.name,
      harness: agent.harness,
      prefix: agent.prefix,
      bridgeReady: false,
    });
    expect(set.body).not.toHaveProperty('key');
    expect(set.body).not.toHaveProperty('apiKeyHash');
    expect(await stored(agent.id)).toEqual({ ...before, silent_after_minutes: 60 });
    expect((await listed(user, agent.id)).silentAfterMinutes).toBe(60);

    const rotated = await request(server)
      .post(`/api/agents/${agent.id}/rotate-key`)
      .set('x-test-user', user)
      .expect(201);
    expect(rotated.body).toMatchObject({ silentAfterMinutes: 60 });

    for (const value of [5, 43_200, null]) {
      const res = await put(user, agent.id, { afterMinutes: value }).expect(200);
      expect(res.body).toMatchObject({ silentAfterMinutes: value });
    }
  });

  it('answers another owner’s agent as not found and changes nothing', async () => {
    const [owner, other] = [await seedUser('mine'), await seedUser('theirs')];
    const agent = await create(owner);
    await put(other, agent.id, { afterMinutes: 60 }).expect(404);
    expect((await listed(owner, agent.id)).silentAfterMinutes).toBeNull();
  });

  it.each([
    ['too small', { afterMinutes: 4 }],
    ['too large', { afterMinutes: 43_201 }],
    ['a fraction', { afterMinutes: 1.5 }],
    ['a string', { afterMinutes: '60' }],
    ['an empty body', {}],
    ['an extra field', { afterMinutes: 60, bridgeReady: true }],
  ])('rejects %s with 400 and stores nothing', async (_name, body) => {
    const user = await seedUser('bad');
    const agent = await create(user);
    await put(user, agent.id, { afterMinutes: 30 }).expect(200);
    await put(user, agent.id, body).expect(400);
    expect((await listed(user, agent.id)).silentAfterMinutes).toBe(30);
  });

  it('PATCH still refuses the threshold', async () => {
    const user = await seedUser('patch');
    const agent = await create(user);
    await request(server)
      .patch(`/api/agents/${agent.id}`)
      .set('x-test-user', user)
      .send({ silentAfterMinutes: 60 })
      .expect(400);
    await request(server)
      .patch(`/api/agents/${agent.id}`)
      .set('x-test-user', user)
      .send({ bridgeReady: true, silentAfterMinutes: 60 })
      .expect(400);
    expect((await listed(user, agent.id)).silentAfterMinutes).toBeNull();
  });
});
