/**
 * The fake client answers a plan model's price the way the real wire does (stop-pricing-subscriptions
 * D7, task 6.7): a model synced from a `subscription` provider, or a `custom` one set to a flat-rate
 * plan, carries the `included` marker (zero rates, never free); a `custom` one set to `free`
 * carries the labelled `provider` zero; every other provider's synced model stays unpriced
 * (`effectivePrice: null`, which the SPA reads `unknown`). A browser or view test that syncs a
 * plan's models therefore paints `included`, not an unknown or a priced model.
 */
import { describe, expect, it } from 'vitest';
import type { ActionResult, ProviderDto } from './data/api';
import { FakeApiClient, planPriceFor, UNRECORDED_HEALTH } from './test/fakeClient';

const NOW = '2026-12-04T12:00:00.000Z';

const provider = (over: Partial<ProviderDto>): ProviderDto => ({
  id: 'p1',
  name: 'Fixture provider',
  kind: 'api_key',
  protocol: 'openai_compatible',
  baseUrl: 'https://1.1.1.1/v1',
  status: 'ok',
  maxTokensSpelling: 'auto',
  hasCredential: true,
  oauthPreset: null,
  credentialExpiresAt: null,
  credentialError: null,
  firstByteTimeoutMs: null,
  idleTimeoutMs: null,
  autoPruneUnlisted: true,
  imitateClientIdentity: false,
  clientIdentity: null,
  createdAt: NOW,
  ...UNRECORDED_HEALTH,
  ...over,
});

describe('the fake client prices a plan model as the server does', () => {
  it('reads included for a subscription and a flat-rate custom provider, provider-free for a free one, and null elsewhere', () => {
    const included = planPriceFor(provider({ kind: 'subscription' }));
    expect(included).toMatchObject({
      source: 'included',
      isFree: false,
      estimated: false,
      inputPricePer1m: 0,
      outputPricePer1m: 0,
      cacheReadPricePer1m: 0,
      cacheWritePricePer1m: 0,
      cacheWrite1hPricePer1m: 0,
    });
    expect(planPriceFor(provider({ kind: 'custom', billingMode: 'flat_rate' }))).toEqual(included);
    expect(planPriceFor(provider({ kind: 'custom', billingMode: 'free' }))).toMatchObject({
      source: 'provider',
      isFree: true,
    });
    expect(planPriceFor(provider({ kind: 'custom', billingMode: 'per_token' }))).toBeNull();
    expect(planPriceFor(provider({ kind: 'custom' }))).toBeNull();
    expect(planPriceFor(provider({ kind: 'api_key' }))).toBeNull();
    expect(planPriceFor(provider({ kind: 'local' }))).toBeNull();
    expect(planPriceFor(undefined)).toBeNull();
  });

  it('seeds the synced models of each provider with its own marker', async () => {
    const ok: ActionResult = {
      ok: true,
      status: 'ok',
      message: 'catalog synced',
      traceId: 't',
      synced: 2,
    };
    const fake = new FakeApiClient({
      providers: [
        provider({ id: 'plan', kind: 'subscription' }),
        provider({ id: 'flat', kind: 'custom', billingMode: 'flat_rate' }),
        provider({ id: 'metered', kind: 'api_key' }),
      ],
      syncResult: ok,
    });
    for (const id of ['plan', 'flat', 'metered']) await fake.syncModels(id);
    const sources = async (id: string): Promise<(string | null)[]> =>
      (await fake.listModels(id)).map((m) => m.effectivePrice?.source ?? null);
    expect(await sources('plan')).toEqual(['included', 'included']);
    expect(await sources('flat')).toEqual(['included', 'included']);
    expect(await sources('metered')).toEqual([null, null]);
  });
});
