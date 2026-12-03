// add-batch-admission-limits task 10.3 (Phase B), over HTTP against the real batch surface
// (Postgres, Redis, a stub upstream) wired as production wires it, including the REAL admission gate
// on its own dedicated connection: tenancy of the counters, the faults a counter connection can
// suffer, the configuration surface, and the metrics the gate raises.
//
// Hygiene: the compose Redis is shared with every other suite and is NEVER flushed. Every test is
// its own tenant (so its own owner id, so its own counters), and `afterAll` deletes only the
// admission keys of the owners a describe created.
//
// Three describes, each with its own harness because the knobs are read once at boot:
//   1. caps set (and stray fail-mode variables, and a `BATCH_ADMISSION_ENABLED` that is not the word
//      `false`): tenancy, faults, metrics and the zero-cap rule;
//   2. no `BATCH_ADMISSION_*` variable at all: the stated defaults;
//   3. `BATCH_ADMISSION_ENABLED=false`: nothing in the capability runs.
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  BATCH_ADMISSION_RUNTIME,
  type AdmissionRuntime,
} from '../../src/admission/admission.config';
import {
  HEARTBEAT,
  createBatchHarness,
  doc,
  item,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import { sampleOf } from '../batch/upstream-support';
import { liveJob } from '../bridge/delivery-support';
import {
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  captureLogs,
  eventually,
  jobsOf,
  rawCall,
  wire,
  type Protocol,
  type ProviderShape,
  type RawCall,
  type RawResponse,
} from '../bridge/support';
import { quickWaiters, succeed } from '../bridge/walk-support';
import {
  PROFILES,
  closedPortClient,
  deleteOwnerKeys,
  dumpOwner,
  eventsOf,
  healThroughLane,
  hold,
  holdsOf,
  keysFor,
  ownerKeys,
  providerName,
  serverNowMs,
  silentCounter,
  swapCounterConnection,
  totalOf,
} from './support';

/** The fixed text of the refusal, spelled out: a reworded message must fail here. */
const LIMIT_MESSAGE =
  "the provider's batch capacity for this request is not available right now; retry after the indicated delay";

type Admission = Record<'admitted' | 'refused' | 'unavailable', number>;

/** The caps of the first describe. */
const CREATES = 10;
const ANT_REQUESTS = 20;
const ANT_QUEUED = 180_000;
const GAUGE_RETRY_S = 7;
const TIMEOUT_MS = 1_200;
const ENV: Readonly<Record<string, string>> = {
  BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: String(CREATES),
  BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: '1000000',
  BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: String(ANT_REQUESTS),
  BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: String(ANT_QUEUED),
  BATCH_ADMISSION_RETRY_AFTER_S: String(GAUGE_RETRY_S),
  BATCH_ADMISSION_REDIS_TIMEOUT_MS: String(TIMEOUT_MS),
  BATCH_ADMISSION_HEAL_INTERVAL_MS: '10000',
  // Not the word `false`: the gate stays on, whatever else the value looks like.
  BATCH_ADMISSION_ENABLED: 'False',
  // Variables named for a fail mode: the schema has no such knob, so nothing reads them.
  BATCH_ADMISSION_FAIL_OPEN: 'false',
  BATCH_ADMISSION_FAIL_MODE: 'closed',
  BATCH_ADMISSION_FAIL_CLOSED: 'true',
};

interface Booted {
  /** The harness (set by `beforeAll`). */
  readonly h: BatchHarness;
  readonly server: App;
  readonly tenant: (label: string) => Promise<Tenant>;
  readonly fresh: (protocol: Protocol, tier: string) => Record<string, unknown>;
  readonly call: (
    t: Tenant,
    protocol: Protocol,
    body: Record<string, unknown>,
    headers?: Record<string, string>,
  ) => RawCall;
  readonly post: (t: Tenant, body: string) => request.Test;
  /** A bridged request proceeded: its answer is not the refusal, and `jobs` of the tenant's jobs
   * (this one and the earlier ones) have reached the upstream. A held answer can come ahead of its
   * job on a slow machine, so the job is waited for and the answer is not read for its id. */
  readonly proceeded: (t: Tenant, res: RawResponse, jobs: number) => Promise<void>;
  readonly modelOn: (
    t: Tenant,
    shape: ProviderShape,
    label: string,
  ) => Promise<{ model: string; modelId: string; tier: string }>;
  readonly rt: () => AdmissionRuntime;
  /** The runtime's caps, writable: a case that turns one off restores it. */
  readonly caps: () => Record<string, number>;
  readonly admission: (provider: string) => Promise<Admission>;
  readonly refusals: (provider: string, dimension: string) => Promise<number>;
  readonly used: (provider: string, dimension: string) => Promise<number | null>;
  readonly dead: (commandTimeout?: number) => ReturnType<typeof closedPortClient>;
}

/**
 * Boots one harness for the describe it is called in, with `env` applied before the harness reads
 * its runtime (and every `BATCH_ADMISSION_*` variable of the process removed first when `clear` is
 * set), and registers the hooks that clean up after it.
 */
function boot(env: Readonly<Record<string, string>>, opts: { clear?: boolean } = {}): Booted {
  let h!: BatchHarness;
  let server!: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  const savedEnv = new Map<string, string | undefined>();
  const setEnv = (name: string, value: string | undefined): void => {
    if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  beforeAll(async () => {
    if (opts.clear === true) {
      for (const name of Object.keys(process.env)) {
        if (name.startsWith('BATCH_ADMISSION_')) setEnv(name, undefined);
      }
    }
    for (const [name, value] of Object.entries(env)) setEnv(name, value);
    h = await createBatchHarness({
      withBridge: true,
      withPoller: true,
      withUpstream: true,
      withAdmission: true,
    });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    quickWaiters(h);
  }, 90_000);

  afterAll(async () => {
    await deleteOwnerKeys(h.redis, userIds);
    await h.close(userIds);
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    // Jobs a previous case left running are ended (its stub batch is forgotten), so none of them is
    // polled, hopped or matched under this one.
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0,
         terminal_at = now(), bridge_hop_due_at = NULL, bridge_closed_at = COALESCE(bridge_closed_at, now())
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND (status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')
              OR bridge_hop_due_at IS NOT NULL)`,
      [userIds],
    );
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0,
         terminal_at = now()
       WHERE origin <> 'bridge' AND owner_user_id = ANY($1)
         AND status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')`,
      [userIds],
    );
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    h.stub.heldCreates.release();
    jest.restoreAllMocks();
  });

  let counter = 0;
  const text = async (): Promise<string> => h.metrics.metricsText();
  return {
    get h() {
      return h;
    },
    get server() {
      return server;
    },
    tenant: (label) => bridgeTenant(h, userIds, label),
    fresh: (protocol, tier) =>
      wire(protocol, tier, {
        messages: [{ role: 'user', content: `tenancy faults ${String((counter += 1))}` }],
      }),
    call: (t, protocol, body, headers = { 'x-polyrouter-bridge-hold': '15' }) => {
      void h.redis.set(HEARTBEAT, String(Date.now()));
      const c = rawCall(server, t, protocol, body, headers);
      open.push(c);
      return c;
    },
    post: (t, body) =>
      request(server)
        .post('/v1/batches')
        .set('Authorization', `Bearer ${t.key}`)
        .set('Content-Type', 'application/json')
        .send(body),
    proceeded: async (t, res, jobs) => {
      expect(res.text).not.toContain('batch_provider_limit');
      await eventually(
        async () => (await jobsOf(h, t)).filter((j) => j.upstreamBatchId !== null).length >= jobs,
        `${String(jobs)} jobs to reach the upstream`,
        20_000,
      );
    },
    modelOn: async (t, shape, label) => {
      const model = `${label}-${shape}-model`;
      const made = await addTier(h, t, { tier: `t-${label}-${shape}`, shape, model });
      return { model, modelId: made.modelId, tier: made.tier };
    },
    rt: () => h.app.get<AdmissionRuntime>(BATCH_ADMISSION_RUNTIME),
    caps: () =>
      (
        h.app.get<AdmissionRuntime>(BATCH_ADMISSION_RUNTIME) as unknown as {
          caps: Record<string, number>;
        }
      ).caps,
    admission: async (provider) => {
      const t = await text();
      const read = (outcome: keyof Admission): number =>
        sampleOf(t, 'polyrouter_batch_admission_total', { provider, outcome });
      return {
        admitted: read('admitted'),
        refused: read('refused'),
        unavailable: read('unavailable'),
      };
    },
    refusals: async (provider, dimension) =>
      sampleOf(await text(), 'polyrouter_batch_admission_refusals_total', { provider, dimension }),
    // `null` when the series has no line for the provider and dimension, so a reported zero
    // (a provider that holds nothing) is told apart from a provider never reported.
    used: async (provider, dimension) => {
      for (const line of (await text()).split('\n')) {
        if (!line.startsWith('polyrouter_batch_admission_used{')) continue;
        if (line.includes(`provider="${provider}"`) && line.includes(`dimension="${dimension}"`)) {
          return Number(line.slice(line.lastIndexOf('}') + 2));
        }
      }
      return null;
    },
    // A fail-fast client of a port nothing listens on; an `error` listener keeps ioredis from
    // printing the refusal of every command to the console.
    dead: (commandTimeout = 300) => {
      const client = closedPortClient(commandTimeout);
      client.on('error', () => undefined);
      return client;
    },
  };
}

/** The refusal, in the OpenAI envelope, with its headers and no batch id. */
function expectLimit(res: request.Response | RawResponse): void {
  const body = 'body' in res ? res.body : (JSON.parse(res.text) as unknown);
  expect(res.status).toBe(429);
  expect(body).toEqual({
    error: { message: LIMIT_MESSAGE, type: 'rate_limit_error', code: 'batch_provider_limit' },
  });
  expect(res.headers['x-should-retry']).toBe('true');
  const after = Number(res.headers['retry-after']);
  expect(Number.isInteger(after)).toBe(true);
  expect(after).toBeGreaterThanOrEqual(1);
  expect(after).toBeLessThanOrEqual(60);
  expect(res.headers['x-polyrouter-batch-id']).toBeUndefined();
}

/** Everything a response says, as one string: its header names and values and its body. */
const said = (res: request.Response | RawResponse): string =>
  JSON.stringify({ headers: res.headers, body: 'body' in res ? res.body : res.text });

/** The window key of a tenant's provider with `n` events already inside it, written the way the
 * gate would have, so a default cap in the thousands is reached without thousands of requests. */
async function fillWindow(h: BatchHarness, key: string, n: number): Promise<void> {
  const now = await serverNowMs(h.redis);
  const members: (string | number)[] = [];
  for (let i = 0; i < n; i += 1) members.push(now, `fixture-${String(i)}`);
  await h.redis.zadd(key, ...members);
  await h.redis.pexpire(key, 2 * 3_600_000);
}

// =====================================================================================================
describe('tenancy, faults, configuration and metrics of batch admission (add-batch-admission-limits task 10.3)', () => {
  const s = boot(ENV);

  // ---------------------------------------------------------------------------------------- tenancy
  describe('tenancy', () => {
    it('keeps two owners apart even when their providers carry one display name: A fills its window, B is admitted, nothing reveals A’s use (Two owners never share a counter)', async () => {
      const h = s.h;
      const a = await s.tenant('same-name');
      const b = await s.tenant('same-name');
      expect(await providerName(h, a, 'oai')).toBe(await providerName(h, b, 'oai'));
      const am = await s.modelOn(a, 'oai', 'ten-a');
      const bm = await s.modelOn(b, 'oai', 'ten-b');
      const aKeys = keysFor(a, 'oai');
      const bKeys = keysFor(b, 'oai');
      expect(aKeys.creates).not.toBe(bKeys.creates);

      await hold(h, a, 'oai', { n: CREATES });
      const aState = await dumpOwner(h.redis, a.userId);

      // A is refused on both entry points, and B, with a provider of the same name, is not.
      const aBatch = await s.post(a, doc(am.model, [item('a')]));
      expectLimit(aBatch);
      const aBridged = await s.call(a, 'openai', s.fresh('openai', am.tier)).done;
      expectLimit(aBridged);
      const bBatch = await s.post(b, doc(bm.model, [item('b')]));
      expect(bBatch.status).toBe(202);
      const bBridged = await s.call(b, 'openai', s.fresh('openai', bm.tier), SUBMISSION_HOLD).done;
      await s.proceeded(b, bBridged, 2);

      // A's counters were not written by its refusals; B's hold only B's own two creates.
      expect(await dumpOwner(h.redis, a.userId)).toEqual(aState);
      expect(await eventsOf(h.redis, aKeys.creates)).toBe(CREATES);
      expect(await eventsOf(h.redis, bKeys.creates)).toBe(2);

      // Nothing a client or an operator can read names the other owner, a provider row, or a key.
      const metrics = await h.metrics.metricsText();
      const ids = [a.userId, b.userId, a.providers!.oai, b.providers!.oai, aKeys.creates];
      for (const surface of [said(aBatch), said(aBridged), said(bBatch), said(bBridged), metrics]) {
        for (const id of ids) expect(surface).not.toContain(id);
        expect(surface).not.toContain('batch:adm');
      }
      // A refusal carries the delay and the retry hint and no figure of the account's use.
      for (const name of [...Object.keys(aBatch.headers), ...Object.keys(aBridged.headers)]) {
        expect(name).not.toMatch(/ratelimit|remaining|reset|quota|used|usage|count/i);
      }
    });

    it('keeps two provider rows of one owner on one upstream apart, so together they may exceed the account’s limit (A limit is per provider row, not per credential)', async () => {
      const h = s.h;
      const t = await s.tenant('two-rows');
      const first = await s.modelOn(t, 'oai', 'row1');
      // A second row of the same owner on the same upstream address (the stub's OpenAI route).
      const second = await h.port.providers.insert(t.principal, {
        name: 'openai-two-rows-twin',
        kind: 'local',
        protocol: 'openai_compatible',
        baseUrl: `${h.stub.url}/oai`,
      });
      const twin: Tenant = { ...t, providers: { ...t.providers!, oai: second.id } };
      const other = await s.modelOn(twin, 'oai', 'row2');
      const keys1 = keysFor(t, 'oai');
      const keys2 = keysFor(twin, 'oai');
      expect(keys1.creates).not.toBe(keys2.creates);

      // Row one is at its cap and refused; row two, on the same upstream, is not.
      await hold(h, t, 'oai', { n: CREATES });
      expectLimit(await s.post(t, doc(first.model, [item('a')])));
      const admitted = await s.post(twin, doc(other.model, [item('b')]));
      expect(admitted.status).toBe(202);
      expect(await eventsOf(h.redis, keys1.creates)).toBe(CREATES);
      expect(await eventsOf(h.redis, keys2.creates)).toBe(1);

      // Row two fills to its own cap: together the rows took twice what one row may, and each
      // refuses at its own limit. The provider's own 429 is what answers beyond the account's.
      await hold(h, twin, 'oai', { n: CREATES - 1 });
      expectLimit(await s.post(twin, doc(other.model, [item('c')])));
      expect(await eventsOf(h.redis, keys1.creates)).toBe(CREATES);
      expect(await eventsOf(h.redis, keys2.creates)).toBe(CREATES);
      expect(
        (await eventsOf(h.redis, keys1.creates)) + (await eventsOf(h.redis, keys2.creates)),
      ).toBeGreaterThan(CREATES);
    });
  });

  // ---------------------------------------------------------------------------------------- faults
  describe('faults', () => {
    it('admits a bridged request and a /v1/batches submission when the counter is unreachable, counting each as unavailable and writing nothing (A Redis outage admits)', async () => {
      const h = s.h;
      const t = await s.tenant('outage');
      const bridged = await s.modelOn(t, 'oai', 'outage-bridge');
      const batched = await s.modelOn(t, 'oai', 'outage-batch');
      const provider = await providerName(h, t, 'oai');
      const before = await s.admission(provider);
      const creates = h.stub.creates.length;

      const restore = swapCounterConnection(h, s.dead());
      const started = Date.now();
      let bridgedRes: RawResponse;
      let batchRes: request.Response;
      try {
        bridgedRes = await s.call(t, 'openai', s.fresh('openai', bridged.tier), SUBMISSION_HOLD)
          .done;
        batchRes = await s.post(t, doc(batched.model, [item('a')]));
      } finally {
        restore();
      }
      // Neither was refused, and neither waited for more than its hold and the command timeout.
      expect(Date.now() - started).toBeLessThan(1_000 + 2 * TIMEOUT_MS + 3_000);
      expect(batchRes.status).toBe(202);
      await s.proceeded(t, bridgedRes, 2);
      expect(h.stub.creates.length - creates).toBe(2);
      const jobs = await jobsOf(h, t);
      expect(jobs).toHaveLength(2);
      for (const job of jobs) expect(job.upstreamBatchId).not.toBeNull();

      const after = await s.admission(provider);
      expect(after.unavailable - before.unavailable).toBe(2);
      expect(after.admitted - before.admitted).toBe(0);
      expect(after.refused - before.refused).toBe(0);
      // The live counter was never reached, so it holds nothing for the owner.
      expect(await ownerKeys(h.redis, t.userId)).toEqual([]);

      // The next call, with the counter back, is admitted and counted as usual.
      expect((await s.post(t, doc(batched.model, [item('b')]))).status).toBe(202);
      expect((await s.admission(provider)).admitted - before.admitted).toBe(1);
      expect(await eventsOf(h.redis, keysFor(t, 'oai').creates)).toBe(1);
    });

    it('bounds a slow counter by the command timeout and admits (A slow Redis is bounded)', async () => {
      const h = s.h;
      const t = await s.tenant('slow-redis');
      const bridged = await s.modelOn(t, 'oai', 'slow-bridge');
      const batched = await s.modelOn(t, 'oai', 'slow-batch');
      const provider = await providerName(h, t, 'oai');
      const before = await s.admission(provider);

      // The service's own connection is the knob's: fail-fast, with the knob's timeout.
      const own = (h.admission as unknown as { conn: { options: Record<string, unknown> } }).conn;
      expect(own.options['commandTimeout']).toBe(TIMEOUT_MS);
      expect(own.options['enableOfflineQueue']).toBe(false);

      const silent = await silentCounter(s.rt().redisTimeoutMs);
      const restore = swapCounterConnection(h, silent.client);
      try {
        const started = Date.now();
        const batchRes = await s.post(t, doc(batched.model, [item('a')]));
        const waited = Date.now() - started;
        expect(batchRes.status).toBe(202);
        // It waited for the timeout (the counter never answered) and not for much more.
        expect(waited).toBeGreaterThanOrEqual(TIMEOUT_MS - 150);
        expect(waited).toBeLessThan(TIMEOUT_MS + 4_000);

        // The request's hold has to outlast the command timeout the gate waits for before the
        // claim, or its answer would come ahead of the job: a hold of three seconds does.
        const bridgedRes = await s.call(t, 'openai', s.fresh('openai', bridged.tier), {
          'x-polyrouter-bridge-hold': '3',
        }).done;
        await s.proceeded(t, bridgedRes, 2);
      } finally {
        restore();
        await silent.close();
      }
      const after = await s.admission(provider);
      expect(after.unavailable - before.unavailable).toBe(2);
      expect(after.refused - before.refused).toBe(0);
      expect(await ownerKeys(h.redis, t.userId)).toEqual([]);
    }, 60_000);

    it.each([
      ['oai', 'creates'],
      ['ant', 'queued_requests'],
    ] as const)(
      'admits when a script fails inside Redis (%s: a string at its %s key), writes nothing else and counts unavailable (A script error admits)',
      async (shape, dimension) => {
        const h = s.h;
        const t = await s.tenant(`script-${shape}`);
        const { model, modelId } = await s.modelOn(t, shape, `script-${shape}`);
        const provider = await providerName(h, t, shape);
        const keys = keysFor(t, shape, modelId);
        const bad = keys[dimension]!;
        const others = Object.values(keys).filter((k) => k !== bad);
        // WRONGTYPE for every window and gauge command.
        await h.redis.set(bad, 'not a counter');
        const before = await s.admission(provider);

        const res = await s.post(t, doc(model, [item('a')]));
        expect(res.status).toBe(202);
        const after = await s.admission(provider);
        expect(after.unavailable - before.unavailable).toBe(1);
        expect(after.admitted - before.admitted).toBe(0);
        expect(after.refused - before.refused).toBe(0);
        // The script reads every dimension before it writes any: the failing read left no hold and
        // no event on the others, and the bad key is as it was.
        expect(await h.redis.get(bad)).toBe('not a counter');
        for (const key of others) expect(await h.redis.exists(key)).toBe(0);

        // Repaired, the same provider is admitted and counted again.
        await h.redis.del(bad);
        expect((await s.post(t, doc(model, [item('b')]))).status).toBe(202);
        expect((await s.admission(provider)).admitted - before.admitted).toBe(1);
      },
    );

    it('logs at most one warning for a hundred failures, with no message, key or address in it (The warning is throttled and secret-free)', async () => {
      const h = s.h;
      const t = await s.tenant('throttle');
      const provider = await providerName(h, t, 'oai');
      const before = await s.admission(provider);
      // A warning logged by an earlier case would hide this one: start a fresh window.
      (h.admission as unknown as { lastWarnAt: Map<string, number> }).lastWarnAt.clear();
      const logs = captureLogs();

      const restore = swapCounterConnection(h, s.dead());
      let admitted: unknown[];
      try {
        admitted = await Promise.all(
          Array.from({ length: 100 }, (_, i) =>
            h.admission!.admit({
              ownerUserId: t.userId,
              providerId: t.providers!.oai,
              modelId: 'model-throttle',
              jobId: `throttle-job-${String(i)}`,
              itemCount: 1,
              estimatedInputTokens: 1,
              profile: PROFILES.oai,
              providerName: provider,
            }),
          ),
        );
      } finally {
        restore();
      }
      // Every one was admitted (inert), none refused.
      expect(admitted).toHaveLength(100);
      for (const r of admitted as { kind: string; hold: { inert: boolean } }[]) {
        expect(r.kind).toBe('admitted');
        expect(r.hold.inert).toBe(true);
      }
      expect((await s.admission(provider)).unavailable - before.unavailable).toBe(100);

      const warnings = logs.lines.filter((l) => /batch admission/.test(l));
      expect(warnings).toHaveLength(1);
      const [line] = warnings;
      expect(line).toMatch(/error=\w+/);
      for (const secret of [
        '127.0.0.1',
        'ECONNREFUSED',
        'batch:adm',
        t.userId,
        t.providers!.oai,
        'throttle-job-',
        'model-throttle',
      ]) {
        expect(line).not.toContain(secret);
      }
    });

    it('never fails closed: a stray fail-mode variable and a gate that was spelled `False` change nothing (No knob closes the gate; Only the word false turns the gate off)', async () => {
      const h = s.h;
      expect(process.env['BATCH_ADMISSION_ENABLED']).toBe('False');
      expect(process.env['BATCH_ADMISSION_FAIL_OPEN']).toBe('false');
      expect(process.env['BATCH_ADMISSION_FAIL_MODE']).toBe('closed');
      expect(process.env['BATCH_ADMISSION_FAIL_CLOSED']).toBe('true');
      // The runtime has no fail-mode field to read, and the gate is on.
      const rt = s.rt();
      expect(Object.keys(rt).sort()).toEqual([
        'caps',
        'enabled',
        'healIntervalMs',
        'redisTimeoutMs',
        'retryAfterS',
      ]);
      expect(rt.enabled).toBe(true);
      expect(rt.redisTimeoutMs).toBe(TIMEOUT_MS);
      expect(rt.retryAfterS).toBe(GAUGE_RETRY_S);
      expect(rt.healIntervalMs).toBe(10_000);

      // And a counter that is down admits, as it does under every other setting.
      const t = await s.tenant('no-fail-mode');
      const { model } = await s.modelOn(t, 'oai', 'no-fail-mode');
      const provider = await providerName(h, t, 'oai');
      const before = await s.admission(provider);
      const restore = swapCounterConnection(h, s.dead());
      try {
        expect((await s.post(t, doc(model, [item('a')]))).status).toBe(202);
      } finally {
        restore();
      }
      expect((await s.admission(provider)).unavailable - before.unavailable).toBe(1);
    });

    it('repairs a recovered Redis at the next heal: every non-terminal job’s hold returns, and the windows refill as new events arrive (A recovered Redis is repaired by the heal)', async () => {
      const h = s.h;
      const t = await s.tenant('recover');
      const oai = await liveJob(h, s.server, t, 'recover-oai', { shape: 'oai' });
      const ant = await liveJob(h, s.server, t, 'recover-ant', { shape: 'ant' });
      const oaiKey = keysFor(t, 'oai', oai.tier.modelId).queued_tokens!;
      const antKey = keysFor(t, 'ant', ant.tier.modelId).queued_requests!;
      expect(await holdsOf(h.redis, oaiKey)).toEqual([oai.job.id]);

      // Redis lost everything (a restart without persistence).
      await deleteOwnerKeys(h.redis, [t.userId]);
      expect(await ownerKeys(h.redis, t.userId)).toEqual([]);

      // The counter is unreachable while a request arrives: it proceeds, and its job holds nothing.
      const third = await s.modelOn(t, 'oai', 'recover-third');
      const rows = jest.spyOn(h.maintenance.batchJobs, 'admissionHolds');
      const logs = captureLogs();
      (h.admission as unknown as { lastWarnAt: Map<string, number> }).lastWarnAt.clear();
      const restore = swapCounterConnection(h, s.dead());
      try {
        const res = await s.call(t, 'openai', s.fresh('openai', third.tier), SUBMISSION_HOLD).done;
        await s.proceeded(t, res, 3);
        // A heal during the outage cannot reach the counter: it ends without throwing, and says
        // so once, by class.
        await healThroughLane(h);
      } finally {
        restore();
      }
      expect(rows).toHaveBeenCalledTimes(1);
      expect(logs.lines.filter((l) => /batch admission heal failed/.test(l))).toHaveLength(1);
      expect(await ownerKeys(h.redis, t.userId)).toEqual([]);

      // Recovered: the next heal puts back the hold of every non-terminal job, the one that
      // arrived during the outage included.
      await healThroughLane(h);
      expect(rows).toHaveBeenCalledTimes(2);
      expect(await holdsOf(h.redis, oaiKey)).toEqual([oai.job.id]);
      expect(await totalOf(h.redis, oaiKey)).toBe(oai.job.estimatedInputTokens);
      expect(await holdsOf(h.redis, antKey)).toEqual([ant.job.id]);
      expect(await totalOf(h.redis, antKey)).toBe(ant.job.itemCount);
      const thirdJob = (await jobsOf(h, t)).find((j) => j.modelId === third.modelId);
      expect(thirdJob).toBeDefined();
      expect(await holdsOf(h.redis, keysFor(t, 'oai', third.modelId).queued_tokens!)).toEqual([
        thirdJob!.id,
      ]);
      // Windows are never healed: empty until new events arrive, and then they fill again.
      const creates = keysFor(t, 'oai').creates;
      expect(await h.redis.exists(creates)).toBe(0);
      expect((await s.post(t, doc(third.model, [item('again')]))).status).toBe(202);
      expect(await eventsOf(h.redis, creates)).toBe(1);
    }, 60_000);
  });

  // ------------------------------------------------------------------------------- configuration
  describe('configuration', () => {
    it('turns off only the dimension whose cap is zero: it is neither read nor written while another of its family is enforced (A zero cap turns off only its dimension)', async () => {
      const h = s.h;
      const caps = s.caps();
      const requestsKnob = 'BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE';
      const queuedKnob = 'BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS';
      const saved = { requests: caps[requestsKnob]!, queued: caps[queuedKnob]! };
      try {
        // `requests` off, `queued_requests` enforced. A string at the off dimension's key would
        // fail any window command: the call is admitted, so it was never read, and the string is
        // still there, so it was never written.
        caps[requestsKnob] = 0;
        const a = await s.tenant('zero-requests');
        const am = await s.modelOn(a, 'ant', 'zero-requests');
        const aProvider = await providerName(h, a, 'ant');
        const aKeys = keysFor(a, 'ant');
        await h.redis.set(aKeys.requests, 'not a window');
        const aBefore = await s.admission(aProvider);
        const aRes = await s.post(a, doc(am.model, [item('a'), item('b')]));
        expect(aRes.status).toBe(202);
        const aAfter = await s.admission(aProvider);
        expect(aAfter.admitted - aBefore.admitted).toBe(1);
        expect(aAfter.unavailable - aBefore.unavailable).toBe(0);
        expect(await h.redis.get(aKeys.requests)).toBe('not a window');
        expect(await holdsOf(h.redis, aKeys.queued_requests!)).toEqual([aRes.body.id]);
        expect(await totalOf(h.redis, aKeys.queued_requests!)).toBe(2);

        // The other way round: `queued_requests` off, `requests` enforced.
        caps[requestsKnob] = saved.requests;
        caps[queuedKnob] = 0;
        const b = await s.tenant('zero-queued');
        const bm = await s.modelOn(b, 'ant', 'zero-queued');
        const bProvider = await providerName(h, b, 'ant');
        const bKeys = keysFor(b, 'ant');
        await h.redis.set(bKeys.queued_requests!, 'not a gauge');
        const bBefore = await s.admission(bProvider);
        expect((await s.post(b, doc(bm.model, [item('a')]))).status).toBe(202);
        const bAfter = await s.admission(bProvider);
        expect(bAfter.admitted - bBefore.admitted).toBe(1);
        expect(bAfter.unavailable - bBefore.unavailable).toBe(0);
        expect(await h.redis.get(bKeys.queued_requests!)).toBe('not a gauge');
        expect(await eventsOf(h.redis, bKeys.requests)).toBe(1);
      } finally {
        caps[requestsKnob] = saved.requests;
        caps[queuedKnob] = saved.queued;
      }
    });
  });

  // ---------------------------------------------------------------------------------------- metrics
  describe('metrics', () => {
    it('counts one admitted, one refused and one unavailable decision once each, and the refusal once by its dimension (Each admission outcome is counted once)', async () => {
      const h = s.h;
      const t = await s.tenant('series');
      const bridged = await s.modelOn(t, 'oai', 'series-bridge');
      const batched = await s.modelOn(t, 'oai', 'series-batch');
      const provider = await providerName(h, t, 'oai');
      // One slot below the cap, taken by the gate itself, before the figures are read.
      await hold(h, t, 'oai', { n: CREATES - 1 });
      const before = await s.admission(provider);
      const refusalBefore = await s.refusals(provider, 'creates');

      // Admitted: the last slot.
      const first = await s.call(t, 'openai', s.fresh('openai', bridged.tier), SUBMISSION_HOLD)
        .done;
      await s.proceeded(t, first, 1);
      let now = await s.admission(provider);
      expect(now).toEqual({
        admitted: before.admitted + 1,
        refused: before.refused,
        unavailable: before.unavailable,
      });

      // Refused: the window is full.
      expectLimit(await s.post(t, doc(batched.model, [item('a')])));
      now = await s.admission(provider);
      expect(now).toEqual({
        admitted: before.admitted + 1,
        refused: before.refused + 1,
        unavailable: before.unavailable,
      });
      expect(await s.refusals(provider, 'creates')).toBe(refusalBefore + 1);

      // Made while the counter is down: admitted without it, and counted as that.
      const restore = swapCounterConnection(h, s.dead());
      try {
        expect((await s.post(t, doc(batched.model, [item('b')]))).status).toBe(202);
      } finally {
        restore();
      }
      now = await s.admission(provider);
      expect(now).toEqual({
        admitted: before.admitted + 1,
        refused: before.refused + 1,
        unavailable: before.unavailable + 1,
      });
      // The refusal series was raised by the refusal alone, and no other dimension of this
      // provider was ever the refusing one.
      expect(await s.refusals(provider, 'creates')).toBe(refusalBefore + 1);
      expect(await s.refusals(provider, 'queued_tokens')).toBe(0);
    });

    it('reports each gauge dimension’s held amount summed over owners at a heal, and zero for a provider that holds nothing now (The used gauge lets an operator alert before refusals begin)', async () => {
      const h = s.h;
      // Two owners whose providers carry one display name: one series, the sum of both.
      const a = await s.tenant('used-sum');
      const b = await s.tenant('used-sum');
      const oaiName = await providerName(h, a, 'oai');
      const antName = await providerName(h, a, 'ant');
      expect(await providerName(h, b, 'oai')).toBe(oaiName);
      expect(await s.used(oaiName, 'queued_tokens')).toBeNull();

      const ja = await liveJob(h, s.server, a, 'used-a', {
        shape: 'oai',
        content: 'a'.repeat(400),
      });
      const jb = await liveJob(h, s.server, b, 'used-b', {
        shape: 'oai',
        content: 'b'.repeat(900),
      });
      const jc = await liveJob(h, s.server, a, 'used-c', { shape: 'ant' });
      expect(ja.job.estimatedInputTokens).toBeGreaterThan(0);
      expect(jb.job.estimatedInputTokens).toBeGreaterThan(ja.job.estimatedInputTokens);

      await healThroughLane(h);
      expect(await s.used(oaiName, 'queued_tokens')).toBe(
        ja.job.estimatedInputTokens + jb.job.estimatedInputTokens,
      );
      expect(await s.used(antName, 'queued_requests')).toBe(jc.job.itemCount);

      // The jobs end and release their holds; the next heal reports the provider at zero, not at
      // its last figure and not as a series that vanished.
      await succeed(h, a, ja.job.id);
      await succeed(h, b, jb.job.id);
      await succeed(h, a, jc.job.id);
      await healThroughLane(h);
      expect(await s.used(oaiName, 'queued_tokens')).toBe(0);
      expect(await s.used(antName, 'queued_requests')).toBe(0);
    }, 90_000);

    it('puts no identifier in any admission label or help text, after traffic from two owners (No admission label carries an identifier)', async () => {
      const h = s.h;
      const a = await s.tenant('labels-a');
      const b = await s.tenant('labels-b');
      const am = await s.modelOn(a, 'oai', 'labels-a');
      const bm = await s.modelOn(b, 'ant', 'labels-b');
      const aj = await liveJob(h, s.server, a, 'labels-a-live', { shape: 'oai' });
      await hold(h, a, 'oai', { n: CREATES - 1 });
      expectLimit(await s.post(a, doc(am.model, [item('a')])));
      expect((await s.post(b, doc(bm.model, [item('b')]))).status).toBe(202);
      const restore = swapCounterConnection(h, s.dead());
      try {
        expect((await s.post(b, doc(bm.model, [item('c')]))).status).toBe(202);
      } finally {
        restore();
      }
      await healThroughLane(h);

      const lines = (await h.metrics.metricsText())
        .split('\n')
        .filter((l) => l.includes('polyrouter_batch_admission'));
      expect(lines.length).toBeGreaterThan(0);
      const allowed: Record<string, readonly string[]> = {
        polyrouter_batch_admission_total: ['provider', 'outcome'],
        polyrouter_batch_admission_refusals_total: ['provider', 'dimension'],
        polyrouter_batch_admission_used: ['provider', 'dimension'],
      };
      const outcomes = ['admitted', 'refused', 'unavailable'];
      const dimensions = [
        'creates',
        'requests',
        'concurrent_jobs',
        'queued_requests',
        'queued_tokens',
      ];
      let samples = 0;
      for (const line of lines) {
        const sample = /^(polyrouter_batch_admission\w*)\{([^}]*)\}\s/.exec(line);
        if (sample === null) continue; // HELP and TYPE lines carry no label
        samples += 1;
        const labels = Object.fromEntries(
          [...sample[2]!.matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], m[2]]),
        ) as Record<string, string>;
        expect(Object.keys(labels).sort()).toEqual([...allowed[sample[1]!]!].sort());
        // A provider label is a display name: never an id, never a key.
        expect(labels['provider']).toMatch(/^[a-z]+-[\w-]+$/);
        expect(labels['provider']).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
        if (labels['outcome'] !== undefined) expect(outcomes).toContain(labels['outcome']);
        if (labels['dimension'] !== undefined) expect(dimensions).toContain(labels['dimension']);
      }
      expect(samples).toBeGreaterThan(0);
      const joined = lines.join('\n');
      for (const id of [
        a.userId,
        b.userId,
        a.agentId,
        a.providers!.oai,
        b.providers!.ant,
        aj.job.id,
        aj.tier.modelId,
        a.key,
        b.key,
      ]) {
        expect(joined).not.toContain(id);
      }
      expect(joined).not.toContain('batch:adm');
    }, 90_000);
  });
});

// =====================================================================================================
describe('the knobs with no variable set (add-batch-admission-limits task 10.3, configuration)', () => {
  const s = boot({}, { clear: true });

  it('holds every stated default, and the four unverified caps are off (Every admission knob has a stated default; Unverified limits default to off)', () => {
    expect(s.rt()).toEqual({
      enabled: true,
      retryAfterS: 10,
      redisTimeoutMs: 1_000,
      healIntervalMs: 60_000,
      caps: {
        BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: 1_800,
        BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: 0,
        BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: 900,
        BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: 180_000,
        BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: 0,
        BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES: 0,
        BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS: 0,
      },
    });
    const own = (s.h.admission as unknown as { conn: { options: Record<string, unknown> } }).conn;
    expect(own.options['commandTimeout']).toBe(1_000);
  });

  it('enforces the OpenAI default of 1 800 creates an hour: the 1 800th is admitted and the 1 801st refused (Every admission knob has a stated default)', async () => {
    const h = s.h;
    const t = await s.tenant('dflt-creates');
    const { model } = await s.modelOn(t, 'oai', 'dflt-creates');
    const key = keysFor(t, 'oai').creates;
    await fillWindow(h, key, 1_799);
    expect((await s.post(t, doc(model, [item('a')]))).status).toBe(202);
    expect(await eventsOf(h.redis, key)).toBe(1_800);
    expectLimit(await s.post(t, doc(model, [item('b')])));
    expect(await eventsOf(h.redis, key)).toBe(1_800);
  });

  it('enforces the Anthropic defaults: 900 requests a minute, and 180 000 queued with a ten second delay on a gauge refusal (Every admission knob has a stated default)', async () => {
    const h = s.h;

    // The queue: held at exactly the cap, then one more request is one too many.
    const queue = await s.tenant('dflt-queue');
    const q = await s.modelOn(queue, 'ant', 'dflt-queue');
    await hold(h, queue, 'ant', { itemCount: 180_000 });
    const refused = await s.post(queue, doc(q.model, [item('a')]));
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBe('10');
    expect(refused.headers['x-should-retry']).toBe('true');

    // The window: the 900th call in a minute is admitted, the 901st is not.
    const window = await s.tenant('dflt-window');
    const w = await s.modelOn(window, 'ant', 'dflt-window');
    const key = keysFor(window, 'ant').requests;
    await fillWindow(h, key, 899);
    expect((await s.post(window, doc(w.model, [item('a')]))).status).toBe(202);
    expect(await eventsOf(h.redis, key)).toBe(900);
    const over = await s.post(window, doc(w.model, [item('b')]));
    expect(over.status).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(over.headers['retry-after'])).toBeLessThanOrEqual(60);
  });

  it('enforces nothing for the four unverified caps: OpenRouter has no counter at all, and an OpenAI submission leaves no token gauge (Unverified limits default to off)', async () => {
    const h = s.h;
    const t = await s.tenant('dflt-off');
    const or = await s.modelOn(t, 'or', 'dflt-off');
    const oai = await s.modelOn(t, 'oai', 'dflt-off');
    const orName = await providerName(h, t, 'or');
    for (let i = 0; i < 5; i += 1) {
      expect(
        (
          await s.post(
            t,
            doc(
              or.model,
              Array.from({ length: 20 }, (_, n) => item(`c${String(n)}`)),
            ),
          )
        ).status,
      ).toBe(202);
    }
    expect(
      (
        await s.post(
          t,
          doc(oai.model, [
            {
              custom_id: 'a',
              body: { messages: [{ role: 'user', content: 'x'.repeat(40_000) }], max_tokens: 8 },
            },
          ]),
        )
      ).status,
    ).toBe(202);
    // Only the OpenAI creates window was written: no key of the OpenRouter provider, and no
    // OpenAI queued-token gauge.
    expect(await ownerKeys(h.redis, t.userId)).toEqual([keysFor(t, 'oai').creates]);
    expect(await s.admission(orName)).toEqual({ admitted: 0, refused: 0, unavailable: 0 });
  });
});

// =====================================================================================================
describe('the gate switched off (add-batch-admission-limits task 10.3, configuration)', () => {
  const s = boot({
    BATCH_ADMISSION_ENABLED: 'false',
    BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '2',
    BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '5',
  });

  it('runs nothing in the capability: caps that would refuse are not enforced and no counter, key or series exists (Only the word false turns the gate off)', async () => {
    const h = s.h;
    expect(s.rt().enabled).toBe(false);
    expect((h.admission as unknown as { conn: unknown }).conn).toBeNull();
    const t = await s.tenant('off-runs-nothing');
    const oai = await s.modelOn(t, 'oai', 'off-oai');
    const ant = await s.modelOn(t, 'ant', 'off-ant');
    const oaiName = await providerName(h, t, 'oai');
    const antName = await providerName(h, t, 'ant');

    // Four creates against a cap of two, on each entry point; ten requests against a queue of five.
    for (let i = 0; i < 2; i += 1) {
      expect((await s.post(t, doc(oai.model, [item(`a${String(i)}`)]))).status).toBe(202);
      const res = await s.call(t, 'openai', s.fresh('openai', oai.tier), SUBMISSION_HOLD).done;
      await s.proceeded(t, res, 2 * (i + 1));
    }
    const many = Array.from({ length: 10 }, (_, n) => item(`c${String(n)}`));
    expect((await s.post(t, doc(ant.model, many))).status).toBe(202);

    // A job that ends releases nothing and counts nothing.
    const live = await liveJob(h, s.server, t, 'off-live', { shape: 'ant' });
    await succeed(h, t, live.job.id);

    expect(await ownerKeys(h.redis, t.userId)).toEqual([]);
    for (const name of [oaiName, antName]) {
      expect(await s.admission(name)).toEqual({ admitted: 0, refused: 0, unavailable: 0 });
      expect(await s.refusals(name, 'creates')).toBe(0);
    }
    expect(
      (await h.metrics.metricsText())
        .split('\n')
        .filter((l) => /^polyrouter_batch_admission\w*\{/.test(l)),
    ).toEqual([]);
  }, 90_000);

  it('runs no heal: the lane reads no job row and touches no key (The heal runs without any bridged job and stops when admission is off)', async () => {
    const h = s.h;
    const t = await s.tenant('off-no-heal');
    // A hold an enabled heal would remove, being unbacked and past its grace.
    const key = keysFor(t, 'ant').queued_requests!;
    await h.redis.hset(key, 'ghost-job', '5:1000', '__t', '5');
    const rows = jest.spyOn(h.maintenance.batchJobs, 'admissionHolds');
    const heal = jest.spyOn(h.admission!, 'heal');
    await healThroughLane(h);
    await healThroughLane(h);
    expect(rows).not.toHaveBeenCalled();
    expect(heal).not.toHaveBeenCalled();
    expect(await h.redis.hgetall(key)).toEqual({ 'ghost-job': '5:1000', __t: '5' });
  });
});
