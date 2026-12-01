// add-batch-bridge task 11.3 (design D17): the privacy statement, proved with sentinels.
//
// A request whose body carries a PROMPT sentinel is bridged through submission, a forced
// concurrent identical claim, re-attach, settlement, delivery and erasure of its digest, and its
// upstream result carries a RESULT sentinel. Then every place the system could have kept either
// is searched:
//
//  - every table of the database, through `row_to_json(t)::text`, so a value in ANY column type
//    (text, varchar, jsonb, an array, a column nobody listed) is found, with a guard that the
//    scan read real rows and found the digest exactly where it is meant to be while it is set;
//  - every application log line the process wrote (every level), a `/metrics` scrape, every Redis
//    key and value, the job's reads (`/v1/batches/:id`, `/api/batches`) and the dashboard events;
//  - the result sentinel must appear only in the bytes delivered to the client.
//
// A forced upstream count above the item count (while the digest is still set) must be clamped
// and succeed, and a claim conflict must raise no database error at all: no error log line, and
// not one rolled-back transaction in the database's own statistics.
//
// add-bridge-dashboard task 6.3: the dashboard's reads of the bridge are searched too, while the
// job still holds its digest: what each answers, and what each binds.
import { randomUUID } from 'node:crypto';
import { ConsoleLogger, Logger } from '@nestjs/common';
import { loadConfig } from '@polyrouter/shared';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { StubBatch } from '../proxy/stub-upstream';
import { completeStubBatch } from '../proxy/stub-upstream';
import {
  DIGEST_SHAPE,
  everyString,
  spyOnStatements,
  type CapturedStatement,
} from '../analytics/bridge-insights-support';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import {
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  eventually,
  gate,
  jobOf,
  jobsOf,
  post,
  runtime,
  sweepAll,
  wire,
  type RawCall,
} from './support';
import { addWalkTier, attemptNo, failItem, heldCall, quickWaiters } from './walk-support';

const HOUR = 3_600_000;
const MINUTE = 60_000;
/** A field no answer may carry: the digest, the slot, or a claim timestamp under its column's
 * name. (`deliveredAt` and `claimOpen` are the facts the views are meant to state.) */
const CLAIM_FIELD = /^(bridge_?(key|slot|closed_?at|delivered_?at)|closed_?at)$/i;
const POLL = { 'x-polyrouter-bridge-hold': '0' } as const;

/** Every log method a `Logger` or the console exposes: a line at ANY level counts, because the
 * level filter lives below these calls and an operator can turn debug logging on. */
const LOG_METHODS = ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const;

/** Collects what the process logs through Nest's `Logger` (instance and static) and the console. */
function captureLogs(): { lines: string[]; text(): string } {
  const lines: string[] = [];
  const keep = (args: unknown[]): void => {
    lines.push(
      args
        .map((a) => {
          if (typeof a === 'string') return a;
          try {
            return JSON.stringify(a, Object.getOwnPropertyNames(a as object));
          } catch {
            return String(a);
          }
        })
        .join(' '),
    );
  };
  for (const m of LOG_METHODS) {
    jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => keep(a));
    jest.spyOn(ConsoleLogger.prototype, m).mockImplementation((...a: unknown[]) => keep(a));
    jest.spyOn(Logger, m).mockImplementation((...a: unknown[]) => keep(a));
  }
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, m).mockImplementation((...a: unknown[]) => keep(a));
  }
  return { lines, text: () => lines.join('\n') };
}

/** The whole database, one `row_to_json(t)::text` scan per base table: how many rows it holds and
 * how many of them mention each needle. */
async function scanTables(
  pool: Pool,
  needles: Record<string, string>,
): Promise<Array<{ table: string; rows: number; hits: Record<string, number> }>> {
  const tables = (
    await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
    )
  ).rows.map((r) => r.table_name);
  const names = Object.keys(needles);
  const out: Array<{ table: string; rows: number; hits: Record<string, number> }> = [];
  for (const table of tables) {
    const filters = names
      .map(
        (_n, i) =>
          `count(*) FILTER (WHERE strpos(row_to_json(t)::text, $${String(i + 1)}) > 0)::int AS h${String(i)}`,
      )
      .join(', ');
    const res = await pool.query<Record<string, number>>(
      `SELECT count(*)::int AS n, ${filters} FROM "${table}" t`,
      names.map((n) => needles[n]!),
    );
    const row = res.rows[0]!;
    out.push({
      table,
      rows: row['n']!,
      hits: Object.fromEntries(names.map((n, i) => [n, row[`h${String(i)}`]!])),
    });
  }
  return out;
}

/** Every Redis key and its value, rendered as text, so a needle in a key name or any value type
 * is found. */
async function redisDump(h: BatchHarness): Promise<{ keys: number; text: string }> {
  const parts: string[] = [];
  let keys = 0;
  const stream = h.redis.scanStream({ match: '*', count: 500 });
  const found: string[] = [];
  for await (const batch of stream as AsyncIterable<string[]>) found.push(...batch);
  for (const key of found) {
    keys += 1;
    parts.push(key);
    const type = await h.redis.type(key);
    try {
      if (type === 'string') parts.push((await h.redis.get(key)) ?? '');
      else if (type === 'hash') parts.push(JSON.stringify(await h.redis.hgetall(key)));
      else if (type === 'list') parts.push(JSON.stringify(await h.redis.lrange(key, 0, -1)));
      else if (type === 'set') parts.push(JSON.stringify(await h.redis.smembers(key)));
      else if (type === 'zset') parts.push(JSON.stringify(await h.redis.zrange(key, 0, -1)));
      else if (type === 'stream') parts.push(JSON.stringify(await h.redis.xrange(key, '-', '+')));
    } catch {
      // A key that expired between the scan and the read holds nothing now.
    }
  }
  return { keys, text: parts.join('\n') };
}

describe('the bridge stores nothing prompt-shaped beyond its erasable digest (add-batch-bridge task 11.3)', () => {
  const PROMPT = `psent-${randomUUID()}`;
  const RESULT = `rsent-${randomUUID()}`;
  let h: BatchHarness;
  let server: App;
  let logs: ReturnType<typeof captureLogs>;
  const userIds: string[] = [];
  const events: string[] = [];

  /** Every dashboard read that describes a bridged job, with the statements each one issued. */
  async function dashboardReads(
    t: Tenant,
    jobId: string,
  ): Promise<Array<{ path: string; body: unknown; statements: CapturedStatement[] }>> {
    const from = encodeURIComponent(new Date(Date.now() - 24 * HOUR).toISOString());
    const to = encodeURIComponent(new Date(Date.now() + MINUTE).toISOString());
    const reads = [];
    for (const path of [
      '/api/analytics/bridge/held',
      `/api/analytics/bridge/summary?from=${from}&to=${to}`,
      `/api/analytics/requests?from=${from}&to=${to}`,
      '/api/batches',
      `/api/batches/${jobId}`,
    ]) {
      const spy = spyOnStatements(h);
      try {
        const res = await request(server).get(path).set('x-test-user', t.userId);
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
        reads.push({ path, body: res.body as unknown, statements: spy.statements });
      } finally {
        spy.restore();
      }
    }
    return reads;
  }

  /** None of the reads, and none of the job's nudges, says anything prompt-shaped; no statement
   * binds the digest the row holds, and the analytics statements name its column only as the
   * held read's nullness predicate. */
  function expectNothingPromptShaped(
    reads: Awaited<ReturnType<typeof dashboardReads>>,
    jobId: string,
    digest: string,
  ): void {
    const nudges = events
      .map((e) => JSON.parse(e) as { type: string; id?: string })
      .filter((e) => e.type === 'batch.updated' && e.id === jobId);
    expect(nudges.length).toBeGreaterThan(0);
    for (const { path, body } of [...reads, { path: 'batch.updated', body: nudges }]) {
      const strings = everyString(body);
      expect({
        path,
        prompt: strings.some((s) => s.includes(PROMPT)),
        result: strings.some((s) => s.includes(RESULT)),
        digest: strings.filter((s) => DIGEST_SHAPE.test(s) || s.includes(digest)),
        claim: strings.filter((s) => CLAIM_FIELD.test(s)),
      }).toEqual({ path, prompt: false, result: false, digest: [], claim: [] });
    }
    for (const { path, statements } of reads) {
      expect(statements.length).toBeGreaterThan(0);
      expect({ path, bound: statements.some((s) => s.values.includes(digest)) }).toEqual({
        path,
        bound: false,
      });
      if (!path.startsWith('/api/analytics/')) continue;
      const named = statements.filter((s) =>
        s.text.replaceAll('"batch_job"."bridge_key" is not null', '').includes('bridge_key'),
      );
      expect({ path, named: named.map((s) => s.text) }).toEqual({ path, named: [] });
    }
  }

  beforeAll(async () => {
    // Before the harness boots, so the boot's own lines are scanned too.
    logs = captureLogs();
    h = await createBatchHarness({ withBridge: true, withPoller: true, withAnalytics: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    // The dashboard event stream, as every owner's connection would see it (`publishToOwner`
    // is the one door: spying it records exactly what a connected dashboard is sent).
    const publish = h.events.publishToOwner.bind(h.events);
    jest.spyOn(h.events, 'publishToOwner').mockImplementation((p, e) => {
      events.push(JSON.stringify(e));
      publish(p, e);
    });
  }, 90_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await h.close(userIds);
  });

  it('a prompt-carrying request leaves no prompt anywhere, shows no digest, and a result reaches only its caller', async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    const t: Tenant = await bridgeTenant(h, userIds, 'privacy', { budget: { amount: 100 } });
    const tier = await addTier(h, t, { tier: 't-privacy', shape: 'or', model: 'privacy-model' });
    const body = wire('openai', tier.tier, {
      messages: [{ role: 'user', content: `please keep ${PROMPT} to yourself` }],
    });

    // ---- a forced concurrent identical claim: every attempt reaches the claim before any commits
    const parked = gate();
    let reached = 0;
    const realClaim = h.port.bridge.claim.bind(h.port.bridge);
    const claimSpy = jest
      .spyOn(h.port.bridge, 'claim')
      .mockImplementation(async (...args: Parameters<typeof realClaim>) => {
        reached += 1;
        await parked.promise;
        return realClaim(...args);
      });
    const racers = Array.from({ length: 6 }, () =>
      post(server, t, 'openai', body, POLL).then((r) => r),
    );
    await eventually(() => reached >= 6, 'every racer to reach the claim');
    parked.release();
    const answered = await Promise.all(racers);
    claimSpy.mockRestore();
    const [job] = await jobsOf(h, t);
    // One job, one reservation: the conflict was a value, never an error.
    expect(await jobsOf(h, t)).toHaveLength(1);
    expect(answered.map((r) => r.status)).toEqual(Array(6).fill(429));
    expect(new Set(answered.map((r) => r.headers['x-polyrouter-batch-id']))).toEqual(
      new Set([job!.id]),
    );

    // ---- re-attach
    const retry = await post(server, t, 'openai', body, SUBMISSION_HOLD);
    expect(retry.status).toBe(429);
    expect(retry.headers['x-polyrouter-batch-id']).toBe(job!.id);
    const live = await eventually(async () => {
      const row = await jobOf(h, t, job!.id);
      return row.upstreamBatchId !== null ? row : null;
    }, 'the create to land');
    const upstream = h.stub.batches.get(live.upstreamBatchId!) as StubBatch;

    // ---- the digest is on the row while the claim is live; nowhere else
    const digest = (
      await h.pool.query<{ bridge_key: string | null }>(
        'SELECT bridge_key FROM batch_job WHERE id = $1',
        [job!.id],
      )
    ).rows[0]!.bridge_key;
    expect(digest).toMatch(/^[0-9a-f]{16,}$/);
    const needles = { prompt: PROMPT, digest: digest!, result: RESULT };
    const whileSet = await scanTables(h.pool, needles);
    // Non-vacuous: the scan read the job's own row and the tenant's tables...
    expect(whileSet.find((x) => x.table === 'batch_job')!.rows).toBeGreaterThan(0);
    expect(whileSet.reduce((n, x) => n + x.rows, 0)).toBeGreaterThan(5);
    // ... found the digest in exactly ONE table (the job's), and the prompt in none.
    expect(whileSet.filter((x) => x.hits['digest']! > 0).map((x) => x.table)).toEqual([
      'batch_job',
    ]);
    expect(whileSet.find((x) => x.table === 'batch_job')!.hits['digest']).toBe(1);
    // ... and the one place is the `bridge_key` column, not any other column of the row.
    const elsewhere = await h.pool.query(
      `SELECT 1 FROM batch_job t WHERE id = $1
         AND strpos((to_jsonb(t) - 'bridge_key')::text, $2) > 0`,
      [job!.id, digest],
    );
    expect(elsewhere.rowCount).toBe(0);
    expect(whileSet.every((x) => x.hits['prompt'] === 0)).toBe(true);

    // ---- the job's reads never show the digest
    const reads = [
      (await request(server).get(`/v1/batches/${job!.id}`).set('Authorization', `Bearer ${t.key}`))
        .text,
      (await request(server).get('/api/batches').set('x-test-user', t.userId)).text,
      (await request(server).get(`/api/batches/${job!.id}`).set('x-test-user', t.userId)).text,
    ];
    for (const text of reads) {
      expect(text).toContain(job!.id); // a real read, not an empty page
      expect(text).not.toContain(digest);
      expect(text).not.toContain(PROMPT);
    }

    // ---- forced counts above the item count, while the digest is set: the write is clamped
    const sentinelResult = (customId: string) => ({
      custom_id: customId,
      response: { status_code: 200, body: {} },
      error: null,
    });
    upstream.results = [sentinelResult(`pr-${job!.id}`), sentinelResult('another-item')];
    const errorsBefore = logs.lines.filter((l) => /advance failed|violates|constraint/i.test(l));
    await sweepAll(h);
    const clamped = await jobOf(h, t, job!.id);
    expect(clamped).toMatchObject({ completedCount: 1, failedCount: 0 });
    expect(clamped.status).not.toBe('failed');
    expect(logs.lines.filter((l) => /advance failed|violates|constraint/i.test(l))).toEqual(
      errorsBefore,
    );

    // ---- settle (the stub's result carries the result sentinel) and deliver
    completeStubBatch(upstream);
    (
      upstream.results![0]!.response!.body['choices'] as Array<{
        message: { content: string };
      }>
    )[0]!.message.content = `the answer holds ${RESULT}`;
    for (let i = 0; i < 8; i += 1) {
      await sweepAll(h);
      if ((await jobOf(h, t, job!.id)).status === 'completed') break;
    }
    expect((await jobOf(h, t, job!.id)).status).toBe('completed');

    // ---- the dashboard's reads while the result waits to be collected (add-bridge-dashboard)
    const waiting = await dashboardReads(t, job!.id);
    // Real answers, not empty ones: the job is held, in the range, listed and marked.
    expect(waiting[0]!.body).toMatchObject({ awaiting: 1, entries: [{ tier: 't-privacy' }] });
    expect(waiting[1]!.body).toMatchObject({ wait: { entries: [{ tier: 't-privacy' }] } });
    expect(waiting[2]!.body).toMatchObject({
      rows: [{ batchId: job!.id, bridge: { claimOpen: true, deliveredAt: null } }],
    });
    expect(JSON.stringify([waiting[3]!.body, waiting[4]!.body])).toContain(job!.id);
    expectNothingPromptShaped(waiting, job!.id, digest!);
    // The positive control: the same spy does see a statement that binds the digest.
    const control = spyOnStatements(h);
    try {
      await control.pool.query('SELECT 1 WHERE $1::text IS NOT NULL', [digest]);
      expect(control.statements.some((s) => s.values.includes(digest))).toBe(true);
    } finally {
      control.restore();
    }

    const delivered = await post(server, t, 'openai', body, SUBMISSION_HOLD);
    expect(delivered.status).toBe(200);
    // The result sentinel reaches the client that asked, in the bytes of its response.
    expect(delivered.text).toContain(RESULT);
    await eventually(
      async () => (await jobOf(h, t, job!.id)).bridgeDeliveredAt !== null,
      'the delivery to be stamped',
    );

    // ---- and after its delivery, while the row still holds the digest
    const answeredReads = await dashboardReads(t, job!.id);
    expect(answeredReads[2]!.body).toMatchObject({
      rows: [{ batchId: job!.id, bridge: { deliveredAt: expect.any(String) as string } }],
    });
    expectNothingPromptShaped(answeredReads, job!.id, digest!);

    // ---- erasure: the claim closes past its grace, then its digest goes one window later
    await h.pool.query(
      `UPDATE batch_job SET bridge_delivered_at = bridge_delivered_at - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
      [job!.id, runtime.redeliveryGraceMs + MINUTE],
    );
    expect((await h.sweeps!.closeExpiredClaims()).map((c) => c.id)).toContain(job!.id);
    await h.pool.query(
      `UPDATE batch_job SET bridge_closed_at = bridge_closed_at - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
      [job!.id, runtime.resubmitWindowMs + HOUR],
    );
    expect(await h.sweeps!.eraseDigests()).toBeGreaterThanOrEqual(1);
    expect(
      (await h.pool.query('SELECT bridge_key FROM batch_job WHERE id = $1', [job!.id])).rows[0]!
        .bridge_key,
    ).toBeNull();

    // ---- after erasure NOTHING in the database holds the digest, the prompt or the result
    const after = await scanTables(h.pool, needles);
    expect(after.find((x) => x.table === 'request_log')!.rows).toBeGreaterThan(0);
    expect(after.find((x) => x.table === 'batch_job')!.rows).toBeGreaterThan(0);
    for (const needle of ['prompt', 'digest', 'result']) {
      expect(after.filter((x) => x.hits[needle]! > 0).map((x) => x.table)).toEqual([]);
    }

    // ---- logs (every level), metrics, Redis and the dashboard events
    const logText = logs.text();
    expect(logs.lines.length).toBeGreaterThan(0);
    for (const [name, needle] of Object.entries(needles)) {
      expect({ name, found: logText.includes(needle) }).toEqual({ name, found: false });
    }
    const metrics = (await request(server).get('/metrics')).text;
    expect(metrics).toContain('polyrouter_');
    const dump = await redisDump(h);
    expect(dump.keys).toBeGreaterThan(0);
    const eventText = events.join('\n');
    expect(events.length).toBeGreaterThan(0);
    for (const [name, needle] of Object.entries(needles)) {
      expect({ name, where: 'metrics', found: metrics.includes(needle) }).toEqual({
        name,
        where: 'metrics',
        found: false,
      });
      expect({ name, where: 'redis', found: dump.text.includes(needle) }).toEqual({
        name,
        where: 'redis',
        found: false,
      });
      expect({ name, where: 'events', found: eventText.includes(needle) }).toEqual({
        name,
        where: 'events',
        found: false,
      });
    }
    // No constraint or conflict error ever reached a log line.
    expect(
      logs.lines.filter((l) => /duplicate key|violates|23505|23514|constraint/i.test(l)),
    ).toEqual([]);
  }, 180_000);
});

// A claim conflict is a value, not a database error: not one transaction is rolled back. The
// statistics are read once every backend that took part has exited (a backend flushes them on
// exit), so the app is closed before the count is read; a rollback by another session of the
// shared dev database can add one, so a clean race is searched for among a few, exactly as the
// claim accessor's own suite does: a conflict that rolled back would roll back at least five per
// race and could never be clean.
describe('a bridged claim conflict raises no database error (add-batch-bridge task 11.3)', () => {
  const rollbacks = async (): Promise<number> => {
    const pool = new Pool({
      connectionString: loadConfig<{ DATABASE_URL: string }>().DATABASE_URL,
      max: 1,
    });
    try {
      await pool.query('SELECT pg_stat_force_next_flush()');
      const res = await pool.query<{ n: number }>(
        `SELECT xact_rollback::int AS n FROM pg_stat_database WHERE datname = current_database()`,
      );
      return res.rows[0]!.n;
    } finally {
      await pool.end();
    }
  };

  it('the probe sees a rolled-back transaction when there is one (a control, so a clean count means something)', async () => {
    const control = new Pool({
      connectionString: loadConfig<{ DATABASE_URL: string }>().DATABASE_URL,
      max: 1,
    });
    const before = await rollbacks();
    const client = await control.connect();
    await client.query('BEGIN');
    await client.query('ROLLBACK');
    client.release();
    await control.end(); // the backend exits and flushes its statistics
    expect((await rollbacks()) - before).toBeGreaterThanOrEqual(1);
  });

  async function race(): Promise<{ rolledBack: number; jobs: number; errors: string[] }> {
    const logs = captureLogs();
    const userIds: string[] = [];
    const h = await createBatchHarness({ withBridge: true });
    await h.app.listen(0, '127.0.0.1');
    const server = h.app.getHttpServer() as App;
    await h.redis.set(HEARTBEAT, String(Date.now()));
    const t = await bridgeTenant(h, userIds, 'conflict');
    const tier = await addTier(h, t, { tier: 't-conflict', shape: 'or', model: 'conflict-model' });
    const body = wire('openai', tier.tier, { messages: [{ role: 'user', content: randomUUID() }] });
    const parked = gate();
    let reached = 0;
    const realClaim = h.port.bridge.claim.bind(h.port.bridge);
    jest.spyOn(h.port.bridge, 'claim').mockImplementation(async (...args) => {
      reached += 1;
      await parked.promise;
      return realClaim(...args);
    });
    const before = await rollbacks();
    const racers = Array.from({ length: 6 }, () =>
      post(server, t, 'openai', body, POLL).then((r) => r),
    );
    await eventually(() => reached >= 6, 'every racer to reach the claim');
    parked.release();
    await Promise.all(racers);
    const jobs = (await jobsOf(h, t)).length;
    const errors = logs.lines.filter((l) =>
      /duplicate key|violates|23505|constraint|error/i.test(l),
    );
    jest.restoreAllMocks();
    await h.close(userIds);
    return { rolledBack: (await rollbacks()) - before, jobs, errors };
  }

  it('is a value: one job, no error line, and not one rolled-back transaction', async () => {
    let clean = false;
    for (let attempt = 0; attempt < 3 && !clean; attempt += 1) {
      const out = await race();
      expect(out.jobs).toBe(1);
      expect(out.errors).toEqual([]);
      clean = out.rolledBack === 0;
    }
    expect(clean).toBe(true);
  }, 300_000);
});

// add-bridge-fallback task 13.4: the same statement for a request that walks. A hop moves the
// digest to the next attempt's row and erases it from the one it left; the request the hop
// submits lives only in the waiter's memory; body capture stays off for it whatever the mode; and
// a hop that fails in the database says nothing about the digest.
describe('a walked request stores nothing prompt-shaped (add-bridge-fallback task 13.4)', () => {
  const PROMPT = `psent-${randomUUID()}`;
  let h: BatchHarness;
  let server: App;
  let logs: ReturnType<typeof captureLogs>;
  const userIds: string[] = [];
  const events: string[] = [];
  const open: RawCall[] = [];

  beforeAll(async () => {
    logs = captureLogs();
    h = await createBatchHarness({ withBridge: true, withPoller: true, withBodyCapture: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    quickWaiters(h);
    const publish = h.events.publishToOwner.bind(h.events);
    jest.spyOn(h.events, 'publishToOwner').mockImplementation((p, e) => {
      events.push(JSON.stringify(e));
      publish(p, e);
    });
  }, 90_000);

  afterAll(async () => {
    for (const c of open.splice(0)) c.abort();
    jest.restoreAllMocks();
    await h.close(userIds);
  });

  /** Each attempt of the tenant's turn, with its digest column and whether its claim is closed. */
  const rowsOf = async (t: Tenant): Promise<Array<{ key: string | null; closed: boolean }>> =>
    (
      await h.pool.query<{ key: string | null; closed: boolean }>(
        `SELECT bridge_key AS key, bridge_closed_at IS NOT NULL AS closed FROM batch_job
         WHERE owner_user_id = $1 ORDER BY bridge_attempt`,
        [t.userId],
      )
    ).rows;

  const bodiesOf = async (t: Tenant): Promise<number> => {
    await h.writer!.flush();
    return (await h.pool.query('SELECT 1 FROM request_body WHERE owner_user_id = $1', [t.userId]))
      .rowCount!;
  };

  /** The digest is in the one head row and the prompt in no table at all. */
  async function expectOneDigest(digest: string): Promise<void> {
    const scan = await scanTables(h.pool, { digest, prompt: PROMPT });
    expect(
      scan.filter((x) => x.hits['digest']! > 0).map((x) => [x.table, x.hits['digest']]),
    ).toEqual([['batch_job', 1]]);
    expect(scan.filter((x) => x.hits['prompt']! > 0)).toEqual([]);
  }

  it('erases the digest from each attempt it hops from, and keeps the prompt nowhere', async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    const t = await bridgeTenant(h, userIds, 'walk-privacy', { budget: { amount: 100 } });
    const walk = await addWalkTier(h, t, 'priv', [
      { shape: 'or' },
      { shape: 'or' },
      { shape: 'or' },
    ]);
    await request(server)
      .patch('/api/body-capture')
      .set('x-test-user', t.userId)
      .send({ mode: 'all' })
      .expect(200);
    // A control: under this mode a synchronous request's bodies are captured.
    expect((await post(server, t, 'openai', wire('openai', 'auto'))).status).toBe(200);
    const captured = await bodiesOf(t);
    expect(captured).toBeGreaterThan(0);

    const call = heldCall(server, t, walk.tier, { content: `please keep ${PROMPT} to yourself` });
    open.push(call);
    const a = await attemptNo(h, t, 1);
    const digest = (await rowsOf(t))[0]!.key!;
    expect(digest).toMatch(/^[0-9a-f]{16,}$/);
    await expectOneDigest(digest);

    await failItem(h, t, a.id, 429);
    const b = await attemptNo(h, t, 2);
    expect(await rowsOf(t)).toEqual([
      { key: null, closed: true },
      { key: digest, closed: false },
    ]);
    await expectOneDigest(digest);

    await failItem(h, t, b.id, 429);
    const c = await attemptNo(h, t, 3);
    expect(await rowsOf(t)).toEqual([
      { key: null, closed: true },
      { key: null, closed: true },
      { key: digest, closed: false },
    ]);
    await expectOneDigest(digest);

    // The last entry fails too: the turn ends, announced, and its final row keeps the digest
    // until one resubmission window after its claim closed.
    await failItem(h, t, c.id, 429);
    expect((await call.done).status).toBeGreaterThanOrEqual(400);
    await eventually(() => h.bridgeFailures.length > 0, 'the announcement');
    // The sweep counts every owner's rows, so the row itself says it was not due yet.
    await h.sweeps!.eraseDigests();
    expect((await rowsOf(t))[2]).toEqual({ key: digest, closed: true });
    expect(await bodiesOf(t)).toBe(captured);

    const metrics = (await request(server).get('/metrics')).text;
    const dump = await redisDump(h);
    const places: Record<string, string> = {
      logs: logs.text(),
      metrics,
      redis: dump.text,
      events: events.join('\n'),
      notifications: JSON.stringify(h.bridgeFailures),
    };
    expect(logs.lines.length).toBeGreaterThan(0);
    expect(metrics).toContain('polyrouter_bridge_hops_total');
    for (const [where, text] of Object.entries(places)) {
      expect({ where, prompt: text.includes(PROMPT) }).toEqual({ where, prompt: false });
      expect({ where, digest: text.includes(digest) }).toEqual({ where, digest: false });
    }

    await h.pool.query(
      `UPDATE batch_job SET bridge_closed_at = bridge_closed_at - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
      [c.id, runtime.resubmitWindowMs + HOUR],
    );
    expect(await h.sweeps!.eraseDigests()).toBeGreaterThanOrEqual(1);
    const after = await scanTables(h.pool, { digest, prompt: PROMPT });
    expect(after.find((x) => x.table === 'batch_job')!.rows).toBeGreaterThan(0);
    expect(after.filter((x) => x.hits['digest']! > 0 || x.hits['prompt']! > 0)).toEqual([]);
  }, 180_000);

  it('puts no digest in the error or the log when the hop fails in the database', async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    const t = await bridgeTenant(h, userIds, 'walk-hopfail');
    const walk = await addWalkTier(h, t, 'hopfail', [{ shape: 'or' }, { shape: 'or' }]);
    const call = heldCall(server, t, walk.tier, { content: `keep ${PROMPT}` });
    open.push(call);
    const a = await attemptNo(h, t, 1);
    const digest = (await rowsOf(t))[0]!.key!;
    // This tenant's hop insert fails in the database, quoting the digest as a constraint's
    // DETAIL line would.
    await h.pool.query(`CREATE OR REPLACE FUNCTION bridge_test_fail_hop() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'forced hop failure for %', NEW.bridge_key
          USING ERRCODE = '23514', DETAIL = NEW.bridge_key;
      END $$ LANGUAGE plpgsql`);
    try {
      await h.pool.query(
        `CREATE TRIGGER bridge_test_fail_hop BEFORE INSERT ON batch_job FOR EACH ROW
         WHEN (NEW.owner_user_id = '${t.userId}' AND NEW.bridge_attempt = 2)
         EXECUTE FUNCTION bridge_test_fail_hop()`,
      );
      const before = logs.lines.length;
      await failItem(h, t, a.id, 429);
      const res = await call.done;
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.text).not.toContain(digest);
      expect(res.text).not.toContain('forced hop failure');
      const written = logs.lines.slice(before).join('\n');
      expect(written).not.toContain(digest);
      expect(written).not.toContain(PROMPT);
      expect(await jobsOf(h, t)).toHaveLength(1);
      // The move rolled back whole: the turn is still hop-due with its one claim.
      expect(await rowsOf(t)).toEqual([{ key: digest, closed: false }]);
    } finally {
      await h.pool.query('DROP TRIGGER IF EXISTS bridge_test_fail_hop ON batch_job');
      await h.pool.query('DROP FUNCTION IF EXISTS bridge_test_fail_hop()');
    }
  }, 120_000);
});
