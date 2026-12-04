// add-batch-admission-limits tasks 8.2 to 8.6, the unit half (design D4 to D6, D10): what `admit`
// hands the reserve script, what each release mode hands the release script, that the input
// carries ids and integers only, that a failed release is logged by job id and error class and
// never thrown, that every fault of the counter admits (fail open) and is logged once by class, what
// the heal asks of a gauge and publishes, and that counting a call changes nothing about the call.
// The scripts themselves (atomicity, the sliding window, idempotence, tenancy, the merge) run
// against a real Redis in `test/admission/admission-counters.e2e-spec.ts`; a fake connection cannot
// prove them.
import { Logger } from '@nestjs/common';
import {
  ANTHROPIC_ADMISSION_PROFILE,
  BatchCancelRefusedError,
  OPENAI_ADMISSION_PROFILE,
  OPENROUTER_ADMISSION_PROFILE,
  type BatchAdapter,
  type BatchAdmissionProfile,
} from '@polyrouter/data-plane';
import type { Redis } from 'ioredis';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { batchAdmissionConfigSchema, resolveAdmissionRuntime } from './admission.config';
import type { AdmissionFamilyOf } from './admission.family';
import { GAUGE_KEY_TTL_MS, HEAL_GRACE_MS, keyOf, keysOf } from './admission.rules';
import { HEAL_LUA, NOTE_LUA, RELEASE_LUA, RESERVE_LUA } from './admission.scripts';
import {
  BatchAdmission,
  UNNAMED_PROVIDER,
  type AdmissionHoldRow,
  type AdmitInput,
} from './batch-admission.service';

const runtimeOf = (env: Record<string, string> = {}) =>
  resolveAdmissionRuntime(batchAdmissionConfigSchema.parse(env));

interface Call {
  script: string;
  numKeys: number;
  args: string[];
}

/** A stand-in for the dedicated connection: it records every `eval` and answers a fixed reply (or
 * what `onEval` computes), or rejects. It has just the surface the service uses. */
class FakeConn {
  status = 'ready';
  calls: Call[] = [];
  reply: unknown = [1];
  fail: Error | null = null;
  /** Computes a reply for one `eval`; `undefined` falls back to `reply`. */
  onEval: ((call: Call) => unknown) | null = null;
  /** The keys each `SCAN` page returns, in order; the cursor is the page's index. */
  scanPages: string[][] = [];
  scanArgs: unknown[][] = [];
  on(): this {
    return this;
  }
  once(): this {
    return this;
  }
  removeListener(): this {
    return this;
  }
  connect(): Promise<void> {
    return Promise.resolve();
  }
  disconnect(): void {}
  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown> {
    const call = { script, numKeys, args };
    this.calls.push(call);
    if (this.fail !== null) return Promise.reject(this.fail);
    const computed = this.onEval?.(call);
    return Promise.resolve(computed === undefined ? this.reply : computed);
  }
  scan(cursor: string, ...rest: unknown[]): Promise<[string, string[]]> {
    this.scanArgs.push([cursor, ...rest]);
    if (this.fail !== null) return Promise.reject(this.fail);
    const at = Number(cursor);
    const next = at + 1 < this.scanPages.length ? String(at + 1) : '0';
    return Promise.resolve([next, this.scanPages[at] ?? []]);
  }
}

/** The three series the service publishes, recorded. */
function fakeMetrics() {
  const admission: [string, string][] = [];
  const refusals: [string, string][] = [];
  const used: [string, string, number][] = [];
  const metrics = {
    recordBatchAdmission: (provider: string, outcome: string) => {
      admission.push([provider, outcome]);
    },
    recordBatchAdmissionRefusal: (provider: string, dimension: string) => {
      refusals.push([provider, dimension]);
    },
    setBatchAdmissionUsed: (provider: string, dimension: string, amount: number) => {
      used.push([provider, dimension, amount]);
    },
  } as unknown as ProxyMetrics;
  return { metrics, admission, refusals, used };
}

function make(
  env: Record<string, string> = {},
  extra: { metrics?: ProxyMetrics; familyOf?: AdmissionFamilyOf } = {},
): {
  svc: BatchAdmission;
  conn: FakeConn;
  duplicate: jest.Mock;
} {
  const conn = new FakeConn();
  const duplicate = jest.fn(() => conn);
  const svc = new BatchAdmission(
    { duplicate } as unknown as Redis,
    runtimeOf(env),
    extra.familyOf,
    extra.metrics,
  );
  return { svc, conn, duplicate };
}

const OWNER = '0b6a3b9e-0000-4000-8000-00000000000a';
const PROVIDER = '5e1f2c3d-0000-4000-8000-0000000000b1';
const JOB = '7a7a7a7a-0000-4000-8000-000000000001';
const MODEL = 'claude-sonnet-4-5';

const input = (over: Partial<AdmitInput> = {}): AdmitInput => ({
  ownerUserId: OWNER,
  providerId: PROVIDER,
  modelId: MODEL,
  jobId: JOB,
  itemCount: 37,
  estimatedInputTokens: 4_200,
  profile: ANTHROPIC_ADMISSION_PROFILE,
  ...over,
});

const REF = { ownerUserId: OWNER, providerId: PROVIDER, modelId: MODEL, jobId: JOB };

describe('BatchAdmission.admit: what it hands the reserve script', () => {
  it('passes every capped dimension, in profile order, with its cap, amount and shape', async () => {
    const { svc, conn } = make();
    const res = await svc.admit(input());
    expect(res.kind).toBe('admitted');
    expect(conn.calls).toHaveLength(1);
    const call = conn.calls[0] as Call;
    expect(call.script).toBe(RESERVE_LUA);
    const keys = keysOf(OWNER, PROVIDER, MODEL);
    // Two dimensions: the keys, then ARGV (the job id, and six fields per key).
    expect(call.numKeys).toBe(2);
    expect(call.args.slice(0, 2)).toEqual([keys.requests, keys.queued_requests]);
    expect(call.args.slice(2)).toEqual([
      JOB,
      // requests: a window, cap 900, one event, 60 s, lives 120 s, never oversize
      'w',
      '900',
      '1',
      '60000',
      '120000',
      '0',
      // queued_requests: a gauge, cap 180 000, the item count, lives 72 h
      'g',
      '180000',
      '37',
      '0',
      String(GAUGE_KEY_TTL_MS),
      '0',
    ]);
  });

  it('passes the per-model key and the token estimate for OpenAI, and flags an amount that could never fit', async () => {
    const { svc, conn } = make({ BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '3000' });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await svc.admit(input({ profile: OPENAI_ADMISSION_PROFILE, modelId: 'gpt-4o' }));
    warn.mockRestore();
    const call = conn.calls[0] as Call;
    const keys = keysOf(OWNER, PROVIDER, 'gpt-4o');
    expect(call.args.slice(0, 2)).toEqual([keys.creates, keys.queued_tokens]);
    expect(call.args.slice(2)).toEqual([
      JOB,
      'w',
      '1800',
      '1',
      '3600000',
      '3660000',
      '0',
      // 4 200 estimated tokens against a whole cap of 3 000: oversize, so it is admitted.
      'g',
      '3000',
      '4200',
      '0',
      String(GAUGE_KEY_TTL_MS),
      '1',
    ]);
  });

  it('leaves a zero-cap dimension out of the keys and the arguments', async () => {
    const { svc, conn } = make({ BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '0' });
    await svc.admit(input());
    const call = conn.calls[0] as Call;
    const keys = keysOf(OWNER, PROVIDER, MODEL);
    expect(call.numKeys).toBe(1);
    expect(call.args.slice(0, 1)).toEqual([keys.queued_requests]);
    expect(call.args).not.toContain(keys.requests);
    expect(call.args.slice(1)).toEqual([
      JOB,
      'g',
      '180000',
      '37',
      '0',
      String(GAUGE_KEY_TTL_MS),
      '0',
    ]);
  });

  it('makes no Redis call and returns an inert hold when no dimension has a cap', async () => {
    const { svc, conn } = make();
    // OpenRouter's caps are all off by default.
    const res = await svc.admit(input({ profile: OPENROUTER_ADMISSION_PROFILE }));
    expect(conn.calls).toHaveLength(0);
    expect(res.kind === 'admitted' && res.hold.inert).toBe(true);
    // A hold that reserved nothing releases nothing.
    if (res.kind === 'admitted') {
      await res.hold.release('unused');
      await res.hold.release('terminal');
    }
    expect(conn.calls).toHaveLength(0);
  });

  it('makes no Redis call and returns an inert hold when the family has no profile', async () => {
    const { svc, conn } = make();
    const res = await svc.admit(input({ profile: null }));
    expect(conn.calls).toHaveLength(0);
    expect(res.kind === 'admitted' && res.hold.inert).toBe(true);
  });

  it('builds no connection at all, and calls nothing, when admission is off', async () => {
    const { svc, conn, duplicate } = make({ BATCH_ADMISSION_ENABLED: 'false' });
    expect(duplicate).not.toHaveBeenCalled();
    const res = await svc.admit(input());
    await svc.releaseTerminal(REF);
    expect(conn.calls).toHaveLength(0);
    expect(res.kind === 'admitted' && res.hold.inert).toBe(true);
    expect(await svc.waitReady(10)).toBe(false);
  });

  it('builds its connection fail-fast: no offline queue, a bounded command, one retry', () => {
    const { duplicate } = make({ BATCH_ADMISSION_REDIS_TIMEOUT_MS: '250' });
    expect(duplicate).toHaveBeenCalledWith({
      enableOfflineQueue: false,
      commandTimeout: 250,
      maxRetriesPerRequest: 1,
    });
  });
});

describe('BatchAdmission.admit: what it answers', () => {
  it('admits with a hold that names the job and is not inert', async () => {
    const { svc, conn } = make();
    conn.reply = [1];
    const res = await svc.admit(input());
    expect(res.kind).toBe('admitted');
    if (res.kind !== 'admitted') throw new Error('unreachable');
    expect(res.hold.jobId).toBe(JOB);
    expect(res.hold.inert).toBe(false);
  });

  it('refuses on a window with the delay rounded up and clamped, naming the dimension', async () => {
    const { svc, conn } = make();
    conn.reply = [0, 0, 37_200];
    expect(await svc.admit(input())).toEqual({
      kind: 'refused',
      dimension: 'requests',
      retryAfterS: 38,
    });
    conn.reply = [0, 0, 340_000];
    expect(await svc.admit(input())).toEqual({
      kind: 'refused',
      dimension: 'requests',
      retryAfterS: 60,
    });
  });

  it('refuses on a gauge with the configured delay', async () => {
    const { svc, conn } = make({ BATCH_ADMISSION_RETRY_AFTER_S: '7' });
    conn.reply = [0, 1, 0];
    expect(await svc.admit(input())).toEqual({
      kind: 'refused',
      dimension: 'queued_requests',
      retryAfterS: 7,
    });
  });

  it('reports the index against the CAPPED dimensions, not the whole profile', async () => {
    // With the window off, index 0 is the gauge.
    const { svc, conn } = make({ BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '0' });
    conn.reply = [0, 0, 0];
    expect(await svc.admit(input())).toMatchObject({ dimension: 'queued_requests' });
  });

  it('refuses nothing it does not understand: a bad reply or index admits, it never refuses', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { svc, conn } = make();
      conn.reply = 'OK';
      expect(await svc.admit(input())).toMatchObject({ kind: 'admitted', hold: { inert: true } });
      conn.reply = [0, 5, 0];
      expect(await svc.admit(input())).toMatchObject({ kind: 'admitted', hold: { inert: true } });
    } finally {
      warn.mockRestore();
    }
  });
});

// add-batch-admission-limits task 9.3 (design D15): each decision the counter makes is counted once,
// under the provider's display name and a closed outcome, and a refusal also under the dimension
// that could not admit.
describe('BatchAdmission.admit: what it counts (Each admission outcome is counted once)', () => {
  it('counts `admitted` once for an admission, and no refusal', async () => {
    const m = fakeMetrics();
    const { svc, conn } = make({}, { metrics: m.metrics });
    conn.reply = [1];
    expect(await svc.admit(input({ providerName: 'Anthropic work' }))).toMatchObject({
      kind: 'admitted',
      hold: { inert: false },
    });
    expect(m.admission).toEqual([['Anthropic work', 'admitted']]);
    expect(m.refusals).toEqual([]);
  });

  it('counts `refused` once and the refusing dimension once, for a window and for a gauge', async () => {
    const m = fakeMetrics();
    const { svc, conn } = make({}, { metrics: m.metrics });
    conn.reply = [0, 0, 37_200];
    await svc.admit(input({ providerName: 'Anthropic work' }));
    conn.reply = [0, 1, 0];
    await svc.admit(input({ providerName: 'Anthropic work' }));
    expect(m.admission).toEqual([
      ['Anthropic work', 'refused'],
      ['Anthropic work', 'refused'],
    ]);
    expect(m.refusals).toEqual([
      ['Anthropic work', 'requests'],
      ['Anthropic work', 'queued_requests'],
    ]);
  });

  it('counts the OpenAI creates window as `creates`, the dimension the spec names', async () => {
    const m = fakeMetrics();
    const { svc, conn } = make({}, { metrics: m.metrics });
    conn.reply = [0, 0, 1_000];
    await svc.admit(input({ profile: OPENAI_ADMISSION_PROFILE, providerName: 'OpenAI work' }));
    expect(m.admission).toEqual([['OpenAI work', 'refused']]);
    expect(m.refusals).toEqual([['OpenAI work', 'creates']]);
  });

  it('counts one admitted, one refused on creates and one made while Redis is down, once each', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const m = fakeMetrics();
      const { svc, conn } = make({}, { metrics: m.metrics });
      const openai = (): AdmitInput =>
        input({ profile: OPENAI_ADMISSION_PROFILE, providerName: 'OpenAI work' });
      conn.reply = [1];
      await svc.admit(openai());
      conn.reply = [0, 0, 5_000];
      await svc.admit(openai());
      conn.fail = new Error('down');
      await svc.admit(openai());
      const count = (outcome: string): number =>
        m.admission.filter(([, o]) => o === outcome).length;
      expect([count('admitted'), count('refused'), count('unavailable')]).toEqual([1, 1, 1]);
      expect(m.admission).toHaveLength(3);
      expect(m.refusals).toEqual([['OpenAI work', 'creates']]);
    } finally {
      warn.mockRestore();
    }
  });

  it('labels a caller that names no provider with the placeholder, never an id', async () => {
    const m = fakeMetrics();
    const { svc, conn } = make({}, { metrics: m.metrics });
    conn.reply = [0, 1, 0];
    await svc.admit(input());
    expect(m.admission).toEqual([[UNNAMED_PROVIDER, 'refused']]);
    expect(m.refusals).toEqual([[UNNAMED_PROVIDER, 'queued_requests']]);
    expect(JSON.stringify([m.admission, m.refusals])).not.toMatch(
      new RegExp(`${OWNER}|${PROVIDER}|${JOB}|${MODEL}`),
    );
  });

  it('after two owners’ traffic on a real registry, no series carries an owner, provider, job or model id', async () => {
    const OTHER_OWNER = '9d9d9d9d-0000-4000-8000-0000000000c2';
    const OTHER_JOB = '4c4c4c4c-0000-4000-8000-000000000002';
    const registry = new ProxyMetrics();
    const { svc, conn } = make({}, { metrics: registry });
    const named = (over: Partial<AdmitInput>): AdmitInput =>
      input({ providerName: 'Anthropic work', ...over });
    conn.reply = [1];
    await svc.admit(named({}));
    await svc.admit(named({ ownerUserId: OTHER_OWNER, jobId: OTHER_JOB }));
    conn.reply = [0, 0, 37_200];
    await svc.admit(
      named({ ownerUserId: OTHER_OWNER, jobId: '5d5d5d5d-0000-4000-8000-000000000003' }),
    );
    const lines = (await registry.metricsText())
      .split('\n')
      .filter((l) => l.startsWith('polyrouter_batch_admission'));
    // The two owners' decisions are one series under the display name, not one each.
    expect(lines).toEqual(
      expect.arrayContaining([
        'polyrouter_batch_admission_total{provider="Anthropic work",outcome="admitted"} 2',
        'polyrouter_batch_admission_total{provider="Anthropic work",outcome="refused"} 1',
        'polyrouter_batch_admission_refusals_total{provider="Anthropic work",dimension="requests"} 1',
      ]),
    );
    expect(lines.filter((l) => !l.startsWith('#'))).toHaveLength(3);
    for (const id of [OWNER, OTHER_OWNER, PROVIDER, JOB, OTHER_JOB, MODEL]) {
      expect(lines.join('\n')).not.toContain(id);
    }
  });

  it('counts nothing for a decision it never made: off, no profile, or no cap set', async () => {
    const m = fakeMetrics();
    const off = make({ BATCH_ADMISSION_ENABLED: 'false' }, { metrics: m.metrics });
    await off.svc.admit(input());
    const bare = make({}, { metrics: m.metrics });
    await bare.svc.admit(input({ profile: null }));
    await bare.svc.admit(input({ profile: OPENROUTER_ADMISSION_PROFILE }));
    expect(m.admission).toEqual([]);
    expect(m.refusals).toEqual([]);
  });

  it('never lets a registry change the decision: a throwing one still admits and still refuses', async () => {
    const boom = {
      recordBatchAdmission: () => {
        throw new Error('exploded');
      },
      recordBatchAdmissionRefusal: () => {
        throw new Error('exploded');
      },
    } as unknown as ProxyMetrics;
    const { svc, conn } = make({}, { metrics: boom });
    conn.reply = [1];
    expect(await svc.admit(input())).toMatchObject({ kind: 'admitted', hold: { inert: false } });
    conn.reply = [0, 0, 37_200];
    expect(await svc.admit(input())).toEqual({
      kind: 'refused',
      dimension: 'requests',
      retryAfterS: 38,
    });
    // And an admission counted `admitted` is never also counted `unavailable` by the catch.
    const m = fakeMetrics();
    const counted = make({}, { metrics: m.metrics });
    counted.conn.reply = [1];
    await counted.svc.admit(input());
    expect(m.admission).toEqual([[UNNAMED_PROVIDER, 'admitted']]);
  });
});

describe('BatchAdmission.admit: what it is given and what it keeps', () => {
  /** Every field of the input, so a new one cannot be added without this test and the reviewer
   * seeing it (the compile-time half of "ids and integers only"). */
  const FIELDS: Record<keyof AdmitInput, true> = {
    ownerUserId: true,
    providerId: true,
    modelId: true,
    jobId: true,
    itemCount: true,
    estimatedInputTokens: true,
    profile: true,
    providerName: true,
  };

  it('takes ids, two integers, the profile and the provider label, and nothing else', () => {
    expect(Object.keys(FIELDS).sort()).toEqual([
      'estimatedInputTokens',
      'itemCount',
      'jobId',
      'modelId',
      'ownerUserId',
      'profile',
      'providerId',
      'providerName',
    ]);
  });

  it('never writes the provider label to a key or a value', async () => {
    const { svc, conn } = make();
    const NAME = 'OpenAI work SENTINEL-name-5b1d';
    const res = await svc.admit(input({ providerName: NAME }));
    if (res.kind === 'admitted') await res.hold.release('unused');
    expect(conn.calls.length).toBe(2);
    for (const c of conn.calls) {
      expect(JSON.stringify([c.script, c.numKeys, c.args])).not.toContain('SENTINEL-name-5b1d');
    }
  });

  it('hands the scripts no field of the input beyond those, even if a caller passes one', async () => {
    const { svc, conn } = make();
    const SENTINEL = 'SENTINEL-prompt-text-9f31';
    const dirty = {
      ...input(),
      digest: SENTINEL,
      fingerprint: SENTINEL,
      tierKey: SENTINEL,
      body: SENTINEL,
      credential: SENTINEL,
      custom_id: SENTINEL,
    } as AdmitInput;
    const res = await svc.admit(dirty);
    if (res.kind === 'admitted') await res.hold.release('unused');
    expect(conn.calls.length).toBe(2);
    for (const c of conn.calls) {
      expect(JSON.stringify([c.script, c.numKeys, c.args])).not.toContain(SENTINEL);
    }
  });
});

describe('BatchAdmission.admit: an amount that could never fit', () => {
  let warn: jest.SpyInstance;
  let now: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  });
  afterEach(() => {
    warn.mockRestore();
    now.mockRestore();
  });

  it('is admitted with one warning that names the knob and nothing about the request', async () => {
    const { svc } = make({ BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '50000' });
    const res = await svc.admit(input({ itemCount: 60_000 }));
    expect(res.kind).toBe('admitted');
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS');
    for (const secret of [JOB, OWNER, PROVIDER, MODEL, '60000']) expect(line).not.toContain(secret);
  });

  it('warns once per knob in 30 seconds, then again after', async () => {
    const { svc } = make({ BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '50000' });
    for (let i = 0; i < 5; i++) await svc.admit(input({ itemCount: 60_000 }));
    expect(warn).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + 29_999);
    await svc.admit(input({ itemCount: 60_000 }));
    expect(warn).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + 30_000);
    await svc.admit(input({ itemCount: 60_000 }));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('does not warn for a request that fits, or one that is refused', async () => {
    const { svc, conn } = make({ BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '50000' });
    await svc.admit(input({ itemCount: 50_000 }));
    conn.reply = [0, 1, 0];
    await svc.admit(input({ itemCount: 60_000 }));
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('release modes: what each hands the release script', () => {
  const GAUGES = (): string[] => {
    const k = keysOf(OWNER, PROVIDER, MODEL);
    return [k.concurrent_jobs, k.queued_requests, k.queued_tokens as string];
  };
  const WINDOWS = (): string[] => {
    const k = keysOf(OWNER, PROVIDER, MODEL);
    return [k.creates, k.requests];
  };

  async function holdOf(svc: BatchAdmission, conn: FakeConn) {
    const res = await svc.admit(input());
    if (res.kind !== 'admitted') throw new Error('unreachable');
    conn.calls.length = 0;
    return res.hold;
  }

  it('unused removes the job from every gauge AND refunds its window events', async () => {
    const { svc, conn } = make();
    const hold = await holdOf(svc, conn);
    await hold.release('unused');
    expect(conn.calls).toHaveLength(1);
    const call = conn.calls[0] as Call;
    expect(call.script).toBe(RELEASE_LUA);
    expect(call.numKeys).toBe(5);
    expect(call.args).toEqual([...GAUGES(), ...WINDOWS(), JOB, '3']);
  });

  it.each(['rejected', 'terminal'] as const)(
    '%s removes the gauge holds only, so the window events stay',
    async (mode) => {
      const { svc, conn } = make();
      const hold = await holdOf(svc, conn);
      await hold.release(mode);
      const call = conn.calls[0] as Call;
      expect(call.script).toBe(RELEASE_LUA);
      expect(call.numKeys).toBe(3);
      expect(call.args).toEqual([...GAUGES(), JOB, '3']);
      for (const w of WINDOWS()) expect(call.args).not.toContain(w);
    },
  );

  it('releaseTerminal needs only the job ids: no profile, no provider row, no family', async () => {
    const { svc, conn } = make();
    await svc.releaseTerminal(REF);
    const call = conn.calls[0] as Call;
    expect(call.script).toBe(RELEASE_LUA);
    expect(call.args).toEqual([...GAUGES(), JOB, '3']);
  });

  it('releaseTerminal makes no Redis call when admission is off or no cap is set at all', async () => {
    const off = make({ BATCH_ADMISSION_ENABLED: 'false' });
    await off.svc.releaseTerminal(REF);
    expect(off.conn.calls).toHaveLength(0);
    const nothing = make({
      BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '0',
      BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '0',
      BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '0',
    });
    await nothing.svc.releaseTerminal(REF);
    expect(nothing.conn.calls).toHaveLength(0);
  });

  it('does not depend on the profile: a release uses the same keys whatever family held it', async () => {
    const a = make();
    const b = make();
    const ha = await holdOf(a.svc, a.conn);
    const resB = await b.svc.admit(input({ profile: OPENAI_ADMISSION_PROFILE }));
    if (resB.kind !== 'admitted') throw new Error('unreachable');
    b.conn.calls.length = 0;
    await ha.release('terminal');
    await resB.hold.release('terminal');
    expect(a.conn.calls[0]).toEqual(b.conn.calls[0]);
  });
});

describe('a failed release is never thrown', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  class ReplyError extends Error {}
  const SECRET = 'connect ECONNREFUSED 10.1.2.3:6379 password=hunter2';

  it('resolves, and logs the job id and the error class only', async () => {
    const { svc, conn } = make();
    const res = await svc.admit(input());
    if (res.kind !== 'admitted') throw new Error('unreachable');
    conn.fail = new ReplyError(SECRET);
    for (const mode of ['unused', 'rejected', 'terminal'] as const) {
      await expect(res.hold.release(mode)).resolves.toBeUndefined();
    }
    await expect(svc.releaseTerminal(REF)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(4);
    for (const call of warn.mock.calls) {
      const line = String(call[0]);
      expect(line).toContain(JOB);
      expect(line).toContain('ReplyError');
      for (const leak of [
        SECRET,
        'ECONNREFUSED',
        '10.1.2.3',
        'hunter2',
        'batch:adm',
        OWNER,
        PROVIDER,
      ]) {
        expect(line).not.toContain(leak);
      }
    }
  });

  it('resolves for a rejection that is not an Error', async () => {
    const { svc, conn } = make();
    conn.eval = () => Promise.reject('plain string'); // eslint-disable-line @typescript-eslint/prefer-promise-reject-errors
    await expect(svc.releaseTerminal(REF)).resolves.toBeUndefined();
    expect(String(warn.mock.calls[0]?.[0])).toContain('unknown');
  });
});

describe('shutdown', () => {
  it('quits the dedicated connection, and drops it when it cannot quit', async () => {
    const { svc, conn } = make();
    const quit = jest.spyOn(conn, 'quit');
    const disconnect = jest.spyOn(conn, 'disconnect');
    await svc.onApplicationShutdown();
    expect(quit).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();

    const down = make();
    const downDisconnect = jest.spyOn(down.conn, 'disconnect');
    jest.spyOn(down.conn, 'quit').mockRejectedValue(new Error('Connection is closed.'));
    await expect(down.svc.onApplicationShutdown()).resolves.toBeUndefined();
    expect(downDisconnect).toHaveBeenCalledTimes(1);
  });

  it('does nothing when admission is off or the connection has ended', async () => {
    const off = make({ BATCH_ADMISSION_ENABLED: 'false' });
    await expect(off.svc.onApplicationShutdown()).resolves.toBeUndefined();
    const ended = make();
    ended.conn.status = 'end';
    const quit = jest.spyOn(ended.conn, 'quit');
    await ended.svc.onApplicationShutdown();
    expect(quit).not.toHaveBeenCalled();
  });
});

// -- Task 8.4: fail open (design D6) ---------------------------------------------------------------

describe('BatchAdmission.admit: fail open when the counter cannot answer', () => {
  let warn: jest.SpyInstance;
  let now: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    now = jest.spyOn(Date, 'now').mockReturnValue(5_000_000);
  });
  afterEach(() => {
    warn.mockRestore();
    now.mockRestore();
  });

  class ReplyError extends Error {}
  const SECRET = 'connect ECONNREFUSED 10.1.2.3:6379 password=hunter2 key=batch:adm:{owner:prov}';

  const LEAKS = [
    SECRET,
    'ECONNREFUSED',
    '10.1.2.3',
    '6379',
    'hunter2',
    'batch:adm',
    OWNER,
    PROVIDER,
    JOB,
    MODEL,
  ];

  it('admits with an inert hold and counts `unavailable` when the connection faults (A Redis outage admits)', async () => {
    const m = fakeMetrics();
    const { svc, conn } = make({}, { metrics: m.metrics });
    conn.fail = new Error(SECRET);
    const res = await svc.admit(input({ providerName: 'Anthropic work' }));
    expect(res).toMatchObject({ kind: 'admitted', hold: { jobId: JOB, inert: true } });
    expect(m.admission).toEqual([['Anthropic work', 'unavailable']]);
    // The hold reserved nothing, so its release makes no call at all.
    if (res.kind !== 'admitted') throw new Error('unreachable');
    const before = conn.calls.length;
    await res.hold.release('unused');
    await res.hold.release('terminal');
    expect(conn.calls).toHaveLength(before);
  });

  it('admits when the script fails inside Redis (A script error admits)', async () => {
    const m = fakeMetrics();
    const { svc, conn } = make({}, { metrics: m.metrics });
    conn.fail = new ReplyError('WRONGTYPE Operation against a key holding the wrong kind of value');
    expect(await svc.admit(input())).toMatchObject({ kind: 'admitted', hold: { inert: true } });
    expect(m.admission).toEqual([[UNNAMED_PROVIDER, 'unavailable']]);
  });

  it('admits when the command outlasts its bound, which ioredis reports as a plain Error', async () => {
    const m = fakeMetrics();
    const { svc, conn } = make({}, { metrics: m.metrics });
    conn.fail = new Error('Command timed out');
    expect(await svc.admit(input())).toMatchObject({ kind: 'admitted' });
    expect(m.admission).toEqual([[UNNAMED_PROVIDER, 'unavailable']]);
  });

  it('counts a reply it does not understand as unavailable too', async () => {
    const m = fakeMetrics();
    const { svc, conn } = make({}, { metrics: m.metrics });
    conn.reply = 'OK';
    await svc.admit(input());
    conn.reply = [0, 5, 0];
    await svc.admit(input());
    expect(m.admission).toEqual([
      [UNNAMED_PROVIDER, 'unavailable'],
      [UNNAMED_PROVIDER, 'unavailable'],
    ]);
  });

  it('never refuses from an error path, whatever the error', async () => {
    const { svc, conn } = make();
    const errors: unknown[] = [
      new Error('x'),
      new TypeError('x'),
      new ReplyError('x'),
      'a string',
      undefined,
      null,
      { code: 'ECONNRESET' },
    ];
    for (const e of errors) {
      conn.eval = () => Promise.reject(e); // eslint-disable-line @typescript-eslint/prefer-promise-reject-errors
      const res = await svc.admit(input());
      expect(res.kind).toBe('admitted');
    }
  });

  it('counts nothing when the request never reaches the counter (inert, so not unavailable)', async () => {
    const m = fakeMetrics();
    const { svc, conn } = make({}, { metrics: m.metrics });
    conn.fail = new Error('down');
    await svc.admit(input({ profile: null }));
    await svc.admit(input({ profile: OPENROUTER_ADMISSION_PROFILE }));
    expect(m.admission).toEqual([]);
    expect(conn.calls).toHaveLength(0);
  });

  it('is unchanged when no metrics registry is wired, and when the registry throws', async () => {
    const bare = make();
    bare.conn.fail = new Error('down');
    expect(await bare.svc.admit(input())).toMatchObject({ kind: 'admitted' });

    const throwing = make(
      {},
      {
        metrics: {
          recordBatchAdmission: () => {
            throw new Error('exploded');
          },
        } as unknown as ProxyMetrics,
      },
    );
    throwing.conn.fail = new Error('down');
    expect(await throwing.svc.admit(input())).toMatchObject({ kind: 'admitted' });
  });

  it('logs at most one warning for 100 failing admissions, by error class alone (The warning is throttled and secret-free)', async () => {
    const { svc, conn } = make();
    conn.fail = new ReplyError(SECRET);
    for (let i = 0; i < 100; i++) await svc.admit(input({ jobId: `${JOB.slice(0, -3)}${i}` }));
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('ReplyError');
    for (const leak of LEAKS) expect(line).not.toContain(leak);
  });

  it('warns again once the window has passed', async () => {
    const { svc, conn } = make();
    conn.fail = new Error('down');
    await svc.admit(input());
    now.mockReturnValue(5_000_000 + 29_999);
    await svc.admit(input());
    expect(warn).toHaveBeenCalledTimes(1);
    now.mockReturnValue(5_000_000 + 30_000);
    await svc.admit(input());
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('speaks of an outage as one condition: an unavailable admission and a connection fault share the window', async () => {
    const handlers: Record<string, (err: unknown) => void> = {};
    const conn = new FakeConn();
    conn.on = ((event: string, fn: (err: unknown) => void) => {
      handlers[event] = fn;
      return conn;
    }) as FakeConn['on'];
    const svc = new BatchAdmission(
      { duplicate: () => conn } as unknown as Redis,
      runtimeOf(),
      undefined,
      undefined,
    );
    conn.fail = new Error('down');
    // The dedicated connection's own `error` event, then admissions that go through without it.
    handlers.error?.(new Error(SECRET));
    for (let i = 0; i < 20; i++) await svc.admit(input());
    expect(warn).toHaveBeenCalledTimes(1);
    for (const leak of LEAKS) expect(String(warn.mock.calls[0]?.[0])).not.toContain(leak);
  });

  it('keeps the oversize warning a separate cause from an outage', async () => {
    const { svc, conn } = make({ BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '50000' });
    await svc.admit(input({ itemCount: 60_000 }));
    conn.fail = new Error('down');
    await svc.admit(input());
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('has no switch that closes the gate: no setting of any admission variable makes an outage refuse', async () => {
    for (const env of [
      { BATCH_ADMISSION_FAIL_OPEN: 'false' },
      { BATCH_ADMISSION_FAIL_CLOSED: 'true' },
      { BATCH_ADMISSION_FAIL_MODE: 'closed' },
      { BATCH_ADMISSION_REDIS_TIMEOUT_MS: '50', BATCH_ADMISSION_RETRY_AFTER_S: '1' },
    ]) {
      const { svc, conn } = make(env);
      conn.fail = new Error('down');
      expect((await svc.admit(input())).kind).toBe('admitted');
    }
  });
});

// -- Task 8.5: the heal (design D5) ----------------------------------------------------------------

describe('BatchAdmission.heal: what it asks of a gauge and what it publishes', () => {
  let warn: jest.SpyInstance;
  let now: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    now = jest.spyOn(Date, 'now').mockReturnValue(9_000_000);
  });
  afterEach(() => {
    warn.mockRestore();
    now.mockRestore();
  });

  const ANT_URL = 'https://api.anthropic.com';
  const OAI_URL = 'https://api.openai.com';
  const OWNER_B = '0b6a3b9e-0000-4000-8000-00000000000b';
  const PROVIDER_B = '5e1f2c3d-0000-4000-8000-0000000000b2';

  const row = (over: Partial<AdmissionHoldRow> = {}): AdmissionHoldRow => ({
    ownerUserId: OWNER,
    providerId: PROVIDER,
    modelId: MODEL,
    id: JOB,
    itemCount: 37,
    estimatedInputTokens: 4_200,
    ...over,
  });

  /** A provider lookup over a fixed table; a missing entry is a deleted row. */
  const lookup =
    (table: Record<string, { name: string; baseUrl: string | null }>) =>
    (owner: string, provider: string) =>
      Promise.resolve(table[`${owner}|${provider}`] ?? null);
  const TABLE = {
    [`${OWNER}|${PROVIDER}`]: { name: 'Anthropic work', baseUrl: ANT_URL },
    [`${OWNER_B}|${PROVIDER_B}`]: { name: 'Anthropic work', baseUrl: ANT_URL },
  };

  /** Healing reports each key's total as the sum of the amounts it was handed: the arguments are
   * the key, the grace, the lifetime, then `jobId, amount` pairs. */
  const sumReply = (call: Call): unknown => {
    if (call.script !== HEAL_LUA) return undefined;
    let total = 0;
    for (let i = 4; i < call.args.length; i += 2) total += Number(call.args[i]);
    return [String(total), 0, 0];
  };
  const healCalls = (conn: FakeConn): Call[] => conn.calls.filter((c) => c.script === HEAL_LUA);

  it('merges each capped gauge dimension of a provider with the holds its rows expect, one script call per key', async () => {
    const { svc, conn } = make();
    conn.onEval = sumReply;
    await svc.heal({
      rows: [
        row(),
        row({ id: 'job-2', itemCount: 5 }),
        // Another provider of the same owner, on another key.
        row({ providerId: PROVIDER_B, id: 'job-3', itemCount: 9 }),
      ],
      providerOf: lookup({
        [`${OWNER}|${PROVIDER}`]: { name: 'Anthropic work', baseUrl: ANT_URL },
        [`${OWNER}|${PROVIDER_B}`]: { name: 'Anthropic spare', baseUrl: ANT_URL },
      }),
    });
    const calls = healCalls(conn);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      script: HEAL_LUA,
      numKeys: 1,
      args: [
        keysOf(OWNER, PROVIDER, MODEL).queued_requests,
        String(HEAL_GRACE_MS),
        String(GAUGE_KEY_TTL_MS),
        JOB,
        '37',
        'job-2',
        '5',
      ],
    });
    expect(calls[1]?.args).toEqual([
      keysOf(OWNER, PROVIDER_B, MODEL).queued_requests,
      String(HEAL_GRACE_MS),
      String(GAUGE_KEY_TTL_MS),
      'job-3',
      '9',
    ]);
  });

  it('keeps one key per model for a per-model dimension, with the token estimate as the amount', async () => {
    const { svc, conn } = make({ BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '100000' });
    conn.onEval = sumReply;
    await svc.heal({
      rows: [
        row({ modelId: 'gpt-4o', id: 'a', estimatedInputTokens: 300 }),
        row({ modelId: 'gpt-4o', id: 'b', estimatedInputTokens: 200 }),
        row({ modelId: 'gpt-4o-mini', id: 'c', estimatedInputTokens: 50 }),
      ],
      providerOf: lookup({ [`${OWNER}|${PROVIDER}`]: { name: 'OpenAI work', baseUrl: OAI_URL } }),
    });
    const calls = healCalls(conn);
    expect(calls.map((c) => c.args)).toEqual([
      [
        keysOf(OWNER, PROVIDER, 'gpt-4o').queued_tokens,
        String(HEAL_GRACE_MS),
        String(GAUGE_KEY_TTL_MS),
        'a',
        '300',
        'b',
        '200',
      ],
      [
        keysOf(OWNER, PROVIDER, 'gpt-4o-mini').queued_tokens,
        String(HEAL_GRACE_MS),
        String(GAUGE_KEY_TTL_MS),
        'c',
        '50',
      ],
    ]);
  });

  it('never heals a window: no merge names a `creates` or `requests` key', async () => {
    const { svc, conn } = make({ BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '100000' });
    conn.onEval = sumReply;
    await svc.heal({
      rows: [row(), row({ providerId: PROVIDER_B, id: 'x' })],
      providerOf: lookup({
        [`${OWNER}|${PROVIDER}`]: { name: 'Anthropic work', baseUrl: ANT_URL },
        [`${OWNER}|${PROVIDER_B}`]: { name: 'OpenAI work', baseUrl: OAI_URL },
      }),
    });
    const calls = healCalls(conn);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.numKeys).toBe(1);
      expect(c.args[0]).not.toMatch(/:(creates|requests)$/);
    }
  });

  it('leaves a dimension whose cap is zero out of the expectation, and a provider with none heals nothing', async () => {
    const { svc, conn } = make({ BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '0' });
    conn.onEval = sumReply;
    await svc.heal({
      rows: [row()],
      providerOf: lookup(TABLE),
    });
    expect(healCalls(conn)).toHaveLength(0);
  });

  it('skips a provider that is gone, one with no endpoint, one with no admission family, and an unmapped host', async () => {
    const { svc, conn } = make();
    conn.onEval = sumReply;
    await svc.heal({
      rows: [
        row({ id: 'gone', providerId: 'p-gone' }),
        row({ id: 'noUrl', providerId: 'p-nourl' }),
        row({ id: 'gemini', providerId: 'p-gemini' }),
        row({ id: 'weird', providerId: 'p-weird' }),
      ],
      providerOf: lookup({
        [`${OWNER}|p-nourl`]: { name: 'n', baseUrl: null },
        [`${OWNER}|p-gemini`]: { name: 'g', baseUrl: 'https://generativelanguage.googleapis.com' },
        [`${OWNER}|p-weird`]: { name: 'w', baseUrl: 'not a url' },
      }),
    });
    expect(healCalls(conn)).toHaveLength(0);
  });

  it('maps a provider to its family through the injected function', async () => {
    const seen: string[] = [];
    const { svc, conn } = make(
      {},
      {
        familyOf: (url) => {
          seen.push(url);
          return url.endsWith('/ant') ? 'anthropic' : null;
        },
      },
    );
    conn.onEval = sumReply;
    await svc.heal({
      rows: [row(), row({ providerId: PROVIDER_B, id: 'b' })],
      providerOf: lookup({
        [`${OWNER}|${PROVIDER}`]: { name: 'A', baseUrl: 'http://stub.local/ant' },
        [`${OWNER}|${PROVIDER_B}`]: { name: 'B', baseUrl: 'http://stub.local/plain' },
      }),
    });
    expect(seen).toEqual(['http://stub.local/ant', 'http://stub.local/plain']);
    expect(healCalls(conn)).toHaveLength(1);
  });

  it('reads nothing of a row but its six fields, so a digest or body can never reach a script', async () => {
    const { svc, conn } = make();
    conn.onEval = sumReply;
    const SENTINEL = 'SENTINEL-heal-8d03';
    const dirty = {
      ...row(),
      upstreamId: SENTINEL,
      digest: SENTINEL,
      body: SENTINEL,
      price: SENTINEL,
    } as AdmissionHoldRow;
    await svc.heal({ rows: [dirty], providerOf: lookup(TABLE) });
    expect(JSON.stringify(conn.calls)).not.toContain(SENTINEL);
    expect(JSON.stringify(conn.scanArgs)).not.toContain(SENTINEL);
  });

  it('merges every gauge key no row mentioned with an empty expectation, across SCAN pages, and leaves windows alone', async () => {
    const { svc, conn } = make();
    conn.onEval = sumReply;
    const mentioned = keysOf(OWNER, PROVIDER, MODEL).queued_requests;
    const stray = keysOf('stray-owner', 'stray-provider', 'm');
    conn.scanPages = [
      [mentioned, stray.queued_requests, stray.requests],
      [stray.concurrent_jobs, stray.queued_requests, stray.creates],
      [keyOf('stray-owner', 'stray-provider', { id: 'queued_tokens', scope: 'model' }, 'gpt:free')],
    ];
    await svc.heal({ rows: [row()], providerOf: lookup(TABLE) });
    const merged = healCalls(conn).map((c) => c.args);
    // The mentioned key once (with its hold), then each stray gauge once with nothing expected.
    expect(merged).toEqual([
      [mentioned, String(HEAL_GRACE_MS), String(GAUGE_KEY_TTL_MS), JOB, '37'],
      [stray.queued_requests, String(HEAL_GRACE_MS), String(GAUGE_KEY_TTL_MS)],
      [stray.concurrent_jobs, String(HEAL_GRACE_MS), String(GAUGE_KEY_TTL_MS)],
      [
        keyOf('stray-owner', 'stray-provider', { id: 'queued_tokens', scope: 'model' }, 'gpt:free'),
        String(HEAL_GRACE_MS),
        String(GAUGE_KEY_TTL_MS),
      ],
    ]);
    expect(conn.scanArgs[0]).toEqual(['0', 'MATCH', 'batch:adm:*', 'COUNT', 1000]);
    expect(conn.scanArgs).toHaveLength(3);
  });

  it('does nothing when admission is off: no key touched, nothing published', async () => {
    const m = fakeMetrics();
    const { svc, conn } = make({ BATCH_ADMISSION_ENABLED: 'false' }, { metrics: m.metrics });
    let looked = 0;
    await svc.heal({
      rows: [row()],
      providerOf: () => {
        looked += 1;
        return Promise.resolve(null);
      },
    });
    expect(conn.calls).toHaveLength(0);
    expect(conn.scanArgs).toHaveLength(0);
    expect(looked).toBe(0);
    expect(m.used).toEqual([]);
  });

  it('logs the error class and returns when the provider lookup throws (A failing heal stops nothing else)', async () => {
    const { svc, conn } = make();
    conn.onEval = sumReply;
    class DbError extends Error {}
    await expect(
      svc.heal({
        rows: [row()],
        providerOf: () => Promise.reject(new DbError('password=hunter2 host=db.internal')),
      }),
    ).resolves.toBeUndefined();
    expect(conn.calls).toHaveLength(0);
    expect(conn.scanArgs).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('DbError');
    for (const leak of ['hunter2', 'db.internal', OWNER, PROVIDER])
      expect(line).not.toContain(leak);
  });

  it('logs the error class and returns when the connection fails, and a bad reply is a failure too', async () => {
    const down = make();
    down.conn.fail = new Error('connect ECONNREFUSED 10.1.2.3:6379');
    await expect(
      down.svc.heal({ rows: [row()], providerOf: lookup(TABLE) }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    for (const leak of ['ECONNREFUSED', '10.1.2.3', 'batch:adm']) expect(line).not.toContain(leak);

    const odd = make();
    odd.conn.onEval = () => 'OK';
    await expect(
      odd.svc.heal({ rows: [row()], providerOf: lookup(TABLE) }),
    ).resolves.toBeUndefined();
  });

  describe('the used gauge', () => {
    it('reports each dimension held amount summed over owners by display name (The used gauge lets an operator alert before refusals begin)', async () => {
      const m = fakeMetrics();
      const { svc, conn } = make({}, { metrics: m.metrics });
      conn.onEval = sumReply;
      await svc.heal({
        rows: [
          row({ itemCount: 10 }),
          row({ id: 'two', itemCount: 5 }),
          // Another owner who named their provider alike: the label sums them.
          row({ ownerUserId: OWNER_B, providerId: PROVIDER_B, id: 'three', itemCount: 100 }),
        ],
        providerOf: lookup(TABLE),
      });
      expect(m.used).toEqual([['Anthropic work', 'queued_requests', 115]]);
    });

    it('publishes zero for a provider whose rows hold nothing, and for a label it reported before and does not now', async () => {
      const m = fakeMetrics();
      const { svc, conn } = make({}, { metrics: m.metrics });
      conn.onEval = sumReply;
      await svc.heal({ rows: [row({ itemCount: 0 })], providerOf: lookup(TABLE) });
      expect(m.used).toEqual([['Anthropic work', 'queued_requests', 0]]);

      // A heal that finds a job.
      m.used.length = 0;
      await svc.heal({ rows: [row({ itemCount: 7 })], providerOf: lookup(TABLE) });
      expect(m.used).toEqual([['Anthropic work', 'queued_requests', 7]]);

      // The job ended: the provider no longer has a row, so its figure goes back to zero.
      m.used.length = 0;
      await svc.heal({ rows: [], providerOf: lookup(TABLE) });
      expect(m.used).toEqual([['Anthropic work', 'queued_requests', 0]]);

      // And it is reported once, not every heal after.
      m.used.length = 0;
      await svc.heal({ rows: [], providerOf: lookup(TABLE) });
      expect(m.used).toEqual([]);
    });

    it('publishes nothing a failed heal only half computed', async () => {
      const m = fakeMetrics();
      const { svc, conn } = make({}, { metrics: m.metrics });
      conn.onEval = sumReply;
      await svc.heal({
        rows: [row(), row({ providerId: PROVIDER_B, id: 'b' })],
        providerOf: (owner, provider) =>
          provider === PROVIDER_B
            ? Promise.reject(new Error('db down'))
            : lookup(TABLE)(owner, provider),
      });
      expect(m.used).toEqual([]);
    });

    it('carries no id: only the display name and the dimension are the labels', async () => {
      const m = fakeMetrics();
      const { svc, conn } = make({}, { metrics: m.metrics });
      conn.onEval = sumReply;
      await svc.heal({ rows: [row()], providerOf: lookup(TABLE) });
      expect(JSON.stringify(m.used)).not.toContain(OWNER);
      expect(JSON.stringify(m.used)).not.toContain(PROVIDER);
      expect(JSON.stringify(m.used)).not.toContain(JOB);
    });
  });
});

describe('BatchAdmission.healIfDue: the interval', () => {
  let warn: jest.SpyInstance;
  let now: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    now = jest.spyOn(Date, 'now').mockReturnValue(20_000_000);
  });
  afterEach(() => {
    warn.mockRestore();
    now.mockRestore();
  });

  const input = (
    readRows: () => Promise<readonly AdmissionHoldRow[]>,
    providerOf = () => Promise.resolve(null),
  ) => ({ readRows, providerOf });

  it('heals at once the first time, then not until the interval has passed', async () => {
    const { svc } = make({ BATCH_ADMISSION_HEAL_INTERVAL_MS: '60000' });
    const readRows = jest.fn(() => Promise.resolve([] as AdmissionHoldRow[]));
    await svc.healIfDue(input(readRows));
    expect(readRows).toHaveBeenCalledTimes(1);

    now.mockReturnValue(20_000_000 + 59_999);
    await svc.healIfDue(input(readRows));
    expect(readRows).toHaveBeenCalledTimes(1);

    now.mockReturnValue(20_000_000 + 60_000);
    await svc.healIfDue(input(readRows));
    expect(readRows).toHaveBeenCalledTimes(2);

    // The interval runs from the last heal, not from the first.
    now.mockReturnValue(20_000_000 + 60_000 + 59_999);
    await svc.healIfDue(input(readRows));
    expect(readRows).toHaveBeenCalledTimes(2);
  });

  it('reads no row and touches no key when admission is off, whatever the time', async () => {
    const { svc, conn } = make({ BATCH_ADMISSION_ENABLED: 'false' });
    const readRows = jest.fn(() => Promise.resolve([] as AdmissionHoldRow[]));
    await svc.healIfDue(input(readRows));
    now.mockReturnValue(20_000_000 + 10 * 60_000);
    await svc.healIfDue(input(readRows));
    expect(readRows).not.toHaveBeenCalled();
    expect(conn.calls).toHaveLength(0);
    expect(conn.scanArgs).toHaveLength(0);
  });

  it('still runs when no cap is set, so holds made under an earlier setting drain', async () => {
    const { svc, conn } = make({
      BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '0',
      BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '0',
      BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '0',
    });
    const readRows = jest.fn(() => Promise.resolve([] as AdmissionHoldRow[]));
    await svc.healIfDue(input(readRows));
    expect(readRows).toHaveBeenCalledTimes(1);
    expect(conn.scanArgs).toHaveLength(1);
  });

  it('logs the class and ends the attempt when the rows cannot be read, and waits the interval before trying again', async () => {
    const { svc, conn } = make();
    class DbError extends Error {}
    const readRows = jest.fn(() => Promise.reject(new DbError('password=hunter2')));
    await expect(svc.healIfDue(input(readRows))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('DbError');
    expect(line).not.toContain('hunter2');
    expect(conn.calls).toHaveLength(0);
    // Not a hot retry on the next sweep.
    await svc.healIfDue(input(readRows));
    expect(readRows).toHaveBeenCalledTimes(1);
  });

  it('never throws, even when the provider lookup does', async () => {
    const { svc } = make();
    const readRows = () =>
      Promise.resolve([
        {
          ownerUserId: OWNER,
          providerId: PROVIDER,
          modelId: MODEL,
          id: JOB,
          itemCount: 1,
          estimatedInputTokens: 1,
        },
      ]);
    await expect(
      svc.healIfDue({ readRows, providerOf: () => Promise.reject(new Error('x')) }),
    ).resolves.toBeUndefined();
  });
});

// -- Task 8.6: count every Anthropic call, and gate none (design D10) -------------------------------

describe('BatchAdmission.countCalls: note every call, gate none', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const REF = { ownerUserId: OWNER, providerId: PROVIDER };

  /** A seam whose five methods are spies, with the limits of `profile`. */
  function seam(profile: BatchAdmissionProfile) {
    const out = {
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
      submit: jest.fn(() => Promise.resolve({ upstreamId: 'up-1' })),
      status: jest.fn(() => Promise.resolve({ status: 'in_progress' })),
      results: jest.fn(() => (async function* () {})()),
      list: jest.fn(() => Promise.resolve([])),
      cancel: jest.fn(() => Promise.resolve()),
      deleteInput: jest.fn(() => Promise.resolve('deleted')),
    };
    return out as typeof out & BatchAdapter;
  }
  const noteCalls = (conn: FakeConn): Call[] => conn.calls.filter((c) => c.script === NOTE_LUA);

  it('returns the SAME object and makes no Redis call for a family that does not ask to be counted (Only families that ask for it are counted)', () => {
    for (const profile of [OPENAI_ADMISSION_PROFILE, OPENROUTER_ADMISSION_PROFILE]) {
      const { svc, conn } = make({
        BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: '60',
      });
      const batch = seam(profile);
      expect(svc.countCalls(batch, REF)).toBe(batch);
      expect(conn.calls).toHaveLength(0);
    }
  });

  it('returns the same object for an Anthropic seam whose requests cap is 0, and when admission is off', () => {
    const capless = make({ BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '0' });
    const a = seam(ANTHROPIC_ADMISSION_PROFILE);
    expect(capless.svc.countCalls(a, REF)).toBe(a);
    const off = make({ BATCH_ADMISSION_ENABLED: 'false' });
    const b = seam(ANTHROPIC_ADMISSION_PROFILE);
    expect(off.svc.countCalls(b, REF)).toBe(b);
    expect(capless.conn.calls).toHaveLength(0);
    expect(off.conn.calls).toHaveLength(0);
  });

  it('is not affected by the queue cap: only the requests window decides whether it counts', () => {
    const { svc } = make({ BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '0' });
    const batch = seam(ANTHROPIC_ADMISSION_PROFILE);
    expect(svc.countCalls(batch, REF)).not.toBe(batch);
  });

  it('returns the seam unchanged when it cannot be read, because counting is a courtesy', () => {
    const { svc } = make();
    const broken = { submit: jest.fn() } as unknown as BatchAdapter;
    expect(svc.countCalls(broken, REF)).toBe(broken);
    const badId = seam(ANTHROPIC_ADMISSION_PROFILE);
    expect(svc.countCalls(badId, { ownerUserId: 'a{b', providerId: PROVIDER })).toBe(badId);
  });

  it('notes each of status, results, list and cancel exactly once and the create never (Each Anthropic seam call after the create is counted once)', async () => {
    const { svc, conn } = make();
    const batch = seam(ANTHROPIC_ADMISSION_PROFILE);
    const counted = svc.countCalls(batch, REF);
    expect(counted).not.toBe(batch);

    await counted.status('up-1');
    expect(noteCalls(conn)).toHaveLength(1);
    counted.results('up-1');
    expect(noteCalls(conn)).toHaveLength(2);
    await counted.list();
    expect(noteCalls(conn)).toHaveLength(3);
    await counted.cancel('up-1');
    expect(noteCalls(conn)).toHaveLength(4);

    // The create's event was added by the reserve, so counting it again would double it.
    await counted.submit({} as never);
    expect(noteCalls(conn)).toHaveLength(4);
    expect(conn.calls).toHaveLength(4);
  });

  it('hands a refused cancel to the caller as the very instance it was, and still counts the call (fix-openrouter-batch-visibility-lag)', async () => {
    const { svc, conn } = make();
    const batch = seam(ANTHROPIC_ADMISSION_PROFILE);
    const refusal = new BatchCancelRefusedError(403);
    batch.cancel.mockRejectedValueOnce(refusal as never);
    const counted = svc.countCalls(batch, REF);
    await expect(counted.cancel('up-1')).rejects.toBe(refusal);
    // A refused cancel still reached the provider's endpoint, so it is one counted call.
    expect(noteCalls(conn)).toHaveLength(1);
    // OpenRouter's real profile does not count every call: its seam comes back unwrapped, so the
    // refusal reaches the caller with no wrapper in between.
    const or = seam(OPENROUTER_ADMISSION_PROFILE);
    expect(
      make({ BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: '60' }).svc.countCalls(or, REF),
    ).toBe(or);
  });

  it('hands the note the requests key, a fresh nonce each time, the window and the key lifetime', async () => {
    const { svc, conn } = make();
    const counted = svc.countCalls(seam(ANTHROPIC_ADMISSION_PROFILE), REF);
    await counted.status('a');
    await counted.status('b');
    const [one, two] = noteCalls(conn);
    expect(one?.numKeys).toBe(1);
    expect(one?.args[0]).toBe(keysOf(OWNER, PROVIDER).requests);
    expect(one?.args.slice(2)).toEqual(['60000', '120000']);
    expect(one?.args[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(two?.args[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(two?.args[1]).not.toBe(one?.args[1]);
    // The nonce is not a job id or anything of the request.
    for (const leak of [OWNER, PROVIDER, JOB]) expect(one?.args[1]).not.toContain(leak);
  });

  it('calls the original with the caller arguments and returns exactly what it returned', async () => {
    const { svc } = make();
    const batch = seam(ANTHROPIC_ADMISSION_PROFILE);
    const ctx = { signal: undefined } as never;
    const status = Promise.resolve({ status: 'ended' });
    const iterable = (async function* () {})();
    batch.status.mockReturnValueOnce(status as never);
    batch.results.mockReturnValueOnce(iterable as never);
    const counted = svc.countCalls(batch, REF);
    expect(counted.status('up-9', ctx)).toBe(status);
    expect(batch.status).toHaveBeenCalledWith('up-9', ctx);
    expect(counted.results('up-9', ctx)).toBe(iterable);
    expect(batch.results).toHaveBeenCalledWith('up-9', ctx);
    await counted.cancel('up-9', ctx);
    expect(batch.cancel).toHaveBeenCalledWith('up-9', ctx);
    await counted.list(ctx);
    expect(batch.list).toHaveBeenCalledWith(ctx);
  });

  it('spreads every other member unchanged: limits, submit and the optional delete', () => {
    const { svc } = make();
    const batch = seam(ANTHROPIC_ADMISSION_PROFILE);
    const counted = svc.countCalls(batch, REF);
    expect(counted.limits).toBe(batch.limits);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- an identity check, never called
    expect(counted.submit).toBe(batch.submit);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- an identity check, never called
    expect(counted.deleteInput).toBe(batch.deleteInput);
  });

  it('forwards no delete to a seam that has none', () => {
    const { svc } = make();
    const batch = seam(ANTHROPIC_ADMISSION_PROFILE);
    delete (batch as { deleteInput?: unknown }).deleteInput;
    expect('deleteInput' in svc.countCalls(batch, REF)).toBe(false);
  });

  it('never delays a call: a Redis that never answers leaves the poll at its usual speed (Counting is off the poll path)', async () => {
    const { svc, conn } = make();
    conn.eval = () => new Promise<never>(() => undefined);
    const counted = svc.countCalls(seam(ANTHROPIC_ADMISSION_PROFILE), REF);
    await expect(counted.status('up-1')).resolves.toEqual({ status: 'in_progress' });
    await expect(counted.list()).resolves.toEqual([]);
    await expect(counted.cancel('up-1')).resolves.toBeUndefined();
  });

  it('swallows a failing note, and logs it once by error class', async () => {
    const { svc, conn } = make();
    class ReplyError extends Error {}
    conn.fail = new ReplyError('password=hunter2 key=batch:adm:{o:p}:requests');
    const counted = svc.countCalls(seam(ANTHROPIC_ADMISSION_PROFILE), REF);
    for (let i = 0; i < 10; i++) await counted.status('up-1');
    // Let the rejected notes settle.
    await new Promise((resolve) => setImmediate(resolve));
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('ReplyError');
    for (const leak of ['hunter2', 'batch:adm', OWNER, PROVIDER]) expect(line).not.toContain(leak);
  });

  it('swallows a note that throws before it returns a promise', async () => {
    const { svc, conn } = make();
    conn.eval = () => {
      throw new Error('Connection is closed.');
    };
    const counted = svc.countCalls(seam(ANTHROPIC_ADMISSION_PROFILE), REF);
    await expect(counted.status('up-1')).resolves.toEqual({ status: 'in_progress' });
  });

  it('lets the provider’s own refusal through unchanged, still counted, and never adds one of its own (A poll the provider refuses is unchanged)', async () => {
    const { svc, conn } = make();
    const batch = seam(ANTHROPIC_ADMISSION_PROFILE);
    const refusal = Object.assign(new Error('rate limited'), { kind: 'rate_limit' });
    batch.status.mockRejectedValueOnce(refusal);
    const counted = svc.countCalls(batch, REF);
    await expect(counted.status('up-1')).rejects.toBe(refusal);
    // The provider received and counted the call, so it is an event on the window too.
    expect(noteCalls(conn)).toHaveLength(1);
  });
});
