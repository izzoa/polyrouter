// The limiter against a REAL Redis (add-agent-rate-and-concurrency-caps tasks 2.1-2.3).
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { AgentLimiter, agentLimitKeys } from './agent-limiter';
import type { AgentLimitsConfig } from './agent-limits.config';
import type { Admission, AgentLimits } from './agent-limits.types';

const REDIS_URL = process.env['REDIS_URL'];

// Env-gated locally, but in CI it MUST run (ci-pipeline spec).
if (REDIS_URL === undefined && process.env['CI'] !== undefined) {
  throw new Error('[agent-limiter] CI is set but REDIS_URL is missing');
}

const describeRedis = REDIS_URL === undefined ? describe.skip : describe;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const rpm = (n: number): AgentLimits => ({ maxRequestsPerMinute: n, maxConcurrent: null });
const conc = (n: number): AgentLimits => ({ maxRequestsPerMinute: null, maxConcurrent: n });
const summary = (a: Admission): string => (a.outcome === 'refused' ? a.kind : a.outcome);
const release = (a: Admission): void => {
  if (a.outcome !== 'admitted') throw new Error(`not admitted: ${summary(a)}`);
  a.release();
};

describeRedis('AgentLimiter on a real Redis', () => {
  let redis: Redis;
  const limiters: AgentLimiter[] = [];
  const agents: string[] = [];

  const limiter = async (
    over: Partial<AgentLimitsConfig> = {},
    metrics?: ProxyMetrics,
    base: Redis = redis,
  ): Promise<AgentLimiter> => {
    const made = new AgentLimiter(
      base,
      { redisTimeoutMs: 1_000, leaseMs: 60_000, concurrencyRetryAfterS: 5, ...over },
      metrics,
    );
    limiters.push(made);
    const conn = (made as unknown as { conn: Redis }).conn;
    if (conn.status !== 'ready' && base === redis) {
      await new Promise<void>((r) => conn.once('ready', () => r()));
    }
    return made;
  };
  const agent = (): string => {
    const id = `test-${randomUUID()}`;
    agents.push(id);
    return id;
  };

  beforeAll(() => {
    redis = new Redis(REDIS_URL!);
  });
  afterAll(async () => {
    for (const id of agents) await redis.del(...Object.values(agentLimitKeys(id)));
    for (const l of limiters) await l.onApplicationShutdown();
    await redis.quit();
  });

  it('caps the rate, states the window remainder, and admits again after the window', async () => {
    const l = await limiter();
    const id = agent();
    for (let i = 0; i < 3; i += 1) expect(summary(await l.acquire(id, rpm(3)))).toBe('admitted');
    const refused = await l.acquire(id, rpm(3));
    expect(refused).toMatchObject({ outcome: 'refused', kind: 'rate' });
    const after = refused.outcome === 'refused' ? refused.retryAfterS : 0;
    expect(after).toBeGreaterThanOrEqual(1);
    expect(after).toBeLessThanOrEqual(60);
    const { rate } = agentLimitKeys(id);
    expect(await redis.pttl(rate)).toBeGreaterThan(50_000);
    // The window ends (expire it rather than wait a minute): the next one admits 3 more.
    await redis.pexpire(rate, 1);
    await sleep(20);
    for (let i = 0; i < 3; i += 1) expect(summary(await l.acquire(id, rpm(3)))).toBe('admitted');
    expect(summary(await l.acquire(id, rpm(3)))).toBe('rate');
  });

  it('caps concurrency and frees the slot on release', async () => {
    const l = await limiter();
    const id = agent();
    const a = await l.acquire(id, conc(2));
    const b = await l.acquire(id, conc(2));
    expect(await l.acquire(id, conc(2))).toEqual({
      outcome: 'refused',
      kind: 'concurrency',
      retryAfterS: 5,
    });
    release(a);
    release(a); // idempotent
    const c = await l.acquire(id, conc(2));
    expect(summary(c)).toBe('admitted');
    expect(summary(await l.acquire(id, conc(2)))).toBe('concurrency');
    release(b);
    release(c);
  });

  it('refuses for concurrency before rate, and a refusal consumes nothing', async () => {
    const l = await limiter();
    const id = agent();
    const both = { maxRequestsPerMinute: 2, maxConcurrent: 1 };
    const first = await l.acquire(id, both);
    for (let i = 0; i < 50; i += 1) expect(summary(await l.acquire(id, both))).toBe('concurrency');
    expect(await redis.get(agentLimitKeys(id).rate)).toBe('1');
    release(first);
    const second = await l.acquire(id, both);
    expect(summary(second)).toBe('admitted');
    // Both limits are now met: concurrency wins.
    expect(summary(await l.acquire(id, both))).toBe('concurrency');
    release(second);
    // A rate refusal takes no lease.
    expect(summary(await l.acquire(id, both))).toBe('rate');
    expect(await redis.zcard(agentLimitKeys(id).conc)).toBe(0);
  });

  it('purges a lease nobody renews (a crashed instance)', async () => {
    const l = await limiter({ leaseMs: 1_000 });
    const id = agent();
    const { conc: key } = agentLimitKeys(id);
    // What a dead instance leaves behind: a lease with no timer.
    const [s, us] = await redis.time();
    await redis.zadd(key, Number(s) * 1000 + Math.floor(Number(us) / 1000) + 300, 'orphan');
    expect(summary(await l.acquire(id, conc(1)))).toBe('concurrency');
    await sleep(350);
    release(await l.acquire(id, conc(1)));
    expect(await redis.zscore(key, 'orphan')).toBeNull();
  });

  it('keeps a long request’s slot across several lease periods', async () => {
    const l = await limiter({ leaseMs: 1_000 });
    const id = agent();
    const held = await l.acquire(id, conc(1));
    await sleep(2_600);
    expect(summary(await l.acquire(id, conc(1)))).toBe('concurrency');
    expect(await redis.pttl(agentLimitKeys(id).conc)).toBeGreaterThan(0);
    release(held);
    release(await l.acquire(id, conc(1)));
  }, 10_000);

  it('a renewal never recreates a released lease', async () => {
    const l = await limiter({ leaseMs: 1_000 });
    const id = agent();
    const { conc: key } = agentLimitKeys(id);
    const held = await l.acquire(id, conc(2));
    const other = await l.acquire(id, conc(2));
    // Removed behind the holder's back: its renewal timer still runs.
    const [first] = await redis.zrange(key, 0, 0);
    await redis.zrem(key, first!);
    await sleep(800);
    expect(await redis.zscore(key, first!)).toBeNull();
    expect(await redis.zcard(key)).toBe(1);
    release(held);
    release(other);
  });

  it('two instances share one budget', async () => {
    const [a, b] = [await limiter(), await limiter()];
    const id = agent();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => (i < 6 ? a : b).acquire(id, rpm(10))),
    );
    expect(results.filter((r) => r.outcome === 'admitted')).toHaveLength(10);
    expect(results.filter((r) => r.outcome === 'refused')).toHaveLength(2);
  });

  describe('fails open', () => {
    const faults = async (m: ProxyMetrics): Promise<string> => m.metricsText();

    it('when the connection is down', async () => {
      const metrics = new ProxyMetrics();
      const down = new Redis('redis://127.0.0.1:1', {
        lazyConnect: true,
        retryStrategy: () => 100,
      });
      down.on('error', () => undefined);
      const l = await limiter({ redisTimeoutMs: 50 }, metrics, down);
      const started = Date.now();
      await expect(l.acquire(agent(), conc(1))).resolves.toEqual({ outcome: 'faulted' });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(await faults(metrics)).toContain('polyrouter_agent_limit_faults_total 1');
      down.disconnect();
    });

    it('at the timeout when the script is slow, ignoring the late reply', async () => {
      const metrics = new ProxyMetrics();
      const l = await limiter({ redisTimeoutMs: 50 }, metrics);
      const blocker = new Redis(REDIS_URL!);
      await blocker.ping();
      // Holds back every write-capable script on the server for 500 ms.
      await redis.call('CLIENT', 'PAUSE', '500', 'WRITE');
      const started = Date.now();
      await expect(l.acquire(agent(), conc(1))).resolves.toEqual({ outcome: 'faulted' });
      expect(Date.now() - started).toBeLessThan(400);
      await sleep(600);
      expect(await faults(metrics)).toContain('polyrouter_agent_limit_faults_total 1');
      await blocker.quit();
    });

    it('on a script error', async () => {
      const metrics = new ProxyMetrics();
      const l = await limiter({}, metrics);
      const id = agent();
      await redis.set(agentLimitKeys(id).conc, 'not a set');
      await expect(l.acquire(id, conc(1))).resolves.toEqual({ outcome: 'faulted' });
      expect(await faults(metrics)).toContain('polyrouter_agent_limit_faults_total 1');
    });

    it('warns once per window, naming no agent, key or error text', async () => {
      const l = await limiter();
      const id = agent();
      await redis.set(agentLimitKeys(id).conc, 'not a set');
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        await l.acquire(id, conc(1));
        await l.acquire(id, conc(1));
        // The whole line: the error's class name and nothing from its message.
        expect(warned.mock.calls).toEqual([
          ['agent limit admission fault, admitting requests: ReplyError'],
        ]);
        clock.mockReturnValue(1_030_000);
        await l.acquire(id, conc(1));
        expect(warned).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
        warned.mockRestore();
      }
    });
  });
});
