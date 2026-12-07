// Provider-management HTTP + real-adapter e2e. Uses a stub principal guard
// (reads `x-test-user`) instead of the session plane, so this file never imports
// better-auth — keeping it clear of auth.e2e's single-ESM-import constraint.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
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
  POLYROUTER_USER_AGENT,
  decryptSecret,
  encryptSecret,
  parseCredentialEnvelope,
  serializePlainCredential,
  userPrincipal,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import { createProviderAdapter, type PlanCooldownStore } from '@polyrouter/data-plane';
import type { ConnectionResult, ProviderAdapter, ProviderModelInfo } from '@polyrouter/data-plane';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { configureApp } from '../../src/app.setup';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import {
  PROVIDER_ADAPTER_FACTORY,
  ProvidersService,
  type ProviderAdapterFactory,
} from '../../src/providers/providers.service';
import { ProvidersModule } from '../../src/providers/providers.module';
import { PLAN_COOLDOWN_STORE } from '../../src/plan-cooldown/plan-cooldown.module';
import { OAUTH_PRESET_LOOKUP } from '../../src/subscription-oauth/subscription-oauth.service';
import { CLAUDE_PRESET, type OauthPreset } from '../../src/subscription-oauth/presets';
import {
  KIMI_CODE_PRESET,
  MINIMAX_M_PLAN_PRESET,
  OPENCODE_GO_PRESET,
  ZAI_CODING_PLAN_PRESET,
  type KeyPreset,
  type KeyPresetRegion,
} from '../../src/subscription-presets/key-presets';
import { uniqueEmail } from '../auth/auth-harness';
import { COMPOSE_HINT } from '../tenancy/harness';
import { loadProvidersConfig, resolveCredentialKey } from '../../src/providers/providers.config';
import '../../src/database/database.config';

const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;

/** Stub the session plane: `x-test-user: <id>` becomes the principal. */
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

let nextTest: () => ConnectionResult = () => ({ ok: true, models: 0 });
let nextModels: () => ProviderModelInfo[] = () => [];
const fakeFactory: ProviderAdapterFactory = (() =>
  ({
    protocol: 'openai_compatible',
    chat: () => Promise.reject(new Error('n/a')),
    chatStream: async function* () {
      /* n/a */
    },
    testConnection: () => Promise.resolve(nextTest()),
    listModels: () => Promise.resolve(nextModels()),
  }) as unknown as ProviderAdapter) as unknown as ProviderAdapterFactory;

const CUSTOM = {
  name: 'p',
  kind: 'custom',
  protocol: 'openai_compatible',
  baseUrl: 'https://1.1.1.1/v1',
};

// allow-preset-client-identity (design D11): a registry fixture that declares an identity,
// pinned to a literal public IP so a credential-supplying PATCH still passes the SSRF gate.
const STUB_IDENTITY_PRESET: OauthPreset = {
  ...CLAUDE_PRESET,
  id: 'stub-identity',
  displayName: 'Stub identity',
  baseUrl: 'https://1.1.1.1/',
  protocol: 'openai_compatible',
  clientIdentity: {
    label: 'Fixture Client',
    apiHeaders: { 'User-Agent': 'fixture-client/1.0', 'X-Fixture-Client': 'polyrouter-test' },
    tokenHeaders: { 'User-Agent': 'fixture-auth/1.0' },
  },
  enabled: true,
};

describe('provider management', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let alice: string;
  let bob: string;
  let stub: http.Server;
  let stubPort: number;
  /** One entry per `/models` request the stub served: the raw `user-agent` header
   * values it received, in any case (add-honest-user-agent). */
  let stubUserAgents: string[][] = [];

  const mkUser = async (): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'u', $1, false) RETURNING id`,
        [uniqueEmail('prov')],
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
    stub = http.createServer((req, res) => {
      if (req.url?.endsWith('/models')) {
        stubUserAgents.push(
          req.rawHeaders.filter(
            (_v, i) => i % 2 === 1 && /^user-agent$/i.test(req.rawHeaders[i - 1]!),
          ),
        );
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'stub-a' }, { id: 'stub-b' }] }));
      } else {
        res.writeHead(404).end('{}');
      }
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
    stubPort = (stub.address() as AddressInfo).port;

    const moduleRef = await Test.createTestingModule({
      imports: [ProvidersModule],
      providers: [{ provide: APP_GUARD, useClass: TestPrincipalGuard }],
    })
      .overrideProvider(PROVIDER_ADAPTER_FACTORY)
      .useValue(fakeFactory)
      .overrideProvider(OAUTH_PRESET_LOOKUP)
      .useValue({
        find: (id: string) =>
          id === STUB_IDENTITY_PRESET.id
            ? STUB_IDENTITY_PRESET
            : id === CLAUDE_PRESET.id
              ? CLAUDE_PRESET
              : undefined,
        list: () => [STUB_IDENTITY_PRESET, CLAUDE_PRESET],
      })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init();
    server = app.getHttpServer();
    alice = await mkUser();
    bob = await mkUser();
  }, 60_000);

  afterAll(async () => {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[alice, bob]]);
    await app.close();
    await pool.end();
    stub.close();
  });

  /** Catalog keys the capability tests seed. `model_price` is GLOBAL and
   * append-only (no owner, no delete through the port), so unlike providers it
   * does not fall out with the tenant — it is cleared here explicitly, or the
   * next run collides on `(model_key, valid_from)`. */
  const TEST_CATALOG_KEYS = [
    'openrouter:openai/cap-exact',
    'anthropic:cap-native',
    'openrouter:vendor/contested',
  ];

  beforeEach(async () => {
    await pool.query('DELETE FROM provider WHERE owner_user_id = ANY($1)', [[alice, bob]]);
    await pool.query('DELETE FROM model_price WHERE model_key = ANY($1)', [TEST_CATALOG_KEYS]);
    nextTest = () => ({ ok: true, models: 0 });
    nextModels = () => [];
    stubUserAgents = [];
  });

  /** Direct-construction helper for the in-process service tests: passthrough lock
   * facilities + a plain-unwrap oauth stub (no OAuth envelopes are minted here). */
  function mkSvc(
    port: PersistencePort,
    f: ProviderAdapterFactory,
    rt: { key: string; mode: 'selfhosted' | 'cloud' },
  ): ProvidersService {
    const facilities = {
      withAdvisoryLock: (_k: number, fn: (tx: PersistencePort) => Promise<unknown>) => fn(port),
    } as unknown as import('@polyrouter/shared/server').PersistenceFacilities;
    const oauth = {
      presetFor: () => undefined,
      resolveCredential: () => Promise.reject(new Error('not used in this test')),
      availableClientIdentity: () => null,
      identityBindingFor: () => undefined,
    } as unknown as import('../../src/subscription-oauth/subscription-oauth.service').SubscriptionOauthService;
    return new ProvidersService(port, facilities, f, rt, oauth);
  }

  const asAlice = (): request.Test =>
    request(server).post('/api/providers').set('x-test-user', alice);

  it('encrypts the credential at rest; never returns it', async () => {
    const res = await asAlice().send({ ...CUSTOM, credential: 'sk-secret-e2e' });
    expect(res.status).toBe(201);
    expect(res.body.hasCredential).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('sk-secret-e2e');
    const rows = await pool.query<{ encrypted_credentials: string | null }>(
      'SELECT encrypted_credentials FROM provider WHERE id = $1',
      [res.body.id],
    );
    const stored = rows.rows[0]?.encrypted_credentials ?? '';
    expect(stored).toMatch(/^poly-enc:/);
    expect(stored).not.toContain('sk-secret-e2e');
  });

  // add-provider-health-signals (task 1.4): the list returns the DISPLAYED health
  // — whichever record was recorded last, by revision, never by timestamp — with a
  // fixed label, and never the sequence, the revisions, or the envelope.
  it('exposes displayed health by recording order, with fixed labels and nothing internal', async () => {
    const created = await asAlice().send({ ...CUSTOM, credential: 'sk-health-secret' });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const listOne = async (): Promise<Record<string, unknown>> => {
      const res = await request(server).get('/api/providers').set('x-test-user', alice);
      const row = (res.body as Array<Record<string, unknown>>).find((p) => p['id'] === id);
      if (!row) throw new Error('provider missing from list');
      return row;
    };
    // A fresh provider: no recorded health.
    expect((await listOne())['health']).toEqual({
      state: 'unknown',
      kind: null,
      message: null,
      source: null,
      at: null,
    });
    // Check recorded FIRST (rev 1, a LATER timestamp), traffic recorded AFTER (rev 2).
    await pool.query(
      `UPDATE provider SET status='error', last_error_kind='auth', status_source='test',
         status_changed_at = now() + interval '1 hour', status_rev=1,
         traffic_state='ok', traffic_at=now(), traffic_seq=123456, traffic_rev=2, health_rev=2
       WHERE id=$1`,
      [id],
    );
    let row = await listOne();
    expect(row['health']).toMatchObject({ state: 'ok', kind: null, source: 'traffic' });
    expect(row['lastErrorKind']).toBe('auth');
    expect(row['lastErrorMessage']).toBe('authentication failed');
    // The check re-recorded after the traffic record wins, despite an older timestamp.
    await pool.query(
      `UPDATE provider SET status_changed_at = now() - interval '1 hour', status_rev=3, health_rev=3
       WHERE id=$1`,
      [id],
    );
    row = await listOne();
    expect(row['health']).toMatchObject({
      state: 'error',
      kind: 'auth',
      message: 'authentication failed',
      source: 'test',
    });
    const body = JSON.stringify(row);
    for (const internal of [
      'trafficSeq',
      'statusRev',
      'trafficRev',
      'healthRev',
      'encryptedCredentials',
    ]) {
      expect(row).not.toHaveProperty(internal);
    }
    expect(body).not.toContain('123456');
    expect(body).not.toContain('sk-health-secret');
    expect(body).not.toContain('poly-enc:');
  });

  it('an edit resets health for the new credential or endpoint; a name-only edit does not', async () => {
    const created = await asAlice().send({ ...CUSTOM, credential: 'sk-edit-1' });
    const id = created.body.id as string;
    const seed = (): Promise<unknown> =>
      pool.query(
        `UPDATE provider SET status='error', last_error_kind='auth', status_source='test',
           status_changed_at=now(), status_rev=1, traffic_state='failing', traffic_error_kind='auth',
           traffic_at=now(), traffic_seq=10, traffic_rev=2, health_rev=2 WHERE id=$1`,
        [id],
      );
    const health = async (): Promise<Record<string, unknown>> =>
      (
        await pool.query<Record<string, unknown>>(
          `SELECT status, last_error_kind, status_source, traffic_state, traffic_seq, health_rev
             FROM provider WHERE id=$1`,
          [id],
        )
      ).rows[0]!;
    const patch = (body: Record<string, unknown>): request.Test =>
      request(server).patch(`/api/providers/${id}`).set('x-test-user', alice).send(body);

    await seed();
    expect((await patch({ name: 'renamed' })).status).toBe(200);
    expect(await health()).toMatchObject({
      status: 'error',
      traffic_state: 'failing',
      health_rev: '2',
    });

    for (const body of [{ credential: 'sk-edit-2' }, { baseUrl: 'https://1.0.0.1/v1' }]) {
      await seed();
      const res = await patch(body);
      expect(res.status).toBe(200);
      expect(await health()).toMatchObject({
        status: 'unknown',
        last_error_kind: null,
        status_source: 'edit',
        traffic_state: null,
        traffic_seq: null,
        health_rev: '3',
      });
      expect(res.body.health).toMatchObject({ state: 'unknown', source: 'edit' });
    }
  });

  it('rejects a private/metadata or userinfo base_url with 422', async () => {
    for (const baseUrl of [
      'http://169.254.169.254/v1',
      'http://10.0.0.1/v1',
      'https://user:tok@1.1.1.1/v1',
    ]) {
      expect((await asAlice().send({ ...CUSTOM, baseUrl })).status).toBe(422);
    }
  });

  // The suite runs self-hosted: the body's `message` is what the dashboard toast shows.
  it('says why a base_url was refused', async () => {
    const res = await asAlice().send({ ...CUSTOM, baseUrl: 'https://10.0.0.1/v1' });
    expect(res.status).toBe(422);
    expect(res.body.message).toBe(
      'base_url failed SSRF validation: 10.0.0.1 is not a public address',
    );
  });

  it('accepts a local loopback provider under self-host', async () => {
    const res = await asAlice().send({
      name: 'ollama',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:11434',
    });
    expect(res.status).toBe(201);
    expect(res.body.kind).toBe('local');
  });

  it('accepts the canonical TLD-less local host (A-42), still SSRF-gated for non-local', async () => {
    // `localhost` is a single-label host that the old `@IsUrl` require_tld rejected
    // outright (a 400 shape error) — the canonical Ollama URL. It must now pass the
    // shape check and be accepted for a local provider under self-host.
    const ok = await asAlice().send({
      name: 'ollama-host',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: 'http://localhost:11434',
    });
    expect(ok.status).toBe(201);
    expect(ok.body.kind).toBe('local');
    // The address decision still belongs to the SSRF gate: the same TLD-less
    // loopback host for a `custom` provider is rejected (loopback is local-only).
    const gated = await asAlice().send({
      ...CUSTOM,
      baseUrl: 'http://localhost:11434',
      credential: 'k',
    });
    expect(gated.status).toBe(422);
  });

  // fix-4xx-error-taxonomy. The Responses / subscription-OAuth contracts said
  // "401/403 → auth". A 403 is now a typed `permission` failure: still never masked
  // as healthy, still sets the provider to error — but it does NOT imply the
  // credential needs reauthorizing, because the credential is valid.
  it('a 403 probe surfaces permission — errored, sanitized, and not a reauthorize prompt', async () => {
    const created = await asAlice().send({ ...CUSTOM, credential: 'sk-perm-e2e' });
    nextTest = () => ({
      ok: false,
      kind: 'permission',
      message: 'your key may not use this model',
    });
    const res = await request(server)
      .post(`/api/providers/${created.body.id}/test-connection`)
      .set('x-test-user', alice);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    // the operator gets a label of its own, never the generic fallback and never
    // wording that sends them to rotate a working key
    expect(String(res.body.message)).toBe('permission denied for this model or region');
    expect(String(res.body.message)).not.toMatch(/authentication failed/i);
    expect(JSON.stringify(res.body)).not.toContain('sk-perm-e2e');
    const after = await request(server)
      .get(`/api/providers/${created.body.id}`)
      .set('x-test-user', alice);
    expect(after.body.status).toBe('error'); // never masked as healthy
    // the reauthorize affordance is driven by the DURABLE credential condition,
    // which a permission denial must not set
    expect(after.body.credentialError ?? null).not.toBe('reauthorize_required');
  });

  it('a 401 probe still surfaces auth', async () => {
    const created = await asAlice().send({ ...CUSTOM, credential: 'sk-auth-e2e' });
    nextTest = () => ({ ok: false, kind: 'auth', message: 'invalid key' });
    const res = await request(server)
      .post(`/api/providers/${created.body.id}/test-connection`)
      .set('x-test-user', alice);
    expect(res.body.ok).toBe(false);
    expect(String(res.body.message)).toBe('authentication failed');
  });

  it('test-connection sets status and stays sanitized on a reflected-credential failure', async () => {
    const created = await asAlice().send({ ...CUSTOM, credential: 'sk-reflect-e2e' });
    nextTest = () => ({ ok: false, kind: 'bad_request', message: 'upstream said sk-reflect-e2e' });
    const res = await request(server)
      .post(`/api/providers/${created.body.id}/test-connection`)
      .set('x-test-user', alice);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('sk-reflect-e2e');
    const after = await request(server)
      .get(`/api/providers/${created.body.id}`)
      .set('x-test-user', alice);
    expect(after.body.status).toBe('error');
  });

  it('sync-models creates models with null prices; delete cascades them', async () => {
    const created = await asAlice().send({ ...CUSTOM, credential: 'k' });
    nextModels = () => [{ id: 'm1', displayName: 'M1' }, { id: 'm1' }, { id: 'm2' }];
    const sync = await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice);
    expect(sync.body.synced).toBe(2);

    const models = await request(server).get('/api/models').set('x-test-user', alice);
    expect(models.body).toHaveLength(2);
    expect(models.body.every((m: { isFree: boolean }) => m.isFree === false)).toBe(true);

    await request(server)
      .delete(`/api/providers/${created.body.id}`)
      .set('x-test-user', alice)
      .expect(200);
    expect((await request(server).get('/api/models').set('x-test-user', alice)).body).toHaveLength(
      0,
    );
  });

  // --- add-provider-price-sync-and-edit: provider-listed price as a DISPLAY estimate ---

  const OR = {
    name: 'openrouter',
    kind: 'api_key',
    protocol: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
  };
  const listModelsFor = (user: string): request.Test =>
    request(server).get('/api/models').set('x-test-user', user);

  it('captures a provider-listed price as a display estimate, never as catalog/billing data', async () => {
    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [
      { id: 'moonshotai/kimi-listed-probe', pricing: { inputPricePer1m: 3, outputPricePer1m: 15 } },
    ];
    const sync = await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice);
    expect(sync.body.synced).toBe(1);
    expect(sync.body.pricesCaptured).toBe(1);

    const list = await listModelsFor(alice);
    const model = list.body.find(
      (m: { externalModelId: string }) => m.externalModelId === 'moonshotai/kimi-listed-probe',
    );
    // Effective price is the LISTED estimate, flagged; billing columns stay null.
    expect(model.effectivePrice).toMatchObject({
      inputPricePer1m: 3,
      outputPricePer1m: 15,
      source: 'listed',
      estimated: true,
    });
    expect(model.inputPricePer1m).toBeNull();
    expect(model.outputPricePer1m).toBeNull();
    // The global catalog is NOT written by a sync (invariant 4): the synced model's
    // derived key has no catalog row (a shared test DB may hold unrelated openrouter rows,
    // so assert the specific key, not a prefix count).
    const cat = await pool.query<{ n: string }>(
      "SELECT count(*)::text n FROM model_price WHERE model_key = 'openrouter:moonshotai/kimi-listed-probe'",
    );
    expect(cat.rows[0]!.n).toBe('0');

    await request(server)
      .delete(`/api/providers/${created.body.id}`)
      .set('x-test-user', alice)
      .expect(200);
  });

  it('a priceless sync captures no estimate (unpriced)', async () => {
    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [{ id: 'vendor/no-price' }];
    await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice)
      .expect(200);
    const list = await listModelsFor(alice);
    const model = list.body.find(
      (m: { externalModelId: string }) => m.externalModelId === 'vendor/no-price',
    );
    expect(model.effectivePrice).toBeNull();
    await request(server).delete(`/api/providers/${created.body.id}`).set('x-test-user', alice);
  });

  it('a later priceless re-sync clears a stale estimate', async () => {
    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [{ id: 'x/model', pricing: { inputPricePer1m: 2, outputPricePer1m: 4 } }];
    await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice);
    // Re-sync: the same model but now with no price → the estimate must be cleared.
    nextModels = () => [{ id: 'x/model' }];
    await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice);
    const list = await listModelsFor(alice);
    expect(list.body[0].effectivePrice).toBeNull();
    await request(server).delete(`/api/providers/${created.body.id}`).set('x-test-user', alice);
  });

  it('a base_url change clears the listed estimates AND the derived classification', async () => {
    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [
      { id: 'y/model:batch', pricing: { inputPricePer1m: 1, outputPricePer1m: 2 } },
    ];
    await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice);
    // Change the endpoint → the estimate captured from the old one must be dropped.
    await request(server)
      .patch(`/api/providers/${created.body.id}`)
      .set('x-test-user', alice)
      .send({ baseUrl: 'https://openrouter.ai/v1' })
      .expect(200);
    const list = await listModelsFor(alice);
    expect(list.body[0].effectivePrice).toBeNull();
    // Both were derived from the old endpoint's family: a retained model must not
    // stay non-routable on a provider now pointed elsewhere
    // (add-model-variant-detection).
    expect(list.body[0].variant).toBeNull();
    // A name-only edit leaves an estimate intact (control).
    await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice);
    await request(server)
      .patch(`/api/providers/${created.body.id}`)
      .set('x-test-user', alice)
      .send({ name: 'renamed' })
      .expect(200);
    const after = await listModelsFor(alice);
    expect(after.body[0].effectivePrice).not.toBeNull();
    // The re-sync also re-derives the classification — which is only possible
    // because `variant` rides the upsert's ON CONFLICT set (a first-insert-only
    // write would have frozen the cleared null forever).
    expect(after.body[0].variant).toBe('batch');
    await request(server).delete(`/api/providers/${created.body.id}`).set('x-test-user', alice);
  });

  // --- add-batch-cache-pricing: the provider-listed cache rates ride the listed price ---

  /** The listed columns straight from Postgres (the API does not expose the cache rates),
   * keyed by external id so a re-sync's rows can be compared to the first sync's. */
  const listedRows = async (providerId: string) =>
    (
      await pool.query<{
        id: string;
        external_model_id: string;
        listed_input_price_per_1m: number | null;
        listed_output_price_per_1m: number | null;
        listed_cache_read_price_per_1m: number | null;
        listed_cache_write_price_per_1m: number | null;
        listed_price_captured_at: Date | null;
      }>(
        `SELECT id, external_model_id, listed_input_price_per_1m, listed_output_price_per_1m,
                listed_cache_read_price_per_1m, listed_cache_write_price_per_1m,
                listed_price_captured_at
           FROM model WHERE provider_id = $1 ORDER BY external_model_id`,
        [providerId],
      )
    ).rows;
  const syncAsAlice = (providerId: string): request.Test =>
    request(server).post(`/api/providers/${providerId}/sync-models`).set('x-test-user', alice);

  it('captures the listed cache rates on the base model and its :batch twin, never in the catalog', async () => {
    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [
      {
        id: 'vendor/cache-probe',
        pricing: {
          inputPricePer1m: 2,
          outputPricePer1m: 10,
          cacheReadPricePer1m: 0.1,
          cacheWritePricePer1m: 2.5,
        },
      },
      {
        id: 'vendor/cache-probe:batch',
        pricing: {
          inputPricePer1m: 1,
          outputPricePer1m: 5,
          cacheReadPricePer1m: 0.05,
          cacheWritePricePer1m: 1.25,
        },
      },
      // Priced but listing no cache rates: both stay null, and the model is still priced.
      { id: 'vendor/no-cache', pricing: { inputPricePer1m: 3, outputPricePer1m: 6 } },
    ];
    const sync = await syncAsAlice(created.body.id);
    expect(sync.body.pricesCaptured).toBe(3);

    const rows = await listedRows(created.body.id);
    const by = (id: string) => rows.find((r) => r.external_model_id === id)!;
    expect(by('vendor/cache-probe')).toMatchObject({
      listed_input_price_per_1m: 2,
      listed_output_price_per_1m: 10,
      listed_cache_read_price_per_1m: 0.1,
      listed_cache_write_price_per_1m: 2.5,
    });
    expect(by('vendor/cache-probe:batch')).toMatchObject({
      listed_input_price_per_1m: 1,
      listed_output_price_per_1m: 5,
      listed_cache_read_price_per_1m: 0.05,
      listed_cache_write_price_per_1m: 1.25,
    });
    expect(by('vendor/no-cache')).toMatchObject({
      listed_input_price_per_1m: 3,
      listed_cache_read_price_per_1m: null,
      listed_cache_write_price_per_1m: null,
    });
    // The global catalog is not written by a sync (invariant 4): none of these keys has a row.
    const cat = await pool.query<{ n: string }>(
      `SELECT count(*)::text n FROM model_price
        WHERE model_key LIKE 'openrouter:vendor/cache-probe%' OR model_key = 'openrouter:vendor/no-cache'`,
    );
    expect(cat.rows[0]!.n).toBe('0');
    await request(server).delete(`/api/providers/${created.body.id}`).set('x-test-user', alice);
  });

  it('a re-sync rewrites the listed cache rates on the EXISTING row, and clears a rate it no longer lists', async () => {
    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [
      {
        id: 'vendor/cache-probe',
        pricing: {
          inputPricePer1m: 2,
          outputPricePer1m: 10,
          cacheReadPricePer1m: 0.1,
          cacheWritePricePer1m: 2.5,
        },
      },
    ];
    await syncAsAlice(created.body.id).expect(200);
    const first = (await listedRows(created.body.id))[0]!;
    expect(first.listed_cache_write_price_per_1m).toBe(2.5);

    // Same model: the price moves, the read rate changes, the write rate is no longer listed.
    // A column written only on INSERT would leave the first sync's values on this row.
    nextModels = () => [
      {
        id: 'vendor/cache-probe',
        pricing: { inputPricePer1m: 3, outputPricePer1m: 12, cacheReadPricePer1m: 0.3 },
      },
    ];
    await syncAsAlice(created.body.id).expect(200);
    const rows = await listedRows(created.body.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(first.id); // the existing row, rewritten
    expect(rows[0]).toMatchObject({
      listed_input_price_per_1m: 3,
      listed_output_price_per_1m: 12,
      listed_cache_read_price_per_1m: 0.3,
      listed_cache_write_price_per_1m: null,
    });

    // A later sync that lists no pricing at all clears the whole estimate.
    nextModels = () => [{ id: 'vendor/cache-probe' }];
    await syncAsAlice(created.body.id).expect(200);
    expect((await listedRows(created.body.id))[0]).toMatchObject({
      listed_input_price_per_1m: null,
      listed_cache_read_price_per_1m: null,
      listed_cache_write_price_per_1m: null,
      listed_price_captured_at: null,
    });
    await request(server).delete(`/api/providers/${created.body.id}`).set('x-test-user', alice);
  });

  it('a PATCH of base_url clears the listed cache rates together with the listed price; a name edit keeps them', async () => {
    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [
      {
        id: 'vendor/cache-probe',
        pricing: {
          inputPricePer1m: 2,
          outputPricePer1m: 10,
          cacheReadPricePer1m: 0.1,
          cacheWritePricePer1m: 2.5,
        },
      },
    ];
    await syncAsAlice(created.body.id).expect(200);
    // Control: a name-only edit leaves the captured rates intact.
    await request(server)
      .patch(`/api/providers/${created.body.id}`)
      .set('x-test-user', alice)
      .send({ name: 'renamed' })
      .expect(200);
    expect((await listedRows(created.body.id))[0]).toMatchObject({
      listed_input_price_per_1m: 2,
      listed_cache_read_price_per_1m: 0.1,
      listed_cache_write_price_per_1m: 2.5,
    });

    await request(server)
      .patch(`/api/providers/${created.body.id}`)
      .set('x-test-user', alice)
      .send({ baseUrl: 'https://openrouter.ai/v1' })
      .expect(200);
    // The rates were captured from the OLD endpoint: all four listed columns clear as one.
    expect((await listedRows(created.body.id))[0]).toMatchObject({
      listed_input_price_per_1m: null,
      listed_output_price_per_1m: null,
      listed_cache_read_price_per_1m: null,
      listed_cache_write_price_per_1m: null,
    });
    await request(server).delete(`/api/providers/${created.body.id}`).set('x-test-user', alice);
  });

  it('the models-list is_free filter uses the effective price', async () => {
    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [
      { id: 'free/one', pricing: { inputPricePer1m: 0, outputPricePer1m: 0, isFree: true } },
      { id: 'paid/one', pricing: { inputPricePer1m: 5, outputPricePer1m: 5 } },
    ];
    await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice);
    const free = await request(server).get('/api/models?isFree=true').set('x-test-user', alice);
    const ids = free.body.map((m: { externalModelId: string }) => m.externalModelId);
    expect(ids).toContain('free/one');
    expect(ids).not.toContain('paid/one');
    await request(server).delete(`/api/providers/${created.body.id}`).set('x-test-user', alice);
  });

  it('resolves capability from the catalog, with provenance, scoped to the tenant', async () => {
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);
    const at = new Date('2020-01-01T00:00:00.000Z');
    // The EXACT channel key describes one model; only the NATIVE-FAMILY key
    // describes the other, so the second must come back marked as an estimate.
    await port.pricing.insertVersion({
      modelKey: 'openrouter:openai/cap-exact',
      inputPricePer1m: 1,
      outputPricePer1m: 2,
      contextWindow: 128_000,
      supportsTools: true,
      supportsVision: false, // an ASSERTED negative
      source: 'manual',
      validFrom: at,
    });
    await port.pricing.insertVersion({
      modelKey: 'anthropic:cap-native',
      inputPricePer1m: 3,
      outputPricePer1m: 4,
      supportsVision: true,
      source: 'manual',
      validFrom: at,
    });

    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [
      { id: 'openai/cap-exact' },
      { id: 'anthropic/cap-native' },
      { id: 'nobody/knows-this' }, // no catalog row at any tier -> unknown
    ];
    await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice);

    const body = (await listModelsFor(alice)).body as Record<string, unknown>[];
    const byExt = new Map(body.map((m) => [m.externalModelId as string, m]));

    const exact = byExt.get('openai/cap-exact')!;
    expect(exact).toMatchObject({ supportsTools: true, supportsVision: false });
    expect(exact).not.toHaveProperty('supportsReasoning'); // the row is silent
    expect(exact).not.toHaveProperty('capabilitiesEstimated');

    const native = byExt.get('anthropic/cap-native')!;
    expect(native).toMatchObject({ supportsVision: true, capabilitiesEstimated: true });

    // No tier describes this one: unknown is ABSENT, never a rendered false.
    const unknown = byExt.get('nobody/knows-this')!;
    expect(unknown).not.toHaveProperty('supportsTools');
    expect(unknown).not.toHaveProperty('supportsVision');

    // Capability filters match the RESOLVED value and never match unknown.
    const toolsYes = await request(server)
      .get('/api/models?supportsTools=true')
      .set('x-test-user', alice);
    const yesIds = toolsYes.body.map((m: { externalModelId: string }) => m.externalModelId);
    expect(yesIds).toEqual(['openai/cap-exact']);
    const visionNo = await request(server)
      .get('/api/models?supportsVision=false')
      .set('x-test-user', alice);
    const noIds = visionNo.body.map((m: { externalModelId: string }) => m.externalModelId);
    expect(noIds).toEqual(['openai/cap-exact']);

    // Tenant scoping is unaffected: the catalog is global, the models are not.
    expect((await listModelsFor(bob)).body).toEqual([]);

    await request(server).delete(`/api/providers/${created.body.id}`).set('x-test-user', alice);
  });

  it('captures a provider capability claim as the ladder LAST tier, never as catalog data', async () => {
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);
    const before = (await port.pricing.listLatest(new Date())).length;

    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [
      {
        id: 'vendor/claimed',
        capabilities: { supportsVision: true, supportsTools: false, contextWindow: 65_536 },
      },
      { id: 'vendor/silent' },
    ];
    await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice);

    const byExt = new Map(
      ((await listModelsFor(alice)).body as Record<string, unknown>[]).map((m) => [
        m.externalModelId as string,
        m,
      ]),
    );
    const claimed = byExt.get('vendor/claimed')!;
    // No catalog row exists for this id at any tier, so the claim is what answers —
    // and because it sits below the exact key, it is ALWAYS marked an estimate.
    expect(claimed).toMatchObject({
      supportsVision: true,
      supportsTools: false,
      contextWindow: 65_536,
      capabilitiesEstimated: true,
    });
    expect(claimed).not.toHaveProperty('supportsReasoning'); // the provider was silent

    // A model the provider says nothing about stays unknown.
    const silent = byExt.get('vendor/silent')!;
    expect(silent).not.toHaveProperty('supportsVision');
    expect(silent).not.toHaveProperty('capabilitiesEstimated');

    // The claim NEVER reaches the global catalog — it is per-provider display data.
    expect((await port.pricing.listLatest(new Date())).length).toBe(before);

    await request(server).delete(`/api/providers/${created.body.id}`).set('x-test-user', alice);
  });

  it('never lets a provider claim override what the catalog states', async () => {
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);
    await port.pricing.insertVersion({
      modelKey: 'openrouter:vendor/contested',
      inputPricePer1m: 1,
      outputPricePer1m: 2,
      supportsVision: false, // the catalog says NO
      source: 'manual',
      validFrom: new Date('2020-01-01T00:00:00.000Z'),
    });
    const created = await asAlice().send({ ...OR, credential: 'k' });
    nextModels = () => [
      { id: 'vendor/contested', capabilities: { supportsVision: true } }, // the provider says YES
    ];
    await request(server)
      .post(`/api/providers/${created.body.id}/sync-models`)
      .set('x-test-user', alice);

    const m = ((await listModelsFor(alice)).body as Record<string, unknown>[]).find(
      (x) => x.externalModelId === 'vendor/contested',
    )!;
    // The catalog wins, and nothing is marked estimated — the exact key answered.
    expect(m.supportsVision).toBe(false);
    expect(m).not.toHaveProperty('capabilitiesEstimated');

    await request(server).delete(`/api/providers/${created.body.id}`).set('x-test-user', alice);
  });

  it('an endpoint change during an in-flight sync does not persist the old endpoint estimate', async () => {
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);
    const principal: Principal = userPrincipal(alice);
    const provider = await port.providers.insert(principal, {
      name: 'race',
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      encryptedCredentials: encryptSecret('k', 'a'.repeat(64)),
    });
    // Adapter whose listModels flips the provider's base_url mid-call (simulating a
    // concurrent PATCH), then returns a price captured from the OLD endpoint.
    const racingFactory: ProviderAdapterFactory = (() =>
      ({
        protocol: 'openai_compatible',
        chat: () => Promise.reject(new Error('n/a')),
        chatStream: async function* () {
          /* n/a */
        },
        testConnection: () => Promise.resolve({ ok: true, models: 0 }),
        listModels: async () => {
          await port.providers.update(principal, provider.id, {
            baseUrl: 'https://openrouter.ai/v1',
          });
          // A `:batch` id so the CLASSIFICATION is exercised too: it would classify
          // on the original (aggregator) endpoint, and must not once it moved.
          return [
            {
              id: 'race/model:batch',
              pricing: { inputPricePer1m: 9, outputPricePer1m: 9 },
              // A capability claim from the OLD endpoint must not attach to the
              // new one either (honest-model-capabilities).
              capabilities: { supportsVision: true, supportsTools: true },
            },
          ];
        },
      }) as unknown as ProviderAdapter) as unknown as ProviderAdapterFactory;
    const svc = mkSvc(port, racingFactory, { key: 'a'.repeat(64), mode: 'selfhosted' });
    const res = await svc.syncModels(principal, provider.id);
    expect(res.ok).toBe(true);
    expect(res.pricesCaptured).toBe(0); // the moved endpoint voids the capture
    const models = await svc.listModels(principal, {});
    const m = models.find((x) => x.externalModelId === 'race/model:batch');
    expect(m?.effectivePrice ?? null).toBeNull();
    // The moved endpoint voids the classification exactly as it voids the price
    // (add-model-variant-detection): both were derived from the old family.
    expect(m?.variant ?? null).toBeNull();
    // …and the capability claim, for the same reason: it is the OLD provider's
    // statement about the OLD provider's models.
    expect(m).not.toHaveProperty('supportsVision');
    expect(m).not.toHaveProperty('supportsTools');
    await port.providers.remove(principal, provider.id);
  });

  it('an endpoint change during an in-flight sync clears the listed cache rates already stored', async () => {
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);
    const principal: Principal = userPrincipal(alice);
    const provider = await port.providers.insert(principal, {
      name: 'race-cache',
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      encryptedCredentials: encryptSecret('k', 'a'.repeat(64)),
    });
    const listing: ProviderModelInfo[] = [
      {
        id: 'race/cache-model',
        pricing: {
          inputPricePer1m: 9,
          outputPricePer1m: 9,
          cacheReadPricePer1m: 0.9,
          cacheWritePricePer1m: 11,
        },
      },
    ];
    const adapterWith = (beforeReturn: () => Promise<unknown>): ProviderAdapterFactory =>
      (() =>
        ({
          protocol: 'openai_compatible',
          chat: () => Promise.reject(new Error('n/a')),
          chatStream: async function* () {
            /* n/a */
          },
          testConnection: () => Promise.resolve({ ok: true, models: 0 }),
          listModels: async () => {
            await beforeReturn();
            return listing;
          },
        }) as unknown as ProviderAdapter) as unknown as ProviderAdapterFactory;
    const rt = { key: 'a'.repeat(64), mode: 'selfhosted' as const };

    // First sync, no race: the rates land on the row.
    const quiet = mkSvc(
      port,
      adapterWith(() => Promise.resolve()),
      rt,
    );
    expect((await quiet.syncModels(principal, provider.id)).pricesCaptured).toBe(1);
    expect((await listedRows(provider.id))[0]).toMatchObject({
      listed_input_price_per_1m: 9,
      listed_cache_read_price_per_1m: 0.9,
      listed_cache_write_price_per_1m: 11,
    });

    // Second sync: the endpoint moves while the (old endpoint's) listing is in flight. The
    // moved endpoint voids the capture, so the EXISTING row's cache rates are cleared with its
    // price rather than refreshed from the old endpoint or left as the first sync wrote them.
    const racing = mkSvc(
      port,
      adapterWith(async () => {
        await port.providers.update(principal, provider.id, {
          baseUrl: 'https://openrouter.ai/v1',
        });
      }),
      rt,
    );
    expect((await racing.syncModels(principal, provider.id)).pricesCaptured).toBe(0);
    expect((await listedRows(provider.id))[0]).toMatchObject({
      listed_input_price_per_1m: null,
      listed_output_price_per_1m: null,
      listed_cache_read_price_per_1m: null,
      listed_cache_write_price_per_1m: null,
    });
    await port.providers.remove(principal, provider.id);
  });

  it('cross-tenant access fails closed (404) and the models list is scoped', async () => {
    const created = await asAlice().send({ ...CUSTOM, credential: 'k' });
    const id = created.body.id;
    const attempts: Array<() => request.Test> = [
      () => request(server).get(`/api/providers/${id}`).set('x-test-user', bob),
      () =>
        request(server).patch(`/api/providers/${id}`).set('x-test-user', bob).send({ name: 'x' }),
      () => request(server).delete(`/api/providers/${id}`).set('x-test-user', bob),
      () => request(server).post(`/api/providers/${id}/sync-models`).set('x-test-user', bob),
    ];
    for (const make of attempts) {
      expect((await make()).status).toBe(404);
    }
    expect(
      (await request(server).get(`/api/providers/${id}`).set('x-test-user', alice)).status,
    ).toBe(200);
    expect((await request(server).get('/api/models').set('x-test-user', bob)).body).toEqual([]);
    expect((await request(server).get('/api/providers').set('x-test-user', bob)).body).toEqual([]);
  });

  it('unauthenticated requests are rejected', async () => {
    expect((await request(server).get('/api/providers')).status).toBe(401);
  });

  it('default wiring: the real adapter connects, syncs, and upserts atomically over a loopback stub', async () => {
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);
    const principal: Principal = userPrincipal(alice);
    const svc = mkSvc(port, createProviderAdapter, { key: 'a'.repeat(64), mode: 'selfhosted' });
    const provider = await port.providers.insert(principal, {
      name: 'stub',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${stubPort}/v1`,
    });
    expect((await svc.testConnection(principal, provider.id)).ok).toBe(true);
    expect((await svc.syncModels(principal, provider.id)).synced).toBe(2);

    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        port.models.upsertForProvider(principal, provider.id, {
          externalModelId: 'shared',
          lastSyncedAt: new Date(),
        }),
      ),
    );
    expect(results.every((r) => r !== null)).toBe(true);
    const shared = (await port.models.listForPrincipal(principal)).filter(
      (m) => m.externalModelId === 'shared',
    );
    expect(shared).toHaveLength(1);
  });

  // add-honest-user-agent: provider management announces polyrouter on the wire,
  // and the User-Agent is not a user-configurable field.
  it('test-connection and sync-models each send exactly one polyrouter User-Agent', async () => {
    const port = app.get<PersistencePort>(PERSISTENCE_PORT);
    const principal: Principal = userPrincipal(alice);
    const svc = mkSvc(port, createProviderAdapter, { key: 'a'.repeat(64), mode: 'selfhosted' });
    const provider = await port.providers.insert(principal, {
      name: 'ua-stub',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${stubPort}/v1`,
    });
    expect((await svc.testConnection(principal, provider.id)).ok).toBe(true);
    const afterTest = stubUserAgents.length;
    expect(afterTest).toBeGreaterThan(0);
    expect((await svc.syncModels(principal, provider.id)).synced).toBe(2);
    expect(stubUserAgents.length).toBeGreaterThan(afterTest);
    for (const seen of stubUserAgents) expect(seen).toEqual([POLYROUTER_USER_AGENT]);
  });

  // add-honest-user-agent + allow-preset-client-identity: no API field names a header or its
  // value. `userAgent`, `clientIdentity` and `extraHeaders` are each refused on create and
  // update with a 400, and nothing is stored.
  it('refuses userAgent, clientIdentity and extraHeaders on create and update with a 400 and stores nothing', async () => {
    const forbidden: Array<[string, unknown]> = [
      ['userAgent', 'evil/1.0'],
      ['clientIdentity', { label: 'evil', apiHeaders: { 'User-Agent': 'evil/1.0' } }],
      ['extraHeaders', { 'User-Agent': 'evil/1.0' }],
    ];
    for (const [field, value] of forbidden) {
      const created = await asAlice().send({ ...CUSTOM, [field]: value });
      expect(created.status).toBe(400);
      expect(JSON.stringify(created.body)).toContain(field);
      const none = await pool.query('SELECT 1 FROM provider WHERE owner_user_id = $1', [alice]);
      expect(none.rowCount).toBe(0);
    }

    const ok = await asAlice().send(CUSTOM);
    expect(ok.status).toBe(201);
    const id = ok.body.id as string;
    for (const [field, value] of forbidden) {
      const before = await pool.query('SELECT * FROM provider WHERE id = $1', [id]);
      const patched = await request(server)
        .patch(`/api/providers/${id}`)
        .set('x-test-user', alice)
        .send({ [field]: value });
      expect(patched.status).toBe(400);
      expect(JSON.stringify(patched.body)).toContain(field);
      const after = await pool.query('SELECT * FROM provider WHERE id = $1', [id]);
      expect(after.rows[0]).toEqual(before.rows[0]);
      expect(JSON.stringify(after.rows[0])).not.toContain('evil/1.0');
    }
  });

  // add-key-subscription-presets 4.1: the preset marker is server-set at connect and never
  // accepted from a client. Whitelist + forbid rejects it on create and update before any write.
  it('refuses keyPreset on create and update with a 400 before any write; ordinary rows list it null', async () => {
    const created = await asAlice().send({ ...CUSTOM, keyPreset: 'zai-coding-plan' });
    expect(created.status).toBe(400);
    expect(JSON.stringify(created.body)).toContain('keyPreset');
    const none = await pool.query('SELECT 1 FROM provider WHERE owner_user_id = $1', [alice]);
    expect(none.rowCount).toBe(0);

    const ok = await asAlice().send(CUSTOM);
    expect(ok.status).toBe(201);
    expect(ok.body.keyPreset).toBeNull();
    const id = ok.body.id as string;
    const before = await pool.query('SELECT * FROM provider WHERE id = $1', [id]);
    const patched = await request(server)
      .patch(`/api/providers/${id}`)
      .set('x-test-user', alice)
      .send({ keyPreset: 'zai-coding-plan' });
    expect(patched.status).toBe(400);
    expect(JSON.stringify(patched.body)).toContain('keyPreset');
    const after = await pool.query('SELECT * FROM provider WHERE id = $1', [id]);
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect(after.rows[0].key_preset).toBeNull();

    const list = await request(server).get('/api/providers').set('x-test-user', alice);
    expect(list.status).toBe(200);
    for (const row of list.body as Array<{ keyPreset: unknown }>) {
      expect(row.keyPreset).toBeNull();
    }
  });

  // ---- add-key-subscription-presets 6.2: a key-preset row's endpoint is pinned ----
  describe('key-preset pinned edits (add-key-subscription-presets)', () => {
    // A literal public IP, so name/key edits pass the SSRF gate with no DNS. The pin rule
    // compares against the ROW's own stored endpoint, so any stored endpoint exercises it.
    const PIN = 'https://1.1.1.1/coding/v1';
    const credentialKey = (): string => {
      const { providers, base } = loadProvidersConfig();
      return resolveCredentialKey(providers, base);
    };
    const patch = (id: string, body: Record<string, unknown>): request.Test =>
      request(server).patch(`/api/providers/${id}`).set('x-test-user', alice).send(body);
    const dbRow = async (id: string): Promise<Record<string, unknown>> =>
      (await pool.query('SELECT * FROM provider WHERE id = $1', [id])).rows[0] as Record<
        string,
        unknown
      >;
    const storedKey = async (id: string): Promise<string | null> => {
      const env = (await dbRow(id))['encrypted_credentials'] as string | null;
      if (env === null) return null;
      const parsed = parseCredentialEnvelope(decryptSecret(env, credentialKey()));
      if (parsed.kind !== 'plain') throw new Error('expected a plain credential');
      return parsed.value;
    };

    /** A healthy, traffic-recorded key-preset row (Kimi pin shape) with imitation on, so the
     * health reset and the untouched switch are both observable. */
    async function seed(): Promise<string> {
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const row = await port.providers.insert(userPrincipal(alice), {
        name: 'Kimi Code',
        kind: 'subscription',
        protocol: 'openai_compatible',
        baseUrl: PIN,
        keyPreset: 'kimi-code',
        encryptedCredentials: encryptSecret(serializePlainCredential('old-key'), credentialKey()),
        imitateClientIdentity: true,
      });
      await pool.query(
        `UPDATE provider SET status='ok', status_source='test', status_rev=1,
           status_changed_at=now(), traffic_state='ok', traffic_at=now(), traffic_seq=99,
           traffic_rev=2, health_rev=2 WHERE id=$1`,
        [row.id],
      );
      return row.id;
    }

    it.each([
      ['base_url', { baseUrl: 'https://8.8.8.8/coding/v1' }],
      ['protocol', { protocol: 'anthropic_compatible' }],
      ['kind', { kind: 'custom' }],
      ['base_url alongside a name edit', { name: 'x', baseUrl: 'https://8.8.8.8/coding/v1' }],
    ])('drift on %s is a fixed 422 and the row is unchanged', async (_n, body) => {
      const id = await seed();
      const before = await dbRow(id);
      const res = await patch(id, body);
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain(
        'this provider is pinned by its preset — delete it and reconnect to change its endpoint',
      );
      expect(await dbRow(id)).toEqual(before);
    });

    it('re-sending the pinned endpoint is not drift', async () => {
      const id = await seed();
      const res = await patch(id, { baseUrl: PIN, protocol: 'openai_compatible', name: 'same' });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe('same');
    });

    it('a name plus key rotation keeps keyPreset, endpoint and switch, and resets health with source edit', async () => {
      const id = await seed();
      const before = await dbRow(id);
      const res = await patch(id, { name: 'My Kimi', credential: 'new-key' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        name: 'My Kimi',
        keyPreset: 'kimi-code',
        baseUrl: PIN,
        hasCredential: true,
        imitateClientIdentity: true,
      });
      expect(JSON.stringify(res.body)).not.toContain('new-key');
      const after = await dbRow(id);
      expect(after).toMatchObject({
        key_preset: 'kimi-code',
        oauth_preset: null,
        base_url: PIN,
        imitate_client_identity: true,
        status: 'unknown',
        status_source: 'edit',
        traffic_state: null,
        traffic_seq: null,
      });
      expect(Number(after['health_rev'])).toBeGreaterThan(Number(before['health_rev']));
      expect(after['encrypted_credentials']).not.toBe(before['encrypted_credentials']);
      expect(await storedKey(id)).toBe('new-key');
    });

    it('an explicit empty credential clears the key and keeps the marker; the next Test is the missing-credential 422', async () => {
      const id = await seed();
      const res = await patch(id, { credential: '' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        hasCredential: false,
        keyPreset: 'kimi-code',
        baseUrl: PIN,
      });
      expect(await storedKey(id)).toBeNull();
      expect((await dbRow(id))['key_preset']).toBe('kimi-code');
      const test = await request(server)
        .post(`/api/providers/${id}/test-connection`)
        .set('x-test-user', alice);
      expect(test.status).toBe(422);
      expect(JSON.stringify(test.body)).toContain('provider has no credential');
    });

    it('timeout, max-tokens and auto-prune edits succeed and keep the pin', async () => {
      const id = await seed();
      const res = await patch(id, {
        firstByteTimeoutMs: 60_000,
        idleTimeoutMs: 90_000,
        maxTokensSpelling: 'max_tokens',
        autoPruneUnlisted: false,
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        firstByteTimeoutMs: 60_000,
        idleTimeoutMs: 90_000,
        maxTokensSpelling: 'max_tokens',
        autoPruneUnlisted: false,
        keyPreset: 'kimi-code',
        baseUrl: PIN,
      });
      // None of these changes the incarnation, so health is kept.
      expect((await dbRow(id))['status']).toBe('ok');
    });
  });

  // ---- allow-preset-client-identity: the identity-imitation switch ----
  describe('identity-imitation switch (allow-preset-client-identity)', () => {
    const patch = (id: string, body: Record<string, unknown>, as = alice): request.Test =>
      request(server).patch(`/api/providers/${id}`).set('x-test-user', as).send(body);
    const getOne = (id: string, as = alice): request.Test =>
      request(server).get(`/api/providers/${id}`).set('x-test-user', as);

    /** A subscription row bound to a registry preset, inserted straight through the port. */
    async function seedPresetRow(
      presetId: string,
      over: { baseUrl: string; protocol: 'openai_compatible' | 'anthropic_compatible' },
      owner = alice,
    ): Promise<string> {
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const row = await port.providers.insert(userPrincipal(owner), {
        name: `seed-${presetId}`,
        kind: 'subscription',
        protocol: over.protocol,
        baseUrl: over.baseUrl,
        oauthPreset: presetId,
        status: 'ok',
        statusSource: 'test',
      });
      return row.id;
    }
    const seedIdentity = (owner = alice): Promise<string> =>
      seedPresetRow(
        'stub-identity',
        { baseUrl: STUB_IDENTITY_PRESET.baseUrl, protocol: 'openai_compatible' },
        owner,
      );

    it('defaults to off, and a created or listed provider shows the switch and no identity', async () => {
      const created = await asAlice().send(CUSTOM);
      expect(created.status).toBe(201);
      expect(created.body.imitateClientIdentity).toBe(false);
      expect(created.body.clientIdentity).toBeNull();
      const id = await seedIdentity();
      const read = await getOne(id);
      expect(read.body.imitateClientIdentity).toBe(false);
      expect(read.body.clientIdentity).toEqual({ label: 'Fixture Client' });
      // The header names and values never reach the wire view.
      expect(JSON.stringify(read.body)).not.toMatch(/fixture-client|X-Fixture-Client|fixture-auth/);
      const col = await pool.query('SELECT imitate_client_identity FROM provider WHERE id = $1', [
        id,
      ]);
      expect(col.rows[0].imitate_client_identity).toBe(false);
    });

    it('true then false round-trips; omitting the field preserves it; health is unchanged', async () => {
      const id = await seedIdentity();
      const before = await getOne(id);
      const dbBefore = await pool.query(
        'SELECT status, status_source, status_changed_at, health_rev, traffic_state FROM provider WHERE id = $1',
        [id],
      );

      const on = await patch(id, { imitateClientIdentity: true });
      expect(on.status).toBe(200);
      expect(on.body.imitateClientIdentity).toBe(true);
      expect(on.body.clientIdentity).toEqual({ label: 'Fixture Client' });
      expect(on.body.health).toEqual(before.body.health);
      expect(
        (
          await pool.query(
            'SELECT status, status_source, status_changed_at, health_rev, traffic_state FROM provider WHERE id = $1',
            [id],
          )
        ).rows[0],
      ).toEqual(dbBefore.rows[0]);

      const renamed = await patch(id, { name: 'renamed' });
      expect(renamed.status).toBe(200);
      expect(renamed.body.imitateClientIdentity).toBe(true);

      const off = await patch(id, { imitateClientIdentity: false });
      expect(off.status).toBe(200);
      expect(off.body.imitateClientIdentity).toBe(false);
      expect((await getOne(id)).body.imitateClientIdentity).toBe(false);
    });

    it('null is a 400 and the provider is unchanged', async () => {
      const id = await seedIdentity();
      await patch(id, { imitateClientIdentity: true });
      const res = await patch(id, { imitateClientIdentity: null });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('imitateClientIdentity');
      expect((await getOne(id)).body.imitateClientIdentity).toBe(true);
    });

    it('true on a Claude-preset, a pasted-credential subscription or an api_key provider is a 422; false succeeds', async () => {
      const claude = await seedPresetRow('claude', {
        baseUrl: CLAUDE_PRESET.baseUrl,
        protocol: 'anthropic_compatible',
      });
      const pasted = await (async () => {
        const port = app.get<PersistencePort>(PERSISTENCE_PORT);
        return (
          await port.providers.insert(userPrincipal(alice), {
            name: 'pasted-sub',
            kind: 'subscription',
            protocol: 'openai_compatible',
            baseUrl: STUB_IDENTITY_PRESET.baseUrl,
          })
        ).id;
      })();
      const apiKey = await asAlice().send({
        name: 'k',
        kind: 'api_key',
        protocol: 'openai_compatible',
        baseUrl: 'https://1.1.1.1/v1',
        credential: 'sk-test',
      });
      expect(apiKey.status).toBe(201);
      for (const id of [claude, pasted, apiKey.body.id as string]) {
        const res = await patch(id, { imitateClientIdentity: true });
        expect(res.status).toBe(422);
        const col = await pool.query('SELECT imitate_client_identity FROM provider WHERE id = $1', [
          id,
        ]);
        expect(col.rows[0].imitate_client_identity).toBe(false);
        expect((await patch(id, { imitateClientIdentity: false })).status).toBe(200);
      }
    });

    it('create rejects the field with a 400 and creates nothing', async () => {
      const res = await asAlice().send({ ...CUSTOM, imitateClientIdentity: true });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('imitateClientIdentity');
      const none = await pool.query('SELECT 1 FROM provider WHERE owner_user_id = $1', [alice]);
      expect(none.rowCount).toBe(0);
    });

    it('a credential-supplying PATCH drops the preset binding and clears the switch', async () => {
      const id = await seedIdentity();
      expect((await patch(id, { imitateClientIdentity: true })).status).toBe(200);
      const converted = await patch(id, { credential: 'pasted-key' });
      expect(converted.status).toBe(200);
      expect(converted.body.oauthPreset).toBeNull();
      expect(converted.body.imitateClientIdentity).toBe(false);
      expect(converted.body.clientIdentity).toBeNull();
      const col = await pool.query(
        'SELECT imitate_client_identity, oauth_preset FROM provider WHERE id = $1',
        [id],
      );
      expect(col.rows[0]).toEqual({ imitate_client_identity: false, oauth_preset: null });
    });

    it('a PATCH carrying true and a credential together is a 422 and changes nothing', async () => {
      const id = await seedIdentity();
      const res = await patch(id, { imitateClientIdentity: true, credential: 'pasted-key' });
      expect(res.status).toBe(422);
      const col = await pool.query(
        'SELECT imitate_client_identity, oauth_preset FROM provider WHERE id = $1',
        [id],
      );
      expect(col.rows[0]).toEqual({
        imitate_client_identity: false,
        oauth_preset: 'stub-identity',
      });
    });

    it("another tenant's PATCH is a 404 and changes nothing", async () => {
      const id = await seedIdentity(alice);
      const res = await patch(id, { imitateClientIdentity: true }, bob);
      expect(res.status).toBe(404);
      const col = await pool.query('SELECT imitate_client_identity FROM provider WHERE id = $1', [
        id,
      ]);
      expect(col.rows[0].imitate_client_identity).toBe(false);
    });
  });

  // ---- add-key-subscription-presets 7.2: identity imitation on a key-preset row ----
  describe('key-preset identity imitation (add-key-subscription-presets)', () => {
    // REAL service and the BUNDLED pins: the availability rule reaches a key preset through
    // `identityBindingFor` -> `keyPresetForRow`. A PATCH on a pinned row only RESOLVES its
    // hostname (DNS) through the SSRF gate; nothing here dials a provider.
    const patch = (id: string, body: Record<string, unknown>): request.Test =>
      request(server).patch(`/api/providers/${id}`).set('x-test-user', alice).send(body);
    const dbRow = async (id: string): Promise<Record<string, unknown>> =>
      (await pool.query('SELECT * FROM provider WHERE id = $1', [id])).rows[0] as Record<
        string,
        unknown
      >;

    async function seedKeyRow(
      preset: KeyPreset,
      region: KeyPresetRegion,
      over: { baseUrl?: string } = {},
    ): Promise<string> {
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const { providers, base } = loadProvidersConfig();
      const row = await port.providers.insert(userPrincipal(alice), {
        name: `seed-${preset.id}-${region.id}`,
        kind: 'subscription',
        protocol: region.protocol,
        baseUrl: over.baseUrl ?? region.baseUrl,
        keyPreset: preset.id,
        encryptedCredentials: encryptSecret(
          serializePlainCredential('seed-key'),
          resolveCredentialKey(providers, base),
        ),
        status: 'ok',
        statusSource: 'test',
      });
      return row.id;
    }
    const declaring = [KIMI_CODE_PRESET, ZAI_CODING_PLAN_PRESET].flatMap((preset) =>
      preset.regions.map((region) => ({ preset, region })),
    );
    const nonDeclaring = [OPENCODE_GO_PRESET, MINIMAX_M_PLAN_PRESET].flatMap((preset) =>
      preset.regions.map((region) => ({ preset, region })),
    );

    it.each(declaring.map(({ preset, region }) => [`${preset.id}/${region.id}`, preset, region]))(
      'PATCH { imitateClientIdentity: true } succeeds on a %s row and shows only the label',
      async (_name, preset, region) => {
        const id = await seedKeyRow(preset as KeyPreset, region as KeyPresetRegion);
        const read = await request(server).get(`/api/providers/${id}`).set('x-test-user', alice);
        expect(read.body.imitateClientIdentity).toBe(false);
        expect(read.body.clientIdentity).toEqual({ label: 'Claude Code' });
        const on = await patch(id, { imitateClientIdentity: true });
        expect(on.status).toBe(200);
        expect(on.body).toMatchObject({
          imitateClientIdentity: true,
          clientIdentity: { label: 'Claude Code' },
          keyPreset: (preset as KeyPreset).id,
        });
        // No header name or value ever reaches the wire view.
        expect(JSON.stringify(on.body)).not.toMatch(/claude-code\/|claude-cli|User-Agent/i);
        expect((await dbRow(id))['imitate_client_identity']).toBe(true);
        expect((await patch(id, { imitateClientIdentity: false })).status).toBe(200);
      },
    );

    it.each(
      nonDeclaring.map(({ preset, region }) => [`${preset.id}/${region.id}`, preset, region]),
    )(
      'true on a %s row is a 422 (the preset declares none); false succeeds',
      async (_name, preset, region) => {
        const id = await seedKeyRow(preset as KeyPreset, region as KeyPresetRegion);
        expect(
          (await request(server).get(`/api/providers/${id}`).set('x-test-user', alice)).body
            .clientIdentity,
        ).toBeNull();
        const res = await patch(id, { imitateClientIdentity: true });
        expect(res.status).toBe(422);
        expect((await dbRow(id))['imitate_client_identity']).toBe(false);
        expect((await patch(id, { imitateClientIdentity: false })).status).toBe(200);
      },
    );

    it('true on a drifted Kimi row (stored endpoint no longer a region pin) is a 422', async () => {
      const region = KIMI_CODE_PRESET.regions[0]!;
      // Literal public IP: passes the SSRF gate with no DNS, and is no region's pin.
      const id = await seedKeyRow(KIMI_CODE_PRESET, region, {
        baseUrl: 'https://1.1.1.1/coding/v1',
      });
      const read = await request(server).get(`/api/providers/${id}`).set('x-test-user', alice);
      expect(read.body.clientIdentity).toBeNull();
      const res = await patch(id, { imitateClientIdentity: true });
      expect(res.status).toBe(422);
      expect((await dbRow(id))['imitate_client_identity']).toBe(false);
    });

    it('a key rotation and then an explicit credential clear each keep the switch on and the preset set', async () => {
      const region = KIMI_CODE_PRESET.regions[0]!;
      const id = await seedKeyRow(KIMI_CODE_PRESET, region);
      expect((await patch(id, { imitateClientIdentity: true })).status).toBe(200);

      const rotated = await patch(id, { credential: 'sk-kimi-rotated' });
      expect(rotated.status).toBe(200);
      expect(rotated.body).toMatchObject({
        imitateClientIdentity: true,
        keyPreset: 'kimi-code',
        hasCredential: true,
        clientIdentity: { label: 'Claude Code' },
      });
      expect(await dbRow(id)).toMatchObject({
        imitate_client_identity: true,
        key_preset: 'kimi-code',
        oauth_preset: null,
      });

      const cleared = await patch(id, { credential: '' });
      expect(cleared.status).toBe(200);
      expect(cleared.body).toMatchObject({
        imitateClientIdentity: true,
        keyPreset: 'kimi-code',
        hasCredential: false,
      });
      expect(await dbRow(id)).toMatchObject({
        imitate_client_identity: true,
        key_preset: 'kimi-code',
        encrypted_credentials: null,
      });
    });

    it('true together with a credential on a key-preset row is judged against the kept binding and succeeds', async () => {
      // The OAuth conversion (which drops the binding) never runs for a key-preset row, so the
      // sibling rule "true with a credential is a 422" does not apply: the binding is kept.
      const id = await seedKeyRow(ZAI_CODING_PLAN_PRESET, ZAI_CODING_PLAN_PRESET.regions[0]!);
      const res = await patch(id, { imitateClientIdentity: true, credential: 'zai-new' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ imitateClientIdentity: true, keyPreset: 'zai-coding-plan' });
    });
  });

  // ---- add-subscription-usage-history 5.1: the usage-schedule switch and the Claude refresh ----
  describe('usage-schedule switch (add-subscription-usage-history)', () => {
    // REAL service, the bundled Claude preset and Kimi pins. A PATCH on a pinned row only
    // RESOLVES its hostname (DNS) through the SSRF gate; nothing here dials a provider or a usage
    // endpoint (the refresh field is read from the shared store only).
    const patch = (id: string, body: Record<string, unknown>, as = alice): request.Test =>
      request(server).patch(`/api/providers/${id}`).set('x-test-user', as).send(body);
    const getOne = (id: string, as = alice): request.Test =>
      request(server).get(`/api/providers/${id}`).set('x-test-user', as);
    const column = async (id: string): Promise<boolean> =>
      (
        await pool.query<{ check_plan_usage: boolean }>(
          'SELECT check_plan_usage FROM provider WHERE id = $1',
          [id],
        )
      ).rows[0]!.check_plan_usage;
    const insert = async (
      values: Parameters<PersistencePort['providers']['insert']>[1],
      owner = alice,
    ): Promise<string> =>
      (
        await app
          .get<PersistencePort>(PERSISTENCE_PORT)
          .providers.insert(userPrincipal(owner), values)
      ).id;
    const claudeRow = (owner = alice): Promise<string> =>
      insert(
        {
          name: 'claude-sub',
          kind: 'subscription',
          protocol: CLAUDE_PRESET.protocol,
          baseUrl: CLAUDE_PRESET.baseUrl,
          oauthPreset: CLAUDE_PRESET.id,
        },
        owner,
      );
    const kimiRow = (): Promise<string> => {
      const region = KIMI_CODE_PRESET.regions[0]!;
      return insert({
        name: 'kimi-sub',
        kind: 'subscription',
        protocol: region.protocol,
        baseUrl: region.baseUrl,
        keyPreset: KIMI_CODE_PRESET.id,
        encryptedCredentials: encryptSecret(
          serializePlainCredential('kimi-key'),
          resolveCredentialKey(loadProvidersConfig().providers, loadProvidersConfig().base),
        ),
      });
    };

    it('defaults to on, and the Claude view now offers Refresh usage', async () => {
      const id = await claudeRow();
      const read = await getOne(id);
      expect(read.status).toBe(200);
      expect(read.body.checkPlanUsage).toBe(true);
      expect(read.body.planUsageRefresh).toEqual({ availableAt: null });
      expect(await column(id)).toBe(true);
      // An ordinary created row carries the switch too, inert, and offers no refresh.
      const created = await asAlice().send(CUSTOM);
      expect(created.body.checkPlanUsage).toBe(true);
      expect(created.body.planUsageRefresh).toBeNull();
    });

    it('false then true round-trips on a Claude and a Kimi row; omitting it preserves it', async () => {
      for (const id of [await claudeRow(), await kimiRow()]) {
        const off = await patch(id, { checkPlanUsage: false });
        expect(off.status).toBe(200);
        expect(off.body.checkPlanUsage).toBe(false);
        expect(await column(id)).toBe(false);
        // Refresh usage is still offered while the schedule is off.
        expect(off.body.planUsageRefresh).toEqual({ availableAt: null });
        const renamed = await patch(id, { name: 'renamed' });
        expect(renamed.status).toBe(200);
        expect(renamed.body.checkPlanUsage).toBe(false);
        const on = await patch(id, { checkPlanUsage: true });
        expect(on.body.checkPlanUsage).toBe(true);
        expect(await column(id)).toBe(true);
      }
    });

    it('null is a 400 and nothing changes', async () => {
      const id = await claudeRow();
      await patch(id, { checkPlanUsage: false });
      const res = await patch(id, { checkPlanUsage: null });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('checkPlanUsage');
      expect(await column(id)).toBe(false);
    });

    it('an API-key row, a pasted-credential subscription and a drifted row refuse it with a 422', async () => {
      const apiKey = await asAlice().send({
        name: 'k',
        kind: 'api_key',
        protocol: 'openai_compatible',
        baseUrl: 'https://1.1.1.1/v1',
        credential: 'sk-test',
      });
      expect(apiKey.status).toBe(201);
      const pasted = await insert({
        name: 'pasted-sub',
        kind: 'subscription',
        protocol: CLAUDE_PRESET.protocol,
        baseUrl: CLAUDE_PRESET.baseUrl,
      });
      const drifted = await insert({
        name: 'drifted',
        kind: 'subscription',
        protocol: 'anthropic_compatible',
        baseUrl: 'https://1.1.1.1/',
        oauthPreset: CLAUDE_PRESET.id,
      });
      for (const id of [apiKey.body.id as string, pasted, drifted]) {
        for (const value of [false, true]) {
          const res = await patch(id, { checkPlanUsage: value });
          expect(res.status).toBe(422);
        }
        expect(await column(id)).toBe(true);
        expect((await getOne(id)).body.planUsageRefresh).toBeNull();
      }
    });

    it('create rejects the field with a 400 and creates nothing', async () => {
      const res = await asAlice().send({ ...CUSTOM, checkPlanUsage: false });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('checkPlanUsage');
      const none = await pool.query('SELECT 1 FROM provider WHERE owner_user_id = $1', [alice]);
      expect(none.rowCount).toBe(0);
    });

    it("another tenant's PATCH is a 404 and changes nothing", async () => {
      const id = await claudeRow(alice);
      const res = await patch(id, { checkPlanUsage: false }, bob);
      expect(res.status).toBe(404);
      expect(await column(id)).toBe(true);
      expect((await getOne(id, bob)).status).toBe(404);
    });
  });

  // ---- add-dismissible-terms-risk 2.2 / 2.4: the terms-risk acknowledgment ----
  describe('terms-risk acknowledgment (add-dismissible-terms-risk)', () => {
    // REAL service. Generic rows on a literal public IP, so a PATCH only passes the SSRF gate;
    // nothing here dials a provider.
    const SUB = { ...CUSTOM, name: 'sub', kind: 'subscription', credential: 'sk-sub' };
    const ack = (id: string, as = alice): request.Test =>
      request(server).post(`/api/providers/${id}/terms-risk/acknowledge`).set('x-test-user', as);
    const patch = (id: string, body: Record<string, unknown>): request.Test =>
      request(server).patch(`/api/providers/${id}`).set('x-test-user', alice).send(body);
    const getOne = (id: string): request.Test =>
      request(server).get(`/api/providers/${id}`).set('x-test-user', alice);
    const listed = async (id: string): Promise<Record<string, unknown>> => {
      const res = await request(server).get('/api/providers').set('x-test-user', alice);
      return (res.body as Array<Record<string, unknown>>).find((p) => p['id'] === id)!;
    };
    const row = async (id: string): Promise<Record<string, unknown>> =>
      (await pool.query('SELECT * FROM provider WHERE id = $1', [id])).rows[0] as Record<
        string,
        unknown
      >;

    it('the first acknowledgment is recorded and changes nothing else', async () => {
      const created = await asAlice().send(SUB);
      expect(created.status).toBe(201);
      const id = created.body.id as string;
      expect(created.body.termsRiskAcknowledgedAt).toBeNull();
      const before = await row(id);
      const models = async (): Promise<number> =>
        (
          await pool.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM model WHERE provider_id = $1',
            [id],
          )
        ).rows[0]!.n;
      const modelsBefore = await models();

      const t0 = Date.now();
      const res = await ack(id);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const at = res.body.termsRiskAcknowledgedAt as string;
      expect(typeof at).toBe('string');
      expect(Date.parse(at)).toBeGreaterThanOrEqual(t0 - 1000);
      expect(res.body.id).toBe(id);
      expect(res.body.hasCredential).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain('sk-sub');
      // The same value on the list and on the by-id read.
      expect((await getOne(id)).body.termsRiskAcknowledgedAt).toBe(at);
      expect((await listed(id))['termsRiskAcknowledgedAt']).toBe(at);
      // No other column moved: no health record, revision, switch or credential.
      const after = await row(id);
      expect(after['terms_risk_acknowledged_at']).toBeInstanceOf(Date);
      const { terms_risk_acknowledged_at: _a, ...restAfter } = after;
      const { terms_risk_acknowledged_at: _b, ...restBefore } = before;
      expect(restAfter).toEqual(restBefore);
      expect(await models()).toBe(modelsBefore);
    });

    it('a repeat acknowledgment keeps the first instant', async () => {
      const id = (await asAlice().send(SUB)).body.id as string;
      const first = (await ack(id)).body.termsRiskAcknowledgedAt as string;
      await new Promise((r) => setTimeout(r, 15));
      const again = await ack(id);
      expect(again.status).toBe(200);
      expect(again.body.termsRiskAcknowledgedAt).toBe(first);
      expect((await getOne(id)).body.termsRiskAcknowledgedAt).toBe(first);
    });

    it('a provider that is not a subscription is refused with 422, and nothing is recorded', async () => {
      for (const body of [
        { ...CUSTOM, name: 'api', kind: 'api_key', credential: 'k' },
        { ...CUSTOM, name: 'custom' },
        { ...CUSTOM, name: 'local', kind: 'local', baseUrl: 'http://127.0.0.1:11434/v1' },
      ]) {
        const created = await asAlice().send(body);
        expect(created.status).toBe(201);
        const id = created.body.id as string;
        const res = await ack(id);
        expect(res.status).toBe(422);
        expect((await row(id))['terms_risk_acknowledged_at']).toBeNull();
      }
    });

    it('a missing id is 404', async () => {
      const res = await ack('00000000-0000-0000-0000-000000000000');
      expect(res.status).toBe(404);
    });

    it('a kind change clears the acknowledgment; a rename, a rotation and a timeout keep it', async () => {
      const id = (await asAlice().send(SUB)).body.id as string;
      const at = (await ack(id)).body.termsRiskAcknowledgedAt as string;

      for (const body of [
        { name: 'renamed' },
        { credential: 'sk-rotated' },
        { firstByteTimeoutMs: 90_000 },
        { kind: 'subscription' },
      ]) {
        const res = await patch(id, body);
        expect(res.status).toBe(200);
        expect(res.body.termsRiskAcknowledgedAt).toBe(at);
      }

      const moved = await patch(id, { kind: 'api_key' });
      expect(moved.status).toBe(200);
      expect(moved.body.termsRiskAcknowledgedAt).toBeNull();
      expect((await row(id))['terms_risk_acknowledged_at']).toBeNull();
      const back = await patch(id, { kind: 'subscription' });
      expect(back.body.termsRiskAcknowledgedAt).toBeNull();
    });
  });

  // ---- classify-plan-quota-errors 7.2: the plan cooldown on the provider view and the lift ----
  describe('plan cooldown view and lift (classify-plan-quota-errors)', () => {
    const MINUTE = 60_000;
    const zaiRegion = ZAI_CODING_PLAN_PRESET.regions[0]!;
    const asAliceReq = (t: request.Test): request.Test => t.set('x-test-user', alice);
    const store = (): PlanCooldownStore => app.get<PlanCooldownStore>(PLAN_COOLDOWN_STORE);
    const view = async (id: string): Promise<Record<string, unknown>> =>
      (await asAliceReq(request(server).get(`/api/providers/${id}`))).body as Record<
        string,
        unknown
      >;
    async function seedZai(): Promise<string> {
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const { providers, base } = loadProvidersConfig();
      const row = await port.providers.insert(userPrincipal(alice), {
        name: 'seed-zai',
        kind: 'subscription',
        protocol: zaiRegion.protocol,
        baseUrl: zaiRegion.baseUrl,
        keyPreset: ZAI_CODING_PLAN_PRESET.id,
        encryptedCredentials: encryptSecret(
          serializePlainCredential('seed-key'),
          resolveCredentialKey(providers, base),
        ),
        status: 'ok',
        statusSource: 'test',
      });
      return row.id;
    }

    it('shows a recorded pause, DELETE lifts it with 204, and an unpaused provider also answers 204', async () => {
      const id = await seedZai();
      expect((await view(id))['planCooldown']).toBeNull();
      // Recorded through the SAME injected store the service reads: if the @Optional()
      // injection were missing, the view below could not show it.
      const rec = await store().record(id, { kind: 'quota_exhausted', default: 15 * MINUTE });
      expect((await view(id))['planCooldown']).toEqual({
        kind: 'quota_exhausted',
        until: new Date(rec.until).toISOString(),
        untilSource: 'default',
      });
      const listed = await asAliceReq(request(server).get('/api/providers'));
      expect(
        (listed.body as Array<{ id: string; planCooldown: unknown }>).find((p) => p.id === id)
          ?.planCooldown,
      ).toMatchObject({ kind: 'quota_exhausted' });

      const lifted = await asAliceReq(request(server).delete(`/api/providers/${id}/plan-cooldown`));
      expect(lifted.status).toBe(204);
      expect((await view(id))['planCooldown']).toBeNull();
      expect(await store().check(id)).toBeNull();

      const again = await asAliceReq(request(server).delete(`/api/providers/${id}/plan-cooldown`));
      expect(again.status).toBe(204);
      // An ordinary (dialect-free) provider is also a plain 204.
      const custom = await asAlice().send(CUSTOM);
      expect(
        (
          await asAliceReq(
            request(server).delete(`/api/providers/${custom.body.id as string}/plan-cooldown`),
          )
        ).status,
      ).toBe(204);
      // And an unknown id is a 404.
      expect(
        (
          await asAliceReq(
            request(server).delete(
              '/api/providers/00000000-0000-0000-0000-000000000000/plan-cooldown',
            ),
          )
        ).status,
      ).toBe(404);
    });

    it('a name-only edit keeps the pause; a credential edit lifts it', async () => {
      const id = await seedZai();
      await store().record(id, { kind: 'risk_control', default: 30 * MINUTE });
      const renamed = await asAliceReq(
        request(server).patch(`/api/providers/${id}`).send({ name: 'renamed' }),
      );
      expect(renamed.status).toBe(200);
      expect(renamed.body.planCooldown).toMatchObject({ kind: 'risk_control' });
      expect(await store().check(id)).not.toBeNull();

      const rotated = await asAliceReq(
        request(server).patch(`/api/providers/${id}`).send({ credential: 'zai-rotated' }),
      );
      expect(rotated.status).toBe(200);
      expect(rotated.body.planCooldown).toBeNull();
      expect(await store().check(id)).toBeNull();
    });

    it('a row without a dialect never shows a pause, even with a record under its id', async () => {
      const custom = await asAlice().send(CUSTOM);
      const id = custom.body.id as string;
      await store().record(id, { kind: 'quota_exhausted', default: 15 * MINUTE });
      expect((await view(id))['planCooldown']).toBeNull();
      await store().lift(id);
    });
  });

  // ---- add-live-subscription-models: unlisted models (task 6.1) ----
  describe('unlisted models (add-live-subscription-models)', () => {
    const CUSTOM = {
      name: 'custom',
      kind: 'custom',
      protocol: 'openai_compatible',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
    };
    const sync = (id: string, list: ProviderModelInfo[]): request.Test => {
      nextModels = () => list;
      return request(server).post(`/api/providers/${id}/sync-models`).set('x-test-user', alice);
    };
    type M = { id: string; externalModelId: string; unlistedSince: string | null };
    const modelsOf = async (providerId: string, who = alice): Promise<M[]> =>
      (
        (await request(server).get(`/api/models?providerId=${providerId}`).set('x-test-user', who))
          .body as M[]
      ).sort((x, y) => x.externalModelId.localeCompare(y.externalModelId));
    const byExt = (list: M[], ext: string): M => list.find((m) => m.externalModelId === ext)!;

    it('flags a model the provider stopped listing, keeps the first time, and clears it on return', async () => {
      const { body: p } = await asAlice().send(CUSTOM);
      await sync(p.id, [{ id: 'keep' }, { id: 'retired' }]).expect(200);
      expect((await modelsOf(p.id)).every((m) => m.unlistedSince === null)).toBe(true);

      await sync(p.id, [{ id: 'keep' }]).expect(200);
      const first = byExt(await modelsOf(p.id), 'retired').unlistedSince;
      expect(first).not.toBeNull();
      expect(byExt(await modelsOf(p.id), 'keep').unlistedSince).toBeNull();

      await sync(p.id, [{ id: 'keep' }]).expect(200); // still absent: earliest kept
      expect(byExt(await modelsOf(p.id), 'retired').unlistedSince).toBe(first);

      await sync(p.id, [{ id: 'keep' }, { id: 'retired' }]).expect(200); // back again
      expect(byExt(await modelsOf(p.id), 'retired').unlistedSince).toBeNull();
    });

    it('an empty listing flags nothing', async () => {
      const { body: p } = await asAlice().send(CUSTOM);
      await sync(p.id, [{ id: 'a' }]).expect(200);
      await sync(p.id, []).expect(200);
      expect(byExt(await modelsOf(p.id), 'a').unlistedSince).toBeNull();
    });

    it('a listing made with a replaced credential flags nothing (incarnation guard)', async () => {
      const { body: p } = await asAlice().send(CUSTOM);
      await sync(p.id, [{ id: 'a' }, { id: 'b' }]).expect(200);
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const row = (await port.providers.findById(userPrincipal(alice), p.id))!;
      const stale = { envelope: 'an-older-cipher', baseUrl: row.baseUrl, protocol: row.protocol };
      const applied = await port.models.reconcileListing(
        userPrincipal(alice),
        p.id,
        ['a'],
        new Date(),
        stale,
      );
      expect(applied).toBe(false);
      expect(byExt(await modelsOf(p.id), 'b').unlistedSince).toBeNull();
      // Another tenant can never reconcile alice's provider, even with the right guard.
      const current = {
        envelope: row.encryptedCredentials,
        baseUrl: row.baseUrl,
        protocol: row.protocol,
      };
      expect(
        await port.models.reconcileListing(userPrincipal(bob), p.id, ['a'], new Date(), current),
      ).toBe(false);
      expect(byExt(await modelsOf(p.id), 'b').unlistedSince).toBeNull();
    });

    it('DELETE removes only an unlisted model: 204, 409 while listed, 404 across tenants', async () => {
      const { body: p } = await asAlice().send(CUSTOM);
      await sync(p.id, [{ id: 'keep' }, { id: 'gone' }]).expect(200);
      await sync(p.id, [{ id: 'keep' }]).expect(200);
      const list = await modelsOf(p.id);
      const gone = byExt(list, 'gone');
      const keep = byExt(list, 'keep');

      // Another tenant: 404 whether flagged or not — existence is not disclosed.
      await request(server).delete(`/api/models/${gone.id}`).set('x-test-user', bob).expect(404);
      await request(server).delete(`/api/models/${keep.id}`).set('x-test-user', bob).expect(404);
      // Still listed: 409, nothing changes.
      await request(server).delete(`/api/models/${keep.id}`).set('x-test-user', alice).expect(409);
      // Unlisted: removed.
      await request(server).delete(`/api/models/${gone.id}`).set('x-test-user', alice).expect(204);
      expect((await modelsOf(p.id)).map((m) => m.externalModelId)).toEqual(['keep']);
      await request(server).delete(`/api/models/${gone.id}`).set('x-test-user', alice).expect(404);
    });

    it('removal compacts tier positions; a model: rule keeps its (now unresolved) target', async () => {
      const { body: p } = await asAlice().send(CUSTOM);
      await sync(p.id, [{ id: 'm0' }, { id: 'm1' }, { id: 'm2' }]).expect(200);
      await sync(p.id, [{ id: 'm0' }, { id: 'm2' }]).expect(200);
      const list = await modelsOf(p.id);
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const who = userPrincipal(alice);
      const tier = await port.tiers.insert(who, { key: `unl-${Date.now()}` });
      for (const [i, ext] of ['m0', 'm1', 'm2'].entries()) {
        await port.routingEntries.add(who, {
          tierId: tier.id,
          modelId: byExt(list, ext).id,
          position: i,
        });
      }
      const rule = await port.routingRules.insert(who, {
        matchType: 'header',
        headerValue: 'unl',
        target: `model:${byExt(list, 'm1').id}`,
      });
      await request(server)
        .delete(`/api/models/${byExt(list, 'm1').id}`)
        .set('x-test-user', alice)
        .expect(204);
      const entries = await port.routingEntries.listForTier(who, tier.id);
      expect(entries.map((e) => [e.position, e.modelId])).toEqual([
        [0, byExt(list, 'm0').id],
        [1, byExt(list, 'm2').id],
      ]);
      expect((await port.routingRules.findById(who, rule.id))?.target).toBe(
        `model:${byExt(list, 'm1').id}`,
      );
      await port.routingRules.remove(who, rule.id);
      await port.tiers.remove(who, tier.id);
    });

    it('a base_url change clears the unlisted flag with the other endpoint-derived columns', async () => {
      const { body: p } = await asAlice().send(CUSTOM);
      await sync(p.id, [{ id: 'a' }, { id: 'b' }]).expect(200);
      await sync(p.id, [{ id: 'a' }]).expect(200);
      expect(byExt(await modelsOf(p.id), 'b').unlistedSince).not.toBeNull();
      await request(server)
        .patch(`/api/providers/${p.id}`)
        .set('x-test-user', alice)
        .send({ baseUrl: 'https://8.8.8.8/v1' })
        .expect(200);
      expect(byExt(await modelsOf(p.id), 'b').unlistedSince).toBeNull();
    });

    it('a re-sync rewrites the listed capability claim instead of freezing the first insert', async () => {
      const { body: p } = await asAlice().send(CUSTOM);
      await sync(p.id, [{ id: 'c', capabilities: { contextWindow: 1_000 } }]).expect(200);
      await sync(p.id, [{ id: 'c', capabilities: { contextWindow: 2_000 } }]).expect(200);
      const read = async (): Promise<{ w: number | null; at: Date | null }> => {
        const r = await pool.query<{ w: number | null; at: Date | null }>(
          `SELECT listed_context_window AS w, listed_capabilities_captured_at AS at
             FROM model WHERE provider_id = $1 AND external_model_id = 'c'`,
          [p.id],
        );
        return r.rows[0]!;
      };
      expect((await read()).w).toBe(2_000);
      await sync(p.id, [{ id: 'c' }]).expect(200); // claimless: cleared, not preserved
      expect(await read()).toEqual({ w: null, at: null });
    });
  });

  // ---- add-auto-prune-unlisted-models: the port-level prune (real Postgres) ----
  describe('auto-prune of unlisted models (add-auto-prune-unlisted-models)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const NOW = new Date('2026-10-31T12:00:00Z');
    const CUTOFF = new Date(NOW.getTime() - 7 * DAY);
    let tierSeq = 0;

    // Rules and tiers are not removed with a provider: clear this describe's own.
    beforeEach(async () => {
      await pool.query('DELETE FROM routing_rule WHERE owner_user_id = ANY($1)', [[alice, bob]]);
      await pool.query('DELETE FROM tier WHERE owner_user_id = ANY($1)', [[alice, bob]]);
    });

    const port = (): PersistencePort => app.get<PersistencePort>(PERSISTENCE_PORT);
    const who = (id = alice): Principal => userPrincipal(id);

    /** A custom provider owned by `owner`, with an optional auto-prune switch. */
    const mkProvider = async (owner = alice, autoPruneUnlisted = true) =>
      port().providers.insert(who(owner), {
        name: 'prune',
        kind: 'custom',
        protocol: 'openai_compatible',
        baseUrl: 'https://1.1.1.1/v1',
        autoPruneUnlisted,
      });
    const guardOf = async (providerId: string, owner = alice) => {
      const row = (await port().providers.findById(who(owner), providerId))!;
      return { envelope: row.encryptedCredentials, baseUrl: row.baseUrl, protocol: row.protocol };
    };
    /** A model row, unlisted since `since` (null = listed). Returns its id. */
    const mkModel = async (
      providerId: string,
      ext: string,
      since: Date | null,
      owner = alice,
    ): Promise<string> => {
      const row = (await port().models.upsertForProvider(who(owner), providerId, {
        externalModelId: ext,
        lastSyncedAt: NOW,
      }))!;
      await pool.query('UPDATE model SET unlisted_since = $1 WHERE id = $2', [since, row.id]);
      return row.id;
    };
    const prune = async (
      providerId: string,
      opts: {
        owner?: string;
        cancelled?: boolean;
        guard?: Awaited<ReturnType<typeof guardOf>>;
      } = {},
    ): Promise<number> =>
      port().models.pruneUnlisted(
        who(opts.owner ?? alice),
        providerId,
        CUTOFF,
        opts.guard ?? (await guardOf(providerId)),
        () => opts.cancelled === true,
      );
    const remaining = async (providerId: string): Promise<string[]> =>
      (
        await pool.query<{ e: string }>(
          'SELECT external_model_id AS e FROM model WHERE provider_id = $1 ORDER BY 1',
          [providerId],
        )
      ).rows.map((r) => r.e);
    const mkTier = async (owner = alice) =>
      port().tiers.insert(who(owner), { key: `prune-${Date.now()}-${++tierSeq}` });

    it('prunes a stale unreferenced model, keeps one inside the grace period, and honours the exact boundary', async () => {
      const p = await mkProvider();
      await mkModel(p.id, 'stale', new Date(CUTOFF.getTime() - DAY));
      await mkModel(p.id, 'boundary', CUTOFF); // exactly 7 days: pruned
      await mkModel(p.id, 'just-inside', new Date(CUTOFF.getTime() + 60_000)); // 6d23h59m
      await mkModel(p.id, 'listed', null);
      expect(await prune(p.id)).toBe(2);
      expect(await remaining(p.id)).toEqual(['just-inside', 'listed']);
    });

    it('a model flagged, cleared, then flagged again restarts its grace period', async () => {
      const p = await mkProvider();
      await mkModel(p.id, 'flap', new Date(CUTOFF.getTime() - 30 * DAY));
      const guard = await guardOf(p.id);
      // It returns: the reconcile clears the old flag…
      expect(await port().models.reconcileListing(who(), p.id, ['flap'], NOW, guard)).toBe(true);
      // …and a later listing omits it again: the flag restarts at the new time.
      expect(await port().models.reconcileListing(who(), p.id, ['other'], NOW, guard)).toBe(true);
      expect(await prune(p.id)).toBe(0);
      expect(await remaining(p.id)).toEqual(['flap']);
    });

    it('never prunes a model that sits in a tier chain, and leaves positions alone', async () => {
      const p = await mkProvider();
      const keep = await mkModel(p.id, 'in-chain', new Date(CUTOFF.getTime() - 30 * DAY));
      const drop = await mkModel(p.id, 'dropped', new Date(CUTOFF.getTime() - 30 * DAY));
      const other = await mkModel(p.id, 'listed', null);
      const tier = await mkTier();
      await port().routingEntries.add(who(), { tierId: tier.id, modelId: other, position: 0 });
      await port().routingEntries.add(who(), { tierId: tier.id, modelId: keep, position: 1 });
      expect(await prune(p.id)).toBe(1);
      expect(await remaining(p.id)).toEqual(['in-chain', 'listed']);
      const entries = await port().routingEntries.listForTier(who(), tier.id);
      expect(entries.map((e) => [e.modelId, e.position])).toEqual([
        [other, 0],
        [keep, 1],
      ]);
      expect(drop).toBeDefined();
    });

    it.each([
      ['header', { headerValue: 'x' }],
      ['default', {}],
      ['auto_high', {}],
      ['auto_low', {}],
      ['auto_workload', { workloadClass: 'code' }],
      ['auto_high', { workloadClass: 'vision' }], // a workload-scoped band
    ] as const)('never prunes a model that is a %s rule target %j', async (matchType, extra) => {
      const p = await mkProvider();
      const id = await mkModel(p.id, 'targeted', new Date(CUTOFF.getTime() - 30 * DAY));
      await mkModel(p.id, 'free', new Date(CUTOFF.getTime() - 30 * DAY));
      await port().routingRules.insert(who(), { matchType, target: `model:${id}`, ...extra });
      expect(await prune(p.id)).toBe(1);
      expect(await remaining(p.id)).toEqual(['targeted']);
    });

    it('prunes nothing while the provider switch is off, and the flag survives', async () => {
      const p = await mkProvider(alice, false);
      await mkModel(p.id, 'stale', new Date(CUTOFF.getTime() - 30 * DAY));
      expect(await prune(p.id)).toBe(0);
      expect(await remaining(p.id)).toEqual(['stale']);
    });

    it('prunes nothing for a replaced credential, another tenant, or a cancelled caller', async () => {
      const p = await mkProvider();
      await mkModel(p.id, 'stale', new Date(CUTOFF.getTime() - 30 * DAY));
      const current = await guardOf(p.id);
      expect(await prune(p.id, { guard: { ...current, envelope: 'an-older-cipher' } })).toBe(0);
      expect(await prune(p.id, { owner: bob, guard: current })).toBe(0);
      expect(await prune(p.id, { cancelled: true })).toBe(0);
      expect(await remaining(p.id)).toEqual(['stale']);
      expect(await prune(p.id)).toBe(1); // the same call, uncancelled and current, prunes
    });

    it("two tenants with the same external id: only the syncing tenant's row is pruned", async () => {
      const a = await mkProvider(alice);
      const b = await mkProvider(bob);
      const old = new Date(CUTOFF.getTime() - 30 * DAY);
      await mkModel(a.id, 'shared', old, alice);
      await mkModel(b.id, 'shared', old, bob);
      expect(await prune(a.id)).toBe(1);
      expect(await remaining(a.id)).toEqual([]);
      expect(await remaining(b.id)).toEqual(['shared']);
    });

    it('prunes a stale :batch twin on its own evidence and keeps its referenced base', async () => {
      const p = await mkProvider();
      const base = await mkModel(p.id, 'openai/gpt-x', null);
      const twin = await mkModel(p.id, 'openai/gpt-x:batch', new Date(CUTOFF.getTime() - DAY));
      await pool.query(`UPDATE model SET variant = 'batch' WHERE id = $1`, [twin]);
      const tier = await mkTier();
      await port().routingEntries.add(who(), { tierId: tier.id, modelId: base, position: 0 });
      expect(await prune(p.id)).toBe(1);
      expect(await remaining(p.id)).toEqual(['openai/gpt-x']);
    });

    // ---- through the HTTP surface: the switch, and a real sync pruning ----
    const apiCustom = {
      name: 'custom',
      kind: 'custom',
      protocol: 'openai_compatible',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
    };
    const syncAs = (id: string, list: ProviderModelInfo[], who = alice): request.Test => {
      nextModels = () => list;
      return request(server).post(`/api/providers/${id}/sync-models`).set('x-test-user', who);
    };
    const backdate = (providerId: string, ext: string, days: number): Promise<unknown> =>
      pool.query(
        `UPDATE model SET unlisted_since = now() - make_interval(days => $3)
          WHERE provider_id = $1 AND external_model_id = $2`,
        [providerId, ext, days],
      );

    it('the switch defaults on, round-trips through create and PATCH, and rejects null and other tenants', async () => {
      const created = await asAlice().send(apiCustom).expect(201);
      expect(created.body.autoPruneUnlisted).toBe(true);
      const off = await asAlice()
        .send({ ...apiCustom, autoPruneUnlisted: false })
        .expect(201);
      expect(off.body.autoPruneUnlisted).toBe(false);

      const patch = (id: string, body: object, who = alice): request.Test =>
        request(server).patch(`/api/providers/${id}`).set('x-test-user', who).send(body);
      expect(
        (await patch(created.body.id, { autoPruneUnlisted: false }).expect(200)).body
          .autoPruneUnlisted,
      ).toBe(false);
      expect(
        (await patch(created.body.id, { name: 'renamed' }).expect(200)).body.autoPruneUnlisted,
      ).toBe(false); // omitted preserves
      expect(
        (await patch(created.body.id, { autoPruneUnlisted: true }).expect(200)).body
          .autoPruneUnlisted,
      ).toBe(true);
      expect(
        (await request(server).get(`/api/providers/${created.body.id}`).set('x-test-user', alice))
          .body.autoPruneUnlisted,
      ).toBe(true);

      // An explicit null is a 400 (a NOT NULL column must never see it), as is a non-boolean.
      await patch(created.body.id, { autoPruneUnlisted: null }).expect(400);
      await patch(created.body.id, { autoPruneUnlisted: 'yes' }).expect(400);
      await asAlice()
        .send({ ...apiCustom, autoPruneUnlisted: null })
        .expect(400);
      // Another tenant cannot change it; the row is unchanged.
      await patch(created.body.id, { autoPruneUnlisted: false }, bob).expect(404);
      expect(
        (await request(server).get(`/api/providers/${created.body.id}`).set('x-test-user', alice))
          .body.autoPruneUnlisted,
      ).toBe(true);
    });

    it('a sync prunes a retired model only after the grace period, and reports how many', async () => {
      const { body: p } = await asAlice().send(apiCustom);
      expect(
        (await syncAs(p.id, [{ id: 'keep' }, { id: 'retired' }]).expect(200)).body.pruned,
      ).toBe(0);

      // First omission: flagged now, inside the grace period, so kept.
      const first = await syncAs(p.id, [{ id: 'keep' }]).expect(200);
      expect(first.body.pruned).toBe(0);
      expect(await remaining(p.id)).toEqual(['keep', 'retired']);

      // Six days later: still inside the grace period.
      await backdate(p.id, 'retired', 6);
      expect((await syncAs(p.id, [{ id: 'keep' }]).expect(200)).body.pruned).toBe(0);
      expect(await remaining(p.id)).toEqual(['keep', 'retired']);

      // Eight days: pruned, and the count is reported.
      await backdate(p.id, 'retired', 8);
      const pruned = await syncAs(p.id, [{ id: 'keep' }]).expect(200);
      expect(pruned.body).toMatchObject({ ok: true, pruned: 1 });
      expect(await remaining(p.id)).toEqual(['keep']);
    });

    it('a model that came back, a referenced model, and a switched-off provider are never pruned', async () => {
      const { body: p } = await asAlice().send(apiCustom);
      await syncAs(p.id, [{ id: 'back' }, { id: 'used' }, { id: 'gone' }]).expect(200);
      await syncAs(p.id, []).expect(200); // empty: flags nothing
      await syncAs(p.id, [{ id: 'keep' }]).expect(200); // flags back, used, gone
      const ids = Object.fromEntries(
        (
          await pool.query<{ id: string; e: string }>(
            'SELECT id, external_model_id AS e FROM model WHERE provider_id = $1',
            [p.id],
          )
        ).rows.map((r) => [r.e, r.id]),
      );
      const tier = await mkTier();
      await port().routingEntries.add(who(), {
        tierId: tier.id,
        modelId: ids['used']!,
        position: 0,
      });
      for (const e of ['back', 'used', 'gone']) await backdate(p.id, e, 30);

      // 'back' is listed again: its flag clears and it survives; 'used' is referenced; 'gone' goes.
      const r = await syncAs(p.id, [{ id: 'keep' }, { id: 'back' }]).expect(200);
      expect(r.body.pruned).toBe(1);
      expect(await remaining(p.id)).toEqual(['back', 'keep', 'used']);

      // Switched off: the same retired model is flagged and kept.
      await request(server)
        .patch(`/api/providers/${p.id}`)
        .set('x-test-user', alice)
        .send({ autoPruneUnlisted: false })
        .expect(200);
      await backdate(p.id, 'used', 30);
      await syncAs(p.id, [{ id: 'keep' }, { id: 'back' }, { id: 'new' }]).expect(200);
      await pool.query(
        `UPDATE model SET unlisted_since = now() - interval '30 days' WHERE id = $1`,
        [ids['back']],
      );
      const off = await syncAs(p.id, [{ id: 'keep' }, { id: 'new' }]).expect(200);
      expect(off.body.pruned).toBe(0);
      expect(await remaining(p.id)).toContain('back');
    });

    it('an empty, truncated, or failed listing prunes nothing, however old the flags', async () => {
      const { body: p } = await asAlice().send(apiCustom);
      await syncAs(p.id, [{ id: 'keep' }, { id: 'old' }]).expect(200);
      await syncAs(p.id, [{ id: 'keep' }]).expect(200);
      await backdate(p.id, 'old', 30);

      expect((await syncAs(p.id, []).expect(200)).body.pruned).toBe(0);
      const truncated = Object.assign([{ id: 'keep' }], { truncated: true as const });
      expect((await syncAs(p.id, truncated).expect(200)).body.pruned).toBe(0);
      nextModels = () => {
        throw new Error('listing failed');
      };
      const failed = await request(server)
        .post(`/api/providers/${p.id}/sync-models`)
        .set('x-test-user', alice);
      expect(failed.body.pruned).toBeUndefined();
      expect(await remaining(p.id)).toEqual(['keep', 'old']);
    });

    // ---- the reference/prune race, with real row locks on separate connections ----
    // A held lock stands in for "the other side is mid-transaction", so each case is
    // deterministic: no sleeps decide the outcome, only lock order does.
    const held: import('pg').PoolClient[] = [];
    const holdLocks = async (): Promise<import('pg').PoolClient> => {
      const c = await pool.connect();
      held.push(c);
      await c.query('BEGIN');
      return c;
    };
    // A failing assertion must not leave a connection holding a row lock: that would hang
    // the pool's shutdown and mask the real failure.
    afterEach(async () => {
      for (const c of held.splice(0)) {
        try {
          await c.query('ROLLBACK');
        } catch {
          /* already finished */
        }
        try {
          c.release();
        } catch {
          /* already released by the test */
        }
      }
    });
    /** Resolve once some backend is blocked on a lock (the writer waiting on the prune). */
    const waitForLockWaiter = async (): Promise<void> => {
      for (let i = 0; i < 200; i += 1) {
        const r = await pool.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (Number(r.rows[0]!.n) > 0) return;
        await new Promise((res) => setTimeout(res, 25));
      }
      throw new Error('no backend ever waited on a lock');
    };
    const entryCount = async (modelId: string): Promise<number> =>
      Number(
        (
          await pool.query<{ n: string }>(
            'SELECT count(*) AS n FROM routing_entry WHERE model_id = $1',
            [modelId],
          )
        ).rows[0]!.n,
      );
    const modelExists = async (id: string): Promise<boolean> =>
      (await pool.query('SELECT 1 FROM model WHERE id = $1', [id])).rowCount === 1;

    it('a prune parked on the provider row that is cancelled meanwhile deletes nothing', async () => {
      const p = await mkProvider();
      await mkModel(p.id, 'stale', new Date(CUTOFF.getTime() - 30 * DAY));
      // Another sync holds the provider row (reconcileListing takes it FOR UPDATE).
      const holder = await holdLocks();
      await holder.query('SELECT id FROM provider WHERE id = $1 FOR UPDATE', [p.id]);
      let cancelled = false;
      const pruning = port().models.pruneUnlisted(
        who(),
        p.id,
        CUTOFF,
        await guardOf(p.id),
        () => cancelled,
      );
      await waitForLockWaiter(); // the prune is waiting for the provider row
      cancelled = true; // the scheduled refresh's deadline lands while it waits
      await holder.query('COMMIT');
      holder.release();
      await expect(pruning).resolves.toBe(0);
      expect(await remaining(p.id)).toEqual(['stale']);
    });

    it('a chain write that already references the model wins: the prune skips the locked row', async () => {
      const p = await mkProvider();
      const id = await mkModel(p.id, 'stale', new Date(CUTOFF.getTime() - 30 * DAY));
      const tier = await mkTier();
      // The writer's FK insert takes FOR KEY SHARE on the model row; it has not committed.
      const writer = await holdLocks();
      try {
        await writer.query(
          `INSERT INTO routing_entry (id, tier_id, model_id, position)
           VALUES (gen_random_uuid()::text, $1, $2, 0)`,
          [tier.id, id],
        );
        expect(await prune(p.id)).toBe(0); // skipped, not waited on, not deleted
      } finally {
        await writer.query('COMMIT');
        writer.release();
      }
      expect(await modelExists(id)).toBe(true);
      expect(await entryCount(id)).toBe(1);
      expect(await prune(p.id)).toBe(0); // and now it is referenced
    });

    it('a chain write that loses to the prune is rejected as an unknown model, never cascaded', async () => {
      const p = await mkProvider();
      const id = await mkModel(p.id, 'stale', new Date(CUTOFF.getTime() - 30 * DAY));
      const tier = await mkTier();
      // The prune holds the row FOR UPDATE and is about to delete it.
      const pruner = await holdLocks();
      await pruner.query('SELECT id FROM model WHERE id = $1 FOR UPDATE', [id]);
      const write = port().routingEntries.replaceForTier(who(), tier.id, [id]);
      await waitForLockWaiter(); // the chain write is parked on the model row
      await pruner.query('DELETE FROM model WHERE id = $1', [id]);
      await pruner.query('COMMIT');
      pruner.release();
      await expect(write).resolves.toMatchObject({ status: 'unknown_models' });
      expect(await entryCount(id)).toBe(0);
    });

    it('a single-entry add that loses to the prune returns nothing and saves nothing', async () => {
      const p = await mkProvider();
      const id = await mkModel(p.id, 'stale', new Date(CUTOFF.getTime() - 30 * DAY));
      const tier = await mkTier();
      const pruner = await holdLocks();
      await pruner.query('SELECT id FROM model WHERE id = $1 FOR UPDATE', [id]);
      const write = port().routingEntries.add(who(), { tierId: tier.id, modelId: id, position: 0 });
      await waitForLockWaiter();
      await pruner.query('DELETE FROM model WHERE id = $1', [id]);
      await pruner.query('COMMIT');
      pruner.release();
      await expect(write).resolves.toBeNull();
      expect(await entryCount(id)).toBe(0);
    });

    it('a rule write that loses to the prune reports the target gone and saves nothing', async () => {
      const p = await mkProvider();
      const existing = await port().routingRules.insert(who(), {
        matchType: 'default',
        target: 'tier:default',
      });
      const writes = [
        (id: string) =>
          port().routingRules.insertLockingTarget(who(), {
            matchType: 'default',
            target: `model:${id}`,
          }),
        (id: string) =>
          port().routingRules.updateLockingTarget(who(), existing.id, { target: `model:${id}` }),
      ];
      const tried: string[] = [];
      for (const [n, write] of writes.entries()) {
        const id = await mkModel(p.id, `stale-${n}`, new Date(CUTOFF.getTime() - 30 * DAY));
        const pruner = await holdLocks();
        await pruner.query('SELECT id FROM model WHERE id = $1 FOR UPDATE', [id]);
        tried.push(id);
        const pending = write(id);
        await waitForLockWaiter();
        await pruner.query('DELETE FROM model WHERE id = $1', [id]);
        await pruner.query('COMMIT');
        pruner.release();
        await expect(pending).resolves.toBe('target_gone');
      }
      const rules = await port().routingRules.list(who());
      expect(rules.filter((r) => tried.some((id) => r.target === `model:${id}`))).toHaveLength(0);
      expect(rules.find((r) => r.id === existing.id)!.target).toBe('tier:default');
    });

    it('a rule write that holds the model first wins: the prune skips it and the rule resolves', async () => {
      const p = await mkProvider();
      const id = await mkModel(p.id, 'stale', new Date(CUTOFF.getTime() - 30 * DAY));
      const writer = await holdLocks();
      try {
        // What `insertLockingTarget` holds between its check and its insert.
        await writer.query('SELECT id FROM model WHERE id = $1 FOR KEY SHARE', [id]);
        expect(await prune(p.id)).toBe(0);
      } finally {
        await writer.query('COMMIT');
        writer.release();
      }
      const rule = await port().routingRules.insertLockingTarget(who(), {
        matchType: 'default',
        target: `model:${id}`,
      });
      expect(rule).not.toBe('target_gone');
      expect(await prune(p.id)).toBe(0); // referenced now
      expect(await modelExists(id)).toBe(true);
    });

    it('recorded history cannot be touched: only routing_entry holds a foreign key to model', async () => {
      const r = await pool.query<{ t: string }>(
        `SELECT conrelid::regclass::text AS t FROM pg_constraint
          WHERE contype = 'f' AND confrelid = 'model'::regclass ORDER BY 1`,
      );
      expect(r.rows.map((x) => x.t)).toEqual(['routing_entry']);
    });
  });
  // stop-pricing-subscriptions (task 2.2, design D13): a custom endpoint's billing mode prices every
  // one of its models, including those a later sync adds, without a per-model action.
  describe('billing mode (stop-pricing-subscriptions D13)', () => {
    type PricedModel = {
      id: string;
      externalModelId: string;
      effectivePrice: {
        inputPricePer1m: number;
        outputPricePer1m: number;
        isFree: boolean;
        source: string;
        estimated: boolean;
      } | null;
      batchEffectivePrice: { source: string } | null;
      listedPrice: unknown;
    };
    const modelsOf = async (providerId: string): Promise<PricedModel[]> =>
      (
        await request(server)
          .get(`/api/models?providerId=${providerId}`)
          .set('x-test-user', alice)
          .expect(200)
      ).body as PricedModel[];
    const byId = (models: PricedModel[], id: string): PricedModel => {
      const m = models.find((x) => x.externalModelId === id);
      if (m === undefined) throw new Error(`model ${id} missing`);
      return m;
    };
    const patchProvider = (id: string, body: object, user = alice): request.Test =>
      request(server).patch(`/api/providers/${id}`).set('x-test-user', user).send(body);
    const sync = (id: string): request.Test =>
      request(server).post(`/api/providers/${id}/sync-models`).set('x-test-user', alice);
    const storedMode = async (id: string): Promise<string> =>
      (
        await pool.query<{ billing_mode: string }>(
          'SELECT billing_mode FROM provider WHERE id = $1',
          [id],
        )
      ).rows[0]!.billing_mode;
    const INCLUDED = {
      inputPricePer1m: 0,
      outputPricePer1m: 0,
      isFree: false,
      source: 'included',
      estimated: false,
    };

    it('a provider created without a mode reads per_token on every read shape', async () => {
      const created = await asAlice().send({ ...CUSTOM, credential: 'k' });
      expect(created.status).toBe(201);
      expect(created.body.billingMode).toBe('per_token');
      const id = created.body.id as string;
      expect(
        (await request(server).get(`/api/providers/${id}`).set('x-test-user', alice)).body,
      ).toMatchObject({ billingMode: 'per_token' });
      const list = await request(server).get('/api/providers').set('x-test-user', alice);
      expect(
        (list.body as { id: string; billingMode: string }[]).find((p) => p.id === id),
      ).toMatchObject({ billingMode: 'per_token' });
      expect(await storedMode(id)).toBe('per_token');
    });

    it('flat_rate prices every model as included, a later sync adds its models with no per-model action, and an own price still wins', async () => {
      // Created flat-rate (the create path), then synced.
      const created = await asAlice().send({
        ...CUSTOM,
        credential: 'k',
        billingMode: 'flat_rate',
      });
      expect(created.status).toBe(201);
      expect(created.body.billingMode).toBe('flat_rate');
      const id = created.body.id as string;
      nextModels = () => [
        { id: 'plain-a' },
        { id: 'listed-b', pricing: { inputPricePer1m: 7, outputPricePer1m: 9 } },
        { id: 'owned-c' },
      ];
      expect((await sync(id)).body.synced).toBe(3);
      const first = await modelsOf(id);
      expect(first).toHaveLength(3);
      // The owner's own price on one model: the explicit per-model statement.
      const owned = byId(first, 'owned-c');
      await request(server)
        .patch(`/api/models/${owned.id}`)
        .set('x-test-user', alice)
        .send({ inputPricePer1m: 1.5, outputPricePer1m: 3 })
        .expect(200);
      let models = await modelsOf(id);
      expect(byId(models, 'plain-a').effectivePrice).toMatchObject(INCLUDED);
      expect(byId(models, 'listed-b').effectivePrice).toMatchObject(INCLUDED);
      expect(byId(models, 'owned-c').effectivePrice).toMatchObject({
        inputPricePer1m: 1.5,
        outputPricePer1m: 3,
        source: 'model',
      });
      // The captured listed claim stays the channel's own claim, never the model's price.
      expect(byId(models, 'listed-b').listedPrice).toMatchObject({
        inputPricePer1m: 7,
        outputPricePer1m: 9,
      });
      // A model a LATER sync adds reads the same, with no per-model action.
      nextModels = () => [
        { id: 'plain-a' },
        { id: 'listed-b' },
        { id: 'owned-c' },
        { id: 'late-d' },
      ];
      expect((await sync(id)).body.synced).toBe(4);
      models = await modelsOf(id);
      expect(models).toHaveLength(4);
      expect(byId(models, 'late-d').effectivePrice).toMatchObject(INCLUDED);
      // ...and ?isFree never matches a plan model.
      const free = await request(server)
        .get(`/api/models?providerId=${id}&isFree=true`)
        .set('x-test-user', alice);
      expect(free.body).toHaveLength(0);
    });

    it('a flat-rate model the catalog prices states no batch price, and the same model per_token still does', async () => {
      // `gpt-4o` on an OpenAI-family host has a bundled catalog row WITH a batch pair. The plain
      // fixtures above are catalog-less, so their null `batchEffectivePrice` could not tell a
      // nulling from a model that never had one: this model can.
      const created = await asAlice().send({
        ...CUSTOM,
        name: 'catalog-known',
        baseUrl: 'https://api.openai.com/v1',
        credential: 'k',
      });
      expect(created.status).toBe(201);
      const id = created.body.id as string;
      nextModels = () => [{ id: 'gpt-4o' }];
      await sync(id).expect(200);
      const control = byId(await modelsOf(id), 'gpt-4o');
      expect(control.effectivePrice).toMatchObject({ source: 'bundled', estimated: false });
      expect(control.batchEffectivePrice).toMatchObject({ source: 'bundled' }); // the fixture reaches one
      await patchProvider(id, { billingMode: 'flat_rate' }).expect(200);
      const flat = byId(await modelsOf(id), 'gpt-4o');
      expect(flat.effectivePrice).toMatchObject(INCLUDED);
      expect(flat.batchEffectivePrice).toBeNull(); // not the catalog pair, not the synchronous zero
      // The model's own price wins (the statement is the owner's), and batch resolution is then
      // exactly what it was.
      await request(server)
        .patch(`/api/models/${flat.id}`)
        .set('x-test-user', alice)
        .send({ inputPricePer1m: 1.5, outputPricePer1m: 3 })
        .expect(200);
      const owned = byId(await modelsOf(id), 'gpt-4o');
      expect(owned.effectivePrice).toMatchObject({ source: 'model' });
      expect(owned.batchEffectivePrice).toMatchObject({ source: 'bundled' });
    });

    it('patching a provider to flat_rate prices the models it already holds', async () => {
      const created = await asAlice().send({ ...CUSTOM, credential: 'k' });
      const id = created.body.id as string;
      nextModels = () => [{ id: 'm1' }, { id: 'm2' }];
      await sync(id).expect(200);
      expect((await modelsOf(id)).map((m) => m.effectivePrice)).toEqual([null, null]);
      const patched = await patchProvider(id, { billingMode: 'flat_rate' });
      expect(patched.status).toBe(200);
      expect(patched.body.billingMode).toBe('flat_rate');
      expect((await modelsOf(id)).map((m) => m.effectivePrice)).toEqual([
        expect.objectContaining(INCLUDED),
        expect.objectContaining(INCLUDED),
      ]);
      // A PATCH that omits the field leaves it.
      expect((await patchProvider(id, { name: 'renamed' })).body.billingMode).toBe('flat_rate');
      expect(await storedMode(id)).toBe('flat_rate');
    });

    it('free reads as the provider-free zero and matches ?isFree, while a flat-rate provider does not', async () => {
      const free = await asAlice().send({ ...CUSTOM, credential: 'k', billingMode: 'free' });
      const flat = await asAlice().send({
        ...CUSTOM,
        name: 'flat',
        credential: 'k',
        billingMode: 'flat_rate',
      });
      nextModels = () => [{ id: 'one' }];
      await sync(free.body.id as string).expect(200);
      await sync(flat.body.id as string).expect(200);
      const freeModel = byId(await modelsOf(free.body.id as string), 'one');
      expect(freeModel.effectivePrice).toMatchObject({
        inputPricePer1m: 0,
        outputPricePer1m: 0,
        isFree: true,
        source: 'provider',
        estimated: false,
      });
      const filtered = await request(server)
        .get('/api/models?isFree=true')
        .set('x-test-user', alice);
      const ids = (filtered.body as { id: string }[]).map((m) => m.id);
      expect(ids).toContain(freeModel.id);
      expect(ids).not.toContain(byId(await modelsOf(flat.body.id as string), 'one').id);
    });

    it('flipping back to per_token restores each model price state, and no model row is rewritten by a mode', async () => {
      const created = await asAlice().send({ ...CUSTOM, credential: 'k' });
      const id = created.body.id as string;
      nextModels = () => [
        { id: 'own-a' },
        { id: 'ticked-b' },
        { id: 'listed-c', pricing: { inputPricePer1m: 7, outputPricePer1m: 9 } },
        { id: 'bare-d' },
      ];
      await sync(id).expect(200);
      const seeded = await modelsOf(id);
      await request(server)
        .patch(`/api/models/${byId(seeded, 'own-a').id}`)
        .set('x-test-user', alice)
        .send({ inputPricePer1m: 2, outputPricePer1m: 4 })
        .expect(200);
      await request(server)
        .patch(`/api/models/${byId(seeded, 'ticked-b').id}`)
        .set('x-test-user', alice)
        .send({ isFree: true })
        .expect(200);
      const rawRows = async () =>
        (await pool.query('SELECT * FROM model WHERE provider_id = $1 ORDER BY id', [id])).rows;
      const before = await modelsOf(id);
      const rowsBefore = await rawRows();
      expect(byId(before, 'listed-c').effectivePrice).toMatchObject({
        source: 'listed',
        estimated: true,
      });
      expect(byId(before, 'bare-d').effectivePrice).toBeNull();

      for (const mode of ['flat_rate', 'free']) {
        await patchProvider(id, { billingMode: mode }).expect(200);
        const during = await modelsOf(id);
        // Own price and own Free tick win; the others follow the mode.
        expect(byId(during, 'own-a').effectivePrice).toMatchObject({ source: 'model' });
        expect(byId(during, 'ticked-b').effectivePrice).toMatchObject({ source: 'model' });
        for (const bare of ['listed-c', 'bare-d']) {
          expect(byId(during, bare).effectivePrice).toMatchObject({
            source: mode === 'flat_rate' ? 'included' : 'provider',
          });
        }
        await patchProvider(id, { billingMode: 'per_token' }).expect(200);
        expect(await modelsOf(id)).toEqual(before); // each model's previous price state
        expect(await rawRows()).toEqual(rowsBefore); // and not one model row was touched
      }
    });

    it('refuses a non-default mode on any kind but custom (422 naming the kind) and writes nothing', async () => {
      for (const [kind, baseUrl] of [
        ['api_key', 'https://1.1.1.1/v1'],
        ['subscription', 'https://1.1.1.1/v1'],
        ['local', 'http://127.0.0.1:11434/v1'],
      ] as const) {
        const before = (
          await pool.query('SELECT count(*)::int AS n FROM provider WHERE owner_user_id = $1', [
            alice,
          ])
        ).rows[0].n as number;
        for (const billingMode of ['flat_rate', 'free']) {
          const res = await asAlice().send({
            name: 'x',
            kind,
            protocol: 'openai_compatible',
            baseUrl,
            credential: 'k',
            billingMode,
          });
          expect(res.status).toBe(422);
          expect(JSON.stringify(res.body)).toContain(kind);
        }
        const after = (
          await pool.query('SELECT count(*)::int AS n FROM provider WHERE owner_user_id = $1', [
            alice,
          ])
        ).rows[0].n as number;
        expect(after).toBe(before);
        // per_token is accepted on every kind.
        const ok = await asAlice().send({
          name: 'ok',
          kind,
          protocol: 'openai_compatible',
          baseUrl,
          credential: 'k',
          billingMode: 'per_token',
        });
        expect(ok.status).toBe(201);
        // A PATCH on the stored provider is judged on the resulting kind as well.
        const patched = await patchProvider(ok.body.id as string, { billingMode: 'flat_rate' });
        expect(patched.status).toBe(422);
        expect(JSON.stringify(patched.body)).toContain(kind);
        expect(await storedMode(ok.body.id as string)).toBe('per_token');
      }
    });

    it('rejects an unknown value and an explicit null before any write (400), on create and on update', async () => {
      const created = await asAlice().send({ ...CUSTOM, credential: 'k', billingMode: 'free' });
      const id = created.body.id as string;
      for (const bad of ['bogus', 'FLAT_RATE', '', 'included', null, 0]) {
        expect(
          (await asAlice().send({ ...CUSTOM, credential: 'k', billingMode: bad })).status,
        ).toBe(400);
        expect((await patchProvider(id, { billingMode: bad })).status).toBe(400);
      }
      expect(await storedMode(id)).toBe('free');
    });

    it('a kind change away from custom resets the mode in the same write and no model still reads it', async () => {
      for (const target of [
        { kind: 'api_key' },
        { kind: 'subscription' },
        { kind: 'local', baseUrl: 'http://127.0.0.1:11434/v1' },
      ]) {
        const created = await asAlice().send({
          ...CUSTOM,
          credential: 'k',
          billingMode: 'flat_rate',
        });
        const id = created.body.id as string;
        nextModels = () => [{ id: 'm1' }];
        await sync(id).expect(200);
        expect(byId(await modelsOf(id), 'm1').effectivePrice).toMatchObject(INCLUDED);
        const moved = await patchProvider(id, target);
        expect(moved.status).toBe(200);
        expect(moved.body).toMatchObject({ kind: target.kind, billingMode: 'per_token' });
        expect(await storedMode(id)).toBe('per_token');
        const price = byId(await modelsOf(id), 'm1').effectivePrice;
        expect(price?.source).not.toBe('provider');
        if (target.kind === 'subscription')
          expect(price).toMatchObject(INCLUDED); // by its kind
        else expect(price?.source).not.toBe('included');
        // Moving it back to custom starts at per_token: a mode never outlives its kind.
        if (target.kind === 'api_key') {
          const back = await patchProvider(id, { kind: 'custom' });
          expect(back.body.billingMode).toBe('per_token');
        }
      }
    });

    it('a mode left on a row that is not custom reads per_token, a rename leaves it inert, and a move back to custom does not revive it', async () => {
      // The state two overlapping PATCHes (a mode set, a kind change) could leave behind: written by
      // hand, because no sequential request can produce it.
      const stray = async (): Promise<string> => {
        const made = await asAlice().send({ ...CUSTOM, kind: 'api_key', credential: 'k' });
        expect(made.status).toBe(201);
        const sid = made.body.id as string;
        await pool.query(`UPDATE provider SET billing_mode = 'flat_rate' WHERE id = $1`, [sid]);
        const read = await request(server).get(`/api/providers/${sid}`).set('x-test-user', alice);
        expect(read.body.billingMode).toBe('per_token'); // never a mode on a kind that cannot hold one
        return sid;
      };
      // A rename names neither kind nor mode, so it writes no mode at all: the stored value stays
      // as it was (inert, since the resolver reads the mode for a custom provider only) and a
      // concurrent PATCH's mode is never overwritten. The safe shape still reports per_token.
      const renamed = await stray();
      expect((await patchProvider(renamed, { name: 'renamed' })).body.billingMode).toBe(
        'per_token',
      );
      expect(await storedMode(renamed)).toBe('flat_rate');
      // ...and a move to custom that states no mode starts at per_token, never at the stray value.
      const moved = await stray();
      const back = await patchProvider(moved, { kind: 'custom' });
      expect(back.status).toBe(200);
      expect(back.body).toMatchObject({ kind: 'custom', billingMode: 'per_token' });
      expect(await storedMode(moved)).toBe('per_token');
    });

    it('a rename that read an api_key provider cannot overwrite the flat_rate a concurrent PATCH committed', async () => {
      // The interleaving: P1 (a name-only rename) reads the row as api_key; P2 then moves it to
      // custom/flat_rate and commits; P1 writes from its stale read. A write of `per_token` here
      // would price the owner's flat-rate endpoint per token.
      const created = await asAlice().send({ ...CUSTOM, kind: 'api_key', credential: 'k' });
      expect(created.status).toBe(201);
      const id = created.body.id as string;
      const p1 = patchProvider(id, { name: 'renamed' });
      const p2 = patchProvider(id, { kind: 'custom', billingMode: 'flat_rate' });
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      // Whichever order the two commits took, the rename carried no mode: the flat-rate choice is
      // the only thing that can have written one, and it is never overwritten.
      const mode = await storedMode(id);
      const kind = (
        await pool.query<{ kind: string }>(`SELECT kind FROM provider WHERE id = $1`, [id])
      ).rows[0]!.kind;
      expect(kind).toBe('custom');
      expect(mode).toBe('flat_rate');
      expect((await patchProvider(id, {})).body.billingMode).toBe('flat_rate');
    });

    it('is owner-scoped: another tenant cannot read or change the mode', async () => {
      const created = await asAlice().send({
        ...CUSTOM,
        credential: 'k',
        billingMode: 'flat_rate',
      });
      const id = created.body.id as string;
      expect((await patchProvider(id, { billingMode: 'free' }, bob)).status).toBe(404);
      expect(await storedMode(id)).toBe('flat_rate');
      const bobList = await request(server).get('/api/providers').set('x-test-user', bob);
      expect(JSON.stringify(bobList.body)).not.toContain(id);
    });

    // provider-management, "A kind change away from custom resets the billing mode": a move to
    // `local` preserves explicit model prices, a move to `api_key`/`subscription` clears them in
    // the SAME operation as the kind update. Both the preservation and the rollback of a failed
    // clear need a real transaction, so they are asserted here rather than in the unit spec.
    it('a move to local PRESERVES a model own price and Free tick; a move to api_key clears both in the same operation', async () => {
      nextModels = () => [{ id: 'm1' }];
      for (const target of [
        { kind: 'local', baseUrl: 'http://127.0.0.1:11434/v1' },
        { kind: 'api_key' },
      ] as const) {
        const created = await asAlice().send({
          ...CUSTOM,
          credential: 'k',
          billingMode: 'flat_rate',
        });
        const id = created.body.id as string;
        await sync(id).expect(200);
        const model = byId(await modelsOf(id), 'm1');
        await request(server)
          .patch(`/api/models/${model.id}`)
          .set('x-test-user', alice)
          .send({ inputPricePer1m: 1.5, outputPricePer1m: 3 })
          .expect(200);
        expect(byId(await modelsOf(id), 'm1').effectivePrice).toMatchObject({
          source: 'model',
          inputPricePer1m: 1.5,
          outputPricePer1m: 3,
        });

        const moved = await patchProvider(id, target);
        expect(moved.status).toBe(200);
        expect(moved.body).toMatchObject({ kind: target.kind, billingMode: 'per_token' });
        const after = byId(await modelsOf(id), 'm1');
        if (target.kind === 'local') {
          // A local provider honors a model-own price, so the owner's statement survives.
          expect(after.effectivePrice).toMatchObject({
            source: 'model',
            inputPricePer1m: 1.5,
            outputPricePer1m: 3,
          });
        } else {
          // Cleared: the resolver would ignore it anyway, and no surface may show it.
          const row = await pool.query<{ i: string | null; o: string | null }>(
            'SELECT input_price_per_1m AS i, output_price_per_1m AS o FROM model WHERE id = $1',
            [model.id],
          );
          expect(row.rows[0]).toEqual({ i: null, o: null });
        }
      }
    });

    it('a kind change whose model-price clear fails leaves the provider UNCHANGED (one operation)', async () => {
      nextModels = () => [{ id: 'm1' }];
      const created = await asAlice().send({
        ...CUSTOM,
        credential: 'k',
        billingMode: 'flat_rate',
      });
      const id = created.body.id as string;
      await sync(id).expect(200);
      const model = byId(await modelsOf(id), 'm1');
      await request(server)
        .patch(`/api/models/${model.id}`)
        .set('x-test-user', alice)
        .send({ inputPricePer1m: 1.5, outputPricePer1m: 3 })
        .expect(200);
      // Make the model-price clear fail for this one request: a trigger that rejects the clear
      // inside the transaction, so the provider UPDATE must roll back with it.
      await pool.query(`
        CREATE OR REPLACE FUNCTION sp10_reject_price_clear() RETURNS trigger AS $$
        BEGIN
          IF NEW.input_price_per_1m IS NULL AND OLD.input_price_per_1m IS NOT NULL THEN
            RAISE EXCEPTION 'sp10: model-price clear refused';
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql;
        CREATE TRIGGER sp10_reject_price_clear BEFORE UPDATE ON model
          FOR EACH ROW EXECUTE FUNCTION sp10_reject_price_clear();
      `);
      try {
        const res = await patchProvider(id, { kind: 'api_key' });
        expect(res.status).toBeGreaterThanOrEqual(500);
        // Neither half landed: the kind is still custom, the mode still flat_rate, the price kept.
        const row = await pool.query<{ kind: string; billing_mode: string }>(
          'SELECT kind, billing_mode FROM provider WHERE id = $1',
          [id],
        );
        expect(row.rows[0]).toEqual({ kind: 'custom', billing_mode: 'flat_rate' });
        const price = await pool.query<{ i: string | null }>(
          'SELECT input_price_per_1m AS i FROM model WHERE id = $1',
          [model.id],
        );
        expect(Number(price.rows[0]!.i)).toBe(1.5);
      } finally {
        await pool.query('DROP TRIGGER IF EXISTS sp10_reject_price_clear ON model');
        await pool.query('DROP FUNCTION IF EXISTS sp10_reject_price_clear()');
      }
    });
  });

  // stop-pricing-subscriptions (task 3.2, provider-management): a subscription model reads the included
  // zero on `/api/models`, from no catalog, native-family, listed or stale own figure, and a price cannot
  // be set on it. One provider holds EVERY source a price could have come from before this change.
  describe('a subscription model carries the included price (stop-pricing-subscriptions)', () => {
    type PlanModel = {
      id: string;
      externalModelId: string;
      effectivePrice: Record<string, unknown> | null;
      batchEffectivePrice: unknown;
      listedPrice: { inputPricePer1m: number; outputPricePer1m: number } | null;
      inputPricePer1m: number | null;
      outputPricePer1m: number | null;
      supportsTools?: boolean;
      supportsVision?: boolean;
      capabilitiesEstimated?: boolean;
    };
    const SUB_HOST = {
      name: 'plan',
      kind: 'subscription',
      protocol: 'openai_compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
    };
    const INCLUDED = {
      inputPricePer1m: 0,
      outputPricePer1m: 0,
      cacheReadPricePer1m: 0,
      cacheWritePricePer1m: 0,
      cacheWrite1hPricePer1m: 0,
      cacheWrite1hBasis: null,
      isFree: false,
      source: 'included',
      estimated: false,
    };
    const LEGACY_ID = `legacy-plan-${Date.now()}`;
    const modelsOf = async (providerId: string, query = ''): Promise<PlanModel[]> =>
      (
        await request(server)
          .get(`/api/models?providerId=${providerId}${query}`)
          .set('x-test-user', alice)
          .expect(200)
      ).body as PlanModel[];
    const named = (models: PlanModel[], ext: string): PlanModel => {
      const m = models.find((x) => x.externalModelId === ext);
      if (m === undefined) throw new Error(`model ${ext} missing`);
      return m;
    };
    const legacyRow = async (): Promise<string | undefined> =>
      (
        await pool.query<{ j: string }>(
          'SELECT to_jsonb(r)::text AS j FROM request_log r WHERE r.id = $1',
          [LEGACY_ID],
        )
      ).rows[0]?.j;

    afterAll(async () => {
      await pool.query('DELETE FROM request_log WHERE id = $1', [LEGACY_ID]);
      await pool.query('DELETE FROM model_price WHERE model_key = ANY($1)', [TEST_CATALOG_KEYS]);
    });

    it('reads the included zero beside a catalog row, a native-family row, a captured listing and a stale own price, and the same models on an api_key provider still read the catalog', async () => {
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const at = new Date('2020-01-01T00:00:00.000Z');
      await port.pricing.insertVersion({
        modelKey: 'openrouter:openai/cap-exact',
        inputPricePer1m: 1,
        outputPricePer1m: 2,
        contextWindow: 128_000,
        supportsTools: true,
        supportsVision: false,
        source: 'manual',
        validFrom: at,
      });
      await port.pricing.insertVersion({
        modelKey: 'anthropic:cap-native',
        inputPricePer1m: 3,
        outputPricePer1m: 4,
        supportsVision: true,
        source: 'manual',
        validFrom: at,
      });
      const listed = { inputPricePer1m: 7, outputPricePer1m: 9 };
      nextModels = () => [
        { id: 'openai/cap-exact', pricing: listed },
        { id: 'anthropic/cap-native', pricing: listed },
        { id: 'plain/listed-only', pricing: listed },
      ];
      const plan = await asAlice().send({ ...SUB_HOST, credential: 'k' });
      expect(plan.status).toBe(201);
      const planId = plan.body.id as string;
      await request(server)
        .post(`/api/providers/${planId}/sync-models`)
        .set('x-test-user', alice)
        .expect(200);
      const control = await asAlice().send({
        ...SUB_HOST,
        name: 'metered',
        kind: 'api_key',
        credential: 'k',
      });
      const controlId = control.body.id as string;
      await request(server)
        .post(`/api/providers/${controlId}/sync-models`)
        .set('x-test-user', alice)
        .expect(200);
      // A model-own price left from a former custom kind, restored by a request racing the kind change.
      const stale = named(await modelsOf(planId), 'plain/listed-only');
      await port.models.update(userPrincipal(alice), stale.id, {
        inputPricePer1m: 11,
        outputPricePer1m: 12,
      });
      // A request row recorded before this change, at an API-equivalent cost, for this provider's kind.
      const versionId =
        (
          await pool.query<{ id: string }>(
            `SELECT id FROM model_price WHERE source = 'bundled' LIMIT 1`,
          )
        ).rows[0]?.id ?? null;
      await pool.query(
        `INSERT INTO request_log (id, owner_user_id, decision_layer, routing_reason, input_tokens,
           output_tokens, duration_ms, status, provider_kind, cost, price_source, price_version_id,
           input_price_snapshot, output_price_snapshot)
         VALUES ($1, $2, 'explicit', 'explicit model', 1000, 500, 250, 'success', 'subscription',
           0.5, 'bundled', $3, 3, 15)`,
        [LEGACY_ID, alice, versionId],
      );
      const recordedBefore = await legacyRow();
      // The fixture is what it claims: a catalog-priced, positive-cost subscription row.
      expect(recordedBefore).toMatch(/"price_source": "bundled"/);
      expect(recordedBefore).toMatch(/"provider_kind": "subscription"/);
      expect(recordedBefore).toMatch(/"cost": 0\.5/);

      const models = await modelsOf(planId);
      expect(models).toHaveLength(3);
      for (const m of models) {
        expect(m.effectivePrice).toEqual(INCLUDED);
        expect(m.batchEffectivePrice).toBeNull();
        // The captured listing is the channel's own claim, kept and never the model's price.
        expect(m.listedPrice).toMatchObject(listed);
      }
      // The stale own price is still on the row, and is never what the model reads.
      expect(named(models, 'plain/listed-only')).toMatchObject({
        inputPricePer1m: 11,
        outputPricePer1m: 12,
      });
      // The catalog still DESCRIBES a plan model, exact key and native-family alike.
      expect(named(models, 'openai/cap-exact')).toMatchObject({
        supportsTools: true,
        supportsVision: false,
      });
      expect(named(models, 'anthropic/cap-native')).toMatchObject({
        supportsVision: true,
        capabilitiesEstimated: true,
      });
      // The control: an api_key provider with the same ids reads the catalog, then the native-family
      // estimate, then the listing, none of it included.
      const metered = await modelsOf(controlId);
      expect(named(metered, 'openai/cap-exact').effectivePrice).toMatchObject({
        inputPricePer1m: 1,
        outputPricePer1m: 2,
        source: 'manual',
        estimated: false,
      });
      expect(named(metered, 'anthropic/cap-native').effectivePrice).toMatchObject({
        inputPricePer1m: 3,
        outputPricePer1m: 4,
        source: 'native_family',
        estimated: true,
      });
      expect(named(metered, 'plain/listed-only').effectivePrice).toMatchObject({
        inputPricePer1m: 7,
        outputPricePer1m: 9,
        source: 'listed',
      });
      // isFree=true never matches an included model; isFree=false still lists every one of them.
      expect(await modelsOf(planId, '&isFree=true')).toEqual([]);
      expect(await modelsOf(planId, '&isFree=false')).toHaveLength(3);
      // Listing rewrote no recorded cost, price snapshot or price source.
      expect(await legacyRow()).toBe(recordedBefore);
    });

    it('refuses a price and a Free tick on a subscription model (422, saying why), stores nothing, and a custom model still takes one', async () => {
      nextModels = () => [{ id: 'm-plan' }];
      const plan = await asAlice().send({ ...SUB_HOST, credential: 'k' });
      const planId = plan.body.id as string;
      await request(server)
        .post(`/api/providers/${planId}/sync-models`)
        .set('x-test-user', alice)
        .expect(200);
      const model = named(await modelsOf(planId), 'm-plan');
      for (const body of [{ inputPricePer1m: 1, outputPricePer1m: 2 }, { isFree: true }]) {
        const res = await request(server)
          .patch(`/api/models/${model.id}`)
          .set('x-test-user', alice)
          .send(body);
        expect(res.status).toBe(422);
        expect(String((res.body as { message: unknown }).message)).toMatch(
          /subscription model has no per-token price/,
        );
        expect(String((res.body as { message: unknown }).message)).not.toMatch(/catalog/);
      }
      const after = named(await modelsOf(planId), 'm-plan');
      expect(after).toMatchObject({ inputPricePer1m: null, outputPricePer1m: null });
      expect(after.effectivePrice).toEqual(INCLUDED);
      // A custom provider's per-model price and Free tick are exactly what they were.
      const custom = await asAlice().send({ ...CUSTOM, credential: 'k' });
      const customId = custom.body.id as string;
      await request(server)
        .post(`/api/providers/${customId}/sync-models`)
        .set('x-test-user', alice)
        .expect(200);
      const cm = named(await modelsOf(customId), 'm-plan');
      const priced = await request(server)
        .patch(`/api/models/${cm.id}`)
        .set('x-test-user', alice)
        .send({ inputPricePer1m: 1.5, outputPricePer1m: 3 })
        .expect(200);
      expect(priced.body.effectivePrice).toMatchObject({
        source: 'model',
        inputPricePer1m: 1.5,
        outputPricePer1m: 3,
        isFree: false,
      });
      const ticked = await request(server)
        .patch(`/api/models/${cm.id}`)
        .set('x-test-user', alice)
        .send({ isFree: true })
        .expect(200);
      expect(ticked.body.effectivePrice).toMatchObject({ source: 'model', isFree: true });
      expect((await modelsOf(customId, '&isFree=true')).map((m) => m.externalModelId)).toEqual([
        'm-plan',
      ]);
    });
  });
});
