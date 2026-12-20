// add-live-concurrency-view: the lease's LOCAL contract for `firstToken` — set-once, a
// no-op after settle, one `updated` event per accepted call, and a relabel that keeps the
// recorded first token. The Redis contract (exists-only, marker, KEEPTTL) is in the e2e.
import { userPrincipal } from '@polyrouter/shared/server';
import type { Redis } from 'ioredis';
import { InflightRegistry, type InflightEntry } from './inflight-registry';

const entry: InflightEntry = {
  requestId: 'req-1',
  startedAt: 1_700_000_000_000,
  decisionLayer: 'explicit',
  tierAssigned: null,
  modelLabel: 'm',
  providerLabel: 'p',
  protocol: 'openai',
  agentId: 'agent-1',
  stream: true,
};

function build(): {
  reg: InflightRegistry;
  updated: jest.Mock;
  firstToken: jest.Mock;
  relabel: jest.Mock;
} {
  const firstToken = jest.fn().mockResolvedValue(1);
  const relabel = jest.fn().mockResolvedValue(1);
  const redis = {
    defineCommand: jest.fn(),
    inflightMark: jest.fn().mockResolvedValue(1),
    inflightRenew: jest.fn().mockResolvedValue(1),
    inflightClear: jest.fn().mockResolvedValue(1),
    inflightRelabel: relabel,
    inflightFirstToken: firstToken,
  } as unknown as Redis;
  const updated = jest.fn();
  const reg = new InflightRegistry(redis, {
    started: jest.fn(),
    updated,
    settled: jest.fn(),
  });
  return { reg, updated, firstToken, relabel };
}

describe('InflightRegistry lease.firstToken (local contract)', () => {
  it('records the first token once and publishes one updated event', () => {
    const { reg, updated, firstToken } = build();
    const lease = reg.mark(userPrincipal('u-1'), entry);
    lease.firstToken(1_700_000_003_000);
    lease.firstToken(1_700_000_009_000);
    lease.settle();
    expect(firstToken).toHaveBeenCalledTimes(1);
    expect(firstToken.mock.calls[0]![2]).toBe(1_700_000_003_000);
    expect(updated).toHaveBeenCalledTimes(1);
    expect(updated.mock.calls[0]![1]).toMatchObject({ firstTokenAt: 1_700_000_003_000 });
  });

  it('is a no-op after settle: no write, no event', () => {
    const { reg, updated, firstToken } = build();
    const lease = reg.mark(userPrincipal('u-1'), entry);
    lease.settle();
    lease.firstToken(1_700_000_003_000);
    expect(firstToken).not.toHaveBeenCalled();
    expect(updated).not.toHaveBeenCalled();
  });

  it('a later relabel rewrites the entry WITH the recorded first token', () => {
    const { reg, relabel } = build();
    const lease = reg.mark(userPrincipal('u-1'), entry);
    lease.firstToken(1_700_000_003_000);
    lease.relabel({ tierAssigned: 'strong', modelLabel: 'big', providerLabel: 'q' });
    const json = JSON.parse(relabel.mock.calls[0]![2] as string) as Record<string, unknown>;
    expect(json).toMatchObject({
      firstTokenAt: 1_700_000_003_000,
      modelLabel: 'big',
      agentId: 'agent-1',
    });
    lease.settle();
  });

  it('a Redis write that rejects never throws out of the lease', () => {
    const { reg, firstToken } = build();
    firstToken.mockRejectedValue(new Error('redis down'));
    const lease = reg.mark(userPrincipal('u-1'), entry);
    expect(() => lease.firstToken(1_700_000_003_000)).not.toThrow();
    lease.settle();
  });
});
