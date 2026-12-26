// The PRODUCTION wiring of the sticky hold (add-sticky-auto-routing). `ProxyService` takes the
// store `@Optional()`, and the behaviour suite hand-wires it, so only a boot of the real
// `AppModule` shows that a deployed instance actually holds anything.
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from '@polyrouter/shared';
import { PERSISTENCE_PORT, userPrincipal, type PersistencePort } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { AUTH_INSTANCE } from '../../src/auth/auth.tokens';
import { LogWriter } from '../../src/recording/log-writer';
import { StickyRoutingStore } from '../../src/proxy/sticky/sticky-routing.store';
import { COMPOSE_HINT } from '../tenancy/harness';
import { startStubUpstream, type StubUpstream } from './stub-upstream';

const HMAC = 'a'.repeat(64);

describe('sticky auto routing production wiring', () => {
  let app: NestExpressApplication | undefined;
  let pool: Pool;
  let stub: StubUpstream;
  let userId: string | undefined;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    process.env['API_KEY_HMAC_SECRET'] = HMAC;
    process.env['BETTER_AUTH_SECRET'] = 'b'.repeat(64);
    process.env['ROUTING_AUTO_LAYERS'] = 'structural';
    delete process.env['ROUTING_AUTO_STICKY'];
    stub = await startStubUpstream();
    pool = new Pool({
      connectionString: loadConfig<{ DATABASE_URL: string }>().DATABASE_URL,
      max: 1,
    });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    // The session plane is stubbed: Better Auth is ESM-only (see scripts/e2e.mjs) and no
    // request here uses it.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_INSTANCE)
      .useValue({})
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init();
  }, 60_000);

  afterAll(async () => {
    if (userId !== undefined) await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
    if (app !== undefined) await app.close();
    await pool.end();
    await stub.close();
  });

  it('holds the second turn of a conversation on the real module graph', async () => {
    userId = (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'wiring', $1, true) RETURNING id`,
        [`wiring-${String(Date.now())}@sticky.test`],
      )
    ).rows[0]!.id;
    const principal = userPrincipal(userId);
    const port = app!.get<PersistencePort>(PERSISTENCE_PORT);
    const provider = await port.providers.insert(principal, {
      name: 'stub',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: stub.url,
    });
    const model = await port.models.createForProvider(principal, provider.id, {
      externalModelId: 'gpt-4o',
    });
    await port.ensureDefaultTier(principal);
    const tier = (await port.tiers.list(principal)).find((t) => t.key === 'default')!;
    await port.routingEntries.replaceForTier(principal, tier.id, [model!.id]);
    await port.routingSettings.upsert(principal, {
      structuralEnabled: true,
      cascadeEnabled: false,
      stickyEnabled: true,
    });
    const minted = mintAgentKey(HMAC);
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES (gen_random_uuid(), $1, 'a', $2, $3, 'curl')`,
      [userId, minted.hash, minted.prefix],
    );
    expect(await app!.get(StickyRoutingStore).waitReady()).toBe(true);

    const opening = { role: 'user', content: 'hello there' };
    const send = async (messages: unknown[]): Promise<void> => {
      await request(app!.getHttpServer() as App)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${minted.key}`)
        .send({ model: 'auto', messages })
        .expect(200);
      await app!.get(LogWriter).flush();
      await new Promise((r) => setTimeout(r, 25)); // the pin write is fire-and-forget
    };
    await send([opening]);
    await send([opening, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'more' }]);

    const rows = await pool.query<{ layer: string }>(
      `SELECT decision_layer AS layer FROM request_log WHERE owner_user_id = $1 ORDER BY created_at`,
      [userId],
    );
    expect(rows.rows.map((r) => r.layer)).toEqual(['default', 'sticky']);
  });
});
