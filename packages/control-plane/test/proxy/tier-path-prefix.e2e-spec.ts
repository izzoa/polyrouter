// `/tier/<key>/v1` e2e (add-tier-path-prefix task 4.1) on the production-ordered wiring: the
// batch harness calls `configureApp` FIRST and the real `mountBodyParsing` second, as `main.ts`
// does, over the real bridge, budget service, recorder and in-flight registry.
import type { Server } from 'node:http';
import request from 'supertest';
import { BudgetService, type BudgetHit } from '../../src/budgets/budget-service';
import { StructuralRouter } from '../../src/proxy/structural/structural-router';
import { CascadeRouter } from '../../src/proxy/cascade/cascade-router';
import { createBatchHarness, seedTenant, type BatchHarness, type Tenant } from '../batch/harness';
import { addTier } from '../bridge/support';

/** Above the 100 kb `/api` parser default, so a prefixed body read by the wrong parser 413s. */
const LIMIT = 262_144;
const big = (chars: number): string => 'x'.repeat(chars);
const messages = [{ role: 'user', content: 'hi' }];

describe('tier path prefix e2e', () => {
  let h: BatchHarness;
  let server: Server;
  let A: Tenant;
  let B: Tenant;

  beforeAll(async () => {
    h = await createBatchHarness({
      withBridge: true,
      withBodyCapture: true,
      withModels: true,
      proxyLimit: LIMIT,
    });
    server = h.app.getHttpServer() as Server;
    A = await seedTenant(h.port, h.pool, 'pinA', h.stub.url, null);
    B = await seedTenant(h.port, h.pool, 'pinB', h.stub.url, null);
    const tier = async (key: string, model: string): Promise<void> => {
      const row = await h.port.tiers.insert(A.principal, { key });
      await h.port.routingEntries.replaceForTier(A.principal, row.id, [A.models[model]!]);
    };
    await tier('heavy', 'gpt-plain');
    await tier('code', 'oai-gpt-4o');
    await h.port.routingRules.insert(A.principal, {
      matchType: 'header',
      headerName: 'x-polyrouter-tier',
      headerValue: 'shopping',
      target: 'tier:heavy',
      priority: 0,
    });
    await addTier(h, A, { tier: 'night', shape: 'ant', model: 'claude-pin-night' });
  }, 180_000);

  afterAll(async () => {
    await h.close([A.userId, B.userId]);
  });

  afterEach(() => jest.restoreAllMocks());

  const post = (path: string, body: unknown, key = A.key, headers: Record<string, string> = {}) =>
    request(server)
      .post(path)
      .set('Authorization', `Bearer ${key}`)
      .set(headers)
      .send(body as object);
  const chat = (pin: string, over: Record<string, unknown> = {}, headers = {}) =>
    post(`/tier/${pin}/v1/chat/completions`, { model: 'auto', messages, ...over }, A.key, headers);

  /** The model the last upstream call asked for. */
  const upstreamModel = (): string =>
    (h.stub.requests[h.stub.requests.length - 1]!.body as { model: string }).model;

  async function rows(atLeast = 0) {
    const deadline = Date.now() + 30_000;
    for (;;) {
      await new Promise((r) => setTimeout(r, 100));
      await h.writer!.flush();
      const found = await h.port.requestLogs.list(A.principal);
      if (found.length >= atLeast || Date.now() > deadline) return found;
    }
  }
  async function clearRows(): Promise<void> {
    await rows();
    await h.pool.query('DELETE FROM request_log WHERE owner_user_id = $1', [A.userId]);
  }

  const wires = [
    ['chat/completions', { model: 'auto', messages }],
    ['messages', { model: 'auto', messages, max_tokens: 16 }],
    ['responses', { model: 'auto', input: 'hi' }],
  ] as const;

  describe.each(wires)('%s', (endpoint, body) => {
    it.each([
      ['buffered', 'auto', false],
      ['streamed', 'auto', true],
      ['buffered', '', false],
      ['streamed', '', true],
    ] as const)('is served by the pinned tier (%s, model %j)', async (_kind, model, stream) => {
      await clearRows();
      const res = await post(`/tier/heavy/v1/${endpoint}`, { ...body, model, stream });
      expect(res.status).toBe(200);
      if (stream) expect(res.headers['content-type']).toContain('text/event-stream');
      expect(upstreamModel()).toBe('gpt-plain');
      const [row] = await rows(1);
      expect(row).toMatchObject({
        decisionLayer: 'path',
        tierAssigned: 'heavy',
        routingReason: 'tier path: heavy',
        routingHeaderName: null,
        routingHeaderValue: null,
      });
    });
  });

  it('a remap value pin serves the remap target and records its owned value', async () => {
    await clearRows();
    expect((await chat('shopping')).status).toBe(200);
    expect(upstreamModel()).toBe('gpt-plain');
    const [row] = await rows(1);
    expect(row).toMatchObject({
      decisionLayer: 'path',
      tierAssigned: 'heavy',
      routingReason: 'tier path rule: shopping',
      routingHeaderName: null,
      routingHeaderValue: null,
    });
  });

  it('counts a pinned request under decision_layer="path" with no segment label', async () => {
    await clearRows();
    await chat('shopping');
    await rows(1);
    const text = await h.metrics.registry.metrics();
    expect(text).toMatch(/polyrouter_requests_total\{[^}]*decision_layer="path"/);
    expect(text).not.toContain('shopping');
  });

  it('an explicit model and an explicit tier key win over the pin, stale or not', async () => {
    for (const pin of ['heavy', 'no-such-tier']) {
      expect((await chat(pin, { model: 'oai-gpt-4o' })).status).toBe(200);
      expect(upstreamModel()).toBe('oai-gpt-4o');
      expect((await chat(pin, { model: 'code' })).status).toBe(200);
      expect(upstreamModel()).toBe('oai-gpt-4o');
    }
  });

  it('the pin overrides a conflicting x-polyrouter-tier, which alone still works', async () => {
    expect((await chat('heavy', {}, { 'x-polyrouter-tier': 'code' })).status).toBe(200);
    expect(upstreamModel()).toBe('gpt-plain');
    const header = await post('/v1/chat/completions', { model: 'auto', messages }, A.key, {
      'x-polyrouter-tier': 'code',
    });
    expect(header.status).toBe(200);
    expect(upstreamModel()).toBe('oai-gpt-4o');
  });

  const NOT_FOUND = {
    error: {
      message: 'routing tier not found',
      type: 'invalid_request_error',
      code: 'tier_not_found',
    },
  };

  it('refuses an unknown pin in each envelope, with no call, row or in-flight entry', async () => {
    await clearRows();
    const calls = h.stub.requests.length;
    const mark = jest.spyOn(h.inflight!, 'mark');
    for (const stream of [false, true]) {
      const openai = await chat('nope-segment', { stream }, { 'x-polyrouter-tier': 'code' });
      expect(openai.status).toBe(404);
      expect(openai.body).toEqual(NOT_FOUND);
      const anthropic = await post('/tier/nope-segment/v1/messages', {
        model: 'auto',
        messages,
        max_tokens: 8,
        stream,
      });
      expect(anthropic.status).toBe(404);
      expect(anthropic.body).toEqual({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'routing tier not found' },
      });
      const responses = await post('/tier/nope-segment/v1/responses', {
        model: 'auto',
        input: 'hi',
        stream,
      });
      expect(responses.status).toBe(404);
      expect(responses.body).toEqual(NOT_FOUND);
    }
    expect(h.stub.requests.length).toBe(calls);
    expect(mark).not.toHaveBeenCalled();
    expect(await rows()).toHaveLength(0);
  });

  it('a blocking budget and n>1 still take precedence over the unknown pin', async () => {
    const n = await chat('nope', { n: 2 });
    expect(n.status).toBe(400);
    jest.spyOn(h.app.get(BudgetService), 'checkBlocked').mockResolvedValue({
      budget: { id: 'b', name: 'cap', window: 'month', amount: 1, scope: 'global' },
      spentMicros: 2_000_000,
      pendingMicros: 0,
      periodId: 'p',
      periodStart: new Date(),
      resetAt: new Date(Date.now() + 60_000),
    } as unknown as BudgetHit);
    jest.spyOn(h.app.get(BudgetService), 'notifyBlocked').mockImplementation(() => undefined);
    const res = await chat('nope');
    expect(res.status).toBe(402);
    expect((res.body as { error: { code: string } }).error.code).not.toBe('tier_not_found');
  });

  it('refuses another tenant’s tier key and remap value as unknown', async () => {
    const calls = h.stub.requests.length;
    for (const pin of ['heavy', 'shopping']) {
      const res = await post(
        `/tier/${pin}/v1/chat/completions`,
        { model: 'auto', messages },
        B.key,
      );
      expect(res.status).toBe(404);
      expect(res.body).toEqual(NOT_FOUND);
    }
    expect(h.stub.requests.length).toBe(calls);
  });

  describe('the /v1 guarantees apply under the prefix', () => {
    it.each(wires)('%s: a body over 100 kb is served', async (endpoint, body) => {
      const content = big(150_000);
      const sent =
        'input' in body
          ? { ...body, input: content }
          : { ...body, messages: [{ role: 'user', content }] };
      const res = await post(`/tier/heavy/v1/${endpoint}`, sent);
      expect(res.status).toBe(200);
      expect(upstreamModel()).toBe('gpt-plain');
    });

    it.each(wires)('%s: an oversized body is a protocol-shaped 413', async (endpoint) => {
      const res = await post(`/tier/heavy/v1/${endpoint}`, { model: 'auto', pad: big(LIMIT) });
      expect(res.status).toBe(413);
      expect(res.body).toHaveProperty('error.message');
      expect((res.body as { type?: string }).type).toBe(
        endpoint === 'messages' ? 'error' : undefined,
      );
    });

    it.each(wires)('%s: malformed JSON is a 400, a missing key a 401', async (endpoint, body) => {
      const type = endpoint === 'messages' ? 'error' : undefined;
      const bad = await request(server)
        .post(`/tier/heavy/v1/${endpoint}`)
        .set('Authorization', `Bearer ${A.key}`)
        .set('content-type', 'application/json')
        .send('{"model":');
      expect(bad.status).toBe(400);
      expect(bad.body).toHaveProperty('error.message');
      expect((bad.body as { type?: string }).type).toBe(type);
      const anon = await request(server).post(`/tier/heavy/v1/${endpoint}`).send(body);
      expect(anon.status).toBe(401);
      expect(anon.body).toHaveProperty('error.message');
      expect((anon.body as { type?: string }).type).toBe(type);
    });

    it('authenticates with x-api-key too, and refuses two disagreeing keys', async () => {
      const ok = await request(server)
        .post('/tier/heavy/v1/messages')
        .set('x-api-key', A.key)
        .send({ model: 'auto', messages, max_tokens: 8 });
      expect(ok.status).toBe(200);
      const both = await post(
        '/tier/heavy/v1/chat/completions',
        { model: 'auto', messages },
        A.key,
        {
          'x-api-key': B.key,
        },
      );
      expect(both.status).toBe(401);
    });
  });

  it('/batches under the prefix is 404 and creates no batch', async () => {
    const calls = h.stub.requests.length;
    const created = await post('/tier/heavy/v1/batches', {
      endpoint: '/v1/chat/completions',
      model: 'gpt-4o',
      requests: [{ custom_id: '1', body: { messages, max_tokens: 8 } }],
    });
    expect(created.status).toBe(404);
    expect(created.body).toHaveProperty('error.type', 'invalid_request_error');
    for (const path of ['batches', 'batches/abc', 'responses/resp_1']) {
      const res = await request(server)
        .get(`/tier/heavy/v1/${path}`)
        .set('Authorization', `Bearer ${A.key}`);
      expect(res.status).toBe(404);
      expect(res.body).toHaveProperty('error.message', 'invalid request');
    }
    expect((await h.port.batchJobs.list(A.principal, { limit: 10 })).rows).toHaveLength(0);
    expect(h.stub.requests.length).toBe(calls);
  });

  it('a pinned bridge tier is refused batch_reserved_tier, never bridged', async () => {
    const lookup = jest.spyOn(h.bridge!.hook, 'lookup');
    for (const pin of [await chat('night'), await chat('night', { stream: true })]) {
      expect(pin.status).toBe(400);
      expect(pin.body).toHaveProperty('error.code', 'batch_reserved_tier');
    }
    const responses = await post('/tier/night/v1/responses', { model: 'auto', input: 'hi' });
    expect(responses.body).toHaveProperty('error.code', 'batch_reserved_tier');
    expect(lookup).not.toHaveBeenCalled();
    expect((await h.port.batchJobs.list(A.principal, { limit: 10 })).rows).toHaveLength(0);
  });

  it('runs no smart layer for a pinned auto request', async () => {
    const classify = jest.spyOn(h.app.get(StructuralRouter), 'classify');
    const plan = jest.spyOn(h.app.get(CascadeRouter), 'plan');
    expect((await chat('heavy')).status).toBe(200);
    expect(classify).not.toHaveBeenCalled();
    expect(plan).not.toHaveBeenCalled();
    // the control: the same request without a pin does reach the structural layer
    expect((await post('/v1/chat/completions', { model: 'auto', messages })).status).toBe(200);
    expect(classify).toHaveBeenCalled();
  });

  describe('the models surface', () => {
    const get = (path: string, anthropic = false) =>
      request(server)
        .get(path)
        .set('Authorization', `Bearer ${A.key}`)
        .set(anthropic ? { 'anthropic-version': '2023-06-01' } : {});

    it.each([false, true])('a good pin lists what /v1 lists (anthropic %s)', async (anthropic) => {
      const plain = await get('/v1/models', anthropic);
      const id = `${A.providers!.plain}:gpt-plain`;
      // a remap value and a tier whose chain cannot serve synchronously both match
      for (const pin of ['heavy', 'shopping', 'night']) {
        const list = await get(`/tier/${pin}/v1/models`, anthropic);
        expect(list.status).toBe(200);
        expect(list.body).toEqual(plain.body);
        const one = await get(`/tier/${pin}/v1/models/${id}`, anthropic);
        expect(one.status).toBe(200);
        expect(one.body).toEqual((await get(`/v1/models/${id}`, anthropic)).body);
      }
    });

    it('a bad pin is 404 tier_not_found in the header-selected envelope', async () => {
      for (const path of ['/tier/nope/v1/models', '/tier/nope/v1/models/auto']) {
        const openai = await get(path);
        expect(openai.status).toBe(404);
        expect(openai.body).toEqual(NOT_FOUND);
        const anthropic = await get(path, true);
        expect(anthropic.status).toBe(404);
        expect(anthropic.body).toEqual({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'routing tier not found' },
        });
      }
    });

    // add-model-listing-scope: narrowing applies under a pin exactly as on /v1.
    it.each([false, true])('a pinned listing narrows too (anthropic %s)', async (anthropic) => {
      const full = (await get('/v1/models', anthropic)).body;
      const short = (await get('/v1/models?scope=tiers', anthropic)).body;
      expect(short.data.length).toBeLessThan(full.data.length);
      expect((await get('/tier/heavy/v1/models?scope=tiers', anthropic)).body).toEqual(short);
      try {
        await h.port.agents.update(A.principal, A.agentId, { modelListing: 'tiers' });
        for (const path of ['/tier/heavy/v1/models', '/tier/heavy/v1/models?scope=all']) {
          expect((await get(path, anthropic)).body).toEqual(short);
        }
        expect((await get('/tier/nope/v1/models', anthropic)).status).toBe(404);
        const id = `${A.providers!.plain}:gpt-plain`;
        expect((await get(`/tier/heavy/v1/models/${id}`, anthropic)).status).toBe(200);
      } finally {
        await h.port.agents.update(A.principal, A.agentId, { modelListing: 'all' });
      }
    });

    // add-tier-limits-to-models-listing: every listing reads one routing snapshot for the
    // tier and `auto` floors, and the pin check reuses its rules.
    it('a listing reads the routing rules once, pinned or not', async () => {
      const list = jest.spyOn(h.port.routingRules, 'list');
      expect((await get('/v1/models')).status).toBe(200);
      expect(list).toHaveBeenCalledTimes(1);
      expect((await get('/tier/heavy/v1/models')).status).toBe(200);
      expect(list).toHaveBeenCalledTimes(2);
    });
  });
});
