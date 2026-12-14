import { type ClientVersionMode } from '@polyrouter/shared';
import { CLIENT_VERSION_FRESHNESS_MS } from './client-version-registry';
import { ClientVersionsService } from './client-versions.service';

function setup(
  mode: ClientVersionMode,
  options: { version?: string; age?: number; override?: string; unreadable?: boolean } = {},
) {
  const at = Date.now() - (options.age ?? 0);
  const version = options.version ?? '0.178.0';
  const settings = {
    getClientVersionMode: jest.fn(() => Promise.resolve(mode)),
    setClientVersionMode: jest.fn((_mode: ClientVersionMode) => Promise.resolve()),
  };
  const cache = {
    mget: jest.fn(() =>
      options.unreadable
        ? Promise.reject(new Error('unavailable'))
        : Promise.resolve([JSON.stringify({ version, at }), null]),
    ),
  };
  const service = new ClientVersionsService(
    {
      MODE: 'selfhosted',
      CLIENT_VERSION_RESOLUTION_ENABLED: true,
      CHATGPT_CATALOG_CLIENT_VERSION: options.override,
    },
    settings,
    cache,
  );
  return { service, settings, cache };
}

describe('client version snapshot', () => {
  it.each([
    ['pinned ignores a fresh value', 'pinned', {}, '0.177.4', 'bundled'],
    ['latest uses a fresh value', 'latest', {}, '0.178.0', 'resolved'],
    ['latest ignores a below-floor value', 'latest', { version: '0.99.0' }, '0.177.4', 'bundled'],
    [
      'latest ignores a stale value',
      'latest',
      { age: CLIENT_VERSION_FRESHNESS_MS },
      '0.177.4',
      'bundled',
    ],
    [
      'latest uses an override even below the floor',
      'latest',
      { override: '0.1.0' },
      '0.1.0',
      'override',
    ],
    ['pinned uses an override', 'pinned', { override: '0.1.0' }, '0.1.0', 'override'],
    ['an unreadable cache falls back', 'latest', { unreadable: true }, '0.177.4', 'bundled'],
  ] as const)('%s', async (_label, mode, options, version, source) => {
    const { service } = setup(mode, options);
    await service.refresh();
    expect(service.effective('codex')).toBe(version);
    expect(service.status().pins.codex.source).toBe(source);
    expect(service.effective('claude-code')).toBe('2.1.346');
  });

  it('starts with bundled versions and applies its own mode write immediately', async () => {
    const { service, settings, cache } = setup('latest');
    service.onApplicationBootstrap();
    try {
      expect(settings.getClientVersionMode).not.toHaveBeenCalled();
      expect(cache.mget).not.toHaveBeenCalled();
      expect(service.effective('codex')).toBe('0.177.4');
      await service.refresh();
      expect(service.effective('codex')).toBe('0.178.0');
      await service.setMode('pinned');
      expect(settings.setClientVersionMode).toHaveBeenCalledWith('pinned');
      expect(service.effective('codex')).toBe('0.177.4');
    } finally {
      service.onModuleDestroy();
    }
  });
});
