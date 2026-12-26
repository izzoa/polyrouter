/** The default-tier client call and state action (add-agent-default-tier task 5.1). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppStore } from '../state/appState';
import { FakeApiClient } from '../test/fakeClient';
import { ApiError, realClient } from './api';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('setAgentDefaultTier', () => {
  it.each(['heavy', null])('PUTs exactly { tierKey: %s } to an encoded path', async (tierKey) => {
    const fetcher = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify({ id: 'a/1' }), { status: 200 })),
      );
    vi.stubGlobal('fetch', fetcher);
    await realClient.setAgentDefaultTier('a/1', tierKey);
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect([String(url), init.method, init.body]).toEqual([
      '/api/agents/a%2F1/default-tier',
      'PUT',
      JSON.stringify({ tierKey }),
    ]);
  });

  it('is optimistic, then restores the stored key and keeps the choice on a refusal', async () => {
    const fake = new FakeApiClient();
    await fake.createAgent({ name: 'a', harness: 'curl' });
    const store = createAppStore(fake);
    const [agent] = await fake.listAgents();
    store.setState('agents', [{ ...agent!, harness: 'curl' }]);
    fake.setAgentDefaultTierFailure = new ApiError(422, 'Unprocessable Entity', 'no tier');

    const write = store.setAgentDefaultTier(store.state.agents[0]!, 'default');
    expect(store.state.agents[0]!.defaultTierKey).toBe('default');
    await write;

    expect(store.state.agents[0]!.defaultTierKey).toBeNull();
    expect(store.state.agentDefaultTierFailed[agent!.id]).toEqual({ tierKey: 'default' });
    expect(store.state.agentDefaultTierSaving[agent!.id]).toBe(false);
  });
});
