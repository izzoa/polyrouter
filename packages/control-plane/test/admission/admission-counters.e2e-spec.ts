// add-batch-admission-limits tasks 8.2 to 8.6 e2e (design D3 to D6, D10): the reserve, release,
// heal and note scripts against a REAL Redis, through two or more `BatchAdmission` instances on
// separate connections. A fake connection cannot prove atomicity, the sliding window, the server
// clock, idempotence, tenancy, what a release leaves behind, how a gauge is merged, or what a Redis
// that is down, silent or erroring does to a request, so each is checked here.
//
// Hygiene: the compose Redis is shared with every other suite, so this file NEVER flushes it. Every
// test seeds its own owner ids, and `afterEach` deletes only the keys of those owners
// (`SCAN batch:adm:{<owner>:*`). The heal's own SCAN reads every gauge key under `batch:adm:`; it
// only ever removes a hold older than its 60 second grace that no row it was handed backs, so a
// concurrent suite's fresh holds are safe (the e2e runner is `--runInBand`).
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import {
  ANTHROPIC_ADMISSION_PROFILE,
  OPENAI_ADMISSION_PROFILE,
  type BatchAdapter,
  type BatchAdmissionProfile,
} from '@polyrouter/data-plane';
import type { BatchJobInsertInput } from '@polyrouter/shared/server';
import { Redis, type RedisOptions } from 'ioredis';
import {
  batchAdmissionConfigSchema,
  resolveAdmissionRuntime,
} from '../../src/admission/admission.config';
import { GAUGE_KEY_TTL_MS, HEAL_GRACE_MS, keysOf } from '../../src/admission/admission.rules';
import {
  BatchAdmission,
  type AdmissionHold,
  type AdmissionHoldRow,
  type AdmitInput,
  type AdmitResult,
  type HealProvider,
} from '../../src/admission/batch-admission.service';
import { ProxyMetrics } from '../../src/observability/proxy-metrics';
import { TenancyHarness, type TestPrincipal } from '../tenancy/harness';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

let base: Redis;
const services: BatchAdmission[] = [];
const owners: string[] = [];
/** Connections and servers a test opened, closed by `afterEach`. */
const extras: { close: () => Promise<void> | void }[] = [];

/** A fresh owner id, remembered so `afterEach` deletes exactly its keys. */
const newOwner = (): string => {
  const id = `adm-e2e-${randomUUID()}`;
  owners.push(id);
  return id;
};
const newProvider = (): string => randomUUID();
const ownerPattern = (owner: string): string => `batch:adm:{${owner}:*`;

async function scan(pattern: string): Promise<string[]> {
  const found: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await base.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    found.push(...batch);
    cursor = next;
  } while (cursor !== '0');
  return found;
}

/** A BatchAdmission on its own dedicated connection, ready to take commands. */
async function service(env: Record<string, string> = {}): Promise<BatchAdmission> {
  const runtime = resolveAdmissionRuntime(
    batchAdmissionConfigSchema.parse({ BATCH_ADMISSION_REDIS_TIMEOUT_MS: '5000', ...env }),
  );
  const svc = new BatchAdmission(base, runtime);
  services.push(svc);
  if (!(await svc.waitReady(5_000))) throw new Error('admission connection did not become ready');
  return svc;
}

const jobFor = (
  owner: string,
  provider: string,
  profile: BatchAdmissionProfile | null,
  over: Partial<AdmitInput> = {},
): AdmitInput => ({
  ownerUserId: owner,
  providerId: provider,
  modelId: 'model-a',
  jobId: randomUUID(),
  itemCount: 1,
  estimatedInputTokens: 1,
  profile,
  ...over,
});

const admittedHold = (res: AdmitResult): AdmissionHold => {
  if (res.kind !== 'admitted') throw new Error(`expected admitted, got ${JSON.stringify(res)}`);
  return res.hold;
};

/** The state of every key an owner has: a window's members, a gauge's hash. Scores and times are
 * left out, because they differ between two snapshots of an unchanged counter only by being read
 * later. */
async function dump(owner: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const key of (await scan(ownerPattern(owner))).sort()) {
    const type = await base.type(key);
    out[key] =
      type === 'zset'
        ? (await base.zrange(key, 0, -1)).sort()
        : type === 'hash'
          ? await base.hgetall(key)
          : await base.get(key);
  }
  return out;
}

/** The Redis server's clock in milliseconds. */
async function serverNowMs(): Promise<number> {
  const [s, us] = await base.time();
  return Number(s) * 1000 + Math.floor(Number(us) / 1000);
}

const total = async (key: string): Promise<number> => Number((await base.hget(key, '__t')) ?? 0);

beforeAll(async () => {
  base = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 3 });
  await base.connect();
});

afterEach(async () => {
  // Close the services BEFORE the log spy is restored: a dedicated connection to a dead port
  // reports its own refusal asynchronously, and that line must not print after the test.
  await Promise.all(services.splice(0).map((svc) => svc.onApplicationShutdown()));
  for (const extra of extras.splice(0)) await extra.close();
  jest.restoreAllMocks();
  for (const owner of owners.splice(0)) {
    const keys = await scan(ownerPattern(owner));
    if (keys.length > 0) await base.del(...keys);
  }
});

afterAll(async () => {
  await base.quit();
});

describe('reserve: atomic, all dimensions checked before any is written', () => {
  it('admits exactly the cap when 100 admissions race across two instances (Concurrent admissions never exceed a cap)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const env = { BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '10' };
    const a = await service(env);
    const b = await service(env);
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        (i % 2 === 0 ? a : b).admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE)),
      ),
    );
    const admitted = results.filter((r) => r.kind === 'admitted');
    const refused = results.filter((r) => r.kind === 'refused');
    expect(admitted).toHaveLength(10);
    expect(refused).toHaveLength(90);
    for (const r of refused) expect(r).toMatchObject({ kind: 'refused', dimension: 'creates' });
    expect(await base.zcard(keysOf(owner, provider).creates)).toBe(10);
  });

  it('refuses on a full gauge and records no window event (One call checks every dimension before writing any)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({
      BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '5',
      BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '100',
    });
    const keys = keysOf(owner, provider);
    admittedHold(
      await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 100 })),
    );
    expect(await base.zcard(keys.requests)).toBe(1);

    const second = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 1 });
    expect(await svc.admit(second)).toMatchObject({
      kind: 'refused',
      dimension: 'queued_requests',
      retryAfterS: 10,
    });
    // The window had room, and the refusal wrote nothing to it.
    expect(await base.zcard(keys.requests)).toBe(1);
    expect(await base.zscore(keys.requests, second.jobId)).toBeNull();
    expect(await total(keys.queued_requests)).toBe(100);
    expect(await base.hexists(keys.queued_requests, second.jobId)).toBe(0);
  });

  it('refuses on a full window and holds nothing on the gauge, the first refusing dimension reported', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({
      BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '1',
      BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '1000',
    });
    const keys = keysOf(owner, provider);
    admittedHold(await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE)));

    const second = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 5 });
    const res = await svc.admit(second);
    expect(res).toMatchObject({ kind: 'refused', dimension: 'requests' });
    // A window refusal carries the time until the event leaves, rounded up to whole seconds.
    if (res.kind === 'refused') {
      expect(res.retryAfterS).toBeGreaterThanOrEqual(59);
      expect(res.retryAfterS).toBeLessThanOrEqual(60);
    }
    expect(await total(keys.queued_requests)).toBe(1);
    expect(await base.hexists(keys.queued_requests, second.jobId)).toBe(0);
  });

  it('counts a repeated reserve for one job once (A repeated reserve for one job counts once)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({
      BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '5',
      BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '100',
    });
    const keys = keysOf(owner, provider);
    const job = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 100 });
    admittedHold(await svc.admit(job));
    // The job's own hold fills the gauge, and it is still admitted again.
    admittedHold(await svc.admit(job));
    expect(await base.zcard(keys.requests)).toBe(1);
    expect(await total(keys.queued_requests)).toBe(100);
    expect(await base.hlen(keys.queued_requests)).toBe(2); // the hold and the total
    // Another job is refused: the gauge really is full.
    expect(
      await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 1 })),
    ).toMatchObject({ kind: 'refused', dimension: 'queued_requests' });
  });

  it('counts a repeated reserve on a window once, even when the window is full', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({ BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '1' });
    const job = jobFor(owner, provider, OPENAI_ADMISSION_PROFILE);
    admittedHold(await svc.admit(job));
    admittedHold(await svc.admit(job));
    expect(await base.zcard(keysOf(owner, provider).creates)).toBe(1);
    expect(await svc.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE))).toMatchObject({
      kind: 'refused',
      dimension: 'creates',
    });
  });

  it('judges a request that fits an empty counter normally (A request that fits an empty counter is judged normally)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({ BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '50000' });
    const keys = keysOf(owner, provider);
    admittedHold(
      await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 40_000 })),
    );
    expect(
      await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 20_000 })),
    ).toMatchObject({ kind: 'refused', dimension: 'queued_requests' });
    expect(await total(keys.queued_requests)).toBe(40_000);
  });

  it('admits a batch by its own item count (A batch is admitted by its own item count)', async () => {
    const svc = await service(); // the default 180 000 cap
    {
      const owner = newOwner();
      const provider = newProvider();
      admittedHold(
        await svc.admit(
          jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 80_000 }),
        ),
      );
      const big = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 100_000 });
      admittedHold(await svc.admit(big));
      expect(await total(keysOf(owner, provider).queued_requests)).toBe(180_000);
    }
    {
      const owner = newOwner();
      const provider = newProvider();
      const keys = keysOf(owner, provider);
      admittedHold(
        await svc.admit(
          jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 80_001 }),
        ),
      );
      const big = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 100_000 });
      expect(await svc.admit(big)).toMatchObject({
        kind: 'refused',
        dimension: 'queued_requests',
        retryAfterS: 10,
      });
      // Nothing is written for the refused batch.
      expect(await total(keys.queued_requests)).toBe(80_001);
      expect(await base.hexists(keys.queued_requests, big.jobId)).toBe(0);
      expect(await base.zcard(keys.requests)).toBe(1);
    }
  });

  it('isolates models on a per-model gauge (A per-model gauge isolates models)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({ BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '1000' });
    const keys = (model: string) => keysOf(owner, provider, model);
    admittedHold(
      await svc.admit(
        jobFor(owner, provider, OPENAI_ADMISSION_PROFILE, {
          modelId: 'model-a',
          estimatedInputTokens: 1000,
        }),
      ),
    );
    expect(
      await svc.admit(
        jobFor(owner, provider, OPENAI_ADMISSION_PROFILE, {
          modelId: 'model-a',
          estimatedInputTokens: 1,
        }),
      ),
    ).toMatchObject({ kind: 'refused', dimension: 'queued_tokens' });
    // Another model of the same provider row is admitted.
    admittedHold(
      await svc.admit(
        jobFor(owner, provider, OPENAI_ADMISSION_PROFILE, {
          modelId: 'model-b',
          estimatedInputTokens: 500,
        }),
      ),
    );
    expect(await total(keys('model-a').queued_tokens as string)).toBe(1000);
    expect(await total(keys('model-b').queued_tokens as string)).toBe(500);
    // The creates window is per provider row: two admissions, not three (the refusal wrote none).
    expect(await base.zcard(keys('model-a').creates)).toBe(2);
  });

  it('keeps two provider rows of one owner on separate counters (A limit is per provider row, not per credential)', async () => {
    const owner = newOwner();
    const rowA = newProvider();
    const rowB = newProvider();
    const svc = await service({ BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '2' });
    for (let i = 0; i < 2; i++) {
      admittedHold(await svc.admit(jobFor(owner, rowA, OPENAI_ADMISSION_PROFILE)));
    }
    expect(await svc.admit(jobFor(owner, rowA, OPENAI_ADMISSION_PROFILE))).toMatchObject({
      kind: 'refused',
    });
    // The second row, perhaps on the same upstream key, has its own window.
    admittedHold(await svc.admit(jobFor(owner, rowB, OPENAI_ADMISSION_PROFILE)));
    expect(await base.zcard(keysOf(owner, rowA).creates)).toBe(2);
    expect(await base.zcard(keysOf(owner, rowB).creates)).toBe(1);
  });
});

describe('reserve: tenancy and metadata', () => {
  it("never lets one owner see or consume another owner's counter (Two owners never share a counter)", async () => {
    const ownerA = newOwner();
    const ownerB = newOwner();
    const provider = newProvider(); // the same provider id under two owners
    const svc = await service({ BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '3' });
    for (let i = 0; i < 3; i++) {
      admittedHold(await svc.admit(jobFor(ownerA, provider, OPENAI_ADMISSION_PROFILE)));
    }
    expect(await svc.admit(jobFor(ownerA, provider, OPENAI_ADMISSION_PROFILE))).toMatchObject({
      kind: 'refused',
    });
    // Owner B is admitted, and the answer carries nothing about A's use.
    const forB = await svc.admit(jobFor(ownerB, provider, OPENAI_ADMISSION_PROFILE));
    expect(forB.kind).toBe('admitted');
    expect(JSON.stringify(forB)).not.toContain(ownerA);
    // A's keys carry A's id and none is read for B.
    const keysA = await scan(ownerPattern(ownerA));
    const keysB = await scan(ownerPattern(ownerB));
    expect(keysA.length).toBeGreaterThan(0);
    for (const k of keysA) expect(k).toContain(ownerA);
    for (const k of keysB) {
      expect(k).toContain(ownerB);
      expect(k).not.toContain(ownerA);
    }
    expect(await base.zcard(keysOf(ownerA, provider).creates)).toBe(3);
    expect(await base.zcard(keysOf(ownerB, provider).creates)).toBe(1);
  });

  it('stores ids and integers only, so a sentinel in the request never reaches Redis (Admission receives and stores metadata only)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    const SENTINEL = 'SENTINEL-prompt-text-7c2e19';
    const job = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 7 });
    // A caller that hands more than the type allows still leaks nothing: only the six fields are read.
    const dirty = {
      ...job,
      digest: SENTINEL,
      fingerprint: SENTINEL,
      tierKey: SENTINEL,
      body: SENTINEL,
      credential: SENTINEL,
      custom_id: SENTINEL,
    } as AdmitInput;
    admittedHold(await svc.admit(dirty));
    const state = await dump(owner);
    const keys = keysOf(owner, provider);
    expect(JSON.stringify(state)).not.toContain(SENTINEL);
    // A window holds the job id; a gauge holds the job id, "<amount>:<atMs>" and the total.
    expect(state[keys.requests]).toEqual([job.jobId]);
    const gauge = state[keys.queued_requests] as Record<string, string>;
    expect(Object.keys(gauge).sort()).toEqual([job.jobId, '__t'].sort());
    expect(gauge[job.jobId]).toMatch(/^7:\d{13}$/);
    expect(gauge.__t).toBe('7');
  });

  it('keeps every key under batch:adm: with a lifetime, refreshed on every write (Every key is namespaced and expires)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({ BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '100000' });
    admittedHold(
      await svc.admit(
        jobFor(owner, provider, OPENAI_ADMISSION_PROFILE, { estimatedInputTokens: 5 }),
      ),
    );
    admittedHold(
      await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 5 })),
    );
    const everything = await scan(`*${owner}*`);
    expect(everything.length).toBe(4);
    const keys = keysOf(owner, provider, 'model-a');
    for (const key of everything) {
      expect(key.startsWith('batch:adm:')).toBe(true);
      const ttl = await base.pttl(key);
      expect(ttl).toBeGreaterThan(0);
      if (key === keys.creates) expect(ttl).toBeLessThanOrEqual(3_600_000 + 60_000);
      if (key === keys.requests) expect(ttl).toBeLessThanOrEqual(60_000 + 60_000);
      if (key === keys.queued_requests || key === keys.queued_tokens) {
        expect(ttl).toBeLessThanOrEqual(GAUGE_KEY_TTL_MS);
        expect(ttl).toBeGreaterThan(GAUGE_KEY_TTL_MS - 60_000);
      }
    }
    // A write refreshes the lifetime: shorten the window key's, then reserve on it again.
    await base.pexpire(keys.creates, 1_000);
    expect(await base.pttl(keys.creates)).toBeLessThanOrEqual(1_000);
    admittedHold(await svc.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE)));
    expect(await base.pttl(keys.creates)).toBeGreaterThan(3_000_000);
  });
});

describe('reserve: the sliding window is timed by the server', () => {
  const seed = async (key: string, count: number, atMs: number): Promise<void> => {
    const pipe = base.pipeline();
    for (let i = 0; i < count; i++) pipe.zadd(key, String(atMs), `seed-${i}`);
    await pipe.exec();
  };

  it('counts events from the previous hour, and forgets the ones that have left (The window slides and is timed by the server)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const key = keysOf(owner, provider).creates;
    const svc = await service(); // 1 800 creates an hour

    // 1 800 creates were admitted one second before they would leave the window: a fixed window
    // would have rolled over and admitted a second 1 800, a sliding one still counts them.
    await seed(key, 1_800, (await serverNowMs()) - 3_599_000);
    const res = await svc.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE));
    expect(res.kind).toBe('refused');
    if (res.kind === 'refused') {
      expect(res.dimension).toBe('creates');
      // Under a second until the oldest leaves: rounded up, 1 (2 if the machine stalled).
      expect(res.retryAfterS).toBeGreaterThanOrEqual(1);
      expect(res.retryAfterS).toBeLessThanOrEqual(2);
    }
    expect(await base.zcard(key)).toBe(1_800);

    // The same events a little over an hour old have left the window: admitted, and the dead
    // events are dropped by the write.
    await base.del(key);
    await seed(key, 1_800, (await serverNowMs()) - 3_601_000);
    admittedHold(await svc.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE)));
    expect(await base.zcard(key)).toBe(1);
  });

  it('reports the wait for the event whose leaving frees a slot, not always the oldest', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const key = keysOf(owner, provider).requests;
    // Anthropic's `requests` window is 60 s; the queue gauge is off so only the window judges.
    const svc = await service({
      BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '2',
      BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '0',
    });
    const now = await serverNowMs();
    // Three events inside the window although the cap is 2 (it was higher once): two must leave
    // before there is a slot, so the wait is the SECOND oldest's, 30 s, not the oldest's 10 s.
    await base.zadd(
      key,
      String(now - 50_000),
      'e1',
      String(now - 30_000),
      'e2',
      String(now - 10_000),
      'e3',
    );
    const res = await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE));
    expect(res.kind).toBe('refused');
    if (res.kind === 'refused') {
      expect(res.retryAfterS).toBeGreaterThanOrEqual(29);
      expect(res.retryAfterS).toBeLessThanOrEqual(31);
    }

    // At the cap exactly, the oldest is the one: 37.2 s rounds up to 38.
    await base.del(key);
    await base.zadd(key, String(now - 60_000 + 37_200), 'a', String(now - 1_000), 'b');
    const exact = await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE));
    expect(exact.kind).toBe('refused');
    if (exact.kind === 'refused') {
      expect(exact.retryAfterS).toBeGreaterThanOrEqual(37);
      expect(exact.retryAfterS).toBeLessThanOrEqual(38);
    }
  });

  it('agrees across instances whose clocks differ by an hour, because the script reads TIME', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const key = keysOf(owner, provider).creates;
    const env = { BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '3' };
    const honest = await service(env);
    const skewed = await service(env);
    const realNow = Date.now.bind(Date);

    // The skewed instance's clock is an hour ahead for the length of its calls.
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 3_600_000);
    const first = await skewed.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE));
    spy.mockRestore();
    admittedHold(first);
    // Its event is stamped with the SERVER's time, not its own clock's.
    const members = await base.zrange(key, 0, -1, 'WITHSCORES');
    const stamped = Number(members[1]);
    expect(Math.abs(stamped - (await serverNowMs()))).toBeLessThan(5_000);

    // Both instances count the same window: 2 more are admitted, then each refuses.
    admittedHold(await honest.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE)));
    const spy2 = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 3_600_000);
    const third = await skewed.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE));
    const fourthSkewed = await skewed.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE));
    spy2.mockRestore();
    admittedHold(third);
    expect(fourthSkewed.kind).toBe('refused');
    expect((await honest.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE))).kind).toBe(
      'refused',
    );
    expect(await base.zcard(key)).toBe(3);
  });
});

describe('an amount that could never fit an empty counter', () => {
  it('is admitted and held, refuses others with the gauge delay, and frees them when it ends (An oversized batch is admitted, not wedged)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const svc = await service({ BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '50000' });
    const keys = keysOf(owner, provider);
    const knob = 'BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS';

    const oversized = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 60_000 });
    admittedHold(await svc.admit(oversized));
    // Held at its own amount, so the gauge keeps reporting what is held.
    expect(await total(keys.queued_requests)).toBe(60_000);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(knob));
    expect(lines).toHaveLength(1);
    for (const secret of [oversized.jobId, owner, provider, '60000']) {
      expect(lines[0]).not.toContain(secret);
    }

    // Others are refused, retryably, with the gauge's delay, while it runs.
    const other = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 10 });
    expect(await svc.admit(other)).toMatchObject({
      kind: 'refused',
      dimension: 'queued_requests',
      retryAfterS: 10,
    });

    // Once the oversized job ends, the same submission is admitted.
    await svc.releaseTerminal(oversized);
    expect(await total(keys.queued_requests)).toBe(0);
    admittedHold(await svc.admit(other));
    expect(await total(keys.queued_requests)).toBe(10);
  });
});

describe('release modes (design D5)', () => {
  const holdAnthropic = async (
    svc: BatchAdmission,
    owner: string,
    provider: string,
    itemCount: number,
  ): Promise<{ hold: AdmissionHold; job: AdmitInput }> => {
    const job = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount });
    return { hold: admittedHold(await svc.admit(job)), job };
  };

  it('unused leaves every counter equal to its value before the attempt (A lost or refused claim releases the hold as unused)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    // Another job already holds, so the counters are not empty.
    await holdAnthropic(svc, owner, provider, 30);
    const before = await dump(owner);

    const { hold } = await holdAnthropic(svc, owner, provider, 50);
    expect(await dump(owner)).not.toEqual(before);
    await hold.release('unused');
    expect(await dump(owner)).toEqual(before);
  });

  it('unused leaves nothing at all when the attempt was the only thing the owner had', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({ BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '1000' });
    const hold = admittedHold(
      await svc.admit(
        jobFor(owner, provider, OPENAI_ADMISSION_PROFILE, { estimatedInputTokens: 10 }),
      ),
    );
    expect(Object.keys(await dump(owner))).toHaveLength(2);
    await hold.release('unused');
    expect(await dump(owner)).toEqual({});
  });

  it.each(['rejected', 'terminal'] as const)(
    '%s keeps the window events and releases the gauges (A definite create rejection keeps its window event)',
    async (mode) => {
      const owner = newOwner();
      const provider = newProvider();
      const svc = await service({ BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '1000' });
      const keys = keysOf(owner, provider, 'model-a');
      const anthropic = await holdAnthropic(svc, owner, provider, 40);
      const openai = admittedHold(
        await svc.admit(
          jobFor(owner, provider, OPENAI_ADMISSION_PROFILE, { estimatedInputTokens: 25 }),
        ),
      );
      await anthropic.hold.release(mode);
      await openai.release(mode);
      // The events stay, because the provider may have counted the attempt.
      expect(await base.zcard(keys.requests)).toBe(1);
      expect(await base.zcard(keys.creates)).toBe(1);
      // The gauge holds are gone.
      expect(await base.exists(keys.queued_requests)).toBe(0);
      expect(await base.exists(keys.queued_tokens as string)).toBe(0);
    },
  );

  it('keeps both when the create is ambiguous, because nothing is released (An ambiguous create keeps its hold)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    const keys = keysOf(owner, provider);
    const { job } = await holdAnthropic(svc, owner, provider, 12);
    // No release call is made for a timeout, a network fault or an abort; the state stays.
    expect(await base.zscore(keys.requests, job.jobId)).not.toBeNull();
    expect(await total(keys.queued_requests)).toBe(12);
    // And it ends with the row: the terminal release then removes the hold, the event stays.
    await svc.releaseTerminal(job);
    expect(await base.exists(keys.queued_requests)).toBe(0);
    expect(await base.zscore(keys.requests, job.jobId)).not.toBeNull();
  });

  it.each(['unused', 'rejected', 'terminal'] as const)(
    "a second %s release is a no-op and takes no other job's share (A second release is a no-op)",
    async (mode) => {
      const owner = newOwner();
      const provider = newProvider();
      const svc = await service();
      const keys = keysOf(owner, provider);
      const a = await holdAnthropic(svc, owner, provider, 30);
      const b = await holdAnthropic(svc, owner, provider, 50);

      await a.hold.release(mode);
      const afterFirst = await dump(owner);
      expect(await total(keys.queued_requests)).toBe(50);

      await a.hold.release(mode);
      await svc.releaseTerminal(a.job);
      expect(await dump(owner)).toEqual(afterFirst);
      // The total is never negative, and B's hold and event are untouched.
      expect(await total(keys.queued_requests)).toBe(50);
      expect(await base.hexists(keys.queued_requests, b.job.jobId)).toBe(1);
      expect(await base.zscore(keys.requests, b.job.jobId)).not.toBeNull();
    },
  );

  it('releases from the ids alone, for a job whose provider row is gone (A release needs neither the provider row nor an adapter)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const holder = await service({ BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '1000' });
    const job = jobFor(owner, provider, OPENAI_ADMISSION_PROFILE, { estimatedInputTokens: 300 });
    admittedHold(await holder.admit(job));
    const keys = keysOf(owner, provider, job.modelId);
    expect(await total(keys.queued_tokens as string)).toBe(300);

    // A different instance, knowing only the row's ids: no profile, no family, no adapter.
    const lane = await service({ BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '1000' });
    await lane.releaseTerminal({
      ownerUserId: owner,
      providerId: provider,
      modelId: job.modelId,
      jobId: job.jobId,
    });
    expect(await base.exists(keys.queued_tokens as string)).toBe(0);
    expect(await base.zscore(keys.creates, job.jobId)).not.toBeNull();
  });

  it('resolves without throwing, and logs the id and class only, when Redis is down (A failed release never blocks the transition)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // A connection to a port nothing listens on; it never reconnects.
    const dead = new Redis('redis://127.0.0.1:1', {
      lazyConnect: true,
      retryStrategy: () => null,
      maxRetriesPerRequest: 1,
    });
    const runtime = resolveAdmissionRuntime(
      batchAdmissionConfigSchema.parse({ BATCH_ADMISSION_REDIS_TIMEOUT_MS: '200' }),
    );
    const svc = new BatchAdmission(dead, runtime);
    services.push(svc);
    const ref = {
      ownerUserId: owner,
      providerId: provider,
      modelId: 'model-a',
      jobId: randomUUID(),
    };
    await expect(svc.releaseTerminal(ref)).resolves.toBeUndefined();
    // Let the dedicated connection's own refusal arrive while the spy still holds the log.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const lines = warn.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('release failed'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(ref.jobId);
    for (const leak of ['127.0.0.1', 'ECONNREFUSED', 'batch:adm', owner, provider]) {
      expect(lines[0]).not.toContain(leak);
    }
    dead.disconnect();
  });
});

// -- Task 8.4: fail open on a dedicated fail-fast connection (design D6) ----------------------------

/** A client for a port nothing listens on: it fails at once and never reconnects. */
function closedPort(over: RedisOptions = {}): Redis {
  const redis = new Redis('redis://127.0.0.1:1', {
    lazyConnect: true,
    retryStrategy: () => null,
    maxRetriesPerRequest: 1,
    ...over,
  });
  extras.push({ close: () => redis.disconnect() });
  return redis;
}

const runtimeOf = (env: Record<string, string> = {}) =>
  resolveAdmissionRuntime(
    batchAdmissionConfigSchema.parse({ BATCH_ADMISSION_REDIS_TIMEOUT_MS: '5000', ...env }),
  );

/** A service over a connection the test chose (not the compose Redis), with no readiness wait. */
function serviceOver(
  redis: Redis,
  env: Record<string, string> = {},
  metrics?: ProxyMetrics,
): BatchAdmission {
  const svc = new BatchAdmission(redis, runtimeOf(env), undefined, metrics);
  services.push(svc);
  return svc;
}

/** The lines of one log spy that are about the admission gate, as text. */
const gateLines = (warn: jest.SpyInstance): string[] =>
  warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('batch admission'));

/** What no log line may carry: a message, an address, a key, an id. */
const leaksOf = (...ids: string[]): string[] => [
  'ECONNREFUSED',
  '127.0.0.1',
  '6379',
  'batch:adm',
  'Stream isn',
  ...ids,
];

describe('fail open: a counter that cannot answer admits (design D6)', () => {
  it('admits every request, inert and counted `unavailable`, when Redis is down (A Redis outage admits)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const metrics = new ProxyMetrics();
    const svc = serviceOver(closedPort(), { BATCH_ADMISSION_REDIS_TIMEOUT_MS: '200' }, metrics);

    const started = Date.now();
    let slowest = 0;
    const results: AdmitResult[] = [];
    for (let i = 0; i < 100; i++) {
      const t0 = Date.now();
      results.push(
        await svc.admit(
          jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { providerName: 'Anthropic work' }),
        ),
      );
      slowest = Math.max(slowest, Date.now() - t0);
    }
    // Never delayed beyond the command timeout, which is also the most a request can wait.
    expect(slowest).toBeLessThan(1_000);
    expect(Date.now() - started).toBeLessThan(5_000);
    for (const r of results) expect(r).toMatchObject({ kind: 'admitted', hold: { inert: true } });
    // An inert hold releases nothing, and a release of it does not raise a second line.
    for (const r of results.slice(0, 3)) await admittedHold(r).release('unused');

    const text = await metrics.metricsText();
    expect(text).toContain(
      'polyrouter_batch_admission_total{provider="Anthropic work",outcome="unavailable"} 100',
    );
    expect(text).not.toContain('outcome="refused"');
    expect(text).not.toContain('outcome="admitted"');
    // Nothing reached the counter, so no key exists for the owner.
    expect(await scan(ownerPattern(owner))).toEqual([]);

    // The connection's own refusal arrives asynchronously: keep the spy until it has.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(gateLines(warn).length).toBeLessThanOrEqual(1);
  });

  it('bounds a call by the command timeout when Redis answers too late (A slow Redis is bounded)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // A server that accepts the connection and never replies to anything.
    const sockets = new Set<net.Socket>();
    let received = '';
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('data', (chunk) => {
        received += chunk.toString('latin1');
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    extras.push({
      close: () => {
        for (const socket of sockets) socket.destroy();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      },
    });
    const { port } = server.address() as AddressInfo;
    const silent = new Redis({
      host: '127.0.0.1',
      port,
      lazyConnect: true,
      enableReadyCheck: false,
      retryStrategy: () => null,
      maxRetriesPerRequest: 1,
    });
    extras.push({ close: () => silent.disconnect() });
    const metrics = new ProxyMetrics();
    const svc = serviceOver(silent, { BATCH_ADMISSION_REDIS_TIMEOUT_MS: '200' }, metrics);
    expect(await svc.waitReady(5_000)).toBe(true);

    const t0 = Date.now();
    const res = await svc.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE));
    const elapsed = Date.now() - t0;
    expect(res).toMatchObject({ kind: 'admitted', hold: { inert: true } });
    // It waited for the bound (the script really was sent and never answered), and no longer than a
    // loaded machine needs to fire one timer.
    expect(received).toMatch(/\beval\b/i);
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(3_000);

    // Twenty at once do not stack: each waits its own bound, so all finish in about one.
    const t1 = Date.now();
    const many = await Promise.all(
      Array.from({ length: 20 }, () =>
        svc.admit(jobFor(owner, provider, OPENAI_ADMISSION_PROFILE)),
      ),
    );
    expect(Date.now() - t1).toBeLessThan(3_000);
    for (const r of many) expect(r.kind).toBe('admitted');
    expect(await metrics.metricsText()).toContain('outcome="unavailable"} 21');
    expect(gateLines(warn).length).toBeLessThanOrEqual(1);
  });

  it('does not queue commands behind a socket that is not connected', async () => {
    const owner = newOwner();
    const provider = newProvider();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // A connection that KEEPS trying to come back (the default retry strategy): with an offline
    // queue every command would wait for it, up to the command timeout.
    const retrying = new Redis('redis://127.0.0.1:1', {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
    });
    extras.push({ close: () => retrying.disconnect() });
    const svc = serviceOver(retrying, { BATCH_ADMISSION_REDIS_TIMEOUT_MS: '5000' });
    // Let the dedicated connection make (and lose) its first attempt, so it is mid-reconnect.
    await new Promise((resolve) => setTimeout(resolve, 150));

    const t0 = Date.now();
    for (let i = 0; i < 50; i++) {
      const res = await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE));
      expect(res).toMatchObject({ kind: 'admitted', hold: { inert: true } });
    }
    // 50 admissions in well under one command timeout: each was rejected at once.
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('admits, writing nothing, when the script fails inside Redis (A script error admits)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const metrics = new ProxyMetrics();
    const svc = new BatchAdmission(base, runtimeOf(), undefined, metrics);
    services.push(svc);
    await svc.waitReady(5_000);
    const keys = keysOf(owner, provider);
    // A string where the script expects a hash: HEXISTS fails with WRONGTYPE, after the window
    // dimension was checked and before anything is written.
    await base.set(keys.queued_requests, 'not a hash');

    const res = await svc.admit(
      jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { providerName: 'Anthropic work' }),
    );
    expect(res).toMatchObject({ kind: 'admitted', hold: { inert: true } });
    expect(await metrics.metricsText()).toContain(
      'polyrouter_batch_admission_total{provider="Anthropic work",outcome="unavailable"} 1',
    );
    // All dimensions are checked before any is written, even when the check itself errors.
    expect(await base.exists(keys.requests)).toBe(0);
    expect(await base.get(keys.queued_requests)).toBe('not a hash');
  });

  it('logs one line for 100 failing admissions, by error class, naming no message, key or address (The warning is throttled and secret-free)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const svc = new BatchAdmission(base, runtimeOf(), undefined, undefined);
    services.push(svc);
    await svc.waitReady(5_000);
    // Every admission fails inside Redis with a message that names the key.
    await base.set(keysOf(owner, provider).queued_requests, 'not a hash');
    for (let i = 0; i < 100; i++) {
      const res = await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE));
      expect(res.kind).toBe('admitted');
    }
    const lines = gateLines(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/error=\w+/);
    for (const leak of [...leaksOf(owner, provider), 'WRONGTYPE', 'wrong kind', 'hash']) {
      expect(lines[0]).not.toContain(leak);
    }
  });

  it('repairs an outage with the heal: every non-terminal job holds again, and the windows refill as events arrive (A recovered Redis is repaired by the heal)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const down = serviceOver(closedPort(), { BATCH_ADMISSION_REDIS_TIMEOUT_MS: '200' });
    const jobs = [10, 20, 30].map((itemCount) =>
      jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount }),
    );
    for (const job of jobs) expect(admittedHold(await down.admit(job)).inert).toBe(true);
    expect(await scan(ownerPattern(owner))).toEqual([]);

    // Redis is back: the lane's heal reads the three rows and re-adds what the outage skipped.
    const up = await service();
    await up.heal({
      rows: jobs.map((j) => rowOf(j)),
      providerOf: () => Promise.resolve(ANTHROPIC),
    });
    const keys = keysOf(owner, provider);
    expect(await total(keys.queued_requests)).toBe(60);
    for (const job of jobs) {
      expect(await base.hget(keys.queued_requests, job.jobId)).toMatch(
        new RegExp(`^${job.itemCount}:\\d{13}$`),
      );
    }
    // The window is not healed: it is empty until new events arrive.
    expect(await base.zcard(keys.requests)).toBe(0);
    admittedHold(await up.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE)));
    expect(await base.zcard(keys.requests)).toBe(1);
  });
});

// -- Task 8.5: the heal (design D5) -----------------------------------------------------------------

const ANTHROPIC: HealProvider = { name: 'Anthropic work', baseUrl: 'https://api.anthropic.com' };
const OPENAI: HealProvider = { name: 'OpenAI work', baseUrl: 'https://api.openai.com' };

/** The row of a job as the maintenance read would return it. */
const rowOf = (job: AdmitInput, over: Partial<AdmissionHoldRow> = {}): AdmissionHoldRow => ({
  ownerUserId: job.ownerUserId,
  providerId: job.providerId,
  modelId: job.modelId,
  id: job.jobId,
  itemCount: job.itemCount,
  estimatedInputTokens: job.estimatedInputTokens,
  ...over,
});

/** Writes a hold as a reserve would, `agoMs` old by the SERVER's clock. */
async function seedHold(
  key: string,
  jobId: string,
  amount: number,
  agoMs: number,
  total?: number,
): Promise<void> {
  const at = (await serverNowMs()) - agoMs;
  await base.hset(key, jobId, `${amount}:${at}`);
  await base.hincrby(key, '__t', total ?? amount);
}

describe('heal: reconcile the gauge holds against the job rows (design D5)', () => {
  const healWith = (
    svc: BatchAdmission,
    rows: AdmissionHoldRow[],
    provider: HealProvider | null = ANTHROPIC,
  ) => svc.heal({ rows, providerOf: () => Promise.resolve(provider) });

  it('removes a hold no row backs once it is older than the grace, and subtracts exactly its amount (A leaked hold is removed within one interval plus the grace)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    const key = keysOf(owner, provider).queued_requests;
    const alive = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 50 });
    const leaked = randomUUID();
    await seedHold(key, alive.jobId, 50, 120_000);
    await seedHold(key, leaked, 30, 120_000);
    expect(await total(key)).toBe(80);
    // A small leftover too, so only the leaked amount is taken away.
    await healWith(svc, [rowOf(alive)]);
    expect(await total(key)).toBe(50);
    expect(await base.hexists(key, leaked)).toBe(0);
    // The backed hold is kept as it was admitted (its own amount and time), not rewritten.
    expect(await base.hget(key, alive.jobId)).toMatch(/^50:\d{13}$/);
    // And the key's lifetime is refreshed.
    expect(await base.pttl(key)).toBeGreaterThan(GAUGE_KEY_TTL_MS - 60_000);
  });

  it('keeps a hold younger than the grace although no row backs it yet (A hold younger than the grace is kept)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    const key = keysOf(owner, provider).queued_requests;
    // Reserved a moment ago, its row not inserted yet: a real reserve.
    const fresh = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 7 });
    admittedHold(await svc.admit(fresh));
    // Just inside and just outside the grace, by the server's clock.
    const inside = randomUUID();
    const outside = randomUUID();
    await seedHold(key, inside, 5, HEAL_GRACE_MS - 10_000);
    await seedHold(key, outside, 9, HEAL_GRACE_MS + 10_000);
    await healWith(svc, []);
    expect(await base.hexists(key, fresh.jobId)).toBe(1);
    expect(await base.hexists(key, inside)).toBe(1);
    expect(await base.hexists(key, outside)).toBe(0);
    expect(await total(key)).toBe(12);
  });

  it('re-adds a hold a row has and the gauge lacks, with the row own amount (A hold lost to a Redis flush is re-added)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    const keys = keysOf(owner, provider);
    const a = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 40 });
    const b = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 60 });
    admittedHold(await svc.admit(a));
    admittedHold(await svc.admit(b));
    // The keys are flushed (Redis restarted without persistence, or a job predates the gate).
    await base.del(keys.queued_requests);
    await healWith(svc, [rowOf(a), rowOf(b)]);
    expect(await total(keys.queued_requests)).toBe(100);
    expect(await base.hget(keys.queued_requests, a.jobId)).toMatch(/^40:\d{13}$/);
    expect(await base.hget(keys.queued_requests, b.jobId)).toMatch(/^60:\d{13}$/);
    expect(await base.pttl(keys.queued_requests)).toBeGreaterThan(GAUGE_KEY_TTL_MS - 60_000);
    // The next reserve judges against the repaired gauge: 100 of the default 180 000 are held.
    await healWith(svc, [rowOf(a), rowOf(b)]);
    expect(await total(keys.queued_requests)).toBe(100);
  });

  it('recomputes a drifted total from the holds, in either direction (A drifted total is repaired)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    const key = keysOf(owner, provider).queued_requests;
    const a = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 40 });
    const b = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 60 });
    admittedHold(await svc.admit(a));
    admittedHold(await svc.admit(b));
    for (const wrong of ['999', '1', '-5']) {
      await base.hset(key, '__t', wrong);
      await healWith(svc, [rowOf(a), rowOf(b)]);
      expect(await total(key)).toBe(100);
    }
  });

  it('drains a key whose jobs have all ended, and one whose provider row was deleted, and deletes it (A key whose jobs have all ended drains and disappears)', async () => {
    const owner = newOwner();
    const endedProvider = newProvider();
    const goneProvider = newProvider();
    const svc = await service();
    const ended = keysOf(owner, endedProvider).queued_requests;
    const gone = keysOf(owner, goneProvider).queued_requests;
    await seedHold(ended, randomUUID(), 30, 120_000);
    await seedHold(ended, randomUUID(), 20, 120_000);
    // The provider was deleted while a non-terminal row still names it: no row can be matched to a
    // profile, so nothing is expected and the key drains.
    const orphan = jobFor(owner, goneProvider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 8 });
    await seedHold(gone, orphan.jobId, 8, 120_000);

    await healWith(svc, [rowOf(orphan)], null);
    expect(await base.exists(ended)).toBe(0);
    expect(await base.exists(gone)).toBe(0);
    expect(await scan(ownerPattern(owner))).toEqual([]);
  });

  it('keeps a young hold on a key no row mentions, and drains it once it ages', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    const key = keysOf(owner, provider).queued_requests;
    const job = randomUUID();
    await seedHold(key, job, 4, 1_000);
    await svc.heal({ rows: [], providerOf: () => Promise.resolve(ANTHROPIC) });
    expect(await total(key)).toBe(4);
    // Seven minutes from now by the hold's own stamp (rewritten, not slept).
    await base.hset(key, job, `4:${(await serverNowMs()) - 120_000}`);
    await svc.heal({ rows: [], providerOf: () => Promise.resolve(ANTHROPIC) });
    expect(await base.exists(key)).toBe(0);
  });

  it('heals each model of a per-model gauge on its own key, and drains the model that has no job left', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({ BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '100000' });
    const k = (model: string) => keysOf(owner, provider, model).queued_tokens as string;
    const a = jobFor(owner, provider, OPENAI_ADMISSION_PROFILE, {
      modelId: 'gpt-a',
      estimatedInputTokens: 300,
    });
    const b = jobFor(owner, provider, OPENAI_ADMISSION_PROFILE, {
      modelId: 'gpt-b',
      estimatedInputTokens: 500,
    });
    // gpt-a: flushed; gpt-b: a leaked hold with its job ended; gpt-c: no row at all.
    await seedHold(k('gpt-b'), b.jobId, 500, 120_000);
    await seedHold(k('gpt-c'), randomUUID(), 90, 120_000);
    await healWith(svc, [rowOf(a)], OPENAI);
    expect(await total(k('gpt-a'))).toBe(300);
    expect(await base.hget(k('gpt-a'), a.jobId)).toMatch(/^300:\d{13}$/);
    expect(await base.exists(k('gpt-b'))).toBe(0);
    expect(await base.exists(k('gpt-c'))).toBe(0);
  });

  it('never touches a window: its events and lifetime are as they were (Window dimensions are never healed)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    const keys = keysOf(owner, provider);
    const job = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 3 });
    admittedHold(await svc.admit(job));
    // A phantom event (a crash after a window reserve) and a lost one stay as they are: they age.
    await base.zadd(keys.requests, String((await serverNowMs()) - 5_000), 'phantom');
    const before = await base.zrange(keys.requests, 0, -1, 'WITHSCORES');
    const ttl = await base.pttl(keys.requests);
    await healWith(svc, [rowOf(job)]);
    expect(await base.zrange(keys.requests, 0, -1, 'WITHSCORES')).toEqual(before);
    expect(await base.pttl(keys.requests)).toBeLessThanOrEqual(ttl);
    expect(await base.pttl(keys.requests)).toBeGreaterThan(0);
  });

  it('rewrites a backed hold it cannot read, and removes an unbacked one', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    const key = keysOf(owner, provider).queued_requests;
    const backed = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 25 });
    const stray = randomUUID();
    await base.hset(key, backed.jobId, 'garbage', stray, '12:oops', '__t', '7');
    await healWith(svc, [rowOf(backed)]);
    expect(await base.hget(key, backed.jobId)).toMatch(/^25:\d{13}$/);
    expect(await base.hexists(key, stray)).toBe(0);
    expect(await total(key)).toBe(25);
  });

  it('reads and writes nothing when admission is off (The heal runs without any bridged job and stops when admission is off, the off half)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const key = keysOf(owner, provider).queued_requests;
    await seedHold(key, randomUUID(), 30, 120_000);
    const before = await dump(owner);
    const off = new BatchAdmission(base, runtimeOf({ BATCH_ADMISSION_ENABLED: 'false' }));
    services.push(off);
    let rowsRead = 0;
    let looked = 0;
    await off.healIfDue({
      readRows: () => {
        rowsRead += 1;
        return Promise.resolve([]);
      },
      providerOf: () => {
        looked += 1;
        return Promise.resolve(null);
      },
    });
    await off.heal({ rows: [], providerOf: () => Promise.resolve(null) });
    expect(rowsRead).toBe(0);
    expect(looked).toBe(0);
    expect(await dump(owner)).toEqual(before);
  });

  it('runs on its interval with no bridged job at all, and then waits (the lane heals whether or not a job exists)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({ BATCH_ADMISSION_HEAL_INTERVAL_MS: '60000' });
    const key = keysOf(owner, provider).queued_requests;
    await seedHold(key, randomUUID(), 30, 120_000);
    let rowsRead = 0;
    const input = {
      readRows: () => {
        rowsRead += 1;
        return Promise.resolve([] as AdmissionHoldRow[]);
      },
      providerOf: () => Promise.resolve(null),
    };
    await svc.healIfDue(input);
    expect(rowsRead).toBe(1);
    expect(await base.exists(key)).toBe(0);
    // A leak made a moment later waits for the next interval.
    await seedHold(key, randomUUID(), 30, 120_000);
    await svc.healIfDue(input);
    expect(rowsRead).toBe(1);
    expect(await base.exists(key)).toBe(1);
  });

  it('publishes what it held per provider and dimension, and zero once a provider holds nothing (The used gauge lets an operator alert before refusals begin)', async () => {
    const ownerA = newOwner();
    const ownerB = newOwner();
    const providerA = newProvider();
    const providerB = newProvider();
    const metrics = new ProxyMetrics();
    const svc = new BatchAdmission(base, runtimeOf(), undefined, metrics);
    services.push(svc);
    await svc.waitReady(5_000);
    const a = jobFor(ownerA, providerA, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 40 });
    const b = jobFor(ownerB, providerB, ANTHROPIC_ADMISSION_PROFILE, { itemCount: 60 });
    const USED = 'polyrouter_batch_admission_used';
    // Two owners who named their provider alike: the label sums them.
    await svc.heal({ rows: [rowOf(a), rowOf(b)], providerOf: () => Promise.resolve(ANTHROPIC) });
    let text = await metrics.metricsText();
    expect(text).toContain(`${USED}{provider="Anthropic work",dimension="queued_requests"} 100`);
    for (const id of [ownerA, ownerB, providerA, providerB, a.jobId]) {
      expect(text).not.toContain(id);
    }
    // Both jobs end (their holds are now old, and no row backs them): the keys drain and the figure
    // goes back to zero rather than staying at 100.
    const old = (await serverNowMs()) - 120_000;
    await base.hset(keysOf(ownerA, providerA).queued_requests, a.jobId, `40:${old}`);
    await base.hset(keysOf(ownerB, providerB).queued_requests, b.jobId, `60:${old}`);
    await svc.heal({ rows: [], providerOf: () => Promise.resolve(ANTHROPIC) });
    text = await metrics.metricsText();
    expect(text).toContain(`${USED}{provider="Anthropic work",dimension="queued_requests"} 0`);
    expect(await scan(ownerPattern(ownerA))).toEqual([]);
    expect(await scan(ownerPattern(ownerB))).toEqual([]);
  });

  it('logs the class and returns when Redis is down, leaving the next heal to repair it (A failing heal stops nothing else)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const down = serviceOver(closedPort(), { BATCH_ADMISSION_REDIS_TIMEOUT_MS: '200' });
    const job = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE);
    await expect(healWith(down, [rowOf(job)])).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const lines = gateLines(warn);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(2);
    for (const line of lines) {
      for (const leak of leaksOf(owner, provider)) expect(line).not.toContain(leak);
    }
  });
});

// -- Task 8.6: count every Anthropic call, and gate none (design D10) -----------------------------------

describe('countCalls: every Anthropic call is an event, none is gated (design D10)', () => {
  /** A seam whose five methods only count their own calls. */
  function seam(profile: BatchAdmissionProfile): BatchAdapter & { calls: string[] } {
    const calls: string[] = [];
    const out = {
      calls,
      limits: {
        maxItems: 100_000,
        maxBytes: null,
        customIdPattern: null,
        completionWindowMs: 86_400_000,
        textOnly: false,
        echoesJobId: false,
        cacheLevers: { ttl: true, cacheKey: false },
        admission: profile,
        idVisibilityLagMs: 0,
      },
      submit: () => {
        calls.push('submit');
        return Promise.resolve({ upstreamId: 'up-1' });
      },
      status: () => {
        calls.push('status');
        return Promise.resolve({ status: 'in_progress' });
      },
      results: () => {
        calls.push('results');
        return (async function* () {})();
      },
      list: () => {
        calls.push('list');
        return Promise.resolve([]);
      },
      cancel: () => {
        calls.push('cancel');
        return Promise.resolve();
      },
    };
    return out as unknown as BatchAdapter & { calls: string[] };
  }

  /** Waits until the window holds `n` events (the note is fire and forget), then a beat more, so a
   * second event that should not exist has the chance to show. */
  async function settled(key: string, n: number): Promise<void> {
    const until = Date.now() + 5_000;
    while (Date.now() < until && (await base.zcard(key)) < n) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  it('adds one event for each of status, results, list and cancel, and never counts the create twice (Each Anthropic seam call after the create is counted once)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service();
    const key = keysOf(owner, provider).requests;
    const job = jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE);
    admittedHold(await svc.admit(job));
    expect(await base.zcard(key)).toBe(1); // the create's event, added by the reserve

    const counted = svc.countCalls(seam(ANTHROPIC_ADMISSION_PROFILE), {
      ownerUserId: owner,
      providerId: provider,
    });
    await counted.submit({} as never);
    await settled(key, 1);
    expect(await base.zcard(key)).toBe(1);

    await counted.status('up-1');
    await settled(key, 2);
    expect(await base.zcard(key)).toBe(2);
    counted.results('up-1');
    await settled(key, 3);
    expect(await base.zcard(key)).toBe(3);
    await counted.list();
    await settled(key, 4);
    expect(await base.zcard(key)).toBe(4);
    await counted.cancel('up-1');
    await settled(key, 5);
    expect(await base.zcard(key)).toBe(5);

    // The create's member is its job id; the four notes are nonces, each its own, none a job.
    const members = await base.zrange(key, 0, -1, 'WITHSCORES');
    const ids = members.filter((_, i) => i % 2 === 0);
    expect(new Set(ids).size).toBe(5);
    expect(ids).toContain(job.jobId);
    // Scored by the server's clock and kept as long as a window key is.
    for (const score of members.filter((_, i) => i % 2 === 1)) {
      expect(Math.abs(Number(score) - (await serverNowMs()))).toBeLessThan(10_000);
    }
    expect(await base.pttl(key)).toBeGreaterThan(0);
    expect(await base.pttl(key)).toBeLessThanOrEqual(120_000);
  });

  it('issues a poll at once when the window is full, records it, and holds nothing back (A full window never delays a poll)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const svc = await service({ BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '2' });
    const key = keysOf(owner, provider).requests;
    admittedHold(await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE)));
    admittedHold(await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE)));
    expect(await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE))).toMatchObject({
      kind: 'refused',
      dimension: 'requests',
    });

    const inner = seam(ANTHROPIC_ADMISSION_PROFILE);
    const counted = svc.countCalls(inner, { ownerUserId: owner, providerId: provider });
    // Polls and a cancel on a full window are all issued and none is refused.
    await expect(counted.status('up-1')).resolves.toEqual({ status: 'in_progress' });
    await expect(counted.list()).resolves.toEqual([]);
    await expect(counted.cancel('up-1')).resolves.toBeUndefined();
    expect(inner.calls).toEqual(['status', 'list', 'cancel']);
    await settled(key, 5);
    // The window records them, over its cap: the next create sees the provider's real use.
    expect(await base.zcard(key)).toBe(5);
    expect(await svc.admit(jobFor(owner, provider, ANTHROPIC_ADMISSION_PROFILE))).toMatchObject({
      kind: 'refused',
      dimension: 'requests',
    });
  });

  it('leaves a call at its usual speed when Redis is silent or down, the failure swallowed and nothing awaited (Counting is off the poll path)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const owner = newOwner();
    const provider = newProvider();
    const ref = { ownerUserId: owner, providerId: provider };

    // Silent: the note is sent and never answered.
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('data', () => undefined);
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    extras.push({
      close: () => {
        for (const socket of sockets) socket.destroy();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      },
    });
    const silent = new Redis({
      host: '127.0.0.1',
      port: (server.address() as AddressInfo).port,
      lazyConnect: true,
      enableReadyCheck: false,
      retryStrategy: () => null,
      maxRetriesPerRequest: 1,
    });
    extras.push({ close: () => silent.disconnect() });
    // The connection becomes ready only after its own handshake commands have gone unanswered for
    // one command timeout, so the bound is kept short here and the wait for readiness long.
    const slow = serviceOver(silent, { BATCH_ADMISSION_REDIS_TIMEOUT_MS: '1500' });
    expect(await slow.waitReady(10_000)).toBe(true);
    const t0 = Date.now();
    await slow.countCalls(seam(ANTHROPIC_ADMISSION_PROFILE), ref).status('up-1');
    // The note waits up to 1.5 s for an answer that never comes; the poll did not.
    expect(Date.now() - t0).toBeLessThan(700);

    // Down: the note fails and is swallowed.
    const down = serviceOver(closedPort(), { BATCH_ADMISSION_REDIS_TIMEOUT_MS: '200' });
    const counted = down.countCalls(seam(ANTHROPIC_ADMISSION_PROFILE), ref);
    for (let i = 0; i < 20; i++) await counted.status('up-1');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(gateLines(warn).length).toBeLessThanOrEqual(1);
    for (const line of gateLines(warn)) {
      for (const leak of leaksOf(owner, provider)) expect(line).not.toContain(leak);
    }
  });

  it('wraps nothing and writes nothing for a seam that does not ask to be counted (Only families that ask for it are counted)', async () => {
    const owner = newOwner();
    const provider = newProvider();
    const ref = { ownerUserId: owner, providerId: provider };
    const on = await service({ BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: '60' });
    const capless = await service({ BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '0' });
    const off = new BatchAdmission(base, runtimeOf({ BATCH_ADMISSION_ENABLED: 'false' }));
    services.push(off);

    const cases: [BatchAdmission, BatchAdmissionProfile][] = [
      [on, OPENAI_ADMISSION_PROFILE],
      [capless, ANTHROPIC_ADMISSION_PROFILE],
      [off, ANTHROPIC_ADMISSION_PROFILE],
    ];
    for (const [svc, profile] of cases) {
      const inner = seam(profile);
      const out = svc.countCalls(inner, ref);
      expect(out).toBe(inner);
      await out.status('up-1');
      await out.list();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await scan(ownerPattern(owner))).toEqual([]);
  });
});

// -- The instance-level read the heal needs (task 9.4, design D5) -----------------------------------
//
// The only DATABASE case of this file: the heal reads other owners' non-terminal rows through a
// maintenance accessor, and what it may read of them is the whole point of the accessor, so it is
// proved against the real table. Every case seeds its own owners and the afterAll deletes them (the
// owner FK cascades), so nothing outside this describe's own rows is read or written.
describe('admissionHolds: the heal reads other owners rows only as ids and integers (task 9.4)', () => {
  let harness: TenancyHarness;
  let alice: TestPrincipal;
  let bob: TestPrincipal;
  /** Every job id this describe inserted: a read of the whole live set is filtered to these, so a
   * concurrent suite's rows never change what a case asserts. */
  const mine = new Set<string>();

  /** What the accessor is allowed to return, and nothing else. */
  const HOLD_KEYS = [
    'estimatedInputTokens',
    'id',
    'itemCount',
    'modelId',
    'ownerUserId',
    'providerId',
  ];

  const insertJob = async (
    owner: TestPrincipal,
    over: Partial<BatchJobInsertInput> = {},
  ): Promise<BatchJobInsertInput> => {
    const job: BatchJobInsertInput = {
      id: randomUUID(),
      agentId: `agent-${randomUUID().slice(0, 8)}`,
      providerId: `prov-${randomUUID().slice(0, 8)}`,
      modelId: `model-${randomUUID().slice(0, 8)}`,
      tierAssigned: null,
      endpoint: '/v1/messages',
      protocol: 'anthropic_compatible',
      providerKind: 'api_key',
      itemCount: 3,
      estimatedInputTokens: 1_200,
      priceMode: 'batch',
      inputPriceSnapshot: 1.5,
      outputPriceSnapshot: 7.5,
      cacheReadPriceSnapshot: 0.15,
      cacheWritePriceSnapshot: 1.875,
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
      ...over,
    };
    await harness.port.batchJobs.insert(owner.principal, job);
    mine.add(job.id);
    return job;
  };

  const makeTerminal = (id: string, status = 'completed'): Promise<unknown> =>
    harness.pool.query(
      `UPDATE batch_job SET status = $2, terminal_at = now(), settled_cost_micros = 0 WHERE id = $1`,
      [id, status],
    );

  /** The accessor's answer, narrowed to this describe's own rows. */
  const holds = async (limit = 100_000) =>
    (await harness.maintenance.batchJobs.admissionHolds(limit)).filter((r) => mine.has(r.id));

  beforeAll(async () => {
    harness = await TenancyHarness.create();
    alice = await harness.createTestPrincipal('adm-holds-a');
    bob = await harness.createTestPrincipal('adm-holds-b');
  }, 60_000);

  afterAll(async () => {
    await harness.cleanup();
  });

  it('returns the six fields for the rows of two owners and nothing else', async () => {
    const a = await insertJob(alice, { itemCount: 4, estimatedInputTokens: 900 });
    const b = await insertJob(bob, { itemCount: 1, estimatedInputTokens: 0 });

    const rows = await holds();
    expect(rows.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    // The exact key set: a column added to `batch_job` later cannot ride along, and no upstream
    // id, digest, price, tier key or status is part of what the heal reads of another tenant.
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(HOLD_KEYS);
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(a.id)).toEqual({
      ownerUserId: alice.userId,
      providerId: a.providerId,
      modelId: a.modelId,
      id: a.id,
      itemCount: 4,
      estimatedInputTokens: 900,
    });
    expect(byId.get(b.id)).toEqual({
      ownerUserId: bob.userId,
      providerId: b.providerId,
      modelId: b.modelId,
      id: b.id,
      itemCount: 1,
      estimatedInputTokens: 0,
    });
    // Plain objects of ids and integers, never a row-shaped value.
    for (const row of rows) {
      for (const field of ['ownerUserId', 'providerId', 'modelId', 'id'] as const) {
        expect(typeof row[field]).toBe('string');
      }
      for (const field of ['itemCount', 'estimatedInputTokens'] as const) {
        expect(Number.isInteger(row[field])).toBe(true);
      }
    }
  });

  it('leaves out every terminal row, whatever its terminal status', async () => {
    const live = await insertJob(alice);
    const ended = [];
    for (const status of ['completed', 'failed', 'expired', 'cancelled']) {
      const job = await insertJob(bob);
      await makeTerminal(job.id, status);
      ended.push(job.id);
    }
    const ids = (await holds()).map((r) => r.id);
    expect(ids).toContain(live.id);
    for (const id of ended) expect(ids).not.toContain(id);
  });

  it('is bounded by its limit, oldest-updated first, and a limit of 0 reads nothing', async () => {
    const first = await insertJob(alice);
    const second = await insertJob(alice);
    const third = await insertJob(bob);
    for (const [job, ago] of [
      [first, 3],
      [second, 2],
      [third, 1],
    ] as const) {
      await harness.pool.query(
        `UPDATE batch_job SET updated_at = now() - ($2::int * interval '1 hour') WHERE id = $1`,
        [job.id, ago],
      );
    }
    // The three, in the order of the sweep's own index: oldest-updated first.
    const all = await harness.maintenance.batchJobs.admissionHolds(100_000);
    const ours = all.filter((r) => [first.id, second.id, third.id].includes(r.id));
    expect(ours.map((r) => r.id)).toEqual([first.id, second.id, third.id]);

    // Bounded: at most `limit` rows come back, and a limit of 0 reads nothing at all.
    expect((await harness.maintenance.batchJobs.admissionHolds(1)).length).toBe(1);
    expect((await harness.maintenance.batchJobs.admissionHolds(2)).length).toBe(2);
    expect(await harness.maintenance.batchJobs.admissionHolds(0)).toEqual([]);
    expect(await harness.maintenance.batchJobs.admissionHolds(-5)).toEqual([]);
  });

  it('is served by the sweep index: the query shape uses batch_job_active_idx', async () => {
    const client = await harness.pool.connect();
    try {
      await client.query('SET enable_seqscan = off');
      const plan = await client.query<Record<string, string>>(
        `EXPLAIN SELECT owner_user_id, provider_id, model_id, id, item_count, estimated_input_tokens
           FROM batch_job
          WHERE status NOT IN ('completed', 'failed', 'expired', 'cancelled')
          ORDER BY updated_at ASC, id ASC LIMIT 5`,
      );
      expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('batch_job_active_idx');
    } finally {
      await client.query('RESET enable_seqscan').catch(() => undefined);
      client.release();
    }
  });
});
