import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import {
  CLIENT_VERSION_PINS,
  type AppConfig,
  type ClientVersionMode,
  type ClientVersionPin,
  type ClientVersionSettings,
  type EffectiveClientVersion,
} from '@polyrouter/shared';
import type { UserAdminAccessor } from '@polyrouter/shared/server';
import type { Redis } from 'ioredis';
import type { ClientVersionResolver } from './client-version-resolver';
import {
  CLIENT_VERSION_FRESHNESS_MS,
  CLIENT_VERSION_REGISTRY,
  lastResolvedKey,
  resolvedKey,
  versionMeetsFloor,
  type ResolvedClientVersion,
} from './client-version-registry';
import type { ClientVersionsConfig } from './client-versions.config';

type SettingsStore = Pick<UserAdminAccessor, 'getClientVersionMode' | 'setClientVersionMode'>;

type Cache = Pick<Redis, 'mget'>;
const SNAPSHOT_REFRESH_MS = 30_000;
const ADMIN_RESOLUTION_TIMEOUT_MS = 4_000;

function decodeRecord(
  pin: ClientVersionPin,
  raw: string | null | undefined,
): ResolvedClientVersion | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === 'object' &&
      value !== null &&
      'version' in value &&
      typeof value.version === 'string' &&
      versionMeetsFloor(pin, value.version) &&
      'at' in value &&
      typeof value.at === 'number' &&
      Number.isSafeInteger(value.at) &&
      value.at > 0 &&
      value.at <= Date.now()
    ) {
      return { version: value.version, at: value.at };
    }
  } catch {
    // Treat an unreadable entry as a cache miss.
  }
  return undefined;
}

export class ClientVersionsService implements OnApplicationBootstrap, OnModuleDestroy {
  private mode: ClientVersionMode = 'pinned';
  private resolved: Partial<Record<ClientVersionPin, ResolvedClientVersion | undefined>> = {};
  private lastResolved: Partial<Record<ClientVersionPin, number | undefined>> = {};
  private resolutionSignal = new AbortController();
  private initialRefresh?: NodeJS.Immediate;
  private timer?: NodeJS.Timeout;
  private revision = 0;
  private refreshing = false;
  private cacheReadable = false;
  private readonly nextLookup: Partial<Record<ClientVersionPin, number>> = {};
  private readonly scheduled = new Map<ClientVersionPin, NodeJS.Immediate>();
  private stopped = false;
  readonly disabledReason: ClientVersionSettings['disabledReason'];

  constructor(
    private readonly config: ClientVersionsConfig & Pick<AppConfig, 'MODE'>,
    private readonly settings: SettingsStore,
    private readonly cache: Cache,
    private readonly resolver?: ClientVersionResolver,
  ) {
    this.disabledReason =
      config.MODE === 'cloud'
        ? 'MODE=cloud'
        : config.CLIENT_VERSION_RESOLUTION_ENABLED
          ? null
          : 'CLIENT_VERSION_RESOLUTION_ENABLED=false';
  }

  onApplicationBootstrap(): void {
    if (this.disabledReason !== null) return;
    this.initialRefresh = setImmediate(() => void this.refresh()).unref();
    this.timer = setInterval(() => void this.refresh(), SNAPSHOT_REFRESH_MS).unref();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.resolutionSignal.abort();
    clearImmediate(this.initialRefresh);
    clearInterval(this.timer);
    for (const immediate of this.scheduled.values()) clearImmediate(immediate);
    this.scheduled.clear();
  }

  async refresh(): Promise<void> {
    if (this.stopped || this.refreshing || this.disabledReason !== null) return;
    this.refreshing = true;
    const revision = this.revision;
    try {
      const [mode, records] = await Promise.allSettled([
        this.settings.getClientVersionMode(),
        this.cache.mget(
          ...CLIENT_VERSION_PINS.map(resolvedKey),
          ...CLIENT_VERSION_PINS.map(lastResolvedKey),
        ),
      ]);
      if (this.stopped) return;
      if (this.revision !== revision) return;
      this.updateMode(mode.status === 'fulfilled' ? mode.value : 'pinned');
      this.cacheReadable = records.status === 'fulfilled';
      this.resolved =
        records.status === 'fulfilled'
          ? {
              codex: decodeRecord('codex', records.value[0]),
              'claude-code': decodeRecord('claude-code', records.value[1]),
            }
          : {};
      this.lastResolved =
        records.status === 'fulfilled'
          ? {
              codex: this.parseTime(records.value[2]),
              'claude-code': this.parseTime(records.value[3]),
            }
          : {};
    } finally {
      this.refreshing = false;
    }
  }

  async setMode(mode: ClientVersionMode): Promise<void> {
    await this.settings.setClientVersionMode(mode);
    this.revision++;
    const wasPinned = this.mode === 'pinned';
    this.updateMode(mode);
    if (mode !== 'latest' || !wasPinned || !this.resolver || this.disabledReason !== null) return;

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(CLIENT_VERSION_PINS.map((pin) => this.resolvePin(pin))),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ADMIN_RESOLUTION_TIMEOUT_MS).unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private updateMode(mode: ClientVersionMode): void {
    if (mode === 'pinned' && this.mode === 'latest') {
      this.resolutionSignal.abort();
      this.resolutionSignal = new AbortController();
    }
    this.mode = mode;
  }

  private async resolvePin(pin: ClientVersionPin): Promise<void> {
    if (!this.resolver || this.stopped || this.mode !== 'latest' || this.disabledReason !== null)
      return;
    const { signal } = this.resolutionSignal;
    const record = await this.resolver.resolve(
      pin,
      signal,
      async () => (await this.settings.getClientVersionMode()) === 'latest',
    );
    if (!signal.aborted && record) {
      this.revision++;
      this.resolved[pin] = record;
      this.lastResolved[pin] = record.at;
    }
  }

  private parseTime(value: string | null | undefined): number | undefined {
    const at = Number(value);
    return Number.isSafeInteger(at) && at > 0 && at <= Date.now() ? at : undefined;
  }

  effective(pin: ClientVersionPin): string {
    const def = CLIENT_VERSION_REGISTRY[pin];
    const fresh = this.freshRecord(pin);
    if (!fresh) this.scheduleLookup(pin);
    return this.config[def.override] ?? fresh?.version ?? def.bundled;
  }

  private scheduleLookup(pin: ClientVersionPin): void {
    if (
      !this.resolver ||
      this.stopped ||
      this.mode !== 'latest' ||
      this.disabledReason !== null ||
      !this.cacheReadable ||
      this.scheduled.has(pin) ||
      Date.now() < (this.nextLookup[pin] ?? 0)
    )
      return;

    const start = setImmediate(() => {
      this.scheduled.delete(pin);
      this.nextLookup[pin] = Date.now() + SNAPSHOT_REFRESH_MS;
      void this.resolvePin(pin);
    }).unref();
    this.scheduled.set(pin, start);
  }

  status(): ClientVersionSettings {
    return {
      mode: this.disabledReason === null ? this.mode : 'pinned',
      hardOff: this.disabledReason !== null,
      disabledReason: this.disabledReason,
      pins: { codex: this.describe('codex'), 'claude-code': this.describe('claude-code') },
    };
  }

  private describe(pin: ClientVersionPin): EffectiveClientVersion {
    const def = CLIENT_VERSION_REGISTRY[pin];
    const at = this.lastResolved[pin] ?? this.resolved[pin]?.at;
    const lastResolvedAt = at === undefined ? null : new Date(at).toISOString();
    const override = this.config[def.override];
    if (override !== undefined) return { version: override, source: 'override', lastResolvedAt };
    const fresh = this.freshRecord(pin);
    if (fresh) return { version: fresh.version, source: 'resolved', lastResolvedAt };
    return { version: def.bundled, source: 'bundled', lastResolvedAt };
  }

  private freshRecord(pin: ClientVersionPin): ResolvedClientVersion | undefined {
    const record = this.resolved[pin];
    return this.mode === 'latest' &&
      this.disabledReason === null &&
      record &&
      Date.now() - record.at < CLIENT_VERSION_FRESHNESS_MS
      ? record
      : undefined;
  }
}
