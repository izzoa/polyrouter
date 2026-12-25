// `ProxyService.listModels` / `retrieveModel` under a listing scope (add-model-listing-scope).
// Only the persistence reads they make are faked.
import { userPrincipal, type PersistencePort } from '@polyrouter/shared/server';
import { ProxyService } from './proxy.service';

const principal = userPrincipal('owner');
const db = {
  models: {
    listForPrincipal: () =>
      Promise.resolve([
        {
          id: 'm1',
          providerId: 'p1',
          externalModelId: 'gpt-4o',
          displayName: null,
          variant: null,
          inputPricePer1m: null,
          outputPricePer1m: null,
          isFree: false,
          ownerReasoningEfforts: null,
        },
      ]),
  },
  tiers: { list: () => Promise.resolve([{ id: 't1', key: 'default' }]) },
  routingRules: { list: () => Promise.resolve([]) },
  routingEntries: { listForTier: () => Promise.resolve([]) },
  providers: { list: () => Promise.resolve([]) },
  pricing: { priceAtMany: () => Promise.resolve([]) },
} as unknown as PersistencePort;

const svc = Object.assign(Object.create(ProxyService.prototype) as object, {
  db,
}) as unknown as ProxyService;
const ids = async (scope?: 'all' | 'tiers'): Promise<string[]> =>
  (await svc.listModels(principal, undefined, scope)).map((e) => e.id);

describe('listModels scope', () => {
  it('lists the full catalog by default and under all', async () => {
    const full = ['auto', 'default', 'p1:gpt-4o', 'gpt-4o'];
    await expect(ids()).resolves.toEqual(full);
    await expect(ids('all')).resolves.toEqual(full);
  });

  it('lists auto and the tier keys under tiers', async () => {
    await expect(ids('tiers')).resolves.toEqual(['auto', 'default']);
  });

  it('retrieves a model id the tiers listing hides', async () => {
    await expect(svc.retrieveModel(principal, 'p1:gpt-4o')).resolves.toMatchObject({
      id: 'p1:gpt-4o',
    });
  });
});
