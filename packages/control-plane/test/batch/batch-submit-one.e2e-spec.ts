// prepare-bridge-seams task 8.3: `BatchService.submitOne` end to end — one translated request
// submitted as a one-item batch, on the real batch surface (Postgres + Redis + a stub upstream
// with OpenRouter- and Anthropic-shaped batch routes) and the real poller. The service method
// is called DIRECTLY: nothing outside this suite calls it until the bridge lands.
import { isBatchJobTerminal, type BatchJobStatus } from '@polyrouter/shared';
import type { BatchJobRow } from '@polyrouter/shared/server';
import type { NormalizedRequest } from '@polyrouter/data-plane';
import request from 'supertest';
import type { App } from 'supertest/types';
import { TEXT_ONLY_RULE } from '../../src/batch/batch-ingress';
import { itemRowId } from '../../src/batch/batch-settlement';
import { BatchService, type SubmitOneInput } from '../../src/batch/batch.service';
import { periodInfo } from '../../src/budgets/period';
import { completeStubBatch, type StubBatch } from '../proxy/stub-upstream';
import {
  HEARTBEAT,
  createBatchHarness,
  doc,
  item,
  seedTenant,
  type BatchHarness,
  type Tenant,
} from './harness';

const OPENAI_ENDPOINT = '/v1/chat/completions';
const ANTHROPIC_ENDPOINT = '/v1/messages';
const derive = (jobId: string): string => `pr-${jobId}`;

/** An OpenAI-protocol request as the interactive path would hand it over: a streaming
 * client that asked for the terminal usage chunk. */
const openAiIr = (over: Partial<NormalizedRequest> = {}): NormalizedRequest => ({
  model: 'gpt-4o',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi one' }] }],
  params: { maxOutputTokens: 8 },
  stream: true,
  includeUsage: true,
  ...over,
});

describe('submitOne — a single translated request as a one-item batch (prepare-bridge-seams)', () => {
  let h: BatchHarness;
  let svc: BatchService;
  let server: App;
  const userIds: string[] = [];

  const tenant = async (label: string, budget: { amount: number } | null): Promise<Tenant> => {
    const t = await seedTenant(h.port, h.pool, label, h.stub.url, budget);
    userIds.push(t.userId);
    return t;
  };
  const input = (over: Partial<SubmitOneInput> = {}): SubmitOneInput => ({
    endpoint: OPENAI_ENDPOINT,
    modelField: 'gpt-4o',
    request: openAiIr(),
    chars: 200,
    customIdFor: derive,
    ...over,
  });
  const submitOne = (t: Tenant, over: Partial<SubmitOneInput> = {}): Promise<BatchJobRow> =>
    svc.submitOne(t.principal, t.agentId, input(over));
  const batchesRoute = (key: string, body: string) =>
    request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${key}`)
      .set('Content-Type', 'application/json')
      .send(body);

  const jobOf = async (t: Tenant, id: string): Promise<BatchJobRow> => {
    const row = await h.port.batchJobs.findById(t.principal, id);
    if (row === null) throw new Error(`job ${id} not found`);
    return row;
  };
  const jobsOf = (t: Tenant) =>
    h.port.batchJobs.list(t.principal, { limit: 100 }).then((p) => p.rows);
  const stubOf = async (t: Tenant, id: string): Promise<StubBatch> => {
    const b = h.stub.batches.get((await jobOf(t, id)).upstreamBatchId!);
    if (b === undefined) throw new Error('no stub batch');
    return b;
  };
  const spendKey = (t: Tenant): string =>
    h.counter.key(
      t.userId,
      'global',
      'global',
      'month',
      periodInfo('month', new Date()).periodId,
      'notional',
    );
  const pendingOf = async (t: Tenant): Promise<number> =>
    (await h.counter.readWithPending([spendKey(t)]))[0]!.pending;
  const itemsOf = async (t: Tenant, jobId: string) =>
    (await h.port.requestLogs.list(t.principal)).filter((r) => r.batchId === jobId);
  /** Everything a refusal must leave exactly as it found it. */
  const footprint = async (t: Tenant) => ({
    jobs: (await jobsOf(t)).length,
    pending: await pendingOf(t),
    creates: h.stub.batches.size,
    requests: h.stub.requests.length,
  });
  /** Complete the upstream job and sweep until the row is terminal. */
  const settle = async (t: Tenant, id: string): Promise<BatchJobRow> => {
    completeStubBatch(await stubOf(t, id));
    for (let i = 0; i < 6; i += 1) {
      await h.poller!.sweep();
      const row = await jobOf(t, id);
      if (isBatchJobTerminal(row.status as BatchJobStatus)) return row;
    }
    throw new Error(`job ${id} did not reach a terminal state`);
  };

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true });
    svc = h.app.get(BatchService);
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
  });

  it('submits a streaming OpenAI-protocol request as one non-streaming item, priced and bounded like /v1/batches, and settles it once', async () => {
    const t = await tenant('one-oai', { amount: 10 });

    // The reference: what POST /v1/batches records for the same model and one item.
    const ref = item('ref-1'); // max_tokens 8, the same cap the IR below carries
    const chars = Buffer.byteLength(JSON.stringify(ref));
    const viaBatches = await batchesRoute(t.key, doc('gpt-4o', [ref]));
    expect(viaBatches.status).toBe(202);
    const refRow = await settle(t, viaBatches.body.id as string);
    const prior = await pendingOf(t);
    expect(prior).toBe(0);

    const request = openAiIr();
    const before = structuredClone(request);
    const row = await submitOne(t, { request, chars });

    // One item, the same resolution, snapshot, window and ceiling a batch of one records.
    expect(row.itemCount).toBe(1);
    expect(row.status).toBe('validating');
    expect(row.upstreamBatchId).not.toBeNull();
    const recorded = (r: BatchJobRow) => ({
      providerId: r.providerId,
      modelId: r.modelId,
      tierAssigned: r.tierAssigned,
      endpoint: r.endpoint,
      protocol: r.protocol,
      providerKind: r.providerKind,
      priceMode: r.priceMode,
      inputPriceSnapshot: r.inputPriceSnapshot,
      outputPriceSnapshot: r.outputPriceSnapshot,
      cacheReadPriceSnapshot: r.cacheReadPriceSnapshot,
      cacheWritePriceSnapshot: r.cacheWritePriceSnapshot,
      cacheWrite1hPriceSnapshot: r.cacheWrite1hPriceSnapshot,
      priceVersionId: r.priceVersionId,
      priceSource: r.priceSource,
      completionWindowMs: r.completionWindowMs,
      itemCount: r.itemCount,
      estimatedInputTokens: r.estimatedInputTokens,
      reservedCeilingMicros: r.reservedCeilingMicros,
    });
    expect(recorded(row)).toEqual(recorded(refRow));
    expect(row.modelId).toBe(t.models['gpt-4o']);
    expect(row.priceSource).toBe('listed');
    expect(row.reservedCeilingMicros).toBeGreaterThan(0);
    expect(await pendingOf(t)).toBe(prior + row.reservedCeilingMicros!);

    // The caller's IR is exactly what it was: only the copy was rewritten.
    expect(request).toStrictEqual(before);

    // The upstream create: one item, under the derived id, non-streaming, no usage option.
    const upstream = await stubOf(t, row.id);
    expect(upstream.requests).toHaveLength(1);
    const sent = upstream.requests[0]!;
    expect(sent.custom_id).toBe(derive(row.id));
    expect(sent.body['stream']).not.toBe(true);
    expect('stream_options' in sent.body).toBe(false);

    // It settles like any batch: ONE request_log row, keyed by the job and the derived id,
    // priced from the job's snapshot, and the reservation is back to what it was.
    const done = await settle(t, row.id);
    expect(done.status).toBe('completed');
    const rows = await itemsOf(t, row.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(itemRowId(row.id, derive(row.id)));
    expect(rows[0]).toMatchObject({
      priceMode: 'batch',
      status: 'success',
      inputPriceSnapshot: row.inputPriceSnapshot,
      outputPriceSnapshot: row.outputPriceSnapshot,
    });
    expect(await pendingOf(t)).toBe(prior);

    // The derived item id is stored nowhere: no column of either table holds it.
    const stored = await h.pool.query<{ j: string }>(
      `SELECT row_to_json(b)::text AS j FROM batch_job b WHERE b.id = $1
       UNION ALL
       SELECT row_to_json(r)::text AS j FROM request_log r WHERE r.batch_id = $1`,
      [row.id],
    );
    expect(stored.rows.length).toBeGreaterThanOrEqual(2);
    for (const r of stored.rows) expect(r.j).not.toContain(derive(row.id));
  });

  // add-bridge-dashboard D4: one shared pricing path, so both kinds of job carry the same
  // synchronous price beside the same batch rates, and no batch object shows it.
  it('snapshots the same synchronous price for a /v1/batches job and a submitOne job of one model', async () => {
    const t = await tenant('one-sync', null);
    // The catalog is shared by every run, so the model is named uniquely.
    const model = `claude-sync-${Date.now().toString(36)}`;
    await h.port.models.createForProvider(t.principal, t.providers!.ant, {
      externalModelId: model,
    });
    await h.port.pricing.insertVersion({
      modelKey: `anthropic:${model}`,
      inputPricePer1m: 3,
      outputPricePer1m: 15,
      cacheReadPricePer1m: 0.3,
      cacheWritePricePer1m: 3.75,
      cacheWrite1hPricePer1m: 6,
      batchInputPricePer1m: 1.5,
      batchOutputPricePer1m: 7.5,
      source: 'manual',
      validFrom: new Date(),
    });
    h.anthropicModels.add(model);

    const viaBatches = await batchesRoute(t.key, doc(model, [item('s1')]));
    expect(viaBatches.status).toBe(202);
    const apiRow = await jobOf(t, viaBatches.body.id as string);
    const oneRow = await submitOne(t, { modelField: model, request: openAiIr({ model }) });

    for (const row of [apiRow, oneRow]) {
      expect(row).toMatchObject({
        inputPriceSnapshot: 1.5,
        outputPriceSnapshot: 7.5,
        syncInputPriceSnapshot: 3,
        syncOutputPriceSnapshot: 15,
        syncCacheReadPriceSnapshot: 0.3,
        syncCacheWritePriceSnapshot: 3.75,
        syncCacheWrite1hPriceSnapshot: 6,
        syncPriceSource: 'manual',
        syncEquivalentMicros: null,
      });
    }

    // The batch object an api caller reads carries none of them.
    const read = await request(server)
      .get(`/v1/batches/${apiRow.id}`)
      .set('Authorization', `Bearer ${t.key}`);
    expect(read.status).toBe(200);
    for (const body of [viaBatches.body as object, read.body as object]) {
      expect(Object.keys(body).filter((k) => /sync/i.test(k))).toEqual([]);
      expect(JSON.stringify(body)).not.toMatch(/sync_|syncEquivalent|equivalent/i);
    }
  });

  it('binds an Anthropic-protocol request naming a wholly reserved tier to its lowest-position reserved entry', async () => {
    const t = await tenant('one-ant', null);
    const tier = await h.port.tiers.insert(t.principal, { key: 'bulk' });
    await h.port.routingEntries.replaceForTier(t.principal, tier.id, [
      { modelId: t.models['claude-x']!, mode: 'batch' },
      { modelId: t.models['gpt-4o']!, mode: 'batch' },
    ]);
    const request: NormalizedRequest = {
      model: 'bulk',
      system: [{ type: 'text', text: 'be brief' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      params: { maxOutputTokens: 16 },
      stream: true,
      // A request-level marker (BR-2): it must reach the Anthropic wire exactly as given.
      cacheControl: { type: 'ephemeral' },
    };

    const row = await submitOne(t, { endpoint: ANTHROPIC_ENDPOINT, modelField: 'bulk', request });

    expect(row).toMatchObject({
      modelId: t.models['claude-x'],
      providerId: t.providers!.ant,
      tierAssigned: 'bulk',
      endpoint: ANTHROPIC_ENDPOINT,
      protocol: 'anthropic_compatible',
      itemCount: 1,
    });
    const upstream = await stubOf(t, row.id);
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]!.custom_id).toBe(derive(row.id));
    expect(upstream.requests[0]!.body['stream']).not.toBe(true);
    expect(upstream.requests[0]!.body['cache_control']).toEqual({ type: 'ephemeral' });

    await settle(t, row.id);
    const rows = await itemsOf(t, row.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(itemRowId(row.id, derive(row.id)));
    expect(rows[0]!.priceMode).toBe('batch');
  });

  describe('refusals leave no job row, no reservation and no upstream call', () => {
    let t: Tenant;
    beforeAll(async () => {
      t = await tenant('one-ref', { amount: 10 });
    });
    beforeEach(async () => {
      await h.redis.del(h.counter.pendingKeyFor(spendKey(t)), spendKey(t));
    });

    const refused = async (
      over: Partial<SubmitOneInput>,
      expected: { status: number; code: string },
    ): Promise<string> => {
      const before = await footprint(t);
      let message = '';
      await expect(
        submitOne(t, over).catch((e: { status: number; code: string; publicMessage: string }) => {
          message = e.publicMessage;
          throw e;
        }),
      ).rejects.toMatchObject(expected);
      expect(await footprint(t)).toEqual(before);
      return message;
    };

    it('batches disabled', async () => {
      const cfg = (svc as unknown as { cfg: { enabled: boolean } }).cfg;
      const was = cfg.enabled;
      cfg.enabled = false;
      try {
        await refused({}, { status: 400, code: 'batch_not_supported' });
      } finally {
        cfg.enabled = was;
      }
    });

    it.each([
      ['auto', 'auto', 400, 'batch_auto_not_allowed'],
      ['an empty model field', '  ', 400, 'batch_invalid'],
      ['an unknown model', 'no-such-model', 404, 'model_not_found'],
      ['a batch-only twin', 'gpt-4o:batch', 400, 'batch_only_model'],
      ['a candidate with no batch seam', 'gpt-plain', 400, 'batch_not_supported'],
    ])('%s', async (_label, modelField, status, code) => {
      await refused({ modelField }, { status, code });
    });

    it('an image bound for a text-only batch API, naming the derived id', async () => {
      let derived = '';
      const message = await refused(
        {
          customIdFor: (id) => (derived = derive(id)),
          request: openAiIr({
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: 'what is this' },
                  { type: 'image', data: 'AAAA', mediaType: 'image/png' },
                ],
              },
            ],
          }),
        },
        { status: 400, code: 'batch_item_invalid' },
      );
      expect(derived).not.toBe('');
      expect(message).toContain(`"${derived}"`);
      expect(message).toContain(TEXT_ONLY_RULE);
    });

    it('a block budget that cannot absorb the ceiling discards the row it wrote', async () => {
      // Spend already at the $10 cap: no ceiling fits.
      await h.counter.reconcileMax(spendKey(t), 10_000_000, 3_600_000);
      await refused({}, { status: 402, code: 'budget_exceeded' });
    });
  });

  it('fails the row with its taxonomy kind and releases the reservation when the upstream rejects the create', async () => {
    const t = await tenant('one-rej', { amount: 10 });
    const prior = await pendingOf(t);
    await expect(
      submitOne(t, { modelField: 'batch-srvfail', request: openAiIr({ model: 'batch-srvfail' }) }),
    ).rejects.toMatchObject({ status: 503, code: 'upstream_unavailable' });

    const rows = (await jobsOf(t)).filter((j) => j.modelId === t.models['batch-srvfail']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'failed', errorKind: 'unavailable', itemCount: 1 });
    expect(rows[0]!.terminalAt).not.toBeNull();
    expect(await pendingOf(t)).toBe(prior);
  });
});
