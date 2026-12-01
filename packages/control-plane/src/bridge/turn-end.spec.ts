import { Logger } from '@nestjs/common';
import {
  userPrincipal,
  type BatchJobRow,
  type PersistencePort,
  type Principal,
  type RequestLogInsertInput,
} from '@polyrouter/shared/server';
import { attemptTurnOutcome, concludeTurn, turnEndEffects } from './turn-end';
import type { AttemptOutcome, TurnOutcome } from './walk-rule';

// add-bridge-fallback tasks 9.1 and 11.1 (design D12, D15): what the one winner of a turn's end
// does. Its rows first, then `bridge_failed` for a turn that ended without a result (nobody waits
// on it), then the turn counted once by how it ended.

const PRINCIPAL: Principal = userPrincipal('u1');

const final = (over: Partial<BatchJobRow> = {}): BatchJobRow =>
  ({
    id: 'job-1',
    ownerUserId: 'u1',
    agentId: 'a1',
    providerId: 'p1',
    modelId: 'm1',
    tierAssigned: 'night',
    origin: 'bridge',
    status: 'expired',
    errorKind: null,
    upstreamBatchId: 'up-1',
    cancelRequested: false,
    itemCount: 1,
    completedCount: 0,
    failedCount: 0,
    estimatedInputTokens: 10,
    settledCostMicros: 0,
    inputPriceSnapshot: 1,
    outputPriceSnapshot: 1,
    cacheReadPriceSnapshot: null,
    cacheWritePriceSnapshot: null,
    cacheWrite1hPriceSnapshot: null,
    priceVersionId: null,
    priceSource: 'bundled',
    providerKind: 'api_key',
    protocol: 'openai_compatible',
    submittedAt: new Date('2026-12-01T00:00:00Z'),
    terminalAt: new Date('2026-12-01T01:00:00Z'),
    bridgeTurnId: 'job-1',
    bridgeAttempt: 1,
    bridgeEntryPosition: 0,
    bridgeDeadlineAt: null,
    bridgeClosedAt: null,
    ...over,
  }) as unknown as BatchJobRow;

/** A store whose row insert is slow, so an announcement that did not wait for it would be seen. */
function rig(opts: { chain?: 'unreadable' } = {}) {
  const order: string[] = [];
  const db = {
    requestLogs: {
      insertManyReturning: async (_p: Principal, rows: RequestLogInsertInput[]) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        order.push('rows');
        return { insertedIds: rows.map((r) => r.id) };
      },
    },
    models: { findById: () => Promise.resolve(null), listForPrincipal: () => Promise.resolve([]) },
    tiers: {
      list: () =>
        opts.chain === 'unreadable'
          ? Promise.reject(new Error('db down'))
          : Promise.resolve([{ id: 't1', key: 'night', bridgeAttemptDeadlineMs: 1 }]),
    },
    routingRules: { list: () => Promise.resolve([]) },
    routingEntries: {
      listForTier: () =>
        Promise.resolve([
          { modelId: 'm1', position: 0, mode: 'batch' },
          { modelId: 'm2', position: 1, mode: 'batch' },
          { modelId: 'm3', position: 2, mode: 'batch' },
        ]),
    },
  } as unknown as PersistencePort;
  const announced: unknown[] = [];
  const bridgeFailed = jest.fn((event: unknown) => {
    order.push('announce');
    announced.push(event);
  });
  const counted: TurnOutcome[] = [];
  const effects = turnEndEffects({
    db,
    producers: { bridgeFailed },
    metrics: { recordBridgeTurn: (outcome) => counted.push(outcome) },
  });
  return { db, effects, order, announced, counted, bridgeFailed };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 75));

describe('a turn that ends (add-bridge-fallback D12, D15)', () => {
  it('writes its rows, then announces it with metadata only, and counts it once', async () => {
    const r = rig();
    await concludeTurn(r.effects, { principal: PRINCIPAL, final: final(), reason: 'unattended' });
    await settle();
    expect(r.order).toEqual(['rows', 'announce']);
    expect(r.announced).toEqual([
      {
        ownerUserId: 'u1',
        agentId: 'a1',
        tier: 'night',
        attempts: 1,
        entries: 3,
        reason: 'unattended',
        lastKind: 'expired',
        turnId: 'job-1',
      },
    ]);
    expect(r.counted).toEqual(['unattended']);
  });

  it.each<TurnOutcome>(['delivered', 'cancelled'])(
    'a %s turn is counted and announces nothing',
    async (reason) => {
      const r = rig();
      await concludeTurn(r.effects, {
        principal: PRINCIPAL,
        final: final(),
        reason,
        parent: { source: 'settlement' },
      });
      await settle();
      expect(r.bridgeFailed).not.toHaveBeenCalled();
      expect(r.counted).toEqual([reason]);
    },
  );

  it('still announces a turn whose chain cannot be read, and survives a throwing producer', async () => {
    const r = rig({ chain: 'unreadable' });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    r.bridgeFailed.mockImplementation((event) => {
      r.announced.push(event);
      throw new Error('queue down');
    });
    await concludeTurn(r.effects, { principal: PRINCIPAL, final: final(), reason: 'gated' });
    await settle();
    expect(r.announced).toEqual([expect.objectContaining({ entries: 0, reason: 'gated' })]);
    expect(r.counted).toEqual(['gated']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not announce the turn's end"));
    warn.mockRestore();
  });

  it('is assembled without notifications or metrics, and still writes its rows', async () => {
    const r = rig();
    const bare = turnEndEffects({ db: r.db, producers: undefined, metrics: undefined });
    await concludeTurn(bare, { principal: PRINCIPAL, final: final(), reason: 'budget' });
    expect(r.order).toEqual(['rows']);
  });
});

describe("why a turn ended at an attempt's own transition (add-bridge-fallback D12)", () => {
  const outcome = (over: Partial<AttemptOutcome> = {}): AttemptOutcome => ({
    status: 'expired',
    completed: 0,
    failed: 0,
    kind: null,
    createRejected: false,
    deadlineCut: false,
    ownerCancel: false,
    claimOpen: true,
    ...over,
  });
  const walk = (remainingMs: number) => ({
    minRemainingMs: 900_000,
    turnDeadline: jest.fn(() => Promise.resolve(new Date(Date.now() + remainingMs))),
  });

  it.each<[string, AttemptOutcome, number, number, TurnOutcome]>([
    ['a result', outcome({ status: 'completed', completed: 1 }), 0, 0, 'delivered'],
    ["the owner's cancel", outcome({ status: 'cancelled', ownerCancel: true }), 0, 0, 'cancelled'],
    [
      'a result the owner had cancelled',
      outcome({ status: 'completed', completed: 1, ownerCancel: true }),
      0,
      0,
      'cancelled',
    ],
    [
      'a failure of the request',
      outcome({ status: 'failed', kind: 'bad_request' }),
      0,
      0,
      'terminal',
    ],
    ['no later entry', outcome(), 3_600_000, 2, 'exhausted'],
    ["the turn's time run out", outcome(), -1, 0, 'deadline'],
    ['a walk no longer allowed on', outcome(), 60_000, 0, 'gated'],
  ])('%s', async (_label, ended, remainingMs, position, expected) => {
    const r = rig();
    const bounds = walk(remainingMs);
    await expect(
      attemptTurnOutcome(r.db, final({ bridgeEntryPosition: position }), ended, bounds),
    ).resolves.toBe(expected);
    // A result, a cancel and a failure of the request need no read at all.
    expect(bounds.turnDeadline.mock.calls.length).toBe(
      ['delivered', 'cancelled', 'terminal'].includes(expected) ? 0 : 1,
    );
  });

  it('reads `exhausted` when the chain cannot be read, never undoing the transition', async () => {
    const r = rig({ chain: 'unreadable' });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(attemptTurnOutcome(r.db, final(), outcome(), walk(60_000))).resolves.toBe(
      'exhausted',
    );
    warn.mockRestore();
  });
});
