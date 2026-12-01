// add-batch-bridge task 6.4: the dashboard's safe job view says where a job came from, withholds a
// match-adopted upstream id until its echo verifies, and reports whether its agent's retries still
// reach it, deriving the last from the row alone. Over a fake port: nothing here touches a database.
import 'reflect-metadata';
import type { BatchJobRow } from '@polyrouter/shared/server';
import { BatchAdminController } from './batch-admin.controller';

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

function controllerOver(rows: BatchJobRow[]): BatchAdminController {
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
  };
  return new BatchAdminController(svc as never, db as never);
}

const viewOf = async (r: BatchJobRow) =>
  (await controllerOver([r]).get(PRINCIPAL, r.id)) as never as Record<string, unknown>;

/** The documented keys of the view: every field `SafeBatchJob` declares, and nothing else. */
const DOCUMENTED_KEYS = [
  'agentId',
  'claimOpen',
  'counts',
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
