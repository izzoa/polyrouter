/**
 * The pure rules behind the Routing tier's batch-bridge control and its confirm dialog
 * (add-batch-bridge task 14.4; `dashboard-config` "The bridge control appears only where a tier
 * can be bridged", "Incomplete batch rates are named before opt-in", "The break-even share is
 * computed from the entry's own rates").
 */
import { breakEvenShare as sharedBreakEvenShare } from '@polyrouter/shared';
import { describe, expect, it } from 'vitest';
import type { EffectivePrice, ModelDto, TierDto, TierEntryDto } from './api';
import {
  bridgeControlState,
  bridgeRatesOf,
  breakEvenShare,
  formatHours,
  hoursText,
  isBridgeActive,
  parseDeadlineHours,
  rateStatus,
  reservationFormula,
  servingEntry,
  cancelLimitedBatchProvider,
  reservedCancelLimitedProvider,
  textOnlyBatchProvider,
  walkOrder,
  worstCaseWait,
  type BridgeRates,
} from './bridgeTerms';

const price = (over: Partial<EffectivePrice> = {}): EffectivePrice => ({
  inputPricePer1m: 3,
  outputPricePer1m: 15,
  cacheReadPricePer1m: null,
  cacheWritePricePer1m: null,
  cacheWrite1hPricePer1m: null,
  cacheWrite1hBasis: null,
  isFree: false,
  source: 'bundled',
  estimated: false,
  ...over,
});

const model = (id: string, over: Partial<ModelDto> = {}): ModelDto => ({
  id,
  providerId: 'p1',
  externalModelId: id,
  displayName: null,
  isFree: false,
  inputPricePer1m: null,
  outputPricePer1m: null,
  effectivePrice: null,
  listedPrice: null,
  variant: null,
  baseExternalModelId: null,
  batchCapable: true,
  batchEffectivePrice: null,
  lastSyncedAt: null,
  unlistedSince: null,
  ...over,
});

const tier = (key: string, interactiveMode: TierDto['interactiveMode'] = 'refuse'): TierDto => ({
  id: `t-${key}`,
  key,
  displayName: null,
  description: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  interactiveMode,
  bridgeAttemptDeadlineMs: 10_800_000,
  bridgeTurnTotalMs: 86_400_000,
  bridgeCacheTtl: 'keep',
});

const entry = (modelId: string, position: number, mode: 'any' | 'batch'): TierEntryDto => ({
  id: `e-${modelId}`,
  tierId: 't',
  modelId,
  position,
  mode,
  model: { id: modelId, providerId: 'p1', externalModelId: modelId, displayName: null },
});

const rates = (over: Partial<BridgeRates> = {}): BridgeRates => ({
  syncCacheRead: 0.3,
  syncIncluded: false,
  batchInput: 1.5,
  batchOutput: 7.5,
  batchCacheRead: 0.15,
  batchCacheWrite: null,
  ...over,
});

describe('rateStatus reads the batch cache-READ rate alone (U7)', () => {
  it('is complete when input, output and cache-read resolve', () => {
    expect(rateStatus(rates())).toBe('complete');
  });

  it('is complete with a resolved cache-read rate and a null cache-write rate', () => {
    // BR-2 prices an OpenAI-protocol write with no write rate at the batch input rate, so a
    // missing write rate makes no entry incomplete.
    expect(rateStatus(rates({ batchCacheRead: 0.15, batchCacheWrite: null }))).toBe('complete');
  });

  it('is "no cache-read rate" when the cache-read rate is null, whatever the write rate', () => {
    expect(rateStatus(rates({ batchCacheRead: null }))).toBe('no_cache_read');
    expect(rateStatus(rates({ batchCacheRead: null, batchCacheWrite: 1.875 }))).toBe(
      'no_cache_read',
    );
  });

  it('is unknown when the batch input or output rate is unresolved', () => {
    expect(rateStatus(rates({ batchInput: null }))).toBe('unknown');
    expect(rateStatus(rates({ batchOutput: null }))).toBe('unknown');
    expect(
      rateStatus(
        rates({ batchInput: null, batchOutput: null, batchCacheRead: null, batchCacheWrite: null }),
      ),
    ).toBe('unknown');
  });

  it('reads a model with no batch price as unknown, never as the synchronous price', () => {
    const m = model('m', { effectivePrice: price({ cacheReadPricePer1m: 0.3 }) });
    expect(bridgeRatesOf(m).batchInput).toBeNull();
    expect(rateStatus(bridgeRatesOf(m))).toBe('unknown');
    expect(rateStatus(bridgeRatesOf(undefined))).toBe('unknown');
  });

  it('reads each price from the model read: the batch pair and its own cache rates', () => {
    const m = model('m', {
      effectivePrice: price({ cacheReadPricePer1m: 0.3, cacheWritePricePer1m: 3.75 }),
      batchEffectivePrice: price({
        inputPricePer1m: 1.5,
        outputPricePer1m: 7.5,
        cacheReadPricePer1m: 0.15,
        cacheWritePricePer1m: null,
      }),
    });
    expect(bridgeRatesOf(m)).toEqual({
      syncCacheRead: 0.3,
      syncIncluded: false,
      batchInput: 1.5,
      batchOutput: 7.5,
      batchCacheRead: 0.15,
      // The synchronous write rate (3.75) never stands in for the batch one.
      batchCacheWrite: null,
    });
  });
});

describe('breakEvenShare', () => {
  it('is 89% for $0.30 synchronous cache-read, $1.50 batch input and $0.15 batch cache-read', () => {
    expect(breakEvenShare(rates())).toEqual({ kind: 'share', percent: 89 });
  });

  it('is "never" when the batch cache-read rate is not below the synchronous one', () => {
    expect(breakEvenShare(rates({ batchCacheRead: 0.3 }))).toEqual({ kind: 'never' });
    expect(breakEvenShare(rates({ batchCacheRead: 0.45 }))).toEqual({ kind: 'never' });
  });

  it('is 0% when the batch input rate is not above the synchronous cache-read rate', () => {
    expect(breakEvenShare(rates({ batchInput: 0.3 }))).toEqual({ kind: 'share', percent: 0 });
    expect(breakEvenShare(rates({ batchInput: 0.2 }))).toEqual({ kind: 'share', percent: 0 });
  });

  it('is unknown when any of the three rates is unresolved', () => {
    expect(breakEvenShare(rates({ syncCacheRead: null }))).toEqual({ kind: 'unknown' });
    expect(breakEvenShare(rates({ batchInput: null }))).toEqual({ kind: 'unknown' });
    expect(breakEvenShare(rates({ batchCacheRead: null }))).toEqual({ kind: 'unknown' });
  });

  it('is unaffected by the cache-write rate and the output rate', () => {
    expect(breakEvenShare(rates({ batchCacheWrite: 1.875, batchOutput: 99 }))).toEqual({
      kind: 'share',
      percent: 89,
    });
  });

  // stop-pricing-subscriptions D14: a plan's live call has no per-token price, so the share the
  // formula solves for does not exist. A real zero (a free-billed or local provider) is unchanged.
  it('does not apply when the synchronous price is a plan zero, whatever the batch rates are', () => {
    expect(breakEvenShare(rates({ syncCacheRead: 0, syncIncluded: true }))).toEqual({
      kind: 'unknown',
    });
    expect(
      breakEvenShare(rates({ syncCacheRead: 0, syncIncluded: true, batchCacheRead: 0.05 })),
    ).toEqual({ kind: 'unknown' });
    // Even where the arithmetic would have said 0%: a plan zero is not a rate.
    expect(
      breakEvenShare(
        rates({ syncCacheRead: 0, syncIncluded: true, batchInput: 0, batchCacheRead: 0.05 }),
      ),
    ).toEqual({ kind: 'unknown' });
  });

  it('still breaks even at a real zero: a free-billed or local provider is not a plan zero', () => {
    expect(breakEvenShare(rates({ syncCacheRead: 0, batchCacheRead: 0.05 }))).toEqual({
      kind: 'never',
    });
    expect(
      breakEvenShare(rates({ syncCacheRead: 0, batchInput: 0, batchCacheRead: 0.05 })),
    ).toEqual({ kind: 'share', percent: 0 });
    // An absent flag is the pre-change behaviour.
    const { syncIncluded: _omitted, ...without } = rates({ syncCacheRead: 0 });
    expect(breakEvenShare(without)).toEqual({ kind: 'never' });
  });

  it('reads the plan zero from the server source, never from a zero figure alone', () => {
    const plan = model('m', {
      effectivePrice: price({
        inputPricePer1m: 0,
        outputPricePer1m: 0,
        cacheReadPricePer1m: 0,
        source: 'included',
      }),
    });
    expect(bridgeRatesOf(plan).syncIncluded).toBe(true);
    const free = model('m', {
      effectivePrice: price({
        inputPricePer1m: 0,
        outputPricePer1m: 0,
        cacheReadPricePer1m: 0,
        source: 'provider',
        isFree: true,
      }),
    });
    expect(bridgeRatesOf(free).syncIncluded).toBe(false);
    const local = model('m', {
      effectivePrice: price({
        inputPricePer1m: 0,
        outputPricePer1m: 0,
        cacheReadPricePer1m: null,
        source: 'local',
        isFree: true,
      }),
    });
    expect(bridgeRatesOf(local).syncIncluded).toBe(false);
    expect(bridgeRatesOf(model('m')).syncIncluded).toBe(false);
    expect(bridgeRatesOf(undefined).syncIncluded).toBe(false);
  });

  it('is the shared function the server computes its alert with (add-bridge-cache-policy)', () => {
    expect(breakEvenShare).toBe(sharedBreakEvenShare);
  });
});

describe('reservationFormula', () => {
  it('uses the batch input rate and the batch output rate', () => {
    expect(reservationFormula(rates())).toEqual({
      kind: 'known',
      inputRate: 1.5,
      inputBasis: 'input',
      outputRate: 7.5,
    });
  });

  it('uses the batch cache-write rate where that is higher than the input rate (BR-2 D9)', () => {
    expect(reservationFormula(rates({ batchCacheWrite: 1.875 }))).toEqual({
      kind: 'known',
      inputRate: 1.875,
      inputBasis: 'cache_write',
      outputRate: 7.5,
    });
    // Lower or equal: the input rate stays the ceiling's.
    expect(reservationFormula(rates({ batchCacheWrite: 1.5 })).kind).toBe('known');
    expect(
      (reservationFormula(rates({ batchCacheWrite: 1.2 })) as { inputBasis: string }).inputBasis,
    ).toBe('input');
  });

  it('is unknown when the input or output rate is unresolved', () => {
    expect(reservationFormula(rates({ batchInput: null }))).toEqual({ kind: 'unknown' });
    expect(reservationFormula(rates({ batchOutput: null }))).toEqual({ kind: 'unknown' });
  });
});

describe('bridgeControlState', () => {
  const models = [model('a'), model('b'), model('nocap', { batchCapable: false })];

  it('is off on a non-default tier that is wholly reserved and stored refuse', () => {
    expect(
      bridgeControlState(tier('nightly'), [entry('a', 0, 'batch'), entry('b', 1, 'batch')], models),
    ).toEqual({ kind: 'off' });
  });

  it('is hidden on a tier with an unreserved entry stored refuse, and on an empty tier', () => {
    expect(
      bridgeControlState(tier('nightly'), [entry('a', 0, 'batch'), entry('b', 1, 'any')], models),
    ).toEqual({ kind: 'hidden' });
    expect(bridgeControlState(tier('nightly'), [], models)).toEqual({ kind: 'hidden' });
  });

  it('is hidden on the default tier, wholly reserved or not', () => {
    expect(bridgeControlState(tier('default'), [entry('a', 0, 'batch')], models)).toEqual({
      kind: 'hidden',
    });
    expect(bridgeControlState(tier('default'), [entry('a', 0, 'any')], models)).toEqual({
      kind: 'hidden',
    });
  });

  it('is on for a stored bridge on a wholly reserved tier', () => {
    const t = tier('nightly', 'bridge');
    expect(bridgeControlState(t, [entry('a', 0, 'batch')], models)).toEqual({ kind: 'on' });
    expect(isBridgeActive(t, [entry('a', 0, 'batch')])).toBe(true);
  });

  it('is inactive for a stored bridge on a tier that is no longer wholly reserved', () => {
    const t = tier('nightly', 'bridge');
    expect(bridgeControlState(t, [entry('a', 0, 'batch'), entry('b', 1, 'any')], models)).toEqual({
      kind: 'inactive',
    });
    expect(isBridgeActive(t, [entry('a', 0, 'batch'), entry('b', 1, 'any')])).toBe(false);
    // Re-reserving the entry makes it active again with no second opt-in.
    expect(bridgeControlState(t, [entry('a', 0, 'batch'), entry('b', 1, 'batch')], models)).toEqual(
      { kind: 'on' },
    );
  });

  it('is not offered, with its reason, when the serving entry has no batch API', () => {
    // The LOWEST-position reserved entry decides, not the first model listed.
    const state = bridgeControlState(
      tier('nightly'),
      [entry('a', 1, 'batch'), entry('nocap', 0, 'batch')],
      models,
    );
    expect(state.kind).toBe('not_offered');
    if (state.kind === 'not_offered') {
      expect(state.reason).toContain('nocap');
      expect(state.reason).toContain('no batch API');
    }
  });

  it('keeps a stored bridge on, so it can be turned off, even when the serving entry lost its API', () => {
    expect(
      bridgeControlState(tier('nightly', 'bridge'), [entry('nocap', 0, 'batch')], models),
    ).toEqual({ kind: 'on' });
  });

  it('names the serving entry as the lowest-position reserved one', () => {
    expect(
      servingEntry([entry('a', 2, 'batch'), entry('b', 0, 'any'), entry('c', 1, 'batch')])?.modelId,
    ).toBe('c');
    expect(servingEntry([entry('b', 0, 'any')])).toBeNull();
  });
});

describe('textOnlyBatchProvider', () => {
  it('knows OpenRouter by its host and states its limits', () => {
    for (const url of ['https://openrouter.ai/api/v1', 'https://OPENROUTER.AI/api/v1/']) {
      const p = textOnlyBatchProvider(url);
      expect(p?.label, url).toBe('OpenRouter');
      expect(p?.imageText, url).toContain('image');
      expect(p?.toolCallsText, url).toContain('aren’t verified');
    }
  });

  it('knows no other host, and never throws on a missing or malformed base URL', () => {
    expect(textOnlyBatchProvider('https://api.anthropic.com')).toBeNull();
    expect(textOnlyBatchProvider('https://api.openai.com/v1')).toBeNull();
    expect(textOnlyBatchProvider('https://openrouter.ai.evil.example/v1')).toBeNull();
    expect(textOnlyBatchProvider(null)).toBeNull();
    expect(textOnlyBatchProvider(undefined)).toBeNull();
    expect(textOnlyBatchProvider('not a url')).toBeNull();
  });
});

describe('cancelLimitedBatchProvider (fix-openrouter-batch-visibility-lag)', () => {
  it('knows OpenRouter by its host and carries the sentence the dialog shows', () => {
    for (const url of ['https://openrouter.ai/api/v1', 'https://OPENROUTER.AI/api/v1/']) {
      const p = cancelLimitedBatchProvider(url);
      expect(p?.label, url).toBe('OpenRouter');
      expect(p?.cancelText, url).toContain('turn batch cancellation off');
    }
  });

  it('knows no other host, and never throws on a missing or malformed base URL', () => {
    expect(cancelLimitedBatchProvider('https://api.anthropic.com')).toBeNull();
    expect(cancelLimitedBatchProvider('https://api.openai.com/v1')).toBeNull();
    expect(cancelLimitedBatchProvider('https://openrouter.ai.evil.example/v1')).toBeNull();
    expect(cancelLimitedBatchProvider(null)).toBeNull();
    expect(cancelLimitedBatchProvider(undefined)).toBeNull();
    expect(cancelLimitedBatchProvider('not a url')).toBeNull();
  });

  it('answers null, never undefined, for a host that names an Object property', () => {
    for (const url of ['http://constructor:8080/v1', 'http://__proto__/v1']) {
      expect(cancelLimitedBatchProvider(url), url).toBeNull();
      expect(textOnlyBatchProvider(url), url).toBeNull();
    }
  });
});

describe('reservedCancelLimitedProvider', () => {
  const providers = [
    { id: 'p-oai', baseUrl: 'https://api.openai.com/v1' },
    { id: 'p-or', baseUrl: 'https://openrouter.ai/api/v1' },
  ];
  const models = [
    { id: 'm-oai', providerId: 'p-oai' },
    { id: 'm-or', providerId: 'p-or' },
  ] as ModelDto[];
  const entry = (modelId: string, position: number, mode: 'any' | 'batch'): TierEntryDto =>
    ({ id: `e${String(position)}`, tierId: 't', modelId, position, mode }) as TierEntryDto;

  it('finds the provider when ANY reserved entry is served by it, not only the serving one', () => {
    const entries = [entry('m-oai', 0, 'batch'), entry('m-or', 1, 'batch')];
    expect(reservedCancelLimitedProvider(entries, models, providers)?.label).toBe('OpenRouter');
  });

  it('does not stop at an earlier entry whose host names an Object property', () => {
    const odd = [...providers, { id: 'p-odd', baseUrl: 'http://constructor:8080/v1' }];
    const oddModels = [...models, { id: 'm-odd', providerId: 'p-odd' }] as ModelDto[];
    const entries = [entry('m-odd', 0, 'batch'), entry('m-or', 1, 'batch')];
    expect(reservedCancelLimitedProvider(entries, oddModels, odd)?.label).toBe('OpenRouter');
  });

  it('ignores an entry that is not reserved for batch, and finds none where none is limited', () => {
    expect(
      reservedCancelLimitedProvider(
        [entry('m-oai', 0, 'batch'), entry('m-or', 1, 'any')],
        models,
        providers,
      ),
    ).toBeNull();
    expect(reservedCancelLimitedProvider([], models, providers)).toBeNull();
  });
});

/* ── The walk across the reserved entries (add-bridge-fallback task 12.1) ── */

const H = 3_600_000;
const TOTAL = 24 * H;

describe('walkOrder is the reserved entries by position', () => {
  it('skips unreserved entries and never goes by array order', () => {
    const entries = [
      entry('c', 2, 'batch'),
      entry('x', 1, 'any'),
      entry('a', 0, 'batch'),
      entry('b', 3, 'batch'),
    ];
    expect(walkOrder(entries).map((e) => e.modelId)).toEqual(['a', 'c', 'b']);
    expect(servingEntry(entries)?.modelId).toBe('a');
  });
});

describe('worstCaseWait splits the turn total between the earlier entries and the last', () => {
  it('gives a one-entry tier the whole total on its one attempt', () => {
    expect(worstCaseWait(1, 3 * H, TOTAL)).toEqual({
      totalMs: TOTAL,
      nonFinalMs: 0,
      finalMs: TOTAL,
    });
  });

  it('counts one deadline per attempt before the last at two, three and five entries', () => {
    expect(worstCaseWait(2, 3 * H, TOTAL)).toEqual({
      totalMs: TOTAL,
      nonFinalMs: 3 * H,
      finalMs: 21 * H,
    });
    expect(worstCaseWait(3, 3 * H, TOTAL)).toEqual({
      totalMs: TOTAL,
      nonFinalMs: 6 * H,
      finalMs: 18 * H,
    });
    expect(worstCaseWait(5, 3 * H, TOTAL)).toEqual({
      totalMs: TOTAL,
      nonFinalMs: 12 * H,
      finalMs: 12 * H,
    });
  });

  it('caps the earlier share at the total where the deadline is above it', () => {
    expect(worstCaseWait(3, 20 * H, 12 * H)).toEqual({
      totalMs: 12 * H,
      nonFinalMs: 12 * H,
      finalMs: 0,
    });
    expect(worstCaseWait(5, 3 * H, 6 * H)).toEqual({
      totalMs: 6 * H,
      nonFinalMs: 6 * H,
      finalMs: 0,
    });
  });
});

describe('formatHours', () => {
  it('names minutes under an hour and hours from there', () => {
    expect(formatHours(600_000)).toBe('10 minutes');
    expect(formatHours(90 * 60_000)).toBe('1.5 hours');
    expect(formatHours(3 * H)).toBe('3 hours');
    expect(formatHours(24 * H)).toBe('24 hours');
    expect(formatHours(H)).toBe('1 hour');
  });
});

describe('the hours field reads back as milliseconds', () => {
  it('parses a positive number of hours and nothing else', () => {
    expect(parseDeadlineHours('2', 3 * H)).toBe(7_200_000);
    expect(parseDeadlineHours(' 1.5 ', 3 * H)).toBe(5_400_000);
    expect(parseDeadlineHours('.5', 3 * H)).toBe(1_800_000);
    // The bounds are the server's: an out-of-range number still parses.
    expect(parseDeadlineHours('48', 3 * H)).toBe(48 * H);
    for (const bad of ['', ' ', '0', '-1', 'two', '1e3', '1,5', '3h']) {
      expect(parseDeadlineHours(bad, 3 * H), JSON.stringify(bad)).toBeNull();
    }
  });

  it('keeps a stored value that was not edited exactly, whatever its decimals', () => {
    // 10 minutes shows as 0.1667 hours, which alone would parse to 600 120 ms.
    expect(hoursText(600_000)).toBe('0.1667');
    expect(parseDeadlineHours(hoursText(600_000), 600_000)).toBe(600_000);
    expect(hoursText(3 * H)).toBe('3');
  });
});
