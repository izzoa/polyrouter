import { computeCost, type BatchItemOutcome } from '@polyrouter/data-plane';
import {
  userPrincipal,
  type BatchJobRow,
  type PersistencePort,
  type Principal,
  type RequestAttemptInsertInput,
  type RequestLogInsertInput,
} from '@polyrouter/shared/server';
import type { ProxyMetrics } from '../observability/proxy-metrics';
import type { TurnEndEffects, EndedTurn } from '../bridge/turn-end';
import { BatchPoller } from './batch.poller';
import { BatchSettlement, itemRowId, snapshotOf } from './batch-settlement';
import { bridgedCustomId, bridgedOutcomeOf } from './bridged-outcome';
import {
  attemptBilled,
  attemptKindOf,
  billedEstimateMicros,
  buildTurnTrail,
  ledgerRowId,
  ledgerRowsOf,
  recordBridgedTurn,
  turnDurationMs,
  turnParentFields,
  turnReasonSuffix,
} from './bridged-turn';

// add-bridge-fallback tasks 8.1 and 8.2 (design D10): what a bridged turn records, built from its
// attempts' own job rows, and the single write of it at the turn's end.

const SUBMITTED = new Date('2026-12-01T00:00:00Z');
const at = (minutes: number): Date => new Date(SUBMITTED.getTime() + minutes * 60_000);
const PRINCIPAL: Principal = userPrincipal('u1');

const attempt = (n: number, over: Partial<BatchJobRow> = {}): BatchJobRow =>
  ({
    id: `job-${String(n)}`,
    ownerUserId: 'u1',
    agentId: 'a1',
    providerId: `p${String(n)}`,
    modelId: `m${String(n)}`,
    tierAssigned: 'night',
    providerKind: 'api_key',
    protocol: 'openai_compatible',
    origin: 'bridge',
    status: 'completed',
    errorKind: null,
    upstreamBatchId: `up-${String(n)}`,
    cancelRequested: false,
    itemCount: 1,
    completedCount: 0,
    failedCount: 0,
    estimatedInputTokens: 2_000,
    settledCostMicros: 0,
    inputPriceSnapshot: n,
    outputPriceSnapshot: 2 * n,
    cacheReadPriceSnapshot: null,
    cacheWritePriceSnapshot: null,
    cacheWrite1hPriceSnapshot: null,
    cacheWrite1hBasis: null,
    cacheWrite1hBasisUrl: null,
    priceVersionId: `v${String(n)}`,
    priceSource: 'bundled',
    submittedAt: at((n - 1) * 60),
    terminalAt: at((n - 1) * 60 + 30),
    bridgeTurnId: 'job-1',
    bridgeAttempt: n,
    bridgeEntryPosition: n - 1,
    bridgeDeadlineAt: null,
    bridgeHopDueAt: null,
    bridgeClosedAt: null,
    resultsExpireAt: null,
    bridgeEchoUnverified: false,
    ...over,
  }) as unknown as BatchJobRow;

/** Attempt 1 failed `rate_limit` (not billed), attempt 2 expired, attempt 3 the final one. */
const threeAttempts = (final: Partial<BatchJobRow> = {}): BatchJobRow[] => [
  attempt(1, { failedCount: 1, errorKind: 'rate_limit' }),
  attempt(2, { status: 'expired' }),
  attempt(3, final),
];

const MODEL_NAMES = new Map([
  ['m1', 'model-a'],
  ['m2', 'model-b'],
  ['m3', 'model-c'],
]);

/** The turn's store: its attempts, its models and both ledgers with their insert-once rules. */
function store(attempts: BatchJobRow[], opts: { gone?: string[]; parentFails?: boolean } = {}) {
  const logs: RequestLogInsertInput[] = [];
  const ledger: RequestAttemptInsertInput[] = [];
  const writes: string[] = [];
  const reads: string[] = [];
  const db = {
    bridge: {
      listTurn: jest.fn((_p: Principal, turnId: string) => {
        reads.push(`listTurn:${turnId}`);
        return Promise.resolve(attempts);
      }),
    },
    models: {
      findById: jest.fn((p: Principal, id: string) => {
        reads.push(`model:${id}:${p.kind === 'user' ? p.userId : ''}`);
        return Promise.resolve(
          opts.gone?.includes(id) === true
            ? null
            : { id, externalModelId: MODEL_NAMES.get(id) ?? id },
        );
      }),
    },
    requestLogs: {
      insertManyReturning: jest.fn((_p: Principal, rows: RequestLogInsertInput[]) => {
        if (opts.parentFails === true) return Promise.reject(new Error('db down'));
        const fresh = rows.filter((row) => !logs.some((have) => have.id === row.id));
        logs.push(...fresh);
        writes.push(...fresh.map(() => 'parent'));
        return Promise.resolve({ insertedIds: fresh.map((row) => row.id) });
      }),
    },
    requestAttempts: {
      // The real accessor is `ON CONFLICT (id) DO NOTHING`; the e2e proves it.
      insertMany: jest.fn((_p: Principal, rows: RequestAttemptInsertInput[]) => {
        const fresh = rows.filter((row) => !ledger.some((have) => have.id === row.id));
        ledger.push(...fresh);
        writes.push(...fresh.map(() => 'ledger'));
        return Promise.resolve();
      }),
    },
  } as unknown as PersistencePort;
  return { db, logs, ledger, writes, reads };
}

const parentIdOf = (jobId: string): string => itemRowId(jobId, bridgedCustomId(jobId));

async function* results(
  ...items: BatchItemOutcome[]
): AsyncGenerator<BatchItemOutcome, void, void> {
  await Promise.resolve();
  yield* items;
}

const okItem = (jobId: string): BatchItemOutcome =>
  ({
    customId: bridgedCustomId(jobId),
    ok: true,
    statusCode: 200,
    response: { usage: { inputTokens: 5, outputTokens: 3 } },
  }) as unknown as BatchItemOutcome;

const settlementOver = (db: PersistencePort): BatchSettlement =>
  new BatchSettlement(db, {
    recordBatchItem: () => undefined,
    recordCost: () => undefined,
    recordBridgeCacheTokens: () => undefined,
  } as unknown as ProxyMetrics);

describe("a turn's trail, reason and wall time (add-bridge-fallback D10)", () => {
  it('a turn served by its third attempt records fallback with the two earlier attempts', async () => {
    const attempts = threeAttempts();
    const r = store(attempts);
    const final = attempts[2]!;
    const endedAt = at(150);
    await settlementOver(r.db).settle(final, results(okItem(final.id)), endedAt, 'prov', {
      turnParent: () => turnParentFields(r.db, final, endedAt),
    });
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toMatchObject({
      id: parentIdOf('job-3'),
      status: 'fallback',
      batchId: 'job-3',
      providerId: 'p3',
      modelId: 'm3',
      priceMode: 'batch',
      routingReason:
        'explicit tier night batch bridge; fell back after: rate_limit@model-a, expired@model-b',
      attemptFailures: [
        { index: 0, providerId: 'p1', model: 'model-a', kind: 'rate_limit', dispatched: true },
        { index: 1, providerId: 'p2', model: 'model-b', kind: 'expired', dispatched: true },
      ],
      // From attempt 1's submission to the final attempt's end, not from its own submission.
      durationMs: 150 * 60_000,
    });
    // Resolved under the row owner's principal.
    expect(r.reads).toEqual(['listTurn:job-1', 'model:m1:u1', 'model:m2:u1']);
    expect(r.logs[0]).not.toHaveProperty('routeLegs');
    expect(r.logs[0]).not.toHaveProperty('committedMs');
  });

  it('a first-attempt success keeps a null trail, the plain reason and its own duration', async () => {
    const only = attempt(1);
    const r = store([only]);
    const turnParent = jest.fn(() => turnParentFields(r.db, only, at(30)));
    await settlementOver(r.db).settle(only, results(okItem(only.id)), at(30), 'prov', {
      turnParent,
    });
    expect(turnParent).not.toHaveBeenCalled();
    expect(r.logs[0]).toMatchObject({
      status: 'success',
      routingReason: 'explicit tier night batch bridge',
      durationMs: 30 * 60_000,
    });
    expect(r.logs[0]!.attemptFailures).toBeUndefined();
    await recordBridgedTurn(r.db, only, { source: 'settlement' });
    // A single-attempt turn writes what it always did: no turn read, no ledger row.
    expect(r.reads).toEqual([]);
    expect(r.ledger).toEqual([]);
    expect(r.logs).toHaveLength(1);
  });

  it('reads a model row that is gone as `unknown`', () => {
    const trail = buildTurnTrail(threeAttempts(), new Map([['m2', 'model-b']]));
    expect(trail.map((e) => e.model)).toEqual(['unknown', 'model-b']);
    expect(turnReasonSuffix(trail)).toBe('; fell back after: rate_limit@unknown, expired@model-b');
    expect(turnReasonSuffix([])).toBe('');
  });

  it('holds only identifiers and fixed vocabulary, never a message or a terminal marker', () => {
    const attempts = [
      attempt(1, { status: 'cancelled', errorKind: 'bridge_deadline' }),
      attempt(2, { status: 'failed', errorKind: 'provider_missing' }),
      attempt(3, { status: 'failed', errorKind: 'submit_lost' }),
      attempt(4, { status: 'failed' }),
      attempt(5),
    ];
    const trail = buildTurnTrail(attempts, MODEL_NAMES);
    expect(trail.map((e) => e.kind)).toEqual([
      'bridge_deadline',
      'provider_missing',
      'submit_lost',
      // An upstream `failed` that records no kind of its own.
      'upstream_rejected',
    ]);
    for (const entry of trail) {
      expect(Object.keys(entry).sort()).toEqual(
        ['dispatched', 'index', 'kind', 'model', 'providerId'].sort(),
      );
      expect(entry.dispatched).toBe(true);
    }
    expect(trail.map((e) => e.index)).toEqual([0, 1, 2, 3]);
    // A job that has not ended names no kind of the not-ended sort.
    expect(attemptKindOf(attempt(1, { errorKind: 'upstream_status_unknown' }))).toBe(
      'upstream_rejected',
    );
  });

  it("measures the turn's wall time, never below zero", () => {
    expect(turnDurationMs(at(0), at(150))).toBe(150 * 60_000);
    expect(turnDurationMs(at(10), at(0))).toBe(0);
  });
});

describe("a turn's ledger rows (add-bridge-fallback D10)", () => {
  const missing = (): BatchJobRow => {
    const row = attempt(1, { status: 'failed', errorKind: 'provider_missing' });
    // What the lane records for an attempt it leaves: the billed estimate, in micro-USD.
    return { ...row, settledCostMicros: billedEstimateMicros(row, true) };
  };

  it('writes a billed earlier attempt at its own snapshot, dated when IT ended', () => {
    const first = missing();
    const rows = ledgerRowsOf([first, attempt(2, { status: 'expired' }), attempt(3)]);
    expect(rows).toEqual([
      {
        id: ledgerRowId('job-1'),
        requestLogId: parentIdOf('job-3'),
        attemptIndex: 0,
        tierKey: 'night',
        providerId: 'p1',
        modelId: 'm1',
        inputTokens: 2_000,
        outputTokens: 0,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        cacheWrite1hTokens: null,
        inputPriceSnapshot: 1,
        outputPriceSnapshot: 2,
        cacheReadPriceSnapshot: null,
        cacheWritePriceSnapshot: null,
        cacheWrite1hPriceSnapshot: null,
        cacheWrite1hBasis: null,
        cacheWrite1hBasisUrl: null,
        priceVersionId: 'v1',
        priceSource: 'bundled',
        providerKind: 'api_key',
        usageEstimated: true,
        // 2 000 tokens at attempt 1's own $1 per million, not the final attempt's $3.
        cost: 0.002,
        status: 'error',
        createdAt: at(30),
      },
    ]);
    expect(rows[0]!.cost).toBe(
      computeCost(
        { inputTokens: 2_000, outputTokens: 0, estimated: true },
        snapshotOf(first),
        first.protocol,
      ),
    );
    // No price source can reach a recorded cost: the builder takes the rows and nothing else.
    expect(ledgerRowsOf).toHaveLength(1);
  });

  it("copies each earlier attempt's own 1-hour rate, basis and URL (add-bridge-cache-policy)", () => {
    // Both earlier attempts are billed (a recorded cost), so both get a ledger row.
    const attempts = [
      attempt(1, {
        status: 'expired',
        settledCostMicros: 1,
        cacheWrite1hPriceSnapshot: 2,
        cacheWrite1hBasis: 'documented_rule',
        cacheWrite1hBasisUrl: 'https://example.test/rule',
      }),
      attempt(2, { status: 'expired', settledCostMicros: 1, cacheWrite1hPriceSnapshot: 3 }),
      attempt(3),
    ];
    expect(
      ledgerRowsOf(attempts).map((row) => [
        row.cacheWrite1hPriceSnapshot,
        row.cacheWrite1hBasis,
        row.cacheWrite1hBasisUrl,
      ]),
    ).toEqual([
      [2, 'documented_rule', 'https://example.test/rule'],
      [3, null, null],
    ]);
  });

  it('leaves an unbilled attempt as its trail entry alone', () => {
    const attempts = [
      attempt(1, { status: 'expired' }),
      attempt(2, { status: 'cancelled', errorKind: 'bridge_deadline' }),
      attempt(3, { status: 'failed', errorKind: 'rate_limit', upstreamBatchId: null }),
      attempt(4, { failedCount: 1, errorKind: 'rate_limit', settledCostMicros: 0 }),
      attempt(5),
    ];
    expect(ledgerRowsOf(attempts)).toEqual([]);
    expect(buildTurnTrail(attempts, MODEL_NAMES).map((e) => e.kind)).toEqual([
      'expired',
      'bridge_deadline',
      'rate_limit',
      'rate_limit',
    ]);
    // The final attempt is the parent itself, never a ledger row of its own turn.
    expect(ledgerRowsOf([missing()])).toEqual([]);
  });

  it('reads "billed" from the recorded cost, and from what happened only where cost cannot say', () => {
    // A priced attempt: zero says not billed, whatever its kind.
    expect(attemptBilled(attempt(1, { status: 'failed', errorKind: 'provider_missing' }))).toBe(
      false,
    );
    expect(attemptBilled(attempt(1, { failedCount: 1, settledCostMicros: 2_000 }))).toBe(true);
    // An unpriced or free attempt records zero either way.
    const unpriced = { inputPriceSnapshot: null, outputPriceSnapshot: null };
    expect(
      attemptBilled(attempt(1, { ...unpriced, status: 'failed', errorKind: 'provider_missing' })),
    ).toBe(true);
    expect(attemptBilled(attempt(1, { ...unpriced, status: 'completed' }))).toBe(true);
    expect(attemptBilled(attempt(1, { ...unpriced, status: 'expired' }))).toBe(false);
    expect(
      attemptBilled(
        attempt(1, {
          ...unpriced,
          status: 'failed',
          errorKind: 'rate_limit',
          upstreamBatchId: null,
        }),
      ),
    ).toBe(false);
    // A hop-due `submit_lost` is the upstream's own 404: proven absent.
    expect(
      attemptBilled(attempt(1, { ...unpriced, status: 'failed', errorKind: 'submit_lost' })),
    ).toBe(false);
    // The estimate the lane records is zero for an attempt that is not billed.
    expect(billedEstimateMicros(attempt(1), false)).toBe(0);
    expect(
      billedEstimateMicros(
        attempt(1),
        bridgedOutcomeOf({ status: 'completed', errorKind: null, absenceProven: false }).billed,
      ),
    ).toBe(2_000);
  });
});

describe("a turn's rows are written once, at its end (add-bridge-fallback D10)", () => {
  const missingFirst = (): BatchJobRow[] => {
    const first = attempt(1, { status: 'failed', errorKind: 'provider_missing' });
    return [
      { ...first, settledCostMicros: billedEstimateMicros(first, true) },
      attempt(2, { status: 'expired' }),
    ];
  };

  it('an outcome ends it: the parent first, then its ledger rows, and a replay inserts nothing', async () => {
    const attempts = missingFirst();
    const r = store(attempts);
    const parent = {
      source: 'outcome',
      outcome: bridgedOutcomeOf({ status: 'expired', errorKind: null, absenceProven: false }),
    } as const;
    await recordBridgedTurn(r.db, attempts[1]!, parent);
    expect(r.writes).toEqual(['parent', 'ledger']);
    expect(r.logs[0]).toMatchObject({
      id: parentIdOf('job-2'),
      status: 'error',
      errorKind: 'expired',
      billed: false,
      cost: 0,
      routingReason: 'explicit tier night batch bridge; fell back after: provider_missing@model-a',
      attemptFailures: [{ index: 0, kind: 'provider_missing' }],
      durationMs: 90 * 60_000,
    });
    expect(r.ledger[0]).toMatchObject({ requestLogId: parentIdOf('job-2'), createdAt: at(30) });
    await recordBridgedTurn(r.db, attempts[1]!, parent);
    expect(r.writes).toEqual(['parent', 'ledger']);
  });

  it("a hop-due head ended without another attempt is rebuilt from its job row, to that row's end", async () => {
    const attempts = [
      attempt(1, { status: 'expired' }),
      attempt(2, { failedCount: 1, errorKind: 'rate_limit' }),
    ];
    const r = store(attempts);
    await recordBridgedTurn(r.db, attempts[1]!, { source: 'row' });
    expect(r.logs[0]).toMatchObject({
      id: parentIdOf('job-2'),
      status: 'error',
      errorKind: 'rate_limit',
      billed: false,
      cost: 0,
      usageEstimated: true,
      durationMs: 90 * 60_000,
      attemptFailures: [{ index: 0, kind: 'expired' }],
    });
  });

  it('a single-attempt turn ended from its row carries no trail', async () => {
    const only = attempt(1, { status: 'expired' });
    const r = store([only]);
    await recordBridgedTurn(r.db, only, { source: 'row' });
    expect(r.logs[0]).toMatchObject({
      status: 'error',
      errorKind: 'expired',
      attemptFailures: null,
      routingReason: 'explicit tier night batch bridge',
      durationMs: 30 * 60_000,
    });
    expect(r.ledger).toEqual([]);
  });

  it('where settlement wrote the parent, only the ledger follows; where it withheld it, that row goes first', async () => {
    const attempts = missingFirst();
    const settled = store(attempts);
    await recordBridgedTurn(settled.db, attempts[1]!, { source: 'settlement' });
    expect(settled.writes).toEqual(['ledger']);
    const withheld = store(attempts);
    await recordBridgedTurn(withheld.db, attempts[1]!, {
      source: 'withheld',
      write: () => {
        withheld.writes.push('withheld');
        return Promise.resolve();
      },
    });
    expect(withheld.writes).toEqual(['withheld', 'ledger']);
  });

  it('writes no ledger row under a parent that was not written', async () => {
    const attempts = missingFirst();
    const r = store(attempts, { parentFails: true });
    await expect(recordBridgedTurn(r.db, attempts[1]!, { source: 'row' })).rejects.toThrow(
      'db down',
    );
    expect(r.ledger).toEqual([]);
  });
});

/** The lane's `finish()` over fakes: the poller's own method, on an object that holds only what it
 * reads, so no queue or connection is opened. */
describe("the lane's finish records a turn only when it ends (add-bridge-fallback D10)", () => {
  function lane(hopDueAfterSettle: boolean) {
    const ended: EndedTurn[] = [];
    const effects = {
      record: jest.fn((turn: EndedTurn) => {
        ended.push(turn);
        return Promise.resolve();
      }),
      announce: jest.fn(),
      count: jest.fn(),
    } satisfies TurnEndEffects;
    const settled: Array<Record<string, unknown>> = [];
    // `finish()` reads the real clock against the turn's deadline (`bridgeRt.turnTotalMs`), so the
    // job is submitted a minute ago: a fixed date would pass its deadline a day after it is written.
    const job = attempt(1, {
      status: 'in_progress',
      terminalAt: null,
      reservedCeilingMicros: null,
      submittedAt: new Date(Date.now() - 60_000),
    });
    const poller = Object.create(BatchPoller.prototype) as object;
    Object.assign(poller, {
      db: {
        batchJobs: {
          settle: (_p: Principal, _id: string, settlement: Record<string, unknown>) => {
            settled.push(settlement);
            return Promise.resolve({
              ...job,
              ...settlement,
              bridgeHopDueAt: hopDueAfterSettle ? new Date() : null,
            });
          },
        },
        bridge: { raiseDrainHint: () => Promise.resolve() },
        tiers: { list: () => Promise.resolve([]) },
        routingRules: { list: () => Promise.resolve([]) },
        models: { listForPrincipal: () => Promise.resolve([]) },
      },
      budgets: { releaseForBatch: () => Promise.resolve() },
      metrics: {
        recordBatch: () => undefined,
        observeBridgeTurnaround: () => undefined,
        // The terminal job's input cleanup counts its outcome (add-batch-admission-limits D15);
        // this lane has no upstream runtime, so it is always `skipped`.
        recordBatchUpstreamCleanup: () => undefined,
      },
      events: { publishToOwner: () => undefined },
      settlement: { insertItemRows: () => Promise.resolve(1) },
      wake: { publish: () => undefined },
      bridgeRt: {
        turnTotalMs: 86_400_000,
        hopMinRemainingMs: 900_000,
        claimTtlMs: 86_400_000,
        redeliveryGraceMs: 900_000,
      },
      logger: { warn: () => undefined, error: () => undefined },
      turnEnd: effects,
    });
    const finish = (
      status: string,
      errorKind: string | null,
      counts?: { completed: number; failed: number; settledCostMicros: number },
      facts: Record<string, unknown> = {},
    ): Promise<unknown> =>
      (
        poller as unknown as {
          finish(...args: unknown[]): Promise<unknown>;
        }
      ).finish(PRINCIPAL, job, status, errorKind, counts, facts);
    return { finish, effects, ended, settled };
  }

  it('records, announces and counts nothing while the walk continues, and keeps the billed estimate on the row', async () => {
    const r = lane(true);
    await r.finish('failed', 'provider_missing', undefined, {
      decision: { step: 'hop_due', turnStart: SUBMITTED },
    });
    expect(r.effects.record).not.toHaveBeenCalled();
    expect(r.effects.announce).not.toHaveBeenCalled();
    expect(r.effects.count).not.toHaveBeenCalled();
    // 2 000 tokens at $1 per million: what the turn's end will read as billed.
    expect(r.settled[0]).toMatchObject({ settledCostMicros: 2_000, hopDue: true });
  });

  it('records once when the turn ends with no settled item, with what happened to the job', async () => {
    const r = lane(false);
    await r.finish('expired', null);
    expect(r.effects.record).toHaveBeenCalledTimes(1);
    expect(r.ended[0]).toMatchObject({
      reason: 'exhausted',
      final: { id: 'job-1' },
      parent: { source: 'outcome', outcome: { status: 'error', kind: 'expired', billed: false } },
    });
    expect(r.settled[0]).toMatchObject({ settledCostMicros: 0 });
  });

  it('records once where settlement wrote the parent, and never writes a second', async () => {
    const r = lane(false);
    await r.finish('completed', null, { completed: 1, failed: 0, settledCostMicros: 11 });
    expect(r.ended).toHaveLength(1);
    expect(r.ended[0]).toMatchObject({ reason: 'delivered', parent: { source: 'settlement' } });
  });

  it('inserts the row settlement withheld when the walk turns out not to continue', async () => {
    const r = lane(false);
    await r.finish(
      'completed',
      null,
      { completed: 0, failed: 1, settledCostMicros: 0 },
      {
        itemKind: 'bad_request',
        decision: { step: 'end' },
        withheld: { id: 'row-1' },
      },
    );
    expect(r.ended[0]).toMatchObject({ reason: 'terminal', parent: { source: 'withheld' } });
  });
});
