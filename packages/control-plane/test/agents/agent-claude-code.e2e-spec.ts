// The Claude Code harness end to end (add-bridge-dashboard task 7.2; real Postgres). A stub
// principal guard stands in for the session plane, so this suite never builds the Better Auth
// stack. It drives the real AgentsController over HTTP, and the minted key through the REAL
// agent-key guard and identity projection, behind a probe at the Anthropic-shaped route.
import {
  Controller,
  Injectable,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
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
import { AgentApiKeyGuard } from '../../src/auth/agent-key.guard';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import { DatabaseModule } from '../../src/database/database.module';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/auth/auth.config';
import '../../src/database/database.config';

/** The session plane's stand-in: like the real one it leaves every non-`/api` path alone, so
 * `/v1` is guarded by the agent key and nothing else. */
@Injectable()
class TestPrincipalGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    if (!req.path.startsWith('/api')) return true;
    const u = req.headers['x-test-user'];
    if (typeof u === 'string' && u.length > 0) {
      req.principal = userPrincipal(u);
      return true;
    }
    throw new UnauthorizedException();
  }
}

/** Where Claude Code posts, guarded as the real controller is: it answers whom the key is. */
@Controller('v1')
@UseGuards(AgentApiKeyGuard)
class ProbeController {
  @Post('messages')
  messages(@Req() req: AuthedRequest & { agentId?: string }): { agentId: string | null } {
    return { agentId: req.agentId ?? null };
  }
}

interface AgentView {
  id: string;
  harness: string;
  prefix: string;
  bridgeReady: boolean;
  key: string;
  snippet: string;
}

describe('a Claude Code agent end to end (add-bridge-dashboard)', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  const userIds: string[] = [];
  const priorUrl = process.env['BETTER_AUTH_URL'];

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
  const create = (user: string, harness: string) =>
    request(server).post('/api/agents').set('x-test-user', user).send({ name: 'agent', harness });
  const created = async (user: string, harness = 'claude_code'): Promise<AgentView> => {
    const res = await create(user, harness);
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    return res.body as AgentView;
  };
  const list = async (user: string): Promise<AgentView[]> =>
    (await request(server).get('/api/agents').set('x-test-user', user)).body as AgentView[];
  const snippetOf = (agent: AgentView): unknown => JSON.parse(agent.snippet) as unknown;
  const call = (headers: Record<string, string>) =>
    request(server).post('/v1/messages').set(headers).send({});

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['API_KEY_HMAC_SECRET'] = 'd'.repeat(64);
    // The router base URL the snippet is built from is this origin with `/v1`.
    process.env['BETTER_AUTH_URL'] = 'https://router.example';
    pool = new Pool({
      connectionString: loadConfig<{ DATABASE_URL: string }>().DATABASE_URL,
      max: 3,
    });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule],
      controllers: [AgentsController, ProbeController],
      providers: [AgentApiKeyGuard, { provide: APP_GUARD, useClass: TestPrincipalGuard }],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init(); // runs migrations
    server = app.getHttpServer();
  }, 60_000);

  afterAll(async () => {
    if (priorUrl === undefined) delete process.env['BETTER_AUTH_URL'];
    else process.env['BETTER_AUTH_URL'] = priorUrl;
    if (userIds.length > 0) {
      await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [userIds]);
    }
    await app.close();
    await pool.end();
  });

  it('returns the shown-once key and a settings snippet that names the origin and the key only', async () => {
    const user = await seedUser('create');
    const agent = await created(user);

    expect(agent.key).toMatch(/^poly_/);
    expect(snippetOf(agent)).toStrictEqual({
      env: { ANTHROPIC_BASE_URL: 'https://router.example', ANTHROPIC_AUTH_TOKEN: agent.key },
    });
    expect(agent.snippet).not.toMatch(/ANTHROPIC_MODEL|ANTHROPIC_API_KEY/);
    const listed = (await list(user)).find((a) => a.id === agent.id)!;
    expect(listed.harness).toBe('claude_code');
    // Shown once: the list carries neither the key nor a snippet.
    expect(listed).not.toHaveProperty('key');
    expect(listed).not.toHaveProperty('snippet');
  });

  it('authenticates /v1/messages with the key as a bearer token and as x-api-key', async () => {
    const user = await seedUser('auth');
    const agent = await created(user);

    for (const headers of [{ Authorization: `Bearer ${agent.key}` }, { 'x-api-key': agent.key }]) {
      const res = await call(headers);
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ agentId: agent.id });
    }
    expect((await call({ 'x-api-key': `${agent.key}x` })).status).toBe(401);
    expect((await call({})).status).toBe(401);
  });

  it('rotates into the same snippet shape for the new key, keeping bridge readiness', async () => {
    const user = await seedUser('rotate');
    const agent = await created(user);
    await request(server)
      .patch(`/api/agents/${agent.id}`)
      .set('x-test-user', user)
      .send({ bridgeReady: true })
      .expect(200);

    const res = await request(server)
      .post(`/api/agents/${agent.id}/rotate-key`)
      .set('x-test-user', user);

    expect(res.status).toBe(201);
    const rotated = res.body as AgentView;
    expect(rotated.key).not.toBe(agent.key);
    expect(rotated.bridgeReady).toBe(true);
    expect(rotated.harness).toBe('claude_code');
    expect(snippetOf(rotated)).toStrictEqual({
      env: { ANTHROPIC_BASE_URL: 'https://router.example', ANTHROPIC_AUTH_TOKEN: rotated.key },
    });
    expect((await call({ Authorization: `Bearer ${rotated.key}` })).status).toBe(201);
    expect((await call({ Authorization: `Bearer ${agent.key}` })).status).toBe(401);
  });

  it('leaves earlier agents and the PATCH surface as they were', async () => {
    const user = await seedUser('existing');
    const earlier = await created(user, 'anthropic_sdk');
    expect(earlier.snippet).toContain('anthropic.Anthropic(');

    // PATCH admits only `bridgeReady` and `modelListing`: the harness cannot be changed.
    const patched = await request(server)
      .patch(`/api/agents/${earlier.id}`)
      .set('x-test-user', user)
      .send({ bridgeReady: true });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ bridgeReady: true, harness: 'anthropic_sdk' });
    for (const body of [
      { bridgeReady: true, harness: 'claude_code' },
      { harness: 'claude_code' },
    ]) {
      const res = await request(server)
        .patch(`/api/agents/${earlier.id}`)
        .set('x-test-user', user)
        .send(body);
      expect(res.status).toBe(400);
    }
    expect((await list(user)).find((a) => a.id === earlier.id)!.harness).toBe('anthropic_sdk');

    // An unknown harness is still refused, and writes no agent.
    for (const harness of ['claude-code', 'claude', '']) {
      expect((await create(user, harness)).status).toBe(400);
    }
    expect((await list(user)).map((a) => a.id)).toEqual([earlier.id]);
  });
});
