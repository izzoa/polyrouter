// add-bridge-cache-policy task 8.3 (design D3), over HTTP against the real batch surface
// (Postgres, Redis, a stub upstream): a `cache_control` layout the provider would reject only
// once the batch had ended is refused at once, on a keep and a one-hour tier alike, and leaves
// nothing behind. Every request is a `/v1/messages` one: only that intake carries markers.
//
// add-batch-admission-limits task 13.11 (design D17 "Never echoed"): the same refusal, and a job
// served for the same request, carrying `x-polyrouter-cache-ttl`, show nothing of its value.
import request from 'supertest';
import type { App } from 'supertest/types';
import { periodInfo } from '../../src/budgets/period';
import { BRIDGE_MAP } from '../../src/proxy/proxy-errors';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import { idOf } from './delivery-support';
import {
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  captureLogs,
  jobsOf,
  post,
  rawCall,
  settle,
  type BridgedTier,
} from './support';

const MESSAGE = BRIDGE_MAP.batch_item_invalid_cache_control.message;
const MARK = { type: 'ephemeral' } as const;
const HOUR = { type: 'ephemeral', ttl: '1h' } as const;
/** The opt-in header (add-batch-admission-limits D17), spelled out: a rename must fail here. */
const KEEP_HEADER = 'x-polyrouter-cache-ttl';
/** A value that reads as `keep` (any case) and cannot be mistaken for any other word, so a
 * response, a log line or a scrape that holds it can only have echoed the header. */
const NEEDLE = 'KeEp';
/** What a response that reported the lifetime it applied would say. */
const LIFETIME = /ttl|\b5m\b|\b1h\b|ephemeral|kept_by_request/i;

const block = (text: string, cache_control?: object) => ({
  type: 'text',
  text,
  ...(cache_control !== undefined ? { cache_control } : {}),
});

/** A Messages body whose one user turn is `content`; `tag` keeps each fingerprint its own. */
const body = (
  model: string,
  content: readonly object[],
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  model,
  max_tokens: 64,
  messages: [{ role: 'user', content }],
  ...over,
});

const marked = (tag: string, n: number) =>
  Array.from({ length: n }, (_, i) => block(`${tag} ${String(i)}`, MARK));

/** The four layouts the provider rejects. */
const VIOLATIONS: ReadonlyArray<
  readonly [string, (model: string, tag: string) => Record<string, unknown>]
> = [
  ['five block markers', (model, tag) => body(model, marked(tag, 5))],
  [
    'four block markers and a request-level one',
    (model, tag) => body(model, marked(tag, 4), { cache_control: MARK }),
  ],
  [
    'a five-minute marker before a one-hour one',
    (model, tag) =>
      body(model, [block(`${tag} a`, { ...MARK, ttl: '5m' }), block(`${tag} b`, HOUR)]),
  ],
  [
    'a request-level one-hour marker over a five-minute final block',
    (model, tag) => body(model, [block(`${tag} a`, MARK)], { cache_control: HOUR }),
  ],
];

describe('the cache-layout refusal over HTTP (add-bridge-cache-policy task 8.3)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  beforeEach(async () => {
    // A block budget is enforced only on a fresh heartbeat.
    await h.redis.set(HEARTBEAT, String(Date.now()));
  });

  /** A bridge-ready tenant under a `block` budget, so a reservation would show, with one
   * reserved Anthropic-shaped tier. */
  async function setup(label: string): Promise<{ t: Tenant; tier: BridgedTier }> {
    const t = await bridgeTenant(h, userIds, label, { budget: { amount: 100 } });
    const tier = await addTier(h, t, { tier: 'cache-ant', shape: 'ant', model: `${label}-claude` });
    return { t, tier };
  }

  async function setTtl(t: Tenant, key: string, bridgeCacheTtl: 'keep' | '1h'): Promise<void> {
    const row = (await h.port.tiers.list(t.principal)).find((x) => x.key === key)!;
    await h.port.tiers.update(t.principal, row.id, { bridgeCacheTtl });
  }

  const pendingOf = async (t: Tenant): Promise<number> =>
    (
      await h.counter.readWithPending([
        h.counter.key(
          t.userId,
          'global',
          'global',
          'month',
          periodInfo('month', new Date()).periodId,
          'notional',
        ),
      ])
    )[0]!.pending;

  /** Everything a refusal must leave exactly as it found it. */
  const footprint = async (t: Tenant) => ({
    jobs: (await jobsOf(h, t)).length,
    keys: (
      await h.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM batch_job WHERE owner_user_id = $1 AND bridge_key IS NOT NULL',
        [t.userId],
      )
    ).rows[0]!.n,
    pending: await pendingOf(t),
    logs: (await h.port.requestLogs.list(t.principal)).length,
    inflight: (await h.inflight!.list(t.principal)).items.length,
    creates: h.stub.batches.size,
    requests: h.stub.requests.length,
  });

  const ask = (t: Tenant, payload: object, headers: Record<string, string> = {}) =>
    post(server, t, 'anthropic', payload, { ...SUBMISSION_HOLD, ...headers });

  function expectRefused(res: request.Response): void {
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      type: 'error',
      error: { type: 'invalid_request_error', message: MESSAGE },
    });
    expect(res.headers['x-should-retry']).toBe('false');
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.headers['x-polyrouter-batch-id']).toBeUndefined();
  }

  const series = async (): Promise<Map<string, number>> =>
    new Map(
      (await h.metrics.metricsText())
        .split('\n')
        .filter((line) =>
          /^polyrouter_(bridge_requests|bridge_cache_policy|requests|upstream_requests)_total\{|^polyrouter_request_duration_seconds_count/.test(
            line,
          ),
        )
        .map((line) => {
          const at = line.lastIndexOf(' ');
          return [line.slice(0, at), Number(line.slice(at + 1))] as const;
        }),
    );

  /** The series that changed between two scrapes, with how far each moved. */
  const moved = (before: Map<string, number>, after: Map<string, number>) =>
    Object.fromEntries(
      [...after]
        .map(([name, value]) => [name, value - (before.get(name) ?? 0)] as const)
        .filter(([, delta]) => delta !== 0),
    );

  // "Too many breakpoints are refused in milliseconds"; "The check runs on a keep tier too";
  // "A refusal records nothing and is counted".
  it.each(['keep', '1h'] as const)(
    'refuses each layout on a %s tier, records nothing, and refuses a retry again',
    async (ttl) => {
      const { t, tier } = await setup(`layout-${ttl}`);
      await setTtl(t, tier.tier, ttl);
      for (const [label, make] of VIOLATIONS) {
        const before = await footprint(t);
        const payload = make(tier.tier, `${ttl} ${label}`);
        expectRefused(await ask(t, payload));
        expectRefused(await ask(t, payload));
        expect(await footprint(t)).toEqual(before);
        expect(before).toMatchObject({ jobs: 0, keys: 0, pending: 0, logs: 0 });
      }
      expect(h.waiters!.held).toBe(0);
    },
  );

  // "A streaming request is refused before any stream byte".
  it('answers a streaming request with the plain 400, no stream byte and no preamble', async () => {
    const { t, tier } = await setup('layout-stream');
    const before = await footprint(t);
    const res = await rawCall(
      server,
      t,
      'anthropic',
      body(tier.tier, marked('stream', 5), { stream: true }),
      { ...SUBMISSION_HOLD },
    ).done;
    expect(res.status).toBe(400);
    expect(String(res.headers['content-type'])).toMatch(/^application\/json/);
    expect(res.text).not.toMatch(/^(event|data|:)/m);
    expect(JSON.parse(res.text)).toEqual({
      type: 'error',
      error: { type: 'invalid_request_error', message: MESSAGE },
    });
    expect(res.headers['x-should-retry']).toBe('false');
    expect(await footprint(t)).toEqual(before);
  });

  // `observability` > "The refusal is counted in both series".
  it('counts one refusal once in each series, and in no synchronous request series', async () => {
    const { t, tier } = await setup('layout-count');
    const before = await series();
    expectRefused(await ask(t, body(tier.tier, marked('count', 5))));
    expect(moved(before, await series())).toEqual({
      'polyrouter_bridge_requests_total{outcome="refused"}': 1,
      'polyrouter_bridge_cache_policy_total{outcome="refused_layout"}': 1,
    });
  });

  // "Too many breakpoints are refused in milliseconds": the accepted side of the bound.
  it('accepts exactly four breakpoints, and three beside a request-level one, as jobs', async () => {
    const { t, tier } = await setup('layout-four');
    for (const [index, payload] of [
      body(tier.tier, marked('four', 4)),
      body(tier.tier, marked('three', 3), { cache_control: MARK }),
    ].entries()) {
      const res = await ask(t, payload);
      // Admitted and submitted: the job is still running when the one-second hold ends.
      expect(res.status).toBe(429);
      expect(res.headers['x-polyrouter-batch-id']).toBeDefined();
      expect(await jobsOf(h, t)).toHaveLength(index + 1);
    }
  });

  // "A walk skips an entry whose layout the provider would reject": a seam with no TTL lever
  // drops every marker, so there is nothing to refuse.
  it('does not refuse the same layout on an OpenAI-shaped tier', async () => {
    const t = await bridgeTenant(h, userIds, 'layout-oai', { budget: { amount: 100 } });
    const tier = await addTier(h, t, {
      tier: 'cache-oai',
      shape: 'oai',
      model: 'layout-oai-model',
    });
    const res = await ask(t, body(tier.tier, marked('oai', 5)));
    expect(res.status).toBe(429);
    expect(res.headers['x-polyrouter-batch-id']).toBeDefined();
    expect(await jobsOf(h, t)).toHaveLength(1);
  });
  /** A response's headers without the one that differs on every response by nature. */
  const stable = (headers: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(headers).filter(([name]) => name !== 'date'));

  // add-batch-admission-limits task 13.11, `bridge-cache-policy` > "The value is never echoed".
  it.each(['keep', '1h'] as const)(
    'refuses a request that carries the header with the response headers it has without it, and echoes the value nowhere, on a %s tier',
    async (ttl) => {
      const logs = captureLogs();
      const { t, tier } = await setup(`echo-${ttl}`);
      await setTtl(t, tier.tier, ttl);
      const payload = body(tier.tier, marked(`echo ${ttl}`, 5));
      const bare = await ask(t, payload);
      const headed = await ask(t, payload, { [KEEP_HEADER]: NEEDLE });
      expectRefused(bare);
      expectRefused(headed);

      // The two refusals are the same response, header for header and byte for byte.
      expect(stable(headed.headers)).toEqual(stable(bare.headers));
      expect(headed.text).toBe(bare.text);
      // The value is in no body, response header, captured log line or scrape, and no response
      // header borrows the request header's name.
      expect(JSON.stringify(headed.headers)).not.toContain(NEEDLE);
      expect(headed.text).not.toContain(NEEDLE);
      expect(
        Object.keys(headed.headers).filter((name) => name.startsWith('x-polyrouter-cache')),
      ).toEqual([]);
      expect(logs.text()).not.toContain(NEEDLE);
      expect(logs.text().toLowerCase()).not.toContain(KEEP_HEADER);
      expect(await h.metrics.metricsText()).not.toContain(NEEDLE);
    },
  );

  it('reports no applied lifetime in any response header or body when the request that carries the header is served as a job', async () => {
    const logs = captureLogs();
    const { t, tier } = await setup('echo-served');
    await setTtl(t, tier.tier, '1h');
    const bareBody = body(tier.tier, marked('served bare', 4));
    const headedBody = body(tier.tier, marked('served headed', 4));
    const names = (res: request.Response): string[] => Object.keys(stable(res.headers)).sort();

    // A new job, answered `batch_pending` after the hold: the same response either way.
    const bare = await ask(t, bareBody);
    const headed = await ask(t, headedBody, { [KEEP_HEADER]: NEEDLE });
    expect([bare.status, headed.status]).toEqual([429, 429]);
    expect(names(headed)).toEqual(names(bare));
    expect(Object.keys(headed.body as object).sort()).toEqual(
      Object.keys(bare.body as object).sort(),
    );

    // The result delivered on the retry: a success response, again the same shape.
    await settle(h, t, idOf(bare)!);
    await settle(h, t, idOf(headed)!);
    const bareDone = await ask(t, bareBody);
    const headedDone = await ask(t, headedBody, { [KEEP_HEADER]: NEEDLE });
    expect([bareDone.status, headedDone.status]).toEqual([200, 200]);
    expect(idOf(headedDone)).toBe(idOf(headed));
    expect(names(headedDone)).toEqual(names(bareDone));

    for (const res of [headed, headedDone]) {
      const seen = JSON.stringify({ headers: res.headers, body: res.body });
      expect(seen).not.toContain(NEEDLE);
      expect(seen).not.toMatch(LIFETIME);
      expect(
        Object.keys(res.headers).filter((name) => name.startsWith('x-polyrouter-cache')),
      ).toEqual([]);
    }
    expect(logs.text()).not.toContain(NEEDLE);
    expect(logs.text().toLowerCase()).not.toContain(KEEP_HEADER);
    expect(await h.metrics.metricsText()).not.toContain(NEEDLE);
  });

  // `observability` > "The refusal is counted in both series", with the header on the request.
  it('counts a refusal that carries the header once in each series, never as kept, and in no synchronous series', async () => {
    const { t, tier } = await setup('layout-count-keep');
    const before = await series();
    expectRefused(
      await ask(t, body(tier.tier, marked('count keep', 5)), { [KEEP_HEADER]: 'keep' }),
    );
    expect(moved(before, await series())).toEqual({
      'polyrouter_bridge_requests_total{outcome="refused"}': 1,
      'polyrouter_bridge_cache_policy_total{outcome="refused_layout"}': 1,
    });
  });
});
