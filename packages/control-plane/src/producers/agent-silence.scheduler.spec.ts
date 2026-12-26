import { Logger } from '@nestjs/common';
import { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import {
  type AgentHealthReader,
  type SilentAgent,
  type SilentAgentCursor,
} from '../database/agent-health.reader';
import type { NotificationService } from '../notifications/notification.service';
import type { NotificationEvent } from '../notifications/notification.types';
import { AgentSilenceScheduler, runAgentSilenceSweep } from './agent-silence.scheduler';
import type { ProducersConfig } from './producers.config';

const mockQueue = {
  on: jest.fn(),
  close: jest.fn(() => Promise.resolve()),
  upsertJobScheduler: jest.fn(() => Promise.resolve()),
  removeJobScheduler: jest.fn(() => Promise.resolve()),
};
jest.mock('bullmq', () => ({
  Queue: jest.fn(() => mockQueue),
  Worker: jest.fn(() => ({ on: jest.fn(), close: jest.fn(() => Promise.resolve()) })),
}));

const silent = (n: number, referenceAtMs = n * 1000): SilentAgent => ({
  ownerUserId: `u${String(n)}`,
  agentId: `a${String(n)}`,
  name: `agent ${String(n)}`,
  afterMinutes: 60,
  referenceAtMs,
});

/** A reader over a fixed list, paging as the real one does. */
function readerOf(rows: SilentAgent[]) {
  return {
    listSilentAgents: jest.fn((after: SilentAgentCursor | null, limit: number) =>
      Promise.resolve(
        rows.filter((r) => after === null || r.referenceAtMs > after.referenceAtMs).slice(0, limit),
      ),
    ),
  };
}

function capture() {
  const events: NotificationEvent[] = [];
  const emit = jest.fn((e: NotificationEvent) => {
    events.push(e);
    return Promise.resolve();
  });
  return { events, emit };
}

describe('runAgentSilenceSweep (add-agent-health-alerts)', () => {
  it('emits one metadata-only event per row, to its own owner', async () => {
    const { events, emit } = capture();
    await expect(runAgentSilenceSweep(readerOf([silent(1)]), { emit }, null)).resolves.toBeNull();
    expect(events).toEqual([
      {
        type: 'agent_silent',
        scope: { ownerUserId: 'u1', agentId: 'a1', lifecycleId: '1000' },
        fields: { agentName: 'agent 1', afterMinutes: 60 },
      },
    ]);
  });

  it('keys the episode by the reference instant', async () => {
    const { events, emit } = capture();
    await runAgentSilenceSweep(readerOf([silent(1, 1000)]), { emit }, null);
    await runAgentSilenceSweep(readerOf([silent(1, 2000)]), { emit }, null);
    expect(events.map((e) => e.scope.lifecycleId)).toEqual(['1000', '2000']);
  });

  it('stops at its page budget, resumes there, and wraps at the end', async () => {
    const reader = readerOf([1, 2, 3, 4, 5].map((n) => silent(n)));
    const { events, emit } = capture();
    const limits = { pageSize: 2, pageBudget: 1 };
    let after: SilentAgentCursor | null = null;
    for (let tick = 0; tick < 3; tick += 1) {
      after = await runAgentSilenceSweep(reader, { emit }, after, limits);
    }
    expect(events.map((e) => e.scope.agentId)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
    expect(after).toBeNull();
  });

  it('keeps going past an emit that throws', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const emit = jest
      .fn<Promise<void>, [NotificationEvent]>()
      .mockRejectedValueOnce(new Error('queue down'))
      .mockResolvedValue(undefined);
    await runAgentSilenceSweep(readerOf([silent(1), silent(2)]), { emit }, null);
    expect(emit).toHaveBeenCalledTimes(2);
  });
});

describe('AgentSilenceScheduler', () => {
  const cfg = (agentSilentSweepMs: number): ProducersConfig => ({
    mode: 'selfhosted',
    allowedEndpoints: [],
    systemSmtp: undefined,
    failureThreshold: 3,
    failureWindowMs: 900_000,
    weeklyEnabled: false,
    weeklyCron: '0 8 * * 1',
    agentFailureThreshold: null,
    agentFailureWindowMs: 3_600_000,
    agentSilentSweepMs,
  });
  const redis = {
    duplicate: () => ({
      status: 'ready',
      on: () => undefined,
      disconnect: () => undefined,
    }),
  } as unknown as Redis;
  const build = (ms: number) =>
    new AgentSilenceScheduler(
      redis,
      readerOf([]) as unknown as AgentHealthReader,
      {} as NotificationService,
      cfg(ms),
    );

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  it('creates no worker when disabled, and removes a schedule left behind', async () => {
    const scheduler = build(0);
    scheduler.onApplicationBootstrap();
    await Promise.resolve();
    expect(Worker).not.toHaveBeenCalled();
    expect(mockQueue.removeJobScheduler).toHaveBeenCalledWith('agent-silence');
    expect(mockQueue.upsertJobScheduler).not.toHaveBeenCalled();
    await scheduler.onApplicationShutdown();
  });

  it('schedules on its own queue when enabled', async () => {
    const scheduler = build(300_000);
    scheduler.onApplicationBootstrap();
    await Promise.resolve();
    expect(Worker).toHaveBeenCalledWith('agent-health', expect.any(Function), expect.anything());
    expect(mockQueue.upsertJobScheduler).toHaveBeenCalledWith(
      'agent-silence',
      { every: 300_000 },
      expect.anything(),
    );
    await scheduler.onApplicationShutdown();
  });

  it('does not block or fail boot on a Redis fault', async () => {
    mockQueue.upsertJobScheduler.mockRejectedValueOnce(new Error('redis down'));
    const scheduler = build(300_000);
    expect(scheduler.onApplicationBootstrap()).toBeUndefined();
    await scheduler.onApplicationShutdown();
  });
});
