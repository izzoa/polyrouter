// add-bridge-dashboard task 3.7: the plans of the operating view's reads over a long history,
// on a scratch database of its own. Each read runs through the persistence port, the statement
// it issued is captured, and that exact text is explained with its values, so there is no second
// copy of any SQL. Plan SHAPE is judged, never time. Checks 1 to 3 are asserted; the job list's
// plan (check 4) is printed, to decide its conditional index.
import { loadConfig } from '@polyrouter/shared';
import { userPrincipal, type PersistencePort, type Principal } from '@polyrouter/shared/server';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import '../../src/database/database.config';
import { runMigrations } from '../../src/database/migrations-runner';
import { buildPersistencePort } from '../../src/database/port';
import { COMPOSE_HINT } from '../tenancy/harness';
import { captureStatements, type CapturedStatement } from './bridge-insights-support';

/** The history one owner holds: closed bridged jobs spread over a year, open claims, and
 * `/v1/batches` jobs beside them. */
const CLOSED = 50_000;
const OPEN = 200;
const API = 50_000;
/** Closed claims still holding their digest: those closed within the resubmission window. */
const KEPT_DIGESTS = 200;
/** Seconds between two closed jobs' submissions: the history spans about a year. */
const SPACING_S = 630;
const DAY_MS = 86_400_000;

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];
const indexes = (nodes: PlanNode[]): string[] =>
  nodes.flatMap((n) => (n['Index Name'] === undefined ? [] : [n['Index Name']]));
const seqScans = (nodes: PlanNode[]): string[] =>
  nodes.flatMap((n) => (n['Node Type'] === 'Seq Scan' ? [n['Relation Name'] ?? '?'] : []));
/** The rows a node read, over all its loops: those it returned and those it dropped. */
const read = (n: PlanNode): number =>
  ((n['Actual Rows'] ?? 0) +
    (n['Rows Removed by Filter'] ?? 0) +
    (n['Rows Removed by Index Recheck'] ?? 0)) *
  (n['Actual Loops'] ?? 1);

describe('the operating view’s plans over a long history (add-bridge-dashboard task 3.7)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_plans_${Math.random().toString(36).slice(2, 8)}`;
  const urlOf = (db: string): string => {
    const url = new URL(databaseUrl);
    url.pathname = `/${db}`;
    return url.toString();
  };
  let admin: Pool;
  let pool: Pool;
  let port: PersistencePort;
  let owner: Principal;
  let ownerId: string;

  const userOf = async (label: string): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO "user" (id, name, email, email_verified)
         VALUES (gen_random_uuid(), $1, $2, true) RETURNING id`,
        [label, `${label}@plans.test`],
      )
    ).rows[0]!.id;

  /** `closed` closed bridged jobs, one in a hundred of the newest 4 000 undelivered (and a few
   * older ones), `open` open claims, and `api` `/v1/batches` jobs of `userId`. */
  async function seed(userId: string, closed: number, open: number, api: number): Promise<void> {
    const columns = `id, owner_user_id, agent_id, provider_id, model_id, tier_assigned, endpoint,
      protocol, status, item_count, completed_count, failed_count, estimated_input_tokens,
      price_mode, completion_window_ms, reserved_ceiling_micros, submitted_at, updated_at,
      terminal_at, origin, bridge_key, bridge_slot, bridge_closed_at, bridge_delivered_at,
      bridge_turn_id, bridge_attempt`;
    const route = `'agent-' || (g % 5), 'prov-' || (g % 3), 'model-' || (g % 7),
      'tier-' || (g % 4), '/v1/chat/completions', 'openai_compatible'`;
    const at = `now() - g * ($3::int * interval '1 second')`;
    await pool.query(
      `INSERT INTO batch_job (${columns})
       SELECT $1 || '-c' || g, $1, ${route}, 'completed', 1, 1, 0, 10, 'batch', 86400000, 1000,
         ${at}, ${at}, ${at} + interval '30 seconds', 'bridge',
         CASE WHEN g <= $4 THEN md5($1 || g) || md5(g || $1) END, 0, ${at} + interval '1 hour',
         CASE WHEN (g % 100 = 0 AND g <= 4000) OR (g % 1000 = 500 AND g > 5000) THEN NULL
              ELSE ${at} + interval '31 seconds' END,
         $1 || '-c' || g, 1
       FROM generate_series(1, $2::int) g`,
      [userId, closed, SPACING_S, KEPT_DIGESTS],
    );
    await pool.query(
      `INSERT INTO batch_job (${columns})
       SELECT $1 || '-o' || g, $1, ${route},
         CASE WHEN g % 2 = 0 THEN 'in_progress' ELSE 'completed' END, 1, g % 2, 0, 10, 'batch',
         86400000, 1000, now() - g * interval '10 seconds', now(),
         CASE WHEN g % 2 = 0 THEN NULL ELSE now() END, 'bridge',
         md5('o' || $1 || g) || md5(g || 'o' || $1), 0, NULL, NULL, $1 || '-o' || g, 1
       FROM generate_series(1, $2::int) g`,
      [userId, open],
    );
    await pool.query(
      `INSERT INTO batch_job (${columns})
       SELECT $1 || '-a' || g, $1, ${route},
         CASE WHEN g <= 20 THEN 'in_progress' ELSE 'completed' END, 1,
         CASE WHEN g <= 20 THEN 0 ELSE 1 END, 0, 10, 'batch', 86400000, 1000, ${at}, ${at},
         CASE WHEN g <= 20 THEN NULL ELSE ${at} + interval '30 seconds' END, 'api',
         NULL, NULL, NULL, NULL, NULL, NULL
       FROM generate_series(1, $2::int) g`,
      [userId, api, SPACING_S],
    );
    // One parent ledger row per terminal job, as settlement writes one, and an earlier attempt
    // under one parent in ten.
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens, cost,
          duration_ms, status, batch_id, price_mode, created_at)
       SELECT 'rl-' || id, owner_user_id, 'explicit', 'seeded', 10, 5, 0.001, 1, 'success', id,
         'batch', submitted_at
       FROM batch_job WHERE owner_user_id = $1 AND terminal_at IS NOT NULL`,
      [userId],
    );
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens, cost,
          status)
       SELECT 'ra-' || id, id, owner_user_id, 0, 10, 0, 0.0001, 'error'
       FROM request_log WHERE owner_user_id = $1 AND id ~ '0$'`,
      [userId],
    );
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: urlOf('postgres'), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: urlOf(dbName), max: 2 });
    await runMigrations(drizzle(pool));
    port = buildPersistencePort(drizzle(pool));
    ownerId = await userOf('plan-owner');
    owner = userPrincipal(ownerId);
    await seed(ownerId, CLOSED, OPEN, API);
    for (const label of ['plan-other-a', 'plan-other-b']) {
      await seed(await userOf(label), 10_000, 50, 10_000);
    }
    // Walked turns among the owner's undelivered jobs: an earlier attempt the successor
    // anti-join leaves out.
    await pool.query(
      `INSERT INTO batch_job
         (id, owner_user_id, agent_id, provider_id, model_id, tier_assigned, endpoint, protocol,
          status, item_count, failed_count, estimated_input_tokens, price_mode,
          completion_window_ms, submitted_at, updated_at, terminal_at, origin, bridge_closed_at,
          bridge_turn_id, bridge_attempt)
       SELECT id || '-p', owner_user_id, agent_id, provider_id, model_id, tier_assigned, endpoint,
         protocol, 'completed', 1, 1, 10, 'batch', 86400000, submitted_at - interval '1 minute',
         updated_at, submitted_at, 'bridge', submitted_at, id || '-p', 1
       FROM batch_job
       WHERE owner_user_id = $1 AND origin = 'bridge' AND bridge_delivered_at IS NULL
         AND bridge_closed_at IS NOT NULL AND id ~ '00$'`,
      [ownerId],
    );
    await pool.query(
      `UPDATE batch_job j SET bridge_turn_id = j.id || '-p', bridge_attempt = 2
       WHERE EXISTS (SELECT 1 FROM batch_job p WHERE p.id = j.id || '-p')`,
    );
    for (const table of ['batch_job', 'request_log', 'request_attempt']) {
      await pool.query(`ANALYZE ${table}`);
    }
  }, 600_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  }, 120_000);

  /** Runs `body` and explains the one statement it issued, with that statement's values. */
  async function explained(
    label: string,
    body: () => Promise<unknown>,
  ): Promise<{ nodes: PlanNode[]; statement: CapturedStatement }> {
    const spy = captureStatements(pool);
    try {
      await body();
    } finally {
      spy.restore();
    }
    expect(spy.statements).toHaveLength(1);
    const statement = spy.statements[0]!;
    const json = await pool.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.text}`,
      statement.values,
    );
    const text = await pool.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS) ${statement.text}`,
      statement.values,
    );
    process.stdout.write(`\n=== ${label}\n${text.rows.map((r) => r['QUERY PLAN']).join('\n')}\n`);
    return { nodes: nodesOf(json.rows[0]!['QUERY PLAN'][0].Plan), statement };
  }

  const rangeOf = (days: number) => ({
    from: new Date(Date.now() - days * DAY_MS),
    to: new Date(Date.now() + 60_000),
  });

  it('seeds the history the checks are about', async () => {
    const counts = await pool.query<{ origin: string; open: boolean; n: number }>(
      `SELECT origin, (bridge_closed_at IS NULL) AS open, count(*)::int AS n FROM batch_job
       WHERE owner_user_id = $1 GROUP BY 1, 2 ORDER BY 1, 2`,
      [ownerId],
    );
    expect(counts.rows).toEqual([
      { origin: 'api', open: true, n: API },
      { origin: 'bridge', open: false, n: CLOSED + 40 + 45 },
      { origin: 'bridge', open: true, n: OPEN },
    ]);
  });

  it('check 1: the held read is served by the claim lookup index, bounded by the open claims', async () => {
    const { nodes } = await explained('held', () => port.bridgeInsights.held(owner));

    expect(indexes(nodes)).toContain('batch_job_bridge_lookup_idx');
    expect(seqScans(nodes)).toEqual([]);
    // The open claims and the closed ones still holding a digest, never the history.
    const scanned = nodes.filter((n) => n['Relation Name'] === 'batch_job').map(read);
    expect(Math.max(...scanned)).toBeLessThanOrEqual(OPEN + KEPT_DIGESTS);
  });

  it('check 2: the wait read range-scans the owner’s submissions over 7 and 30 days', async () => {
    for (const days of [7, 30]) {
      const { nodes } = await explained(`wait ${String(days)}d`, () =>
        port.bridgeInsights.waitByEntry(owner, rangeOf(days)),
      );

      expect(indexes(nodes)).toContain('batch_job_owner_submitted_idx');
      expect(seqScans(nodes)).toEqual([]);
    }
  });

  it('check 3: the undelivered read resolves the ledger only for the undelivered jobs', async () => {
    let answer: unknown;
    const { nodes } = await explained('undelivered 30d', async () => {
      answer = await port.bridgeInsights.undeliveredSpend(owner, rangeOf(30));
    });

    // The forty final attempts; their superseded first attempts are left out.
    expect(answer).toMatchObject({ resultJobs: 40, noResultJobs: 0 });
    // One ledger probe per undelivered job, never one per closed job of the history.
    const ledger = nodes.filter((n) => n['Relation Name'] === 'request_log');
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!['Index Name']).toBe('request_log_batch_idx');
    expect(ledger[0]!['Actual Loops']).toBe(40);
    // The walked turn's two lookups (D20) are index probes too.
    expect(indexes(nodes)).toEqual(
      expect.arrayContaining(['request_attempt_request_idx', 'batch_job_turn_attempt_unique']),
    );
    expect(seqScans(nodes).filter((relation) => relation !== 'batch_job')).toEqual([]);
  });

  it('check 4: records the job list’s plan with and without the origin filter', async () => {
    // The owner above holds most of the table; one of the others holds a seventh of it.
    const other = userPrincipal(
      (await pool.query<{ id: string }>(`SELECT id FROM "user" WHERE name = 'plan-other-a'`))
        .rows[0]!.id,
    );
    for (const [who, label] of [
      [owner, 'majority'],
      [other, 'minority'],
    ] as const) {
      for (const origin of [undefined, 'bridge', 'api'] as const) {
        const { nodes } = await explained(`list ${label} origin=${origin ?? 'all'}`, () =>
          port.batchJobs.list(who, { limit: 50, ...(origin !== undefined ? { origin } : {}) }),
        );
        expect(nodes.length).toBeGreaterThan(0);
      }
    }
  });
});
