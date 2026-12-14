import { CLIENT_VERSION_PINS, loadConfig } from '@polyrouter/shared';
import { POLYROUTER_USER_AGENT } from '@polyrouter/shared/server';
import { Redis } from 'ioredis';
import {
  ClientVersionResolver,
  fetchRegistryVersion,
} from '../../src/client-versions/client-version-resolver';
import {
  CLIENT_VERSION_FRESHNESS_MS,
  resolvedKey,
} from '../../src/client-versions/client-version-registry';
import '../../src/redis/redis.config';

const outbound = jest.fn();
jest.mock('undici', () => ({
  ...jest.requireActual<Record<string, unknown>>('undici'),
  fetch: (...args: unknown[]): unknown => outbound(...args),
}));

describe('client version resolution shared through Redis', () => {
  const primary = new Redis(loadConfig<{ REDIS_URL: string }>().REDIS_URL, { lazyConnect: true });
  const secondary = primary.duplicate();

  async function clearPins(): Promise<void> {
    for (const pin of CLIENT_VERSION_PINS) {
      await primary.del(
        ...['value', 'lock', 'failures', 'backoff', 'last-resolution'].map(
          (part) => `client-version:${pin}:${part}`,
        ),
      );
    }
  }

  beforeAll(async () => {
    await Promise.all([primary.connect(), secondary.connect()]);
  });

  beforeEach(clearPins);

  afterAll(async () => {
    try {
      if (primary.status === 'ready') await clearPins();
    } finally {
      primary.disconnect();
      secondary.disconnect();
    }
  });

  it('coalesces concurrent stale lookups across two independent connections', async () => {
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let notifyWorkersEntered!: () => void;
    const workersEntered = new Promise<void>((resolve) => {
      notifyWorkersEntered = resolve;
    });
    const fetch = jest.fn(async () => {
      if (fetch.mock.calls.length === 2) notifyWorkersEntered();
      await gate;
      return '3.0.0';
    });
    const a = new ClientVersionResolver(primary, fetch);
    const b = new ClientVersionResolver(secondary, fetch);
    const signal = new AbortController().signal;
    const first = Promise.all(CLIENT_VERSION_PINS.map((pin) => a.resolve(pin, signal)));
    await workersEntered;
    try {
      await Promise.all(CLIENT_VERSION_PINS.map((pin) => b.resolve(pin, signal)));
      expect(fetch.mock.calls).toHaveLength(2);
    } finally {
      releaseFetch();
      await first;
    }
    for (const pin of CLIENT_VERSION_PINS) {
      expect(await secondary.get(resolvedKey(pin))).toContain('"version":"3.0.0"');
      expect(await primary.pttl(resolvedKey(pin))).toBeGreaterThan(
        CLIENT_VERSION_FRESHNESS_MS - 2_000,
      );
      await b.resolve(pin, signal);
    }
    expect(fetch.mock.calls).toHaveLength(2);
  });

  it('backs off failed lookups in shared storage, doubling and capping the delay', async () => {
    const fetch = jest.fn().mockRejectedValue(new Error('registry unavailable'));
    const a = new ClientVersionResolver(primary, fetch);
    const b = new ClientVersionResolver(secondary, fetch);
    const signal = new AbortController().signal;
    const key = 'client-version:codex:backoff';
    await a.resolve('codex', signal);
    await b.resolve('codex', signal);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await secondary.pttl(key)).toBeGreaterThan(59_000);
    expect(await secondary.pttl(key)).toBeLessThanOrEqual(60_000);
    await primary.del(key);
    await b.resolve('codex', signal);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await primary.pttl(key)).toBeGreaterThan(119_000);
    expect(await primary.pttl(key)).toBeLessThanOrEqual(120_000);
    await primary.del(key);
    await primary.set('client-version:codex:failures', '11');
    await b.resolve('codex', signal);
    expect(await primary.pttl(key)).toBeGreaterThan(CLIENT_VERSION_FRESHNESS_MS - 2_000);
    expect(await primary.pttl(key)).toBeLessThanOrEqual(CLIENT_VERSION_FRESHNESS_MS);
    expect(await primary.get(resolvedKey('codex'))).toBeNull();
  });

  it('sends only the fixed URLs and polyrouter identity, with no body or tenant fields', async () => {
    outbound
      .mockReset()
      .mockImplementation(() => Promise.resolve(Response.json({ version: '3.0.0' })));
    const resolver = new ClientVersionResolver(primary, (pin, signal) =>
      fetchRegistryVersion(pin, signal, () => Promise.resolve(['93.184.216.34'])),
    );
    const signal = new AbortController().signal;
    for (const pin of CLIENT_VERSION_PINS) {
      expect(await resolver.resolve(pin, signal)).toMatchObject({ version: '3.0.0' });
    }
    function requestOptions() {
      return {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': POLYROUTER_USER_AGENT },
        dispatcher: expect.objectContaining({ dispatch: expect.any(Function) }),
        signal: expect.any(AbortSignal),
      };
    }
    expect(outbound.mock.calls).toEqual([
      ['https://registry.npmjs.org/@openai%2Fcodex/latest', requestOptions()],
      ['https://registry.npmjs.org/@anthropic-ai%2Fclaude-code/latest', requestOptions()],
    ]);
  });
});
