import type {
  BatchJobRow,
  PersistencePort,
  RequestLogInsertInput,
} from '@polyrouter/shared/server';
import { itemRowId } from './batch-settlement';
import {
  bridgedCustomId,
  bridgedOutcomeOf,
  recordBridgedJobOutcome,
  type BridgedFinishFacts,
  type BridgedOutcome,
} from './bridged-outcome';

// add-batch-bridge design D15: the ONE row of a bridged job that ends with no settled item, and
// the table that decides its status and whether it is billed. The table is decided by what
// happened to the JOB and by provability, never by which kind the row recorded.

const SUBMITTED = new Date('2026-11-26T00:00:00Z');
const NOW = new Date('2026-11-26T00:20:00Z');

const bridged = (over: Partial<BatchJobRow> = {}): BatchJobRow =>
  ({
    id: 'job-1',
    ownerUserId: 'u1',
    agentId: 'a1',
    providerId: 'p1',
    modelId: 'm1',
    tierAssigned: 'batch',
    providerKind: 'api_key',
    protocol: 'openai_compatible',
    origin: 'bridge',
    itemCount: 1,
    estimatedInputTokens: 2000,
    inputPriceSnapshot: 1,
    outputPriceSnapshot: 2,
    cacheReadPriceSnapshot: null,
    cacheWritePriceSnapshot: null,
    cacheWrite1hPriceSnapshot: null,
    cacheWrite1hBasis: null,
    cacheWrite1hBasisUrl: null,
    priceVersionId: 'v1',
    priceSource: 'bundled',
    submittedAt: SUBMITTED,
    ...over,
  }) as unknown as BatchJobRow;

const facts = (
  status: BridgedFinishFacts['status'],
  errorKind: BridgedFinishFacts['errorKind'],
  absenceProven = false,
): BridgedFinishFacts => ({ status, errorKind, absenceProven });

describe('bridgedOutcomeOf: the job-level table (design D15)', () => {
  it.each<[string, BridgedFinishFacts, BridgedOutcome]>([
    ['a cancel with no item', facts('cancelled', null), { status: 'cancelled', billed: false }],
    [
      'a deadline cut is an error, never a cancel, and never billed (add-bridge-fallback)',
      facts('cancelled', 'bridge_deadline'),
      { status: 'error', kind: 'bridge_deadline', billed: false },
    ],
    [
      'an expiry with no item',
      facts('expired', null),
      { status: 'error', kind: 'expired', billed: false },
    ],
    [
      'an upstream `failed` job with no item records no kind of its own',
      facts('failed', null),
      { status: 'error', kind: 'upstream_rejected', billed: false },
    ],
    [
      'a `completed` job with no settled item is billed at the estimate',
      facts('completed', null),
      { status: 'error', kind: 'upstream_rejected', billed: true },
    ],
    [
      'provider_missing is billed',
      facts('failed', 'provider_missing'),
      { status: 'error', kind: 'provider_missing', billed: true },
    ],
    [
      'submit_lost with provable absence is not billed',
      facts('failed', 'submit_lost', true),
      { status: 'error', kind: 'submit_lost', billed: false },
    ],
    [
      'submit_unresolved with provable absence is not billed',
      facts('failed', 'submit_unresolved', true),
      { status: 'error', kind: 'submit_unresolved', billed: false },
    ],
    [
      'submit_lost without provable absence is billed',
      facts('failed', 'submit_lost', false),
      { status: 'error', kind: 'submit_lost', billed: true },
    ],
    [
      'submit_unresolved without provable absence is billed',
      facts('failed', 'submit_unresolved', false),
      { status: 'error', kind: 'submit_unresolved', billed: true },
    ],
    [
      'a kind this table does not name is billed: nothing says the provider did not run it',
      facts('failed', 'rate_limit'),
      { status: 'error', kind: 'rate_limit', billed: true },
    ],
  ])('%s', (_name, input, expected) => {
    expect(bridgedOutcomeOf(input)).toEqual(expected);
  });

  it('the bill follows provability, never which of the two lost kinds was recorded', () => {
    for (const kind of ['submit_lost', 'submit_unresolved'] as const) {
      expect(bridgedOutcomeOf(facts('failed', kind, true)).billed).toBe(false);
      expect(bridgedOutcomeOf(facts('failed', kind, false)).billed).toBe(true);
    }
  });
});

/** A fake request-log accessor with the real insert's `ON CONFLICT (id) DO NOTHING`. */
function rig(): { db: Pick<PersistencePort, 'requestLogs'>; rows: RequestLogInsertInput[] } {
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
  } as unknown as Pick<PersistencePort, 'requestLogs'>;
  return { db, rows };
}

describe('a job cut at its deadline (add-bridge-fallback D10)', () => {
  it('records bridge_deadline, error, at a cost of exactly 0, never a billed estimate', async () => {
    const written: RequestLogInsertInput[] = [];
    const db = {
      requestLogs: {
        insertManyReturning: (_p: unknown, rows: RequestLogInsertInput[]) => {
          written.push(...rows);
          return Promise.resolve({ insertedIds: rows.map((r) => r.id) });
        },
      },
    } as unknown as Pick<PersistencePort, 'requestLogs'>;
    await recordBridgedJobOutcome(
      db,
      bridged(),
      bridgedOutcomeOf(facts('cancelled', 'bridge_deadline')),
      NOW,
    );
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      status: 'error',
      errorKind: 'bridge_deadline',
      billed: false,
      cost: 0,
      usageEstimated: true,
      inputTokens: 2000,
    });
  });
});

describe('recordBridgedJobOutcome', () => {
  it('writes one row under the id settlement would give the item, carrying the bridge reason', async () => {
    const { db, rows } = rig();
    const job = bridged();
    const inserted = await recordBridgedJobOutcome(
      db,
      job,
      { status: 'error', kind: 'expired', billed: false },
      NOW,
    );
    expect(inserted).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(itemRowId('job-1', bridgedCustomId('job-1')));
    expect(rows[0]).toMatchObject({
      decisionLayer: 'explicit',
      routingReason: 'explicit tier batch batch bridge',
      priceMode: 'batch',
      batchId: 'job-1',
      status: 'error',
      errorKind: 'expired',
      billed: false,
      cost: 0,
      usageEstimated: true,
      inputTokens: 2000,
      outputTokens: 0,
      // The job's snapshot, verbatim.
      inputPriceSnapshot: 1,
      outputPriceSnapshot: 2,
      priceVersionId: 'v1',
      durationMs: 20 * 60_000,
    });
    // No synchronous walk exists for a bridged job.
    expect(rows[0]).not.toHaveProperty('attemptFailures');
    expect(rows[0]).not.toHaveProperty('routeLegs');
    expect(rows[0]).not.toHaveProperty('committedMs');
  });

  it('copies the 1-hour rate, its basis and its URL verbatim from the job (add-bridge-cache-policy)', async () => {
    const { db, rows } = rig();
    await recordBridgedJobOutcome(
      db,
      bridged({
        cacheWrite1hPriceSnapshot: 2,
        cacheWrite1hBasis: 'documented_rule',
        cacheWrite1hBasisUrl: 'https://example.test/recorded-at-submission',
      }),
      { status: 'error', kind: 'expired', billed: false },
      NOW,
    );
    expect(rows[0]).toMatchObject({
      cacheWrite1hPriceSnapshot: 2,
      cacheWrite1hBasis: 'documented_rule',
      cacheWrite1hBasisUrl: 'https://example.test/recorded-at-submission',
    });
  });

  it('is insert-once: a replay or a second caller inserts nothing', async () => {
    const { db, rows } = rig();
    const job = bridged();
    const outcome: BridgedOutcome = { status: 'error', kind: 'provider_missing', billed: true };
    expect(await recordBridgedJobOutcome(db, job, outcome, NOW)).toBe(true);
    expect(await recordBridgedJobOutcome(db, job, outcome, NOW)).toBe(false);
    expect(rows).toHaveLength(1);
  });

  it('a billed outcome prices the estimate at the snapshot, flagged estimated; a not-billed one is exactly 0', async () => {
    const billed = rig();
    await recordBridgedJobOutcome(
      billed.db,
      bridged(),
      { status: 'error', kind: 'provider_missing', billed: true },
      NOW,
    );
    // 2000 input tokens at $1 per million.
    expect(billed.rows[0]).toMatchObject({ billed: true, usageEstimated: true });
    expect(billed.rows[0]!.cost).toBeCloseTo(0.002, 12);
    const free = rig();
    await recordBridgedJobOutcome(
      free.db,
      bridged({ id: 'job-2' }),
      { status: 'cancelled', billed: false },
      NOW,
    );
    expect(free.rows[0]).toMatchObject({ billed: false, cost: 0, status: 'cancelled' });
  });

  it('a cancelled row records no error detail', async () => {
    const { db, rows } = rig();
    await recordBridgedJobOutcome(
      db,
      bridged(),
      {
        status: 'cancelled',
        kind: 'expired',
        errorStatus: 500,
        providerMessage: 'x',
        billed: false,
      },
      NOW,
    );
    expect(rows[0]).not.toHaveProperty('errorKind');
    expect(rows[0]).not.toHaveProperty('errorStatus');
    expect(rows[0]).not.toHaveProperty('errorMessage');
  });

  it('a job with no snapshot records a null cost when billed, and never throws', async () => {
    const { db, rows } = rig();
    await recordBridgedJobOutcome(
      db,
      bridged({
        id: 'job-3',
        inputPriceSnapshot: null,
        outputPriceSnapshot: null,
      } as Partial<BatchJobRow>),
      { status: 'error', kind: 'provider_missing', billed: true },
      NOW,
    );
    expect(rows[0]).toMatchObject({ billed: true, cost: null, usageEstimated: true });
  });
});
