// add-bridge-cache-policy task 8.3 (design D3), over HTTP against the real batch surface
// (Postgres, Redis, a stub upstream): a `cache_control` layout the provider would reject only
// once the batch had ended is refused at once, on a keep and a one-hour tier alike, and leaves
// nothing behind. Every request is a `/v1/messages` one: only that intake carries markers.
import request from 'supertest';
import type { App } from 'supertest/types';
import { periodInfo } from '../../src/budgets/period';
import { BRIDGE_MAP } from '../../src/proxy/proxy-errors';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import {
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  jobsOf,
  post,
  rawCall,
  type BridgedTier,
} from './support';

const MESSAGE = BRIDGE_MAP.batch_item_invalid_cache_control.message;
const MARK = { type: 'ephemeral' } as const;
const HOUR = { type: 'ephemeral', ttl: '1h' } as const;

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
    h = await createBatchHarness({ withBridge: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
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

  const ask = (t: Tenant, payload: object) =>
    post(server, t, 'anthropic', payload, { ...SUBMISSION_HOLD });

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
});
