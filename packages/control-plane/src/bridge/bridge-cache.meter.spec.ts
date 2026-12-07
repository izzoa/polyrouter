// add-bridge-cache-policy task 10.3 (design D13): how the meter reaches its verdict. The rates
// go to the ONE shared `breakEvenShare` (the confirm dialog's own), the live rate is read only
// once a bucket could alert, and neither fault nor channel reaches the caller. The counters and
// the alert against real Redis and Postgres are `test/bridge/bridge-cache-meter.e2e-spec.ts`.
import { breakEvenShare, type BreakEvenRates } from '@polyrouter/shared';
import type { ModelPriceRow, ModelRow, PersistencePort } from '@polyrouter/shared/server';
import type { Redis } from 'ioredis';
import { Logger } from '@nestjs/common';
import type { NotificationProducers } from '../producers/notification-producers';
import type { BridgeCacheRuntime } from './bridge-cache.config';
import { BridgeCacheMeter, type BridgeCacheItem } from './bridge-cache.meter';

jest.mock('@polyrouter/shared', () => {
  const real = jest.requireActual<typeof import('@polyrouter/shared')>('@polyrouter/shared');
  // The re-exports are non-configurable getters, so the module is rebuilt from every other
  // property, with only the one function watched.
  const kept = Object.entries(Object.getOwnPropertyDescriptors(real)).filter(
    ([name]) => name !== 'breakEvenShare',
  );
  return Object.defineProperties(
    { breakEvenShare: jest.fn(real.breakEvenShare) },
    Object.fromEntries(kept),
  );
});

const watched = breakEvenShare as jest.MockedFunction<typeof breakEvenShare>;
const real = jest.requireActual<typeof import('@polyrouter/shared')>('@polyrouter/shared');

/** A bucket's `HGETALL` as the script answers it. */
const reply = (fields: Record<string, number>): string[] =>
  Object.entries(fields).flatMap(([k, v]) => [k, String(v)]);

/** 20 eligible turns, 60% of whose input was read from cache. */
const BELOW = { turns: 20, reported: 20, input: 1_000, read: 600, gap_le5m: 20 };

function rig(
  opts: {
    fields?: Record<string, number>;
    syncCacheRead?: number | null;
    rt?: Partial<BridgeCacheRuntime>;
    claimed?: number;
    /** The owning provider's kind and billing mode, as the real loader reads them. */
    provider?: { kind?: string; billingMode?: string };
  } = {},
) {
  const alert = jest.fn();
  const priced = jest.fn(() =>
    Promise.resolve([
      {
        id: 'price-1',
        modelKey: 'anthropic:claude-x',
        inputPricePer1m: 2,
        outputPricePer1m: 10,
        cacheReadPricePer1m: opts.syncCacheRead === undefined ? 0.1 : opts.syncCacheRead,
        cacheWritePricePer1m: null,
        cacheWrite1hPricePer1m: null,
        isFree: false,
        source: 'manual',
        validFrom: new Date(0),
      } as unknown as ModelPriceRow,
    ]),
  );
  // A model row as the real one reads: its own price columns are null (the catalog prices it),
  // its listed estimate is absent, and its Free tick is not set. Typed as the port's row so a
  // test that answers another row must answer a whole one.
  const found = jest.fn((): Promise<ModelRow> =>
    Promise.resolve({
      id: 'mo',
      providerId: 'p1',
      externalModelId: 'claude-x',
      inputPricePer1m: null,
      outputPricePer1m: null,
      isFree: false,
      listedInputPricePer1m: null,
      listedOutputPricePer1m: null,
      listedCacheReadPricePer1m: null,
      listedCacheWritePricePer1m: null,
      listedIsFree: false,
    } as unknown as ModelRow),
  );
  const db = {
    models: { findById: found },
    providers: {
      list: () =>
        Promise.resolve([
          {
            id: 'p1',
            kind: opts.provider?.kind ?? 'api_key',
            billingMode: opts.provider?.billingMode ?? 'per_token',
            baseUrl: 'https://api.anthropic.com',
          },
        ]),
    },
    pricing: { priceAtMany: priced },
  } as unknown as PersistencePort;
  const hsetnx = jest.fn(() => Promise.resolve(opts.claimed ?? 1));
  const evaluate = jest.fn((..._args: unknown[]) => Promise.resolve(reply(opts.fields ?? BELOW)));
  const redis = { eval: evaluate, hsetnx } as unknown as Redis;
  const meter = new BridgeCacheMeter(
    redis,
    db,
    { bridgeCacheBelowBreakeven: alert } as unknown as NotificationProducers,
    {
      alertEnabled: true,
      alertMinTurns: 20,
      anthropicBeta: [],
      openAiCacheKey: false,
      ...opts.rt,
    },
  );
  return { meter, alert, priced, found, hsetnx, evaluate };
}

const item = (over: Partial<BridgeCacheItem> = {}): BridgeCacheItem => ({
  owner: 'u1',
  agentId: 'ag',
  modelId: 'mo',
  ttl: '1h',
  settledAt: new Date('2026-12-01T12:00:00.000Z'),
  submittedAt: new Date('2026-12-01T11:59:00.000Z'),
  fresh: 400,
  read: 600,
  write5m: 0,
  write1h: 0,
  reported: true,
  tierKey: 'night',
  batchInputPricePer1m: 1,
  batchCacheReadPricePer1m: 0.05,
  ...over,
});

beforeEach(() => watched.mockClear());

describe("the alert's threshold is the dialog's number", () => {
  // The cases the dashboard tested before the function moved to the shared package.
  it.each<BreakEvenRates>([
    { syncCacheRead: 0.3, batchInput: 1.5, batchCacheRead: 0.15 },
    { syncCacheRead: 0.3, batchInput: 1.5, batchCacheRead: 0.3 },
    { syncCacheRead: 0.3, batchInput: 1.5, batchCacheRead: 0.45 },
    { syncCacheRead: 0.3, batchInput: 0.3, batchCacheRead: 0.15 },
    { syncCacheRead: 0.3, batchInput: 0.2, batchCacheRead: 0.45 },
    { syncCacheRead: null, batchInput: 1.5, batchCacheRead: 0.15 },
    { syncCacheRead: 0.3, batchInput: null, batchCacheRead: 0.15 },
    { syncCacheRead: 0.3, batchInput: 1.5, batchCacheRead: null },
    { syncCacheRead: 0.0500001, batchInput: 1, batchCacheRead: 0.05 },
    { syncCacheRead: 0.1, batchInput: 1, batchCacheRead: 0.05 },
  ])('asks the shared function with the job’s and the live rates: %o', async (rates) => {
    const { meter, alert } = rig({ syncCacheRead: rates.syncCacheRead });
    await meter.record(
      item({
        batchInputPricePer1m: rates.batchInput,
        batchCacheReadPricePer1m: rates.batchCacheRead,
      }),
    );
    expect(watched).toHaveBeenCalledTimes(1);
    expect(watched).toHaveBeenCalledWith({ ...rates, syncIncluded: false });

    const expected = real.breakEvenShare(rates);
    const shouldEmit =
      expected.kind === 'never' || (expected.kind === 'share' && 60 < expected.percent);
    expect(alert).toHaveBeenCalledTimes(shouldEmit ? 1 : 0);
    if (shouldEmit) {
      expect(alert.mock.calls[0]![0]).toMatchObject({
        breakEvenPercent: expected.kind === 'share' ? expected.percent : 'never',
        readPercent: 60,
      });
    }
  });
});

// stop-pricing-subscriptions D14: a plan's live call is included and has no per-token price,
// so the alert does not apply to it — it reads no claim and emits nothing, at any turn count.
// The real resolver runs: a `subscription` provider short-circuits to the included zero and a
// flat-rate `custom` provider reaches it through the billing mode the meter now passes.
describe('a plan-zero synchronous price never raises the alert (D14)', () => {
  it.each([
    ['a subscription provider', { kind: 'subscription' }],
    ['a custom provider set to flat_rate', { kind: 'custom', billingMode: 'flat_rate' }],
  ])(
    'is silent for %s, whatever the job batch rates and the turn count',
    async (_label, provider) => {
      const { meter, alert, hsetnx, priced } = rig({ provider, syncCacheRead: 0.1 });
      await meter.record(item({ small: false }));
      // The bucket is at its minimum with a 60% read share, which a metered 95% break-even alerts.
      expect(hsetnx).not.toHaveBeenCalled();
      expect(alert).not.toHaveBeenCalled();
      // The shared function was asked with the plan zero AS such, never as a rate of 0.
      expect(watched).toHaveBeenCalledWith({
        syncCacheRead: 0,
        syncIncluded: true,
        batchInput: 1,
        batchCacheRead: 0.05,
      });
      expect(priced).toHaveBeenCalledTimes(1);
    },
  );

  it('a real zero is unchanged: a free-billed custom provider and a local one still alert', async () => {
    const free = rig({ provider: { kind: 'custom', billingMode: 'free' }, syncCacheRead: 0.1 });
    await free.meter.record(item({ small: false }));
    expect(free.alert).toHaveBeenCalledTimes(1);
    expect(free.alert.mock.calls[0]![0]).toMatchObject({ breakEvenPercent: 'never' });

    const local = rig({ provider: { kind: 'local' }, syncCacheRead: 0.1 });
    await local.meter.record(item({ small: false }));
    // A local provider's synchronous price is free by its kind and states no cache-read rate.
    expect(local.alert).not.toHaveBeenCalled();
    expect(watched).toHaveBeenLastCalledWith({
      syncCacheRead: null,
      syncIncluded: false,
      batchInput: 1,
      batchCacheRead: 0.05,
    });
  });

  it('passes the provider billing mode, so a flat-rate custom entry agrees with the dialog', async () => {
    // Without the mode the meter resolved this provider from the catalog (0.1) and alerted at
    // 95%, while the dialog read the model's `included` effective price.
    const { meter, alert } = rig({ provider: { kind: 'custom', billingMode: 'flat_rate' } });
    await meter.record(item({ small: false }));
    expect(alert).not.toHaveBeenCalled();
  });
});

describe('the orchestration', () => {
  it("hands the producer metadata only, from the bucket's totals and the model's name", async () => {
    const { meter, alert, hsetnx } = rig();
    await meter.record(item());
    expect(hsetnx).toHaveBeenCalledWith('bridge:cache:v1:{u1}:ag:mo:1h:20261201', 'alerted', '1');
    expect(alert.mock.calls).toEqual([
      [
        {
          ownerUserId: 'u1',
          agentId: 'ag',
          tier: 'night',
          modelId: 'mo',
          model: 'claude-x',
          ttl: '1h',
          day: '20261201',
          readPercent: 60,
          breakEvenPercent: 95,
          turns: 20,
          gapLe5mPercent: 100,
          gapLe1hPercent: 0,
          gapGt1hPercent: 0,
        },
      ],
    ]);
  });

  it('emits only when it is the caller that set `alerted`', async () => {
    const { meter, alert, hsetnx } = rig({ claimed: 0 });
    await meter.record(item());
    expect(hsetnx).toHaveBeenCalledTimes(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it.each<[string, Parameters<typeof rig>[0]]>([
    ['below the minimum turns', { fields: { ...BELOW, turns: 19, reported: 19 } }],
    ['already alerted', { fields: { ...BELOW, alerted: 1 } }],
    ['with the alert switched off', { rt: { alertEnabled: false } }],
  ])('reads no price and claims nothing %s', async (_label, opts) => {
    const { meter, alert, priced, hsetnx } = rig(opts);
    await expect(meter.record(item({ small: false }))).resolves.not.toBeNull();
    expect(priced).not.toHaveBeenCalled();
    expect(hsetnx).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it('reads the model row once, for both the minimum and the rate', async () => {
    const { meter, found } = rig();
    await meter.record(item());
    expect(found).toHaveBeenCalledTimes(1);
    expect(found).toHaveBeenCalledWith({ kind: 'user', userId: 'u1' }, 'mo');
  });

  it('answers the totals when the alert cannot be judged, logging only the error class', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { meter, alert } = rig();
      alert.mockImplementation(() => {
        throw new RangeError('smtp://user:s3cret@mail refused');
      });
      await expect(meter.record(item())).resolves.toMatchObject({ turns: 20 });
      expect(warn.mock.calls.flat()).toEqual(['bridge cache alert skipped (RangeError)']);
    } finally {
      warn.mockRestore();
    }
  });

  // "Settlement classifies by the reported input, not an estimate" (the classification half).
  it.each<[number, string, string]>([
    [511, 'claude-sonnet-5-5-20261001', '1'],
    [512, 'claude-sonnet-5-5-20261001', '0'],
    [1, 'a-model-no-table-lists', '0'],
  ])(
    'classifies a reported total of %i on %s from the model row (small=%s)',
    async (total, externalModelId, small) => {
      const { meter, found, evaluate } = rig();
      found.mockResolvedValue({
        id: 'mo',
        providerId: 'p1',
        externalModelId,
      } as unknown as ModelRow);
      await meter.record(item({ fresh: total, read: 0 }));
      // ARGV[2], after the script, the key count and the three keys.
      expect(evaluate.mock.calls[0]![6]).toBe(small);
    },
  );

  it('answers null when the script fails, logging only the error class', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { meter, evaluate, alert, priced } = rig();
      evaluate.mockRejectedValue(new TypeError('redis://user:s3cret@host refused'));
      await expect(meter.record(item())).resolves.toBeNull();
      expect(priced).not.toHaveBeenCalled();
      expect(alert).not.toHaveBeenCalled();
      expect(warn.mock.calls.flat()).toEqual(['bridge cache count skipped (TypeError)']);
    } finally {
      warn.mockRestore();
    }
  });
});
