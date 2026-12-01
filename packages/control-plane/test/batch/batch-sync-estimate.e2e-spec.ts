// add-bridge-dashboard task 5.4 (design D4, D5; invariant 4): the synchronous price snapshotted
// at submission and the estimate settlement stores beside the cost, on the real batch surface
// (Postgres, Redis, a stub upstream, the real poller and bridge). The estimate is read from the
// job's own snapshot, written once, and reaches no ledger row, settled cost, budget or metric.
import { randomUUID } from 'node:crypto';
import { ConsoleLogger, Logger } from '@nestjs/common';
import {
  deriveModelKey,
  type BatchJobRow,
  type ModelPriceInput,
  type RequestLogRow,
} from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { periodInfo } from '../../src/budgets/period';
import { runBudgetOccurrence } from '../../src/budgets/budget.scheduler';
import { BUDGET_READER, type BudgetReader } from '../../src/database/budget.reader';
import { PricingService } from '../../src/pricing/pricing.service';
import { idOf, untilTerminal, type LiveJob } from '../bridge/delivery-support';
import {
  SUBMISSION_HOLD,
  addTier,
  bridgeTenant,
  eventually,
  jobOf,
  jobsOf,
  post,
  stubOf,
  sweepAll,
  wire,
  type BridgedTier,
} from '../bridge/support';
import { completeStubBatch, type StubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from './harness';

/** Names every model of this run, so its catalog rows (shared by every run) are its own. */
const RUN = Math.random().toString(36).slice(2, 8);
const STALE_MS = 180_000;

type Rates = Omit<ModelPriceInput, 'modelKey' | 'source' | 'validFrom'>;

/** The spec's worked example: batch rates of half the synchronous ones. */
const RATES: Rates = {
  inputPricePer1m: 3,
  outputPricePer1m: 15,
  cacheReadPricePer1m: 0.3,
  cacheWritePricePer1m: 3.75,
  batchInputPricePer1m: 1.5,
  batchOutputPricePer1m: 7.5,
  batchCacheReadPricePer1m: 0.15,
  batchCacheWritePricePer1m: 1.875,
};

/** Every rate multiplied: a later catalog version that would move any figure resolved from it. */
const scaled = (by: number): Rates =>
  Object.fromEntries(
    Object.entries(RATES).map(([key, rate]) => [key, (rate as number) * by]),
  ) as unknown as Rates;

/** An Anthropic item's usage: 1,000 uncached input, 200 output, 10,000 cache-read and 2,000
 * cache-write tokens. At the batch rates $0.00825, at the synchronous ones $0.0165. */
const CACHED = {
  input_tokens: 1000,
  output_tokens: 200,
  cache_read_input_tokens: 10_000,
  cache_creation_input_tokens: 2000,
};
const COST = 8_250;
const ESTIMATE = 16_500;

/** Completes a one-item Anthropic stub batch with this usage; `null` reports none. */
function answer(b: StubBatch, usage: Record<string, number> | null = CACHED): void {
  completeStubBatch(b);
  const body = b.results![0]!.response!.body;
  if (usage === null) delete body['usage'];
  else body['usage'] = usage;
}

/** The job's synchronous snapshot columns. */
const syncOf = (row: BatchJobRow) => ({
  syncInputPriceSnapshot: row.syncInputPriceSnapshot,
  syncOutputPriceSnapshot: row.syncOutputPriceSnapshot,
  syncCacheReadPriceSnapshot: row.syncCacheReadPriceSnapshot,
  syncCacheWritePriceSnapshot: row.syncCacheWritePriceSnapshot,
  syncCacheWrite1hPriceSnapshot: row.syncCacheWrite1hPriceSnapshot,
  syncPriceSource: row.syncPriceSource,
});

/** Everything a figure could move: both snapshots, the cost and the estimate, and the rows. */
const figures = (row: BatchJobRow, rows: readonly RequestLogRow[]) => ({
  ...syncOf(row),
  inputPriceSnapshot: row.inputPriceSnapshot,
  outputPriceSnapshot: row.outputPriceSnapshot,
  settledCostMicros: row.settledCostMicros,
  syncEquivalentMicros: row.syncEquivalentMicros,
  rows: rows.map((r) => ({ cost: r.cost, inputPriceSnapshot: r.inputPriceSnapshot })),
});

describe('the synchronous snapshot and the settlement estimate (add-bridge-dashboard task 5.4)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  let n = 0;
  /** Jobs whose terminal write a test forged, which the reconciliation below leaves out. */
  const forged = new Set<string>();

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true, withBridge: true });
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const tenant = (label: string, budget: { amount: number } | null = null): Promise<Tenant> =>
    bridgeTenant(h, userIds, `se-${label}`, { budget });

  /** A model name of this run with a catalog row of its own, priced as first-party Anthropic. */
  async function priced(label: string, rates: Rates = RATES): Promise<string> {
    const model = `claude-se-${label}-${RUN}`;
    await version(model, rates);
    h.anthropicModels.add(model);
    return model;
  }
  async function version(model: string, rates: Rates): Promise<void> {
    await h.port.pricing.insertVersion({
      modelKey: deriveModelKey('https://api.anthropic.com', model)!,
      ...rates,
      source: 'manual',
      validFrom: new Date(),
    });
  }

  /** The tenant's bridged tier of each model: a tier and its model row are made once. */
  const tiers = new Map<string, BridgedTier>();
  async function tierOf(t: Tenant, model: string): Promise<BridgedTier> {
    const key = `${t.userId} ${model}`;
    const known = tiers.get(key);
    if (known !== undefined) return known;
    n += 1;
    const tier = await addTier(h, t, {
      tier: `se${String(n)}`,
      shape: 'ant',
      model,
      priced: false,
    });
    tiers.set(key, tier);
    return tier;
  }

  /** One bridged request on a tier of `model`, its job created upstream. `content` makes the
   * request, and so its fingerprint, distinct. */
  async function bridged(t: Tenant, model: string, content?: string): Promise<LiveJob> {
    const tier = await tierOf(t, model);
    n += 1;
    const body = wire('anthropic', tier.tier, {
      messages: [{ role: 'user', content: content ?? `se ${String(n)}` }],
    });
    const before = new Set((await jobsOf(h, t)).map((j) => j.id));
    await post(server, t, 'anthropic', body, SUBMISSION_HOLD);
    const job = await eventually(async () => {
      const made = (await jobsOf(h, t)).find((j) => !before.has(j.id));
      return made !== undefined && made.upstreamBatchId !== null ? made : null;
    }, 'the create to land');
    return { tier, body, job, upstream: await stubOf(h, t, job.id) };
  }

  const settled = (t: Tenant, live: LiveJob, usage: Record<string, number> | null = CACHED) => {
    answer(live.upstream, usage);
    return untilTerminal(h, t, live.job.id);
  };

  const rowsOf = async (t: Tenant, jobId: string): Promise<RequestLogRow[]> =>
    (await h.port.requestLogs.list(t.principal)).filter((r) => r.batchId === jobId);

  const spendKey = (t: Tenant): string =>
    h.counter.key(
      t.userId,
      'global',
      'global',
      'month',
      periodInfo('month', new Date()).periodId,
      'notional',
    );

  /** `settled_cost_micros` beside the ledger rows' own micro-dollars, rounded per row exactly as
   * every spend reader rounds, for the settled bridged jobs of these owners. */
  const reconcile = async (owners: readonly string[]) =>
    (
      await h.pool.query<{ id: string; settled: number; ledger: number }>(
        `SELECT b.id, b.settled_cost_micros::int AS settled,
                coalesce(sum(round(coalesce(r.cost, 0) * 1000000)), 0)::int AS ledger
           FROM batch_job b
           JOIN request_log r ON r.batch_id = b.id AND r.owner_user_id = b.owner_user_id
          WHERE b.owner_user_id = ANY($1) AND b.origin = 'bridge' AND b.terminal_at IS NOT NULL
          GROUP BY b.id`,
        [owners],
      )
    ).rows;

  it('settles a cached item at the batch rates and stores the synchronous estimate beside it, for both origins', async () => {
    const t = await tenant('worked');
    const model = await priced('worked');
    const live = await bridged(t, model);
    const snapshot = {
      syncInputPriceSnapshot: 3,
      syncOutputPriceSnapshot: 15,
      syncCacheReadPriceSnapshot: 0.3,
      syncCacheWritePriceSnapshot: 3.75,
      syncCacheWrite1hPriceSnapshot: null,
      syncPriceSource: 'manual',
    };
    expect(live.job).toMatchObject({ ...snapshot, syncEquivalentMicros: null });

    const job = await settled(t, live);
    expect(job).toMatchObject({
      status: 'completed',
      completedCount: 1,
      settledCostMicros: COST,
      syncEquivalentMicros: ESTIMATE,
    });
    const rows = await rowsOf(t, job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.cost).toBeCloseTo(0.00825, 12);

    // A `/v1/batches` job of the same model: the same snapshot and the same two figures.
    const created = await request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${t.key}`)
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          endpoint: '/v1/messages',
          model,
          requests: [
            {
              custom_id: 'c1',
              body: { max_tokens: 8, messages: [{ role: 'user', content: 'a' }] },
            },
          ],
        }),
      );
    expect(created.status).toBe(202);
    const id = created.body.id as string;
    answer(h.stub.batches.get((await jobOf(h, t, id)).upstreamBatchId!)!);
    const api = await untilTerminal(h, t, id);
    expect(api).toMatchObject({
      ...snapshot,
      origin: 'api',
      settledCostMicros: COST,
      syncEquivalentMicros: ESTIMATE,
    });
  }, 60_000);

  it('never moves a snapshot, an estimate or a cost when the catalog changes, before or after settlement', async () => {
    const t = await tenant('immutable');
    const model = await priced('immutable');
    const live = await bridged(t, model);
    await version(model, scaled(10));
    const job = await settled(t, live);
    const first = figures(job, await rowsOf(t, job.id));
    expect(first).toMatchObject({
      ...syncOf(live.job),
      settledCostMicros: COST,
      syncEquivalentMicros: ESTIMATE,
    });

    await version(model, scaled(100));
    await sweepAll(h);
    expect(figures(await jobOf(h, t, job.id), await rowsOf(t, job.id))).toEqual(first);
  }, 60_000);

  it('writes the estimate once, with the cost: a replay repeats it and a lost write stores neither', async () => {
    const t = await tenant('replay');
    const model = await priced('replay');
    const live = await bridged(t, model);
    const real = h.port.batchJobs.settle.bind(h.port.batchJobs);
    const written: Array<{ cost: number; estimate: number | null }> = [];
    const spy = jest
      .spyOn(h.port.batchJobs, 'settle')
      .mockImplementation(async (principal, id, settlement, opts) => {
        if (id === live.job.id) {
          written.push({
            cost: settlement.settledCostMicros,
            estimate: settlement.syncEquivalentMicros,
          });
          // The process dies after the item row landed and before the terminal write.
          if (written.length === 1) throw new Error('died before the terminal write');
        }
        return real(principal, id, settlement, opts);
      });
    const job = await settled(t, live);
    expect(written).toEqual([
      { cost: COST, estimate: ESTIMATE },
      { cost: COST, estimate: ESTIMATE },
    ]);
    const first = figures(job, await rowsOf(t, job.id));
    expect(first).toMatchObject({ settledCostMicros: COST, syncEquivalentMicros: ESTIMATE });
    expect(first.rows).toHaveLength(1);

    // A duplicate sweep, and a duplicate terminal write with other figures, change nothing.
    await sweepAll(h);
    await sweepAll(h);
    expect(
      await real(t.principal, job.id, {
        status: 'completed',
        completedCount: 1,
        failedCount: 0,
        settledCostMicros: 1,
        syncEquivalentMicros: 2,
        terminalAt: new Date(),
      }),
    ).toBeNull();
    expect(figures(await jobOf(h, t, job.id), await rowsOf(t, job.id))).toEqual(first);

    // Another instance finishes a second job first: the loser stores neither of its figures.
    const second = await bridged(t, model);
    forged.add(second.job.id);
    const lost: unknown[] = [];
    spy.mockImplementation(async (principal, id, settlement, opts) => {
      if (id !== second.job.id || lost.length > 0) return real(principal, id, settlement, opts);
      await real(
        principal,
        id,
        { ...settlement, settledCostMicros: 7, syncEquivalentMicros: null },
        opts,
      );
      const mine = await real(principal, id, settlement, opts);
      lost.push(mine);
      return mine;
    });
    const other = await settled(t, second);
    expect(lost).toEqual([null]);
    expect(other).toMatchObject({ settledCostMicros: 7, syncEquivalentMicros: null });
  }, 90_000);

  it('never reaches cost, the reservation, a block budget or a metric', async () => {
    const model = await priced('reach');
    const withEstimate = await tenant('with', { amount: 100 });
    const without = await tenant('without', { amount: 100 });
    // Two requests of the same bytes, one per tenant (each has its own tier of one key).
    tiers.set(
      `${withEstimate.userId} ${model}`,
      await addTier(h, withEstimate, { tier: 'se-reach', shape: 'ant', model, priced: false }),
    );
    tiers.set(
      `${without.userId} ${model}`,
      await addTier(h, without, { tier: 'se-reach', shape: 'ant', model, priced: false }),
    );
    const a = await bridged(withEstimate, model, 'the same request');
    const b = await bridged(without, model, 'the same request');
    // The control: the same job with its estimate forced unknown, as one with no snapshot.
    await h.pool.query(
      `UPDATE batch_job SET sync_input_price_snapshot = NULL, sync_output_price_snapshot = NULL,
         sync_price_source = NULL WHERE id = $1`,
      [b.job.id],
    );
    const pendingOf = async (t: Tenant): Promise<number> =>
      (await h.counter.readWithPending([spendKey(t)]))[0]!.pending;
    expect(a.job.reservedCeilingMicros).toBeGreaterThan(0);
    expect(await pendingOf(withEstimate)).toBe(a.job.reservedCeilingMicros);
    expect(await pendingOf(without)).toBe(a.job.reservedCeilingMicros);

    const jobA = await settled(withEstimate, a);
    const jobB = await settled(without, b);
    expect(jobA.syncEquivalentMicros).toBe(ESTIMATE);
    expect(jobB.syncEquivalentMicros).toBeNull();

    await runBudgetOccurrence(
      h.app.get<BudgetReader>(BUDGET_READER),
      h.counter,
      h.producers,
      Date.now(),
      STALE_MS,
      h.maintenance.reservations,
    );
    const scrape = await h.metrics.metricsText();
    const footprint = async (t: Tenant, label: string, job: BatchJobRow) => {
      const rows = await rowsOf(t, job.id);
      const [counter] = await h.counter.readWithPending([spendKey(t)]);
      const costSeries = scrape
        .split('\n')
        .filter((line) =>
          line.startsWith(`polyrouter_cost_microusd_total{provider="anthropic-se-${label}"`),
        )
        .map((line) => line.slice(line.lastIndexOf(' ') + 1));
      return {
        settledCostMicros: job.settledCostMicros,
        rows: rows.map((r) => ({ cost: r.cost, status: r.status, billed: r.billed })),
        spend: counter!.spend,
        pending: counter!.pending,
        costSeries,
      };
    };
    const seen = await footprint(withEstimate, 'with', jobA);
    expect(seen).toEqual(await footprint(without, 'without', jobB));
    expect(seen).toEqual({
      settledCostMicros: COST,
      rows: [{ cost: 0.00825, status: 'success', billed: true }],
      spend: COST,
      pending: 0,
      costSeries: [String(COST)],
    });
    // And no column of the ledger row holds the estimate under any name.
    expect(JSON.stringify(await rowsOf(withEstimate, jobA.id))).not.toMatch(/0\.0165|16500|sync/i);
  }, 90_000);

  it('reads NULL for every unknown or estimated input, and for a job with no completed item', async () => {
    const t = await tenant('unknown');
    const without = (...keys: (keyof Rates)[]): Rates =>
      Object.fromEntries(
        Object.entries(RATES).filter(([key]) => !keys.includes(key as keyof Rates)),
      ) as unknown as Rates;
    const base = await priced('unknown-base');
    const noSyncCache = await priced('unknown-sync-cache', without('cacheReadPricePer1m'));
    const noBatchCache = await priced('unknown-batch-cache', without('batchCacheReadPricePer1m'));

    // No synchronous snapshot at all.
    const noSnapshot = await bridged(t, base);
    await h.pool.query(
      `UPDATE batch_job SET sync_input_price_snapshot = NULL, sync_output_price_snapshot = NULL,
         sync_price_source = NULL WHERE id = $1`,
      [noSnapshot.job.id],
    );
    expect(await settled(t, noSnapshot)).toMatchObject({
      status: 'completed',
      settledCostMicros: COST,
      syncEquivalentMicros: null,
    });
    // Cache tokens the synchronous snapshot has no rate for.
    expect(await settled(t, await bridged(t, noSyncCache))).toMatchObject({
      status: 'completed',
      settledCostMicros: COST,
      syncEquivalentMicros: null,
    });
    // A null batch cost.
    const nullCost = await settled(t, await bridged(t, noBatchCache));
    expect(nullCost).toMatchObject({ status: 'completed', syncEquivalentMicros: null });
    expect((await rowsOf(t, nullCost.id)).map((r) => r.cost)).toEqual([null]);
    // Usage the provider omitted.
    const estimated = await settled(t, await bridged(t, base), null);
    expect(estimated).toMatchObject({ status: 'completed', syncEquivalentMicros: null });
    expect((await rowsOf(t, estimated.id)).map((r) => r.usageEstimated)).toEqual([true]);

    // No completed item: the one item failed...
    const failedItem = await bridged(t, base);
    completeStubBatch(failedItem.upstream);
    failedItem.upstream.results = [
      {
        custom_id: failedItem.upstream.requests[0]!.custom_id,
        response: null,
        error: { code: 429, message: 'stub rate limited' },
      },
    ];
    expect(await untilTerminal(h, t, failedItem.job.id)).toMatchObject({
      completedCount: 0,
      failedCount: 1,
      syncEquivalentMicros: null,
    });
    // ... or none ran at all before the job expired.
    const expired = await bridged(t, base);
    completeStubBatch(expired.upstream, { status: 'expired', results: [] });
    expect(await untilTerminal(h, t, expired.job.id)).toMatchObject({
      status: 'expired',
      completedCount: 0,
      syncEquivalentMicros: null,
    });
    // A rejected create writes no estimate either.
    const rejected = await priced('create400');
    await h.port.models.createForProvider(t.principal, t.providers!.ant, {
      externalModelId: rejected,
    });
    const refused = await request(server)
      .post('/v1/batches')
      .set('Authorization', `Bearer ${t.key}`)
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          endpoint: '/v1/messages',
          model: rejected,
          requests: [
            {
              custom_id: 'r1',
              body: { max_tokens: 8, messages: [{ role: 'user', content: 'a' }] },
            },
          ],
        }),
      );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    const failedCreate = (await jobsOf(h, t)).find(
      (j) => j.errorKind !== null && j.origin === 'api',
    );
    expect(failedCreate).toMatchObject({
      status: 'failed',
      syncInputPriceSnapshot: 3,
      syncEquivalentMicros: null,
    });
  }, 120_000);

  it('recomputes nothing for a job submitted before the columns', async () => {
    const t = await tenant('before');
    const model = await priced('before');
    const live = await bridged(t, model);
    await h.pool.query(
      `UPDATE batch_job SET sync_input_price_snapshot = NULL, sync_output_price_snapshot = NULL,
         sync_cache_read_price_snapshot = NULL, sync_cache_write_price_snapshot = NULL,
         sync_cache_write_1h_price_snapshot = NULL, sync_price_source = NULL WHERE id = $1`,
      [live.job.id],
    );
    const pricing = h.app.get(PricingService);
    const reads = [
      jest.spyOn(pricing, 'resolveForModel'),
      jest.spyOn(pricing, 'resolveBatchPricing'),
      jest.spyOn(h.port.pricing, 'priceAt'),
    ];
    const job = await settled(t, live);
    expect(job).toMatchObject({
      status: 'completed',
      settledCostMicros: COST,
      syncInputPriceSnapshot: null,
      syncEquivalentMicros: null,
    });
    await sweepAll(h);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect((await jobOf(h, t, job.id)).syncEquivalentMicros).toBeNull();
  }, 60_000);

  it('holds numbers and a closed source only: no body, in a column, a log line or a metric', async () => {
    const SENTINEL = `syncsent-${randomUUID()}`;
    const lines: string[] = [];
    for (const method of ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const) {
      const keep = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
      jest.spyOn(Logger.prototype, method).mockImplementation(keep);
      jest.spyOn(ConsoleLogger.prototype, method).mockImplementation(keep);
      jest.spyOn(Logger, method).mockImplementation(keep);
    }
    const t = await tenant('privacy');
    const model = await priced('privacy');
    const live = await bridged(t, model, `keep ${SENTINEL} to yourself`);
    answer(live.upstream);
    (live.upstream.results![0]!.response!.body['content'] as Array<{ text: string }>)[0]!.text =
      SENTINEL;
    const job = await untilTerminal(h, t, live.job.id);
    expect(job.syncEquivalentMicros).toBe(ESTIMATE);

    const stored = await h.pool.query<{ j: string }>(
      `SELECT row_to_json(b)::text AS j FROM batch_job b WHERE b.id = $1
       UNION ALL
       SELECT row_to_json(r)::text AS j FROM request_log r WHERE r.batch_id = $1`,
      [job.id],
    );
    expect(stored.rows.length).toBeGreaterThanOrEqual(2);
    for (const row of stored.rows) expect(row.j).not.toContain(SENTINEL);
    const columns = Object.entries(JSON.parse(stored.rows[0]!.j) as Record<string, unknown>).filter(
      ([name]) => name.startsWith('sync_'),
    );
    expect(columns).toHaveLength(7);
    for (const [name, value] of columns) {
      if (name === 'sync_price_source') expect(value).toBe('manual');
      else expect(value === null || typeof value === 'number').toBe(true);
    }
    expect(lines.join('\n')).not.toContain(SENTINEL);
    expect(await h.metrics.metricsText()).not.toContain(SENTINEL);
  }, 60_000);

  it("reconciles every settled bridged job's cost with its ledger rows", async () => {
    const t = await tenant('reconcile');
    const model = await priced('reconcile');
    // Fractions of a micro-dollar on both sides, where a rounding that is not per row shows:
    // 2 input and 6 cache-read tokens cost 3.9 µ$ at the batch rates and 7.8 at the other ones.
    const small = await settled(t, await bridged(t, model), {
      input_tokens: 2,
      output_tokens: 0,
      cache_read_input_tokens: 6,
    });
    expect(small).toMatchObject({ settledCostMicros: 4, syncEquivalentMicros: 8 });
    const cached = await settled(t, await bridged(t, model));
    expect(cached).toMatchObject({ settledCostMicros: COST, syncEquivalentMicros: ESTIMATE });
    // The id a bridged answer names is the job the ledger rows carry.
    const live = await bridged(t, model, 'delivered');
    await settled(t, live);
    const delivered = await post(server, t, 'anthropic', live.body, SUBMISSION_HOLD);
    expect(delivered.status).toBe(200);
    expect(idOf(delivered)).toBe(live.job.id);

    // The card's recorded cost is the same money the ledger holds for these turns.
    const card = await h.port.bridgeInsights.economics(t.principal, {
      from: new Date(Date.now() - 3_600_000),
      to: new Date(Date.now() + 60_000),
    });
    const compared = (await reconcile(userIds)).filter((c) => !forged.has(c.id));
    expect(card.turns).toBe(3);
    expect(card.paidMicros).toBe(
      (await reconcile([t.userId])).reduce((sum, job) => sum + job.ledger, 0),
    );
    const mine = compared.filter((c) => [small.id, cached.id, live.job.id].includes(c.id));
    expect(mine).toHaveLength(3);
    for (const job of compared) expect(job).toEqual({ ...job, ledger: job.settled });
  }, 90_000);
});
