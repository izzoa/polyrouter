// add-bridge-cache-policy task 9.5 (design D6, D8, D9), over HTTP against the real batch
// surface: which upstream calls carry a configured `anthropic-beta`, which bodies carry the
// per-owner `prompt_cache_key`, and that the ceiling's twice-input bound for a 1-hour item with
// no known rate is reserved and stored nowhere. Everything is read as the stub provider received
// it. (The Responses wire never carries the key either: the gateway has no Responses intake, so
// that case is the translate module's own test.)
import request from 'supertest';
import type { App } from 'supertest/types';
import { mintAgentKey } from '../../src/agents/agent-keys';
import { BatchService } from '../../src/batch/batch.service';
import { BudgetService } from '../../src/budgets/budget-service';
import { completeStubBatch, type StubRequestRecord } from '../proxy/stub-upstream';
import {
  HEARTBEAT,
  HMAC,
  createBatchHarness,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import { idOf, untilTerminal } from './delivery-support';
import {
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  jobOf,
  jobsOf,
  post,
  stubOf,
  wire,
  type BridgedTier,
  type Protocol,
} from './support';

const MARK = { type: 'ephemeral' } as const;
const HOUR = { type: 'ephemeral', ttl: '1h' } as const;
const CLIENT_BETA = 'client-chosen-beta';
const CLIENT_KEY = 'client-chosen-key';
const RUN = Math.random().toString(36).slice(2, 8);

const text = (t: string, cache_control?: object) => ({
  type: 'text',
  text: t,
  ...(cache_control !== undefined ? { cache_control } : {}),
});

const turn = (model: string, content: readonly object[]): Record<string, unknown> => ({
  model,
  max_tokens: 64,
  messages: [{ role: 'user', content }],
});

/** One OpenAI chat request whose one user turn is `prompt`. */
const chat = (model: string, prompt: string, over: Record<string, unknown> = {}) =>
  wire('openai', model, { messages: [{ role: 'user', content: prompt }], ...over });

/** Every upstream body the stub has received: chat requests and batch items alike. */
const upstreamBodies = (h: BatchHarness): string =>
  JSON.stringify([
    h.stub.requests.map((r) => r.body),
    [...h.stub.batches.values()].map((b) => b.requests),
  ]);

const betasOf = (records: readonly StubRequestRecord[]): string[] =>
  records.flatMap((r) => r.anthropicBeta ?? []);

const isCreate = (r: StubRequestRecord): boolean => r.path === '/ant/v1/messages/batches';

/** One new bridged turn: its job once created, and the item the stub received. */
async function submit(
  h: BatchHarness,
  server: App,
  t: Tenant,
  body: Record<string, unknown>,
  protocol: Protocol,
  headers: Record<string, string> = {},
): Promise<{ id: string; item: Record<string, unknown> }> {
  const before = (await jobsOf(h, t)).length;
  const res = await post(server, t, protocol, body, { ...SUBMISSION_HOLD, ...headers });
  expect(res.status).toBe(429);
  const id = idOf(res)!;
  expect(await jobsOf(h, t)).toHaveLength(before + 1);
  return { id, item: (await stubOf(h, t, id)).requests[0]!.body };
}

/** `POST /v1/batches`, on the endpoint the items are written for. */
const apiBatch = (
  server: App,
  t: Tenant,
  endpoint: '/v1/messages' | '/v1/chat/completions',
  model: string,
  bodies: readonly Record<string, unknown>[],
): request.Test =>
  request(server)
    .post('/v1/batches')
    .set('Authorization', `Bearer ${t.key}`)
    .set('content-type', 'application/json')
    .send(
      JSON.stringify({
        endpoint,
        model,
        requests: bodies.map(({ model: _model, ...body }, i) => ({
          custom_id: `item-${String(i)}`,
          body,
        })),
      }),
    );

/** Ends every job this suite left open, so a sweep advances only the case's own. */
async function retireOpenJobs(h: BatchHarness, userIds: readonly string[]): Promise<void> {
  await h.redis.set(HEARTBEAT, String(Date.now()));
  for (const b of h.stub.batches.values()) b.gone = true;
  await h.pool.query(
    `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0,
       terminal_at = now(), bridge_hop_due_at = NULL,
       bridge_closed_at = CASE WHEN origin = 'bridge' THEN COALESCE(bridge_closed_at, now()) END
     WHERE owner_user_id = ANY($1)
       AND status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')`,
    [userIds],
  );
}

/** A tenant with one tier on each provider shape, the Anthropic one set to one hour. */
async function threeShapes(
  h: BatchHarness,
  userIds: string[],
  label: string,
): Promise<{ t: Tenant; ant: BridgedTier; oai: BridgedTier; or: BridgedTier }> {
  const t = await bridgeTenant(h, userIds, label);
  const ant = await addTier(h, t, {
    tier: `${label}-ant`,
    shape: 'ant',
    model: `wire-${RUN}-${label}-ant`,
    anthropicRow: { batchInput: 1, batchOutput: 5 },
    cacheTtl: '1h',
  });
  const oai = await addTier(h, t, {
    tier: `${label}-oai`,
    shape: 'oai',
    model: `wire-${RUN}-${label}-oai`,
  });
  const or = await addTier(h, t, {
    tier: `${label}-or`,
    shape: 'or',
    model: `wire-${RUN}-${label}-or`,
  });
  return { t, ant, oai, or };
}

describe('the cache policy’s upstream wire by default (add-bridge-cache-policy task 9.5)', () => {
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

  beforeEach(async () => {
    await retireOpenJobs(h, userIds);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // "The default sends no beta header"; "A client's own beta header is never forwarded".
  it('sends no anthropic-beta on a 1-hour create, and never a client’s own', async () => {
    const { t, ant } = await threeShapes(h, userIds, 'nobeta');
    const before = h.stub.requests.length;
    const sent = await submit(h, server, t, turn(ant.tier, [text('beta', MARK)]), 'anthropic', {
      'anthropic-beta': CLIENT_BETA,
    });
    expect((await jobOf(h, t, sent.id)).cacheTtl).toBe('1h');
    const sync = await post(server, t, 'anthropic', turn(ant.model, [text('beta', MARK)]), {
      'anthropic-beta': CLIENT_BETA,
    });
    expect(sync.status).toBe(200);
    const records = h.stub.requests.slice(before);
    expect(records.filter(isCreate)).toHaveLength(1);
    expect(betasOf(records)).toEqual([]);
  });

  // "Off, the OpenAI wire is byte-identical to before"; "A client's own key stays dropped".
  it('puts no prompt_cache_key on any wire while the knob is off, the client’s included', async () => {
    const { t, oai } = await threeShapes(h, userIds, 'nokey');
    const body = chat(oai.tier, 'no key', { prompt_cache_key: CLIENT_KEY });
    const before = h.stub.requests.length;
    const res = await post(server, t, 'openai', { ...body, model: oai.model });
    expect(res.status).toBe(200);
    const sync = h.stub.requests.slice(before).find((r) => r.body !== undefined)!.body;
    const sent = await submit(h, server, t, body, 'openai');
    // The item is the synchronous serialization, as it was before this change.
    expect(JSON.stringify(sent.item)).toBe(JSON.stringify(sync));
    expect(sent.item).not.toHaveProperty('prompt_cache_key');
    expect((await apiBatch(server, t, '/v1/chat/completions', oai.tier, [body])).status).toBe(202);
    const bodies = upstreamBodies(h);
    expect(bodies).not.toContain(CLIENT_KEY);
    expect(bodies).not.toContain('prompt_cache_key');
  });

  // "The only computed rate is the documented rule's, and the reservation bound is stored
  // nowhere"; "The reservation bound is stored on no price record".
  it('reserves twice the batch input for a 1-hour item with no rate, and stores that bound nowhere', async () => {
    const t = await bridgeTenant(h, userIds, 'bound');
    // Priced by the listed twin (1.25 / 5): a snapshot with no 1-hour rate.
    const model = `wire-${RUN}-bound`;
    const tier = await addTier(h, t, { tier: 'bound', shape: 'ant', model });
    const budgets = h.app.get(BudgetService);
    const reserve = jest.spyOn(budgets, 'reserveForBatch');
    const release = jest.spyOn(budgets, 'releaseForBatch');

    const sent = await submit(h, server, t, turn(tier.tier, [text('bound', HOUR)]), 'anthropic');
    const job = await jobOf(h, t, sent.id);
    const bound = Math.ceil(job.estimatedInputTokens * 2.5 + 64 * 5);
    expect(job).toMatchObject({
      cacheTtl: '1h',
      reservedCeilingMicros: bound,
      cacheWrite1hPriceSnapshot: null,
      cacheWrite1hBasis: null,
      cacheWrite1hBasisUrl: null,
    });
    expect(reserve.mock.calls.map((c) => c[3])).toEqual([bound]);

    const upstream = await stubOf(h, t, sent.id);
    completeStubBatch(upstream);
    upstream.results![0]!.response!.body['usage'] = {
      input_tokens: 5,
      output_tokens: 3,
      cache_creation_input_tokens: 500,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 500 },
    };
    const done = await untilTerminal(h, t, sent.id);
    expect(done).toMatchObject({ cacheWrite1hPriceSnapshot: null, cacheWrite1hBasis: null });
    const rows = await h.pool.query<Record<string, unknown>>(
      'SELECT * FROM request_log WHERE batch_id = $1',
      [sent.id],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      cache_write_1h_price_snapshot: null,
      cache_write_1h_basis: null,
      cache_write_1h_basis_url: null,
    });
    // The bound was only ever a reservation, released at settlement.
    expect(release.mock.calls.map((c) => c[3])).toEqual([bound]);
    const catalog = await h.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM model_price WHERE model_key LIKE $1',
      [`%${model}%`],
    );
    expect(catalog.rows[0]!.n).toBe(0);
  });

  // "A `/v1/batches` item with a one-hour marker reserves like a bridged one".
  it('refuses a /v1/batches 1-hour item whose doubled ceiling exceeds a block budget', async () => {
    // 1,100 µ$: a plain item of this size reserves about 850, a 1-hour one about 1,370.
    const t = await bridgeTenant(h, userIds, 'apibound', { budget: { amount: 0.0011 } });
    const tier = await addTier(h, t, {
      tier: 'apibound',
      shape: 'ant',
      model: `wire-${RUN}-apibound`,
    });
    const long = 'x'.repeat(1_600);
    const creates = h.stub.batches.size;
    const requests = h.stub.requests.length;
    const refused = await apiBatch(server, t, '/v1/messages', tier.tier, [
      turn(tier.tier, [text(long, HOUR)]),
    ]);
    expect(refused.status).toBe(402);
    const named = /budget exceeded.*batch ceiling \$(\d+\.\d+)/.exec(JSON.stringify(refused.body));
    expect(named).not.toBeNull();
    expect(await jobsOf(h, t)).toHaveLength(0);
    expect(h.stub.batches.size).toBe(creates);
    expect(h.stub.requests.length).toBe(requests);

    // The same item with a default marker fits.
    const admitted = await apiBatch(server, t, '/v1/messages', tier.tier, [
      turn(tier.tier, [text(long, MARK)]),
    ]);
    expect(admitted.status).toBe(202);
    const [job] = await jobsOf(h, t);
    const plainTokens = job!.estimatedInputTokens;
    expect(job!.reservedCeilingMicros).toBe(Math.ceil(plainTokens * 1.25 + 64 * 5));
    // The refusal named the doubled ceiling: the same input (the marker's `ttl` adds under
    // four tokens) at 2.5 per 1M instead of 1.25.
    const refusedMicros = Number(named![1]) * 1e6;
    expect(refusedMicros).toBeGreaterThanOrEqual(plainTokens * 2.5 + 64 * 5);
    expect(refusedMicros).toBeLessThanOrEqual((plainTokens + 4) * 2.5 + 64 * 5 + 1);
  });
});

describe('the cache policy’s upstream wire with the knobs set (add-bridge-cache-policy task 9.5)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({
      withBridge: true,
      withPoller: true,
      bridgeCache: { BRIDGE_ANTHROPIC_BETA: 'beta-one,beta-two', BRIDGE_OPENAI_CACHE_KEY: 'on' },
    });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await retireOpenJobs(h, userIds);
  });

  // "A configured value rides a 1-hour create and nothing else"; "A client's own beta header
  // is never forwarded".
  it('sends the configured values as one header on a 1-hour create, and on no other call', async () => {
    const { t, ant } = await threeShapes(h, userIds, 'beta');
    const keep = await addTier(h, t, {
      tier: 'beta-keep',
      shape: 'ant',
      model: `wire-${RUN}-beta-keep`,
      anthropicRow: { batchInput: 1, batchOutput: 5 },
    });
    const before = h.stub.requests.length;
    const own = { 'anthropic-beta': CLIENT_BETA };
    const hour = await submit(
      h,
      server,
      t,
      turn(ant.tier, [text('one hour', MARK)]),
      'anthropic',
      own,
    );
    const afterHour = h.stub.requests.slice(before);
    expect(afterHour.filter(isCreate).map((r) => r.anthropicBeta)).toEqual([['beta-one,beta-two']]);

    // Five minutes only, no marker, and a /v1/batches job carrying a 1-hour marker.
    const five = await submit(
      h,
      server,
      t,
      turn(keep.tier, [text('five', MARK)]),
      'anthropic',
      own,
    );
    const bare = await submit(h, server, t, turn(ant.tier, [text('bare')]), 'anthropic', own);
    const api = await apiBatch(server, t, '/v1/messages', ant.tier, [
      turn(ant.tier, [text('api', HOUR)]),
    ]).set(own);
    expect(api.status).toBe(202);
    expect((await jobsOf(h, t)).map((j) => j.cacheTtl).sort()).toEqual(
      ['1h', '5m', null, null].sort(),
    );

    // A cancel, then the polls and results reads that end the four jobs.
    await h.app.get(BatchService).cancelForOwner(t.principal, bare.id);
    for (const id of [hour.id, five.id]) {
      completeStubBatch(await stubOf(h, t, id));
      await untilTerminal(h, t, id);
    }

    const records = h.stub.requests.slice(before);
    const creates = records.filter(isCreate);
    expect(creates).toHaveLength(4);
    expect(creates.map((r) => r.anthropicBeta ?? null)).toEqual([
      ['beta-one,beta-two'],
      null,
      null,
      null,
    ]);
    // There were polls, results reads and a cancel to look at, and none carries the header.
    const others = records.filter((r) => !isCreate(r));
    expect(others.some((r) => r.path.endsWith('/cancel'))).toBe(true);
    expect(others.some((r) => r.path.endsWith('/results'))).toBe(true);
    expect(others.some((r) => /\/v1\/messages\/batches\/[^/]+$/.test(r.path))).toBe(true);
    expect(betasOf(others)).toEqual([]);
    expect(betasOf(records).join()).not.toContain(CLIENT_BETA);
  });

  // "On, the key is a stable pseudonym of the owner alone"; "Rotating the secret rotates every
  // key".
  it('gives one owner one key across agents, tiers and prompts, another owner another, and rotates with the secret', async () => {
    const first = await threeShapes(h, userIds, 'key-a');
    const { t, oai } = first;
    const other = await addTier(h, t, {
      tier: 'key-a-oai-two',
      shape: 'oai',
      model: `wire-${RUN}-key-a-two`,
    });
    const minted = mintAgentKey(HMAC);
    const secondAgent = (
      await h.pool.query<{ id: string }>(
        `INSERT INTO agent (id, owner_user_id, name, api_key_hash, api_key_prefix, harness_type, bridge_ready)
         VALUES (gen_random_uuid(), $1, 'second-agent-name', $2, $3, 'curl', true) RETURNING id`,
        [t.userId, minted.hash, minted.prefix],
      )
    ).rows[0]!.id;
    const asSecond: Tenant = { ...t, key: minted.key, agentId: secondAgent };

    const keyOf = async (who: Tenant, tier: string, prompt: string): Promise<unknown> =>
      (await submit(h, server, who, chat(tier, prompt), 'openai')).item['prompt_cache_key'];
    const key = await keyOf(t, oai.tier, 'first prompt');
    expect(key).toMatch(/^pck_[0-9a-f]{32}$/);
    expect(await keyOf(asSecond, other.tier, 'a quite different prompt')).toBe(key);
    await h.pool.query(`UPDATE agent SET name = 'renamed-agent' WHERE id = $1`, [t.agentId]);
    expect(await keyOf(t, other.tier, 'after the rename')).toBe(key);

    const b = await threeShapes(h, userIds, 'key-b');
    const theirs = await keyOf(b.t, b.oai.tier, 'first prompt');
    expect(theirs).toMatch(/^pck_[0-9a-f]{32}$/);
    expect(theirs).not.toBe(key);

    const emails = (
      await h.pool.query<{ email: string }>('SELECT email FROM "user" WHERE id = ANY($1)', [
        [t.userId, b.t.userId],
      ])
    ).rows.map((r) => r.email);
    for (const value of [key, theirs] as string[]) {
      for (const secret of [t.userId, b.t.userId, ...emails, 'prompt', 'agent']) {
        expect(value).not.toContain(secret);
        expect(value).not.toContain(secret.replace(/-/g, '').slice(0, 12));
      }
    }

    // The bridge's own copy of the secret rotated: every owner's key changes, and the item
    // is otherwise what it was. (The fingerprint rotates with it, so the same body is new.)
    const before = await submit(h, server, t, chat(oai.tier, 'rotated'), 'openai');
    const bridge = h.bridge as unknown as { hmacSecret: string };
    const saved = bridge.hmacSecret;
    bridge.hmacSecret = 'e'.repeat(64);
    try {
      const after = await submit(h, server, t, chat(oai.tier, 'rotated'), 'openai');
      expect(after.item['prompt_cache_key']).not.toBe(key);
      expect({ ...after.item, prompt_cache_key: key }).toEqual(before.item);
      expect(await keyOf(b.t, b.oai.tier, 'rotated too')).not.toBe(theirs);
    } finally {
      bridge.hmacSecret = saved;
    }
  });

  // "Only a bridged OpenAI item carries the field"; "A client's own key stays dropped".
  it('puts the key on a bridged OpenAI item only, and the client’s on no wire at all', async () => {
    const { t, ant, oai, or } = await threeShapes(h, userIds, 'only');
    const mine = { prompt_cache_key: CLIENT_KEY };
    const bodiesBefore = upstreamBodies(h).split('prompt_cache_key').length - 1;

    const bridged = await submit(h, server, t, chat(oai.tier, 'only', mine), 'openai');
    expect(bridged.item['prompt_cache_key']).toMatch(/^pck_[0-9a-f]{32}$/);
    for (const tier of [ant, or]) {
      const sent = await submit(h, server, t, chat(tier.tier, 'only', mine), 'openai');
      expect(sent.item).not.toHaveProperty('prompt_cache_key');
    }
    for (const tier of [ant, oai, or]) {
      const res = await post(server, t, 'openai', chat(tier.model, 'only', mine));
      expect(res.status).toBe(200);
    }
    const api = await apiBatch(server, t, '/v1/chat/completions', oai.tier, [
      chat(oai.tier, 'only', mine),
    ]);
    expect(api.status).toBe(202);

    const bodies = upstreamBodies(h);
    expect(bodies).not.toContain(CLIENT_KEY);
    // Exactly the one bridged OpenAI item carries the field.
    expect(bodies.split('prompt_cache_key').length - 1).toBe(bodiesBefore + 1);
  });
});
