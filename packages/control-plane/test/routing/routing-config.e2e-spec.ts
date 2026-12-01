// Routing-config e2e (real Postgres). Stub principal guard (no better-auth);
// each tenant's default tier + provider/models are seeded through the port.
import { randomBytes, randomUUID } from 'node:crypto';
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
  userPrincipal,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { configureApp } from '../../src/app.setup';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import { RoutingConfigModule } from '../../src/routing-config/routing-config.module';
import { COMPOSE_HINT } from '../tenancy/harness';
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

interface Tenant {
  userId: string;
  principal: Principal;
  modelIds: string[];
  /** A model on a BATCH-CAPABLE provider (add-batch-mode-routing). */
  batchModelId: string;
  /**
   * A model on the SAME aggregator provider that the catalog sells no batch tier for
   * (fix-batch-capability-and-chain-alignment). Its provider carries the seam; the
   * model does not carry the SKU.
   */
  bareAggModelId: string;
}

async function seedTenant(port: PersistencePort, pool: Pool, label: string): Promise<Tenant> {
  const userId = (
    await pool.query<{ id: string }>(
      `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
      [label, `${label}-${Date.now()}@routing.test`],
    )
  ).rows[0]!.id;
  const principal = userPrincipal(userId);
  await port.ensureDefaultTier(principal);
  const provider = await port.providers.insert(principal, {
    name: 'p',
    kind: 'api_key',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.example.com',
  });
  const modelIds: string[] = [];
  for (const ext of ['m-a', 'm-b', 'm-c']) {
    const m = await port.models.createForProvider(principal, provider.id, { externalModelId: ext });
    modelIds.push(m!.id);
  }
  // A BATCH-CAPABLE provider too (add-batch-mode-routing): the provider above is on
  // no batch family, so a reservation naming its models is correctly refused — the
  // accepted path needs one that qualifies.
  const batchProvider = await port.providers.insert(principal, {
    name: 'p-batch',
    kind: 'api_key',
    protocol: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
  });
  const batchModel = await port.models.createForProvider(principal, batchProvider.id, {
    externalModelId: 'm-batchable',
  });
  // On an AGGREGATOR the seam is not enough: batch is a per-model SKU, and the twin row
  // is the aggregator's own record of which models carry one
  // (fix-batch-capability-and-chain-alignment). Written through the real port so the
  // classification comes from the same place production reads it.
  await port.models.createForProvider(principal, batchProvider.id, {
    externalModelId: 'm-batchable:batch',
    variant: 'batch',
  });
  const bareAgg = await port.models.createForProvider(principal, batchProvider.id, {
    externalModelId: 'm-not-batchable',
  });
  return {
    userId,
    principal,
    modelIds,
    batchModelId: batchModel!.id,
    bareAggModelId: bareAgg!.id,
  };
}

describe('routing-config e2e', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let port: PersistencePort;
  let A: Tenant;
  let B: Tenant;

  /** The instance's turn total, below the database's 24 h ceiling so the service's own bound is
   * the one a too-long deadline meets (add-bridge-fallback). */
  const TURN_TOTAL_MS = 43_200_000;
  const savedTotal = process.env['BRIDGE_TURN_TOTAL_MS'];

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['MODE'] = 'selfhosted';
    process.env['BIND_ADDRESS'] = '127.0.0.1';
    process.env['BRIDGE_TURN_TOTAL_MS'] = String(TURN_TOTAL_MS);
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    const moduleRef = await Test.createTestingModule({
      imports: [RoutingConfigModule],
      providers: [{ provide: APP_GUARD, useClass: TestPrincipalGuard }],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init(); // runs migrations
    server = app.getHttpServer();
    port = app.get<PersistencePort>(PERSISTENCE_PORT);
    A = await seedTenant(port, pool, 'routeA');
    B = await seedTenant(port, pool, 'routeB');
  }, 60_000);

  afterAll(async () => {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[A.userId, B.userId]]);
    await app.close();
    await pool.end();
    if (savedTotal === undefined) delete process.env['BRIDGE_TURN_TOTAL_MS'];
    else process.env['BRIDGE_TURN_TOTAL_MS'] = savedTotal;
  });

  const asA = (m: 'get' | 'post' | 'patch' | 'delete' | 'put', path: string) =>
    request(server)[m](path).set('x-test-user', A.userId);
  const asB = (m: 'get' | 'post' | 'patch' | 'delete' | 'put', path: string) =>
    request(server)[m](path).set('x-test-user', B.userId);

  // --- tiers ---

  it('seeds a default tier and does CRUD, protecting default', async () => {
    const list = await asA('get', '/api/routing/tiers');
    expect(list.status).toBe(200);
    expect(list.body.some((t: { key: string }) => t.key === 'default')).toBe(true);
    const defaultId = list.body.find((t: { key: string }) => t.key === 'default').id;

    expect((await asA('post', '/api/routing/tiers').send({ key: 'auto' })).status).toBe(422);
    const created = await asA('post', '/api/routing/tiers').send({ key: 'fast', displayName: 'F' });
    expect(created.status).toBe(201);
    expect((await asA('post', '/api/routing/tiers').send({ key: 'fast' })).status).toBe(409);

    const patched = await asA('patch', `/api/routing/tiers/${created.body.id}`).send({
      displayName: 'Renamed',
    });
    expect(patched.body).toMatchObject({ key: 'fast', displayName: 'Renamed' });

    // A-44: a nullable field can be CLEARED by an explicit null (not rejected 4xx,
    // not silently ignored) — displayName/description are `@IsOptional` (null-tolerant)
    // and the update persists the null.
    const cleared = await asA('patch', `/api/routing/tiers/${created.body.id}`).send({
      displayName: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.displayName).toBeNull();

    expect((await asA('delete', `/api/routing/tiers/${defaultId}`)).status).toBe(422);
    expect((await asA('delete', `/api/routing/tiers/${created.body.id}`)).status).toBe(200);
  });

  // --- entries ---

  it('replaces the ordered chain, enforcing cap/dedupe/ownership', async () => {
    const tiers = await asA('get', '/api/routing/tiers');
    const defaultId = tiers.body.find((t: { key: string }) => t.key === 'default').id;
    const entriesUrl = `/api/routing/tiers/${defaultId}/entries`;

    const put = await asA('put', entriesUrl).send({ modelIds: A.modelIds });
    expect(put.status).toBe(200);
    expect(put.body.map((e: { position: number; modelId: string }) => e.position)).toEqual([
      0, 1, 2,
    ]);

    const get = await asA('get', entriesUrl);
    expect(get.body.map((e: { modelId: string }) => e.modelId)).toEqual(A.modelIds);
    expect(get.body[0].model.externalModelId).toBe('m-a');

    // Reorder + unassign (shorter list).
    const reordered = await asA('put', entriesUrl).send({
      modelIds: [A.modelIds[2], A.modelIds[0]],
    });
    expect(reordered.body.map((e: { modelId: string }) => e.modelId)).toEqual([
      A.modelIds[2],
      A.modelIds[0],
    ]);

    // Over-cap (6) → 4xx; duplicate → 422; another tenant's model → 422.
    expect(
      (await asA('put', entriesUrl).send({ modelIds: [...A.modelIds, ...A.modelIds] })).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await asA('put', entriesUrl).send({ modelIds: [A.modelIds[0], A.modelIds[0]] })).status,
    ).toBe(422);
    expect((await asA('put', entriesUrl).send({ modelIds: [B.modelIds[0]] })).status).toBe(422);
  });

  it('carries entry mode on both body forms, and never clears it by omission', async () => {
    const tiers = await asA('get', '/api/routing/tiers');
    const defaultId = tiers.body.find((t: { key: string }) => t.key === 'default').id;
    const entriesUrl = `/api/routing/tiers/${defaultId}/entries`;
    type Entry = { modelId: string; mode: string; position: number };

    // The canonical body. `entries` must be DECLARED on the DTO or the global
    // ValidationPipe's `forbidNonWhitelisted` would 400 it before any service logic.
    const put = await asA('put', entriesUrl).send({
      entries: [{ modelId: A.batchModelId, mode: 'batch' }, { modelId: A.modelIds[0] }],
    });
    expect(put.status).toBe(200);
    expect(put.body.map((e: Entry) => [e.modelId, e.mode])).toEqual([
      [A.batchModelId, 'batch'],
      [A.modelIds[0], 'any'],
    ]);

    // A bare-id reorder — what every client predating the field sends, and what the
    // dashboard's own optimistic queue sends. It must PRESERVE the reservation.
    const reordered = await asA('put', entriesUrl).send({
      modelIds: [A.modelIds[0], A.batchModelId],
    });
    expect(reordered.status).toBe(200);
    const byModel = new Map(reordered.body.map((e: Entry) => [e.modelId, e]));
    expect((byModel.get(A.batchModelId) as Entry).mode).toBe('batch');
    expect((byModel.get(A.batchModelId) as Entry).position).toBe(1);
    expect((byModel.get(A.modelIds[0]) as Entry).mode).toBe('any');

    // Reserving a model whose provider has no batch API is refused, by name.
    const refused = await asA('put', entriesUrl).send({
      entries: [{ modelId: A.modelIds[0], mode: 'batch' }],
    });
    expect(refused.status).toBe(422);
    expect(String(refused.body.message)).toMatch(/cannot be reserved for batch/);

    // And so is one on the SAME aggregator provider that qualified above — the seam is
    // shared, the batch SKU is not. This is the reservation the dashboard stopped
    // offering; accepting it here would have left the tenant to discover it as a refused
    // submission, or a job discarded for having no computable ceiling.
    const noSku = await asA('put', entriesUrl).send({
      entries: [{ modelId: A.bareAggModelId, mode: 'batch' }],
    });
    expect(noSku.status).toBe(422);
    expect(String(noSku.body.message)).toMatch(/publishes no batch tier for this model/);
    // Unreserved, the very same model is fine: the refusal is about the reservation, not
    // about the model being unusable. Two entries, so the chain the closing assertion
    // reads is still the one the last ACCEPTED write left.
    expect(
      (await asA('put', entriesUrl).send({ modelIds: [A.modelIds[0], A.bareAggModelId] })).status,
    ).toBe(200);

    // Exactly one form: neither, or both, is ambiguous rather than a silent pick.
    expect((await asA('put', entriesUrl).send({})).status).toBe(422);
    expect(
      (await asA('put', entriesUrl).send({ modelIds: [A.modelIds[0]], entries: [] })).status,
    ).toBe(422);
    // An unknown mode is rejected by the DTO, not stored.
    expect(
      (
        await asA('put', entriesUrl).send({
          entries: [{ modelId: A.modelIds[0], mode: 'nightly' }],
        })
      ).status,
    ).toBe(400);
    // An explicit `null` is a clean 400, never "absent". Read as absent it would pass
    // the exactly-one-form check and `?? []` would silently CLEAR the chain.
    expect((await asA('put', entriesUrl).send({ modelIds: null })).status).toBe(400);
    expect((await asA('put', entriesUrl).send({ entries: null })).status).toBe(400);
    expect(
      (await asA('put', entriesUrl).send({ entries: [{ modelId: A.modelIds[0], mode: null }] }))
        .status,
    ).toBe(400);
    // ...and the chain is still what the last accepted write left.
    const after = await asA('get', entriesUrl);
    expect(after.body.length).toBe(2);
  });

  it('settles tier ownership before judging its contents, and names an unowned model', async () => {
    const tiers = await asA('get', '/api/routing/tiers');
    const defaultId = tiers.body.find((t: { key: string }) => t.key === 'default').id;

    // B's tier, with a reservation A's own model cannot honour. The seam check must
    // not answer first — that would make another tenant's tier id distinguishable
    // from a missing one (invariant 5).
    const bTiers = await request(server).get('/api/routing/tiers').set('x-test-user', B.userId);
    const bDefault = bTiers.body.find((t: { key: string }) => t.key === 'default').id;
    const cross = await asA('put', `/api/routing/tiers/${bDefault}/entries`).send({
      entries: [{ modelId: A.modelIds[0], mode: 'batch' }],
    });
    expect(cross.status).toBe(404);

    // A model that is not the principal's is an unknown model, not a provider defect:
    // "its provider has no batch API" would describe someone else's configuration.
    const unowned = await asA('put', `/api/routing/tiers/${defaultId}/entries`).send({
      entries: [{ modelId: B.modelIds[0], mode: 'batch' }],
    });
    expect(unowned.status).toBe(422);
    expect(String(unowned.body.message)).toMatch(/not among your models/);
    expect(String(unowned.body.message)).not.toMatch(/batch API/);
  });

  // --- rules ---

  it('does rule CRUD with target validation and priority bounds', async () => {
    const okTier = await asA('post', '/api/routing/rules').send({
      matchType: 'header',
      headerValue: 'fast',
      target: 'tier:default',
    });
    expect(okTier.status).toBe(201);
    expect(okTier.body.headerName).toBe('x-polyrouter-tier');

    const okModel = await asA('post', '/api/routing/rules').send({
      matchType: 'header',
      headerName: 'X-Route',
      headerValue: 'm',
      target: `model:${A.modelIds[0]}`,
    });
    expect(okModel.body.headerName).toBe('x-route');

    expect(
      (
        await asA('post', '/api/routing/rules').send({
          matchType: 'header',
          headerValue: 'x',
          target: 'tier:ghost',
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await asA('post', '/api/routing/rules').send({
          matchType: 'header',
          headerValue: 'x',
          target: 'bogus',
        })
      ).status,
    ).toBe(422);
    // A-25: a target naming ANOTHER tenant's model is rejected (write-time referential
    // integrity is owner-scoped — never resolves across the tenant boundary).
    expect(
      (
        await asA('post', '/api/routing/rules').send({
          matchType: 'header',
          headerValue: 'x',
          target: `model:${B.modelIds[0]}`,
        })
      ).status,
    ).toBe(422);
    // header rule without a header_value → 422
    expect(
      (
        await asA('post', '/api/routing/rules').send({
          matchType: 'header',
          target: 'tier:default',
        })
      ).status,
    ).toBe(422);
    // priority out of range → 4xx (DTO bound), never a 500
    expect(
      (
        await asA('post', '/api/routing/rules').send({
          matchType: 'header',
          headerValue: 'x',
          target: 'tier:default',
          priority: 2_000_000,
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);

    const del = await asA('delete', `/api/routing/rules/${okModel.body.id}`);
    expect(del.status).toBe(200);
  });

  // --- auto_workload rules (add-workload-routing D5) ---

  it('does auto_workload rule CRUD: class pairing, null-clear, reserved classes, listing', async () => {
    const asB = (m: 'get' | 'post' | 'patch' | 'delete', path: string) =>
      request(server)[m](path).set('x-test-user', B.userId);
    const coding = await asA('post', '/api/routing/tiers').send({ key: 'coding' });
    expect(coding.status).toBe(201);

    // Happy path: ONE class, no header_value, target validated like any rule.
    const created = await asA('post', '/api/routing/rules').send({
      matchType: 'auto_workload',
      workloadClass: 'code',
      target: 'tier:coding',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      matchType: 'auto_workload',
      workloadClass: 'code',
      headerValue: null,
      target: 'tier:coding',
    });
    // The listing carries the class (the dashboard's Workload-targets card reads it).
    const listed = await asA('get', '/api/routing/rules');
    expect(listed.status).toBe(200);
    expect(listed.body.find((r: { id: string }) => r.id === created.body.id)).toMatchObject({
      workloadClass: 'code',
    });
    expect(
      listed.body
        .filter((r: { matchType: string }) => r.matchType !== 'auto_workload')
        .every((r: { workloadClass: unknown }) => r.workloadClass === null),
    ).toBe(true);

    // Rejected shapes — a clean 4xx, never a constraint 500.
    const rejects: Array<Record<string, unknown>> = [
      { matchType: 'auto_workload', target: 'tier:coding' }, // no class
      { matchType: 'auto_workload', workloadClass: 'none', target: 'tier:coding' }, // telemetry-only class
      { matchType: 'auto_workload', workloadClass: 'bogus', target: 'tier:coding' }, // unknown class
      {
        matchType: 'auto_workload',
        workloadClass: 'code',
        headerValue: 'x',
        target: 'tier:coding',
      },
      { matchType: 'auto_workload', workloadClass: 'code', headerValue: '', target: 'tier:coding' }, // '' is not null (clink r5 M1)
      { matchType: 'header', headerValue: 'x', workloadClass: 'code', target: 'tier:coding' },
      { matchType: 'default', workloadClass: 'vision', target: 'tier:coding' },
      { matchType: 'auto_workload', workloadClass: 'code', target: 'tier:ghost' }, // target validation still applies
    ];
    for (const body of rejects) {
      const res = await asA('post', '/api/routing/rules').send(body);
      expect([400, 422]).toContain(res.status);
    }

    // Reserved classes (semantic-only today) are still VALID rule targets —
    // the rule is inert until a source emits them, never a validation error.
    for (const cls of ['research', 'writing', 'vision', 'structured']) {
      const r = await asA('post', '/api/routing/rules').send({
        matchType: 'auto_workload',
        workloadClass: cls,
        target: 'tier:coding',
      });
      expect(r.status).toBe(201);
      expect((await asA('delete', `/api/routing/rules/${r.body.id}`)).status).toBe(200);
    }

    // PATCH validates the EFFECTIVE merged row.
    expect(
      (
        await asA('patch', `/api/routing/rules/${created.body.id}`).send({
          workloadClass: 'vision',
        })
      ).body,
    ).toMatchObject({ matchType: 'auto_workload', workloadClass: 'vision' });
    // Clearing the class on a still-auto_workload row → 422 (pairing).
    expect(
      (await asA('patch', `/api/routing/rules/${created.body.id}`).send({ workloadClass: null }))
        .status,
    ).toBe(422);
    // Adding a header_value to an auto_workload row → 422.
    expect(
      (await asA('patch', `/api/routing/rules/${created.body.id}`).send({ headerValue: 'x' }))
        .status,
    ).toBe(422);
    // '' is not null either — a clean 422, never the DB CHECK → 500 (clink r5 M1).
    expect(
      (await asA('patch', `/api/routing/rules/${created.body.id}`).send({ headerValue: '' }))
        .status,
    ).toBe(422);
    // Moving the type away WITHOUT clearing the class → 422 (class forbidden there).
    expect(
      (await asA('patch', `/api/routing/rules/${created.body.id}`).send({ matchType: 'default' }))
        .status,
    ).toBe(422);
    // The atomic move: type + explicit null class in ONE patch → 200, class cleared.
    const moved = await asA('patch', `/api/routing/rules/${created.body.id}`).send({
      matchType: 'default',
      workloadClass: null,
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ matchType: 'default', workloadClass: null });
    // And back: type without a class → 422; type + class → 200.
    expect(
      (
        await asA('patch', `/api/routing/rules/${created.body.id}`).send({
          matchType: 'auto_workload',
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await asA('patch', `/api/routing/rules/${created.body.id}`).send({
          matchType: 'auto_workload',
          workloadClass: 'code',
        })
      ).status,
    ).toBe(200);

    // Tenant isolation by id: B can neither read-modify nor delete A's rule.
    expect(
      (
        await asB('patch', `/api/routing/rules/${created.body.id}`).send({
          workloadClass: 'vision',
        })
      ).status,
    ).toBe(404);
    expect((await asB('delete', `/api/routing/rules/${created.body.id}`)).status).toBe(404);
    expect(
      (await asB('get', '/api/routing/rules')).body.some(
        (r: { id: string }) => r.id === created.body.id,
      ),
    ).toBe(false);

    expect((await asA('delete', `/api/routing/rules/${created.body.id}`)).status).toBe(200);
    expect((await asA('delete', `/api/routing/tiers/${coding.body.id}`)).status).toBe(200);
  });

  it('band rules may carry a class SCOPE; PATCH merges keep or refuse it (add-workload-scoped-bands)', async () => {
    const coding = await asA('post', '/api/routing/tiers').send({ key: 'strong-code' });
    expect(coding.status).toBe(201);
    // A scoped band rule is accepted and listed with its class.
    const scoped = await asA('post', '/api/routing/rules').send({
      matchType: 'auto_high',
      workloadClass: 'code',
      target: 'tier:strong-code',
    });
    expect(scoped.status).toBe(201);
    expect(scoped.body).toMatchObject({
      matchType: 'auto_high',
      workloadClass: 'code',
      headerValue: null,
    });
    const listed = await asA('get', '/api/routing/rules');
    expect(listed.body.find((r: { id: string }) => r.id === scoped.body.id)).toMatchObject({
      workloadClass: 'code',
    });
    // A generic band rule stays unscoped; a band rule with `none`/unknown is rejected.
    const generic = await asA('post', '/api/routing/rules').send({
      matchType: 'auto_low',
      target: 'tier:default',
    });
    expect(generic.status).toBe(201);
    expect(generic.body.workloadClass).toBeNull();
    for (const cls of ['none', 'bogus']) {
      expect([400, 422]).toContain(
        (
          await asA('post', '/api/routing/rules').send({
            matchType: 'auto_low',
            workloadClass: cls,
            target: 'tier:default',
          })
        ).status,
      );
    }
    // header/default never carry a class.
    expect([400, 422]).toContain(
      (
        await asA('post', '/api/routing/rules').send({
          matchType: 'default',
          workloadClass: 'code',
          target: 'tier:default',
        })
      ).status,
    );
    // PATCH merges: scoped band → header without clearing → 422; scoped band → auto_workload keeps the class;
    // unscoped band → auto_workload without a class → 422; auto_workload → auto_high keeps the class as a scope.
    expect(
      (
        await asA('patch', `/api/routing/rules/${scoped.body.id}`).send({
          matchType: 'header',
          headerValue: 'x',
        })
      ).status,
    ).toBe(422);
    const toClaim = await asA('patch', `/api/routing/rules/${scoped.body.id}`).send({
      matchType: 'auto_workload',
    });
    expect(toClaim.status).toBe(200);
    expect(toClaim.body).toMatchObject({ matchType: 'auto_workload', workloadClass: 'code' });
    expect(
      (
        await asA('patch', `/api/routing/rules/${generic.body.id}`).send({
          matchType: 'auto_workload',
        })
      ).status,
    ).toBe(422);
    const backToBand = await asA('patch', `/api/routing/rules/${scoped.body.id}`).send({
      matchType: 'auto_high',
    });
    expect(backToBand.status).toBe(200);
    expect(backToBand.body).toMatchObject({ matchType: 'auto_high', workloadClass: 'code' });
    // A scoped band PATCHed to a different class keeps working; clearing the class makes it generic.
    expect(
      (await asA('patch', `/api/routing/rules/${scoped.body.id}`).send({ workloadClass: 'vision' }))
        .body.workloadClass,
    ).toBe('vision');
    expect(
      (await asA('patch', `/api/routing/rules/${scoped.body.id}`).send({ workloadClass: null }))
        .body.workloadClass,
    ).toBeNull();
    for (const id of [scoped.body.id, generic.body.id])
      expect((await asA('delete', `/api/routing/rules/${id}`)).status).toBe(200);
    expect((await asA('delete', `/api/routing/tiers/${coding.body.id}`)).status).toBe(200);
  });

  it('DB CHECKs refuse malformed workload rows even when the API is bypassed (add-workload-routing 1.1)', async () => {
    const insert = (matchType: string, workloadClass: string | null, headerValue: string | null) =>
      pool.query(
        `INSERT INTO routing_rule (id, owner_user_id, match_type, header_value, workload_class, target)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'tier:default')`,
        [A.userId, matchType, headerValue, workloadClass],
      );
    // add-workload-scoped-bands: the three-way SCOPE check replaces W-2's pairing.
    await expect(insert('auto_workload', null, null)).rejects.toThrow(
      /routing_rule_workload_class_scope/,
    );
    await expect(insert('header', 'code', 'x')).rejects.toThrow(
      /routing_rule_workload_class_scope/,
    );
    await expect(insert('default', 'code', null)).rejects.toThrow(
      /routing_rule_workload_class_scope/,
    );
    await expect(insert('auto_workload', 'none', null)).rejects.toThrow(
      /routing_rule_workload_class_valid/,
    );
    await expect(insert('auto_workload', 'code', 'x')).rejects.toThrow(
      /routing_rule_workload_no_header_value/,
    );
    // The well-formed rows are accepted (and cleaned up): a claim with its class, a
    // band with a class SCOPE, and a band without one.
    await insert('auto_workload', 'code', null);
    await insert('auto_high', 'code', null);
    await insert('auto_low', null, null);
    const del = await pool.query(
      `DELETE FROM routing_rule WHERE owner_user_id = $1 AND match_type IN ('auto_workload','auto_high','auto_low')`,
      [A.userId],
    );
    expect(del.rowCount).toBe(3);
  });

  it('persists a rule when its target tier is deleted; the key can be recreated', async () => {
    const temp = await asA('post', '/api/routing/tiers').send({ key: 'temp' });
    const ruleRes = await asA('post', '/api/routing/rules').send({
      matchType: 'header',
      headerValue: 't',
      target: 'tier:temp',
    });
    expect((await asA('delete', `/api/routing/tiers/${temp.body.id}`)).status).toBe(200);

    // The rule is NOT rewritten/deleted — its target persists (now unresolved; #10's concern).
    const stillThere = await asA('get', `/api/routing/rules/${ruleRes.body.id}`);
    expect(stillThere.body.target).toBe('tier:temp');

    // The key is free to recreate (late-bound targets rebind at #10).
    expect((await asA('post', '/api/routing/tiers').send({ key: 'temp' })).status).toBe(201);
    await asA('delete', `/api/routing/rules/${ruleRes.body.id}`);
  });

  it('rejects an explicit null on a non-nullable rule field with 4xx, not 500 (E10.1)', async () => {
    const created = await asA('post', '/api/routing/rules').send({
      matchType: 'header',
      headerValue: 'x',
      target: `model:${A.modelIds[0]}`,
    });
    expect(created.status).toBe(201);
    const id = created.body.id;
    for (const bad of [
      { target: null },
      { priority: null },
      { matchType: null },
      { headerName: null },
    ]) {
      const res = await asA('patch', `/api/routing/rules/${id}`).send(bad);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500); // 4xx validation, NOT a 500 (TypeError/NOT NULL)
    }
    // POST with an explicit null target is also a 4xx, not a 500.
    const post = await asA('post', '/api/routing/rules').send({
      matchType: 'header',
      headerValue: 'x',
      target: null,
    });
    expect(post.status).toBeGreaterThanOrEqual(400);
    expect(post.status).toBeLessThan(500);
    // The stored rule is unchanged by the rejected PATCHes.
    const after = await asA('get', `/api/routing/rules/${id}`);
    expect(after.body.target).toBe(`model:${A.modelIds[0]}`);
    await asA('delete', `/api/routing/rules/${id}`);
  });

  it('re-compacts tier positions when a position-0 provider is deleted (E10.2)', async () => {
    // A cross-provider chain so deleting the primary's provider leaves a healthy survivor.
    const p1 = await port.providers.insert(A.principal, {
      name: 'e10p1',
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://e10a.example.com',
    });
    const mm1 = (await port.models.createForProvider(A.principal, p1.id, {
      externalModelId: 'e10-m1',
    }))!;
    const p2 = await port.providers.insert(A.principal, {
      name: 'e10p2',
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://e10b.example.com',
    });
    const mm2 = (await port.models.createForProvider(A.principal, p2.id, {
      externalModelId: 'e10-m2',
    }))!;
    const tier = await asA('post', '/api/routing/tiers').send({ key: 'e10tier' });
    await asA('put', `/api/routing/tiers/${tier.body.id}/entries`).send({
      modelIds: [mm1.id, mm2.id],
    });

    // Delete p1 (owns the position-0 model) — the cascade removes mm1's entry.
    expect(await port.providers.remove(A.principal, p1.id)).toBe(true);

    // The tier is re-compacted: the survivor mm2 is now position 0 (routable), not left at 1.
    const entries = await port.routingEntries.listForTier(A.principal, tier.body.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.modelId).toBe(mm2.id);
    expect(entries[0]!.position).toBe(0);

    // Deleting the sole remaining provider leaves the tier genuinely empty.
    expect(await port.providers.remove(A.principal, p2.id)).toBe(true);
    expect(await port.routingEntries.listForTier(A.principal, tier.body.id)).toHaveLength(0);
  });

  // --- the batch bridge's opt-in (add-batch-bridge task 5.2) ---

  /** One open bridged job for `tierKey`, seeded through the real claim accessor. */
  const seedOpenBridgedJob = async (tenant: Tenant, tierKey: string): Promise<void> => {
    const agentId = (
      await pool.query<{ id: string }>(
        `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
         VALUES (gen_random_uuid(), $1, 'bridge-agent', $2, $3, 'curl') RETURNING id`,
        [tenant.userId, randomBytes(32).toString('hex'), `poly_${randomUUID().slice(0, 12)}`],
      )
    ).rows[0]!.id;
    const claimed = await port.bridge.claim(
      tenant.principal,
      {
        job: {
          id: randomUUID(),
          agentId,
          providerId: 'prov-1',
          modelId: 'model-1',
          tierAssigned: tierKey,
          endpoint: '/v1/messages',
          protocol: 'anthropic_compatible',
          providerKind: 'api_key',
          itemCount: 1,
          estimatedInputTokens: 120,
          priceMode: 'batch',
          inputPriceSnapshot: 1.5,
          outputPriceSnapshot: 7.5,
          cacheReadPriceSnapshot: null,
          cacheWritePriceSnapshot: null,
          cacheWrite1hPriceSnapshot: null,
          cacheWrite1hBasis: null,
          cacheWrite1hBasisUrl: null,
          priceVersionId: null,
          priceSource: 'bundled',
          syncInputPriceSnapshot: null,
          syncOutputPriceSnapshot: null,
          syncCacheReadPriceSnapshot: null,
          syncCacheWritePriceSnapshot: null,
          syncCacheWrite1hPriceSnapshot: null,
          syncPriceSource: null,
          reservedCeilingMicros: 5_000,
          completionWindowMs: 86_400_000,
        },
        bridgeKey: randomBytes(32).toString('hex'),
        bridgeSlot: 0,
        requestedMaxTokens: 4_096,
        limits: {
          maxOpenPerAgent: 16,
          maxResubmits: 3,
          resubmitWindowMs: 3_600_000,
          identicalSlots: 4,
          retryAfterS: 10,
          drainHorizonMs: 90_000_000,
        },
        entryPosition: 0,
        deadlineAt: new Date(Date.now() + 3 * 3_600_000),
      },
      () => undefined,
    );
    expect('row' in claimed).toBe(true);
  };

  it('opts a tier into the bridge only when it can be bridged, and states the open work (task 5.2)', async () => {
    type TierBody = { id: string; key: string; interactiveMode: string; openBridgedJobs?: number };
    const entriesOf = (tierId: string) => `/api/routing/tiers/${tierId}/entries`;

    // A tier is always created refusing; a create body naming the mode is a 400 that creates
    // nothing (the whitelist), not a silently ignored field.
    const created = await asA('post', '/api/routing/tiers').send({ key: 'bridged' });
    expect(created.status).toBe(201);
    expect((created.body as TierBody).interactiveMode).toBe('refuse');
    const id = (created.body as TierBody).id;
    for (const mode of ['bridge', 'refuse']) {
      const refused = await asA('post', '/api/routing/tiers').send({
        key: `named-${mode}`,
        interactiveMode: mode,
      });
      expect(refused.status).toBe(400);
    }
    const listed = await asA('get', '/api/routing/tiers');
    expect(listed.body.some((t: TierBody) => t.key.startsWith('named-'))).toBe(false);
    expect(listed.body.every((t: TierBody) => typeof t.interactiveMode === 'string')).toBe(true);

    // An empty tier is refused by name, and nothing changes.
    const empty = await asA('patch', `/api/routing/tiers/${id}`).send({
      interactiveMode: 'bridge',
    });
    expect(empty.status).toBe(422);
    expect(String(empty.body.message)).toMatch(/no entries/);
    expect((await asA('get', `/api/routing/tiers/${id}`)).body.interactiveMode).toBe('refuse');

    // A mixed tier is refused by name.
    await asA('put', entriesOf(id))
      .send({ entries: [{ modelId: A.batchModelId, mode: 'batch' }, { modelId: A.modelIds[0] }] })
      .expect(200);
    const mixed = await asA('patch', `/api/routing/tiers/${id}`).send({
      interactiveMode: 'bridge',
    });
    expect(mixed.status).toBe(422);
    expect(String(mixed.body.message)).toMatch(/reserved for batch/);

    // A tier whose first reserved entry has no batch seam is refused by name. The PUT would
    // refuse that reservation, so the chain is stored through the port: the question here is
    // what the PATCH decides about a STORED chain.
    await port.routingEntries.replaceForTier(A.principal, id, [
      { modelId: A.modelIds[0]!, mode: 'batch' },
    ]);
    const noSeam = await asA('patch', `/api/routing/tiers/${id}`).send({
      interactiveMode: 'bridge',
    });
    expect(noSeam.status).toBe(422);
    expect(String(noSeam.body.message)).toMatch(/no batch API/);
    expect((await asA('get', `/api/routing/tiers/${id}`)).body.interactiveMode).toBe('refuse');

    // Wholly reserved, led by a seam-bearing entry: accepted, and every later read says so.
    await asA('put', entriesOf(id))
      .send({ entries: [{ modelId: A.batchModelId, mode: 'batch' }] })
      .expect(200);
    const opted = await asA('patch', `/api/routing/tiers/${id}`).send({
      interactiveMode: 'bridge',
    });
    expect(opted.status).toBe(200);
    expect((opted.body as TierBody).interactiveMode).toBe('bridge');
    expect((opted.body as TierBody).openBridgedJobs).toBeUndefined();
    expect((await asA('get', `/api/routing/tiers/${id}`)).body.interactiveMode).toBe('bridge');
    expect(
      (await asA('get', '/api/routing/tiers')).body.find((t: TierBody) => t.id === id)
        .interactiveMode,
    ).toBe('bridge');

    // A chain edit never fails on the tier's mode, and leaves the bridge stored but inert.
    await asA('put', entriesOf(id))
      .send({ entries: [{ modelId: A.batchModelId, mode: 'batch' }, { modelId: A.modelIds[1] }] })
      .expect(200);
    expect((await asA('get', `/api/routing/tiers/${id}`)).body.interactiveMode).toBe('bridge');
    await asA('put', entriesOf(id)).send({ modelIds: [] }).expect(200);
    expect((await asA('get', `/api/routing/tiers/${id}`)).body.interactiveMode).toBe('bridge');
    // ...and an EMPTY stored-bridge tier cannot be opted in afresh, but a wholly reserved
    // chain still saves without refusal.
    await asA('put', entriesOf(id))
      .send({ entries: [{ modelId: A.batchModelId, mode: 'batch' }] })
      .expect(200);

    // The default tier is never bridged, even wholly reserved; the store says so too.
    const defaultId = (await asA('get', '/api/routing/tiers')).body.find(
      (t: TierBody) => t.key === 'default',
    ).id as string;
    await asA('put', entriesOf(defaultId))
      .send({ entries: [{ modelId: A.batchModelId, mode: 'batch' }] })
      .expect(200);
    const onDefault = await asA('patch', `/api/routing/tiers/${defaultId}`).send({
      interactiveMode: 'bridge',
    });
    expect(onDefault.status).toBe(422);
    expect((await asA('get', `/api/routing/tiers/${defaultId}`)).body.interactiveMode).toBe(
      'refuse',
    );
    await expect(
      pool.query(`UPDATE tier SET interactive_mode = 'bridge' WHERE id = $1`, [defaultId]),
    ).rejects.toThrow(/tier_default_never_bridged/);
    // Leave the default tier as the other tests expect to find it.
    await asA('put', entriesOf(defaultId)).send({ modelIds: A.modelIds }).expect(200);

    // Another value, or an explicit null, is a 400.
    for (const bad of ['maybe', null, 7]) {
      expect(
        (await asA('patch', `/api/routing/tiers/${id}`).send({ interactiveMode: bad })).status,
      ).toBe(400);
    }
    expect((await asA('get', `/api/routing/tiers/${id}`)).body.interactiveMode).toBe('bridge');

    // Turning it off is always accepted and states the open work, owner-scoped by tier key.
    await seedOpenBridgedJob(A, 'bridged');
    await seedOpenBridgedJob(A, 'bridged');
    await seedOpenBridgedJob(B, 'bridged'); // another tenant's tier of the same key: not counted
    const off = await asA('patch', `/api/routing/tiers/${id}`).send({ interactiveMode: 'refuse' });
    expect(off.status).toBe(200);
    expect((off.body as TierBody).interactiveMode).toBe('refuse');
    expect((off.body as TierBody).openBridgedJobs).toBe(2);
    // refuse is accepted on any chain, with nothing open: reports zero.
    const plain = await asA('post', '/api/routing/tiers').send({ key: 'plain-tier' });
    const plainOff = await asA('patch', `/api/routing/tiers/${plain.body.id}`).send({
      interactiveMode: 'refuse',
    });
    expect(plainOff.status).toBe(200);
    expect((plainOff.body as TierBody).openBridgedJobs).toBe(0);
    await asA('delete', `/api/routing/tiers/${plain.body.id}`).expect(200);

    // A delete succeeds and reports the work it ends; the jobs themselves remain.
    const del = await asA('delete', `/api/routing/tiers/${id}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true, openBridgedJobs: 2 });
    const left = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM batch_job WHERE owner_user_id = $1 AND tier_assigned = 'bridged'`,
      [A.userId],
    );
    expect(Number(left.rows[0]!.n)).toBe(2);
    // Another tenant cannot read A's tier mode, switch it, or learn its open count.
    expect((await asB('get', `/api/routing/tiers/${id}`)).status).toBe(404);
  });

  // --- the walk's per-attempt deadline (add-bridge-fallback D13) ---

  it("carries a tier's per-attempt deadline and the instance total, sets it within its bounds, and never rewrites a stored attempt deadline", async () => {
    type TierBody = {
      id: string;
      key: string;
      bridgeAttemptDeadlineMs: number;
      bridgeTurnTotalMs: number;
    };
    const read = { bridgeAttemptDeadlineMs: 10_800_000, bridgeTurnTotalMs: TURN_TOTAL_MS };

    // A created tier, the seeded default and a row written without the column all read 3 hours.
    const created = await asA('post', '/api/routing/tiers').send({ key: 'walked' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject(read);
    const id = (created.body as TierBody).id;
    const legacyId = (
      await pool.query<{ id: string }>(
        `INSERT INTO tier (id, owner_user_id, key) VALUES (gen_random_uuid(), $1, 'legacy-tier')
         RETURNING id`,
        [A.userId],
      )
    ).rows[0]!.id;
    const listed = (await asA('get', '/api/routing/tiers')).body as TierBody[];
    for (const row of listed) expect(row).toMatchObject(read);
    expect(listed.map((t) => t.key)).toEqual(expect.arrayContaining(['default', 'legacy-tier']));
    expect((await asA('get', `/api/routing/tiers/${legacyId}`)).body).toMatchObject(read);

    // A PATCH naming it alone is accepted, and every later read returns it.
    const patched = await asA('patch', `/api/routing/tiers/${id}`).send({
      bridgeAttemptDeadlineMs: 7_200_000,
    });
    expect(patched.status).toBe(200);
    expect(patched.body.bridgeAttemptDeadlineMs).toBe(7_200_000);
    expect((await asA('get', `/api/routing/tiers/${id}`)).body.bridgeAttemptDeadlineMs).toBe(
      7_200_000,
    );

    // Out of bounds, above this instance's total, a fraction or an explicit null: refused, with
    // the stored value unchanged.
    const tooLong = await asA('patch', `/api/routing/tiers/${id}`).send({
      bridgeAttemptDeadlineMs: TURN_TOTAL_MS + 1_000,
    });
    expect(tooLong.status).toBe(422);
    expect(String(tooLong.body.message)).toMatch(/BRIDGE_TURN_TOTAL_MS/);
    for (const bad of [599_999, 86_400_001, 700_000.5, null, '700000']) {
      expect(
        (await asA('patch', `/api/routing/tiers/${id}`).send({ bridgeAttemptDeadlineMs: bad }))
          .status,
      ).toBe(400);
    }
    // The total is derived from configuration: no body may name it.
    expect(
      (await asA('patch', `/api/routing/tiers/${id}`).send({ bridgeTurnTotalMs: 7_200_000 }))
        .status,
    ).toBe(400);
    expect((await asA('get', `/api/routing/tiers/${id}`)).body.bridgeAttemptDeadlineMs).toBe(
      7_200_000,
    );

    // A create body naming either field is a 400 and no tier exists afterwards.
    for (const body of [
      { key: 'named-deadline', bridgeAttemptDeadlineMs: 7_200_000 },
      { key: 'named-total', bridgeTurnTotalMs: 7_200_000 },
    ]) {
      expect((await asA('post', '/api/routing/tiers').send(body)).status).toBe(400);
    }
    const after = (await asA('get', '/api/routing/tiers')).body as TierBody[];
    expect(after.some((t) => t.key.startsWith('named-'))).toBe(false);

    // A change while an attempt runs leaves that attempt's stored deadline alone.
    await seedOpenBridgedJob(A, 'walked');
    const deadlineOf = async (): Promise<number> =>
      (
        await pool.query<{ bridge_deadline_at: Date }>(
          `SELECT bridge_deadline_at FROM batch_job WHERE owner_user_id = $1 AND tier_assigned = 'walked'`,
          [A.userId],
        )
      ).rows[0]!.bridge_deadline_at.getTime();
    const stored = await deadlineOf();
    await asA('patch', `/api/routing/tiers/${id}`)
      .send({ bridgeAttemptDeadlineMs: 600_000 })
      .expect(200);
    expect(await deadlineOf()).toBe(stored);

    // Eligibility reads the FIRST reserved entry alone: a later entry without a batch seam does
    // not block the opt-in, and a first entry without one does.
    await port.routingEntries.replaceForTier(A.principal, id, [
      { modelId: A.batchModelId, mode: 'batch' },
      { modelId: A.modelIds[0]!, mode: 'batch' },
    ]);
    await asA('patch', `/api/routing/tiers/${id}`).send({ interactiveMode: 'bridge' }).expect(200);
    await asA('patch', `/api/routing/tiers/${id}`).send({ interactiveMode: 'refuse' }).expect(200);
    await port.routingEntries.replaceForTier(A.principal, id, [
      { modelId: A.modelIds[0]!, mode: 'batch' },
      { modelId: A.batchModelId, mode: 'batch' },
    ]);
    const seamless = await asA('patch', `/api/routing/tiers/${id}`).send({
      interactiveMode: 'bridge',
    });
    expect(seamless.status).toBe(422);
    expect(String(seamless.body.message)).toMatch(/no batch API/);

    // Another tenant's tier is a 404, whatever the value.
    expect(
      (await asB('patch', `/api/routing/tiers/${id}`).send({ bridgeAttemptDeadlineMs: 7_200_000 }))
        .status,
    ).toBe(404);
    await asA('delete', `/api/routing/tiers/${id}`).expect(200);
    await asA('delete', `/api/routing/tiers/${legacyId}`).expect(200);
  });

  // --- tenant isolation ---

  it('never leaks another tenant’s tiers, entries, or rules by id', async () => {
    const aTiers = await asA('get', '/api/routing/tiers');
    const aDefault = aTiers.body.find((t: { key: string }) => t.key === 'default').id;
    const aRule = await asA('post', '/api/routing/rules').send({
      matchType: 'header',
      headerValue: 'iso',
      target: 'tier:default',
    });
    expect((await asB('get', `/api/routing/tiers/${aDefault}`)).status).toBe(404);
    expect(
      (await asB('patch', `/api/routing/tiers/${aDefault}`).send({ displayName: 'x' })).status,
    ).toBe(404);
    expect((await asB('delete', `/api/routing/tiers/${aDefault}`)).status).toBe(404);
    // B cannot replace entries on A's tier (tier_not_found → 404), even with B's own models.
    expect(
      (
        await asB('put', `/api/routing/tiers/${aDefault}/entries`).send({
          modelIds: [B.modelIds[0]],
        })
      ).status,
    ).toBe(404);
    // B cannot see or fetch A's rule.
    expect((await asB('get', `/api/routing/rules/${aRule.body.id}`)).status).toBe(404);
    const bRules = await request(server).get('/api/routing/rules').set('x-test-user', B.userId);
    expect(bRules.body.some((r: { id: string }) => r.id === aRule.body.id)).toBe(false);

    // A's data is unchanged.
    expect((await asA('get', `/api/routing/rules/${aRule.body.id}`)).status).toBe(200);
    await asA('delete', `/api/routing/rules/${aRule.body.id}`);
  });
});
