// Agent bridge readiness e2e (add-batch-bridge D2; real Postgres). A stub principal guard stands
// in for the session plane, so this suite never builds the Better Auth stack (which would need
// its own process in scripts/e2e.mjs). It drives the real AgentsController over HTTP and the real
// identity projection the agent-key guard reads.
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
  key?: string;
}

describe('agent bridge readiness e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let databaseUrl: string;
  const userIds: string[] = [];

  const seedUser = async (label: string): Promise<string> => {
    const id = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
        [label, `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@agents.test`],
      )
    ).rows[0]!.id;
    userIds.push(id);
    return id;
  };

  const create = async (user: string, name = 'agent'): Promise<AgentView> => {
    const res = await request(server)
      .post('/api/agents')
      .set('x-test-user', user)
      .send({ name, harness: 'curl' });
    expect(res.status).toBe(201);
    return res.body as AgentView;
  };
  const list = async (user: string): Promise<AgentView[]> =>
    (await request(server).get('/api/agents').set('x-test-user', user)).body as AgentView[];
  const flagInDb = async (agentId: string): Promise<boolean> =>
    (
      await pool.query<{ bridge_ready: boolean }>(`SELECT bridge_ready FROM agent WHERE id = $1`, [
        agentId,
      ])
    ).rows[0]!.bridge_ready;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['API_KEY_HMAC_SECRET'] = 'd'.repeat(64);
    databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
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

  it('a created agent shows false; PATCH flips it; later lists show it; rotation keeps it', async () => {
    const user = await seedUser('owner');
    const created = await create(user);
    expect(created.bridgeReady).toBe(false);
    expect((await list(user)).find((a) => a.id === created.id)?.bridgeReady).toBe(false);

    const patched = await request(server)
      .patch(`/api/agents/${created.id}`)
      .set('x-test-user', user)
      .send({ bridgeReady: true });
    expect(patched.status).toBe(200);
    expect((patched.body as AgentView).bridgeReady).toBe(true);
    // The PATCH response is the safe view: no key, no hash.
    expect(patched.body).not.toHaveProperty('key');
    expect(patched.body).not.toHaveProperty('apiKeyHash');
    expect((await list(user)).find((a) => a.id === created.id)?.bridgeReady).toBe(true);
    expect(await flagInDb(created.id)).toBe(true);

    // A rotation changes the credential, never the client's settings.
    const rotated = await request(server)
      .post(`/api/agents/${created.id}/rotate-key`)
      .set('x-test-user', user);
    expect(rotated.status).toBe(201);
    expect((rotated.body as AgentView).bridgeReady).toBe(true);
    expect((rotated.body as AgentView).prefix).not.toBe(created.prefix);
    expect((await list(user)).find((a) => a.id === created.id)?.bridgeReady).toBe(true);

    // And it can be switched off again.
    const off = await request(server)
      .patch(`/api/agents/${created.id}`)
      .set('x-test-user', user)
      .send({ bridgeReady: false });
    expect(off.status).toBe(200);
    expect(await flagInDb(created.id)).toBe(false);
  });

  it('a non-boolean, an absent value or an extra field is a 400 that changes nothing', async () => {
    const user = await seedUser('strict');
    const agent = await create(user);
    await request(server)
      .patch(`/api/agents/${agent.id}`)
      .set('x-test-user', user)
      .send({ bridgeReady: true })
      .expect(200);

    const bodies: unknown[] = [
      { bridgeReady: 'yes' },
      { bridgeReady: 0 },
      { bridgeReady: null },
      {},
      { bridgeReady: false, name: 'renamed' },
      { bridgeReady: false, harness: 'openclaw' },
      { bridgeReady: false, apiKeyHash: 'x'.repeat(64) },
      { name: 'renamed' },
      { modelListing: 'tiers', harness: 'openclaw' },
    ];
    for (const body of bodies) {
      const res = await request(server)
        .patch(`/api/agents/${agent.id}`)
        .set('x-test-user', user)
        .send(body as object);
      expect([400, 422]).toContain(res.status);
    }
    const after = (await list(user)).find((a) => a.id === agent.id)!;
    expect(after.bridgeReady).toBe(true);
    expect(after.name).toBe('agent');
    expect(after.harness).toBe('curl');
    expect(after.prefix).toBe(agent.prefix);
  });

  it("another tenant's PATCH, rotate and DELETE are 404s that leave the agent, its key and its flag unchanged", async () => {
    const owner = await seedUser('victim');
    const stranger = await seedUser('stranger');
    const agent = await create(owner);
    await request(server)
      .patch(`/api/agents/${agent.id}`)
      .set('x-test-user', owner)
      .send({ bridgeReady: true })
      .expect(200);
    const before = (
      await pool.query<{ api_key_hash: string; api_key_prefix: string; bridge_ready: boolean }>(
        `SELECT api_key_hash, api_key_prefix, bridge_ready FROM agent WHERE id = $1`,
        [agent.id],
      )
    ).rows[0]!;

    await request(server)
      .patch(`/api/agents/${agent.id}`)
      .set('x-test-user', stranger)
      .send({ bridgeReady: false })
      .expect(404);
    await request(server)
      .post(`/api/agents/${agent.id}/rotate-key`)
      .set('x-test-user', stranger)
      .expect(404);
    await request(server)
      .delete(`/api/agents/${agent.id}`)
      .set('x-test-user', stranger)
      .expect(404);

    const after = (
      await pool.query<{ api_key_hash: string; api_key_prefix: string; bridge_ready: boolean }>(
        `SELECT api_key_hash, api_key_prefix, bridge_ready FROM agent WHERE id = $1`,
        [agent.id],
      )
    ).rows[0]!;
    expect(after).toEqual(before);
    expect(after.bridge_ready).toBe(true);
    // The stranger's list never shows it.
    expect((await list(stranger)).some((a) => a.id === agent.id)).toBe(false);
  });

  it('the identity projection the guard reads carries the flag in ONE query', async () => {
    const user = await seedUser('projection');
    const agent = await create(user);
    await request(server)
      .patch(`/api/agents/${agent.id}`)
      .set('x-test-user', user)
      .send({ bridgeReady: true })
      .expect(200);

    // Count statements at the pool: an extra query anywhere in the accessor shows up.
    let queries = 0;
    const counting = new Pool({ connectionString: databaseUrl, max: 2 });
    const origQuery = counting.query.bind(counting) as typeof counting.query;
    (counting as unknown as { query: unknown }).query = (...args: unknown[]) => {
      queries += 1;
      return (origQuery as (...a: unknown[]) => unknown)(...args);
    };
    try {
      const identity = buildIdentityPort(drizzle(counting));
      const record = await identity.agentAuth.findByPrefix(agent.prefix);
      expect(record).not.toBeNull();
      expect(record!.bridgeReady).toBe(true);
      expect(queries).toBe(1);
    } finally {
      await counting.end();
    }
  });
});
