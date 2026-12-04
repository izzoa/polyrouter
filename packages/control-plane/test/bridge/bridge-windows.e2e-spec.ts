// add-batch-bridge task 8.1, against the real batch surface (Postgres, Redis, a stub upstream) with
// the bridge and the real poller: a bridged job's claim closes at its terminal transition when the
// outcome is transient and on fixed windows otherwise, the tier's drain hint outlives every claim
// it covers, a waiter learns of settlement from the wake or one re-read, the digest is erased one
// window after its claim closes, and a write to a row that holds a digest can never trip a CHECK.
//
// A bridged request is made over HTTP and its job driven by hand (`sweepAll`, one occurrence of
// each poll lane; the harness removes the lane's own scheduler so nothing races a case). Windows
// the suite cannot wait out are crossed by back-dating the row. What "a retry is new work" means
// is read off the HTTP answer: a retry that makes a new job answers with the NEW job's id, one an
// open claim answers carries the OLD job's id and makes no job. (Since task 9 an open claim's
// terminal answer is its delivery, and a delivery stamps `bridge_delivered_at` when its response
// finishes, which moves the claim's window from `terminal_at + BRIDGE_CLAIM_TTL_MS` to
// `bridge_delivered_at + BRIDGE_REDELIVERY_GRACE_MS` (design D6). A case that retries and then
// reads a window says which of the two it reads.)
import { Logger } from '@nestjs/common';
import {
  BatchUpstreamNotFoundError,
  PROVIDER_ERROR_KINDS,
  type BatchAdapter,
  type BatchItemOutcome,
  type ProviderErrorKind,
} from '@polyrouter/data-plane';
import { isBatchJobTerminal, type BatchJobStatus } from '@polyrouter/shared';
import type { BatchJobRow } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BatchService } from '../../src/batch/batch.service';
import { BRIDGE_WAKE_BUS, type BridgeWakeBus } from '../../src/batch/bridge-wake.bus';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../../src/bridge/bridge.config';
import { DETERMINISTIC_ITEM_KINDS } from '../../src/proxy/proxy-errors';
import { completeStubBatch, echoStubCustomIds, type StubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import {
  SUBMISSION_HOLD,
  addTier,
  backdate,
  bridgeTenant,
  eventually,
  jobOf,
  jobsOf,
  pastVisibilityGrace,
  post,
  rawCall,
  runtime,
  settle,
  stubOf,
  sweepAll,
  wire,
  type BridgedTier,
  type ProviderShape,
  type RawResponse,
} from './support';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Past the 120 s submitting grace, inside the 10 minute release window. */
const PAST_GRACE_MS = 150_000;
/** Past the release window. */
const PAST_RELEASE_MS = runtime.submissionUnknownMs + MINUTE;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

describe('bridged claim windows, drain hint and clamp (add-batch-bridge task 8.1)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const saved = { wakePollMs: 0 };

  const bridgeRt = (): Mutable<BridgeRuntime> =>
    h.app.get<BridgeRuntime>(BRIDGE_RUNTIME) as Mutable<BridgeRuntime>;

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    // A real socket: a held request is read while the job is driven from the test.
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    saved.wakePollMs = bridgeRt().wakePollMs;
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    // A shared listing must not carry an earlier case's upstream jobs, and no earlier bridged row
    // may be left unfinished where a later advance could touch it.
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0, terminal_at = now()
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')`,
      [userIds],
    );
  });

  afterEach(() => {
    bridgeRt().wakePollMs = saved.wakePollMs;
    jest.restoreAllMocks();
  });

  const tenant = (label: string, budget: { amount: number } | null = null): Promise<Tenant> =>
    bridgeTenant(h, userIds, label, { budget });

  const idOf = (res: { headers: Record<string, unknown> } | RawResponse): string | undefined => {
    const v = res.headers['x-polyrouter-batch-id'];
    return typeof v === 'string' ? v : undefined;
  };

  /** A bridged tier on `shape` and one request to it, whose job has been created upstream. */
  async function liveJob(
    t: Tenant,
    label: string,
    opts: { shape?: ProviderShape; model?: string; content?: string } = {},
  ): Promise<{
    tier: BridgedTier;
    body: Record<string, unknown>;
    job: BatchJobRow;
    upstream: StubBatch;
  }> {
    const tier = await addTier(h, t, {
      tier: `t-${label}`,
      shape: opts.shape ?? 'or',
      model: opts.model ?? `${label}-model`,
    });
    const body = wire('openai', tier.tier, {
      messages: [{ role: 'user', content: opts.content ?? label }],
    });
    // The job THIS request made: a tenant may hold earlier rows (an earlier case's retry), and the
    // claim commits detached from the answer, which a loaded machine can send first.
    const known = new Set((await jobsOf(h, t)).map((j) => j.id));
    await post(server, t, 'openai', body, SUBMISSION_HOLD);
    const job = await eventually(async () => {
      const made = (await jobsOf(h, t)).find((j) => !known.has(j.id));
      return made !== undefined && made.upstreamBatchId !== null ? made : null;
    }, 'the create to land');
    return { tier, body, job, upstream: await stubOf(h, t, job.id) };
  }

  /** Sweeps both lanes until the row is terminal. */
  async function untilTerminal(t: Tenant, id: string, sweeps = 8): Promise<BatchJobRow> {
    for (let i = 0; i < sweeps; i += 1) {
      await sweepAll(h);
      const row = await jobOf(h, t, id);
      if (isBatchJobTerminal(row.status as BatchJobStatus)) return row;
    }
    throw new Error(`job ${id} did not reach a terminal state`);
  }

  /** The identical request, again, as a retrying client sends it. */
  const retry = (t: Tenant, body: object, headers: Record<string, string> = {}) =>
    post(server, t, 'openai', body, { ...SUBMISSION_HOLD, ...headers });

  /** The one job a fresh tenant's request claimed: the claim commits detached from the answer. */
  const onlyJob = (t: Tenant): Promise<BatchJobRow> =>
    eventually(async () => (await jobsOf(h, t))[0] ?? null, 'the claim to commit');

  /** The retry made exactly ONE new job, and the answer, when it names one, names it. */
  async function expectNewWork(t: Tenant, body: object, oldJobId: string): Promise<void> {
    const before = new Set((await jobsOf(h, t)).map((j) => j.id));
    const res = await retry(t, body);
    // The claim commits detached from the answer, which a loaded machine can send first.
    const made = await eventually(async () => {
      const rows = (await jobsOf(h, t)).filter((j) => !before.has(j.id));
      return rows.length > 0 ? rows : null;
    }, 'the retry to claim a new job');
    expect(made).toHaveLength(1);
    expect(idOf(res)).not.toBe(oldJobId);
    if (idOf(res) !== undefined) expect(idOf(res)).toBe(made[0]!.id);
  }

  /** The retry made NO job: an open claim answered it, and the answer names the old job. */
  async function expectAnswered(t: Tenant, body: object, jobId: string): Promise<void> {
    const before = (await jobsOf(h, t)).length;
    const res = await retry(t, body);
    expect(await jobsOf(h, t)).toHaveLength(before);
    expect(idOf(res)).toBe(jobId);
  }

  /** Wraps the batch seam of every provider, for outcomes the stub cannot express. */
  function wrapAdapter(wrap: (inner: BatchAdapter) => BatchAdapter): void {
    const svc = h.app.get(BatchService);
    const real = svc.batchFor.bind(svc);
    jest
      .spyOn(svc, 'batchFor')
      .mockImplementation(async (principal, provider) => wrap(await real(principal, provider)));
  }

  /** A result stream that yields one outcome. */
  const onceOf = (outcome: BatchItemOutcome): AsyncIterable<BatchItemOutcome> => ({
    [Symbol.asyncIterator]: () => {
      let spent = false;
      return {
        next: () => {
          const result: IteratorResult<BatchItemOutcome> = spent
            ? { done: true, value: undefined }
            : { done: false, value: outcome };
          spent = true;
          return Promise.resolve(result);
        },
      };
    },
  });

  /** The one item a job's batch holds, as its failed outcome of `kind`. */
  const failedItemOf =
    (kind: ProviderErrorKind) =>
    (inner: BatchAdapter): BatchAdapter => ({
      ...inner,
      results: (upstreamId) =>
        onceOf({
          customId: h.stub.batches.get(upstreamId)!.requests[0]!.custom_id,
          ok: false,
          statusCode: 500,
          kind,
          reportedFailed: true,
        }),
    });

  // ------------------------------------------------------------------------------------------
  describe('a transient outcome closes the claim at its transition', () => {
    it('a create the upstream rejected closes its claim, so the retry resubmits, until the resubmission cap', async () => {
      const t = await tenant('win-reject');
      const tier = await addTier(h, t, { tier: 't-reject', shape: 'or', model: 'win-create529' });
      const body = wire('openai', tier.tier);
      // A hold long enough that the claimer's own submission answers before it: the 529 itself.
      const LONG = { 'x-polyrouter-bridge-hold': '20' };
      const first = await post(server, t, 'openai', body, LONG);
      expect(first.status).toBe(503);
      const [job] = await jobsOf(h, t);
      expect(job).toMatchObject({ status: 'failed', origin: 'bridge' });
      expect(job!.bridgeClosedAt).not.toBeNull();

      // The retry claims and submits a NEW job, each time, until BRIDGE_MAX_RESUBMITS claims on
      // the key have closed inside the window.
      for (let closed = 1; closed < runtime.maxResubmits; closed += 1) {
        const res = await post(server, t, 'openai', body, LONG);
        expect(res.status).toBe(503);
        expect(await jobsOf(h, t)).toHaveLength(closed + 1);
      }
      const jobs = await jobsOf(h, t);
      expect(jobs).toHaveLength(runtime.maxResubmits);
      expect(jobs.every((j) => j.bridgeClosedAt !== null)).toBe(true);

      // The next request that needs new work is refused: no row, and a Retry-After of the seconds
      // until the oldest counted claim leaves the window, rounded up and at most 60.
      const upstreamCreates = h.stub.batches.size;
      const refused = await post(server, t, 'openai', body, LONG);
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('bridge_capacity');
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(60);
      expect(await jobsOf(h, t)).toHaveLength(runtime.maxResubmits);
      expect(h.stub.batches.size).toBe(upstreamCreates);
    });

    it('open claims never count toward the cap', async () => {
      // Three CLOSED claims on a key refuse a fourth; the same key's OPEN claim does not count.
      const t = await tenant('win-open-not-counted');
      const { body, job } = await liveJob(t, 'open-not-counted');
      expect(job.bridgeClosedAt).toBeNull();
      // Many identical requests attach to the one open claim: none is a resubmission.
      for (let i = 0; i < runtime.maxResubmits + 2; i += 1) {
        const res = await retry(t, body);
        expect(res.status).toBe(429);
        expect(idOf(res)).toBe(job.id);
      }
      expect(await jobsOf(h, t)).toHaveLength(1);
    });

    interface Outcome {
      readonly name: string;
      readonly shape?: ProviderShape;
      /** Brings the job to its outcome; the sweeps then drive it terminal. */
      readonly drive: (ctx: { job: BatchJobRow; upstream: StubBatch; t: Tenant }) => Promise<void>;
      readonly status: BatchJobStatus;
      readonly errorKind: string | null;
    }
    const outcomes: readonly Outcome[] = [
      {
        name: 'an upstream that ended the job failed with no settled item',
        drive: ({ upstream }) => {
          upstream.status = 'failed';
          return Promise.resolve();
        },
        status: 'failed',
        errorKind: null,
      },
      {
        name: 'a completed job whose readable results held no line for its custom_id',
        drive: ({ upstream }) => {
          completeStubBatch(upstream);
          upstream.results = [];
          return Promise.resolve();
        },
        status: 'completed',
        errorKind: null,
      },
      {
        name: 'an upstream that no longer knows the job inside its window (submit_lost)',
        drive: async ({ job, upstream }) => {
          // OpenRouter-shaped: back-dated past the visibility grace, inside the window.
          await pastVisibilityGrace(h, job.id);
          upstream.gone = true;
        },
        status: 'failed',
        errorKind: 'submit_lost',
      },
      {
        name: 'an expiry the upstream confirms',
        drive: async ({ job, upstream }) => {
          upstream.gone = true;
          // Past the 24 h completion window and the 1 h margin.
          await backdate(h, job.id, 26 * HOUR);
        },
        status: 'expired',
        errorKind: null,
      },
      {
        name: 'a provider deleted while the job was in flight (provider_missing)',
        drive: ({ job }) => {
          const real = h.port.providers.findById.bind(h.port.providers);
          jest
            .spyOn(h.port.providers, 'findById')
            .mockImplementation((principal, id) =>
              id === job.providerId ? Promise.resolve(null) : real(principal, id),
            );
          return Promise.resolve();
        },
        status: 'failed',
        errorKind: 'provider_missing',
      },
    ];

    it.each(outcomes)(
      '$name closes its claim in the write that ends the job, and the next identical request is new work',
      async (outcome) => {
        const t = await tenant(`win-${outcome.status}-${outcome.errorKind ?? 'none'}`);
        const { body, job, upstream } = await liveJob(t, 'outcome', {
          ...(outcome.shape !== undefined ? { shape: outcome.shape } : {}),
        });
        expect(job.bridgeClosedAt).toBeNull();
        await outcome.drive({ job, upstream, t });
        const done = await untilTerminal(t, job.id);
        expect(done).toMatchObject({ status: outcome.status, errorKind: outcome.errorKind });
        // Closed AT the transition: the same instant as `terminal_at`, so no sweep did it and no
        // lookup could ever see the terminal row with its claim still open.
        expect(done.bridgeClosedAt).not.toBeNull();
        expect(done.bridgeClosedAt!.getTime()).toBe(done.terminalAt!.getTime());
        jest.restoreAllMocks();
        await expectNewWork(t, body, job.id);
      },
    );

    it('submit_unresolved: an ambiguous create never found closes its claim in the write that ends it', async () => {
      const t = await tenant('win-unresolved');
      // An OpenAI-shaped create that never landed: the row stays `submitting`, its claim open.
      const { body, job } = await ambiguous(t, 'oai', 'createlost', 'unresolved');
      await backdate(h, job.id, PAST_GRACE_MS);
      await sweepAll(h);
      expect((await jobOf(h, t, job.id)).status).toBe('submission_unknown');
      // The reconciliation window has run out; the release sweep (10 minutes) has not.
      await h.pool.query(
        `UPDATE batch_job SET stalled_since = now() - interval '7 hours' WHERE id = $1`,
        [job.id],
      );
      const done = await untilTerminal(t, job.id);
      expect(done).toMatchObject({ status: 'failed', errorKind: 'submit_unresolved' });
      expect(done.bridgeClosedAt!.getTime()).toBe(done.terminalAt!.getTime());
      await expectNewWork(t, body, job.id);
    });

    /** A bridged request whose create is ambiguous: its row stays `submitting` with no upstream id. */
    async function ambiguous(
      t: Tenant,
      shape: ProviderShape,
      marker: 'createdrop' | 'createlost',
      label: string,
    ) {
      const tier = await addTier(h, t, {
        tier: `t-${label}`,
        shape,
        model: `${label}-${marker}`,
      });
      const body = wire('openai', tier.tier, { messages: [{ role: 'user', content: label }] });
      await post(server, t, 'openai', body, SUBMISSION_HOLD);
      const job = await onlyJob(t);
      expect(job.upstreamBatchId).toBeNull();
      return { tier, body, job: job! };
    }

    describe('an item failure, by the complement of the deterministic list (U5 A1, U6 Q5)', () => {
      const deterministic = new Set<ProviderErrorKind>(DETERMINISTIC_ITEM_KINDS);
      let t: Tenant;
      beforeAll(async () => {
        t = await tenant('win-item-kinds');
      });

      it.each(PROVIDER_ERROR_KINDS)(
        'an item failed with %s keeps its claim only if the kind is deterministic',
        async (kind) => {
          const { body, job } = await liveJob(t, `kind-${kind.replaceAll('_', '-')}`);
          wrapAdapter(failedItemOf(kind));
          completeStubBatch(await stubOf(h, t, job.id));
          const done = await untilTerminal(t, job.id);
          expect(done).toMatchObject({ status: 'completed', completedCount: 0, failedCount: 1 });
          jest.restoreAllMocks();

          if (deterministic.has(kind)) {
            // Redelivered, never resubmitted: the claim stays open and answers the retry.
            expect(done.bridgeClosedAt).toBeNull();
            await expectAnswered(t, body, job.id);
          } else {
            // Every other kind, `insufficient_funds`, `upstream_rejected`, `quota_exhausted`,
            // `plan_inactive` and any kind the taxonomy gains later included, closes at the
            // transition: the next identical request is new work.
            expect(done.bridgeClosedAt).not.toBeNull();
            expect(done.bridgeClosedAt!.getTime()).toBe(done.terminalAt!.getTime());
            await expectNewWork(t, body, job.id);
          }
        },
        30_000,
      );

      it('names the kinds the task singles out, so a rename of the list cannot hide them', () => {
        for (const kind of [
          'insufficient_funds',
          'upstream_rejected',
          'quota_exhausted',
          'plan_inactive',
        ] as const) {
          expect(PROVIDER_ERROR_KINDS).toContain(kind);
          expect(deterministic.has(kind)).toBe(false);
        }
      });
    });

    it('a completed job whose results 404 at settlement keeps its claim: it answers 410, never a resubmission', async () => {
      const t = await tenant('win-results-gone');
      const { body, job } = await liveJob(t, 'results-gone');
      // The upstream's results are gone when settlement reads them.
      wrapAdapter((inner) => ({
        ...inner,
        results: () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new BatchUpstreamNotFoundError()),
          }),
        }),
      }));
      completeStubBatch(await stubOf(h, t, job.id));
      const done = await untilTerminal(t, job.id);
      expect(done).toMatchObject({ status: 'completed', completedCount: 0, failedCount: 0 });
      expect(done.bridgeClosedAt).toBeNull();
      jest.restoreAllMocks();
      await expectAnswered(t, body, job.id);
    });
  });

  // ------------------------------------------------------------------------------------------
  describe('an owner’s cancel is never closed at once (U5 A2, U6 Q1)', () => {
    const cancelViaAgent = (t: Tenant, id: string) =>
      request(server).post(`/v1/batches/${id}/cancel`).set('Authorization', `Bearer ${t.key}`);

    /** An ambiguous Anthropic create, aged so the poller adopts its upstream batch BY MATCH. */
    async function matchAdopted(t: Tenant, label: string) {
      const tier = await addTier(h, t, {
        tier: `t-${label}`,
        shape: 'ant',
        model: `${label}-createdrop`,
      });
      const body = wire('openai', tier.tier, { messages: [{ role: 'user', content: label }] });
      await post(server, t, 'openai', body, SUBMISSION_HOLD);
      const job = await onlyJob(t);
      const upstream = [...h.stub.batches.values()].find((b) =>
        b.requests.some((r) => r.custom_id === `pr-${job.id}`),
      )!;
      await backdate(h, job.id, PAST_GRACE_MS);
      upstream.created_at -= Math.round(PAST_GRACE_MS / 1000);
      await sweepAll(h);
      await sweepAll(h);
      const adopted = await jobOf(h, t, job.id);
      expect(adopted).toMatchObject({
        upstreamBatchId: upstream.id,
        bridgeEchoUnverified: true,
        bridgeClosedAt: null,
      });
      return { body, job: adopted, upstream };
    }

    /** After its terminal transition the claim is still open, answering as owner-cancelled, and the
     * windows close it: not before its window, at it. The window is `terminal_at +
     * BRIDGE_CLAIM_TTL_MS` for a claim whose answer was never delivered, and `bridge_delivered_at +
     * BRIDGE_REDELIVERY_GRACE_MS` once an owner-cancelled answer has been written to a retry (an
     * error delivery stamps like any other, design D6), either capped at the upstream's retention.
     * The stamp lands after the answer's response finishes, so it is waited for. */
    async function expectClosedByTheWindow(t: Tenant, done: BatchJobRow): Promise<void> {
      expect(done.bridgeClosedAt).toBeNull();
      const stamped = await eventually(
        async () => (await jobOf(h, t, done.id)).bridgeDeliveredAt,
        'the owner-cancelled answer’s delivery stamp',
        3_000,
      ).catch(() => null);
      const window =
        stamped !== null
          ? stamped.getTime() + runtime.redeliveryGraceMs
          : done.terminalAt!.getTime() + runtime.claimTtlMs;
      const byTtl = window;
      const closesAt = Math.min(byTtl, done.resultsExpireAt?.getTime() ?? byTtl);
      const before = await h.sweeps!.closeExpiredClaims(new Date(closesAt - 5_000));
      expect(before.map((c) => c.id)).not.toContain(done.id);
      expect((await jobOf(h, t, done.id)).bridgeClosedAt).toBeNull();
      const after = await h.sweeps!.closeExpiredClaims(new Date(closesAt + 5_000));
      expect(after.map((c) => c.id)).toContain(done.id);
      expect((await jobOf(h, t, done.id)).bridgeClosedAt).not.toBeNull();
    }

    it('an unverified match-adopted row whose echo then fails passes its transition with the claim open, and the windows close it later', async () => {
      const t = await tenant('win-cancel-echo');
      const { body, job, upstream } = await matchAdopted(t, 'cancel-echo');
      expect((await cancelViaAgent(t, job.id)).status).toBe(202);
      expect(upstream.cancel_initiated).toBe(false);

      // The batch ends, but its item echoes someone else's custom_id: the echo fails.
      completeStubBatch(upstream);
      echoStubCustomIds(upstream, 'someone-elses-token');
      const done = await untilTerminal(t, job.id);
      expect(done).toMatchObject({ status: 'failed', errorKind: 'submit_unresolved' });
      // Not closed at once, whatever the outcome: the owner's cancel outranks the list.
      expect(done.bridgeClosedAt).toBeNull();
      // Its retry is still answered by the open claim, not resubmitted.
      await expectAnswered(t, body, job.id);
      await expectClosedByTheWindow(t, done);
    });

    it('an unverified match-adopted row that expires passes its transition with the claim open', async () => {
      const t = await tenant('win-cancel-expire');
      const { body, job, upstream } = await matchAdopted(t, 'cancel-expire');
      expect((await cancelViaAgent(t, job.id)).status).toBe(202);
      upstream.gone = true;
      await backdate(h, job.id, 26 * HOUR);
      const done = await untilTerminal(t, job.id);
      expect(done).toMatchObject({ status: 'expired' });
      expect(done.bridgeClosedAt).toBeNull();
      await expectAnswered(t, body, job.id);
      await expectClosedByTheWindow(t, done);
    });

    it('an unadopted row the release sweep skipped keeps its claim when it later fails submit_lost', async () => {
      const t = await tenant('win-cancel-unadopted');
      const tier = await addTier(h, t, {
        tier: 't-cancel-unadopted',
        shape: 'oai',
        model: 'cancel-unadopted-createlost',
      });
      const body = wire('openai', tier.tier);
      await post(server, t, 'openai', body, SUBMISSION_HOLD);
      const job = await onlyJob(t);
      expect((await cancelViaAgent(t, job.id)).status).toBe(202);
      expect(await jobOf(h, t, job.id)).toMatchObject({ cancelRequested: true });

      // Past the release window: the owner's cancel keeps the claim out of the release sweep.
      await backdate(h, job.id, PAST_RELEASE_MS);
      expect(await h.sweeps!.releaseUnadopted()).not.toContain(job.id);
      expect((await jobOf(h, t, job.id)).bridgeClosedAt).toBeNull();

      await sweepAll(h);
      expect((await jobOf(h, t, job.id)).status).toBe('submission_unknown');
      await h.pool.query(
        `UPDATE batch_job SET stalled_since = now() - interval '7 hours' WHERE id = $1`,
        [job.id],
      );
      const done = await untilTerminal(t, job.id);
      // A cancelled row that is never found is `submit_lost`, and its claim is still open.
      expect(done).toMatchObject({ status: 'failed', errorKind: 'submit_lost' });
      expect(done.bridgeClosedAt).toBeNull();
      await expectAnswered(t, body, job.id);
      await expectClosedByTheWindow(t, done);
    });
  });

  // ------------------------------------------------------------------------------------------
  describe('fixed windows close every other claim', () => {
    async function completed(t: Tenant, label: string) {
      const ctx = await liveJob(t, label);
      const done = await settle(h, t, ctx.job.id);
      expect(done).toMatchObject({ status: 'completed', completedCount: 1 });
      expect(done.bridgeClosedAt).toBeNull();
      return { ...ctx, done };
    }

    it('a result delivered more than the grace ago no longer answers, and one delivered inside it still does', async () => {
      const t = await tenant('win-delivered');
      const old = await completed(t, 'delivered-old');
      const fresh = await completed(t, 'delivered-fresh');
      for (const { job } of [old, fresh]) {
        expect(await h.port.bridge.stampDelivered(t.principal, job.id)).toBe(true);
      }
      await h.pool.query(
        `UPDATE batch_job SET bridge_delivered_at = now() - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
        [old.job.id, runtime.redeliveryGraceMs + MINUTE],
      );
      await h.pool.query(
        `UPDATE batch_job SET bridge_delivered_at = now() - interval '1 minute' WHERE id = $1`,
        [fresh.job.id],
      );
      const closed = (await h.sweeps!.closeExpiredClaims()).map((c) => c.id);
      expect(closed).toContain(old.job.id);
      expect(closed).not.toContain(fresh.job.id);
      expect((await jobOf(h, t, old.job.id)).bridgeClosedAt).not.toBeNull();
      expect((await jobOf(h, t, fresh.job.id)).bridgeClosedAt).toBeNull();
      // The claim that closed is new work; the one inside its grace still answers.
      await expectAnswered(t, fresh.body, fresh.job.id);
      await expectNewWork(t, old.body, old.job.id);
    });

    it('an undelivered result answers until terminal_at + BRIDGE_CLAIM_TTL_MS, and is closed after it', async () => {
      const t = await tenant('win-undelivered');
      const a = await completed(t, 'undelivered-a');
      expect(a.done.resultsExpireAt).not.toBeNull(); // the upstream's retention survives the terminal write
      await h.pool.query(
        `UPDATE batch_job SET terminal_at = now() - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
        [a.job.id, runtime.claimTtlMs - 5 * MINUTE],
      );
      expect((await h.sweeps!.closeExpiredClaims()).map((c) => c.id)).not.toContain(a.job.id);
      await expectAnswered(t, a.body, a.job.id);
      // The answer was a DELIVERY, which stamps when its response finishes. This case is about the
      // window of a result nobody received, so the stamp is waited for and taken off again.
      await eventually(
        async () => (await jobOf(h, t, a.job.id)).bridgeDeliveredAt,
        'the delivery stamp',
      );
      await h.pool.query(`UPDATE batch_job SET bridge_delivered_at = NULL WHERE id = $1`, [
        a.job.id,
      ]);
      await h.pool.query(
        `UPDATE batch_job SET terminal_at = now() - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
        [a.job.id, runtime.claimTtlMs + MINUTE],
      );
      const closed = await h.sweeps!.closeExpiredClaims();
      expect(closed.map((c) => c.id)).toContain(a.job.id);
      // Paid work nobody received is reported, for the bridge's metric.
      expect(closed.find((c) => c.id === a.job.id)?.undeliveredSuccess).toBe(true);
      await expectNewWork(t, a.body, a.job.id);
    });

    it('an undelivered result closes at the upstream’s retention when that is earlier', async () => {
      const t = await tenant('win-retention');
      const a = await completed(t, 'retention');
      await h.pool.query(
        `UPDATE batch_job SET results_expire_at = now() - interval '1 minute' WHERE id = $1`,
        [a.job.id],
      );
      expect((await h.sweeps!.closeExpiredClaims()).map((c) => c.id)).toContain(a.job.id);
    });

    it('the digest is erased one resubmission window after its claim closed, and never before', async () => {
      const t = await tenant('win-erase');
      const a = await completed(t, 'erase');
      const hasDigest = async (): Promise<boolean> =>
        (
          await h.pool.query<{ held: boolean }>(
            `SELECT bridge_key IS NOT NULL AS held FROM batch_job WHERE id = $1`,
            [a.job.id],
          )
        ).rows[0]!.held;
      await h.pool.query(
        `UPDATE batch_job SET terminal_at = now() - interval '2 days' WHERE id = $1`,
        [a.job.id],
      );
      expect((await h.sweeps!.closeExpiredClaims()).map((c) => c.id)).toContain(a.job.id);
      // Closed just now: the resubmission cap still counts it, so its digest stays.
      expect(await h.sweeps!.eraseDigests()).toBeGreaterThanOrEqual(0);
      expect(await hasDigest()).toBe(true);
      await h.pool.query(
        `UPDATE batch_job SET bridge_closed_at = now() - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
        [a.job.id, runtime.resubmitWindowMs - MINUTE],
      );
      await h.sweeps!.eraseDigests();
      expect(await hasDigest()).toBe(true);
      await h.pool.query(
        `UPDATE batch_job SET bridge_closed_at = now() - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
        [a.job.id, runtime.resubmitWindowMs + MINUTE],
      );
      expect(await h.sweeps!.eraseDigests()).toBeGreaterThanOrEqual(1);
      expect(await hasDigest()).toBe(false);
      // The row and its metadata stay; only the digest is gone.
      expect(await jobOf(h, t, a.job.id)).toMatchObject({ status: 'completed', completedCount: 1 });
    });
  });

  // ------------------------------------------------------------------------------------------
  describe('a waiter learns of settlement from the wake, or at the latest one re-read', () => {
    /** A request held on its job (attached), and how long after the job turned terminal it ended. */
    async function heldUntilSettled(
      t: Tenant,
      label: string,
    ): Promise<{ res: RawResponse; elapsedMs: number }> {
      const { body, job, upstream } = await liveJob(t, label);
      const call = rawCall(server, t, 'openai', body, { 'x-polyrouter-bridge-hold': '20' });
      try {
        await eventually(() => h.waiters!.hasLiveWaiter(job.id), 'the attempt to be waiting');
        completeStubBatch(upstream);
        const done = await untilTerminal(t, job.id);
        const res = await call.done;
        // Measured from the instant the job's settlement committed, not from the sweep's start.
        return { res, elapsedMs: Date.now() - done.terminalAt!.getTime() };
      } finally {
        call.abort();
      }
    }

    it('with the wake, it ends at once even when its own re-read is half a minute away', async () => {
      bridgeRt().wakePollMs = 30_000;
      const t = await tenant('win-wake');
      const { res, elapsedMs } = await heldUntilSettled(t, 'wake');
      // The wake ended the hold, and the job's result was delivered.
      expect(res.status).toBe(200);
      // Far below the 30 s re-read, so only the wake can have ended it.
      expect(elapsedMs).toBeLessThan(8_000);
    });

    it('with the wake suppressed, it ends within one re-read', async () => {
      bridgeRt().wakePollMs = 500;
      jest.spyOn(h.app.get<BridgeWakeBus>(BRIDGE_WAKE_BUS), 'publish').mockImplementation(() => {});
      const t = await tenant('win-nowake');
      const { res, elapsedMs } = await heldUntilSettled(t, 'nowake');
      expect(res.status).toBe(200);
      // One re-read interval and the machine's slack: far below the 20 s hold.
      expect(elapsedMs).toBeLessThan(500 + 8_000);
    });
  });

  // ------------------------------------------------------------------------------------------
  describe('the tier’s drain hint outlives every claim it covers (design D5, D7)', () => {
    const tierOf = async (t: Tenant, key: string) =>
      (await h.port.tiers.list(t.principal)).find((x) => x.key === key)!;
    const hintOf = async (t: Tenant, key: string): Promise<Date | null> =>
      (await tierOf(t, key)).bridgeDrainUntil;
    const setHint = (t: Tenant, key: string, expr: string, params: unknown[] = []) =>
      h.pool.query(
        `UPDATE tier SET bridge_drain_until = ${expr} WHERE owner_user_id = $1 AND key = $2`,
        [t.userId, key, ...params],
      );

    it('each advance of a job past its window and its commit horizon keeps the hint a claim TTL ahead, writing it once', async () => {
      const t = await tenant('win-hint-advance');
      const { tier, job, upstream } = await liveJob(t, 'hint-advance');
      upstream.status = 'in_progress';
      // Past the 24 h window + 1 h margin and past the ~49 h horizon the claim set at its commit.
      await backdate(h, job.id, 60 * HOUR);
      await setHint(t, tier.tier, `now() - interval '1 hour'`);

      const keep = jest.spyOn(h.port.bridge, 'keepDrainHintAhead');
      await sweepAll(h);
      const afterFirst = await hintOf(t, tier.tier);
      expect(afterFirst).not.toBeNull();
      expect(afterFirst!.getTime()).toBeGreaterThanOrEqual(Date.now() + runtime.claimTtlMs);
      await sweepAll(h);
      await sweepAll(h);
      // Still reported in progress, still ahead, and written at most once across the advances.
      expect((await hintOf(t, tier.tier))!.getTime()).toBe(afterFirst!.getTime());
      const wrote = await Promise.all(keep.mock.results.map((r) => r.value as Promise<boolean>));
      expect(wrote.filter(Boolean)).toHaveLength(1);
      expect(wrote.length).toBeGreaterThanOrEqual(3);
    });

    it('the terminal transition raises a hint the advance left alone to the claim’s last possible answer', async () => {
      const t = await tenant('win-hint-terminal');
      const { tier, job, upstream } = await liveJob(t, 'hint-terminal');
      // Just past the claim TTL ahead of now: the advance's keep-ahead leaves it alone, so only
      // the terminal transition can raise it to terminal + TTL + grace.
      await setHint(t, tier.tier, `now() + ($3::double precision * interval '1 millisecond')`, [
        runtime.claimTtlMs + MINUTE,
      ]);
      const before = (await hintOf(t, tier.tier))!;
      completeStubBatch(upstream);
      const done = await untilTerminal(t, job.id);
      expect(done.bridgeClosedAt).toBeNull();
      const lastAnswer =
        done.terminalAt!.getTime() + runtime.claimTtlMs + runtime.redeliveryGraceMs;
      const expected = Math.min(lastAnswer, done.resultsExpireAt?.getTime() ?? lastAnswer);
      const after = (await hintOf(t, tier.tier))!;
      expect(after.getTime()).toBeGreaterThan(before.getTime());
      expect(after.getTime()).toBeGreaterThanOrEqual(expected - 1_000);
    });

    it('a job that outruns its window re-attaches on a tier switched to refuse, before and after it completes, and the hint passes its last answer', async () => {
      const t = await tenant('win-hint-refuse');
      const { tier, body, job, upstream } = await liveJob(t, 'hint-refuse');
      upstream.status = 'in_progress';
      await backdate(h, job.id, 60 * HOUR);
      await setHint(t, tier.tier, `now() - interval '1 hour'`);
      await sweepAll(h); // an advance keeps the hint ahead

      const row = await tierOf(t, tier.tier);
      await h.port.tiers.update(t.principal, row.id, { interactiveMode: 'refuse' });
      // Before the completion: the lookup still runs, and the job answers, never a refusal.
      const before = await retry(t, body);
      expect(before.status).toBe(429);
      expect(before.body.error.code).toBe('batch_pending');
      expect(idOf(before)).toBe(job.id);

      completeStubBatch(upstream);
      const done = await untilTerminal(t, job.id);
      expect(done.bridgeClosedAt).toBeNull();
      // The hint now reads at least the claim's last possible answer (or the retention, if earlier).
      const lastAnswer =
        done.terminalAt!.getTime() + runtime.claimTtlMs + runtime.redeliveryGraceMs;
      const expected = Math.min(lastAnswer, done.resultsExpireAt?.getTime() ?? lastAnswer);
      expect((await hintOf(t, tier.tier))!.getTime()).toBeGreaterThanOrEqual(expected - 1_000);

      // After the completion: still the same job, no `batch_reserved_tier`, no second job.
      const after = await retry(t, body);
      expect(after.status).not.toBe(400);
      expect(idOf(after)).toBe(job.id);
      expect(await jobsOf(h, t)).toHaveLength(1);
    });
  });

  // ------------------------------------------------------------------------------------------
  describe('upstream counts cannot fail a write on a row that holds a digest (design D5)', () => {
    it('a stub reporting completed: 2, failed: 1 for a one-item job leaves the row clamped and the advance successful', async () => {
      const t = await tenant('win-clamp');
      const { job } = await liveJob(t, 'clamp');
      const warn = jest.spyOn(Logger.prototype, 'warn');
      wrapAdapter((inner) => ({
        ...inner,
        status: async (upstreamId, ctx) => ({
          ...(await inner.status(upstreamId, ctx)),
          counts: { total: 1, completed: 2, failed: 1 },
        }),
      }));
      await sweepAll(h);
      const row = await jobOf(h, t, job.id);
      // Clamped to the item count (the successes win), and the write landed: the poll was recorded.
      expect(row.completedCount + row.failedCount).toBeLessThanOrEqual(1);
      expect(row).toMatchObject({ completedCount: 1, failedCount: 0 });
      expect(row.lastPolledAt).not.toBeNull();
      expect(row.bridgeKey).not.toBeNull(); // the digest is still set: the case the clamp exists for
      // The advance did not fail: no constraint violation, so nothing logged one.
      expect(
        warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('advance failed')),
      ).toEqual([]);
    });
  });
});
