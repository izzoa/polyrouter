// add-bridge-cache-policy tasks 10.1 to 10.3 (design D11-D13): the cache counters in the dev
// Redis, what settlement meters through the real poller and bridge, and the break-even alert
// raised from those counters.
import { randomUUID } from 'node:crypto';
import type { BatchItemOutcome } from '@polyrouter/data-plane';
import type { BatchJobRow, PersistencePort } from '@polyrouter/shared/server';
import type { App } from 'supertest/types';
import { bridgedCustomId } from '../../src/batch/bridged-outcome';
import {
  BRIDGE_CACHE_METER_LUA,
  BridgeCacheMeter,
  type BridgeCacheItem,
} from '../../src/bridge/bridge-cache.meter';
import {
  BRIDGE_CACHE_STATS_TTL_S,
  bridgeCacheConfigSchema,
  resolveBridgeCacheRuntime,
} from '../../src/bridge/bridge-cache.config';
import {
  GAP_1H_MS,
  GAP_5M_MS,
  bucketKey,
  gapBucket,
  indexKey,
  lastKey,
  utcDay,
  type BucketTotals,
} from '../../src/bridge/bridge-cache.keys';
import { periodInfo } from '../../src/budgets/period';
import * as priceContext from '../../src/pricing/model-price-context';
import { completeStubBatch } from '../proxy/stub-upstream';
import {
  HEARTBEAT,
  createBatchHarness,
  type BatchHarness,
  type CacheAlertRecord,
  type Tenant,
} from '../batch/harness';
import { idOf, untilTerminal } from './delivery-support';
import {
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  eventually,
  jobOf,
  post,
  stubOf,
  supplyAnthropicRow,
  sweepAll,
  wire,
  type AnthropicRow,
  type BridgedTier,
} from './support';

/** The only fields a bucket hash may hold. */
const FIELDS = [
  'turns',
  'reported',
  'small',
  'input',
  'read',
  'write5m',
  'write1h',
  'gap_le5m',
  'gap_le1h',
  'gap_gt1h',
  'alerted',
];

const MINUTE = 60_000;
const HOUR = 3_600_000;
/** Names every model of this run, so its catalog rows (shared by every run) are its own. */
const RUN = Math.random().toString(36).slice(2, 8);

/** An Anthropic item result's usage: 500 fresh, 8,000 read, 1,000 five-minute and 2,000
 * one-hour write tokens. */
const CACHED_USAGE = {
  input_tokens: 500,
  output_tokens: 3,
  cache_read_input_tokens: 8_000,
  cache_creation_input_tokens: 3_000,
  cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 2_000 },
};

describe('the bridge cache counters and alert (add-bridge-cache-policy tasks 10.1-10.3)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  /** Every key namespace this suite wrote under, so it deletes its own keys and no others. */
  const owners: string[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    for (const owner of [...owners, ...userIds]) {
      const keys = await keysOf(owner);
      if (keys.length > 0) await h.redis.del(...keys);
    }
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const owner = (): string => {
    const id = `cache-meter-${randomUUID()}`;
    owners.push(id);
    return id;
  };

  const keysOf = async (id: string): Promise<string[]> => {
    const found: string[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await h.redis.scan(
        cursor,
        'MATCH',
        `bridge:cache:v1:{${id}}:*`,
        'COUNT',
        1_000,
      );
      found.push(...keys);
      cursor = next;
    } while (cursor !== '0');
    return found.sort();
  };

  /** The runtime a boot would resolve from this environment. */
  const runtimeOf = (env: Record<string, string> = {}) =>
    resolveBridgeCacheRuntime(bridgeCacheConfigSchema.parse(env));

  /** A meter of its own over the real database and the harness's (stubbed) producers. */
  const meter = (redis = h.redis, env: Record<string, string> = {}): BridgeCacheMeter =>
    new BridgeCacheMeter(redis, h.port, h.producers, runtimeOf(env));

  /** One item of an agent and entry, by default 500 fresh, 8,000 read, 1,000 five-minute and
   * 2,000 one-hour write tokens, ending ten seconds after it was submitted. */
  const item = (over: Partial<BridgeCacheItem> & { owner: string }): BridgeCacheItem => {
    const settledAt = over.settledAt ?? new Date();
    return {
      agentId: 'agent-1',
      modelId: 'model-1',
      ttl: '1h',
      settledAt,
      submittedAt: new Date(settledAt.getTime() - 10_000),
      fresh: 500,
      read: 8_000,
      write5m: 1_000,
      write1h: 2_000,
      reported: true,
      small: false,
      tierKey: 'TIER-KEY-SENTINEL',
      batchInputPricePer1m: null,
      batchCacheReadPricePer1m: null,
      ...over,
    };
  };

  const hashOf = (id: string, at: Date): Promise<Record<string, string>> =>
    h.redis.hgetall(bucketKey(id, 'agent-1', 'model-1', '1h', utcDay(at)));

  describe('one item, one atomic step (task 10.1)', () => {
    // "One landed item adds its tokens in one atomic step".
    it('raises turns and reported by one and adds the item tokens, with a seven-day expiry', async () => {
      const id = owner();
      const at = new Date();
      const evals = jest.spyOn(h.redis, 'eval');
      const totals = await meter().record(item({ owner: id, settledAt: at }));
      expect(evals).toHaveBeenCalledTimes(1);
      expect(totals).toEqual<BucketTotals>({
        turns: 1,
        reported: 1,
        small: 0,
        input: 11_500,
        read: 8_000,
        write5m: 1_000,
        write1h: 2_000,
        gapLe5m: 1,
        gapLe1h: 0,
        gapGt1h: 0,
        alerted: false,
      });
      expect(await hashOf(id, at)).toEqual({
        turns: '1',
        reported: '1',
        input: '11500',
        read: '8000',
        write5m: '1000',
        write1h: '2000',
        gap_le5m: '1',
      });
    });

    // "Two instances settling together sum exactly".
    it('sums 50 concurrent items of two instances exactly', async () => {
      const id = owner();
      const at = new Date();
      const second = h.redis.duplicate();
      try {
        const meters = [meter(), meter(second)];
        await Promise.all(
          Array.from({ length: 50 }, (_, i) =>
            meters[i % 2]!.record(item({ owner: id, settledAt: at })),
          ),
        );
      } finally {
        await second.quit();
      }
      expect(await hashOf(id, at)).toEqual({
        turns: '50',
        reported: '50',
        input: String(50 * 11_500),
        read: String(50 * 8_000),
        write5m: String(50 * 1_000),
        write1h: String(50 * 2_000),
        gap_le5m: '50',
      });
    });

    // "An item that reported no cache figure is not counted as a miss" (the item half).
    it('counts an item that reported no cache figure as a turn and nothing more', async () => {
      const id = owner();
      const at = new Date();
      await meter().record(item({ owner: id, settledAt: at, reported: false, read: 0 }));
      expect(await hashOf(id, at)).toEqual({ turns: '1', gap_le5m: '1' });
    });

    // "A short prompt is excluded from the share".
    it('counts a small item as reported and small, and adds none of its tokens', async () => {
      const id = owner();
      const at = new Date();
      await meter().record(item({ owner: id, settledAt: at, small: true }));
      expect(await hashOf(id, at)).toEqual({
        turns: '1',
        reported: '1',
        small: '1',
        gap_le5m: '1',
      });
    });

    // "The agent's own idle gap is bucketed".
    it("buckets the agent's idle gap from its previous end to this submission", async () => {
      const id = owner();
      const start = Date.parse('2026-11-30T01:00:00.000Z');
      let ended = start;
      /** One turn submitted `gap` after the previous one ended, running for a minute. */
      const turn = async (gap: number): Promise<number[]> => {
        const submittedAt = new Date(ended + gap);
        const settledAt = new Date(submittedAt.getTime() + MINUTE);
        ended = Math.max(ended, settledAt.getTime());
        const totals = await meter().record(item({ owner: id, submittedAt, settledAt }));
        return [totals!.gapLe5m, totals!.gapLe1h, totals!.gapGt1h];
      };

      expect(await turn(0)).toEqual([1, 0, 0]); // the first turn
      expect(await turn(3 * MINUTE)).toEqual([2, 0, 0]);
      expect(await turn(40 * MINUTE)).toEqual([2, 1, 0]);
      expect(await turn(3 * HOUR)).toEqual([2, 1, 1]);
      // Submitted while the previous one was still running, then long before it began.
      expect(await turn(-30_000)).toEqual([3, 1, 1]);
      expect(await turn(-2 * HOUR)).toEqual([4, 1, 1]);
      // An item that ended earlier than the latest one never moves `last` back.
      expect(await h.redis.get(lastKey(id, 'agent-1', 'model-1'))).toBe(String(ended));
    });

    it('applies the gap bounds the way gapBucket states them', async () => {
      for (const gap of [0, GAP_5M_MS, GAP_5M_MS + 1, GAP_1H_MS, GAP_1H_MS + 1, -1]) {
        const id = owner();
        const settledAt = new Date('2026-11-30T05:00:00.000Z');
        await meter().record(item({ owner: id, settledAt }));
        const next = new Date(settledAt.getTime() + gap);
        const totals = await meter().record(
          item({ owner: id, submittedAt: next, settledAt: new Date(next.getTime() + 1) }),
        );
        const added = {
          le5m: totals!.gapLe5m - 1, // the first turn
          le1h: totals!.gapLe1h,
          gt1h: totals!.gapGt1h,
        };
        expect({ gap, added }).toEqual({
          gap,
          added: { le5m: 0, le1h: 0, gt1h: 0, [gapBucket(gap)]: 1 },
        });
      }
    });

    // "Every key expires, and an owner-scoped index lists a day's keys".
    it('expires every key within seven days and indexes the day under the owner', async () => {
      const id = owner();
      const at = new Date();
      await meter().record(item({ owner: id, settledAt: at }));
      await meter().record(item({ owner: id, settledAt: at, ttl: 'none', modelId: 'model-2' }));
      const keys = await keysOf(id);
      const day = utcDay(at);
      expect(keys).toEqual(
        [
          bucketKey(id, 'agent-1', 'model-1', '1h', day),
          bucketKey(id, 'agent-1', 'model-2', 'none', day),
          lastKey(id, 'agent-1', 'model-1'),
          lastKey(id, 'agent-1', 'model-2'),
          indexKey(id, day),
        ].sort(),
      );
      for (const key of keys) {
        const ttl = await h.redis.ttl(key);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(BRIDGE_CACHE_STATS_TTL_S);
      }
      expect((await h.redis.smembers(indexKey(id, day))).sort()).toEqual([
        'agent-1|model-1|1h',
        'agent-1|model-2|none',
      ]);
    });

    // "A Redis fault skips the count and never reaches settlement" (the meter half).
    it('resolves null on a closed client and raises nothing', async () => {
      const closed = h.redis.duplicate();
      await closed.quit();
      await expect(meter(closed).record(item({ owner: owner() }))).resolves.toBe(null);
    });

    // "No identifier or prompt-derived value is stored".
    it('stores counts under ids, a TTL word and a day, and nothing else', async () => {
      const id = owner();
      const at = new Date();
      await meter().record(item({ owner: id, settledAt: at }));
      await meter().record(item({ owner: id, settledAt: at, small: true }));
      const layout = new RegExp(
        `^bridge:cache:v1:\\{${id}\\}:(agent-1:model-1:(1h:\\d{8}|last)|idx:\\d{8})$`,
      );
      for (const key of await keysOf(id)) {
        expect(key).toMatch(layout);
        expect(key).not.toContain('SENTINEL');
        const type = await h.redis.type(key);
        if (type === 'hash') {
          for (const [field, value] of Object.entries(await h.redis.hgetall(key))) {
            expect(FIELDS).toContain(field);
            expect(value).toMatch(/^\d+$/);
          }
        } else if (type === 'set') {
          expect(await h.redis.smembers(key)).toEqual(['agent-1|model-1|1h']);
        } else {
          expect(await h.redis.get(key)).toMatch(/^\d+$/);
        }
      }
    });
  });

  describe('what settlement meters (task 10.2)', () => {
    /** A bridge-ready tenant under a block budget, with one reserved Anthropic entry. */
    async function setup(label: string): Promise<{ t: Tenant; tier: BridgedTier }> {
      const t = await bridgeTenant(h, userIds, `cm-${label}`, { budget: { amount: 100 } });
      const tier = await addTier(h, t, {
        tier: `cm-${label}`,
        shape: 'ant',
        model: `cm-${RUN}-${label}`,
      });
      return { t, tier };
    }

    /** One new bridged turn marked for one hour by the client, as far as its upstream job. */
    async function submit(t: Tenant, tier: BridgedTier, content: string): Promise<string> {
      await h.redis.set(HEARTBEAT, String(Date.now()));
      const marked = {
        type: 'text',
        text: content,
        cache_control: { type: 'ephemeral', ttl: '1h' },
      };
      const res = await post(
        server,
        t,
        'anthropic',
        wire('anthropic', tier.tier, { messages: [{ role: 'user', content: [marked] }] }),
        { ...SUBMISSION_HOLD },
      );
      expect(res.status).toBe(429);
      return idOf(res)!;
    }

    /** Completes the job's upstream with `usage` and sweeps it terminal. */
    async function finish(
      t: Tenant,
      id: string,
      usage: object = CACHED_USAGE,
    ): Promise<BatchJobRow> {
      const upstream = await stubOf(h, t, id);
      completeStubBatch(upstream);
      for (const result of upstream.results!) result.response!.body['usage'] = usage;
      return untilTerminal(h, t, id);
    }

    const series = async (): Promise<Record<string, number>> => {
      const found = new Map(
        (await h.metrics.metricsText()).split('\n').flatMap((line) => {
          const m = /^polyrouter_bridge_cache_tokens_total\{kind="(\w+)"\} (\d+)$/.exec(line);
          return m === null ? [] : [[m[1]!, Number(m[2])] as const];
        }),
      );
      return Object.fromEntries(
        ['fresh', 'read', 'write_5m', 'write_1h'].map((k) => [k, found.get(k) ?? 0]),
      );
    };
    const raised = async (since: Record<string, number>): Promise<Record<string, number>> => {
      const now = await series();
      return Object.fromEntries(Object.keys(now).map((k) => [k, now[k]! - since[k]!]));
    };
    const RAISED = { fresh: 500, read: 8_000, write_5m: 1_000, write_1h: 2_000 };

    const pendingOf = async (t: Tenant): Promise<number> => {
      const key = h.counter.key(
        t.userId,
        'global',
        'global',
        'month',
        periodInfo('month', new Date()).periodId,
        'notional',
      );
      return (await h.counter.readWithPending([key]))[0]!.pending;
    };

    const bucketOf = (t: Tenant, tier: BridgedTier, at: Date): Promise<Record<string, string>> =>
      h.redis.hgetall(bucketKey(t.userId, t.agentId, tier.modelId, '1h', utcDay(at)));

    const settledRow = async (jobId: string): Promise<{ status: string; cost: number | null }> =>
      (
        await h.pool.query<{ status: string; cost: number | null }>(
          'SELECT status, cost FROM request_log WHERE batch_id = $1',
          [jobId],
        )
      ).rows[0]!;

    // "A replayed settlement never counts twice"; "Landed items' tokens are counted by kind".
    it('counts a settled item once, and nothing when its settlement is re-run', async () => {
      const { t, tier } = await setup('replay');
      const id = await submit(t, tier, 'replay');
      const before = await series();
      const done = await finish(t, id);
      expect(done.cacheTtl).toBe('1h');
      const counted = {
        turns: '1',
        reported: '1',
        input: '11500',
        read: '8000',
        write5m: '1000',
        write1h: '2000',
        gap_le5m: '1',
      };
      await eventually(
        async () => (await bucketOf(t, tier, done.terminalAt!))['turns'],
        'the meter to count the item',
      );
      expect(await bucketOf(t, tier, done.terminalAt!)).toEqual(counted);
      expect(await raised(before)).toEqual(RAISED);

      const evals = jest.spyOn(h.redis, 'eval');
      const replay = await h.settlement!.settle(
        done,
        (async function* (): AsyncIterable<BatchItemOutcome> {
          await Promise.resolve();
          yield {
            customId: bridgedCustomId(done.id),
            ok: true,
            statusCode: 200,
            response: {
              id: 'r',
              model: 'm',
              content: [],
              stopReason: 'stop',
              usage: {
                inputTokens: 500,
                outputTokens: 3,
                cacheReadTokens: 8_000,
                cacheWriteTokens: 3_000,
                cacheWrite1hTokens: 2_000,
              },
            },
          };
        })(),
        new Date(),
        'Stub',
      );
      expect(replay.inserted).toBe(0);
      expect(evals.mock.calls.filter(([script]) => script === BRIDGE_CACHE_METER_LUA)).toEqual([]);
      expect(await bucketOf(t, tier, done.terminalAt!)).toEqual(counted);
      expect(await raised(before)).toEqual(RAISED);
    });

    // "Settlement classifies by the reported input, not an estimate".
    it('excludes a settled item whose reported input is below its model minimum', async () => {
      const t = await bridgeTenant(h, userIds, 'cm-small', { budget: null });
      // The dated id of a model whose minimum is 512 tokens, read from its own row.
      const tier = await addTier(h, t, {
        tier: 'cm-small',
        shape: 'ant',
        model: `claude-sonnet-5-5-cm-${RUN}`,
      });
      const id = await submit(t, tier, 'PROMPT-SENTINEL-small');
      const done = await finish(t, id, {
        input_tokens: 100,
        output_tokens: 3,
        cache_read_input_tokens: 100,
      });
      await eventually(
        async () => (await bucketOf(t, tier, done.terminalAt!))['turns'],
        'the meter to count the item',
      );
      expect(await bucketOf(t, tier, done.terminalAt!)).toEqual({
        turns: '1',
        reported: '1',
        small: '1',
        gap_le5m: '1',
      });
    });

    // "A Redis fault skips the count and never reaches settlement".
    it("leaves the row, the job, the reservation and the series alone when the meter's script fails", async () => {
      const { t, tier } = await setup('fault');
      const id = await submit(t, tier, 'fault');
      expect(await pendingOf(t)).toBeGreaterThan(0);
      const real = h.redis.eval.bind(h.redis);
      const failed = jest.fn();
      jest.spyOn(h.redis, 'eval').mockImplementation(((...args: Parameters<typeof real>) => {
        if (args[0] !== BRIDGE_CACHE_METER_LUA) return real(...args);
        failed();
        return Promise.reject(new Error('redis is down'));
      }) as typeof h.redis.eval);
      const before = await series();

      const done = await finish(t, id);

      expect(done.status).toBe('completed');
      await eventually(() => failed.mock.calls.length === 1, 'the meter to try the script');
      expect(await settledRow(id)).toMatchObject({ status: 'success' });
      expect(await pendingOf(t)).toBe(0);
      expect(await raised(before)).toEqual(RAISED);
      expect(await bucketOf(t, tier, done.terminalAt!)).toEqual({});
      expect((await jobOf(h, t, id)).status).toBe('completed');
    });
  });

  describe('the break-even alert (task 10.3)', () => {
    /** Batch input 1, batch cache-read 0.05 against a live cache-read of 0.10: 95%. */
    const RATES: AnthropicRow = {
      batchInput: 1,
      batchOutput: 5,
      cacheRead: 0.1,
      batchCacheRead: 0.05,
    };

    interface Bucket {
      readonly t: Tenant;
      readonly tier: BridgedTier;
    }

    /** The live rate is resolved from the provider's host, and the stub's host maps to no price
     * family. As the harness does for batch prices, a model given a catalog row of its own is
     * read as a first-party Anthropic one; the catalog read and the resolver are the real ones,
     * and nothing is ever sent to that host. */
    beforeEach(() => {
      const real = priceContext.loadPriceContext;
      jest.spyOn(priceContext, 'loadPriceContext').mockImplementation((db, principal, rows, at) => {
        const asAnthropic = {
          providers: {
            list: async (p: typeof principal) =>
              (await db.providers.list(p)).map((provider) =>
                rows.some(
                  (m) => m.providerId === provider.id && h.anthropicModels.has(m.externalModelId),
                )
                  ? {
                      ...provider,
                      baseUrl: 'https://api.anthropic.com',
                      // The harness's providers are `local` (free by their kind, which would hide
                      // the catalog row); a kind a test set on the row itself is left alone, so a
                      // provider converted to a plan is read as that.
                      ...(provider.kind === 'local' ? { kind: 'api_key' } : {}),
                    }
                  : provider,
              ),
          },
          pricing: db.pricing,
        } as unknown as PersistencePort;
        return real(asAnthropic, principal, rows, at);
      });
    });

    async function bucket(
      label: string,
      opts: { row?: AnthropicRow; budget?: boolean } = {},
    ): Promise<Bucket> {
      const t = await bridgeTenant(h, userIds, `al-${label}`, {
        budget: opts.budget === true ? { amount: 100 } : null,
      });
      const tier = await addTier(h, t, {
        tier: `al-${label}`,
        shape: 'ant',
        model: `al-${RUN}-${label}`,
        anthropicRow: opts.row ?? RATES,
      });
      return { t, tier };
    }

    /** One eligible turn of the bucket reading `read` of 1,000 input tokens. */
    const turn = (b: Bucket, read = 600, over: Partial<BridgeCacheItem> = {}): BridgeCacheItem =>
      item({
        owner: b.t.userId,
        agentId: b.t.agentId,
        modelId: b.tier.modelId,
        fresh: 1_000 - read,
        read,
        write5m: 0,
        write1h: 0,
        tierKey: b.tier.tier,
        batchInputPricePer1m: 1,
        batchCacheReadPricePer1m: 0.05,
        ...over,
      });

    async function turns(
      count: number,
      of: BridgeCacheItem,
      using: BridgeCacheMeter = meter(),
    ): Promise<void> {
      for (let i = 0; i < count; i += 1) expect(await using.record(of)).not.toBeNull();
    }

    const alertsOf = (b: Bucket): CacheAlertRecord[] =>
      h.alerts.filter((a) => a.ownerUserId === b.t.userId);

    const alertedOf = (b: Bucket, at: Date = new Date()): Promise<string | null> =>
      h.redis.hget(bucketKey(b.t.userId, b.t.agentId, b.tier.modelId, '1h', utcDay(at)), 'alerted');

    // "A below-break-even agent is told once per day"; "Fewer than the minimum turns emits
    // nothing"; "The payload is metadata only".
    it('tells the owner once a day, from the twentieth eligible turn below break-even', async () => {
      const b = await bucket('once');
      const today = new Date('2026-11-30T08:00:00.000Z');
      const tomorrow = new Date('2026-12-01T08:00:00.000Z');

      await turns(19, turn(b, 600, { settledAt: today }));
      expect(alertsOf(b)).toEqual([]);
      expect(await alertedOf(b, today)).toBeNull();

      await turns(1, turn(b, 600, { settledAt: today }));
      const first = {
        ownerUserId: b.t.userId,
        agentId: b.t.agentId,
        tier: b.tier.tier,
        modelId: b.tier.modelId,
        model: b.tier.model,
        ttl: '1h',
        day: '20261130',
        readPercent: 60,
        breakEvenPercent: 95,
        turns: 20,
        gapLe5mPercent: 100,
        gapLe1hPercent: 0,
        gapGt1hPercent: 0,
      };
      expect(alertsOf(b)).toEqual([first]);
      expect(await alertedOf(b, today)).toBe('1');

      await turns(5, turn(b, 0, { settledAt: today }));
      expect(alertsOf(b)).toEqual([first]);

      await turns(19, turn(b, 600, { settledAt: tomorrow }));
      expect(alertsOf(b)).toHaveLength(1);
      await turns(1, turn(b, 600, { settledAt: tomorrow }));
      expect(alertsOf(b)).toHaveLength(2);
      expect(alertsOf(b)[1]).toMatchObject({ day: '20261201', turns: 20 });
    });

    // "Two instances settling together emit one alert".
    it('emits once when two meters cross the threshold together', async () => {
      const b = await bucket('race');
      await turns(19, turn(b));
      const second = h.redis.duplicate();
      try {
        await Promise.all([meter().record(turn(b)), meter(second).record(turn(b))]);
      } finally {
        await second.quit();
      }
      expect(alertsOf(b)).toHaveLength(1);
    });

    // "A share at or above break-even emits nothing".
    it('is silent at or above break-even, and for a break-even of 0%', async () => {
      const at = await bucket('at');
      await turns(25, turn(at, 950));
      expect(alertsOf(at)).toEqual([]);
      expect(await alertedOf(at)).toBeNull();

      // A batch input no dearer than the live cache-read: no share is below 0%.
      const zero = await bucket('zero');
      await turns(25, turn(zero, 0, { batchInputPricePer1m: 0.1 }));
      expect(alertsOf(zero)).toEqual([]);
    });

    // "An unknown break-even is silent and a never-reachable one alerts at the minimum".
    it('is silent for an unresolved rate, and alerts at the minimum when no share can get there', async () => {
      const noBatchRead = await bucket('nobatch');
      await turns(25, turn(noBatchRead, 0, { batchCacheReadPricePer1m: null }));
      expect(alertsOf(noBatchRead)).toEqual([]);

      const noLiveRead = await bucket('nolive', { row: { batchInput: 1, batchOutput: 5 } });
      await turns(25, turn(noLiveRead, 0));
      expect(alertsOf(noLiveRead)).toEqual([]);

      const never = await bucket('never');
      const fullyRead = turn(never, 1_000, { batchCacheReadPricePer1m: 0.1 });
      await turns(19, fullyRead);
      expect(alertsOf(never)).toEqual([]);
      await turns(1, fullyRead);
      expect(alertsOf(never)).toEqual([
        expect.objectContaining({ breakEvenPercent: 'never', readPercent: 100 }),
      ]);
    });

    // "A plan-zero synchronous price is silent" (stop-pricing-subscriptions D14): the model's
    // provider is changed AFTER the job was submitted, so the job's own batch snapshots are real
    // and the live synchronous price is now a plan zero. Before this change the bucket compared
    // against a rate of 0 and alerted at the minimum with "never".
    it.each([
      ['a subscription provider', 'subscription', 'per_token'],
      ['a custom provider set to flat_rate', 'custom', 'flat_rate'],
    ])(
      'is silent when the provider became %s after submission, and counts on',
      async (_label, kind, billingMode) => {
        const b = await bucket(`plan-${kind}`);
        await turns(19, turn(b));
        await h.pool.query(`UPDATE provider SET kind = $2, billing_mode = $3 WHERE id = $1`, [
          b.t.providers!.ant,
          kind,
          billingMode,
        ]);
        await turns(6, turn(b));
        expect(alertsOf(b)).toEqual([]);
        expect(await alertedOf(b)).toBeNull();
        // The counters are untouched by the silence.
        expect(
          await h.redis.hget(
            bucketKey(b.t.userId, b.t.agentId, b.tier.modelId, '1h', utcDay(new Date())),
            'turns',
          ),
        ).toBe('25');

        // Back to a metered provider: the same bucket is judged again and alerts as usual.
        await h.pool.query(
          `UPDATE provider SET kind = 'api_key', billing_mode = 'per_token' WHERE id = $1`,
          [b.t.providers!.ant],
        );
        await turns(1, turn(b));
        expect(alertsOf(b)).toEqual([expect.objectContaining({ breakEvenPercent: 95, turns: 26 })]);
      },
    );

    // "The kill switch silences only the alert"; "The kill switch stops the alert and not the
    // counters".
    it('keeps counting and emits nothing when the alert is switched off', async () => {
      const b = await bucket('off');
      await turns(25, turn(b), meter(h.redis, { BRIDGE_CACHE_ALERT_ENABLED: 'false' }));
      expect(alertsOf(b)).toEqual([]);
      expect(await alertedOf(b)).toBeNull();
      expect(
        await h.redis.hget(
          bucketKey(b.t.userId, b.t.agentId, b.tier.modelId, '1h', utcDay(new Date())),
          'turns',
        ),
      ).toBe('25');
    });

    /** One new bridged turn marked for one hour, as far as its upstream job. */
    async function submit(b: Bucket, content: string): Promise<string> {
      await h.redis.set(HEARTBEAT, String(Date.now()));
      const marked = {
        type: 'text',
        text: content,
        cache_control: { type: 'ephemeral', ttl: '1h' },
      };
      const res = await post(
        server,
        b.t,
        'anthropic',
        wire('anthropic', b.tier.tier, { messages: [{ role: 'user', content: [marked] }] }),
        { ...SUBMISSION_HOLD },
      );
      expect(res.status).toBe(429);
      return idOf(res)!;
    }

    /** Completes the job's upstream and runs ONE occurrence of each poll lane. */
    async function settleOnce(b: Bucket, id: string): Promise<BatchJobRow> {
      const upstream = await stubOf(h, b.t, id);
      completeStubBatch(upstream);
      for (const result of upstream.results!) result.response!.body['usage'] = CACHED_USAGE;
      await sweepAll(h);
      return jobOf(h, b.t, id);
    }

    const snapshotRow = async (jobId: string): Promise<Record<string, unknown>> =>
      (await h.pool.query('SELECT * FROM request_log WHERE batch_id = $1', [jobId]))
        .rows[0] as Record<string, unknown>;

    // "The threshold is advisory and touches no cost row"; "The alert and the dialog compute one
    // number" (the live rate).
    it('judges by the live rate in force at settlement, and rewrites no recorded cost', async () => {
      const b = await bucket('rate');
      await turns(19, turn(b));
      const first = await submit(b, 'PROMPT-SENTINEL-rate-one');
      // Dearer live cache reads after submission: break-even falls to 11%, below the share.
      await supplyAnthropicRow(h, b.tier.model, { ...RATES, cacheRead: 0.9 });
      const done = await settleOnce(b, first);
      expect(done.status).toBe('completed');
      await eventually(
        async () =>
          (await h.redis.hget(
            bucketKey(b.t.userId, b.t.agentId, b.tier.modelId, '1h', utcDay(done.terminalAt!)),
            'turns',
          )) === '20',
        'the meter to count the item',
      );
      const recorded = await snapshotRow(first);
      expect(recorded).toMatchObject({
        input_price_snapshot: 1,
        cache_read_price_snapshot: 0.05,
      });
      // A judged bucket that stayed quiet reads the price again on its next turn.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(alertsOf(b)).toEqual([]);

      // The old rate returns: the next settled turn is judged at 95% and alerts.
      await supplyAnthropicRow(h, b.tier.model, RATES);
      const second = await submit(b, 'PROMPT-SENTINEL-rate-two');
      expect((await settleOnce(b, second)).status).toBe('completed');
      await eventually(() => alertsOf(b).length === 1, 'the alert');
      expect(alertsOf(b)[0]).toMatchObject({ breakEvenPercent: 95, turns: 21 });
      expect(await snapshotRow(first)).toEqual(recorded);
      expect(await jobOf(h, b.t, first)).toMatchObject({
        inputPriceSnapshot: 1,
        cacheReadPriceSnapshot: 0.05,
        settledCostMicros: done.settledCostMicros,
      });
    });

    // "A failing channel never blocks settlement".
    it('settles, terminates and releases in one pass while the channel throws', async () => {
      const b = await bucket('channel', { budget: true });
      await turns(19, turn(b));
      const thrown = jest.spyOn(h.producers, 'bridgeCacheBelowBreakeven').mockImplementation(() => {
        throw new Error('channel down');
      });
      const id = await submit(b, 'PROMPT-SENTINEL-channel');
      const pending = (): Promise<number> =>
        h.counter
          .readWithPending([
            h.counter.key(
              b.t.userId,
              'global',
              'global',
              'month',
              periodInfo('month', new Date()).periodId,
              'notional',
            ),
          ])
          .then((r) => r[0]!.pending);
      expect(await pending()).toBeGreaterThan(0);

      const done = await settleOnce(b, id);

      expect(done.status).toBe('completed');
      await eventually(() => thrown.mock.calls.length === 1, 'the alert to be tried');
      expect(await snapshotRow(id)).toMatchObject({ status: 'success', billed: true });
      expect(await pending()).toBe(0);
    });

    // "No identifier or prompt-derived value is stored", over everything settlement wrote.
    it('has stored no tier key, digest, prompt text or job id under any tenant', async () => {
      const { rows } = await h.pool.query<{ id: string; bridge_key: string | null; tier: string }>(
        'SELECT id, bridge_key, tier_assigned AS tier FROM batch_job WHERE owner_user_id = ANY($1)',
        [userIds],
      );
      expect(rows.length).toBeGreaterThan(0);
      const forbidden = [
        'PROMPT-SENTINEL',
        'TIER-KEY-SENTINEL',
        ...rows.flatMap((r) => [r.id, r.tier, ...(r.bridge_key !== null ? [r.bridge_key] : [])]),
      ];
      const stored: string[] = [];
      for (const id of userIds) {
        for (const key of await keysOf(id)) {
          const type = await h.redis.type(key);
          const value =
            type === 'hash'
              ? JSON.stringify(await h.redis.hgetall(key))
              : type === 'set'
                ? JSON.stringify(await h.redis.smembers(key))
                : String(await h.redis.get(key));
          stored.push(`${key} ${value}`);
        }
      }
      expect(stored.length).toBeGreaterThan(0);
      for (const word of forbidden) {
        expect(stored.filter((line) => line.includes(word))).toEqual([]);
      }
    });
  });
});
