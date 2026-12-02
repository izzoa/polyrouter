// add-batch-admission-limits task 3.6 (design D11, D12), against the real batch surface (Postgres,
// Redis, the OpenAI-shaped stub provider) with the poller, the bridge and the upstream runtime
// wired as production wires them: what OpenAI is asked to keep of a job and what polyrouter
// deletes of it. An input file expires on its own, is deleted once when its create was rejected
// and once when its job is terminal and settled, and a bridged output file outlives every answer
// its claim can give. No cleanup ever changes a job, an answer or a budget, and no output or
// error file is ever deleted.
import { Logger } from '@nestjs/common';
import type { CircuitBreaker } from '@polyrouter/data-plane';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { SUBMITTING_GRACE_MS } from '../../src/batch/batch.config';
import { periodInfo } from '../../src/budgets/period';
import { PROXY_BREAKER } from '../../src/proxy/proxy.config';
import { completeStubBatch, echoStubCustomIds } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from './harness';
import {
  cleanupCounts,
  deleteRequestsSince,
  deletesOf,
  openAiCreateOf,
  resetOpenAiStub,
  restoreUpstream,
  scrape,
  snapshotUpstream,
  submitV1 as submitV1Of,
  uploadOf,
  v1Job as v1JobOf,
  type Mutable,
  upstreamRt,
} from './upstream-support';
import { errorBody, liveJob, untilTerminal } from '../bridge/delivery-support';
import {
  SUBMISSION_HOLD,
  addTier,
  backdate,
  bridgeTenant,
  eventually,
  jobOf,
  jobsOf,
  post,
  rawCall,
  settle,
  stubOf,
  sweepAll,
  wire,
  type ProviderShape,
  type RawCall,
} from '../bridge/support';

const POLL = { 'x-polyrouter-bridge-hold': '0' } as const;
const HOUR_MS = 3_600_000;
/** The bound a case that needs a delete abandoned sets: short, so a parked delete costs little. */
const BOUND_MS = 500;
/** What the upload's form carries when the expiry is on, in the order the adapter writes it. */
const EXPIRY_PARTS = ['purpose', 'expires_after[anchor]', 'expires_after[seconds]', 'file'];
const EXPIRY_FIELDS = {
  purpose: 'batch',
  'expires_after[anchor]': 'created_at',
  'expires_after[seconds]': '172800',
};
/** The create body's keys when no output expiry is asked for, in the order the adapter writes them. */
const CREATE_KEYS = ['input_file_id', 'endpoint', 'completion_window', 'metadata'];

type Seeded = Tenant & { readonly oai: string; readonly ant: string; readonly or: string };

describe('OpenAI upstream hygiene (add-batch-admission-limits task 3.6)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];
  let booted: ReturnType<typeof snapshotUpstream>;
  let bootedWakePollMs = 0;
  let seq = 0;

  const bridgeRt = (): Mutable<BridgeRuntime> =>
    h.app.get<BridgeRuntime>(BRIDGE_RUNTIME) as Mutable<BridgeRuntime>;

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true, withBridge: true, withUpstream: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    booted = snapshotUpstream(h);
    bootedWakePollMs = bridgeRt().wakePollMs;
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    // Every upstream job an earlier case left is hidden from every lookup and ended without the
    // poller, so the sweeps of this case advance only what this case made.
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0, terminal_at = now()
       WHERE owner_user_id = ANY($1)
         AND status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')`,
      [userIds],
    );
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    resetOpenAiStub(h);
    restoreUpstream(h, booted);
    bridgeRt().wakePollMs = bootedWakePollMs;
    jest.restoreAllMocks();
  });

  /** A tenant whose provider display names carry a label unique to this case, so a series read by
   * provider is this case's alone. A budget makes the reservation visible. */
  const tenant = async (
    name: string,
    budget: { amount: number } | null = null,
  ): Promise<Seeded> => {
    seq += 1;
    const label = `hy${String(seq)}-${name}`;
    const t = await bridgeTenant(h, userIds, label, { budget });
    return { ...t, oai: `openai-${label}`, ant: `anthropic-${label}`, or: `openrouter-${label}` };
  };

  const call = (t: Tenant, body: object, headers: Record<string, string> = {}): RawCall => {
    const c = rawCall(server, t, 'openai', body, headers);
    open.push(c);
    return c;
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

  const submitV1 = (t: Tenant, model: string): request.Test => submitV1Of(server, t, model);
  const v1Job = (t: Tenant, shape: ProviderShape, model: string): Promise<string> =>
    v1JobOf(h, server, t, shape, model);

  /** The cleanup counters of a provider right now, by display name. */
  const cleanup = async (providerName: string): Promise<Record<string, number>> =>
    cleanupCounts(await scrape(server), providerName);
  /** What the cleanup counters of a provider moved by across `step`. */
  async function cleanupDelta(
    providerName: string,
    step: () => Promise<void>,
  ): Promise<Record<string, number>> {
    const before = await cleanup(providerName);
    await step();
    const after = await cleanup(providerName);
    return Object.fromEntries(Object.keys(after).map((k) => [k, after[k]! - before[k]!]));
  }

  /** A bridged request to a fresh tier whose model carries the stub's behaviour marker, on the
   * shape's provider. The answer arrives once the create has ended. */
  async function bridged(t: Tenant, shape: ProviderShape, model: string) {
    const tier = await addTier(h, t, { tier: `t-${model}`, shape, model });
    const res = await post(server, t, 'openai', wire('openai', tier.tier), SUBMISSION_HOLD);
    const id = res.headers['x-polyrouter-batch-id'] as string | undefined;
    return { tier, res, id };
  }

  const resultText = (res: { text: string }): string =>
    (JSON.parse(res.text) as { choices: Array<{ message: { content: string } }> }).choices[0]!
      .message.content;

  // ======================================================================== expiry and the create
  describe('what the upload and the create carry', () => {
    it('every OpenAI upload carries the 172 800 s expiry, and only a bridged create carries an output expiry', async () => {
      const t = await tenant('expiry');
      const j = await liveJob(h, server, t, 'hy-exp-bridged', { shape: 'oai' });
      const upload = uploadOf(h, j.job.id)!;
      expect(upload.partNames).toEqual(EXPIRY_PARTS);
      expect(upload.fields).toEqual(EXPIRY_FIELDS);
      const create = openAiCreateOf(h, j.job.id)!;
      expect(create.body['input_file_id']).toBe(upload.fileId);
      expect(create.body['output_expires_after']).toEqual({
        anchor: 'created_at',
        seconds: 172_800,
      });
      // Every other field is as it was before this change.
      expect(Object.keys(create.body)).toEqual([...CREATE_KEYS, 'output_expires_after']);

      const v1Id = await v1Job(t, 'oai', 'hy-exp-v1-model');
      const v1Upload = uploadOf(h, v1Id)!;
      expect(v1Upload.partNames).toEqual(EXPIRY_PARTS);
      expect(v1Upload.fields).toEqual(EXPIRY_FIELDS);
      const v1Create = openAiCreateOf(h, v1Id)!;
      expect(Object.keys(v1Create.body)).toEqual(CREATE_KEYS);
      expect(v1Create.body['output_expires_after']).toBeUndefined();

      // The retention deadline stays unknown on both origins: the expiry's anchor is the output
      // file's creation, which is not knowable at submission.
      expect((await jobOf(h, t, j.job.id)).resultsExpireAt).toBeNull();
      expect((await jobOf(h, t, v1Id)).resultsExpireAt).toBeNull();
    });

    it.each([
      { name: 'both knobs', input: 0, output: 0 },
      { name: 'the input knob alone', input: 0, output: 172_800 },
      { name: 'the output knob alone', input: 172_800, output: 0 },
    ])('zero on $name sends no expiry on that file and changes nothing else', async (zero) => {
      const t = await tenant('zero');
      upstreamRt(h).inputExpiresS = zero.input;
      upstreamRt(h).outputExpiresS = zero.output;
      const j = await liveJob(h, server, t, 'hy-zero', { shape: 'oai' });
      const upload = uploadOf(h, j.job.id)!;
      if (zero.input === 0) {
        expect(upload.partNames).toEqual(['purpose', 'file']);
        expect(upload.fields).toEqual({ purpose: 'batch' });
      } else {
        expect(upload.partNames).toEqual(EXPIRY_PARTS);
      }
      const create = openAiCreateOf(h, j.job.id)!;
      expect(Object.keys(create.body)).toEqual(
        zero.output === 0 ? CREATE_KEYS : [...CREATE_KEYS, 'output_expires_after'],
      );
    });

    it.each([
      { shape: 'or' as const, wire: 'openrouter' as const },
      { shape: 'ant' as const, wire: 'anthropic' as const },
    ])(
      'an $wire bridged job and a /v1/batches job upload no file and send no expiry',
      async ({ shape, wire: shapeOf }) => {
        const t = await tenant(`other-${shape}`);
        const uploads = h.stub.uploads.length;
        const requests = h.stub.requests.length;
        const creates = h.stub.creates.length;
        await liveJob(h, server, t, `hy-other-${shape}`, { shape });
        await v1Job(t, shape, `hy-other-${shape}-v1`);

        expect(h.stub.requests.slice(requests).some((r) => r.path.includes('/files'))).toBe(false);
        expect(h.stub.uploads).toHaveLength(uploads);
        const made = h.stub.creates.slice(creates);
        expect(made).toHaveLength(2);
        for (const create of made) {
          expect(create.shape).toBe(shapeOf);
          expect(create.raw).not.toMatch(/expire/i);
        }
      },
    );
  });

  // ================================================================================ a rejected create
  describe('a rejected create', () => {
    const REJECTIONS = [
      { marker: 'create429', kind: 'rate_limit' },
      { marker: 'create400', kind: 'bad_request' },
      { marker: 'create529', kind: 'unavailable' },
    ] as const;

    it.each(REJECTIONS)(
      'a bridged $marker deletes the one uploaded file and answers exactly as a provider with no file plane',
      async ({ marker, kind }) => {
        const t = await tenant(`rej-${marker}`, { amount: 100 });
        const control = await bridged(t, 'or', `hy-ctl-${marker}`);
        const real = await bridged(t, 'oai', `hy-real-${marker}`);
        expect(real.id).toBeDefined();
        const job = await jobOf(h, t, real.id!);
        const upload = uploadOf(h, job.id)!;

        // One delete, of the file this job uploaded, and no other.
        expect(deletesOf(h, upload.fileId)).toHaveLength(1);
        expect(deletesOf(h, upload.fileId)[0]!.mode).toBe('ok');
        // The client's answer is the one a provider with no file plane gives.
        expect(real.res.status).toBe(control.res.status);
        expect(real.res.body).toEqual(control.res.body);
        for (const header of ['x-should-retry', 'retry-after']) {
          expect(real.res.headers[header]).toBe(control.res.headers[header]);
        }
        // The job, its reservation and its claim are exactly what a rejected create always left.
        expect(job).toMatchObject({
          origin: 'bridge',
          status: 'failed',
          errorKind: kind,
          settledCostMicros: 0,
        });
        expect(job.bridgeClosedAt).not.toBeNull();
        expect(await pendingOf(t)).toBe(0);
        const logs = (await h.port.requestLogs.list(t.principal)).filter(
          (r) => r.batchId === job.id,
        );
        expect(logs).toHaveLength(1);
      },
    );

    it('a rejected /v1/batches create deletes its uploaded file once and fails the job as before', async () => {
      const t = await tenant('rej-v1');
      await addTier(h, t, { tier: 't-hy-rej-v1', shape: 'oai', model: 'hy-rej-v1-create429' });
      const res = await submitV1(t, 'hy-rej-v1-create429');
      expect(res.status).toBe(429);
      const [job] = await jobsOf(h, t);
      expect(job).toMatchObject({ origin: 'api', status: 'failed', errorKind: 'rate_limit' });
      const upload = uploadOf(h, job!.id)!;
      expect(deletesOf(h, upload.fileId)).toHaveLength(1);
    });

    it.each(['createlost', 'createdrop'])(
      'an ambiguous %s create deletes nothing: the batch may exist upstream and reference the file',
      async (marker) => {
        const t = await tenant(`amb-${marker}`);
        const requests = h.stub.requests.length;
        await bridged(t, 'oai', `hy-amb-${marker}`);
        const [job] = await jobsOf(h, t);
        // Neither failed nor adopted: the create's outcome is unknown, so the poller settles it
        // later, and no id was ever learned.
        expect(['submitting', 'submission_unknown']).toContain(job!.status);
        expect(job!.upstreamBatchId).toBeNull();
        const upload = uploadOf(h, job!.id)!;
        expect(upload).toBeDefined();
        expect(deletesOf(h, upload.fileId)).toHaveLength(0);
        expect(deleteRequestsSince(h, requests)).toEqual([]);

        // The same through /v1/batches: a client told the provider is unavailable, a file
        // uploaded, and nothing deleted.
        await addTier(h, t, { tier: 't-hy-amb-v1', shape: 'oai', model: `hy-amb-v1-${marker}` });
        const res = await submitV1(t, `hy-amb-v1-${marker}`);
        expect(res.status).toBe(503);
        const [v1] = await jobsOf(h, t);
        expect(v1!.id).not.toBe(job!.id);
        expect(uploadOf(h, v1!.id)).toBeDefined();
        expect(deleteRequestsSince(h, requests)).toEqual([]);
      },
    );

    it('an upload that fails has nothing to delete, and its error is the one a refused create gives', async () => {
      const t = await tenant('upfail', { amount: 100 });
      const control = await bridged(t, 'or', 'hy-upfail-ctl-create529');
      h.stub.uploadFail = true;
      const uploads = h.stub.uploads.length;
      const creates = h.stub.creates.length;
      const requests = h.stub.requests.length;
      const { res, id } = await bridged(t, 'oai', 'hy-upfail-model');
      // An upload answered 500 is the unavailable answer a 529 create is.
      expect(res.status).toBe(control.res.status);
      expect(res.body).toEqual(control.res.body);
      expect(await jobOf(h, t, id!)).toMatchObject({ status: 'failed', errorKind: 'unavailable' });
      expect(h.stub.uploads).toHaveLength(uploads);
      expect(h.stub.creates).toHaveLength(creates);
      expect(deleteRequestsSince(h, requests)).toEqual([]);
      expect(await pendingOf(t)).toBe(0);
    });

    it.each(['fail', 'hang', 'gone'] as const)(
      'a delete that %s changes neither the answer nor the job, and the answer arrives within the bound',
      async (mode) => {
        const t = await tenant(`rejdel-${mode}`, { amount: 100 });
        upstreamRt(h).cleanupTimeoutMs = BOUND_MS;
        const control = await bridged(t, 'or', `hy-ctl-${mode}-create429`);
        h.stub.fileDelete = mode;
        const warn = jest.spyOn(Logger.prototype, 'warn');

        const startedAt = Date.now();
        const real = await bridged(t, 'oai', `hy-real-${mode}-create429`);
        const elapsedMs = Date.now() - startedAt;

        const job = await jobOf(h, t, real.id!);
        const upload = uploadOf(h, job.id)!;
        expect(deletesOf(h, upload.fileId)).toHaveLength(1);
        expect(real.res.status).toBe(control.res.status);
        expect(real.res.body).toEqual(control.res.body);
        for (const header of ['x-should-retry', 'retry-after']) {
          expect(real.res.headers[header]).toBe(control.res.headers[header]);
        }
        expect(job).toMatchObject({ status: 'failed', errorKind: 'rate_limit' });
        expect(job.bridgeClosedAt).not.toBeNull();
        expect(await pendingOf(t)).toBe(0);

        // One log line by job id and error class, never a body or the file's id; none for "gone".
        const lines = warn.mock.calls
          .map((c) => String(c[0]))
          .filter((m) => m.includes('uploaded input file not deleted'));
        if (mode === 'gone') {
          expect(lines).toEqual([]);
        } else {
          const errorClass = mode === 'fail' ? 'ProviderError' : 'InputDeleteTimeoutError';
          expect(lines).toEqual([
            `batch ${job.id} uploaded input file not deleted (${errorClass})`,
          ]);
        }
        expect(JSON.stringify(real.res.body)).not.toMatch(/delete|file-in-/i);
        if (mode === 'hang') {
          // The provider never answered the delete: the bound, not the provider, ended the wait.
          expect(h.stub.heldDeletes.count()).toBe(1);
          expect(elapsedMs).toBeGreaterThanOrEqual(BOUND_MS - 50);
        }
      },
      30_000,
    );

    it('with the delete turned off, a rejected create and a terminal job delete nothing, and the upload still expires', async () => {
      const t = await tenant('off');
      upstreamRt(h).deleteInputFile = false;
      const requests = h.stub.requests.length;
      const rejected = await bridged(t, 'oai', 'hy-off-create429');
      const job = await jobOf(h, t, rejected.id!);
      expect(uploadOf(h, job.id)!.partNames).toEqual(EXPIRY_PARTS);

      const j = await liveJob(h, server, t, 'hy-off-live', { shape: 'oai' });
      const moved = await cleanupDelta(t.oai, async () => {
        await settle(h, t, j.job.id);
      });
      expect(deleteRequestsSince(h, requests)).toEqual([]);
      expect(moved).toEqual({ deleted: 0, already_gone: 0, failed: 0, skipped: 1 });
      expect(uploadOf(h, j.job.id)!.partNames).toEqual(EXPIRY_PARTS);
    });
  });

  // ===================================================================== the terminal job's cleanup
  describe('a terminal job', () => {
    it('a completed bridged job deletes its input file once, never an output file, and is still delivered from its output', async () => {
      const t = await tenant('done');
      const j = await liveJob(h, server, t, 'hy-done', { shape: 'oai' });
      const upload = uploadOf(h, j.job.id)!;
      const requests = h.stub.requests.length;

      const moved = await cleanupDelta(t.oai, async () => {
        const done = await settle(h, t, j.job.id);
        expect(done).toMatchObject({ status: 'completed', completedCount: 1 });
      });
      expect(moved).toEqual({ deleted: 1, already_gone: 0, failed: 0, skipped: 0 });
      expect(deleteRequestsSince(h, requests).map((r) => r.path)).toEqual([
        `/oai/files/${upload.fileId}`,
      ]);
      expect(h.stub.fileDeletes.some((d) => /^file-(?:out|err)-/.test(d.id))).toBe(false);

      // The result is still read from the output file, by a redelivery after the delete.
      const delivered = await call(t, j.body, POLL).done;
      expect(delivered.status).toBe(200);
      expect(resultText(delivered)).toBe(`Hello pr-${j.job.id}`);
      expect(
        h.stub.requests
          .slice(requests)
          .some((r) => r.method === 'GET' && r.path.startsWith('/oai/files/file-out-')),
      ).toBe(true);
      expect(deleteRequestsSince(h, requests)).toHaveLength(1);
    });

    it('a completed /v1/batches job deletes its input file once, and its results are still streamed', async () => {
      const t = await tenant('done-v1');
      const id = await v1Job(t, 'oai', 'hy-done-v1-model');
      const upload = uploadOf(h, id)!;
      const moved = await cleanupDelta(t.oai, async () => {
        await settle(h, t, id);
      });
      expect(moved).toEqual({ deleted: 1, already_gone: 0, failed: 0, skipped: 0 });
      expect(deletesOf(h, upload.fileId)).toHaveLength(1);
      expect(h.stub.fileDeletes.some((d) => /^file-(?:out|err)-/.test(d.id))).toBe(false);

      const results = await request(server)
        .get(`/v1/batches/${id}/results`)
        .set('Authorization', `Bearer ${t.key}`);
      expect(results.status).toBe(200);
      expect(results.text).toContain('Hello a');
    });

    it('a waiting bridged client is delivered its result while the delete is still parked', async () => {
      const t = await tenant('wake');
      // A bound far longer than this case: only a wake published BEFORE the delete can answer
      // the waiter while the delete never returns. A cleanup run first would hold the answer
      // until that bound ran out and counted the delete `failed`.
      upstreamRt(h).cleanupTimeoutMs = 25_000;
      // And no polling fallback: a waiter also re-reads its row on this interval, which would
      // answer it from the committed terminal row without the wake. Only the wake can here.
      bridgeRt().wakePollMs = 600_000;
      const j = await liveJob(h, server, t, 'hy-wake', { shape: 'oai' });
      const waiting = call(t, j.body, { 'x-polyrouter-bridge-hold': '55' });
      await eventually(() => h.waiters!.held > 0, 'the waiter to hold');
      h.stub.fileDelete = 'hang';

      completeStubBatch(j.upstream);
      const sweeping = sweepAll(h);
      const res = await waiting.done;
      expect(res.status).toBe(200);
      expect(resultText(res)).toBe(`Hello pr-${j.job.id}`);
      // The delete had not returned when the client was answered: its bound has not run out (it
      // is counted nothing yet) and it is parked, to be released only after the answer.
      expect(await cleanup(t.oai)).toMatchObject({ deleted: 0, failed: 0 });
      await eventually(() => h.stub.heldDeletes.count() === 1, 'the delete to be reached');

      h.stub.heldDeletes.release();
      await sweeping;
      expect(await cleanup(t.oai)).toMatchObject({ deleted: 1, failed: 0 });
    }, 60_000);

    it('a delete that never answers is abandoned at the bound, and the next job is advanced within it', async () => {
      const t = await tenant('lane');
      upstreamRt(h).cleanupTimeoutMs = BOUND_MS;
      const a = await v1Job(t, 'oai', 'hy-lane-a-model');
      const b = await v1Job(t, 'oai', 'hy-lane-b-model');
      completeStubBatch(await stubOf(h, t, a));
      completeStubBatch(await stubOf(h, t, b));
      h.stub.fileDelete = 'hang';

      const moved = await cleanupDelta(t.oai, async () => {
        await h.poller!.sweep();
      });
      // Both advanced in the one sweep, each abandoned at its bound while the provider still held
      // the delete.
      expect((await jobOf(h, t, a)).status).toBe('completed');
      expect((await jobOf(h, t, b)).status).toBe('completed');
      expect(h.stub.heldDeletes.count()).toBe(2);
      expect(moved).toEqual({ deleted: 0, already_gone: 0, failed: 2, skipped: 0 });
    }, 30_000);

    it('a missing file is already gone, not a failure', async () => {
      const t = await tenant('gone');
      const warn = jest.spyOn(Logger.prototype, 'warn');
      h.stub.fileDelete = 'gone';
      const id = await v1Job(t, 'oai', 'hy-gone-model');
      const moved = await cleanupDelta(t.oai, async () => {
        await settle(h, t, id);
      });
      expect(moved).toEqual({ deleted: 0, already_gone: 1, failed: 0, skipped: 0 });
      expect(
        warn.mock.calls.map((c) => String(c[0])).some((m) => m.includes('cleanup failed')),
      ).toBe(false);
    });

    it('a failing delete leaves the job, its cost, its reservation and the breaker exactly as a successful one', async () => {
      const ok = await tenant('trace-ok', { amount: 100 });
      const bad = await tenant('trace-bad', { amount: 100 });
      const okJob = await liveJob(h, server, ok, 'hy-trace-ok', { shape: 'oai' });
      const badJob = await liveJob(h, server, bad, 'hy-trace-bad', { shape: 'oai' });
      const warn = jest.spyOn(Logger.prototype, 'warn');
      const stalls = h.stalls.length;
      const failures = h.bridgeFailures.length;

      const okMoved = await cleanupDelta(ok.oai, async () => {
        await settle(h, ok, okJob.job.id);
      });
      h.stub.fileDelete = 'fail';
      const badMoved = await cleanupDelta(bad.oai, async () => {
        await settle(h, bad, badJob.job.id);
      });
      expect(okMoved).toEqual({ deleted: 1, already_gone: 0, failed: 0, skipped: 0 });
      expect(badMoved).toEqual({ deleted: 0, already_gone: 0, failed: 1, skipped: 0 });

      const settled = async (t: Tenant, id: string) => {
        const row = await jobOf(h, t, id);
        return {
          status: row.status,
          completedCount: row.completedCount,
          failedCount: row.failedCount,
          settledCostMicros: row.settledCostMicros,
          errorKind: row.errorKind,
          pending: await pendingOf(t),
          parents: (await h.port.requestLogs.list(t.principal)).filter((r) => r.batchId === id)
            .length,
        };
      };
      expect(await settled(bad, badJob.job.id)).toEqual(await settled(ok, okJob.job.id));
      expect((await settled(bad, badJob.job.id)).errorKind).toBeNull();
      expect(h.stalls).toHaveLength(stalls);
      expect(h.bridgeFailures).toHaveLength(failures);
      const breaker = h.app.get<CircuitBreaker>(PROXY_BREAKER);
      const admission = await breaker.before(bad.providers!.oai);
      expect(admission.decision).toBe('allow');

      // One line, by job id and error class: no body, no credential, no file id.
      const lines = warn.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes('input cleanup failed'));
      expect(lines).toEqual([`batch ${badJob.job.id} input cleanup failed: ProviderError`]);
    });

    describe('only a file this job provably owns is deleted', () => {
      it('a lost submission has no upstream id to read: skipped, no call', async () => {
        const t = await tenant('skip-noid');
        await addTier(h, t, { tier: 't-noid', shape: 'oai', model: 'hy-noid-createlost' });
        // The create's connection died: the client is told the provider is unavailable, and the
        // row holds no upstream id.
        const res = await submitV1(t, 'hy-noid-createlost');
        expect(res.status).toBe(503);
        const [job] = await jobsOf(h, t);
        expect(['submitting', 'submission_unknown']).toContain(job!.status);
        expect(job!.upstreamBatchId).toBeNull();
        // The poller first marks the unresolved create `submission_unknown` (stamping when), and
        // only a whole window past that stamp is final.
        await backdate(h, job!.id, SUBMITTING_GRACE_MS + 60_000);
        await sweepAll(h);
        expect((await jobOf(h, t, job!.id)).status).toBe('submission_unknown');
        await backdate(h, job!.id, 7 * HOUR_MS);

        const requests = h.stub.requests.length;
        const moved = await cleanupDelta(t.oai, async () => {
          await untilTerminal(h, t, job!.id);
        });
        expect(await jobOf(h, t, job!.id)).toMatchObject({
          status: 'failed',
          upstreamBatchId: null,
        });
        expect(moved).toEqual({ deleted: 0, already_gone: 0, failed: 0, skipped: 1 });
        expect(deleteRequestsSince(h, requests)).toEqual([]);
      });

      it('an id whose echo never verified may name a stranger’s batch: skipped, no call', async () => {
        const t = await tenant('skip-echo');
        const j = await liveJob(h, server, t, 'hy-echo', { shape: 'oai' });
        await h.pool.query(`UPDATE batch_job SET bridge_echo_unverified = true WHERE id = $1`, [
          j.job.id,
        ]);
        // The batch's items do not echo the job's token, so settlement refuses it and the flag
        // stays set on the terminal row.
        completeStubBatch(j.upstream);
        echoStubCustomIds(j.upstream, 'someone-elses');
        const requests = h.stub.requests.length;
        const moved = await cleanupDelta(t.oai, async () => {
          await untilTerminal(h, t, j.job.id);
        });
        expect(await jobOf(h, t, j.job.id)).toMatchObject({
          status: 'failed',
          errorKind: 'submit_unresolved',
          bridgeEchoUnverified: true,
        });
        expect(moved).toEqual({ deleted: 0, already_gone: 0, failed: 0, skipped: 1 });
        expect(deleteRequestsSince(h, requests)).toEqual([]);
      });

      it('an Anthropic provider has no file plane: skipped, no call', async () => {
        const t = await tenant('skip-ant');
        const j = await liveJob(h, server, t, 'hy-skip-ant', { shape: 'ant' });
        const requests = h.stub.requests.length;
        const moved = await cleanupDelta(t.ant, async () => {
          await settle(h, t, j.job.id);
        });
        expect(moved).toEqual({ deleted: 0, already_gone: 0, failed: 0, skipped: 1 });
        expect(deleteRequestsSince(h, requests)).toEqual([]);
      });

      it('a deleted provider has no seam: skipped under the removed label, no call', async () => {
        const t = await tenant('skip-removed');
        const j = await liveJob(h, server, t, 'hy-removed', { shape: 'oai' });
        await h.pool.query('DELETE FROM provider WHERE id = $1', [t.providers!.oai]);
        const requests = h.stub.requests.length;
        const moved = await cleanupDelta('(removed)', async () => {
          await untilTerminal(h, t, j.job.id);
        });
        expect(await jobOf(h, t, j.job.id)).toMatchObject({
          status: 'failed',
          errorKind: 'provider_missing',
        });
        expect(moved).toEqual({ deleted: 0, already_gone: 0, failed: 0, skipped: 1 });
        expect(deleteRequestsSince(h, requests)).toEqual([]);
      });
    });

    it('a returned file id cannot reach another route: it is path-encoded and the one request is a delete under /files/', async () => {
      const t = await tenant('hostile');
      h.stub.hostileInputFileId = '../batches/b_1';
      const j = await liveJob(h, server, t, 'hy-hostile', { shape: 'oai' });
      const requests = h.stub.requests.length;
      const moved = await cleanupDelta(t.oai, async () => {
        await settle(h, t, j.job.id);
      });
      expect(moved).toMatchObject({ deleted: 1, failed: 0 });

      const deletes = deleteRequestsSince(h, requests);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]!.path).toBe(`/oai/files/${encodeURIComponent('../batches/b_1')}`);
      expect(deletes[0]!.path.startsWith('/oai/files/')).toBe(true);
      expect(deletesOf(h, '../batches/b_1')).toHaveLength(1);
      // Nothing was asked of any other route by the id.
      expect(h.stub.requests.slice(requests).some((r) => r.path === '/oai/batches/b_1')).toBe(
        false,
      );
    });
  });

  // ========================================================================================= FM-13
  describe('a bridged output file outlives every answer its claim can give (FM-13)', () => {
    it('the default output expiry exceeds the last answer, its delivery grace and an hour, and the turn total and an hour', () => {
      const bridge = h.app.get<BridgeRuntime>(BRIDGE_RUNTIME);
      const outputMs = booted.outputExpiresS * 1000;
      expect(outputMs).toBeGreaterThan(bridge.claimTtlMs + bridge.redeliveryGraceMs + HOUR_MS);
      expect(outputMs).toBeGreaterThan(bridge.turnTotalMs + HOUR_MS);
    });

    it('a delivery that finds the file gone is 410 batch_results_expired, never an empty result', async () => {
      const t = await tenant('fm13');
      const j = await liveJob(h, server, t, 'hy-fm13', { shape: 'oai' });
      await settle(h, t, j.job.id);
      j.upstream.gone = true;
      const res = await call(t, j.body, POLL).done;
      expect(res.status).toBe(410);
      expect(errorBody(res, 'openai').code).toBe('batch_results_expired');
      expect(res.headers['x-should-retry']).toBe('false');
      expect(res.text).not.toContain('Hello');
    });
  });
});

describe('a shutdown during a cleanup (add-batch-admission-limits task 3.6)', () => {
  let h: BatchHarness;
  const userIds: string[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true, withBridge: true, withUpstream: true });
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  it('leaves the job terminal and settled, and the file to its own expiry', async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    const t = await bridgeTenant(h, userIds, 'hy-shutdown', { budget: { amount: 100 } });
    const j = await liveJob(h, h.app.getHttpServer(), t, 'hy-shutdown', { shape: 'oai' });
    upstreamRt(h).cleanupTimeoutMs = BOUND_MS;
    h.stub.fileDelete = 'hang';
    completeStubBatch(j.upstream);

    const sweeping = sweepAll(h);
    // The row is committed terminal before its cleanup starts, so the delete being parked says
    // the job is already settled.
    await eventually(() => h.stub.heldDeletes.count() === 1, 'the delete to be parked');
    // The shutdown begins mid-call; it waits for the sweep, which the bound ends.
    await h.poller!.onApplicationShutdown();
    await sweeping;
    h.stub.heldDeletes.release();

    const row = await jobOf(h, t, j.job.id);
    expect(row).toMatchObject({ status: 'completed', completedCount: 1 });
    expect(row.terminalAt).not.toBeNull();
    expect(row.settledCostMicros).toBeGreaterThan(0);
    const logs = (await h.port.requestLogs.list(t.principal)).filter((r) => r.batchId === j.job.id);
    expect(logs).toHaveLength(1);
  }, 30_000);
});
