import { Logger } from '@nestjs/common';
import { BREAKER_THRESHOLD_REFRESH_MS, BreakerThresholdService } from './breaker-threshold.service';

function store(initial: number | null = null) {
  let value = initial;
  return {
    set: (next: number | null) => (value = next),
    getBreakerThreshold: jest.fn(() => Promise.resolve(value)),
    setBreakerThreshold: jest.fn((next: number | null) => {
      value = next;
      return Promise.resolve();
    }),
  };
}

describe('BreakerThresholdService (add-breaker-threshold-setting)', () => {
  let service: BreakerThresholdService | undefined;
  const build = (
    env: number | undefined,
    settings: ReturnType<typeof store>,
  ): BreakerThresholdService =>
    (service = new BreakerThresholdService(env, 'selfhosted', settings));

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    service?.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('takes the setting, else the variable, else 5', async () => {
    const settings = store();
    const bare = build(undefined, settings);
    await bare.onApplicationBootstrap();
    expect(bare.status()).toEqual({ threshold: 5, source: 'default' });
    bare.onModuleDestroy();

    const withEnv = build(4, settings);
    await withEnv.onApplicationBootstrap();
    expect(withEnv.status()).toEqual({ threshold: 4, source: 'env' });
    await withEnv.save(3);
    expect(withEnv.status()).toEqual({ threshold: 3, source: 'setting' });
    await withEnv.save(null);
    expect(withEnv.status()).toEqual({ threshold: 4, source: 'env' });
  });

  it('loads at boot and picks up another instance’s change within the interval', async () => {
    const settings = store(3);
    const holder = build(4, settings);
    await holder.onApplicationBootstrap();
    expect(holder.current()).toBe(3);

    settings.set(9);
    await jest.advanceTimersByTimeAsync(BREAKER_THRESHOLD_REFRESH_MS - 1);
    expect(holder.current()).toBe(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(holder.current()).toBe(9);
    expect(BREAKER_THRESHOLD_REFRESH_MS).toBeLessThanOrEqual(30_000);
  });

  it('reads the database on the timer only, never per threshold read', async () => {
    const settings = store(3);
    const holder = build(undefined, settings);
    await holder.onApplicationBootstrap();
    for (let i = 0; i < 100; i += 1) holder.current();
    expect(settings.getBreakerThreshold).toHaveBeenCalledTimes(1);
  });

  it('keeps the env/default value when the boot read fails, and the last value later', async () => {
    const settings = store(3);
    settings.getBreakerThreshold.mockRejectedValueOnce(new Error('down'));
    const holder = build(4, settings);
    await expect(holder.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(holder.current()).toBe(4);

    await holder.refresh();
    expect(holder.current()).toBe(3);
    settings.getBreakerThreshold.mockRejectedValue(new Error('down'));
    await jest.advanceTimersByTimeAsync(BREAKER_THRESHOLD_REFRESH_MS);
    expect(holder.current()).toBe(3);
  });

  it('does not let a read that started before a save restore the old value', async () => {
    const settings = store(3);
    let finish: (value: number) => void = () => undefined;
    settings.getBreakerThreshold.mockImplementationOnce(
      () => new Promise<number>((resolve) => (finish = resolve)),
    );
    const holder = build(undefined, settings);
    const reading = holder.refresh();
    await holder.save(8);
    finish(3);
    await reading;
    expect(holder.current()).toBe(8);
  });

  it('keeps the old value when the save fails', async () => {
    const settings = store(3);
    const holder = build(undefined, settings);
    await holder.refresh();
    settings.setBreakerThreshold.mockRejectedValueOnce(new Error('down'));
    await expect(holder.save(8)).rejects.toThrow('down');
    expect(holder.current()).toBe(3);
  });

  it('stops refreshing on shutdown', async () => {
    const settings = store(3);
    const holder = build(undefined, settings);
    await holder.onApplicationBootstrap();
    holder.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });
});
