import { computeCost, type BatchItemOutcome, type NormalizedUsage } from '@polyrouter/data-plane';
import type {
  BatchJobRow,
  PersistencePort,
  RequestLogInsertInput,
} from '@polyrouter/shared/server';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { BatchSettlement, itemRowId, snapshotOf } from './batch-settlement';

// zero-cost-unbilled-errors: every batch item row is written with an EXPLICIT `billed`
// marker — a new row is never NULL. add-batch-cache-pricing (design D7): a failed item
// is NOT billed only when its result positively reports a failure (`reportedFailed`,
// set by the adapter); a 2xx body polyrouter could not read, and a line in no
// recognised shape, stay billed at the per-item estimate. Billing is never read from
// `statusCode`.

const job = {
  id: 'job-1',
  ownerUserId: 'u1',
  agentId: 'a1',
  providerId: 'p1',
  modelId: 'm1',
  tierAssigned: null,
  providerKind: 'api_key',
  // The UPSTREAM wire protocol the items were sent in: cost prices a cache write by it.
  protocol: 'openai_compatible',
  itemCount: 4,
  estimatedInputTokens: 4000, // 1000 per item
  inputPriceSnapshot: 1,
  outputPriceSnapshot: 2,
  cacheReadPriceSnapshot: null,
  cacheWritePriceSnapshot: null,
  cacheWrite1hPriceSnapshot: null,
  priceVersionId: 'v1',
  priceSource: 'bundled',
  submittedAt: new Date('2026-10-28T00:00:00Z'),
} as unknown as BatchJobRow;

/** An Anthropic-protocol job whose snapshot carries all three batch cache rates. */
const cachedJob = {
  ...job,
  id: 'job-cached',
  protocol: 'anthropic_compatible',
  inputPriceSnapshot: 1,
  outputPriceSnapshot: 5,
  cacheReadPriceSnapshot: 0.05,
  cacheWritePriceSnapshot: 1.25,
  cacheWrite1hPriceSnapshot: 2,
} as unknown as BatchJobRow;

const okResponse = (usage?: NormalizedUsage) =>
  ({
    id: 'r',
    model: 'm',
    content: [],
    stopReason: 'stop',
    ...(usage !== undefined ? { usage } : {}),
  }) as const;

const success = (customId: string, usage?: NormalizedUsage): BatchItemOutcome => ({
  customId,
  ok: true,
  statusCode: 200,
  response: okResponse(usage),
});

/** A failed outcome as the adapters produce it. */
const failure = (
  customId: string,
  statusCode: number | null,
  kind: Extract<BatchItemOutcome, { ok: false }>['kind'],
  reportedFailed: boolean,
): BatchItemOutcome => ({ customId, ok: false, statusCode, kind, reportedFailed });

async function* stream(items: BatchItemOutcome[]): AsyncIterable<BatchItemOutcome> {
  for (const i of items) yield await Promise.resolve(i);
}

/** `landed` dedupes by id, like the real insert's `ON CONFLICT (id) DO NOTHING`, so a
 * replay reports zero new rows. */
function make(): {
  settlement: BatchSettlement;
  rows: RequestLogInsertInput[];
  metrics: ProxyMetrics;
  recordCost: jest.SpyInstance;
  recordBatchItem: jest.SpyInstance;
} {
  const rows: RequestLogInsertInput[] = [];
  const have = new Set<string>();
  const db = {
    requestLogs: {
      insertManyReturning: jest.fn((_p: unknown, chunk: RequestLogInsertInput[]) => {
        const fresh = chunk.filter((r) => !have.has(r.id));
        for (const r of fresh) have.add(r.id);
        rows.push(...fresh);
        return Promise.resolve({ insertedIds: fresh.map((r) => r.id) });
      }),
    },
  } as unknown as PersistencePort;
  const metrics = new ProxyMetrics();
  return {
    settlement: new BatchSettlement(db, metrics),
    rows,
    metrics,
    recordCost: jest.spyOn(metrics, 'recordCost'),
    recordBatchItem: jest.spyOn(metrics, 'recordBatchItem'),
  };
}

const SETTLED_AT = new Date('2026-10-28T00:10:00Z');
const rowOf = (
  rows: RequestLogInsertInput[],
  forJob: BatchJobRow,
  customId: string,
): RequestLogInsertInput => rows.find((r) => r.id === itemRowId(forJob.id, customId))!;

describe('BatchSettlement billed marker (zero-cost-unbilled-errors)', () => {
  it('writes billed=true on completed items and on failed items that report no failure, with costs unchanged', async () => {
    const { settlement, rows } = make();
    const outcomes: BatchItemOutcome[] = [
      // reported usage
      success('a', { inputTokens: 300, outputTokens: 100 }),
      // no usage: falls back to the per-item estimate (flagged), still billed
      success('b'),
      // answered 2xx but the body could not be read: the provider completed it
      failure('c', 200, 'upstream_rejected', false),
      // a line in no recognised shape (the index-last member: not only the first row is checked)
      failure('d', null, 'upstream_rejected', false),
    ];
    const out = await settlement.settle(job, stream(outcomes), SETTLED_AT, 'p');
    expect(out).toMatchObject({ seen: 4, completed: 2, failed: 2, inserted: 4 });
    expect(rows).toHaveLength(4);

    const snap = snapshotOf(job);
    const row = (customId: string): RequestLogInsertInput => rowOf(rows, job, customId);

    for (const r of rows) expect(r.billed).toBe(true); // never undefined / null / false

    // Costs exactly as before this change.
    expect(row('a').cost).toBe(
      computeCost({ inputTokens: 300, outputTokens: 100, estimated: false }, snap, job.protocol),
    );
    const estimate = { inputTokens: 1000, outputTokens: 0, estimated: true } as const;
    expect(row('b').cost).toBe(computeCost(estimate, snap, job.protocol));
    expect(row('c')).toMatchObject({ status: 'error', usageEstimated: true, inputTokens: 1000 });
    expect(row('c').cost).toBe(computeCost(estimate, snap, job.protocol));
    expect(row('c').cost).toBeGreaterThan(0); // a failure the provider did not report is NOT zero-costed
    expect(row('d').cost).toBe(computeCost(estimate, snap, job.protocol));
    expect(row('d').billed).toBe(true);
    // Settled cost is still the sum of the rows' costs.
    expect(out.settledCostMicros).toBe(
      rows.reduce((acc, r) => acc + Math.round((r.cost ?? 0) * 1_000_000), 0),
    );
  });
});

describe('BatchSettlement failed items (add-batch-cache-pricing D7)', () => {
  const estimate = { inputTokens: 1000, outputTokens: 0, estimated: true } as const;

  it('an Anthropic errored item is recorded not billed, keeping the estimate, the snapshot and its error', async () => {
    const { settlement, rows } = make();
    // The Anthropic adapter's `errored` mapping: no status, a positive failure report.
    await settlement.settle(
      cachedJob,
      stream([failure('e', null, 'unavailable', true)]),
      SETTLED_AT,
      'p',
    );
    const r = rowOf(rows, cachedJob, 'e');
    expect(r).toMatchObject({
      status: 'error',
      billed: false,
      cost: 0,
      usageEstimated: true,
      inputTokens: 1000,
      outputTokens: 0,
      errorKind: 'unavailable',
      errorStatus: null,
      // The job's snapshot, copied verbatim even onto a row that costs nothing.
      inputPriceSnapshot: 1,
      outputPriceSnapshot: 5,
      cacheReadPriceSnapshot: 0.05,
      cacheWritePriceSnapshot: 1.25,
      cacheWrite1hPriceSnapshot: 2,
      priceMode: 'batch',
      priceVersionId: 'v1',
      priceSource: 'bundled',
    });
  });

  it('an item response with a reported non-2xx status is not billed and records the status', async () => {
    const { settlement, rows } = make();
    await settlement.settle(job, stream([failure('s', 429, 'rate_limit', true)]), SETTLED_AT, 'p');
    expect(rowOf(rows, job, 's')).toMatchObject({
      billed: false,
      cost: 0,
      usageEstimated: true,
      errorKind: 'rate_limit',
      errorStatus: 429,
    });
  });

  it('an item answered 2xx whose body could not be read stays billed at the estimate', async () => {
    const { settlement, rows } = make();
    await settlement.settle(
      job,
      stream([failure('u', 200, 'upstream_rejected', false)]),
      SETTLED_AT,
      'p',
    );
    const r = rowOf(rows, job, 'u');
    expect(r).toMatchObject({
      status: 'error',
      billed: true,
      usageEstimated: true,
      inputTokens: 1000,
      errorKind: 'upstream_rejected',
      errorStatus: 200,
    });
    expect(r.cost).toBe(computeCost(estimate, snapshotOf(job), job.protocol));
    expect(r.cost).toBeGreaterThan(0);
  });

  it('a null-status outcome that reports no failure (an unrecognised shape) stays billed, while a null-status reported failure does not', async () => {
    const { settlement, rows } = make();
    // Both carry `statusCode: null`: only `reportedFailed` tells them apart.
    await settlement.settle(
      job,
      stream([
        failure('shape', null, 'upstream_rejected', false),
        failure('expired', null, 'upstream_rejected', true),
      ]),
      SETTLED_AT,
      'p',
    );
    expect(rowOf(rows, job, 'shape')).toMatchObject({ billed: true, errorStatus: null });
    expect(rowOf(rows, job, 'shape').cost).toBe(
      computeCost(estimate, snapshotOf(job), job.protocol),
    );
    expect(rowOf(rows, job, 'expired')).toMatchObject({
      billed: false,
      cost: 0,
      errorStatus: null,
    });
  });

  it('a not-billed item with no snapshot at all is still exactly zero', async () => {
    const { settlement, rows } = make();
    const unpriced = { ...job, inputPriceSnapshot: null, outputPriceSnapshot: null } as BatchJobRow;
    await settlement.settle(
      unpriced,
      stream([
        failure('x', null, 'unavailable', true),
        failure('y', 200, 'upstream_rejected', false),
      ]),
      SETTLED_AT,
      'p',
    );
    // `request_log_not_billed_consistent` demands a non-null zero for a not-billed row...
    expect(rowOf(rows, unpriced, 'x')).toMatchObject({ billed: false, cost: 0 });
    // ...while a billed item with no price is an honest null.
    expect(rowOf(rows, unpriced, 'y')).toMatchObject({ billed: true, cost: null });
  });

  it('the settled cost counts the not-billed item as zero', async () => {
    const { settlement, rows } = make();
    const out = await settlement.settle(
      cachedJob,
      stream([
        success('ok', { inputTokens: 200, outputTokens: 100 }),
        failure('err', null, 'unavailable', true),
        failure('unreadable', 200, 'upstream_rejected', false),
      ]),
      SETTLED_AT,
      'p',
    );
    const snap = snapshotOf(cachedJob);
    const completed = computeCost(
      { inputTokens: 200, outputTokens: 100, estimated: false },
      snap,
      cachedJob.protocol,
    )!;
    const unreadable = computeCost(
      { inputTokens: 1000, outputTokens: 0, estimated: true },
      snap,
      cachedJob.protocol,
    )!;
    expect(out).toMatchObject({ seen: 3, completed: 1, failed: 2 });
    expect(out.settledCostMicros).toBe(
      Math.round(completed * 1_000_000) + Math.round(unreadable * 1_000_000),
    );
    // And it is exactly the sum of the rows' costs, the errored row contributing zero.
    expect(rowOf(rows, cachedJob, 'err').cost).toBe(0);
    expect(out.settledCostMicros).toBe(
      rows.reduce((acc, r) => acc + Math.round((r.cost ?? 0) * 1_000_000), 0),
    );
  });
});

describe('BatchSettlement cached items (add-batch-cache-pricing D7, D5)', () => {
  it('prices a cached item with all three cache components and records the 1-hour columns', async () => {
    const { settlement, rows } = make();
    const usage: NormalizedUsage = {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 1000,
      cacheWriteTokens: 300,
      cacheWrite1hTokens: 100,
    };
    await settlement.settle(cachedJob, stream([success('c', usage)]), SETTLED_AT, 'p');
    const r = rowOf(rows, cachedJob, 'c');
    // 100 in @1, 50 out @5, 1000 read @0.05, 200 default-TTL write @1.25, 100 1-hour write @2.
    expect(r.cost).toBeCloseTo((100 * 1 + 50 * 5 + 1000 * 0.05 + 200 * 1.25 + 100 * 2) / 1e6, 12);
    expect(r.cost).toBe(
      computeCost({ ...usage, estimated: false }, snapshotOf(cachedJob), cachedJob.protocol),
    );
    expect(r).toMatchObject({
      billed: true,
      status: 'success',
      usageEstimated: false,
      cacheReadTokens: 1000,
      cacheWriteTokens: 300,
      cacheWrite1hTokens: 100,
      cacheReadPriceSnapshot: 0.05,
      cacheWritePriceSnapshot: 1.25,
      cacheWrite1hPriceSnapshot: 2,
    });
  });

  it('a 1-hour part with no 1-hour rate records a null cost, with the part and a null snapshot visible', async () => {
    const { settlement, rows } = make();
    const noOneHour = { ...cachedJob, cacheWrite1hPriceSnapshot: null } as BatchJobRow;
    await settlement.settle(
      noOneHour,
      stream([
        success('h', {
          inputTokens: 10,
          outputTokens: 5,
          cacheWriteTokens: 300,
          cacheWrite1hTokens: 100,
        }),
      ]),
      SETTLED_AT,
      'p',
    );
    expect(rowOf(rows, noOneHour, 'h')).toMatchObject({
      billed: true,
      cost: null,
      cacheWriteTokens: 300,
      cacheWrite1hTokens: 100,
      cacheWrite1hPriceSnapshot: null,
    });
  });

  it('records no 1-hour columns for an item reporting no TTL split', async () => {
    const { settlement, rows } = make();
    await settlement.settle(
      cachedJob,
      stream([success('p', { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 40 })]),
      SETTLED_AT,
      'p',
    );
    const r = rowOf(rows, cachedJob, 'p');
    expect(r.cacheWrite1hTokens).toBeNull();
    expect(r.cost).toBeCloseTo((10 * 1 + 5 * 5 + 40 * 1.25) / 1e6, 12);
  });

  describe('the OpenAI-protocol write rule keys on the job’s snapshotted protocol', () => {
    const usage: NormalizedUsage = {
      inputTokens: 100,
      outputTokens: 20,
      cacheWriteTokens: 500,
    };

    it('an openai_compatible job with no write snapshot prices 500 write tokens at the batch input rate', async () => {
      const { settlement, rows } = make();
      await settlement.settle(job, stream([success('w', usage)]), SETTLED_AT, 'p');
      const r = rowOf(rows, job, 'w');
      // 100 in @1 + 20 out @2 + 500 write @ the input rate of 1.
      expect(r.cost).toBeCloseTo((100 * 1 + 20 * 2 + 500 * 1) / 1e6, 12);
      // The job's null write snapshot is copied verbatim: no rate is synthesised.
      expect(r).toMatchObject({
        billed: true,
        cacheWriteTokens: 500,
        cacheWritePriceSnapshot: null,
        inputPriceSnapshot: 1,
      });
    });

    it('an anthropic_compatible job with the same usage and no write snapshot records a null cost', async () => {
      const { settlement, rows } = make();
      const antNoWrite = { ...job, id: 'job-ant', protocol: 'anthropic_compatible' } as BatchJobRow;
      await settlement.settle(antNoWrite, stream([success('w', usage)]), SETTLED_AT, 'p');
      expect(rowOf(rows, antNoWrite, 'w')).toMatchObject({
        billed: true,
        cost: null,
        cacheWriteTokens: 500,
        cacheWritePriceSnapshot: null,
      });
    });

    it('a write snapshot always wins over the input rate', async () => {
      const { settlement, rows } = make();
      const withWrite = { ...job, id: 'job-oai-w', cacheWritePriceSnapshot: 3 } as BatchJobRow;
      await settlement.settle(withWrite, stream([success('w', usage)]), SETTLED_AT, 'p');
      expect(rowOf(rows, withWrite, 'w').cost).toBeCloseTo((100 * 1 + 20 * 2 + 500 * 3) / 1e6, 12);
    });
  });
});

describe('BatchSettlement cost metrics (add-batch-cache-pricing D7)', () => {
  it('records the cost metrics once per landed row, the not-billed item as a zero, and not again on a replay', async () => {
    const { settlement, rows, recordCost, recordBatchItem } = make();
    const outcomes = (): BatchItemOutcome[] => [
      success('ok', { inputTokens: 200, outputTokens: 100 }),
      failure('err', null, 'unavailable', true),
      failure('unreadable', 200, 'upstream_rejected', false),
    ];
    const first = await settlement.settle(cachedJob, stream(outcomes()), SETTLED_AT, 'prov');
    expect(first.inserted).toBe(3);
    expect(recordBatchItem).toHaveBeenCalledTimes(3);
    expect(recordCost).toHaveBeenCalledTimes(3);
    const errorRow = rowOf(rows, cachedJob, 'err');
    // Each landed row's own recorded cost: the errored item's is the zero it was stored with.
    expect(recordCost.mock.calls.map((c) => c[2]).sort()).toEqual(
      rows.map((r) => r.cost ?? null).sort(),
    );
    expect(errorRow.cost).toBe(0);

    // A replay lands nothing, so nothing is counted again, and the totals are unchanged.
    const again = await settlement.settle(cachedJob, stream(outcomes()), SETTLED_AT, 'prov');
    expect(again.inserted).toBe(0);
    expect(again.settledCostMicros).toBe(first.settledCostMicros);
    expect(recordBatchItem).toHaveBeenCalledTimes(3);
    expect(recordCost).toHaveBeenCalledTimes(3);
    expect(rows).toHaveLength(3);
  });
});
