// Analytics aggregation e2e (#17). A stub principal guard over the real
// AnalyticsModule + persistence — asserts summary/timeseries/breakdown/list
// correctness (both-ledger µ$ spend), tenant isolation incl. an adversarial
// cross-tenant attempt, keyset pagination, and the input guards.
import { randomUUID } from 'node:crypto';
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
  canonicalModelKey,
  deriveModelKey,
  userPrincipal,
  type PersistencePort,
} from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { configureApp } from '../../src/app.setup';
import type { AuthedRequest } from '../../src/auth/principal.decorator';
import { AnalyticsModule } from '../../src/analytics/analytics.module';
import { InflightRegistry } from '../../src/inflight/inflight-registry';
import { COMPOSE_HINT } from '../tenancy/harness';
import '../../src/database/database.config';

const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
const RANGE = { from: '2025-03-01T00:00:00.000Z', to: '2025-04-01T00:00:00.000Z' };
const DAY1 = '2025-03-10T10:00:00.000Z';
const DAY1B = '2025-03-10T11:30:00.000Z';
const DAY2 = '2025-03-11T09:00:00.000Z';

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

interface LogSeed {
  /** The serving provider's kind snapshot; null = predates the column
   * (split-subscription-spend). */
  providerKind?: string | null;
  agentId?: string | null;
  modelId?: string | null;
  providerId?: string | null;
  tier?: string | null;
  layer?: string;
  cost: number | null;
  tin?: number;
  tout?: number;
  status?: string;
  escalated?: boolean;
  estimated?: boolean;
  at: string;
  priceSource?: string;
  structuralBand?: string;
  structuralScore?: number;
  structuralBandSource?: string;
  /** add-per-agent-calibration-evidence: the calibrator's provenance + freshness
   * rails. `escalationSource` distinguishes a quality-gate FAILURE from a
   * cheap-error escalation (which is evidence for neither side), and
   * `structuralEpoch` is what the current-epoch view matches on. */
  escalationSource?: string | null;
  structuralEpoch?: number | null;
  semanticBand?: string;
  semanticScore?: number;
  semanticSource?: string;
  semanticRevision?: string;
  /** Workload telemetry (add-workload-telemetry): the quad travels together. */
  workloadClass?: string;
  workloadScore?: number;
  workloadSource?: string;
  workloadRevision?: string;
  qualitySignal?: number;
  /** add-batch-inference: a settled batch item names its job and its price rule. */
  batchId?: string;
  priceMode?: string;
  errorKind?: string;
  errorStatus?: number;
  errorMessage?: string;
  errorRequestId?: string;
  attemptFailures?: unknown[];
  routingHeaderName?: string;
  routingHeaderValue?: string;
  /** The not-billed marker (zero-cost-unbilled-errors). Omitted = NULL, a row that
   * predates the column: every older seed in this file stays a legacy row. */
  billed?: boolean | null;
  /** The catalog `model_price.id` the snapshot was taken from, and which scope's pair
   * decided the row (`tenant` | `agent`). Omitted = NULL, so every older seed in this
   * file stays a legacy row (add-route-trace-inspector task 2.1). */
  priceVersionId?: string | null;
  structuralScope?: string | null;
  /** The route record (record-route-legs), stored verbatim. Omitted = NULL: a row no
   * walk produced, or one predating the column — every older seed stays one. */
  routeLegs?: unknown[];
  /** The commit time (record-commit-time), stored verbatim. Omitted = NULL: a row that
   * never committed a stream, or one predating the column — every older seed stays one. */
  committedMs?: number | null;
  /** The client tag (add-request-id-echo-and-tag); omitted = NULL. */
  clientTag?: string | null;
}

describe('analytics API (#17)', () => {
  let app: INestApplication;
  let server: App;
  let pool: Pool;
  let port: PersistencePort;
  let A: string;
  let B: string;
  let provA: string;
  let modelA: string;
  let agentA: string;
  let bLogId: string;
  let bAgent: string;

  const mkUser = async (): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified) VALUES (gen_random_uuid(), 'u', $1, false) RETURNING id`,
        [`an-${randomUUID()}@t.test`],
      )
    ).rows[0]!.id;

  const mkAgent = async (owner: string, name: string): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
         VALUES (gen_random_uuid(), $1, $2, 'h', $3, 'curl') RETURNING id`,
        [owner, name, `poly_${randomUUID().slice(0, 4)}`],
      )
    ).rows[0]!.id;

  async function seedLog(owner: string, s: LogSeed): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO request_log
        (id, owner_user_id, agent_id, provider_id, model_id, tier_assigned, decision_layer,
         routing_reason, input_tokens, output_tokens, usage_estimated, cost, duration_ms, status,
         escalated, created_at, price_source, error_kind, error_status, error_message, error_request_id,
         structural_band, structural_score, structural_band_source, quality_signal,
         routing_header_name, routing_header_value,
         semantic_band, semantic_score, semantic_source, semantic_revision, provider_kind,
         attempt_failures, workload_class, workload_score, workload_source, workload_revision,
         batch_id, price_mode, escalation_source, structural_epoch, billed,
         price_version_id, structural_scope, route_legs, committed_ms, client_tag)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'test',$8,$9,$10,$11,1,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45)`,
      [
        id,
        owner,
        s.agentId ?? null,
        s.providerId ?? null,
        s.modelId ?? null,
        s.tier ?? null,
        s.layer ?? 'default',
        s.tin ?? 0,
        s.tout ?? 0,
        s.estimated ?? false,
        s.cost,
        s.status ?? 'success',
        s.escalated ?? false,
        s.at,
        s.priceSource ?? null,
        s.errorKind ?? null,
        s.errorStatus ?? null,
        s.errorMessage ?? null,
        s.errorRequestId ?? null,
        s.structuralBand ?? null,
        s.structuralScore ?? null,
        s.structuralBandSource ?? null,
        s.qualitySignal ?? null,
        s.routingHeaderName ?? null,
        s.routingHeaderValue ?? null,
        s.semanticBand ?? null,
        s.semanticScore ?? null,
        s.semanticSource ?? null,
        s.semanticRevision ?? null,
        s.providerKind ?? null,
        s.attemptFailures !== undefined ? JSON.stringify(s.attemptFailures) : null,
        s.workloadClass ?? null,
        s.workloadScore ?? null,
        s.workloadSource ?? null,
        s.workloadRevision ?? null,
        s.batchId ?? null,
        s.priceMode ?? null,
        s.escalationSource ?? null,
        s.structuralEpoch ?? null,
        s.billed ?? null,
        s.priceVersionId ?? null,
        s.structuralScope ?? null,
        s.routeLegs !== undefined ? JSON.stringify(s.routeLegs) : null,
        s.committedMs ?? null,
        s.clientTag ?? null,
      ],
    );
    return id;
  }
  async function seedAttempt(
    logId: string,
    owner: string,
    s: {
      cost: number;
      modelId?: string;
      providerId?: string;
      tierKey?: string;
      at: string;
      priceSource?: string;
      providerKind?: string;
      /** Defaulted to the original hardcoded 20/5 so existing callers are unchanged. */
      tin?: number;
      tout?: number;
    },
  ): Promise<void> {
    await pool.query(
      `INSERT INTO request_attempt
        (id, request_log_id, owner_user_id, attempt_index, tier_key, provider_id, model_id,
         input_tokens, output_tokens, cost, status, created_at, price_source, provider_kind)
       VALUES ($1,$2,$3,0,$4,$5,$6,$11,$12,$7,'success',$8,$9,$10)`,
      [
        randomUUID(),
        logId,
        owner,
        s.tierKey ?? null,
        s.providerId ?? null,
        s.modelId ?? null,
        s.cost,
        s.at,
        s.priceSource ?? null,
        s.providerKind ?? null,
        s.tin ?? 20,
        s.tout ?? 5,
      ],
    );
  }

  const q = (path: string, user: string, query: Record<string, string | number | boolean>) =>
    request(server).get(`/api/analytics/${path}`).set('x-test-user', user).query(query);

  /** The auto aggregation's disjoint per-stage exits (redesign-auto-routing-pipeline). */
  type Exits = Record<'workload' | 'structural' | 'semantic' | 'cascade' | 'default', number>;
  const ZERO_EXITS: Exits = { workload: 0, structural: 0, semantic: 0, cascade: 0, default: 0 };
  const exitSum = (e: Exits): number =>
    e.workload + e.structural + e.semantic + e.cascade + e.default;
  /** The auto response's keys before `exits` existed, sorted. */
  const PRE_EXITS_KEYS = [
    'bands',
    'calibrationEvidence',
    'cascade',
    'evaluated',
    'fallthrough',
    'savings',
    'semantic',
    'series',
    'signalQuality',
    'telemetrySince',
    'workloadMix',
  ];
  /** `exits` is purely additive: stripped of it, the response has exactly the keys it
   * had before, so the pre-existing figures pinned beside each call are all that
   * remains — nothing was renamed, dropped or reshaped to make room. */
  const expectExitsAdditive = (body: Record<string, unknown>): void => {
    const { exits: _exits, ...rest } = body;
    expect(Object.keys(rest).sort()).toEqual(PRE_EXITS_KEYS);
  };

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['PROVIDER_CREDENTIAL_KEY'] = 'c'.repeat(64);
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
    try {
      await pool.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    const moduleRef = await Test.createTestingModule({
      imports: [AnalyticsModule],
      providers: [{ provide: APP_GUARD, useClass: TestPrincipalGuard }],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' }, 'http://localhost:3000');
    await app.init();
    server = app.getHttpServer();
    port = app.get<PersistencePort>(PERSISTENCE_PORT);

    A = await mkUser();
    B = await mkUser();
    const pa = userPrincipal(A);
    provA = (
      await port.providers.insert(pa, {
        name: 'ProvA',
        kind: 'custom',
        protocol: 'openai_compatible',
        baseUrl: 'https://1.1.1.1/v1',
      })
    ).id;
    modelA = (await port.models.createForProvider(pa, provA, { externalModelId: 'gpt-x' }))!.id;
    agentA = await mkAgent(A, 'AgentA');

    // A: two priced agent requests (one escalated with an attempt), a free row, an unpriced row.
    await seedLog(A, {
      agentId: agentA,
      providerId: provA,
      modelId: modelA,
      tier: 'default',
      cost: 1,
      tin: 100,
      tout: 50,
      at: DAY1,
    });
    const log2 = await seedLog(A, {
      agentId: agentA,
      providerId: provA,
      modelId: modelA,
      tier: 'fast',
      cost: 2,
      tin: 200,
      tout: 80,
      status: 'fallback',
      escalated: true,
      at: DAY2,
    });
    await seedAttempt(log2, A, {
      cost: 0.5,
      providerId: provA,
      modelId: modelA,
      tierKey: 'cheap',
      at: DAY2,
    });
    await seedLog(A, {
      agentId: null,
      providerId: provA,
      modelId: modelA,
      tier: 'default',
      cost: 0,
      tin: 10,
      tout: 5,
      at: DAY1B,
    });
    await seedLog(A, {
      agentId: null,
      providerId: provA,
      modelId: modelA,
      tier: 'default',
      cost: null,
      tin: 20,
      tout: 0,
      status: 'error',
      estimated: true,
      at: DAY1B,
      errorKind: 'rate_limit',
      errorStatus: 429,
      errorMessage: 'Rate limit exceeded: free-models-per-day',
      errorRequestId: 'req_e2e_1',
      structuralBand: 'ambiguous',
      structuralScore: 0.41,
      structuralBandSource: 'threshold',
      // add-fallback-attempt-detail: the per-attempt trail rides the listing.
      attemptFailures: [
        {
          index: 0,
          providerId: 'p1',
          model: 'a',
          kind: 'unavailable',
          status: 529,
          dispatched: true,
        },
        {
          index: 1,
          providerId: 'p2',
          model: 'b',
          kind: 'rate_limit',
          dispatched: false,
          terminal: true,
        },
      ],
    });

    // B: an unrelated request (isolation) + an A-owned attempt pointing at B's log (adversarial).
    bAgent = await mkAgent(B, 'AgentB');
    bLogId = await seedLog(B, {
      agentId: bAgent,
      tier: 'default',
      cost: 99,
      tin: 1,
      tout: 1,
      at: DAY1,
    });
    // An A-owned attempt on a B-owned parent (an invalid state the recorder never
    // produces). Cost 0 so it can't skew A's spend — its only purpose is to prove
    // the agent-breakdown join scopes the LOG side, so B's agent_id never surfaces.
    await seedAttempt(bLogId, A, { cost: 0, at: DAY1 });
  }, 60_000);

  afterAll(async () => {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[A, B]]);
    await app.close();
    await pool.end();
  });

  it('summary: totals + both-ledger µ$ spend (served row + its attempt)', async () => {
    const res = await q('summary', A, RANGE);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      requests: 4,
      // Tokens now sum BOTH ledgers (was 330/135 over served rows only). The delta is
      // exactly this fixture's two attempt rows at 20/5 each — an escalated cascade
      // attempt consumed tokens the user was billed for. `requests` stays 4: an attempt
      // is a billable call, not a user request.
      inputTokens: 370,
      outputTokens: 145,
      successCount: 2,
      fallbackCount: 1,
      errorCount: 1,
      escalatedCount: 1,
      estimatedCount: 1,
      batchRequests: 0,
      freeRequests: 1,
      paidRequests: 2,
      unpricedRequests: 1,
    });
    expect(res.body.spend).toBeCloseTo(3.5, 9); // 1 + 2 + 0 + null→0 + 0.5 attempt
  });

  it('timeseries: UTC day buckets carry per-bucket requests + both-ledger spend', async () => {
    const res = await q('timeseries', A, { ...RANGE, bucket: 'day' });
    expect(res.status).toBe(200);
    const byDay = new Map(res.body.map((p: { bucket: string }) => [p.bucket.slice(0, 10), p]));
    expect((byDay.get('2025-03-10') as { requests: number; spend: number }).requests).toBe(3);
    expect((byDay.get('2025-03-10') as { spend: number }).spend).toBeCloseTo(1, 9);
    expect((byDay.get('2025-03-11') as { requests: number }).requests).toBe(1);
    expect((byDay.get('2025-03-11') as { spend: number }).spend).toBeCloseTo(2.5, 9); // 2 + 0.5 attempt
  });

  it('breakdown: labels, agent-attempt-via-parent, null key, attempt-only tier', async () => {
    const model = (await q('breakdown', A, { ...RANGE, dimension: 'model' })).body;
    expect(model[0]).toMatchObject({ key: modelA, label: 'gpt-x', requests: 4 });
    expect(model[0].spend).toBeCloseTo(3.5, 9);

    const agent = (await q('breakdown', A, { ...RANGE, dimension: 'agent' })).body;
    const agARow = agent.find((r: { key: string }) => r.key === agentA);
    expect(agARow).toMatchObject({ label: 'AgentA', requests: 2 });
    expect(agARow.spend).toBeCloseTo(3.5, 9); // 1 + 2 + 0.5 attempt attributed via parent
    expect(agent.find((r: { key: string }) => r.key === '')).toMatchObject({ label: null }); // null agent

    const tier = (await q('breakdown', A, { ...RANGE, dimension: 'tier' })).body;
    const cheap = tier.find((r: { key: string }) => r.key === 'cheap');
    expect(cheap).toMatchObject({ label: 'cheap', requests: 0 }); // attempt-only tier
    expect(cheap.spend).toBeCloseTo(0.5, 9);
  });

  it('breakdown: RANKS AND TRUNCATES by the requested metric, not always by spend', async () => {
    // The defect this exists to prevent: the server takes the top N and throws the rest
    // away, so ranking by spend and re-sorting in the client renders "top by tokens" while
    // silently omitting anything that leads on tokens and trails on spend.
    //
    // The fixture is shaped deliberately — a big cheap-token model against a small
    // expensive one — and MUST stay that way. Level the numbers and this test still
    // passes while proving nothing.
    const owner = await mkUser();
    const p = userPrincipal(owner);
    const prov = (
      await port.providers.insert(p, {
        name: 'RankProv',
        kind: 'custom',
        protocol: 'openai_compatible',
        baseUrl: 'https://1.1.1.2/v1',
      })
    ).id;
    const pricey = (await port.models.createForProvider(p, prov, { externalModelId: 'pricey' }))!
      .id;
    const bulk = (await port.models.createForProvider(p, prov, { externalModelId: 'bulk' }))!.id;

    // Expensive, barely any tokens.
    await seedLog(owner, {
      providerId: prov,
      modelId: pricey,
      cost: 100,
      tin: 5,
      tout: 5,
      at: DAY1,
    });
    // Nearly free, enormous token volume.
    await seedLog(owner, {
      providerId: prov,
      modelId: bulk,
      cost: 0.01,
      tin: 900_000,
      tout: 100_000,
      at: DAY1,
    });

    const bySpend = (await q('breakdown', owner, { ...RANGE, dimension: 'model', limit: 1 })).body;
    expect(bySpend).toHaveLength(1);
    expect(bySpend[0].key).toBe(pricey); // spend ranking must not regress

    const byTokens = (
      await q('breakdown', owner, { ...RANGE, dimension: 'model', limit: 1, metric: 'tokens' })
    ).body;
    expect(byTokens).toHaveLength(1);
    // If this returns `pricey`, ranking happened before truncation and the top row by
    // tokens was discarded — the whole defect this change exists to prevent.
    expect(byTokens[0].key).toBe(bulk);
    expect(byTokens[0].inputTokens).toBe(900_000);
    expect(byTokens[0].outputTokens).toBe(100_000);
  });

  it('breakdown: token components sum BOTH ledgers, and estimated usage is disclosed not excluded', async () => {
    const owner = await mkUser();
    const p = userPrincipal(owner);
    const prov = (
      await port.providers.insert(p, {
        name: 'TokProv',
        kind: 'custom',
        protocol: 'openai_compatible',
        baseUrl: 'https://1.1.1.3/v1',
      })
    ).id;
    const m = (await port.models.createForProvider(p, prov, { externalModelId: 'tok' }))!.id;

    // A served row whose usage was ESTIMATED, plus a superseded attempt on the same model.
    const logId = await seedLog(owner, {
      providerId: prov,
      modelId: m,
      cost: 1,
      tin: 100,
      tout: 20,
      estimated: true,
      at: DAY1,
    });
    await seedAttempt(logId, owner, {
      cost: 0.5,
      modelId: m,
      providerId: prov,
      tin: 7,
      tout: 3,
      at: DAY1,
    });

    const rows = (await q('breakdown', owner, { ...RANGE, dimension: 'model' })).body;
    const row = rows.find((r: { key: string }) => r.key === m);
    // Both ledgers: 100+7 in, 20+3 out. The attempt's tokens were billed.
    expect(row.inputTokens).toBe(107); // attempt tokens must not be dropped
    expect(row.outputTokens).toBe(23);
    // Served requests only — an attempt is a billable call, not a user request.
    expect(row.requests).toBe(1);
    // Estimated tokens are a DISCLOSED component of the total, never subtracted from it.
    expect(row.estimatedTokens).toBe(120);
    expect(row.inputTokens + row.outputTokens).toBeGreaterThan(row.estimatedTokens);
  });

  it('listRequests: keyset pagination walks every row once, with labels + attempt cost, no owner cols', async () => {
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    let attemptRowMicros = -1;
    for (;;) {
      const query: Record<string, string | number> = { ...RANGE, limit: 2 };
      if (cursor) query['cursor'] = cursor;
      const res = await q('requests', A, query);
      expect(res.status).toBe(200);
      for (const row of res.body.rows) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
        expect(row).not.toHaveProperty('ownerUserId');
        expect(row).not.toHaveProperty('orgId');
        if (row.attemptCostMicros > 0) attemptRowMicros = row.attemptCostMicros;
      }
      cursor = res.body.nextCursor;
      if (++pages > 10) throw new Error('pagination did not terminate');
      if (!cursor) break;
    }
    expect(seen.size).toBe(4); // every A row exactly once
    expect(attemptRowMicros).toBe(500_000); // the escalated row carries its attempt cost
    // a served-priced row carries resolved labels
    const first = (await q('requests', A, { ...RANGE, limit: 1 })).body.rows[0];
    expect(first).toMatchObject({ modelLabel: 'gpt-x', providerLabel: 'ProvA' });
  });

  it('listRequests: error detail rides the safe view for failed rows only (add-request-error-detail)', async () => {
    const res = await q('requests', A, { ...RANGE, status: 'error' });
    expect(res.status).toBe(200);
    const errRow = res.body.rows.find((r: { errorKind: string | null }) => r.errorKind !== null);
    expect(errRow).toMatchObject({
      status: 'error',
      errorKind: 'rate_limit',
      errorStatus: 429,
      errorMessage: 'Rate limit exceeded: free-models-per-day',
      errorRequestId: 'req_e2e_1',
      structuralBand: 'ambiguous',
      structuralScore: 0.41,
      structuralBandSource: 'threshold',
    });
    expect(errRow).not.toHaveProperty('ownerUserId'); // safe view unchanged
    // Decision telemetry rides the same safe view (add-auto-decision-telemetry).
    expect(errRow).toMatchObject({
      structuralBand: 'ambiguous',
      structuralScore: 0.41,
      structuralBandSource: 'threshold',
    });
    // add-fallback-attempt-detail: the per-attempt trail rides verbatim on the
    // same safe view (no second fetch), ownership still excluded.
    expect(errRow.attemptFailures).toEqual([
      {
        index: 0,
        providerId: 'p1',
        model: 'a',
        kind: 'unavailable',
        status: 529,
        dispatched: true,
      },
      {
        index: 1,
        providerId: 'p2',
        model: 'b',
        kind: 'rate_limit',
        dispatched: false,
        terminal: true,
      },
    ]);
    const all = await q('requests', A, { ...RANGE });
    for (const row of all.body.rows) {
      if (row.status !== 'error') {
        // non-error rows carry no TERMINAL detail
        expect(row.errorKind).toBeNull();
        expect(row.errorMessage).toBeNull();
        expect(row.errorMarkers).toBeNull();
        // fix-bad-request-dead-end: the trail follows the WALK, so a `fallback` row keeps
        // it, and (keep-cheap-leg-attempt-trail) so does an ESCALATED `success` row, whose
        // status reads the escalation leg alone; record-route-legs: so does a `cancelled`
        // row, which keeps the trail it walked before the client left. It is always null
        // only on a `success` that did not escalate — the listing must not contradict the
        // recorder.
        if (row.status === 'success' && row.escalated !== true)
          expect(row.attemptFailures).toBeNull();
        // non-evaluated rows carry all-null telemetry
        expect(row.structuralBand).toBeNull();
        expect(row.structuralScore).toBeNull();
        expect(row.structuralBandSource).toBeNull();
      }
    }
  });

  // keep-cheap-leg-attempt-trail: an escalated `success` row's cheap-leg trail rides the
  // listing verbatim, and `stopReason` is present only on the entry that recorded it.
  it('requests: an escalated success row lists its cheap-leg trail, stopReason and all', async () => {
    const c = await mkUser();
    const trail = [
      {
        index: 0,
        providerId: 'p1',
        model: 'cheap-a',
        kind: 'rate_limit',
        status: 429,
        dispatched: true,
        leg: 'cheap',
      },
      {
        index: 1,
        providerId: 'p2',
        model: 'cheap-b',
        kind: 'unavailable',
        dispatched: true,
        stopReason: 'deadline',
        leg: 'cheap',
      },
    ];
    const escalatedId = await seedLog(c, {
      layer: 'cascade',
      cost: 1,
      at: DAY1,
      status: 'success',
      escalated: true,
      escalationSource: 'cheap_error',
      attemptFailures: trail,
    });
    const plainId = await seedLog(c, { cost: 1, at: DAY1, status: 'success' });
    const res = await q('requests', c, { ...RANGE });
    expect(res.status).toBe(200);
    const byId = new Map(
      (res.body.rows as { id: string; attemptFailures: unknown }[]).map((r) => [r.id, r]),
    );
    const escalated = byId.get(escalatedId)!;
    expect(escalated).toMatchObject({ status: 'success', escalated: true });
    expect(escalated.attemptFailures).toEqual(trail); // verbatim, in order
    const [first, second] = escalated.attemptFailures as Record<string, unknown>[];
    expect(first).not.toHaveProperty('stopReason');
    expect(second).toHaveProperty('stopReason', 'deadline');
    expect(byId.get(plainId)!.attemptFailures).toBeNull(); // a success that did not escalate
  });

  // record-route-legs (analytics-api "A failed or cancelled row lists the member that
  // stopped its walk" and "A cancelled row lists the trail it walked"): the listing passes
  // `routeLegs` and a cancelled row's trail through verbatim, derives nothing from them,
  // and a cancelled row recorded before the rule (or with nothing walked) reads null.
  it('requests: route records and a cancelled row’s trail ride the listing verbatim', async () => {
    const c = await mkUser();
    const trail = [
      {
        index: 0,
        providerId: 'p1',
        model: 'rl-first',
        kind: 'rate_limit',
        status: 429,
        dispatched: true,
      },
    ];
    // A non-retryable stop at member 1 (the error row names member 0, recorded as null here).
    const stoppedLegs = [
      {
        leg: 'primary',
        end: 'stopped',
        endedMs: 95,
        stopped: { index: 1, model: 'rl-legal', sent: true, kind: 'policy_block', status: 451 },
      },
    ];
    // The client left while member 1 was in flight, before commit.
    const cancelledLegs = [
      {
        leg: 'primary',
        end: 'cancelled',
        endedMs: 812,
        stopped: { index: 1, model: 'rl-b', sent: true },
      },
    ];
    // The client left after member 1's stream committed: the leg served.
    const committedLegs = [{ leg: 'primary', end: 'served', servedIndex: 1, endedMs: 40 }];
    const stoppedId = await seedLog(c, {
      cost: 0,
      at: DAY1,
      status: 'error',
      errorKind: 'policy_block',
      errorStatus: 451,
      attemptFailures: trail,
      routeLegs: stoppedLegs,
    });
    const cancelledId = await seedLog(c, {
      cost: 1,
      at: DAY1,
      status: 'cancelled',
      attemptFailures: trail,
      routeLegs: cancelledLegs,
    });
    const committedId = await seedLog(c, {
      cost: 1,
      at: DAY1B,
      status: 'cancelled',
      attemptFailures: trail,
      routeLegs: committedLegs,
      committedMs: 38, // record-commit-time: it committed before the client left
    });
    // A cancelled row recorded before cancelled rows kept their trail and before the
    // column existed: both read null, never backfilled.
    const legacyId = await seedLog(c, { cost: 1, at: DAY2, status: 'cancelled' });
    const res = await q('requests', c, { ...RANGE });
    expect(res.status).toBe(200);
    const byId = new Map(
      (res.body.rows as Record<string, unknown>[]).map((r) => [r['id'] as string, r]),
    );
    expect(byId.size).toBe(4);

    const stopped = byId.get(stoppedId)!;
    expect(stopped['routeLegs']).toEqual(stoppedLegs);
    expect(stopped).toMatchObject({ status: 'error', errorKind: 'policy_block', errorStatus: 451 });
    // The row's model and provider fields are what it recorded — never the stopper's.
    expect(stopped).toMatchObject({ modelId: null, providerId: null, modelLabel: null });

    const cancelled = byId.get(cancelledId)!;
    expect(cancelled['routeLegs']).toEqual(cancelledLegs);
    expect(cancelled['attemptFailures']).toEqual(trail); // kept, verbatim
    for (const f of ['errorKind', 'errorStatus', 'errorMessage', 'errorRequestId', 'errorMarkers'])
      expect(cancelled).toHaveProperty(f, null);

    const committed = byId.get(committedId)!;
    expect(committed['routeLegs']).toEqual(committedLegs);
    expect(committed['attemptFailures']).toEqual(trail);

    // record-commit-time (analytics-api "A failed or cancelled row lists the member that
    // stopped its walk"): a walk that never committed lists `committedMs: null`; the
    // cancel after commit lists its recorded value verbatim.
    expect(stopped).toHaveProperty('committedMs', null);
    expect(cancelled).toHaveProperty('committedMs', null);
    expect(committed).toHaveProperty('committedMs', 38);

    const legacy = byId.get(legacyId)!;
    expect(legacy).toHaveProperty('routeLegs', null);
    expect(legacy).toHaveProperty('attemptFailures', null);
    expect(legacy).toHaveProperty('committedMs', null);

    // The status filter counts them as `cancelled`, trail and all.
    const filtered = await q('requests', c, { ...RANGE, status: 'cancelled' });
    expect((filtered.body.rows as { id: string }[]).map((r) => r.id).sort()).toEqual(
      [cancelledId, committedId, legacyId].sort(),
    );
    for (const r of res.body.rows as Record<string, unknown>[]) {
      expect(r).not.toHaveProperty('ownerUserId');
      expect(r).not.toHaveProperty('orgId');
    }
    await pool.query('DELETE FROM "user" WHERE id = $1', [c]);
  });

  it('requests: semantic telemetry rides the safe view; layer=semantic filters; unknown layer is 400 (add-semantic-routing)', async () => {
    const c = await mkUser();
    await seedLog(c, {
      layer: 'semantic',
      cost: 1,
      at: DAY1,
      structuralBand: 'ambiguous',
      structuralScore: 0.41,
      structuralBandSource: 'threshold',
      semanticBand: 'high',
      semanticScore: 0.31,
      semanticSource: 'bundled',
      semanticRevision: 'sha256:e2erev',
    });
    await seedLog(c, { layer: 'default', cost: 1, at: DAY1 }); // legacy shape → null semantic cols
    const semRes = await q('requests', c, { ...RANGE, layer: 'semantic', limit: 50 });
    expect(semRes.status).toBe(200);
    expect(semRes.body.rows.length).toBe(1);
    const semRow = semRes.body.rows[0];
    expect(semRow).toMatchObject({
      decisionLayer: 'semantic',
      semanticBand: 'high',
      semanticScore: 0.31,
      semanticSource: 'bundled',
      semanticRevision: 'sha256:e2erev',
    });
    expect(semRow).not.toHaveProperty('ownerUserId'); // safe view unchanged
    // The legacy row carries all-null semantic columns.
    const all = await q('requests', c, { ...RANGE, limit: 50 });
    const legacy = all.body.rows.find(
      (r: { decisionLayer: string }) => r.decisionLayer === 'default',
    );
    expect(legacy).toMatchObject({
      semanticBand: null,
      semanticScore: null,
      semanticSource: null,
      semanticRevision: null,
    });
    // An unknown layer value is a 400, not a silently-empty filter (clink r1 Low-1).
    expect((await q('requests', c, { ...RANGE, layer: 'nonsense' })).status).toBe(400);
    await pool.query('DELETE FROM "user" WHERE id = $1', [c]);
  });

  // add-tier-path-prefix: `path` is a filterable Layer-0 value that no classification
  // figure counts (a pinned request is never evaluated, so it is never banded).
  it('requests: layer=path returns exactly the pinned rows, and auto figures ignore them', async () => {
    const c = await mkUser();
    const other = await mkUser();
    await seedLog(c, {
      layer: 'structural',
      cost: 1,
      at: DAY1,
      structuralBand: 'high',
      structuralScore: 0.7,
      structuralBandSource: 'threshold',
    });
    await seedLog(c, { layer: 'header', cost: 1, at: DAY1 });
    await seedLog(c, { layer: 'default', cost: 1, at: DAY1 });
    const before = await q('auto', c, RANGE);
    expect(before.status).toBe(200);

    const ok = await seedLog(c, { layer: 'path', tier: 'heavy', cost: 1, at: DAY1 });
    const failed = await seedLog(c, { layer: 'path', cost: 0, at: DAY1, status: 'error' });
    await seedLog(other, { layer: 'path', cost: 1, at: DAY1 });

    const ids = (res: request.Response): string[] =>
      (res.body as { rows: { id: string }[] }).rows.map((r) => r.id).sort();
    expect(ids(await q('requests', c, { ...RANGE, layer: 'path', limit: 50 }))).toEqual(
      [ok, failed].sort(),
    );
    expect(
      ids(await q('requests', c, { ...RANGE, layer: 'path', status: 'error', limit: 50 })),
    ).toEqual([failed]);
    const first = await q('requests', c, { ...RANGE, layer: 'path', limit: 1 });
    const cursor = (first.body as { nextCursor: string }).nextCursor;
    const second = await q('requests', c, { ...RANGE, layer: 'path', limit: 1, cursor });
    expect([...ids(first), ...ids(second)].sort()).toEqual([ok, failed].sort());
    expect((await q('requests', c, { ...RANGE, layer: 'bogus' })).status).toBe(400);

    expect((await q('auto', c, RANGE)).body).toEqual(before.body);
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[c, other]]);
  });

  // add-agent-default-tier: `agent` is a filterable Layer-0 value, composing like any other.
  it('requests: layer=agent returns exactly the owner’s pinned rows', async () => {
    const c = await mkUser();
    const other = await mkUser();
    await seedLog(c, { layer: 'default', cost: 1, at: DAY1 });
    await seedLog(c, { layer: 'header', cost: 1, at: DAY1 });
    const ok = await seedLog(c, { layer: 'agent', tier: 'heavy', cost: 1, at: DAY1 });
    const failed = await seedLog(c, { layer: 'agent', cost: 0, at: DAY1, status: 'error' });
    await seedLog(other, { layer: 'agent', cost: 1, at: DAY1 });

    const ids = (res: request.Response): string[] =>
      (res.body as { rows: { id: string }[] }).rows.map((r) => r.id).sort();
    expect(ids(await q('requests', c, { ...RANGE, layer: 'agent', limit: 50 }))).toEqual(
      [ok, failed].sort(),
    );
    expect(
      ids(await q('requests', c, { ...RANGE, layer: 'agent', status: 'error', limit: 50 })),
    ).toEqual([failed]);
    const first = await q('requests', c, { ...RANGE, layer: 'agent', limit: 1 });
    const cursor = (first.body as { nextCursor: string }).nextCursor;
    const second = await q('requests', c, { ...RANGE, layer: 'agent', limit: 1, cursor });
    expect([...ids(first), ...ids(second)].sort()).toEqual([ok, failed].sort());
    expect((await q('requests', c, { ...RANGE, layer: 'bogus' })).status).toBe(400);
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[c, other]]);
  });

  it('listRequests: a microsecond-precision batch pages exactly once (E3)', async () => {
    // Production LogWriter flushes a batch in one INSERT, so every row shares one
    // µs-precision now(). Reproduce with a fresh owner + a shared µs timestamp;
    // walking one row per page must not drop the tie group (a ms-truncated cursor
    // would skip rows 2..N). Fails before the E3 fix, passes after.
    const owner = await mkUser();
    const SHARED_US = '2025-03-15T12:00:00.123456Z';
    const ids = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      ids.add(await seedLog(owner, { layer: 'default', cost: 1, at: SHARED_US }));
    }
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const query: Record<string, string | number> = { ...RANGE, limit: 1 };
      if (cursor) query['cursor'] = cursor;
      const res = await q('requests', owner, query);
      expect(res.status).toBe(200);
      for (const row of res.body.rows) {
        expect(seen.has(row.id)).toBe(false); // exactly once
        seen.add(row.id);
      }
      cursor = res.body.nextCursor;
      if (++pages > 10) throw new Error('pagination did not terminate');
      if (!cursor) break;
    }
    expect(seen).toEqual(ids); // all 3 rows — none skipped by a truncated cursor
  });

  it('listRequests: status / escalated filters narrow correctly', async () => {
    const errs = (await q('requests', A, { ...RANGE, status: 'error' })).body.rows;
    expect(errs).toHaveLength(1);
    expect(errs[0].status).toBe('error');
    const esc = (await q('requests', A, { ...RANGE, escalated: true })).body.rows;
    expect(esc).toHaveLength(1);
    expect(esc[0].escalated).toBe(true);
  });

  it('is tenant-isolated, including an A-owned attempt on a B-owned parent', async () => {
    const summary = (await q('summary', A, RANGE)).body;
    expect(summary.spend).toBeCloseTo(3.5, 9); // never B's $99, nor the A-attempt-on-B-parent $7
    const reqs = (await q('requests', A, { ...RANGE, limit: 100 })).body.rows;
    expect(reqs.some((r: { id: string }) => r.id === bLogId)).toBe(false);
    // the adversarial attempt's parent is B's, so A's agent breakdown never surfaces B's agent
    const agent = (await q('breakdown', A, { ...RANGE, dimension: 'agent' })).body;
    expect(agent.some((r: { key: string }) => r.key === bAgent)).toBe(false);
    // B sees only its own row
    const bSummary = (await q('summary', B, RANGE)).body;
    expect(bSummary.requests).toBe(1);
    expect(bSummary.spend).toBeCloseTo(99, 9);
  });

  it('requests: the client tag rides the view and filters it, inside the owner scope (add-request-id-echo-and-tag)', async () => {
    const C = await mkUser();
    const D = await mkUser();
    try {
      const agent = await mkAgent(C, 'AgentC');
      const tagged1 = await seedLog(C, { cost: 0, at: DAY1, clientTag: 'a', agentId: agent });
      const tagged2 = await seedLog(C, { cost: 0, at: DAY2, clientTag: 'a', status: 'error' });
      const other = await seedLog(C, { cost: 0, at: DAY1, clientTag: 'b', agentId: agent });
      const bare = await seedLog(C, { cost: 0, at: DAY1B });
      const foreign = await seedLog(D, { cost: 0, at: DAY1, clientTag: 'x' });
      const rows = async (
        owner: string,
        query: Record<string, string | number>,
      ): Promise<Array<{ id: string; clientTag: string | null }>> => {
        const res = await q('requests', owner, { ...RANGE, ...query });
        expect(res.status).toBe(200);
        return res.body.rows as Array<{ id: string; clientTag: string | null }>;
      };
      const ids = async (query: Record<string, string | number>): Promise<string[]> =>
        (await rows(C, query)).map((r) => r.id);

      const all = new Map((await rows(C, {})).map((r) => [r.id, r.clientTag]));
      expect(all.get(tagged1)).toBe('a');
      expect(all.get(other)).toBe('b');
      expect(all.get(bare)).toBeNull();

      expect(await ids({ clientTag: 'a' })).toEqual([tagged2, tagged1]);
      expect(await ids({ clientTag: 'A' })).toEqual([]);
      expect(await ids({ clientTag: 'a', agentId: agent })).toEqual([tagged1]);
      expect(await ids({ clientTag: 'a', status: 'error' })).toEqual([tagged2]);
      const first = await q('requests', C, { ...RANGE, clientTag: 'a', limit: 1 });
      expect(first.body.rows.map((r: { id: string }) => r.id)).toEqual([tagged2]);
      expect(
        await ids({ clientTag: 'a', limit: 1, cursor: first.body.nextCursor as string }),
      ).toEqual([tagged1]);

      // Tenant isolation: another tenant's tag or id is indistinguishable from an unknown one.
      expect(await ids({ clientTag: 'x' })).toEqual([]);
      expect(await ids({ requestId: foreign })).toEqual([]);
      expect(await ids({ requestId: randomUUID() })).toEqual([]);
      expect(await ids({ requestId: other })).toEqual([other]);

      for (const bad of [{ clientTag: '' }, { clientTag: 'has space' }, { requestId: '' }]) {
        expect((await q('requests', C, { ...RANGE, ...bad })).status).toBe(400);
      }
    } finally {
      await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[C, D]]);
    }
  });

  it('guards: bad enum/ISO → 400 (DTO); from>=to / over-range / bad cursor → 422 (service)', async () => {
    expect((await q('summary', A, { from: 'nope', to: RANGE.to })).status).toBe(400);
    expect((await q('timeseries', A, { ...RANGE, bucket: 'year' })).status).toBe(400);
    expect((await q('summary', A, { from: RANGE.to, to: RANGE.from })).status).toBe(422); // from >= to
    expect(
      (await q('summary', A, { from: '2000-01-01T00:00:00Z', to: '2025-01-01T00:00:00Z' })).status,
    ).toBe(422); // > 400 days
    expect((await q('requests', A, { ...RANGE, cursor: 'not-a-valid-cursor' })).status).toBe(422);
  });

  it('requests: a multi-value layer filter matches ANY listed layer (server-side); a bad segment is 400', async () => {
    const c = await mkUser();
    await seedLog(c, { layer: 'explicit', cost: 1, at: DAY1 });
    await seedLog(c, { layer: 'header', cost: 1, at: DAY1 });
    await seedLog(c, { layer: 'default', cost: 1, at: DAY1 });
    const res = await q('requests', c, { ...RANGE, layer: 'explicit,header', limit: 50 });
    expect(res.status).toBe(200);
    const layers = res.body.rows.map((r: { decisionLayer: string }) => r.decisionLayer).sort();
    expect(layers).toEqual(['explicit', 'header']); // the 'default' row is excluded
    // an empty / whitespace-only segment is rejected at the DTO (400)
    expect((await q('requests', c, { ...RANGE, layer: 'explicit,' })).status).toBe(400);
    expect((await q('requests', c, { ...RANGE, layer: ' , ' })).status).toBe(400);
    await pool.query('DELETE FROM "user" WHERE id = $1', [c]);
  });

  it('requests: the matched routing header rides the safe view (add-routing-header-visibility)', async () => {
    const c = await mkUser();
    await seedLog(c, {
      layer: 'header',
      cost: 1,
      at: DAY1,
      routingHeaderName: 'x-polyrouter-tier',
      routingHeaderValue: 'heavy',
    });
    await seedLog(c, { layer: 'header', cost: 1, at: DAY1, routingHeaderName: 'x-team' }); // custom rule: name only
    await seedLog(c, { layer: 'default', cost: 1, at: DAY1 }); // non-header / legacy shape
    const res = await q('requests', c, { ...RANGE, limit: 50 });
    expect(res.status).toBe(200);
    const rows = res.body.rows as {
      routingHeaderName: string | null;
      routingHeaderValue: string | null;
      decisionLayer: string;
    }[];
    expect(rows.find((r) => r.routingHeaderValue === 'heavy')).toMatchObject({
      routingHeaderName: 'x-polyrouter-tier',
    });
    expect(rows.find((r) => r.routingHeaderName === 'x-team')).toMatchObject({
      routingHeaderValue: null,
    });
    expect(rows.find((r) => r.decisionLayer === 'default')).toMatchObject({
      routingHeaderName: null,
      routingHeaderValue: null,
    });
    for (const row of rows) expect(row).not.toHaveProperty('ownerUserId'); // safe view unchanged
    // The DB CHECK rejects a value without a name (pair invariant).
    await expect(
      pool.query(
        `INSERT INTO request_log
          (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
           duration_ms, status, routing_header_value)
         VALUES ($1,$2,'header','test',0,0,1,'success','orphan-value')`,
        [randomUUID(), c],
      ),
    ).rejects.toThrow(/request_log_routing_header_pair/);
    await pool.query('DELETE FROM "user" WHERE id = $1', [c]);
  });

  it('native-family provenance rolls up: listing priceEstimated + summary nativeFamilySpend (add-native-price-fallback)', async () => {
    // A separate window so the shared corpus assertions stay untouched.
    const W = { from: '2025-05-01T00:00:00.000Z', to: '2025-05-02T00:00:00.000Z' };
    const AT = '2025-05-01T10:00:00.000Z';
    // $9 exact-priced served row + $1 native-priced superseded attempt (the pinned
    // mixed case), plus an all-exact row and a native-served row.
    const mixed = await seedLog(A, { cost: 9, priceSource: 'bundled', at: AT, layer: 'nf-mixed' });
    await seedAttempt(mixed, A, { cost: 1, priceSource: 'native_family', at: AT });
    await seedLog(A, { cost: 3, priceSource: 'refresh', at: AT, layer: 'nf-exact' });
    await seedLog(A, { cost: 0.5, priceSource: 'native_family', at: AT, layer: 'nf-native' });

    const summary = (await q('summary', A, W)).body;
    expect(summary.spend).toBeCloseTo(13.5, 9); // 9 + 1 + 3 + 0.5 — totals unchanged by provenance
    expect(summary.nativeFamilySpend).toBeCloseTo(1.5, 9); // COMPONENT-only: $1 attempt + $0.5 served

    const rows = (await q('requests', A, W)).body.rows as Array<{
      decisionLayer: string;
      priceSource: string | null;
      priceEstimated: boolean;
    }>;
    const byLayer = new Map(rows.map((r) => [r.decisionLayer, r]));
    // The mixed case: served source stays exact, the ATTEMPT estimate marks the roll-up.
    expect(byLayer.get('nf-mixed')).toMatchObject({ priceSource: 'bundled', priceEstimated: true });
    expect(byLayer.get('nf-exact')).toMatchObject({
      priceSource: 'refresh',
      priceEstimated: false,
    });
    expect(byLayer.get('nf-native')).toMatchObject({
      priceSource: 'native_family',
      priceEstimated: true,
    });
  });

  it('auto: the aggregation partitions exactly, savings is signed micro-dollar math with coverage, telemetrySince is range-independent (add-auto-performance-view)', async () => {
    const pa = userPrincipal(A);
    // Basis: auto_high → tier premium whose primary is modelA; kind=custom
    // honors model-own prices (E5.4), so the counterfactual is deterministic.
    // The rates are deliberately FRACTIONAL — as every real catalog price is:
    // integer rates let Postgres type the bound rate parameter as `integer`
    // from `integer_column * $1`, which hid a 22P02 that 500'd the endpoint for
    // any actually-priced basis.
    await pool.query(
      `UPDATE model SET input_price_per_1m = 1.4, output_price_per_1m = 4.4 WHERE id = $1`,
      [modelA],
    );
    const premium = await port.tiers.insert(pa, { key: 'premium' });
    await port.routingEntries.replaceForTier(pa, premium.id, [modelA]);
    await port.routingRules.insert(pa, {
      matchType: 'auto_high',
      headerName: 'x-polyrouter-tier',
      headerValue: null,
      target: 'tier:premium',
      priority: 0,
    });

    const AT = '2025-03-16T10:00:00.000Z'; // inside RANGE
    const banded = (over: Partial<Parameters<typeof seedLog>[1]>) =>
      seedLog(A, {
        agentId: agentA,
        providerId: provA,
        modelId: modelA,
        cost: 0.001,
        at: AT,
        ...over,
      });
    // Confident + declared + unroutable highs, a low:
    await banded({
      structuralBand: 'high',
      structuralScore: 0.7,
      structuralBandSource: 'threshold',
      layer: 'structural',
    });
    await banded({
      structuralBand: 'high',
      structuralScore: 0.2,
      structuralBandSource: 'declared',
      layer: 'structural',
    });
    await banded({
      structuralBand: 'high',
      structuralScore: 0.7,
      structuralBandSource: 'threshold',
      layer: 'default',
    }); // unroutable
    await banded({
      structuralBand: 'low',
      structuralScore: 0.1,
      structuralBandSource: 'threshold',
      layer: 'structural',
    });
    // The cascade partition — qualityPassed ×2 (one NEGATIVE delta), unknown, failed, escalated, escalated-CANCELLED:
    await banded({
      structuralBand: 'ambiguous',
      structuralScore: 0.4,
      structuralBandSource: 'threshold',
      layer: 'cascade',
      qualitySignal: 1,
      tin: 1000,
      tout: 500,
      cost: 0.001,
    });
    await banded({
      structuralBand: 'ambiguous',
      structuralScore: 0.4,
      structuralBandSource: 'threshold',
      layer: 'cascade',
      qualitySignal: 1,
      tin: 100,
      tout: 50,
      cost: 1.0,
    }); // cheap cost MORE
    await banded({
      structuralBand: 'ambiguous',
      structuralScore: 0.4,
      structuralBandSource: 'threshold',
      layer: 'cascade',
      qualitySignal: 1,
      tin: 10,
      tout: 5,
      cost: null,
    }); // uncosted
    await banded({
      structuralBand: 'ambiguous',
      structuralScore: 0.4,
      structuralBandSource: 'threshold',
      layer: 'cascade',
    }); // qualityUnknown (null signal, success)
    await banded({
      structuralBand: 'ambiguous',
      structuralScore: 0.4,
      structuralBandSource: 'threshold',
      layer: 'cascade',
      status: 'cancelled',
    }); // failedOrCancelled
    await banded({
      structuralBand: 'ambiguous',
      structuralScore: 0.4,
      structuralBandSource: 'threshold',
      layer: 'cascade',
      escalated: true,
      qualitySignal: 0.2,
    });
    await banded({
      structuralBand: 'ambiguous',
      structuralScore: 0.4,
      structuralBandSource: 'threshold',
      layer: 'cascade',
      escalated: true,
      status: 'cancelled',
    }); // counts ONLY as escalated
    await banded({
      structuralBand: 'ambiguous',
      structuralScore: 0.4,
      structuralBandSource: 'threshold',
      layer: 'default',
    }); // fallthrough
    // B: isolation — a banded row that must not leak into A's aggregates.
    await seedLog(B, {
      agentId: null,
      providerId: null,
      modelId: null,
      cost: 0.001,
      at: AT,
      structuralBand: 'high',
      structuralScore: 0.9,
      structuralBandSource: 'threshold',
      layer: 'structural',
    });

    const res = await q('auto', A, { ...RANGE, bucket: 'day' });
    expect(res.status).toBe(200);
    const body = res.body;
    // 12 rows seeded here + the suite's earlier error-detail row (ambiguous,
    // default layer, in range) = 13 evaluated, 9 ambiguous, 2 fallthrough.
    expect(body.evaluated).toBe(13);
    expect(body.bands.high).toEqual({ requests: 3, declared: 1, unroutable: 1 });
    expect(body.bands.low).toEqual({ requests: 1, declared: 0, unroutable: 0 });
    expect(body.bands.ambiguous.requests).toBe(9);
    // The DISJOINT partition sums exactly; the escalated cancellation counted once.
    expect(body.cascade).toEqual({
      requests: 7,
      qualityPassed: 3,
      qualityUnknown: 1,
      failedOrCancelled: 1,
      escalated: 2,
    });
    expect(body.fallthrough).toBe(2);
    // Exits (redesign-auto-routing-pipeline): the three structural routes, all seven
    // cascade rows whatever their outcome, and a default made of the unroutable high
    // plus both ambiguous fall-throughs — the partition sums to evaluated exactly.
    expect(body.exits).toEqual({
      workload: 0,
      structural: 3,
      semantic: 0,
      cascade: 7,
      default: 3,
    });
    expect(exitSum(body.exits)).toBe(body.evaluated);
    expect(body.exits.default).toBe(
      body.bands.high.unroutable + body.bands.low.unroutable + body.fallthrough,
    );
    expect(body.exits.cascade).toBe(body.cascade.requests);
    expectExitsAdditive(body);
    // Savings: rows P1 (cf 3600µ − 1000µ = +2600µ) and P2 (cf 360µ − 1000000µ = −999640µ);
    // the null-cost row excluded + disclosed. net = gross − excess EXACTLY.
    expect(body.savings).toMatchObject({
      rows: 2,
      uncostedRows: 1,
      netUsd: -0.99704,
      grossUsd: 0.0026,
      excessUsd: 0.99964,
      basis: { kind: 'tier', label: 'premium', model: 'gpt-x', scoped: false },
    });
    // telemetrySince is RANGE-INDEPENDENT: a range wholly before the rows still reports it.
    const before = await q('auto', A, {
      from: '2025-02-01T00:00:00.000Z',
      to: '2025-02-02T00:00:00.000Z',
    });
    expect(before.status).toBe(200);
    expect(before.body.evaluated).toBe(0);
    // The earliest banded row EVER is the suite's earlier error-detail seed
    // (DAY1B) — range-independence is exactly the point.
    expect(before.body.telemetrySince).toBe('2025-03-10T11:30:00.000Z');
    // Zero evaluated with telemetry on record: every exit is 0 — never null or absent.
    expect(before.body.exits).toEqual(ZERO_EXITS);
    // Isolation: B sees only its own row.
    const bRes = await q('auto', B, { ...RANGE });
    expect(bRes.body.evaluated).toBe(1);
    expect(bRes.body.savings).toBeNull(); // B has no auto_high rule — basis unresolvable
    expect(bRes.body.exits).toEqual({ ...ZERO_EXITS, structural: 1 });
  });

  it('auto: wholly-uncostable savings are null-money with coverage, cache-rate exclusion works, model basis resolves, guards fire (r3 folds)', async () => {
    // A fresh window so the big test's seeds stay out of these aggregates.
    const RANGE5 = { from: '2025-05-01T00:00:00.000Z', to: '2025-06-01T00:00:00.000Z' };
    const AT5 = '2025-05-10T10:00:00.000Z';
    const passed = (over: Partial<Parameters<typeof seedLog>[1]> = {}) =>
      seedLog(A, {
        agentId: agentA,
        providerId: provA,
        modelId: modelA,
        at: AT5,
        structuralBand: 'ambiguous',
        structuralScore: 0.4,
        structuralBandSource: 'threshold',
        layer: 'cascade',
        qualitySignal: 1,
        tin: 100,
        tout: 50,
        cost: 0.001,
        ...over,
      });
    // Two qualityPassed rows, BOTH uncostable: one by null recorded cost, one by
    // non-zero cache tokens against a basis with NO cache rate (modelA is a
    // custom model — resolveForModel yields null cache rates).
    await passed({ cost: null });
    const cacheRow = await passed(); // costable on its face…
    await pool.query(`UPDATE request_log SET cache_read_tokens = 500 WHERE id = $1`, [cacheRow]);

    const res = await q('auto', A, { ...RANGE5, bucket: 'day' });
    expect(res.status).toBe(200);
    // Unknown-not-zero (r3-High-2): zero costable rows → the THREE monetary
    // fields are null, never $0 — coverage and basis are retained.
    expect(res.body.cascade.qualityPassed).toBe(2);
    expect(res.body.savings).toEqual({
      rows: 0,
      uncostedRows: 2,
      netUsd: null,
      grossUsd: null,
      excessUsd: null,
      basis: { kind: 'tier', label: 'premium', model: 'gpt-x', scoped: false },
    });

    // Model-target basis (r3-Medium-3): swap the auto_high rule to a direct
    // model target — the basis discriminates as kind:'model' labeled by the
    // external model id; the null-money contract is unchanged.
    await pool.query(
      `UPDATE routing_rule SET target = $1 WHERE owner_user_id = $2 AND match_type = 'auto_high'`,
      [`model:${modelA}`, A],
    );
    const modelRes = await q('auto', A, { ...RANGE5 });
    expect(modelRes.status).toBe(200);
    expect(modelRes.body.savings.basis).toEqual({
      kind: 'model',
      label: 'gpt-x',
      model: 'gpt-x',
      scoped: false,
    });
    // add-workload-scoped-bands: a HIGHER-priority class-scoped strong rule never moves the
    // tenant-wide basis (generic rules only) — it only flips the `scoped` disclosure.
    await pool.query(
      `INSERT INTO routing_rule (id, owner_user_id, match_type, workload_class, target, priority)
       VALUES (gen_random_uuid(), $1, 'auto_high', 'code', 'tier:premium', 99)`,
      [A],
    );
    const scopedRes = await q('auto', A, { ...RANGE, bucket: 'day' });
    expect(scopedRes.status).toBe(200);
    expect(scopedRes.body.savings.basis).toEqual({
      kind: 'model',
      label: 'gpt-x',
      model: 'gpt-x',
      scoped: true,
    });
    await pool.query(
      `DELETE FROM routing_rule WHERE owner_user_id = $1 AND workload_class = 'code'`,
      [A],
    );
    expect(modelRes.body.savings.netUsd).toBeNull();

    // Endpoint guards, auto-specific: bad bucket enum → 400 (DTO); inverted
    // range → 422 (service) — same contract as the sibling reads.
    expect((await q('auto', A, { ...RANGE5, bucket: 'bogus' })).status).toBe(400);
    expect((await q('auto', A, { from: RANGE5.to, to: RANGE5.from })).status).toBe(422);
  });

  it('auto: the semantic slice partitions routed outcomes + source, and legacy (null) rows stay invisible (add-semantic-dashboard)', async () => {
    const C = await mkUser();
    const at = '2025-03-10T00:00:00.000Z';
    // All L2 rows have structural_band='ambiguous' (L2 runs only on the ambiguous
    // slice). The semantic quad is all-set-or-all-null (change-2 DB CHECK), so a
    // seeded band carries a score + revision too.
    const sem = (over: Partial<LogSeed>): Promise<string> =>
      seedLog(C, {
        at,
        cost: 0.001,
        structuralBand: 'ambiguous',
        ...(over.semanticBand !== undefined
          ? { semanticScore: 0.1, semanticRevision: 'sha256:rev' }
          : {}),
        ...over,
      });
    // 5 semantically-ROUTED rows (decision_layer='semantic'): outcome + source split.
    await sem({
      layer: 'semantic',
      semanticBand: 'high',
      semanticSource: 'learned',
      status: 'success',
    });
    await sem({
      layer: 'semantic',
      semanticBand: 'high',
      semanticSource: 'learned',
      status: 'success',
    });
    await sem({
      layer: 'semantic',
      semanticBand: 'low',
      semanticSource: 'bundled',
      status: 'fallback',
    });
    await sem({
      layer: 'semantic',
      semanticBand: 'high',
      semanticSource: 'learned',
      status: 'error',
    });
    await sem({
      layer: 'semantic',
      semanticBand: 'low',
      semanticSource: 'bundled',
      status: 'cancelled',
    });
    // Evaluated-but-not-routed (L2 ran, handed to cascade): counts in evaluated + source, NOT routed.
    await sem({
      layer: 'cascade',
      semanticBand: 'high',
      semanticSource: 'bundled',
      status: 'success',
    });
    // Adversarial (clink change-4 Med-1): decision_layer='semantic' but band NOT
    // high/low. The routed predicate is shared with the outcome split, so this row
    // counts in evaluated + source but NEITHER routed NOR any outcome — the old
    // outcome-only `decision_layer='semantic'` predicate would have over-counted it.
    await sem({
      layer: 'semantic',
      semanticBand: 'ambiguous',
      semanticSource: 'bundled',
      status: 'success',
    });
    // Legacy: no L2 (semantic_band null) → invisible to the whole slice.
    await sem({ layer: 'cascade', status: 'success' });

    const body = (await q('auto', C, { ...RANGE, bucket: 'day' })).body;
    const s = body.semantic;
    expect(s.evaluated).toBe(7); // 5 routed + 1 not-routed + 1 ambiguous-semantic; legacy null excluded
    expect(s.routed).toEqual({ high: 3, low: 2 });
    // DISJOINT + EXHAUSTIVE over the 5 ROUTED rows — the ambiguous-semantic row is excluded.
    expect(s.outcomes).toEqual({ success: 2, fallback: 1, error: 1, cancelled: 1 });
    expect(s.outcomes.success + s.outcomes.fallback + s.outcomes.error + s.outcomes.cancelled).toBe(
      s.routed.high + s.routed.low,
    );
    // Source over evaluated: 3 learned (2 success + 1 error), 4 bundled (2 low + not-routed + ambiguous).
    expect(s.source).toEqual({ bundled: 4, learned: 3 });
    // Exits read `decision_layer` alone (redesign-auto-routing-pipeline): all six
    // semantic rows exit at semantic — the malformed ambiguous-band one included —
    // while `semantic.routed` (5) stays the band-qualified subset; the not-routed L2
    // row and the legacy row both exit at cascade. The partition still sums exactly.
    expect(body.exits).toEqual({ ...ZERO_EXITS, semantic: 6, cascade: 2 });
    expect(exitSum(body.exits)).toBe(body.evaluated);
    expect(body.evaluated).toBe(8);
    expectExitsAdditive(body);
  });

  it('auto: exits partition every stage and reconcile with the band-qualified figures, tenant-scoped (redesign-auto-routing-pipeline)', async () => {
    const E = await mkUser();
    const F = await mkUser(); // the counterpart: same range, every layer, never in E's figures
    const at = '2025-03-12T10:00:00.000Z';
    const RW = 'structural/v1/c1/eeeeeeeeeeee';
    const row = (
      owner: string,
      layer: string,
      band: 'high' | 'low' | 'ambiguous',
      over: Partial<LogSeed> = {},
    ): Promise<string> =>
      seedLog(owner, {
        cost: 0.001,
        at,
        layer,
        structuralBand: band,
        structuralScore: band === 'high' ? 0.7 : band === 'low' ? 0.1 : 0.45,
        structuralBandSource: 'threshold',
        ...over,
      });
    const wl = (cls: string): Partial<LogSeed> => ({
      workloadClass: cls,
      workloadScore: 0.4,
      workloadSource: 'structural',
      workloadRevision: RW,
    });
    const l2 = (band: 'high' | 'low'): Partial<LogSeed> => ({
      semanticBand: band,
      semanticScore: 0.3,
      semanticSource: 'bundled',
      semanticRevision: 'sha256:rev',
    });

    // Workload: a claimed confident band (exits at the claim, still a bands.high
    // request) and a claimed ambiguous request.
    await row(E, 'workload', 'high', wl('code'));
    await row(E, 'workload', 'ambiguous', wl('structured'));
    // Structural: one route per confident band.
    await row(E, 'structural', 'high');
    await row(E, 'structural', 'low');
    // Semantic: an ambiguous request L2 routed.
    await row(E, 'semantic', 'ambiguous', l2('low'));
    // Cascade: every outcome exits here — passed, errored (unpriced: exits read no
    // cost), cancelled, escalated.
    await row(E, 'cascade', 'ambiguous', { qualitySignal: 1 });
    await row(E, 'cascade', 'ambiguous', { status: 'error', cost: null });
    await row(E, 'cascade', 'ambiguous', { status: 'cancelled' });
    await row(E, 'cascade', 'ambiguous', { escalated: true, qualitySignal: 0.2 });
    // Default: confident bands retained for lack of a usable target, an ambiguous
    // request L2 classified confidently but could not route, and one the cascade
    // did not take.
    await row(E, 'default', 'high');
    await row(E, 'default', 'low');
    await row(E, 'default', 'ambiguous', l2('high'));
    await row(E, 'default', 'ambiguous');
    // F: one banded row at each layer, in the same range.
    await row(F, 'workload', 'low', wl('vision'));
    await row(F, 'structural', 'high');
    await row(F, 'semantic', 'ambiguous', l2('high'));
    await row(F, 'cascade', 'ambiguous');
    await row(F, 'default', 'high');

    const res = await q('auto', E, { ...RANGE, bucket: 'day' });
    expect(res.status).toBe(200);
    const body = res.body;
    expect(body.exits).toEqual({ workload: 2, structural: 2, semantic: 1, cascade: 4, default: 4 });
    expect(body.evaluated).toBe(13);
    expect(exitSum(body.exits)).toBe(body.evaluated);
    // The claimed high exits at the claim, not the band — yet bands.high still counts it.
    expect(body.bands.high).toEqual({ requests: 3, declared: 0, unroutable: 1 });
    expect(body.bands.low).toEqual({ requests: 2, declared: 0, unroutable: 1 });
    expect(body.bands.ambiguous.requests).toBe(8);
    // Default reconciles on proxy-written rows; the fall-through is a subset of it,
    // the L2-confident-but-unroutable row included.
    expect(body.fallthrough).toBe(2);
    expect(body.exits.default).toBe(
      body.bands.high.unroutable + body.bands.low.unroutable + body.fallthrough,
    );
    // Every cascade row exits at cascade whatever its outcome.
    expect(body.cascade).toEqual({
      requests: 4,
      qualityPassed: 1,
      qualityUnknown: 0,
      failedOrCancelled: 2,
      escalated: 1,
    });
    expect(body.exits.cascade).toBe(body.cascade.requests);
    // The workload exit is the per-class routed count, summed.
    const classes = body.workloadMix.classes as { class: string; routed: number }[];
    expect(body.exits.workload).toBe(classes.reduce((a, c) => a + c.routed, 0));
    // `semantic.routed` stays the band-qualified subset of the semantic exit.
    expect(body.semantic.routed).toEqual({ high: 0, low: 1 });
    expect(body.semantic.evaluated).toBe(2);
    expectExitsAdditive(body);

    // F's figures are its own and never E's.
    const f = (await q('auto', F, { ...RANGE, bucket: 'day' })).body;
    expect(f.exits).toEqual({ workload: 1, structural: 1, semantic: 1, cascade: 1, default: 1 });
    expect(exitSum(f.exits)).toBe(f.evaluated);
  });

  it('auto: unevaluated traffic is outside every exit, and a banded row the proxy never writes lands in default (redesign-auto-routing-pipeline)', async () => {
    const H = await mkUser();
    const at = '2025-03-13T10:00:00.000Z';
    // No structural band: a header-rule win, `auto` routed while Layer 1 was off or
    // faulted, and pre-telemetry rows recorded at the stage layers themselves.
    await seedLog(H, {
      cost: 0.001,
      at,
      layer: 'header',
      routingHeaderName: 'x-polyrouter-tier',
      routingHeaderValue: 'fast',
    });
    await seedLog(H, { cost: 0.001, at, layer: 'default' });
    await seedLog(H, { cost: 0.001, at, layer: 'structural' });
    await seedLog(H, { cost: 0.001, at, layer: 'cascade' });
    await seedLog(H, { cost: 0.001, at, layer: 'explicit' });

    // Zero evaluated, no telemetry on record: still five zeros, never null or absent.
    const none = (await q('auto', H, { ...RANGE, bucket: 'day' })).body;
    expect(none.evaluated).toBe(0);
    expect(none.telemetrySince).toBeNull();
    expect(none.exits).toEqual(ZERO_EXITS);
    expectExitsAdditive(none);

    // Banded rows at layers the proxy never writes on the auto path land in default,
    // so the sum still equals evaluated — which is why the reconciliation with the
    // band-qualified figures holds on proxy-written rows only.
    const banded = { cost: 0.001, at, structuralScore: 0.7, structuralBandSource: 'threshold' };
    await seedLog(H, { ...banded, layer: 'explicit', structuralBand: 'high' });
    await seedLog(H, { ...banded, layer: 'header', structuralBand: 'ambiguous' });
    const body = (await q('auto', H, { ...RANGE, bucket: 'day' })).body;
    expect(body.evaluated).toBe(2);
    expect(body.exits).toEqual({ ...ZERO_EXITS, default: 2 });
    expect(exitSum(body.exits)).toBe(body.evaluated);
    expect(body.bands.high.unroutable + body.bands.low.unroutable + body.fallthrough).toBe(0);
    expectExitsAdditive(body);
  });

  it('auto: per-agent signal quality — binned modal, tri-state verdicts, label-safe foreign id, half-open boundary (add-auto-signal-honesty)', async () => {
    // FRESH range: nothing else in this suite seeds July, so counts are exact.
    const R6 = { from: '2025-07-01T00:00:00.000Z', to: '2025-08-01T00:00:00.000Z' };
    const AT6 = '2025-07-10T10:00:00.000Z';
    const sqAgent = await mkAgent(A, 'SigAgent');
    const diverse = await mkAgent(A, 'DiverseAgent');
    const sparse = await mkAgent(A, 'SparseAgent');
    const zeroAmb = await mkAgent(A, 'ZeroAmbAgent');
    const amb = (agentId: string, structuralScore: number, at = AT6) =>
      seedLog(A, {
        agentId,
        cost: null,
        at,
        layer: 'cascade',
        structuralBand: 'ambiguous',
        structuralScore,
        structuralBandSource: 'threshold',
      });
    // SigAgent: 52 ambiguous — an EWMA-drift family (0.45/0.4501/0.45405, all
    // binning to 0.45: 40 rows) + 12 spread; 2 high-band rows for context.
    for (let i = 0; i < 20; i++) await amb(sqAgent, 0.45);
    for (let i = 0; i < 10; i++) await amb(sqAgent, 0.4501);
    for (let i = 0; i < 10; i++) await amb(sqAgent, 0.45405);
    for (let i = 0; i < 6; i++) await amb(sqAgent, 0.31);
    for (let i = 0; i < 6; i++) await amb(sqAgent, 0.52);
    for (let i = 0; i < 2; i++) {
      await seedLog(A, {
        agentId: sqAgent,
        cost: null,
        at: AT6,
        layer: 'structural',
        structuralBand: 'high',
        structuralScore: 0.7,
        structuralBandSource: 'threshold',
      });
    }
    // Boundary row at EXACTLY `to` — must be excluded (half-open range).
    await amb(sqAgent, 0.45, R6.to);
    // DiverseAgent: 50 ambiguous over 20 buckets (max share 3/50) — assessed false.
    for (let b = 0; b < 20; b++) {
      const n = b < 10 ? 3 : 2;
      for (let i = 0; i < n; i++) await amb(diverse, 0.3 + b * 0.01);
    }
    // SparseAgent: 20 one-bucket rows — below the floor, verdict null.
    for (let i = 0; i < 20; i++) await amb(sparse, 0.44);
    // ZeroAmbAgent: banded but zero ambiguous — defined null shape.
    for (let i = 0; i < 3; i++) {
      await seedLog(A, {
        agentId: zeroAmb,
        cost: null,
        at: AT6,
        layer: 'structural',
        structuralBand: 'low',
        structuralScore: 0.1,
        structuralBandSource: 'threshold',
      });
    }
    // Adversarial: an A-OWNED row carrying B's denormalized agent_id (no FK
    // stops this). The owner-scoped resolver must leave it label-null.
    for (let i = 0; i < 3; i++) await amb(bAgent as never as string, 0.4).catch(() => undefined);
    await seedLog(A, {
      agentId: bAgent,
      cost: null,
      at: AT6,
      layer: 'cascade',
      structuralBand: 'ambiguous',
      structuralScore: 0.4,
      structuralBandSource: 'threshold',
    });

    const res = await q('auto', A, { ...R6 });
    expect(res.status).toBe(200);
    const list = res.body.signalQuality as {
      agentId: string | null;
      label: string | null;
      bandedRows: number;
      ambiguousRows: number;
      distinctScores: number;
      modalScore: number | null;
      modalShare: number | null;
      collapsed: boolean | null;
    }[];
    const by = (id: string) => list.find((r) => r.agentId === id)!;

    // The drift family binned into ONE bucket → collapse detected.
    expect(by(sqAgent)).toMatchObject({
      label: 'SigAgent',
      bandedRows: 54,
      ambiguousRows: 52, // the boundary row at `to` is NOT counted
      distinctScores: 5,
      modalScore: 0.45,
      collapsed: true,
    });
    expect(by(sqAgent).modalShare).toBeCloseTo(40 / 52, 9);
    // Diverse: assessed, not collapsed.
    expect(by(diverse)).toMatchObject({ ambiguousRows: 50, collapsed: false });
    expect(by(diverse).modalShare!).toBeLessThan(0.5);
    // Sparse: stats present, verdict withheld.
    expect(by(sparse)).toMatchObject({
      ambiguousRows: 20,
      modalScore: 0.44,
      collapsed: null,
    });
    // Zero-ambiguous: defined null shape, never NaN.
    expect(by(zeroAmb)).toMatchObject({
      ambiguousRows: 0,
      distinctScores: 0,
      modalScore: null,
      modalShare: null,
      collapsed: null,
    });
    // The foreign denormalized id appears (A owns those rows) but label-null —
    // and B's agent NAME appears nowhere in A's whole response.
    expect(by(bAgent)).toMatchObject({ label: null });
    expect(JSON.stringify(res.body)).not.toContain('AgentB');
    // B's own July view holds nothing — none of A's seeding leaked.
    const resB = await q('auto', B, { ...R6 });
    expect(resB.body.signalQuality).toEqual([]);
  }, 30_000);

  it('the (owner, created_at) index each ledger statement relies on exists', async () => {
    const idx = await pool.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'request_log_owner_created_idx'`,
    );
    expect(idx.rowCount).toBe(1);
    // The attempt ledger's statements (breakdown, timeseries and the by-model read) filter the
    // same owner-then-range predicate, so they rely on its own composite index.
    const attemptIdx = await pool.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'request_attempt_owner_created_idx'`,
    );
    expect(attemptIdx.rowCount).toBe(1);
  });

  /** add-inflight-requests §4.2: the live read is owner-scoped, `no-store`, and
   * carries only route/timing metadata — never a payload. */
  describe('GET /inflight', () => {
    const waitFor = async (cond: () => Promise<boolean>, ms = 3_000): Promise<boolean> => {
      const deadline = Date.now() + ms;
      for (;;) {
        if (await cond()) return true;
        if (Date.now() > deadline) return false;
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    it('returns only the caller’s live requests, as running rows, no-store', async () => {
      const reg = app.get(InflightRegistry);
      const idA = randomUUID();
      reg.mark(userPrincipal(A), {
        requestId: idA,
        startedAt: Date.now(),
        decisionLayer: 'cascade',
        tierAssigned: 'utility',
        modelLabel: 'minimax/minimax-m3',
        providerLabel: 'Openrouter',
        protocol: 'openai',
      });
      reg.mark(userPrincipal(B), {
        requestId: randomUUID(),
        startedAt: Date.now(),
        decisionLayer: 'default',
        tierAssigned: null,
        modelLabel: 'b-model',
        providerLabel: 'B',
        protocol: 'anthropic',
      });
      expect(
        await waitFor(
          async () =>
            (await request(server).get('/api/analytics/inflight').set('x-test-user', A)).body.items
              .length === 1,
        ),
      ).toBe(true);

      const res = await request(server).get('/api/analytics/inflight').set('x-test-user', A);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.available).toBe(true);
      expect(res.body.items).toHaveLength(1); // tenant isolation: never B's row
      expect(res.body.items[0]).toMatchObject({
        id: idA,
        status: 'running',
        modelLabel: 'minimax/minimax-m3',
        tierAssigned: 'utility',
      });
      // No durable/settled fields and no payload ride the live read.
      expect(res.body.items[0]).not.toHaveProperty('cost');
      expect(res.body.items[0]).not.toHaveProperty('inputTokens');
      expect(JSON.stringify(res.body)).not.toMatch(/messages|prompt|authorization/i);
    });
  });

  describe('subscription spend is reported but never counted (split-subscription-spend)', () => {
    let S: string;

    beforeAll(async () => {
      S = await mkUser();
      // $2 cash + $5 catalog-priced subscription + a zero-cost and an unpriced
      // subscription row + an unclassified legacy row.
      await seedLog(S, { cost: 2, at: DAY1, providerKind: 'api_key' });
      await seedLog(S, { cost: 5, at: DAY1, providerKind: 'subscription' });
      await seedLog(S, { cost: 0, at: DAY1, providerKind: 'subscription' });
      await seedLog(S, { cost: null, at: DAY1, providerKind: 'subscription' });
      await seedLog(S, { cost: 3, at: DAY2, providerKind: null }); // predates the snapshot
    });

    it('excludes subscription from spend and reports it as its own component', async () => {
      const res = await q('summary', S, RANGE).expect(200);
      // cash ($2) + unclassified ($3) — NOT the $5 already paid for at a flat rate.
      expect(res.body.spend).toBeCloseTo(5, 9);
      expect(res.body.cashSpend).toBeCloseTo(2, 9);
      expect(res.body.subscriptionSpend).toBeCloseTo(5, 9);
      // Unclassified rows count toward spend but are never described as known cash.
      expect(res.body.unknownSpend).toBeCloseTo(3, 9);
    });

    it('classifies cost before component: null is unpriced, zero is free', async () => {
      const res = await q('summary', S, RANGE).expect(200);
      expect(res.body.unpricedRequests).toBe(1); // the null-cost subscription row
      // The zero-cost subscription row is a plan row: included, no longer free
      // (stop-pricing-subscriptions D4), recorded before the change with no price source.
      expect(res.body.freeRequests).toBe(0);
      expect(res.body.includedRequests).toBe(1);
      // Only POSITIVE-cost rows split by kind: $5 subscription, $2 cash + $3 unclassified.
      expect(res.body.subscriptionPricedRequests).toBe(1);
      expect(res.body.cashPricedRequests).toBe(2);
      // The priced total is retained so existing consumers keep working.
      expect(res.body.paidRequests).toBe(3);
    });

    it('applies the exclusion to timeseries and breakdowns, not just the headline', async () => {
      const ts = await q('timeseries', S, { ...RANGE, bucket: 'day' }).expect(200);
      const day1 = (ts.body as { bucket: string; spend: number }[]).find((p) =>
        p.bucket.startsWith('2025-03-10'),
      );
      // $2 cash on DAY1 — the $5 subscription row must not inflate the chart.
      expect(day1?.spend).toBeCloseTo(2, 9);
      const bd = await q('breakdown', S, { ...RANGE, dimension: 'provider' }).expect(200);
      const total = (bd.body as { spend: number }[]).reduce((a, r) => a + r.spend, 0);
      expect(total).toBeCloseTo(5, 9);
    });

    it('excludes a subscription-backed attempt on the attempt ledger too', async () => {
      const T = await mkUser();
      const log = await seedLog(T, { cost: 4, at: DAY1, providerKind: 'subscription' });
      await seedAttempt(log, T, { cost: 6, at: DAY1, providerKind: 'subscription' });
      const res = await q('summary', T, RANGE).expect(200);
      expect(res.body.spend).toBeCloseTo(0, 9);
      // BOTH ledgers contribute to the reported component.
      expect(res.body.subscriptionSpend).toBeCloseTo(10, 9);
      expect(res.body.requests).toBe(1);
    });

    it('keeps a subscription row out of the cash-only estimate split', async () => {
      const U = await mkUser();
      await seedLog(U, {
        cost: 7,
        at: DAY1,
        providerKind: 'subscription',
        priceSource: 'native_family',
      });
      const res = await q('summary', U, RANGE).expect(200);
      // Provenance is a separate axis and must not move the row between components.
      expect(res.body.subscriptionSpend).toBeCloseTo(7, 9);
      expect(res.body.nativeFamilySpend).toBeCloseTo(0, 9);
    });
  });

  // ── stop-pricing-subscriptions (tasks 4.1 to 4.4) ────────────────────────────────────────
  describe('included requests and the plan cost state (stop-pricing-subscriptions)', () => {
    let I: string;
    let J: string;
    const id: Record<string, string> = {};

    beforeAll(async () => {
      I = await mkUser();
      J = await mkUser();
      // Every kind of served row the request mix must tell apart, interleaved on purpose.
      id['cash'] = await seedLog(I, {
        cost: 2,
        at: DAY1,
        providerKind: 'api_key',
        priceSource: 'bundled',
        billed: true,
      });
      // Recorded BEFORE subscriptions stopped being priced: an API-equivalent cost.
      id['legacySubPaid'] = await seedLog(I, {
        cost: 5,
        at: DAY1,
        providerKind: 'subscription',
        priceSource: 'bundled',
        billed: true,
      });
      // A legacy subscription row whose model the catalog did not price: unknown, as recorded.
      id['legacySubNull'] = await seedLog(I, {
        cost: null,
        at: DAY1,
        providerKind: 'subscription',
        billed: true,
      });
      // A legacy zero-cost subscription row: included by its KIND (no price source recorded).
      id['legacySubZero'] = await seedLog(I, {
        cost: 0,
        at: DAY1B,
        providerKind: 'subscription',
        billed: true,
      });
      // Recorded since: the labelled zero.
      id['newIncluded'] = await seedLog(I, {
        cost: 0,
        at: DAY1B,
        providerKind: 'subscription',
        priceSource: 'included',
        billed: true,
      });
      // A flat-rate custom endpoint: included by its SOURCE (its kind is `custom`).
      id['flatRate'] = await seedLog(I, {
        cost: 0,
        at: DAY2,
        providerKind: 'custom',
        priceSource: 'included',
        billed: true,
      });
      // A custom provider billed free records its own labelled zero: free, not included.
      id['providerFree'] = await seedLog(I, {
        cost: 0,
        at: DAY2,
        providerKind: 'custom',
        priceSource: 'provider',
        billed: true,
      });
      // No provider ran it: not billed, whatever its kind.
      id['notBilled'] = await seedLog(I, {
        cost: 0,
        at: DAY2,
        status: 'error',
        providerKind: 'subscription',
        priceSource: 'included',
        billed: false,
      });
      id['freeModel'] = await seedLog(I, {
        cost: 0,
        at: DAY2,
        providerKind: 'api_key',
        priceSource: 'bundled',
        billed: true,
      });
      // Neither a kind nor a source recorded: never inferred included, so it stays free.
      id['legacyBare'] = await seedLog(I, { cost: 0, at: DAY2, billed: null });
      // The kind is unknown but the source says `included`: the source arm decides.
      id['sourceOnly'] = await seedLog(I, {
        cost: 0,
        at: DAY2,
        providerKind: null,
        priceSource: 'included',
        billed: true,
      });
      // Another tenant's plan rows must never move I's counters.
      await seedLog(J, {
        cost: 0,
        at: DAY1,
        providerKind: 'subscription',
        priceSource: 'included',
      });
      await seedLog(J, { cost: 0, at: DAY2, providerKind: 'custom', priceSource: 'included' });
    }, 30_000);

    afterAll(async () => {
      await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[I, J]]);
    });

    it('counts a zero-cost plan row as included and the request mix partitions the requests', async () => {
      const res = await q('summary', I, RANGE).expect(200);
      expect(res.body.requests).toBe(11);
      // included: the legacy zero subscription (kind), the new subscription (kind + source),
      // the flat-rate custom (source) and the kind-less `included` row (source).
      expect(res.body.includedRequests).toBe(4);
      // free: the provider-free custom row, the free model and the bare legacy row.
      expect(res.body.freeRequests).toBe(3);
      expect(res.body.notBilledRequests).toBe(1);
      // paid: the cash row and the legacy subscription row at its recorded API-equivalent.
      expect(res.body.paidRequests).toBe(2);
      // unpriced: the legacy NULL-cost subscription row, never included.
      expect(res.body.unpricedRequests).toBe(1);
      expect(
        res.body.freeRequests +
          res.body.includedRequests +
          res.body.notBilledRequests +
          res.body.paidRequests +
          res.body.unpricedRequests,
      ).toBe(res.body.requests);
      // The other counts keep their definitions.
      expect(res.body.subscriptionPricedRequests).toBe(1);
      expect(res.body.cashPricedRequests).toBe(1);
    });

    it('a row with neither a kind nor a source is free, never included; a null cost is unpriced', async () => {
      // Exactly one of the three bare/legacy rows is each, so removing the row from either
      // count (or counting it in both) moves a figure above.
      const res = await q('summary', I, RANGE).expect(200);
      expect(res.body.freeRequests).toBe(3);
      expect(res.body.includedRequests).toBe(4);
      expect(res.body.unpricedRequests).toBe(1);
    });

    it('keeps spend and the subscription component exactly as recorded: a plan row adds 0', async () => {
      const res = await q('summary', I, RANGE).expect(200);
      // Reported spend is the cash row alone; the $5 legacy subscription row is the
      // subscription component, and no included row (a subscription's or a flat-rate
      // custom endpoint's) contributes to it, to cash or to unclassified spend.
      expect(res.body.spend).toBeCloseTo(2, 9);
      expect(res.body.cashSpend).toBeCloseTo(2, 9);
      expect(res.body.subscriptionSpend).toBeCloseTo(5, 9);
      expect(res.body.unknownSpend).toBeCloseTo(0, 9);
    });

    it("is tenant-isolated: another owner's plan rows never count here", async () => {
      const theirs = await q('summary', J, RANGE).expect(200);
      expect(theirs.body).toMatchObject({
        requests: 2,
        includedRequests: 2,
        freeRequests: 0,
        paidRequests: 0,
      });
    });

    it('the summary key set gained includedRequests and nothing else', async () => {
      const res = await q('summary', I, RANGE).expect(200);
      expect(Object.keys(res.body).sort()).toEqual(
        [
          'spend',
          'requests',
          'inputTokens',
          'outputTokens',
          'cacheReadTokens',
          'cacheWriteTokens',
          'successCount',
          'fallbackCount',
          'errorCount',
          'escalatedCount',
          'estimatedCount',
          'batchRequests',
          'freeRequests',
          'includedRequests',
          'notBilledRequests',
          'paidRequests',
          'unpricedRequests',
          'subscriptionPricedRequests',
          'cashPricedRequests',
          'nativeFamilySpend',
          'cashSpend',
          'subscriptionSpend',
          'unknownSpend',
        ].sort(),
      );
    });

    it('a new subscription request leaves subscriptionSpend unchanged while a legacy range keeps it', async () => {
      // Two legacy plan rows at a recorded API-equivalent cost on DAY1, three rows recorded
      // since at cost 0 on DAY2 (a subscription, a cascade attempt's parent and a flat-rate
      // custom endpoint), in one tenant so a range can straddle the upgrade.
      const S = await mkUser();
      try {
        await seedLog(S, {
          cost: 4,
          at: DAY1,
          providerKind: 'subscription',
          priceSource: 'bundled',
          billed: true,
        });
        await seedLog(S, {
          cost: 1.5,
          at: DAY1B,
          providerKind: 'subscription',
          priceSource: 'native_family',
          billed: true,
        });
        for (const kind of ['subscription', 'subscription', 'custom']) {
          await seedLog(S, {
            cost: 0,
            at: DAY2,
            providerKind: kind,
            priceSource: 'included',
            billed: true,
          });
        }
        const straddle = await q('summary', S, RANGE).expect(200);
        // Only the two earlier rows' recorded cost; the three new rows add nothing to it.
        expect(straddle.body.subscriptionSpend).toBeCloseTo(5.5, 9);
        expect(straddle.body.subscriptionPricedRequests).toBe(2);
        expect(straddle.body.includedRequests).toBe(3);
        expect(straddle.body.freeRequests).toBe(0);
        // Reported spend excludes all five; nothing was reclassified.
        expect(straddle.body.spend).toBeCloseTo(0, 9);
        expect(
          straddle.body.freeRequests +
            straddle.body.includedRequests +
            straddle.body.notBilledRequests +
            straddle.body.paidRequests +
            straddle.body.unpricedRequests,
        ).toBe(straddle.body.requests);
        // The legacy range alone keeps its value, and a range of new rows alone has none.
        const legacy = await q('summary', S, {
          from: '2025-03-10T00:00:00.000Z',
          to: '2025-03-11T00:00:00.000Z',
        }).expect(200);
        expect(legacy.body.subscriptionSpend).toBeCloseTo(5.5, 9);
        expect(legacy.body.includedRequests).toBe(0);
        const since = await q('summary', S, {
          from: '2025-03-11T00:00:00.000Z',
          to: '2025-03-12T00:00:00.000Z',
        }).expect(200);
        expect(since.body.subscriptionSpend).toBeCloseTo(0, 9);
        expect(since.body.subscriptionPricedRequests).toBe(0);
        expect(since.body.includedRequests).toBe(3);
        // A flat-rate custom row is decided by its `custom` kind: in cash, adding 0.
        expect(since.body.cashSpend).toBeCloseTo(0, 9);
        expect(since.body.spend).toBeCloseTo(0, 9);
      } finally {
        await pool.query('DELETE FROM "user" WHERE id = $1', [S]);
      }
    });

    describe('the request listing (task 4.3)', () => {
      let L: string;
      const lid: Record<string, string> = {};

      beforeAll(async () => {
        L = await mkUser();
        lid['included'] = await seedLog(L, {
          cost: 0,
          at: DAY1,
          providerKind: 'subscription',
          priceSource: 'included',
          billed: true,
        });
        lid['legacy'] = await seedLog(L, {
          cost: 5,
          at: DAY1B,
          providerKind: 'subscription',
          priceSource: 'bundled',
          billed: true,
        });
        lid['providerFree'] = await seedLog(L, {
          cost: 0,
          at: DAY2,
          providerKind: 'custom',
          priceSource: 'provider',
          billed: true,
        });
        // A served row priced `bundled`, whose superseded cascade attempt was served by a plan.
        lid['attemptIncluded'] = await seedLog(L, {
          cost: 1,
          at: DAY2,
          providerKind: 'api_key',
          priceSource: 'bundled',
          billed: true,
        });
        await seedAttempt(lid['attemptIncluded']!, L, {
          cost: 0,
          at: DAY2,
          priceSource: 'included',
          providerKind: 'subscription',
        });
        // The control: an attempt priced by an estimate still makes the row estimated.
        lid['attemptNative'] = await seedLog(L, {
          cost: 1,
          at: DAY2,
          providerKind: 'api_key',
          priceSource: 'bundled',
          billed: true,
        });
        await seedAttempt(lid['attemptNative']!, L, {
          cost: 0.5,
          at: DAY2,
          priceSource: 'native_family',
          providerKind: 'api_key',
        });
      });

      afterAll(async () => {
        await pool.query('DELETE FROM "user" WHERE id = $1', [L]);
      });

      const listed = async (): Promise<Map<string, Record<string, unknown>>> => {
        const res = await q('requests', L, { ...RANGE, limit: 50 }).expect(200);
        return new Map(
          (res.body.rows as Record<string, unknown>[]).map((r) => [r['id'] as string, r]),
        );
      };

      it('lists an included row with its source and cost 0, never an estimate', async () => {
        const row = (await listed()).get(lid['included']!)!;
        expect(row).toMatchObject({
          priceSource: 'included',
          cost: 0,
          priceEstimated: false,
          providerKind: 'subscription',
          billed: true,
        });
      });

      it('lists a row recorded before at its recorded source and positive cost, verbatim', async () => {
        const row = (await listed()).get(lid['legacy']!)!;
        expect(row).toMatchObject({
          priceSource: 'bundled',
          cost: 5,
          priceEstimated: false,
          providerKind: 'subscription',
        });
      });

      it('lists a provider-free row with its source and is not an estimate', async () => {
        const row = (await listed()).get(lid['providerFree']!)!;
        expect(row).toMatchObject({ priceSource: 'provider', cost: 0, priceEstimated: false });
      });

      it('an included attempt does not make a request estimated; a native_family one still does', async () => {
        const rows = await listed();
        expect(rows.get(lid['attemptIncluded']!)).toMatchObject({
          priceSource: 'bundled',
          priceEstimated: false,
        });
        expect(rows.get(lid['attemptNative']!)).toMatchObject({
          priceSource: 'bundled',
          priceEstimated: true,
        });
      });
    });

    describe('the auto savings basis and plan-served cheap legs (task 4.4)', () => {
      let P: string;
      let pa: ReturnType<typeof userPrincipal>;
      let providerId: string;
      let modelId: string;
      const SAVINGS_RANGE = { from: '2025-06-01T00:00:00.000Z', to: '2025-07-01T00:00:00.000Z' };
      const AT6 = '2025-06-10T10:00:00.000Z';

      /** A quality-passed cascade row: its cheap leg IS the served row (never escalated). */
      const passed = (over: Partial<LogSeed> & { cost: number | null }): Promise<string> =>
        seedLog(P, {
          at: AT6,
          providerId,
          modelId,
          structuralBand: 'ambiguous',
          structuralScore: 0.4,
          structuralBandSource: 'threshold',
          layer: 'cascade',
          qualitySignal: 1,
          tin: 1000,
          tout: 500,
          billed: true,
          ...over,
        });

      const pointAutoHighAt = async (target: string): Promise<void> => {
        await pool.query(
          `UPDATE routing_rule SET target = $1 WHERE owner_user_id = $2 AND match_type = 'auto_high'`,
          [target, P],
        );
      };

      beforeAll(async () => {
        P = await mkUser();
        pa = userPrincipal(P);
        // The metered strong basis: a custom model with its own fractional pair, so the
        // counterfactual is deterministic (1000 in × 1.4 + 500 out × 4.4 = 3600 µ$ per row).
        providerId = (
          await port.providers.insert(pa, {
            name: 'Metered',
            kind: 'custom',
            protocol: 'openai_compatible',
            baseUrl: 'https://1.1.1.1/v1',
          })
        ).id;
        modelId = (await port.models.createForProvider(pa, providerId, {
          externalModelId: 'strong',
        }))!.id;
        await pool.query(
          `UPDATE model SET input_price_per_1m = 1.4, output_price_per_1m = 4.4 WHERE id = $1`,
          [modelId],
        );
        await port.routingRules.insert(pa, {
          matchType: 'auto_high',
          headerName: 'x-polyrouter-tier',
          headerValue: null,
          target: `model:${modelId}`,
          priority: 0,
        });
      }, 30_000);

      afterAll(async () => {
        await pool.query('DELETE FROM "user" WHERE id = $1', [P]);
      });

      it('leaves plan-served cheap legs out of the saving and counts them as uncosted', async () => {
        // Three cheap legs served by a plan (a subscription, a flat-rate custom endpoint)
        // and costed legs (a metered one, a legacy subscription row recorded at its
        // API-equivalent cost, a provider-free one and a bare legacy row at a real zero).
        await passed({ cost: 0, providerKind: 'subscription', priceSource: 'included' });
        await passed({ cost: 0, providerKind: 'custom', priceSource: 'included' });
        await passed({ cost: 0.001, providerKind: 'api_key', priceSource: 'bundled' }); // +2600
        await passed({ cost: 0.002, providerKind: 'subscription', priceSource: 'bundled' }); // +1600
        await passed({ cost: 0, providerKind: 'custom', priceSource: 'provider' }); // +3600
        await passed({ cost: 0 }); // neither kind nor source: a real zero, +3600

        const res = await q('auto', P, { ...SAVINGS_RANGE, bucket: 'day' }).expect(200);
        expect(res.body.cascade.qualityPassed).toBe(6);
        // Two plan rows are left out and counted; the other four are costed as recorded.
        expect(res.body.savings).toMatchObject({
          rows: 4,
          uncostedRows: 2,
          netUsd: 0.0114,
          grossUsd: 0.0114,
          excessUsd: 0,
        });
      });

      it('costs a cheap leg served by a metered provider unchanged', async () => {
        const M = await mkUser();
        try {
          const mp = userPrincipal(M);
          const prov = (
            await port.providers.insert(mp, {
              name: 'MeteredOnly',
              kind: 'custom',
              protocol: 'openai_compatible',
              baseUrl: 'https://1.1.1.1/v1',
            })
          ).id;
          const model = (await port.models.createForProvider(mp, prov, { externalModelId: 'm' }))!
            .id;
          await pool.query(
            `UPDATE model SET input_price_per_1m = 1.4, output_price_per_1m = 4.4 WHERE id = $1`,
            [model],
          );
          await port.routingRules.insert(mp, {
            matchType: 'auto_high',
            headerName: 'x-polyrouter-tier',
            headerValue: null,
            target: `model:${model}`,
            priority: 0,
          });
          for (let i = 0; i < 2; i += 1) {
            await seedLog(M, {
              at: AT6,
              providerId: prov,
              modelId: model,
              structuralBand: 'ambiguous',
              structuralScore: 0.4,
              structuralBandSource: 'threshold',
              layer: 'cascade',
              qualitySignal: 1,
              tin: 1000,
              tout: 500,
              cost: 0.001,
              providerKind: 'api_key',
              priceSource: 'bundled',
              billed: true,
            });
          }
          const res = await q('auto', M, { ...SAVINGS_RANGE, bucket: 'day' }).expect(200);
          expect(res.body.savings).toMatchObject({
            rows: 2,
            uncostedRows: 0,
            netUsd: 0.0052,
            grossUsd: 0.0052,
            excessUsd: 0,
          });
        } finally {
          await pool.query('DELETE FROM "user" WHERE id = $1', [M]);
        }
      });

      it('prices the basis from the catalog on an API-key provider and still leaves plan-served legs out', async () => {
        // The same cheap-leg rule over a CATALOG-priced strong target (an `api_key` provider on
        // a known host), not a model-own pair: the legs' recorded kind and source decide, never
        // the basis provider's kind. Counts only: a catalog figure is not pinned in this file.
        const K = await mkUser();
        try {
          const kp = userPrincipal(K);
          const prov = (
            await port.providers.insert(kp, {
              name: 'CatalogBasis',
              kind: 'api_key',
              protocol: 'openai_compatible',
              baseUrl: 'https://api.openai.com/v1',
            })
          ).id;
          const model = (await port.models.createForProvider(kp, prov, {
            externalModelId: 'gpt-4o',
          }))!.id;
          await port.routingRules.insert(kp, {
            matchType: 'auto_high',
            headerName: 'x-polyrouter-tier',
            headerValue: null,
            target: `model:${model}`,
            priority: 0,
          });
          const leg = (over: Partial<LogSeed> & { cost: number | null }): Promise<string> =>
            seedLog(K, {
              at: AT6,
              providerId: prov,
              modelId: model,
              structuralBand: 'ambiguous',
              structuralScore: 0.4,
              structuralBandSource: 'threshold',
              layer: 'cascade',
              qualitySignal: 1,
              tin: 1000,
              tout: 500,
              billed: true,
              ...over,
            });
          await leg({ cost: 0, providerKind: 'subscription', priceSource: 'included' });
          await leg({ cost: 0, providerKind: 'custom', priceSource: 'included' });
          await leg({ cost: 0.0001, providerKind: 'api_key', priceSource: 'bundled' });
          const res = await q('auto', K, { ...SAVINGS_RANGE, bucket: 'day' }).expect(200);
          // The basis resolved (a catalog price exists), so savings is NOT null: the two plan legs
          // are uncosted and only the metered one is costed.
          expect(res.body.savings).not.toBeNull();
          expect(res.body.savings).toMatchObject({ rows: 1, uncostedRows: 2 });
          expect(res.body.savings.netUsd).not.toBeNull();
        } finally {
          await pool.query('DELETE FROM "user" WHERE id = $1', [K]);
        }
      });

      it('an attempt served by a plan makes its row uncosted, only an owner-scoped one', async () => {
        const R = await mkUser();
        try {
          const rp = userPrincipal(R);
          const prov = (
            await port.providers.insert(rp, {
              name: 'AttemptBasis',
              kind: 'custom',
              protocol: 'openai_compatible',
              baseUrl: 'https://1.1.1.1/v1',
            })
          ).id;
          const model = (await port.models.createForProvider(rp, prov, { externalModelId: 'a' }))!
            .id;
          await pool.query(
            `UPDATE model SET input_price_per_1m = 1.4, output_price_per_1m = 4.4 WHERE id = $1`,
            [model],
          );
          await port.routingRules.insert(rp, {
            matchType: 'auto_high',
            headerName: 'x-polyrouter-tier',
            headerValue: null,
            target: `model:${model}`,
            priority: 0,
          });
          const row = (over: Partial<LogSeed> & { cost: number | null }): Promise<string> =>
            seedLog(R, {
              at: AT6,
              providerId: prov,
              modelId: model,
              structuralBand: 'ambiguous',
              structuralScore: 0.4,
              structuralBandSource: 'threshold',
              layer: 'cascade',
              qualitySignal: 1,
              tin: 1000,
              tout: 500,
              providerKind: 'api_key',
              priceSource: 'bundled',
              billed: true,
              ...over,
            });
          // 1: served by a metered provider, but an attempt linked to it was a plan call.
          const withPlanAttempt = await row({ cost: 0.001 });
          await seedAttempt(withPlanAttempt, R, {
            cost: 0,
            at: AT6,
            priceSource: 'included',
            providerKind: 'subscription',
          });
          // 2: a metered attempt does not make it uncosted.
          const withMeteredAttempt = await row({ cost: 0.001 });
          await seedAttempt(withMeteredAttempt, R, {
            cost: 0.0005,
            at: AT6,
            priceSource: 'bundled',
            providerKind: 'api_key',
          });
          // 3: an attempt OWNED BY ANOTHER TENANT, hung on this row (a state the recorder never
          // produces): the owner predicate keeps it from deciding this tenant's row.
          const withForeignAttempt = await row({ cost: 0.001 });
          await seedAttempt(withForeignAttempt, B, {
            cost: 0,
            at: AT6,
            priceSource: 'included',
            providerKind: 'subscription',
          });
          const res = await q('auto', R, { ...SAVINGS_RANGE, bucket: 'day' }).expect(200);
          expect(res.body.savings).toMatchObject({ rows: 2, uncostedRows: 1 });
          // 2 costed rows at +2600 µ$ each.
          expect(res.body.savings.netUsd).toBeCloseTo(0.0052, 9);
        } finally {
          await pool.query('DELETE FROM "user" WHERE id = $1', [R]);
        }
      });

      it('leaves the monetary values null, with the coverage disclosed, when every cheap leg was a plan', async () => {
        const O = await mkUser();
        try {
          const op = userPrincipal(O);
          const prov = (
            await port.providers.insert(op, {
              name: 'OnlyPlan',
              kind: 'custom',
              protocol: 'openai_compatible',
              baseUrl: 'https://1.1.1.1/v1',
            })
          ).id;
          const model = (await port.models.createForProvider(op, prov, { externalModelId: 'o' }))!
            .id;
          await pool.query(
            `UPDATE model SET input_price_per_1m = 1.4, output_price_per_1m = 4.4 WHERE id = $1`,
            [model],
          );
          await port.routingRules.insert(op, {
            matchType: 'auto_high',
            headerName: 'x-polyrouter-tier',
            headerValue: null,
            target: `model:${model}`,
            priority: 0,
          });
          for (const [kind, source] of [
            ['subscription', 'included'],
            ['subscription', 'included'],
            ['custom', 'included'],
          ] as const) {
            await seedLog(O, {
              at: AT6,
              providerId: prov,
              modelId: model,
              structuralBand: 'ambiguous',
              structuralScore: 0.4,
              structuralBandSource: 'threshold',
              layer: 'cascade',
              qualitySignal: 1,
              tin: 1000,
              tout: 500,
              cost: 0,
              providerKind: kind,
              priceSource: source,
              billed: true,
            });
          }
          const res = await q('auto', O, { ...SAVINGS_RANGE, bucket: 'day' }).expect(200);
          expect(res.body.savings).toMatchObject({
            rows: 0,
            uncostedRows: 3,
            netUsd: null,
            grossUsd: null,
            excessUsd: null,
          });
        } finally {
          await pool.query('DELETE FROM "user" WHERE id = $1', [O]);
        }
      });

      it('makes the whole savings figure null when the strong basis is a plan, and restores it when repointed', async () => {
        // The same quality-passed rows as the first case (the tenant P fixture), with the
        // strong target moved onto a subscription provider's model, then a flat-rate custom
        // one, then back onto the metered one.
        const planProvider = (
          await port.providers.insert(pa, {
            name: 'PlanBasis',
            kind: 'subscription',
            protocol: 'openai_compatible',
            baseUrl: 'https://1.1.1.1/v1',
          })
        ).id;
        const planModel = (await port.models.createForProvider(pa, planProvider, {
          externalModelId: 'plan',
        }))!.id;
        const flatProvider = (
          await port.providers.insert(pa, {
            name: 'FlatBasis',
            kind: 'custom',
            protocol: 'openai_compatible',
            baseUrl: 'https://1.1.1.1/v1',
          })
        ).id;
        await pool.query(`UPDATE provider SET billing_mode = 'flat_rate' WHERE id = $1`, [
          flatProvider,
        ]);
        const flatModel = (await port.models.createForProvider(pa, flatProvider, {
          externalModelId: 'flat',
        }))!.id;
        const range = { ...SAVINGS_RANGE, bucket: 'day' };

        // The stable non-savings aggregates for the SAME fixture and range on a metered basis:
        // the plan bases must leave every one of them unchanged (analytics-api, "every non-savings
        // figure of the aggregation SHALL be unchanged"), so the whole non-savings surface is
        // compared, not one count. Read after the rows above exist, so it is the same population.
        const metered = (await q('auto', P, range).expect(200)).body as Record<string, unknown>;
        const stableOf = (body: Record<string, unknown>): unknown => {
          const { savings: _savings, ...rest } = body;
          return rest;
        };
        const meteredStable = stableOf(metered);
        // Non-vacuity: the fixture really is the six quality-passed rows.
        expect((metered as { cascade: { qualityPassed: number } }).cascade.qualityPassed).toBe(6);

        await pointAutoHighAt(`model:${planModel}`);
        const onPlan = await q('auto', P, range).expect(200);
        // Not zero and not a negative saving equal to the billed spend: unavailable as a whole.
        expect(onPlan.body.savings).toBeNull();
        // Every non-savings figure of the aggregation is unchanged.
        expect(onPlan.body.cascade.qualityPassed).toBe(6);
        expect(stableOf(onPlan.body as Record<string, unknown>)).toEqual(meteredStable);

        await pointAutoHighAt(`model:${flatModel}`);
        const onFlat = await q('auto', P, range).expect(200);
        expect(onFlat.body.savings).toBeNull();
        expect(stableOf(onFlat.body as Record<string, unknown>)).toEqual(meteredStable);

        await pointAutoHighAt(`model:${modelId}`);
        const restored = await q('auto', P, range).expect(200);
        expect(restored.body.savings).toMatchObject({ rows: 4, uncostedRows: 2, netUsd: 0.0114 });
        expect(stableOf(restored.body as Record<string, unknown>)).toEqual(meteredStable);
      });
    });
  });

  // ── add-workload-telemetry (W-1): listing fields + the workload mix ─────────
  describe('workload routing (add-workload-routing)', () => {
    const RW = 'structural/v1/c1/cccccccccccc';
    let X: string;
    let xa: string;
    let routedIds: string[];
    /** A banded parent carrying a workload quad; `layer` decides whether the
     * workload stage CLAIMED it (`workload`) or something else served it. */
    const seed = (
      layer: string,
      cls: string,
      band: 'high' | 'low' | 'ambiguous',
      over: Partial<LogSeed> = {},
    ): Promise<string> =>
      seedLog(X, {
        agentId: xa,
        cost: 1,
        at: DAY1,
        providerKind: 'api_key',
        layer,
        structuralBand: band,
        structuralScore: band === 'high' ? 0.7 : band === 'low' ? 0.1 : 0.45,
        structuralBandSource: 'threshold',
        workloadClass: cls,
        workloadScore: cls === 'none' ? 0 : cls === 'code' ? 0.4 : 1,
        workloadSource: 'structural',
        workloadRevision: RW,
        ...over,
      });

    beforeAll(async () => {
      X = await mkUser();
      xa = await mkAgent(X, 'WlAgent');
      routedIds = [
        await seed('workload', 'code', 'high'), // claimed; banded HIGH → counts in bands.high, NOT unroutable
        await seed('workload', 'code', 'ambiguous'), // claimed; banded ambiguous → NOT cascade, NOT fallthrough
        await seed('workload', 'vision', 'low'), // claimed; banded low
      ];
      await seed('structural', 'code', 'high'); // a band route that happened to be code (not routed BY workload)
      await seed('default', 'none', 'ambiguous', { cost: null }); // `none` — never routed; the ordinary fall-through
      await seed('default', 'vision', 'high', { cost: 0 }); // a genuinely unroutable high
      // add-workload-scoped-bands: a code request whose SCOPED strong target was unroutable (empty) —
      // the default served with the band recorded; it counts as unroutable exactly like the row above.
      await seed('default', 'code', 'high', { cost: 0 });
      // add-semantic-workloads: a SEMANTIC-sourced reserved class, claimed by its rule —
      // the mix unions it with the structural classes and lists its revision.
      await seed('workload', 'research', 'ambiguous', {
        workloadSource: 'semantic',
        workloadRevision: 'semantic/v1/s1/dddddddddddd',
        workloadScore: 0.61,
      });
    });

    it('auto: workload-routed rows count per class as `routed`, in evaluated/bands/series/signal quality — never in unroutable, cascade, or fallthrough', async () => {
      const res = await q('auto', X, { ...RANGE, bucket: 'day' });
      expect(res.status).toBe(200);
      const body = res.body;
      // Per-class routed vs requests (`none` routed 0 by construction).
      const by = new Map<string, Record<string, unknown>>(
        (body.workloadMix.classes as { class: string }[]).map((c) => [
          c.class,
          c as unknown as Record<string, unknown>,
        ]),
      );
      expect(body.workloadMix.evaluated).toBe(8);
      expect(by.get('code')).toMatchObject({ requests: 4, routed: 2 });
      expect(by.get('vision')).toMatchObject({ requests: 2, routed: 1 });
      expect(by.get('none')).toMatchObject({ requests: 1, routed: 0 });
      // add-semantic-workloads: the semantic-sourced reserved class is a class like any other,
      // and its revision is listed beside the structural one.
      expect(by.get('research')).toMatchObject({ requests: 1, routed: 1 });
      expect(body.workloadMix.revisions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ revision: 'semantic/v1/s1/dddddddddddd', requests: 1 }),
          expect.objectContaining({ revision: RW, requests: 7 }),
        ]),
      );
      // The band policy is unchanged: a workload-routed row is a BANDED row.
      expect(body.evaluated).toBe(8);
      expect(body.bands.high).toEqual({ requests: 4, declared: 0, unroutable: 2 }); // the two default-layer highs — generic AND scoped-unroutable alike
      expect(body.bands.low).toEqual({ requests: 1, declared: 0, unroutable: 0 });
      expect(body.bands.ambiguous.requests).toBe(3);
      expect(body.cascade).toEqual({
        requests: 0,
        qualityPassed: 0,
        qualityUnknown: 0,
        failedOrCancelled: 0,
        escalated: 0,
      });
      expect(body.fallthrough).toBe(1); // the `none` default row only — a claimed ambiguous row is not a fall-through
      const series = body.series as { high: number; low: number; ambiguous: number }[];
      expect(series.reduce((a, p) => a + p.high + p.low + p.ambiguous, 0)).toBe(8);
      // Per-agent signal quality: the same banded-rule population as every other row.
      const sq = (
        body.signalQuality as {
          agentId: string | null;
          bandedRows: number;
          ambiguousRows: number;
        }[]
      ).find((r) => r.agentId === xa)!;
      expect(sq).toMatchObject({ bandedRows: 8, ambiguousRows: 3 });
      // Exits (redesign-auto-routing-pipeline): all four claims exit at the workload
      // stage — the claimed HIGH that bands.high still counts included — one structural
      // route, and three defaults (the two unroutable highs + the `none` fall-through).
      expect(body.exits).toEqual({
        workload: 4,
        structural: 1,
        semantic: 0,
        cascade: 0,
        default: 3,
      });
      expect(exitSum(body.exits)).toBe(8);
      expect(body.exits.workload).toBe(
        [...by.values()].reduce((a, c) => a + (c['routed'] as number), 0),
      );
      expect(body.exits.default).toBe(
        body.bands.high.unroutable + body.bands.low.unroutable + body.fallthrough,
      );
      expectExitsAdditive(body);
    });

    it('listing: layer=workload returns exactly the claimed rows; calibrationStats is byte-identical with and without them', async () => {
      const res = await q('requests', X, { ...RANGE, layer: 'workload', limit: 50 });
      expect(res.status).toBe(200);
      const ids = (res.body.rows as { id: string; decisionLayer: string }[]).map((r) => r.id);
      expect(ids).toHaveLength(routedIds.length + 1); // + the semantic-sourced research claim
      for (const id of routedIds) expect(ids).toContain(id);
      expect(
        (res.body.rows as { decisionLayer: string }[]).every((r) => r.decisionLayer === 'workload'),
      ).toBe(true);
      // calibrationStats reads the DECIDED cascade population only — claimed
      // rows (even ambiguous-banded ones) never enter it.
      const range = { from: new Date(RANGE.from), to: new Date(RANGE.to) };
      const args = { high: 0.6, low: 0.3, edgeWidth: 0.2, epoch: 0 };
      const principalX = userPrincipal(X);
      const withRows = await port.analytics.calibrationStats(principalX, range, args);
      await pool.query(`DELETE FROM request_log WHERE id = ANY($1)`, [routedIds]);
      try {
        const without = await port.analytics.calibrationStats(principalX, range, args);
        expect(JSON.stringify(without)).toBe(JSON.stringify(withRows));
      } finally {
        // Restore the fixture (clink r5 L2): a retry or a reordered assertion must
        // still find the routed rows this describe block seeded once.
        routedIds = [
          await seed('workload', 'code', 'high'),
          await seed('workload', 'code', 'ambiguous'),
          await seed('workload', 'vision', 'low'),
        ];
      }
    });

    // add-sticky-auto-routing: a held row carries no verdict, so it is its own decision layer in
    // the listing and invisible to every auto figure.
    it('listing: layer=sticky filters held rows; bands, exits, mix and calibration ignore them', async () => {
      const range = { from: new Date(RANGE.from), to: new Date(RANGE.to) };
      const args = { high: 0.6, low: 0.3, edgeWidth: 0.2, epoch: 0 };
      const read = async (): Promise<string> =>
        JSON.stringify({
          auto: (await q('auto', X, { ...RANGE, bucket: 'day' })).body as unknown,
          calibration: await port.analytics.calibrationStats(userPrincipal(X), range, args),
        });
      const before = await read();
      const held = [
        await seedLog(X, { agentId: xa, cost: 1, at: DAY1, layer: 'sticky' }),
        await seedLog(X, { agentId: xa, cost: 2, at: DAY1, layer: 'sticky' }),
      ];
      try {
        expect(await read()).toBe(before);
        const res = await q('requests', X, { ...RANGE, layer: 'sticky', limit: 50 });
        expect(res.status).toBe(200);
        expect((res.body.rows as { id: string }[]).map((r) => r.id).sort()).toEqual(
          [...held].sort(),
        );
        expect((await q('requests', X, { ...RANGE, layer: 'stickyx' })).status).toBe(400);
      } finally {
        await pool.query(`DELETE FROM request_log WHERE id = ANY($1)`, [held]);
      }
    });
  });

  describe('workload telemetry (add-workload-telemetry)', () => {
    const R1 = 'structural/v1/c1/aaaaaaaaaaaa';
    const R2 = 'structural/v1/c1/bbbbbbbbbbbb';
    const EARLY = '2025-02-20T10:00:00.000Z'; // before RANGE
    const LATE = '2025-05-01T10:00:00.000Z'; // after RANGE
    const wl = (cls: string, over: Partial<LogSeed> = {}): Partial<LogSeed> => ({
      workloadClass: cls,
      workloadScore: cls === 'none' ? 0 : cls === 'code' ? 0.4 : 1,
      workloadSource: cls === 'research' || cls === 'writing' ? 'semantic' : 'structural',
      workloadRevision: cls === 'research' || cls === 'writing' ? 'semantic/x' : R1,
      structuralBand: 'ambiguous',
      structuralScore: 0.4,
      structuralBandSource: 'threshold',
      ...over,
    });
    let W: string;
    let V: string;
    let L: string; // legacy-only tenant (banded, no workload rows)
    let wCode1: string;

    beforeAll(async () => {
      W = await mkUser();
      V = await mkUser();
      L = await mkUser();
      // code: four in-range parents — fractional micros, subscription (excluded),
      // unknown kind (included), unpriced — plus attempts: in-range (counted),
      // out-of-range (excluded), foreign-owner (excluded).
      wCode1 = await seedLog(W, { cost: 1.0005, at: DAY1, providerKind: 'api_key', ...wl('code') });
      await seedAttempt(wCode1, W, { cost: 0.5, at: DAY1B, providerKind: 'api_key' });
      await seedAttempt(wCode1, V, { cost: 7, at: DAY1B, providerKind: 'api_key' }); // foreign owner
      await seedLog(W, { cost: 2, at: DAY1, providerKind: 'subscription', ...wl('code') });
      const code3 = await seedLog(W, {
        cost: 3,
        at: DAY2,
        providerKind: null,
        ...wl('code', { workloadRevision: R2 }),
      });
      await seedAttempt(code3, W, { cost: 9, at: LATE, providerKind: 'api_key' }); // out of range
      await seedLog(W, { cost: null, at: DAY1, providerKind: 'api_key', ...wl('code') });
      // Two SUB-micro rows ($0.0000004 each): per-row rounding → 0µ + 0µ = 0µ,
      // whereas sum-then-round would give 1µ — pins the per-row discipline.
      await seedLog(W, { cost: 0.0000004, at: DAY1, providerKind: 'api_key', ...wl('code') });
      await seedLog(W, { cost: 0.0000004, at: DAY1, providerKind: 'api_key', ...wl('code') });
      // vision: all-free (cost = 0) → spend 0, not null.
      await seedLog(W, { cost: 0, at: DAY1, providerKind: 'api_key', ...wl('vision') });
      await seedLog(W, { cost: 0, at: DAY1, providerKind: 'local', ...wl('vision') });
      // structured: a subscription-only priced row + a priced parent with an
      // in-range NULL-cost attempt → numeric spend, unpricedAttempts 1.
      await seedLog(W, { cost: 5, at: DAY1, providerKind: 'subscription', ...wl('structured') });
      const st2 = await seedLog(W, {
        cost: 1,
        at: DAY1,
        providerKind: 'api_key',
        ...wl('structured'),
      });
      await pool.query(
        `INSERT INTO request_attempt (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens, cost, status, created_at, provider_kind)
         VALUES (gen_random_uuid(), $1, $2, 0, 1, 1, NULL, 'success', $3, 'api_key')`,
        [st2, W, DAY1B],
      );
      // none: all-unpriced → spend null.
      await seedLog(W, { cost: null, at: DAY1, providerKind: 'api_key', ...wl('none') });
      await seedLog(W, { cost: null, at: DAY2, providerKind: 'api_key', ...wl('none') });
      // research (semantic source): unpriced parent + zero-cost attempt → costable → 0.
      const rs = await seedLog(W, {
        cost: null,
        at: DAY1,
        providerKind: 'api_key',
        ...wl('research'),
      });
      await seedAttempt(rs, W, { cost: 0, at: DAY1B, providerKind: 'api_key' });
      // writing: an EARLY (out-of-range) classified parent with an IN-RANGE attempt →
      // attempt-only class row (requests 0), spend 0.25; revisions unaffected.
      const early = await seedLog(W, {
        cost: 1,
        at: EARLY,
        providerKind: 'api_key',
        ...wl('writing'),
      });
      await seedAttempt(early, W, { cost: 0.25, at: DAY1B, providerKind: 'api_key' });
      // Two legacy structural-only rows (banded, no workload class) → unclassified 2.
      await seedLog(W, {
        cost: 0.1,
        at: DAY1,
        providerKind: 'api_key',
        structuralBand: 'high',
        structuralScore: 0.7,
        structuralBandSource: 'threshold',
      });
      await seedLog(W, {
        cost: 0.1,
        at: DAY2,
        providerKind: 'api_key',
        structuralBand: 'low',
        structuralScore: 0.1,
        structuralBandSource: 'threshold',
      });
      // Another tenant's workload rows must be invisible.
      await seedLog(V, { cost: 4, at: DAY1, providerKind: 'api_key', ...wl('code') });
      // Legacy-only tenant: banded rows, never any workload telemetry.
      await seedLog(L, {
        cost: 1,
        at: DAY1,
        providerKind: 'api_key',
        structuralBand: 'ambiguous',
        structuralScore: 0.4,
        structuralBandSource: 'threshold',
      });
    });

    it('the listing exposes the four workload fields verbatim; legacy rows null; no ownership columns', async () => {
      const res = await q('requests', W, { ...RANGE, limit: 50 });
      expect(res.status).toBe(200);
      const rows = res.body.rows as Record<string, unknown>[];
      const code = rows.find((r) => r['id'] === wCode1)!;
      expect(code).toMatchObject({
        workloadClass: 'code',
        workloadScore: 0.4,
        workloadSource: 'structural',
        workloadRevision: R1,
      });
      const legacy = rows.find(
        (r) => r['workloadClass'] === null && r['structuralBand'] === 'high',
      )!;
      expect(legacy.workloadScore).toBeNull();
      expect(legacy.workloadSource).toBeNull();
      expect(legacy.workloadRevision).toBeNull();
      for (const r of rows) {
        expect(r).not.toHaveProperty('ownerUserId');
        expect(r).not.toHaveProperty('orgId');
      }
    });

    it('workloadMix: reported-spend basis on both ledgers, costability, union classes, ordering, revisions, since, coverage — tenant-scoped', async () => {
      const res = await q('auto', W, { ...RANGE, bucket: 'day' });
      expect(res.status).toBe(200);
      const mix = res.body.workloadMix;
      expect(mix.evaluated).toBe(13); // in-range classified parents (the early writing parent excluded)
      expect(mix.unclassified).toBe(2); // banded, no class
      expect(mix.since).toBe(EARLY); // RANGE-INDEPENDENT earliest workload row
      expect(mix.revisions).toEqual([
        { revision: 'semantic/x', requests: 1 },
        { revision: R1, requests: 11 },
        { revision: R2, requests: 1 },
      ]);
      expect(mix.classes.map((c: { class: string }) => c.class)).toEqual([
        'code',
        'none',
        'structured',
        'vision',
        'research',
        'writing',
      ]);
      const by = new Map<string, Record<string, unknown>>(
        (mix.classes as { class: string }[]).map((c) => [
          c.class,
          c as unknown as Record<string, unknown>,
        ]),
      );
      // code: 1000500µ (per-row rounded) + 3000000µ (unknown kind) + 500000µ (in-range attempt);
      // subscription row, out-of-range attempt, and foreign-owner attempt contribute nothing.
      // (+ 0µ + 0µ from the two sub-micro rows — per-row rounding, NOT sum-then-round,
      // which would add 1µ)
      expect(by.get('code')).toEqual({
        class: 'code',
        requests: 6,
        unpricedRequests: 1,
        unpricedAttempts: 0,
        spendUsd: 4.5005,
        routed: 0,
      });
      expect(by.get('none')).toEqual({
        class: 'none',
        requests: 2,
        unpricedRequests: 2,
        unpricedAttempts: 0,
        spendUsd: null,
        routed: 0,
      });
      expect(by.get('structured')).toEqual({
        class: 'structured',
        requests: 2,
        unpricedRequests: 0,
        unpricedAttempts: 1,
        spendUsd: 1, // the subscription row is priced but excluded; the api_key row counts,
        routed: 0,
      });
      expect(by.get('vision')).toEqual({
        class: 'vision',
        requests: 2,
        unpricedRequests: 0,
        unpricedAttempts: 0,
        spendUsd: 0,
        routed: 0,
      });
      expect(by.get('research')).toEqual({
        class: 'research',
        requests: 1,
        unpricedRequests: 1,
        unpricedAttempts: 0,
        spendUsd: 0,
        routed: 0,
      });
      expect(by.get('writing')).toEqual({
        class: 'writing',
        requests: 0,
        unpricedRequests: 0,
        unpricedAttempts: 0,
        spendUsd: 0.25,
        routed: 0,
      });
      // Reconciles with the summary's reported spend over the same rows (per-row µ$ rounding).
      const sum = await q('summary', W, RANGE);
      expect(sum.status).toBe(200);
      const classTotal = (mix.classes as { spendUsd: number | null }[]).reduce(
        (a, c) => a + (c.spendUsd ?? 0),
        0,
      );
      // summary spend = all W in-range rows on the reported basis: 4.5005 (code) + 0 (vision)
      // + 1 (structured) + 0 + 0 + 0.25 (writing attempt) + 0.2 (the two legacy rows)
      expect(Math.round(classTotal * 1e6)).toBe(Math.round((Number(sum.body.spend) - 0.2) * 1e6));
      // Tenant isolation: V's code row never reaches W.
      const resV = await q('auto', V, { ...RANGE, bucket: 'day' });
      expect(resV.body.workloadMix.evaluated).toBe(1);
      expect(resV.body.workloadMix.classes).toEqual([
        {
          class: 'code',
          requests: 1,
          unpricedRequests: 0,
          unpricedAttempts: 0,
          spendUsd: 4,
          routed: 0,
        },
      ]);
    });

    it("workloadMix: zero-evaluated states are honest — legacy-only tenant (since null) vs a range before W's rows (since set)", async () => {
      const legacy = await q('auto', L, { ...RANGE, bucket: 'day' });
      expect(legacy.body.workloadMix).toEqual({
        evaluated: 0,
        unclassified: 1,
        since: null,
        revisions: [],
        classes: [],
      });
      const before = await q('auto', W, {
        from: '2025-01-01T00:00:00.000Z',
        to: '2025-02-01T00:00:00.000Z',
        bucket: 'day',
      });
      expect(before.body.workloadMix.evaluated).toBe(0);
      expect(before.body.workloadMix.classes).toEqual([]);
      expect(before.body.workloadMix.since).toBe(EARLY); // range-independent
    });

    it('workloadMix never disturbs the pre-existing aggregation: stripping the workload columns changes nothing else', async () => {
      const withWl = (await q('auto', W, { ...RANGE, bucket: 'day' })).body as Record<
        string,
        unknown
      >;
      await pool.query(
        `UPDATE request_log SET workload_class = NULL, workload_score = NULL, workload_source = NULL, workload_revision = NULL WHERE owner_user_id = $1`,
        [W],
      );
      const without = (await q('auto', W, { ...RANGE, bucket: 'day' })).body as Record<
        string,
        unknown
      >;
      const { workloadMix: _a, ...restWith } = withWl;
      const { workloadMix: _b, ...restWithout } = without;
      expect(restWith).toEqual(restWithout); // band counts, cascade, semantic, savings, telemetrySince…
      expect(without['workloadMix']).toEqual({
        evaluated: 0,
        unclassified: 15, // every in-range banded row of W is now unclassified
        since: null,
        revisions: [],
        classes: [],
      });
    });

    it('the store enforces the quad, the taxonomy, source compatibility, and the score range (task 1.2)', async () => {
      const base = { cost: 1, at: DAY1, providerKind: 'api_key' as const };
      const owner = await mkUser();
      // Rejections.
      await expect(seedLog(owner, { ...base, workloadClass: 'code' })).rejects.toThrow(); // partial quad
      await expect(
        seedLog(owner, {
          ...base,
          workloadClass: 'foo',
          workloadScore: 1,
          workloadSource: 'structural',
          workloadRevision: R1,
        }),
      ).rejects.toThrow(); // out of taxonomy
      await expect(
        seedLog(owner, {
          ...base,
          workloadClass: 'code',
          workloadScore: 1,
          workloadSource: 'x',
          workloadRevision: R1,
        }),
      ).rejects.toThrow(); // invalid source
      await expect(
        seedLog(owner, {
          ...base,
          workloadClass: 'research',
          workloadScore: 1,
          workloadSource: 'structural',
          workloadRevision: R1,
        }),
      ).rejects.toThrow(); // structural + reserved class
      await expect(
        seedLog(owner, {
          ...base,
          workloadClass: 'code',
          workloadScore: -0.01,
          workloadSource: 'structural',
          workloadRevision: R1,
        }),
      ).rejects.toThrow();
      await expect(
        seedLog(owner, {
          ...base,
          workloadClass: 'code',
          workloadScore: 1.01,
          workloadSource: 'structural',
          workloadRevision: R1,
        }),
      ).rejects.toThrow();
      // Acceptances: every structural quad + a semantic reserved class.
      for (const cls of ['code', 'vision', 'structured', 'none']) {
        await expect(
          seedLog(owner, {
            ...base,
            workloadClass: cls,
            workloadScore: cls === 'none' ? 0 : 1,
            workloadSource: 'structural',
            workloadRevision: R1,
          }),
        ).resolves.toBeTruthy();
      }
      await expect(
        seedLog(owner, {
          ...base,
          workloadClass: 'research',
          workloadScore: 0.9,
          workloadSource: 'semantic',
          workloadRevision: 'semantic/x',
        }),
      ).resolves.toBeTruthy();
    });
  });

  describe('batch rows in analytics (add-batch-inference task 4.9)', () => {
    let owner: string;
    let jobA: string;
    let jobB: string;

    beforeAll(async () => {
      owner = await mkUser();
      jobA = `job-${randomUUID()}`;
      jobB = `job-${randomUUID()}`;
      // Two settled batch items on one job, one on another, and a synchronous row.
      await seedLog(owner, {
        cost: 0.5,
        at: DAY1,
        batchId: jobA,
        priceMode: 'batch',
        layer: 'explicit',
        tin: 10,
        tout: 5,
      });
      await seedLog(owner, {
        cost: 0.25,
        at: DAY1B,
        batchId: jobA,
        priceMode: 'batch',
        layer: 'explicit',
        tin: 4,
        tout: 2,
      });
      await seedLog(owner, {
        cost: 1,
        at: DAY2,
        batchId: jobB,
        priceMode: 'batch',
        layer: 'explicit',
      });
      await seedLog(owner, { cost: 2, at: DAY2, layer: 'default' });
    });

    const q = (extra = '') =>
      request(server)
        .get(`/api/analytics/requests?from=${RANGE.from}&to=${RANGE.to}${extra}`)
        .set('x-test-user', owner);

    it('counts batch items in spend, tokens and requests, and names how many are batch', async () => {
      const res = await request(server)
        .get(`/api/analytics/summary?from=${RANGE.from}&to=${RANGE.to}`)
        .set('x-test-user', owner);
      expect(res.status).toBe(200);
      expect(res.body.requests).toBe(4);
      expect(res.body.batchRequests).toBe(3);
      expect(res.body.spend).toBeCloseTo(3.75, 6);
      expect(res.body.inputTokens).toBe(14);
      // There is deliberately NO latency aggregate on this surface, so a job's
      // hours-long wall time cannot poison one. If one is ever added it must
      // exclude `batch_id is not null`.
      expect(Object.keys(res.body as Record<string, unknown>).join(' ')).not.toMatch(
        /latency|p95|duration/i,
      );
    });

    it('carries batchId and priceMode on every listed row, with the batch rule marked', async () => {
      const res = await q();
      expect(res.status).toBe(200);
      const rows = res.body.rows as { batchId: string | null; priceMode: string | null }[];
      expect(rows).toHaveLength(4);
      expect(rows.filter((r) => r.priceMode === 'batch')).toHaveLength(3);
      expect(rows.filter((r) => r.batchId === jobA)).toHaveLength(2);
      // A synchronous row predates the column and reads as null (i.e. `sync`).
      const sync = rows.find((r) => r.batchId === null)!;
      expect(sync.priceMode).toBeNull();
      // record-route-legs: no chain walk produced a batch item, so none carries a route.
      for (const r of rows) expect(r).toHaveProperty('routeLegs', null);
      for (const r of rows) expect(r).toHaveProperty('thinkingTrace', null);
      // record-commit-time: nor a commit time — a batch item never streamed.
      for (const r of rows) expect(r).toHaveProperty('committedMs', null);
    });

    it('partitions the listing by mode and narrows it to one owned job', async () => {
      const batch = await q('&mode=batch');
      expect((batch.body.rows as unknown[]).length).toBe(3);
      const sync = await q('&mode=sync');
      expect(
        (sync.body.rows as { batchId: string | null }[]).every((r) => r.batchId === null),
      ).toBe(true);
      expect((sync.body.rows as unknown[]).length).toBe(1);
      const one = await q(`&batchId=${jobA}`);
      expect((one.body.rows as { batchId: string }[]).map((r) => r.batchId)).toEqual([jobA, jobA]);
      // An unknown or another tenant's job id simply matches nothing — the range
      // is owner-scoped, so there is no cross-tenant read to refuse.
      const foreign = await q(`&batchId=job-${randomUUID()}`);
      expect(foreign.body.rows).toEqual([]);
      const other = await request(server)
        .get(`/api/analytics/requests?from=${RANGE.from}&to=${RANGE.to}&batchId=${jobA}`)
        .set('x-test-user', B);
      expect(other.status).toBe(200);
      expect(other.body.rows).toEqual([]);
    });

    it('rejects an unknown mode rather than silently ignoring it', async () => {
      const res = await q('&mode=async');
      expect(res.status).toBe(400);
    });
  });
  // add-agent-request-attribution task 1.3-1.5. The listing's `agentId` filter is
  // an ADDITIONAL predicate inside the owner scope, matching the RECORDED
  // `agent_id` (denormalized, no FK) rather than a live agent.
  describe('agent filter on the request listing (add-agent-request-attribution)', () => {
    let ta: string;
    let tb: string;
    let foreignAgent: string; // owned by TB, denormalized onto two of TA's rows
    let ownAgent: string; // owned by TA
    let goneAgent: string; // owned by TA, then deleted

    beforeAll(async () => {
      ta = await mkUser();
      tb = await mkUser();
      foreignAgent = await mkAgent(tb, 'ForeignAgent');
      ownAgent = await mkAgent(ta, 'OwnAgent');

      // TA holds TWO of its OWN rows carrying TB's agent id. No foreign key
      // prevents this, and the recorder can produce it after an agent moves.
      await seedLog(ta, { agentId: foreignAgent, cost: 1, at: DAY1, layer: 'explicit' });
      await seedLog(ta, { agentId: foreignAgent, cost: 1, at: DAY1B, layer: 'explicit' });
      // TA's own agent: 3 rows, one of them an error (for the composition test).
      await seedLog(ta, { agentId: ownAgent, cost: 1, at: DAY2, layer: 'explicit' });
      await seedLog(ta, { agentId: ownAgent, cost: 1, at: DAY2, layer: 'explicit' });
      await seedLog(ta, {
        agentId: ownAgent,
        cost: 1,
        at: DAY2,
        layer: 'explicit',
        status: 'error',
      });
      // TB holds 40 rows for the SAME agent id TA's two rows carry.
      for (let i = 0; i < 40; i++) {
        await seedLog(tb, { agentId: foreignAgent, cost: 1, at: DAY1, layer: 'explicit' });
      }
      // A deleted agent of TA with 6 rows — its history must outlive it.
      goneAgent = await mkAgent(ta, 'GoneAgent');
      for (let i = 0; i < 6; i++) {
        await seedLog(ta, { agentId: goneAgent, cost: 1, at: DAY1, layer: 'explicit' });
      }
      await pool.query('DELETE FROM agent WHERE id = $1', [goneAgent]);
    }, 60_000);

    it("a denormalized foreign id returns only the caller's own rows, labelled null", async () => {
      const res = await q('requests', ta, { ...RANGE, agentId: foreignAgent });
      expect(res.status).toBe(200);
      expect(res.body.rows).toHaveLength(2);
      for (const row of res.body.rows) {
        expect(row.agentId).toBe(foreignAgent);
        // TB's agent NAME must never surface in TA's response.
        expect(row.agentLabel).toBeNull();
      }
      expect(JSON.stringify(res.body)).not.toContain('ForeignAgent');

      // The owner of that agent sees its own 40, with the real label, and none
      // of TA's two rows.
      const owned = await q('requests', tb, { ...RANGE, agentId: foreignAgent });
      expect(owned.status).toBe(200);
      expect(owned.body.rows).toHaveLength(40);
      expect(
        owned.body.rows.every((r: { agentLabel: string }) => r.agentLabel === 'ForeignAgent'),
      ).toBe(true);
    });

    it("returns a deleted agent's history with a null label; an unknown id is an empty page", async () => {
      const gone = await q('requests', ta, { ...RANGE, agentId: goneAgent });
      expect(gone.status).toBe(200);
      expect(gone.body.rows).toHaveLength(6);
      expect(gone.body.rows.every((r: { agentId: string }) => r.agentId === goneAgent)).toBe(true);
      expect(gone.body.rows.every((r: { agentLabel: null }) => r.agentLabel === null)).toBe(true);

      const unknown = await q('requests', ta, { ...RANGE, agentId: randomUUID() });
      expect(unknown.status).toBe(200);
      expect(unknown.body.rows).toHaveLength(0);
      expect(unknown.body.nextCursor).toBeNull();
    });

    it('rejects an empty agentId rather than ignoring the filter', async () => {
      const res = await request(server)
        .get(`/api/analytics/requests?from=${RANGE.from}&to=${RANGE.to}&agentId=`)
        .set('x-test-user', ta);
      expect(res.status).toBe(400);
    });

    it('composes with other filters and pages within the filtered sequence', async () => {
      // Conjunction: the agent's error row only.
      const errs = await q('requests', ta, { ...RANGE, agentId: ownAgent, status: 'error' });
      expect(errs.status).toBe(200);
      expect(errs.body.rows).toHaveLength(1);
      expect(errs.body.rows[0].status).toBe('error');

      // The cursor continues the FILTERED sequence: 3 rows at limit 2 is two
      // pages, and nothing from another agent leaks in.
      const seen = new Set<string>();
      let cursor: string | null = null;
      let pages = 0;
      for (;;) {
        const query: Record<string, string | number> = { ...RANGE, agentId: ownAgent, limit: 2 };
        if (cursor) query['cursor'] = cursor;
        const res = await q('requests', ta, query);
        expect(res.status).toBe(200);
        for (const row of res.body.rows) {
          expect(row.agentId).toBe(ownAgent);
          expect(seen.has(row.id)).toBe(false);
          seen.add(row.id);
        }
        cursor = res.body.nextCursor;
        if (++pages > 10) throw new Error('pagination did not terminate');
        if (!cursor) break;
      }
      expect(seen.size).toBe(3);
      expect(pages).toBe(2);
    });

    it("omitting the filter is unchanged: every agent's rows are listed", async () => {
      const res = await q('requests', ta, { ...RANGE, limit: 100 });
      expect(res.status).toBe(200);
      // 2 foreign-id + 3 own + 6 deleted-agent rows.
      expect(res.body.rows).toHaveLength(11);
    });
  });
  // add-agent-request-attribution task 2.1-2.2. Without a `requests` ranking a
  // request-volume view inherits the spend ranking and silently truncates its
  // highest-volume, lowest-cost rows.
  describe('breakdown ranked by request count (add-agent-request-attribution)', () => {
    let owner: string;
    let busyFree: string; // most requests, zero spend
    let costly: string; // fewest requests, most spend
    let middling: string;

    beforeAll(async () => {
      owner = await mkUser();
      busyFree = await mkAgent(owner, 'BusyFree');
      costly = await mkAgent(owner, 'Costly');
      middling = await mkAgent(owner, 'Middling');
      // 5 requests on a free/local route: highest volume, zero cash.
      for (let i = 0; i < 5; i++) {
        await seedLog(owner, {
          agentId: busyFree,
          cost: 0,
          at: DAY1,
          providerKind: 'api_key',
          layer: 'explicit',
        });
      }
      await seedLog(owner, {
        agentId: costly,
        cost: 9,
        at: DAY1,
        providerKind: 'api_key',
        layer: 'explicit',
      });
      await seedLog(owner, {
        agentId: middling,
        cost: 5,
        at: DAY1,
        providerKind: 'api_key',
        layer: 'explicit',
      });
      // Keyless traffic — no agent id at all.
      for (let i = 0; i < 3; i++) {
        await seedLog(owner, {
          cost: 1,
          at: DAY2,
          providerKind: 'api_key',
          layer: 'explicit',
        });
      }
    }, 60_000);

    it('ranks a zero-spend high-volume agent first, where spend truncates it out', async () => {
      // Spend ranking at limit 2 EXCLUDES the highest-volume agent entirely.
      const bySpend = await q('breakdown', owner, {
        ...RANGE,
        dimension: 'agent',
        metric: 'spend',
        limit: 2,
      });
      expect(bySpend.status).toBe(200);
      expect(bySpend.body.map((r: { key: string }) => r.key)).toEqual([costly, middling]);

      // Request ranking puts it first.
      const byRequests = await q('breakdown', owner, {
        ...RANGE,
        dimension: 'agent',
        metric: 'requests',
        limit: 2,
      });
      expect(byRequests.status).toBe(200);
      expect(byRequests.body[0].key).toBe(busyFree);
      expect(byRequests.body[0].requests).toBe(5);
      expect(byRequests.body[0].spend).toBe(0);
    });

    it('returns keyless traffic under every metric rather than omitting it', async () => {
      for (const metric of ['spend', 'tokens', 'requests']) {
        const res = await q('breakdown', owner, {
          ...RANGE,
          dimension: 'agent',
          metric,
          limit: 100,
        });
        expect(res.status).toBe(200);
        const keyless = res.body.find((r: { key: string }) => r.key === '');
        expect(keyless).toBeDefined();
        expect(keyless.requests).toBe(3);
      }
    });

    it('rejects an unknown metric rather than silently ranking by spend', async () => {
      const res = await q('breakdown', owner, {
        ...RANGE,
        dimension: 'agent',
        metric: 'latency',
      });
      expect(res.status).toBe(400);
    });
  });
  // add-per-agent-calibration-evidence tasks 1.3-1.6, 2.3-2.5. The block is
  // CALIBRATION-window scoped (14 days ending now), so every fixture here is
  // seeded relative to NOW — not to RANGE, which the rest of this file uses.
  describe('per-agent calibration evidence (add-per-agent-calibration-evidence)', () => {
    let owner: string;
    let foreign: string;
    let agentA: string;
    let agentB: string;
    let foreignAgent: string;
    const recent = (hoursAgo: number): string =>
      new Date(Date.now() - hoursAgo * 3_600_000).toISOString();

    // Instance geometry: high 0.60, low 0.25, EDGE_WIDTH 0.05.
    //   high zone [0.55, 0.60)   low zone (0.25, 0.30]   middle otherwise
    const amb = (
      agent: string | null,
      score: number,
      kind: 'pass' | 'gate' | 'cheap_error' | 'nullsrc' | 'cancelled' | 'declared',
      epoch: number | null = 0,
      hoursAgo = 24,
    ): Promise<string> =>
      seedLog(owner, {
        agentId: agent,
        cost: 0,
        at: recent(hoursAgo),
        layer: 'cascade',
        structuralBand: 'ambiguous',
        structuralScore: score,
        structuralBandSource: kind === 'declared' ? 'declared' : 'threshold',
        structuralEpoch: epoch,
        ...(kind === 'pass' || kind === 'declared'
          ? { status: 'success', escalated: false, qualitySignal: 0.9 }
          : kind === 'gate'
            ? { status: 'success', escalated: true, escalationSource: 'quality_gate' }
            : kind === 'cheap_error'
              ? { status: 'success', escalated: true, escalationSource: 'cheap_error' }
              : kind === 'nullsrc'
                ? { status: 'success', escalated: true, escalationSource: null }
                : { status: 'cancelled', escalated: false }),
      });

    beforeAll(async () => {
      owner = await mkUser();
      foreign = await mkUser();
      agentA = await mkAgent(owner, 'CalAgentA');
      agentB = await mkAgent(owner, 'CalAgentB');
      foreignAgent = await mkAgent(foreign, 'ForeignCalAgent');

      // Agent A — the spec's exact-placement fixture.
      for (let i = 0; i < 10; i++) await amb(agentA, 0.57, 'gate');
      for (let i = 0; i < 20; i++) await amb(agentA, 0.57, 'pass');
      for (let i = 0; i < 8; i++) await amb(agentA, 0.27, 'pass');
      for (let i = 0; i < 35; i++) await amb(agentA, 0.45, 'pass');
      // …and the rows that must count for NOTHING.
      for (let i = 0; i < 5; i++) await amb(agentA, 0.57, 'cheap_error');
      for (let i = 0; i < 3; i++) await amb(agentA, 0.57, 'nullsrc');
      for (let i = 0; i < 4; i++) await amb(agentA, 0.57, 'cancelled');
      for (let i = 0; i < 7; i++) await amb(agentA, 0.57, 'declared');

      // Agent B — the epoch split: 6 window rows, 2 of them current-epoch (0).
      for (let i = 0; i < 4; i++) await amb(agentB, 0.57, 'pass', 9);
      for (let i = 0; i < 2; i++) await amb(agentB, 0.57, 'pass', 0);

      // An OWNER row carrying the FOREIGN tenant's agent id (denormalized, no FK),
      // and real evidence owned by that other tenant.
      await amb(foreignAgent, 0.57, 'pass');
      await seedLog(foreign, {
        agentId: foreignAgent,
        cost: 0,
        at: recent(24),
        layer: 'cascade',
        structuralBand: 'ambiguous',
        structuralScore: 0.57,
        structuralBandSource: 'threshold',
        structuralEpoch: 0,
        status: 'success',
        escalated: false,
        qualitySignal: 0.9,
      });

      // Outside the 14-day calibration window — must be invisible.
      await amb(agentA, 0.57, 'pass', 0, 24 * 20);
    }, 120_000);

    const block = async (user = owner, range = RANGE): Promise<Record<string, never>> => {
      const res = await q('auto', user, range);
      expect(res.status).toBe(200);
      return res.body.calibrationEvidence;
    };
    const byAgent = (b: { agents: { agentId: string | null }[] }, id: string | null) =>
      b.agents.find((a) => a.agentId === id);

    it('places decided rows exactly, and counts the undecided ones nowhere', async () => {
      const b = (await block()) as never as {
        high: number;
        low: number;
        edgeWidth: number;
        agents: { agentId: string | null }[];
      };
      expect(b.high).toBe(0.6);
      expect(b.low).toBe(0.25);
      expect(b.edgeWidth).toBe(0.05);

      const a = byAgent(b as never, agentA) as never as {
        label: string;
        highEdge: { currentEpoch: { samples: number; failures: number } };
        lowEdge: { currentEpoch: { samples: number; failures: number } };
        middleRows: { currentEpoch: number; window: number };
      };
      expect(a.label).toBe('CalAgentA');
      // 10 gate failures + 20 passes at 0.57 = 30 decided high-edge samples.
      expect(a.highEdge.currentEpoch).toEqual({ samples: 30, failures: 10 });
      expect(a.lowEdge.currentEpoch).toEqual({ samples: 8, failures: 0 });
      // The dead middle — without this a 0/0 edge pair is uninterpretable.
      expect(a.middleRows.currentEpoch).toBe(35);
      // 5 cheap_error + 3 null-source + 4 cancelled + 7 declared appear nowhere.
    });

    it('reports both epoch views, so a bump reads as a reset and not an absence', async () => {
      const b = await block();
      const bAgent = byAgent(b as never, agentB) as never as {
        highEdge: { currentEpoch: { samples: number }; window: { samples: number } };
      };
      expect(bAgent.highEdge.window.samples).toBe(6);
      expect(bAgent.highEdge.currentEpoch.samples).toBe(2);
    });

    it('is calibration-window scoped: the caller range does not move it', async () => {
      const narrow = await block(owner, {
        from: new Date(Date.now() - 3_600_000).toISOString(),
        to: new Date().toISOString(),
      } as never);
      const wide = await block(owner, {
        from: new Date(Date.now() - 399 * 86_400_000).toISOString(),
        to: new Date().toISOString(),
      } as never);
      const strip = (x: never): unknown => {
        const c = JSON.parse(JSON.stringify(x)) as { window: { from: string; to: string } };
        return c;
      };
      // Identical counts AND identical bounds across a 1-hour and a 399-day range.
      expect(strip(narrow as never)).toEqual(strip(wide as never));
      const w = (narrow as never as { window: { days: number } }).window;
      expect(w.days).toBe(14);
    });

    it('never leaks another tenant, and rolls the total up from the parts', async () => {
      const b = (await block()) as never as {
        total: {
          highEdge: { currentEpoch: { samples: number; failures: number } };
          middleRows: { currentEpoch: number };
        };
        agents: { agentId: string | null; label: string | null }[];
      };
      // The owner's row carrying the FOREIGN agent id appears, labelled null —
      // the other tenant's agent NAME must never surface here.
      const f = byAgent(b as never, foreignAgent) as never as { label: string | null };
      expect(f).toBeDefined();
      expect(f.label).toBeNull();
      expect(JSON.stringify(b)).not.toContain('ForeignCalAgent');

      // Total = sum of the parts, by construction.
      const sum = (b.agents as never as { highEdge: { currentEpoch: { samples: number } } }[])
        .map((a) => a.highEdge.currentEpoch.samples)
        .reduce((x, y) => x + y, 0);
      expect(b.total.highEdge.currentEpoch.samples).toBe(sum);
      // A's 30 + B's 2 + the foreign-id row's 1 = 33 (the 20-day-old row is out).
      expect(b.total.highEdge.currentEpoch.samples).toBe(33);
    });

    it('carries the rails a reader needs, from config and never a literal', async () => {
      const b = (await block()) as never as {
        actingFloor: number;
        rateHigh: number;
        rateLow: number;
        calibrationEpoch: number;
        epochStartedAt: string | null;
        enabled: boolean;
      };
      expect(b.actingFloor).toBe(50);
      expect(b.rateHigh).toBe(0.65);
      expect(b.rateLow).toBe(0.15);
      expect(b.calibrationEpoch).toBe(0);
      // This tenant has never had a threshold event.
      expect(b.epochStartedAt).toBeNull();
      expect(b.enabled).toBe(false);
    });

    it('agrees EXACTLY with what the calibrator counts', async () => {
      // The load-bearing test: the instrument and the calibrator must see the
      // same rows. Compared against the port the sweep itself calls.
      const port = app.get<PersistencePort>(PERSISTENCE_PORT);
      const now = Date.now();
      const stats = await port.analytics.calibrationStats(
        userPrincipal(owner),
        { from: new Date(now - 14 * 86_400_000), to: new Date(now) },
        { high: 0.6, low: 0.25, edgeWidth: 0.05, epoch: 0 },
      );
      const b = (await block()) as never as {
        total: {
          highEdge: { currentEpoch: { samples: number; failures: number } };
          lowEdge: { currentEpoch: { samples: number; failures: number } };
        };
      };
      expect(b.total.highEdge.currentEpoch).toEqual(stats.highEdge);
      expect(b.total.lowEdge.currentEpoch).toEqual(stats.lowEdge);
    });

    it('an UNINITIALIZED tenant reads as epoch 0 with defined zero shapes', async () => {
      const fresh = await mkUser();
      const b = (await block(fresh)) as never as {
        calibrationEpoch: number;
        epochStartedAt: string | null;
        total: { highEdge: { window: { samples: number } }; middleRows: { window: number } };
        agents: unknown[];
      };
      // No settings row at all — epoch defaults to 0, nothing is NaN or missing.
      expect(b.calibrationEpoch).toBe(0);
      expect(b.epochStartedAt).toBeNull();
      expect(b.total.highEdge.window.samples).toBe(0);
      expect(b.total.middleRows.window).toBe(0);
      expect(b.agents).toEqual([]);
    });
  });
  // fix-calibration-evidence-honesty. Each of these would have caught a defect
  // the original change shipped; 1.5(d) is the case its own task list required
  // and did not deliver.
  describe('calibration evidence honesty (fix-calibration-evidence-honesty)', () => {
    let owner: string;
    let nullScoreAgent: string;
    const recent = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();

    beforeAll(async () => {
      owner = await mkUser();
      nullScoreAgent = await mkAgent(owner, 'NullScoreAgent');
      // A decided ambiguous cascade row with NO structural_score. No CHECK makes
      // the structural triple travel together, so this is schema-legal — and an
      // unguarded complement drops it from high, low AND middle.
      for (let i = 0; i < 4; i++) {
        await seedLog(owner, {
          agentId: nullScoreAgent,
          cost: 0,
          at: recent(12),
          layer: 'cascade',
          structuralBand: 'ambiguous',
          structuralBandSource: 'threshold',
          structuralEpoch: 0,
          status: 'success',
          escalated: false,
          qualitySignal: 0.9,
        });
      }
    }, 60_000);

    it('counts a NULL-score decided row instead of dropping it from every bucket', async () => {
      const res = await q('auto', owner, RANGE);
      expect(res.status).toBe(200);
      const b = res.body.calibrationEvidence as {
        total: { middleRows: { window: number }; highEdge: { window: { samples: number } } };
        agents: { agentId: string | null; middleRows: { window: number } }[];
      };
      const a = b.agents.find((x) => x.agentId === nullScoreAgent);
      expect(a).toBeDefined(); // the NULL-score agent must not vanish entirely
      // Counted once, in `middle` — decided, and in neither edge zone.
      expect(a!.middleRows.window).toBe(4);
      expect(b.total.middleRows.window).toBe(4);
      expect(b.total.highEdge.window.samples).toBe(0);
    });

    it('a rail-violating contracted pair goes inert, so no halt is reported', async () => {
      // Task 1.5(d)'s case, and what it actually reveals: from instance defaults
      // 0.6/0.25 with maxDrift 0.1 a side, the TIGHTEST reachable gap is 0.15,
      // while the zones only touch at a gap of 0.10 or less. So contracted
      // geometry is UNREACHABLE by calibration drift — a pair narrow enough to
      // touch necessarily breaches the drift rail and is inert, leaving the
      // instance defaults in force. The unit test beside `calibrationHalted`
      // covers the predicate itself; this pins the reachability.
      await pool.query(
        `INSERT INTO routing_settings
           (id, owner_user_id, structural_enabled, cascade_enabled, semantic_enabled,
            calibration_enabled, calibrated_high, calibrated_low,
            calibrated_anchor_high, calibrated_anchor_low, calibration_epoch)
         VALUES (gen_random_uuid(), $1, true, true, false, true, 0.55, 0.45, 0.6, 0.25, 0)`,
        [owner],
      );
      try {
        const res = await q('auto', owner, RANGE);
        expect(res.status).toBe(200);
        const b = res.body.calibrationEvidence as {
          contracted: boolean;
          high: number;
          low: number;
          enabled: boolean;
        };
        // The pair breaches maxDrift, so it is inert and the INSTANCE defaults
        // are what the block reports — and what the calibrator would use.
        expect(b.high).toBe(0.6);
        expect(b.low).toBe(0.25);
        expect(b.contracted).toBe(false);
        expect(b.enabled).toBe(true);
      } finally {
        await pool.query('DELETE FROM routing_settings WHERE owner_user_id = $1', [owner]);
      }
    });

    it('reports no halt for an ordinary tenant', async () => {
      const res = await q('auto', owner, RANGE);
      const b = res.body.calibrationEvidence as { contracted: boolean; truncated: boolean };
      expect(b.contracted).toBe(false);
      expect(b.truncated).toBe(false);
    });
  });

  // ── zero-cost-unbilled-errors: a request no provider ran is not "free" ─────────
  describe('not-billed requests (zero-cost-unbilled-errors)', () => {
    let N: string;
    let M: string;
    /** Seeded ids by role, so an assertion names the row it is about. */
    const id: Record<string, string> = {};
    // Every token figure below is distinct so a mis-attributed row cannot cancel out.
    const FIELD_REPORT_TOKENS = 54_040;

    beforeAll(async () => {
      N = await mkUser();
      M = await mkUser();
      // Interleaved on purpose: the not-billed rows sit between billed, legacy and
      // unpriced ones, never alone at the start or the end of the seed order.
      id['freeSuccess'] = await seedLog(N, {
        cost: 0,
        tin: 10,
        tout: 5,
        at: DAY1,
        providerKind: 'api_key',
        priceSource: 'bundled',
        billed: true,
      });
      id['notBilledError'] = await seedLog(N, {
        cost: 0,
        tin: FIELD_REPORT_TOKENS,
        tout: 0,
        status: 'error',
        estimated: true,
        at: DAY1,
        providerKind: 'api_key',
        priceSource: 'native_family',
        errorKind: 'unavailable',
        billed: false,
      });
      id['legacyFree'] = await seedLog(N, { cost: 0, tin: 7, tout: 3, at: DAY1B, billed: null });
      id['paid'] = await seedLog(N, {
        cost: 1.5,
        tin: 100,
        tout: 50,
        at: DAY1B,
        providerKind: 'api_key',
        priceSource: 'bundled',
        billed: true,
      });
      id['notBilledCancelled'] = await seedLog(N, {
        cost: 0,
        tin: 1000,
        tout: 0,
        status: 'cancelled',
        estimated: true,
        at: DAY2,
        providerKind: 'subscription',
        priceSource: 'native_family',
        billed: false,
      });
      id['subscriptionPaid'] = await seedLog(N, {
        cost: 3,
        tin: 200,
        tout: 80,
        at: DAY2,
        providerKind: 'subscription',
        priceSource: 'bundled',
        billed: true,
      });
      // A cascade whose cheap call served and was superseded, then every escalation
      // member was rejected: a not-billed parent that still has real attempt cost.
      id['notBilledCascade'] = await seedLog(N, {
        cost: 0,
        tin: 500,
        tout: 0,
        status: 'error',
        estimated: true,
        at: DAY2,
        providerKind: 'api_key',
        priceSource: 'bundled',
        billed: false,
      });
      await seedAttempt(id['notBilledCascade']!, N, { cost: 0.4, at: DAY2 });
      // A billed estimated error row (a first-event timeout) and a legacy one: both
      // keep their recorded estimated cost and stay priced requests.
      id['billedError'] = await seedLog(N, {
        cost: 0.25,
        tin: 300,
        tout: 0,
        status: 'error',
        estimated: true,
        at: DAY2,
        providerKind: 'api_key',
        priceSource: 'native_family',
        billed: true,
      });
      id['legacyError'] = await seedLog(N, {
        cost: 0.1,
        tin: 400,
        tout: 0,
        status: 'error',
        estimated: true,
        at: DAY1B,
        priceSource: 'native_family',
        billed: null,
      });
      id['unpriced'] = await seedLog(N, {
        cost: null,
        tin: 20,
        tout: 0,
        status: 'error',
        estimated: true,
        at: DAY1B,
        billed: true,
      });
      // Another tenant's not-billed rows must never move N's counters.
      await seedLog(M, { cost: 0, status: 'error', at: DAY1, billed: false });
      await seedLog(M, { cost: 0, status: 'cancelled', at: DAY2, billed: false });
    }, 30_000);

    afterAll(async () => {
      await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[N, M]]);
    });

    const rowsById = async (user: string): Promise<Map<string, Record<string, unknown>>> => {
      const res = await q('requests', user, { ...RANGE, limit: 50 }).expect(200);
      return new Map(
        (res.body.rows as Record<string, unknown>[]).map((r) => [r['id'] as string, r]),
      );
    };

    it('the listing carries billed verbatim: a not-billed row and a free row both cost 0', async () => {
      const rows = await rowsById(N);
      expect(rows.size).toBe(10);
      const notBilled = rows.get(id['notBilledError']!)!;
      const free = rows.get(id['freeSuccess']!)!;
      // Same recorded cost; only the marker tells them apart.
      expect(notBilled['cost']).toBe(0);
      expect(free['cost']).toBe(0);
      expect(notBilled['billed']).toBe(false);
      expect(free['billed']).toBe(true);
      // The marker does not change what the other fields already mean: the estimate
      // flag, the snapshot source, the rolled-up price-estimated flag and the tokens.
      expect(notBilled).toMatchObject({
        status: 'error',
        usageEstimated: true,
        priceSource: 'native_family',
        priceEstimated: true,
        inputTokens: FIELD_REPORT_TOKENS,
        attemptCostMicros: 0,
      });
      expect(free).toMatchObject({ priceEstimated: false, attemptCostMicros: 0 });
      expect(notBilled).not.toHaveProperty('ownerUserId');
    });

    it('the listing reads a legacy row as null and derives nothing', async () => {
      const rows = await rowsById(N);
      const legacyFree = rows.get(id['legacyFree']!)!;
      expect(legacyFree).toHaveProperty('billed');
      expect(legacyFree['billed']).toBeNull();
      expect(legacyFree).toMatchObject({ cost: 0, status: 'success', inputTokens: 7 });
      const legacyError = rows.get(id['legacyError']!)!;
      expect(legacyError['billed']).toBeNull();
      expect(legacyError).toMatchObject({ cost: 0.1, status: 'error', priceEstimated: true });
      // Every row carries the key with exactly the seeded value: true, false or null.
      expect(Object.fromEntries([...rows].map(([rowId, r]) => [rowId, r['billed']]))).toEqual({
        [id['freeSuccess']!]: true,
        [id['notBilledError']!]: false,
        [id['legacyFree']!]: null,
        [id['paid']!]: true,
        [id['notBilledCancelled']!]: false,
        [id['subscriptionPaid']!]: true,
        [id['notBilledCascade']!]: false,
        [id['billedError']!]: true,
        [id['legacyError']!]: null,
        [id['unpriced']!]: true,
      });
    });

    it('a not-billed parent keeps its superseded attempt cost in the listing', async () => {
      const row = (await rowsById(N)).get(id['notBilledCascade']!)!;
      expect(row['billed']).toBe(false);
      expect(row['cost']).toBe(0);
      // The cheap call really ran and is billed in the attempt ledger.
      expect(row['attemptCostMicros']).toBe(400_000);
    });

    it('the summary separates not-billed requests from free ones', async () => {
      const res = await q('summary', N, RANGE).expect(200);
      // free: the free-model success + the legacy zero-cost row (billed NULL). The
      // not-billed error, cancelled and cascade rows are cost 0 too but are NOT free.
      expect(res.body.freeRequests).toBe(2);
      expect(res.body.notBilledRequests).toBe(3);
      // The other classifiers are unchanged: priced = the paid row, the subscription
      // row, the billed estimated error and the legacy estimated error; unpriced = the
      // one null-cost row; the subscription/cash split follows the provider kind.
      expect(res.body.paidRequests).toBe(4);
      expect(res.body.unpricedRequests).toBe(1);
      expect(res.body.subscriptionPricedRequests).toBe(1);
      expect(res.body.cashPricedRequests).toBe(3);
      // The five categories plus not-billed partition every request exactly once (this
      // fixture holds no zero-cost plan row that ran, so included is 0 here; the included
      // describe below asserts the partition with every kind of plan row).
      expect(res.body.includedRequests).toBe(0);
      expect(
        res.body.freeRequests +
          res.body.includedRequests +
          res.body.notBilledRequests +
          res.body.paidRequests +
          res.body.unpricedRequests,
      ).toBe(res.body.requests);
    });

    it('the summary keeps counts, tokens and spend as recorded', async () => {
      const res = await q('summary', N, RANGE).expect(200);
      // Not-billed rows stay inside requests / errorCount / tokens / estimatedCount.
      expect(res.body.requests).toBe(10);
      expect(res.body.successCount).toBe(4);
      expect(res.body.fallbackCount).toBe(0);
      // error rows: not-billed error + not-billed cascade + billed + legacy + unpriced
      // (the not-billed cancelled row is not an `error`).
      expect(res.body.errorCount).toBe(5);
      expect(res.body.estimatedCount).toBe(6);
      // Estimated tokens are still counted, across both ledgers: the field-report row's
      // 54,040 + every other row + the superseded cheap call's 20/5.
      expect(res.body.inputTokens).toBe(56_597);
      expect(res.body.outputTokens).toBe(143);
      // Spend: 1.5 + 0.25 + 0.1 + the 0.4 cheap attempt. The subscription row is the
      // flat-rate component and the not-billed rows add exactly nothing.
      expect(res.body.spend).toBeCloseTo(2.25, 9);
      expect(res.body.cashSpend).toBeCloseTo(1.75, 9);
      expect(res.body.unknownSpend).toBeCloseTo(0.5, 9);
      expect(res.body.subscriptionSpend).toBeCloseTo(3, 9);
      expect(res.body.nativeFamilySpend).toBeCloseTo(0.35, 9);
    });

    it('a time series counts not-billed requests but adds no spend for them', async () => {
      const res = await q('timeseries', N, { ...RANGE, bucket: 'day' }).expect(200);
      const byDay = new Map(
        (res.body as { bucket: string; requests: number; spend: number }[]).map((p) => [
          p.bucket.slice(0, 10),
          p,
        ]),
      );
      // 03-10: free, not-billed error, legacy free, paid, legacy error, unpriced.
      expect(byDay.get('2025-03-10')!.requests).toBe(6);
      expect(byDay.get('2025-03-10')!.spend).toBeCloseTo(1.6, 9); // 1.5 + 0.1
      // 03-11: not-billed cancelled, subscription, not-billed cascade, billed error.
      expect(byDay.get('2025-03-11')!.requests).toBe(4);
      expect(byDay.get('2025-03-11')!.spend).toBeCloseTo(0.65, 9); // 0.25 + 0.4 attempt
    });

    it("is tenant-isolated: another owner's not-billed rows never count here", async () => {
      const mine = await q('summary', N, RANGE).expect(200);
      const theirs = await q('summary', M, RANGE).expect(200);
      expect(mine.body.notBilledRequests).toBe(3);
      expect(theirs.body).toMatchObject({
        requests: 2,
        freeRequests: 0,
        notBilledRequests: 2,
        errorCount: 1,
      });
      expect(theirs.body.spend).toBeCloseTo(0, 9);
    });
  });

  describe('route-trace fields on the listing (add-route-trace-inspector)', () => {
    /** The ten fields the listing is contracted to expose (analytics-api "The request
     * listing exposes the route-trace fields"; `routeLegs` added by record-route-legs,
     * `committedMs` by record-commit-time).
     * Each is already spread from the row; these cases pin them so a projection that
     * narrows the safe view fails here. */
    const ROUTE_TRACE_FIELDS = [
      'tierAssigned',
      'usageEstimated',
      'qualitySignal',
      'escalationSource',
      'providerKind',
      'priceVersionId',
      'structuralScope',
      'structuralEpoch',
      'routeLegs',
      'committedMs',
    ] as const;
    /** The escalated row's route record: the cheap answer judged bad, then served. */
    const ESCALATED_LEGS = [
      { leg: 'cheap', end: 'gate_failed', servedIndex: 0, endedMs: 812 },
      {
        leg: 'escalation',
        end: 'served',
        servedIndex: 0,
        endedMs: 2_430,
        ask: 4_096,
        clamps: [{ index: 0, model: 'rt-strong', to: 2_048 }],
      },
    ];
    const THINKING_TRACE = {
      requested: { effort: 'high' },
      attempts: [
        { leg: 'cheap', index: 0, sent: {} },
        { leg: 'escalation', index: 0, sent: { effort: 'medium' }, mapping: 'clamped' },
      ],
    };
    const NULLABLE_FIELDS = ROUTE_TRACE_FIELDS.filter((f) => f !== 'usageEstimated');
    const traceFields = (r: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(ROUTE_TRACE_FIELDS.map((f) => [f, r[f]]));

    // The served model's catalog key, as the recorder resolves it: a known-family host
    // (`api.openai.com` → `openai`) plus the model's external id (`deriveModelKey`). The
    // catalog is GLOBAL (not owner-scoped): the id is unique to this run, and the key's rows
    // are deleted afterwards so a rerun never resolves against them.
    const SERVED_BASE_URL = 'https://api.openai.com/v1';
    const SERVED_MODEL = `rt-e2e-${randomUUID()}`;
    const PRICE_KEY = canonicalModelKey('openai', SERVED_MODEL);
    let T: string;
    let keptProvider: string;
    let deletedProvider: string;
    /** The kept provider's model, whose catalog key is PRICE_KEY: every row that provider
     * served names it, so a newer catalog price for PRICE_KEY is a newer price for the
     * request's own model ("its model's catalog price has since changed"). */
    let servedModel: string;
    /** The `model_price.id` the seeded rows record, as the recorder writes it. */
    let recordedVersion: string;
    /** Seeded ids by role, so an assertion names the row it is about. */
    const id: Record<string, string> = {};

    const mkProvider = async (
      owner: string,
      name: string,
      baseUrl: string | null = null,
    ): Promise<string> => {
      const providerId = randomUUID();
      await pool.query(
        `INSERT INTO provider (id, owner_user_id, name, kind, protocol, base_url)
         VALUES ($1, $2, $3, 'api_key', 'openai_compatible', $4)`,
        [providerId, owner, name, baseUrl],
      );
      return providerId;
    };
    const mkModel = async (providerId: string, externalModelId: string): Promise<string> =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO model (id, provider_id, external_model_id)
           VALUES (gen_random_uuid(), $1, $2) RETURNING id`,
          [providerId, externalModelId],
        )
      ).rows[0]!.id;
    const mkPrice = async (inputPer1m: number, validFrom: string): Promise<string> =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO model_price (id, model_key, input_price_per_1m, output_price_per_1m, source, valid_from)
           VALUES (gen_random_uuid(), $1, $2, $3, 'bundled', $4) RETURNING id`,
          [PRICE_KEY, inputPer1m, inputPer1m * 4, validFrom],
        )
      ).rows[0]!.id;

    beforeAll(async () => {
      T = await mkUser();
      keptProvider = await mkProvider(T, 'RT kept', SERVED_BASE_URL);
      deletedProvider = await mkProvider(T, 'RT deleted');
      servedModel = await mkModel(keptProvider, SERVED_MODEL);
      recordedVersion = await mkPrice(3, '2025-01-01T00:00:00.000Z');
      // An escalated cascade row with every route-trace field recorded. Its usage was
      // estimated, so `usageEstimated: true` can only come from the row itself.
      id['escalated'] = await seedLog(T, {
        providerId: keptProvider,
        modelId: servedModel,
        tier: 'heavy',
        layer: 'cascade',
        cost: 0.012346,
        tin: 1200,
        tout: 300,
        escalated: true,
        estimated: true,
        qualitySignal: 0.42,
        escalationSource: 'quality_gate',
        providerKind: 'api_key',
        priceSource: 'bundled',
        priceVersionId: recordedVersion,
        structuralScope: 'tenant',
        structuralEpoch: 3,
        structuralBand: 'ambiguous',
        structuralScore: 0.4,
        structuralBandSource: 'threshold',
        routeLegs: ESCALATED_LEGS,
        // record-commit-time: its escalation streamed and committed just before the
        // leg's recorded end.
        committedMs: 2_428,
        at: DAY1,
      });
      await pool.query(
        'UPDATE request_log SET thinking_trace = $1, finish_reason = $2 WHERE id = $3',
        [JSON.stringify(THINKING_TRACE), 'length', id['escalated']],
      );
      // A legacy, explicitly routed, unpriced row: every nullable route-trace column is
      // null. It names the kept provider (kind `api_key`) and the served model (whose key
      // has a catalog price), so a null kind and a null version here prove the listing
      // backfills neither from the providers table or the current catalog.
      id['legacy'] = await seedLog(T, {
        providerId: keptProvider,
        modelId: servedModel,
        layer: 'explicit',
        cost: null,
        tin: 40,
        tout: 0,
        at: DAY1B,
      });
      // A row served by a provider that is deleted later (task 2.2).
      id['deletedProvider'] = await seedLog(T, {
        providerId: deletedProvider,
        tier: 'default',
        layer: 'default',
        cost: 0.0031,
        tin: 100,
        tout: 20,
        providerKind: 'api_key',
        priceSource: 'bundled',
        priceVersionId: recordedVersion,
        at: DAY2,
      });
      // A cascade whose cheap answer passed the gate, and a non-cascade row (task 2.3).
      id['passingCascade'] = await seedLog(T, {
        providerId: keptProvider,
        modelId: servedModel,
        tier: 'light',
        layer: 'cascade',
        cost: 0.0004,
        tin: 80,
        tout: 20,
        escalated: false,
        qualitySignal: 0.81,
        providerKind: 'api_key',
        priceSource: 'bundled',
        priceVersionId: recordedVersion,
        structuralScope: 'agent',
        structuralEpoch: 1,
        structuralBand: 'ambiguous',
        structuralScore: 0.4,
        structuralBandSource: 'threshold',
        at: DAY2,
      });
      id['nonCascade'] = await seedLog(T, {
        providerId: keptProvider,
        modelId: servedModel,
        tier: 'default',
        layer: 'default',
        cost: 0.0002,
        tin: 50,
        tout: 10,
        providerKind: 'api_key',
        priceSource: 'bundled',
        priceVersionId: recordedVersion,
        at: DAY2,
      });
    }, 30_000);

    afterAll(async () => {
      await pool.query('DELETE FROM "user" WHERE id = $1', [T]);
      await pool.query('DELETE FROM model_price WHERE model_key = $1', [PRICE_KEY]);
    });

    const rowsById = async (user: string): Promise<Map<string, Record<string, unknown>>> => {
      const res = await q('requests', user, { ...RANGE, limit: 50 }).expect(200);
      return new Map(
        (res.body.rows as Record<string, unknown>[]).map((r) => [r['id'] as string, r]),
      );
    };

    it('the listing carries the ten route-trace fields verbatim, nulls included, and no ownership columns', async () => {
      const rows = await rowsById(T);
      expect(rows.size).toBe(5);
      const escalated = rows.get(id['escalated']!)!;
      for (const f of ROUTE_TRACE_FIELDS) expect(escalated).toHaveProperty(f);
      expect(traceFields(escalated)).toEqual({
        tierAssigned: 'heavy',
        usageEstimated: true,
        qualitySignal: 0.42,
        escalationSource: 'quality_gate',
        providerKind: 'api_key',
        priceVersionId: recordedVersion,
        structuralScope: 'tenant',
        structuralEpoch: 3,
        routeLegs: ESCALATED_LEGS, // verbatim, in execution order (record-route-legs)
        committedMs: 2_428, // verbatim (record-commit-time)
      });
      // The null-column row: every nullable field is present AND null, never omitted —
      // `routeLegs` and `committedMs` included: a row predating a column is never backfilled.
      const legacy = rows.get(id['legacy']!)!;
      expect(legacy).toMatchObject({ decisionLayer: 'explicit', cost: null, escalated: false });
      for (const f of NULLABLE_FIELDS) expect(legacy).toHaveProperty(f, null);
      expect(legacy).toHaveProperty('usageEstimated', false);
      for (const r of [escalated, legacy]) {
        expect(r).not.toHaveProperty('ownerUserId');
        expect(r).not.toHaveProperty('orgId');
      }
    });

    it('a non-escalated row carries no escalation source, and only the cascade row a quality signal', async () => {
      const rows = await rowsById(T);
      const passing = rows.get(id['passingCascade']!)!;
      const plain = rows.get(id['nonCascade']!)!;
      expect(passing).toMatchObject({ decisionLayer: 'cascade', escalated: false });
      expect(plain).toMatchObject({ decisionLayer: 'default', escalated: false });
      expect(passing).toHaveProperty('escalationSource', null);
      expect(plain).toHaveProperty('escalationSource', null);
      expect(passing).toHaveProperty('qualitySignal', 0.81);
      expect(plain).toHaveProperty('qualitySignal', null);
    });

    it('exposes the thinking snapshot only to the owner and preserves null for legacy rows', async () => {
      const owned = await rowsById(T);
      expect(owned.get(id['escalated']!)).toHaveProperty('thinkingTrace', THINKING_TRACE);
      expect(owned.get(id['legacy']!)).toHaveProperty('thinkingTrace', null);
      const foreign = await q('requests', A, { ...RANGE, requestId: id['escalated']! }).expect(200);
      expect(foreign.body.rows).toEqual([]);
    });

    // Last in this block: it changes the configuration the other cases were seeded under.
    it('recorded snapshots are never re-derived from current configuration', async () => {
      const before = await rowsById(T);
      // The precondition is real: every row the kept provider served names the served
      // model, and that model's catalog key, resolved as the recorder resolves it, is the
      // key whose price is about to change.
      const servedRoles = ['escalated', 'legacy', 'passingCascade', 'nonCascade'];
      for (const role of servedRoles) {
        expect(before.get(id[role]!)).toMatchObject({
          providerId: keptProvider,
          modelId: servedModel,
          modelLabel: SERVED_MODEL,
        });
      }
      expect(deriveModelKey(SERVED_BASE_URL, SERVED_MODEL)).toBe(PRICE_KEY);
      // Today's configuration moves on: the kept provider changes kind, the other is
      // deleted, and the served model's catalog price is superseded by a newer version.
      await pool.query("UPDATE provider SET kind = 'subscription' WHERE id = $1", [keptProvider]);
      await pool.query('DELETE FROM provider WHERE id = $1', [deletedProvider]);
      const newerVersion = await mkPrice(9, '2025-06-01T00:00:00.000Z');
      expect(newerVersion).not.toBe(recordedVersion);

      const after = await rowsById(T);
      expect(after.size).toBe(before.size);
      for (const role of ['escalated', 'deletedProvider', 'passingCascade', 'nonCascade']) {
        expect(after.get(id[role]!)).toMatchObject({
          providerKind: 'api_key',
          priceVersionId: recordedVersion,
        });
      }
      // The legacy row's nulls stay null: nothing is backfilled from the provider it
      // names or from its model's current catalog price.
      expect(after.get(id['legacy']!)).toMatchObject({
        modelId: servedModel,
        providerKind: null,
        priceVersionId: null,
      });
      // Every route-trace field on every row reads exactly as it did before the change.
      for (const [rowId, r] of before) {
        expect(traceFields(after.get(rowId)!)).toEqual(traceFields(r));
        expect(after.get(rowId)!.thinkingTrace).toEqual(r.thinkingTrace);
      }
    });
  });
  // ── add-model-stack-chart (tasks 1.7 to 1.9) ───────────────────────────────────────────────
  // `GET /timeseries/by-model`: the top models by spend or tokens, per bucket, with the rest
  // folded into one series. One owner per test, so no fixture disturbs another.
  describe('model stack (add-model-stack-chart)', () => {
    const owners: string[] = [];
    const micros = (n: number): number => Math.round(n * 1_000_000);

    interface Series {
      key: string;
      label: string | null;
      total: number;
      points: { bucket: string; value: number }[];
    }
    interface Other {
      total: number;
      models: number;
      points: { bucket: string; value: number }[];
    }
    interface Stack {
      metric: string;
      bucket: string;
      series: Series[];
      other: Other | null;
    }
    interface BreakdownRow {
      key: string;
      label: string | null;
      spend: number;
      requests: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
    }

    /** A new owner with one custom provider and the named models. */
    async function world(names: string[]) {
      const owner = await mkUser();
      owners.push(owner);
      const p = userPrincipal(owner);
      const prov = (
        await port.providers.insert(p, {
          name: 'StackProv',
          kind: 'custom',
          protocol: 'openai_compatible',
          baseUrl: 'https://1.1.1.9/v1',
        })
      ).id;
      const ids: Record<string, string> = {};
      for (const n of names) {
        ids[n] = (await port.models.createForProvider(p, prov, { externalModelId: n }))!.id;
      }
      return { owner, p, prov, ids };
    }
    type World = Awaited<ReturnType<typeof world>>;

    /** A served row for a named model (`null` = a row carrying no model). Billed at the cash
     * kind unless a test says otherwise. */
    const log = (
      w: World,
      model: string | null,
      s: {
        cost: number | null;
        at: string;
        tin?: number;
        tout?: number;
        providerKind?: string | null;
      },
    ): Promise<string> =>
      seedLog(w.owner, {
        providerId: w.prov,
        modelId: model === null ? null : w.ids[model]!,
        providerKind: 'api_key',
        tin: 0,
        tout: 0,
        ...s,
      });
    /** An attempt-ledger row for a named model, under a parent log. */
    const attempt = (
      w: World,
      parent: string,
      model: string | null,
      s: { cost: number; at: string; tin?: number; tout?: number; providerKind?: string },
    ): Promise<void> =>
      seedAttempt(parent, w.owner, {
        providerId: w.prov,
        ...(model === null ? {} : { modelId: w.ids[model]! }),
        providerKind: 'api_key',
        tin: 0,
        tout: 0,
        ...s,
      });

    const day = (d: number, hh = 10): string =>
      `2025-03-${String(d).padStart(2, '0')}T${String(hh).padStart(2, '0')}:00:00.000Z`;

    const stackRes = (user: string, query: Record<string, string | number> = {}) =>
      q('timeseries/by-model', user, { ...RANGE, ...query });
    const stack = async (user: string, query: Record<string, string | number> = {}) => {
      const res = await stackRes(user, query);
      expect(res.status).toBe(200);
      return res.body as Stack;
    };
    const modelRows = async (user: string, metric: 'spend' | 'tokens'): Promise<BreakdownRow[]> =>
      (await q('breakdown', user, { ...RANGE, dimension: 'model', limit: 100, metric })).body;
    const tokensOf = (r: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
    }): number => r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
    /** The figure a breakdown row reports for a metric, in integer units. */
    const figure = (r: BreakdownRow, metric: 'spend' | 'tokens'): number =>
      metric === 'spend' ? micros(r.spend) : tokensOf(r);
    /** A series total in the same integer units. */
    const unitsOf = (total: number, metric: 'spend' | 'tokens'): number =>
      metric === 'spend' ? micros(total) : total;
    const pointsSum = (points: { value: number }[], metric: 'spend' | 'tokens'): number =>
      points.reduce((a, p) => a + unitsOf(p.value, metric), 0);

    afterAll(async () => {
      await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [owners]);
    });

    // ── 1.7 reconciliation ─────────────────────────────────────────────────────────────────
    describe('reconciliation with the breakdown and the summary', () => {
      it.each(['spend', 'tokens'] as const)(
        'over fourteen models, series totals equal the model breakdown rows, and with Other the summary (%s)',
        async (metric) => {
          // Spend rises with i while tokens fall with it, so the two metrics rank the same
          // fourteen models in opposite orders. Half also carry a cascade attempt on another
          // model, so both ledgers feed every figure.
          const names = Array.from({ length: 14 }, (_, k) => `m${String(k + 1).padStart(2, '0')}`);
          const w = await world(names);
          for (let i = 1; i <= 14; i++) {
            const parent = await log(w, names[i - 1]!, {
              cost: i * 1.25,
              tin: (15 - i) * 1000,
              tout: (15 - i) * 10,
              at: day(10 + (i % 6)),
            });
            if (i % 2 === 0) {
              await attempt(w, parent, names[14 - i]!, {
                cost: i * 0.3,
                tin: i * 7,
                tout: i * 3,
                at: day(11 + (i % 6)),
              });
            }
          }

          const breakdown = await modelRows(w.owner, metric);
          const summary = (await q('summary', w.owner, RANGE)).body;
          const res = await stack(w.owner, { metric, limit: 3 });

          expect(res.metric).toBe(metric);
          expect(breakdown).toHaveLength(14);
          // Ranked and cut exactly as the breakdown ranks them: same models, same order.
          expect(res.series.map((s) => s.key)).toEqual(breakdown.slice(0, 3).map((r) => r.key));
          const units = res.series.map((s) => unitsOf(s.total, metric));
          expect(units).toEqual([...units].sort((a, b) => b - a));
          for (const [i, s] of res.series.entries()) {
            expect(units[i]).toBe(figure(breakdown[i]!, metric));
            // Per-bucket values, summed again: they add up to the series' own total.
            expect(pointsSum(s.points, metric)).toBe(units[i]);
          }

          // Other is every remaining model, and is the range total less the drawn models.
          const rangeTotal = metric === 'spend' ? micros(summary.spend) : tokensOf(summary);
          const drawn = units.reduce((a, b) => a + b, 0);
          expect(res.other).not.toBeNull();
          expect(res.other!.models).toBe(11);
          expect(unitsOf(res.other!.total, metric)).toBe(
            breakdown.slice(3).reduce((a, r) => a + figure(r, metric), 0),
          );
          expect(unitsOf(res.other!.total, metric)).toBe(rangeTotal - drawn);
          expect(pointsSum(res.other!.points, metric)).toBe(unitsOf(res.other!.total, metric));
          // The drawn series plus Other are the summary.
          expect(drawn + unitsOf(res.other!.total, metric)).toBe(rangeTotal);
        },
      );

      it('draws a model recorded only on the attempt ledger, ranked where its breakdown row ranks', async () => {
        const w = await world(['served', 'onlyAttempt']);
        const parent = await log(w, 'served', { cost: 2, tin: 10, tout: 5, at: day(10) });
        await attempt(w, parent, 'onlyAttempt', { cost: 5, tin: 300, tout: 40, at: day(10) });
        await attempt(w, parent, 'onlyAttempt', { cost: 1, tin: 1, tout: 1, at: day(12) });

        for (const metric of ['spend', 'tokens'] as const) {
          const breakdown = await modelRows(w.owner, metric);
          const res = await stack(w.owner, { metric });
          expect(res.series.map((s) => s.key)).toEqual(breakdown.map((r) => r.key));
          expect(res.series[0]).toMatchObject({ key: w.ids['onlyAttempt'], label: 'onlyAttempt' });
          for (const [i, s] of res.series.entries()) {
            expect(unitsOf(s.total, metric)).toBe(figure(breakdown[i]!, metric));
          }
        }
        // An attempt is a billable call, not a request: the breakdown row says so too.
        const only = (await modelRows(w.owner, 'spend')).find(
          (r) => r.key === w.ids['onlyAttempt'],
        );
        expect(only?.requests).toBe(0);
        expect((await stack(w.owner)).series[0]!.total).toBeCloseTo(6, 9);
      });

      it('draws rows with no model as one series keyed empty, labelled null, as the breakdown row is', async () => {
        const w = await world(['named']);
        const parent = await log(w, null, { cost: 4, tin: 3, tout: 3, at: day(10) });
        await log(w, 'named', { cost: 1, at: day(10) });
        await attempt(w, parent, null, { cost: 1, tin: 2, tout: 2, at: day(11) });

        const res = await stack(w.owner);
        expect(res.series.map((s) => [s.key, s.label])).toEqual([
          ['', null],
          [w.ids['named'], 'named'],
        ]);
        expect(res.series[0]!.total).toBeCloseTo(5, 9);
        const empty = (await modelRows(w.owner, 'spend')).find((r) => r.key === '');
        expect(empty).toMatchObject({ label: null });
        expect(micros(empty!.spend)).toBe(micros(res.series[0]!.total));
        const tokens = await stack(w.owner, { metric: 'tokens' });
        const emptyTokens = (await modelRows(w.owner, 'tokens')).find((r) => r.key === '');
        expect(tokens.series.find((s) => s.key === '')!.total).toBe(tokensOf(emptyTokens!));
      });

      it('counts a row that predates the provider-kind snapshot (unclassified) as spend', async () => {
        const w = await world(['cash', 'legacy']);
        await log(w, 'cash', { cost: 2, at: day(10) });
        await log(w, 'legacy', { cost: 3, at: day(10), providerKind: null });

        const res = await stack(w.owner);
        expect(res.series.map((s) => [s.label, s.total])).toEqual([
          ['legacy', 3],
          ['cash', 2],
        ]);
        const summary = (await q('summary', w.owner, RANGE)).body;
        expect(micros(summary.spend)).toBe(res.series.reduce((a, s) => a + micros(s.total), 0));
      });

      it('adds no subscription-kind cost to a spend series on either ledger, while tokens still count', async () => {
        const w = await world(['plan', 'cash']);
        const parent = await log(w, 'plan', {
          cost: 7,
          tin: 100,
          tout: 50,
          at: day(10),
          providerKind: 'subscription',
        });
        await attempt(w, parent, 'plan', {
          cost: 6,
          tin: 10,
          tout: 5,
          at: day(10),
          providerKind: 'subscription',
        });
        await log(w, 'cash', { cost: 1, tin: 1, tout: 1, at: day(10) });

        // Spend: only the cash model; the plan model has no spend, so it is neither a series
        // nor counted in Other.
        const spend = await stack(w.owner, { limit: 1 });
        expect(spend.series.map((s) => s.label)).toEqual(['cash']);
        expect(spend.other).toBeNull();
        // Tokens: the plan model's 165 tokens rank first.
        const tokens = await stack(w.owner, { metric: 'tokens' });
        expect(tokens.series.map((s) => [s.label, s.total])).toEqual([
          ['plan', 165],
          ['cash', 2],
        ]);
        const bd = await modelRows(w.owner, 'tokens');
        expect(tokens.series.map((s) => s.total)).toEqual(bd.map(tokensOf));
      });

      it('omits a free model under spend and ranks it by its tokens under tokens', async () => {
        const w = await world(['paid', 'free']);
        await log(w, 'paid', { cost: 2, tin: 10, tout: 10, at: day(10) });
        await log(w, 'free', {
          cost: 0,
          tin: 500,
          tout: 500,
          at: day(10),
          providerKind: 'api_key',
        });

        const spend = await stack(w.owner, { limit: 1 });
        expect(spend.series.map((s) => s.label)).toEqual(['paid']);
        // The free model has no spend, so it is not folded into Other either.
        expect(spend.other).toBeNull();
        const tokens = await stack(w.owner, { metric: 'tokens' });
        expect(tokens.series.map((s) => [s.label, s.total])).toEqual([
          ['free', 1000],
          ['paid', 20],
        ]);
      });

      it('ranks a model whose only tokens are cache tokens by them, on each ledger', async () => {
        const w = await world(['cacheServed', 'cacheAttempt', 'small', 'plain']);
        const cacheServed = await log(w, 'cacheServed', { cost: 0.1, at: day(10) });
        await pool.query(
          'UPDATE request_log SET cache_read_tokens = 900, cache_write_tokens = 100 WHERE id = $1',
          [cacheServed],
        );
        const plain = await log(w, 'plain', { cost: 0.1, tin: 5, at: day(10) });
        await attempt(w, plain, 'cacheAttempt', { cost: 0.1, at: day(11) });
        await pool.query(
          'UPDATE request_attempt SET cache_read_tokens = 600, cache_write_tokens = 100 WHERE request_log_id = $1 AND model_id = $2',
          [plain, w.ids['cacheAttempt']],
        );
        await log(w, 'small', { cost: 0.1, tin: 50, tout: 50, at: day(10) });

        const res = await stack(w.owner, { metric: 'tokens', limit: 3 });
        expect(res.series.map((s) => [s.label, s.total])).toEqual([
          ['cacheServed', 1000],
          ['cacheAttempt', 700],
          ['small', 100],
        ]);
        expect(res.other).toMatchObject({ models: 1, total: 5 });
        const bd = await modelRows(w.owner, 'tokens');
        expect(res.series.map((s) => s.key)).toEqual(bd.slice(0, 3).map((r) => r.key));
        expect(res.series.map((s) => s.total)).toEqual(bd.slice(0, 3).map(tokensOf));
      });

      it('keeps a deleted model as a series under its recorded key, labelled null', async () => {
        const w = await world(['gone', 'kept']);
        await log(w, 'gone', { cost: 5, tin: 10, tout: 10, at: day(10) });
        await log(w, 'kept', { cost: 1, tin: 10, tout: 10, at: day(10) });
        expect(await port.models.remove(w.p, w.ids['gone']!)).toBe(true);

        const res = await stack(w.owner);
        expect(res.series.map((s) => [s.key, s.label])).toEqual([
          [w.ids['gone'], null],
          [w.ids['kept'], 'kept'],
        ]);
        const row = (await modelRows(w.owner, 'spend')).find((r) => r.key === w.ids['gone']);
        expect(row).toMatchObject({ label: null });
        expect(micros(row!.spend)).toBe(micros(res.series[0]!.total));
      });

      it('breaks a tie at the cut on the key, drawing the one the breakdown lists first', async () => {
        const w = await world(['t1', 't2', 't3']);
        for (const n of ['t1', 't2', 't3']) await log(w, n, { cost: 4, at: day(10) });

        const keys = Object.values(w.ids).sort((a, b) => a.localeCompare(b));
        const res = await stack(w.owner, { limit: 2 });
        expect(res.series.map((s) => s.key)).toEqual(keys.slice(0, 2));
        expect(res.other).toMatchObject({ models: 1, total: 4 });
        const bd = (await q('breakdown', w.owner, { ...RANGE, dimension: 'model', limit: 2 })).body;
        expect(res.series.map((s) => s.key)).toEqual(bd.map((r: BreakdownRow) => r.key));
        // The same answer however many times it is asked.
        expect((await stack(w.owner, { limit: 2 })).series.map((s) => s.key)).toEqual(
          keys.slice(0, 2),
        );
      });
    });

    // ── 1.8 shape and guards ───────────────────────────────────────────────────────────────
    describe('shape and guards', () => {
      it('answers a request naming only a range with spend, day buckets and at most three series', async () => {
        const w = await world(['a', 'b', 'c', 'd', 'e']);
        for (const [i, n] of ['a', 'b', 'c', 'd', 'e'].entries()) {
          await log(w, n, { cost: i + 1, at: day(10) });
        }
        const res = await stack(w.owner);
        expect(res.metric).toBe('spend');
        expect(res.bucket).toBe('day');
        expect(res.series).toHaveLength(3);
        expect(res.other).toMatchObject({ models: 2 });
        expect(Object.keys(res).sort()).toEqual(['bucket', 'metric', 'other', 'series']);
      });

      it('returns a bucket value per point, never a running total, and none for an idle day', async () => {
        const w = await world(['m']);
        await log(w, 'm', { cost: 1, at: day(10, 10) });
        await log(w, 'm', { cost: 0.5, at: day(10, 11) });
        await log(w, 'm', { cost: 2, at: day(12, 9) });

        const byDay = await stack(w.owner);
        expect(byDay.series[0]!.points).toEqual([
          { bucket: '2025-03-10T00:00:00.000Z', value: 1.5 },
          { bucket: '2025-03-12T00:00:00.000Z', value: 2 },
        ]);
        expect(byDay.series[0]!.total).toBe(3.5);
        // Hours align to the UTC hour: 10:00 and 11:30 are two buckets, and 09:00 on the 12th a third.
        const byHour = await stack(w.owner, { bucket: 'hour' });
        expect(byHour.bucket).toBe('hour');
        expect(byHour.series[0]!.points).toEqual([
          { bucket: '2025-03-10T10:00:00.000Z', value: 1 },
          { bucket: '2025-03-10T11:00:00.000Z', value: 0.5 },
          { bucket: '2025-03-12T09:00:00.000Z', value: 2 },
        ]);
      });

      it('puts an attempt in the bucket of its own created_at, not its parent’s', async () => {
        const w = await world(['m']);
        const parent = await log(w, 'm', { cost: 1, at: '2025-03-10T23:30:00.000Z' });
        await attempt(w, parent, 'm', { cost: 2, at: '2025-03-11T00:30:00.000Z' });

        const res = await stack(w.owner);
        expect(res.series[0]!.points).toEqual([
          { bucket: '2025-03-10T00:00:00.000Z', value: 1 },
          { bucket: '2025-03-11T00:00:00.000Z', value: 2 },
        ]);
        expect(res.series[0]!.total).toBe(3);
      });

      it.each(['day', 'hour'] as const)(
        'sums, per %s bucket, to the timeseries spend over every series, drawn and Other',
        async (bucket) => {
          const names = ['a', 'b', 'c', 'd', 'e'];
          const w = await world(names);
          for (const [i, n] of names.entries()) {
            const parent = await log(w, n, {
              cost: (i + 1) * 1.1,
              at: day(10 + i, 9 + i),
            });
            await attempt(w, parent, names[(i + 2) % 5]!, {
              cost: 0.37 * (i + 1),
              at: day(10 + i, 10 + i),
            });
          }
          // A subscription-kind row adds nothing to either read.
          await log(w, 'a', { cost: 9, at: day(11), providerKind: 'subscription' });

          const res = await stack(w.owner, { bucket, limit: 3 });
          expect(res.series).toHaveLength(3);
          expect(res.other).not.toBeNull();
          const stacked = new Map<string, number>();
          for (const s of [...res.series, res.other!]) {
            for (const p of s.points) {
              stacked.set(p.bucket, (stacked.get(p.bucket) ?? 0) + micros(p.value));
            }
          }
          const ts = (await q('timeseries', w.owner, { ...RANGE, bucket })).body as {
            bucket: string;
            spend: number;
          }[];
          expect(ts.length).toBeGreaterThan(0);
          for (const p of ts) expect(stacked.get(p.bucket) ?? 0).toBe(micros(p.spend));
          // And no bucket exists in the stack that the timeseries does not have.
          expect([...stacked.keys()].sort()).toEqual(
            ts
              .filter((p) => micros(p.spend) !== 0)
              .map((p) => p.bucket)
              .sort(),
          );
        },
      );

      it('answers an empty series and no Other for a range of only zero-cost rows and for a range with no rows', async () => {
        const w = await world(['free']);
        await log(w, 'free', { cost: 0, tin: 10, tout: 10, at: day(10) });

        const zero = await stack(w.owner);
        expect(zero).toEqual({ metric: 'spend', bucket: 'day', series: [], other: null });
        const none = await stack(w.owner, {
          from: '2030-01-01T00:00:00.000Z',
          to: '2030-02-01T00:00:00.000Z',
        });
        expect(none).toEqual({ metric: 'spend', bucket: 'day', series: [], other: null });
        // The same free rows still read under tokens.
        const tokens = await stack(w.owner, { metric: 'tokens' });
        expect(tokens.series.map((s) => s.total)).toEqual([20]);
      });

      it('rejects a bad parameter with 400 and a bad window with 422, and runs no query for either', async () => {
        const w = await world(['m']);
        await log(w, 'm', { cost: 1, at: day(10) });
        const spy = jest.spyOn(port.analytics, 'modelStack');
        try {
          const bad400: Record<string, string>[] = [
            { metric: 'requests' },
            { metric: 'cost' },
            { limit: '0' },
            { limit: '4' },
            { limit: 'x' },
            { bucket: 'year' },
            { from: 'yesterday' },
            { to: '03/31/2025' },
            { dimension: 'model' },
            { unknown: '1' },
          ];
          for (const over of bad400) {
            const res = await stackRes(w.owner, over);
            expect([over, res.status]).toEqual([over, 400]);
          }
          const bad422: Record<string, string>[] = [
            { from: RANGE.to, to: RANGE.from },
            { from: RANGE.from, to: RANGE.from },
            { from: '2020-01-01T00:00:00.000Z', to: '2025-01-01T00:00:00.000Z' },
          ];
          for (const over of bad422) {
            const res = await stackRes(w.owner, over);
            expect([over, res.status]).toEqual([over, 422]);
          }
          expect(spy).not.toHaveBeenCalled();
          // The same route answers a good request, so the spy sees the call it should.
          expect((await stackRes(w.owner)).status).toBe(200);
          expect(spy).toHaveBeenCalledTimes(1);
          // A caller with no principal is refused before the controller.
          expect(
            (await request(server).get('/api/analytics/timeseries/by-model').query(RANGE)).status,
          ).toBe(401);
          expect(spy).toHaveBeenCalledTimes(1);
        } finally {
          spy.mockRestore();
        }
      });

      it('bounds the response at 9,600 hour buckets: four series, however many models there are', async () => {
        const names = ['h1', 'h2', 'h3', 'h4', 'h5'];
        const w = await world(names);
        // Five models, one row each hour for 400 days (the maximum window): 48,000 rows, and a
        // different spend per model so the ranking is fixed. h5 leads, h1 trails.
        await pool.query(
          `INSERT INTO request_log
             (id, owner_user_id, provider_id, model_id, decision_layer, routing_reason,
              input_tokens, output_tokens, usage_estimated, cost, duration_ms, status, escalated,
              created_at, provider_kind)
           SELECT gen_random_uuid(), $1, $2, m.id, 'default', 'test', 10, 5, false, 0.01 * m.k, 1,
                  'success', false, $3::timestamptz + h * interval '1 hour' + interval '5 minutes',
                  'api_key'
           FROM generate_series(0, 9599) AS h, unnest($4::text[]) WITH ORDINALITY AS m(id, k)`,
          [w.owner, w.prov, '2025-01-01T00:00:00.000Z', names.map((n) => w.ids[n]!)],
        );

        const res = await stackRes(w.owner, {
          from: '2025-01-01T00:00:00.000Z',
          to: '2026-02-05T00:00:00.000Z',
          bucket: 'hour',
        });
        expect(res.status).toBe(200);
        const body = res.body as Stack;
        // Three drawn and one Other: never one series per model, never one per row.
        expect(body.series.map((s) => s.label)).toEqual(['h5', 'h4', 'h3']);
        expect(body.other).toMatchObject({ models: 2 });
        for (const s of [...body.series, body.other!]) expect(s.points).toHaveLength(9600);
        expect(body.series[0]!.total).toBeCloseTo(9600 * 0.05, 6);
        expect(body.other!.total).toBeCloseTo(9600 * 0.03, 6);
      }, 120_000);
    });

    // ── 1.9 tenancy and immutability ───────────────────────────────────────────────────────
    describe('tenancy and immutability', () => {
      it('reads only the caller’s rows when two owners hold the same model names on the same days', async () => {
        const a = await world(['shared-name', 'only-a']);
        const b = await world(['shared-name', 'only-b']);
        const aParent = await log(a, 'shared-name', { cost: 3, tin: 30, tout: 3, at: day(10) });
        await log(a, 'only-a', { cost: 1, tin: 10, tout: 1, at: day(11) });
        await attempt(a, aParent, 'shared-name', { cost: 0.5, tin: 5, at: day(12) });
        const bParent = await log(b, 'shared-name', { cost: 70, tin: 700, tout: 70, at: day(10) });
        await log(b, 'only-b', { cost: 20, tin: 200, tout: 20, at: day(11) });
        await attempt(b, bParent, 'shared-name', { cost: 7, tin: 70, at: day(12) });

        // Both ledgers carry both owners' rows, on the same days and under the same names.
        const expected = { spend: { a: 4.5, b: 97 }, tokens: { a: 49, b: 1060 } } as const;
        for (const metric of ['spend', 'tokens'] as const) {
          const ra = await stack(a.owner, { metric });
          const rb = await stack(b.owner, { metric });
          expect(ra.series.map((s) => s.key).sort()).toEqual(
            [a.ids['shared-name']!, a.ids['only-a']!].sort(),
          );
          expect(rb.series.map((s) => s.key).sort()).toEqual(
            [b.ids['shared-name']!, b.ids['only-b']!].sort(),
          );
          // Same names, separate rows: each owner's totals are its own.
          expect(ra.series.reduce((x, s) => x + s.total, 0)).toBe(expected[metric].a);
          expect(rb.series.reduce((x, s) => x + s.total, 0)).toBe(expected[metric].b);
          expect(ra.other).toBeNull();
          expect(JSON.stringify(ra)).not.toContain('only-b');
          expect(JSON.stringify(rb)).not.toContain('only-a');
        }
      });

      it('labels null and leaves the other owner untouched when an owned row carries a foreign model id', async () => {
        const a = await world(['a-model']);
        const b = await world(['b-secret-model']);
        const bModel = b.ids['b-secret-model']!;
        await log(b, 'b-secret-model', { cost: 100, tin: 1000, tout: 1000, at: day(10) });
        const bBefore = await stack(b.owner);

        // A's own request row and A's own attempt row both name B's model id (an invalid state
        // the recorder never produces; the read must still be the caller's rows only).
        const parent = await seedLog(a.owner, {
          providerId: a.prov,
          modelId: bModel,
          providerKind: 'api_key',
          cost: 3,
          tin: 30,
          tout: 0,
          at: day(10),
        });
        await seedAttempt(parent, a.owner, {
          cost: 2,
          modelId: bModel,
          providerId: a.prov,
          providerKind: 'api_key',
          tin: 20,
          tout: 0,
          at: day(11),
        });
        await log(a, 'a-model', { cost: 1, at: day(10) });

        const res = await stackRes(a.owner);
        expect(res.status).toBe(200);
        const body = res.body as Stack;
        // A sees only its own $5 and 50 tokens under that key, unlabelled.
        expect(body.series.map((s) => [s.key, s.label, s.total])).toEqual([
          [bModel, null, 5],
          [a.ids['a-model'], 'a-model', 1],
        ]);
        const tokens = await stack(a.owner, { metric: 'tokens' });
        expect(tokens.series.find((s) => s.key === bModel)).toMatchObject({
          label: null,
          total: 50,
        });
        // B's name and B's figures appear nowhere in A's responses.
        expect(JSON.stringify(res.body)).not.toContain('b-secret-model');
        expect(JSON.stringify(tokens)).not.toContain('b-secret-model');
        // B's own read is exactly what it was before A's rows existed.
        expect(await stack(b.owner)).toEqual(bBefore);
        expect(bBefore.series[0]).toMatchObject({
          key: bModel,
          label: 'b-secret-model',
          total: 100,
        });
      });

      it('leaves every total and point unchanged when a model’s catalog price is edited afterwards', async () => {
        const w = await world(['priced']);
        const priced = await port.models.update(w.p, w.ids['priced']!, {
          inputPricePer1m: 1,
          outputPricePer1m: 2,
        });
        expect(priced).not.toBeNull();
        await log(w, 'priced', { cost: 0.123456, tin: 1000, tout: 500, at: day(10) });
        const parent = await log(w, 'priced', { cost: 0.5, tin: 10, tout: 10, at: day(12) });
        await attempt(w, parent, 'priced', { cost: 0.25, tin: 5, tout: 5, at: day(12) });

        const before = {
          spend: await stack(w.owner),
          tokens: await stack(w.owner, { metric: 'tokens' }),
          hour: await stack(w.owner, { bucket: 'hour' }),
        };
        expect(before.spend.series[0]!.total).toBeCloseTo(0.873456, 9);

        const edited = await port.models.update(w.p, w.ids['priced']!, {
          inputPricePer1m: 500,
          outputPricePer1m: 900,
        });
        expect(edited).toMatchObject({ inputPricePer1m: 500, outputPricePer1m: 900 });

        expect(await stack(w.owner)).toEqual(before.spend);
        expect(await stack(w.owner, { metric: 'tokens' })).toEqual(before.tokens);
        expect(await stack(w.owner, { bucket: 'hour' })).toEqual(before.hour);
      });
    });
  });
});
