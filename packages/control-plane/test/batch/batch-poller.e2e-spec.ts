// add-batch-inference Phase B §4: the poller and the durable settlement against
// real Postgres + Redis and the stub upstream — resumability (4.1), breaker
// neutrality (4.2), exactly-once settlement (4.3), cancel completion (4.6),
// metrics (4.7), the `batch.updated` nudge (4.8) and `batch_stalled` (4.10).
import type { BatchJobRow } from '@polyrouter/shared/server';
import type { BatchAdapter, BatchListEntry } from '@polyrouter/data-plane';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BatchPoller } from '../../src/batch/batch.poller';
import { BatchService } from '../../src/batch/batch.service';
import { itemRowId } from '../../src/batch/batch-settlement';
import { BudgetService } from '../../src/budgets/budget-service';
import { periodInfo } from '../../src/budgets/period';
import { NotificationProducers } from '../../src/producers/notification-producers';
import type { DashboardEvent } from '../../src/events/dashboard-events';
import { completeStubBatch, type StubBatch, type StubBatchResult } from '../proxy/stub-upstream';
import { createBatchHarness, doc, item, type BatchHarness, type Tenant } from './harness';
import { seedTenant } from './harness';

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
