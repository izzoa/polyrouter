// prepare-bridge-seams task 8.2: `BatchService.submitOne` — one translated request submitted
// as a one-item batch — against fakes for the persistence port, the pricing, the budgets and
// the adapter factory. The IR handed to the adapter is the one thing the e2e cannot see (the
// adapters force `stream: false` on the wire themselves), so it is pinned here.
import 'reflect-metadata';
import { Readable } from 'node:stream';
import { Logger } from '@nestjs/common';
import {
  BatchCancelRefusedError,
  CallCancelledError,
  ProviderError,
  ANTHROPIC_ADMISSION_PROFILE,
  OPENAI_ADMISSION_PROFILE,
  getAdapter,
  type BatchAdapter,
  type BatchAdmissionProfile,
  type BatchSubmitInput,
  type CallContext,
  type NormalizedRequest,
} from '@polyrouter/data-plane';
import { DOCUMENTED_1H_WRITE_RULE } from '@polyrouter/shared';
import { userPrincipal, type BatchJobInsertInput } from '@polyrouter/shared/server';
import {
  type AdmissionHold,
  type AdmitInput,
  type AdmitResult,
  BatchAdmission,
  type CountedCallRef,
  type ReleaseMode,
} from '../admission/batch-admission.service';
import { batchAdmissionConfigSchema, resolveAdmissionRuntime } from '../admission/admission.config';
import { keysOf } from '../admission/admission.rules';
import { BudgetEnforcementUnavailableError } from '../budgets/budget-service';
import { AdapterBuildError, type AdapterBuildFailure } from '../providers/adapter-builder';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { PricingService } from '../pricing/pricing.service';
import { ProxyError, bridgeError } from '../proxy/proxy-errors';
import { TEXT_ONLY_RULE } from './batch-ingress';
import * as cacheStep from './bridge-cache-step';
import type { BatchConfig, BatchRuntime } from './batch.config';
import type { BatchUpstreamRuntime } from './upstream.config';
import {
  BatchService,
  type BridgeCacheInputs,
  type PreflightWalk,
  type SubmitOneInput,
} from './batch.service';

const PRINCIPAL = { userId: 'u-1', orgId: null } as never;
const AGENT = 'agent-1';

interface BatchLimitsFake {
  /** The seam's static admission profile, handed to the gate verbatim. */
  admission: unknown;
  maxItems: number | null;
  maxBytes: number | null;
  customIdPattern: RegExp | null;
  completionWindowMs: number;
  textOnly: boolean;
  cacheLevers: { ttl: boolean; cacheKey: boolean };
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

/** What a seam's `limits.admission` is in these specs: opaque to the service, which only passes it on. */
const SEAM_PROFILE = Object.freeze({ family: 'openai', dimensions: [], countsEveryCall: false });

/** What the fake gate answers the next `admit` with. */
type AdmitScript =
  | 'admit'
  | 'inert'
  | { readonly refuse: string; readonly retryAfterS: number }
  | { readonly throws: Error };

interface FakeGate {
  readonly admission: BatchAdmission;
  /** Every `admit` input, in order. */
  readonly calls: AdmitInput[];
  /** Every release of a hold, in order (a second release of the same hold is recorded too). */
  readonly releases: { readonly jobId: string; readonly mode: ReleaseMode }[];
  /** Every seam the service composed the call counter over (task 9.5), with the ref it named. It is
   * kept out of the shared event log on purpose: composing a seam writes nothing and is not a step
   * of a submission, so the order assertions of 9.2 stay exactly what they were. */
  readonly composed: { readonly ref: CountedCallRef; readonly handed: BatchAdapter }[];
  /** Every call made through a composed seam, by the seam's own method name. */
  readonly noted: string[];
}

/** A gate whose answer is scripted and whose every call is recorded, into `log` as well when given. */
function fakeGate(
  script: AdmitScript = 'admit',
  log: string[] = [],
  releaseError?: Error,
): FakeGate {
  const calls: AdmitInput[] = [];
  const releases: FakeGate['releases'][number][] = [];
  const composed: FakeGate['composed'][number][] = [];
  const noted: string[] = [];
  const admission = {
    // The real gate returns the same seam when it counts nothing and a wrapper that notes each
    // call after the create otherwise; this one always wraps, so the composition is visible.
    countCalls: (batch: BatchAdapter, ref: CountedCallRef): BatchAdapter => {
      composed.push({ ref: { ...ref }, handed: batch });
      return {
        ...batch,
        status: (id, ctx) => {
          noted.push('status');
          return batch.status(id, ctx);
        },
        results: (id, ctx) => {
          noted.push('results');
          return batch.results(id, ctx);
        },
        list: (ctx) => {
          noted.push('list');
          return batch.list(ctx);
        },
        cancel: (id, ctx) => {
          noted.push('cancel');
          return batch.cancel(id, ctx);
        },
      };
    },
    admit: (input: AdmitInput): Promise<AdmitResult> => {
      log.push('admit');
      calls.push(input);
      if (typeof script === 'object' && 'throws' in script) return Promise.reject(script.throws);
      if (typeof script === 'object') {
        return Promise.resolve({
          kind: 'refused',
          dimension: script.refuse as never,
          retryAfterS: script.retryAfterS,
        });
      }
      const hold: AdmissionHold = {
        jobId: input.jobId,
        inert: script === 'inert',
        release: (mode) => {
          log.push(`release:${mode}`);
          releases.push({ jobId: input.jobId, mode });
          return releaseError === undefined ? Promise.resolve() : Promise.reject(releaseError);
        },
      };
      return Promise.resolve({ kind: 'admitted', hold });
    },
  } as unknown as BatchAdmission;
  return { admission, calls, releases, composed, noted };
}

function rig(
  over: {
    enabled?: boolean;
    limits?: Partial<BatchLimitsFake>;
    seam?: boolean;
    createError?: Error;
    reserve?: 'reserved' | 'rejected' | 'no_block_budget';
    catalogMaxOutputTokens?: number | null;
    maxBodyBytes?: number;
    /** Overrides on the resolved batch snapshot. */
    price?: Record<string, unknown>;
    /** The upstream retention runtime the service is built with (absent: built without it). */
    upstream?: BatchUpstreamRuntime;
    /** The metrics registry the service is built with (absent: built without it). */
    metrics?: ProxyMetrics;
    /** More methods on the batch seam, beside `limits` and `submit`. */
    seamExtra?: Record<string, unknown>;
    /** The admission gate the service is built with (absent: built without it). */
    admission?: BatchAdmission;
    /** A shared event log, so a fake gate's calls interleave with the service's own. */
    log?: string[];
    /** The job-row insert rejects with this. */
    insertError?: Error;
    /** Recording the failed row rejects with this. */
    failError?: Error;
    /** An applicable `block` budget exists. */
    block?: boolean;
    /** Budget enforcement cannot be read (fail-closed): the reservation and the lookup reject. */
    fault?: boolean;
    /** The tenant's routing rules, and the mode of the `default` tier's one entry. */
    rules?: unknown[];
    entryMode?: 'any' | 'batch';
  } = {},
): Rig {
  const log: string[] = over.log ?? [];
  const inserted: Record<string, unknown>[] = [];
  const creates: Rig['creates'] = [];
  let loads = 0;
  const cfg = {
    enabled: over.enabled ?? true,
    maxItems: 50,
    maxBodyBytes: over.maxBodyBytes ?? 1_000_000,
  };
  const limits: BatchLimitsFake = {
    admission: SEAM_PROFILE,
    maxItems: null,
    maxBytes: null,
    customIdPattern: null,
    completionWindowMs: 86_400_000,
    textOnly: false,
    cacheLevers: { ttl: false, cacheKey: false },
    ...over.limits,
  };
  const models = [
    model('m-gpt', 'gpt-4o'),
    model('m-twin', 'gpt-4o:batch', 'batch'),
    model('m-other', 'gpt-4o-mini'),
  ];
  const provider = {
    id: 'prov',
    name: 'openai-test',
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:1/or',
    firstByteTimeoutMs: null,
    idleTimeoutMs: null,
  };
  const batch = {
    ...over.seamExtra,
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
    routingRules: { list: () => Promise.resolve(over.rules ?? []) },
    models: { listForPrincipal: () => Promise.resolve(models) },
    routingEntries: {
      listForTier: () =>
        Promise.resolve([{ modelId: 'm-other', position: 0, mode: over.entryMode ?? 'any' }]),
    },
    providers: { findById: () => Promise.resolve(provider) },
    batchJobs: {
      insert: (_p: unknown, values: Record<string, unknown>) => {
        log.push('insert');
        if (over.insertError !== undefined) return Promise.reject(over.insertError);
        inserted.push(values);
        return Promise.resolve({ ...values, submittedAt: new Date(), status: 'submitting' });
      },
      discard: () => {
        log.push('discard');
        return Promise.resolve();
      },
      fail: () => {
        log.push('fail');
        if (over.failError !== undefined) return Promise.reject(over.failError);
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
          cacheWrite1hBasis: null,
          isFree: false,
          source: 'catalog',
          ...over.price,
        },
        maxOutputTokens:
          over.catalogMaxOutputTokens === undefined ? 1000 : over.catalogMaxOutputTokens,
      }),
  };
  const reserve = over.reserve ?? 'reserved';
  const budgets = {
    reserveForBatch: () => {
      log.push('reserve');
      if (over.fault === true) return Promise.reject(new BudgetEnforcementUnavailableError());
      return Promise.resolve(
        reserve === 'rejected'
          ? {
              outcome: 'rejected',
              hit: { budget: { name: 'cap' }, resetAt: new Date('2030-01-01T00:00:00Z') },
            }
          : { outcome: reserve },
      );
    },
    hasBlockBudget: () =>
      over.fault === true
        ? Promise.reject(new BudgetEnforcementUnavailableError())
        : Promise.resolve(over.block === true),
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
    undefined,
    over.upstream,
    over.metrics,
    over.admission,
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

  // add-reasoning-effort-mapping: the one `batch.submit` maps each item's effort for the target.
  describe('reasoning effort mapping at the submit seam', () => {
    const scrape = async (m: ProxyMetrics): Promise<string[]> =>
      (await m.metricsText())
        .split('\n')
        .filter((l) => l.startsWith('polyrouter_reasoning_effort_total{'));

    it('passes an OpenAI-sourced effort to an OpenAI-family target and counts it once', async () => {
      const metrics = new ProxyMetrics();
      const r = rig({ metrics });
      const request = ir({ reasoning: { protocol: 'openai', effort: 'high' } });
      await r.svc.submitOne(PRINCIPAL, AGENT, input({ request }));
      expect(r.creates[0]!.input.items[0]!.request.reasoning).toEqual({
        protocol: 'openai',
        effort: 'high',
      });
      expect(await scrape(metrics)).toEqual([
        'polyrouter_reasoning_effort_total{outcome="passed"} 1',
      ]);
    });

    it('drops an Anthropic-sourced effort for an OpenAI-family target of unknown levels', async () => {
      const metrics = new ProxyMetrics();
      const r = rig({ metrics });
      const request = ir({ outputConfig: { protocol: 'anthropic', value: { effort: 'high' } } });
      const before = structuredClone(request);
      await r.svc.submitOne(PRINCIPAL, AGENT, input({ request }));
      const sent = r.creates[0]!.input.items[0]!.request;
      expect(sent.outputConfig).toBeUndefined();
      expect(sent.reasoning).toBeUndefined();
      expect(request).toStrictEqual(before); // the caller's request is never mutated
      expect(await scrape(metrics)).toEqual([
        'polyrouter_reasoning_effort_total{outcome="dropped_unknown"} 1',
      ]);
    });

    it('an item with no effort leaves the request and the series untouched', async () => {
      const metrics = new ProxyMetrics();
      const r = rig({ metrics });
      await r.svc.submitOne(PRINCIPAL, AGENT, input());
      const sent = r.creates[0]!.input.items[0]!.request;
      expect(sent.reasoning).toBeUndefined();
      expect(sent.outputConfig).toBeUndefined();
      expect(await scrape(metrics)).toEqual([]);
    });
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

    // add-tier-aliases: a bridged attempt names a position of a TIER, so the guard reads an
    // alias through the same rule.
    it('a bridged entry position is refused for an alias that is not a tier', async () => {
      const remap = (headerValue: string, target: string) => ({
        id: `r-${headerValue}`,
        matchType: 'header',
        headerName: 'x-polyrouter-tier',
        headerValue,
        target,
        priority: 0,
        createdAt: new Date(0),
      });
      const r = rig({
        entryMode: 'batch',
        rules: [
          remap('to-model', 'model:m-gpt'),
          remap('to-tier', 'tier:default'),
          remap('to-gone', 'tier:gone'),
        ],
      });
      const walk = (modelField: string) =>
        r.svc.preflightEntries(PRINCIPAL, {
          agentId: AGENT,
          modelField,
          request: ir(),
          chars: 400,
          positions: [0],
          firstAttempt: false,
        });
      for (const field of ['to-model', 'to-gone']) {
        await expect(walk(field)).resolves.toMatchObject({
          refusal: { reason: 'unroutable', error: { code: 'unresolved_target' } },
        });
      }
      await expect(walk('to-tier')).resolves.toEqual({ position: 0 });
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
  /** Overrides on this provider's resolved batch snapshot. */
  readonly price?: Record<string, unknown>;
  /** This provider's resolved SYNCHRONOUS snapshot; unknown by default. */
  readonly sync?: Record<string, unknown>;
  /** The seam's declared cache levers; none by default. */
  readonly levers?: { readonly ttl: boolean; readonly cacheKey: boolean };
  /** The provider row's wire protocol; OpenAI-compatible by default. */
  readonly protocol?: string;
  /** Why no adapter can be built for this provider. */
  readonly build?: AdapterBuildFailure | 'unresolvable';
  /** The provider row's kind; `local` by default. */
  readonly kind?: string;
  /** The provider row's billing mode (stop-pricing-subscriptions D13); `per_token` by default. */
  readonly billingMode?: string;
  /** The model's own price pair, as a `custom` or `local` provider's model carries one. */
  readonly own?: { readonly input: number; readonly output: number };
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
  /** The upstream retention runtime the service is built with (absent: built without it). */
  readonly upstream?: BatchUpstreamRuntime;
  /** The admission gate the service is built with (absent: built without it). */
  readonly admission?: BatchAdmission;
  /** A shared event log, so a fake gate's calls interleave with the service's own. */
  readonly log?: string[];
  /** What the claim answers instead of the new row: a value (lost, refused) or a throw. */
  readonly claimAnswer?: unknown;
  readonly claimError?: Error;
  /** What the hop answers instead of the new row: a value (lost, refused) or a throw. */
  readonly hopAnswer?: unknown;
  readonly hopError?: Error;
  /** A REAL pricing service in place of the fake one, so the resolver itself prices the job. */
  readonly pricing?: Pick<PricingService, 'resolveBatchPricing'>;
}

function walkRig(opts: WalkRigOptions) {
  const log: string[] = opts.log ?? [];
  const claims: Record<string, unknown>[] = [];
  const hops: Record<string, unknown>[] = [];
  const inserted: Record<string, unknown>[] = [];
  const submitted: Array<{ provider: string; input: BatchSubmitInput }> = [];
  const models = Object.entries(opts.providers).map(([p, spec]) =>
    spec.twin === true
      ? { ...model(`m-${p}`, `x-${p}:batch`, 'batch'), providerId: p }
      : {
          ...model(`m-${p}`, `x-${p}`),
          providerId: p,
          ...(spec.own !== undefined
            ? { inputPricePer1m: spec.own.input, outputPricePer1m: spec.own.output }
            : {}),
        },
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
          kind: specOf(id).kind ?? 'local',
          billingMode: specOf(id).billingMode ?? 'per_token',
          protocol: specOf(id).protocol ?? 'openai_compatible',
          baseUrl: `http://127.0.0.1:1/${id}`,
          firstByteTimeoutMs: null,
          idleTimeoutMs: null,
        }),
    },
    bridge: {
      claim: (_p: unknown, input: { job: Record<string, unknown> }) => {
        log.push('claim');
        claims.push(input as unknown as Record<string, unknown>);
        if (opts.claimError !== undefined) return Promise.reject(opts.claimError);
        if (opts.claimAnswer !== undefined) return Promise.resolve(opts.claimAnswer);
        return Promise.resolve({ row: { ...input.job, submittedAt: new Date() } });
      },
      hop: (_p: unknown, input: { job: Record<string, unknown> }) => {
        log.push('hop');
        hops.push(input as unknown as Record<string, unknown>);
        if (opts.hopError !== undefined) return Promise.reject(opts.hopError);
        if (opts.hopAnswer !== undefined) return Promise.resolve(opts.hopAnswer);
        return Promise.resolve({ row: { ...input.job, submittedAt: new Date() } });
      },
    },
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
      update: (_p: unknown, id: string, patch: Record<string, unknown>) => {
        log.push('update');
        return Promise.resolve({ id, ...patch });
      },
    },
  };
  const pricing = opts.pricing ?? {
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
                cacheWrite1hBasis: null,
                isFree: false,
                source: 'catalog',
                ...spec.price,
              },
        syncSnapshot: spec.sync ?? null,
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
                admission: SEAM_PROFILE,
                maxItems: null,
                maxBytes: null,
                customIdPattern: null,
                completionWindowMs: 86_400_000,
                textOnly: spec.textOnly === true,
                cacheLevers: spec.levers ?? { ttl: false, cacheKey: false },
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
    undefined,
    opts.upstream,
    undefined,
    opts.admission,
  );
  Object.assign(svc, {
    builder: {
      buildConfig: (_p: unknown, provider: { id: string }) => {
        const fault = specOf(provider.id).build;
        if (fault === undefined) return Promise.resolve({ kind: 'local', providerId: provider.id });
        const unresolvable = fault === 'unresolvable';
        return Promise.reject(
          new AdapterBuildError(unresolvable ? 'address_rejected' : fault, `fixed ${fault}`, {
            unresolvable,
          }),
        );
      },
    },
  });
  return { svc, log, claims, hops, inserted, submitted };
}

const WALK = { attemptDeadlineMs: 10_800_000, turnTotalMs: 86_400_000, hopMinRemainingMs: 900_000 };

/** A tier on the default cache lifetime, with no cache key and no beta header configured. */
const keepCache = (over: Partial<BridgeCacheInputs> = {}): BridgeCacheInputs => ({
  ttl: 'keep',
  cacheKey: null,
  betaHeaders: [],
  onOutcome: () => undefined,
  requestKeep: false,
  ...over,
});

const claimFor = (walk: typeof WALK = WALK, cache: BridgeCacheInputs = keepCache()) => ({
  bridgeKey: 'a'.repeat(64),
  bridgeSlot: 0,
  requestedMaxTokens: 40,
  walk,
  cache,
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

describe("a job's 1-hour write rate keeps its provenance (add-bridge-cache-policy D7)", () => {
  const COMPUTED = { cacheWrite1hPricePer1m: 4, cacheWrite1hBasis: 'documented_rule' };
  const SOURCED = { cacheWrite1hPricePer1m: 3, cacheWrite1hBasis: null };
  const labelled = {
    cacheWrite1hPriceSnapshot: 4,
    cacheWrite1hBasis: 'documented_rule',
    cacheWrite1hBasisUrl: DOCUMENTED_1H_WRITE_RULE.url,
  };
  const unlabelled = (rate: number | null) => ({
    cacheWrite1hPriceSnapshot: rate,
    cacheWrite1hBasis: null,
    cacheWrite1hBasisUrl: null,
  });

  it('records a computed rate with its basis and the documenting page', async () => {
    const r = rig({ price: COMPUTED });
    await r.svc.submitOne(PRINCIPAL, AGENT, input());
    expect(r.inserted[0]).toMatchObject(labelled);
    expect(DOCUMENTED_1H_WRITE_RULE.url).toBe(
      'https://platform.claude.com/docs/en/about-claude/pricing',
    );
  });

  it('records a sourced rate, and an unknown one, with no basis and no URL', async () => {
    const sourced = rig({ price: SOURCED });
    await sourced.svc.submitOne(PRINCIPAL, AGENT, input());
    expect(sourced.inserted[0]).toMatchObject(unlabelled(3));
    const unknown = rig();
    await unknown.svc.submitOne(PRINCIPAL, AGENT, input());
    expect(unknown.inserted[0]).toMatchObject(unlabelled(null));
  });

  it('a sourced figure published later reaches the next job only; the earlier one keeps its own', async () => {
    const price: Record<string, unknown> = { ...COMPUTED };
    const r = rig({ price });
    await r.svc.submitOne(PRINCIPAL, AGENT, input());
    Object.assign(price, SOURCED);
    await r.svc.submitOne(PRINCIPAL, AGENT, input());
    expect(r.inserted[0]).toMatchObject(labelled);
    expect(r.inserted[1]).toMatchObject(unlabelled(3));
  });

  it("a claim and its hop each record their own entry's rate and provenance", async () => {
    const r = walkRig({
      providers: { a: { price: COMPUTED }, b: { price: SOURCED } },
      chain: [
        ['a', 0],
        ['b', 2],
      ],
    });
    await r.svc.submitOne(PRINCIPAL, AGENT, bridged(0), { claim: claimFor() });
    const {
      bridgeKey: _k,
      bridgeSlot: _s,
      requestedMaxTokens: _m,
      limits: _l,
      ...attempt
    } = claimFor();
    await r.svc.submitOne(PRINCIPAL, AGENT, bridged(2), {
      hop: {
        ...attempt,
        previousJobId: 'job-previous',
        turnId: 'job-previous',
        turnStart: new Date(),
        identicalSlots: 4,
      },
    });
    expect((r.claims[0] as { job: unknown }).job).toMatchObject(labelled);
    expect((r.hops[0] as { job: unknown }).job).toMatchObject(unlabelled(3));
  });
});

describe('a job snapshots the synchronous price beside its batch rates (add-bridge-dashboard D4)', () => {
  const SYNC = {
    inputPricePer1m: 4,
    outputPricePer1m: 16,
    cacheReadPricePer1m: 0.4,
    cacheWritePricePer1m: 5,
    cacheWrite1hPricePer1m: null,
    source: 'manual',
  };
  const COPIED = {
    syncInputPriceSnapshot: 4,
    syncOutputPriceSnapshot: 16,
    syncCacheReadPriceSnapshot: 0.4,
    syncCacheWritePriceSnapshot: 5,
    syncCacheWrite1hPriceSnapshot: null,
    syncPriceSource: 'manual',
  };
  const syncOf = (values: unknown) =>
    Object.fromEntries(
      Object.entries(values as Record<string, unknown>).filter(([key]) => key.startsWith('sync')),
    );
  const wire = Buffer.from(
    JSON.stringify({
      endpoint: '/v1/chat/completions',
      model: 'night',
      requests: [
        { custom_id: 'c1', body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 } },
      ],
    }),
  );

  /** One job of each kind the shared path serves: `POST /v1/batches`, a plain `submitOne`, a
   * bridged claim and a hop. */
  async function everyPath(
    entry: ProviderFake,
    pricing?: WalkRigOptions['pricing'],
  ): Promise<unknown[]> {
    const r = walkRig({
      providers: { a: entry, b: entry },
      chain: [
        ['a', 0],
        ['b', 2],
      ],
      ...(pricing !== undefined ? { pricing } : {}),
    });
    await r.svc.submit(PRINCIPAL, AGENT, Readable.from([wire]), { setProtocol: () => undefined });
    await r.svc.submitOne(PRINCIPAL, AGENT, input({ modelField: 'night' }));
    await r.svc.submitOne(PRINCIPAL, AGENT, bridged(0), { claim: claimFor() });
    const {
      bridgeKey: _k,
      bridgeSlot: _s,
      requestedMaxTokens: _m,
      limits: _l,
      ...attempt
    } = claimFor();
    await r.svc.submitOne(PRINCIPAL, AGENT, bridged(2), {
      hop: {
        ...attempt,
        previousJobId: 'job-previous',
        turnId: 'job-previous',
        turnStart: new Date(),
        identicalSlots: 4,
      },
    });
    return [
      ...r.inserted,
      (r.claims[0] as { job: unknown }).job,
      (r.hops[0] as { job: unknown }).job,
    ];
  }

  it('copies the six fields for every path, identically for the same model', async () => {
    const jobs = await everyPath({ sync: SYNC });
    expect(jobs).toHaveLength(4);
    for (const job of jobs) expect(syncOf(job)).toStrictEqual(COPIED);
  });

  it('records an unknown synchronous price as six nulls, whatever the batch rates are', async () => {
    for (const job of await everyPath({})) {
      expect(job).toMatchObject({ inputPriceSnapshot: 2, outputPriceSnapshot: 8 });
      expect(syncOf(job)).toStrictEqual({
        syncInputPriceSnapshot: null,
        syncOutputPriceSnapshot: null,
        syncCacheReadPriceSnapshot: null,
        syncCacheWritePriceSnapshot: null,
        syncCacheWrite1hPriceSnapshot: null,
        syncPriceSource: null,
      });
    }
  });

  it('leaves the ceiling to the batch rates: the synchronous price reserves nothing', async () => {
    const ceilings = async (entry: ProviderFake) =>
      (await everyPath(entry)).map(
        (job) => (job as { reservedCeilingMicros: number }).reservedCeilingMicros,
      );
    expect(await ceilings({ sync: SYNC })).toEqual(await ceilings({}));
  });

  // stop-pricing-subscriptions task 1.7 (design D13): a `custom` provider's billing mode is the
  // owner's statement about INTERACTIVE use. The batch path never reads it, so a flat-rate or free
  // provider's job can never carry `included` or `provider` (the two `batch_job` CHECKs stay
  // unwidened and would refuse the insert). The REAL pricing service prices these jobs, so the
  // chain from the provider row to the stored columns is the whole thing under test; a custom
  // provider has no batch seam in production, so the fake seam stands in for one on purpose.
  describe('a flat-rate or free custom provider never puts a plan label on its job (D13)', () => {
    const realPricing = (): Pick<PricingService, 'resolveBatchPricing'> =>
      new PricingService(
        { pricing: { priceAt: () => Promise.resolve(null) } } as never,
        {} as never,
        {} as never,
        (() => Promise.reject(new Error('no network in a unit spec'))) as never,
      );
    const PLAN = ['included', 'provider'];
    const labels = (job: unknown): unknown[] => [
      (job as { priceSource: unknown }).priceSource,
      (job as { syncPriceSource: unknown }).syncPriceSource,
    ];

    it.each([['flat_rate'], ['free']])(
      'a %s provider with no price of its own: both snapshots are unknown, never a plan label',
      async (billingMode) => {
        const jobs = await everyPath({ kind: 'custom', billingMode }, realPricing());
        expect(jobs).toHaveLength(4);
        for (const job of jobs) {
          expect(job).toMatchObject({ providerKind: 'custom' });
          expect(labels(job)).toEqual([null, null]);
          expect(syncOf(job)).toStrictEqual({
            syncInputPriceSnapshot: null,
            syncOutputPriceSnapshot: null,
            syncCacheReadPriceSnapshot: null,
            syncCacheWritePriceSnapshot: null,
            syncCacheWrite1hPriceSnapshot: null,
            syncPriceSource: null,
          });
        }
      },
    );

    it.each([['flat_rate'], ['free']])(
      'a %s provider whose model has a price of its own: the synchronous snapshot is that price, labelled model',
      async (billingMode) => {
        const own = { input: 2, output: 8 };
        const jobs = await everyPath({ kind: 'custom', billingMode, own }, realPricing());
        for (const job of jobs) {
          // Batch mode never resolves a model-own price (the batch pair is unknown) and the
          // synchronous one is the owner's explicit number, not the billing mode's zero.
          expect(labels(job)).toEqual([null, 'model']);
          expect(job).toMatchObject({ syncInputPriceSnapshot: 2, syncOutputPriceSnapshot: 8 });
        }
      },
    );

    it('every job of every mode is identical to the per-token one: the setting changes nothing', async () => {
      const wire = (billingMode: string, own?: { input: number; output: number }) =>
        everyPath(
          { kind: 'custom', billingMode, ...(own !== undefined ? { own } : {}) },
          realPricing(),
        );
      for (const own of [undefined, { input: 2, output: 8 }]) {
        const baseline = await wire('per_token', own);
        for (const billingMode of ['flat_rate', 'free']) {
          const jobs = await wire(billingMode, own);
          for (const [i, job] of jobs.entries()) {
            const { id: _a, ...left } = job as Record<string, unknown>;
            const { id: _b, ...right } = baseline[i] as Record<string, unknown>;
            void _a;
            void _b;
            expect(left).toEqual(right);
            expect(labels(job).some((label) => PLAN.includes(label as string))).toBe(false);
          }
        }
      }
    });

    it('the service hands the pricing call the model, the base URL and the KIND only', async () => {
      const calls: unknown[][] = [];
      const spy: Pick<PricingService, 'resolveBatchPricing'> = {
        resolveBatchPricing: (...args: Parameters<PricingService['resolveBatchPricing']>) => {
          calls.push(args);
          return Promise.resolve({ snapshot: null, syncSnapshot: null, maxOutputTokens: null });
        },
      };
      await everyPath({ kind: 'custom', billingMode: 'flat_rate' }, spy);
      expect(calls.length).toBeGreaterThan(0);
      for (const args of calls) {
        // (model, providerBaseUrl, providerKind, at, listedTwin): no sixth argument, and no
        // argument is the billing mode, so a later signature change cannot smuggle it in.
        expect(args).toHaveLength(5);
        expect(args[2]).toBe('custom');
        expect(args).not.toContain('flat_rate');
        for (const arg of args) {
          expect(JSON.stringify(arg) ?? '').not.toContain('flat_rate');
        }
      }
    });
  });

  it('a job insert without the synchronous fields does not compile', () => {
    const rest = {
      id: 'job-1',
      agentId: AGENT,
      providerId: 'prov',
      modelId: 'm-gpt',
      tierAssigned: null,
      endpoint: '/v1/chat/completions',
      protocol: 'openai_compatible',
      providerKind: 'api_key',
      itemCount: 1,
      estimatedInputTokens: 1,
      priceMode: 'batch',
      inputPriceSnapshot: 2,
      outputPriceSnapshot: 8,
      cacheReadPriceSnapshot: null,
      cacheWritePriceSnapshot: null,
      cacheWrite1hPriceSnapshot: null,
      cacheWrite1hBasis: null,
      cacheWrite1hBasisUrl: null,
      priceVersionId: null,
      priceSource: 'bundled',
      reservedCeilingMicros: null,
      completionWindowMs: 86_400_000,
    } satisfies Omit<BatchJobInsertInput, `sync${string}`>;
    // The positive control: the six explicit nulls complete it.
    const complete: BatchJobInsertInput = {
      ...rest,
      syncInputPriceSnapshot: null,
      syncOutputPriceSnapshot: null,
      syncCacheReadPriceSnapshot: null,
      syncCacheWritePriceSnapshot: null,
      syncCacheWrite1hPriceSnapshot: null,
      syncPriceSource: null,
    };
    // @ts-expect-error — required, so a submit path cannot omit the snapshot (an optional field
    // would leave this directive unused, which fails the typecheck).
    const without: BatchJobInsertInput = rest;
    expect(Object.keys(complete)).toHaveLength(Object.keys(without).length + 6);
  });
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

describe('a misconfigured reserved entry (skip-unbuildable-bridge-entries)', () => {
  const SETUP = ['no_base_url', 'no_credential', 'address_rejected'] as const;
  const two = (a: ProviderFake, b: ProviderFake = {}): WalkRigOptions => ({
    providers: { a, b },
    chain: [
      ['a', 0],
      ['b', 1],
    ],
  });
  const walk = (over: Partial<PreflightWalk> = {}): PreflightWalk => ({
    agentId: AGENT,
    modelField: 'night',
    request: ir({ model: 'night' }),
    chars: 400,
    positions: [0, 1],
    firstAttempt: true,
    ...over,
  });

  it.each(SETUP)('passes over an entry with %s, at a first attempt and at a hop', async (build) => {
    for (const firstAttempt of [true, false]) {
      const r = walkRig(two({ build }));
      expect(await r.svc.preflightEntries(PRINCIPAL, walk({ firstAttempt }))).toEqual({
        position: 1,
      });
      expect(r.log).toEqual([]);
    }
  });

  it("answers the first entry's own 503 when no entry can serve, writing nothing", async () => {
    const r = walkRig(two({ build: 'no_credential' }, { seam: false }));
    const out = await r.svc.preflightEntries(PRINCIPAL, walk());
    const first = 'refusal' in out ? out.refusal : null;
    expect(first?.reason).toBe('unbuildable');
    const error = first !== null && 'error' in first ? first.error : undefined;
    expect(error).toMatchObject({ status: 503, message: 'fixed no_credential' });
    expect(r.log).toEqual([]);
  });

  it('never passes over a host that does not resolve', async () => {
    const r = walkRig(two({ build: 'unresolvable' }));
    const err = await refusal(r.svc.preflightEntries(PRINCIPAL, walk()));
    expect(err.status).toBe(503);
    expect(r.log).toEqual([]);
  });

  it('still answers 503 to a submission that names the broken entry', async () => {
    const r = walkRig(two({ build: 'no_credential' }));
    const err = await refusal(
      r.svc.submitOne(PRINCIPAL, AGENT, {
        endpoint: '/v1/chat/completions',
        modelField: 'night',
        request: ir({ model: 'night' }),
        chars: 400,
        customIdFor: (jobId) => jobId,
      }),
    );
    expect(err).toMatchObject({ status: 503, message: 'fixed no_credential' });
    expect(r.log).toEqual([]);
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

// ---------------------------------------------------------------------------------------------
// The cache policy at submission (add-bridge-cache-policy task 9.2, 9.3): a claim and a hop run
// the step on their own candidate, price what they submit, and record its lifetime.
// ---------------------------------------------------------------------------------------------

describe('a bridged attempt goes through the cache policy (add-bridge-cache-policy)', () => {
  /** Batch input 2, output 8, a 1-hour write rate of 4 by the documented rule. */
  const RATED = { cacheWrite1hPricePer1m: 4, cacheWrite1hBasis: 'documented_rule' };
  /** Two seams on ONE wire protocol, differing only in what they declare. */
  const WITH_LEVER: ProviderFake = {
    protocol: 'anthropic_compatible',
    levers: { ttl: true, cacheKey: false },
    price: RATED,
  };
  const WITHOUT_LEVER: ProviderFake = {
    protocol: 'anthropic_compatible',
    levers: { ttl: false, cacheKey: false },
    price: RATED,
  };
  const OPENAI_SEAM: ProviderFake = { levers: { ttl: false, cacheKey: true }, price: RATED };

  const PLAIN = { type: 'ephemeral' } as const;
  const HOUR = { type: 'ephemeral', ttl: '1h' } as const;
  const text = (t: string, cache_control?: object) => ({
    type: 'text',
    text: t,
    ...(cache_control !== undefined ? { cache_control } : {}),
  });

  const freeze = <T>(value: T): T => {
    if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) freeze(child);
    }
    return value;
  };

  const wireBody = (content: readonly object[]) => ({
    model: 'night',
    max_tokens: 40,
    messages: [{ role: 'user', content }],
  });

  const messages = (content: readonly object[] = [text('hi', PLAIN)]): NormalizedRequest =>
    freeze(getAdapter('anthropic').requestIn(wireBody(content)));

  const attempt = (request: NormalizedRequest = messages(), entryPosition = 0) => ({
    ...input({ endpoint: '/v1/messages', modelField: 'night', request, chars: 400 }),
    entryPosition,
  });

  /** Cache inputs that remember what the policy reported. */
  const reporting = (over: Partial<BridgeCacheInputs> = {}) => {
    const outcomes: string[] = [];
    return {
      outcomes,
      cache: keepCache({ ttl: '1h', onOutcome: (o) => outcomes.push(o), ...over }),
    };
  };

  const hopFor = (cache: BridgeCacheInputs) => {
    const {
      bridgeKey: _k,
      bridgeSlot: _s,
      requestedMaxTokens: _m,
      limits: _l,
      ...rest
    } = claimFor(WALK, cache);
    return {
      ...rest,
      previousJobId: 'job-previous',
      turnId: 'job-previous',
      turnStart: new Date(),
      identicalSlots: 4,
    };
  };

  const jobOfInput = (recorded: Record<string, unknown> | undefined) =>
    (recorded as { job: Record<string, unknown> }).job;

  /** The markers' `ttl`s of the one item a create carried, serialized as its wire would be. */
  const itemTtls = (create: BatchSubmitInput): Array<string | null> => {
    const wire = getAdapter('anthropic').requestOut(create.items[0]!.request) as {
      messages: Array<{ content: Array<{ cache_control?: { ttl?: string } }> }>;
    };
    return wire.messages
      .flatMap((m) => m.content)
      .flatMap((b) => (b.cache_control === undefined ? [] : [b.cache_control.ttl ?? null]));
  };

  const two = (a: ProviderFake, b: ProviderFake) =>
    walkRig({
      providers: { a, b },
      chain: [
        ['a', 0],
        ['b', 1],
      ],
    });

  it('reads the seam’s declaration, never the kind or protocol: two seams on one protocol differ', async () => {
    const r = two(WITH_LEVER, WITHOUT_LEVER);
    const first = reporting();
    await r.svc.submitOne(PRINCIPAL, AGENT, attempt(), { claim: claimFor(WALK, first.cache) });
    const second = reporting();
    await r.svc.submitOne(PRINCIPAL, AGENT, attempt(messages(), 1), {
      claim: claimFor(WALK, second.cache),
    });

    expect(first.outcomes).toEqual(['applied']);
    expect(itemTtls(r.submitted[0]!.input)).toEqual(['1h']);
    expect(jobOfInput(r.claims[0]).cacheTtl).toBe('1h');

    expect(second.outcomes).toEqual(['not_offered']);
    expect(itemTtls(r.submitted[1]!.input)).toEqual([null]);
    expect(jobOfInput(r.claims[1]).cacheTtl).toBeNull();
  });

  it('prices the item with its final markers, and changes nothing else about the claim', async () => {
    const r = walkRig({ providers: { a: WITH_LEVER }, chain: [['a', 0]] });
    const request = messages();
    const before = JSON.stringify(request);
    const hour = reporting();
    await r.svc.submitOne(PRINCIPAL, AGENT, attempt(request), {
      claim: claimFor(WALK, hour.cache),
    });
    const keep = reporting({ ttl: 'keep' });
    await r.svc.submitOne(PRINCIPAL, AGENT, attempt(request), {
      claim: claimFor(WALK, keep.cache),
    });

    // 400 chars are 100 input tokens; the output cap of 40 at 8.
    expect(jobOfInput(r.claims[0])).toMatchObject({
      cacheTtl: '1h',
      reservedCeilingMicros: 100 * 4 + 40 * 8,
      estimatedInputTokens: 100,
    });
    expect(jobOfInput(r.claims[1])).toMatchObject({
      cacheTtl: '5m',
      reservedCeilingMicros: 100 * 2 + 40 * 8,
      estimatedInputTokens: 100,
    });
    expect(keep.outcomes).toEqual([]);
    const other = (claim: Record<string, unknown> | undefined) => ({
      requestedMaxTokens: claim?.['requestedMaxTokens'],
      bridgeSlot: claim?.['bridgeSlot'],
      bridgeKey: claim?.['bridgeKey'],
    });
    expect(other(r.claims[0])).toEqual(other(r.claims[1]));
    // The two items differ in the marker's lifetime and in nothing else.
    expect(itemTtls(r.submitted[0]!.input)).toEqual(['1h']);
    expect(itemTtls(r.submitted[1]!.input)).toEqual([null]);
    const stripped = (s: BatchSubmitInput) =>
      JSON.stringify(s.items[0]!.request).replace(',"ttl":"1h"', '');
    expect(stripped(r.submitted[0]!.input)).toBe(stripped(r.submitted[1]!.input));
    expect(JSON.stringify(request)).toBe(before);
  });

  it('degrades with no rate: the client’s markers go through, and its own 1-hour one reserves twice the input', async () => {
    const r = walkRig({
      providers: { a: { ...WITH_LEVER, price: {} } },
      chain: [['a', 0]],
    });
    const hour = reporting();
    await r.svc.submitOne(PRINCIPAL, AGENT, attempt(messages([text('hi', HOUR)])), {
      claim: claimFor(WALK, hour.cache),
    });
    expect(hour.outcomes).toEqual(['degraded_no_rate']);
    expect(itemTtls(r.submitted[0]!.input)).toEqual(['1h']);
    expect(jobOfInput(r.claims[0])).toMatchObject({
      cacheTtl: '1h',
      reservedCeilingMicros: 100 * (2 * 2) + 40 * 8,
      cacheWrite1hPriceSnapshot: null,
      cacheWrite1hBasis: null,
      cacheWrite1hBasisUrl: null,
    });
  });

  it('POST /v1/batches and a plain submitOne never run the step and record no lifetime; a 1-hour item reserves alike', async () => {
    const spy = jest.spyOn(cacheStep, 'runCacheStep');
    try {
      const r = walkRig({ providers: { a: WITH_LEVER }, chain: [['a', 0]] });
      const post = (marker: object) =>
        r.svc.submit(
          PRINCIPAL,
          AGENT,
          Readable.from([
            Buffer.from(
              JSON.stringify({
                endpoint: '/v1/messages',
                model: 'night',
                requests: [
                  {
                    custom_id: 'c1',
                    body: {
                      max_tokens: 40,
                      messages: [{ role: 'user', content: [text('hi', marker)] }],
                    },
                  },
                ],
              }),
            ),
          ]),
          { setProtocol: () => undefined },
        );
      await post(HOUR);
      await post(PLAIN);
      await r.svc.submitOne(PRINCIPAL, AGENT, input({ modelField: 'night', request: messages() }));

      expect(spy).not.toHaveBeenCalled();
      // No configured beta value can reach these creates: there are no cache inputs to carry one.
      for (const s of r.submitted) expect(s.input).not.toHaveProperty('betaHeaders');
      // Sent as written, on a seam whose tier policy is not consulted at all.
      expect(r.submitted.map((s) => itemTtls(s.input))).toEqual([['1h'], [null], [null]]);
      for (const values of r.inserted) expect(values).not.toHaveProperty('cacheTtl');
      const tokens = (i: number) => r.inserted[i]!['estimatedInputTokens'] as number;
      expect(r.inserted[0]!['reservedCeilingMicros']).toBe(tokens(0) * 4 + 40 * 8);
      expect(r.inserted[1]!['reservedCeilingMicros']).toBe(tokens(1) * 2 + 40 * 8);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a claim whose layout the provider would reject before any row, reservation or create', async () => {
    const violating = messages([0, 1, 2, 3, 4].map((i) => text(String(i), PLAIN)));
    const r = walkRig({ providers: { a: WITH_LEVER }, chain: [['a', 0]] });
    const claim = reporting({ ttl: 'keep' });
    const err = await refusal(
      r.svc.submitOne(PRINCIPAL, AGENT, attempt(violating), {
        claim: claimFor(WALK, claim.cache),
      }),
    );
    expect(err.publicMessage).toBe(bridgeError('batch_item_invalid_cache_control').publicMessage);
    expect(err.status).toBe(400);
    expect(claim.outcomes).toEqual(['refused_layout']);
    expect(r.log).toEqual([]);

    // At a hop nothing is refused to a client (the bridge passes the entry over), so the same
    // refusal is raised and not counted.
    const hop = reporting({ ttl: 'keep' });
    const hopped = await refusal(
      r.svc.submitOne(PRINCIPAL, AGENT, attempt(violating), { hop: hopFor(hop.cache) }),
    );
    expect(hopped.publicMessage).toBe(err.publicMessage);
    expect(hop.outcomes).toEqual([]);
    expect(r.log).toEqual([]);
  });

  it('a hop is rewritten on a lever entry like a claim, and records NULL on one with no lever', async () => {
    const toAnthropic = two(OPENAI_SEAM, WITH_LEVER);
    await toAnthropic.svc.submitOne(PRINCIPAL, AGENT, attempt(), {
      claim: claimFor(WALK, reporting().cache),
    });
    const up = reporting();
    await toAnthropic.svc.submitOne(PRINCIPAL, AGENT, attempt(messages(), 1), {
      hop: hopFor(up.cache),
    });
    expect(jobOfInput(toAnthropic.claims[0]).cacheTtl).toBeNull();
    expect(up.outcomes).toEqual(['applied']);
    expect(itemTtls(toAnthropic.submitted[1]!.input)).toEqual(['1h']);
    expect(jobOfInput(toAnthropic.hops[0])).toMatchObject({
      cacheTtl: '1h',
      reservedCeilingMicros: 100 * 4 + 40 * 8,
    });

    const toOpenAi = two(WITH_LEVER, OPENAI_SEAM);
    await toOpenAi.svc.submitOne(PRINCIPAL, AGENT, attempt(), {
      claim: claimFor(WALK, reporting().cache),
    });
    const down = reporting();
    await toOpenAi.svc.submitOne(PRINCIPAL, AGENT, attempt(messages(), 1), {
      hop: hopFor(down.cache),
    });
    expect(jobOfInput(toOpenAi.claims[0]).cacheTtl).toBe('1h');
    expect(down.outcomes).toEqual(['not_offered']);
    expect(itemTtls(toOpenAi.submitted[1]!.input)).toEqual([null]);
    expect(jobOfInput(toOpenAi.hops[0])).toMatchObject({
      cacheTtl: null,
      reservedCeilingMicros: 100 * 2 + 40 * 8,
    });
  });

  it('sets the cache key only on a seam that takes one', async () => {
    const key = `pck_${'a'.repeat(32)}`;
    const r = two(OPENAI_SEAM, WITH_LEVER);
    for (const [position, cacheKey] of [
      [0, key],
      [1, key],
      [0, null],
    ] as const) {
      await r.svc.submitOne(PRINCIPAL, AGENT, attempt(messages(), position), {
        claim: claimFor(WALK, keepCache({ cacheKey })),
      });
    }
    expect(r.submitted.map((s) => s.input.items[0]!.request.promptCacheKey)).toEqual([
      key,
      undefined,
      undefined,
    ]);
  });

  it('sends the configured beta values on a 1-hour bridged create, and on no other', async () => {
    const betaHeaders = ['beta-a', 'beta-b'];
    const r = walkRig({ providers: { a: WITH_LEVER }, chain: [['a', 0]] });
    const claim = (request: NormalizedRequest, over: Partial<BridgeCacheInputs>) =>
      r.svc.submitOne(PRINCIPAL, AGENT, attempt(request), {
        claim: claimFor(WALK, keepCache(over)),
      });
    await claim(messages(), { ttl: '1h', betaHeaders }); // policy-made 1h
    await claim(messages([text('hi', HOUR)]), { ttl: 'keep', betaHeaders }); // the client's 1h
    await claim(messages(), { ttl: 'keep', betaHeaders }); // 5m
    await claim(messages([text('hi')]), { ttl: '1h', betaHeaders }); // no marker
    await claim(messages(), { ttl: '1h', betaHeaders: [] }); // the default
    await r.svc.submitOne(PRINCIPAL, AGENT, attempt(), {
      hop: hopFor(keepCache({ ttl: '1h', betaHeaders })),
    });
    await r.svc.submitOne(
      PRINCIPAL,
      AGENT,
      input({ modelField: 'night', request: messages([text('hi', HOUR)]) }),
    );
    expect(r.submitted.map((s) => s.input.betaHeaders)).toEqual([
      betaHeaders,
      betaHeaders,
      undefined,
      undefined,
      undefined,
      betaHeaders,
      undefined,
    ]);
    expect('betaHeaders' in r.submitted[4]!.input).toBe(false);
  });

  // add-batch-admission-limits task 13.5 (design D17 "Recorded", "Reservation"): a request that
  // declared `x-polyrouter-cache-ttl: keep` reaches the service as `cache.requestKeep`, and what
  // its item carries is what the job records, the ceiling reserves and the series counts.
  describe('a request that kept its own lifetimes (add-batch-admission-limits D17)', () => {
    /** Batch input 2, output 8; a 5-minute write at 3 and a 1-hour write at 5. */
    const PRICED: ProviderFake = {
      ...WITH_LEVER,
      price: { cacheWritePricePer1m: 3, cacheWrite1hPricePer1m: 5, cacheWrite1hBasis: null },
    };
    const claim = (
      r: ReturnType<typeof walkRig>,
      cache: BridgeCacheInputs,
      request: NormalizedRequest = messages(),
    ) => r.svc.submitOne(PRINCIPAL, AGENT, attempt(request), { claim: claimFor(WALK, cache) });
    const hop = (r: ReturnType<typeof walkRig>, cache: BridgeCacheInputs, position = 1) =>
      r.svc.submitOne(PRINCIPAL, AGENT, attempt(messages(), position), { hop: hopFor(cache) });
    /** 400 chars are 100 input tokens; the output cap of 40 at 8. */
    const reserved = (recorded: Record<string, unknown> | undefined) =>
      jobOfInput(recorded)['reservedCeilingMicros'];

    it('records 5m and carries no ttl for plain markers, where the same request is upgraded', async () => {
      const r = walkRig({ providers: { a: PRICED }, chain: [['a', 0]] });
      const request = messages();
      const kept = reporting({ requestKeep: true });
      await claim(r, kept.cache, request);
      const upgraded = reporting({ requestKeep: false });
      await claim(r, upgraded.cache, request);

      expect(kept.outcomes).toEqual(['kept_by_request']);
      expect(itemTtls(r.submitted[0]!.input)).toEqual([null]);
      expect(jobOfInput(r.claims[0]).cacheTtl).toBe('5m');
      // The item is the synchronous serialization of the client's request, one-shot as every
      // batch item is, and nothing more.
      expect(getAdapter('anthropic').requestOut(r.submitted[0]!.input.items[0]!.request)).toEqual(
        getAdapter('anthropic').requestOut({ ...request, stream: false }),
      );
      expect(upgraded.outcomes).toEqual(['applied']);
      expect(itemTtls(r.submitted[1]!.input)).toEqual(['1h']);
      expect(jobOfInput(r.claims[1]).cacheTtl).toBe('1h');
    });

    it('records 1h for a client’s own hour and reserves it at the 1-hour write rate', async () => {
      const r = walkRig({ providers: { a: PRICED }, chain: [['a', 0]] });
      const kept = reporting({ requestKeep: true });
      await claim(r, kept.cache, messages([text('hi', HOUR)]));

      expect(kept.outcomes).toEqual(['kept_by_request']);
      expect(itemTtls(r.submitted[0]!.input)).toEqual(['1h']);
      expect(jobOfInput(r.claims[0])).toMatchObject({
        cacheTtl: '1h',
        reservedCeilingMicros: 100 * 5 + 40 * 8,
      });
    });

    it('reserves a client’s own hour at twice the batch input rate when the price states no 1-hour rate, and counts kept_by_request all the same', async () => {
      const r = walkRig({
        providers: { a: { ...WITH_LEVER, price: {} } },
        chain: [['a', 0]],
      });
      const own = messages([text('hi', HOUR)]);
      const kept = reporting({ requestKeep: true });
      await claim(r, kept.cache, own);
      const plain = reporting({ requestKeep: false });
      await claim(r, plain.cache, own);

      // Judged before the rate gate: the same inputs without the declaration still degrade.
      expect(kept.outcomes).toEqual(['kept_by_request']);
      expect(plain.outcomes).toEqual(['degraded_no_rate']);
      expect(reserved(r.claims[0])).toBe(100 * (2 * 2) + 40 * 8);
      expect(reserved(r.claims[1])).toBe(reserved(r.claims[0]));
      expect(jobOfInput(r.claims[0])).toMatchObject({
        cacheTtl: '1h',
        cacheWrite1hPriceSnapshot: null,
        cacheWrite1hBasis: null,
      });
    });

    it('reserves plain markers at the larger of the batch input and the 5-minute write rate, below what the upgrade reserves', async () => {
      const r = walkRig({ providers: { a: PRICED }, chain: [['a', 0]] });
      await claim(r, reporting({ requestKeep: true }).cache);
      await claim(r, reporting({ requestKeep: false }).cache);
      // max(2, 3) per input token for the kept request; the upgrade writes at 5.
      expect(reserved(r.claims[0])).toBe(100 * 3 + 40 * 8);
      expect(reserved(r.claims[1])).toBe(100 * 5 + 40 * 8);
      expect(reserved(r.claims[0])).toBeLessThan(reserved(r.claims[1]) as number);

      // With no 5-minute write rate stated, the batch input rate stands.
      const bare = walkRig({
        providers: {
          a: { ...WITH_LEVER, price: { cacheWrite1hPricePer1m: 5, cacheWrite1hBasis: null } },
        },
        chain: [['a', 0]],
      });
      await claim(bare, reporting({ requestKeep: true }).cache);
      expect(reserved(bare.claims[0])).toBe(100 * 2 + 40 * 8);
    });

    it('counts kept_by_request exactly once per attempt, for a claim and for a hop', async () => {
      const r = two(PRICED, PRICED);
      const first = reporting({ requestKeep: true });
      await claim(r, first.cache);
      const second = reporting({ requestKeep: true });
      await hop(r, second.cache);

      expect(first.outcomes).toEqual(['kept_by_request']);
      expect(second.outcomes).toEqual(['kept_by_request']);
      expect(r.submitted.map((s) => itemTtls(s.input))).toEqual([[null], [null]]);
      expect(jobOfInput(r.claims[0]).cacheTtl).toBe('5m');
      expect(jobOfInput(r.hops[0]).cacheTtl).toBe('5m');
    });

    it('sends the configured beta values on a kept client hour and on no kept plain marker', async () => {
      const betaHeaders = ['beta-a', 'beta-b'];
      const r = walkRig({ providers: { a: PRICED }, chain: [['a', 0]] });
      const kept = (request: NormalizedRequest) =>
        claim(r, keepCache({ ttl: '1h', betaHeaders, requestKeep: true }), request);
      await kept(messages());
      await kept(messages([text('hi', HOUR)]));
      // The existing rule: only an item that carries a 1-hour marker names the beta.
      expect(r.submitted.map((s) => s.input.betaHeaders)).toEqual([undefined, betaHeaders]);
      expect('betaHeaders' in r.submitted[0]!.input).toBe(false);
    });

    it('applies the tier’s 1h setting to a hop whose own request carries no header, and rewrites no earlier job', async () => {
      const r = two(PRICED, PRICED);
      await claim(r, reporting({ requestKeep: true }).cache);
      const recorded = JSON.stringify(r.claims[0]);
      const later = reporting({ requestKeep: false });
      await hop(r, later.cache);

      expect(later.outcomes).toEqual(['applied']);
      expect(itemTtls(r.submitted[1]!.input)).toEqual(['1h']);
      expect(jobOfInput(r.hops[0]).cacheTtl).toBe('1h');
      // The first attempt's recorded lifetime and row are its own, whatever the hop carried.
      expect(jobOfInput(r.claims[0]).cacheTtl).toBe('5m');
      expect(JSON.stringify(r.claims[0])).toBe(recorded);
    });

    it('lets a hop keep what the first attempt did not: each attempt carries its own decision', async () => {
      const r = two(PRICED, PRICED);
      await claim(r, reporting({ requestKeep: false }).cache);
      const later = reporting({ requestKeep: true });
      await hop(r, later.cache);

      expect(later.outcomes).toEqual(['kept_by_request']);
      expect(itemTtls(r.submitted[1]!.input)).toEqual([null]);
      expect(jobOfInput(r.hops[0]).cacheTtl).toBe('5m');
      expect(jobOfInput(r.claims[0]).cacheTtl).toBe('1h');
    });

    it('changes nothing on a keep tier or on a seam with no lifetime lever', async () => {
      const r = two(PRICED, WITHOUT_LEVER);
      const keepTier = reporting({ ttl: 'keep', requestKeep: true });
      await claim(r, keepTier.cache);
      const noLever = reporting({ requestKeep: true });
      await r.svc.submitOne(PRINCIPAL, AGENT, attempt(messages(), 1), {
        claim: claimFor(WALK, noLever.cache),
      });

      // A keep tier counts nothing, and the item is as sent whatever the flag.
      expect(keepTier.outcomes).toEqual([]);
      expect(itemTtls(r.submitted[0]!.input)).toEqual([null]);
      expect(jobOfInput(r.claims[0]).cacheTtl).toBe('5m');
      // `not_offered` is judged first on a seam with no lever, flag or not.
      expect(noLever.outcomes).toEqual(['not_offered']);
      expect(itemTtls(r.submitted[1]!.input)).toEqual([null]);
      expect(jobOfInput(r.claims[1]).cacheTtl).toBeNull();
    });

    it('hands the step a boolean on a claim and a hop, and a /v1/batches item or a plain submitOne never runs it', async () => {
      const spy = jest.spyOn(cacheStep, 'runCacheStep');
      try {
        const r = walkRig({ providers: { a: PRICED }, chain: [['a', 0]] });
        await claim(r, reporting({ requestKeep: true }).cache);
        await hop(r, reporting({ requestKeep: false }).cache, 0);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(spy.mock.calls.map(([stepInput]) => stepInput.requestKeep)).toEqual([true, false]);

        const post = (marker: object) =>
          r.svc.submit(
            PRINCIPAL,
            AGENT,
            Readable.from([
              Buffer.from(
                JSON.stringify({
                  endpoint: '/v1/messages',
                  model: 'night',
                  requests: [
                    {
                      custom_id: 'c1',
                      body: {
                        max_tokens: 40,
                        messages: [{ role: 'user', content: [text('hi', marker)] }],
                      },
                    },
                  ],
                }),
              ),
            ]),
            { setProtocol: () => undefined },
          );
        await post(PLAIN);
        await post(HOUR);
        await r.svc.submitOne(
          PRINCIPAL,
          AGENT,
          input({ modelField: 'night', request: messages() }),
        );
        // Still the two bridged attempts' calls, and the three others sent as written.
        expect(spy).toHaveBeenCalledTimes(2);
        expect(r.submitted.slice(2).map((s) => itemTtls(s.input))).toEqual([
          [null],
          ['1h'],
          [null],
        ]);
        for (const values of r.inserted) expect(values).not.toHaveProperty('cacheTtl');
      } finally {
        spy.mockRestore();
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------
// add-batch-admission-limits task 3.2 (design D11, D12, D16): the numbers the create carries.
// ---------------------------------------------------------------------------------------------

describe('a create carries what polyrouter asks OpenAI to keep (add-batch-admission-limits D11, D12)', () => {
  const RUNTIME: BatchUpstreamRuntime = {
    deleteInputFile: true,
    inputExpiresS: 172_800,
    outputExpiresS: 172_800,
    cleanupTimeoutMs: 5_000,
  };
  const FOUR = [
    'inputExpiresAfterS',
    'outputExpiresAfterS',
    'rejectedDeleteTimeoutMs',
    'onInputDeleteFailure',
  ] as const;

  /** `POST /v1/batches`, as the earlier walk tests send it. */
  const v1Batches = (r: ReturnType<typeof walkRig>) =>
    r.svc.submit(
      PRINCIPAL,
      AGENT,
      Readable.from([
        Buffer.from(
          JSON.stringify({
            endpoint: '/v1/chat/completions',
            model: 'night',
            requests: [
              {
                custom_id: 'c1',
                body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
              },
            ],
          }),
        ),
      ]),
      { setProtocol: () => undefined },
    );
  const bridgedOne = (r: ReturnType<typeof walkRig>) =>
    r.svc.submitOne(PRINCIPAL, AGENT, bridged(0), { claim: claimFor() });
  const rigWith = (upstream: Partial<BatchUpstreamRuntime> = {}) =>
    walkRig({
      providers: { a: {} },
      chain: [['a', 0]],
      upstream: { ...RUNTIME, ...upstream },
    });
  const sent = (r: ReturnType<typeof walkRig>): BatchSubmitInput => {
    expect(r.submitted).toHaveLength(1);
    return r.submitted[0]!.input;
  };

  it('a bridged submission carries all four members', async () => {
    const r = rigWith();
    await bridgedOne(r);
    const input = sent(r);
    expect(input.inputExpiresAfterS).toBe(172_800);
    expect(input.outputExpiresAfterS).toBe(172_800);
    expect(input.rejectedDeleteTimeoutMs).toBe(5_000);
    expect(input.onInputDeleteFailure).toBeInstanceOf(Function);
  });

  it('carries the numbers it is configured with, not the defaults', async () => {
    const r = rigWith({ inputExpiresS: 100_000, outputExpiresS: 120_000, cleanupTimeoutMs: 750 });
    await bridgedOne(r);
    const input = sent(r);
    expect(input.inputExpiresAfterS).toBe(100_000);
    expect(input.outputExpiresAfterS).toBe(120_000);
    expect(input.rejectedDeleteTimeoutMs).toBe(750);
  });

  it('a /v1/batches submission carries the input expiry and the delete bound, and no output expiry', async () => {
    const r = rigWith();
    await v1Batches(r);
    const input = sent(r);
    expect(input.inputExpiresAfterS).toBe(172_800);
    expect(input.rejectedDeleteTimeoutMs).toBe(5_000);
    expect(input.onInputDeleteFailure).toBeInstanceOf(Function);
    // A `/v1/batches` caller expects its results for as long as the provider keeps them.
    expect('outputExpiresAfterS' in input).toBe(false);
  });

  it('omits an expiry configured as 0, each on its own', async () => {
    const noInput = rigWith({ inputExpiresS: 0 });
    await bridgedOne(noInput);
    expect('inputExpiresAfterS' in sent(noInput)).toBe(false);
    expect(sent(noInput).outputExpiresAfterS).toBe(172_800);
    const noOutput = rigWith({ outputExpiresS: 0 });
    await bridgedOne(noOutput);
    expect('outputExpiresAfterS' in sent(noOutput)).toBe(false);
    expect(sent(noOutput).inputExpiresAfterS).toBe(172_800);
    const neither = rigWith({ inputExpiresS: 0, outputExpiresS: 0 });
    await bridgedOne(neither);
    expect('inputExpiresAfterS' in sent(neither)).toBe(false);
    expect('outputExpiresAfterS' in sent(neither)).toBe(false);
  });

  it('with the delete off it omits the bound and the callback, and still sends both expiries', async () => {
    // *The delete setting governs both deletes*, and the expiry of the upload is unaffected.
    const r = rigWith({ deleteInputFile: false });
    await bridgedOne(r);
    const input = sent(r);
    expect('rejectedDeleteTimeoutMs' in input).toBe(false);
    expect('onInputDeleteFailure' in input).toBe(false);
    expect(input.inputExpiresAfterS).toBe(172_800);
    expect(input.outputExpiresAfterS).toBe(172_800);
    const batches = rigWith({ deleteInputFile: false });
    await v1Batches(batches);
    expect('rejectedDeleteTimeoutMs' in sent(batches)).toBe(false);
    expect(sent(batches).inputExpiresAfterS).toBe(172_800);
  });

  it('a service built without the runtime sends none of the four, so the bytes are what they were', async () => {
    const without = walkRig({ providers: { a: {} }, chain: [['a', 0]] });
    await bridgedOne(without);
    for (const key of FOUR) expect(key in sent(without)).toBe(false);
    const viaBatches = walkRig({ providers: { a: {} }, chain: [['a', 0]] });
    await v1Batches(viaBatches);
    for (const key of FOUR) expect(key in sent(viaBatches)).toBe(false);
  });

  it('logs a failed delete as the job id and the error class, and nothing else', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const r = rigWith();
      await bridgedOne(r);
      const input = sent(r);
      input.onInputDeleteFailure!('InputDeleteTimeoutError');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        `batch ${input.jobId} uploaded input file not deleted (InputDeleteTimeoutError)`,
      );
    } finally {
      warn.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// add-batch-admission-limits task 3.3 (design D15): the service hands the seam its refusal sink.
// ---------------------------------------------------------------------------------------------

describe('a provider rate limit at the seam is counted by the service (add-batch-admission-limits D15)', () => {
  const REFUSALS = 'polyrouter_batch_provider_refusals_total';
  const limited = (): ProviderError =>
    new ProviderError('rate_limit', 'slow down', { status: 429 });
  const lines = async (m: ProxyMetrics, name: string): Promise<string[]> =>
    (await m.metricsText()).split('\n').filter((l) => l.startsWith(`${name}{`));

  it('counts a refused create once, under the provider name and op submit, and fails the job as before', async () => {
    const metrics = new ProxyMetrics();
    const r = rig({ createError: limited(), metrics });
    const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input()));
    expect(err.status).toBe(429);
    expect(await lines(metrics, REFUSALS)).toEqual([
      `${REFUSALS}{provider="openai-test",op="submit"} 1`,
    ]);
    // The row failed and the reservation went back, exactly as without the counter.
    expect(r.log).toEqual(['insert', 'reserve', 'create', 'fail', 'release']);
    // A refusal is not a terminal job: no batch or item series moved.
    expect(await lines(metrics, 'polyrouter_batches_total')).toEqual([]);
    expect(await lines(metrics, 'polyrouter_batch_items_total')).toEqual([]);
  });

  it('counts nothing for any other failure of the create', async () => {
    for (const createError of [
      new ProviderError('auth', 'unauthenticated', { status: 401 }),
      new ProviderError('unavailable', 'server error', { status: 500 }),
      new ProviderError('bad_request', 'bad', { status: 400 }),
      new CallCancelledError(),
      new Error('first-byte timeout'),
    ]) {
      const metrics = new ProxyMetrics();
      const r = rig({ createError, metrics });
      await r.svc.submitOne(PRINCIPAL, AGENT, input()).catch(() => undefined);
      expect(await lines(metrics, REFUSALS)).toEqual([]);
    }
  });

  it("counts a rate limit on a call the poller makes through batchFor, under that call's op", async () => {
    const metrics = new ProxyMetrics();
    const reject = (): Promise<never> => Promise.reject(limited());
    const r = rig({ metrics, seamExtra: { cancel: reject, status: reject, list: reject } });
    const seam = await r.svc.batchFor(PRINCIPAL, { id: 'prov', name: 'openai-test' } as never);
    await expect(seam.cancel('up')).rejects.toThrow('slow down');
    await expect(seam.status('up')).rejects.toThrow('slow down');
    await expect(seam.list()).rejects.toThrow('slow down');
    expect((await lines(metrics, REFUSALS)).sort()).toEqual([
      `${REFUSALS}{provider="openai-test",op="cancel"} 1`,
      `${REFUSALS}{provider="openai-test",op="list"} 1`,
      `${REFUSALS}{provider="openai-test",op="status"} 1`,
    ]);
  });

  it('forwards deleteInput on a seam that has one, and adds none to a seam that has not', async () => {
    const deleteInput = jest.fn(() => Promise.resolve('deleted' as const));
    const withDelete = rig({ seamExtra: { deleteInput } });
    const seam = await withDelete.svc.batchFor(PRINCIPAL, { id: 'prov', name: 'p' } as never);
    expect('deleteInput' in seam).toBe(true);
    await expect(seam.deleteInput!('up-1', { traceId: 't' })).resolves.toBe('deleted');
    expect(deleteInput).toHaveBeenCalledWith('up-1', { traceId: 't' });
    const without = rig();
    const bare = await without.svc.batchFor(PRINCIPAL, { id: 'prov', name: 'p' } as never);
    expect('deleteInput' in bare).toBe(false);
  });

  it('a service built without the registry still fails the create the same way, and counts nothing', async () => {
    const r = rig({ createError: limited() });
    const err = await refusal(r.svc.submitOne(PRINCIPAL, AGENT, input()));
    expect(err.status).toBe(429);
    expect(r.log).toEqual(['insert', 'reserve', 'create', 'fail', 'release']);
  });
});

// ---------------------------------------------------------------------------------------------
// add-batch-admission-limits task 9.2 (design D2, D5, D8, D9): the provider admission gate at the
// three submission paths. The gate is a fake whose answer is scripted and whose every call lands
// in the service's own event log, so ORDER is pinned with the writes and the create.
// ---------------------------------------------------------------------------------------------

describe('provider admission at the submission seam (add-batch-admission-limits D2, D5, D8, D9)', () => {
  const OWNER = userPrincipal('u-1');
  const REFUSE = { refuse: 'creates', retryAfterS: 37 } as const;
  const warn = (): jest.SpyInstance =>
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  afterEach(() => jest.restoreAllMocks());

  /** The one-item `/v1/batches`-shaped path (`submitResolved`), with a gate built over its log. */
  const plain = (
    script: AdmitScript = 'admit',
    over: Parameters<typeof rig>[0] = {},
    releaseError?: Error,
  ) => {
    const log: string[] = [];
    const gate = fakeGate(script, log, releaseError);
    const r = rig({ ...over, admission: gate.admission, log });
    return { r, gate, log };
  };

  describe('submitResolved: /v1/batches and an unbridged one-item submission', () => {
    it('admits once, after pricing and before the row, and hands the gate ids and integers only', async () => {
      const { r, gate, log } = plain();
      await r.svc.submitOne(OWNER, AGENT, input());
      expect(log).toEqual(['admit', 'insert', 'reserve', 'create', 'update']);
      expect(gate.calls).toHaveLength(1);
      const [call] = gate.calls;
      // The owner is the principal's own id, the value every row's `ownerUserId` carries.
      expect(call).toEqual({
        ownerUserId: 'u-1',
        providerId: 'prov',
        modelId: 'm-gpt',
        jobId: r.inserted[0]!.id,
        itemCount: 1,
        estimatedInputTokens: r.inserted[0]!.estimatedInputTokens,
        profile: SEAM_PROFILE,
        providerName: 'openai-test',
      });
      // Nothing else reaches the gate: no digest, tier key, body, credential or custom id.
      expect(Object.keys(call!).sort()).toEqual([
        'estimatedInputTokens',
        'itemCount',
        'jobId',
        'modelId',
        'ownerUserId',
        'profile',
        'providerId',
        'providerName',
      ]);
    });

    it('releases nothing on a successful create: the hold lasts until the job is terminal', async () => {
      const { r, gate } = plain();
      await r.svc.submitOne(OWNER, AGENT, input());
      expect(gate.releases).toEqual([]);
    });

    it('a refusal throws batch_provider_limit with its delay and leaves nothing behind', async () => {
      const { r, gate, log } = plain(REFUSE);
      const err = await refusal(r.svc.submitOne(OWNER, AGENT, input()));
      expect(err).toMatchObject({ status: 429, code: 'batch_provider_limit' });
      expect(err.headers).toMatchObject({ 'retry-after': '37', 'x-should-retry': 'true' });
      // No row, no reservation, no upstream call, no hold to release.
      expect(log).toEqual(['admit']);
      expect(r.inserted).toEqual([]);
      expect(r.creates).toEqual([]);
      expect(gate.releases).toEqual([]);
    });

    it('a gate that is inert admits exactly as before and still releases through its hold', async () => {
      const { r, log } = plain('inert');
      await r.svc.submitOne(OWNER, AGENT, input());
      expect(log).toEqual(['admit', 'insert', 'reserve', 'create', 'update']);
    });

    it('releases UNUSED, once, when the job row cannot be written, and rethrows the original error', async () => {
      const boom = new Error('connection terminated');
      const { r, gate, log } = plain('admit', { insertError: boom });
      await expect(r.svc.submitOne(OWNER, AGENT, input())).rejects.toBe(boom);
      expect(log).toEqual(['admit', 'insert', 'release:unused']);
      expect(gate.releases).toEqual([{ jobId: gate.calls[0]!.jobId, mode: 'unused' }]);
    });

    it('a release that itself fails never replaces the error that sent it', async () => {
      const spy = warn();
      const boom = new Error('connection terminated');
      const { r, gate } = plain(
        'admit',
        { insertError: boom },
        new Error('redis went away with secret-token'),
      );
      await expect(r.svc.submitOne(OWNER, AGENT, input())).rejects.toBe(boom);
      expect(gate.releases).toHaveLength(1);
      // Logged by job id and error class only, never by message.
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        `batch ${gate.calls[0]!.jobId}: admission hold not released (Error)`,
      );
    });

    it('releases UNUSED, once, after the row is discarded, when a block budget refuses (402)', async () => {
      const { r, gate, log } = plain('admit', { reserve: 'rejected' });
      const err = await refusal(r.svc.submitOne(OWNER, AGENT, input()));
      expect(err).toMatchObject({ status: 402, code: 'budget_exceeded' });
      expect(log).toEqual(['admit', 'insert', 'reserve', 'discard', 'release:unused']);
      expect(gate.releases.map((x) => x.mode)).toEqual(['unused']);
    });

    it('releases UNUSED, once, when an unbounded item meets a block budget (batch_unbounded)', async () => {
      const { r, gate, log } = plain('admit', { block: true, catalogMaxOutputTokens: null });
      const err = await refusal(
        r.svc.submitOne(OWNER, AGENT, input({ request: ir({ params: {} }) })),
      );
      expect(err.code).toBe('batch_unbounded');
      expect(log).toEqual(['admit', 'insert', 'discard', 'release:unused']);
      expect(gate.releases.map((x) => x.mode)).toEqual(['unused']);
    });

    it('releases UNUSED, once, when budget enforcement cannot be read (fail-closed 503)', async () => {
      const { r, gate, log } = plain('admit', { fault: true });
      const err = await refusal(r.svc.submitOne(OWNER, AGENT, input()));
      expect(err.status).toBe(503);
      expect(log).toEqual(['admit', 'insert', 'reserve', 'discard', 'release:unused']);
      expect(gate.releases.map((x) => x.mode)).toEqual(['unused']);
    });

    it('releases REJECTED, once, after the failure is recorded, when the provider rejects the create', async () => {
      const { r, gate, log } = plain('admit', {
        createError: new ProviderError('rate_limit', 'slow down', { status: 429 }),
      });
      const err = await refusal(r.svc.submitOne(OWNER, AGENT, input()));
      expect(err.status).toBe(429);
      // The reservation goes back first; the gate's gauge holds go with the thrown error.
      expect(log).toEqual([
        'admit',
        'insert',
        'reserve',
        'create',
        'fail',
        'release',
        'release:rejected',
      ]);
      expect(gate.releases.map((x) => x.mode)).toEqual(['rejected']);
    });

    it('still releases REJECTED when recording the failed row throws', async () => {
      const boom = new Error('connection terminated');
      const { r, gate } = plain('admit', {
        createError: new ProviderError('unavailable', 'boom', { status: 500 }),
        failError: boom,
      });
      await expect(r.svc.submitOne(OWNER, AGENT, input())).rejects.toBe(boom);
      expect(gate.releases.map((x) => x.mode)).toEqual(['rejected']);
    });

    it.each([
      ['a caller abort', new CallCancelledError()],
      ['a first-byte timeout', new Error('first-byte timeout')],
      ['a transport fault with no status', new ProviderError('unavailable', 'reset')],
    ])('releases NOTHING when the create is ambiguous: %s', async (_name, createError) => {
      const { r, gate, log } = plain('admit', { createError });
      await r.svc.submitOne(OWNER, AGENT, input()).catch(() => undefined);
      expect(log).toEqual(['admit', 'insert', 'reserve', 'create']);
      expect(gate.releases).toEqual([]);
    });
  });

  describe('POST /v1/batches: the same call site, whatever the number of items (D8)', () => {
    const batches = (r: Rig, count = 1) =>
      r.svc.submit(
        OWNER,
        AGENT,
        Readable.from([
          Buffer.from(
            JSON.stringify({
              endpoint: '/v1/chat/completions',
              model: 'gpt-4o',
              requests: Array.from({ length: count }, (_, i) => ({
                custom_id: `c${String(i)}`,
                body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
              })),
            }),
          ),
        ]),
        { setProtocol: () => undefined },
      );

    it('admits once for the whole batch, with its item count and the estimate its row carries', async () => {
      const { r, gate, log } = plain();
      await batches(r, 3);
      expect(log).toEqual(['admit', 'insert', 'reserve', 'create', 'update']);
      expect(gate.calls).toHaveLength(1);
      expect(gate.calls[0]).toMatchObject({
        ownerUserId: 'u-1',
        providerId: 'prov',
        itemCount: 3,
        estimatedInputTokens: r.inserted[0]!.estimatedInputTokens,
        jobId: r.inserted[0]!.id,
      });
    });

    it('a refusal is the same 429 with the same delay, leaves nothing, and moves no bridge series', async () => {
      const metrics = new ProxyMetrics();
      const { r, gate, log } = plain(REFUSE, { metrics });
      const moving = async (): Promise<string[]> =>
        (await metrics.metricsText())
          .split('\n')
          .filter((l) => /^polyrouter_(bridge_|batch_provider_refusals_total|batches?_)/.test(l));
      const before = await moving();
      const err = await refusal(batches(r, 3));
      expect(err).toMatchObject({ status: 429, code: 'batch_provider_limit' });
      expect(err.headers['retry-after']).toBe('37');
      expect(log).toEqual(['admit']);
      expect(r.inserted).toEqual([]);
      expect(r.creates).toEqual([]);
      expect(gate.releases).toEqual([]);
      // Only the bridge counts a bridge event, and the provider's own rate limit is counted at the
      // seam: neither moves for a refusal this service made before any call was made.
      expect(await moving()).toEqual(before);
    });
  });

  describe('a service with no gate, a gate that is off, and a gate that fails open', () => {
    it('built without the gate it asks nothing and submits exactly as before, even for a principal with no kind', async () => {
      const r = rig();
      // `PRINCIPAL` lacks `kind`: the owner is only read when there is a gate to tell.
      await r.svc.submitOne(PRINCIPAL, AGENT, input());
      expect(r.log).toEqual(['insert', 'reserve', 'create', 'update']);
    });

    it('a gate whose hold is inert (off, no cap, no profile) changes nothing about the writes', async () => {
      const off = plain('inert');
      const bare = rig();
      await off.r.svc.submitOne(OWNER, AGENT, input());
      await bare.svc.submitOne(PRINCIPAL, AGENT, input());
      expect(off.log.filter((e) => e !== 'admit')).toEqual(bare.log);
    });

    it('a gate that throws is not swallowed here: it fails open inside the gate, so nothing reaches this seam', async () => {
      // The gate's own contract is that it never throws; if one does, the submission fails
      // loudly with that error rather than writing anything.
      const boom = new Error('unexpected');
      const { r, log } = plain({ throws: boom });
      await expect(r.svc.submitOne(OWNER, AGENT, input())).rejects.toBe(boom);
      expect(log).toEqual(['admit']);
    });
  });

  describe('submitClaimed: a bridged claim', () => {
    const claimed = (script: AdmitScript = 'admit', over: Partial<WalkRigOptions> = {}) => {
      const log: string[] = [];
      const gate = fakeGate(script, log);
      const r = walkRig({
        providers: { a: {}, b: {} },
        chain: [
          ['a', 0],
          ['b', 2],
        ],
        ...over,
        admission: gate.admission,
        log,
      });
      return { r, gate, log };
    };

    it('admits for the entry it is submitting, after pricing and before the claim', async () => {
      const { r, gate, log } = claimed();
      await r.svc.submitOne(OWNER, AGENT, bridged(0), { claim: claimFor() });
      expect(gate.calls).toHaveLength(1);
      expect(gate.calls[0]).toMatchObject({ ownerUserId: 'u-1', providerId: 'a', modelId: 'm-a' });
      expect(log.slice(0, 2)).toEqual(['admit', 'claim']);
      expect(gate.releases).toEqual([]);
    });

    it('a refusal leaves no claim, no reservation and no seam call, and consumes no slot', async () => {
      const { r, gate, log } = claimed(REFUSE);
      const err = await refusal(r.svc.submitOne(OWNER, AGENT, bridged(0), { claim: claimFor() }));
      expect(err).toMatchObject({ status: 429, code: 'batch_provider_limit' });
      expect(log).toEqual(['admit']);
      expect(r.claims).toEqual([]);
      expect(r.submitted).toEqual([]);
      expect(gate.releases).toEqual([]);
    });

    it('releases UNUSED, once, when the claim is lost, and answers the value', async () => {
      const { r, gate, log } = claimed('admit', { claimAnswer: { lost: true } });
      await expect(
        r.svc.submitOne(OWNER, AGENT, bridged(0), { claim: claimFor() }),
      ).resolves.toEqual({ lost: true });
      expect(log).toEqual(['admit', 'claim', 'release:unused']);
      expect(gate.releases.map((x) => x.mode)).toEqual(['unused']);
    });

    it('releases UNUSED, once, when a cap refuses the claim, and answers the value', async () => {
      const answer = { refused: 'bridge_capacity', retryAfterS: 10 };
      const { r, gate, log } = claimed('admit', { claimAnswer: answer });
      await expect(
        r.svc.submitOne(OWNER, AGENT, bridged(0), { claim: claimFor() }),
      ).resolves.toEqual(answer);
      expect(log).toEqual(['admit', 'claim', 'release:unused']);
      expect(gate.releases.map((x) => x.mode)).toEqual(['unused']);
    });

    it('releases UNUSED, once, when the claim transaction throws, and rethrows that error', async () => {
      const boom = new Error('deadlock detected');
      const { r, gate, log } = claimed('admit', { claimError: boom });
      await expect(r.svc.submitOne(OWNER, AGENT, bridged(0), { claim: claimFor() })).rejects.toBe(
        boom,
      );
      expect(log).toEqual(['admit', 'claim', 'release:unused']);
      expect(gate.releases.map((x) => x.mode)).toEqual(['unused']);
    });
  });

  describe('submitHopped: the walk moves on to the next reserved entry', () => {
    const attempt = () => {
      const {
        bridgeKey: _k,
        bridgeSlot: _s,
        requestedMaxTokens: _m,
        limits: _l,
        ...rest
      } = claimFor();
      return {
        ...rest,
        previousJobId: 'job-previous',
        turnId: 'job-previous',
        turnStart: new Date(),
        identicalSlots: 4,
      };
    };
    const hopped = (script: AdmitScript = 'admit', over: Partial<WalkRigOptions> = {}) => {
      const log: string[] = [];
      const gate = fakeGate(script, log);
      const r = walkRig({
        providers: { a: {}, b: {} },
        chain: [
          ['a', 0],
          ['b', 2],
        ],
        ...over,
        admission: gate.admission,
        log,
      });
      return { r, gate, log };
    };

    it("admits for the hop's OWN entry and provider, before the hop transaction", async () => {
      const { r, gate, log } = hopped();
      await r.svc.submitOne(OWNER, AGENT, bridged(2), { hop: attempt() });
      expect(gate.calls).toHaveLength(1);
      expect(gate.calls[0]).toMatchObject({ providerId: 'b', modelId: 'm-b' });
      expect(log.slice(0, 2)).toEqual(['admit', 'hop']);
    });

    it('a refusal throws before the hop writes anything, so the head stays hop-due', async () => {
      const { r, gate, log } = hopped(REFUSE);
      const err = await refusal(r.svc.submitOne(OWNER, AGENT, bridged(2), { hop: attempt() }));
      expect(err).toMatchObject({ status: 429, code: 'batch_provider_limit' });
      expect(log).toEqual(['admit']);
      expect(r.hops).toEqual([]);
      expect(r.submitted).toEqual([]);
      expect(gate.releases).toEqual([]);
    });

    it('releases UNUSED, once, when the hop is lost to another hopper', async () => {
      const { r, gate, log } = hopped('admit', { hopAnswer: { lost: true } });
      await expect(r.svc.submitOne(OWNER, AGENT, bridged(2), { hop: attempt() })).resolves.toEqual({
        lost: true,
      });
      expect(log).toEqual(['admit', 'hop', 'release:unused']);
      expect(gate.releases.map((x) => x.mode)).toEqual(['unused']);
    });

    it('releases UNUSED, once, when the hop is refused for a full slot set', async () => {
      const { r, gate, log } = hopped('admit', { hopAnswer: { refused: 'bridge_capacity' } });
      await expect(r.svc.submitOne(OWNER, AGENT, bridged(2), { hop: attempt() })).resolves.toEqual({
        refused: 'bridge_capacity',
      });
      expect(log).toEqual(['admit', 'hop', 'release:unused']);
      expect(gate.releases.map((x) => x.mode)).toEqual(['unused']);
    });

    it('releases UNUSED, once, when the hop transaction throws, and rethrows that error', async () => {
      const boom = new Error('deadlock detected');
      const { r, gate, log } = hopped('admit', { hopError: boom });
      await expect(r.svc.submitOne(OWNER, AGENT, bridged(2), { hop: attempt() })).rejects.toBe(
        boom,
      );
      expect(log).toEqual(['admit', 'hop', 'release:unused']);
      expect(gate.releases.map((x) => x.mode)).toEqual(['unused']);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// add-batch-admission-limits task 9.5 (design D10): the call counter is composed over the OBSERVED
// seam at the two places a seam is built. A fake gate shows what is composed and with which ids; the
// REAL gate over a fake connection shows which calls end up noted and which families are left alone.
// ---------------------------------------------------------------------------------------------

describe('the call counter is composed over the observed seam (add-batch-admission-limits D10)', () => {
  const OWNER = userPrincipal('u-1');
  const PROVIDER_ROW = { id: 'prov', name: 'anthropic-test' } as never;
  const limited = (): ProviderError =>
    new ProviderError('rate_limit', 'slow down', { status: 429 });
  const ok = (): Promise<never> => Promise.resolve({} as never);
  /** A seam with every member the counter wraps. */
  const FULL_SEAM = {
    status: ok,
    // `results` is an async iterable, not a promise, on the real seam.
    results: () => (async function* () {})(),
    list: ok,
    cancel: ok,
  };
  const refusalLines = async (m: ProxyMetrics): Promise<string[]> =>
    (await m.metricsText())
      .split('\n')
      .filter((l) => l.startsWith('polyrouter_batch_provider_refusals_total{'));

  it('batchFor hands the gate the OBSERVED seam, the user id and the provider row id', async () => {
    // *Each Anthropic seam call after the create is counted once* (the composition site)
    const gate = fakeGate();
    const metrics = new ProxyMetrics();
    const reject = (): Promise<never> => Promise.reject(limited());
    const r = rig({
      admission: gate.admission,
      metrics,
      seamExtra: { ...FULL_SEAM, status: reject },
    });
    const seam = await r.svc.batchFor(OWNER, PROVIDER_ROW);

    expect(gate.composed).toHaveLength(1);
    expect(gate.composed[0]!.ref).toEqual({ ownerUserId: 'u-1', providerId: 'prov' });
    // What the counter wraps is the observed seam, not the raw one: a refusal at the raw seam is
    // counted by the observed seam's own sink exactly once, whichever layer the call goes through.
    await expect(gate.composed[0]!.handed.status('up')).rejects.toThrow('slow down');
    await expect(seam.status('up')).rejects.toThrow('slow down');
    expect(await refusalLines(metrics)).toEqual([
      'polyrouter_batch_provider_refusals_total{provider="anthropic-test",op="status"} 2',
    ]);
    // And the final seam is the counter's: a call through it is noted once.
    expect(gate.noted).toEqual(['status']);
  });

  it('notes each of status, results, list and cancel once, and never the create', async () => {
    const gate = fakeGate();
    const r = rig({ admission: gate.admission, seamExtra: FULL_SEAM });
    const seam = await r.svc.batchFor(OWNER, PROVIDER_ROW);
    await seam.status('up');
    seam.results('up');
    await seam.list();
    await seam.cancel('up');
    expect(gate.noted).toEqual(['status', 'results', 'list', 'cancel']);
    // The create passes through the wrapper untouched: the reserve already added its event.
    await seam.submit(
      { items: [], model: 'gpt-4o', jobId: 'j-1' } as unknown as BatchSubmitInput,
      undefined,
    );
    expect(gate.noted).toEqual(['status', 'results', 'list', 'cancel']);
  });

  it('resolveCandidate composes it too, so the seam a submission and a hop resolve is counted', async () => {
    const gate = fakeGate();
    const r = rig({ admission: gate.admission, seamExtra: FULL_SEAM });
    await r.svc.submitOne(OWNER, AGENT, input());
    expect(gate.composed).toHaveLength(1);
    expect(gate.composed[0]!.ref).toEqual({ ownerUserId: 'u-1', providerId: 'prov' });
    // The profile admit reads is the one the composed seam carries: the spread keeps `limits`.
    expect(gate.calls).toHaveLength(1);
    expect(gate.calls[0]!.profile).toBe(SEAM_PROFILE);
  });

  it('composes nothing without a gate, and a service built without one is exactly as before', async () => {
    const metrics = new ProxyMetrics();
    const reject = (): Promise<never> => Promise.reject(limited());
    const r = rig({ metrics, seamExtra: { ...FULL_SEAM, status: reject } });
    const seam = await r.svc.batchFor(OWNER, PROVIDER_ROW);
    await expect(seam.status('up')).rejects.toThrow('slow down');
    expect(await refusalLines(metrics)).toEqual([
      'polyrouter_batch_provider_refusals_total{provider="anthropic-test",op="status"} 1',
    ]);
  });

  it('leaves the seam alone for a principal that is not a user, and throws nothing', async () => {
    // The counter's key is the owner's id; counting is a courtesy and never changes a call.
    const gate = fakeGate();
    const r = rig({ admission: gate.admission, seamExtra: FULL_SEAM });
    const seam = await r.svc.batchFor({ kind: 'org', orgId: 'o-1' }, PROVIDER_ROW);
    await seam.status('up');
    expect(gate.composed).toEqual([]);
    expect(gate.noted).toEqual([]);
  });

  describe('with the REAL gate over a fake connection', () => {
    interface Eval {
      readonly script: string;
      readonly keys: string[];
    }
    /** A connection that records every `eval` and answers `1`. It has just the surface the gate uses. */
    const fakeConn = () => {
      const evals: Eval[] = [];
      const conn = {
        status: 'ready',
        on: () => conn,
        eval: (script: string, numKeys: number, ...args: string[]) => {
          evals.push({ script, keys: args.slice(0, numKeys) });
          return Promise.resolve(1);
        },
        quit: () => Promise.resolve('OK'),
        disconnect: () => undefined,
      };
      return { conn, evals };
    };
    const realGate = (env: Record<string, string>) => {
      const { conn, evals } = fakeConn();
      const runtime = resolveAdmissionRuntime(batchAdmissionConfigSchema.parse(env));
      const admission = new BatchAdmission({ duplicate: () => conn } as never, runtime);
      return { admission, evals };
    };
    /** Lets a fire-and-forget note reach the fake connection. */
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

    it('notes every Anthropic call after the create on the owner and provider requests window', async () => {
      const { admission, evals } = realGate({
        BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '60',
      });
      const r = rig({
        admission,
        limits: { admission: ANTHROPIC_ADMISSION_PROFILE },
        seamExtra: FULL_SEAM,
      });
      const seam = await r.svc.batchFor(OWNER, PROVIDER_ROW);
      await seam.status('up');
      seam.results('up');
      await seam.list();
      await seam.cancel('up');
      await settle();
      expect(evals).toHaveLength(4);
      // One key, the provider's `requests` window under the same owner and provider ids the
      // reserve and the terminal release use (the submit-side and the call-side key are one).
      for (const e of evals) expect(e.keys).toEqual([keysOf('u-1', 'prov').requests]);
      await admission.onApplicationShutdown();
    });

    it('notes nothing for a family that does not ask, a zero cap, or a gate that is off', async () => {
      // *Only families that ask for it are counted* (the composition site)
      const cases: [BatchAdmissionProfile, Record<string, string>][] = [
        [OPENAI_ADMISSION_PROFILE, { BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '10' }],
        [ANTHROPIC_ADMISSION_PROFILE, { BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '0' }],
        [ANTHROPIC_ADMISSION_PROFILE, { BATCH_ADMISSION_ENABLED: 'false' }],
      ];
      for (const [profile, env] of cases) {
        const { admission, evals } = realGate(env);
        const r = rig({ admission, limits: { admission: profile }, seamExtra: FULL_SEAM });
        const seam = await r.svc.batchFor(OWNER, PROVIDER_ROW);
        await seam.status('up');
        await seam.list();
        await settle();
        expect(evals).toEqual([]);
        await admission.onApplicationShutdown();
      }
    });
  });
});

// fix-openrouter-batch-visibility-lag D7 (batch-inference › "A refused cancel leaves the job as it
// was"): the owner's cancel of a job that holds an upstream id. A refusal is its own typed seam
// outcome, so it is answered with its own public error and records NOTHING; every other failure of
// the cancel keeps the mapping it always had. Over a service built without its constructor, and a
// fake store whose writes are recorded, so "records nothing" is an assertion about the writes.
describe('BatchService.cancelForOwner and a refused cancel', () => {
  const ROW = {
    id: 'job-1',
    ownerUserId: 'u-1',
    agentId: AGENT,
    providerId: 'prov',
    status: 'in_progress',
    upstreamBatchId: 'up-1',
    cancelRequested: false,
    bridgeEchoUnverified: false,
    origin: 'bridge',
  };

  function cancelRig(cancel: () => Promise<void>, over: Record<string, unknown> = {}) {
    const writes: Array<Record<string, unknown>> = [];
    const asked: string[] = [];
    const svc = Object.create(BatchService.prototype) as BatchService;
    Object.assign(svc, {
      db: {
        batchJobs: {
          findById: (_p: unknown, id: string) =>
            Promise.resolve(id === 'job-1' ? { ...ROW, ...over } : null),
          update: (_p: unknown, _id: string, patch: Record<string, unknown>) => {
            writes.push(patch);
            return Promise.resolve({ ...ROW, ...over, ...patch });
          },
        },
        providers: { findById: () => Promise.resolve({ id: 'prov', name: 'or' }) },
      },
      batchFor: () =>
        Promise.resolve({
          cancel: (id: string) => {
            asked.push(id);
            return cancel();
          },
        }),
    });
    return { svc, writes, asked };
  }

  it('throws the refusal public error and records nothing: no cancel_requested, no cancelling', async () => {
    const r = cancelRig(() => Promise.reject(new BatchCancelRefusedError(403)));
    const err = await refusal(r.svc.cancelForOwner(PRINCIPAL, 'job-1'));
    expect(err).toMatchObject({ status: 403, code: 'batch_cancel_refused' });
    expect(err.publicMessage).toBe(
      'the provider does not allow this batch to be cancelled for this account; it keeps running and anything it completes is still charged',
    );
    expect(r.asked).toEqual(['up-1']);
    // The job is unchanged: a bridged row stays answerable to its waiters (an open claim carrying
    // `cancel_requested` would answer them 502 batch_failed while the provider runs the job on).
    expect(r.writes).toEqual([]);
  });

  it('answers the same through the agent-key door', async () => {
    const r = cancelRig(() => Promise.reject(new BatchCancelRefusedError(403)));
    const err = await refusal(r.svc.cancel(PRINCIPAL, AGENT, 'job-1'));
    expect(err).toMatchObject({ status: 403, code: 'batch_cancel_refused' });
    expect(r.writes).toEqual([]);
  });

  it('keeps every other failure as it was: a provider fault maps through the provider taxonomy', async () => {
    const r = cancelRig(() =>
      Promise.reject(new ProviderError('permission', 'denied', { status: 403 })),
    );
    const err = await refusal(r.svc.cancelForOwner(PRINCIPAL, 'job-1'));
    expect(err).toMatchObject({ status: 403, code: 'upstream_permission' });
    expect(r.writes).toEqual([]);
  });

  it('an accepted cancel still records cancelling and cancel_requested', async () => {
    const r = cancelRig(() => Promise.resolve());
    const out = await r.svc.cancelForOwner(PRINCIPAL, 'job-1');
    expect(out.changed).toBe(true);
    expect(r.writes).toEqual([{ status: 'cancelling', cancelRequested: true }]);
  });

  it("another tenant's id is batch_not_found with no upstream call", async () => {
    const r = cancelRig(() => Promise.reject(new BatchCancelRefusedError(403)));
    const err = await refusal(r.svc.cancelForOwner(PRINCIPAL, 'job-of-someone-else'));
    expect(err).toMatchObject({ status: 404, code: 'batch_not_found' });
    expect(r.asked).toEqual([]);
    expect(r.writes).toEqual([]);
  });
});
