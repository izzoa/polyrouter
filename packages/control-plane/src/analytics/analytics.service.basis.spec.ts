// stop-pricing-subscriptions (task 2.2): the savings counterfactual prices the CURRENT `auto_high`
// target through the same resolver the recorded cost uses, so the provider row's billing mode (D13)
// must reach it beside the kind. An included (plan) basis is unavailable, never a zero price
// (task 4.4(a)): the savings figure is then null as a whole, not a negative number.
import { userPrincipal, type PersistencePort, type PriceSnapshot } from '@polyrouter/shared/server';
import { AnalyticsService } from './analytics.service';

const PRINCIPAL = userPrincipal('owner-1');

const ZERO = (source: 'included' | 'provider'): PriceSnapshot => ({
  priceVersionId: null,
  modelKey: null,
  inputPricePer1m: 0,
  outputPricePer1m: 0,
  cacheReadPricePer1m: 0,
  cacheWritePricePer1m: 0,
  cacheWrite1hPricePer1m: 0,
  cacheWrite1hBasis: null,
  isFree: source === 'provider',
  source,
  validFrom: null,
  mode: 'sync',
});

function serviceOver(provider: { kind: string; billingMode: string }, snapshot: PriceSnapshot) {
  const resolveForModel = jest.fn(() => Promise.resolve(snapshot));
  const db = {
    routingRules: {
      list: () =>
        Promise.resolve([
          {
            id: 'r1',
            matchType: 'auto_high',
            workloadClass: null,
            target: 'model:m1',
            priority: 1,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ]),
    },
    models: {
      findById: () =>
        Promise.resolve({
          id: 'm1',
          providerId: 'p1',
          externalModelId: 'plan-model',
          inputPricePer1m: null,
          outputPricePer1m: null,
          isFree: false,
          listedInputPricePer1m: null,
          listedOutputPricePer1m: null,
          listedCacheReadPricePer1m: null,
          listedCacheWritePricePer1m: null,
          listedIsFree: null,
        }),
    },
    providers: {
      findById: () => Promise.resolve({ id: 'p1', baseUrl: 'https://1.1.1.1/v1', ...provider }),
    },
  } as unknown as PersistencePort;
  const unused = {} as never;
  const service = new AnalyticsService(
    db,
    { resolveForModel } as never,
    unused,
    unused,
    unused,
    unused,
  );
  const basis = (): Promise<unknown> =>
    (
      service as unknown as { resolveAutoHighBasis(p: typeof PRINCIPAL): Promise<unknown> }
    ).resolveAutoHighBasis(PRINCIPAL);
  return { basis, resolveForModel };
}

describe('the auto_high savings basis resolves under the provider row billing mode (stop-pricing-subscriptions D13)', () => {
  it.each([
    ['custom', 'flat_rate'],
    ['custom', 'free'],
    ['custom', 'per_token'],
    ['api_key', 'per_token'],
  ] as const)(
    'hands a %s provider billed %s to the resolver beside its kind',
    async (kind, billingMode) => {
      const { basis, resolveForModel } = serviceOver({ kind, billingMode }, ZERO('included'));
      await basis();
      expect(resolveForModel).toHaveBeenCalledTimes(1);
      const args = resolveForModel.mock.calls[0] as unknown as [
        unknown,
        string | null,
        string,
        Date,
        string,
      ];
      expect(args[1]).toBe('https://1.1.1.1/v1');
      expect(args[2]).toBe(kind);
      expect(args[4]).toBe(billingMode);
    },
  );
});

const BUNDLED: PriceSnapshot = {
  priceVersionId: 'v1',
  modelKey: 'openai:gpt-4o',
  inputPricePer1m: 2.5,
  outputPricePer1m: 10,
  cacheReadPricePer1m: 1.25,
  cacheWritePricePer1m: null,
  cacheWrite1hPricePer1m: null,
  cacheWrite1hBasis: null,
  isFree: false,
  source: 'bundled',
  validFrom: null,
  mode: 'sync',
};

describe('an included basis is unavailable, never a zero price (stop-pricing-subscriptions task 4.4(a))', () => {
  // Priced at the included snapshot's five zero rates the counterfactual would be 0, and every row
  // routed cheaper would read as a negative saving equal to its whole billed spend.
  it.each([
    ['subscription', 'per_token'],
    ['custom', 'flat_rate'],
  ] as const)('a %s basis billed %s resolves to no basis at all', async (kind, billingMode) => {
    const { basis } = serviceOver({ kind, billingMode }, ZERO('included'));
    expect(await basis()).toBeNull();
  });

  it('an api_key basis keeps its catalog rates', async () => {
    const { basis } = serviceOver({ kind: 'api_key', billingMode: 'per_token' }, BUNDLED);
    expect(await basis()).toMatchObject({
      rates: { inputPer1m: 2.5, outputPer1m: 10, cacheReadPer1m: 1.25, cacheWritePer1m: null },
      basis: { kind: 'model', model: 'plan-model' },
    });
  });

  it('a custom basis billed free is a real priced zero and stays a basis', async () => {
    const { basis } = serviceOver({ kind: 'custom', billingMode: 'free' }, ZERO('provider'));
    expect(await basis()).toMatchObject({
      rates: { inputPer1m: 0, outputPer1m: 0, cacheReadPer1m: 0, cacheWritePer1m: 0 },
    });
  });

  it('a custom basis billed per_token is unchanged', async () => {
    const { basis } = serviceOver({ kind: 'custom', billingMode: 'per_token' }, BUNDLED);
    expect(await basis()).toMatchObject({ rates: { inputPer1m: 2.5, outputPer1m: 10 } });
  });
});
