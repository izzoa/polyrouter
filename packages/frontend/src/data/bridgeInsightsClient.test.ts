import { afterEach, describe, expect, it, vi } from 'vitest';
import { realClient, type BatchesQuery } from './api';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Stubs `fetch` with one JSON answer and returns the spy, so a test can read back what the
 * client actually sent. */
function stubFetch(answer: unknown = { rows: [], nextCursor: null }) {
  const fetcher = vi
    .fn()
    .mockImplementation(() => Promise.resolve(new Response(JSON.stringify(answer))));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

/** The one request sent: its method (a GET sends none), its path and its query. */
function sent(fetcher: ReturnType<typeof stubFetch>) {
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
  const parsed = new URL(url, 'http://dashboard.invalid');
  return {
    method: init.method,
    path: parsed.pathname,
    query: Object.fromEntries(parsed.searchParams),
  };
}

describe('the bridge operating-view client calls (add-bridge-dashboard)', () => {
  it('reads what the bridge holds from its own path, with no parameter', async () => {
    const fetcher = stubFetch({ running: 3 });
    const out = await realClient.bridgeHeld();
    expect(sent(fetcher)).toEqual({
      method: undefined,
      path: '/api/analytics/bridge/held',
      query: {},
    });
    expect(out.running).toBe(3);
  });

  it('reads the summary over the range it is given, as `from` and `to`', async () => {
    const fetcher = stubFetch({ wait: { entries: [] } });
    const out = await realClient.bridgeSummary({
      from: '2026-11-25T10:00:00.000Z',
      to: '2026-12-02T10:00:00.000Z',
    });
    expect(sent(fetcher)).toEqual({
      method: undefined,
      path: '/api/analytics/bridge/summary',
      query: { from: '2026-11-25T10:00:00.000Z', to: '2026-12-02T10:00:00.000Z' },
    });
    expect(out.wait.entries).toEqual([]);
  });

  it.each<{ name: string; query: BatchesQuery; expected: Record<string, string> }>([
    {
      name: 'the bridged jobs',
      query: { limit: 50, origin: 'bridge' },
      expected: { limit: '50', origin: 'bridge' },
    },
    {
      name: 'the `/v1/batches` jobs',
      query: { limit: 50, origin: 'api' },
      expected: { limit: '50', origin: 'api' },
    },
    { name: 'every job, for All', query: { limit: 50, origin: 'all' }, expected: { limit: '50' } },
    { name: 'every job, with no filter named', query: { limit: 50 }, expected: { limit: '50' } },
    {
      name: 'the active bridged jobs',
      query: { active: true, origin: 'bridge' },
      expected: { active: '1', origin: 'bridge' },
    },
    { name: 'the active jobs of every origin', query: { active: true }, expected: { active: '1' } },
  ])('lists $name', async ({ query, expected }) => {
    const fetcher = stubFetch();
    await realClient.batches(query);
    expect(sent(fetcher)).toEqual({ method: undefined, path: '/api/batches', query: expected });
  });
});
