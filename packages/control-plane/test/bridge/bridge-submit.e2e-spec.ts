// add-batch-bridge task 6.1, against the real batch surface (Postgres, Redis, a stub upstream) with
// the bridge wired as production's ProxyModule wires it: one claimed job is submitted through
// `BatchService.submitOne`'s claim, over HTTP on both protocols. The claim commits BEFORE the
// reservation, the create runs on a signal no client can abort, a create the upstream rejected
// ends the job at once (one parent row, claim closed, a wake published), and a refusal before the
// create leaves nothing behind. The bounded wait itself (the hold, the wake, the abort) is
// `bridge-hold.e2e-spec.ts`'s, and one-job-per-request is `bridge-reattach.e2e-spec.ts`'s: these
// cases stop at the claimer's answer, which a short declared hold makes arrive once the job has
// been submitted.
import request from 'supertest';
import type { App } from 'supertest/types';
import { BATCH_UNBOUNDED_MESSAGE } from '../../src/proxy/proxy-errors';
import { BatchService } from '../../src/batch/batch.service';
import { itemRowId } from '../../src/batch/batch-settlement';
import { recordBridgedJobOutcome } from '../../src/batch/bridged-outcome';
import {
  BRIDGE_WAKE_BUS,
  type BridgeWakeBus,
  type BridgeWakeEvent,
} from '../../src/batch/bridge-wake.bus';
import { BUDGET_READER, type BudgetReader } from '../../src/database/budget.reader';
import { runBudgetOccurrence } from '../../src/budgets/budget.scheduler';
import { BudgetService } from '../../src/budgets/budget-service';
import { periodInfo } from '../../src/budgets/period';
import { SUBMITTING_GRACE_MS } from '../../src/batch/batch.config';
import {
  HEARTBEAT,
  createBatchHarness,
  doc,
  item,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';
import {
  PROTOCOLS,
  addTier,
  backdate,
  bridgeTenant,
  eventually,
  expectError,
  jobOf,
  jobsOf,
  post as rawPost,
  runtime,
  SUBMISSION_HOLD,
  stubOf,
  sweepAll,
  wire,
} from './support';

/** These suites are about the submission, not the wait (task 7.1): a one second pre-header hold,
 * so the answer lands after the job is committed and its create has returned. */
const post: typeof rawPost = (server, t, protocol, body, headers = {}) =>
  rawPost(server, t, protocol, body, { ...SUBMISSION_HOLD, ...headers });

const STALE_MS = 180_000;

describe('bridged submission (add-batch-bridge task 6.1)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
  });

  const tenant = (label: string, budget: { amount: number } | null = null): Promise<Tenant> =>
    bridgeTenant(h, userIds, label, { budget });
  const logsOf = async (t: Tenant) => await h.port.requestLogs.list(t.principal);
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
  /** What a refusal before the create must leave exactly as it found it. */
  const footprint = async (t: Tenant) => ({
    jobs: (await jobsOf(h, t)).length,
    logs: (await logsOf(t)).length,
    pending: await pendingOf(t),
    inflight: (await h.inflight!.list(t.principal)).items.length,
    creates: h.stub.batches.size,
  });
  /** Records every wake the bridge publishes while `body` runs. */
  async function withWakes<T>(
    body: () => Promise<T>,
  ): Promise<{ value: T; wakes: BridgeWakeEvent[] }> {
    const bus = h.app.get<BridgeWakeBus>(BRIDGE_WAKE_BUS);
    const wakes: BridgeWakeEvent[] = [];
    const publish = bus.publish.bind(bus);
    const spy = jest.spyOn(bus, 'publish').mockImplementation((event) => {
      wakes.push(event);
      publish(event);
    });
    try {
      return { value: await body(), wakes };
    } finally {
      spy.mockRestore();
    }
  }

  describe.each(PROTOCOLS)('%s protocol', (protocol) => {
    it('submits a streaming request as one non-streaming item with the derived custom_id, and stores the token nowhere', async () => {
      const t = await tenant(`item-${protocol}`);
      const b = await addTier(h, t, { tier: 'b-item', shape: 'or', model: 'b-item-model' });
      const body = wire(protocol, b.tier, {
        stream: true,
        ...(protocol === 'openai' ? { stream_options: { include_usage: true } } : {}),
      });
      const res = await post(server, t, protocol, body);
      // The claimer bound to its committed row answers `batch_pending` at the end of its hold.
      expectError(res, protocol, {
        status: 429,
        code: 'batch_pending',
        message: /has not finished/,
      });
      const [job] = await jobsOf(h, t);
      expect(job).toMatchObject({ origin: 'bridge', status: 'validating', itemCount: 1 });
      expect(res.headers['x-polyrouter-batch-id']).toBe(job!.id);

      const upstream = await stubOf(h, t, job!.id);
      expect(upstream.requests).toHaveLength(1);
      const sent = upstream.requests[0]!;
      expect(sent.custom_id).toBe(`pr-${job!.id}`);
      expect(sent.body['model']).toBe('b-item-model');
      // The item is non-streaming whatever the client asked: no `stream: true`, no usage option.
      expect(sent.body['stream']).not.toBe(true);
      expect(sent.body['stream_options']).toBeUndefined();

      // The derived token is computable from the job id, so it is stored in no column.
      const dump = await h.pool.query<{ row: string }>(
        `SELECT row_to_json(b)::text AS row FROM batch_job b WHERE id = $1`,
        [job!.id],
      );
      expect(dump.rows[0]!.row).not.toContain(`pr-${job!.id}`);
      // A submitted job records nothing yet: settlement writes the one row, and no attempt does.
      expect(await logsOf(t)).toHaveLength(0);
    });

    it('a client that disconnects mid-create cannot orphan the job: the create finishes and its id persists', async () => {
      const t = await tenant(`abort-${protocol}`);
      const b = await addTier(h, t, { tier: 'b-abort', shape: 'or', model: 'b-abort-createhold' });
      const sent = post(server, t, protocol, wire(protocol, b.tier));
      const settled = sent.then(
        () => undefined,
        () => undefined,
      );
      await eventually(() => h.stub.heldCreates.count() === 1, 'the create to be parked');
      const [pending] = await jobsOf(h, t);
      expect(pending).toMatchObject({ status: 'submitting', upstreamBatchId: null });
      expect(h.app.get(BatchService).inFlightCreateIds().has(pending!.id)).toBe(true);

      sent.abort();
      await settled;
      h.stub.heldCreates.release();

      const done = await eventually(async () => {
        const row = await jobOf(h, t, pending!.id);
        return row.upstreamBatchId !== null ? row : null;
      }, 'the detached create to persist its id');
      expect(done.status).toBe('validating');
      expect(done.bridgeEchoUnverified).toBe(false);
      expect((await jobsOf(h, t)).length).toBe(1);
      expect(h.app.get(BatchService).inFlightCreateIds().size).toBe(0);
    });

    it.each([
      {
        marker: 'create529',
        upstream: 529,
        status: 503,
        code: 'upstream_unavailable',
        message: /upstream unavailable/,
        kind: 'unavailable',
        retry: true,
      },
      {
        marker: 'create429',
        upstream: 429,
        status: 429,
        code: 'rate_limited',
        message: /upstream rate limited/,
        kind: 'rate_limit',
        retry: true,
      },
      {
        marker: 'create400',
        upstream: 400,
        status: 400,
        code: 'bad_request',
        message: /invalid request to upstream/,
        kind: 'bad_request',
        retry: false,
      },
    ])(
      'a create answered $upstream ends the job at once: one unbilled row, the mapped error, a retry signal by kind',
      async ({ marker, upstream, status, code, message, kind, retry }) => {
        const t = await tenant(`${marker}-${protocol}`);
        const b = await addTier(h, t, {
          tier: 'b-reject',
          shape: 'or',
          model: `b-${marker}`,
        });
        const body = wire(protocol, b.tier);
        const { value: res, wakes } = await withWakes(() => post(server, t, protocol, body));

        expectError(res, protocol, { status, code, message });
        expect(res.headers['x-should-retry']).toBe(String(retry));
        if (retry) {
          // A fixed server value, NEVER the provider's own (the stub sends 37 with its 429).
          expect(res.headers['retry-after']).toBe(String(runtime.retryAfterS));
        } else {
          expect(res.headers['retry-after']).toBeUndefined();
        }
        // The upstream's own text and credential never reach the client.
        expect(JSON.stringify(res.body)).not.toMatch(/stub rejected|37/);

        const [job] = await jobsOf(h, t);
        expect(job).toMatchObject({ origin: 'bridge', status: 'failed', settledCostMicros: 0 });
        expect(job!.terminalAt).not.toBeNull();
        // The claim is closed at the rejection, whatever the kind: a retry is new, capped work.
        expect(job!.bridgeClosedAt).not.toBeNull();
        expect(wakes).toEqual([{ jobId: job!.id, kind: 'finished' }]);
        expect(await pendingOf(t)).toBe(0);

        // Exactly one parent row, written by the submitting path: the poller never ran.
        const logs = await logsOf(t);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({
          id: itemRowId(job!.id, `pr-${job!.id}`),
          batchId: job!.id,
          status: 'error',
          errorKind: kind,
          errorStatus: upstream,
          billed: false,
          cost: 0,
          usageEstimated: true,
          priceMode: 'batch',
          decisionLayer: 'explicit',
          routingReason: 'explicit tier b-reject batch bridge',
        });
        expect(logs[0]!.inputPriceSnapshot).toBe(job!.inputPriceSnapshot);

        // Replaying the outcome (a second write, a re-run) inserts nothing: it is insert-once.
        const failedJob = await jobOf(h, t, job!.id);
        expect(
          await recordBridgedJobOutcome(h.port, failedJob, {
            status: 'error',
            kind,
            errorStatus: upstream,
            billed: false,
          }),
        ).toBe(false);
        expect(await logsOf(t)).toHaveLength(1);

        // A retry claims NEW work and writes its own job's one row, never a second for this job.
        const again = await post(server, t, protocol, body);
        expect(again.status).toBe(status);
        const jobs = await jobsOf(h, t);
        expect(jobs).toHaveLength(2);
        expect(new Set(jobs.map((j) => j.id)).size).toBe(2);
        expect(await logsOf(t)).toHaveLength(2);
      },
    );

    it('a saturated block budget refuses the claimer with the 402, discards its row and records nothing', async () => {
      const t = await tenant(`budget-${protocol}`, { amount: 0.0001 });
      const b = await addTier(h, t, { tier: 'b-budget', shape: 'or', model: 'b-budget-model' });
      const before = await footprint(t);
      const { value: res, wakes } = await withWakes(() =>
        post(server, t, protocol, wire(protocol, b.tier)),
      );
      expectError(res, protocol, {
        status: 402,
        code: 'budget_exceeded',
        message: /budget exceeded/,
      });
      // Bound to no job once its row is discarded: its refusal carries no job id.
      expect(res.headers['x-polyrouter-batch-id']).toBeUndefined();
      expect(await footprint(t)).toEqual(before);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.kind).toBe('discarded');
      expect(h.waiters!.held).toBe(0);
    });

    it('batch_unbounded is the /v1/batches message, discards the row and records nothing', async () => {
      const t = await tenant(`unbounded-${protocol}`, { amount: 1 });
      const b = await addTier(h, t, {
        tier: 'b-unbounded',
        shape: 'or',
        model: 'b-unbounded-model',
        priced: false,
      });
      const before = await footprint(t);
      const res = await post(server, t, protocol, wire(protocol, b.tier));
      expectError(res, protocol, {
        status: 400,
        code: 'batch_unbounded',
        message: BATCH_UNBOUNDED_MESSAGE,
      });
      expect(String(res.body.error.message)).toBe(BATCH_UNBOUNDED_MESSAGE);
      expect(await footprint(t)).toEqual(before);
    });

    it('a first reserved entry that is a non-routable twin answers batch_only_model', async () => {
      const t = await tenant(`twin-${protocol}`);
      const twin = await h.port.models.createForProvider(t.principal, t.providers!.or, {
        externalModelId: 'b-twin-model:batch',
        variant: 'batch',
        listedInputPricePer1m: 1,
        listedOutputPricePer1m: 1,
      });
      const tier = await h.port.tiers.insert(t.principal, { key: 'b-twin' });
      await h.port.routingEntries.replaceForTier(t.principal, tier.id, [
        { modelId: twin!.id, mode: 'batch' },
      ]);
      await h.port.tiers.update(t.principal, tier.id, { interactiveMode: 'bridge' });
      const before = await footprint(t);
      const res = await post(server, t, protocol, wire(protocol, 'b-twin'));
      expect(res.status).toBe(400);
      if (protocol === 'openai') expect(res.body.error.code).toBe('batch_only_model');
      expect(await footprint(t)).toEqual(before);
    });

    it.each([
      { to: 'orModel', expected: /accepts text only/, code: 'batch_item_invalid' },
      { to: 'plainModel', expected: /has no batch API/, code: 'batch_not_supported' },
    ])(
      'a tier changed between pre-flight and submission answers the bridge message ($code), naming no item',
      async ({ to, expected, code }) => {
        const t = await tenant(`swap-${to}-${protocol}`);
        // Passes pre-flight on a multimodal provider with an image; then the chain is repointed.
        const b = await addTier(h, t, {
          tier: 'b-swap',
          shape: 'ant',
          model: 'b-swap-model',
          priced: true,
        });
        const target = to === 'orModel' ? t.models['gpt-4o']! : t.models['gpt-plain']!;
        const svc = h.app.get(BatchService);
        const preflight = svc.preflight.bind(svc);
        const spy = jest.spyOn(svc, 'preflight').mockImplementation(async (...args) => {
          const out = await preflight(...args);
          const tierRow = (await h.port.tiers.list(t.principal)).find((x) => x.key === b.tier)!;
          await h.port.routingEntries.replaceForTier(t.principal, tierRow.id, [
            { modelId: target, mode: 'batch' },
          ]);
          return out;
        });
        const image =
          protocol === 'openai'
            ? [
                { type: 'text', text: 'what is this' },
                { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
              ]
            : [
                { type: 'text', text: 'what is this' },
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
                },
              ];
        const before = await footprint(t);
        try {
          const res = await post(
            server,
            t,
            protocol,
            wire(protocol, b.tier, { messages: [{ role: 'user', content: image }] }),
          );
          expectError(res, protocol, { status: 400, code, message: expected });
          // The bridge's text names no item id and no custom_id, however BR-3 words its own.
          expect(JSON.stringify(res.body)).not.toMatch(/pr-|custom_id/);
        } finally {
          spy.mockRestore();
        }
        expect(await footprint(t)).toEqual(before);
      },
    );
  });

  it('a /v1/batches create the upstream rejected carries no bridge header and exactly today’s answer', async () => {
    const t = await tenant('v1-batches');
    for (const [marker, status] of [
      ['create529', 503],
      ['create429', 429],
    ] as const) {
      await addTier(h, t, { tier: `t-${marker}`, shape: 'or', model: `v1-${marker}` });
      const res = await request(server)
        .post('/v1/batches')
        .set('Authorization', `Bearer ${t.key}`)
        .set('Content-Type', 'application/json')
        .send(doc(`v1-${marker}`, [item('only')]));
      expect(res.status).toBe(status);
      // The bridge's headers belong to the bridge: `/v1/batches` adds neither, and the stub's
      // own Retry-After (37 on the 429) is not forwarded either.
      expect(res.headers['x-should-retry']).toBeUndefined();
      expect(res.headers['retry-after']).toBeUndefined();
    }
    // These rows are `api` rows: no claim, no outcome row of the bridge's.
    const rows = await jobsOf(h, t);
    expect(rows.every((r) => r.origin === 'api' && r.bridgeClosedAt === null)).toBe(true);
    expect(await logsOf(t)).toHaveLength(0);
  });

  it('a create delayed past the submitting grace still persists its id from submission_unknown, and the row advances', async () => {
    const t = await tenant('late-create');
    const b = await addTier(h, t, { tier: 'b-late', shape: 'or', model: 'b-late-createhold' });
    const sent = post(server, t, 'openai', wire('openai', b.tier));
    const settled = sent.then(
      () => undefined,
      () => undefined,
    );
    await eventually(() => h.stub.heldCreates.count() === 1, 'the create to be parked');
    const [row] = await jobsOf(h, t);
    // The poller moves a row still `submitting` after the grace to `submission_unknown`.
    await backdate(h, row!.id, SUBMITTING_GRACE_MS + 60_000);
    await sweepAll(h);
    expect(await jobOf(h, t, row!.id)).toMatchObject({
      status: 'submission_unknown',
      upstreamBatchId: null,
    });
    // ...but a create still running in this process is never matched to a listed batch.
    await sweepAll(h);
    expect((await jobOf(h, t, row!.id)).upstreamBatchId).toBeNull();

    h.stub.heldCreates.release();
    await settled;
    const adopted = await eventually(async () => {
      const r = await jobOf(h, t, row!.id);
      return r.upstreamBatchId !== null ? r : null;
    }, 'the late create to persist its id');
    // The id is the create's OWN answer, not a match: identity-verified, never withheld.
    expect(adopted).toMatchObject({ status: 'validating', bridgeEchoUnverified: false });
    await sweepAll(h);
    expect((await jobOf(h, t, row!.id)).status).not.toBe('submission_unknown');
  });

  it('commits the claim BEFORE the reservation: a reconcile between them cannot erase it', async () => {
    const t = await tenant('interleave', { amount: 100 });
    const b = await addTier(h, t, {
      tier: 'b-interleave',
      shape: 'or',
      model: 'b-interleave-model',
    });
    const budgets = h.app.get(BudgetService);
    const reserve = budgets.reserveForBatch.bind(budgets);
    // What the pending read shows each time the reservation is about to be added.
    const seenBeforeReserve: number[] = [];
    const spy = jest
      .spyOn(budgets, 'reserveForBatch')
      .mockImplementation(async (...args: Parameters<typeof reserve>) => {
        // The scheduler runs in between: pending is recomputed FROM the rows.
        await runBudgetOccurrence(
          h.app.get<BudgetReader>(BUDGET_READER),
          h.counter,
          { budgetAlert: () => undefined, budgetBlock: () => undefined } as never,
          Date.now(),
          STALE_MS,
          h.maintenance.reservations,
        );
        seenBeforeReserve.push(await pendingOf(t));
        return reserve(...args);
      });
    try {
      const res = await post(server, t, 'openai', wire('openai', b.tier));
      expect(res.status).toBe(429);
    } finally {
      spy.mockRestore();
    }
    const [job] = await jobsOf(h, t);
    // The reservation is added exactly once, and the reconcile before it saw the COMMITTED row
    // (its ceiling was already pending) ...
    expect(seenBeforeReserve).toEqual([job!.reservedCeilingMicros]);
    // ... and after the reservation and the next reconcile the reservation is still there.
    await runBudgetOccurrence(
      h.app.get<BudgetReader>(BUDGET_READER),
      h.counter,
      { budgetAlert: () => undefined, budgetBlock: () => undefined } as never,
      Date.now(),
      STALE_MS,
      h.maintenance.reservations,
    );
    expect(await pendingOf(t)).toBe(job!.reservedCeilingMicros);
    expect(job!.reservedCeilingMicros).toBeGreaterThan(0);
  });

  it('a claimed job submitted through submitOne records the claim, not a plain insert', async () => {
    const t = await tenant('submit-one-claim');
    const b = await addTier(h, t, { tier: 'b-direct', shape: 'or', model: 'b-direct-model' });
    const svc = h.app.get(BatchService);
    const events: string[] = [];
    const key = 'a'.repeat(64);
    // A tier on the default cache lifetime, with no key and no beta header configured.
    const cache = {
      ttl: 'keep' as const,
      cacheKey: null,
      betaHeaders: [],
      onOutcome: () => undefined,
      requestKeep: false,
    };
    // Neither claim ends its turn here.
    const turnEnd = {
      record: () => Promise.resolve(),
      announce: () => undefined,
      count: () => undefined,
    };
    const out = await svc.submitOne(
      t.principal,
      t.agentId,
      {
        endpoint: '/v1/chat/completions',
        modelField: b.tier,
        request: {
          model: b.tier,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          params: { maxOutputTokens: 8 },
          stream: true,
        },
        chars: 120,
        customIdFor: (id) => `pr-${id}`,
        entryPosition: 0,
      },
      {
        claim: {
          bridgeKey: key,
          bridgeSlot: 0,
          requestedMaxTokens: 8,
          walk: {
            attemptDeadlineMs: 10_800_000,
            turnTotalMs: runtime.turnTotalMs,
            hopMinRemainingMs: runtime.hopMinRemainingMs,
          },
          cache,
          limits: {
            maxOpenPerAgent: runtime.maxOpenPerAgent,
            maxResubmits: runtime.maxResubmits,
            resubmitWindowMs: runtime.resubmitWindowMs,
            identicalSlots: runtime.identicalSlots,
            retryAfterS: runtime.retryAfterS,
          },
          drainHintTailMs: runtime.claimTtlMs + runtime.redeliveryGraceMs,
          retryAfterS: runtime.retryAfterS,
          turnEnd,
          onInserted: (r) => events.push(`inserted:${r.status}`),
          onCommitted: (r) => events.push(`committed:${r.bridgeKey === key ? 'key' : 'nokey'}`),
          onDiscarded: () => events.push('discarded'),
        },
      },
    );
    expect('row' in out).toBe(true);
    expect(events).toEqual(['inserted:submitting', 'committed:key']);
    const [job] = await jobsOf(h, t);
    expect(job).toMatchObject({
      origin: 'bridge',
      bridgeKey: key,
      bridgeSlot: 0,
      requestedMaxTokens: 8,
    });
    // The same claim again, while the first is open: lost, a value, no error and no second job.
    const second = await svc.submitOne(
      t.principal,
      t.agentId,
      {
        endpoint: '/v1/chat/completions',
        modelField: b.tier,
        request: {
          model: b.tier,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          params: { maxOutputTokens: 8 },
          stream: true,
        },
        chars: 120,
        customIdFor: (id) => `pr-${id}`,
        entryPosition: 0,
      },
      {
        claim: {
          bridgeKey: key,
          bridgeSlot: 0,
          requestedMaxTokens: 8,
          walk: {
            attemptDeadlineMs: 10_800_000,
            turnTotalMs: runtime.turnTotalMs,
            hopMinRemainingMs: runtime.hopMinRemainingMs,
          },
          cache,
          limits: {
            maxOpenPerAgent: runtime.maxOpenPerAgent,
            maxResubmits: runtime.maxResubmits,
            resubmitWindowMs: runtime.resubmitWindowMs,
            identicalSlots: runtime.identicalSlots,
            retryAfterS: runtime.retryAfterS,
          },
          drainHintTailMs: runtime.claimTtlMs + runtime.redeliveryGraceMs,
          retryAfterS: runtime.retryAfterS,
          turnEnd,
          onInserted: () => events.push('second-inserted'),
          onCommitted: () => events.push('second-committed'),
          onDiscarded: () => events.push('second-discarded'),
        },
      },
    );
    expect(second).toEqual({ lost: true });
    expect(events).toEqual(['inserted:submitting', 'committed:key']);
    expect(await jobsOf(h, t)).toHaveLength(1);
  });
});
