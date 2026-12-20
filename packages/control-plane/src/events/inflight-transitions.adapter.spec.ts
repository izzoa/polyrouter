// add-stream-keepalive (task 4.4): the adapter publishes the relabel as
// `inflight.updated` — owner-scoped, with exactly the row shape `inflight.started` has.
import { userPrincipal } from '@polyrouter/shared/server';
import type { InflightEntry } from '../inflight/inflight-registry';
import type { DashboardEvents } from './dashboard-events';
import { InflightTransitionsAdapter } from './inflight-transitions.adapter';

const entry: InflightEntry = {
  requestId: 'req-1',
  startedAt: 1_700_000_000_000,
  decisionLayer: 'cascade',
  tierAssigned: 'heavy',
  modelLabel: 'mimo-v2.6-pro',
  providerLabel: 'XiaomiMiMo',
  protocol: 'openai',
};

describe('InflightTransitionsAdapter', () => {
  it('publishes updated to the OWNER with the same row shape as started', () => {
    const publishToOwner = jest.fn();
    const adapter = new InflightTransitionsAdapter({
      publishToOwner,
    } as unknown as DashboardEvents);
    const owner = userPrincipal('u-1');
    adapter.started(owner, entry);
    adapter.updated(owner, entry);
    expect(publishToOwner).toHaveBeenCalledTimes(2);
    const calls = publishToOwner.mock.calls as Array<[unknown, { type: string; row: unknown }]>;
    const [p1, started] = calls[0]!;
    const [p2, updated] = calls[1]!;
    expect(p1).toBe(owner);
    expect(p2).toBe(owner);
    expect(started.type).toBe('inflight.started');
    expect(updated.type).toBe('inflight.updated');
    expect(updated.row).toEqual(started.row);
    expect(updated.row).toEqual({
      id: 'req-1',
      startedAt: 1_700_000_000_000,
      decisionLayer: 'cascade',
      tierAssigned: 'heavy',
      modelLabel: 'mimo-v2.6-pro',
      providerLabel: 'XiaomiMiMo',
      protocol: 'openai',
      status: 'running',
      // add-live-concurrency-view: additive fields, defaulted for an entry without them.
      agentId: null,
      stream: false,
      firstTokenAt: null,
      phase: 'running',
    });
  });

  it('carries the agent, stream flag, first token and the derived phase', () => {
    const publishToOwner = jest.fn();
    const adapter = new InflightTransitionsAdapter({
      publishToOwner,
    } as unknown as DashboardEvents);
    const owner = userPrincipal('u-1');
    adapter.started(owner, { ...entry, agentId: 'agent-7', stream: true });
    adapter.updated(owner, {
      ...entry,
      agentId: 'agent-7',
      stream: true,
      firstTokenAt: 1_700_000_004_000,
    });
    const calls = publishToOwner.mock.calls as Array<[unknown, { row: Record<string, unknown> }]>;
    expect(calls[0]![1].row).toMatchObject({
      agentId: 'agent-7',
      stream: true,
      firstTokenAt: null,
      phase: 'waiting',
    });
    expect(calls[1]![1].row).toMatchObject({
      agentId: 'agent-7',
      stream: true,
      firstTokenAt: 1_700_000_004_000,
      phase: 'streaming',
    });
    // Metadata only: no name, no body.
    expect(Object.keys(calls[1]![1].row)).not.toEqual(
      expect.arrayContaining(['agentName', 'content']),
    );
  });
});
