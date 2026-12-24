import { afterEach, expect, it, vi } from 'vitest';
import { realClient } from './api';

afterEach(() => vi.unstubAllGlobals());

it('reads the threshold and sends a value or a null reset on an authenticated PUT', async () => {
  const fetch = vi
    .fn()
    .mockImplementation(() => Promise.resolve(Response.json({ threshold: 5, source: 'default' })));
  vi.stubGlobal('fetch', fetch);
  await expect(realClient.adminGetBreaker()).resolves.toEqual({ threshold: 5, source: 'default' });
  await realClient.adminSetBreaker(3);
  await realClient.adminSetBreaker(null);
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    '/api/admin/breaker',
    expect.objectContaining({ credentials: 'include' }),
  );
  for (const [n, body] of [
    [2, '{"threshold":3}'],
    [3, '{"threshold":null}'],
  ] as const) {
    expect(fetch).toHaveBeenNthCalledWith(
      n,
      '/api/admin/breaker',
      expect.objectContaining({ credentials: 'include', method: 'PUT', body }),
    );
  }
});
