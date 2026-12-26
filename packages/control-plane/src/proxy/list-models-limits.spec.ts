// `ProxyService.listModels` / `retrieveModel` and the tier and `auto` floors
// (add-tier-limits-to-models-listing). Only the persistence reads they make are faked.
import { Logger } from '@nestjs/common';
import { userPrincipal, type PersistencePort } from '@polyrouter/shared/server';
import { renderAnthropicEntry, renderOpenAiEntry, type CatalogEntry } from './models-catalog';
import { ProxyService } from './proxy.service';

const principal = userPrincipal('owner');

interface Row {
  id: string;
  externalModelId: string;
  variant: string | null;
  listedSupportsTools: boolean | null;
  listedContextWindow: number | null;
  [column: string]: unknown;
}

const modelRow = (id: string, ext: string, over: Partial<Row> = {}): Row => ({
  id,
  providerId: 'p1',
  externalModelId: ext,
  displayName: null,
  variant: null,
  inputPricePer1m: null,
  outputPricePer1m: null,
  isFree: false,
  listedSupportsTools: null,
  listedSupportsVision: null,
  listedSupportsReasoning: null,
  listedContextWindow: null,
  ...over,
});

const priceRow = (modelKey: string, over: Record<string, unknown>) => ({
  modelKey,
  inputPricePer1m: 1,
  outputPricePer1m: 2,
  contextWindow: null,
  maxOutputTokens: null,
  supportsTools: null,
  supportsVision: null,
  supportsReasoning: null,
  isFree: false,
  source: 'manual',
  ...over,
});

interface World {
  models: Row[];
  catalog: ReturnType<typeof priceRow>[];
  /** tier key -> [model id, position, mode] */
  tiers: Record<string, [string, number, string?][]>;
  rules?: { matchType: string; target: string; workloadClass?: string }[];
  baseUrl?: string;
  rulesFail?: boolean;
}

function service(w: World): ProxyService {
  const db = {
    models: { listForPrincipal: () => Promise.resolve(w.models) },
    tiers: {
      list: () => Promise.resolve(Object.keys(w.tiers).map((key) => ({ id: `t_${key}`, key }))),
    },
    routingRules: {
      list: () =>
        w.rulesFail === true
          ? Promise.reject(new Error('rules unreadable'))
          : Promise.resolve(
              (w.rules ?? []).map((r, i) => ({
                id: `r${String(i)}`,
                headerName: 'x-polyrouter-tier',
                headerValue: null,
                workloadClass: null,
                priority: 0,
                createdAt: new Date(0),
                ...r,
              })),
            ),
    },
    routingEntries: {
      listForTier: (_p: unknown, tierId: string) =>
        Promise.resolve(
          w.tiers[tierId.slice(2)]!.map(([modelId, position, mode]) => ({
            modelId,
            position,
            mode: mode ?? 'any',
          })),
        ),
    },
    providers: {
      list: () =>
        Promise.resolve([
          { id: 'p1', kind: 'api_key', baseUrl: w.baseUrl ?? 'https://api.openai.com/v1' },
        ]),
    },
    pricing: {
      priceAtMany: (keys: string[]) =>
        Promise.resolve(w.catalog.filter((c) => keys.includes(c.modelKey))),
    },
  } as unknown as PersistencePort;
  return Object.assign(Object.create(ProxyService.prototype) as object, {
    db,
  }) as unknown as ProxyService;
}

const big = modelRow('m-big', 'big');
const small = modelRow('m-small', 'small');
const tiny = modelRow('m-tiny', 'tiny');
const twin = modelRow('m-twin', 'big:batch', { variant: 'batch' });
const CATALOG = [
  priceRow('openai:big', { contextWindow: 200_000, maxOutputTokens: 16_000 }),
  priceRow('openai:small', { contextWindow: 128_000, maxOutputTokens: 8000 }),
  priceRow('openai:tiny', { contextWindow: 8000, maxOutputTokens: 1000 }),
  priceRow('openai:big:batch', { contextWindow: 10 }),
];
const world = (over: Partial<World>): World => ({
  models: [big, small, tiny, twin],
  catalog: CATALOG,
  tiers: { default: [['m-big', 0]] },
  ...over,
});

const listed = async (w: World): Promise<Map<string, CatalogEntry>> =>
  new Map((await service(w).listModels(principal)).map((e) => [e.id, e]));

describe('listModels floors', () => {
  it('counts neither a batch-only twin nor a batch-reserved member', async () => {
    const entries = await listed(
      world({
        tiers: {
          default: [
            ['m-twin', 0],
            ['m-big', 1],
            ['m-tiny', 2, 'batch'],
            ['m-small', 3],
          ],
        },
      }),
    );
    for (const id of ['default', 'auto']) {
      expect(entries.get(id)).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 8000 });
    }
  });

  it.each([
    ['empty', []],
    ['wholly batch-reserved', [['m-big', 0, 'batch']]],
    ['missing position 0', [['m-big', 1]]],
  ] as [string, [string, number, string?][]][])(
    'leaves a tier that is %s bare',
    async (_label, chain) => {
      const entries = await listed(world({ tiers: { default: [['m-big', 0]], odd: chain } }));
      expect(entries.get('odd')).toEqual({ id: 'odd', displayName: 'odd', virtual: 'tier' });
    },
  );

  it('describes a tier key that is also a model id by what that id routes to', async () => {
    const entries = await service(
      world({
        tiers: {
          // named after one routable model, over a larger one
          small: [['m-big', 0]],
          // named after two models with one id, and after a batch-only one
          dup: [['m-big', 0]],
          'big:batch': [['m-big', 0]],
        },
        models: [big, small, twin, modelRow('m-d1', 'dup'), modelRow('m-d2', 'dup')],
      }),
    ).listModels(principal);
    // The tier entry, not the model entry listed under the same id.
    const tierEntry = (id: string): CatalogEntry | undefined =>
      entries.find((e) => e.id === id && e.virtual === 'tier');
    expect(tierEntry('small')?.contextWindow).toBe(128_000);
    for (const id of ['dup', 'big:batch']) {
      expect(tierEntry(id)).toEqual({ id, displayName: id, virtual: 'tier' });
    }
  });

  it('adds nothing for an auto target that does not resolve', async () => {
    const entries = await listed(
      world({
        tiers: { default: [['m-big', 0]], odd: [] },
        rules: [{ matchType: 'auto_high', target: 'tier:odd' }],
      }),
    );
    expect(entries.get('auto')).toMatchObject({ contextWindow: 200_000 });
  });

  it('leaves auto bare when the baseline does not resolve', async () => {
    const entries = await listed(
      world({
        tiers: { default: [], low: [['m-small', 0]] },
        rules: [{ matchType: 'auto_low', target: 'tier:low' }],
      }),
    );
    expect(entries.get('auto')).toEqual({ id: 'auto', displayName: 'auto', virtual: 'auto' });
  });

  it('counts a default rule in place of the default tier, and a model target', async () => {
    const entries = await listed(
      world({
        tiers: { default: [['m-tiny', 0]], other: [['m-big', 0]] },
        rules: [
          { matchType: 'default', target: 'tier:other' },
          { matchType: 'auto_workload', workloadClass: 'code', target: 'model:m-small' },
        ],
      }),
    );
    expect(entries.get('auto')).toMatchObject({ contextWindow: 128_000 });
  });

  it('serves bare tier and auto entries, and says so, when the routing view cannot be read', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const entries = await listed(world({ rulesFail: true }));
      expect(entries.get('auto')).toEqual({ id: 'auto', displayName: 'auto', virtual: 'auto' });
      expect(entries.get('default')).toEqual({
        id: 'default',
        displayName: 'default',
        virtual: 'tier',
      });
      expect(entries.get('big')).toMatchObject({ contextWindow: 200_000 });
      expect(warn).toHaveBeenCalledWith('models listing: tier and auto limits unavailable (Error)');
    } finally {
      warn.mockRestore();
    }
  });

  it('retrieves a tier and auto exactly as listed, unpriced in both envelopes', async () => {
    const svc = service(world({}));
    const entries = await svc.listModels(principal);
    for (const id of ['auto', 'default']) {
      const one = await svc.retrieveModel(principal, id);
      expect(one).toEqual(entries.find((e) => e.id === id));
      expect(renderOpenAiEntry(one)).not.toHaveProperty('pricing');
      expect(renderAnthropicEntry(one)).not.toHaveProperty('pricing');
    }
  });

  it('gives the same floors under the tiers scope and a path pin, which is not counted', async () => {
    const svc = service(world({ tiers: { default: [['m-big', 0]], tiny: [['m-tiny', 0]] } }));
    const full = await svc.listModels(principal);
    const virtual = full.filter((e) => e.virtual !== undefined);
    await expect(svc.listModels(principal, undefined, 'tiers')).resolves.toEqual(virtual);
    await expect(svc.listModels(principal, 'tiny')).resolves.toEqual(full);
    await expect(svc.listModels(principal, 'tiny', 'tiers')).resolves.toEqual(virtual);
    expect(full.find((e) => e.id === 'auto')).toMatchObject({ contextWindow: 200_000 });
    expect(full.find((e) => e.id === 'tiny')).toMatchObject({ contextWindow: 8000 });
  });

  it('gives a byte-identical auto whatever the layers, semantic module or bridge mode', async () => {
    const bytes = async (mode: string, routingConfig: object): Promise<string> => {
      const svc = service(world({}));
      const { db } = svc as unknown as { db: { tiers: { list: () => Promise<unknown> } } };
      db.tiers.list = () =>
        Promise.resolve([{ id: 't_default', key: 'default', interactiveMode: mode }]);
      Object.assign(svc, { routingConfig });
      return JSON.stringify(renderOpenAiEntry(await svc.retrieveModel(principal, 'auto')));
    };
    const off = await bytes('refuse', { autoLayers: new Set() });
    expect(off).toContain('"context_length":200000');
    await expect(
      bytes('bridge', { autoLayers: new Set(['structural', 'semantic', 'cascade']) }),
    ).resolves.toBe(off);
  });
});

describe('listModels for a pinned agent (add-agent-default-tier)', () => {
  const tiers: World['tiers'] = {
    default: [['m-tiny', 0]],
    heavy: [
      ['m-big', 0],
      ['m-small', 1],
    ],
    low: [['m-tiny', 0]],
    empty: [],
    bulk: [['m-big', 0, 'batch']],
  };
  const rules = [
    { matchType: 'auto_low', target: 'tier:low' },
    { matchType: 'auto_workload', target: 'tier:low', workloadClass: 'code' },
  ];
  const pinned = async (pin: string | null): Promise<CatalogEntry> =>
    service(world({ tiers, rules })).retrieveModel(principal, 'auto', undefined, pin);

  it('gives auto the pinned tier’s floor alone, unpriced, with one window number', async () => {
    const auto = await pinned('heavy');
    expect(auto).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 8000 });
    expect(auto).not.toHaveProperty('price');
    expect(renderOpenAiEntry(auto)).toMatchObject({
      context_window: 128_000,
      context_length: 128_000,
      max_input_tokens: 128_000,
    });
  });

  it('leaves no pin, the session plane and a deleted pin at the instance-wide figure', async () => {
    const plain = await service(world({ tiers, rules })).retrieveModel(principal, 'auto');
    expect(plain).toMatchObject({ contextWindow: 8000 });
    await expect(pinned(null)).resolves.toEqual(plain);
    await expect(pinned('gone')).resolves.toEqual(plain);
  });

  it.each(['empty', 'bulk'])(
    'leaves auto bare for a pinned tier that cannot serve (%s)',
    async (pin) => {
      await expect(pinned(pin)).resolves.toEqual({
        id: 'auto',
        displayName: 'auto',
        virtual: 'auto',
      });
    },
  );

  it('moves only the auto entry, and lists what it retrieves', async () => {
    const svc = service(world({ tiers, rules }));
    const plain = await svc.listModels(principal);
    const mine = await svc.listModels(principal, undefined, 'all', 'heavy');
    expect(mine.slice(1)).toEqual(plain.slice(1));
    expect(mine[0]).toEqual(await pinned('heavy'));
    const narrow = await svc.listModels(principal, undefined, 'tiers', 'heavy');
    expect(narrow[0]).toEqual(mine[0]);
  });

  it('issues no read the unpinned listing does not', async () => {
    const count = async (pin: string | null): Promise<number> => {
      const svc = service(world({ tiers, rules }));
      const { db } = svc as unknown as { db: Record<string, Record<string, unknown>> };
      const spies = Object.values(db).flatMap((accessor) =>
        Object.keys(accessor).map((name) =>
          jest.spyOn(accessor as Record<string, () => unknown>, name),
        ),
      );
      await svc.listModels(principal, undefined, 'all', pin);
      return spies.reduce((n, spy) => n + spy.mock.calls.length, 0);
    };
    await expect(count('heavy')).resolves.toBe(await count(null));
  });
});

describe('listModels real-model limits', () => {
  // A host that derives no native-family key and one that does (openrouter).
  const listedClaim = {
    listedContextWindow: 32_000,
    listedSupportsTools: true,
  };

  it('describes a model with no catalog row from its listed claim, marked estimated', async () => {
    const entries = await listed(
      world({ models: [modelRow('m-local', 'local-model', listedClaim)] }),
    );
    expect(entries.get('local-model')).toMatchObject({
      contextWindow: 32_000,
      supportsTools: true,
      capabilitiesEstimated: true,
    });
    expect(entries.get('local-model')).not.toHaveProperty('maxOutputTokens');
  });

  it('never lets a listed claim override the exact key', async () => {
    const entries = await listed(world({ models: [{ ...big, ...listedClaim }] }));
    expect(entries.get('big')).toMatchObject({
      contextWindow: 200_000,
      maxOutputTokens: 16_000,
    });
  });

  it('takes the output cap from the exact key only, never the native family', async () => {
    const entries = await listed(
      world({
        baseUrl: 'https://openrouter.ai/api/v1',
        models: [modelRow('m-n', 'anthropic/native-only')],
        catalog: [
          priceRow('anthropic:native-only', { contextWindow: 100_000, maxOutputTokens: 8192 }),
        ],
      }),
    );
    expect(entries.get('anthropic/native-only')).toMatchObject({
      contextWindow: 100_000,
      capabilitiesEstimated: true,
    });
    expect(entries.get('anthropic/native-only')).not.toHaveProperty('maxOutputTokens');
  });
});
