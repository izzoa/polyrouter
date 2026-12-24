// Per-agent model listing e2e (add-model-listing-scope; real Postgres). A stub principal guard
// stands in for the session plane, as in agent-bridge-ready.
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
import { drizzle } from 'drizzle-orm/node-postgres';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { AgentsController } from '../../src/agents/agents.controller';
import { configureApp } from '../../src/app.setup';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import { buildIdentityPort } from '../../src/database/port-identity';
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
  modelListing: string;
}

describe('agent model listing e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  const userIds: string[] = [];

  const seedUser = async (label: string): Promise<string> => {
    const id = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
        [label, `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@listing.test`],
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
  const patch = (user: string, id: string, body: object) =>
    request(server).patch(`/api/agents/${id}`).set('x-test-user', user).send(body);
  const read = async (user: string, id: string): Promise<AgentView> =>
    ((await request(server).get('/api/agents').set('x-test-user', user)).body as AgentView[]).find(
      (a) => a.id === id,
    )!;
  const rowOf = async (id: string): Promise<unknown> =>
    (await pool.query(`SELECT * FROM agent WHERE id = $1`, [id])).rows[0];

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

  it('a new agent reads all; PATCH changes it; the list and a rotation keep it', async () => {
    const user = await seedUser('owner');
    const agent = await create(user);
    expect(agent.modelListing).toBe('all');
    expect((await read(user, agent.id)).modelListing).toBe('all');

    const patched = await patch(user, agent.id, { modelListing: 'tiers' }).expect(200);
    expect((patched.body as AgentView).modelListing).toBe('tiers');
    expect(patched.body).not.toHaveProperty('apiKeyHash');
    expect((await read(user, agent.id)).modelListing).toBe('tiers');

    // The guard's projection carries the stored value.
    const identity = buildIdentityPort(drizzle(pool));
    expect((await identity.agentAuth.findByPrefix(agent.prefix))!.modelListing).toBe('tiers');

    const rotated = await request(server)
      .post(`/api/agents/${agent.id}/rotate-key`)
      .set('x-test-user', user)
      .expect(201);
    expect((rotated.body as AgentView).modelListing).toBe('tiers');

    await patch(user, agent.id, { modelListing: 'all' }).expect(200);
    expect((await read(user, agent.id)).modelListing).toBe('all');
  });

  it('a one-field PATCH leaves the other alone, and one PATCH sets both', async () => {
    const user = await seedUser('fields');
    const { id } = await create(user);
    await patch(user, id, { bridgeReady: true }).expect(200);
    await patch(user, id, { modelListing: 'tiers' }).expect(200);
    expect(await read(user, id)).toMatchObject({ bridgeReady: true, modelListing: 'tiers' });
    await patch(user, id, { bridgeReady: false }).expect(200);
    expect(await read(user, id)).toMatchObject({ bridgeReady: false, modelListing: 'tiers' });
    await patch(user, id, { bridgeReady: true, modelListing: 'all' }).expect(200);
    expect(await read(user, id)).toMatchObject({ bridgeReady: true, modelListing: 'all' });
  });

  it('the allow-list did not widen: anything else is a 400 that changes nothing', async () => {
    const user = await seedUser('strict');
    const { id } = await create(user);
    const before = await rowOf(id);
    for (const body of [
      {},
      { modelListing: 'models' },
      { modelListing: null },
      { modelListing: true },
      { key: 'poly_x' },
      { name: 'renamed' },
      { harness: 'openclaw' },
      { apiKeyHash: 'x'.repeat(64) },
      { prefix: 'poly_x' },
      { modelListing: 'tiers', name: 'renamed' },
    ]) {
      const res = await patch(user, id, body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
    }
    expect(await rowOf(id)).toEqual(before);
    const listed = await request(server).get('/api/agents').set('x-test-user', user);
    expect(listed.text).not.toMatch(/apiKeyHash|api_key_hash/);
  });

  it("another tenant's PATCH is a 404 that leaves the agent and its key unchanged", async () => {
    const owner = await seedUser('victim');
    const stranger = await seedUser('stranger');
    const { id } = await create(owner);
    const before = await rowOf(id);
    await patch(stranger, id, { modelListing: 'tiers' }).expect(404);
    expect(await rowOf(id)).toEqual(before);
  });
});
