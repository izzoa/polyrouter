import { getAdapter } from '@polyrouter/data-plane';
import { resultLine } from './batch-object';
import { computeCost, type BatchItemOutcome, type NormalizedUsage } from '@polyrouter/data-plane';
import { DOCUMENTED_1H_WRITE_RULE } from '@polyrouter/shared';
import { DOCUMENTED_1H_WRITE_RULE as SERVER_RULE } from '@polyrouter/shared/server';
import type {
  BatchJobRow,
  PersistencePort,
  RequestLogInsertInput,
} from '@polyrouter/shared/server';
import { Logger } from '@nestjs/common';
import type { BridgeCacheItem, BridgeCacheMeter } from '../bridge/bridge-cache.meter';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { BatchSettlement, itemRowId, snapshotOf, syncSnapshotOf } from './batch-settlement';
import { bridgedCustomId } from './bridged-outcome';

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
  cacheWrite1hBasis: null,
  cacheWrite1hBasisUrl: null,
  priceVersionId: 'v1',
  priceSource: 'bundled',
  // No synchronous snapshot, as on a job from before the columns.
  syncInputPriceSnapshot: null,
  syncOutputPriceSnapshot: null,
  syncCacheReadPriceSnapshot: null,
  syncCacheWritePriceSnapshot: null,
  syncCacheWrite1hPriceSnapshot: null,
  syncPriceSource: null,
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
function make(cacheMeter?: BridgeCacheMeter): {
  settlement: BatchSettlement;
  rows: RequestLogInsertInput[];
  metrics: ProxyMetrics;
  recordCost: jest.SpyInstance;
  recordBatchItem: jest.SpyInstance;
  /** The writes settlement made to the job row itself (the echo mark's clearing). */
  jobUpdates: Array<{ id: string; patch: unknown }>;
} {
  const rows: RequestLogInsertInput[] = [];
  const have = new Set<string>();
  const jobUpdates: Array<{ id: string; patch: unknown }> = [];
  const db = {
    batchJobs: {
      update: jest.fn((_p: unknown, id: string, patch: unknown) => {
        jobUpdates.push({ id, patch });
        return Promise.resolve(null);
      }),
    },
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
    settlement: new BatchSettlement(db, metrics, cacheMeter),
    rows,
    metrics,
    recordCost: jest.spyOn(metrics, 'recordCost'),
    recordBatchItem: jest.spyOn(metrics, 'recordBatchItem'),
    jobUpdates,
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

describe("BatchSettlement copies the 1-hour rate's provenance (add-bridge-cache-policy D7)", () => {
  const computedJob = {
    ...cachedJob,
    id: 'job-computed',
    cacheWrite1hBasis: 'documented_rule',
    cacheWrite1hBasisUrl: DOCUMENTED_1H_WRITE_RULE.url,
  } as BatchJobRow;
  const outcomes = (): AsyncIterable<BatchItemOutcome> =>
    stream([
      success('ok', { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 300 }),
      failure('err', null, 'unavailable', true),
    ]);

  it('every item row carries the rate, basis and URL of its job, and a replay inserts nothing', async () => {
    const { settlement, rows } = make();
    await settlement.settle(computedJob, outcomes(), SETTLED_AT, 'p');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        cacheWrite1hPriceSnapshot: 2,
        cacheWrite1hBasis: 'documented_rule',
        cacheWrite1hBasisUrl: computedJob.cacheWrite1hBasisUrl,
      });
    }
    const replay = await settlement.settle(computedJob, outcomes(), SETTLED_AT, 'p');
    expect(replay.inserted).toBe(0);
    expect(rows).toHaveLength(2);
  });

  it('a job with no basis writes rows with none', async () => {
    const { settlement, rows } = make();
    await settlement.settle(cachedJob, outcomes(), SETTLED_AT, 'p');
    for (const row of rows) {
      expect(row.cacheWrite1hBasis).toBeNull();
      expect(row.cacheWrite1hBasisUrl).toBeNull();
    }
  });

  it('snapshotOf round-trips the basis', () => {
    expect(snapshotOf(computedJob)).toMatchObject({
      cacheWrite1hPricePer1m: 2,
      cacheWrite1hBasis: 'documented_rule',
    });
    expect(snapshotOf(cachedJob)?.cacheWrite1hBasis).toBeNull();
  });

  it('copies the URL the job recorded, whatever the rule says by the time it settles', async () => {
    const { settlement, rows } = make();
    const submitted = computedJob.cacheWrite1hBasisUrl;
    // The rule's page "moves" after submission: both entry points' constant, restored below.
    const rules = [DOCUMENTED_1H_WRITE_RULE, SERVER_RULE] as unknown as { url: string }[];
    const before = rules.map((rule) => rule.url);
    for (const rule of rules) rule.url = 'https://example.test/moved';
    try {
      await settlement.settle(computedJob, outcomes(), SETTLED_AT, 'p');
    } finally {
      rules.forEach((rule, i) => (rule.url = before[i]!));
    }
    for (const row of rows) expect(row.cacheWrite1hBasisUrl).toBe(submitted);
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

// add-batch-bridge task 6.4: a bridged job's item must echo its derived `custom_id`, whatever way
// its upstream id was adopted; until it does, nothing is settled, recorded or kept.
describe('BatchSettlement echo verification for a bridged job (add-batch-bridge task 6.4)', () => {
  const bridged = (over: Partial<BatchJobRow> = {}): BatchJobRow =>
    ({
      ...job,
      id: 'job-b',
      itemCount: 1,
      estimatedInputTokens: 100,
      origin: 'bridge',
      bridgeEchoUnverified: true,
      ...over,
    }) as unknown as BatchJobRow;
  const settleOf = (j: BatchJobRow, items: BatchItemOutcome[]) => {
    const rig = make();
    return {
      ...rig,
      run: () => rig.settlement.settle(j, stream(items), SETTLED_AT, 'Stub'),
    };
  };

  it('a verified echo settles the item and clears the unverified mark', async () => {
    const j = bridged();
    const { run, rows, jobUpdates } = settleOf(j, [
      success('pr-job-b', { inputTokens: 10, outputTokens: 4 }),
    ]);
    const out = await run();
    expect(out).toMatchObject({ completed: 1, failed: 0, inserted: 1, echoMismatch: false });
    expect(rows.map((r) => r.id)).toEqual([itemRowId('job-b', 'pr-job-b')]);
    expect(jobUpdates).toEqual([{ id: 'job-b', patch: { bridgeEchoUnverified: false } }]);
  });

  it('an echo that was already verified settles without touching the job row again', async () => {
    const { run, rows, jobUpdates } = settleOf(bridged({ bridgeEchoUnverified: false }), [
      success('pr-job-b', { inputTokens: 10, outputTokens: 4 }),
    ]);
    expect((await run()).echoMismatch).toBe(false);
    expect(rows).toHaveLength(1);
    expect(jobUpdates).toEqual([]);
  });

  it('a mismatched echo settles, records and counts nothing, and keeps the mark', async () => {
    const { run, rows, jobUpdates, recordCost, recordBatchItem } = settleOf(bridged(), [
      success('someone-elses-token', { inputTokens: 10, outputTokens: 4 }),
    ]);
    const out = await run();
    expect(out).toEqual({
      seen: 0,
      completed: 0,
      failed: 0,
      settledCostMicros: 0,
      syncEquivalentMicros: null,
      failedItemKind: null,
      inserted: 0,
      echoMismatch: true,
      withheld: null,
    });
    expect(rows).toEqual([]);
    expect(jobUpdates).toEqual([]);
    expect(recordCost).not.toHaveBeenCalled();
    expect(recordBatchItem).not.toHaveBeenCalled();
  });

  it('a stream that carries the right item and then a wrong one writes nothing at all', async () => {
    const { run, rows } = settleOf(bridged(), [
      success('pr-job-b', { inputTokens: 10, outputTokens: 4 }),
      success('a-second-line', { inputTokens: 1, outputTokens: 1 }),
    ]);
    expect((await run()).echoMismatch).toBe(true);
    // A bridged job inserts only at the end of its stream, after every line verified.
    expect(rows).toEqual([]);
  });

  it('an empty result stream verifies nothing: no item, no mismatch, the mark stays', async () => {
    const { run, rows, jobUpdates } = settleOf(bridged(), []);
    expect(await run()).toMatchObject({ seen: 0, echoMismatch: false });
    expect(rows).toEqual([]);
    expect(jobUpdates).toEqual([]);
  });

  it('a /v1/batches job keeps its client-authored custom_id and is never checked against a token', async () => {
    const api = { ...job, id: 'job-api', origin: 'api', itemCount: 1 } as unknown as BatchJobRow;
    const { run, rows } = settleOf(api, [
      success('my-own-id', { inputTokens: 1, outputTokens: 1 }),
    ]);
    expect((await run()).echoMismatch).toBe(false);
    expect(rows).toHaveLength(1);
  });
});

it('returns the reasoning count on Chat results and records only a reported finish reason', async () => {
  const { settlement, rows } = make();
  const usage = { inputTokens: 10, outputTokens: 4, reasoningTokens: 3 };
  const item: BatchItemOutcome = {
    ...success('cut', usage),
    ok: true,
    statusCode: 200,
    response: { ...okResponse(usage), stopReason: 'length' },
  };
  expect(resultLine(job, item, getAdapter('openai'))).toMatchObject({
    response: {
      body: {
        usage: {
          completion_tokens: 4,
          completion_tokens_details: { reasoning_tokens: 3 },
        },
      },
    },
  });
  await settlement.settle(
    job,
    stream([item, failure('failed', 429, 'rate_limit', true)]),
    SETTLED_AT,
    'p',
  );
  expect(rowOf(rows, job, 'cut')).toMatchObject({ finishReason: 'length', outputTokens: 4 });
  expect(rowOf(rows, job, 'failed')).toHaveProperty('finishReason', null);
});

describe('BatchSettlement rows of a bridged job (add-batch-bridge task 11.1, design D15)', () => {
  const usage: NormalizedUsage = { inputTokens: 100, outputTokens: 20, cacheWriteTokens: 500 };
  const bridgedJob = (over: Partial<BatchJobRow> = {}): BatchJobRow =>
    ({
      ...job,
      id: 'job-br',
      itemCount: 1,
      estimatedInputTokens: 100,
      origin: 'bridge',
      tierAssigned: 'batch',
      bridgeEchoUnverified: false,
      ...over,
    }) as unknown as BatchJobRow;

  it('a settled bridged item reads "explicit tier <key> batch bridge", decision explicit, with no walk trail', async () => {
    const { settlement, rows } = make();
    const j = bridgedJob();
    await settlement.settle(j, stream([success('pr-job-br', usage)]), SETTLED_AT, 'p');
    const r = rowOf(rows, j, 'pr-job-br');
    expect(r).toMatchObject({
      routingReason: 'explicit tier batch batch bridge',
      decisionLayer: 'explicit',
      priceMode: 'batch',
      batchId: 'job-br',
      finishReason: 'stop',
    });
    expect(r).not.toHaveProperty('attemptFailures');
    expect(r).not.toHaveProperty('routeLegs');
    expect(r).not.toHaveProperty('committedMs');
  });

  it('a /v1/batches item keeps its plain " batch" fragment', async () => {
    const { settlement, rows } = make();
    const api = { ...job, id: 'job-plain', origin: 'api', tierAssigned: 'nightly' } as BatchJobRow;
    await settlement.settle(api, stream([success('x', usage)]), SETTLED_AT, 'p');
    expect(rowOf(rows, api, 'x').routingReason).toBe('explicit tier nightly batch');
  });

  it('prices a bridged OpenAI-protocol cache write with no write rate at the input rate (U7)', async () => {
    const { settlement, rows } = make();
    const j = bridgedJob({ protocol: 'openai_compatible' } as Partial<BatchJobRow>);
    await settlement.settle(j, stream([success('pr-job-br', usage)]), SETTLED_AT, 'p');
    expect(rowOf(rows, j, 'pr-job-br').cost).toBeCloseTo((100 * 1 + 20 * 2 + 500 * 1) / 1e6, 12);
  });

  it('leaves a bridged Anthropic-protocol cache write with no write rate an unknown cost (U7)', async () => {
    const { settlement, rows } = make();
    const j = bridgedJob({ protocol: 'anthropic_compatible' } as Partial<BatchJobRow>);
    await settlement.settle(j, stream([success('pr-job-br', usage)]), SETTLED_AT, 'p');
    expect(rowOf(rows, j, 'pr-job-br')).toMatchObject({ billed: true, cost: null });
  });
});

// add-bridge-fallback D10: a bridged attempt is one member of its turn. A failed item the walk
// goes on past writes no row yet; the job row is what records it until the turn ends.
describe('BatchSettlement inside a walked turn (add-bridge-fallback)', () => {
  const attempt = (n: number): BatchJobRow =>
    ({
      ...job,
      origin: 'bridge',
      tierAssigned: 'night',
      itemCount: 1,
      estimatedInputTokens: 1000,
      bridgeEchoUnverified: false,
      bridgeTurnId: 'job-first',
      bridgeAttempt: n,
    }) as unknown as BatchJobRow;
  const own = bridgedCustomId(job.id);

  it('withholds the row of a failed item the walk goes on past, and still answers its counts, kind and cost', async () => {
    const { settlement, rows, recordCost, recordBatchItem } = make();
    const walkContinues = jest.fn(() => Promise.resolve(true));
    const out = await settlement.settle(
      attempt(1),
      // A failed item whose result does not report the failure: billed at the estimate.
      stream([failure(own, 200, 'upstream_rejected', false)]),
      SETTLED_AT,
      'p',
      { walkContinues },
    );
    expect(walkContinues).toHaveBeenCalledTimes(1);
    expect(walkContinues).toHaveBeenCalledWith('upstream_rejected');
    expect(rows).toEqual([]);
    expect(recordCost).not.toHaveBeenCalled();
    expect(recordBatchItem).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      completed: 0,
      failed: 1,
      failedItemKind: 'upstream_rejected',
      settledCostMicros: 1000,
      inserted: 0,
    });
    expect(out.withheld).toMatchObject({ id: itemRowId(job.id, own), status: 'error' });

    // A reported failure is not billed: the job row's cost says so.
    const reported = await make().settlement.settle(
      attempt(1),
      stream([failure(own, 429, 'rate_limit', true)]),
      SETTLED_AT,
      'p',
      { walkContinues },
    );
    expect(reported.settledCostMicros).toBe(0);
    expect(reported.withheld).toMatchObject({ billed: false, cost: 0 });
  });

  it('inserts the batch-bridge row of a failed item the walk does not go on past', async () => {
    const { settlement, rows } = make();
    const out = await settlement.settle(
      attempt(1),
      stream([failure(own, 400, 'bad_request', true)]),
      SETTLED_AT,
      'p',
      { walkContinues: () => Promise.resolve(false) },
    );
    expect(out.withheld).toBeNull();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'error',
      errorKind: 'bad_request',
      routingReason: 'explicit tier night batch bridge',
    });
  });

  it('always inserts a successful item, without asking about the walk', async () => {
    const { settlement, rows } = make();
    const walkContinues = jest.fn(() => Promise.resolve(true));
    const out = await settlement.settle(attempt(1), stream([success(own)]), SETTLED_AT, 'p', {
      walkContinues,
    });
    expect(walkContinues).not.toHaveBeenCalled();
    expect(out.withheld).toBeNull();
    expect(rows.map((r) => r.status)).toEqual(['success']);
  });

  it("records a later attempt's success as fallback with the turn's fields, and a first attempt's without them", async () => {
    const fields = {
      attemptFailures: [
        {
          index: 0,
          providerId: 'p0',
          model: 'm0',
          kind: 'rate_limit' as const,
          dispatched: true,
        },
      ],
      routingReason: 'explicit tier night batch bridge; fell back after: rate_limit@m0',
      durationMs: 7_200_000,
    };
    const turnParent = jest.fn(() => Promise.resolve(fields));
    const { settlement, rows } = make();
    await settlement.settle(attempt(2), stream([success(own)]), SETTLED_AT, 'p', { turnParent });
    expect(rows[0]).toMatchObject({ status: 'fallback', ...fields });

    const first = make();
    await first.settlement.settle(attempt(1), stream([success(own)]), SETTLED_AT, 'p', {
      turnParent,
    });
    expect(first.rows[0]).toMatchObject({ status: 'success' });
    expect(first.rows[0]!.attemptFailures).toBeUndefined();
    expect(turnParent).toHaveBeenCalledTimes(1);
  });

  it('never asks about the walk for a /v1/batches job', async () => {
    const { settlement, rows } = make();
    const walkContinues = jest.fn(() => Promise.resolve(true));
    await settlement.settle(job, stream([failure('a', 429, 'rate_limit', true)]), SETTLED_AT, 'p', {
      walkContinues,
    });
    expect(walkContinues).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });
});

// add-bridge-cache-policy task 10.2 (design D11, D15): settlement meters a landed bridged item
// once, raising the token series in process, and never waits on or fails with the meter.
describe('BatchSettlement cache metering (add-bridge-cache-policy)', () => {
  const usage: NormalizedUsage = {
    inputTokens: 500,
    outputTokens: 20,
    cacheReadTokens: 8_000,
    cacheWriteTokens: 3_000,
    cacheWrite1hTokens: 2_000,
  };
  const metered = (over: Record<string, unknown> = {}): BatchJobRow =>
    ({
      ...cachedJob,
      id: 'job-cm',
      itemCount: 1,
      origin: 'bridge',
      tierAssigned: 'night',
      bridgeEchoUnverified: false,
      bridgeAttempt: 1,
      cacheTtl: '1h',
      ...over,
    }) as unknown as BatchJobRow;
  const own = bridgedCustomId('job-cm');

  const rig = (record = jest.fn((_item: BridgeCacheItem) => Promise.resolve(null))) => ({
    record,
    ...make({ record } as unknown as BridgeCacheMeter),
  });

  /** The token series by kind, as the endpoint exposes it; an unraised kind is absent. */
  const series = async (metrics: ProxyMetrics): Promise<Record<string, number>> =>
    Object.fromEntries(
      (await metrics.metricsText()).split('\n').flatMap((line) => {
        const found = /^polyrouter_bridge_cache_tokens_total\{kind="(\w+)"\} (\d+)$/.exec(line);
        return found === null ? [] : [[found[1]!, Number(found[2])] as const];
      }),
    );

  // "Landed items' tokens are counted by kind".
  it("meters a landed success once and raises the four kinds by exactly the row's amounts", async () => {
    const { settlement, metrics, record, rows } = rig();
    const j = metered();
    await settlement.settle(j, stream([success(own, usage)]), SETTLED_AT, 'p');
    expect(rows).toHaveLength(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toEqual({
      owner: 'u1',
      agentId: 'a1',
      modelId: 'm1',
      ttl: '1h',
      settledAt: SETTLED_AT,
      submittedAt: j.submittedAt,
      fresh: 500,
      read: 8_000,
      write5m: 1_000,
      write1h: 2_000,
      reported: true,
      tierKey: 'night',
      batchInputPricePer1m: 1,
      batchCacheReadPricePer1m: 0.05,
    });
    expect(await series(metrics)).toEqual({
      fresh: 500,
      read: 8_000,
      write_5m: 1_000,
      write_1h: 2_000,
    });
  });

  it('meters a success served by a fallback attempt too, and a job that carried no TTL as `none`', async () => {
    const { settlement, record, rows } = rig();
    await settlement.settle(
      metered({ bridgeAttempt: 2, cacheTtl: null }),
      stream([success(own, usage)]),
      SETTLED_AT,
      'p',
    );
    expect(rows[0]!.status).toBe('fallback');
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toMatchObject({ ttl: 'none' });
  });

  // "A replayed settlement never counts twice".
  it('meters nothing and raises nothing when a replayed row does not land', async () => {
    const { settlement, metrics, record } = rig();
    await settlement.settle(metered(), stream([success(own, usage)]), SETTLED_AT, 'p');
    const before = await series(metrics);
    const again = await settlement.settle(
      metered(),
      stream([success(own, usage)]),
      SETTLED_AT,
      'p',
    );
    expect(again.inserted).toBe(0);
    expect(record).toHaveBeenCalledTimes(1);
    expect(await series(metrics)).toEqual(before);
  });

  // "An item that reported no cache figure is not counted as a miss" (the failed and
  // estimated half).
  it.each<[string, BatchJobRow, BatchItemOutcome]>([
    ['a failed item', metered(), failure(own, 429, 'rate_limit', true)],
    ['an estimated-usage item', metered(), success(own)],
    ['a /v1/batches item', metered({ origin: 'api' }), success(own, usage)],
  ])('meters nothing for %s', async (_label, j, outcome) => {
    const { settlement, metrics, record, rows } = rig();
    await settlement.settle(j, stream([outcome]), SETTLED_AT, 'p');
    expect(rows).toHaveLength(1);
    expect(record).not.toHaveBeenCalled();
    expect(await series(metrics)).toEqual({});
  });

  // "A Redis fault skips the count and never reaches settlement".
  it('settles the same when the meter rejects, and logs only the error class', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const record = jest.fn((_item: BridgeCacheItem) =>
        Promise.reject(new TypeError('redis://user:s3cret@host refused')),
      ) as unknown as jest.Mock<Promise<null>, [BridgeCacheItem]>;
      const { settlement, metrics } = rig(record);
      const out = await settlement.settle(
        metered(),
        stream([success(own, usage)]),
        SETTLED_AT,
        'p',
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(out).toMatchObject({ completed: 1, failed: 0, inserted: 1 });
      expect(await series(metrics)).toMatchObject({ fresh: 500, read: 8_000 });
      expect(warn.mock.calls.flat()).toEqual(['batch job-cm: cache meter failed (TypeError)']);
    } finally {
      warn.mockRestore();
    }
  });

  it('counts an item that reported no cache figure as input, and tells the meter it reported none', async () => {
    const { settlement, metrics, record } = rig();
    await settlement.settle(
      metered(),
      stream([success(own, { inputTokens: 700, outputTokens: 3 })]),
      SETTLED_AT,
      'p',
    );
    expect(await series(metrics)).toEqual({ fresh: 700 });
    expect(record.mock.calls[0]![0]).toMatchObject({
      fresh: 700,
      read: 0,
      write5m: 0,
      write1h: 0,
      reported: false,
    });
  });
});

// add-bridge-dashboard design D5: beside each completed item's cost, the same usage priced at
// the job's synchronous snapshot, through the same function. Never added to a cost.
describe('BatchSettlement synchronous-equivalent estimate (add-bridge-dashboard)', () => {
  /** The spec's worked example: batch rates of half the synchronous ones. */
  const priced = (over: Record<string, unknown> = {}): BatchJobRow =>
    ({
      ...job,
      id: 'job-sync',
      protocol: 'anthropic_compatible',
      inputPriceSnapshot: 1.5,
      outputPriceSnapshot: 7.5,
      cacheReadPriceSnapshot: 0.15,
      cacheWritePriceSnapshot: 1.875,
      syncInputPriceSnapshot: 3,
      syncOutputPriceSnapshot: 15,
      syncCacheReadPriceSnapshot: 0.3,
      syncCacheWritePriceSnapshot: 3.75,
      syncPriceSource: 'bundled',
      ...over,
    }) as unknown as BatchJobRow;
  const CACHED: NormalizedUsage = {
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 10_000,
    cacheWriteTokens: 2000,
  };
  const settleOf = async (forJob: BatchJobRow, outcomes: BatchItemOutcome[]) => {
    const rig = make();
    const out = await rig.settlement.settle(forJob, stream(outcomes), SETTLED_AT, 'p');
    return { out, ...rig };
  };
  const rowsSum = (rows: RequestLogInsertInput[]): number =>
    rows.reduce((acc, r) => acc + Math.round((r.cost ?? 0) * 1_000_000), 0);

  it('prices a cached item at the synchronous snapshot, beside a cost it leaves alone', async () => {
    const forJob = priced();
    const { out, rows, recordCost } = await settleOf(forJob, [success('c', CACHED)]);
    expect(rows[0]!.cost).toBeCloseTo(0.00825, 12);
    expect(out.settledCostMicros).toBe(8_250);
    expect(out.syncEquivalentMicros).toBe(16_500);
    // The same function and the same cache-write rule, at the other snapshot.
    expect(out.syncEquivalentMicros).toBe(
      Math.round(
        computeCost({ ...CACHED, estimated: false }, syncSnapshotOf(forJob), forJob.protocol)! *
          1_000_000,
      ),
    );
    // The row and the cost metrics carry the batch figures only.
    expect(rows[0]).toMatchObject({ inputPriceSnapshot: 1.5, cacheWritePriceSnapshot: 1.875 });
    expect(Object.keys(rows[0]!).filter((k) => /sync/i.test(k))).toEqual([]);
    expect(recordCost.mock.calls.map((c) => c[2])).toEqual([rows[0]!.cost]);
  });

  it('rebuilds the synchronous snapshot from the six columns, with no computed rate', () => {
    expect(
      syncSnapshotOf(priced({ syncCacheWrite1hPriceSnapshot: 6, syncPriceSource: 'manual' })),
    ).toStrictEqual({
      priceVersionId: null,
      modelKey: null,
      inputPricePer1m: 3,
      outputPricePer1m: 15,
      cacheReadPricePer1m: 0.3,
      cacheWritePricePer1m: 3.75,
      cacheWrite1hPricePer1m: 6,
      cacheWrite1hBasis: null,
      isFree: false,
      source: 'manual',
      validFrom: null,
      mode: 'sync',
    });
    expect(syncSnapshotOf(job)).toBeNull();
    expect(syncSnapshotOf(priced({ syncOutputPriceSnapshot: null }))).toBeNull();
    expect(
      syncSnapshotOf(priced({ syncInputPriceSnapshot: 0, syncOutputPriceSnapshot: 0 }))?.isFree,
    ).toBe(true);
  });

  it.each([
    [
      'no synchronous snapshot',
      {
        syncInputPriceSnapshot: null,
        syncOutputPriceSnapshot: null,
        syncPriceSource: null,
      },
      success('u', CACHED),
    ],
    [
      'cache tokens with no synchronous cache rate',
      { syncCacheReadPriceSnapshot: null },
      success('u', CACHED),
    ],
    ['a null batch cost', { cacheReadPriceSnapshot: null }, success('u', CACHED)],
    ['estimated usage', {}, success('u')],
  ] as [string, Record<string, unknown>, BatchItemOutcome][])(
    'leaves the estimate unknown for %s: never zero, and the cost as it was',
    async (_label, over, outcome) => {
      const { out, rows } = await settleOf(priced(over), [outcome]);
      expect(out.completed).toBe(1);
      expect(out.syncEquivalentMicros).toBeNull();
      expect(out.settledCostMicros).toBe(rowsSum(rows));
    },
  );

  it('is never a partial sum: one item that cannot be compared makes the whole job unknown', async () => {
    for (const outcomes of [
      [success('priced', { inputTokens: 100, outputTokens: 10 }), success('estimated')],
      [success('estimated'), success('priced', { inputTokens: 100, outputTokens: 10 })],
    ]) {
      const { out } = await settleOf(priced(), outcomes);
      expect(out.syncEquivalentMicros).toBeNull();
    }
  });

  it.each([
    ['no item at all', []],
    ['only a failure the provider reported', [failure('f', 429, 'rate_limit', true)]],
    ['only a failure billed at the estimate', [failure('f', 200, 'upstream_rejected', false)]],
  ] as [string, BatchItemOutcome[]][])('has no estimate with %s', async (_label, outcomes) => {
    const { out } = await settleOf(priced(), outcomes);
    expect(out.completed).toBe(0);
    expect(out.syncEquivalentMicros).toBeNull();
  });

  it('covers the completed items only, while the cost still includes a billed failure', async () => {
    const usage: NormalizedUsage = { inputTokens: 1000, outputTokens: 200 };
    const { out, rows } = await settleOf(priced(), [
      success('a', usage),
      success('b', usage),
      failure('unreadable', 200, 'upstream_rejected', false),
    ]);
    expect(out).toMatchObject({ completed: 2, failed: 1 });
    // Each completed item: 1000 x 3 + 200 x 15.
    expect(out.syncEquivalentMicros).toBe(2 * 6_000);
    // 2 x (1000 x 1.5 + 200 x 7.5), plus the failure at its 1000-token input estimate.
    expect(out.settledCostMicros).toBe(2 * 3_000 + 1_500);
    expect(out.settledCostMicros).toBe(rowsSum(rows));
  });

  it('prices an OpenAI-protocol write with no write rate at the input rate on both sides', async () => {
    const forJob = priced({
      protocol: 'openai_compatible',
      cacheWritePriceSnapshot: null,
      syncCacheWritePriceSnapshot: null,
    });
    const { out } = await settleOf(forJob, [
      success('w', { inputTokens: 100, outputTokens: 20, cacheWriteTokens: 500 }),
    ]);
    expect(out.settledCostMicros).toBe(100 * 1.5 + 20 * 7.5 + 500 * 1.5);
    expect(out.syncEquivalentMicros).toBe(100 * 3 + 20 * 15 + 500 * 3);
  });

  it('has no estimate when a bridged batch is not the job’s own', async () => {
    const stranger = priced({
      origin: 'bridge',
      itemCount: 1,
      bridgeEchoUnverified: false,
    });
    const { out } = await settleOf(stranger, [success('someone-elses', CACHED)]);
    expect(out).toMatchObject({ echoMismatch: true, syncEquivalentMicros: null });
  });
});
