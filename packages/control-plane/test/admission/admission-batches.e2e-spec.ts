// add-batch-admission-limits task 10.2 (Phase B), over HTTP against the real batch surface
// (Postgres, Redis, a stub upstream) wired as production wires it, including the REAL admission
// gate on its own dedicated connection: `POST /v1/batches` admitted by its own item count, the
// bridged walk across reserved entries, and the Anthropic count of every seam call after the
// create.
//
// Hygiene: the compose Redis is shared with every other suite and is NEVER flushed. Every case is
// its own tenant (so its own owner id, so its own counters), and `afterAll` deletes only the
// admission keys of the owners this file created.
//
// Caps (set before the harness resolves its runtime): OpenAI `creates` 10 an hour, Anthropic
// `requests` 20 a minute and `queued_requests` 180 000 (its default, spelled out), and a gauge
// refusal's `Retry-After` of 7 s.
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  BATCH_ADMISSION_RUNTIME,
  type AdmissionRuntime,
} from '../../src/admission/admission.config';
import { BATCH_CONFIG, SUBMITTING_GRACE_MS, type BatchConfig } from '../../src/batch/batch.config';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { BRIDGE_MAP } from '../../src/proxy/proxy-errors';
import { completeStubBatch } from '../proxy/stub-upstream';
import {
  HEARTBEAT,
  createBatchHarness,
  doc,
  item,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import { REFUSALS, resetOpenAiStub, sampleOf } from '../batch/upstream-support';
import { untilTerminal } from '../bridge/delivery-support';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  addTier,
  backdate,
  bridgeTenant,
  captureLogs,
  eventually,
  jobOf,
  jobsOf,
  rawCall,
  stubOf,
  sweepAll,
  wire,
  type Protocol,
  type ProviderShape,
  type RawCall,
  type RawResponse,
} from '../bridge/support';
import {
  addWalkTier,
  attemptNo,
  failItem,
  heldCall,
  quickWaiters,
  succeed,
} from '../bridge/walk-support';
import {
  deleteOwnerKeys,
  eventsOf,
  hold,
  holdsOf,
  keysFor,
  ownerKeys,
  providerName,
  silentCounter,
  swapCounterConnection,
  totalOf,
} from './support';

/** The fixed text of the refusal, spelled out: a reworded message must fail here. */
const LIMIT_MESSAGE =
  "the provider's batch capacity for this request is not available right now; retry after the indicated delay";

/** The caps this suite sets. */
const CREATES = 10;
const ANT_REQUESTS = 20;
const ANT_QUEUED = 180_000;
const GAUGE_RETRY_S = 7;
const ENV: Readonly<Record<string, string>> = {
  BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: String(CREATES),
  BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: String(ANT_REQUESTS),
  BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: String(ANT_QUEUED),
  BATCH_ADMISSION_RETRY_AFTER_S: String(GAUGE_RETRY_S),
};

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const ENDPOINTS = ['/v1/chat/completions', '/v1/messages'] as const;

/** A document of `n` one-message items, built as text so a hundred thousand of them stay cheap. */
function bigDoc(model: string, n: number, endpoint: string = ENDPOINTS[0]): string {
  const parts: string[] = [];
  for (let i = 0; i < n; i += 1) {
    parts.push(
      `{"custom_id":"c${String(i)}","body":{"messages":[{"role":"user","content":"x"}],"max_tokens":8}}`,
    );
  }
  return `{"endpoint":"${endpoint}","model":"${model}","requests":[${parts.join(',')}]}`;
}

/** The headers a response carries that are not about this call alone. */
const VOLATILE = new Set([
  'date',
  'etag',
  'content-length',
  'connection',
  'keep-alive',
  'x-request-id',
  'x-ratelimit-reset',
]);

/** A response reduced to what a client sees of its shape: status, the header names it carries and
 * the key names of its body, so two responses of one route compare equal whatever their ids. */
interface Shape {
  readonly status: number;
  readonly headers: readonly string[];
  readonly keys: readonly string[];
}
const shapeOf = (res: request.Response): Shape => ({
  status: res.status,
  headers: Object.keys(res.headers)
    .filter((n) => !VOLATILE.has(n))
    .sort(),
  keys: Object.keys((res.body ?? {}) as Record<string, unknown>).sort(),
});

/** The shapes the unchanged routes had in the first describe, for the second to compare with. */
const reference: { surface?: Record<string, Shape> } = {};

describe('provider admission of /v1/batches, the walk and the Anthropic count (add-batch-admission-limits task 10.2)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  const savedEnv = new Map<string, string | undefined>();
  const saved = { maxItems: 0, maxBodyBytes: 0, wakePollMs: 0 };

  const cfg = (): Mutable<BatchConfig> =>
    h.app.get<BatchConfig>(BATCH_CONFIG) as Mutable<BatchConfig>;
  const bridgeRt = (): Mutable<BridgeRuntime> => h.app.get<BridgeRuntime>(BRIDGE_RUNTIME);
  const admissionRt = (): { caps: Record<string, number> } =>
    h.app.get<AdmissionRuntime>(BATCH_ADMISSION_RUNTIME) as unknown as {
      caps: Record<string, number>;
    };

  beforeAll(async () => {
    for (const [name, value] of Object.entries(ENV)) {
      savedEnv.set(name, process.env[name]);
      process.env[name] = value;
    }
    h = await createBatchHarness({
      withBridge: true,
      withPoller: true,
      withUpstream: true,
      withAdmission: true,
    });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    saved.maxItems = cfg().maxItems;
    saved.maxBodyBytes = cfg().maxBodyBytes;
    saved.wakePollMs = bridgeRt().wakePollMs;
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
    h.stub.batchStatusFault = null;
    resetOpenAiStub(h);
    cfg().maxItems = saved.maxItems;
    cfg().maxBodyBytes = saved.maxBodyBytes;
    bridgeRt().wakePollMs = saved.wakePollMs;
    (h.app.get<BatchConfig>(BATCH_CONFIG) as { enabled: boolean }).enabled = true;
    jest.restoreAllMocks();
  });

  const tenant = (
    label: string,
    opts: { budget?: { amount: number } | null } = {},
  ): Promise<Tenant> => bridgeTenant(h, userIds, label, opts);

  let counter = 0;
  const fresh = (protocol: Protocol, tier: string) =>
    wire(protocol, tier, {
      messages: [{ role: 'user', content: `batches admission ${String((counter += 1))}` }],
    });

  /** One bridged call over a real socket (a held answer can be read as it arrives). */
  const call = (
    t: Tenant,
    protocol: Protocol,
    body: Record<string, unknown>,
    headers: Record<string, string> = { 'x-polyrouter-bridge-hold': '15' },
  ): RawCall => {
    void h.redis.set(HEARTBEAT, String(Date.now()));
    const c = rawCall(server, t, protocol, body, headers);
    open.push(c);
    return c;
  };

  /** `POST /v1/batches` with a raw body, as the agent. */
  const post = (t: Tenant, body: string): request.Test =>
    request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${t.key}`)
      .set('Content-Type', 'application/json')
      .send(body);

  /** A model of a provider shape, with its tier, so a `/v1/batches` document can name it. */
  const modelOn = async (t: Tenant, shape: ProviderShape, label: string): Promise<string> => {
    const model = `${label}-${shape}-model`;
    await addTier(h, t, { tier: `t-${label}-${shape}`, shape, model });
    return model;
  };

  /** The refusal, in the client's own envelope, with its headers and no batch id. */
  function expectLimit(
    res: request.Response | RawResponse,
    envelope: 'openai' | 'anthropic',
    retryAfterS?: number,
    batchId?: string,
  ): void {
    const body = 'body' in res ? res.body : (JSON.parse(res.text) as unknown);
    expect(res.status).toBe(429);
    expect(body).toEqual(
      envelope === 'openai'
        ? {
            error: {
              message: LIMIT_MESSAGE,
              type: 'rate_limit_error',
              code: 'batch_provider_limit',
            },
          }
        : { type: 'error', error: { type: 'rate_limit_error', message: LIMIT_MESSAGE } },
    );
    expect(res.headers['x-should-retry']).toBe('true');
    const after = Number(res.headers['retry-after']);
    expect(Number.isInteger(after)).toBe(true);
    expect(after).toBeGreaterThanOrEqual(1);
    expect(after).toBeLessThanOrEqual(60);
    if (retryAfterS !== undefined) expect(after).toBe(retryAfterS);
    // A refusal of NEW work names no job; a refused hop is answered to a waiter bound to its turn.
    expect(res.headers['x-polyrouter-batch-id']).toBe(batchId);
  }

  const spend = async (t: Tenant): Promise<number> =>
    (await h.port.requestLogs.list(t.principal)).length;

  /** Everything a refused submission must leave exactly as it found it. */
  const footprint = async (t: Tenant) => ({
    jobs: (await jobsOf(h, t)).length,
    logs: await spend(t),
    creates: h.stub.creates.length,
    requests: h.stub.requests.length,
  });

  /** Every `polyrouter_bridge_requests_total` outcome, summed over its other labels. */
  const bridgeSeries = async (): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const line of (await h.metrics.metricsText()).split('\n')) {
      const m = /^polyrouter_bridge_requests_total\{[^}]*outcome="([^"]+)"[^}]*\}\s+(\S+)$/.exec(
        line,
      );
      if (m !== null) out[m[1]!] = (out[m[1]!] ?? 0) + Number(m[2]);
    }
    return out;
  };

  const admissionSeries = async (provider: string, outcome: string): Promise<number> =>
    sampleOf(await h.metrics.metricsText(), 'polyrouter_batch_admission_total', {
      provider,
      outcome,
    });

  // ---------------------------------------------------------------------- /v1/batches
  describe('POST /v1/batches', () => {
    it('is admitted by its own item count: a 100 000-item Anthropic batch is admitted with the queue at 80 000 and refused at 80 001, nothing written (A batch is admitted by its own item count)', async () => {
      // The harness's item limits are raised for this case alone.
      cfg().maxItems = 100_000;
      cfg().maxBodyBytes = 64 * 1024 * 1024;

      const fits = await tenant('big-fits');
      const fitsModel = await modelOn(fits, 'ant', 'big-fits');
      const fitsKeys = keysFor(fits, 'ant');
      await hold(h, fits, 'ant', { itemCount: 80_000 });
      expect(await totalOf(h.redis, fitsKeys.queued_requests)).toBe(80_000);
      const admitted = await post(fits, bigDoc(fitsModel, 100_000));
      expect(admitted.status).toBe(202);
      // 80 000 plus 100 000 is exactly the cap: the job's own item count is what it holds.
      expect(await totalOf(h.redis, fitsKeys.queued_requests)).toBe(ANT_QUEUED);
      expect(await holdsOf(h.redis, fitsKeys.queued_requests)).toContain(admitted.body.id);
      const row = await jobOf(h, fits, admitted.body.id as string);
      expect(row.itemCount).toBe(100_000);

      const full = await tenant('big-full');
      const fullModel = await modelOn(full, 'ant', 'big-full');
      const fullKeys = keysFor(full, 'ant');
      await hold(h, full, 'ant', { itemCount: 80_001 });
      const before = await footprint(full);
      const events = await eventsOf(h.redis, fullKeys.requests);
      const refused = await post(full, bigDoc(fullModel, 100_000));
      // The gauge is what refuses, so the delay is the configured one, never a window's.
      expectLimit(refused, 'openai', GAUGE_RETRY_S);
      expect(await footprint(full)).toEqual(before);
      expect(await totalOf(h.redis, fullKeys.queued_requests)).toBe(80_001);
      // Atomic: the window event the same call would have added was never written either.
      expect(await eventsOf(h.redis, fullKeys.requests)).toBe(events);
    }, 120_000);

    it.each([
      ['/v1/chat/completions', 'openai'],
      ['/v1/messages', 'anthropic'],
    ] as const)(
      'renders the refusal in the batch’s own endpoint protocol: %s (The refusal renders in the batch’s endpoint protocol)',
      async (endpoint, envelope) => {
        const t = await tenant(`render-${envelope}`);
        const model = await modelOn(t, 'oai', `render-${envelope}`);
        await hold(h, t, 'oai', { n: CREATES });
        const before = await footprint(t);
        const res = await post(t, doc(model, [item('a')], { endpoint }));
        expectLimit(res, envelope);
        // The Anthropic envelope has no code to carry, and the body names nothing of the provider.
        if (envelope === 'anthropic') expect(res.body.error).not.toHaveProperty('code');
        expect(JSON.stringify(res.body)).not.toMatch(/openai|creates|queued|\d/);
        expect(await footprint(t)).toEqual(before);
      },
    );

    it('answers a gauge refusal with the configured delay in both endpoint protocols', async () => {
      const t = await tenant('render-gauge');
      const model = await modelOn(t, 'ant', 'render-gauge');
      await hold(h, t, 'ant', { itemCount: ANT_QUEUED });
      for (const [endpoint, envelope] of [
        ['/v1/chat/completions', 'openai'],
        ['/v1/messages', 'anthropic'],
      ] as const) {
        expectLimit(await post(t, doc(model, [item('a')], { endpoint })), envelope, GAUGE_RETRY_S);
      }
    });

    it('leaves every other response as it was: an admitted batch, a cap-less family and the read, results and cancel routes answer alike (Every other response is unchanged)', async () => {
      // OpenRouter has no cap by default, so its gate is inert; OpenAI and Anthropic are admitted.
      const exercise = async (shape: ProviderShape): Promise<Record<string, Shape>> => {
        const t = await tenant(`surface-${shape}`);
        const model = await modelOn(t, shape, `surface-${shape}`);
        const created = await post(t, doc(model, [item('a'), item('b')]));
        const id = created.body.id as string;
        const auth = { Authorization: `Bearer ${t.key}` };
        const surface: Record<string, Shape> = {
          create: shapeOf(created),
          read: shapeOf(await request(server).get(`/v1/batches/${id}`).set(auth)),
          list: shapeOf(await request(server).get('/v1/batches').set(auth)),
          results: shapeOf(await request(server).get(`/v1/batches/${id}/results`).set(auth)),
          cancel: shapeOf(await request(server).post(`/v1/batches/${id}/cancel`).set(auth)),
          malformed: shapeOf(await post(t, '{"endpoint":')),
          unknown: shapeOf(await post(t, doc('no-such-model', [item('a')]))),
        };
        expect(surface['create']!.status).toBe(202);
        return surface;
      };
      const or = await exercise('or');
      const oai = await exercise('oai');
      const ant = await exercise('ant');
      expect(oai).toEqual(or);
      expect(ant).toEqual(or);
      reference.surface = or;
    }, 60_000);

    it('reads no counter and takes no slot for a malformed, over-limit, text-only-violating or unroutable body (Ingress failures consume no slot)', async () => {
      const t = await tenant('ingress');
      const oai = await modelOn(t, 'oai', 'ingress');
      const or = await modelOn(t, 'or', 'ingress');
      await hold(h, t, 'oai', { n: CREATES });
      const counters = await ownerKeys(h.redis, t.userId);
      const before = await footprint(t);
      const admit = jest.spyOn(h.admission!, 'admit');
      const commands = jest.spyOn(
        (h.admission as unknown as { conn: { sendCommand: () => unknown } }).conn,
        'sendCommand',
      );
      const IMAGE = {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
        ],
      };
      const cases: Array<[string, string]> = [
        ['malformed', '{"endpoint":"/v1/chat/completions","model":"x","requests":['],
        [
          'over the item limit',
          doc(
            oai,
            Array.from({ length: saved.maxItems + 1 }, (_, i) => item(`i${String(i)}`)),
          ),
        ],
        [
          'requests before the model',
          `{"endpoint":"/v1/chat/completions","requests":[],"model":"${oai}"}`,
        ],
        ['an image for a text-only seam', doc(or, [item('img', { messages: [IMAGE] })])],
        ['an unroutable model', doc('no-such-model', [item('a')])],
        ['the auto model', doc('auto', [item('a')])],
      ];
      for (const [what, body] of cases) {
        const res = await post(t, body);
        expect([what, res.status >= 400 && res.status < 500]).toEqual([what, true]);
        expect(JSON.stringify(res.body)).not.toContain(LIMIT_MESSAGE);
      }
      expect(admit).not.toHaveBeenCalled();
      expect(commands).not.toHaveBeenCalled();
      expect(await ownerKeys(h.redis, t.userId)).toEqual(counters);
      expect(await footprint(t)).toEqual(before);
    });

    it('reserves against the same counters as the bridge on one provider row (One call site serves both entry points)', async () => {
      const t = await tenant('shared');
      const bridged = await addTier(h, t, {
        tier: 't-shared',
        shape: 'oai',
        model: 'shared-bridged',
      });
      const batched = await modelOn(t, 'oai', 'shared-batch');
      const keys = keysFor(t, 'oai');

      const first = await call(t, 'openai', fresh('openai', bridged.tier), SUBMISSION_HOLD).done;
      expect(first.status).toBe(429);
      expect(await eventsOf(h.redis, keys.creates)).toBe(1);
      expect((await post(t, doc(batched, [item('a')]))).status).toBe(202);
      // One counter: the bridge's event and the batch's are both in it.
      expect(await eventsOf(h.redis, keys.creates)).toBe(2);

      await hold(h, t, 'oai', { n: CREATES - 2 });
      // At the cap, both entry points are refused by the same window.
      expectLimit(await post(t, doc(batched, [item('b')])), 'openai');
      const refusedBridge = await call(t, 'openai', fresh('openai', bridged.tier)).done;
      expectLimit(refusedBridge, 'openai');
      expect(await eventsOf(h.redis, keys.creates)).toBe(CREATES);
    });

    it('changes no bridge series when a /v1/batches submission is refused (the /v1/batches half of A bridged refusal is a capacity event)', async () => {
      const t = await tenant('no-bridge-series');
      const model = await modelOn(t, 'oai', 'no-bridge-series');
      const provider = await providerName(h, t, 'oai');
      await hold(h, t, 'oai', { n: CREATES });
      const bridgeBefore = await bridgeSeries();
      const refusedBefore = await admissionSeries(provider, 'refused');
      expectLimit(await post(t, doc(model, [item('a')])), 'openai');
      expect(await bridgeSeries()).toEqual(bridgeBefore);
      // It is still counted as an admission outcome, which is where a refusal is told.
      expect(await admissionSeries(provider, 'refused')).toBe(refusedBefore + 1);
    });
  });

  // ---------------------------------------------------------------------- the walk
  describe('the walk across reserved entries', () => {
    it.each(PROTOCOLS)(
      'refuses a tier whose first entry is at its cap, with no second submission and no claim (A tier whose first entry is at its cap refuses the turn) (%s)',
      async (protocol) => {
        const t = await tenant(`walk-cap-${protocol}`);
        const walk = await addWalkTier(h, t, `capped-${protocol}`, [
          { shape: 'oai' },
          { shape: 'ant' },
        ]);
        await hold(h, t, 'oai', { n: CREATES });
        const before = await footprint(t);
        const counters = await ownerKeys(h.redis, t.userId);
        const res = await call(t, protocol, fresh(protocol, walk.tier)).done;
        expectLimit(res, protocol);
        // The second entry is serviceable, and it was never tried: a cap does not pass an entry over.
        expect(await footprint(t)).toEqual(before);
        expect(await ownerKeys(h.redis, t.userId)).toEqual(counters);
        expect(await eventsOf(h.redis, keysFor(t, 'ant').requests)).toBe(0);
        expect(
          (
            await h.pool.query(
              'SELECT count(*)::int AS n FROM batch_job WHERE owner_user_id = $1 AND bridge_key IS NOT NULL',
              [t.userId],
            )
          ).rows[0].n,
        ).toBe(0);
      },
    );

    it('admits a fallback under the second provider’s own counters when an admitted first attempt fails (A fallback after an admitted attempt is unchanged)', async () => {
      const t = await tenant('walk-admit');
      const walk = await addWalkTier(h, t, 'walkadmit', [
        { shape: 'oai', marker: 'create529' },
        { shape: 'ant' },
      ]);
      const admit = jest.spyOn(h.admission!, 'admit');
      const first = heldCall(server, t, walk.tier, { content: 'walk admitted' });
      open.push(first);
      const b = await attemptNo(h, t, 2);
      expect(admit.mock.calls.map((c) => c[0].providerId)).toEqual([
        walk.entries[0]!.providerId,
        walk.entries[1]!.providerId,
      ]);
      // The rejected create keeps its window event on the first provider; the second one holds its own.
      expect(await eventsOf(h.redis, keysFor(t, 'oai').creates)).toBe(1);
      expect(await eventsOf(h.redis, keysFor(t, 'ant').requests)).toBe(1);
      expect(await holdsOf(h.redis, keysFor(t, 'ant').queued_requests)).toEqual([b.id]);
      await succeed(h, t, b.id);
      const res = await first.done;
      expect(res.status).toBe(200);
    }, 60_000);

    it.each(PROTOCOLS)(
      'leaves the head hop-due and answers the typed error with the turn’s first job when a hop is refused, and the retry hops once there is room (A refused hop leaves the head hop-due and the turn alive) (%s)',
      async (protocol) => {
        const t = await tenant(`walk-hop-${protocol}`);
        const walk = await addWalkTier(h, t, `hop${protocol}`, [{ shape: 'or' }, { shape: 'oai' }]);
        await hold(h, t, 'oai', { n: CREATES });
        const content = `refused hop ${protocol}`;
        const first = heldCall(server, t, walk.tier, { protocol, content });
        open.push(first);
        const a = await attemptNo(h, t, 1);
        // The first entry's job ends; the walk goes to the second entry, which is at its cap.
        await failItem(h, t, a.id, 429);
        const refused = await first.done;
        // It names the turn's first job, and is not the bridge's own failure.
        expectLimit(refused, protocol, undefined, a.id);
        expect(refused.text).not.toContain(BRIDGE_MAP.batch_failed.message);
        expect(h.bridgeFailures.filter((f) => f.ownerUserId === t.userId)).toEqual([]);
        // The head stays hop-due with its claim open, and nothing else was written.
        const head = await jobOf(h, t, a.id);
        // (The job ended `completed`: its one item is what failed.)
        expect(head.status).toBe('completed');
        expect(head.bridgeHopDueAt).not.toBeNull();
        expect(head.bridgeClosedAt).toBeNull();
        expect(await jobsOf(h, t)).toHaveLength(1);
        expect(await eventsOf(h.redis, keysFor(t, 'oai').creates)).toBe(CREATES);

        // Room opens, and the same request's retry takes the hop the turn was owed.
        await h.redis.del(keysFor(t, 'oai').creates);
        const retry = heldCall(server, t, walk.tier, { protocol, content });
        open.push(retry);
        const b = await attemptNo(h, t, 2);
        expect(b.bridgeEntryPosition).toBe(1);
        expect(await eventsOf(h.redis, keysFor(t, 'oai').creates)).toBe(1);
        await succeed(h, t, b.id);
        const delivered = await retry.done;
        expect(delivered.status).toBe(200);
        expect(h.bridgeFailures.filter((f) => f.ownerUserId === t.userId)).toEqual([]);
      },
      60_000,
    );
  });

  // ---------------------------------------------------------------------- Anthropic's count
  describe('the Anthropic count of seam calls after the create', () => {
    const ANT_PATH = /\/v1\/messages\/batches/;
    /** Every Anthropic seam call the stub saw after `from` other than a create. */
    const seamCalls = (from: number): string[] =>
      h.stub.requests
        .slice(from)
        .filter((r) => {
          const path = r.path.split('?')[0]!;
          return ANT_PATH.test(path) && !(r.method === 'POST' && /\/batches$/.test(path));
        })
        .map((r) => `${r.method} ${r.path.split('?')[0]!.replace(/.*\/batches/, '/batches')}`);
    const opOf = (call: string): string =>
      /\/cancel$/.test(call)
        ? 'cancel'
        : /\/results$/.test(call)
          ? 'results'
          : /\/batches\/.+/.test(call)
            ? 'status'
            : 'list';

    /** A `/v1/batches` job on the Anthropic shape. */
    const antJob = async (t: Tenant, label: string): Promise<{ id: string; model: string }> => {
      const model = await modelOn(t, 'ant', label);
      const res = await post(t, doc(model, [item('a')]));
      expect(res.status).toBe(202);
      return { id: res.body.id as string, model };
    };

    it('counts each call once, never the create twice: a status, a results read, a list and a cancel (Each Anthropic seam call after the create is counted once)', async () => {
      const t = await tenant('count-each');
      const keys = keysFor(t, 'ant');
      const from = h.stub.requests.length;
      // J1 is polled and then cancelled; J2 completes and is read; J3's create was lost, so it is
      // reconciled by a list. Three creates, each one event by the gate and none by the seam.
      const j1 = await antJob(t, 'count-j1');
      expect(await eventsOf(h.redis, keys.requests)).toBe(1);
      await h.poller!.sweep();
      expect(
        (
          await request(server)
            .post(`/v1/batches/${j1.id}/cancel`)
            .set('Authorization', `Bearer ${t.key}`)
        ).status,
      ).toBeLessThan(300);
      const j2 = await antJob(t, 'count-j2');
      completeStubBatch(await stubOf(h, t, j2.id));
      await untilTerminal(h, t, j2.id);
      const lost = await addTier(h, t, {
        tier: 't-count-j3',
        shape: 'ant',
        model: 'count-j3-createlost',
      });
      const third = await call(t, 'openai', fresh('openai', lost.tier), SUBMISSION_HOLD).done;
      expect(third.status).toBe(429);
      const [j3] = (await jobsOf(h, t)).filter((j) => j.origin === 'bridge');
      await backdate(h, j3!.id, SUBMITTING_GRACE_MS + 30_000);
      await sweepAll(h);
      await sweepAll(h);

      const calls = seamCalls(from);
      const ops = new Set(calls.map(opOf));
      expect([...ops].sort()).toEqual(['cancel', 'list', 'results', 'status']);
      // Every call after a create is one event, and the three creates are one event each.
      await eventually(
        async () => (await eventsOf(h.redis, keys.requests)) === 3 + calls.length,
        `${String(3 + calls.length)} events`,
      );
      expect(await eventsOf(h.redis, keys.requests)).toBe(3 + calls.length);
    }, 90_000);

    it('records no event for an OpenAI or OpenRouter job, nor for an Anthropic provider whose cap is 0 (Only families that ask for it are counted)', async () => {
      const t = await tenant('count-none');
      // OpenAI: its create is the one event, and polling adds none.
      const oai = await modelOn(t, 'oai', 'count-none');
      const o = await post(t, doc(oai, [item('a')]));
      // OpenRouter has no cap, so no counter exists for it at all.
      const orModel = await modelOn(t, 'or', 'count-none');
      const r = await post(t, doc(orModel, [item('a')]));
      expect([o.status, r.status]).toEqual([202, 202]);
      const oaiKeys = keysFor(t, 'oai');
      await h.poller!.sweep();
      await h.poller!.sweep();
      expect(await eventsOf(h.redis, oaiKeys.creates)).toBe(1);
      expect(await ownerKeys(h.redis, t.userId)).toEqual([oaiKeys.creates]);

      // Anthropic with its `requests` cap at 0: the dimension is off, so polls note nothing (the
      // queue gauge, which has its own cap, still holds the job).
      const caps = admissionRt().caps;
      const cap = caps['BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE']!;
      caps['BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE'] = 0;
      try {
        const zero = await tenant('count-zero');
        await antJob(zero, 'count-zero');
        const from = h.stub.requests.length;
        await h.poller!.sweep();
        expect(seamCalls(from).length).toBeGreaterThan(0);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const zeroKeys = keysFor(zero, 'ant');
        expect(await h.redis.exists(zeroKeys.requests)).toBe(0);
        expect(await ownerKeys(h.redis, zero.userId)).toEqual([zeroKeys.queued_requests]);
      } finally {
        caps['BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE'] = cap;
      }
    });

    it('never delays a poll behind a full window: the poll is made, counted and advances the job (A full window never delays a poll)', async () => {
      const t = await tenant('count-full');
      const keys = keysFor(t, 'ant');
      const job = await antJob(t, 'count-full');
      // The window is at its cap, with the create's own event among them.
      await hold(h, t, 'ant', { n: ANT_REQUESTS - 1 });
      expect(await eventsOf(h.redis, keys.requests)).toBe(ANT_REQUESTS);
      completeStubBatch(await stubOf(h, t, job.id));
      const from = h.stub.requests.length;
      const ended = await untilTerminal(h, t, job.id);
      expect(ended.status).toBe('completed');
      const calls = seamCalls(from);
      expect(calls.length).toBeGreaterThanOrEqual(2);
      // The polls were counted past the cap, never refused by it.
      await eventually(
        async () => (await eventsOf(h.redis, keys.requests)) === ANT_REQUESTS + calls.length,
        'the polls to be counted',
      );
    });

    it('keeps the poll off the counter’s path: a counter that never answers leaves the poll at its usual speed (Counting is off the poll’s path)', async () => {
      const t = await tenant('count-slow');
      const job = await antJob(t, 'count-slow');
      const from = h.stub.requests.length;
      const silent = await silentCounter(8_000);
      const restore = swapCounterConnection(h, silent.client);
      try {
        // The job stays in progress, so these are plain status polls: a terminal job would also
        // release its holds on the same connection, which is bounded by the command timeout by
        // design and is not what this case measures.
        const started = Date.now();
        for (let i = 0; i < 3; i += 1) await h.poller!.sweep();
        const elapsed = Date.now() - started;
        const polled = seamCalls(from).filter((call) => opOf(call) === 'status').length;
        expect(polled).toBeGreaterThanOrEqual(3);
        expect((await jobOf(h, t, job.id)).status).not.toBe('completed');
        // Each note would take the whole 8 s command timeout to give up: none was waited for.
        expect(elapsed).toBeLessThan(4_000);
      } finally {
        restore();
        await silent.close();
      }
      // The live counter is back: the job still completes and its poll is counted again.
      completeStubBatch(await stubOf(h, t, job.id));
      const ended = await untilTerminal(h, t, job.id);
      expect(ended.status).toBe('completed');
    }, 60_000);

    it('logs a poll the provider refuses with a 429, counts it as a refusal and retries it on the next sweep (A poll the provider refuses is unchanged)', async () => {
      const t = await tenant('count-429');
      const provider = await providerName(h, t, 'ant');
      const keys = keysFor(t, 'ant');
      const job = await antJob(t, 'count-429');
      completeStubBatch(await stubOf(h, t, job.id));
      const logs = captureLogs();
      const text = await h.metrics.metricsText();
      const refusedBefore = sampleOf(text, REFUSALS, { provider, op: 'status' });
      const events = await eventsOf(h.redis, keys.requests);

      h.stub.batchStatusFault = 429;
      await h.poller!.sweep();
      expect(logs.text()).toMatch(new RegExp(`batch ${job.id} advance failed`));
      expect((await jobOf(h, t, job.id)).status).not.toBe('completed');
      expect(sampleOf(await h.metrics.metricsText(), REFUSALS, { provider, op: 'status' })).toBe(
        refusedBefore + 1,
      );
      // The call was made, so the gate counted it like any other.
      await eventually(
        async () => (await eventsOf(h.redis, keys.requests)) > events,
        'the refused poll to be counted',
      );

      // The fault clears, and the next sweep retries the poll and finishes the job.
      h.stub.batchStatusFault = null;
      const ended = await untilTerminal(h, t, job.id);
      expect(ended.status).toBe('completed');
    });
  });
});

// ---------------------------------------------------------------------------------------------
// With the gate off, nothing is counted or reserved, whatever the caps say, and the routes answer
// exactly as they did with the gate on.
describe('provider admission switched off for /v1/batches and the poll (add-batch-admission-limits task 10.2)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const savedEnv = new Map<string, string | undefined>();
  const OFF_ENV: Readonly<Record<string, string>> = {
    BATCH_ADMISSION_ENABLED: 'false',
    BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '2',
    BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '2',
  };

  beforeAll(async () => {
    for (const [name, value] of Object.entries(OFF_ENV)) {
      savedEnv.set(name, process.env[name]);
      process.env[name] = value;
    }
    h = await createBatchHarness({
      withBridge: true,
      withPoller: true,
      withUpstream: true,
      withAdmission: true,
    });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await deleteOwnerKeys(h.redis, userIds);
    await h.close(userIds);
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('counts no call and applies no cap, and every route answers as it did with the gate on (Every other response is unchanged, Only families that ask for it are counted)', async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    const t = await bridgeTenant(h, userIds, 'off-batches', {});
    const auth = { Authorization: `Bearer ${t.key}` };
    const submit = (model: string): request.Test =>
      request(server)
        .post('/v1/batches')
        .set(auth)
        .set('Content-Type', 'application/json')
        .send(doc(model, [item('a'), item('b')]));
    const surface: Record<string, Shape> = {};
    for (const shape of ['or', 'oai', 'ant'] as const) {
      // Four submissions against a cap of two: every one is accepted.
      let last: request.Response | undefined;
      for (let i = 0; i < 4; i += 1) {
        const model = `off-${shape}-${String(i)}-model`;
        await addTier(h, t, { tier: `t-off-${shape}-${String(i)}`, shape, model });
        last = await submit(model);
        expect(last.status).toBe(202);
      }
      const id = last!.body.id as string;
      surface['create'] = shapeOf(last!);
      surface['read'] = shapeOf(await request(server).get(`/v1/batches/${id}`).set(auth));
      surface['list'] = shapeOf(await request(server).get('/v1/batches').set(auth));
      surface['results'] = shapeOf(
        await request(server).get(`/v1/batches/${id}/results`).set(auth),
      );
      surface['cancel'] = shapeOf(await request(server).post(`/v1/batches/${id}/cancel`).set(auth));
      if (reference.surface !== undefined) {
        expect({
          create: surface['create'],
          read: surface['read'],
          list: surface['list'],
          results: surface['results'],
          cancel: surface['cancel'],
        }).toEqual({
          create: reference.surface['create'],
          read: reference.surface['read'],
          list: reference.surface['list'],
          results: reference.surface['results'],
          cancel: reference.surface['cancel'],
        });
      }
    }
    // The poll runs as ever, and notes nothing: there is no counter connection to note it on.
    expect((h.admission as unknown as { conn: unknown }).conn).toBeNull();
    await h.poller!.sweep();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await ownerKeys(h.redis, t.userId)).toEqual([]);
    expect(await h.metrics.metricsText()).not.toMatch(
      /polyrouter_batch_admission_total\{[^}]*-off-batches/,
    );
  }, 60_000);
});
