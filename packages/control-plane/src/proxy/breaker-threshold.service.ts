import { Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { DEFAULT_BREAKER_CONFIG } from '@polyrouter/data-plane';
import type { AppConfig } from '@polyrouter/shared';
import type { UserAdminAccessor } from '@polyrouter/shared/server';

export const BREAKER_THRESHOLD_REFRESH_MS = 30_000;

export interface BreakerThresholdStatus {
  readonly threshold: number;
  readonly source: 'setting' | 'env' | 'default';
}

type SettingsStore = Pick<UserAdminAccessor, 'getBreakerThreshold' | 'setBreakerThreshold'>;

/**
 * The effective breaker trip threshold (add-breaker-threshold-setting): saved setting,
 * else `PROXY_BREAKER_THRESHOLD`, else the built-in default. The breaker reads
 * {@link current} from memory; the setting is re-read at boot and every 30 s, so a save
 * on another instance arrives without a per-request database read.
 */
export class BreakerThresholdService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BreakerThresholdService.name);
  private saved: number | null = null;
  /** Bumped by a save, so a read that started before it cannot restore the old value. */
  private revision = 0;
  private reading?: Promise<void> | undefined;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly envThreshold: number | undefined,
    readonly mode: AppConfig['MODE'],
    private readonly settings: SettingsStore,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.timer = setInterval(() => void this.refresh(), BREAKER_THRESHOLD_REFRESH_MS).unref();
    await this.refresh();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  current(): number {
    return this.saved ?? this.envThreshold ?? DEFAULT_BREAKER_CONFIG.threshold;
  }

  status(): BreakerThresholdStatus {
    return {
      threshold: this.current(),
      source: this.saved !== null ? 'setting' : this.envThreshold !== undefined ? 'env' : 'default',
    };
  }

  /** Never rejects: a failed read keeps the last value. Concurrent calls share one read. */
  refresh(): Promise<void> {
    this.reading ??= this.read().finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  }

  async save(threshold: number | null): Promise<void> {
    await this.settings.setBreakerThreshold(threshold);
    this.revision++;
    this.saved = threshold;
  }

  private async read(): Promise<void> {
    const revision = this.revision;
    try {
      const saved = await this.settings.getBreakerThreshold();
      if (revision === this.revision) this.saved = saved;
    } catch {
      this.logger.warn('could not read the breaker threshold setting; keeping the last value');
    }
  }
}
