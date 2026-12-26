// The silent-agent sweep over real Postgres and Redis (add-agent-health-alerts tasks 3.1, 5.1,
// 5.3): the cross-owner reader, and delivery through the real notification queue and worker.
import { randomUUID } from 'node:crypto';
import { Logger, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadConfig } from '@polyrouter/shared';
import { REDIS_CLIENT, userPrincipal } from '@polyrouter/shared/server';
import { Queue } from 'bullmq';
import { Pool } from 'pg';
import { Redis } from 'ioredis';
import {
  AGENT_HEALTH_READER,
  type AgentHealthReader,
  type SilentAgent,
  type SilentAgentCursor,
} from '../../src/database/agent-health.reader';
import { DatabaseModule } from '../../src/database/database.module';
import { RedisModule } from '../../src/redis/redis.module';
import { NotificationsModule } from '../../src/notifications/notifications.module';
import { ChannelsService } from '../../src/notifications/channels.service';
import { NotificationService } from '../../src/notifications/notification.service';
import { NotifyQueue } from '../../src/notifications/notify.queue';
import {
  AGENT_HEALTH_QUEUE,
  AgentSilenceScheduler,
  runAgentSilenceSweep,
} from '../../src/producers/agent-silence.scheduler';
import { ProducersModule } from '../../src/producers/producers.module';
import type { ProducersConfig } from '../../src/producers/producers.config';
import { startSmtpStub, waitFor, type SmtpStub } from '../notifications/stubs';
import '../../src/database/database.config';
import '../../src/redis/redis.config';

const HINT = 'Dev Postgres/Redis unreachable — docker compose -f docker-compose.dev.yml up -d';
const ENV_KEYS = ['MODE', 'NOTIFY_CREDENTIALS_SECRET'];

const cfg = (agentSilentSweepMs: number): ProducersConfig => ({
  mode: 'selfhosted',
  allowedEndpoints: [],
  systemSmtp: undefined,
  failureThreshold: 3,
  failureWindowMs: 900_000,
  weeklyEnabled: false,
  weeklyCron: '0 8 * * 1',
  agentFailureThreshold: null,
  agentFailureWindowMs: 3_600_000,
  agentSilentSweepMs,
});

describe('silent agents — real infra (add-agent-health-alerts)', () => {
  let app: INestApplication;
  let pool: Pool;
  let redis: Redis;
  let reader: AgentHealthReader;
  let smtp: SmtpStub;
  let channels: ChannelsService;
  let notifications: NotificationService;
  let healthQueue: Queue;
  let healthConn: Redis;
  const userIds: string[] = [];
  const envPrev: Record<string, string | undefined> = {};

  const user = async (label: string, disabled = false): Promise<string> => {
    const id = randomUUID();
    await pool.query(
      'INSERT INTO "user" (id, name, email, email_verified, disabled) VALUES ($1, $2, $3, false, $4)',
      [id, label, `${label}-${id}@silent.test`, disabled],
    );
    userIds.push(id);
    return id;
  };
  /** `createdAgo` and `usedAgo` are minutes before the database's now. */
  const agent = async (
    owner: string,
    name: string,
    afterMinutes: number | null,
    createdAgo: number,
    usedAgo: number | null = null,
  ): Promise<string> => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type,
         silent_after_minutes, created_at, last_used_at)
       VALUES ($1, $2, $3, 'h', $4, 'curl', $5,
         now() - make_interval(mins => $6), now() - make_interval(mins => $7))`,
      [id, owner, name, `poly_${id.slice(0, 13)}`, afterMinutes, createdAgo, usedAgo],
    );
    return id;
  };
  const walk = async (pageSize: number): Promise<SilentAgent[]> => {
    const out: SilentAgent[] = [];
    let after: SilentAgentCursor | null = null;
    for (;;) {
      const page: SilentAgent[] = await reader.listSilentAgents(after, pageSize);
      out.push(...page);
      const last = page.at(-1);
      if (last === undefined || page.length < pageSize) return out;
      after = { referenceAtMs: last.referenceAtMs, agentId: last.agentId };
    }
  };
  const mailsTo = (address: string): number =>
    smtp.messages.filter((m) => m.to.join(' ').includes(address)).length;
  const channel = async (owner: string, address: string): Promise<void> => {
    await channels.create(userPrincipal(owner), {
      name: 'health',
      kind: 'smtp',
      eventsSubscribed: ['agent_silent'],
      config: {
        host: '127.0.0.1',
        port: smtp.port,
        secure: 'none',
        from: 'alerts@polyrouter.test',
        to: [address],
      },
    });
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    for (const key of ENV_KEYS) envPrev[key] = process.env[key];
    process.env['MODE'] = 'selfhosted';
    process.env['NOTIFY_CREDENTIALS_SECRET'] = 'b'.repeat(64);
    pool = new Pool({
      connectionString: loadConfig<{ DATABASE_URL: string }>().DATABASE_URL,
      max: 3,
    });
    try {
      await pool.query('SELECT 1');
    } catch (e) {
      await pool.end();
      throw new Error(`${HINT}\n(${(e as Error).message})`);
    }
    healthConn = new Redis(loadConfig<{ REDIS_URL: string }>().REDIS_URL, {
      maxRetriesPerRequest: null,
    });
    healthQueue = new Queue(AGENT_HEALTH_QUEUE, { connection: healthConn });
    await healthQueue.obliterate({ force: true });
    const inspect = new Queue('notify', { connection: healthConn });
    await inspect.obliterate({ force: true });
    await inspect.close();
    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, RedisModule, NotificationsModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.enableShutdownHooks();
    await app.init();
    reader = app.get<AgentHealthReader>(AGENT_HEALTH_READER);
    redis = app.get<Redis>(REDIS_CLIENT);
    channels = app.get(ChannelsService);
    notifications = app.get(NotificationService);
    await app.get(NotifyQueue).whenReady();
    smtp = await startSmtpStub();
  }, 90_000);

  afterAll(async () => {
    await healthQueue?.obliterate({ force: true }).catch(() => undefined);
    await app?.close();
    await healthQueue?.close().catch(() => undefined);
    healthConn?.disconnect();
    if (userIds.length > 0) await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [userIds]);
    await pool?.end();
    await smtp?.close();
    for (const [key, value] of Object.entries(envPrev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    jest.restoreAllMocks();
  });

  afterEach(async () => {
    // A leftover silent agent would be swept again by the next test.
    await pool.query('DELETE FROM agent WHERE owner_user_id = ANY($1)', [userIds]);
  });

  it('lists only agents past their threshold, of enabled owners, measured from last use or creation', async () => {
    const owner = await user('reader');
    const off = await user('reader-off', true);
    const stale = await agent(owner, 'stale', 60, 500, 90);
    const never = await agent(owner, 'never-old', 60, 90);
    await agent(owner, 'fresh', 60, 500, 30);
    await agent(owner, 'never-new', 60, 30);
    await agent(owner, 'no-threshold', null, 5000);
    await agent(off, 'disabled-owner', 60, 500);
    const gone = await agent(owner, 'deleted', 60, 500);
    await pool.query('DELETE FROM agent WHERE id = $1', [gone]);

    const mine = (await walk(500)).filter((r) => r.ownerUserId === owner || r.ownerUserId === off);
    expect(mine.map((r) => r.agentId)).toEqual([stale, never]);
    expect(mine[0]).toMatchObject({ name: 'stale', afterMinutes: 60 });
    const usedAt = await pool.query<{ ms: string }>(
      `SELECT floor(extract(epoch from last_used_at) * 1000)::bigint AS ms FROM agent WHERE id = $1`,
      [stale],
    );
    expect(mine[0]!.referenceAtMs).toBe(Number(usedAt.rows[0]!.ms));
  });

  it('pages past the first page, so a newly silent agent is never starved', async () => {
    const owner = await user('pages');
    const old: string[] = [];
    // Two of them share one instant exactly: the cursor's id half must separate them.
    for (let i = 0; i < 5; i += 1) old.push(await agent(owner, `old-${String(i)}`, 60, 1000));
    await pool.query(
      `UPDATE agent SET created_at = (SELECT created_at FROM agent WHERE id = $1) WHERE id = $2`,
      [old[0], old[1]],
    );
    const newest = await agent(owner, 'newest', 60, 61);
    const mine = (await walk(2)).filter((r) => r.ownerUserId === owner).map((r) => r.agentId);
    expect(mine).toHaveLength(6);
    expect(new Set(mine)).toEqual(new Set([...old, newest]));
    expect(mine.at(-1)).toBe(newest);
  });

  it('labelOf answers only for the agent’s own owner', async () => {
    const [mine, theirs] = [await user('label'), await user('label-other')];
    const id = await agent(mine, 'nightly', null, 0);
    await expect(reader.labelOf(mine, id)).resolves.toBe('nightly');
    await expect(reader.labelOf(theirs, id)).resolves.toBeNull();
  });

  it('delivers once across two sweeps and two instances, to each owner only their own', async () => {
    const [a, b] = [await user('deliver-a'), await user('deliver-b')];
    const toA = `a-${a}@silent.test`;
    const toB = `b-${b}@silent.test`;
    await channel(a, toA);
    await channel(b, toB);
    await agent(a, 'agent-of-a', 60, 90);
    await agent(b, 'agent-of-b', 60, 90);
    const one = new AgentSilenceScheduler(redis, reader, notifications, cfg(0));
    const two = new AgentSilenceScheduler(redis, reader, notifications, cfg(0));
    await Promise.all([one.runSweep(), two.runSweep()]);
    await one.runSweep();
    expect(await waitFor(() => mailsTo(toA) === 1 && mailsTo(toB) === 1)).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    expect([mailsTo(toA), mailsTo(toB)]).toEqual([1, 1]);
    const mailOfA = smtp.messages
      .find((m) => m.to.join(' ').includes(toA))!
      .data.replace(/=\r?\n/g, '');
    expect(mailOfA).toContain('agent-of-a');
    expect(mailOfA).not.toContain('agent-of-b');
    await one.onApplicationShutdown();
    await two.onApplicationShutdown();
  }, 30_000);

  it('announces a second silence inside the window as a new episode', async () => {
    const owner = await user('episode');
    const to = `e-${owner}@silent.test`;
    await channel(owner, to);
    const id = await agent(owner, 'resumes', 60, 500, 120);
    await runAgentSilenceSweep(reader, notifications, null);
    expect(await waitFor(() => mailsTo(to) === 1)).toBe(true);
    // It called again, then went quiet again: a different last-use instant.
    await pool.query(
      `UPDATE agent SET last_used_at = now() - make_interval(mins => 70) WHERE id = $1`,
      [id],
    );
    await runAgentSilenceSweep(reader, notifications, null);
    expect(await waitFor(() => mailsTo(to) === 2)).toBe(true);
  }, 30_000);

  it('the scheduled job sweeps on its own queue', async () => {
    const owner = await user('scheduled');
    const to = `s-${owner}@silent.test`;
    await channel(owner, to);
    await agent(owner, 'scheduled', 60, 90);
    const scheduler = new AgentSilenceScheduler(redis, reader, notifications, cfg(60_000));
    scheduler.onApplicationBootstrap();
    expect(await waitFor(() => mailsTo(to) === 1, { timeoutMs: 20_000 })).toBe(true);
    await scheduler.onApplicationShutdown();
    // Switched off, it removes the schedule it left behind.
    const off = new AgentSilenceScheduler(redis, reader, notifications, cfg(0));
    off.onApplicationBootstrap();
    let left = 1;
    for (let i = 0; i < 100 && left > 0; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      left = (await healthQueue.getJobSchedulers()).length;
    }
    expect(left).toBe(0);
    await off.onApplicationShutdown();
  }, 40_000);

  it('ProducersModule wires the sweep in: booting it schedules the job', async () => {
    await healthQueue.obliterate({ force: true });
    const moduleRef = await Test.createTestingModule({ imports: [ProducersModule] }).compile();
    const wired = moduleRef.createNestApplication();
    try {
      await wired.init();
      expect(wired.get(AgentSilenceScheduler)).toBeInstanceOf(AgentSilenceScheduler);
      let ids: string[] = [];
      for (let i = 0; i < 100 && ids.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        ids = (await healthQueue.getJobSchedulers()).map((s) => s.key);
      }
      expect(ids).toEqual(['agent-silence']);
    } finally {
      await wired.close();
    }
  }, 40_000);
});
