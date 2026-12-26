import { Logger } from '@nestjs/common';
import { userPrincipal } from '@polyrouter/shared/server';
import { Redis } from 'ioredis';
import { NotificationProducers, type BudgetEventArgs } from './notification-producers';
import { renderEvent, type NotificationEvent } from '../notifications/notification.types';
import type { NotificationService } from '../notifications/notification.service';
import type { ProducersConfig } from './producers.config';

const PRINCIPAL = userPrincipal('u1');

function make(evalResult: number | Error) {
  const emit = jest.fn().mockResolvedValue(undefined);
  const notifications = { emit } as unknown as NotificationService;
  const redis = {
    eval:
      evalResult instanceof Error
        ? jest.fn().mockRejectedValue(evalResult)
        : jest.fn().mockResolvedValue(evalResult),
  } as unknown as Redis;
  const cfg: ProducersConfig = {
    mode: 'selfhosted',
    allowedEndpoints: [],
    systemSmtp: undefined,
    failureThreshold: 3,
    failureWindowMs: 900_000,
    weeklyEnabled: false,
    weeklyCron: '0 8 * * 1',
    agentFailureThreshold: null,
    agentFailureWindowMs: 3_600_000,
    agentSilentSweepMs: 0,
  };
  return { producers: new NotificationProducers(notifications, redis, cfg), emit };
}

describe('NotificationProducers.bridgeFailed (add-bridge-fallback D12)', () => {
  const failure = {
    ownerUserId: 'u1',
    agentId: 'ag1',
    tier: 'night',
    attempts: 2,
    entries: 3,
    reason: 'exhausted',
    lastKind: 'rate_limit',
    turnId: 'job-1',
  } as const;

  it('emits metadata only, deduped per owner, agent and tier', () => {
    const { producers, emit } = make(1);
    producers.bridgeFailed(failure);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({
      type: 'bridge_failed',
      scope: { ownerUserId: 'u1', agentId: 'ag1', lifecycleId: 'night' },
      fields: {
        tier: 'night',
        attempts: 2,
        entries: 3,
        reason: 'exhausted',
        lastKind: 'rate_limit',
        turnId: 'job-1',
      },
    });
    producers.bridgeFailed({ ...failure, agentId: null });
    expect((emit.mock.calls[1]![0] as { scope: object }).scope).toEqual({
      ownerUserId: 'u1',
      lifecycleId: 'night',
    });
  });

  const producersOver = (emit: () => unknown): NotificationProducers =>
    new NotificationProducers(
      { emit } as unknown as NotificationService,
      { eval: () => Promise.resolve(1) } as unknown as Redis,
      {
        mode: 'selfhosted',
        allowedEndpoints: [],
        systemSmtp: undefined,
        failureThreshold: 3,
        failureWindowMs: 900_000,
        weeklyEnabled: false,
        weeklyCron: '0 8 * * 1',
        agentFailureThreshold: null,
        agentFailureWindowMs: 3_600_000,
        agentSilentSweepMs: 0,
      },
    );

  it('swallows and logs a throwing emit', () => {
    const producers = producersOver(() => {
      throw new Error('notification service down');
    });
    const warn = jest.spyOn(producers['logger'], 'warn').mockImplementation(() => undefined);
    expect(() => producers.bridgeFailed(failure)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('bridge_failed emit skipped'));
  });

  it('never waits for the channel: it returns while the emit is still pending', () => {
    const producers = producersOver(() => new Promise<void>(() => undefined));
    expect(producers.bridgeFailed(failure)).toBeUndefined();
  });
});

describe('NotificationProducers.providerDown', () => {
  it('emits an owner-scoped provider_down with the provider name', () => {
    const { producers, emit } = make(1);
    producers.providerDown('prov-1', 'OpenAI', 'u1');
    expect(emit).toHaveBeenCalledWith({
      type: 'provider_down',
      scope: { ownerUserId: 'u1', providerId: 'prov-1' },
      fields: { providerName: 'OpenAI' },
    });
  });
});

describe('NotificationProducers.budgetAlert / budgetBlock', () => {
  it('emits an owner+limit-scoped budget_alert with formatted money and channelIds', () => {
    const { producers, emit } = make(1);
    producers.budgetAlert({
      ownerUserId: 'u1',
      agentId: 'ag1',
      budgetId: 'b1',
      periodId: '2026-03-15',
      name: 'Cap',
      spendEstimated: false,
      meteringBasis: 'cash',
      spent: 12_000_000,
      threshold: 10_000_000,
      channelIds: ['ch1'],
    });
    expect(emit).toHaveBeenCalledWith({
      type: 'budget_alert',
      scope: { ownerUserId: 'u1', agentId: 'ag1', limitId: 'b1', lifecycleId: '2026-03-15' },
      fields: { limitName: 'Cap', spent: '$12.00', threshold: '$10.00' },
      channelIds: ['ch1'],
    });
  });

  it('omits channelIds when empty and agentId when absent (budget_block)', () => {
    const { producers, emit } = make(1);
    producers.budgetBlock({
      ownerUserId: 'u1',
      budgetId: 'b1',
      periodId: 'p',
      name: 'Cap',
      spendEstimated: false,
      meteringBasis: 'cash',
      spent: 0,
      threshold: 5_000_000,
      channelIds: [],
    });
    expect(emit).toHaveBeenCalledWith({
      type: 'budget_block',
      scope: { ownerUserId: 'u1', limitId: 'b1', lifecycleId: 'p' },
      fields: { limitName: 'Cap', spent: '$0.00', threshold: '$5.00' },
    });
  });
});

describe('NotificationProducers: the metering basis on a budget notice (stop-pricing-subscriptions D8)', () => {
  const args = (meteringBasis: string): BudgetEventArgs => ({
    ownerUserId: 'u1',
    budgetId: 'b1',
    periodId: 'p',
    name: 'Cap',
    spendEstimated: false,
    meteringBasis,
    spent: 7_000_000,
    threshold: 3_000_000,
    channelIds: [],
  });
  const emitted = (emit: jest.Mock): NotificationEvent =>
    emit.mock.calls[0]![0] as NotificationEvent;

  it.each(['budgetAlert', 'budgetBlock'] as const)(
    '%s carries the basis ONLY for a notional budget, and the rendered notice follows it',
    (method) => {
      const notional = make(1);
      notional.producers[method](args('notional'));
      expect(emitted(notional.emit).fields).toMatchObject({ meteringBasis: 'notional' });
      expect(renderEvent(emitted(notional.emit)).body).toContain(
        'also counts subscription usage recorded at API rates before subscriptions stopped being priced',
      );

      const cash = make(1);
      cash.producers[method](args('cash'));
      expect(emitted(cash.emit).fields).not.toHaveProperty('meteringBasis');
      expect(renderEvent(emitted(cash.emit)).body).not.toContain('subscription');
    },
  );

  it('adds no payload field of its own: a notional notice differs from a cash one by the basis alone', () => {
    const n = make(1);
    const c = make(1);
    n.producers.budgetAlert(args('notional'));
    c.producers.budgetAlert(args('cash'));
    expect(Object.keys(emitted(n.emit).fields).sort()).toEqual(
      [...Object.keys(emitted(c.emit).fields), 'meteringBasis'].sort(),
    );
  });
});

describe('NotificationProducers.onRequestFailed', () => {
  it('emits a spike exactly when the counter reaches the threshold', async () => {
    const { producers, emit } = make(3);
    await producers.onRequestFailed(PRINCIPAL);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]![0]).toMatchObject({
      type: 'request_failures_spike',
      scope: { ownerUserId: 'u1' },
      fields: { count: 3 },
    });
  });

  it('does not emit below the threshold', async () => {
    const { producers, emit } = make(2);
    await producers.onRequestFailed(PRINCIPAL);
    expect(emit).not.toHaveBeenCalled();
  });

  it('does not re-emit above the threshold (only on equality)', async () => {
    const { producers, emit } = make(4);
    await producers.onRequestFailed(PRINCIPAL);
    expect(emit).not.toHaveBeenCalled();
  });

  it('swallows a Redis fault (never throws, never emits)', async () => {
    const { producers, emit } = make(new Error('redis down'));
    await expect(producers.onRequestFailed(PRINCIPAL)).resolves.toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('NotificationProducers.batchStalled (add-batch-inference task 4.10)', () => {
  it('emits one metadata-only event per (job, kind), keyed so a re-entry is a new lifecycle', () => {
    const { producers, emit } = make(1);
    const emitted = () =>
      emit.mock.calls.map(
        (c) =>
          c[0] as { type: string; scope: Record<string, unknown>; fields: Record<string, unknown> },
      );
    const base = {
      ownerUserId: 'u1',
      agentId: 'ag1',
      jobId: 'job-1',
      status: 'submission_unknown',
      stalledMinutes: 42,
      modelId: 'model-1',
    };
    producers.batchStalled({ ...base, kind: 'submission_unknown' });
    producers.batchStalled({ ...base, kind: 'upstream_status_unknown', status: 'in_progress' });
    expect(emitted()).toHaveLength(2);
    const [first, second] = emitted();
    expect(first!.type).toBe('batch_stalled');
    expect(first!.scope).toEqual({
      ownerUserId: 'u1',
      agentId: 'ag1',
      limitId: 'job-1',
      lifecycleId: 'job-1|submission_unknown',
    });
    // The two stalls are DIFFERENT lifecycles, so the anti-spam window cannot
    // merge them; a repeat of the same one dedups on the scope key.
    expect(second!.scope.lifecycleId).toBe('job-1|upstream_status_unknown');
    expect(first!.fields).toEqual({
      jobId: 'job-1',
      reason: 'submission_unknown',
      status: 'submission_unknown',
      stalledMinutes: 42,
      model: 'model-1',
    });
    // Metadata only (invariant 8): no item, no custom_id, no upstream text.
    expect(JSON.stringify(first)).not.toMatch(/prompt|custom_id|message/i);
  });

  it('never throws into its caller, so a failing notification path cannot delay a sweep', () => {
    const producers = new NotificationProducers(
      {
        emit: () => {
          throw new Error('notification service down');
        },
      } as unknown as NotificationService,
      { eval: () => Promise.resolve(1) } as unknown as Redis,
      {
        mode: 'selfhosted',
        allowedEndpoints: [],
        systemSmtp: undefined,
        failureThreshold: 3,
        failureWindowMs: 900_000,
        weeklyEnabled: false,
        weeklyCron: '0 8 * * 1',
        agentFailureThreshold: null,
        agentFailureWindowMs: 3_600_000,
        agentSilentSweepMs: 0,
      },
    );
    expect(() =>
      producers.batchStalled({
        ownerUserId: 'u1',
        jobId: 'j',
        kind: 'submission_unknown',
        status: 'submission_unknown',
        stalledMinutes: 1,
        modelId: 'm',
      }),
    ).not.toThrow();
  });
});

describe('NotificationProducers.bridgeCacheBelowBreakeven (add-bridge-cache-policy D13)', () => {
  const below = {
    ownerUserId: 'u1',
    agentId: 'ag1',
    tier: 'night',
    modelId: 'model-1',
    model: 'claude-sonnet-5-5',
    ttl: '1h',
    day: '20261201',
    readPercent: 60,
    breakEvenPercent: 95,
    turns: 20,
    gapLe5mPercent: 40,
    gapLe1hPercent: 35,
    gapGt1hPercent: 25,
  } as const;
  /** The only fields the notice may carry: names, whole percents and a count. */
  const ALLOWED = [
    'tier',
    'model',
    'ttl',
    'readPercent',
    'breakEvenPercent',
    'turns',
    'gapLe5mPercent',
    'gapLe1hPercent',
    'gapGt1hPercent',
  ];

  it('scopes the alert to the owner, the agent and the day’s bucket', () => {
    const { producers, emit } = make(1);
    producers.bridgeCacheBelowBreakeven(below);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]![0]).toMatchObject({
      type: 'bridge_cache_below_breakeven',
      scope: {
        ownerUserId: 'u1',
        agentId: 'ag1',
        lifecycleId: 'night|model-1|1h|20261201',
      },
    });
    expect(Object.keys((emit.mock.calls[0]![0] as { scope: object }).scope).sort()).toEqual([
      'agentId',
      'lifecycleId',
      'ownerUserId',
    ]);
  });

  it('carries only the allowed metadata fields, each a string or a number', () => {
    const { producers, emit } = make(1);
    producers.bridgeCacheBelowBreakeven(below);
    producers.bridgeCacheBelowBreakeven({ ...below, breakEvenPercent: 'never' });
    for (const [event] of emit.mock.calls) {
      const fields = (event as { fields: Record<string, unknown> }).fields;
      expect(Object.keys(fields).sort()).toEqual([...ALLOWED].sort());
      for (const value of Object.values(fields)) {
        expect(['string', 'number']).toContain(typeof value);
      }
    }
  });

  it('swallows a throwing emit and logs its message without the payload', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const producers = new NotificationProducers(
        {
          emit: () => {
            throw new Error('queue down');
          },
        } as unknown as NotificationService,
        {} as unknown as Redis,
        {
          mode: 'selfhosted',
          allowedEndpoints: [],
          systemSmtp: undefined,
          failureThreshold: 3,
          failureWindowMs: 900_000,
          weeklyEnabled: false,
          weeklyCron: '0 8 * * 1',
          agentFailureThreshold: null,
          agentFailureWindowMs: 3_600_000,
          agentSilentSweepMs: 0,
        },
      );
      expect(() => producers.bridgeCacheBelowBreakeven(below)).not.toThrow();
      expect(warn.mock.calls.flat()).toEqual([
        'bridge_cache_below_breakeven emit skipped: queue down',
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('NotificationProducers: the per-agent failure alert (add-agent-health-alerts)', () => {
  /** An in-memory stand-in for the counter's INCR script, per key. */
  function build(threshold: number | null, labelOf?: () => Promise<string | null>) {
    const counts = new Map<string, number>();
    const evalFn = jest.fn((_lua: string, _n: number, key: string) => {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return Promise.resolve(n);
    });
    const emit = jest.fn().mockResolvedValue(undefined);
    const labels = jest.fn(labelOf ?? (() => Promise.resolve('nightly')));
    const producers = new NotificationProducers(
      { emit } as unknown as NotificationService,
      { eval: evalFn } as unknown as Redis,
      {
        mode: 'selfhosted',
        allowedEndpoints: [],
        systemSmtp: undefined,
        failureThreshold: 100,
        failureWindowMs: 900_000,
        weeklyEnabled: false,
        weeklyCron: '0 8 * * 1',
        agentFailureThreshold: threshold,
        agentFailureWindowMs: 3_600_000,
        agentSilentSweepMs: 0,
      },
      { labelOf: labels },
    );
    return { producers, emit, evalFn, labels };
  }
  const fail = async (p: NotificationProducers, agentId: string | null, times: number) => {
    for (let i = 0; i < times; i += 1) await p.onRequestFailed(PRINCIPAL, agentId);
  };
  const agentEvents = (emit: jest.Mock): NotificationEvent[] =>
    emit.mock.calls
      .map((c) => c[0] as NotificationEvent)
      .filter((e) => e.type === 'agent_failures_spike');

  it('alerts at the threshold, once per window', async () => {
    const { producers, emit, labels } = build(3);
    await fail(producers, 'a1', 2);
    expect(emit).not.toHaveBeenCalled();
    await fail(producers, 'a1', 3);
    expect(agentEvents(emit)).toEqual([
      {
        type: 'agent_failures_spike',
        scope: { ownerUserId: 'u1', agentId: 'a1', lifecycleId: expect.any(String) },
        fields: { agentName: 'nightly', count: 3 },
      },
    ]);
    expect(labels).toHaveBeenCalledTimes(1);
    expect(labels).toHaveBeenCalledWith('u1', 'a1');
  });

  it('counts agents independently', async () => {
    const { producers, emit } = build(3);
    await fail(producers, 'a1', 2);
    await fail(producers, 'a2', 2);
    expect(emit).not.toHaveBeenCalled();
  });

  it('leaves the owner-wide counter as it was', async () => {
    const { producers, evalFn } = build(3);
    await fail(producers, 'a1', 1);
    expect(evalFn.mock.calls.map((c) => c[2])).toEqual([
      expect.stringMatching(/^spike:u1:\d+$/),
      expect.stringMatching(/^spike:agent:u1:a1:\d+$/),
    ]);
  });

  it.each([
    ['the threshold is unset', null, 'a1'],
    ['there is no agent', 1, null],
  ])('makes no per-agent call when %s', async (_name, threshold, agentId) => {
    const { producers, emit, evalFn } = build(threshold);
    await fail(producers, agentId, 2);
    expect(evalFn).toHaveBeenCalledTimes(2);
    expect(emit).not.toHaveBeenCalled();
  });

  it('contains a Redis fault', async () => {
    const { producers, emit, evalFn } = build(1);
    evalFn.mockRejectedValue(new Error('redis down'));
    await expect(producers.onRequestFailed(PRINCIPAL, 'a1')).resolves.toBeUndefined();
    expect(emit).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', () => Promise.reject(new Error('db down'))],
    ['finds nothing', () => Promise.resolve(null)],
    ['hangs', () => new Promise<string | null>(() => undefined)],
  ])('names it generically when the name lookup %s', async (_name, labelOf) => {
    const { producers, emit } = build(1, labelOf);
    await producers.onRequestFailed(PRINCIPAL, 'a1');
    expect(agentEvents(emit)[0]?.fields['agentName']).toBe('an agent');
  });

  it('does not wait for the emit', async () => {
    const { producers, emit } = build(1);
    emit.mockReturnValue(new Promise<void>(() => undefined));
    await expect(producers.onRequestFailed(PRINCIPAL, 'a1')).resolves.toBeUndefined();
  });
});
