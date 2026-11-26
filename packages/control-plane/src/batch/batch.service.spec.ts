// prepare-bridge-seams task 8.2: `BatchService.submitOne` — one translated request submitted
// as a one-item batch — against fakes for the persistence port, the pricing, the budgets and
// the adapter factory. The IR handed to the adapter is the one thing the e2e cannot see (the
// adapters force `stream: false` on the wire themselves), so it is pinned here.
import 'reflect-metadata';
import {
  CallCancelledError,
  ProviderError,
  type BatchSubmitInput,
  type CallContext,
  type NormalizedRequest,
} from '@polyrouter/data-plane';
import { ProxyError } from '../proxy/proxy-errors';
import { TEXT_ONLY_RULE } from './batch-ingress';
import type { BatchConfig, BatchRuntime } from './batch.config';
import { BatchService, type SubmitOneInput } from './batch.service';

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
