// add-batch-bridge task 6.4: the dashboard's safe job view says where a job came from, withholds a
// match-adopted upstream id until its echo verifies, and reports whether its agent's retries still
// reach it, deriving the last from the row alone. Over a fake port: nothing here touches a database.
import 'reflect-metadata';
import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import type { BatchJobRow, BridgeJobCharge } from '@polyrouter/shared/server';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BatchAdminController, BatchesQueryDto } from './batch-admin.controller';
import { BatchService } from './batch.service';
import { BATCH_ERROR_MAP, batchError } from './batch-errors';

const PRINCIPAL = { kind: 'user', userId: 'u-1', orgId: null } as never;
const AT = new Date('2026-11-26T00:00:00.000Z');

const row = (over: Partial<BatchJobRow> = {}): BatchJobRow =>
  ({
    id: 'job-1',
    ownerUserId: 'u-1',
    orgId: null,
    agentId: 'agent-1',
    providerId: 'prov-1',
    modelId: 'model-1',
    tierAssigned: 'night',
    endpoint: '/v1/chat/completions',
    protocol: 'openai_compatible',
    providerKind: 'local',
    status: 'in_progress',
    itemCount: 1,
    completedCount: 0,
    failedCount: 0,
    estimatedInputTokens: 10,
    upstreamBatchId: 'up-1',
    cancelRequested: false,
    errorKind: null,
    submittedAt: AT,
    updatedAt: AT,
    terminalAt: null,
    reservedCeilingMicros: 5,
    settledCostMicros: null,
    resultsExpireAt: null,
    origin: 'api',
    bridgeKey: null,
    bridgeSlot: null,
    requestedMaxTokens: null,
    bridgeDeliveredAt: null,
    bridgeClosedAt: null,
    bridgeEchoUnverified: false,
    bridgeTurnId: null,
    bridgeAttempt: null,
    bridgeEntryPosition: null,
    bridgeDeadlineAt: null,
    bridgeHopDueAt: null,
    ...over,
  }) as unknown as BatchJobRow;

/** The two reads a page's charges go through, spied. By default nothing is superseded and the
 * ledger holds no row. */
function insightsOf(over: { superseded?: string[]; ledger?: [string, BridgeJobCharge][] } = {}) {
  return {
    supersededAmong: jest.fn((_p: unknown, ids: readonly string[]) =>
      Promise.resolve(new Set(ids.filter((id) => (over.superseded ?? []).includes(id)))),
    ),
    chargeForJobs: jest.fn((_p: unknown, ids: readonly string[]) =>
      Promise.resolve(new Map((over.ledger ?? []).filter(([id]) => ids.includes(id)))),
    ),
  };
}

function controllerOver(rows: BatchJobRow[], insights = insightsOf()): BatchAdminController {
  const svc = {
    getForOwner: (_p: unknown, id: string) =>
      Promise.resolve(rows.find((r) => r.id === id) ?? null),
    listForOwner: () => Promise.resolve({ rows, nextCursor: null }),
  };
  const db = {
    providers: { list: () => Promise.resolve([{ id: 'prov-1', name: 'Stub' }]) },
    models: {
      listForPrincipal: () => Promise.resolve([{ id: 'model-1', externalModelId: 'gpt-4o' }]),
    },
    bridgeInsights: insights,
  };
  return new BatchAdminController(svc as never, db as never);
}

const viewOf = async (r: BatchJobRow) =>
  (await controllerOver([r]).get(PRINCIPAL, r.id)) as never as Record<string, unknown>;

/** The documented keys of the view: every field `SafeBatchJob` declares, and nothing else. */
const DOCUMENTED_KEYS = [
  'agentId',
  'claimOpen',
  'costEstimated',
  'counts',
  'deliveredAt',
  'endpoint',
  'errorKind',
  'id',
  'modelId',
  'modelLabel',
  'origin',
  'providerId',
  'providerLabel',
  'reservedCeilingMicros',
  'resultsExpireAt',
  'settledCostMicros',
  'status',
  'submittedAt',
  'terminal',
  'terminalAt',
  'tierAssigned',
  'updatedAt',
  'upstreamBatchId',
  'upstreamIdWithheld',
];

/** The five turn fields a bridged job's view carries besides (add-bridge-fallback D14). */
const BRIDGED_KEYS = [
  ...DOCUMENTED_KEYS,
  'attempt',
  'deadlineAt',
  'entryPosition',
  'hopDueAt',
  'turnId',
].sort();

describe('the dashboard safe batch view (add-batch-bridge task 6.4)', () => {
  it('claimOpen is true for a bridged row whose claim is open, whatever its status or cancel', async () => {
    for (const status of ['submitting', 'in_progress', 'completed', 'failed', 'cancelled']) {
      for (const cancelRequested of [false, true]) {
        const view = await viewOf(
          row({ origin: 'bridge', bridgeClosedAt: null, status, cancelRequested }),
        );
        expect(view['claimOpen']).toBe(true);
      }
    }
  });

  it('claimOpen is false for a bridged row whose claim closed, and for every /v1/batches row', async () => {
    for (const status of ['submitting', 'in_progress', 'completed', 'failed']) {
      expect(
        (await viewOf(row({ origin: 'bridge', bridgeClosedAt: AT, status })))['claimOpen'],
      ).toBe(false);
      expect((await viewOf(row({ origin: 'api', status })))['claimOpen']).toBe(false);
    }
    // An owner's cancel does not close it; the view reads the row's claim, never the flag.
    expect(
      (await viewOf(row({ origin: 'bridge', bridgeClosedAt: null, cancelRequested: true })))[
        'claimOpen'
      ],
    ).toBe(true);
    expect(
      (await viewOf(row({ origin: 'bridge', bridgeClosedAt: AT, cancelRequested: true })))[
        'claimOpen'
      ],
    ).toBe(false);
  });

  it('carries the origin, and exactly the documented keys: no digest, slot or claim timestamp', async () => {
    const bridged = await viewOf(
      row({
        origin: 'bridge',
        bridgeKey: 'f'.repeat(64),
        bridgeSlot: 2,
        bridgeClosedAt: AT,
        bridgeDeliveredAt: AT,
        requestedMaxTokens: 4096,
      }),
    );
    expect(bridged['origin']).toBe('bridge');
    expect(Object.keys(bridged).sort()).toEqual(BRIDGED_KEYS);
    for (const forbidden of [
      'bridgeKey',
      'bridgeSlot',
      'bridgeClosedAt',
      'bridgeDeliveredAt',
      'requestedMaxTokens',
    ]) {
      expect(bridged).not.toHaveProperty(forbidden);
    }
    expect(JSON.stringify(bridged)).not.toContain('f'.repeat(64));
    const api = await viewOf(row());
    expect(api['origin']).toBe('api');
    expect(Object.keys(api).sort()).toEqual(DOCUMENTED_KEYS);
  });

  it('withholds the upstream id while the echo is unverified, and shows it otherwise', async () => {
    const withheld = await viewOf(row({ origin: 'bridge', bridgeEchoUnverified: true }));
    expect(withheld).toMatchObject({ upstreamBatchId: null, upstreamIdWithheld: true });
    const shown = await viewOf(row({ origin: 'bridge', bridgeEchoUnverified: false }));
    expect(shown).toMatchObject({ upstreamBatchId: 'up-1', upstreamIdWithheld: false });
    // A terminal row whose echo failed keeps the mark, so its id stays withheld for good.
    const failed = await viewOf(
      row({ origin: 'bridge', bridgeEchoUnverified: true, status: 'failed', terminalAt: AT }),
    );
    expect(failed).toMatchObject({ upstreamBatchId: null, upstreamIdWithheld: true });
  });

  it('reads a bridged attempt with its turn fields, and a job from before the walk as its own turn', async () => {
    const attempt = await viewOf(
      row({
        id: 'job-2',
        origin: 'bridge',
        bridgeTurnId: 'job-1',
        bridgeAttempt: 2,
        bridgeEntryPosition: 3,
        bridgeDeadlineAt: AT,
        bridgeHopDueAt: AT,
      }),
    );
    expect(attempt).toMatchObject({
      turnId: 'job-1',
      attempt: 2,
      entryPosition: 3,
      deadlineAt: AT.toISOString(),
      hopDueAt: AT.toISOString(),
    });
    expect(await viewOf(row({ origin: 'bridge' }))).toMatchObject({
      turnId: 'job-1',
      attempt: 1,
      entryPosition: null,
      deadlineAt: null,
      hopDueAt: null,
    });
  });

  it("lists one turn through the owner's turn read, in its order, with no cursor", async () => {
    const asked: unknown[] = [];
    const controller = controllerOver([row({ id: 'other' })]);
    Object.assign(controller, {
      svc: {
        listTurnForOwner: (p: unknown, turnId: string) => {
          asked.push([p, turnId]);
          return Promise.resolve([
            row({ id: 'job-1', origin: 'bridge', bridgeTurnId: 'job-1', bridgeAttempt: 1 }),
            row({ id: 'job-2', origin: 'bridge', bridgeTurnId: 'job-1', bridgeAttempt: 2 }),
          ]);
        },
      },
    });
    const page = await controller.list(PRINCIPAL, { turnId: 'job-1' } as never);
    expect(asked).toEqual([[PRINCIPAL, 'job-1']]);
    expect(page.rows.map((r) => [r.id, r.attempt])).toEqual([
      ['job-1', 1],
      ['job-2', 2],
    ]);
    expect(page.nextCursor).toBeNull();
  });

  it('applies the same projection to a listing', async () => {
    const page = await controllerOver([
      row({ id: 'a', origin: 'bridge', bridgeEchoUnverified: true }),
      row({ id: 'b', origin: 'api' }),
    ]).list(PRINCIPAL, {} as never);
    const [a, b] = page.rows;
    expect(a).toMatchObject({ origin: 'bridge', upstreamBatchId: null, claimOpen: true });
    expect(b).toMatchObject({ origin: 'api', upstreamBatchId: 'up-1', claimOpen: false });
  });
});

describe('delivery and what was charged (add-bridge-dashboard task 3.6)', () => {
  const ended = (id: string, over: Partial<BatchJobRow> = {}): BatchJobRow =>
    row({
      id,
      origin: 'bridge',
      status: 'failed',
      terminalAt: AT,
      bridgeClosedAt: AT,
      settledCostMicros: 0,
      reservedCeilingMicros: null,
      ...over,
    });
  /** Rows no ledger read is for: a running job, a settled item either way, and `/v1/batches`. */
  const others = [
    row({ id: 'running', origin: 'bridge' }),
    ended('item', { status: 'completed', completedCount: 1, settledCostMicros: 500 }),
    ended('failed-item', { failedCount: 1, settledCostMicros: 7 }),
    row({ id: 'api', status: 'failed', terminalAt: AT, settledCostMicros: 0 }),
  ];
  const listed = async (rows: BatchJobRow[], insights = insightsOf()) =>
    (await controllerOver(rows, insights).list(PRINCIPAL, {} as never)).rows;
  const figures = (views: Awaited<ReturnType<typeof listed>>) =>
    views.map((v) => [v.id, v.settledCostMicros, v.costEstimated]);

  it('reads a bridged job’s delivery, and null for every other job', async () => {
    const at = new Date('2026-11-26T14:42:00.000Z');
    const views = await listed([
      ended('delivered', { bridgeDeliveredAt: at }),
      ended('undelivered'),
      // A `/v1/batches` row can hold no delivery; the view reads the origin first.
      row({ id: 'api', bridgeDeliveredAt: at }),
    ]);
    expect(views.map((v) => v.deliveredAt)).toEqual([at.toISOString(), null, null]);
  });

  it('asks nothing for a page with no bridged terminal job that settled no item', async () => {
    const insights = insightsOf();
    const views = await listed(others, insights);
    expect(insights.supersededAmong).not.toHaveBeenCalled();
    expect(insights.chargeForJobs).not.toHaveBeenCalled();
    expect(figures(views)).toEqual([
      ['running', null, false],
      ['item', 500, false],
      ['failed-item', 7, false],
      ['api', 0, false],
    ]);
  });

  it('asks the ledger once, for exactly the page’s bridged terminal no-item jobs', async () => {
    const insights = insightsOf({
      ledger: [
        ['lost', { micros: 3_100, estimated: true }],
        ['expired', { micros: 0, estimated: false }],
        // A flagged row whose cost rounds to nothing charged nothing.
        ['cancelled', { micros: 0, estimated: true }],
      ],
    });
    const views = await listed(
      [
        ended('lost', { errorKind: 'submit_lost' }),
        ...others,
        ended('expired', { status: 'expired' }),
        ended('cancelled', { status: 'cancelled' }),
      ],
      insights,
    );
    expect(insights.chargeForJobs.mock.calls).toEqual([
      [PRINCIPAL, ['lost', 'expired', 'cancelled']],
    ]);
    expect(figures(views)).toEqual([
      ['lost', 3_100, true],
      ['running', null, false],
      ['item', 500, false],
      ['failed-item', 7, false],
      ['api', 0, false],
      ['expired', 0, false],
      ['cancelled', 0, false],
    ]);
  });

  it('reads a job with no ledger row as unknown, never zero', async () => {
    const views = await listed([ended('unwritten')]);
    expect(figures(views)).toEqual([['unwritten', null, false]]);
  });

  it('reads a measured charge as no estimate', async () => {
    const views = await listed(
      [ended('measured')],
      insightsOf({ ledger: [['measured', { micros: 42, estimated: false }]] }),
    );
    expect(figures(views)).toEqual([['measured', 42, false]]);
  });

  it('reads a superseded attempt from its job row, and asks the ledger nothing about it', async () => {
    const insights = insightsOf({ superseded: ['billed', 'unbilled'] });
    const views = await listed(
      [ended('billed', { settledCostMicros: 1_200 }), ended('unbilled')],
      insights,
    );
    expect(insights.chargeForJobs).not.toHaveBeenCalled();
    expect(figures(views)).toEqual([
      ['billed', 1_200, true],
      ['unbilled', 0, false],
    ]);
  });

  it.each(['supersededAmong', 'chargeForJobs'] as const)(
    'keeps the list readable when %s fails, and logs no parameter',
    async (failing) => {
      const insights = insightsOf();
      insights[failing].mockRejectedValue(new TypeError('params: lost,expired'));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const views = await listed(
          [ended('lost'), ...others, ended('expired', { status: 'expired' })],
          insights,
        );
        expect(figures(views)).toEqual([
          ['lost', null, false],
          ['running', null, false],
          ['item', 500, false],
          ['failed-item', 7, false],
          ['api', 0, false],
          ['expired', null, false],
        ]);
        expect(warn.mock.calls).toEqual([
          ['batch list: the charge of 2 bridged job(s) could not be read (TypeError)'],
        ]);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('applies the same rule to the single-job read', async () => {
    const view = await controllerOver(
      [ended('lost')],
      insightsOf({ ledger: [['lost', { micros: 3_100, estimated: true }]] }),
    ).get(PRINCIPAL, 'lost');
    expect(view).toMatchObject({ settledCostMicros: 3_100, costEstimated: true });
  });
});

describe('the origin filter (add-bridge-dashboard task 3.5)', () => {
  const errorsOf = async (query: Record<string, string>) =>
    (await validate(plainToInstance(BatchesQueryDto, query))).map((e) => e.property);

  it('admits the two origins and rejects anything else', async () => {
    expect(await errorsOf({})).toEqual([]);
    expect(await errorsOf({ origin: 'api' })).toEqual([]);
    expect(await errorsOf({ origin: 'bridge' })).toEqual([]);
    for (const origin of ['other', '', 'API', 'api,bridge']) {
      expect(await errorsOf({ origin })).toEqual(['origin']);
    }
  });

  it('carries the origin to the store, for the listing and for the active projection', async () => {
    const asked: unknown[][] = [];
    const db = {
      batchJobs: {
        list: (...args: unknown[]) => {
          asked.push(['list', ...args]);
          return Promise.resolve({ rows: [], nextCursor: null });
        },
        listActive: (...args: unknown[]) => {
          asked.push(['listActive', ...args]);
          return Promise.resolve([]);
        },
      },
    };
    // The real owner listing over a fake store: the controller's value is followed to the port.
    const svc = {
      listForOwner: (...args: Parameters<BatchService['listForOwner']>) =>
        BatchService.prototype.listForOwner.apply({ db } as never, args),
    };
    const controller = new BatchAdminController(svc as never, db as never);

    await controller.list(PRINCIPAL, { origin: 'bridge' } as never);
    await controller.list(PRINCIPAL, { origin: 'api', active: '1' } as never);
    await controller.list(PRINCIPAL, {} as never);
    await controller.list(PRINCIPAL, { active: 'true' } as never);

    expect(asked).toEqual([
      ['list', PRINCIPAL, { limit: 25, origin: 'bridge' }],
      ['listActive', PRINCIPAL, { origin: 'api' }],
      ['list', PRINCIPAL, { limit: 25 }],
      ['listActive', PRINCIPAL, {}],
    ]);
  });
});

// fix-openrouter-batch-visibility-lag D9 (analytics-api › "A refused dashboard cancel is a
// readable conflict"): the dashboard route maps the refusal to a `409` carrying the fixed
// message, keeps its `404`, and rethrows every other error as before.
describe('POST /api/batches/:id/cancel and a refused cancel', () => {
  const controllerCancelling = (outcome: () => Promise<unknown>): BatchAdminController =>
    new BatchAdminController({ cancelForOwner: outcome } as never, {} as never);

  it('answers 409 with the fixed public message for batch_cancel_refused', async () => {
    const controller = controllerCancelling(() =>
      Promise.reject(batchError('batch_cancel_refused')),
    );
    const err: unknown = await controller.cancel(PRINCIPAL, 'job-1', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getStatus()).toBe(409);
    expect((err as ConflictException).message).toBe(BATCH_ERROR_MAP.batch_cancel_refused.message);
  });

  it('keeps a not-found as a 404 (another tenant’s job reads the same)', async () => {
    const controller = controllerCancelling(() => Promise.reject(batchError('batch_not_found')));
    const err: unknown = await controller.cancel(PRINCIPAL, 'job-1', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).message).toBe('batch not found');
  });

  it('rethrows every other error as it was', async () => {
    const other = batchError('batch_not_ready');
    const controller = controllerCancelling(() => Promise.reject(other));
    await expect(controller.cancel(PRINCIPAL, 'job-1', {})).rejects.toBe(other);
    const plain = new Error('boom');
    await expect(
      controllerCancelling(() => Promise.reject(plain)).cancel(PRINCIPAL, 'job-1', {}),
    ).rejects.toBe(plain);
  });
});
