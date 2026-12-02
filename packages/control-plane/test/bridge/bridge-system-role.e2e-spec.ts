// add-batch-admission-limits task 14.15 (design D18), over HTTP against the real batch surface: a
// `role: "system"` entry inside an Anthropic client's `messages` (the shape Claude Code 2.1.333
// sends, probe P-K1) reaches a bridged item and a `/v1/batches` item as a system message in its
// place, serialized by the same code as the synchronous request; it cannot move the claim key; and
// it leaves a job's recorded facts as the same markers gave before. Every item is read as the stub
// provider received it. The translate module's own goldens and the proxy's e2e prove the
// serializers; this proves the batch seams hand them the same request and store nothing new.
import request from 'supertest';
import type { App } from 'supertest/types';
import { Pool } from 'pg';
import { bridgeKeys } from '../../src/bridge/fingerprint';
import {
  HEARTBEAT,
  HMAC,
  createBatchHarness,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import {
  eventually,
  jobOf,
  jobsOf,
  post,
  stubOf,
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
} from './support';
import type { BridgedTier, Protocol, ProviderShape } from './support';
import { idOf } from './delivery-support';

const MARK = { type: 'ephemeral' } as const;
const HOUR = { type: 'ephemeral', ttl: '1h' } as const;
const RUN = Math.random().toString(36).slice(2, 8);
/** Text no other test writes, so a hit anywhere is this suite's own prompt. */
const REMINDER = `Reminder ${RUN}: the working tree is clean.`;
const ASK = `Review the diff ${RUN}.`;
const MIDDLE = `The reviewer ${RUN} is on call this week.`;
const BILLING = `x-billing: plan=pro; run=${RUN}`;

const text = (t: string, cache_control?: object) => ({
  type: 'text',
  text: t,
  ...(cache_control !== undefined ? { cache_control } : {}),
});

/** Claude Code's request on the wire (probe P-K1): three system blocks with markers on the second
 * and third, a `user` turn, then a `system` entry that is the LAST message and carries a marker. */
const claudeCode = (
  model: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  model,
  max_tokens: 64,
  system: [
    text(BILLING),
    text('You are a code reviewer.', MARK),
    text('Answer in short sentences.', MARK),
  ],
  messages: [
    { role: 'user', content: ASK },
    { role: 'system', content: [text(REMINDER, MARK)] },
  ],
  ...over,
});

/** The same markers where the old translator could carry them: the third on the user block, and no
 * system-role message at all. */
const markersOnUser = (model: string): Record<string, unknown> => ({
  model,
  max_tokens: 64,
  system: [
    text(BILLING),
    text('You are a code reviewer.', MARK),
    text('Answer in short sentences.', MARK),
  ],
  messages: [{ role: 'user', content: [text(ASK, MARK)] }],
});

/** A system entry in the middle of the conversation, between an `assistant` and a `user` turn. */
const conversation = (model: string): Record<string, unknown> => ({
  model,
  max_tokens: 64,
  system: 'You are a code reviewer.',
  messages: [
    { role: 'user', content: ASK },
    { role: 'system', content: MIDDLE },
    { role: 'assistant', content: 'Which diff?' },
    { role: 'user', content: 'The one in my last message.' },
    { role: 'system', content: [text(REMINDER, MARK)] },
  ],
});

/** Every `cache_control` value in a wire document, in document order. */
function markersOf(value: unknown): unknown[] {
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === 'cache_control' ? [child] : markersOf(child),
  );
}

/** The same document with every marker saying one hour: nothing added, removed or moved. */
function withHour(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withHour);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      key === 'cache_control' ? { ...(child as object), ttl: '1h' } : withHour(child),
    ]),
  );
}

const roles = (item: Record<string, unknown>): unknown[] =>
  (item['messages'] as Array<{ role: string }>).map((m) => m.role);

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

/** How many rows of every table mention `needle`, as the database itself prints them. */
async function rowsMentioning(pool: Pool, needle: string): Promise<Record<string, number>> {
  const tables = (
    await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
    )
  ).rows.map((r) => r.table_name);
  const hits: Record<string, number> = {};
  for (const table of tables) {
    const res = await pool.query<{ n: number }>(
      `SELECT count(*) FILTER (WHERE strpos(row_to_json(t)::text, $1) > 0)::int AS n FROM "${table}" t`,
      [needle],
    );
    if (res.rows[0]!.n > 0) hits[table] = res.rows[0]!.n;
  }
  return hits;
}

describe('a system message inside the conversation, bridged and batched (add-batch-admission-limits task 14.15)', () => {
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
    // Earlier cases' jobs are ended, so a sweep here advances only this case's own.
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
  });

  let sequence = 0;
  /** A tenant with one bridged tier of `shape` (an Anthropic one on a `1h` or `keep` lifetime). */
  async function setup(
    label: string,
    shape: ProviderShape,
    cacheTtl?: 'keep' | '1h',
  ): Promise<{ t: Tenant; tier: BridgedTier }> {
    sequence += 1;
    const name = `sr-${label}-${String(sequence)}`;
    const t = await bridgeTenant(h, userIds, name);
    const tier = await addTier(h, t, {
      tier: name,
      shape,
      model: `${name}-${RUN}`,
      ...(shape === 'ant' ? { anthropicRow: { batchInput: 1, batchOutput: 5 } } : {}),
      ...(cacheTtl !== undefined ? { cacheTtl } : {}),
    });
    return { t, tier };
  }

  /** One new bridged turn: its job once created, and the item the stub received. */
  async function submit(
    t: Tenant,
    body: Record<string, unknown>,
    protocol: Protocol = 'anthropic',
  ): Promise<{ id: string; item: Record<string, unknown> }> {
    const before = (await jobsOf(h, t)).length;
    const res = await post(server, t, protocol, body, { ...SUBMISSION_HOLD });
    expect(res.status).toBe(429);
    const id = idOf(res)!;
    expect(await jobsOf(h, t)).toHaveLength(before + 1);
    return { id, item: (await stubOf(h, t, id)).requests[0]!.body };
  }

  /** The body the synchronous path sends the provider for this request: the same request,
   * addressed to the model itself and answered at once. */
  async function synchronous(
    t: Tenant,
    model: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const before = h.stub.requests.length;
    const res = await post(server, t, 'anthropic', { ...body, model });
    expect(res.status).toBe(200);
    return h.stub.requests.slice(before).find((r) => r.body !== undefined)!.body as Record<
      string,
      unknown
    >;
  }

  /** The item of the one job an owner gained through `POST /v1/batches` since `known`. */
  async function apiItem(t: Tenant, known: ReadonlySet<string>): Promise<Record<string, unknown>> {
    const job = await eventually(async () => {
      const made = (await jobsOf(h, t)).find((j) => !known.has(j.id));
      return made !== undefined && made.upstreamBatchId !== null ? made : null;
    }, 'the batch create to land');
    return (await stubOf(h, t, job.id)).requests[0]!.body;
  }

  // "A trailing system message stays last and stays a system message"; "A batch item serializes
  // the entry exactly as the synchronous request does" (e2e half).
  it('submits the Claude Code body to an Anthropic tier with the entry last, as role system, equal to the synchronous serialization', async () => {
    const { t, tier } = await setup('keep', 'ant', 'keep');
    const body = claudeCode(tier.tier);
    const sync = await synchronous(t, tier.model, body);
    expect(roles(sync)).toEqual(['user', 'system']);

    const sent = await submit(t, body);
    expect(roles(sent.item)).toEqual(['user', 'system']);
    expect((sent.item['messages'] as unknown[]).at(-1)).toEqual({
      role: 'system',
      content: [text(REMINDER, MARK)],
    });
    expect(JSON.stringify(sent.item['messages'])).not.toContain('"assistant"');
    expect(markersOf(sent.item)).toEqual([MARK, MARK, MARK]);
    // The item IS the synchronous request: key order and all.
    expect(JSON.stringify(sent.item)).toBe(JSON.stringify(sync));
    expect(await jobOf(h, t, sent.id)).toMatchObject({
      cacheTtl: '5m',
      protocol: 'anthropic_compatible',
    });
  });

  it('keeps a mid-conversation entry in place between its neighbours, and a one-hour tier marks all three', async () => {
    const { t, tier } = await setup('mid', 'ant', '1h');
    const sync = await synchronous(t, tier.model, conversation(tier.tier));
    const sent = await submit(t, conversation(tier.tier));
    expect(roles(sent.item)).toEqual(['user', 'system', 'assistant', 'user', 'system']);
    expect((sent.item['messages'] as Array<{ content: unknown }>)[1]!.content).toEqual([
      { type: 'text', text: MIDDLE },
    ]);
    // On a `1h` tier the only change from the synchronous request is the lifetime of its marker.
    expect(sent.item).toEqual(withHour(sync));
    expect(markersOf(sent.item)).toEqual([HOUR]);
  });

  // "The cache marker on a system message's block survives, and the markers' count and order are
  // unchanged" (e2e half); "A bridged job's recorded facts are unchanged".
  it('on a one-hour tier all three markers say 1h, the job records 1h, and its facts are what the same markers gave before', async () => {
    const { t, tier } = await setup('hour', 'ant', '1h');
    const body = claudeCode(tier.tier);
    const sync = await synchronous(t, tier.model, body);
    const sent = await submit(t, body);
    expect(markersOf(sent.item)).toEqual([HOUR, HOUR, HOUR]);
    expect(sent.item).toEqual(withHour(sync));
    expect((sent.item['messages'] as unknown[]).at(-1)).toEqual({
      role: 'system',
      content: [text(REMINDER, HOUR)],
    });
    const job = await jobOf(h, t, sent.id);
    expect(job.cacheTtl).toBe('1h');

    // The same three markers where the old translator could carry them (the third on the user
    // block): the same recorded facts, because the markers, and not the role, decide them.
    const before = await submit(t, markersOnUser(tier.tier));
    expect(markersOf(before.item)).toEqual([HOUR, HOUR, HOUR]);
    const was = await jobOf(h, t, before.id);
    const facts = (row: typeof job): Record<string, unknown> => ({
      protocol: row.protocol,
      endpoint: row.endpoint,
      origin: row.origin,
      cacheTtl: row.cacheTtl,
      inputPriceSnapshot: row.inputPriceSnapshot,
      outputPriceSnapshot: row.outputPriceSnapshot,
      cacheReadPriceSnapshot: row.cacheReadPriceSnapshot,
      cacheWritePriceSnapshot: row.cacheWritePriceSnapshot,
      cacheWrite1hPriceSnapshot: row.cacheWrite1hPriceSnapshot,
      cacheWrite1hBasis: row.cacheWrite1hBasis,
      cacheWrite1hBasisUrl: row.cacheWrite1hBasisUrl,
      syncInputPriceSnapshot: row.syncInputPriceSnapshot,
      syncOutputPriceSnapshot: row.syncOutputPriceSnapshot,
    });
    expect(facts(job)).toEqual(facts(was));
    expect(facts(job)).toMatchObject({ protocol: 'anthropic_compatible', cacheTtl: '1h' });
    expect(job.cacheWrite1hPriceSnapshot).not.toBeNull();
  });

  // "A translator change never changes a bridged request's claim identity" (e2e half).
  it('keys the body by the wire alone, and a re-send of it attaches to the open claim', async () => {
    const { t, tier } = await setup('key', 'ant', '1h');
    const body = claudeCode(tier.tier);
    const sent = await submit(t, body);
    const expected = bridgeKeys({
      secret: HMAC,
      owner: t.userId,
      agent: t.agentId,
      tierKey: tier.tier,
      protocol: 'anthropic',
      wireBody: body,
      headers: {},
      now: new Date(),
    });
    expect(expected).toHaveLength(1);
    const stored = await h.pool.query<{ bridge_key: string | null }>(
      'SELECT bridge_key FROM batch_job WHERE id = $1',
      [sent.id],
    );
    expect(stored.rows[0]!.bridge_key).toBe(expected[0]);

    // The same wire body again, while its turn is pending: attached, no second job, no second create.
    const jobs = (await jobsOf(h, t)).length;
    const creates = h.stub.batches.size;
    const retry = await post(server, t, 'anthropic', body, { ...SUBMISSION_HOLD });
    expect(retry.status).toBe(429);
    expect(idOf(retry)).toBe(sent.id);
    expect(await jobsOf(h, t)).toHaveLength(jobs);
    expect(h.stub.batches.size).toBe(creates);
  });

  // "To an OpenAI upstream it stays a system message and the marker is a documented drop" (the
  // bridged half).
  it.each(['oai', 'or'] as const)(
    'submits the same body to an OpenAI-protocol %s tier as system messages in place, with no marker',
    async (shape) => {
      const { t, tier } = await setup(`openai-${shape}`, shape);
      const body = conversation(tier.tier);
      const sync = await synchronous(t, tier.model, body);
      const sent = await submit(t, body);
      expect(sent.item['messages']).toEqual([
        { role: 'system', content: 'You are a code reviewer.' },
        { role: 'user', content: ASK },
        { role: 'system', content: MIDDLE },
        { role: 'assistant', content: 'Which diff?' },
        { role: 'user', content: 'The one in my last message.' },
        { role: 'system', content: REMINDER },
      ]);
      expect(JSON.stringify(sent.item)).not.toContain('cache_control');
      expect(JSON.stringify(sent.item)).not.toContain('ephemeral');
      expect(JSON.stringify(sent.item)).toBe(JSON.stringify(sync));
      expect(await jobOf(h, t, sent.id)).toMatchObject({ cacheTtl: null });
    },
  );

  // "A batch item serializes the entry exactly as the synchronous request does" (the `/v1/batches`
  // half), and "An unknown role is refused, not re-roled to assistant" (the ingress half).
  describe('through POST /v1/batches', () => {
    it('serializes an Anthropic item with the entry as the synchronous request does, and keeps the marker', async () => {
      const { t, tier } = await setup('api', 'ant', 'keep');
      const body = claudeCode(tier.tier);
      const sync = await synchronous(t, tier.model, body);
      const known = new Set((await jobsOf(h, t)).map((j) => j.id));
      const res = await apiBatch(server, t, '/v1/messages', tier.tier, [body]);
      expect(res.status).toBe(202);
      const item = await apiItem(t, known);
      expect(roles(item)).toEqual(['user', 'system']);
      expect(markersOf(item)).toEqual([MARK, MARK, MARK]);
      expect(JSON.stringify(item)).toBe(JSON.stringify(sync));
      expect(JSON.stringify(item['messages'])).not.toContain('"assistant"');
    });

    it('serializes an OpenAI-shaped item with the entry as a system message and no marker', async () => {
      const { t, tier } = await setup('apioai', 'oai');
      const known = new Set((await jobsOf(h, t)).map((j) => j.id));
      const res = await apiBatch(server, t, '/v1/messages', tier.tier, [conversation(tier.tier)]);
      expect(res.status).toBe(202);
      const item = await apiItem(t, known);
      expect(roles(item)).toEqual(['system', 'user', 'system', 'assistant', 'user', 'system']);
      expect(JSON.stringify(item)).not.toContain('cache_control');
    });

    it('still merges an OpenAI-endpoint item’s late system and developer messages into its prompt', async () => {
      const { t, tier } = await setup('apihoist', 'ant', 'keep');
      const known = new Set((await jobsOf(h, t)).map((j) => j.id));
      const res = await apiBatch(server, t, '/v1/chat/completions', tier.tier, [
        {
          model: tier.tier,
          max_tokens: 64,
          messages: [
            { role: 'system', content: 'You are a code reviewer.' },
            { role: 'user', content: 'one' },
            { role: 'system', content: 'Reminder: answer in one word.' },
            { role: 'developer', content: 'Never use markdown.' },
            { role: 'user', content: 'two' },
          ],
        },
      ]);
      expect(res.status).toBe(202);
      const item = await apiItem(t, known);
      expect(item['system']).toEqual([
        { type: 'text', text: 'You are a code reviewer.' },
        { type: 'text', text: 'Reminder: answer in one word.' },
        { type: 'text', text: 'Never use markdown.' },
      ]);
      expect(roles(item)).toEqual(['user', 'user']);
    });

    it('refuses an item with a role the wire does not define, naming the item, and sends nothing upstream', async () => {
      const { t, tier } = await setup('apirole', 'ant', 'keep');
      const jobs = (await jobsOf(h, t)).length;
      const creates = h.stub.batches.size;
      const requests = h.stub.requests.length;
      const res = await apiBatch(server, t, '/v1/messages', tier.tier, [
        {
          model: tier.tier,
          max_tokens: 64,
          messages: [
            { role: 'user', content: 'one' },
            { role: 'developer', content: 'a role the wire does not define' },
          ],
        },
      ]);
      expect(res.status).toBe(400);
      expect(res.body.type).toBe('error'); // the Anthropic envelope of the endpoint
      expect(JSON.stringify(res.body)).toContain('item-0');
      expect(JSON.stringify(res.body)).toMatch(/invalid body/);
      expect(JSON.stringify(res.body)).not.toContain('a role the wire does not define');
      expect(await jobsOf(h, t)).toHaveLength(jobs);
      expect(h.stub.batches.size).toBe(creates);
      expect(h.stub.requests.length).toBe(requests);
    });
  });

  // "A bridged job's recorded facts are unchanged": no row holds an item, an IR or prompt text.
  it('stores no prompt text in any table, while the claim digest is stored and found', async () => {
    const { t, tier } = await setup('privacy', 'ant', '1h');
    const body = claudeCode(tier.tier);
    const sent = await submit(t, body);
    expect(JSON.stringify(sent.item)).toContain(REMINDER); // the text DID go upstream
    const stored = await h.pool.query<{ bridge_key: string }>(
      'SELECT bridge_key FROM batch_job WHERE id = $1',
      [sent.id],
    );
    const digest = stored.rows[0]!.bridge_key;
    // The guard: the scan reads real rows and finds the digest where it is meant to be.
    expect(await rowsMentioning(h.pool, digest)).toEqual({ batch_job: 1 });
    for (const needle of [REMINDER, ASK, MIDDLE, BILLING]) {
      expect({ needle, hits: await rowsMentioning(h.pool, needle) }).toEqual({ needle, hits: {} });
    }
  });
});
