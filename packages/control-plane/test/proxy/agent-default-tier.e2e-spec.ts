// An agent's default tier on the request path and the models listing (add-agent-default-tier
// tasks 3.3, 4.1, 4.3), on the production-ordered wiring of the batch harness: the real guard,
// bridge and recorder. That harness stubs the structural and cascade services; the automatic-
// layer cases are in structural-routing.e2e-spec.ts.
import type { Server } from 'node:http';
import request from 'supertest';
import { mintAgentKey } from '../../src/agents/agent-keys';
import {
  createBatchHarness,
  HMAC,
  seedTenant,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import { addTier } from '../bridge/support';

const messages = [{ role: 'user', content: 'hi' }];
interface Agent {
  id: string;
  key: string;
}
interface Entry {
  id: string;
  [field: string]: unknown;
}

describe('agent default tier e2e', () => {
  let h: BatchHarness;
  let server: Server;
  let A: Tenant;
  let B: Tenant;
  let second: Agent;
  let unpinned: Agent;
  let bobs: Agent;

  const pin = (tenant: Tenant, agentId: string, defaultTierKey: string | null) =>
    h.port.agents.update(tenant.principal, agentId, { defaultTierKey });

  const addAgent = async (tenant: Tenant, name: string): Promise<Agent> => {
    const minted = mintAgentKey(HMAC);
    const row = await h.port.agents.insert(tenant.principal, {
      name,
      harnessType: 'curl',
      apiKeyHash: minted.hash,
      apiKeyPrefix: minted.prefix,
    });
    return { id: row.id, key: minted.key };
  };

  /** A tier of fresh models on the plain provider, each listing this context window. */
  const tier = async (tenant: Tenant, key: string, windows: number[]): Promise<string> => {
    const ids: string[] = [];
    for (const [i, listedContextWindow] of windows.entries()) {
      const model = await h.port.models.createForProvider(
        tenant.principal,
        tenant.providers!.plain,
        {
          externalModelId: `dt-${key}-${String(i)}-${tenant.userId.slice(0, 6)}`,
          listedContextWindow,
        },
      );
      ids.push(model!.id);
    }
    const row = await h.port.tiers.insert(tenant.principal, { key });
    await h.port.routingEntries.replaceForTier(tenant.principal, row.id, ids);
    return row.id;
  };

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withBodyCapture: true, withModels: true });
    server = h.app.getHttpServer() as Server;
    A = await seedTenant(h.port, h.pool, 'dtA', h.stub.url, null);
    B = await seedTenant(h.port, h.pool, 'dtB', h.stub.url, null);
    await tier(A, 'heavy', [200_000, 128_000]);
    await tier(A, 'other', [64_000]);
    await tier(A, 'small', [8000]);
    await tier(B, 'heavy', [32_000]);
    await h.port.tiers.insert(A.principal, { key: 'hollow' });
    await addTier(h, A, { tier: 'night', shape: 'ant', model: 'claude-dt-night' });
    second = await addAgent(A, 'second');
    unpinned = await addAgent(A, 'unpinned');
    bobs = { id: B.agentId, key: B.key };
  }, 180_000);

  afterAll(async () => {
    await h.close([A.userId, B.userId]);
  });

  beforeEach(async () => {
    await pin(A, A.agentId, 'heavy');
    await pin(A, second.id, 'other');
    await pin(B, B.agentId, 'heavy');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const rule of await h.port.routingRules.list(A.principal)) {
      await h.port.routingRules.remove(A.principal, rule.id);
    }
  });

  const rule = (matchType: string, target: string, over: Record<string, unknown> = {}) =>
    h.port.routingRules.insert(A.principal, {
      matchType,
      headerName: 'x-polyrouter-tier',
      target,
      priority: 0,
      ...over,
    });

  const post = (path: string, body: object, key = A.key, headers: Record<string, string> = {}) =>
    request(server).post(path).set('Authorization', `Bearer ${key}`).set(headers).send(body);
  const chat = (over: object = {}, key = A.key, headers: Record<string, string> = {}) =>
    post('/v1/chat/completions', { model: 'auto', messages, ...over }, key, headers);

  const upstreamModel = (): string =>
    (h.stub.requests[h.stub.requests.length - 1]!.body as { model: string }).model;
  const servedBy = (tierKey: string, tenant = A): RegExp =>
    new RegExp(`^dt-${tierKey}-0-${tenant.userId.slice(0, 6)}$`);

  /** The one row a request wrote. */
  async function rowOf(send: () => request.Test, status = 200, tenant = A) {
    await h.writer!.flush();
    const before = new Set((await h.port.requestLogs.list(tenant.principal)).map((r) => r.id));
    const res = await send();
    expect(res.status).toBe(status);
    const deadline = Date.now() + 30_000;
    for (;;) {
      await h.writer!.flush();
      const added = (await h.port.requestLogs.list(tenant.principal)).filter(
        (r) => !before.has(r.id),
      );
      if (added.length > 0 || Date.now() > deadline) {
        expect(added).toHaveLength(1);
        return added[0]!;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const wires = [
    ['chat/completions', { messages }],
    ['messages', { messages, max_tokens: 16 }],
    ['responses', { input: 'hi' }],
  ] as const;

  describe.each(wires)('%s', (endpoint, body) => {
    it.each([
      ['buffered', 'auto', false],
      ['streamed', 'auto', true],
      ['buffered', '', false],
      ['streamed', '', true],
    ] as const)('lands on the pinned tier (%s, model %j)', async (_kind, model, stream) => {
      const row = await rowOf(() => post(`/v1/${endpoint}`, { ...body, model, stream }));
      expect(upstreamModel()).toMatch(servedBy('heavy'));
      expect(row).toMatchObject({
        decisionLayer: 'agent',
        tierAssigned: 'heavy',
        routingReason: 'agent default tier heavy',
        routingHeaderName: null,
        routingHeaderValue: null,
        structuralScore: null,
        structuralBand: null,
        semanticBand: null,
        workloadClass: null,
      });
    });
  });

  it('two agents of one owner land on their own pins; an unpinned one is unchanged', async () => {
    const mine = await rowOf(() => chat({}, second.key));
    expect(mine).toMatchObject({ decisionLayer: 'agent', tierAssigned: 'other' });
    const plain = await rowOf(() => chat({}, unpinned.key));
    expect(plain).toMatchObject({ decisionLayer: 'default', tierAssigned: 'default' });
    expect(plain.routingReason).not.toContain('agent');
  });

  it('everything more specific wins over the pin', async () => {
    await rule('header', 'tier:small', { headerName: 'x-env', headerValue: 'prod' });
    await rule('header', 'tier:small', { headerValue: 'shopping' });
    const cases: [() => request.Test, string, string][] = [
      [() => chat({ model: 'oai-gpt-4o' }), 'explicit', ''],
      [() => chat({ model: 'other' }), 'explicit', 'other'],
      [() => chat({ model: 'shopping' }), 'explicit', 'small'],
      [() => chat({}, A.key, { 'x-polyrouter-tier': 'other' }), 'header', 'other'],
      [() => chat({}, A.key, { 'x-env': 'prod' }), 'header', 'small'],
      [() => post('/tier/other/v1/chat/completions', { model: 'auto', messages }), 'path', 'other'],
    ];
    for (const [send, layer, tierKey] of cases) {
      const row = await rowOf(send);
      expect(row.decisionLayer).toBe(layer);
      expect(row.tierAssigned ?? '').toBe(tierKey);
    }
  });

  it('wins over a default rule, and an unrecognized model is still unknown', async () => {
    await rule('default', 'tier:small');
    expect(await rowOf(() => chat())).toMatchObject({ decisionLayer: 'agent' });
    expect(await rowOf(() => chat({}, unpinned.key))).toMatchObject({ tierAssigned: 'small' });
    const calls = h.stub.requests.length;
    const res = await chat({ model: 'vendor-model-x' });
    expect(res.status).toBe(404);
    expect((res.body as { error: { code: string } }).error.code).toBe('model_not_found');
    expect(h.stub.requests.length).toBe(calls);
  });

  it('a deleted pinned tier degrades, says so, and recreating the key rebinds', async () => {
    const tierId = await tier(A, 'doomed', [16_000]);
    await pin(A, A.agentId, 'doomed');
    await h.port.tiers.remove(A.principal, tierId);
    const note = '(agent default tier "doomed" unavailable)';
    for (const model of ['', 'auto']) {
      const row = await rowOf(() => chat({ model }));
      expect(row).toMatchObject({ decisionLayer: 'default', tierAssigned: 'default' });
      expect(row.routingReason).toContain(note);
    }
    const again = await h.port.tiers.insert(A.principal, { key: 'doomed' });
    const model = (await h.port.models.listForPrincipal(A.principal)).find((m) =>
      servedBy('doomed').test(m.externalModelId),
    )!;
    await h.port.routingEntries.replaceForTier(A.principal, again.id, [model.id]);
    expect(await rowOf(() => chat())).toMatchObject({
      decisionLayer: 'agent',
      tierAssigned: 'doomed',
    });
    expect(upstreamModel()).toMatch(servedBy('doomed'));
  });

  it('a pinned tier that cannot serve is its own error, and nothing is bridged', async () => {
    const lookup = jest.spyOn(h.bridge!.hook, 'lookup');
    const calls = h.stub.requests.length;
    for (const [key, code] of [
      ['hollow', 'empty_tier'],
      ['night', 'batch_reserved_tier'],
    ] as const) {
      await pin(A, A.agentId, key);
      for (const res of [
        await chat(),
        await chat({ stream: true }),
        await post('/v1/responses', { model: 'auto', input: 'hi' }),
      ]) {
        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty('error.code', code);
      }
    }
    expect(h.stub.requests.length).toBe(calls);
    expect(lookup).not.toHaveBeenCalled();
    expect((await h.port.batchJobs.list(A.principal, { limit: 10 })).rows).toHaveLength(0);
  });

  it('a pin on another tenant’s tier key reaches nothing of theirs', async () => {
    await pin(B, B.agentId, 'other');
    const row = await rowOf(() => chat({}, bobs.key), 200, B);
    expect(row).toMatchObject({ decisionLayer: 'default', tierAssigned: 'default' });
  });

  describe('the models listing', () => {
    const get = (path: string, key = A.key, anthropic = false) =>
      request(server)
        .get(path)
        .set('Authorization', `Bearer ${key}`)
        .set(anthropic ? { 'anthropic-version': '2023-06-01' } : {});
    const list = async (key = A.key, path = '/v1/models', anthropic = false): Promise<Entry[]> => {
      const res = await get(path, key, anthropic);
      expect(res.status).toBe(200);
      return (res.body as { data: Entry[] }).data;
    };
    const auto = (entries: Entry[]): Entry => entries.find((e) => e.id === 'auto')!;
    const rest = (entries: Entry[]): Entry[] => entries.filter((e) => e.id !== 'auto');

    it('each key gets its own pin’s auto figure and identical other entries', async () => {
      const [first, other, none] = [await list(), await list(second.key), await list(unpinned.key)];
      expect(auto(first)).toMatchObject({ context_window: 128_000, context_length: 128_000 });
      expect(auto(first)).not.toHaveProperty('pricing');
      expect(auto(other)).toMatchObject({ context_window: 64_000 });
      expect(rest(first)).toEqual(rest(none));
      expect(rest(other)).toEqual(rest(none));
    });

    it('each tenant’s pin on the same key carries only its own floor', async () => {
      expect(auto(await list(bobs.key))).toMatchObject({ context_window: 32_000 });
      expect(auto(await list())).toMatchObject({ context_window: 128_000 });
    });

    it('a deleted pin is the instance-wide figure; recreating restores the pinned one', async () => {
      await rule('auto_low', 'tier:small');
      await rule('default', 'tier:other');
      const tierId = await tier(A, 'brief', [48_000]);
      await pin(A, A.agentId, 'brief');
      expect(auto(await list())).toMatchObject({ context_window: 48_000 });
      await h.port.tiers.remove(A.principal, tierId);
      expect(auto(await list())).toEqual(auto(await list(unpinned.key)));
      expect(auto(await list())).toMatchObject({ context_window: 8000 });
      await h.port.tiers.insert(A.principal, { key: 'brief' });
      // recreated but empty: the pinned figure is bare, as the request would be refused
      expect(auto(await list())).not.toHaveProperty('context_window');
    });

    it.each(['hollow', 'night'])(
      'a pinned tier that cannot serve (%s) leaves auto bare',
      async (k) => {
        const before = await list();
        await pin(A, A.agentId, k);
        const after = await list();
        for (const field of ['context_window', 'context_length', 'max_input_tokens']) {
          expect(auto(after)).not.toHaveProperty(field);
        }
        expect(rest(after)).toEqual(rest(before));
      },
    );

    it.each([false, true])(
      'retrieve, the prefix and the tiers scope carry the same auto (anthropic %s)',
      async (anthropic) => {
        const full = auto(await list(A.key, '/v1/models', anthropic));
        const one = await get('/v1/models/auto', A.key, anthropic);
        expect(one.body).toEqual(full);
        for (const path of ['/tier/other/v1/models', '/v1/models?scope=tiers']) {
          expect(auto(await list(A.key, path, anthropic))).toEqual(full);
        }
        expect((await get('/tier/other/v1/models/auto', A.key, anthropic)).body).toEqual(full);
        await h.port.agents.update(A.principal, A.agentId, { modelListing: 'tiers' });
        try {
          expect(auto(await list(A.key, '/v1/models', anthropic))).toEqual(full);
        } finally {
          await h.port.agents.update(A.principal, A.agentId, { modelListing: 'all' });
        }
      },
    );

    it('the advertised window gates nothing', async () => {
      const content = 'word '.repeat(300);
      await tier(A, 'tiny-window', [10]);
      await pin(A, A.agentId, 'tiny-window');
      expect(auto(await list())).toMatchObject({ context_window: 10 });
      const row = await rowOf(() => chat({ messages: [{ role: 'user', content }] }));
      expect(row).toMatchObject({ decisionLayer: 'agent', tierAssigned: 'tiny-window' });
    });
  });
});
