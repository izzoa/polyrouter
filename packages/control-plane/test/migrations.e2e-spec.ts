import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import {
  BATCH_JOB_ERROR_KINDS,
  BATCH_JOB_STATUSES,
  isBatchJobTerminal,
  loadConfig,
} from '@polyrouter/shared';
import type { PriceSource } from '@polyrouter/shared/server';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { DatabaseModule } from '../src/database/database.module';
import '../src/database/database.config';
import { resolveMigrationsFolder, runMigrations } from '../src/database/migrations-runner';
import { COMPOSE_HINT } from './tenancy/harness';

/** Migrations-on-boot DoD: idempotent re-runs, self-contained production
 * build, and fail-fast (no port bound) when the database is unusable. */

const repoRoot = join(__dirname, '..', '..', '..');
const builtMain = join(repoRoot, 'packages', 'control-plane', 'dist', 'main.js');

function adminUrl(databaseUrl: string, db = 'postgres'): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${db}`;
  return url.toString();
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

/** The two columns add-batch-cache-pricing adds to BOTH `request_log` and
 * `request_attempt`. Every describe below that migrates the WHOLE folder and then
 * pins an exact column set or exact rows must set them aside, because they postdate
 * the migration that describe is about — one constant, so a rename is one edit. */
const CACHE_1H_COLUMNS = ['cache_write_1h_tokens', 'cache_write_1h_price_snapshot'];

/** The columns add-bridge-fallback adds, per table. Set aside, like `CACHE_1H_COLUMNS`, by
 * every describe below that migrates the whole folder and pins an earlier migration's column
 * set or rows; that migration's own describe pins them. */
const BRIDGE_FALLBACK_COLUMNS: Readonly<Record<'batch_job' | 'tier', readonly string[]>> = {
  batch_job: [
    'bridge_turn_id',
    'bridge_attempt',
    'bridge_entry_position',
    'bridge_deadline_at',
    'bridge_hop_due_at',
  ],
  tier: ['bridge_attempt_deadline_ms'],
};

/** The columns add-bridge-cache-policy adds, per table. Set aside the same way by every
 * describe that migrates the whole folder and pins an earlier migration's column set or rows;
 * that migration's own describe pins them. */
const CACHE_POLICY_COLUMNS: Readonly<
  Record<'tier' | 'batch_job' | 'request_log' | 'request_attempt', readonly string[]>
> = {
  tier: ['bridge_cache_ttl'],
  batch_job: ['cache_ttl', 'cache_write_1h_basis', 'cache_write_1h_basis_url'],
  request_log: ['cache_write_1h_basis', 'cache_write_1h_basis_url'],
  request_attempt: ['cache_write_1h_basis', 'cache_write_1h_basis_url'],
};

/** The columns add-bridge-dashboard adds, all to `batch_job`. Set aside the same way by every
 * describe that migrates the whole folder and pins an earlier migration's column set or rows;
 * that migration's own describe pins them. */
const SYNC_PRICE_COLUMNS: readonly string[] = [
  'sync_input_price_snapshot',
  'sync_output_price_snapshot',
  'sync_cache_read_price_snapshot',
  'sync_cache_write_price_snapshot',
  'sync_cache_write_1h_price_snapshot',
  'sync_price_source',
  'sync_equivalent_micros',
];

/** Everything `request_log` and `request_attempt` gained from add-batch-cache-pricing on. */
const LATER_LEDGER_COLUMNS = [
  ...CACHE_1H_COLUMNS,
  ...CACHE_POLICY_COLUMNS.request_log,
  'client_tag', // request_log only
  'thinking_trace', // request_log only
  'finish_reason', // request_log only
];

/** A row without the columns `LATER_LEDGER_COLUMNS` names, for "this migration touched no
 * other value" comparisons against a snapshot taken before they existed. */
const withoutLaterLedger = (row: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row).filter(([column]) => !LATER_LEDGER_COLUMNS.includes(column)),
  );

/** `request_log` columns added after the older migrations judged below, beyond the ledger
 * columns above (add-request-id-echo-and-tag). */
const LATER_LOG_COLUMNS: readonly string[] = ['client_tag', 'thinking_trace', 'finish_reason'];

/** `agent` columns added after the older migrations judged below (add-model-listing-scope,
 * add-agent-rate-and-concurrency-caps). */
const LATER_AGENT_COLUMNS: readonly string[] = [
  'model_listing',
  'max_requests_per_minute',
  'max_concurrent',
  'silent_after_minutes',
  'default_tier_key',
  'auto_thinking_effort',
];

describe('migrations on boot (database-schema)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;

  beforeAll(async () => {
    const probe = new Pool({ connectionString: databaseUrl, max: 1 });
    try {
      await probe.query('SELECT 1');
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    } finally {
      await probe.end();
    }
  });

  it('boot is idempotent: a second init applies nothing and succeeds', async () => {
    for (let boot = 0; boot < 2; boot++) {
      const moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
      const app = moduleRef.createNestApplication();
      await app.init();
      await app.close();
    }
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    try {
      const tables = await pool.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
      );
      const names = tables.rows.map((r: { table_name: string }) => r.table_name);
      for (const expected of [
        'user',
        'agent',
        'provider',
        'model',
        'tier',
        'routing_entry',
        'routing_rule',
      ]) {
        expect(names).toContain(expected);
      }
    } finally {
      await pool.end();
    }
  }, 60_000);

  it('the built app migrates a fresh database before serving', async () => {
    expect(existsSync(builtMain)).toBe(true);
    const dbName = `polyrouter_built_${Math.random().toString(36).slice(2, 8)}`;
    const admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const freshUrl = adminUrl(databaseUrl, dbName);
    const port = await getFreePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: freshUrl,
      PORT: String(port),
      NODE_ENV: 'production',
      BETTER_AUTH_SECRET: 'a'.repeat(64),
      API_KEY_HMAC_SECRET: 'b'.repeat(64),
      PROVIDER_CREDENTIAL_KEY: 'c'.repeat(64),
      NOTIFY_CREDENTIALS_SECRET: 'd'.repeat(64),
    };
    delete env['SEED_DATA'];
    const child = spawn(process.execPath, [builtMain], { env });
    let output = '';
    child.stdout.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr.on('data', (d: Buffer) => (output += d.toString()));
    try {
      const deadline = Date.now() + 30_000;
      let healthy = false;
      while (Date.now() < deadline && !healthy) {
        if (child.exitCode !== null) break;
        try {
          const res = await fetch(`http://127.0.0.1:${String(port)}/api/health`, {
            signal: AbortSignal.timeout(1000),
          });
          healthy = res.ok;
        } catch {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      expect(healthy).toBe(true);
      const fresh = new Pool({ connectionString: freshUrl, max: 1 });
      try {
        const tables = await fresh.query(
          `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'routing_entry'`,
        );
        expect(tables.rows[0].n).toBe(1);
      } finally {
        await fresh.end();
      }
    } finally {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('close', resolve));
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.end();
      if (
        child.exitCode !== 0 &&
        child.exitCode !== null &&
        !output.includes('polyrouter listening')
      ) {
        // aid debugging on failure
        console.error(output.slice(-2000));
      }
    }
  }, 90_000);

  it('an unusable database fails the boot without ever binding the port', async () => {
    const port = await getFreePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: 'postgresql://polyrouter:polyrouter@127.0.0.1:59999/polyrouter',
      PORT: String(port),
      NODE_ENV: 'production',
      BETTER_AUTH_SECRET: 'a'.repeat(64),
      API_KEY_HMAC_SECRET: 'b'.repeat(64),
      PROVIDER_CREDENTIAL_KEY: 'c'.repeat(64),
      NOTIFY_CREDENTIALS_SECRET: 'd'.repeat(64),
    };
    delete env['SEED_DATA'];
    const child = spawn(process.execPath, [builtMain], { env });
    let bound = false;
    const exitCode: number = await new Promise((resolve) => {
      const probe = setInterval(() => {
        void fetch(`http://127.0.0.1:${String(port)}/api/health`, {
          signal: AbortSignal.timeout(300),
        })
          .then(() => (bound = true))
          .catch(() => undefined);
      }, 200);
      child.once('close', (code) => {
        clearInterval(probe);
        resolve(code ?? -1);
      });
      setTimeout(() => child.kill('SIGKILL'), 30_000);
    });
    expect(exitCode).not.toBe(0);
    expect(bound).toBe(false);
  }, 45_000);
});

/** zero-cost-unbilled-errors: the additive `request_log.billed` column. Runs the
 * REAL migration chain against a scratch database in two steps — everything BEFORE
 * the billed migration, a seed of legacy rows, then the rest — so "existing rows are
 * untouched" is proven against rows that genuinely predate the column, not asserted
 * on a fresh table. */
describe('request_log.billed migration (database-schema, zero-cost-unbilled-errors)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_billed_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-billed';

  /** The migrations folder truncated just before the billed migration (journal +
   * SQL files only — the migrator reads nothing else). */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes('ADD COLUMN "billed"'),
    );
    if (at < 0) throw new Error('billed migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const columnsOf = async (table: string): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
        [table],
      )
    ).rows.map((r) => r.column_name);
  const rowsOf = async (table: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;

  /** A row written by this version: every column the CHECK reads is explicit. */
  const insertLog = (
    id: string,
    cost: number | null,
    billed: boolean | null,
    status: string,
  ): Promise<unknown> =>
    pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          usage_estimated, cost, billed, duration_ms, status)
       VALUES ($1, $2, 'default', 'default tier', 100, 0, true, $3, $4, 5, $5)`,
      [id, OWNER, cost, billed, status],
    );

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('adds a nullable column without touching a single pre-existing row or column', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    expect(await columnsOf('request_log')).not.toContain('billed'); // the "before" world

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-billed@example.test')`,
      [OWNER],
    );
    // Legacy rows, INCLUDING the field-report shape: an error row that recorded an
    // estimated cost (open circuits, 54,040 estimated input tokens at $2/1M).
    const legacy = (
      id: string,
      status: string,
      cost: number | null,
      estimated: boolean,
      source: string | null,
    ): Promise<unknown> =>
      pool.query(
        `INSERT INTO request_log
           (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
            input_price_snapshot, output_price_snapshot, price_version_id, price_source,
            usage_estimated, cost, duration_ms, status)
         VALUES ($1, $2, 'auto', 'workload:research', 54040, 0, 2, 8, 'v-legacy', $3, $4, $5, 5, $6)`,
        [id, OWNER, source, estimated, cost, status],
      );
    await legacy('L-err-est', 'error', 0.10808, true, 'native_family');
    await legacy('L-ok', 'success', 0.0004, false, 'bundled');
    await legacy('L-err-unpriced', 'error', null, true, null);
    await legacy('L-free', 'success', 0, false, 'model');
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
          cost, status, usage_estimated)
       VALUES ('A-1', 'L-ok', $1, 0, 10, 4, 0.0003, 'fallback', false)`,
      [OWNER],
    );

    const logColsBefore = await columnsOf('request_log');
    const attemptColsBefore = await columnsOf('request_attempt');
    const logBefore = await rowsOf('request_log');
    const attemptBefore = await rowsOf('request_attempt');
    expect(logBefore).toHaveLength(4);

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    // The column: boolean, nullable, no default (so no row is rewritten and an older
    // writer that never names it stores NULL).
    const col = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'request_log' AND column_name = 'billed'`,
    );
    expect(col.rows).toEqual([{ data_type: 'boolean', is_nullable: 'YES', column_default: null }]);
    // Columns a LATER migration adds to request_log (the folder is migrated in full).
    const LATER = ['route_legs', 'committed_ms', ...LATER_LEDGER_COLUMNS];
    expect((await columnsOf('request_log')).filter((c) => !LATER.includes(c))).toEqual(
      [...logColsBefore, 'billed'].sort(),
    );

    // Every legacy row reads NULL and EVERY other value is untouched — cost, the
    // price snapshots and price_source above all.
    const logAfter = await rowsOf('request_log');
    expect(logAfter).toHaveLength(4);
    for (const r of logAfter) expect(r['billed']).toBeNull();
    expect(
      logAfter.map(({ billed: _billed, route_legs: _legs, committed_ms: _committed, ...rest }) =>
        withoutLaterLedger(rest),
      ),
    ).toEqual(logBefore);
    const phantom = logAfter.find((r) => r['id'] === 'L-err-est')!;
    expect(phantom).toMatchObject({
      cost: 0.10808,
      price_source: 'native_family',
      input_price_snapshot: 2,
      usage_estimated: true,
    });

    // request_attempt is unchanged: same columns, same row — it holds only calls
    // that ran, which are always billed, so it never carries the marker.
    expect(
      (await columnsOf('request_attempt')).filter((c) => !LATER_LEDGER_COLUMNS.includes(c)),
    ).toEqual(attemptColsBefore);
    expect(attemptColsBefore).not.toContain('billed');
    expect((await rowsOf('request_attempt')).map(withoutLaterLedger)).toEqual(attemptBefore);
  }, 120_000);

  it('the database rejects an inconsistent not-billed row and accepts every consistent one', async () => {
    const reject = (p: Promise<unknown>) =>
      expect(p).rejects.toMatchObject({
        code: '23514',
        constraint: 'request_log_not_billed_consistent',
      });
    await reject(insertLog('R-cost', 0.5, false, 'error')); // non-zero cost
    await reject(insertLog('R-null', null, false, 'error')); // NULL cost: unknown, not a known $0
    await reject(insertLog('R-succ', 0, false, 'success'));
    await reject(insertLog('R-fb', 0, false, 'fallback'));
    await reject(insertLog('R-canc-cost', 0.01, false, 'cancelled'));

    // The consistent shapes land: a not-billed error / cancel, a billed row of any
    // status and cost (including an estimated error), and a NULL marker (an older
    // app version writing after a rollback, or a legacy row).
    await insertLog('K-err', 0, false, 'error');
    await insertLog('K-canc', 0, false, 'cancelled');
    await insertLog('K-billed-err', 0.1081, true, 'error');
    await insertLog('K-billed-ok', 0.002, true, 'success');
    await insertLog('K-null-ok', 0.002, null, 'success');
    // An older writer's INSERT never names the column at all.
    await pool.query(
      `INSERT INTO request_log (id, owner_user_id, decision_layer, routing_reason, input_tokens,
         output_tokens, duration_ms, status, cost)
       VALUES ('K-old-writer', $1, 'default', 'default tier', 1, 1, 5, 'error', 0.5)`,
      [OWNER],
    );
    const landed = await pool.query<{ id: string; billed: boolean | null }>(
      `SELECT id, billed FROM request_log WHERE id LIKE 'K-%' ORDER BY id`,
    );
    expect(landed.rows).toEqual([
      { id: 'K-billed-err', billed: true },
      { id: 'K-billed-ok', billed: true },
      { id: 'K-canc', billed: false },
      { id: 'K-err', billed: false },
      { id: 'K-null-ok', billed: null },
      { id: 'K-old-writer', billed: null },
    ]);
    const rejected = await pool.query(`SELECT 1 FROM request_log WHERE id LIKE 'R-%'`);
    expect(rejected.rowCount).toBe(0);

    // An UPDATE cannot sneak a not-billed marker onto an inconsistent row either.
    await expect(
      pool.query(`UPDATE request_log SET billed = false WHERE id = 'K-billed-ok'`),
    ).rejects.toMatchObject({ code: '23514' });
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const logCols = await columnsOf('request_log');
    const rowsBefore = await rowsOf('request_log');
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    expect(await columnsOf('request_log')).toEqual(logCols);
    expect(await rowsOf('request_log')).toEqual(rowsBefore);
    const checks = await pool.query(
      `SELECT conname FROM pg_constraint WHERE conname = 'request_log_not_billed_consistent'`,
    );
    expect(checks.rowCount).toBe(1); // exactly one, not re-added
  }, 60_000);
});

/** add-key-subscription-presets: the additive `provider.key_preset` column and its two
 * CHECKs. Runs the REAL migration chain against a scratch database in two steps —
 * everything BEFORE the key_preset migration, a seed of every provider shape, then the
 * rest — so "existing rows read NULL and nothing else moved" is proven against rows that
 * genuinely predate the column. */
describe('provider.key_preset migration (database-schema, add-key-subscription-presets)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_kp_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-kp';

  /** The migrations folder truncated just before the key_preset migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes('ADD COLUMN "key_preset"'),
    );
    if (at < 0) throw new Error('key_preset migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-kp-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const columnsOf = async (): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'provider' ORDER BY column_name`,
      )
    ).rows.map((r) => r.column_name);
  const providerRows = async (): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM provider ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;
  const insertProvider = (
    id: string,
    kind: string,
    protocol: string,
    oauthPreset: string | null,
    keyPreset?: string,
  ): Promise<unknown> =>
    keyPreset === undefined
      ? pool.query(
          `INSERT INTO provider (id, owner_user_id, name, kind, protocol, oauth_preset)
           VALUES ($1, $2, $1, $3, $4, $5)`,
          [id, OWNER, kind, protocol, oauthPreset],
        )
      : pool.query(
          `INSERT INTO provider (id, owner_user_id, name, kind, protocol, oauth_preset, key_preset)
           VALUES ($1, $2, $1, $3, $4, $5, $6)`,
          [id, OWNER, kind, protocol, oauthPreset, keyPreset],
        );

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('adds a nullable column and leaves every pre-existing row and column untouched', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    expect(await columnsOf()).not.toContain('key_preset'); // the "before" world

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-kp@example.test')`,
      [OWNER],
    );
    // Every provider shape that exists before this change.
    await insertProvider('P-api', 'api_key', 'openai_compatible', null);
    await insertProvider('P-custom', 'custom', 'openai_compatible', null);
    await insertProvider('P-local', 'local', 'openai_compatible', null);
    await insertProvider('P-pasted', 'subscription', 'openai_compatible', null);
    await insertProvider('P-oauth', 'subscription', 'anthropic_compatible', 'claude');

    const colsBefore = await columnsOf();
    const rowsBefore = await providerRows();
    expect(rowsBefore).toHaveLength(5);

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    // The column: text, nullable, no default (so no row is rewritten).
    const col = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'provider' AND column_name = 'key_preset'`,
    );
    expect(col.rows).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);
    // Later migrations add their own provider columns (add-subscription-usage-history:
    // `check_plan_usage`; add-dismissible-terms-risk: `terms_risk_acknowledged_at`;
    // stop-pricing-subscriptions: `billing_mode`); they are not this migration's to judge.
    const LATER = ['check_plan_usage', 'terms_risk_acknowledged_at', 'billing_mode'];
    expect((await columnsOf()).filter((c) => !LATER.includes(c))).toEqual(
      [...colsBefore, 'key_preset'].sort(),
    );

    // Every pre-existing row reads NULL and EVERY other value is untouched.
    const rowsAfter = await providerRows();
    expect(rowsAfter).toHaveLength(5);
    for (const r of rowsAfter) expect(r['key_preset']).toBeNull();
    expect(
      rowsAfter.map(
        ({
          key_preset: _keyPreset,
          check_plan_usage: _checkPlanUsage,
          terms_risk_acknowledged_at: _termsRisk,
          billing_mode: _billingMode,
          ...rest
        }) => rest,
      ),
    ).toEqual(rowsBefore);
    expect(rowsAfter.find((r) => r['id'] === 'P-oauth')).toMatchObject({ oauth_preset: 'claude' });
  }, 120_000);

  it('the database rejects both markers on one row, and a marker on a non-subscription row', async () => {
    const reject = (p: Promise<unknown>, constraint: string) =>
      expect(p).rejects.toMatchObject({ code: '23514', constraint });

    // Both markers on a subscription row: only the exclusivity CHECK is violated.
    await reject(
      insertProvider('R-both', 'subscription', 'openai_compatible', 'claude', 'kimi-code'),
      'provider_key_preset_exclusive',
    );
    // A key preset on any non-subscription kind: only the kind CHECK is violated.
    for (const kind of ['api_key', 'custom', 'local']) {
      await reject(
        insertProvider(`R-${kind}`, kind, 'openai_compatible', null, 'kimi-code'),
        'provider_key_preset_subscription',
      );
    }
    expect((await pool.query(`SELECT 1 FROM provider WHERE id LIKE 'R-%'`)).rowCount).toBe(0);

    // The coherent shapes land: a key-preset subscription row, and the existing
    // OAuth-only and unmarked shapes.
    await insertProvider('K-key', 'subscription', 'openai_compatible', null, 'kimi-code');
    await insertProvider('K-oauth', 'subscription', 'anthropic_compatible', 'claude');
    const landed = await pool.query<{ id: string; key_preset: string | null }>(
      `SELECT id, key_preset FROM provider WHERE id LIKE 'K-%' ORDER BY id`,
    );
    expect(landed.rows).toEqual([
      { id: 'K-key', key_preset: 'kimi-code' },
      { id: 'K-oauth', key_preset: null },
    ]);

    // An UPDATE cannot reach an incoherent state either.
    await reject(
      pool.query(`UPDATE provider SET oauth_preset = 'claude' WHERE id = 'K-key'`),
      'provider_key_preset_exclusive',
    );
    await reject(
      pool.query(`UPDATE provider SET kind = 'api_key' WHERE id = 'K-key'`),
      'provider_key_preset_subscription',
    );
    await reject(
      pool.query(`UPDATE provider SET key_preset = 'kimi-code' WHERE id = 'P-api'`),
      'provider_key_preset_subscription',
    );
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols = await columnsOf();
    const rowsBefore = await providerRows();
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    expect(await columnsOf()).toEqual(cols);
    expect(await providerRows()).toEqual(rowsBefore);
    const checks = await pool.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
       WHERE conname IN ('provider_key_preset_exclusive', 'provider_key_preset_subscription')
       ORDER BY conname`,
    );
    expect(checks.rows.map((r) => r.conname)).toEqual([
      'provider_key_preset_exclusive',
      'provider_key_preset_subscription',
    ]); // exactly one each, not re-added
  }, 60_000);
});

/** add-subscription-usage-history (migration 0046): the additive `plan_usage_sample` table and
 * the defaulted `provider.check_plan_usage` column. Same two-step shape as the key_preset suite:
 * everything BEFORE the migration, a seed of every provider shape, then the rest. */
describe('plan_usage_sample + provider.check_plan_usage migration (database-schema, add-subscription-usage-history)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_pu_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-pu';

  /** The migrations folder truncated just before the check_plan_usage migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes('ADD COLUMN "check_plan_usage"'),
    );
    if (at < 0) throw new Error('check_plan_usage migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-pu-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const providerColumns = async (): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'provider' ORDER BY column_name`,
      )
    ).rows.map((r) => r.column_name);
  const tableExists = async (name: string): Promise<boolean> =>
    (
      await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = $1`,
        [name],
      )
    ).rows[0]!.n === 1;
  const providerRows = async (): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM provider ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;
  const insertSample = (
    providerId: string,
    usedPercent: number | null,
    observedAt: string,
    windowKey = 'account:5h',
  ): Promise<unknown> =>
    pool.query(
      `INSERT INTO plan_usage_sample (id, provider_id, window_key, used_percent, reset_at, observed_at)
       VALUES (gen_random_uuid()::text, $1, $2, $3, NULL, $4)`,
      [providerId, windowKey, usedPercent, observedAt],
    );

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('creates an empty table and a defaulted column without touching a pre-existing row', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    expect(await tableExists('plan_usage_sample')).toBe(false); // the "before" world
    expect(await providerColumns()).not.toContain('check_plan_usage');

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-pu@example.test')`,
      [OWNER],
    );
    // Every provider shape that exists before this change.
    const shapes: Array<[string, string, string, string | null, string | null]> = [
      ['P-api', 'api_key', 'openai_compatible', null, null],
      ['P-custom', 'custom', 'openai_compatible', null, null],
      ['P-local', 'local', 'openai_compatible', null, null],
      ['P-pasted', 'subscription', 'openai_compatible', null, null],
      ['P-claude', 'subscription', 'anthropic_compatible', 'claude', null],
      ['P-chatgpt', 'subscription', 'openai_responses', 'chatgpt', null],
      ['P-kimi', 'subscription', 'openai_compatible', null, 'kimi-code'],
    ];
    for (const [id, kind, protocol, oauthPreset, keyPreset] of shapes) {
      await pool.query(
        `INSERT INTO provider (id, owner_user_id, name, kind, protocol, oauth_preset, key_preset,
                               imitate_client_identity)
         VALUES ($1, $2, $1, $3, $4, $5, $6, $7)`,
        [id, OWNER, kind, protocol, oauthPreset, keyPreset, keyPreset !== null],
      );
    }
    const colsBefore = await providerColumns();
    const rowsBefore = await providerRows();
    expect(rowsBefore).toHaveLength(shapes.length);

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    // The column: boolean, NOT NULL, default true; every existing row reads true.
    const col = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'provider' AND column_name = 'check_plan_usage'`,
    );
    expect(col.rows).toEqual([{ data_type: 'boolean', is_nullable: 'NO', column_default: 'true' }]);
    // Later migrations add their own provider columns (add-dismissible-terms-risk:
    // `terms_risk_acknowledged_at`; stop-pricing-subscriptions: `billing_mode`); they are not this
    // migration's to judge.
    const LATER = ['terms_risk_acknowledged_at', 'billing_mode'];
    expect((await providerColumns()).filter((c) => !LATER.includes(c))).toEqual(
      [...colsBefore, 'check_plan_usage'].sort(),
    );
    const rowsAfter = await providerRows();
    expect(rowsAfter).toHaveLength(shapes.length);
    for (const r of rowsAfter) expect(r['check_plan_usage']).toBe(true);
    expect(
      rowsAfter.map(
        ({
          check_plan_usage: _c,
          terms_risk_acknowledged_at: _t,
          billing_mode: _billingMode,
          ...rest
        }) => rest,
      ),
    ).toEqual(rowsBefore);

    // The table exists, empty, with exactly the documented columns.
    expect(await tableExists('plan_usage_sample')).toBe(true);
    expect(
      (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM plan_usage_sample`)).rows[0]!
        .n,
    ).toBe(0);
    const sampleCols = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_name = 'plan_usage_sample' ORDER BY column_name`,
    );
    expect(sampleCols.rows).toEqual([
      { column_name: 'id', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'observed_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
      { column_name: 'provider_id', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'reset_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
      { column_name: 'used_percent', data_type: 'numeric', is_nullable: 'YES' },
      { column_name: 'window_key', data_type: 'text', is_nullable: 'NO' },
    ]);
  }, 120_000);

  it('the database refuses an out-of-range percent, skips a duplicate on conflict, and cascades a delete', async () => {
    const reject = (p: Promise<unknown>, code: string, constraint: string) =>
      expect(p).rejects.toMatchObject({ code, constraint });
    const at = '2026-11-09T10:05:00.000Z';

    await reject(
      insertSample('P-claude', 101, at),
      '23514',
      'plan_usage_sample_used_percent_range',
    );
    await reject(insertSample('P-claude', -1, at), '23514', 'plan_usage_sample_used_percent_range');
    await insertSample('P-claude', 0, at);
    await insertSample('P-claude', 100, '2026-11-09T10:20:00.000Z');
    await insertSample('P-claude', null, '2026-11-09T10:35:00.000Z'); // unknown stays null

    // The same (provider, window, observation) twice: a plain insert is a unique violation, and
    // the sampler's conflict clause skips it without error.
    await reject(insertSample('P-claude', 5, at), '23505', 'plan_usage_sample_observation_uniq');
    const skipped = await pool.query(
      `INSERT INTO plan_usage_sample (id, provider_id, window_key, used_percent, observed_at)
       VALUES (gen_random_uuid()::text, 'P-claude', 'account:5h', 5, $1)
       ON CONFLICT (provider_id, window_key, observed_at) DO NOTHING`,
      [at],
    );
    expect(skipped.rowCount).toBe(0);
    // Another window at the same instant is its own sample.
    await insertSample('P-claude', 7, at, 'account:weekly');
    const kept = await pool.query<{ window_key: string; used_percent: string | null }>(
      `SELECT window_key, used_percent FROM plan_usage_sample WHERE provider_id = 'P-claude'
       ORDER BY observed_at, window_key`,
    );
    expect(kept.rows).toEqual([
      { window_key: 'account:5h', used_percent: '0.00' },
      { window_key: 'account:weekly', used_percent: '7.00' },
      { window_key: 'account:5h', used_percent: '100.00' },
      { window_key: 'account:5h', used_percent: null },
    ]);

    // A sample of a provider that does not exist is refused by the foreign key.
    await reject(
      insertSample('P-missing', 5, at),
      '23503',
      'plan_usage_sample_provider_id_provider_id_fk',
    );

    // Deleting the provider deletes its samples in the same statement.
    await insertSample('P-kimi', 40, at);
    await pool.query(`DELETE FROM provider WHERE id = 'P-claude'`);
    const left = await pool.query<{ provider_id: string }>(
      `SELECT provider_id FROM plan_usage_sample ORDER BY provider_id`,
    );
    expect(left.rows).toEqual([{ provider_id: 'P-kimi' }]);
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols = await providerColumns();
    const rowsBefore = await providerRows();
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    expect(await providerColumns()).toEqual(cols);
    expect(await providerRows()).toEqual(rowsBefore);
    const indexes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'plan_usage_sample' ORDER BY indexname`,
    );
    expect(indexes.rows.map((r) => r.indexname)).toEqual([
      'plan_usage_sample_observation_uniq',
      'plan_usage_sample_observed_idx',
      'plan_usage_sample_pkey',
      'plan_usage_sample_provider_observed_idx',
    ]);
  }, 60_000);
});

/** add-dismissible-terms-risk (migration 0047): the nullable `provider.terms_risk_acknowledged_at`
 * column (database-schema "The terms-risk acknowledgment is an additive, nullable provider
 * column"). Same two-step shape: everything BEFORE the migration, a seed of every provider shape,
 * then the rest. */
describe('provider.terms_risk_acknowledged_at migration (database-schema, add-dismissible-terms-risk)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_tr_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-tr';
  const COLUMN = 'terms_risk_acknowledged_at';

  /** The migrations folder truncated just before the terms_risk_acknowledged_at migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(`ADD COLUMN "${COLUMN}"`),
    );
    if (at < 0) throw new Error(`${COLUMN} migration not found in the journal`);
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-tr-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const providerColumns = async (): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'provider' ORDER BY column_name`,
      )
    ).rows.map((r) => r.column_name);
  const providerRows = async (): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM provider ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('existing providers start unacknowledged: a nullable column, no row or other value touched', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    expect(await providerColumns()).not.toContain(COLUMN); // the "before" world

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-tr@example.test')`,
      [OWNER],
    );
    // Every provider shape that exists before this change.
    const shapes: Array<[string, string, string, string | null, string | null]> = [
      ['P-api', 'api_key', 'openai_compatible', null, null],
      ['P-custom', 'custom', 'openai_compatible', null, null],
      ['P-local', 'local', 'openai_compatible', null, null],
      ['P-pasted', 'subscription', 'openai_compatible', null, null],
      ['P-claude', 'subscription', 'anthropic_compatible', 'claude', null],
      ['P-chatgpt', 'subscription', 'openai_responses', 'chatgpt', null],
      ['P-zai', 'subscription', 'openai_compatible', null, 'zai-coding'],
    ];
    for (const [id, kind, protocol, oauthPreset, keyPreset] of shapes) {
      await pool.query(
        `INSERT INTO provider (id, owner_user_id, name, kind, protocol, oauth_preset, key_preset,
                               check_plan_usage)
         VALUES ($1, $2, $1, $3, $4, $5, $6, $7)`,
        [id, OWNER, kind, protocol, oauthPreset, keyPreset, id !== 'P-claude'],
      );
    }
    const colsBefore = await providerColumns();
    const rowsBefore = await providerRows();
    expect(rowsBefore).toHaveLength(shapes.length);

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    // The column: timestamptz, nullable, no default (so no row is rewritten).
    const col = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'provider' AND column_name = $1`,
      [COLUMN],
    );
    expect(col.rows).toEqual([
      { data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null },
    ]);
    // Later migrations add their own provider columns (stop-pricing-subscriptions:
    // `billing_mode`); they are not this migration's to judge.
    const LATER = ['billing_mode'];
    expect((await providerColumns()).filter((c) => !LATER.includes(c))).toEqual(
      [...colsBefore, COLUMN].sort(),
    );
    const rowsAfter = await providerRows();
    expect(rowsAfter).toHaveLength(shapes.length);
    for (const r of rowsAfter) expect(r[COLUMN]).toBeNull();
    expect(rowsAfter.map(({ [COLUMN]: _t, billing_mode: _billingMode, ...rest }) => rest)).toEqual(
      rowsBefore,
    );
  }, 120_000);

  it('deleting a provider deletes its acknowledgment; a later provider starts at NULL', async () => {
    await pool.query(`UPDATE provider SET ${COLUMN} = now() WHERE id = 'P-zai'`);
    await pool.query(`DELETE FROM provider WHERE id = 'P-zai'`);
    await pool.query(
      `INSERT INTO provider (id, owner_user_id, name, kind, protocol, key_preset)
       VALUES ('P-zai-2', $1, 'P-zai-2', 'subscription', 'openai_compatible', 'zai-coding')`,
      [OWNER],
    );
    const rows = await pool.query<{ id: string; at: Date | null }>(
      `SELECT id, ${COLUMN} AS at FROM provider WHERE id LIKE 'P-zai%' ORDER BY id`,
    );
    expect(rows.rows).toEqual([{ id: 'P-zai-2', at: null }]);
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols = await providerColumns();
    const rowsBefore = await providerRows();
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    expect(await providerColumns()).toEqual(cols);
    expect(await providerRows()).toEqual(rowsBefore);
  }, 60_000);
});

describe('provider.billing_mode migration (database-schema, stop-pricing-subscriptions)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_bm_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  let appliedDir: string;
  const OWNER = 'u-mig-bm';
  const COLUMN = 'billing_mode';
  const ADD_COLUMN = `ADD COLUMN "${COLUMN}"`;

  const journalOf = (): { entries: { tag: string }[] } =>
    JSON.parse(readFileSync(join(resolveMigrationsFolder(), 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
  /** A migrations folder holding the journal PREFIX `[0, upto)` — `upto` exclusive. The
   * before/after comparison applies the prefix ending IMMEDIATELY AFTER this change's own
   * migration, so a later change's legitimately appended migration (which may alter the
   * provider or ledger schema) can never perturb what this migration is compared for. */
  function prefixFolder(upto: number): string {
    const full = resolveMigrationsFolder();
    const journal = journalOf();
    const entries = journal.entries.slice(0, upto);
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-bm-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const e of entries) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }
  /** The index just past this change's own migration. */
  const afterBillingMode = (): number => {
    const full = resolveMigrationsFolder();
    const at = journalOf().entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(ADD_COLUMN),
    );
    if (at < 0) throw new Error(`${COLUMN} migration not found in the journal`);
    return at + 1;
  };
  /** The migrations folder truncated just before the billing_mode migration. */
  const partialFolder = (): string => prefixFolder(afterBillingMode() - 1);

  const providerColumns = async (): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'provider' ORDER BY column_name`,
      )
    ).rows.map((r) => r.column_name);
  const rowsOf = async (table: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const providerConstraints = async (): Promise<string[]> =>
    (
      await pool.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conrelid = 'provider'::regclass ORDER BY conname`,
      )
    ).rows.map((r) => r.def);
  /** The physical file behind the table: a table REWRITE gives it a new one, a metadata-only
   * `ADD COLUMN` with a constant default does not. */
  const providerRelfilenode = async (): Promise<string> =>
    (
      await pool.query<{ f: string }>(
        `SELECT relfilenode::text AS f FROM pg_class WHERE oid = 'provider'::regclass`,
      )
    ).rows[0]!.f;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    partialDir = partialFolder();
    appliedDir = prefixFolder(afterBillingMode());
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    for (const dir of [partialDir, appliedDir]) {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is exactly one ADD COLUMN with a constant default and NOT NULL, and the journal lists it', () => {
    const full = resolveMigrationsFolder();
    const entries = journalOf().entries;
    const tag = entries.find((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(ADD_COLUMN),
    )?.tag;
    expect(tag).toBeDefined();
    // The entry is in the journal and in order after everything before it — NOT that it is the
    // last entry ever: a later change legitimately appends migrations, and pinning the tail
    // position would fail this change's own guard for a valid successor.
    const at = entries.findIndex((e) => e.tag === tag);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(entries.length).toBeGreaterThan(at);
    const statements = readFileSync(join(full, `${tag!}.sql`), 'utf8')
      .split('--> statement-breakpoint')
      .map((q) => q.trim())
      .filter((q) => q.length > 0);
    expect(statements).toEqual([
      `ALTER TABLE "provider" ADD COLUMN "billing_mode" text DEFAULT 'per_token' NOT NULL;`,
    ]);
  });

  it('existing providers of every kind read per_token: a defaulted NOT NULL column, no row, ledger or table file touched', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    expect(await providerColumns()).not.toContain(COLUMN); // the "before" world

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-bm@example.test')`,
      [OWNER],
    );
    // Every provider shape that exists before this change.
    const shapes: Array<[string, string, string, string | null, string | null]> = [
      ['P-api', 'api_key', 'openai_compatible', null, null],
      ['P-custom', 'custom', 'openai_compatible', null, null],
      ['P-local', 'local', 'openai_compatible', null, null],
      ['P-pasted', 'subscription', 'openai_compatible', null, null],
      ['P-claude', 'subscription', 'anthropic_compatible', 'claude', null],
      ['P-chatgpt', 'subscription', 'openai_responses', 'chatgpt', null],
      ['P-zai', 'subscription', 'openai_compatible', null, 'zai-coding'],
    ];
    for (const [id, kind, protocol, oauthPreset, keyPreset] of shapes) {
      await pool.query(
        `INSERT INTO provider (id, owner_user_id, name, kind, protocol, oauth_preset, key_preset)
         VALUES ($1, $2, $1, $3, $4, $5, $6)`,
        [id, OWNER, kind, protocol, oauthPreset, keyPreset],
      );
    }
    // A recorded request, its attempt and a catalog row: none of them may move (invariant 4, no backfill).
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          usage_estimated, cost, billed, duration_ms, status, escalated, provider_kind,
          price_source, input_price_snapshot, output_price_snapshot)
       VALUES ('L-sub', $1, 'default', 'default tier', 100, 4, false, 0.0004, true, 1240,
               'success', false, 'subscription', 'bundled', 3, 15)`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
          cost, status, usage_estimated, provider_kind, price_source)
       VALUES ('A-sub', 'L-sub', $1, 0, 10, 4, 0.0003, 'success', false, 'subscription', 'bundled')`,
      [OWNER],
    );
    // The legacy NULL-cost subscription row and attempt too (stop-pricing-subscriptions task 1.6):
    // nothing could be priced, so cost, source and snapshots are NULL, and a migration must neither
    // fill them with the included zero nor with a catalog figure.
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          usage_estimated, billed, duration_ms, status, escalated, provider_kind)
       VALUES ('L-sub-null', $1, 'default', 'default tier', 100, 4, false, true, 900,
               'success', false, 'subscription')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
          status, usage_estimated, provider_kind)
       VALUES ('A-sub-null', 'L-sub-null', $1, 0, 10, 4, 'success', false, 'subscription')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO model_price (id, model_key, input_price_per_1m, output_price_per_1m, source,
                                valid_from)
       VALUES ('V-1', 'openai:gpt-mig', 3, 15, 'bundled', now())`,
    );
    const colsBefore = await providerColumns();
    const rowsBefore = await rowsOf('provider');
    const ledgerBefore = {
      log: await rowsOf('request_log'),
      attempt: await rowsOf('request_attempt'),
      price: await rowsOf('model_price'),
    };
    const constraintsBefore = await providerConstraints();
    const fileBefore = await providerRelfilenode();
    expect(rowsBefore).toHaveLength(shapes.length);

    // The journal prefix ending IMMEDIATELY AFTER this migration — not the whole journal, which
    // would also apply every later change's migrations and could no longer isolate this one.
    await migrate(drizzle(pool), { migrationsFolder: appliedDir });

    // The column: text, NOT NULL, default 'per_token'; every existing row reads per_token.
    const col = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'provider' AND column_name = $1`,
      [COLUMN],
    );
    expect(col.rows).toEqual([
      { data_type: 'text', is_nullable: 'NO', column_default: "'per_token'::text" },
    ]);
    expect(await providerColumns()).toEqual([...colsBefore, COLUMN].sort());
    const rowsAfter = await rowsOf('provider');
    expect(rowsAfter).toHaveLength(shapes.length);
    for (const r of rowsAfter) expect(r[COLUMN]).toBe('per_token');
    expect(rowsAfter.map(({ [COLUMN]: _mode, ...rest }) => rest)).toEqual(rowsBefore);
    // No ledger or catalog value moved, no constraint was added, and the table was not rewritten.
    // Non-vacuity: both legacy subscription shapes are in the compared ledger, each in both tables.
    expect(ledgerBefore.log.map((r) => [r.id, r.cost, r.price_source])).toEqual([
      ['L-sub', 0.0004, 'bundled'],
      ['L-sub-null', null, null],
    ]);
    expect(ledgerBefore.attempt.map((r) => [r.id, r.cost, r.price_source])).toEqual([
      ['A-sub', 0.0003, 'bundled'],
      ['A-sub-null', null, null],
    ]);
    expect({
      log: await rowsOf('request_log'),
      attempt: await rowsOf('request_attempt'),
      price: await rowsOf('model_price'),
    }).toEqual(ledgerBefore);
    expect(await providerConstraints()).toEqual(constraintsBefore);
    expect(await providerRelfilenode()).toBe(fileBefore);

    // Then bring the database up to the WHOLE journal, so the tests below (which exercise the
    // live schema, not this one migration) see the same world a booted app does.
    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });
  }, 120_000);

  it('the database does not enforce the three values, and an older image that omits the column writes per_token', async () => {
    // Validation belongs to the API (the max_tokens_spelling precedent): a value outside the
    // set is stored as is, and the resolver reads any unrecognised string as per_token.
    await pool.query(
      `INSERT INTO provider (id, owner_user_id, name, kind, protocol, billing_mode)
       VALUES ('P-odd', $1, 'P-odd', 'custom', 'openai_compatible', 'bogus')`,
      [OWNER],
    );
    // An INSERT that never names the column (the previous image) succeeds and reads per_token.
    await pool.query(
      `INSERT INTO provider (id, owner_user_id, name, kind, protocol)
       VALUES ('P-old-image', $1, 'P-old-image', 'custom', 'openai_compatible')`,
      [OWNER],
    );
    const rows = await pool.query<{ id: string; mode: string }>(
      `SELECT id, ${COLUMN} AS mode FROM provider WHERE id IN ('P-odd', 'P-old-image') ORDER BY id`,
    );
    expect(rows.rows).toEqual([
      { id: 'P-odd', mode: 'bogus' },
      { id: 'P-old-image', mode: 'per_token' },
    ]);
    // NOT NULL is the one thing the database does hold: a fourth state cannot be NULL.
    await expect(
      pool.query(`UPDATE provider SET ${COLUMN} = NULL WHERE id = 'P-old-image'`),
    ).rejects.toThrow(/null value/i);
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols = await providerColumns();
    const rowsBefore = await rowsOf('provider');
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    expect(await providerColumns()).toEqual(cols);
    expect(await rowsOf('provider')).toEqual(rowsBefore);
  }, 60_000);
});

describe('request_log.route_legs migration (database-schema, record-route-legs)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_rl_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-rl';
  const COLUMN = 'route_legs';

  /** The migrations folder truncated just before the route_legs migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(`ADD COLUMN "${COLUMN}"`),
    );
    if (at < 0) throw new Error(`${COLUMN} migration not found in the journal`);
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-rl-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const columnsOf = async (table: string): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
        [table],
      )
    ).rows.map((r) => r.column_name);
  const rowsOf = async (table: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('existing request rows read null: a nullable jsonb column, no row or other value touched', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    expect(await columnsOf('request_log')).not.toContain(COLUMN); // the "before" world

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-route-legs@example.test')`,
      [OWNER],
    );
    // Legacy rows of every shape the column will later describe, including a cancelled
    // row and an error row that recorded a failure trail.
    const legacy = (id: string, status: string, trail: unknown[] | null): Promise<unknown> =>
      pool.query(
        `INSERT INTO request_log
           (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
            usage_estimated, cost, billed, duration_ms, status, escalated, attempt_failures)
         VALUES ($1, $2, 'cascade', 'cascade: escalated cheap→default (q=0.00)', 100, 4,
                 false, 0.0004, true, 30123, $3, $4, $5)`,
        [id, OWNER, status, status !== 'cancelled', trail === null ? null : JSON.stringify(trail)],
      );
    await legacy('L-ok', 'success', null);
    await legacy('L-err', 'error', [
      { index: 0, providerId: 'p', model: 'm', kind: 'unavailable', dispatched: true },
    ]);
    await legacy('L-cancel', 'cancelled', null);
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
          cost, status, usage_estimated)
       VALUES ('A-1', 'L-ok', $1, 0, 10, 4, 0.0003, 'success', false)`,
      [OWNER],
    );

    const logColsBefore = await columnsOf('request_log');
    const attemptColsBefore = await columnsOf('request_attempt');
    const logBefore = await rowsOf('request_log');
    const attemptBefore = await rowsOf('request_attempt');
    expect(logBefore).toHaveLength(3);

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    // jsonb, nullable, no default: no row is rewritten, and an older writer that never
    // names the column stores NULL.
    const col = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'request_log' AND column_name = $1`,
      [COLUMN],
    );
    expect(col.rows).toEqual([{ data_type: 'jsonb', is_nullable: 'YES', column_default: null }]);
    // Columns a LATER migration adds to request_log (the folder is migrated in full).
    const LATER = ['committed_ms', ...LATER_LEDGER_COLUMNS];
    expect((await columnsOf('request_log')).filter((c) => !LATER.includes(c))).toEqual(
      [...logColsBefore, COLUMN].sort(),
    );

    // No CHECK reads it and no index carries it (design D1: the writer keeps its shape).
    const checks = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       WHERE t.relname = 'request_log' AND c.contype = 'c'`,
    );
    expect(checks.rows.filter((r) => r.def.includes(COLUMN))).toEqual([]);
    const indexes = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'request_log'`,
    );
    expect(indexes.rows.filter((r) => r.indexdef.includes(COLUMN))).toEqual([]);

    // Every legacy row reads NULL, nothing is rebuilt from its reason or trail, and
    // every other value is untouched.
    const finishColumn = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'request_log' AND column_name = 'finish_reason'`,
    );
    expect(finishColumn.rows).toEqual([
      { data_type: 'text', is_nullable: 'YES', column_default: null },
    ]);
    const logAfter = await rowsOf('request_log');
    for (const r of logAfter) expect(r[COLUMN]).toBeNull();
    expect(
      logAfter.map(({ [COLUMN]: _legs, committed_ms: _committed, ...rest }) =>
        withoutLaterLedger(rest),
      ),
    ).toEqual(logBefore);

    // request_attempt, the spend ledger, is unchanged: same columns, same row.
    expect(
      (await columnsOf('request_attempt')).filter((c) => !LATER_LEDGER_COLUMNS.includes(c)),
    ).toEqual(attemptColsBefore);
    expect((await rowsOf('request_attempt')).map(withoutLaterLedger)).toEqual(attemptBefore);

    // A row written by this version stores a route record verbatim.
    const legs = [{ leg: 'primary', end: 'served', endedMs: 12, servedIndex: 0 }];
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          usage_estimated, cost, billed, duration_ms, status, route_legs)
       VALUES ('L-new', $1, 'default', 'default tier', 1, 1, false, 0, true, 20, 'success', $2)`,
      [OWNER, JSON.stringify(legs)],
    );
    const fresh = await pool.query(`SELECT route_legs FROM request_log WHERE id = 'L-new'`);
    expect(fresh.rows[0]!.route_legs).toEqual(legs);
  }, 120_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols = await columnsOf('request_log');
    const rowsBefore = await rowsOf('request_log');
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    expect(await columnsOf('request_log')).toEqual(cols);
    expect(await rowsOf('request_log')).toEqual(rowsBefore);
  }, 60_000);
});

describe('request_log.committed_ms migration (database-schema, record-commit-time)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_cm_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-cm';
  const COLUMN = 'committed_ms';

  /** The migrations folder truncated just before the committed_ms migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(`ADD COLUMN "${COLUMN}"`),
    );
    if (at < 0) throw new Error(`${COLUMN} migration not found in the journal`);
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-cm-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const columnsOf = async (table: string): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
        [table],
      )
    ).rows.map((r) => r.column_name);
  const rowsOf = async (table: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('existing request rows read null: a nullable integer column, no row or other value touched', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    expect(await columnsOf('request_log')).not.toContain(COLUMN); // the "before" world

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-committed-ms@example.test')`,
      [OWNER],
    );
    // Legacy rows of every status, including a streamed row whose route record holds a
    // served leg's `endedMs` (its commit instant, approximately): nothing may be copied
    // from it (design D4 — never backfilled).
    const legacy = (
      id: string,
      status: string,
      legs: unknown[] | null,
      trail: unknown[] | null,
    ): Promise<unknown> =>
      pool.query(
        `INSERT INTO request_log
           (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
            usage_estimated, cost, billed, duration_ms, status, escalated, attempt_failures,
            route_legs)
         VALUES ($1, $2, 'default', 'default tier', 100, 4, false, 0.0004, true, 1240, $3,
                 false, $4, $5)`,
        [
          id,
          OWNER,
          status,
          trail === null ? null : JSON.stringify(trail),
          legs === null ? null : JSON.stringify(legs),
        ],
      );
    await legacy(
      'L-ok',
      'success',
      [{ leg: 'primary', end: 'served', endedMs: 412, servedIndex: 0 }],
      null,
    );
    await legacy(
      'L-err',
      'error',
      [{ leg: 'primary', end: 'exhausted', endedMs: 900 }],
      [{ index: 0, providerId: 'p', model: 'm', kind: 'unavailable', dispatched: true }],
    );
    await legacy('L-cancel', 'cancelled', null, null);
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
          cost, status, usage_estimated)
       VALUES ('A-1', 'L-ok', $1, 0, 10, 4, 0.0003, 'success', false)`,
      [OWNER],
    );

    const logColsBefore = await columnsOf('request_log');
    const attemptColsBefore = await columnsOf('request_attempt');
    const logBefore = await rowsOf('request_log');
    const attemptBefore = await rowsOf('request_attempt');
    expect(logBefore).toHaveLength(3);

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    // integer, nullable, no default: no row is rewritten, and an older writer that never
    // names the column stores NULL.
    const col = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'request_log' AND column_name = $1`,
      [COLUMN],
    );
    expect(col.rows).toEqual([{ data_type: 'integer', is_nullable: 'YES', column_default: null }]);
    // Columns a LATER migration adds to request_log (the folder is migrated in full).
    const LATER = LATER_LEDGER_COLUMNS;
    expect((await columnsOf('request_log')).filter((c) => !LATER.includes(c))).toEqual(
      [...logColsBefore, COLUMN].sort(),
    );

    // No CHECK reads it and no index carries it (design D3: the writer keeps its shape).
    const checks = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       WHERE t.relname = 'request_log' AND c.contype = 'c'`,
    );
    expect(checks.rows.filter((r) => r.def.includes(COLUMN))).toEqual([]);
    const indexes = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'request_log'`,
    );
    expect(indexes.rows.filter((r) => r.indexdef.includes(COLUMN))).toEqual([]);

    // Every legacy row reads NULL — the served leg's endedMs is NOT copied in — and
    // every other value is untouched.
    const logAfter = await rowsOf('request_log');
    for (const r of logAfter) expect(r[COLUMN]).toBeNull();
    expect(logAfter.map(({ [COLUMN]: _committed, ...rest }) => withoutLaterLedger(rest))).toEqual(
      logBefore,
    );

    // request_attempt, the spend ledger, is unchanged: same columns, same row.
    expect(
      (await columnsOf('request_attempt')).filter((c) => !LATER_LEDGER_COLUMNS.includes(c)),
    ).toEqual(attemptColsBefore);
    expect((await rowsOf('request_attempt')).map(withoutLaterLedger)).toEqual(attemptBefore);

    // A row written by this version stores its commit time verbatim.
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          usage_estimated, cost, billed, duration_ms, status, committed_ms)
       VALUES ('L-new', $1, 'default', 'default tier', 1, 1, false, 0, true, 1240, 'success', 412)`,
      [OWNER],
    );
    const fresh = await pool.query(`SELECT committed_ms FROM request_log WHERE id = 'L-new'`);
    expect(fresh.rows[0]!.committed_ms).toBe(412);
  }, 120_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols = await columnsOf('request_log');
    const rowsBefore = await rowsOf('request_log');
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    expect(await columnsOf('request_log')).toEqual(cols);
    expect(await rowsOf('request_log')).toEqual(rowsBefore);
  }, 60_000);
});

describe('request_log.client_tag migration (database-schema, add-request-id-echo-and-tag)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_tag_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-tag';
  const COLUMN = 'client_tag';

  /** The migrations folder truncated just before the client_tag migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(`ADD COLUMN "${COLUMN}"`),
    );
    if (at < 0) throw new Error(`${COLUMN} migration not found in the journal`);
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-tag-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const columnsOf = async (table: string): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
        [table],
      )
    ).rows.map((r) => r.column_name);
  const rowsOf = async (table: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('adds one nullable text column; existing rows of every status read null and are untouched', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    expect(await columnsOf('request_log')).not.toContain(COLUMN); // the "before" world

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-client-tag@example.test')`,
      [OWNER],
    );
    for (const status of ['success', 'fallback', 'error', 'cancelled']) {
      await pool.query(
        `INSERT INTO request_log
           (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
            usage_estimated, cost, price_source, input_price_snapshot, duration_ms, status)
         VALUES ($1, $2, 'default', 'default tier', 100, 4, false, 0.0004, 'model', 2, 12, $3)`,
        [`T-${status}`, OWNER, status],
      );
    }
    const logColsBefore = await columnsOf('request_log');
    const attemptColsBefore = await columnsOf('request_attempt');
    const jobColsBefore = await columnsOf('batch_job');
    const logBefore = await rowsOf('request_log');

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    const col = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'request_log' AND column_name = $1`,
      [COLUMN],
    );
    expect(col.rows).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);
    expect(
      (await columnsOf('request_log')).filter(
        (name) => name !== 'thinking_trace' && name !== 'finish_reason',
      ),
    ).toEqual([...logColsBefore, COLUMN].sort());
    const traceColumn = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'request_log' AND column_name = 'thinking_trace'`,
    );
    expect(traceColumn.rows).toEqual([
      { data_type: 'jsonb', is_nullable: 'YES', column_default: null },
    ]);
    const checks = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       WHERE t.relname = 'request_log' AND c.contype = 'c'`,
    );
    expect(checks.rows.filter((r) => r.def.includes(COLUMN))).toEqual([]);
    const indexes = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'request_log'`,
    );
    expect(indexes.rows.filter((r) => r.indexdef.includes(COLUMN))).toEqual([]);

    const logAfter = await rowsOf('request_log');
    for (const r of logAfter) {
      expect(r[COLUMN]).toBeNull();
      expect(r['thinking_trace']).toBeNull();
      expect(r['finish_reason']).toBeNull();
    }
    expect(
      logAfter.map(
        ({ [COLUMN]: _tag, thinking_trace: _thinking, finish_reason: _finish, ...rest }) => rest,
      ),
    ).toEqual(logBefore);
    expect(await columnsOf('request_attempt')).toEqual(attemptColsBefore);
    expect(await columnsOf('batch_job')).toEqual(jobColsBefore);
  }, 120_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols = await columnsOf('request_log');
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    expect(await columnsOf('request_log')).toEqual(cols);
  }, 60_000);
});

/** add-batch-cache-pricing: eleven additive nullable columns across five tables and two
 * CHECKs on `model_price`. Same two-step shape as the `request_log.billed` precedent —
 * the REAL chain up to just before this migration, a seed of legacy rows in every table
 * it touches, then the rest — so "existing rows are untouched" is proven against rows
 * that genuinely predate the columns. */
describe('batch cache-pricing columns migration (database-schema, add-batch-cache-pricing)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_bcp_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-bcp';
  const MARKER = 'ADD COLUMN "cache_write_1h_price_per_1m"';

  /** Exactly the columns this migration adds, per table. */
  const ADDED: Record<string, string[]> = {
    model_price: [
      'cache_write_1h_price_per_1m',
      'batch_cache_read_price_per_1m',
      'batch_cache_write_price_per_1m',
      'batch_cache_write_1h_price_per_1m',
    ],
    model: ['listed_cache_read_price_per_1m', 'listed_cache_write_price_per_1m'],
    request_log: CACHE_1H_COLUMNS,
    request_attempt: CACHE_1H_COLUMNS,
    batch_job: ['cache_write_1h_price_snapshot'],
  };
  const TABLES = Object.keys(ADDED);
  const TYPE_OF = (column: string): string =>
    column === 'cache_write_1h_tokens' ? 'integer' : 'double precision';
  /** Columns a LATER migration adds to these tables (the folder is migrated in full).
   * A change that adds a `request_log`/`request_attempt`/`batch_job` column after this one
   * lists it here, so this describe keeps judging only its own migration. Today: the batch
   * bridge's `batch_job` columns (add-batch-bridge), its walk's (add-bridge-fallback), the
   * cache policy's (add-bridge-cache-policy), whose basis pair the ledger tables carry too, and
   * the synchronous snapshot's (add-bridge-dashboard). */
  const LATER: string[] = [
    'origin',
    'bridge_key',
    'bridge_slot',
    'requested_max_tokens',
    'bridge_delivered_at',
    'bridge_closed_at',
    'bridge_echo_unverified',
    ...BRIDGE_FALLBACK_COLUMNS.batch_job,
    ...CACHE_POLICY_COLUMNS.batch_job,
    ...SYNC_PRICE_COLUMNS,
    // add-reasoning-effort-mapping: the owner's effort levels on `model`.
    'owner_reasoning_efforts',
    ...LATER_LOG_COLUMNS,
  ];
  /** CHECKs a LATER migration adds that also read one of this migration's columns:
   * add-bridge-cache-policy requires the 1-hour rate beside a recorded basis. */
  const LATER_CHECKS: readonly string[] = ['batch_job_cache_write_1h_basis_valid'];

  /** The migrations folder truncated just before this change's migration (journal + SQL
   * files only — the migrator reads nothing else). */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(MARKER),
    );
    if (at < 0) throw new Error('batch cache-pricing migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-bcp-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const columnsOf = async (table: string): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
        [table],
      )
    ).rows.map((r) => r.column_name);
  const rowsOf = async (table: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;
  /** A row with this migration's columns (and any later ones) set aside. */
  const legacyView = (table: string, row: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(row).filter(
        ([column]) => !ADDED[table]!.includes(column) && !LATER.includes(column),
      ),
    );
  const insertPrice = (key: string, cols: Record<string, number | null> = {}): Promise<unknown> => {
    const names = Object.keys(cols);
    return pool.query(
      `INSERT INTO model_price (id, model_key, input_price_per_1m, output_price_per_1m, source,
                                valid_from${names.map((n) => `, ${n}`).join('')})
       VALUES ($1, $1, 3, 15, 'manual', now()${names.map((_, i) => `, $${String(i + 2)}`).join('')})`,
      [key, ...names.map((n) => cols[n])],
    );
  };
  const priceCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM model_price`)).rows[0]!.n;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('adds nullable columns to five tables without touching a single pre-existing row or column', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    for (const table of TABLES) {
      for (const column of ADDED[table]!) {
        expect(await columnsOf(table)).not.toContain(column); // the "before" world
      }
    }

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-bcp@example.test')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO provider (id, owner_user_id, name, kind, protocol)
       VALUES ('P-api', $1, 'P-api', 'api_key', 'anthropic_compatible')`,
      [OWNER],
    );
    // Catalog versions: one with a synchronous cache pair AND a batch pair (the exact
    // shape the new columns sit beside), one with neither.
    await pool.query(
      `INSERT INTO model_price
         (id, model_key, input_price_per_1m, output_price_per_1m, cache_read_price_per_1m,
          cache_write_price_per_1m, batch_input_price_per_1m, batch_output_price_per_1m,
          source, valid_from)
       VALUES ('MP-batch', 'anthropic:claude-sonnet-4-5', 3, 15, 0.3, 3.75, 1.5, 7.5,
               'bundled', '2026-09-21T00:00:00Z'),
              ('MP-plain', 'openai:gpt-4o', 2.5, 10, 1.25, NULL, NULL, NULL,
               'bundled', '2026-09-21T00:00:00Z')`,
    );
    // Models with and without a captured listed price.
    await pool.query(
      `INSERT INTO model (id, provider_id, external_model_id, listed_input_price_per_1m,
                          listed_output_price_per_1m, listed_is_free)
       VALUES ('M-listed', 'P-api', 'claude-x', 4, 16, false),
              ('M-bare', 'P-api', 'claude-y', NULL, NULL, NULL)`,
    );
    // A cached request already recorded: it carries cache tokens, snapshots and a cost
    // that must survive verbatim and must not gain a reconstructed 1-hour split.
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, input_price_snapshot, output_price_snapshot,
          cache_read_price_snapshot, cache_write_price_snapshot, price_version_id, price_source,
          usage_estimated, cost, billed, duration_ms, status)
       VALUES ('L-cached', $1, 'default', 'default tier', 2048, 503, 1800, 248,
               2, 10, 0.2, 2.5, 'MP-batch', 'bundled', false, 0.00796, true, 5, 'success'),
              ('L-plain', $1, 'default', 'default tier', 100, 4, NULL, NULL,
               NULL, NULL, NULL, NULL, NULL, NULL, true, NULL, true, 5, 'error')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, cache_write_price_snapshot, cost, status,
          usage_estimated)
       VALUES ('A-1', 'L-cached', $1, 0, 2048, 503, 1800, 248, 2.5, 0.00796, 'success', false)`,
      [OWNER],
    );
    // Batch jobs in every status, each with the batch snapshot a submission wrote.
    for (const status of BATCH_JOB_STATUSES) {
      await pool.query(
        `INSERT INTO batch_job
           (id, owner_user_id, agent_id, provider_id, model_id, endpoint, protocol, status,
            item_count, estimated_input_tokens, price_mode, input_price_snapshot,
            output_price_snapshot, cache_read_price_snapshot, cache_write_price_snapshot,
            price_version_id, price_source, completion_window_ms, terminal_at)
         VALUES ($1, $2, 'ag', 'P-api', 'M-listed', '/v1/messages', 'anthropic_compatible', $3,
                 4, 400, 'batch', 1, 5, NULL, NULL, 'MP-batch', 'bundled', 86400000, $4)`,
        [`J-${status}`, OWNER, status, isBatchJobTerminal(status) ? new Date() : null],
      );
    }

    const colsBefore: Record<string, string[]> = {};
    const rowsBefore: Record<string, Record<string, unknown>[]> = {};
    for (const table of TABLES) {
      colsBefore[table] = await columnsOf(table);
      rowsBefore[table] = await rowsOf(table);
    }
    expect(rowsBefore['model_price']).toHaveLength(2);
    expect(rowsBefore['model']).toHaveLength(2);
    expect(rowsBefore['request_log']).toHaveLength(2);
    expect(rowsBefore['request_attempt']).toHaveLength(1);
    expect(rowsBefore['batch_job']).toHaveLength(BATCH_JOB_STATUSES.length);

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    for (const table of TABLES) {
      // Each new column: the right type, nullable, no default (no row is rewritten, and
      // an older writer that never names it stores NULL).
      const cols = await pool.query<{
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
      }>(
        `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = ANY($2)
         ORDER BY column_name`,
        [table, ADDED[table]],
      );
      expect(cols.rows).toEqual(
        [...ADDED[table]!].sort().map((column_name) => ({
          column_name,
          data_type: TYPE_OF(column_name),
          is_nullable: 'YES',
          column_default: null,
        })),
      );
      // The table holds exactly its old columns plus these (a later migration's own
      // columns are not this one's to judge).
      expect((await columnsOf(table)).filter((c) => !LATER.includes(c))).toEqual(
        [...colsBefore[table]!, ...ADDED[table]!].sort(),
      );
      // Every pre-existing row reads NULL in each new column, and EVERY other value —
      // above all cost, the price snapshots, `billed` and `price_source` — is untouched.
      const after = await rowsOf(table);
      expect(after).toHaveLength(rowsBefore[table]!.length);
      for (const row of after) {
        for (const column of ADDED[table]!) expect(row[column]).toBeNull();
      }
      expect(after.map((row) => legacyView(table, row))).toEqual(rowsBefore[table]);
    }
    // No 1-hour split is reconstructed for a row that recorded cache writes.
    expect(
      (await pool.query(`SELECT * FROM request_log WHERE id = 'L-cached'`)).rows[0],
    ).toMatchObject({
      cache_write_tokens: 248,
      cache_write_1h_tokens: null,
      cache_write_1h_price_snapshot: null,
      cache_write_price_snapshot: 2.5,
      cost: 0.00796,
      price_source: 'bundled',
    });

    // Rows written by this version store the new columns verbatim.
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          cache_write_tokens, cache_write_1h_tokens, cache_write_1h_price_snapshot,
          usage_estimated, cost, billed, duration_ms, status)
       VALUES ('L-1h', $1, 'default', 'default tier', 10, 1, 248, 100, 4, false, 0.001, true, 5,
               'success')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
          cache_write_tokens, cache_write_1h_tokens, cache_write_1h_price_snapshot, cost, status,
          usage_estimated)
       VALUES ('A-1h', 'L-1h', $1, 0, 10, 1, 248, 100, 4, 0.001, 'success', false)`,
      [OWNER],
    );
    await pool.query(
      `UPDATE batch_job SET cache_write_1h_price_snapshot = 4 WHERE id = 'J-in_progress'`,
    );
    await pool.query(
      `UPDATE model SET listed_cache_read_price_per_1m = 0.4, listed_cache_write_price_per_1m = 5
       WHERE id = 'M-listed'`,
    );
    expect(
      (
        await pool.query(
          `SELECT cache_write_1h_tokens, cache_write_1h_price_snapshot FROM request_log
           WHERE id = 'L-1h'`,
        )
      ).rows,
    ).toEqual([{ cache_write_1h_tokens: 100, cache_write_1h_price_snapshot: 4 }]);
    expect(
      (
        await pool.query(
          `SELECT cache_write_1h_tokens, cache_write_1h_price_snapshot FROM request_attempt
           WHERE id = 'A-1h'`,
        )
      ).rows,
    ).toEqual([{ cache_write_1h_tokens: 100, cache_write_1h_price_snapshot: 4 }]);
    expect(
      (
        await pool.query(
          `SELECT cache_write_1h_price_snapshot FROM batch_job WHERE id = 'J-in_progress'`,
        )
      ).rows,
    ).toEqual([{ cache_write_1h_price_snapshot: 4 }]);
    expect(
      (
        await pool.query(
          `SELECT listed_cache_read_price_per_1m, listed_cache_write_price_per_1m FROM model
           WHERE id = 'M-listed'`,
        )
      ).rows,
    ).toEqual([{ listed_cache_read_price_per_1m: 0.4, listed_cache_write_price_per_1m: 5 }]);
  }, 120_000);

  it('the catalog rejects a negative new rate and a batch cache rate without a pair, and accepts every consistent shape', async () => {
    const reject = (p: Promise<unknown>, constraint: string) =>
      expect(p).rejects.toMatchObject({ code: '23514', constraint });
    const before = await priceCount();

    // A negative value in ANY of the four (the batch ones sit beside a pair, so the
    // non-negative rule is the only one they break).
    await reject(
      insertPrice('N-1h', { cache_write_1h_price_per_1m: -0.01 }),
      'model_price_cache_rates_nonneg',
    );
    for (const column of ADDED['model_price']!.slice(1)) {
      await reject(
        insertPrice(`N-${column}`, {
          batch_input_price_per_1m: 1,
          batch_output_price_per_1m: 5,
          [column]: -0.01,
        }),
        'model_price_cache_rates_nonneg',
      );
    }
    // A batch cache rate beside a NULL batch pair, each of the three on its own and a
    // zero among them (a free rate still needs the pair it discounts).
    for (const column of ADDED['model_price']!.slice(1)) {
      await reject(
        insertPrice(`P-${column}`, { [column]: 0.5 }),
        'model_price_batch_cache_requires_pair',
      );
    }
    await reject(
      insertPrice('P-zero', { batch_cache_read_price_per_1m: 0 }),
      'model_price_batch_cache_requires_pair',
    );
    // Rejected inserts left nothing behind.
    expect(await priceCount()).toBe(before);

    // Accepted: the catalog's existing shapes, a batch pair with all three batch cache
    // rates (Sonnet 5.5's vendored shape), with a subset, with zeros, and a 1-hour rate
    // alone with no batch pair at all.
    await insertPrice('OK-pair-only', {
      batch_input_price_per_1m: 1,
      batch_output_price_per_1m: 5,
    });
    await insertPrice('OK-all', {
      batch_input_price_per_1m: 1,
      batch_output_price_per_1m: 5,
      cache_write_1h_price_per_1m: 4,
      batch_cache_read_price_per_1m: 0.05,
      batch_cache_write_price_per_1m: 1.25,
      batch_cache_write_1h_price_per_1m: 2,
    });
    await insertPrice('OK-read-only', {
      batch_input_price_per_1m: 1.5,
      batch_output_price_per_1m: 7.5,
      batch_cache_read_price_per_1m: 0.075,
    });
    await insertPrice('OK-zeros', {
      batch_input_price_per_1m: 0,
      batch_output_price_per_1m: 0,
      cache_write_1h_price_per_1m: 0,
      batch_cache_read_price_per_1m: 0,
      batch_cache_write_price_per_1m: 0,
      batch_cache_write_1h_price_per_1m: 0,
    });
    await insertPrice('OK-1h-alone', { cache_write_1h_price_per_1m: 6 });
    expect(await priceCount()).toBe(before + 5);
    const all = await pool.query(
      `SELECT cache_write_1h_price_per_1m, batch_cache_read_price_per_1m,
              batch_cache_write_price_per_1m, batch_cache_write_1h_price_per_1m
       FROM model_price WHERE id = 'OK-all'`,
    );
    expect(all.rows).toEqual([
      {
        cache_write_1h_price_per_1m: 4,
        batch_cache_read_price_per_1m: 0.05,
        batch_cache_write_price_per_1m: 1.25,
        batch_cache_write_1h_price_per_1m: 2,
      },
    ]);
  }, 60_000);

  it('only model_price gains constraints: the other tables carry no default, CHECK or index on a new column', async () => {
    const constraintDefs = async (table: string): Promise<{ name: string; def: string }[]> =>
      (
        await pool.query<{ name: string; def: string }>(
          `SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
           JOIN pg_class t ON t.oid = c.conrelid
           WHERE t.relname = $1 AND c.contype = 'c' ORDER BY c.conname`,
          [table],
        )
      ).rows;
    const indexDefs = async (table: string): Promise<string[]> =>
      (
        await pool.query<{ indexdef: string }>(
          `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1`,
          [table],
        )
      ).rows.map((r) => r.indexdef);
    const mentions = (text: string, table: string): boolean =>
      ADDED[table]!.some((column) => text.includes(column));

    for (const table of ['model', 'request_log', 'request_attempt', 'batch_job']) {
      const defaults = await pool.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = ANY($2)
           AND (column_default IS NOT NULL OR is_nullable <> 'YES')`,
        [table, ADDED[table]],
      );
      expect(defaults.rows).toEqual([]);
      expect(
        (await constraintDefs(table)).filter(
          (c) => mentions(c.def, table) && !LATER_CHECKS.includes(c.name),
        ),
      ).toEqual([]);
      expect((await indexDefs(table)).filter((d) => mentions(d, table))).toEqual([]);
    }

    // model_price: the four columns are defaultless and nullable too, no index carries
    // one, and exactly the two new CHECKs read them.
    const priceDefaults = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'model_price' AND column_name = ANY($1)
         AND (column_default IS NOT NULL OR is_nullable <> 'YES')`,
      [ADDED['model_price']],
    );
    expect(priceDefaults.rows).toEqual([]);
    expect((await indexDefs('model_price')).filter((d) => mentions(d, 'model_price'))).toEqual([]);
    expect(
      (await constraintDefs('model_price'))
        .filter((c) => mentions(c.def, 'model_price'))
        .map((c) => c.name),
    ).toEqual(['model_price_batch_cache_requires_pair', 'model_price_cache_rates_nonneg']);
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols: Record<string, string[]> = {};
    const rows: Record<string, Record<string, unknown>[]> = {};
    for (const table of TABLES) {
      cols[table] = await columnsOf(table);
      rows[table] = await rowsOf(table);
    }
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    for (const table of TABLES) {
      expect(await columnsOf(table)).toEqual(cols[table]);
      expect(await rowsOf(table)).toEqual(rows[table]);
    }
  }, 60_000);
});

describe('batch bridge columns migration (database-schema, add-batch-bridge)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_bridge_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-bridge';
  const MARKER = 'ADD COLUMN "bridge_ready"';

  /** Exactly the columns this migration adds, per table, with the type, nullability and
   * default each must carry (the spec's "columns carry their types, defaults and
   * constraints" scenario). */
  const ADDED: Record<
    string,
    Record<string, { type: string; nullable: boolean; dflt: string | null }>
  > = {
    tier: {
      interactive_mode: { type: 'text', nullable: false, dflt: "'refuse'::text" },
      bridge_drain_until: { type: 'timestamp with time zone', nullable: true, dflt: null },
    },
    agent: { bridge_ready: { type: 'boolean', nullable: false, dflt: 'false' } },
    batch_job: {
      origin: { type: 'text', nullable: false, dflt: "'api'::text" },
      bridge_key: { type: 'text', nullable: true, dflt: null },
      bridge_slot: { type: 'smallint', nullable: true, dflt: null },
      requested_max_tokens: { type: 'integer', nullable: true, dflt: null },
      bridge_delivered_at: { type: 'timestamp with time zone', nullable: true, dflt: null },
      bridge_closed_at: { type: 'timestamp with time zone', nullable: true, dflt: null },
      bridge_echo_unverified: { type: 'boolean', nullable: false, dflt: 'false' },
    },
  };
  const TABLES = Object.keys(ADDED);
  /** Tables the migration must leave exactly as they were. */
  const UNTOUCHED = ['request_log', 'request_attempt'];
  const addedColumns = (table: string): string[] => Object.keys(ADDED[table] ?? {});
  /** Columns a LATER migration adds to these tables (the folder is migrated in full), so this
   * describe keeps judging only its own migration. Today: the walk's (add-bridge-fallback), the
   * cache policy's (add-bridge-cache-policy) and the synchronous snapshot's
   * (add-bridge-dashboard). */
  const laterColumns = (table: string): readonly string[] => {
    if (table === 'batch_job') {
      return [
        ...BRIDGE_FALLBACK_COLUMNS.batch_job,
        ...CACHE_POLICY_COLUMNS.batch_job,
        ...SYNC_PRICE_COLUMNS,
      ];
    }
    if (table === 'tier') {
      return [...BRIDGE_FALLBACK_COLUMNS.tier, ...CACHE_POLICY_COLUMNS.tier];
    }
    if (table === 'agent') return LATER_AGENT_COLUMNS;
    if (table === 'request_log') {
      return [...CACHE_POLICY_COLUMNS.request_log, ...LATER_LOG_COLUMNS];
    }
    return table === 'request_attempt' ? CACHE_POLICY_COLUMNS[table] : [];
  };

  /** The migrations folder truncated just before this change's migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(MARKER),
    );
    if (at < 0) throw new Error('batch bridge migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-bridge-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const columnsOf = async (table: string): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
        [table],
      )
    ).rows.map((r) => r.column_name);
  const rowsOf = async (table: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;
  /** A row with this migration's columns (and any later ones) set aside, for "no other value
   * changed". */
  const legacyView = (table: string, row: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(row).filter(
        ([column]) =>
          !addedColumns(table).includes(column) && !laterColumns(table).includes(column),
      ),
    );

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    // `DROP DATABASE … WITH (FORCE)` in afterAll terminates any connection still closing; the
    // resulting `57P01` on an idle client must not surface as an uncaught exception.
    pool.on('error', () => undefined);
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('adds defaulted columns to three tables without touching a single pre-existing row or column', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    for (const table of TABLES) {
      for (const column of addedColumns(table)) {
        expect(await columnsOf(table)).not.toContain(column); // the "before" world
      }
    }

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-bridge@example.test')`,
      [OWNER],
    );
    // Tiers: the seeded `default` and two configured ones.
    await pool.query(
      `INSERT INTO tier (id, owner_user_id, key, display_name, description)
       VALUES ('T-default', $1, 'default', 'Default', NULL),
              ('T-fast', $1, 'fast', 'Fast', 'cheap and quick'),
              ('T-overnight', $1, 'overnight', NULL, NULL)`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES ('A-1', $1, 'one', 'h1', 'poly_aaaa1111', 'claude_code'),
              ('A-2', $1, 'two', 'h2', 'poly_bbbb2222', 'generic')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO provider (id, owner_user_id, name, kind, protocol)
       VALUES ('P-api', $1, 'P-api', 'api_key', 'anthropic_compatible')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          usage_estimated, cost, billed, duration_ms, status)
       VALUES ('L-1', $1, 'default', 'default tier', 100, 4, false, 0.001, true, 5, 'success')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens, cost,
          status, usage_estimated)
       VALUES ('RA-1', 'L-1', $1, 0, 100, 4, 0.001, 'success', false)`,
      [OWNER],
    );
    // Batch jobs in every status, each with its submit-time snapshot.
    for (const status of BATCH_JOB_STATUSES) {
      await pool.query(
        `INSERT INTO batch_job
           (id, owner_user_id, agent_id, provider_id, model_id, endpoint, protocol, status,
            item_count, estimated_input_tokens, price_mode, input_price_snapshot,
            output_price_snapshot, price_version_id, price_source, completion_window_ms,
            terminal_at, upstream_batch_id)
         VALUES ($1, $2, 'A-1', 'P-api', 'M-1', '/v1/messages', 'anthropic_compatible', $3,
                 4, 400, 'batch', 1, 5, 'MP-1', 'bundled', 86400000, $4, $5)`,
        [
          `J-${status}`,
          OWNER,
          status,
          isBatchJobTerminal(status) ? new Date() : null,
          `batch_${status}`,
        ],
      );
    }

    const colsBefore: Record<string, string[]> = {};
    const rowsBefore: Record<string, Record<string, unknown>[]> = {};
    for (const table of [...TABLES, ...UNTOUCHED]) {
      colsBefore[table] = await columnsOf(table);
      rowsBefore[table] = await rowsOf(table);
    }
    expect(rowsBefore['tier']).toHaveLength(3);
    expect(rowsBefore['agent']).toHaveLength(2);
    expect(rowsBefore['batch_job']).toHaveLength(BATCH_JOB_STATUSES.length);

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    for (const table of TABLES) {
      // Each new column: the right type, nullability and default.
      const cols = await pool.query<{
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
      }>(
        `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = ANY($2)
         ORDER BY column_name`,
        [table, addedColumns(table)],
      );
      expect(cols.rows).toEqual(
        addedColumns(table)
          .sort()
          .map((column_name) => ({
            column_name,
            data_type: ADDED[table]![column_name]!.type,
            is_nullable: ADDED[table]![column_name]!.nullable ? 'YES' : 'NO',
            column_default: ADDED[table]![column_name]!.dflt,
          })),
      );
      // The table holds exactly its old columns plus these (a later migration's own columns
      // are not this one's to judge).
      expect((await columnsOf(table)).filter((c) => !laterColumns(table).includes(c))).toEqual(
        [...colsBefore[table]!, ...addedColumns(table)].sort(),
      );
      // No other value on any row changed.
      const after = await rowsOf(table);
      expect(after).toHaveLength(rowsBefore[table]!.length);
      expect(after.map((row) => legacyView(table, row))).toEqual(rowsBefore[table]);
    }

    // Every tier refuses with no drain hint (the seeded `default` included), every agent is
    // unready, and every job is an `api` job with no bridge state.
    for (const row of await rowsOf('tier')) {
      expect(row).toMatchObject({ interactive_mode: 'refuse', bridge_drain_until: null });
    }
    expect((await rowsOf('tier')).map((r) => r['key'])).toEqual(
      expect.arrayContaining(['default', 'fast', 'overnight']),
    );
    for (const row of await rowsOf('agent')) expect(row['bridge_ready']).toBe(false);
    for (const row of await rowsOf('batch_job')) {
      expect(row).toMatchObject({
        origin: 'api',
        bridge_key: null,
        bridge_slot: null,
        requested_max_tokens: null,
        bridge_delivered_at: null,
        bridge_closed_at: null,
        bridge_echo_unverified: false,
      });
    }
    // The ledger tables gain no column at all (from this migration).
    for (const table of UNTOUCHED) {
      expect((await columnsOf(table)).filter((c) => !laterColumns(table).includes(c))).toEqual(
        colsBefore[table],
      );
      expect((await rowsOf(table)).map((row) => legacyView(table, row))).toEqual(rowsBefore[table]);
    }
  }, 120_000);

  it('carries each CHECK and each of the six indexes, with every partial predicate, DESC and NULLS FIRST', async () => {
    const checks = new Map(
      (
        await pool.query<{ name: string; def: string }>(
          `SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
           JOIN pg_class t ON t.oid = c.conrelid
           WHERE t.relname IN ('tier', 'batch_job') AND c.contype = 'c'`,
        )
      ).rows.map((r) => [r.name, r.def]),
    );
    expect(checks.get('tier_interactive_mode_valid')).toContain("'refuse'");
    expect(checks.get('tier_interactive_mode_valid')).toContain("'bridge'");
    expect(checks.get('tier_default_never_bridged')).toMatch(/key.*<>.*'default'/);
    expect(checks.get('batch_job_origin_valid')).toContain("'api'");
    expect(checks.get('batch_job_origin_valid')).toContain("'bridge'");
    const noState = checks.get('batch_job_api_has_no_bridge_state') ?? '';
    for (const column of [
      'bridge_key',
      'bridge_slot',
      'requested_max_tokens',
      'bridge_delivered_at',
      'bridge_closed_at',
      'bridge_echo_unverified',
    ]) {
      expect(noState).toContain(column);
    }

    const indexes = new Map(
      (
        await pool.query<{ indexname: string; indexdef: string }>(
          `SELECT indexname, indexdef FROM pg_indexes
           WHERE schemaname = 'public' AND tablename = 'batch_job'`,
        )
      ).rows.map((r) => [r.indexname, r.indexdef]),
    );
    const NON_TERMINAL =
      "'submitting'::text, 'submission_unknown'::text, 'validating'::text, 'in_progress'::text, 'finalizing'::text, 'cancelling'::text";
    // The claim: unique, partial on a digest, an open claim and the non-terminal statuses.
    const claim = indexes.get('batch_job_bridge_claim_unique') ?? '';
    expect(claim).toContain('CREATE UNIQUE INDEX');
    expect(claim).toContain('(owner_user_id, agent_id, bridge_key, bridge_slot)');
    expect(claim).toContain('bridge_key IS NOT NULL');
    expect(claim).toContain('bridge_closed_at IS NULL');
    expect(claim).toContain(NON_TERMINAL);
    // The lookup: newest first.
    const lookup = indexes.get('batch_job_bridge_lookup_idx') ?? '';
    expect(lookup).toContain('(owner_user_id, agent_id, bridge_key, submitted_at DESC)');
    expect(lookup).toContain('WHERE (bridge_key IS NOT NULL)');
    // Open-count and lane: bridged and non-terminal only.
    for (const name of ['batch_job_bridge_open_idx', 'batch_job_bridge_lane_idx']) {
      const def = indexes.get(name) ?? '';
      expect(def).toContain("origin = 'bridge'::text");
      expect(def).toContain(
        "'completed'::text, 'failed'::text, 'expired'::text, 'cancelled'::text",
      );
    }
    expect(indexes.get('batch_job_bridge_open_idx')).toContain('(owner_user_id, agent_id)');
    expect(indexes.get('batch_job_bridge_lane_idx')).toContain('(last_polled_at NULLS FIRST)');
    expect(indexes.get('batch_job_bridge_erasure_idx')).toContain('(terminal_at)');
    expect(indexes.get('batch_job_bridge_erasure_idx')).toContain('WHERE (bridge_key IS NOT NULL)');
    // The upstream-id index spans every owner and origin: its only restriction is non-NULL.
    const upstream = indexes.get('batch_job_upstream_batch_idx') ?? '';
    expect(upstream).toContain('(upstream_batch_id)');
    expect(upstream).toContain('WHERE (upstream_batch_id IS NOT NULL)');
    expect(upstream).not.toContain('owner_user_id');
    expect(upstream).not.toContain('origin');
  }, 60_000);

  it('an older image that never names the new columns writes a refusing tier and an api job', async () => {
    // The INSERTs below are exactly what the previous release issues: no column of this
    // migration appears, so every one must be defaulted.
    await pool.query(
      `INSERT INTO tier (id, owner_user_id, key) VALUES ('T-old', $1, 'legacy-written')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES ('A-old', $1, 'old', 'h3', 'poly_cccc3333', 'generic')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO batch_job
         (id, owner_user_id, agent_id, provider_id, model_id, endpoint, protocol, status,
          item_count, estimated_input_tokens, price_mode, completion_window_ms)
       VALUES ('J-old', $1, 'A-old', 'P-api', 'M-1', '/v1/messages', 'anthropic_compatible',
               'submitting', 1, 10, 'batch', 86400000)`,
      [OWNER],
    );
    expect(
      (await pool.query(`SELECT interactive_mode, bridge_drain_until FROM tier WHERE id = 'T-old'`))
        .rows,
    ).toEqual([{ interactive_mode: 'refuse', bridge_drain_until: null }]);
    expect((await pool.query(`SELECT bridge_ready FROM agent WHERE id = 'A-old'`)).rows).toEqual([
      { bridge_ready: false },
    ]);
    expect(
      (
        await pool.query(
          `SELECT origin, bridge_key, bridge_slot, requested_max_tokens, bridge_delivered_at,
                  bridge_closed_at, bridge_echo_unverified FROM batch_job WHERE id = 'J-old'`,
        )
      ).rows,
    ).toEqual([
      {
        origin: 'api',
        bridge_key: null,
        bridge_slot: null,
        requested_max_tokens: null,
        bridge_delivered_at: null,
        bridge_closed_at: null,
        bridge_echo_unverified: false,
      },
    ]);
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols: Record<string, string[]> = {};
    const rows: Record<string, Record<string, unknown>[]> = {};
    for (const table of [...TABLES, ...UNTOUCHED]) {
      cols[table] = await columnsOf(table);
      rows[table] = await rowsOf(table);
    }
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    for (const table of [...TABLES, ...UNTOUCHED]) {
      expect(await columnsOf(table)).toEqual(cols[table]);
      expect(await rowsOf(table)).toEqual(rows[table]);
    }
  }, 60_000);
});

describe('bridge fallback columns migration (database-schema, add-bridge-fallback)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_walk_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-walk';
  const MARKER = 'ADD COLUMN "bridge_hop_due_at"';

  /** Exactly the columns this migration adds, with the type, nullability and default each
   * must carry. */
  const ADDED: Record<
    string,
    Record<string, { type: string; nullable: boolean; dflt: string | null }>
  > = {
    batch_job: {
      bridge_turn_id: { type: 'text', nullable: true, dflt: null },
      bridge_attempt: { type: 'smallint', nullable: true, dflt: null },
      bridge_entry_position: { type: 'smallint', nullable: true, dflt: null },
      bridge_deadline_at: { type: 'timestamp with time zone', nullable: true, dflt: null },
      bridge_hop_due_at: { type: 'timestamp with time zone', nullable: true, dflt: null },
    },
    tier: { bridge_attempt_deadline_ms: { type: 'integer', nullable: false, dflt: '10800000' } },
  };
  const TABLES = Object.keys(ADDED);
  /** Tables the migration must leave exactly as they were. */
  const UNTOUCHED = ['agent', 'request_log', 'request_attempt'];
  const addedColumns = (table: string): string[] => Object.keys(ADDED[table] ?? {});
  /** Columns a LATER migration adds to these tables (add-bridge-cache-policy, and
   * add-bridge-dashboard on `batch_job`). */
  const laterColumns = (table: string): readonly string[] => {
    if (table === 'batch_job') return [...CACHE_POLICY_COLUMNS.batch_job, ...SYNC_PRICE_COLUMNS];
    if (table === 'agent') return LATER_AGENT_COLUMNS;
    if (table === 'request_log') {
      return [...CACHE_POLICY_COLUMNS.request_log, ...LATER_LOG_COLUMNS];
    }
    return table === 'tier' || table === 'request_attempt' ? CACHE_POLICY_COLUMNS[table] : [];
  };
  const digest = (seed: string): string => seed.padEnd(64, '0').slice(0, 64);

  /** The migrations folder truncated just before this change's migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(MARKER),
    );
    if (at < 0) throw new Error('bridge fallback migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-walk-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  /** The hand-added backfill, read from the migration file itself so a re-run here is the
   * statement that shipped. */
  function backfillStatement(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    for (const e of journal.entries) {
      const sqlText = readFileSync(join(full, `${e.tag}.sql`), 'utf8');
      if (!sqlText.includes(MARKER)) continue;
      const statement = sqlText.split('\n').find((line) => line.startsWith('UPDATE "batch_job"'));
      if (statement !== undefined) return statement;
    }
    throw new Error('bridge fallback backfill not found');
  }

  const columnsOf = async (table: string): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
        [table],
      )
    ).rows.map((r) => r.column_name);
  const rowsOf = async (table: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  /** `xmin` moves whenever a row is rewritten, even to the same values. */
  const versionsOf = async (): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT id, xmin::text AS version FROM batch_job ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;
  const legacyView = (table: string, row: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(row).filter(
        ([column]) =>
          !addedColumns(table).includes(column) && !laterColumns(table).includes(column),
      ),
    );
  const indexesOf = async (): Promise<Map<string, string>> =>
    new Map(
      (
        await pool.query<{ indexname: string; indexdef: string }>(
          `SELECT indexname, indexdef FROM pg_indexes
           WHERE schemaname = 'public' AND tablename = 'batch_job'`,
        )
      ).rows.map((r) => [r.indexname, r.indexdef]),
    );

  /** A batch job as the PREVIOUS release writes it: no column of this migration. */
  interface JobSeed {
    readonly id: string;
    readonly origin: 'api' | 'bridge';
    readonly status?: (typeof BATCH_JOB_STATUSES)[number];
    readonly owner?: string;
    readonly key?: string;
    readonly closedAt?: Date | null;
  }
  const insertJob = (job: JobSeed): Promise<unknown> => {
    const status = job.status ?? 'in_progress';
    return pool.query(
      `INSERT INTO batch_job
         (id, owner_user_id, agent_id, provider_id, model_id, endpoint, protocol, status,
          item_count, estimated_input_tokens, price_mode, input_price_snapshot,
          output_price_snapshot, price_version_id, price_source, completion_window_ms,
          terminal_at, origin, bridge_key, bridge_slot, bridge_closed_at)
       VALUES ($1, $2, 'A-1', 'P-api', 'M-1', '/v1/messages', 'anthropic_compatible', $3,
               1, 400, 'batch', 1, 5, 'MP-1', 'bundled', 86400000, $4, $5, $6, $7, $8)`,
      [
        job.id,
        job.owner ?? OWNER,
        status,
        isBatchJobTerminal(status) ? new Date() : null,
        job.origin,
        job.key ?? null,
        job.key === undefined ? null : 0,
        job.closedAt ?? null,
      ],
    );
  };

  /** Insert a bridged attempt of `turn`, doing nothing on any conflict (as the hop does).
   * Resolves to the number of rows written. */
  const insertAttempt = async (a: {
    id: string;
    turn: string;
    attempt: number;
    closed: boolean;
    owner?: string;
  }): Promise<number> => {
    const result = await pool.query(
      `INSERT INTO batch_job
         (id, owner_user_id, agent_id, provider_id, model_id, endpoint, protocol, status,
          item_count, estimated_input_tokens, price_mode, completion_window_ms, origin,
          bridge_closed_at, bridge_turn_id, bridge_attempt)
       VALUES ($1, $2, 'A-1', 'P-api', 'M-1', '/v1/messages', 'anthropic_compatible',
               'in_progress', 1, 10, 'batch', 86400000, 'bridge', $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [a.id, a.owner ?? OWNER, a.closed ? new Date() : null, a.turn, a.attempt],
    );
    return result.rowCount ?? 0;
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    // `DROP DATABASE … WITH (FORCE)` in afterAll terminates any connection still closing; the
    // resulting `57P01` on an idle client must not surface as an uncaught exception.
    pool.on('error', () => undefined);
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('adds the columns, backfills each bridged row as its own turn and changes nothing else', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    for (const table of TABLES) {
      for (const column of addedColumns(table)) {
        expect(await columnsOf(table)).not.toContain(column); // the "before" world
      }
    }

    await pool.query(
      `INSERT INTO "user" (id, name, email)
       VALUES ($1, 'mig', 'mig-walk@example.test'), ('u-other', 'two', 'mig-walk-2@example.test')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO tier (id, owner_user_id, key, interactive_mode, bridge_drain_until)
       VALUES ('T-default', $1, 'default', 'refuse', NULL),
              ('T-fast', $1, 'fast', 'refuse', NULL),
              ('T-night', $1, 'overnight', 'bridge', now())`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES ('A-1', $1, 'one', 'h1', 'poly_aaaa1111', 'claude_code')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO provider (id, owner_user_id, name, kind, protocol)
       VALUES ('P-api', $1, 'P-api', 'api_key', 'anthropic_compatible')`,
      [OWNER],
    );
    // `/v1/batches` jobs and bridged jobs of every status: live bridged rows hold a digest and
    // an open claim, terminal ones a closed claim.
    for (const status of BATCH_JOB_STATUSES) {
      await insertJob({ id: `J-api-${status}`, origin: 'api', status });
      await insertJob({
        id: `J-bridge-${status}`,
        origin: 'bridge',
        status,
        key: digest(status),
        closedAt: isBatchJobTerminal(status) ? new Date() : null,
      });
    }

    const colsBefore: Record<string, string[]> = {};
    const rowsBefore: Record<string, Record<string, unknown>[]> = {};
    for (const table of [...TABLES, ...UNTOUCHED]) {
      colsBefore[table] = await columnsOf(table);
      rowsBefore[table] = await rowsOf(table);
    }
    expect(rowsBefore['batch_job']).toHaveLength(2 * BATCH_JOB_STATUSES.length);
    expect(rowsBefore['tier']).toHaveLength(3);

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    for (const table of TABLES) {
      const cols = await pool.query<{
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
      }>(
        `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = ANY($2)
         ORDER BY column_name`,
        [table, addedColumns(table)],
      );
      expect(cols.rows).toEqual(
        addedColumns(table)
          .sort()
          .map((column_name) => ({
            column_name,
            data_type: ADDED[table]![column_name]!.type,
            is_nullable: ADDED[table]![column_name]!.nullable ? 'YES' : 'NO',
            column_default: ADDED[table]![column_name]!.dflt,
          })),
      );
      expect((await columnsOf(table)).filter((c) => !laterColumns(table).includes(c))).toEqual(
        [...colsBefore[table]!, ...addedColumns(table)].sort(),
      );
      const after = await rowsOf(table);
      expect(after.map((row) => legacyView(table, row))).toEqual(rowsBefore[table]);
    }
    for (const table of UNTOUCHED) {
      expect((await columnsOf(table)).filter((c) => !laterColumns(table).includes(c))).toEqual(
        colsBefore[table],
      );
      expect((await rowsOf(table)).map((row) => legacyView(table, row))).toEqual(rowsBefore[table]);
    }

    // The backfill: a bridged row is its own first attempt; an api row carries nothing.
    for (const row of await rowsOf('batch_job')) {
      expect(row).toMatchObject(
        row['origin'] === 'bridge'
          ? { bridge_turn_id: row['id'], bridge_attempt: 1 }
          : { bridge_turn_id: null, bridge_attempt: null },
      );
      expect(row).toMatchObject({
        bridge_entry_position: null,
        bridge_deadline_at: null,
        bridge_hop_due_at: null,
      });
    }
    for (const row of await rowsOf('tier')) {
      expect(row['bridge_attempt_deadline_ms']).toBe(10_800_000);
    }

    // A second run of the shipped statement rewrites no row.
    const versions = await versionsOf();
    expect((await pool.query(backfillStatement())).rowCount).toBe(0);
    expect(await versionsOf()).toEqual(versions);
  }, 120_000);

  it('bounds the tier deadline, widens both CHECKs and puts no CHECK on bridge_attempt', async () => {
    const reject = (p: Promise<unknown>, constraint: string) =>
      expect(p).rejects.toMatchObject({ code: '23514', constraint });
    const setDeadline = (ms: number): Promise<unknown> =>
      pool.query(`UPDATE tier SET bridge_attempt_deadline_ms = $1 WHERE id = 'T-fast'`, [ms]);

    await reject(setDeadline(599_999), 'tier_bridge_attempt_deadline_range');
    await reject(setDeadline(86_400_001), 'tier_bridge_attempt_deadline_range');
    await setDeadline(600_000);
    await setDeadline(86_400_000);
    await setDeadline(10_800_000);

    // Every kind of the shared list, `bridge_deadline` included; nothing outside it.
    expect(BATCH_JOB_ERROR_KINDS).toContain('bridge_deadline');
    for (const kind of BATCH_JOB_ERROR_KINDS) {
      await pool.query(`UPDATE batch_job SET error_kind = $1 WHERE id = 'J-bridge-failed'`, [kind]);
    }
    await reject(
      pool.query(`UPDATE batch_job SET error_kind = 'nonsense' WHERE id = 'J-bridge-failed'`),
      'batch_job_error_kind_valid',
    );

    // A `/v1/batches` row can carry none of the five.
    const values: Record<string, unknown> = {
      bridge_turn_id: 'J-api-completed',
      bridge_attempt: 1,
      bridge_entry_position: 0,
      bridge_deadline_at: new Date(),
      bridge_hop_due_at: new Date(),
    };
    for (const column of addedColumns('batch_job')) {
      await reject(
        pool.query(`UPDATE batch_job SET ${column} = $1 WHERE id = 'J-api-completed'`, [
          values[column],
        ]),
        'batch_job_api_has_no_bridge_state',
      );
    }

    // `bridge_attempt` is bounded by the inserter, never by a CHECK (a violation would print
    // the digest-bearing row to the server log): the only CHECK naming it is the api-state one.
    const naming = await pool.query<{ name: string }>(
      `SELECT c.conname AS name FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
       WHERE t.relname = 'batch_job' AND c.contype = 'c'
         AND pg_get_constraintdef(c.oid) ~ '\\mbridge_attempt\\M'`,
    );
    expect(naming.rows).toEqual([{ name: 'batch_job_api_has_no_bridge_state' }]);
    await pool.query(`UPDATE batch_job SET bridge_attempt = 99 WHERE id = 'J-bridge-completed'`);
    await pool.query(`UPDATE batch_job SET bridge_attempt = 1 WHERE id = 'J-bridge-completed'`);
  }, 60_000);

  it('indexes one row per attempt and one open claim per turn, each losing quietly', async () => {
    const indexes = await indexesOf();
    const TERMINAL = "'completed'::text, 'failed'::text, 'expired'::text, 'cancelled'::text";
    const attempt = indexes.get('batch_job_turn_attempt_unique') ?? '';
    expect(attempt).toContain('CREATE UNIQUE INDEX');
    expect(attempt).toContain('(bridge_turn_id, bridge_attempt)');
    expect(attempt).toContain('WHERE (bridge_turn_id IS NOT NULL)');
    const open = indexes.get('batch_job_turn_open_claim_unique') ?? '';
    expect(open).toContain('CREATE UNIQUE INDEX');
    expect(open).toContain('(owner_user_id, bridge_turn_id)');
    expect(open).toContain('bridge_turn_id IS NOT NULL');
    expect(open).toContain('bridge_closed_at IS NULL');
    const deadline = indexes.get('batch_job_bridge_deadline_idx') ?? '';
    expect(deadline).toContain('(bridge_deadline_at)');
    expect(deadline).toContain("origin = 'bridge'::text");
    expect(deadline).toContain('bridge_deadline_at IS NOT NULL');
    expect(deadline).toContain(TERMINAL);
    const hopDue = indexes.get('batch_job_bridge_hop_due_idx') ?? '';
    expect(hopDue).toContain('(bridge_hop_due_at)');
    expect(hopDue).toContain('bridge_hop_due_at IS NOT NULL');
    expect(hopDue).toContain('bridge_closed_at IS NULL');

    // One open claim per turn: a second one writes nothing and raises nothing.
    expect(await insertAttempt({ id: 'H-1', turn: 'H-1', attempt: 1, closed: false })).toBe(1);
    expect(await insertAttempt({ id: 'H-2', turn: 'H-1', attempt: 2, closed: false })).toBe(0);
    // Without the conflict clause the same write is refused by name.
    await expect(
      pool.query(
        `INSERT INTO batch_job
           (id, owner_user_id, agent_id, provider_id, model_id, endpoint, protocol, status,
            item_count, estimated_input_tokens, price_mode, completion_window_ms, origin,
            bridge_turn_id, bridge_attempt)
         VALUES ('H-2', $1, 'A-1', 'P-api', 'M-1', '/v1/messages', 'anthropic_compatible',
                 'in_progress', 1, 10, 'batch', 86400000, 'bridge', 'H-1', 2)`,
        [OWNER],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'batch_job_turn_open_claim_unique' });
    // Another owner's turn of the same id never conflicts (a fresh attempt number).
    expect(
      await insertAttempt({
        id: 'H-other',
        turn: 'H-1',
        attempt: 5,
        closed: false,
        owner: 'u-other',
      }),
    ).toBe(1);
    // Once the previous claim is closed the next attempt is written (the hop's order).
    await pool.query(`UPDATE batch_job SET bridge_closed_at = now() WHERE id = 'H-1'`);
    expect(await insertAttempt({ id: 'H-2', turn: 'H-1', attempt: 2, closed: false })).toBe(1);

    // One row per (turn, attempt), closed claims included.
    expect(await insertAttempt({ id: 'H-dup', turn: 'H-1', attempt: 1, closed: true })).toBe(0);
    await expect(
      pool.query(`UPDATE batch_job SET bridge_attempt = 1 WHERE id = 'H-2'`),
    ).rejects.toMatchObject({ code: '23505', constraint: 'batch_job_turn_attempt_unique' });
    expect(
      (await pool.query(`SELECT id FROM batch_job WHERE id IN ('H-1', 'H-2', 'H-dup') ORDER BY id`))
        .rows,
    ).toEqual([{ id: 'H-1' }, { id: 'H-2' }]);
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols: Record<string, string[]> = {};
    const rows: Record<string, Record<string, unknown>[]> = {};
    for (const table of [...TABLES, ...UNTOUCHED]) {
      cols[table] = await columnsOf(table);
      rows[table] = await rowsOf(table);
    }
    const indexes = await indexesOf();
    const versions = await versionsOf();
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    for (const table of [...TABLES, ...UNTOUCHED]) {
      expect(await columnsOf(table)).toEqual(cols[table]);
      expect(await rowsOf(table)).toEqual(rows[table]);
    }
    expect(await indexesOf()).toEqual(indexes);
    expect(await versionsOf()).toEqual(versions);
  }, 60_000);

  it('an older image that never names the new columns still writes, updates and closes rows', async () => {
    await insertJob({ id: 'J-old', origin: 'bridge', status: 'submitting', key: digest('old') });
    await pool.query(
      `UPDATE batch_job SET status = 'completed', terminal_at = now(), completed_count = 1,
                            bridge_closed_at = now(), bridge_delivered_at = now()
       WHERE id = 'J-old'`,
    );
    expect(
      (
        await pool.query(
          `SELECT status, bridge_turn_id, bridge_attempt, bridge_entry_position,
                  bridge_deadline_at, bridge_hop_due_at FROM batch_job WHERE id = 'J-old'`,
        )
      ).rows,
    ).toEqual([
      {
        status: 'completed',
        bridge_turn_id: null,
        bridge_attempt: null,
        bridge_entry_position: null,
        bridge_deadline_at: null,
        bridge_hop_due_at: null,
      },
    ]);
    await pool.query(
      `INSERT INTO tier (id, owner_user_id, key) VALUES ('T-old', $1, 'legacy-written')`,
      [OWNER],
    );
    expect(
      (await pool.query(`SELECT bridge_attempt_deadline_ms FROM tier WHERE id = 'T-old'`)).rows,
    ).toEqual([{ bridge_attempt_deadline_ms: 10_800_000 }]);
  }, 60_000);
});

describe('bridge cache policy columns migration (database-schema, add-bridge-cache-policy)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_cachepol_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-cachepol';
  const MARKER = 'ADD COLUMN "bridge_cache_ttl"';

  /** Exactly the columns this migration adds, with the type, nullability and default each
   * must carry. */
  const text = { type: 'text', nullable: true, dflt: null } as const;
  const basisPair = { cache_write_1h_basis: text, cache_write_1h_basis_url: text };
  const ADDED: Record<
    string,
    Record<string, { type: string; nullable: boolean; dflt: string | null }>
  > = {
    tier: { bridge_cache_ttl: { type: 'text', nullable: false, dflt: "'keep'::text" } },
    batch_job: { cache_ttl: text, ...basisPair },
    request_log: basisPair,
    request_attempt: basisPair,
  };
  const TABLES = Object.keys(ADDED);
  /** Tables the migration must leave exactly as they were. */
  const UNTOUCHED = ['agent', 'model_price'];
  const NEW_COLUMNS = [...new Set(TABLES.flatMap((table) => Object.keys(ADDED[table]!)))];
  const CHECKS = [
    'batch_job_api_has_no_cache_ttl',
    'batch_job_cache_ttl_valid',
    'batch_job_cache_write_1h_basis_valid',
    'tier_bridge_cache_ttl_valid',
    'tier_default_never_cache_ttl',
  ];
  const addedColumns = (table: string): string[] => Object.keys(ADDED[table]!);
  const digest = (seed: string): string => seed.padEnd(64, '0').slice(0, 64);

  /** The migrations folder truncated just before this change's migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(MARKER),
    );
    if (at < 0) throw new Error('bridge cache policy migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-cachepol-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const columnsOf = async (table: string): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
        [table],
      )
    ).rows.map((r) => r.column_name);
  const rowsOf = async (table: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;
  /** Columns a LATER migration adds to these tables (add-bridge-dashboard). */
  const laterColumns = (table: string): readonly string[] => {
    if (table === 'agent') return LATER_AGENT_COLUMNS;
    if (table === 'request_log') return LATER_LOG_COLUMNS;
    return table === 'batch_job' ? SYNC_PRICE_COLUMNS : [];
  };
  const legacyView = (table: string, row: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(row).filter(
        ([column]) =>
          !addedColumns(table).includes(column) && !laterColumns(table).includes(column),
      ),
    );
  /** Every new column of every row of every table, as "every other new column NULL". */
  const expectDefaults = async (): Promise<void> => {
    for (const table of TABLES) {
      for (const row of await rowsOf(table)) {
        for (const column of addedColumns(table)) {
          expect(row[column]).toBe(column === 'bridge_cache_ttl' ? 'keep' : null);
        }
      }
    }
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    // `DROP DATABASE … WITH (FORCE)` in afterAll terminates any connection still closing; the
    // resulting `57P01` on an idle client must not surface as an uncaught exception.
    pool.on('error', () => undefined);
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('adds defaulted and nullable columns without touching a single pre-existing row or column', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    for (const table of TABLES) {
      for (const column of addedColumns(table)) {
        expect(await columnsOf(table)).not.toContain(column); // the "before" world
      }
    }

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-cachepol@example.test')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO tier (id, owner_user_id, key, interactive_mode, bridge_drain_until)
       VALUES ('T-default', $1, 'default', 'refuse', NULL),
              ('T-fast', $1, 'fast', 'refuse', NULL),
              ('T-night', $1, 'overnight', 'bridge', now())`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES ('A-1', $1, 'one', 'h1', 'poly_aaaa1111', 'claude_code')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO provider (id, owner_user_id, name, kind, protocol)
       VALUES ('P-api', $1, 'P-api', 'api_key', 'anthropic_compatible')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO model_price (id, model_key, input_price_per_1m, output_price_per_1m, source,
                                valid_from, batch_input_price_per_1m, batch_output_price_per_1m)
       VALUES ('MP-1', 'anthropic:m', 2, 10, 'bundled', now(), 1, 5)`,
    );
    // A recorded synchronous row and a recorded batch item, each with its cost and snapshots.
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          cache_write_tokens, cache_write_1h_tokens, input_price_snapshot, output_price_snapshot,
          cache_write_1h_price_snapshot, price_version_id, price_source, usage_estimated, cost,
          billed, duration_ms, status, price_mode, batch_id)
       VALUES ('L-1', $1, 'default', 'default tier', 100, 4, 50, 10, 2, 10, 4, 'MP-1', 'bundled',
               false, 0.001, true, 5, 'success', 'sync', NULL),
              ('L-2', $1, 'explicit', 'explicit tier overnight batch', 100, 4, 50, 50, 1, 5, 2,
               'MP-1', 'bundled', false, 0.0002, true, 5, 'success', 'batch', 'J-api-completed')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
          cache_write_1h_price_snapshot, price_source, cost, status, usage_estimated)
       VALUES ('RA-1', 'L-1', $1, 0, 100, 4, 4, 'bundled', 0.001, 'fallback', false)`,
      [OWNER],
    );
    // Jobs of every status and origin, priced (with a 1-hour rate) and unpriced.
    for (const status of BATCH_JOB_STATUSES) {
      const terminalAt = isBatchJobTerminal(status) ? new Date() : null;
      for (const origin of ['api', 'bridge'] as const) {
        for (const priced of [true, false]) {
          const id = `J-${origin}-${status}${priced ? '' : '-unpriced'}`;
          const bridged = origin === 'bridge';
          await pool.query(
            `INSERT INTO batch_job
               (id, owner_user_id, agent_id, provider_id, model_id, endpoint, protocol, status,
                item_count, estimated_input_tokens, price_mode, input_price_snapshot,
                output_price_snapshot, cache_write_1h_price_snapshot, price_version_id,
                price_source, completion_window_ms, terminal_at, origin, bridge_key,
                bridge_slot, bridge_closed_at, bridge_turn_id, bridge_attempt)
             VALUES ($1, $2, 'A-1', 'P-api', 'M-1', '/v1/messages', 'anthropic_compatible', $3,
                     1, 400, 'batch', $4, $5, $6, $7, $8, 86400000, $9, $10, $11, $12, $13,
                     $14, $15)`,
            [
              id,
              OWNER,
              status,
              priced ? 1 : null,
              priced ? 5 : null,
              priced ? 2 : null,
              priced ? 'MP-1' : null,
              priced ? 'bundled' : null,
              terminalAt,
              origin,
              bridged ? digest(id) : null,
              bridged ? 0 : null,
              bridged ? terminalAt : null,
              bridged ? id : null,
              bridged ? 1 : null,
            ],
          );
        }
      }
    }

    const colsBefore: Record<string, string[]> = {};
    const rowsBefore: Record<string, Record<string, unknown>[]> = {};
    for (const table of [...TABLES, ...UNTOUCHED]) {
      colsBefore[table] = await columnsOf(table);
      rowsBefore[table] = await rowsOf(table);
    }
    expect(rowsBefore['tier']).toHaveLength(3);
    expect(rowsBefore['batch_job']).toHaveLength(4 * BATCH_JOB_STATUSES.length);
    expect(rowsBefore['request_log']).toHaveLength(2);
    expect(rowsBefore['request_attempt']).toHaveLength(1);

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    for (const table of TABLES) {
      const cols = await pool.query<{
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
      }>(
        `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = ANY($2)
         ORDER BY column_name`,
        [table, addedColumns(table)],
      );
      expect(cols.rows).toEqual(
        addedColumns(table)
          .sort()
          .map((column_name) => ({
            column_name,
            data_type: ADDED[table]![column_name]!.type,
            is_nullable: ADDED[table]![column_name]!.nullable ? 'YES' : 'NO',
            column_default: ADDED[table]![column_name]!.dflt,
          })),
      );
      // Exactly the old columns plus these (a later migration's own are not this one's).
      expect((await columnsOf(table)).filter((c) => !laterColumns(table).includes(c))).toEqual(
        [...colsBefore[table]!, ...addedColumns(table)].sort(),
      );
      // No other value on any row changed: no cost, snapshot, `billed`, `price_source`,
      // `interactive_mode` or bridge column.
      const after = await rowsOf(table);
      expect(after).toHaveLength(rowsBefore[table]!.length);
      expect(after.map((row) => legacyView(table, row))).toEqual(rowsBefore[table]);
    }
    for (const table of UNTOUCHED) {
      expect((await columnsOf(table)).filter((c) => !laterColumns(table).includes(c))).toEqual(
        colsBefore[table],
      );
      const later = laterColumns(table);
      expect(
        (await rowsOf(table)).map((row) =>
          Object.fromEntries(Object.entries(row).filter(([c]) => !later.includes(c))),
        ),
      ).toEqual(rowsBefore[table]);
    }
    // Every tier reads `keep`; no backfill reconstructs a lifetime or a basis for an old row.
    await expectDefaults();
  }, 120_000);

  it('carries the five CHECKs, none on the ledger tables, and no index on a new column', async () => {
    const checks = (
      await pool.query<{ table_name: string; name: string; def: string }>(
        `SELECT t.relname AS table_name, c.conname AS name, pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
         WHERE t.relname = ANY($1) AND c.contype = 'c' ORDER BY c.conname`,
        [TABLES],
      )
    ).rows;
    // The CHECKs that read a new column are exactly the five, none of them on a ledger table.
    const reading = checks.filter((c) => NEW_COLUMNS.some((column) => c.def.includes(column)));
    expect(reading.map((c) => c.name)).toEqual(CHECKS);
    expect(reading.filter((c) => c.table_name.startsWith('request_'))).toEqual([]);

    const def = (name: string): string => checks.find((c) => c.name === name)?.def ?? '';
    expect(def('tier_bridge_cache_ttl_valid')).toContain("'keep'");
    expect(def('tier_bridge_cache_ttl_valid')).toContain("'1h'");
    expect(def('tier_default_never_cache_ttl')).toMatch(/key.*<>.*'default'/);
    expect(def('tier_default_never_cache_ttl')).toMatch(/bridge_cache_ttl = 'keep'/);
    expect(def('batch_job_cache_ttl_valid')).toContain('cache_ttl IS NULL');
    expect(def('batch_job_cache_ttl_valid')).toContain("'5m'");
    expect(def('batch_job_cache_ttl_valid')).toContain("'1h'");
    expect(def('batch_job_api_has_no_cache_ttl')).toMatch(/origin <> 'api'/);
    expect(def('batch_job_api_has_no_cache_ttl')).toContain('cache_ttl IS NULL');
    const basis = def('batch_job_cache_write_1h_basis_valid');
    expect(basis).toContain("'documented_rule'");
    expect(basis).toContain('cache_write_1h_basis_url IS NOT NULL');
    expect(basis).toContain('cache_write_1h_price_snapshot IS NOT NULL');
    // The bridge's own constraint is not rewritten.
    expect(def('batch_job_api_has_no_bridge_state')).not.toContain('cache_ttl');

    const indexes = (
      await pool.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = ANY($1)`,
        [TABLES],
      )
    ).rows.map((r) => r.indexdef);
    expect(indexes.length).toBeGreaterThan(0);
    expect(indexes.filter((d) => NEW_COLUMNS.some((column) => d.includes(column)))).toEqual([]);
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols: Record<string, string[]> = {};
    const rows: Record<string, Record<string, unknown>[]> = {};
    for (const table of [...TABLES, ...UNTOUCHED]) {
      cols[table] = await columnsOf(table);
      rows[table] = await rowsOf(table);
    }
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    for (const table of [...TABLES, ...UNTOUCHED]) {
      expect(await columnsOf(table)).toEqual(cols[table]);
      expect(await rowsOf(table)).toEqual(rows[table]);
    }
  }, 60_000);

  it('an older image that never names the new columns writes rows that read keep and NULL', async () => {
    await pool.query(
      `INSERT INTO tier (id, owner_user_id, key) VALUES ('T-old', $1, 'legacy-written')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO batch_job
         (id, owner_user_id, agent_id, provider_id, model_id, endpoint, protocol, status,
          item_count, estimated_input_tokens, price_mode, input_price_snapshot,
          output_price_snapshot, cache_write_1h_price_snapshot, price_source,
          completion_window_ms, origin)
       VALUES ('J-old', $1, 'A-1', 'P-api', 'M-1', '/v1/messages', 'anthropic_compatible',
               'submitting', 1, 10, 'batch', 1, 5, 2, 'bundled', 86400000, 'bridge')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          cache_write_1h_price_snapshot, usage_estimated, cost, billed, duration_ms, status)
       VALUES ('L-old', $1, 'default', 'default tier', 1, 1, 4, false, 0.001, true, 5,
               'success')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
          cache_write_1h_price_snapshot, cost, status, usage_estimated)
       VALUES ('RA-old', 'L-old', $1, 0, 1, 1, 4, 0.001, 'fallback', false)`,
      [OWNER],
    );
    await expectDefaults();
  }, 60_000);
});

describe('batch_job synchronous-price columns migration (database-schema, add-bridge-dashboard)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_syncprice_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;
  const OWNER = 'u-mig-syncprice';
  const MARKER = 'ADD COLUMN "sync_input_price_snapshot"';
  /** The one index the plan checks required (task 3.7). */
  const NEW_INDEX = 'batch_job_owner_terminal_submitted_idx';

  const TYPES: Readonly<Record<string, string>> = {
    sync_input_price_snapshot: 'double precision',
    sync_output_price_snapshot: 'double precision',
    sync_cache_read_price_snapshot: 'double precision',
    sync_cache_write_price_snapshot: 'double precision',
    sync_cache_write_1h_price_snapshot: 'double precision',
    sync_price_source: 'text',
    sync_equivalent_micros: 'bigint',
  };
  /** Tables the migration must leave exactly as they were. */
  const UNTOUCHED = ['agent', 'tier', 'request_log', 'request_attempt'];
  /** Every label the price resolver can report that `batch_job_sync_price_source_valid` admits: a
   * union member this lacks fails the typecheck, and one the CHECK lacks fails the case below.
   * `included` and `provider` (stop-pricing-subscriptions) are resolver sources the CHECK
   * deliberately does NOT admit: a subscription never batches and the billing setting never
   * reaches the batch path, so they are excluded here and a new source must be added or excluded
   * on purpose. */
  const SOURCES: Record<Exclude<PriceSource, 'included' | 'provider'>, true> = {
    model: true,
    local: true,
    bundled: true,
    refresh: true,
    manual: true,
    native_family: true,
    listed: true,
  };

  /** The migrations folder truncated just before this change's migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(MARKER),
    );
    if (at < 0) throw new Error('synchronous-price migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-syncprice-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const columnsOf = async (table: string): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
        [table],
      )
    ).rows.map((r) => r.column_name);
  const rowsOf = async (table: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;
  /** Every index of the database's own schema, by name. */
  const indexesOf = async (): Promise<Map<string, string>> =>
    new Map(
      (
        await pool.query<{ indexname: string; indexdef: string }>(
          `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
           ORDER BY indexname`,
        )
      ).rows.map((r) => [r.indexname, r.indexdef]),
    );
  const allNull = Object.fromEntries(Object.keys(TYPES).map((column) => [column, null]));

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    // `DROP DATABASE … WITH (FORCE)` in afterAll terminates any connection still closing; the
    // resulting `57P01` on an idle client must not surface as an uncaught exception.
    pool.on('error', () => undefined);
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('adds seven nullable, defaultless columns and one index without touching existing data', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    for (const column of Object.keys(TYPES)) {
      expect(await columnsOf('batch_job')).not.toContain(column); // the "before" world
    }

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-syncprice@example.test')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO tier (id, owner_user_id, key) VALUES ('T-night', $1, 'overnight')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES ('A-1', $1, 'one', 'h1', 'poly_aaaa1111', 'claude_code')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_log
         (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
          input_price_snapshot, output_price_snapshot, price_source, usage_estimated, cost,
          billed, duration_ms, status, price_mode, batch_id)
       VALUES ('L-1', $1, 'explicit', 'explicit tier overnight batch', 100, 4, 1, 5, 'bundled',
               false, 0.0002, true, 5, 'success', 'batch', 'J-bridge-completed-settled')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO request_attempt
         (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens, cost,
          status, usage_estimated)
       VALUES ('RA-1', 'L-1', $1, 0, 100, 4, 0.001, 'error', true)`,
      [OWNER],
    );
    // Jobs of every status and origin, settled and not, each with its batch snapshot and, for
    // a bridged one, its claim and turn state.
    for (const status of BATCH_JOB_STATUSES) {
      const terminal = isBatchJobTerminal(status);
      for (const origin of ['api', 'bridge'] as const) {
        for (const settled of terminal ? [true, false] : [false]) {
          const id = `J-${origin}-${status}${settled ? '-settled' : ''}`;
          const bridged = origin === 'bridge';
          await pool.query(
            `INSERT INTO batch_job
               (id, owner_user_id, agent_id, provider_id, model_id, endpoint, protocol, status,
                item_count, estimated_input_tokens, price_mode, input_price_snapshot,
                output_price_snapshot, price_version_id, price_source, completion_window_ms,
                terminal_at, settled_cost_micros, origin, bridge_slot, bridge_closed_at,
                bridge_delivered_at, bridge_turn_id, bridge_attempt)
             VALUES ($1, $2, 'A-1', 'P-api', 'M-1', '/v1/messages', 'anthropic_compatible', $3,
                     1, 400, 'batch', 1, 5, 'MP-1', 'bundled', 86400000, $4, $5, $6, $7, $8, $9,
                     $10, $11)`,
            [
              id,
              OWNER,
              status,
              terminal ? new Date() : null,
              settled ? 420 : null,
              origin,
              bridged ? 0 : null,
              bridged && terminal ? new Date() : null,
              bridged && settled ? new Date() : null,
              bridged ? id : null,
              bridged ? 1 : null,
            ],
          );
        }
      }
    }

    const tables = ['batch_job', ...UNTOUCHED];
    const colsBefore: Record<string, string[]> = {};
    const rowsBefore: Record<string, Record<string, unknown>[]> = {};
    for (const table of tables) {
      colsBefore[table] = await columnsOf(table);
      rowsBefore[table] = await rowsOf(table);
    }
    const indexesBefore = await indexesOf();

    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });

    const added = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'batch_job' AND column_name = ANY($1)
       ORDER BY column_name`,
      [Object.keys(TYPES)],
    );
    expect(added.rows).toEqual(
      Object.keys(TYPES)
        .sort()
        .map((column_name) => ({
          column_name,
          data_type: TYPES[column_name],
          is_nullable: 'YES',
          column_default: null,
        })),
    );
    // The table holds exactly its old columns plus these, and no other table gains one.
    expect(await columnsOf('batch_job')).toEqual(
      [...colsBefore['batch_job']!, ...Object.keys(TYPES)].sort(),
    );
    for (const table of UNTOUCHED) {
      const later =
        table === 'agent' ? LATER_AGENT_COLUMNS : table === 'request_log' ? LATER_LOG_COLUMNS : [];
      expect((await columnsOf(table)).filter((c) => !later.includes(c))).toEqual(colsBefore[table]);
      expect(
        (await rowsOf(table)).map((row) =>
          Object.fromEntries(Object.entries(row).filter(([c]) => !later.includes(c))),
        ),
      ).toEqual(rowsBefore[table]);
    }
    // Every old job reads NULL in each (no backfill), and no other value moved.
    const after = await rowsOf('batch_job');
    expect(after).toHaveLength(rowsBefore['batch_job']!.length);
    expect(after).toEqual(rowsBefore['batch_job']!.map((row) => ({ ...row, ...allNull })));
    // The index set is the prior one plus exactly the index the plan checks required.
    const indexes = await indexesOf();
    const definition = indexes.get(NEW_INDEX) ?? '';
    indexes.delete(NEW_INDEX);
    expect(indexes).toEqual(indexesBefore);
    expect(definition).toContain('ON public.batch_job USING btree (owner_user_id, ');
    expect(definition).toContain(
      "'completed'::text, 'failed'::text, 'expired'::text, 'cancelled'::text",
    );
    expect(definition).toMatch(/submitted_at DESC, id DESC\)$/);
  }, 120_000);

  it('refuses an inconsistent snapshot, and takes every source label for either origin', async () => {
    const reject = (p: Promise<unknown>, constraint: string) =>
      expect(p).rejects.toMatchObject({ code: '23514', constraint });
    const set = (id: string, values: Record<string, unknown>): Promise<unknown> => {
      const names = Object.keys(values);
      return pool.query(
        `UPDATE batch_job SET ${names.map((n, i) => `${n} = $${String(i + 2)}`).join(', ')}
         WHERE id = $1`,
        [id, ...Object.values(values)],
      );
    };
    const pair = {
      sync_input_price_snapshot: 3,
      sync_output_price_snapshot: 15,
      sync_price_source: 'bundled',
    };
    for (const missing of Object.keys(pair)) {
      await reject(
        set('J-api-in_progress', { ...pair, [missing]: null }),
        'batch_job_sync_price_pair',
      );
    }
    for (const alone of Object.entries(pair)) {
      await reject(
        set('J-api-in_progress', Object.fromEntries([alone])),
        'batch_job_sync_price_pair',
      );
    }
    for (const id of ['J-api-in_progress', 'J-bridge-in_progress']) {
      for (const source of Object.keys(SOURCES)) {
        await set(id, { ...pair, sync_price_source: source });
      }
      // The cache rates are optional beside the pair.
      await set(id, {
        sync_cache_read_price_snapshot: 0.3,
        sync_cache_write_price_snapshot: 3.75,
        sync_cache_write_1h_price_snapshot: null,
      });
      for (const source of ['documented_rule', 'guess']) {
        await reject(
          set(id, { ...pair, sync_price_source: source }),
          'batch_job_sync_price_source_valid',
        );
      }
      await set(id, { sync_equivalent_micros: 0 });
      await set(id, { sync_equivalent_micros: 28_000 });
      await reject(set(id, { sync_equivalent_micros: -1 }), 'batch_job_sync_equivalent_nonneg');
    }
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    const applied = await appliedCount();
    const cols = await columnsOf('batch_job');
    const rows = await rowsOf('batch_job');
    const indexes = await indexesOf();
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    expect(await columnsOf('batch_job')).toEqual(cols);
    expect(await rowsOf('batch_job')).toEqual(rows);
    expect(await indexesOf()).toEqual(indexes);
  }, 60_000);

  it('an older image that never names the new columns still submits and settles', async () => {
    await pool.query(
      `INSERT INTO batch_job
         (id, owner_user_id, agent_id, provider_id, model_id, endpoint, protocol, status,
          item_count, estimated_input_tokens, price_mode, input_price_snapshot,
          output_price_snapshot, price_source, completion_window_ms)
       VALUES ('J-old', $1, 'A-1', 'P-api', 'M-1', '/v1/messages', 'anthropic_compatible',
               'finalizing', 1, 10, 'batch', 1, 5, 'bundled', 86400000)`,
      [OWNER],
    );
    await pool.query(
      `UPDATE batch_job SET status = 'completed', completed_count = 1, settled_cost_micros = 42,
         terminal_at = now(), updated_at = now()
       WHERE id = 'J-old'`,
    );
    const [row] = (await pool.query(`SELECT * FROM batch_job WHERE id = 'J-old'`)).rows as Record<
      string,
      unknown
    >[];
    expect(row).toMatchObject({ status: 'completed', ...allNull });
  }, 60_000);
});

describe('client version mode migration', () => {
  it('adds a pinned default to the existing singleton and enforces the mode constraint', async () => {
    const { DATABASE_URL } = loadConfig<{ DATABASE_URL: string }>();
    const dbName = `polyrouter_versions_${Math.random().toString(36).slice(2, 10)}`;
    const admin = new Pool({ connectionString: adminUrl(DATABASE_URL), max: 1 });
    const full = resolveMigrationsFolder();
    const previous = mkdtempSync(join(tmpdir(), 'polyrouter-client-versions-'));
    let pool: Pool | undefined;
    let created = false;
    try {
      const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
        entries: Array<{ tag: string }>;
      };
      const migration = journal.entries.findIndex(({ tag }) =>
        readFileSync(join(full, `${tag}.sql`), 'utf8').includes('ADD COLUMN "client_version_mode"'),
      );
      expect(migration).toBeGreaterThan(0);
      const entries = journal.entries.slice(0, migration);
      mkdirSync(join(previous, 'meta'));
      writeFileSync(
        join(previous, 'meta', '_journal.json'),
        JSON.stringify({ ...journal, entries }),
      );
      for (const { tag } of entries) {
        writeFileSync(join(previous, `${tag}.sql`), readFileSync(join(full, `${tag}.sql`)));
      }

      await admin.query(`CREATE DATABASE ${dbName}`);
      created = true;
      pool = new Pool({ connectionString: adminUrl(DATABASE_URL, dbName), max: 1 });
      await migrate(drizzle(pool), { migrationsFolder: previous });
      await pool.query(
        `UPDATE instance_settings SET registration_mode = 'open' WHERE id = 'singleton'`,
      );
      const before = (await pool.query(`SELECT * FROM instance_settings`)).rows;
      expect(before).toHaveLength(1);

      await runMigrations(drizzle(pool));
      expect((await pool.query(`SELECT * FROM instance_settings`)).rows).toEqual([
        // breaker_threshold (add-breaker-threshold-setting) leaves existing rows null.
        { ...before[0], client_version_mode: 'pinned', breaker_threshold: null },
      ]);
      for (const bad of [0, 101]) {
        await expect(
          pool.query(`UPDATE instance_settings SET breaker_threshold = $1`, [bad]),
        ).rejects.toMatchObject({
          code: '23514',
          constraint: 'instance_settings_breaker_threshold',
        });
      }
      for (const good of [1, 100, null]) {
        await pool.query(`UPDATE instance_settings SET breaker_threshold = $1`, [good]);
      }
      await expect(
        pool.query(`UPDATE instance_settings SET client_version_mode = 'unknown'`),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'instance_settings_client_version_mode',
      });
      expect((await pool.query(`SELECT client_version_mode FROM instance_settings`)).rows).toEqual([
        { client_version_mode: 'pinned' },
      ]);
    } finally {
      await pool?.end();
      try {
        if (created) await admin.query(`DROP DATABASE ${dbName}`);
      } finally {
        await admin.end();
        rmSync(previous, { recursive: true, force: true });
      }
    }
  }, 60_000);
});

describe('model.owner_reasoning_efforts migration (database-schema, add-reasoning-effort-mapping)', () => {
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_re_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  const dirs: string[] = [];
  const OWNER = 'u-mig-re';
  const COLUMN = 'owner_reasoning_efforts';
  const ADD_COLUMN = `ADD COLUMN "${COLUMN}"`;

  const journalOf = (): { entries: { tag: string }[] } =>
    JSON.parse(readFileSync(join(resolveMigrationsFolder(), 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
  /** The journal PREFIX `[0, upto)`: comparing against the prefix that ends right after THIS
   * migration means a later change's migration can never perturb what is judged here. */
  function prefixFolder(upto: number): string {
    const full = resolveMigrationsFolder();
    const journal = journalOf();
    const entries = journal.entries.slice(0, upto);
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-re-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'meta'));
    writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const e of entries) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }
  const ownIndex = (): number => {
    const full = resolveMigrationsFolder();
    const at = journalOf().entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(ADD_COLUMN),
    );
    if (at < 0) throw new Error(`${COLUMN} migration not found in the journal`);
    return at;
  };

  const modelColumns = async (): Promise<string[]> =>
    (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'model' ORDER BY column_name`,
      )
    ).rows.map((r) => r.column_name);
  const modelRows = async (): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM model ORDER BY id`)).rows;
  const appliedCount = async (): Promise<number> =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`))
      .rows[0]!.n;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it('is an additive nullable column: every existing model row is untouched and reads NULL', async () => {
    await migrate(drizzle(pool), { migrationsFolder: prefixFolder(ownIndex()) });
    expect(await modelColumns()).not.toContain(COLUMN); // the "before" world

    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-re@example.test')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO provider (id, owner_user_id, name, kind, protocol)
       VALUES ('P-re', $1, 'P-re', 'custom', 'openai_compatible')`,
      [OWNER],
    );
    for (const id of ['M-1', 'M-2', 'M-3']) {
      await pool.query(
        `INSERT INTO model (id, provider_id, external_model_id) VALUES ($1, 'P-re', $1)`,
        [id],
      );
    }
    const colsBefore = await modelColumns();
    const rowsBefore = await modelRows();
    expect(rowsBefore).toHaveLength(3);

    await migrate(drizzle(pool), { migrationsFolder: prefixFolder(ownIndex() + 1) });

    // text[], nullable, no default: nothing is rewritten or backfilled.
    const col = await pool.query(
      `SELECT data_type, udt_name, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'model' AND column_name = $1`,
      [COLUMN],
    );
    expect(col.rows).toEqual([
      { data_type: 'ARRAY', udt_name: '_text', is_nullable: 'YES', column_default: null },
    ]);
    expect(await modelColumns()).toEqual([...colsBefore, COLUMN].sort());
    const rowsAfter = await modelRows();
    expect(rowsAfter).toHaveLength(3);
    for (const r of rowsAfter) expect(r[COLUMN]).toBeNull();
    expect(rowsAfter.map(({ [COLUMN]: _v, ...rest }) => rest)).toEqual(rowsBefore);
  }, 120_000);

  it('stores a list, an empty list and NULL as three distinct states, and a deleted provider leaves no orphan', async () => {
    await pool.query(`UPDATE model SET ${COLUMN} = ARRAY['low','high'] WHERE id = 'M-1'`);
    await pool.query(`UPDATE model SET ${COLUMN} = ARRAY[]::text[] WHERE id = 'M-2'`);
    const rows = await pool.query<{ id: string; v: string[] | null }>(
      `SELECT id, ${COLUMN} AS v FROM model ORDER BY id`,
    );
    expect(rows.rows).toEqual([
      { id: 'M-1', v: ['low', 'high'] },
      { id: 'M-2', v: [] },
      { id: 'M-3', v: null },
    ]);
    await pool.query(`DELETE FROM provider WHERE id = 'P-re'`);
    expect((await modelRows()).length).toBe(0);
  }, 60_000);

  it('a second boot-time migration run is a no-op: no error, nothing reapplied, schema unchanged', async () => {
    await runMigrations(drizzle(pool));
    const applied = await appliedCount();
    const cols = await modelColumns();
    const rowsBefore = await modelRows();
    await runMigrations(drizzle(pool));
    await runMigrations(drizzle(pool));
    expect(await appliedCount()).toBe(applied);
    expect(await modelColumns()).toEqual(cols);
    expect(await modelRows()).toEqual(rowsBefore);
  }, 120_000);
});

describe('agent.model_listing migration (database-schema, add-model-listing-scope)', () => {
  const OWNER = 'u-mig-ml';
  const MARKER = 'ADD COLUMN "model_listing"';
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_ml_${process.pid}_${Date.now()}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;

  /** The migrations folder truncated just before this change's migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(MARKER),
    );
    if (at < 0) throw new Error('model_listing migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-ml-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const agentRows = async (): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM agent ORDER BY id`)).rows;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    pool.on('error', () => undefined);
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('is additive: existing agents read `all` and no other value changes', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-ml@example.test')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES ('A-ml', $1, 'a', 'h', 'poly_ml', 'curl')`,
      [OWNER],
    );
    const before = await agentRows();
    expect(before[0]).not.toHaveProperty('model_listing'); // the "before" world

    await runMigrations(drizzle(pool));

    const col = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'agent' AND column_name = 'model_listing'`,
    );
    expect(col.rows).toEqual([
      { data_type: 'text', is_nullable: 'NO', column_default: "'all'::text" },
    ]);
    const after = await agentRows();
    expect(after.map((r) => r['model_listing'])).toEqual(['all']);
    const unchanged = after.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([c]) => !LATER_AGENT_COLUMNS.includes(c))),
    );
    expect(unchanged).toEqual(before);
  }, 120_000);

  it("rejects a mode other than 'all' or 'tiers' and keeps the stored value", async () => {
    await expect(
      pool.query(`UPDATE agent SET model_listing = 'models' WHERE id = 'A-ml'`),
    ).rejects.toThrow(/agent_model_listing_valid/);
    await expect(
      pool.query(
        `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type, model_listing)
         VALUES ('A-ml2', $1, 'b', 'h', 'poly_ml2', 'curl', 'models')`,
        [OWNER],
      ),
    ).rejects.toThrow(/agent_model_listing_valid/);
    expect((await agentRows()).map((r) => r['model_listing'])).toEqual(['all']);
  }, 60_000);
});

describe('agent limit columns migration (database-schema, add-agent-rate-and-concurrency-caps)', () => {
  const OWNER = 'u-mig-ml';
  const MARKER = 'ADD COLUMN "max_concurrent"';
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_al_${process.pid}_${Date.now()}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;

  /** The migrations folder truncated just before this change's migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(MARKER),
    );
    if (at < 0) throw new Error('agent limits migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-ml-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const agentRows = async (): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM agent ORDER BY id`)).rows;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    pool.on('error', () => undefined);
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('is additive: existing agents read no limit and no other value changes', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-al@example.test')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type)
       VALUES ('A-al', $1, 'a', 'h', 'poly_al', 'curl')`,
      [OWNER],
    );
    const before = await agentRows();

    await runMigrations(drizzle(pool));

    const after = await agentRows();
    expect(after).toEqual(
      before.map((row) => ({
        ...row,
        max_requests_per_minute: null,
        max_concurrent: null,
        // Added by a later migration, which `runMigrations` also applies.
        silent_after_minutes: null,
        default_tier_key: null,
        auto_thinking_effort: null,
      })),
    );
    for (const column of ['max_requests_per_minute', 'max_concurrent']) {
      for (const value of [0, -1, 100_001]) {
        await expect(
          pool.query(`UPDATE agent SET ${column} = $1 WHERE id = 'A-al'`, [value]),
        ).rejects.toThrow(/_range/);
      }
    }
  }, 120_000);
});

describe('agent silence threshold migration (database-schema, add-agent-health-alerts)', () => {
  const OWNER = 'u-mig-sa';
  const MARKER = 'ADD COLUMN "silent_after_minutes"';
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_sa_${process.pid}_${Date.now()}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;

  /** The migrations folder truncated just before this change's migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(MARKER),
    );
    if (at < 0) throw new Error('agent silence migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-sa-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const agentRows = async (): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM agent ORDER BY id`)).rows;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    pool.on('error', () => undefined);
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('is additive, refuses an out-of-range value, and a second boot reapplies nothing', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-sa@example.test')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type,
         bridge_ready, last_used_at)
       VALUES ('A-sa', $1, 'a', 'h', 'poly_sa', 'curl', true, now())`,
      [OWNER],
    );
    const before = await agentRows();

    await runMigrations(drizzle(pool));

    expect(await agentRows()).toEqual(
      // `default_tier_key` is added by a later migration, which `runMigrations` also applies.
      before.map((row) => ({
        ...row,
        silent_after_minutes: null,
        default_tier_key: null,
        auto_thinking_effort: null,
      })),
    );
    const set = (value: number | null): Promise<unknown> =>
      pool.query(`UPDATE agent SET silent_after_minutes = $1 WHERE id = 'A-sa'`, [value]);
    for (const value of [4, 43_201]) await expect(set(value)).rejects.toThrow(/_range/);
    for (const value of [5, 43_200, null]) await set(value);
    await expect(runMigrations(drizzle(pool))).resolves.toBeUndefined();
  }, 120_000);
});

describe('agent default tier migration (database-schema, add-agent-default-tier)', () => {
  const OWNER = 'u-mig-dt';
  const MARKER = 'ADD COLUMN "default_tier_key"';
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_dt_${process.pid}_${Date.now()}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;

  /** The migrations folder truncated just before this change's migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(MARKER),
    );
    if (at < 0) throw new Error('agent default tier migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-dt-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const agentRows = async (): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM agent ORDER BY id`)).rows;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    pool.on('error', () => undefined);
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('is additive: existing agents read null, and the column takes a key and null', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-dt@example.test')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type,
         bridge_ready, last_used_at)
       VALUES ('A-dt', $1, 'a', 'h', 'poly_dt', 'curl', true, now())`,
      [OWNER],
    );
    const before = await agentRows();

    await runMigrations(drizzle(pool));

    expect(await agentRows()).toEqual(
      before.map((row) => ({ ...row, default_tier_key: null, auto_thinking_effort: null })),
    );
    // No foreign key: a key naming no tier is storable.
    for (const value of ['heavy', null]) {
      await pool.query(`UPDATE agent SET default_tier_key = $1 WHERE id = 'A-dt'`, [value]);
      expect((await agentRows())[0]!['default_tier_key']).toBe(value);
    }
    await expect(runMigrations(drizzle(pool))).resolves.toBeUndefined();
  }, 120_000);
});

describe('sticky switch migration (database-schema, add-sticky-auto-routing)', () => {
  const OWNER = 'u-mig-st';
  const MARKER = 'ADD COLUMN "sticky_enabled"';
  const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
  const dbName = `polyrouter_mig_st_${process.pid}_${Date.now()}`;
  let admin: Pool;
  let pool: Pool;
  let partialDir: string;

  /** The migrations folder truncated just before this change's migration. */
  function partialFolder(): string {
    const full = resolveMigrationsFolder();
    const journal = JSON.parse(readFileSync(join(full, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((e) =>
      readFileSync(join(full, `${e.tag}.sql`), 'utf8').includes(MARKER),
    );
    if (at < 0) throw new Error('sticky switch migration not found in the journal');
    const dir = mkdtempSync(join(tmpdir(), 'polyrouter-mig-st-'));
    mkdirSync(join(dir, 'meta'));
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );
    for (const e of journal.entries.slice(0, at)) {
      writeFileSync(join(dir, `${e.tag}.sql`), readFileSync(join(full, `${e.tag}.sql`)));
    }
    return dir;
  }

  const rows = async (): Promise<Record<string, unknown>[]> =>
    (await pool.query(`SELECT * FROM routing_settings ORDER BY id`)).rows;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl(databaseUrl), max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } catch (error) {
      throw new Error(`${COMPOSE_HINT}\n(${(error as Error).message})`);
    }
    pool = new Pool({ connectionString: adminUrl(databaseUrl, dbName), max: 2 });
    pool.on('error', () => undefined);
    partialDir = partialFolder();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
    if (partialDir !== undefined) rmSync(partialDir, { recursive: true, force: true });
  });

  it('is additive: existing preferences read the switch off, with no CHECK tying it to L1', async () => {
    await migrate(drizzle(pool), { migrationsFolder: partialDir });
    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'mig', 'mig-st@example.test')`,
      [OWNER],
    );
    await pool.query(
      `INSERT INTO routing_settings (id, owner_user_id, structural_enabled, cascade_enabled)
       VALUES ('rs-st', $1, true, false)`,
      [OWNER],
    );
    const before = await rows();

    await runMigrations(drizzle(pool));

    expect(await rows()).toEqual(before.map((row) => ({ ...row, sticky_enabled: false })));
    // A build rolled back to before this column can still turn structural off.
    await pool.query(`UPDATE routing_settings SET sticky_enabled = true`);
    await expect(
      pool.query(
        `UPDATE routing_settings SET structural_enabled = false, semantic_enabled = false`,
      ),
    ).resolves.toBeDefined();
    await expect(runMigrations(drizzle(pool))).resolves.toBeUndefined();
  }, 120_000);
});
