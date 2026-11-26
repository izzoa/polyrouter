// add-batch-bridge tasks 11.1 and 11.2, against the real batch surface (Postgres, Redis, a stub
// upstream serving OpenAI-, Anthropic- and OpenRouter-shaped batch routes) with the bridge and the
// real poller:
//
//  - 11.1: a bridged job's ONE parent row, through settlement (an item) or through the outcome
//    helper (a job that ends with no settled item): its status, kind, billing and cost for every
//    job-level outcome, decided by what happened to the job and by PROVABILITY, never by the kind
//    the row recorded; settlement's cache-write pricing keys on the job's snapshotted upstream
//    protocol (BR-2's U7);
//  - 11.2: exactly one parent row however many attempts reached the job, none through the
//    recorder or the in-flight registry, and a reservation made once and released at the end.
//
// Each case reads the rows straight from Postgres, so a column the API hides is still checked.
import { randomUUID } from 'node:crypto';
import type { BatchItemOutcome } from '@polyrouter/data-plane';
import type { BatchJobRow } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { itemRowId } from '../../src/batch/batch-settlement';
import { bridgedCustomId, recordBridgedJobOutcome } from '../../src/batch/bridged-outcome';
import { BudgetService } from '../../src/budgets/budget-service';
import { periodInfo } from '../../src/budgets/period';
import { RequestRecorder } from '../../src/recording/request-recorder';
import { completeStubBatch, echoStubCustomIds, type StubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import { liveJob, untilTerminal } from './delivery-support';
import {
  PROTOCOLS,
  SUBMISSION_HOLD,
  addTier,
  backdate,
  bridgeTenant,
  eventually,
  jobOf,
  jobsOf,
  post as rawPost,
  rawCall,
  runtime,
  settle,
  sweepAll,
  wire,
  type RawCall,
} from './support';

const MINUTE = 60_000;
const HOUR = 3_600_000;
/** Past the 120 s submitting grace and the 10-minute claim window, inside nothing else. */
const PAST_GRACE_MS = 150_000;

interface LogRow {
  id: string;
  agent_id: string;
  status: string;
  error_kind: string | null;
  error_status: number | null;
  error_message: string | null;
  billed: boolean | null;
  cost: number | null;
  usage_estimated: boolean;
  price_mode: string | null;
  batch_id: string | null;
  routing_reason: string;
  decision_layer: string;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number | null;
  input_price_snapshot: number | null;
  output_price_snapshot: number | null;
  attempt_failures: unknown;
  route_legs: unknown;
  committed_ms: number | null;
}

describe('bridged recording (add-batch-bridge tasks 11.1 and 11.2)', () => {
  let h: BatchHarness;
  // Block-budget enforcement fails closed on a stale heartbeat, so the heartbeat is refreshed
  // right before each call: a loaded machine must not make this suite's own steps the reason a
  // budgeted request is refused with a 503.
  const post: typeof rawPost = (server, t, protocol, body, headers = {}) => {
    void h.redis.set(HEARTBEAT, String(Date.now()));
    return rawPost(server, t, protocol, body, headers);
  };
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    // A listing is a shared view of one upstream key: an earlier case's batch must never be a
    // candidate or an entry in a later case's.
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0, terminal_at = now()
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')`,
      [userIds],
    );
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    h.stub.heldCreates.release();
    jest.restoreAllMocks();
  });

  const tenant = (label: string, budget: { amount: number } | null = null): Promise<Tenant> =>
    bridgeTenant(h, userIds, label, { budget });

  /** Every request-log row of a bridged job. */
  const rowsOf = async (jobId: string): Promise<LogRow[]> =>
    (await h.pool.query<LogRow>('SELECT * FROM request_log WHERE batch_id = $1', [jobId])).rows;

  /** The job's one row. */
  async function theRow(jobId: string): Promise<LogRow> {
    const rows = await rowsOf(jobId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(itemRowId(jobId, bridgedCustomId(jobId)));
    return rows[0]!;
  }

  /** The shape of every no-item row: the estimate, flagged, on the job's own snapshot. */
  function expectOutcomeRow(row: LogRow, job: BatchJobRow): void {
    expect(row).toMatchObject({
      usage_estimated: true,
      price_mode: 'batch',
      batch_id: job.id,
      decision_layer: 'explicit',
      input_tokens: job.estimatedInputTokens,
      output_tokens: 0,
      input_price_snapshot: job.inputPriceSnapshot,
      output_price_snapshot: job.outputPriceSnapshot,
    });
    expect(row.routing_reason).toBe(`explicit tier ${job.tierAssigned!} batch bridge`);
    // No synchronous walk exists for a bridged job.
    expect(row.attempt_failures).toBeNull();
    expect(row.route_legs).toBeNull();
    expect(row.committed_ms).toBeNull();
  }

  /** The estimate a billed outcome row records: the job's input estimate at its snapshot. */
  const estimateOf = (job: BatchJobRow): number =>
    (job.estimatedInputTokens / 1_000_000) * job.inputPriceSnapshot!;

  const sweep = async (times = 1): Promise<void> => {
    for (let i = 0; i < times; i += 1) await sweepAll(h);
  };
  const cancelViaAgent = (t: Tenant, id: string) =>
    request(server).post(`/v1/batches/${id}/cancel`).set('Authorization', `Bearer ${t.key}`);

  // ---------------------------------------------------------------------------------- 11.1
  describe('a job that ends with no settled item writes its one row (task 11.1)', () => {
    it.each(['or', 'oai'] as const)(
      'an upstream job ended `failed` with no item records upstream_rejected, not billed (%s)',
      async (shape) => {
        const t = await tenant(`failed-${shape}`);
        const j = await liveJob(h, server, t, `failed-${shape}`, { shape });
        j.upstream.status = 'failed';
        const done = await untilTerminal(h, t, j.job.id);
        expect(done.status).toBe('failed');
        const row = await theRow(j.job.id);
        expectOutcomeRow(row, done);
        expect(row).toMatchObject({
          status: 'error',
          error_kind: 'upstream_rejected',
          error_status: null,
          error_message: null,
          billed: false,
          cost: 0,
        });
      },
    );

    it.each([
      ['its results are unreadable at settlement', null],
      ['its results hold no line carrying its custom_id', []],
    ] as const)(
      'an upstream job ended `completed` whose %s keeps the estimate, billed',
      async (_name, results) => {
        const t = await tenant(`completed-${results === null ? 'gone' : 'empty'}`);
        const j = await liveJob(h, server, t, `completed-${results === null ? 'gone' : 'empty'}`, {
          shape: 'oai',
        });
        j.upstream.status = 'completed';
        j.upstream.results = results === null ? null : [];
        const done = await untilTerminal(h, t, j.job.id);
        const row = await theRow(j.job.id);
        expectOutcomeRow(row, done);
        expect(row).toMatchObject({
          status: 'error',
          error_kind: 'upstream_rejected',
          error_status: null,
          billed: true,
        });
        expect(row.cost).toBeCloseTo(estimateOf(done), 12);
        expect(row.cost).toBeGreaterThan(0);
      },
    );

    it.each(['oai', 'ant'] as const)(
      'an expiry with no item records `expired`, not billed (%s)',
      async (shape) => {
        const t = await tenant(`expired-${shape}`);
        const j = await liveJob(h, server, t, `expired-${shape}`, { shape });
        j.upstream.status = 'expired';
        const done = await untilTerminal(h, t, j.job.id);
        expect(done.status).toBe('expired');
        const row = await theRow(j.job.id);
        expectOutcomeRow(row, done);
        expect(row).toMatchObject({
          status: 'error',
          error_kind: 'expired',
          billed: false,
          cost: 0,
        });
      },
    );

    it('a job its owner cancelled with no item ran records status cancelled, not billed', async () => {
      const t = await tenant('owner-cancel');
      const j = await liveJob(h, server, t, 'owner-cancel', { shape: 'oai' });
      expect((await cancelViaAgent(t, j.job.id)).status).toBe(202);
      expect(j.upstream.cancel_initiated).toBe(true);
      j.upstream.status = 'cancelled';
      const done = await untilTerminal(h, t, j.job.id);
      expect(done.status).toBe('cancelled');
      const row = await theRow(j.job.id);
      expectOutcomeRow(row, done);
      expect(row).toMatchObject({
        status: 'cancelled',
        error_kind: null,
        billed: false,
        cost: 0,
      });
    });

    it('an upstream that no longer knows the job (404) records submit_lost, not billed: the absence is proven', async () => {
      const t = await tenant('gone-404');
      const j = await liveJob(h, server, t, 'gone-404', { shape: 'ant' });
      j.upstream.gone = true;
      const done = await untilTerminal(h, t, j.job.id);
      expect(done).toMatchObject({ status: 'failed', errorKind: 'submit_lost' });
      const row = await theRow(j.job.id);
      expectOutcomeRow(row, done);
      expect(row).toMatchObject({
        status: 'error',
        error_kind: 'submit_lost',
        billed: false,
        cost: 0,
      });
    });

    it('a 404 past the local window records `expired`, not billed', async () => {
      const t = await tenant('gone-expired');
      const j = await liveJob(h, server, t, 'gone-expired', { shape: 'or' });
      j.upstream.gone = true;
      await backdate(h, j.job.id, 26 * HOUR);
      const done = await untilTerminal(h, t, j.job.id);
      expect(done.status).toBe('expired');
      expect(await theRow(j.job.id)).toMatchObject({
        status: 'error',
        error_kind: 'expired',
        billed: false,
        cost: 0,
      });
    });

    it('a job whose provider was deleted records provider_missing, billed at the estimate', async () => {
      const t = await tenant('provider-missing');
      const j = await liveJob(h, server, t, 'provider-missing', { shape: 'or' });
      await h.pool.query('DELETE FROM provider WHERE id = $1', [t.providers!.or]);
      const done = await untilTerminal(h, t, j.job.id);
      expect(done).toMatchObject({ status: 'failed', errorKind: 'provider_missing' });
      const row = await theRow(j.job.id);
      expectOutcomeRow(row, done);
      expect(row).toMatchObject({
        status: 'error',
        error_kind: 'provider_missing',
        billed: true,
      });
      expect(row.cost).toBeCloseTo(estimateOf(done), 12);
    });

    // -------------------------------------------------- unadopted rows: provable absence
    /** A bridged request whose create is ambiguous: the row is committed, no id ever lands. */
    async function unadopted(
      t: Tenant,
      shape: 'oai' | 'ant',
      marker: 'createlost' | 'createdrop',
      label: string,
    ): Promise<BatchJobRow> {
      const tier = await addTier(h, t, { tier: `t-${label}`, shape, model: `${label}-${marker}` });
      await post(server, t, 'openai', wire('openai', tier.tier), SUBMISSION_HOLD);
      const job = (await jobsOf(h, t))[0]!;
      expect(job.upstreamBatchId).toBeNull();
      return job;
    }

    /** Past the 6 h reconciliation window: the first sweep moves the row to submission_unknown,
     * the second, after the window has run out, ends it. */
    async function reconcileToTheEnd(t: Tenant, job: BatchJobRow): Promise<BatchJobRow> {
      await backdate(h, job.id, PAST_GRACE_MS);
      await sweep(2);
      expect((await jobOf(h, t, job.id)).status).toBe('submission_unknown');
      await backdate(h, job.id, 7 * HOUR);
      return untilTerminal(h, t, job.id);
    }

    /** An OpenAI listing entry created `agoMs` ago: what an id-echoing listing reaches back to. */
    function listOldBatch(agoMs: number): void {
      const old: StubBatch = {
        id: `batch_oai_old_${randomUUID()}`,
        model: 'older',
        endpoint: '/v1/chat/completions',
        status: 'completed',
        created_at: Math.floor((Date.now() - agoMs) / 1000),
        requests: [],
        results: [],
        cancel_initiated: false,
        jobId: null,
      };
      h.stub.batches.set(old.id, old);
    }

    it('an unadopted Anthropic row failed submit_unresolved is billed: its listing echoes no id, so the provider may have run it', async () => {
      const t = await tenant('unres-ant');
      const job = await unadopted(t, 'ant', 'createlost', 'unres-ant');
      const done = await reconcileToTheEnd(t, job);
      expect(done).toMatchObject({ status: 'failed', errorKind: 'submit_unresolved' });
      const row = await theRow(job.id);
      expectOutcomeRow(row, done);
      expect(row).toMatchObject({
        status: 'error',
        error_kind: 'submit_unresolved',
        billed: true,
      });
      expect(row.cost).toBeCloseTo(estimateOf(done), 12);
    });

    it('an OpenAI row whose listing reaches back past submitted_at without its id is not billed', async () => {
      const t = await tenant('unres-oai-proof');
      const job = await unadopted(t, 'oai', 'createlost', 'unres-oai-proof');
      listOldBatch(9 * HOUR);
      const done = await reconcileToTheEnd(t, job);
      expect(done).toMatchObject({ status: 'failed', errorKind: 'submit_unresolved' });
      expect(await theRow(job.id)).toMatchObject({
        status: 'error',
        error_kind: 'submit_unresolved',
        billed: false,
        cost: 0,
      });
    });

    it('an OpenAI row whose listing does not reach back is billed: its absence was not proven', async () => {
      const t = await tenant('unres-oai-noproof');
      const job = await unadopted(t, 'oai', 'createlost', 'unres-oai-noproof');
      const done = await reconcileToTheEnd(t, job);
      const row = await theRow(job.id);
      expect(row).toMatchObject({ status: 'error', error_kind: 'submit_unresolved', billed: true });
      expect(row.cost).toBeCloseTo(estimateOf(done), 12);
    });

    it('the recorded kind does not decide the bill: a cancel_requested row recorded submit_lost is billed on Anthropic and not on OpenAI', async () => {
      const ta = await tenant('kind-ant');
      const ant = await unadopted(ta, 'ant', 'createlost', 'kind-ant');
      expect((await cancelViaAgent(ta, ant.id)).status).toBe(202);
      const antDone = await reconcileToTheEnd(ta, ant);
      expect(antDone).toMatchObject({ status: 'failed', errorKind: 'submit_lost' });
      const antRow = await theRow(ant.id);
      expect(antRow).toMatchObject({ error_kind: 'submit_lost', billed: true });
      expect(antRow.cost).toBeCloseTo(estimateOf(antDone), 12);

      const to = await tenant('kind-oai');
      const oai = await unadopted(to, 'oai', 'createlost', 'kind-oai');
      expect((await cancelViaAgent(to, oai.id)).status).toBe(202);
      listOldBatch(9 * HOUR);
      const oaiDone = await reconcileToTheEnd(to, oai);
      expect(oaiDone).toMatchObject({ status: 'failed', errorKind: 'submit_lost' });
      expect(await theRow(oai.id)).toMatchObject({
        error_kind: 'submit_lost',
        billed: false,
        cost: 0,
      });
    });

    it('a match-adopted batch whose custom_id echo fails verification settles nothing and keeps the estimate, billed', async () => {
      const t = await tenant('echo-failed');
      const job = await unadopted(t, 'ant', 'createdrop', 'echo-failed');
      const upstream = [...h.stub.batches.values()].find((b) =>
        b.requests.some((r) => r.custom_id === bridgedCustomId(job.id)),
      )!;
      // Aged together, so the match window still holds.
      await backdate(h, job.id, PAST_GRACE_MS);
      upstream.created_at -= Math.round(PAST_GRACE_MS / 1000);
      await sweep(2);
      expect(await jobOf(h, t, job.id)).toMatchObject({
        upstreamBatchId: upstream.id,
        bridgeEchoUnverified: true,
      });
      completeStubBatch(upstream);
      echoStubCustomIds(upstream, 'not-this-jobs-token');
      const done = await untilTerminal(h, t, job.id);
      expect(done).toMatchObject({
        status: 'failed',
        errorKind: 'submit_unresolved',
        bridgeEchoUnverified: true,
      });
      const row = await theRow(job.id);
      expectOutcomeRow(row, done);
      expect(row).toMatchObject({ status: 'error', error_kind: 'submit_unresolved', billed: true });
      expect(row.cost).toBeCloseTo(estimateOf(done), 12);
    });

    it('a settled item leaves only its item row, and a replay or a second finish inserts nothing', async () => {
      const t = await tenant('settled');
      const j = await liveJob(h, server, t, 'settled', { shape: 'or' });
      const done = await settle(h, t, j.job.id);
      expect(done.status).toBe('completed');
      const row = await theRow(j.job.id);
      expect(row).toMatchObject({
        status: 'success',
        billed: true,
        usage_estimated: false,
        price_mode: 'batch',
        decision_layer: 'explicit',
        routing_reason: `explicit tier ${j.tier.tier} batch bridge`,
        input_tokens: 5,
        output_tokens: 3,
      });
      expect(row.attempt_failures).toBeNull();
      expect(row.route_legs).toBeNull();
      expect(row.committed_ms).toBeNull();

      // The outcome helper is insert-once under the item's id: it cannot add a second row.
      expect(
        await recordBridgedJobOutcome(h.port, done, {
          status: 'error',
          kind: 'expired',
          billed: false,
        }),
      ).toBe(false);
      // A re-run settlement, and further sweeps, insert nothing either.
      const replay = await h.settlement!.settle(
        done,
        (async function* (): AsyncIterable<BatchItemOutcome> {
          await Promise.resolve();
          yield {
            customId: bridgedCustomId(done.id),
            ok: true,
            statusCode: 200,
            response: {
              id: 'r',
              model: 'm',
              content: [],
              stopReason: 'stop',
              usage: { inputTokens: 5, outputTokens: 3 },
            },
          };
        })(),
        new Date(),
        'Stub',
      );
      expect(replay.inserted).toBe(0);
      await sweep(2);
      expect(await rowsOf(j.job.id)).toHaveLength(1);
    });

    // ------------------------------------------------------------ U7: price by the protocol
    it('prices a bridged OpenAI-protocol cache write with no write rate at the input rate (U7)', async () => {
      const t = await tenant('u7-openai');
      const j = await liveJob(h, server, t, 'u7-openai', { shape: 'or' });
      completeStubBatch(j.upstream);
      j.upstream.results![0]!.response!.body['usage'] = {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cache_write_tokens: 500 },
      };
      const done = await untilTerminal(h, t, j.job.id);
      const row = await theRow(j.job.id);
      expect(row.cache_write_tokens).toBe(500);
      // The snapshot holds no write rate; the write is priced at the snapshot's input rate.
      const inRate = done.inputPriceSnapshot!;
      const outRate = done.outputPriceSnapshot!;
      expect(done.cacheWritePriceSnapshot).toBeNull();
      expect(row.cost).toBeCloseTo(
        (row.input_tokens * inRate + row.output_tokens * outRate + 500 * inRate) / 1e6,
        12,
      );
    });

    it('leaves a bridged Anthropic-protocol cache write with no write rate an unknown cost (U7)', async () => {
      const t = await tenant('u7-anthropic');
      const j = await liveJob(h, server, t, 'u7-anthropic', { shape: 'ant' });
      completeStubBatch(j.upstream);
      j.upstream.results![0]!.response!.body['usage'] = {
        input_tokens: 100,
        output_tokens: 20,
        cache_creation_input_tokens: 500,
      };
      await untilTerminal(h, t, j.job.id);
      const row = await theRow(j.job.id);
      expect(row.cache_write_tokens).toBe(500);
      expect(row).toMatchObject({ status: 'success', billed: true, cost: null });
    });
  });

  // ---------------------------------------------------------------------------------- 11.2
  describe.each(PROTOCOLS)('exactly one parent row, %s client (task 11.2)', (protocol) => {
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

    it('a first attempt, two retries, a stream re-send, an abort and two redeliveries leave one row, and nothing is recorded or published for any attempt', async () => {
      const t = await tenant(`one-row-${protocol}`, { amount: 100 });
      const tier = await addTier(h, t, {
        tier: `t-one-${protocol}`,
        shape: 'or',
        model: `one-row-${protocol}`,
      });
      const body = wire(protocol, tier.tier);
      const record = jest.spyOn(h.app.get(RequestRecorder), 'record');
      const mark = jest.spyOn(h.inflight!, 'mark');
      const budgets = h.app.get(BudgetService);
      const reserveReal = budgets.reserveForBatch.bind(budgets);
      const baseline = h.stub.batches.size;
      // How many batch creates the upstream had received when each reservation was added.
      const createsSeen: number[] = [];
      const reserve = jest
        .spyOn(budgets, 'reserveForBatch')
        .mockImplementation((...args: Parameters<typeof reserveReal>) => {
          createsSeen.push(h.stub.batches.size - baseline);
          return reserveReal(...args);
        });

      // The first attempt claims the job; two retries re-attach to it.
      const first = await post(server, t, protocol, body, SUBMISSION_HOLD);
      expect(first.status).toBe(429);
      const jobId = first.headers['x-polyrouter-batch-id'] as string;
      expect(jobId).toBeDefined();
      const claimed = await jobOf(h, t, jobId);
      expect(claimed.reservedCeilingMicros).toBeGreaterThan(0);
      expect(await pendingOf(t)).toBe(claimed.reservedCeilingMicros);
      for (let i = 0; i < 2; i += 1) {
        const retry = await post(server, t, protocol, body, SUBMISSION_HOLD);
        expect(retry.status).toBe(429);
        expect(retry.headers['x-polyrouter-batch-id']).toBe(jobId);
      }
      // A stream re-send of the same request: the same job (the fingerprint ignores `stream`).
      const resend = await post(server, t, protocol, { ...body, stream: true }, SUBMISSION_HOLD);
      expect(resend.status).toBe(429);
      expect(resend.headers['x-polyrouter-batch-id']).toBe(jobId);
      // A client that leaves a hold: it writes nothing and the job keeps running.
      const leaving = rawCall(server, t, protocol, body, { 'x-polyrouter-bridge-hold': '30' });
      open.push(leaving);
      await eventually(() => h.waiters!.hasLiveWaiter(jobId), 'the retry to hold');
      leaving.abort();
      await eventually(() => !h.waiters!.hasLiveWaiter(jobId), 'the abort to release the waiter');
      expect(await jobsOf(h, t)).toHaveLength(1);

      // Re-attaches reserved nothing, and the one reservation came before the one create.
      expect(reserve).toHaveBeenCalledTimes(1);
      expect(createsSeen).toEqual([0]);
      expect(await pendingOf(t)).toBe(claimed.reservedCeilingMicros);

      // The job completes; its result is delivered, then redelivered twice.
      const done = await settle(h, t, jobId);
      expect(await pendingOf(t)).toBe(0); // released at the terminal status
      const delivered = await post(server, t, protocol, body, SUBMISSION_HOLD);
      expect(delivered.status).toBe(200);
      expect(delivered.headers['x-polyrouter-batch-id']).toBe(jobId);
      // A price change after the fact must not move the recorded row.
      await h.pool.query(
        `UPDATE model SET listed_input_price_per_1m = 99 WHERE provider_id = $1 AND external_model_id = $2`,
        [t.providers!.or, `${tier.model}:batch`],
      );
      const before = await theRow(jobId);
      for (let i = 0; i < 2; i += 1) {
        const again = await post(server, t, protocol, body, SUBMISSION_HOLD);
        expect(again.status).toBe(200);
      }
      // One reservation per job, and none made by any re-attach or redelivery.
      expect(reserve).toHaveBeenCalledTimes(1);
      expect(await pendingOf(t)).toBe(0);

      // Exactly one row for the whole turn, keyed by the job, on the job's snapshot verbatim.
      const all = (
        await h.pool.query<LogRow>('SELECT * FROM request_log WHERE agent_id = $1', [t.agentId])
      ).rows;
      expect(all).toHaveLength(1);
      expect(all[0]).toEqual(before);
      expect(all[0]).toMatchObject({
        id: itemRowId(jobId, bridgedCustomId(jobId)),
        price_mode: 'batch',
        batch_id: jobId,
        status: 'success',
        input_price_snapshot: done.inputPriceSnapshot,
        output_price_snapshot: done.outputPriceSnapshot,
      });
      // No attempt's admission id, no cancelled row for the abort.
      expect(all.some((r) => r.status === 'cancelled')).toBe(false);
      // No attempt reached the recorder or the in-flight registry.
      expect(record).not.toHaveBeenCalled();
      expect(mark).not.toHaveBeenCalled();

      // The control: a synchronous request DOES reach both, so the spies could have seen one.
      const sync = await post(server, t, protocol, wire(protocol, 'gpt-4o'));
      expect(sync.status).toBe(200);
      expect(record).toHaveBeenCalledTimes(1);
      expect(mark).toHaveBeenCalledTimes(1);
    });

    it('a refusal before the create writes no row, no job and no reservation', async () => {
      const t = await tenant(`refused-${protocol}`, { amount: 100 });
      const tier = await addTier(h, t, {
        tier: `t-refused-${protocol}`,
        shape: 'or',
        model: `refused-${protocol}`,
      });
      const footprint = async (): Promise<{ rows: number; jobs: number; pending: number }> => ({
        rows: (await h.pool.query('SELECT 1 FROM request_log WHERE agent_id = $1', [t.agentId]))
          .rowCount!,
        jobs: (await jobsOf(h, t)).length,
        pending: await pendingOf(t),
      });
      const start = await footprint();

      // The agent is not marked bridge-ready.
      await h.pool.query('UPDATE agent SET bridge_ready = false WHERE id = $1', [t.agentId]);
      const gate = await post(server, t, protocol, wire(protocol, tier.tier), SUBMISSION_HOLD);
      expect(gate.status).toBe(400);
      await h.pool.query('UPDATE agent SET bridge_ready = true WHERE id = $1', [t.agentId]);

      // A request the tier's batch API cannot take (OpenRouter's batch is text only) never
      // reaches a claim: refused in pre-flight, in milliseconds.
      const image =
        protocol === 'openai'
          ? [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]
          : [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
              },
            ];
      const preflight = await post(
        server,
        t,
        protocol,
        wire(protocol, tier.tier, { messages: [{ role: 'user', content: image }] }),
        SUBMISSION_HOLD,
      );
      expect(preflight.status).toBe(400);

      // A block budget with no rate for the batch model: the submission's own refusal, after
      // the claim committed and was discarded.
      const unpriced = await addTier(h, t, {
        tier: `t-unpriced-${protocol}`,
        shape: 'or',
        model: `unpriced-${protocol}`,
        priced: false,
      });
      const unbounded = await post(
        server,
        t,
        protocol,
        wire(protocol, unpriced.tier),
        SUBMISSION_HOLD,
      );
      expect(unbounded.status).toBe(400);

      expect(await footprint()).toEqual(start);
    });

    it('a request naming a bridge tier that no longer qualifies is neither claimed nor recorded by the bridge', async () => {
      const t = await tenant(`inert-${protocol}`);
      const tier = await addTier(h, t, {
        tier: `t-inert-${protocol}`,
        shape: 'or',
        model: `inert-${protocol}`,
      });
      // The chain gains an unreserved entry: stored `bridge`, no longer wholly reserved.
      const stored = (await h.port.tiers.list(t.principal)).find((x) => x.key === tier.tier)!;
      await h.port.routingEntries.replaceForTier(t.principal, stored.id, [
        { modelId: tier.modelId, mode: 'batch' },
        { modelId: t.models['gpt-4o']! },
      ]);
      const res = await post(server, t, protocol, wire(protocol, tier.tier));
      expect(res.status).toBe(200);
      expect(await jobsOf(h, t)).toHaveLength(0);
    });
  });

  it('keeps the bridge cost estimate path honest: the runtime window constants the suite relies on', () => {
    // The suite back-dates rows by whole hours; a runtime that changed the unresolved window to
    // 6 h or more would make the 6 h reconciliation unreachable by these jumps.
    expect(runtime.submissionUnknownMs).toBeLessThan(6 * HOUR);
    expect(PAST_GRACE_MS).toBeGreaterThan(2 * MINUTE);
  });
});
