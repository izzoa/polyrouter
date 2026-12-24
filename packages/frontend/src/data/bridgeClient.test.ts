import { afterEach, describe, expect, it, vi } from 'vitest';
import { realClient } from './api';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Stubs `fetch` with one JSON answer and returns the spy, so a test can read back what the
 * client actually sent: the method, the encoded path and the body. */
function stubFetch(answer: unknown, status = 200) {
  const fetcher = vi
    .fn()
    .mockImplementation(() => Promise.resolve(new Response(JSON.stringify(answer), { status })));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

const sent = (fetcher: ReturnType<typeof stubFetch>) => {
  const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
  return { url: String(url), method: init.method, body: init.body };
};

describe('the batch-bridge client calls (add-batch-bridge)', () => {
  it('PATCHes an agent with exactly the readiness flag, to an encoded path', async () => {
    const fetcher = stubFetch({ id: 'a/1', name: 'n', bridgeReady: true });
    const out = await realClient.patchAgent('a/1', { bridgeReady: true });
    expect(sent(fetcher)).toMatchObject({
      url: '/api/agents/a%2F1',
      method: 'PATCH',
      body: JSON.stringify({ bridgeReady: true }),
    });
    expect(out.bridgeReady).toBe(true);
  });

  it('PATCHes an agent’s model list alone (add-model-listing-scope)', async () => {
    const fetcher = stubFetch({ id: 'a1', name: 'n', modelListing: 'tiers' });
    const out = await realClient.patchAgent('a1', { modelListing: 'tiers' });
    expect(sent(fetcher)).toMatchObject({
      url: '/api/agents/a1',
      method: 'PATCH',
      body: JSON.stringify({ modelListing: 'tiers' }),
    });
    expect(out.modelListing).toBe('tiers');
  });

  it('sends a tier its interactive mode and reads the open bridged-job count back', async () => {
    const fetcher = stubFetch({
      id: 't1',
      key: 'k',
      interactiveMode: 'refuse',
      openBridgedJobs: 3,
    });
    const out = await realClient.updateTier('t1', { interactiveMode: 'refuse' });
    expect(sent(fetcher)).toMatchObject({
      url: '/api/routing/tiers/t1',
      method: 'PATCH',
      body: JSON.stringify({ interactiveMode: 'refuse' }),
    });
    expect(out.interactiveMode).toBe('refuse');
    expect(out.openBridgedJobs).toBe(3);
  });

  it('PATCHes the deadline alone for a stored bridge, naming no interactive mode', async () => {
    const fetcher = stubFetch({
      id: 't1',
      key: 'k',
      interactiveMode: 'bridge',
      bridgeAttemptDeadlineMs: 7_200_000,
      bridgeTurnTotalMs: 86_400_000,
      bridgeCacheTtl: 'keep',
    });
    const out = await realClient.updateTier('t1', { bridgeAttemptDeadlineMs: 7_200_000 });
    expect(sent(fetcher)).toMatchObject({
      url: '/api/routing/tiers/t1',
      method: 'PATCH',
      body: JSON.stringify({ bridgeAttemptDeadlineMs: 7_200_000 }),
    });
    expect(out.bridgeAttemptDeadlineMs).toBe(7_200_000);
    expect(out.bridgeTurnTotalMs).toBe(86_400_000);
  });

  it('sends the mode and the deadline in one PATCH when the bridge is turned on', async () => {
    const fetcher = stubFetch({ id: 't1', key: 'k', interactiveMode: 'bridge' });
    await realClient.updateTier('t1', {
      interactiveMode: 'bridge',
      bridgeAttemptDeadlineMs: 7_200_000,
    });
    expect(sent(fetcher).body).toBe(
      JSON.stringify({ interactiveMode: 'bridge', bridgeAttemptDeadlineMs: 7_200_000 }),
    );
  });

  it('PATCHes the cache lifetime alone, naming no interactive mode and no deadline', async () => {
    const fetcher = stubFetch({ id: 't1', key: 'k', bridgeCacheTtl: '1h' });
    const out = await realClient.updateTier('t1', { bridgeCacheTtl: '1h' });
    expect(sent(fetcher)).toMatchObject({ url: '/api/routing/tiers/t1', method: 'PATCH' });
    expect(sent(fetcher).body).toBe(JSON.stringify({ bridgeCacheTtl: '1h' }));
    expect(out.bridgeCacheTtl).toBe('1h');
  });

  it('carries the server’s reason for a refused deadline', async () => {
    stubFetch(
      {
        statusCode: 400,
        error: 'Bad Request',
        message: ['bridgeAttemptDeadlineMs must not be less than 600000'],
      },
      400,
    );
    await expect(realClient.updateTier('t1', { bridgeAttemptDeadlineMs: 1 })).rejects.toMatchObject(
      {
        status: 400,
        message: 'bridgeAttemptDeadlineMs must not be less than 600000',
      },
    );
  });

  it('reads the open bridged-job count off a tier delete', async () => {
    const fetcher = stubFetch({ deleted: true, openBridgedJobs: 2 });
    const out = await realClient.deleteTier('t1');
    expect(sent(fetcher)).toMatchObject({ url: '/api/routing/tiers/t1', method: 'DELETE' });
    expect(out).toEqual({ deleted: true, openBridgedJobs: 2 });
  });

  it('rejects a refused agent write instead of answering as if it had been saved', async () => {
    stubFetch({ message: 'nope' }, 500);
    await expect(realClient.patchAgent('a1', { bridgeReady: true })).rejects.toMatchObject({
      status: 500,
    });
  });
});
