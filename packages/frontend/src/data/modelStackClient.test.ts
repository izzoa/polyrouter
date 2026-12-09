import { afterEach, describe, expect, it, vi } from 'vitest';
import { realClient, type ModelStackView } from './api';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Stubs `fetch` with one JSON answer and returns the spy, so a test can read back what the
 * client actually sent. */
function stubFetch(answer: unknown) {
  const fetcher = vi
    .fn()
    .mockImplementation(() => Promise.resolve(new Response(JSON.stringify(answer))));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

const VIEW: ModelStackView = {
  metric: 'tokens',
  bucket: 'day',
  series: [
    {
      key: 'sonnet-4',
      label: 'Sonnet 4',
      total: 1200,
      points: [{ bucket: '2026-12-08T00:00:00.000Z', value: 1200 }],
    },
  ],
  other: null,
};

describe('the by-model timeseries client call (add-model-stack-chart)', () => {
  it('GETs its own path with exactly from, to, bucket, metric and limit', async () => {
    const fetcher = stubFetch(VIEW);
    const out = await realClient.timeseriesByModel(
      { from: '2026-12-03T10:00:00.000Z', to: '2026-12-10T10:00:00.000Z' },
      'day',
      'tokens',
      3,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url, 'http://dashboard.invalid');
    // A GET sends no method of its own.
    expect(init.method).toBeUndefined();
    expect(parsed.pathname).toBe('/api/analytics/timeseries/by-model');
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      from: '2026-12-03T10:00:00.000Z',
      to: '2026-12-10T10:00:00.000Z',
      bucket: 'day',
      metric: 'tokens',
      limit: '3',
    });
    // The stubbed body comes back as the shared view, untouched.
    expect(out).toEqual(VIEW);
  });

  it('does not read the existing timeseries path', async () => {
    const fetcher = stubFetch(VIEW);
    await realClient.timeseriesByModel(
      { from: '2026-12-09T10:00:00.000Z', to: '2026-12-10T10:00:00.000Z' },
      'hour',
      'spend',
      3,
    );
    const [url] = fetcher.mock.calls[0] as [string];
    expect(new URL(url, 'http://dashboard.invalid').pathname).not.toBe('/api/analytics/timeseries');
  });
});
