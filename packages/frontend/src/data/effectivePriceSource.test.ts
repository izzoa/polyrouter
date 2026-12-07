import { describe, expect, it } from 'vitest';
import type { EffectivePrice, EffectivePriceSource } from './api';
import { isEstimateSource } from './figures';

/** The provenance values the server's resolver can state for a model's effective price
 * (`PriceSource` plus the display-only `listed`, in the control plane's `EffectivePriceSource`).
 * The SPA's copy in `api.ts` is hand-written, so this list holds it to the contract in BOTH
 * directions at compile time, which the root typecheck enforces: a source the server adds that
 * the SPA lacks fails the `accepted` line, and one the SPA invents fails the `unlisted` line.
 * `included` and `provider` are the two fixed zeros of stop-pricing-subscriptions. */
const SERVER_SOURCES = [
  'model',
  'local',
  'bundled',
  'refresh',
  'manual',
  'native_family',
  'listed',
  'included',
  'provider',
] as const;

const accepted: readonly EffectivePriceSource[] = SERVER_SOURCES;
type Unlisted = Exclude<EffectivePriceSource, (typeof SERVER_SOURCES)[number]>;
const unlisted: [Unlisted] extends [never] ? true : never = true;

const price = (
  source: EffectivePriceSource,
  over: Partial<EffectivePrice> = {},
): EffectivePrice => ({
  inputPricePer1m: 0,
  outputPricePer1m: 0,
  cacheReadPricePer1m: 0,
  cacheWritePricePer1m: 0,
  cacheWrite1hPricePer1m: 0,
  cacheWrite1hBasis: null,
  isFree: false,
  source,
  estimated: false,
  ...over,
});

describe('EffectivePriceSource (stop-pricing-subscriptions)', () => {
  it('admits every source the server resolver can state, including the two fixed zeros', () => {
    expect(unlisted).toBe(true);
    expect(accepted).toContain('included');
    expect(accepted).toContain('provider');
    // A plan model's wire price and a free-billed provider's, as the server sends them.
    const plan = price('included');
    const free = price('provider', { isFree: true });
    expect(plan).toMatchObject({ source: 'included', isFree: false, estimated: false });
    expect(free).toMatchObject({ source: 'provider', isFree: true, estimated: false });
  });

  it('neither new source is an estimate, so neither ever reads `· est.`', () => {
    for (const source of ['included', 'provider']) expect(isEstimateSource(source)).toBe(false);
    // The two sources that ARE estimates are unchanged.
    for (const source of ['native_family', 'listed']) expect(isEstimateSource(source)).toBe(true);
  });
});
