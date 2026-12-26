// Tier aliases in the `model` field (add-tier-aliases tasks 2.1, 2.2, 2.3, 2.4 and 3.2), on the
// production-ordered wiring: the real bridge, budget service, recorder, batch and models surface.
import type { Server } from 'node:http';
import request from 'supertest';
import { BudgetService, type BudgetHit } from '../../src/budgets/budget-service';
import {
  createBatchHarness,
  doc,
  item,
  seedTenant,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import { addTier, post, SUBMISSION_HOLD, wire, type Protocol } from '../bridge/support';

const messages = [{ role: 'user', content: 'hi' }];

describe('tier aliases e2e', () => {
  let h: BatchHarness;
  let server: Server;
  let A: Tenant;
  let B: Tenant;

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withBodyCapture: true, withModels: true });
    server = h.app.getHttpServer() as Server;
    A = await seedTenant(h.port, h.pool, 'aliasA', h.stub.url, null);
    B = await seedTenant(h.port, h.pool, 'aliasB', h.stub.url, null);
    await h.pool.query(`UPDATE agent SET bridge_ready = true WHERE id = $1`, [A.agentId]);
    const tier = async (key: string, model: string): Promise<void> => {
      const row = await h.port.tiers.insert(A.principal, { key });
      await h.port.routingEntries.replaceForTier(A.principal, row.id, [A.models[model]!]);
    };
    await tier('heavy', 'gpt-plain');
    await tier('code', 'oai-gpt-4o');
    await addTier(h, A, { tier: 'night', shape: 'ant', model: 'claude-alias-night' });
    for (const [headerValue, target] of [
      ['shopping', 'tier:heavy'],
      ['coding', `model:${A.models['oai-gpt-4o']!}`],
      ['daily', 'tier:code'],
      ['overnight-chat', 'tier:night'],
      ['ghost', 'tier:no-such-tier'],
      // shadowed: a tier key, and an owned model id
      ['heavy', 'tier:code'],
      ['gpt-plain', 'tier:night'],
    ] as const) {
      await h.port.routingRules.insert(A.principal, {
        matchType: 'header',
        headerName: 'x-polyrouter-tier',
        headerValue,
        target,
        priority: 0,
      });
    }
  }, 180_000);

  afterAll(async () => {
    await h.close([A.userId, B.userId]);
  });

  afterEach(() => jest.restoreAllMocks());

  const chat = (model: string, over: Record<string, unknown> = {}, headers = {}, t = A) =>
    post(server, t, 'openai', { model, messages, ...over }, headers);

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
  const jobs = async () => (await h.port.batchJobs.list(A.principal, { limit: 50 })).rows;

  describe('a synchronous request', () => {
    it.each(['openai', 'anthropic'] as const)(
      'is served by the alias’s target and recorded explicit (%s)',
      async (protocol) => {
        for (const [alias, upstream, tierAssigned] of [
          ['shopping', 'gpt-plain', 'heavy'],
          ['coding', 'oai-gpt-4o', null],
        ] as const) {
          await clearRows();
          expect((await post(server, A, protocol, wire(protocol, alias))).status).toBe(200);
          expect(upstreamModel()).toBe(upstream);
          const [row] = await rows(1);
          expect(row).toMatchObject({
            decisionLayer: 'explicit',
            tierAssigned,
            routingReason: `explicit alias ${alias}`,
            routingHeaderName: null,
            routingHeaderValue: null,
          });
        }
      },
    );

    it('leaves the header route of the same value and a shadowing tier key as they were', async () => {
      await clearRows();
      const header = await chat('auto', {}, { 'x-polyrouter-tier': 'shopping' });
      expect(header.status).toBe(200);
      const [row] = await rows(1);
      expect(row).toMatchObject({
        decisionLayer: 'header',
        tierAssigned: 'heavy',
        routingHeaderValue: 'shopping',
      });
      // `heavy` is a tier key and a remap value: the key in `model`, the remap in the header.
      expect((await chat('heavy')).status).toBe(200);
      expect(upstreamModel()).toBe('gpt-plain');
      expect((await chat('auto', {}, { 'x-polyrouter-tier': 'heavy' })).status).toBe(200);
      expect(upstreamModel()).toBe('oai-gpt-4o');
    });

    it('resolves an alias on /v1/responses as it does on the other routes', async () => {
      for (const [alias, upstream, tierAssigned] of [
        ['shopping', 'gpt-plain', 'heavy'],
        ['coding', 'oai-gpt-4o', null],
      ] as const) {
        await clearRows();
        const res = await request(server)
          .post('/v1/responses')
          .set('Authorization', `Bearer ${A.key}`)
          .send({ model: alias, input: 'hi' });
        expect(res.status).toBe(200);
        expect(upstreamModel()).toBe(upstream);
        const [row] = await rows(1);
        expect(row).toMatchObject({
          decisionLayer: 'explicit',
          tierAssigned,
          routingReason: `explicit alias ${alias}`,
        });
      }
    });

    it('wins over a tier path pin, which still serves what it names', async () => {
      for (const pin of ['heavy', 'no-such-tier']) {
        const res = await request(server)
          .post(`/tier/${pin}/v1/chat/completions`)
          .set('Authorization', `Bearer ${A.key}`)
          .send({ model: 'coding', messages });
        expect(res.status).toBe(200);
        expect(upstreamModel()).toBe('oai-gpt-4o');
      }
    });

    it('refuses a deleted target and an unknown name, with no row', async () => {
      await clearRows();
      const calls = h.stub.requests.length;
      for (const protocol of ['openai', 'anthropic'] as const) {
        const gone = await post(server, A, protocol, wire(protocol, 'ghost'));
        expect(gone.status).toBe(400);
        expect(gone.body.error.message).toBe('the routing target could not be resolved');
        const unknown = await post(server, A, protocol, wire(protocol, 'Shopping'));
        expect(unknown.status).toBe(404);
        expect(unknown.body.error.message).toBe('model not found');
      }
      expect((await chat('ghost')).body.error.code).toBe('unresolved_target');
      expect((await chat('no-such-name')).body.error.code).toBe('model_not_found');
      expect(h.stub.requests.length).toBe(calls);
      expect(await rows()).toHaveLength(0);
    });

    it('is unknown to another tenant', async () => {
      const res = await chat('shopping', {}, {}, B);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('model_not_found');
    });
  });

  describe('the batch bridge', () => {
    const bridged = (protocol: Protocol, model: string, text: string) =>
      post(
        server,
        A,
        protocol,
        wire(protocol, model, { messages: [{ role: 'user', content: text }] }),
        SUBMISSION_HOLD,
      );

    it.each(['openai', 'anthropic'] as const)(
      'claims through the alias, re-attaches, and attaches past a budget refusal (%s)',
      async (protocol) => {
        const before = (await jobs()).length;
        const first = await bridged(protocol, 'overnight-chat', `claim ${protocol}`);
        expect(first.status).toBe(429);
        const id = first.headers['x-polyrouter-batch-id'];
        expect(id).toBeDefined();
        const [job] = await jobs();
        expect(job).toMatchObject({ id, tierAssigned: 'night' });

        const retry = await bridged(protocol, 'overnight-chat', `claim ${protocol}`);
        expect(retry.headers['x-polyrouter-batch-id']).toBe(id);

        const budgets = h.app.get(BudgetService);
        jest.spyOn(budgets, 'checkBlocked').mockResolvedValue({
          budget: { id: 'b', name: 'cap', window: 'month', amount: 1, scope: 'global' },
          spentMicros: 2_000_000,
          pendingMicros: 0,
          periodId: 'p',
          periodStart: new Date(),
          resetAt: new Date(Date.now() + 60_000),
        } as unknown as BudgetHit);
        jest.spyOn(budgets, 'notifyBlocked').mockImplementation(() => undefined);
        const reserve = jest.spyOn(budgets, 'reserveForBatch');
        const attached = await bridged(protocol, 'overnight-chat', `claim ${protocol}`);
        expect(attached.status).toBe(429);
        expect(attached.headers['x-polyrouter-batch-id']).toBe(id);
        const refused = await bridged(protocol, 'overnight-chat', `no such job ${protocol}`);
        expect(refused.status).toBe(402);
        expect(reserve).not.toHaveBeenCalled();
        expect(await jobs()).toHaveLength(before + 1);
      },
    );

    it('never bridges the header, a model target, a model id or another tier’s key', async () => {
      const before = (await jobs()).length;
      const lookup = jest.spyOn(h.bridge!.hook, 'lookup');
      const header = await chat('auto', {}, { 'x-polyrouter-tier': 'overnight-chat' });
      expect(header.status).toBe(400);
      expect(header.body.error.code).toBe('batch_reserved_tier');
      // a model target, a value that is an owned model id, and one that is a tier key
      for (const model of ['coding', 'gpt-plain', 'heavy']) {
        expect((await chat(model, {}, SUBMISSION_HOLD)).status).toBe(200);
      }
      expect(lookup).not.toHaveBeenCalled();
      expect(await jobs()).toHaveLength(before);
    });
  });

  describe('POST /v1/batches', () => {
    const submit = (body: string) =>
      request(server)
        .post('/v1/batches')
        .set('Authorization', `Bearer ${A.key}`)
        .set('content-type', 'application/json')
        .send(body);

    it('accepts an alias, on a reserved and an unreserved tier and a model target', async () => {
      for (const [alias, key, tierAssigned] of [
        ['overnight-chat', 'night', 'night'],
        ['daily', 'code', 'code'],
        ['coding', `${A.providers!.oai}:oai-gpt-4o`, null],
      ] as const) {
        const byKey = await submit(doc(key, [item('a')]));
        const byAlias = await submit(doc(alias, [item('a', { model: alias })]));
        expect(byKey.status).toBe(202);
        expect(byAlias.status).toBe(202);
        const all = await jobs();
        const one = all.find((j) => j.id === (byAlias.body as { id: string }).id)!;
        const other = all.find((j) => j.id === (byKey.body as { id: string }).id)!;
        expect(one).toMatchObject({ modelId: other.modelId, tierAssigned });
      }
    });

    it('refuses a differing item model, an unknown alias and a deleted target', async () => {
      const before = (await jobs()).length;
      const creates = h.stub.batches.size;
      const reserve = jest.spyOn(h.app.get(BudgetService), 'reserveForBatch');
      const mixed = await submit(doc('daily', [item('a', { model: 'code' })]));
      expect(mixed.body.error.code).toBe('batch_item_invalid');
      const unknown = await submit(doc('Daily', [item('a')]));
      expect(unknown.body.error.code).toBe('model_not_found');
      const gone = await submit(doc('ghost', [item('a')]));
      expect(gone.body.error.code).toBe('unresolved_target');
      expect(await jobs()).toHaveLength(before);
      expect(h.stub.batches.size).toBe(creates);
      expect(reserve).not.toHaveBeenCalled();
    });
  });

  describe('the models surface', () => {
    const get = (path: string, anthropic = false, t = A) =>
      request(server)
        .get(path)
        .set('Authorization', `Bearer ${t.key}`)
        .set(anthropic ? { 'anthropic-version': '2023-06-01' } : {});
    const ids = (res: request.Response): string[] =>
      (res.body as { data: { id: string }[] }).data.map((e) => e.id);

    it.each([false, true])('lists and retrieves the aliases (anthropic %s)', async (anthropic) => {
      const list = await get('/v1/models', anthropic);
      const all = ids(list);
      const tierKeys = ['code', 'default', 'heavy', 'nightly', 'night'];
      // `auto`, the tier keys, then the aliases, then the models.
      const aliases = all.slice(1 + tierKeys.length, 1 + tierKeys.length + 4);
      expect([...aliases].sort()).toEqual(['coding', 'daily', 'overnight-chat', 'shopping']);
      expect(all).not.toContain('ghost');
      expect(all.filter((id) => id === 'heavy' || id === 'gpt-plain')).toHaveLength(2);
      for (const alias of aliases) {
        const one = await get(`/v1/models/${alias}`, anthropic);
        expect(one.status).toBe(200);
        expect(one.body).toEqual(
          (list.body as { data: { id: string }[] }).data.find((e) => e.id === alias),
        );
        expect(Object.keys(one.body as object).sort()).toEqual(
          anthropic
            ? ['created_at', 'display_name', 'id', 'type']
            : ['created', 'id', 'object', 'owned_by'],
        );
      }
      expect((await get('/v1/models/ghost', anthropic)).status).toBe(404);
    });

    it.each([false, true])(
      'omits them from a tiers listing, lists them under a pin (anthropic %s)',
      async (anthropic) => {
        const full = (await get('/v1/models', anthropic)).body;
        expect((await get('/tier/heavy/v1/models', anthropic)).body).toEqual(full);
        expect((await get('/tier/shopping/v1/models', anthropic)).body).toEqual(full);
        const short = await get('/v1/models?scope=tiers', anthropic);
        expect(ids(short)).not.toContain('shopping');
        expect((await get('/tier/heavy/v1/models?scope=tiers', anthropic)).body).toEqual(
          short.body,
        );
        try {
          await h.port.agents.update(A.principal, A.agentId, { modelListing: 'tiers' });
          for (const path of ['/v1/models', '/v1/models?scope=all']) {
            expect((await get(path, anthropic)).body).toEqual(short.body);
          }
          expect((await get('/v1/models/shopping', anthropic)).status).toBe(200);
          expect((await chat('shopping')).status).toBe(200);
        } finally {
          await h.port.agents.update(A.principal, A.agentId, { modelListing: 'all' });
        }
      },
    );

    it('gives a tenant with no remap rule no alias', async () => {
      const all = ids(await get('/v1/models', false, B));
      expect(all.slice(0, 3)).toEqual(['auto', 'default', 'nightly']);
      expect(all[3]).toContain(':');
      for (const alias of ['shopping', 'coding', 'daily', 'overnight-chat']) {
        expect(all).not.toContain(alias);
        expect((await get(`/v1/models/${alias}`, false, B)).status).toBe(404);
      }
    });
  });
});
