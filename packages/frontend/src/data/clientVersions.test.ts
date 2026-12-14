import { afterEach, expect, it, vi } from 'vitest';
import { realClient } from './api';
import { DEFAULT_CLIENT_VERSIONS } from '../test/fakeClient';

afterEach(() => vi.unstubAllGlobals());

it('reads the admin setting and sends only the mode on an authenticated PUT', async () => {
  const fetch = vi
    .fn()
    .mockImplementationOnce(() => Promise.resolve(Response.json(DEFAULT_CLIENT_VERSIONS)))
    .mockImplementationOnce(() =>
      Promise.resolve(Response.json({ ...DEFAULT_CLIENT_VERSIONS, mode: 'latest' })),
    );
  vi.stubGlobal('fetch', fetch);
  await expect(realClient.adminGetClientVersions()).resolves.toEqual(DEFAULT_CLIENT_VERSIONS);
  await expect(realClient.adminSetClientVersionMode('latest')).resolves.toMatchObject({
    mode: 'latest',
  });
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    '/api/admin/settings/client-versions',
    expect.objectContaining({ credentials: 'include' }),
  );
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    '/api/admin/settings/client-versions',
    expect.objectContaining({ credentials: 'include', method: 'PUT', body: '{"mode":"latest"}' }),
  );
});
