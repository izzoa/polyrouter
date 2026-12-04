// add-bridge-fallback task 13.1: the walk end to end, over the real batch surface, bridge and
// poller, in both client protocols, buffered and streamed. A bridged request is one turn: one
// single-item job at a time on the tier's reserved entries in position order, each at its own
// batch price and never synchronously; a failure that describes the entry walks, one that
// describes the request ends the turn; the next entry is read by position from the chain as it is
// stored now; and nothing a client sees changes at a hop.
import type { ProviderErrorKind } from '@polyrouter/data-plane';
import type { BatchJobRow } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { BatchAdapterFactory } from '../../src/batch/batch.config';
import { BatchService } from '../../src/batch/batch.service';
import { bridgedCustomId } from '../../src/batch/bridged-outcome';
import { periodInfo } from '../../src/budgets/period';
import { bridgeError, bridgedItemError } from '../../src/proxy/proxy-errors';
import { PROXY_RUNTIME, type ProxyRuntime } from '../../src/proxy/proxy.config';
import { completeStubBatch } from '../proxy/stub-upstream';
import {
  HEARTBEAT,
  createBatchHarness,
  doc,
  item,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import { afterPreamble, errorBody, idOf, streamErrors, untilTerminal } from './delivery-support';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  backdate,
  bridgeTenant,
  eventually,
  expectError,
  jobOf,
  jobsOf,
  pastVisibilityGrace,
  post,
  rawCall,
  stubOf,
  sweepAll,
  wire,
  type Protocol,
  type RawCall,
  type RawResponse,
} from './support';
import {
  addWalkTier,
  attemptNo,
  endUpstream,
  failItem,
  heldCall,
  quickWaiters,
  succeed,
  type WalkTier,
} from './walk-support';

const IMAGE_DATA = 'iVBORw0KGgo=';

/** One user turn carrying an image, in the protocol's own content shape. */
const imageMessages = (protocol: Protocol): unknown[] => [
  {
    role: 'user',
    content: [
      { type: 'text', text: 'look' },
      protocol === 'openai'
        ? { type: 'image_url', image_url: { url: `data:image/png;base64,${IMAGE_DATA}` } }
        : { type: 'image', source: { type: 'base64', media_type: 'image/png', data: IMAGE_DATA } },
    ],
  },
];

/** The text a delivered item of this job holds: the stub answers each item with its own id, so a
 * response naming it came from that job and no other. */
const answerOf = (jobId: string): string => `Hello ${bridgedCustomId(jobId)}`;

describe('the bridged walk end to end (add-bridge-fallback task 13.1)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  /** Undoes what a test replaced by hand. */
  const restore: Array<() => void> = [];
  let keepalive: ProxyRuntime['streamKeepalive'];

  const proxyRt = (): { streamKeepalive: ProxyRuntime['streamKeepalive'] } =>
    h.app.get(PROXY_RUNTIME) as { streamKeepalive: ProxyRuntime['streamKeepalive'] };

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    quickWaiters(h);
    keepalive = proxyRt().streamKeepalive;
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    // Earlier tests' jobs are ended, so a sweep here advances only this test's own.
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0,
         terminal_at = now(), bridge_hop_due_at = NULL, bridge_closed_at = COALESCE(bridge_closed_at, now())
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND (status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')
              OR bridge_hop_due_at IS NOT NULL)`,
      [userIds],
    );
    // A held stream sends its transport preamble, so it shows what precedes a result. Late enough
    // that a loaded machine has committed the claim first, so the preamble names the turn.
    proxyRt().streamKeepalive = { heartbeatMs: 100, earlyCommitMs: 5_000 };
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    for (const undo of restore.splice(0)) undo();
    proxyRt().streamKeepalive = keepalive;
    jest.restoreAllMocks();
  });

  const tenant = (label: string, budget: { amount: number } | null = null): Promise<Tenant> =>
    bridgeTenant(h, userIds, label, { budget });

  const track = (call: RawCall): RawCall => {
    open.push(call);
    return call;
  };

  const hold = (
    t: Tenant,
    tier: string,
    protocol: Protocol,
    content: string,
    stream = false,
  ): RawCall => track(heldCall(server, t, tier, { protocol, content, stream }));

  const body = (tier: string, protocol: Protocol, content: string): Record<string, unknown> =>
    wire(protocol, tier, { messages: [{ role: 'user', content }] });

  /** A request that is answered `batch_pending` after a one-second hold, leaving its turn with
   * no waiter: what it started is read back once the create has landed. */
  async function leave(
    t: Tenant,
    tier: string,
    protocol: Protocol,
    content: string,
  ): Promise<BatchJobRow> {
    const res = await post(server, t, protocol, body(tier, protocol, content), SUBMISSION_HOLD);
    expect(res.status).toBe(429);
    return attemptNo(h, t, 1);
  }

  /** Every model an upstream create was sent for, in order, one the upstream rejected included.
   * A create goes through the adapter the service's own factory builds, so that is wrapped. */
  function submitted(): string[] {
    const models: string[] = [];
    const service = h.app.get(BatchService) as unknown as { factory: BatchAdapterFactory };
    const real = service.factory;
    restore.push(() => {
      service.factory = real;
    });
    service.factory = (config, deps) => {
      const adapter = real(config, deps);
      const batch = adapter.batch;
      if (batch === undefined) return adapter;
      Object.defineProperty(adapter, 'batch', {
        configurable: true,
        value: {
          ...batch,
          submit: (...args: Parameters<typeof batch.submit>) => {
            models.push(args[0].model);
            return batch.submit(...args);
          },
        },
      });
      return adapter;
    };
    return models;
  }

  /** Synchronous inference calls the stub saw: the walk makes none. */
  const syncCalls = (): number =>
    h.stub.requests.filter((r) => /\/(chat\/completions|messages)$/.test(r.path.split('?')[0]!))
      .length;

  const batchesOf = (model: string): number =>
    [...h.stub.batches.values()].filter((b) => b.model === model).length;

  /** Fails the attempt's item with exactly this upstream error object. */
  async function failWith(
    t: Tenant,
    jobId: string,
    error: { code: number; message: string },
  ): Promise<BatchJobRow> {
    const upstream = await stubOf(h, t, jobId);
    completeStubBatch(upstream, {
      results: [{ custom_id: upstream.requests[0]!.custom_id, response: null, error }],
    });
    return untilTerminal(h, t, jobId);
  }

  /** Fails the attempt's item with a taxonomy kind no upstream status produces, injected where
   * settlement and delivery read the results. */
  async function failAsKind(t: Tenant, jobId: string, kind: ProviderErrorKind): Promise<void> {
    const upstream = await stubOf(h, t, jobId);
    const customId = upstream.requests[0]!.custom_id;
    const batch = h.app.get(BatchService);
    const real = batch.batchFor.bind(batch);
    jest.spyOn(batch, 'batchFor').mockImplementation(async (...args) => {
      const adapter = await real(...args);
      return {
        ...adapter,
        results: (id, ctx) =>
          id !== upstream.id
            ? adapter.results(id, ctx)
            : (async function* () {
                const failed = {
                  customId,
                  ok: false as const,
                  statusCode: null,
                  kind,
                  reportedFailed: true,
                };
                yield await Promise.resolve(failed);
              })(),
      };
    });
    completeStubBatch(upstream, {
      results: [{ custom_id: customId, response: null, error: { code: 500, message: 'stub' } }],
    });
    await untilTerminal(h, t, jobId);
  }

  /** The answer is the kind's own mapped error, as a one-job bridge renders it. */
  const expectKind = (res: RawResponse, protocol: Protocol, kind: ProviderErrorKind): void => {
    const rendered = bridgedItemError({ kind });
    expect(res.status).toBe(rendered.status);
    expect(errorBody(res, protocol).message).toBe(rendered.message);
    expect(res.headers['x-should-retry']).toBe(rendered.headers?.['x-should-retry']);
  };

  const pendingSpend = async (t: Tenant): Promise<number> =>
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

  const positionsOf = async (t: Tenant): Promise<Array<number | null>> =>
    (await jobsOf(h, t))
      .sort((a, b) => (a.bridgeAttempt ?? 0) - (b.bridgeAttempt ?? 0))
      .map((j) => j.bridgeEntryPosition);

  /** Rewrites the tier's chain as these model ids, all reserved unless named otherwise. */
  const rechain = (
    t: Tenant,
    walk: WalkTier,
    models: ReadonlyArray<{ modelId: string; mode?: 'any' | 'batch' }>,
  ): Promise<unknown> =>
    h.port.routingEntries.replaceForTier(
      t.principal,
      walk.tierId,
      models.map((m) => ({ modelId: m.modelId, mode: m.mode ?? 'batch' })),
    );

  /** A priced model that is not on any walk tier's chain yet. */
  async function spare(t: Tenant, label: string): Promise<{ modelId: string; model: string }> {
    const walk = await addWalkTier(h, t, label, [{ shape: 'or' }]);
    return { modelId: walk.entries[0]!.modelId, model: walk.entries[0]!.model };
  }

  // skip-unbuildable-bridge-entries: a provider no adapter can be built for never blocks the
  // entries after it, at the first attempt or at a hop.
  it('passes over a reserved entry whose provider setup is broken', async () => {
    const t = await tenant('w-broken');
    const breakProvider = (providerId: string): Promise<unknown> =>
      h.pool.query(`UPDATE provider SET base_url = NULL WHERE id = $1`, [providerId]);

    // At a hop: the middle entry is broken before the first one fails.
    const mid = await addWalkTier(h, t, 'brokenmid', [
      { shape: 'oai' },
      { shape: 'ant' },
      { shape: 'or' },
    ]);
    const call = hold(t, mid.tier, 'openai', 'hop past the broken entry');
    const a = await attemptNo(h, t, 1);
    await breakProvider(mid.entries[1]!.providerId);
    await failItem(h, t, a.id, 429);
    const b = await attemptNo(h, t, 2);
    expect(b).toMatchObject({ modelId: mid.entries[2]!.modelId, bridgeEntryPosition: 2 });
    await succeed(h, t, b.id);
    expect((await call.done).status).toBe(200);

    // At a first attempt: the preferred entry (now broken) leaves no row and the next serves.
    const first = await addWalkTier(h, t, 'brokenfirst', [{ shape: 'ant' }, { shape: 'oai' }]);
    const before = (await jobsOf(h, t)).length;
    const res = await post(
      server,
      t,
      'openai',
      body(first.tier, 'openai', 'start on the second'),
      SUBMISSION_HOLD,
    );
    expect(res.status).toBe(429);
    const added = (await jobsOf(h, t)).filter((j) => j.modelId === first.entries[1]!.modelId);
    expect(added).toHaveLength(1);
    expect(added[0]!.bridgeEntryPosition).toBe(1);
    expect(await jobsOf(h, t)).toHaveLength(before + 1);

    // With no entry that can serve: that entry's 503, and nothing is written.
    const none = await addWalkTier(h, t, 'brokenonly', [{ shape: 'ant' }]);
    const refused = await post(server, t, 'openai', body(none.tier, 'openai', 'nobody can'));
    expect(refused.status).toBe(503);
    expect(JSON.stringify(refused.body)).toContain('provider has no base_url');
    expect(refused.headers['x-polyrouter-batch-id']).toBeUndefined();
    expect(await jobsOf(h, t)).toHaveLength(before + 1);
  }, 120_000);

  describe.each(PROTOCOLS)('%s clients', (protocol) => {
    const p = protocol[0]!;

    it('falls through to the next reserved entry as its own job at that entry’s price, never synchronously', async () => {
      const t = await tenant(`w-fall-${p}`);
      const walk = await addWalkTier(h, t, `fall${p}`, [
        { shape: 'ant' },
        { shape: 'oai' },
        { shape: 'or' },
      ]);
      const [, second, third] = walk.entries;
      // B's own batch rate, so its snapshot is told apart from A's.
      await h.pool.query(
        `UPDATE model SET listed_input_price_per_1m = 2.5, listed_output_price_per_1m = 9
         WHERE provider_id = $1 AND external_model_id = $2`,
        [second!.providerId, `${second!.model}:batch`],
      );
      const before = syncCalls();
      const call = track(
        rawCall(
          server,
          t,
          protocol,
          wire(protocol, walk.tier, {
            stream: true,
            ...(protocol === 'openai' ? { stream_options: { include_usage: true } } : {}),
          }),
          { 'x-polyrouter-bridge-hold': '120' },
        ),
      );
      const a = await attemptNo(h, t, 1);
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      expect(b).toMatchObject({
        modelId: second!.modelId,
        bridgeTurnId: a.id,
        bridgeEntryPosition: 1,
        itemCount: 1,
        inputPriceSnapshot: 2.5,
        outputPriceSnapshot: 9,
        priceMode: 'batch',
      });
      const sent = (await stubOf(h, t, b.id)).requests;
      expect(sent).toHaveLength(1);
      expect(sent[0]!.custom_id).toBe(bridgedCustomId(b.id));
      expect(sent[0]!.body['stream'] ?? false).toBe(false);
      expect(sent[0]!.body['stream_options']).toBeUndefined();
      // A keeps its row, its price and its outcome.
      expect(await jobOf(h, t, a.id)).toMatchObject({
        status: 'completed',
        errorKind: 'rate_limit',
        inputPriceSnapshot: 1.25,
        outputPriceSnapshot: 5,
      });
      await succeed(h, t, b.id);
      const res = await call.done;
      expect(res.status).toBe(200);
      expect(res.text).toContain(answerOf(b.id));
      expect(idOf(res)).toBe(a.id);
      // C is untouched, and no synchronous call was made for any entry.
      expect(await jobsOf(h, t)).toHaveLength(2);
      expect(batchesOf(third!.model)).toBe(0);
      expect(syncCalls()).toBe(before);
    }, 60_000);

    it('falls through a rejected create at once, with no retry of that entry', async () => {
      const t = await tenant(`w-reject-${p}`);
      const walk = await addWalkTier(h, t, `rej${p}`, [
        { shape: 'or', marker: 'create529' },
        { shape: 'ant' },
      ]);
      const sent = submitted();
      const call = hold(t, walk.tier, protocol, 'rejected create');
      const b = await attemptNo(h, t, 2);
      const a = (await jobsOf(h, t)).find((j) => (j.bridgeAttempt ?? 1) === 1)!;
      expect(a).toMatchObject({
        status: 'failed',
        errorKind: 'unavailable',
        settledCostMicros: 0,
        upstreamBatchId: null,
      });
      await succeed(h, t, b.id);
      const res = await call.done;
      expect(res.status).toBe(200);
      expect(res.text).toContain(answerOf(b.id));
      expect(sent).toEqual([walk.entries[0]!.model, walk.entries[1]!.model]);
    }, 60_000);

    it.each([
      ['permission', { code: 403, message: 'stub item failure' }],
      ['unknown_model', { code: 404, message: 'the model was not found' }],
      ['auth', { code: 401, message: 'stub item failure' }],
      ['rate_limit', { code: 429, message: 'stub item failure' }],
      ['unavailable', { code: 503, message: 'stub item failure' }],
      ['insufficient_funds', { code: 402, message: 'stub item failure' }],
      ['upstream_rejected', { code: 418, message: 'stub item failure' }],
      ['credential', null],
    ] as const)(
      'walks an item that failed as %s',
      async (kind, error) => {
        const t = await tenant(`w-k-${kind}-${p}`);
        const walk = await addWalkTier(h, t, `k-${kind}-${p}`, [{ shape: 'or' }, { shape: 'oai' }]);
        const call = hold(t, walk.tier, protocol, `walk ${kind}`);
        const a = await attemptNo(h, t, 1);
        if (error === null) await failAsKind(t, a.id, 'credential');
        else await failWith(t, a.id, error);
        const b = await attemptNo(h, t, 2);
        expect((await jobOf(h, t, a.id)).errorKind).toBe(kind);
        expect(b.bridgeEntryPosition).toBe(1);
        await succeed(h, t, b.id);
        const res = await call.done;
        expect(res.status).toBe(200);
        expect(res.text).toContain(answerOf(b.id));
      },
      60_000,
    );

    it.each([
      ['a job the upstream failed with no item', 'failed'],
      ['a job that expired', 'expired'],
      ['a job whose provider was removed', 'provider_missing'],
      ['a job the upstream no longer knows', 'submit_lost'],
    ] as const)(
      'walks %s',
      async (_name, ending) => {
        const t = await tenant(`w-end-${ending}-${p}`);
        const walk = await addWalkTier(h, t, `end-${ending}-${p}`, [
          { shape: 'or' },
          { shape: 'oai' },
        ]);
        const call = hold(t, walk.tier, protocol, `walk ${ending}`);
        const a = await attemptNo(h, t, 1);
        if (ending === 'failed' || ending === 'expired') {
          await endUpstream(h, t, a.id, ending);
        } else {
          if (ending === 'provider_missing') {
            await h.pool.query('DELETE FROM provider WHERE id = $1', [a.providerId]);
          } else {
            // The first entry is OpenRouter-shaped: a not-found inside its visibility grace is
            // "not yet visible", so the job is back-dated past the grace before the upstream forgets it.
            await pastVisibilityGrace(h, a.id);
            (await stubOf(h, t, a.id)).gone = true;
          }
          await untilTerminal(h, t, a.id);
        }
        const b = await attemptNo(h, t, 2);
        const ended = await jobOf(h, t, a.id);
        if (ending === 'expired') expect(ended.status).toBe('expired');
        else expect(ended.status).toBe('failed');
        if (ending === 'provider_missing' || ending === 'submit_lost') {
          expect(ended.errorKind).toBe(ending);
        }
        expect(b.bridgeEntryPosition).toBe(1);
        await succeed(h, t, b.id);
        const res = await call.done;
        expect(res.status).toBe(200);
        expect(res.text).toContain(answerOf(b.id));
      },
      60_000,
    );

    it.each([
      ['bad_request', { code: 400, message: 'stub item failure' }],
      ['policy_block', { code: 451, message: 'stub item failure' }],
      ['content_policy', null],
      ['oversized_response', null],
    ] as const)(
      'ends the turn on %s with its own answer and no second job',
      async (kind, error) => {
        const t = await tenant(`w-stop-${kind}-${p}`);
        const walk = await addWalkTier(h, t, `stop-${kind}-${p}`, [
          { shape: 'or' },
          { shape: 'oai' },
        ]);
        const call = hold(t, walk.tier, protocol, `stop ${kind}`);
        const a = await attemptNo(h, t, 1);
        if (error === null) await failAsKind(t, a.id, kind);
        else await failWith(t, a.id, error);
        const res = await call.done;
        expectKind(res, protocol, kind);
        expect(idOf(res)).toBe(a.id);
        expect(await jobsOf(h, t)).toHaveLength(1);
        expect(batchesOf(walk.entries[1]!.model)).toBe(0);
        expect((await jobOf(h, t, a.id)).bridgeHopDueAt).toBeNull();
      },
      60_000,
    );

    it('keeps a final-entry permission failure on the fixed windows and redelivers it', async () => {
      const t = await tenant(`w-final-perm-${p}`);
      const walk = await addWalkTier(h, t, `fperm${p}`, [{ shape: 'or' }, { shape: 'or' }]);
      const call = hold(t, walk.tier, protocol, 'final permission');
      const a = await attemptNo(h, t, 1);
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      await failItem(h, t, b.id, 403);
      const first = await call.done;
      expectKind(first, protocol, 'permission');
      expect(first.headers['x-should-retry']).toBe('false');
      expect((await jobOf(h, t, b.id)).bridgeClosedAt).toBeNull();
      const again = await hold(t, walk.tier, protocol, 'final permission').done;
      expectKind(again, protocol, 'permission');
      expect(idOf(again)).toBe(a.id);
      expect(await jobsOf(h, t)).toHaveLength(2);
    }, 60_000);

    it('closes the claim at once on a final-entry oversized_response, so a retry is new work', async () => {
      const t = await tenant(`w-final-big-${p}`);
      const walk = await addWalkTier(h, t, `fbig${p}`, [{ shape: 'or' }, { shape: 'or' }]);
      const call = hold(t, walk.tier, protocol, 'final oversized');
      const a = await attemptNo(h, t, 1);
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      await failAsKind(t, b.id, 'oversized_response');
      expectKind(await call.done, protocol, 'oversized_response');
      expect((await jobOf(h, t, b.id)).bridgeClosedAt).not.toBeNull();
      jest.restoreAllMocks();
      hold(t, walk.tier, protocol, 'final oversized');
      const fresh = await eventually(
        async () => (await jobsOf(h, t)).find((j) => j.id !== a.id && j.id !== b.id) ?? null,
        'a new turn',
      );
      expect(fresh).toMatchObject({ bridgeTurnId: fresh.id, bridgeAttempt: 1 });
    }, 60_000);

    it('goes to the next entry by position when the owner deleted the one in between', async () => {
      const t = await tenant(`w-del-${p}`);
      const walk = await addWalkTier(h, t, `del${p}`, [
        { shape: 'or' },
        { shape: 'or' },
        { shape: 'oai' },
      ]);
      const a = await leave(t, walk.tier, protocol, 'deleted entry');
      await failItem(h, t, a.id, 429);
      await h.pool.query(`DELETE FROM routing_entry WHERE tier_id = $1 AND position = 1`, [
        walk.tierId,
      ]);
      hold(t, walk.tier, protocol, 'deleted entry');
      const b = await attemptNo(h, t, 2);
      expect(b).toMatchObject({ modelId: walk.entries[2]!.modelId, bridgeEntryPosition: 2 });
      expect(batchesOf(walk.entries[1]!.model)).toBe(0);
    }, 60_000);

    it('goes to an entry the owner added above the last attempt’s position', async () => {
      const t = await tenant(`w-add-${p}`);
      const walk = await addWalkTier(h, t, `add${p}`, [{ shape: 'or' }, { shape: 'or' }]);
      const added = await spare(t, `addx${p}`);
      const a = await leave(t, walk.tier, protocol, 'added entry');
      await failItem(h, t, a.id, 429);
      await rechain(t, walk, [
        { modelId: walk.entries[0]!.modelId },
        { modelId: added.modelId },
        { modelId: walk.entries[1]!.modelId },
      ]);
      hold(t, walk.tier, protocol, 'added entry');
      const b = await attemptNo(h, t, 2);
      expect(b).toMatchObject({ modelId: added.modelId, bridgeEntryPosition: 1 });
    }, 60_000);

    it('never tries an entry at or below the last attempt’s position', async () => {
      const t = await tenant(`w-below-${p}`);
      const walk = await addWalkTier(h, t, `blw${p}`, [
        { shape: 'or' },
        { shape: 'or' },
        { shape: 'oai' },
      ]);
      const below = await spare(t, `blwx${p}`);
      const call = hold(t, walk.tier, protocol, 'entry below');
      const a = await attemptNo(h, t, 1);
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      // A new entry takes position 0: it is below the position the turn has reached.
      await rechain(t, walk, [
        { modelId: below.modelId },
        { modelId: walk.entries[1]!.modelId },
        { modelId: walk.entries[2]!.modelId },
      ]);
      await failItem(h, t, b.id, 429);
      const c = await attemptNo(h, t, 3);
      expect(c).toMatchObject({ modelId: walk.entries[2]!.modelId, bridgeEntryPosition: 2 });
      await succeed(h, t, c.id);
      expect((await call.done).status).toBe(200);
      expect(batchesOf(below.model)).toBe(0);
      expect(await positionsOf(t)).toEqual([0, 1, 2]);
    }, 60_000);

    it('never tries an unreserved entry: a chain no longer wholly reserved takes no hop', async () => {
      const t = await tenant(`w-unres-${p}`);
      const walk = await addWalkTier(h, t, `unr${p}`, [{ shape: 'or' }, { shape: 'oai' }]);
      const a = await leave(t, walk.tier, protocol, 'unreserved entry');
      await failItem(h, t, a.id, 429);
      await rechain(t, walk, [
        { modelId: walk.entries[0]!.modelId },
        { modelId: walk.entries[1]!.modelId, mode: 'any' },
      ]);
      const res = await hold(t, walk.tier, protocol, 'unreserved entry').done;
      expectKind(res, protocol, 'rate_limit');
      expect(await jobsOf(h, t)).toHaveLength(1);
      expect(batchesOf(walk.entries[1]!.model)).toBe(0);
    }, 60_000);

    it('starts an image request on the first entry that takes images, with no row for the first', async () => {
      const t = await tenant(`w-image-${p}`);
      const walk = await addWalkTier(h, t, `img${p}`, [{ shape: 'or' }, { shape: 'ant' }]);
      const call = track(
        rawCall(
          server,
          t,
          protocol,
          wire(protocol, walk.tier, { messages: imageMessages(protocol) }),
          { 'x-polyrouter-bridge-hold': '120' },
        ),
      );
      const a = await attemptNo(h, t, 1);
      expect(a).toMatchObject({ modelId: walk.entries[1]!.modelId, bridgeEntryPosition: 1 });
      expect(await jobsOf(h, t)).toHaveLength(1);
      expect(batchesOf(walk.entries[0]!.model)).toBe(0);
      await succeed(h, t, a.id);
      expect((await call.done).status).toBe(200);
    }, 60_000);

    it('refuses a request no entry can serve with the first entry’s own refusal, writing nothing', async () => {
      const t = await tenant(`w-none-${p}`, { amount: 100 });
      const walk = await addWalkTier(h, t, `none${p}`, [{ shape: 'or' }, { shape: 'ant' }]);
      // The second entry has no batch rate, so under a block budget its ceiling is unbounded:
      // a different refusal from the first entry's text-only one.
      await h.pool.query(`DELETE FROM model WHERE provider_id = $1 AND external_model_id = $2`, [
        walk.entries[1]!.providerId,
        `${walk.entries[1]!.model}:batch`,
      ]);
      const sent = submitted();
      const refusal = bridgeError('batch_item_invalid_text_only');
      const res = await post(
        server,
        t,
        protocol,
        wire(protocol, walk.tier, { messages: imageMessages(protocol) }),
      );
      expectError(res, protocol, {
        status: refusal.status,
        code: 'batch_item_invalid',
        message: refusal.message,
      });
      expect(res.headers['x-polyrouter-batch-id']).toBeUndefined();
      expect(await jobsOf(h, t)).toEqual([]);
      expect(await pendingSpend(t)).toBe(0);
      expect(sent).toEqual([]);

      // A tier of that one entry answers the same, byte for byte, as it did without the walk.
      const one = await addWalkTier(h, t, `one${p}`, [{ shape: 'or' }]);
      const alone = await post(
        server,
        t,
        protocol,
        wire(protocol, one.tier, { messages: imageMessages(protocol) }),
      );
      expect(alone.status).toBe(res.status);
      expect(alone.body).toEqual(res.body);
      expect(await jobsOf(h, t)).toEqual([]);
    }, 60_000);

    it('submits a /v1/batches naming the tier to the first reserved entry only, and refuses a synchronous request', async () => {
      const t = await tenant(`w-batches-${p}`);
      const walk = await addWalkTier(h, t, `bat${p}`, [{ shape: 'or' }, { shape: 'oai' }]);
      const sent = submitted();
      const before = syncCalls();
      const batch = await request(server)
        .post('/v1/batches')
        .set('Authorization', `Bearer ${t.key}`)
        .set('Content-Type', 'application/json')
        .send(doc(walk.tier, [item('only')]));
      expect(batch.status).toBeLessThan(300);
      expect(sent).toEqual([walk.entries[0]!.model]);
      // Reached by a header rather than the model field, the tier never bridges.
      const sync = await post(server, t, protocol, wire(protocol, 'auto'), {
        'x-polyrouter-tier': walk.tier,
      });
      expectError(sync, protocol, {
        status: 400,
        code: 'batch_reserved_tier',
        message: /reserved for batch requests/,
      });
      expect(sent).toHaveLength(1);
      expect(syncCalls()).toBe(before);
    }, 60_000);

    it('holds a stream across a hop with only transport before the result, then delivers the final attempt, and redelivers it byte for byte', async () => {
      const t = await tenant(`w-stream-${p}`);
      const walk = await addWalkTier(h, t, `str${p}`, [{ shape: 'or' }, { shape: 'oai' }]);
      const call = hold(t, walk.tier, protocol, 'held stream', true);
      const a = await attemptNo(h, t, 1);
      await eventually(
        () => call.snapshot().text.includes(': keep-alive'),
        'the transport preamble',
        30_000,
      );
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      // Heartbeats later, still nothing but comments: no frame, header or error at the hop.
      const seen = call.snapshot().chunks.length;
      await eventually(() => call.snapshot().chunks.length >= seen + 3, 'more keepalives');
      expect(call.snapshot()).toMatchObject({ status: 200, ended: false });
      expect(call.snapshot().text).toMatch(/^(: keep-alive\n\n)+$/);
      expect(idOf(call.snapshot())).toBe(a.id);
      await succeed(h, t, b.id);
      const res = await call.done;
      const result = afterPreamble(res.text);
      expect(result).toContain(answerOf(b.id));
      expect(result).not.toContain(bridgedCustomId(a.id));
      expect(streamErrors(res, protocol)).toEqual([]);

      const again = await hold(t, walk.tier, protocol, 'held stream', true).done;
      expect(afterPreamble(again.text)).toBe(result);
      expect(idOf(again)).toBe(a.id);
      expect(await jobsOf(h, t)).toHaveLength(2);
    }, 60_000);

    it('holds a buffered request across a hop with nothing sent, then answers from the final attempt, byte for byte on a retry', async () => {
      const t = await tenant(`w-buffered-${p}`);
      const walk = await addWalkTier(h, t, `buf${p}`, [{ shape: 'or' }, { shape: 'oai' }]);
      const call = hold(t, walk.tier, protocol, 'held buffered');
      const a = await attemptNo(h, t, 1);
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      expect(call.snapshot()).toMatchObject({ status: 0, text: '' });
      await succeed(h, t, b.id);
      const res = await call.done;
      expect(res.status).toBe(200);
      expect(res.text).toContain(answerOf(b.id));
      expect(idOf(res)).toBe(a.id);
      const again = await hold(t, walk.tier, protocol, 'held buffered').done;
      expect(again.status).toBe(200);
      expect(again.text).toBe(res.text);
      expect(idOf(again)).toBe(a.id);
    }, 60_000);

    it('ends a stream whose turn fails after its preamble with exactly one error frame', async () => {
      const t = await tenant(`w-fail-${p}`);
      const walk = await addWalkTier(h, t, `fai${p}`, [{ shape: 'or' }, { shape: 'oai' }]);
      const call = hold(t, walk.tier, protocol, 'failing stream', true);
      const a = await attemptNo(h, t, 1);
      await eventually(
        () => call.snapshot().text.includes(': keep-alive'),
        'the transport preamble',
        30_000,
      );
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      await failItem(h, t, b.id, 429);
      const res = await call.done;
      expect(res.status).toBe(200);
      const errors = streamErrors(res, protocol);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toBe(bridgedItemError({ kind: 'rate_limit' }).message);
      // One frame after the preamble, and nothing any model produced.
      expect(
        afterPreamble(res.text)
          .split('\n\n')
          .filter((block) => block.includes('data: ') && !block.includes('[DONE]')),
      ).toHaveLength(1);
      expect(res.text).not.toContain('Hello');
    }, 60_000);

    it('takes no hop while the previous attempt could still deliver', async () => {
      const t = await tenant(`w-wait-${p}`);
      const walk = await addWalkTier(h, t, `wai${p}`, [{ shape: 'or' }, { shape: 'oai' }]);
      const call = hold(t, walk.tier, protocol, 'still running');
      const a = await attemptNo(h, t, 1);
      const unchanged = async (status: string): Promise<void> => {
        for (let i = 0; i < 3; i += 1) {
          await sweepAll(h);
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        expect((await jobOf(h, t, a.id)).status).toBe(status);
        expect(await jobsOf(h, t)).toHaveLength(1);
      };
      (await stubOf(h, t, a.id)).status = 'in_progress';
      await unchanged('in_progress');
      // Past its deadline the lane cancels it; until the upstream confirms, no hop.
      await h.pool.query(
        `UPDATE batch_job SET bridge_deadline_at = now() - interval '1 second' WHERE id = $1`,
        [a.id],
      );
      await unchanged('cancelling');
      (await stubOf(h, t, a.id)).status = 'cancelled';
      await untilTerminal(h, t, a.id);
      const b = await attemptNo(h, t, 2);
      await succeed(h, t, b.id);
      expect((await call.done).status).toBe(200);
    }, 60_000);

    it('takes no hop past an ambiguous create', async () => {
      const t = await tenant(`w-ambig-${p}`);
      const walk = await addWalkTier(h, t, `amb${p}`, [
        { shape: 'oai', marker: 'createlost' },
        { shape: 'or' },
      ]);
      hold(t, walk.tier, protocol, 'ambiguous create');
      const a = await eventually(
        async () => (await jobsOf(h, t))[0] ?? null,
        'the claim of the ambiguous create',
      );
      // Past the grace a create may still be running in, the row is `submission_unknown`.
      await backdate(h, a.id, 150_000);
      for (let i = 0; i < 3; i += 1) await sweepAll(h);
      expect(await jobOf(h, t, a.id)).toMatchObject({
        status: 'submission_unknown',
        bridgeHopDueAt: null,
        upstreamBatchId: null,
      });
      expect(await jobsOf(h, t)).toHaveLength(1);
    }, 60_000);

    it('reserves one ceiling at a time, each at its own entry’s price, and none at the end', async () => {
      const t = await tenant(`w-spend-${p}`, { amount: 100 });
      const walk = await addWalkTier(h, t, `spd${p}`, [{ shape: 'or' }, { shape: 'or' }]);
      await h.pool.query(
        `UPDATE model SET listed_output_price_per_1m = 50 WHERE provider_id = $1 AND external_model_id = $2`,
        [walk.entries[1]!.providerId, `${walk.entries[1]!.model}:batch`],
      );
      const call = hold(t, walk.tier, protocol, 'one ceiling');
      const a = await attemptNo(h, t, 1);
      await eventually(async () => (await pendingSpend(t)) > 0, 'the first reservation');
      const first = await pendingSpend(t);
      expect(first).toBe((await jobOf(h, t, a.id)).reservedCeilingMicros);
      await failItem(h, t, a.id, 429);
      const b = await attemptNo(h, t, 2);
      const second = (await jobOf(h, t, b.id)).reservedCeilingMicros!;
      expect(second).toBeGreaterThan(first);
      await eventually(
        async () => (await pendingSpend(t)) === second,
        'one reservation, the second attempt’s own',
      );
      await succeed(h, t, b.id);
      expect((await call.done).status).toBe(200);
      expect(await pendingSpend(t)).toBe(0);
    }, 60_000);
  });
});
