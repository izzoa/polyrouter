import { POLYROUTER_USER_AGENT } from '@polyrouter/shared/server';
import { fetchRegistryVersion } from './client-version-resolver';

const fetchMock = jest.fn();
jest.mock('undici', () => ({
  ...jest.requireActual<Record<string, unknown>>('undici'),
  fetch: (...args: unknown[]): unknown => fetchMock(...args),
}));

const signal = new AbortController().signal;
const dns = () => Promise.resolve(['93.184.216.34']);

beforeEach(() => fetchMock.mockReset());

it.each([
  ['codex', 'https://registry.npmjs.org/@openai%2Fcodex/latest', '1.0.0'],
  ['claude-code', 'https://registry.npmjs.org/@anthropic-ai%2Fclaude-code/latest', '2.2.1'],
] as const)('reads the %s latest release using polyrouter identity', async (pin, url, version) => {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ version, other: 'ignored' })));
  await expect(fetchRegistryVersion(pin, signal, dns)).resolves.toBe(version);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith(
    url,
    expect.objectContaining({
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': POLYROUTER_USER_AGENT },
    }),
  );
});

it.each([
  ['pre-release', '0.178.0-alpha.1', 200, /Invalid registry version/],
  ['below floor', '0.156.1', 200, /Invalid registry version/],
  ['non-200 success status', '0.178.1', 201, /unexpected status 201/],
  ['registry error', '0.178.1', 503, /unexpected status 503/],
  ['redirect', '0.178.1', 302, /unexpected status 302/],
  ['oversized response', 'x'.repeat(257 * 1024), 200, /max size cap/],
] as const)('rejects %s', async (_name, version, status, error) => {
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify({ version }), {
      status,
      headers: { Location: 'https://elsewhere.example/' },
    }),
  );
  await expect(fetchRegistryVersion('codex', signal, dns)).rejects.toThrow(error);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
