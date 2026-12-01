// prepare-bridge-seams task 8.2: `BatchService.submitOne` — one translated request submitted
// as a one-item batch — against fakes for the persistence port, the pricing, the budgets and
// the adapter factory. The IR handed to the adapter is the one thing the e2e cannot see (the
// adapters force `stream: false` on the wire themselves), so it is pinned here.
import 'reflect-metadata';
import { Readable } from 'node:stream';
import {
  CallCancelledError,
  ProviderError,
  getAdapter,
  type BatchSubmitInput,
  type CallContext,
  type NormalizedRequest,
} from '@polyrouter/data-plane';
import { BudgetEnforcementUnavailableError } from '../budgets/budget-service';
import { ProxyError } from '../proxy/proxy-errors';
import { TEXT_ONLY_RULE } from './batch-ingress';
import type { BatchConfig, BatchRuntime } from './batch.config';
import { BatchService, type PreflightWalk, type SubmitOneInput } from './batch.service';

const PRINCIPAL = { userId: 'u-1', orgId: null } as never;
const AGENT = 'agent-1';

interface BatchLimitsFake {
  maxItems: number | null;
  maxBytes: number | null;
  customIdPattern: RegExp | null;
  completionWindowMs: number;
  textOnly: boolean;
}

interface Rig {
  svc: BatchService;
  cfg: { enabled: boolean; maxItems: number; maxBodyBytes: number };
  /** Every call that could leave something behind, in order. */
  log: string[];
  inserted: Record<string, unknown>[];
  creates: { input: BatchSubmitInput; ctx: CallContext | undefined }[];
  snapshotLoads: () => number;
}

const model = (id: string, ext: string, variant: string | null = null) => ({
  id,
  providerId: 'prov',
  externalModelId: ext,
  variant,
  inputPricePer1m: null,
  outputPricePer1m: null,
  isFree: false,
  listedInputPricePer1m: null,
  listedOutputPricePer1m: null,
  listedCacheReadPricePer1m: null,
  listedCacheWritePricePer1m: null,
  listedIsFree: false,
});

function rig(
  over: {
    enabled?: boolean;
    limits?: Partial<BatchLimitsFake>;
    seam?: boolean;
    createError?: Error;
    reserve?: 'reserved' | 'rejected' | 'no_block_budget';
    catalogMaxOutputTokens?: number | null;
    maxBodyBytes?: number;
  } = {},
): Rig {
  const log: string[] = [];
  const inserted: Record<string, unknown>[] = [];
  const creates: Rig['creates'] = [];
  let loads = 0;
  const cfg = {
    enabled: over.enabled ?? true,
    maxItems: 50,
    maxBodyBytes: over.maxBodyBytes ?? 1_000_000,
  };
  const limits: BatchLimitsFake = {
    maxItems: null,
    maxBytes: null,
    customIdPattern: null,
    completionWindowMs: 86_400_000,
    textOnly: false,
    ...over.limits,
  };
  const models = [
    model('m-gpt', 'gpt-4o'),
    model('m-twin', 'gpt-4o:batch', 'batch'),
    model('m-other', 'gpt-4o-mini'),
  ];
  const provider = {
    id: 'prov',
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:1/or',
    firstByteTimeoutMs: null,
    idleTimeoutMs: null,
  };
  const batch = {
    limits,
    submit: (input: BatchSubmitInput, ctx?: CallContext) => {
      log.push('create');
      creates.push({ input, ctx });
      if (over.createError !== undefined) return Promise.reject(over.createError);
      return Promise.resolve({
        upstreamId: 'up-1',
        status: 'validating',
        completionWindowMs: limits.completionWindowMs,
        resultsExpireAt: null,
      });
    },
  };
  const db = {
    tiers: {
      list: () => {
        loads += 1;
        return Promise.resolve([{ id: 't-default', key: 'default' }]);
      },
    },
    routingRules: { list: () => Promise.resolve([]) },
    models: { listForPrincipal: () => Promise.resolve(models) },
    routingEntries: {
      listForTier: () => Promise.resolve([{ modelId: 'm-other', position: 0, mode: 'any' }]),
    },
    providers: { findById: () => Promise.resolve(provider) },
    batchJobs: {
      insert: (_p: unknown, values: Record<string, unknown>) => {
        log.push('insert');
        inserted.push(values);
        return Promise.resolve({ ...values, submittedAt: new Date(), status: 'submitting' });
      },
      discard: () => {
        log.push('discard');
        return Promise.resolve();
      },
      fail: () => {
        log.push('fail');
        return Promise.resolve();
      },
      update: (_p: unknown, _id: string, patch: Record<string, unknown>) => {
        log.push('update');
        return Promise.resolve({ ...inserted[0], ...patch });
      },
    },
  };
  const pricing = {
    resolveBatchPricing: () =>
      Promise.resolve({
        snapshot: {
          priceVersionId: 'pv-1',
          modelKey: 'k',
          inputPricePer1m: 2,
          outputPricePer1m: 8,
          cacheReadPricePer1m: null,
          cacheWritePricePer1m: null,
          cacheWrite1hPricePer1m: null,
          isFree: false,
          source: 'catalog',
        },
        maxOutputTokens:
          over.catalogMaxOutputTokens === undefined ? 1000 : over.catalogMaxOutputTokens,
      }),
  };
  const reserve = over.reserve ?? 'reserved';
  const budgets = {
    reserveForBatch: () => {
      log.push('reserve');
      return Promise.resolve(
        reserve === 'rejected'
          ? {
              outcome: 'rejected',
              hit: { budget: { name: 'cap' }, resetAt: new Date('2030-01-01T00:00:00Z') },
            }
          : { outcome: reserve },
      );
    },
    hasBlockBudget: () => Promise.resolve(false),
    releaseForBatch: () => {
      log.push('release');
      return Promise.resolve();
    },
  };
  const factory = () => ({ batch: over.seam === false ? undefined : batch });
  const svc = new BatchService(
    db as never,
    cfg as unknown as BatchConfig,
    { key: 'k', mode: 'selfhosted' } as unknown as BatchRuntime,
    factory as never,
    pricing as never,
    budgets as never,
    {} as never,
  );
  // The real builder decrypts credentials and resolves DNS; the seam under test starts
  // after it, so it is replaced with one that hands back a config.
  Object.assign(svc, {
    builder: {
      buildConfig: () => Promise.resolve({ kind: 'local', baseUrl: provider.baseUrl }),
    },
  });
  return { svc, cfg, log, inserted, creates, snapshotLoads: () => loads };
}

const ir = (over: Partial<NormalizedRequest> = {}): NormalizedRequest => ({
  model: 'gpt-4o',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello there' }] }],
  params: { maxOutputTokens: 40 },
  stream: true,
  includeUsage: true,
  ...over,
});

const input = (over: Partial<SubmitOneInput> = {}): SubmitOneInput => ({
  endpoint: '/v1/chat/completions',
  modelField: 'gpt-4o',
  request: ir(),
  chars: 400,
  customIdFor: (id) => `pr-${id}`,
  ...over,
});

const refusal = async (p: Promise<unknown>): Promise<ProxyError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ProxyError) return e;
    throw e;
  }
  throw new Error('expected a ProxyError');
};

describe('BatchService.submitOne', () => {
  it('hands the adapter one non-streaming item and leaves the caller IR untouched', async () => {
    const r = rig();
    // A request-level cache marker (BR-2): the rewrite touches `stream` and
    // `includeUsage` only, so the marker must arrive exactly as it went in.
    const request = ir({ cacheControl: { type: 'ephemeral', ttl: '1h' } });
    const before = structuredClone(request);
    const row = await r.svc.submitOne(PRINCIPAL, AGENT, input({ request }));

    expect(r.creates).toHaveLength(1);
    const { items, model: extModel, jobId } = r.creates[0]!.input;
    expect(items).toHaveLength(1);
    const sent = items[0]!.request;
    expect(sent.stream).toBe(false);
    expect('includeUsage' in sent).toBe(false);
    expect(sent.cacheControl).toEqual({ type: 'ephemeral', ttl: '1h' });
    // Everything else is the caller's, field for field.
    const { includeUsage: _u, stream: _s, ...kept } = before;
    expect(sent).toStrictEqual({ ...kept, stream: false });
    // The copy is a different object, and the caller's own is deep-equal to what it was.
    expect(sent).not.toBe(request);
    expect(request).toStrictEqual(before);
    expect(request.stream).toBe(true);
    expect(request.includeUsage).toBe(true);
    expect(extModel).toBe('gpt-4o');
    expect(jobId).toBe(row.id);
  });

  it('derives the item id from the job id the row carries, and stores it nowhere', async () => {
    const r = rig();
    const row = await r.svc.submitOne(PRINCIPAL, AGENT, input());
    const derived = `pr-${row.id}`;
    expect(r.creates[0]!.input.items[0]!.customId).toBe(derived);
    // No column the service writes holds the derived token (it is `pr-` + the id, so the
    // id itself appears in `id`, and the prefixed form in no value).
    expect(JSON.stringify(r.inserted)).not.toContain(derived);
  });

  it('records one item, and the ceiling from chars/4 and the request output cap', async () => {
    const r = rig();
    await r.svc.submitOne(PRINCIPAL, AGENT, input({ chars: 400 }));
    const row = r.inserted[0]!;
    expect(row['itemCount']).toBe(1);
    expect(row['endpoint']).toBe('/v1/chat/completions');
    expect(row['agentId']).toBe(AGENT);
    expect(row['modelId']).toBe('m-gpt');
    expect(row['tierAssigned']).toBeNull();
    expect(row['priceMode']).toBe('batch');
    expect(row['inputPriceSnapshot']).toBe(2);
    expect(row['outputPriceSnapshot']).toBe(8);
    // 400 chars -> 100 input tokens at 2, plus the request's own cap of 40 at 8.
    expect(row['estimatedInputTokens']).toBe(100);
    expect(row['reservedCeilingMicros']).toBe(100 * 2 + 40 * 8);
  });

  it("falls back to the model's catalog cap when the request carries none", async () => {
    const r = rig({ catalogMaxOutputTokens: 1000 });
    await r.svc.submitOne(PRINCIPAL, AGENT, input({ request: ir({ params: {} }), chars: 400 }));
    expect(r.inserted[0]!['reservedCeilingMicros']).toBe(100 * 2 + 1000 * 8);
  });

  it('follows no abort signal unless the caller passes one', async () => {
    const none = rig();
    await none.svc.submitOne(PRINCIPAL, AGENT, input());
    expect(none.creates[0]!.ctx).toBeUndefined();

    const owned = rig();
    const ac = new AbortController();
    await owned.svc.submitOne(PRINCIPAL, AGENT, input(), { signal: ac.signal });
    expect(owned.creates[0]!.ctx).toEqual({ signal: ac.signal });
    expect(owned.creates[0]!.ctx!.signal).toBe(ac.signal);
  });

  it('leaves the row submitting and releases nothing when the caller signal cuts the create', async () => {
    const r = rig({ createError: new CallCancelledError() });
    const ac = new AbortController();
    const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input(), { signal: ac.signal }));
    expect(err.status).toBe(503);
    // Ambiguous: the upstream may hold the job, so no `fail` and no `release` on a guess.
    expect(r.log).toEqual(['insert', 'reserve', 'create']);
  });

  it('fails the row and releases the reservation when the upstream answers with a rejection', async () => {
    const r = rig({
      createError: new ProviderError('unavailable', 'boom', { status: 500 }),
    });
    const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input()));
    expect(err.status).toBe(503);
    expect(r.log).toEqual(['insert', 'reserve', 'create', 'fail', 'release']);
  });

  it('discards the row when a block budget cannot absorb the ceiling, and never creates', async () => {
    const r = rig({ reserve: 'rejected' });
    const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input()));
    expect(err.status).toBe(402);
    expect(err.code).toBe('budget_exceeded');
    expect(r.log).toEqual(['insert', 'reserve', 'discard']);
  });

  describe('refusals leave nothing behind', () => {
    const none = (r: Rig): void => {
      expect(r.log).toEqual([]);
      expect(r.inserted).toEqual([]);
      expect(r.creates).toEqual([]);
    };

    it('refuses when batches are disabled', async () => {
      const r = rig({ enabled: false });
      const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input()));
      expect(err.code).toBe('batch_not_supported');
      expect(err.status).toBe(400);
      expect(err.publicMessage).toContain('batches are disabled on this instance');
      none(r);
    });

    it('refuses a caller with no agent', async () => {
      const r = rig();
      const err = await refusal(r.svc.submitOne(PRINCIPAL, null, input()));
      expect(err.code).toBe('batch_invalid');
      none(r);
    });

    it.each(['', '   '])(
      'refuses the empty model field %j without resolving anything',
      async (m) => {
        const r = rig();
        const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input({ modelField: m })));
        expect(err.code).toBe('batch_invalid');
        expect(err.publicMessage).toContain('model must be a non-empty string');
        // The resolver was never reached: its `default` fall-through is what an empty
        // model would otherwise find.
        expect(r.snapshotLoads()).toBe(0);
        none(r);
      },
    );

    it.each(['auto', 'AUTO', '  Auto  '])(
      'refuses %j instead of falling through to the default tier',
      async (m) => {
        const r = rig();
        const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input({ modelField: m })));
        expect(err.code).toBe('batch_auto_not_allowed');
        expect(r.snapshotLoads()).toBe(0);
        none(r);
      },
    );

    it('refuses an unknown model', async () => {
      const r = rig();
      const err = await refusal(
        r.svc.submitOne(PRINCIPAL, AGENT, input({ modelField: 'no-such-model' })),
      );
      expect(err.status).toBe(404);
      none(r);
    });

    it('refuses a batch-only twin by name', async () => {
      const r = rig();
      const err = await refusal(
        r.svc.submitOne(PRINCIPAL, AGENT, input({ modelField: 'gpt-4o:batch' })),
      );
      expect(err.code).toBe('batch_only_model');
      none(r);
    });

    it('refuses a candidate with no batch seam', async () => {
      const r = rig({ seam: false });
      const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input()));
      expect(err.code).toBe('batch_not_supported');
      none(r);
    });

    it('refuses a derived id the seam grammar does not accept, naming that id and the rule', async () => {
      const r = rig({ limits: { customIdPattern: /^[a-z]{1,8}$/ } });
      const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input()));
      expect(err.code).toBe('batch_item_invalid');
      expect(err.status).toBe(400);
      expect(err.publicMessage).toMatch(/^invalid batch item: "pr-[0-9a-f-]{36}" has a custom_id/);
      expect(err.publicMessage).toContain('must match ^[a-z]{1,8}$');
      none(r);
    });

    it('accepts a derived id the grammar does accept', async () => {
      const r = rig({ limits: { customIdPattern: /^[a-zA-Z0-9_-]{1,64}$/ } });
      await r.svc.submitOne(PRINCIPAL, AGENT, input());
      expect(r.creates).toHaveLength(1);
    });

    it('refuses image content bound for a text-only batch API, naming the derived id', async () => {
      const r = rig({ limits: { textOnly: true } });
      const request = ir({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image', url: 'https://example.invalid/a.png' },
            ],
          },
        ],
      });
      const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input({ request })));
      expect(err.code).toBe('batch_item_invalid');
      expect(err.publicMessage).toMatch(/"pr-[0-9a-f-]{36}"/);
      expect(err.publicMessage).toContain(TEXT_ONLY_RULE);
      none(r);
    });

    it('accepts the same image where the batch API takes images', async () => {
      const r = rig({ limits: { textOnly: false } });
      const request = ir({
        messages: [
          { role: 'user', content: [{ type: 'image', data: 'AAAA', mediaType: 'image/png' }] },
        ],
      });
      await r.svc.submitOne(PRINCIPAL, AGENT, input({ request }));
      expect(r.creates).toHaveLength(1);
    });

    it('refuses a body above BATCH_MAX_BODY_BYTES as batch_too_large', async () => {
      const r = rig({ maxBodyBytes: 1_000 });
      const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input({ chars: 1_001 })));
      expect(err.code).toBe('batch_too_large');
      expect(err.status).toBe(413);
      expect(err.publicMessage).toContain('body exceeds 1000 bytes');
      none(r);
    });

    it('lets a body exactly at the bound through', async () => {
      const r = rig({ maxBodyBytes: 1_000 });
      await r.svc.submitOne(PRINCIPAL, AGENT, input({ chars: 1_000 }));
      expect(r.creates).toHaveLength(1);
    });
  });
});

describe('BatchService.awaitCreates (add-batch-bridge task 10.1, design D14)', () => {
  /** Puts a create in the in-flight set the way a claimed submission does, and hands back its
   * `finished`: the set is private, and what is under test is the wait over it. */
  function inFlight(svc: BatchService, jobId: string): () => void {
    let finished!: () => void;
    (svc as unknown as { creates: Map<string, Promise<void>> }).creates.set(
      jobId,
      new Promise<void>((resolve) => {
        finished = resolve;
      }),
    );
    return () => {
      (svc as unknown as { creates: Map<string, Promise<void>> }).creates.delete(jobId);
      finished();
    };
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('is true at once when nothing is in flight', async () => {
    const { svc } = rig();
    await expect(svc.awaitCreates(5_000)).resolves.toBe(true);
  });

  it('waits for a create that returns inside the bound, and says so', async () => {
    const { svc } = rig();
    const finish = inFlight(svc, 'job-1');
    let result: boolean | null = null;
    void svc.awaitCreates(5_000).then((v) => {
      result = v;
    });
    await jest.advanceTimersByTimeAsync(2_000);
    expect(result).toBeNull();
    finish();
    await jest.advanceTimersByTimeAsync(0);
    expect(result).toBe(true);
  });

  it('gives up at the bound, never cancelling the create, and says so', async () => {
    const { svc } = rig();
    inFlight(svc, 'job-1');
    let result: boolean | null = null;
    void svc.awaitCreates(5_000).then((v) => {
      result = v;
    });
    await jest.advanceTimersByTimeAsync(4_999);
    expect(result).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    expect(result).toBe(false);
    // The create is still in the set: nothing here cancels or forgets it.
    expect(svc.inFlightCreateIds().has('job-1')).toBe(true);
  });

  it('waits for a create that starts during the wait, inside the same deadline', async () => {
    const { svc } = rig();
    const first = inFlight(svc, 'job-1');
    let result: boolean | null = null;
    void svc.awaitCreates(5_000).then((v) => {
      result = v;
    });
    await jest.advanceTimersByTimeAsync(1_000);
    const second = inFlight(svc, 'job-2');
    first();
    await jest.advanceTimersByTimeAsync(0);
    expect(result).toBeNull();
    second();
    await jest.advanceTimersByTimeAsync(0);
    expect(result).toBe(true);
  });

  it('leaves no timer behind', async () => {
    const { svc } = rig();
    const finish = inFlight(svc, 'job-1');
    const done = svc.awaitCreates(5_000);
    finish();
    await jest.advanceTimersByTimeAsync(0);
    await done;
    expect(jest.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// add-bridge-fallback: the walk's side of the service. One reserved tier `night`, one model per
// provider, and each provider's batch seam, limits, catalog cap and rate chosen per case.
// ---------------------------------------------------------------------------------------------

interface ProviderFake {
  readonly seam?: boolean;
  readonly textOnly?: boolean;
  /** The catalog's output cap; `undefined` is 1000, `null` is unknown. */
  readonly cap?: number | null;
  /** False: no batch rate is known for the model. */
  readonly rate?: boolean;
  /** The model is an aggregator's batch-priced twin, which no request may be sent to. */
  readonly twin?: boolean;
}

interface WalkRigOptions {
  readonly providers: Record<string, ProviderFake>;
  /** The `night` tier's stored chain: [provider, position, mode (default batch)]. */
  readonly chain: ReadonlyArray<readonly [string, number, ('batch' | 'any')?]>;
  /** An applicable `block` budget exists. */
  readonly block?: boolean;
  /** Budget enforcement cannot be read (fail-closed). */
  readonly budgetFault?: boolean;
  /** An owned model whose id is the tier key `night` (a mid-turn collision). */
  readonly collision?: boolean;
}

function walkRig(opts: WalkRigOptions) {
  const log: string[] = [];
  const claims: Record<string, unknown>[] = [];
  const submitted: Array<{ provider: string; input: BatchSubmitInput }> = [];
  const models = Object.entries(opts.providers).map(([p, spec]) =>
    spec.twin === true
      ? { ...model(`m-${p}`, `x-${p}:batch`, 'batch'), providerId: p }
      : { ...model(`m-${p}`, `x-${p}`), providerId: p },
  );
  if (opts.collision === true) {
    models.push({ ...model('m-collide', 'night'), providerId: Object.keys(opts.providers)[0]! });
  }
  const specOf = (provider: string): ProviderFake => opts.providers[provider] ?? {};
  const db = {
    tiers: { list: () => Promise.resolve([{ id: 't-night', key: 'night' }]) },
    routingRules: { list: () => Promise.resolve([]) },
    models: { listForPrincipal: () => Promise.resolve(models) },
    routingEntries: {
      listForTier: () =>
        Promise.resolve(
          opts.chain.map(([p, position, mode]) => ({
            modelId: `m-${p}`,
            position,
            mode: mode ?? 'batch',
          })),
        ),
    },
    providers: {
      findById: (_p: unknown, id: string) =>
        Promise.resolve({
          id,
          kind: 'local',
          protocol: 'openai_compatible',
          baseUrl: `http://127.0.0.1:1/${id}`,
          firstByteTimeoutMs: null,
          idleTimeoutMs: null,
        }),
    },
    bridge: {
      claim: (_p: unknown, input: { job: Record<string, unknown> }) => {
        log.push('claim');
        claims.push(input as unknown as Record<string, unknown>);
        return Promise.resolve({ row: { ...input.job, submittedAt: new Date() } });
      },
    },
    batchJobs: {
      insert: (_p: unknown, values: Record<string, unknown>) => {
        log.push('insert');
        return Promise.resolve({ ...values, submittedAt: new Date(), status: 'submitting' });
      },
      update: (_p: unknown, id: string, patch: Record<string, unknown>) => {
        log.push('update');
        return Promise.resolve({ id, ...patch });
      },
    },
  };
  const pricing = {
    resolveBatchPricing: (m: { providerId: string }) => {
      const spec = specOf(m.providerId);
      return Promise.resolve({
        snapshot:
          spec.rate === false
            ? null
            : {
                priceVersionId: 'pv-1',
                modelKey: 'k',
                inputPricePer1m: 2,
                outputPricePer1m: 8,
                cacheReadPricePer1m: null,
                cacheWritePricePer1m: null,
                cacheWrite1hPricePer1m: null,
                isFree: false,
                source: 'catalog',
              },
        maxOutputTokens: spec.cap === undefined ? 1000 : spec.cap,
      });
    },
  };
  const budgets = {
    reserveForBatch: () => {
      log.push('reserve');
      return Promise.resolve({ outcome: 'no_block_budget' });
    },
    hasBlockBudget: () =>
      opts.budgetFault === true
        ? Promise.reject(new BudgetEnforcementUnavailableError())
        : Promise.resolve(opts.block === true),
    releaseForBatch: () => Promise.resolve(),
  };
  const factory = (config: { providerId: string }) => {
    const spec = specOf(config.providerId);
    return {
      batch:
        spec.seam === false
          ? undefined
          : {
              limits: {
                maxItems: null,
                maxBytes: null,
                customIdPattern: null,
                completionWindowMs: 86_400_000,
                textOnly: spec.textOnly === true,
              },
              submit: (input: BatchSubmitInput) => {
                log.push('create');
                submitted.push({ provider: config.providerId, input });
                return Promise.resolve({
                  upstreamId: 'up-1',
                  status: 'validating',
                  completionWindowMs: 86_400_000,
                  resultsExpireAt: null,
                });
              },
            },
    };
  };
  const svc = new BatchService(
    db as never,
    { enabled: true, maxItems: 50, maxBodyBytes: 1_000_000, windowMarginMs: 3_600_000 } as never,
    { key: 'k', mode: 'selfhosted' } as unknown as BatchRuntime,
    factory as never,
    pricing as never,
    budgets as never,
    {} as never,
  );
  Object.assign(svc, {
    builder: {
      buildConfig: (_p: unknown, provider: { id: string }) =>
        Promise.resolve({ kind: 'local', providerId: provider.id }),
    },
  });
  return { svc, log, claims, submitted };
}

const WALK = { attemptDeadlineMs: 10_800_000, turnTotalMs: 86_400_000, hopMinRemainingMs: 900_000 };

const claimFor = (walk: typeof WALK = WALK) => ({
  bridgeKey: 'a'.repeat(64),
  bridgeSlot: 0,
  requestedMaxTokens: 40,
  walk,
  limits: {
    maxOpenPerAgent: 16,
    maxResubmits: 3,
    resubmitWindowMs: 3_600_000,
    identicalSlots: 4,
    retryAfterS: 10,
  },
  drainHintTailMs: 87_300_000,
  retryAfterS: 10,
  turnEnd: {
    record: () => Promise.resolve(),
    announce: () => undefined,
    count: () => undefined,
  },
  onInserted: () => undefined,
  onCommitted: () => undefined,
  onDiscarded: () => undefined,
});

const bridged = (entryPosition: number) => ({
  ...input({ modelField: 'night', request: ir({ model: 'night' }) }),
  entryPosition,
});

describe("a bridged claim's deadline (add-bridge-fallback D8)", () => {
  const claimedDeadline = async (
    entryPosition: number,
    walk: typeof WALK = WALK,
  ): Promise<{ afterMs: number; entryPosition: unknown }> => {
    const r = walkRig({
      providers: { a: {}, b: {} },
      chain: [
        ['a', 0],
        ['b', 2],
      ],
    });
    const before = Date.now();
    await r.svc.submitOne(PRINCIPAL, AGENT, bridged(entryPosition), { claim: claimFor(walk) });
    const claim = r.claims[0] as { deadlineAt: Date; entryPosition: number };
    return {
      afterMs: claim.deadlineAt.getTime() - before,
      entryPosition: claim.entryPosition,
    };
  };
  const within = (afterMs: number, expected: number): void => {
    expect(afterMs).toBeGreaterThanOrEqual(expected - 5);
    expect(afterMs).toBeLessThan(expected + 5_000);
  };

  it("a non-final attempt gets the tier's per-attempt deadline, capped at the turn's", async () => {
    const first = await claimedDeadline(0);
    expect(first.entryPosition).toBe(0);
    within(first.afterMs, WALK.attemptDeadlineMs);
    within((await claimedDeadline(0, { ...WALK, turnTotalMs: 3_600_000 })).afterMs, 3_600_000);
  });

  it("the final entry's attempt runs until the turn's deadline", async () => {
    const last = await claimedDeadline(2);
    expect(last.entryPosition).toBe(2);
    within(last.afterMs, WALK.turnTotalMs);
  });
});

describe('an attempt is submitted to the reserved entry asked for (add-bridge-fallback D2)', () => {
  const two = (): ReturnType<typeof walkRig> =>
    walkRig({
      providers: { a: {}, b: {} },
      chain: [
        ['a', 0],
        ['b', 3],
      ],
    });

  it('passes the position to the resolver: the job, the create and the claim are that entry', async () => {
    const r = two();
    await r.svc.submitOne(PRINCIPAL, AGENT, bridged(3), { claim: claimFor() });
    expect(r.submitted.map((s) => [s.provider, s.input.model])).toEqual([['b', 'x-b']]);
    const claim = r.claims[0] as { job: { providerId: string }; entryPosition: number };
    expect(claim.job.providerId).toBe('b');
    expect(claim.entryPosition).toBe(3);
  });

  it('refuses a position the chain no longer holds, and a tier name an owned model has come to answer to, before any row', async () => {
    const gone = two();
    const err = await refusal(
      gone.svc.submitOne(PRINCIPAL, AGENT, bridged(1), { claim: claimFor() }),
    );
    expect(err.code).toBe('unresolved_target');
    const collided = walkRig({ providers: { a: {} }, chain: [['a', 0]], collision: true });
    const hit = await refusal(
      collided.svc.submitOne(PRINCIPAL, AGENT, bridged(0), { claim: claimFor() }),
    );
    expect(hit.code).toBe('unresolved_target');
    expect([gone.log, collided.log]).toEqual([[], []]);
  });

  it('POST /v1/batches never passes a position: it submits the first reserved entry, and never promotes past one without a batch API', async () => {
    const wire = Buffer.from(
      JSON.stringify({
        endpoint: '/v1/chat/completions',
        model: 'night',
        requests: [
          { custom_id: 'c1', body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 } },
        ],
      }),
    );
    const submit = (r: ReturnType<typeof walkRig>) =>
      r.svc.submit(PRINCIPAL, AGENT, Readable.from([wire]), { setProtocol: () => undefined });
    const r = walkRig({
      providers: { a: {}, b: {} },
      chain: [
        ['b', 2],
        ['a', 1],
      ],
    });
    await submit(r);
    expect(r.submitted.map((s) => s.provider)).toEqual(['a']);
    const seamless = walkRig({
      providers: { a: { seam: false }, b: {} },
      chain: [
        ['a', 0],
        ['b', 1],
      ],
    });
    expect((await refusal(submit(seamless))).code).toBe('batch_not_supported');
    expect(seamless.log).toEqual([]);
  });
});

describe('preflight and preflightEntries (add-bridge-fallback D2)', () => {
  const IMAGE = getAdapter('openai').requestIn({
    model: 'night',
    messages: [
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'https://example.test/a.png' } }],
      },
    ],
  });
  const NO_CAP = ir({ model: 'night', params: {} });
  const walk = (over: Partial<PreflightWalk> = {}): PreflightWalk => ({
    agentId: AGENT,
    modelField: 'night',
    request: ir({ model: 'night' }),
    chars: 400,
    positions: [0],
    firstAttempt: true,
    ...over,
  });
  const reasonOf = async (
    opts: WalkRigOptions,
    over: Partial<PreflightWalk> = {},
  ): Promise<{ reason: string | null; position: number | null; log: string[] }> => {
    const r = walkRig(opts);
    const out = await r.svc.preflightEntries(PRINCIPAL, walk(over));
    return 'position' in out
      ? { reason: null, position: out.position, log: r.log }
      : { reason: out.refusal?.reason ?? null, position: null, log: r.log };
  };

  it.each<[string, ProviderFake, boolean, NormalizedRequest | undefined, string]>([
    ['a provider with no batch seam', { seam: false }, false, undefined, 'no_seam'],
    ['an image on a text-only batch API', { textOnly: true }, false, IMAGE, 'text_only'],
    ['max tokens above the catalog cap', { cap: 10 }, false, undefined, 'max_tokens'],
    ['no batch rate under a block budget', { rate: false }, true, undefined, 'unbounded'],
    ['no max tokens and no cap under a block budget', { cap: null }, true, NO_CAP, 'unbounded'],
  ])('reports %s, by reads alone', async (_label, a, block, request, reason) => {
    const out = await reasonOf(
      { providers: { a }, chain: [['a', 0]], block },
      request === undefined ? {} : { request },
    );
    expect(out).toEqual({ reason, position: null, log: [] });
  });

  it('serves an unbounded entry under no block budget, and fails closed when enforcement cannot be read', async () => {
    expect(
      (await reasonOf({ providers: { a: { rate: false } }, chain: [['a', 0]] })).position,
    ).toBe(0);
    const r = walkRig({ providers: { a: { rate: false } }, chain: [['a', 0]], budgetFault: true });
    expect((await refusal(r.svc.preflightEntries(PRINCIPAL, walk()))).code).toBe(
      'budget_enforcement_unavailable',
    );
    // A bounded entry never asks.
    expect(
      (await reasonOf({ providers: { a: {} }, chain: [['a', 0]], budgetFault: true })).position,
    ).toBe(0);
  });

  it('starts on the first serviceable entry in walk order', async () => {
    const out = await reasonOf(
      {
        providers: { a: { seam: false }, b: {} },
        chain: [
          ['a', 0],
          ['b', 2],
        ],
      },
      { positions: [0, 2] },
    );
    expect(out).toEqual({ reason: null, position: 2, log: [] });
  });

  it("answers the FIRST entry's own refusal when none can serve, exactly as a one-entry tier does", async () => {
    const providers = { a: { textOnly: true }, b: { seam: false } };
    const both = await reasonOf(
      {
        providers,
        chain: [
          ['a', 0],
          ['b', 1],
        ],
      },
      { positions: [0, 1], request: IMAGE },
    );
    const alone = await reasonOf({ providers, chain: [['a', 0]] }, { request: IMAGE });
    expect(both).toEqual(alone);
    expect(both.reason).toBe('text_only');
    expect(both.log).toEqual([]);
  });

  it('throws the route refusal of a batch-priced twin at the FIRST reserved entry of a first attempt, and passes one over anywhere else', async () => {
    const twinFirst: WalkRigOptions = {
      providers: { a: { twin: true }, b: {} },
      chain: [
        ['a', 0],
        ['b', 1],
      ],
    };
    const r = walkRig(twinFirst);
    const err = await refusal(r.svc.preflightEntries(PRINCIPAL, walk({ positions: [0, 1] })));
    expect(err.code).toBe('batch_only_model');
    // At a hop every candidate is a later entry of the walk.
    expect((await reasonOf(twinFirst, { positions: [0, 1], firstAttempt: false })).position).toBe(
      1,
    );
    expect(
      (
        await reasonOf(
          {
            providers: { a: { seam: false }, b: { twin: true }, c: {} },
            chain: [
              ['a', 0],
              ['b', 1],
              ['c', 2],
            ],
          },
          { positions: [0, 1, 2] },
        )
      ).position,
    ).toBe(2);
  });

  it('answers no refusal for no position to try', async () => {
    expect(await reasonOf({ providers: { a: {} }, chain: [['a', 0]] }, { positions: [] })).toEqual({
      reason: null,
      position: null,
      log: [],
    });
  });
});
