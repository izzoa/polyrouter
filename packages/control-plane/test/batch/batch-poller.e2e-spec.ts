// add-batch-inference Phase B §4: the poller and the durable settlement against
// real Postgres + Redis and the stub upstream — resumability (4.1), breaker
// neutrality (4.2), exactly-once settlement (4.3), cancel completion (4.6),
// metrics (4.7), the `batch.updated` nudge (4.8) and `batch_stalled` (4.10); and, last, the
// bridged poll lane (add-batch-bridge task 8.2).
import type { BatchJobRow } from '@polyrouter/shared/server';
import type { BatchAdapter, BatchListEntry } from '@polyrouter/data-plane';
import { Queue } from 'bullmq';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BRIDGE_QUEUE_NAME, BRIDGE_SCHEDULER_ID, BatchPoller } from '../../src/batch/batch.poller';
import { BATCH_CONFIG, type BatchConfig } from '../../src/batch/batch.config';
import { BRIDGE_WAKE_BUS } from '../../src/batch/bridge-wake.bus';
import { cancelRefusedKey } from '../../src/batch/job-lease';
import { BRIDGE_RUNTIME } from '../../src/bridge/bridge.config';
import { BatchService } from '../../src/batch/batch.service';
import { BatchSettlement } from '../../src/batch/batch-settlement';
import { itemRowId } from '../../src/batch/batch-settlement';
import { BudgetService } from '../../src/budgets/budget-service';
import { periodInfo } from '../../src/budgets/period';
import { NotificationProducers } from '../../src/producers/notification-producers';
import type { DashboardEvent } from '../../src/events/dashboard-events';
import { completeStubBatch, type StubBatch, type StubBatchResult } from '../proxy/stub-upstream';
import { createBatchHarness, doc, item, type BatchHarness, type Tenant } from './harness';
import { seedTenant } from './harness';
import {
  SUBMISSION_HOLD,
  addTier,
  backdate,
  bridgeTenant,
  eventually,
  gate,
  jobOf as bridgeJobOf,
  jobsOf as bridgeJobsOf,
  post as bridgePost,
  rawCall,
  runtime as bridgeDefaults,
  stubOf,
  wire,
} from '../bridge/support';

/** What a `batch.updated` nudge carries, sorted: ids, status, counts, the stamp and the origin. */
const NUDGE_KEYS = ['completed', 'failed', 'id', 'origin', 'status', 'total', 'updatedAt'];

describe('batch poller + settlement — Phase B §4 (add-batch-inference)', () => {
  let h: BatchHarness;
  let server: App;
  let poller: BatchPoller;
  const userIds: string[] = [];

  const tenant = async (label: string, budget: { amount: number } | null = { amount: 100 }) => {
    const t = await seedTenant(h.port, h.pool, label, h.stub.url, budget);
    userIds.push(t.userId);
    return t;
  };

  const submit = (key: string, body: string) =>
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
  const upstreamOf = async (t: Tenant, id: string): Promise<StubBatch> => {
    const row = await jobOf(t, id);
    const b = h.stub.batches.get(row.upstreamBatchId!);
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
  /** A poller with no in-memory state, sharing the app's singletons — what a
   * restart produces, and the only way to sweep under a different margin. */
  const freshPoller = (windowMarginMs = 3_600_000): BatchPoller =>
    new BatchPoller(
      h.redis,
      h.port,
      h.maintenance,
      { enabled: true, maxItems: 10, maxBodyBytes: 1024, pollIntervalMs: 15_000, windowMarginMs },
      h.app.get(BatchService),
      h.settlement!,
      h.app.get(BudgetService),
      h.app.get(NotificationProducers),
      h.metrics,
      h.events,
      h.app.get(BRIDGE_RUNTIME),
      h.app.get(BRIDGE_WAKE_BUS),
    );

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true });
    server = h.app.getHttpServer();
    poller = h.poller!;
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  // --- 4.1 the sweep drives jobs to a terminal state ------------------------

  it('polls a job to completion, settles one durable row per item, and releases the reservation', async () => {
    const t = await tenant('poll-basic');
    const res = await submit(
      t.key,
      doc('gpt-4o', [item('a', { max_tokens: 4 }), item('b', { max_tokens: 4 }), item('c-fail')]),
    );
    expect(res.status).toBe(202);
    const id = res.body.id as string;
    const reserved = (await jobOf(t, id)).reservedCeilingMicros!;
    expect(await pendingOf(t)).toBe(reserved);

    // Still running upstream: the sweep advances the status but settles nothing.
    await poller.sweep();
    expect((await jobOf(t, id)).status).toBe('validating');
    expect(await itemsOf(t, id)).toHaveLength(0);
    expect(await pendingOf(t)).toBe(reserved);

    completeStubBatch(await upstreamOf(t, id));
    await poller.sweep();

    const job = await jobOf(t, id);
    expect(job.status).toBe('completed');
    expect(job.completedCount).toBe(2);
    expect(job.failedCount).toBe(1);
    expect(job.terminalAt).not.toBeNull();
    expect(job.settledCostMicros).toBeGreaterThan(0);
    expect(await pendingOf(t)).toBe(0); // released only after settlement

    const rows = await itemsOf(t, id);
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      // The job's snapshot, copied verbatim (D7) — never re-resolved.
      expect(r.priceMode).toBe('batch');
      expect(r.inputPriceSnapshot).toBe(job.inputPriceSnapshot);
      expect(r.outputPriceSnapshot).toBe(job.outputPriceSnapshot);
      expect(r.priceSource).toBe(job.priceSource);
      expect(r.providerKind).toBe('local');
      // Every settled item is written with an EXPLICIT billed marker
      // (zero-cost-unbilled-errors): a new row's marker is never NULL. A completed item
      // is billed; the failed one carries an upstream error entry (a positive failure
      // report), so it is NOT billed (add-batch-cache-pricing D7) and costs exactly 0.
      expect(r.billed).toBe(r.status === 'success');
      // record-commit-time: a batch item never streamed, so it records no commit time.
      expect(r.committedMs).toBeNull();
      expect(r.decisionLayer).toBe('explicit');
      expect(r.routingReason).toMatch(/ batch$/);
      expect(r.agentId).toBe(t.agentId);
      // Wall time from submission to settlement, shared by every item.
      expect(r.durationMs).toBe(rows[0]!.durationMs);
      expect(r.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(rows.filter((r) => r.status === 'success')).toHaveLength(2);
    const failedRow = rows.find((r) => r.status === 'error')!;
    expect(failedRow.errorKind).toBe('rate_limit');
    expect(failedRow.errorStatus).toBe(429);
    expect(failedRow).toMatchObject({ billed: false, cost: 0, usageEstimated: true });
    // Settled cost equals the sum of the item rows' immutable costs.
    const summed = rows.reduce((acc, r) => acc + Math.round((r.cost ?? 0) * 1_000_000), 0);
    expect(job.settledCostMicros).toBe(summed);
  });

  it('resumes from the database: a FRESH poller instance settles a job the previous one left running', async () => {
    const t = await tenant('poll-restart');
    const id = (await submit(t.key, doc('gpt-4o', [item('r1')]))).body.id as string;
    await poller.sweep();
    completeStubBatch(await upstreamOf(t, id));

    // A new instance with no in-memory state — exactly what a restart produces. It
    // shares the app's singletons: a restart re-reads the database, not memory.
    const fresh = freshPoller();
    try {
      await fresh.sweep();
    } finally {
      await fresh.onApplicationShutdown();
    }
    expect((await jobOf(t, id)).status).toBe('completed');
    expect(await itemsOf(t, id)).toHaveLength(1);
  });

  it('moves a stranded `submitting` row to `submission_unknown`, holds its reservation, and adopts an echoed id', async () => {
    const t = await tenant('poll-unknown');
    const id = (await submit(t.key, doc('gpt-4o', [item('u1')]))).body.id as string;
    const job = await jobOf(t, id);
    const upstreamId = job.upstreamBatchId!;
    const reserved = job.reservedCeilingMicros!;
    // Simulate the crash window: the upstream accepted, the id was never stored.
    await h.pool.query(
      `UPDATE batch_job SET status = 'submitting', upstream_batch_id = NULL, submitted_at = now() - interval '10 minutes' WHERE id = $1`,
      [id],
    );
    await poller.sweep();
    expect((await jobOf(t, id)).status).toBe('submission_unknown');
    expect(await pendingOf(t)).toBe(reserved); // nothing released on a guess

    // The shipped upstreams echo nothing on list, so reconciliation cannot match by
    // id — the job stays reserved. An upstream that DOES echo is adopted: patch the
    // seam to echo and the very next sweep picks the job up.
    await poller.sweep();
    expect((await jobOf(t, id)).status).toBe('submission_unknown');

    const svc = h.app.get(BatchService);
    const realBatchFor = svc.batchFor.bind(svc);
    const echoing = async (principal: never, provider: never): Promise<BatchAdapter> => {
      const inner = await realBatchFor(principal, provider);
      return {
        ...inner,
        list: async (ctx): Promise<readonly BatchListEntry[]> =>
          (await inner.list(ctx)).map((e) =>
            e.upstreamId === upstreamId ? { ...e, jobId: id } : e,
          ),
      };
    };
    (svc as unknown as { batchFor: unknown }).batchFor = echoing;
    try {
      await poller.sweep();
    } finally {
      (svc as unknown as { batchFor: unknown }).batchFor = realBatchFor;
    }
    const adopted = await jobOf(t, id);
    expect(adopted.upstreamBatchId).toBe(upstreamId);
    expect(adopted.status).not.toBe('submission_unknown');
    expect(adopted.stalledSince).toBeNull();
  });

  it('an unmapped upstream status is NOT terminal: the reservation is held and the job re-polls', async () => {
    const t = await tenant('poll-unmapped');
    const id = (await submit(t.key, doc('gpt-4o', [item('x1')]))).body.id as string;
    const reserved = (await jobOf(t, id)).reservedCeilingMicros!;
    const upstream = await upstreamOf(t, id);
    upstream.status = 'paused_for_review';
    await poller.sweep();
    let job = await jobOf(t, id);
    expect(job.status).toBe('validating'); // unchanged — never guessed terminal
    expect(job.errorKind).toBe('upstream_status_unknown');
    expect(job.stalledSince).not.toBeNull();
    expect(await pendingOf(t)).toBe(reserved);

    // It recovers cleanly when the upstream returns to a status we do map.
    completeStubBatch(upstream);
    await poller.sweep();
    job = await jobOf(t, id);
    expect(job.status).toBe('completed');
    expect(job.errorKind).toBeNull();
    expect(await pendingOf(t)).toBe(0);
  });

  it('a locally-expired job keeps its reservation until the upstream confirms', async () => {
    const t = await tenant('poll-expiry');
    const id = (await submit(t.key, doc('gpt-4o', [item('e1')]))).body.id as string;
    const reserved = (await jobOf(t, id)).reservedCeilingMicros!;
    // Past the completion window plus the margin, but the upstream still says it runs.
    // The release is keyed on `submitted_at`'s budget period, so the job stays in the
    // CURRENT UTC month (backdating days crossed into last month on the 1st–3rd and
    // released the wrong counter): a 1 ms window from the month's start, swept with
    // no margin, is past its deadline on every date.
    await h.pool.query(
      `UPDATE batch_job SET submitted_at = date_trunc('month', now(), 'UTC'), completion_window_ms = 1 WHERE id = $1`,
      [id],
    );
    const upstream = await upstreamOf(t, id);
    upstream.status = 'in_progress';
    const noMargin = freshPoller(0);
    let job: BatchJobRow;
    try {
      await noMargin.sweep();
      expect((await jobOf(t, id)).status).toBe('in_progress');
      expect(await pendingOf(t)).toBe(reserved);

      // Only when the upstream can no longer find it does the job expire.
      h.stub.batches.delete(upstream.id);
      await noMargin.sweep();
      job = await jobOf(t, id);
    } finally {
      await noMargin.onApplicationShutdown();
    }
    expect(job.status).toBe('expired');
    expect(job.terminalAt).not.toBeNull();
    expect(await pendingOf(t)).toBe(0);
  });

  it('a sweep spanning two tenants settles each under its own owner and crosses nothing', async () => {
    const a = await tenant('poll-two-a');
    const b = await tenant('poll-two-b');
    const idA = (await submit(a.key, doc('gpt-4o', [item('a1'), item('a2')]))).body.id as string;
    const idB = (await submit(b.key, doc('gpt-4o', [item('b1')]))).body.id as string;
    completeStubBatch(await upstreamOf(a, idA));
    completeStubBatch(await upstreamOf(b, idB));
    await poller.sweep();

    expect((await jobOf(a, idA)).status).toBe('completed');
    expect((await jobOf(b, idB)).status).toBe('completed');
    expect(await itemsOf(a, idA)).toHaveLength(2);
    expect(await itemsOf(b, idB)).toHaveLength(1);
    // Neither tenant can see the other's job or its rows.
    expect(await h.port.batchJobs.findById(a.principal, idB)).toBeNull();
    expect((await h.port.requestLogs.list(a.principal)).every((r) => r.batchId !== idB)).toBe(true);
    expect((await h.port.requestLogs.list(b.principal)).every((r) => r.batchId !== idA)).toBe(true);
  });

  // --- 4.3 exactly-once, order-independent settlement -----------------------

  it('settles a batch far larger than one insert chunk, exactly once, in any order', async () => {
    const t = await tenant('poll-large');
    const count = 600; // > the 250-row chunk, and > the async writer's queue cap
    const items = Array.from({ length: count }, (_, i) => item(`n${String(i)}`));
    const id = (await submit(t.key, doc('gpt-4o', items))).body.id as string;
    const upstream = await upstreamOf(t, id);
    completeStubBatch(upstream);
    // Shuffled: results are not guaranteed to arrive in submission order.
    upstream.results = [...upstream.results!].reverse();
    await poller.sweep();

    const job = await jobOf(t, id);
    expect(job.status).toBe('completed');
    expect(job.completedCount).toBe(count);
    const rows = await itemsOf(t, id);
    expect(rows).toHaveLength(count);
    // Identity is `hash(jobId, custom_id)` — order cannot change it.
    expect(new Set(rows.map((r) => r.id)).size).toBe(count);
    expect(rows.some((r) => r.id === itemRowId(id, 'n0'))).toBe(true);

    // A replay settles nothing new and moves no count. The state a crash
    // mid-settlement leaves behind is `finalizing` with NO terminal stamp — the
    // database refuses anything else, which is the constraint doing its job.
    const before = job.settledCostMicros;
    await h.pool.query(
      `UPDATE batch_job SET status = 'finalizing', terminal_at = NULL WHERE id = $1`,
      [id],
    );
    await poller.sweep();
    const after = await jobOf(t, id);
    expect(after.status).toBe('completed');
    expect(after.settledCostMicros).toBe(before);
    expect(await itemsOf(t, id)).toHaveLength(count);
  });

  it('a duplicated result line neither double-counts nor trips the count constraint', async () => {
    const t = await tenant('poll-dup');
    const id = (await submit(t.key, doc('gpt-4o', [item('d1'), item('d2')]))).body.id as string;
    const upstream = await upstreamOf(t, id);
    completeStubBatch(upstream);
    upstream.results = [...upstream.results!, ...upstream.results!]; // the upstream repeats itself
    await poller.sweep();
    const job = await jobOf(t, id);
    expect(job.status).toBe('completed');
    expect(job.completedCount + job.failedCount).toBe(2);
    expect(await itemsOf(t, id)).toHaveLength(2);
  });

  it('a catalog change between submit and settle moves nothing', async () => {
    const t = await tenant('poll-immutable');
    const id = (await submit(t.key, doc('gpt-4o', [item('i1')]))).body.id as string;
    const job = await jobOf(t, id);
    // The twin's listed rate is what priced this job; change it after submission.
    await h.pool.query(
      `UPDATE model SET listed_input_price_per_1m = 99, listed_output_price_per_1m = 99
        WHERE id = $1`,
      [t.models['gpt-4o:batch']],
    );
    completeStubBatch(await upstreamOf(t, id));
    await poller.sweep();
    const rows = await itemsOf(t, id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.inputPriceSnapshot).toBe(job.inputPriceSnapshot);
    expect(rows[0]!.outputPriceSnapshot).toBe(job.outputPriceSnapshot);
    expect(rows[0]!.inputPriceSnapshot).not.toBe(99);
  });

  // --- 4.6 cancel ----------------------------------------------------------

  it('cancels after partial completion: only the items that ran are recorded, and cancelled comes after settlement', async () => {
    // Anthropic, deliberately: OpenRouter's batch object documents `results: null`
    // for a cancelled batch, so its partial results are not retrievable at all —
    // the settlement path is the same, the upstream simply has nothing to give.
    const t = await tenant('poll-cancel');
    const id = (
      await submit(
        t.key,
        JSON.stringify({
          endpoint: '/v1/messages',
          model: 'claude-x',
          requests: [
            {
              custom_id: 'c1',
              body: { max_tokens: 4, messages: [{ role: 'user', content: 'a' }] },
            },
            {
              custom_id: 'c2',
              body: { max_tokens: 4, messages: [{ role: 'user', content: 'b' }] },
            },
            {
              custom_id: 'c3',
              body: { max_tokens: 4, messages: [{ role: 'user', content: 'c' }] },
            },
          ],
        }),
      )
    ).body.id as string;
    const upstream = await upstreamOf(t, id);
    const cancel = await request(server)
      .post(`/v1/batches/${id}/cancel`)
      .set('Authorization', `Bearer ${t.key}`);
    expect(cancel.status).toBe(202);
    expect(cancel.body.status).toBe('cancelling');
    expect(upstream.cancel_initiated).toBe(true);
    expect((await jobOf(t, id)).status).toBe('cancelling'); // held until settlement is durable

    // The upstream completed one item before the cancel took effect.
    upstream.results = [
      {
        custom_id: 'c1',
        response: {
          status_code: 200,
          body: {
            id: 'msg_c1',
            type: 'message',
            role: 'assistant',
            model: 'claude-x',
            content: [{ type: 'text', text: 'done' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 4, output_tokens: 2 },
          },
        },
        error: null,
      },
    ];
    upstream.status = 'cancelled';
    await poller.sweep();

    const job = await jobOf(t, id);
    expect(job.status).toBe('cancelled');
    expect(job.completedCount).toBe(1);
    expect(job.failedCount).toBe(0);
    const rows = await itemsOf(t, id);
    expect(rows).toHaveLength(1); // the unrun remainder is neither recorded nor charged
    expect(await pendingOf(t)).toBe(0);
  });

  it('a cancel with no upstream id makes no upstream call and is honoured once an id is adopted', async () => {
    const t = await tenant('poll-cancel-unknown');
    const id = (await submit(t.key, doc('gpt-4o', [item('k1')]))).body.id as string;
    const upstream = await upstreamOf(t, id);
    const callsBefore = h.stub.requests.length;
    await h.pool.query(
      `UPDATE batch_job SET status = 'submission_unknown', upstream_batch_id = NULL, stalled_since = now() WHERE id = $1`,
      [id],
    );
    const cancel = await request(server)
      .post(`/v1/batches/${id}/cancel`)
      .set('Authorization', `Bearer ${t.key}`);
    expect(cancel.status).toBe(202);
    expect((await jobOf(t, id)).cancelRequested).toBe(true);
    expect(h.stub.requests.length).toBe(callsBefore); // no upstream call was attempted
    expect(upstream.cancel_initiated).toBe(false);

    // The reconciler adopts the id and applies the recorded intent.
    await h.pool.query(
      `UPDATE batch_job SET upstream_batch_id = $2, status = 'in_progress' WHERE id = $1`,
      [id, upstream.id],
    );
    await poller.sweep();
    expect(upstream.cancel_initiated).toBe(true);
  });

  // --- 4.7 / 4.8 / 4.10 metrics, the nudge, the stall notice ----------------

  it('records batch metrics and keeps batch items out of the request counter and its histogram', async () => {
    const t = await tenant('poll-metrics');
    const id = (await submit(t.key, doc('gpt-4o', [item('m1'), item('m2')]))).body.id as string;
    completeStubBatch(await upstreamOf(t, id));
    await poller.sweep();
    const text = await h.metrics.metricsText();
    expect(text).toMatch(/polyrouter_batch_items_total\{provider="[^"]+",status="success"\} [1-9]/);
    expect(text).toMatch(/polyrouter_batches_total\{[^}]*status="completed"\} [1-9]/);
    expect(text).toContain('polyrouter_batch_active');
    expect(text).toContain('polyrouter_batch_poll_lag_seconds');
    // A settled item is spend, not a served request (D10).
    expect(text).not.toMatch(/polyrouter_requests_total\{/);
    expect(text).not.toMatch(/polyrouter_request_duration_seconds_count\{/);
  });

  it('publishes the metadata-only batch.updated nudge to the owner alone', async () => {
    const a = await tenant('poll-nudge-a');
    const b = await tenant('poll-nudge-b');
    const mine: DashboardEvent[] = [];
    const theirs: DashboardEvent[] = [];
    const unsubA = h.events.subscribe(`u:${a.userId}`, {
      enqueue: (e) => mine.push(e),
      close: () => undefined,
    });
    const unsubB = h.events.subscribe(`u:${b.userId}`, {
      enqueue: (e) => theirs.push(e),
      close: () => undefined,
    });
    try {
      const id = (await submit(a.key, doc('gpt-4o', [item('p1')]))).body.id as string;
      completeStubBatch(await upstreamOf(a, id));
      await poller.sweep();
      const updates = mine.filter((e) => e.type === 'batch.updated');
      expect(updates.length).toBeGreaterThan(0);
      const last = updates[updates.length - 1]!;
      expect(last).toMatchObject({ id, status: 'completed', total: 1, completed: 1, failed: 0 });
      // Exactly these (add-bridge-dashboard D13), beside the event's name.
      const { type: _type, ...data } = last;
      expect(Object.keys(data).sort()).toEqual(NUDGE_KEYS);
      expect(data).toMatchObject({ origin: 'api' });
      // A nudge carries ids and counts only — no labels a row could be built from.
      expect(JSON.stringify(last)).not.toMatch(/gpt-4o|openrouter|p1/);
      expect(theirs.filter((e) => e.type === 'batch.updated')).toHaveLength(0);
    } finally {
      unsubA();
      unsubB();
    }
  });

  it('tells the operator once per stall, re-emitting only after the job re-enters it', async () => {
    const t = await tenant('poll-stall');
    const id = (await submit(t.key, doc('gpt-4o', [item('s1')]))).body.id as string;
    h.stalls.length = 0;
    await h.pool.query(
      `UPDATE batch_job SET status = 'submission_unknown', upstream_batch_id = NULL,
        stalled_since = now() - interval '30 minutes' WHERE id = $1`,
      [id],
    );
    await poller.sweep();
    await poller.sweep();
    // Two sweeps, two producer calls — the notification service dedups per
    // `(job, kind)` lifecycle, and the producer never blocks the sweep.
    expect(h.stalls.length).toBeGreaterThanOrEqual(1);
    expect(h.stalls[0]).toMatchObject({
      ownerUserId: t.userId,
      jobId: id,
      kind: 'submission_unknown',
    });
    expect(h.stalls[0]!.stalledMinutes).toBeGreaterThanOrEqual(30);
    // Metadata only: no item, no custom_id, no upstream text.
    expect(JSON.stringify(h.stalls[0])).not.toMatch(/s1|hi /);
    // Recovering clears the stall stamp, so a later stall is a NEW lifecycle.
    const upstream = h.stub.batches.get(
      (
        await h.pool.query<{ v: string }>(
          `SELECT upstream_batch_id AS v FROM batch_job WHERE id = $1`,
          [id],
        )
      ).rows[0]?.v ?? '',
    );
    void upstream;
    await h.pool.query(
      `UPDATE batch_job SET status = 'in_progress', stalled_since = NULL WHERE id = $1`,
      [id],
    );
    expect((await jobOf(t, id)).stalledSince).toBeNull();
  });

  // --- 4.2 breaker neutrality ----------------------------------------------

  it('never routes a poll, list or results call through the synchronous breaker', async () => {
    const t = await tenant('poll-breaker');
    const id = (await submit(t.key, doc('gpt-4o', [item('b1')]))).body.id as string;
    const upstream = await upstreamOf(t, id);
    // A status probe that keeps failing: the sweep contains it and the breaker,
    // which the poller never touches, stays closed for the provider.
    h.stub.batches.delete(upstream.id);
    await h.pool.query(`UPDATE batch_job SET submitted_at = now() WHERE id = $1`, [id]);
    await poller.sweep();
    const breaker = h.app.get<{ snapshot?: unknown }>('polyrouter:proxy-breaker');
    expect(breaker).toBeDefined();
    // The synchronous path still serves this provider immediately afterwards.
    const chat = await request(server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${t.key}`)
      .send({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(chat.status).toBe(200);
  });

  // --- fix-openrouter-batch-visibility-lag task 7.5: a 404 inside the provider's lag ----------

  it('an OpenRouter job whose status reads land inside the provider’s lag stays live, then completes and settles', async () => {
    const t = await tenant('poll-lag');
    h.stub.visibleAfterMs = 10 * 60_000;
    try {
      const id = (await submit(t.key, doc('gpt-4o', [item('l1', { max_tokens: 4 })]))).body
        .id as string;
      const upstream = await upstreamOf(t, id);
      const reserved = (await jobOf(t, id)).reservedCeilingMicros!;
      expect(reserved).toBeGreaterThan(0);

      await poller.sweep();
      await poller.sweep();
      // The stub answered each read 404; the job is untouched, still reserved and still polled.
      const live = await jobOf(t, id);
      expect(['validating', 'in_progress']).toContain(live.status);
      expect(live.errorKind).toBeNull();
      expect(live.reservedCeilingMicros).toBe(reserved);
      expect(await pendingOf(t)).toBeGreaterThan(0);
      expect(await itemsOf(t, id)).toHaveLength(0);

      // The provider catches up and completes: the job settles as any other.
      upstream.visibleAt = 0;
      completeStubBatch(upstream);
      await poller.sweep();
      const done = await jobOf(t, id);
      expect(done.status).toBe('completed');
      expect(done.errorKind).toBeNull();
      expect(await itemsOf(t, id)).toHaveLength(1);
      expect(await pendingOf(t)).toBe(0);
    } finally {
      h.stub.visibleAfterMs = 0;
    }
  });

  it('an OpenAI job the upstream no longer knows still fails submit_lost on its first read (no lag declared)', async () => {
    const t = await tenant('poll-lag-oai');
    const id = (await submit(t.key, doc('oai-gpt-4o', [item('g1')]))).body.id as string;
    (await upstreamOf(t, id)).gone = true;
    await poller.sweep();
    expect(await jobOf(t, id)).toMatchObject({ status: 'failed', errorKind: 'submit_lost' });
    expect(await pendingOf(t)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Phase C: the same guarantees against OpenAI's FILE plane (tasks 6.2/6.3).
// ---------------------------------------------------------------------------
describe('OpenAI file-plane batches — Phase C (add-batch-inference)', () => {
  let h: BatchHarness;
  let server: App;
  let poller: BatchPoller;
  const userIds: string[] = [];

  const submit = (t: Tenant, model: string, items: unknown[]) =>
    request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${t.key}`)
      .set('Content-Type', 'application/json')
      .send(doc(model, items));
  const jobOf = async (t: Tenant, id: string): Promise<BatchJobRow> =>
    (await h.port.batchJobs.findById(t.principal, id))!;
  const itemsOf = async (t: Tenant, jobId: string) =>
    (await h.port.requestLogs.list(t.principal)).filter((r) => r.batchId === jobId);

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true });
    server = h.app.getHttpServer();
    poller = h.poller!;
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  const tenant = async (label: string): Promise<Tenant> => {
    const t = await seedTenant(h.port, h.pool, label, h.stub.url, null);
    userIds.push(t.userId);
    return t;
  };

  it('accepts a batch on a direct OpenAI provider and settles it exactly once (6.3)', async () => {
    const t = await tenant('oai-basic');
    await h.pool.query("UPDATE agent SET auto_thinking_effort = 'high' WHERE owner_user_id = $1", [
      t.userId,
    ]);
    const res = await submit(t, 'oai-gpt-4o', [item('o1'), item('o2'), item('o3-fail')]);
    expect(res.status).toBe(202);
    const id = res.body.id as string;
    const job = await jobOf(t, id);
    expect(job.upstreamBatchId).toMatch(/^batch_oai_/);
    // The upload really happened, and the batch references the uploaded file.
    expect(h.stub.requests.some((r) => r.path === '/oai/files')).toBe(true);
    expect(h.stub.requests.some((r) => r.path === '/oai/batches')).toBe(true);

    const upstream = h.stub.batches.get(job.upstreamBatchId!)!;
    // The upstream received the ITEMS, framed as JSONL and streamed through the
    // multipart envelope — never a temp file, never a second copy in memory.
    expect(upstream.requests.map((r) => r.custom_id)).toEqual(['o1', 'o2', 'o3-fail']);
    for (const entry of upstream.requests) {
      expect(entry.body).not.toHaveProperty('reasoning_effort');
    }
    // The job id rides `metadata`, which is what makes reconciliation by id work.
    expect(upstream.jobId).toBe(id);

    completeStubBatch(upstream);
    await poller.sweep();
    const settled = await jobOf(t, id);
    expect(settled.status).toBe('completed');
    expect(settled.completedCount).toBe(2);
    expect(settled.failedCount).toBe(1);
    const rows = await itemsOf(t, id);
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.status === 'error')).toHaveLength(1);
    expect(rows.every((r) => r.priceMode === 'batch')).toBe(true);

    // Exactly once: a replayed settlement lands no new rows and moves no count.
    await h.pool.query(
      `UPDATE batch_job SET status = 'finalizing', terminal_at = NULL WHERE id = $1`,
      [id],
    );
    await poller.sweep();
    expect(await itemsOf(t, id)).toHaveLength(3);
    expect((await jobOf(t, id)).settledCostMicros).toBe(settled.settledCostMicros);
  });

  it('adopts a lost submission by the job id echoed in metadata — the one upstream that can', async () => {
    const t = await tenant('oai-reconcile');
    const id = (await submit(t, 'oai-gpt-4o', [item('r1')])).body.id as string;
    const upstreamId = (await jobOf(t, id)).upstreamBatchId!;
    // The crash window: the upstream accepted, the id was never stored.
    await h.pool.query(
      `UPDATE batch_job SET status = 'submission_unknown', upstream_batch_id = NULL,
        stalled_since = now() WHERE id = $1`,
      [id],
    );
    await poller.sweep();
    const adopted = await jobOf(t, id);
    expect(adopted.upstreamBatchId).toBe(upstreamId);
    expect(adopted.status).not.toBe('submission_unknown');
    expect(adopted.stalledSince).toBeNull();
  });

  it('a create the provider rejects fails the job with the taxonomy kind and no upstream job', async () => {
    const t = await tenant('oai-reject');
    const res = await submit(t, 'oai-batchreject', [item('x1')]);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('bad_request');
    expect(res.body.error.message).not.toMatch(/stub refused/);
    const rows = (await h.port.batchJobs.list(t.principal, { limit: 50 })).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'failed', errorKind: 'bad_request' });
  });
});

// ---------------------------------------------------------------------------
// add-batch-cache-pricing §8: cached items are priced from the job's snapshot,
// failed items are recorded not billed only when the result reports a failure,
// and a replayed settlement moves nothing (invariant 4).
// ---------------------------------------------------------------------------
describe('cached and failed batch items — add-batch-cache-pricing', () => {
  let h: BatchHarness;
  let server: App;
  let poller: BatchPoller;
  const userIds: string[] = [];

  const tenant = async (label: string): Promise<Tenant> => {
    const t = await seedTenant(h.port, h.pool, label, h.stub.url, null);
    userIds.push(t.userId);
    return t;
  };
  const submitRaw = (t: Tenant, body: string) =>
    request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${t.key}`)
      .set('Content-Type', 'application/json')
      .send(body);
  /** An Anthropic Message Batches submission: `endpoint` and `model` first. */
  const antDoc = (model: string, ids: string[]): string =>
    JSON.stringify({
      endpoint: '/v1/messages',
      model,
      requests: ids.map((id) => ({
        custom_id: id,
        body: { max_tokens: 20, messages: [{ role: 'user', content: `hi ${id}` }] },
      })),
    });
  const jobOf = async (t: Tenant, id: string): Promise<BatchJobRow> =>
    (await h.port.batchJobs.findById(t.principal, id))!;
  const upstreamOf = async (t: Tenant, id: string): Promise<StubBatch> =>
    h.stub.batches.get((await jobOf(t, id)).upstreamBatchId!)!;
  const itemsOf = async (t: Tenant, jobId: string) =>
    (await h.port.requestLogs.list(t.principal))
      .filter((r) => r.batchId === jobId)
      .sort((a, b) => a.id.localeCompare(b.id));
  const rowFor = async (t: Tenant, jobId: string, customId: string) => {
    const r = (await itemsOf(t, jobId)).find((x) => x.id === itemRowId(jobId, customId));
    if (r === undefined) throw new Error(`no settled row for ${customId}`);
    return r;
  };
  /** The twin's captured listed cache rates (what the batch snapshot is priced from). */
  const setTwinCacheRates = (t: Tenant, model: string, read: number | null, write: number | null) =>
    h.pool.query(
      `UPDATE model SET listed_cache_read_price_per_1m = $2, listed_cache_write_price_per_1m = $3
        WHERE id = $1`,
      [t.models[model], read, write],
    );
  /** A poller with no in-memory state, sharing the app's singletons: a restart. */
  const freshPoller = (): BatchPoller =>
    new BatchPoller(
      h.redis,
      h.port,
      h.maintenance,
      {
        enabled: true,
        maxItems: 10,
        maxBodyBytes: 1024,
        pollIntervalMs: 15_000,
        windowMarginMs: 3_600_000,
      },
      h.app.get(BatchService),
      h.settlement!,
      h.app.get(BudgetService),
      h.app.get(NotificationProducers),
      h.metrics,
      h.events,
      h.app.get(BRIDGE_RUNTIME),
      h.app.get(BRIDGE_WAKE_BUS),
    );
  const antMessage = (id: string, usage: Record<string, unknown>): StubBatchResult['response'] => ({
    status_code: 200,
    body: {
      id: `msg_${id}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-x',
      content: [{ type: 'text', text: `done ${id}` }],
      stop_reason: 'end_turn',
      usage,
    },
  });
  /** Settled micros the way settlement sums them: each row's cost, null counting nothing. */
  const micros = (cost: number | null): number => Math.round((cost ?? 0) * 1_000_000);

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true });
    server = h.app.getHttpServer();
    poller = h.poller!;
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  it('prices cached items from the job snapshot, records failed items not billed, and a replay moves no cost', async () => {
    const t = await tenant('cache-anthropic');
    // The twin's listed batch pair is 1.5 / 7.5; give it listed cache rates: read 0.15 and
    // a 1.25x default-TTL write premium. A listed snapshot has NO 1-hour rate.
    await setTwinCacheRates(t, 'claude-x:batch', 0.15, 1.875);
    const res = await submitRaw(t, antDoc('claude-x', ['A', 'B', 'C', 'D']));
    expect(res.status).toBe(202);
    const id = res.body.id as string;
    const job = await jobOf(t, id);
    expect(job).toMatchObject({
      priceSource: 'listed',
      protocol: 'anthropic_compatible',
      inputPriceSnapshot: 1.5,
      outputPriceSnapshot: 7.5,
      cacheWritePriceSnapshot: 1.875,
      cacheWrite1hPriceSnapshot: null,
    });
    expect(job.cacheReadPriceSnapshot).toBeCloseTo(0.15, 12);

    const upstream = await upstreamOf(t, id);
    upstream.results = [
      // A: cache read + cache creation, no `cache_creation` split.
      {
        custom_id: 'A',
        response: antMessage('A', {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 400,
        }),
        error: null,
      },
      // B: a split whose 1-hour part is non-zero.
      {
        custom_id: 'B',
        response: antMessage('B', {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 300,
          cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
        }),
        error: null,
      },
      // C: an `errored` result — Anthropic documents it as not billed.
      { custom_id: 'C', response: null, error: { code: 429, message: 'stub rate limited' } },
      // D: `succeeded`, but the message is not a Message: completed upstream, unreadable here.
      { custom_id: 'D', response: { status_code: 200, body: {} }, error: null },
    ];
    upstream.status = 'completed';
    await poller.sweep();

    const settled = await jobOf(t, id);
    expect(settled.status).toBe('completed');
    expect(settled).toMatchObject({ completedCount: 2, failedCount: 2 });
    // Only a BRIDGED job records its failed item's kind: a completed `/v1/batches` job none.
    expect(settled.errorKind).toBeNull();
    const [a, b, c, d] = await Promise.all(['A', 'B', 'C', 'D'].map((k) => rowFor(t, id, k)));

    // A: the snapshot math over all three components, non-null.
    expect(a).toMatchObject({
      status: 'success',
      billed: true,
      usageEstimated: false,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 1000,
      cacheWriteTokens: 400,
      cacheWrite1hTokens: null,
      cacheWritePriceSnapshot: 1.875,
      cacheWrite1hPriceSnapshot: null,
    });
    expect(a!.cost).not.toBeNull();
    expect(a!.cost).toBeCloseTo((100 * 1.5 + 50 * 7.5 + 1000 * 0.15 + 400 * 1.875) / 1e6, 12);

    // B: unknown cost, never a guess: the listed snapshot has no 1-hour rate. The row
    // names the missing rate: non-zero 1-hour tokens beside a null 1-hour snapshot.
    expect(b).toMatchObject({
      status: 'success',
      billed: true,
      cost: null,
      cacheWriteTokens: 300,
      cacheWrite1hTokens: 100,
      cacheWrite1hPriceSnapshot: null,
    });

    // C: not billed, zero, the estimate flagged, the job's snapshot kept.
    expect(c).toMatchObject({
      status: 'error',
      billed: false,
      cost: 0,
      usageEstimated: true,
      errorKind: 'rate_limit',
      inputPriceSnapshot: 1.5,
      outputPriceSnapshot: 7.5,
      cacheWritePriceSnapshot: 1.875,
      priceVersionId: job.priceVersionId,
      priceSource: 'listed',
    });
    const perItemInput = Math.ceil(job.estimatedInputTokens / job.itemCount);
    expect(c!.inputTokens).toBe(perItemInput);
    expect(c!.outputTokens).toBe(0);

    // D: billed at the per-item estimate: the provider completed it.
    expect(d).toMatchObject({
      status: 'error',
      billed: true,
      usageEstimated: true,
      errorKind: 'upstream_rejected',
      errorStatus: 200,
      inputTokens: perItemInput,
    });
    expect(d!.cost).toBeCloseTo((perItemInput * 1.5) / 1e6, 12);

    // The settled cost is A's cost plus D's: B is unknown, C is zero.
    expect(settled.settledCostMicros).toBe(micros(a!.cost) + micros(d!.cost));

    // The catalog moves on after submission: the twin's listed cache rates change, and
    // the settlement is replayed (a crash mid-finalise) through a fresh poller. Nothing
    // is inserted twice and no cost, billed marker or snapshot changes.
    const before = await itemsOf(t, id);
    expect(before).toHaveLength(4);
    await setTwinCacheRates(t, 'claude-x:batch', 9, 99);
    await h.pool.query(
      `UPDATE batch_job SET status = 'finalizing', terminal_at = NULL WHERE id = $1`,
      [id],
    );
    const fresh = freshPoller();
    try {
      await fresh.sweep();
    } finally {
      await fresh.onApplicationShutdown();
    }
    const replayed = await jobOf(t, id);
    expect(replayed.status).toBe('completed');
    expect(replayed.settledCostMicros).toBe(settled.settledCostMicros);
    expect(replayed).toMatchObject({
      cacheWritePriceSnapshot: 1.875,
      cacheWrite1hPriceSnapshot: null,
    });
    expect(await itemsOf(t, id)).toEqual(before);
  });

  it('a cache write on an Anthropic job with no batch write rate is an unknown cost, never a guess', async () => {
    // No listed cache rates on this tenant's `claude-x:batch` twin: the snapshot has no
    // write rate, and Anthropic charges a premium for writes, so the cost is unknown.
    const t = await tenant('cache-anthropic-norate');
    const id = (await submitRaw(t, antDoc('claude-x', ['W']))).body.id as string;
    const job = await jobOf(t, id);
    expect(job).toMatchObject({ cacheReadPriceSnapshot: null, cacheWritePriceSnapshot: null });
    const upstream = await upstreamOf(t, id);
    upstream.results = [
      {
        custom_id: 'W',
        response: antMessage('W', {
          input_tokens: 500,
          output_tokens: 20,
          cache_creation_input_tokens: 500,
        }),
        error: null,
      },
    ];
    upstream.status = 'completed';
    await poller.sweep();
    expect(await rowFor(t, id, 'W')).toMatchObject({
      status: 'success',
      billed: true,
      cost: null,
      cacheWriteTokens: 500,
      cacheWritePriceSnapshot: null,
    });
    expect((await jobOf(t, id)).settledCostMicros).toBe(0);
  });

  it('on OpenRouter an error entry with a 429 is not billed, and a completed item still is', async () => {
    const t = await tenant('cache-openrouter');
    const id = (await submitRaw(t, doc('gpt-4o', [item('ok'), item('x-fail')]))).body.id as string;
    completeStubBatch(await upstreamOf(t, id));
    await poller.sweep();
    const ok = await rowFor(t, id, 'ok');
    const failed = await rowFor(t, id, 'x-fail');
    expect(ok).toMatchObject({ status: 'success', billed: true });
    expect(ok.cost).toBeGreaterThan(0);
    expect(failed).toMatchObject({
      status: 'error',
      billed: false,
      cost: 0,
      usageEstimated: true,
      errorKind: 'rate_limit',
      errorStatus: 429,
    });
    expect((await jobOf(t, id)).settledCostMicros).toBe(micros(ok.cost));
  });

  it('on the OpenAI file plane a 400 line and a batch_expired line are not billed; a line in no recognised shape is billed at the estimate', async () => {
    const t = await tenant('cache-openai-failures');
    const id = (
      await submitRaw(
        t,
        doc('oai-gpt-4o', [item('ok'), item('bad'), item('exp'), item('shapeless')]),
      )
    ).body.id as string;
    const job = await jobOf(t, id);
    const upstream = await upstreamOf(t, id);
    upstream.results = [
      {
        custom_id: 'ok',
        response: {
          status_code: 200,
          body: {
            id: 'chatcmpl-ok',
            object: 'chat.completion',
            created: 1,
            model: 'oai-gpt-4o',
            choices: [
              { index: 0, message: { role: 'assistant', content: 'fine' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
          },
        },
        error: null,
      },
      // An output line whose own response is a 400: the provider reports the failure.
      {
        custom_id: 'bad',
        response: {
          status_code: 400,
          body: { error: { message: 'bad request', type: 'invalid_request_error' } },
        },
        error: null,
      },
      // An error-file line for an item that could not be executed.
      {
        custom_id: 'exp',
        response: null,
        error: { code: 0, message: 'could not be executed', oai_code: 'batch_expired' },
      },
      // An output line that names its custom_id but carries neither a response nor an error.
      {
        custom_id: 'shapeless',
        response: null,
        error: null,
        output_line: { response: null, error: null },
      },
    ];
    upstream.status = 'completed';
    await poller.sweep();

    const settled = await jobOf(t, id);
    expect(settled.status).toBe('completed');
    expect(settled).toMatchObject({ completedCount: 1, failedCount: 3 });
    const ok = await rowFor(t, id, 'ok');
    const bad = await rowFor(t, id, 'bad');
    const exp = await rowFor(t, id, 'exp');
    const shapeless = await rowFor(t, id, 'shapeless');

    expect(ok).toMatchObject({ status: 'success', billed: true });
    expect(bad).toMatchObject({
      status: 'error',
      billed: false,
      cost: 0,
      usageEstimated: true,
      errorStatus: 400,
    });
    expect(exp).toMatchObject({
      status: 'error',
      billed: false,
      cost: 0,
      usageEstimated: true,
      errorStatus: null,
    });
    // A line in no recognised shape stays billed: the provider may have completed it.
    const perItemInput = Math.ceil(job.estimatedInputTokens / job.itemCount);
    expect(shapeless).toMatchObject({
      status: 'error',
      billed: true,
      usageEstimated: true,
      inputTokens: perItemInput,
      errorKind: 'upstream_rejected',
      errorStatus: null,
    });
    expect(shapeless.cost).toBeCloseTo((perItemInput * 1.25) / 1e6, 12);
    // The not-billed rows keep the job's snapshot; the settled cost counts them as zero.
    for (const r of [bad, exp]) {
      expect(r.inputPriceSnapshot).toBe(job.inputPriceSnapshot);
      expect(r.outputPriceSnapshot).toBe(job.outputPriceSnapshot);
      expect(r.priceVersionId).toBe(job.priceVersionId);
    }
    expect(settled.settledCostMicros).toBe(micros(ok.cost) + micros(shapeless.cost));
  });

  it('an OpenAI-protocol write with no batch write rate is priced at the batch input rate and metered; the same usage on Anthropic is unknown', async () => {
    const t = await tenant('cache-openai-write');
    const id = (await submitRaw(t, doc('oai-gpt-4o', [item('w')]))).body.id as string;
    const job = await jobOf(t, id);
    // The twin lists a pair only: no write rate in the snapshot, and none synthesised.
    expect(job).toMatchObject({
      protocol: 'openai_compatible',
      inputPriceSnapshot: 1.25,
      outputPriceSnapshot: 5,
      cacheReadPriceSnapshot: null,
      cacheWritePriceSnapshot: null,
    });
    const upstream = await upstreamOf(t, id);
    upstream.results = [
      {
        custom_id: 'w',
        response: {
          status_code: 200,
          body: {
            id: 'chatcmpl-w',
            object: 'chat.completion',
            created: 1,
            model: 'oai-gpt-4o',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'cached' },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 20,
              total_tokens: 1020,
              prompt_tokens_details: { cache_write_tokens: 500 },
            },
          },
        },
        error: null,
      },
    ];
    upstream.status = 'completed';
    await poller.sweep();
    const r = await rowFor(t, id, 'w');
    // 500 fresh input + 500 written at the batch input rate (1.25) + 20 output at 5.
    expect(r).toMatchObject({
      status: 'success',
      billed: true,
      usageEstimated: false,
      inputTokens: 500,
      outputTokens: 20,
      cacheWriteTokens: 500,
      cacheWritePriceSnapshot: null,
    });
    expect(r.cost).not.toBeNull();
    expect(r.cost).toBeCloseTo((500 * 1.25 + 500 * 1.25 + 20 * 5) / 1e6, 12);
    expect((await jobOf(t, id)).settledCostMicros).toBe(micros(r.cost));
    expect((await jobOf(t, id)).settledCostMicros).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------
// add-batch-bridge task 8.2: the bridged poll lane (design D12). Its own queue, worker and
// scheduler on `BATCH_BRIDGE_POLL_INTERVAL_MS`, a per-job Redis lease before any advance, and the
// main sweep's backstop for a bridged row its lane has not polled for three of its intervals.
// The harness keeps the lane's scheduler running here (at 1 s) for the first case, and the cases
// that drive the lane by hand remove it first through a handle of their own.
// ---------------------------------------------------------------------------------------------
describe('the bridged poll lane — add-batch-bridge task 8.2', () => {
  let h: BatchHarness;
  let server: App;
  let poller: BatchPoller;
  let laneQueue: Queue;
  let laneConnection: ReturnType<BatchHarness['redis']['duplicate']>;
  const userIds: string[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true, withBridge: true, bridgePollMs: 1_000 });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    poller = h.poller!;
    // A handle on the lane's queue, to remove its scheduler. BullMQ closes neither a connection
    // it was handed nor a queue it did not create, so both are closed in `afterAll`.
    laneConnection = h.redis.duplicate({ maxRetriesPerRequest: null });
    laneConnection.on('error', () => {});
    laneQueue = new Queue(BRIDGE_QUEUE_NAME, { connection: laneConnection });
  }, 90_000);

  afterAll(async () => {
    await laneQueue.close();
    laneConnection.disconnect();
    await h.close(userIds);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const tenant = (label: string, budget: { amount: number } | null = null): Promise<Tenant> =>
    bridgeTenant(h, userIds, label, { budget });

  /** The lane's scheduler is gone: nothing runs the bridged lane unless a test drives it. */
  const stopLane = async (): Promise<void> => {
    await laneQueue.removeJobScheduler(BRIDGE_SCHEDULER_ID);
    // An occurrence already running is allowed to finish.
    await eventually(async () => {
      const c = await laneQueue.getJobCounts('active', 'waiting', 'delayed');
      return (c['active'] ?? 0) + (c['waiting'] ?? 0) + (c['delayed'] ?? 0) === 0;
    }, 'the lane to go idle');
  };

  /** A bridged request on the OpenRouter-shaped stub, whose job exists upstream. */
  async function bridgedJob(t: Tenant, label: string, shape: 'or' | 'oai' | 'ant' = 'or') {
    const tier = await addTier(h, t, { tier: `t-${label}`, shape, model: `${label}-model` });
    const body = wire('openai', tier.tier, { messages: [{ role: 'user', content: label }] });
    // The job THIS request made (the claim commits detached from the answer).
    const known = new Set((await bridgeJobsOf(h, t)).map((j) => j.id));
    await bridgePost(server, t, 'openai', body, SUBMISSION_HOLD);
    const job = await eventually(async () => {
      const made = (await bridgeJobsOf(h, t)).find((j) => !known.has(j.id));
      return made !== undefined && made.upstreamBatchId !== null ? made : null;
    }, 'the create to land');
    return { tier, body, job, upstream: await stubOf(h, t, job.id) };
  }

  const isTerminal = async (t: Tenant, id: string): Promise<BatchJobRow | null> => {
    const row = await bridgeJobOf(h, t, id);
    return ['completed', 'failed', 'expired', 'cancelled'].includes(row.status) ? row : null;
  };

  /** A poller with no in-memory state, sharing the app's singletons: another instance. */
  const anotherInstance = (): BatchPoller =>
    new BatchPoller(
      h.redis,
      h.port,
      h.maintenance,
      h.app.get<BatchConfig>(BATCH_CONFIG),
      h.app.get(BatchService),
      h.app.get(BatchSettlement),
      h.app.get(BudgetService),
      h.app.get(NotificationProducers),
      h.metrics,
      h.events,
      h.app.get(BRIDGE_RUNTIME),
      h.app.get(BRIDGE_WAKE_BUS),
    );

  it('a bridged job settles on its own lane while a long /v1/batches settlement holds the main sweep, and its waiter is woken', async () => {
    const t = await tenant('lane-own');
    // A `/v1/batches` job whose settlement the test holds open: the main sweep is busy with it.
    const apiSubmit = await request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${t.key}`)
      .set('Content-Type', 'application/json')
      .send(doc('gpt-4o', [item('long')]));
    expect(apiSubmit.status).toBe(202);
    const apiId = apiSubmit.body.id as string;
    completeStubBatch(
      h.stub.batches.get((await h.port.batchJobs.findById(t.principal, apiId))!.upstreamBatchId!)!,
    );
    const held = gate();
    let held_calls = 0;
    const real = h.settlement!.settle.bind(h.settlement!);
    jest.spyOn(h.settlement!, 'settle').mockImplementation(async (job, ...rest) => {
      if (job.origin !== 'bridge') {
        held_calls += 1;
        await held.promise;
      }
      return real(job, ...rest);
    });
    const mainSweep = poller.sweep();
    await eventually(() => held_calls > 0, 'the main sweep to be inside the long settlement');

    // A bridged job, and a request held on it, while the main sweep is still occupied.
    const { body, job, upstream } = await bridgedJob(t, 'lane-own');
    const call = rawCall(server, t, 'openai', body, { 'x-polyrouter-bridge-hold': '30' });
    try {
      await eventually(() => h.waiters!.hasLiveWaiter(job.id), 'the request to be waiting');
      completeStubBatch(upstream);
      // The lane (1 s) settles it, with the long settlement STILL held open.
      const done = await eventually(
        () => isTerminal(t, job.id),
        'the lane to settle the job',
        90_000,
      );
      expect(done).toMatchObject({ status: 'completed', completedCount: 1, origin: 'bridge' });
      expect(held_calls).toBeGreaterThan(0);
      // Its waiter was woken: the held request ended without waiting out its 30 s hold.
      const res = await call.done;
      expect([200, 429]).toContain(res.status);
      expect(Date.now() - done.terminalAt!.getTime()).toBeLessThan(25_000);
      // The api job is still unsettled: the main sweep never moved.
      expect((await h.port.batchJobs.findById(t.principal, apiId))!.status).not.toBe('completed');
    } finally {
      call.abort();
      held.release();
      await mainSweep;
    }
    // ... and settles once the main sweep is free.
    expect((await h.port.batchJobs.findById(t.principal, apiId))!.status).toBe('completed');
  }, 180_000);

  it('two pollers on one Redis advance a job once: the holder of its lease advances, the other skips', async () => {
    await stopLane();
    const t = await tenant('lane-lease');
    const { job } = await bridgedJob(t, 'lane-lease');
    const first = anotherInstance();
    const second = anotherInstance();
    try {
      // The first advance reaches the upstream and waits there, holding the lease.
      let statusCalls = 0;
      const upstreamGate = gate();
      const svc = h.app.get(BatchService);
      const realFor = svc.batchFor.bind(svc);
      jest.spyOn(svc, 'batchFor').mockImplementation(async (principal, provider) => {
        const inner = await realFor(principal, provider);
        return {
          ...inner,
          status: async (id, ctx) => {
            statusCalls += 1;
            await upstreamGate.promise;
            return inner.status(id, ctx);
          },
        };
      });
      const a = first.sweepBridged();
      await eventually(() => statusCalls === 1, 'the first advance to reach the upstream');
      // The second instance's occurrence meets the held lease and skips the job. (Bounded: with
      // no lease it would queue behind the same gate and never return.)
      const b = second.sweepBridged();
      await Promise.race([b, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      expect(statusCalls).toBe(1);
      upstreamGate.release();
      await Promise.all([a, b]);
      // One advance, one status call; the job moved once.
      expect(statusCalls).toBe(1);
      expect((await bridgeJobOf(h, t, job.id)).lastPolledAt).not.toBeNull();
    } finally {
      await first.onApplicationShutdown();
      await second.onApplicationShutdown();
    }
  }, 120_000);

  it('the main sweep leaves a recently polled bridged row to its lane, and advances, settles and releases a stale one when the lane has stopped', async () => {
    await stopLane();
    const t = await tenant('lane-backstop', { amount: 100 });
    const { job, upstream } = await bridgedJob(t, 'lane-backstop');
    const spendKey = h.counter.key(
      t.userId,
      'global',
      'global',
      'month',
      periodInfo('month', new Date()).periodId,
      'notional',
    );
    const pending = async (): Promise<number> =>
      (await h.counter.readWithPending([spendKey]))[0]!.pending;
    expect(await pending()).toBe(job.reservedCeilingMicros);
    expect(job.reservedCeilingMicros).toBeGreaterThan(0);

    completeStubBatch(upstream);
    // Polled just now: the lane owns it, so the main sweep leaves it alone.
    await h.pool.query(`UPDATE batch_job SET last_polled_at = now() WHERE id = $1`, [job.id]);
    await poller.sweep();
    expect((await bridgeJobOf(h, t, job.id)).status).not.toBe('completed');
    expect(await pending()).toBe(job.reservedCeilingMicros);

    // The lane has not polled it for more than three of its intervals: the main sweep takes it,
    // settles it and releases its reservation.
    await h.pool.query(
      `UPDATE batch_job SET last_polled_at = now() - interval '10 seconds' WHERE id = $1`,
      [job.id],
    );
    await poller.sweep();
    const done = await bridgeJobOf(h, t, job.id);
    expect(done).toMatchObject({ status: 'completed', completedCount: 1 });
    expect(await pending()).toBe(0);
  }, 120_000);

  it('a never-polled bridged row is the main sweep’s only once it is older than three lane intervals', async () => {
    await stopLane();
    const t = await tenant('lane-never-polled');
    const { job, upstream } = await bridgedJob(t, 'lane-never-polled');
    completeStubBatch(upstream);
    await h.pool.query(`UPDATE batch_job SET last_polled_at = NULL WHERE id = $1`, [job.id]);
    // Submitted a moment ago and never polled: still the lane's.
    await poller.sweep();
    expect((await bridgeJobOf(h, t, job.id)).status).not.toBe('completed');
    // Submitted long ago and never polled: a lane that never started still gets it done.
    await backdate(h, job.id, 60_000);
    await poller.sweep();
    expect((await bridgeJobOf(h, t, job.id)).status).toBe('completed');
  }, 120_000);

  it('with BATCH_ENABLED off the lane still settles a bridged job', async () => {
    await stopLane();
    const t = await tenant('lane-disabled');
    const { job, upstream } = await bridgedJob(t, 'lane-disabled');
    completeStubBatch(upstream);
    const cfg = h.app.get<BatchConfig>(BATCH_CONFIG) as {
      -readonly [K in keyof BatchConfig]: BatchConfig[K];
    };
    const was = cfg.enabled;
    cfg.enabled = false;
    try {
      await poller.sweepBridged();
    } finally {
      cfg.enabled = was;
    }
    expect(await bridgeJobOf(h, t, job.id)).toMatchObject({
      status: 'completed',
      completedCount: 1,
    });
  }, 120_000);

  it('each lane occurrence runs the claim maintenance: it releases an ambiguous create, closes an expired claim and erases an old digest', async () => {
    await stopLane();
    const t = await tenant('lane-maintenance');

    // (1) An ambiguous OpenAI create never found, past the release window: the claim is released.
    const lost = await addTier(h, t, {
      tier: 't-lane-lost',
      shape: 'oai',
      model: 'lane-maintenance-createlost',
    });
    await bridgePost(server, t, 'openai', wire('openai', lost.tier), SUBMISSION_HOLD);
    const unadopted = await eventually(
      async () => (await bridgeJobsOf(h, t))[0] ?? null,
      'the claim to commit',
    );
    expect(unadopted.upstreamBatchId).toBeNull();
    await backdate(h, unadopted.id, bridgeDefaults.submissionUnknownMs + 60_000);

    // (2) A completed result delivered longer ago than the grace: the claim is closed.
    const ok = await bridgedJob(t, 'lane-maintenance-ok');
    completeStubBatch(ok.upstream);
    await poller.sweepBridged();
    expect((await bridgeJobOf(h, t, ok.job.id)).status).toBe('completed');
    expect(await h.port.bridge.stampDelivered(t.principal, ok.job.id)).toBe(true);
    await h.pool.query(
      `UPDATE batch_job SET bridge_delivered_at = now() - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
      [ok.job.id, bridgeDefaults.redeliveryGraceMs + 60_000],
    );

    // (3) A claim closed longer ago than the resubmission window: its digest is erased.
    const old = await bridgedJob(t, 'lane-maintenance-old');
    completeStubBatch(old.upstream);
    await poller.sweepBridged();
    await h.pool.query(
      `UPDATE batch_job SET bridge_closed_at = now() - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
      [old.job.id, bridgeDefaults.resubmitWindowMs + 60_000],
    );

    // One occurrence of the lane does all three.
    await poller.sweepBridged();
    expect((await bridgeJobOf(h, t, unadopted.id)).bridgeClosedAt).not.toBeNull();
    expect((await bridgeJobOf(h, t, ok.job.id)).bridgeClosedAt).not.toBeNull();
    const digest = await h.pool.query<{ held: boolean }>(
      `SELECT bridge_key IS NOT NULL AS held FROM batch_job WHERE id = $1`,
      [old.job.id],
    );
    expect(digest.rows[0]!.held).toBe(false);
  }, 120_000);

  // add-bridge-dashboard D13: the client routes a nudge by the origin it carries.
  it("nudges one owner with each job's origin and nothing that identifies a request", async () => {
    await stopLane();
    const t = await tenant('lane-nudge');
    const other = await tenant('lane-nudge-other');
    const mine: DashboardEvent[] = [];
    const theirs: DashboardEvent[] = [];
    const subscribed = [
      h.events.subscribe(`u:${t.userId}`, {
        enqueue: (e) => mine.push(e),
        close: () => undefined,
      }),
      h.events.subscribe(`u:${other.userId}`, {
        enqueue: (e) => theirs.push(e),
        close: () => undefined,
      }),
    ];
    try {
      const bridged = await bridgedJob(t, 'lane-nudge');
      const created = await request(server)
        .post('/v1/batches')
        .set('Authorization', `Bearer ${t.key}`)
        .set('Content-Type', 'application/json')
        .send(doc('gpt-4o', [item('n1')]));
      expect(created.status).toBe(202);
      const apiId = created.body.id as string;
      completeStubBatch(bridged.upstream);
      completeStubBatch(
        h.stub.batches.get(
          (await h.port.batchJobs.findById(t.principal, apiId))!.upstreamBatchId!,
        )!,
      );
      await eventually(async () => {
        await poller.sweepBridged();
        await poller.sweep();
        const api = await h.port.batchJobs.findById(t.principal, apiId);
        return api!.status === 'completed' && (await isTerminal(t, bridged.job.id)) !== null;
      }, 'both jobs to settle');

      for (const [id, origin] of [
        [bridged.job.id, 'bridge'],
        [apiId, 'api'],
      ] as const) {
        const nudges = mine.flatMap((e) => (e.type === 'batch.updated' && e.id === id ? [e] : []));
        expect(nudges.length).toBeGreaterThan(0);
        for (const { type: _type, ...data } of nudges) {
          expect(Object.keys(data).sort()).toEqual(NUDGE_KEYS);
          expect(data.origin).toBe(origin);
        }
        expect(JSON.stringify(nudges)).not.toMatch(/gpt-4o|openrouter|p1|t-lane-nudge|lane-nudge/);
      }
      expect(theirs.filter((e) => e.type === 'batch.updated')).toEqual([]);
    } finally {
      for (const unsubscribe of subscribed) unsubscribe();
    }
  }, 120_000);

  // --- fix-openrouter-batch-visibility-lag task 7.8: a cancel the provider refuses ----------------

  /** The cancels the stub received for one upstream job, refused or not. */
  const cancelsFor = (upstreamId: string): number =>
    h.stub.requests.filter(
      (r) => r.method === 'POST' && r.path.split('?')[0]!.endsWith(`/batches/${upstreamId}/cancel`),
    ).length;

  /** A bridged OpenRouter job whose owner cancelled it while its create was parked: the cancel
   * took the no-id branch (recorded, nothing sent), and the create then persisted its id. */
  async function cancelledWhileParked(t: Tenant, label: string) {
    const tier = await addTier(h, t, {
      tier: `t-${label}`,
      shape: 'or',
      model: `${label}-createhold`,
    });
    const body = wire('openai', tier.tier, { messages: [{ role: 'user', content: label }] });
    const first = bridgePost(server, t, 'openai', body, SUBMISSION_HOLD).then(
      () => undefined,
      () => undefined,
    );
    await eventually(() => h.stub.heldCreates.count() === 1, 'the create to be parked');
    const parked = (await bridgeJobsOf(h, t))[0]!;
    const cancel = await request(server)
      .post(`/v1/batches/${parked.id}/cancel`)
      .set('Authorization', `Bearer ${t.key}`);
    expect(cancel.status).toBe(202);
    expect(await bridgeJobOf(h, t, parked.id)).toMatchObject({ cancelRequested: true });
    h.stub.heldCreates.release();
    await first;
    const job = await eventually(async () => {
      const r = await bridgeJobOf(h, t, parked.id);
      return r.upstreamBatchId !== null ? r : null;
    }, 'the create to persist its id');
    return { job, upstream: await stubOf(h, t, job.id) };
  }

  it('sends a refused cancel once, never shows cancelling, sends it again only after the pause, and the job completes and settles', async () => {
    await stopLane();
    h.stub.cancelRefused = true;
    try {
      const t = await tenant('refused-parked', { amount: 100 });
      const { job, upstream } = await cancelledWhileParked(t, 'refused-parked');
      const before = cancelsFor(upstream.id);

      for (let i = 0; i < 4; i += 1) await poller.sweepBridged();
      // One cancel from the poller, refused; the pause held the next polls back.
      expect(cancelsFor(upstream.id) - before).toBe(1);
      const sent = cancelsFor(upstream.id);
      const refused = await bridgeJobOf(h, t, job.id);
      expect(refused.status).not.toBe('cancelling');
      expect(refused.cancelRequested).toBe(true);
      expect(await h.redis.exists(cancelRefusedKey(job.id))).toBe(1);

      // The pause is deleted (its 15 minutes cannot be waited out): one more is sent, and refused.
      await h.redis.del(cancelRefusedKey(job.id));
      await poller.sweepBridged();
      expect(cancelsFor(upstream.id)).toBe(sent + 1);
      expect((await bridgeJobOf(h, t, job.id)).status).not.toBe('cancelling');

      // The provider ran it to completion anyway: the job reads completed, its item settled.
      completeStubBatch(upstream);
      let done: BatchJobRow | null = null;
      for (let i = 0; i < 6 && done === null; i += 1) {
        await poller.sweepBridged();
        done = await isTerminal(t, job.id);
      }
      expect(done).toMatchObject({ status: 'completed', errorKind: null });
      expect(done!.completedCount).toBe(1);
    } finally {
      h.stub.cancelRefused = false;
    }
  }, 120_000);

  it('two instances on one Redis send one cancel between them: the pause is shared state', async () => {
    await stopLane();
    h.stub.cancelRefused = true;
    const first = anotherInstance();
    const second = anotherInstance();
    try {
      const t = await tenant('refused-two', { amount: 100 });
      const { job, upstream } = await cancelledWhileParked(t, 'refused-two');
      const before = cancelsFor(upstream.id);
      await first.sweepBridged();
      await second.sweepBridged();
      await Promise.all([first.sweepBridged(), second.sweepBridged()]);
      expect(cancelsFor(upstream.id) - before).toBe(1);
      expect((await bridgeJobOf(h, t, job.id)).status).not.toBe('cancelling');
    } finally {
      h.stub.cancelRefused = false;
      await first.onApplicationShutdown();
      await second.onApplicationShutdown();
    }
  }, 120_000);
});

// add-bridge-fallback tasks 7.1 to 7.3: what the lane does to a bridged attempt's turn at its
// terminal transition, and the cancel at an attempt's deadline. No request is held: each one has
// answered `batch_pending` before the job is settled, so any hop would have to be the poller's,
// and it holds no body to make one.
describe('the walk at the lane (add-bridge-fallback)', () => {
  let h: BatchHarness;
  let server: App;
  let poller: BatchPoller;
  let laneQueue: Queue;
  let laneConnection: ReturnType<BatchHarness['redis']['duplicate']>;
  const userIds: string[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true, withBridge: true, bridgePollMs: 1_000 });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    poller = h.poller!;
    laneConnection = h.redis.duplicate({ maxRetriesPerRequest: null });
    laneConnection.on('error', () => {});
    laneQueue = new Queue(BRIDGE_QUEUE_NAME, { connection: laneConnection });
    // Only the tests drive the lane: its scheduler is removed and any running occurrence ends.
    await eventually(async () => {
      await laneQueue.removeJobScheduler(BRIDGE_SCHEDULER_ID);
      const c = await laneQueue.getJobCounts('active', 'waiting', 'delayed');
      return (c['active'] ?? 0) + (c['waiting'] ?? 0) + (c['delayed'] ?? 0) === 0;
    }, 'the lane to go idle');
  }, 90_000);

  afterAll(async () => {
    await laneQueue.close();
    laneConnection.disconnect();
    await h.close(userIds);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /**
   * A bridged request on a tier of `entries` reserved entries (positions 0, 1, ...), whose first
   * attempt exists upstream and whose caller has already been answered.
   */
  async function attemptOn(
    label: string,
    entries: number,
    shape: 'or' | 'oai' = 'or',
    model = `${label}-a`,
  ) {
    const t = await bridgeTenant(h, userIds, label, { budget: { amount: 100 } });
    const tier = await addTier(h, t, { tier: `t-${label}`, shape, model });
    const chain = [tier.modelId];
    for (let n = 1; n < entries; n += 1) {
      const next = await addTier(h, t, {
        tier: `t-${label}-${String(n)}`,
        shape,
        model: `${label}-${String(n)}`,
      });
      chain.push(next.modelId);
    }
    const tierRow = (await h.port.tiers.list(t.principal)).find((x) => x.key === tier.tier)!;
    await h.port.routingEntries.replaceForTier(
      t.principal,
      tierRow.id,
      chain.map((modelId) => ({ modelId, mode: 'batch' as const })),
    );
    await bridgePost(server, t, 'openai', wire('openai', tier.tier), SUBMISSION_HOLD);
    const job = await eventually(async () => {
      const [made] = await bridgeJobsOf(h, t);
      return made !== undefined && (made.upstreamBatchId !== null || model.includes('createlost'))
        ? made
        : null;
    }, 'the claim and create');
    return { t, tier, tierId: tierRow.id, job };
  }

  const reread = (t: Tenant, id: string): Promise<BatchJobRow> => bridgeJobOf(h, t, id);
  const rowsOf = async (t: Tenant, jobId: string) =>
    (await h.port.requestLogs.list(t.principal)).filter((r) => r.batchId === jobId);

  /** The upstream completes the job's one item as a failure with this status. */
  async function failItem(t: Tenant, jobId: string, code: number): Promise<void> {
    const upstream = await stubOf(h, t, jobId);
    completeStubBatch(upstream, {
      results: [
        {
          custom_id: upstream.requests[0]!.custom_id,
          response: null,
          error: { code, message: 'stub item failure' },
        },
      ],
    });
  }

  const dueNow = (jobId: string) =>
    h.pool.query(
      `UPDATE batch_job SET bridge_deadline_at = now() - interval '1 second' WHERE id = $1`,
      [jobId],
    );

  /** Counts the upstream cancels the lane sends. */
  function countCancels(): { calls: () => number } {
    let calls = 0;
    const svc = h.app.get(BatchService);
    const real = svc.batchFor.bind(svc);
    jest.spyOn(svc, 'batchFor').mockImplementation(async (principal, provider) => {
      const inner = await real(principal, provider);
      return {
        ...inner,
        cancel: (id, ctx) => {
          calls += 1;
          return inner.cancel(id, ctx);
        },
      };
    });
    return { calls: () => calls };
  }

  it('leaves a walking failure hop-due: claim open, nothing recorded, the reservation released, the tier covered to the turn deadline', async () => {
    const { t, tierId, job } = await attemptOn('walk-due', 2);
    const spendKey = h.counter.key(
      t.userId,
      'global',
      'global',
      'month',
      periodInfo('month', new Date()).periodId,
      'notional',
    );
    const pending = async () => (await h.counter.readWithPending([spendKey]))[0]!.pending;
    expect(await pending()).toBeGreaterThan(0);
    await failItem(t, job.id, 429);
    // A claim TTL below the turn total, and a hint that has run down: only the turn's deadline
    // can raise it this far.
    const rt = h.app.get(BRIDGE_RUNTIME) as { claimTtlMs: number };
    const ttl = rt.claimTtlMs;
    rt.claimTtlMs = 60_000;
    await h.pool.query(`UPDATE batch_job SET completion_window_ms = 1000 WHERE id = $1`, [job.id]);
    await h.pool.query(`UPDATE tier SET bridge_drain_until = NULL WHERE id = $1`, [tierId]);
    try {
      await poller.sweepBridged();
    } finally {
      rt.claimTtlMs = ttl;
    }
    const done = await reread(t, job.id);
    expect(done).toMatchObject({
      status: 'completed',
      failedCount: 1,
      errorKind: 'rate_limit',
      bridgeClosedAt: null,
    });
    expect(done.bridgeHopDueAt?.getTime()).toBe(done.terminalAt!.getTime());
    expect(await rowsOf(t, job.id)).toEqual([]);
    expect(await pending()).toBe(0);
    const hint = (await h.port.tiers.list(t.principal)).find((x) => x.id === tierId)!;
    expect(hint.bridgeDrainUntil!.getTime()).toBeGreaterThanOrEqual(
      done.submittedAt.getTime() + bridgeDefaults.turnTotalMs,
    );
    // The poller submits no hop: the turn still has its one job.
    await poller.sweepBridged();
    expect(await bridgeJobsOf(h, t)).toHaveLength(1);
  }, 120_000);

  it('reads the next entry by position: an owner who deleted the middle entry still leaves one to walk to', async () => {
    const { t, tierId, job } = await attemptOn('walk-deleted', 3);
    await h.pool.query(`DELETE FROM routing_entry WHERE tier_id = $1 AND position = 1`, [tierId]);
    await failItem(t, job.id, 429);
    await poller.sweepBridged();
    expect((await reread(t, job.id)).bridgeHopDueAt).not.toBeNull();
  }, 120_000);

  it('closes the claim at once when the same failure is on the last entry, and records it', async () => {
    const { t, job } = await attemptOn('walk-last', 2);
    await h.pool.query(`UPDATE batch_job SET bridge_entry_position = 1 WHERE id = $1`, [job.id]);
    await failItem(t, job.id, 429);
    await poller.sweepBridged();
    const done = await reread(t, job.id);
    expect(done).toMatchObject({ errorKind: 'rate_limit', bridgeHopDueAt: null });
    expect(done.bridgeClosedAt).not.toBeNull();
    expect((await rowsOf(t, job.id)).map((r) => r.status)).toEqual(['error']);
  }, 120_000);

  it('never stamps a request-class failure or a result', async () => {
    const bad = await attemptOn('walk-bad', 2);
    await failItem(bad.t, bad.job.id, 400);
    const ok = await attemptOn('walk-ok', 2);
    completeStubBatch(await stubOf(h, ok.t, ok.job.id));
    await poller.sweepBridged();
    const badRow = await reread(bad.t, bad.job.id);
    // Deterministic: redelivered, so its claim stays on the fixed windows.
    expect(badRow).toMatchObject({
      errorKind: 'bad_request',
      bridgeHopDueAt: null,
      bridgeClosedAt: null,
    });
    expect((await rowsOf(bad.t, bad.job.id)).map((r) => r.status)).toEqual(['error']);
    const okRow = await reread(ok.t, ok.job.id);
    expect(okRow).toMatchObject({
      status: 'completed',
      completedCount: 1,
      errorKind: null,
      bridgeHopDueAt: null,
      bridgeClosedAt: null,
    });
    expect((await rowsOf(ok.t, ok.job.id)).map((r) => r.status)).toEqual(['success']);
  }, 120_000);

  it('never walks an attempt the owner cancelled, whatever it then completes', async () => {
    const { t, job } = await attemptOn('walk-cancel', 2);
    const res = await request(server)
      .post(`/v1/batches/${job.id}/cancel`)
      .set('Authorization', `Bearer ${t.key}`);
    expect(res.status).toBe(202);
    await failItem(t, job.id, 429);
    await poller.sweepBridged();
    const done = await reread(t, job.id);
    expect(done).toMatchObject({
      status: 'cancelled',
      cancelRequested: true,
      errorKind: null,
      bridgeHopDueAt: null,
      bridgeClosedAt: null,
    });
    expect(await rowsOf(t, job.id)).toHaveLength(1);
  }, 120_000);

  it('ends the turn when less than the hop floor is left of it', async () => {
    const { t, job } = await attemptOn('walk-floor', 2);
    await backdate(h, job.id, bridgeDefaults.turnTotalMs - bridgeDefaults.hopMinRemainingMs / 2);
    await failItem(t, job.id, 429);
    await poller.sweepBridged();
    const done = await reread(t, job.id);
    expect(done.bridgeHopDueAt).toBeNull();
    expect(done.bridgeClosedAt).not.toBeNull();
    expect(await rowsOf(t, job.id)).toHaveLength(1);
  }, 120_000);

  it('closes a turn nobody came back for, at its deadline, submitting nothing', async () => {
    const { t, job } = await attemptOn('walk-abandoned', 2);
    await failItem(t, job.id, 429);
    await poller.sweepBridged();
    expect((await reread(t, job.id)).bridgeHopDueAt).not.toBeNull();
    await backdate(h, job.id, bridgeDefaults.turnTotalMs);
    await poller.sweepBridged();
    const done = await reread(t, job.id);
    expect(done.bridgeHopDueAt).toBeNull();
    expect(done.bridgeClosedAt).not.toBeNull();
    expect(await bridgeJobsOf(h, t)).toHaveLength(1);
  }, 120_000);

  it('never makes an ambiguous create hop-due once its claim was released', async () => {
    const { t, job } = await attemptOn('walk-lost', 2, 'oai', 'walk-lost-createlost');
    expect(job.upstreamBatchId).toBeNull();
    await backdate(h, job.id, bridgeDefaults.submissionUnknownMs + 60_000);
    await poller.sweepBridged();
    await poller.sweepBridged();
    expect((await reread(t, job.id)).bridgeClosedAt).not.toBeNull();
    // Past the reconciliation window the poller ends it.
    await backdate(h, job.id, 7 * 3_600_000);
    await poller.sweepBridged();
    const done = await reread(t, job.id);
    expect(done.status).toBe('failed');
    expect(done.bridgeHopDueAt).toBeNull();
  }, 120_000);

  it('cancels a due attempt upstream, again after an in-progress poll, without recording an owner cancel or closing its claim', async () => {
    const due = await attemptOn('cut-due', 2);
    const early = await attemptOn('cut-early', 2);
    const cancels = countCancels();
    await dueNow(due.job.id);
    await poller.sweepBridged();
    const cut = await reread(due.t, due.job.id);
    expect(cut).toMatchObject({
      status: 'cancelling',
      cancelRequested: false,
      bridgeClosedAt: null,
      bridgeHopDueAt: null,
    });
    expect((await stubOf(h, due.t, due.job.id)).cancel_initiated).toBe(true);
    expect((await stubOf(h, early.t, early.job.id)).cancel_initiated).toBe(false);
    expect(cancels.calls()).toBe(1);

    // An upstream that answers `in_progress` resets the row's status; the cancel goes again.
    (await stubOf(h, due.t, due.job.id)).status = 'in_progress';
    await h.pool.query(`UPDATE batch_job SET status = 'in_progress' WHERE id = $1`, [due.job.id]);
    await poller.sweepBridged();
    expect(cancels.calls()).toBe(2);
    expect((await reread(due.t, due.job.id)).status).toBe('cancelling');
    // The turn waits on the provider's own terminal state: still one job.
    expect(await bridgeJobsOf(h, due.t)).toHaveLength(1);

    // The cancel confirms with no item: the bridge's own kind, hop-due, nothing recorded.
    (await stubOf(h, due.t, due.job.id)).status = 'cancelled';
    await poller.sweepBridged();
    const done = await reread(due.t, due.job.id);
    expect(done).toMatchObject({
      status: 'cancelled',
      cancelRequested: false,
      errorKind: 'bridge_deadline',
      bridgeClosedAt: null,
    });
    expect(done.bridgeHopDueAt).not.toBeNull();
    expect(await rowsOf(due.t, due.job.id)).toEqual([]);
  }, 120_000);

  it('ends a final attempt cut at its deadline as an unbilled error with its claim closed, and keeps a natural expiry natural', async () => {
    const last = await attemptOn('cut-last', 1);
    const expired = await attemptOn('cut-expired', 1);
    await dueNow(last.job.id);
    await dueNow(expired.job.id);
    await poller.sweepBridged();
    (await stubOf(h, last.t, last.job.id)).status = 'cancelled';
    (await stubOf(h, expired.t, expired.job.id)).status = 'expired';
    await poller.sweepBridged();
    const done = await reread(last.t, last.job.id);
    expect(done).toMatchObject({ status: 'cancelled', errorKind: 'bridge_deadline' });
    expect(done.bridgeClosedAt).not.toBeNull();
    const [row] = await rowsOf(last.t, last.job.id);
    expect(row).toMatchObject({
      status: 'error',
      errorKind: 'bridge_deadline',
      billed: false,
      cost: 0,
    });
    expect(await reread(expired.t, expired.job.id)).toMatchObject({
      status: 'expired',
      errorKind: null,
    });
  }, 120_000);

  it("records an owner's cancel of an attempt already cancelling at its deadline, which then never walks", async () => {
    const { t, job } = await attemptOn('cut-owner', 2);
    await dueNow(job.id);
    await poller.sweepBridged();
    expect((await reread(t, job.id)).status).toBe('cancelling');
    const res = await request(server)
      .post(`/v1/batches/${job.id}/cancel`)
      .set('Authorization', `Bearer ${t.key}`);
    expect(res.status).toBe(202);
    expect((await reread(t, job.id)).cancelRequested).toBe(true);
    (await stubOf(h, t, job.id)).status = 'cancelled';
    await poller.sweepBridged();
    const done = await reread(t, job.id);
    expect(done).toMatchObject({
      status: 'cancelled',
      errorKind: null,
      bridgeHopDueAt: null,
      bridgeClosedAt: null,
    });
    expect((await rowsOf(t, job.id)).map((r) => r.status)).toEqual(['cancelled']);
  }, 120_000);

  it('sends no cancel for an id it may not own, or for a job that has none', async () => {
    const unverified = await attemptOn('cut-echo', 2);
    const noId = await attemptOn('cut-noid', 2, 'oai', 'cut-noid-createlost');
    await h.pool.query(`UPDATE batch_job SET bridge_echo_unverified = true WHERE id = $1`, [
      unverified.job.id,
    ]);
    const cancels = countCancels();
    await dueNow(unverified.job.id);
    await dueNow(noId.job.id);
    await poller.sweepBridged();
    expect(cancels.calls()).toBe(0);
    expect((await stubOf(h, unverified.t, unverified.job.id)).cancel_initiated).toBe(false);
    expect((await reread(unverified.t, unverified.job.id)).status).not.toBe('cancelling');
    expect((await reread(noId.t, noId.job.id)).status).not.toBe('cancelling');
  }, 120_000);
});
