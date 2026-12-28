import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { ROUTE_LEG_LIST_MAX, type RouteLeg } from '@polyrouter/shared';
import type { PersistencePort, PriceSnapshot, Principal } from '@polyrouter/shared/server';
import { userPrincipal } from '@polyrouter/shared/server';
import { computeCost, type ResolvedUsage } from '@polyrouter/data-plane';
import { ProxyMetrics } from '../observability/proxy-metrics';
import type { PricingService } from '../pricing/pricing.service';
import {
  LogWriter,
  routeLegsColumn,
  committedMsColumn,
  finishReasonColumn,
  type LogWriterConfig,
  type RequestAttemptDraft,
  type RequestLogDraft,
} from './log-writer';

const CONFIG: LogWriterConfig = {
  intervalMs: 1_000_000, // never auto-fire in tests
  batchSize: 1_000_000,
  maxQueue: 3,
  maxRetries: 2,
  backoffMs: 1,
  opTimeoutMs: 1_000, // generous; tests that exercise it override with a small value
};

function draft(over: Partial<RequestLogDraft> = {}): RequestLogDraft {
  return {
    id: over.id ?? randomUUID(),
    principal: over.principal ?? userPrincipal('u1'),
    agentId: 'a1',
    providerId: 'p1',
    providerName: 'openai',
    modelId: 'm1',
    tierAssigned: 'default',
    decisionLayer: 'default',
    routingReason: 'default tier',
    durationMs: 5,
    status: 'success',
    billed: true,
    usage: { inputTokens: 10, outputTokens: 5, estimated: false },
    pricing: {
      externalModelId: 'gpt-4o',
      modelInputPricePer1m: null,
      modelOutputPricePer1m: null,
      modelIsFree: false,
      listedInputPricePer1m: null,
      listedOutputPricePer1m: null,
      listedCacheReadPricePer1m: null,
      listedCacheWritePricePer1m: null,
      listedIsFree: false,
      providerBaseUrl: 'https://api.openai.com/v1',
      providerKind: 'api_key',
      billingMode: 'per_token',
      providerProtocol: 'openai_compatible',
      at: new Date('2026-07-15T00:00:00Z'),
    },
    ...over,
  };
}

function attemptDraft(over: Partial<RequestAttemptDraft> = {}): RequestAttemptDraft {
  return {
    id: over.id ?? randomUUID(),
    requestLogId: over.requestLogId ?? randomUUID(),
    principal: over.principal ?? userPrincipal('u1'),
    attemptIndex: 0,
    tierKey: 'cheap',
    providerId: 'p1',
    providerName: 'openai',
    modelId: 'm1',
    status: 'fallback',
    usage: { inputTokens: 3, outputTokens: 1, estimated: false },
    pricing: {
      externalModelId: 'gpt-4o',
      modelInputPricePer1m: null,
      modelOutputPricePer1m: null,
      modelIsFree: false,
      listedInputPricePer1m: null,
      listedOutputPricePer1m: null,
      listedCacheReadPricePer1m: null,
      listedCacheWritePricePer1m: null,
      listedIsFree: false,
      providerBaseUrl: 'https://api.openai.com/v1',
      providerKind: 'api_key',
      billingMode: 'per_token',
      providerProtocol: 'openai_compatible',
      at: new Date('2026-07-15T00:00:00Z'),
    },
    ...over,
  };
}

const snapshot = (over: Partial<PriceSnapshot> = {}): PriceSnapshot => ({
  priceVersionId: 'v1',
  modelKey: 'openai:gpt-4o',
  inputPricePer1m: 2.5,
  outputPricePer1m: 10,
  cacheReadPricePer1m: null,
  cacheWritePricePer1m: null,
  cacheWrite1hPricePer1m: null,
  cacheWrite1hBasis: null,
  isFree: false,
  source: 'bundled',
  validFrom: new Date('2026-07-15T00:00:00Z'),
  mode: 'sync',
  ...over,
});

function makeWriter(overrides: {
  insertMany?: jest.Mock;
  attemptInsertMany?: jest.Mock;
  resolveForModel?: jest.Mock;
  config?: Partial<LogWriterConfig>;
}): {
  writer: LogWriter;
  insertMany: jest.Mock;
  attemptInsertMany: jest.Mock;
  resolveForModel: jest.Mock;
  metrics: ProxyMetrics;
} {
  const insertMany = overrides.insertMany ?? jest.fn().mockResolvedValue(undefined);
  const attemptInsertMany = overrides.attemptInsertMany ?? jest.fn().mockResolvedValue(undefined);
  const resolveForModel = overrides.resolveForModel ?? jest.fn().mockResolvedValue(snapshot());
  const db = {
    requestLogs: { insertMany },
    requestAttempts: { insertMany: attemptInsertMany },
    bodyCapture: {
      insertBodies: jest.fn().mockResolvedValue({ inserted: 0, discarded: 0 }),
      incrementDropped: jest.fn().mockResolvedValue(undefined),
    },
  } as unknown as PersistencePort;
  const pricing = { resolveForModel } as unknown as PricingService;
  const metrics = new ProxyMetrics();
  const bodyCfg = {
    selfhosted: true,
    maxBytes: 262_144,
    queueBudgetBytes: 64 * 1024 * 1024,
    batchBudgetBytes: 4 * 1024 * 1024,
    credentialKey: 'c'.repeat(64),
  };
  return {
    writer: new LogWriter(db, pricing, { ...CONFIG, ...overrides.config }, metrics, bodyCfg),
    insertMany,
    attemptInsertMany,
    resolveForModel,
    metrics,
  };
}

describe('thinking metadata persistence', () => {
  it.each([true, false])(
    'stores safe fields and preserves cost when usageEstimated is %s',
    async (estimated) => {
      const { writer, insertMany } = makeWriter({});
      const usage = { inputTokens: 100, outputTokens: 50, estimated };
      const thinkingTrace: unknown = {
        requested: { enabled: false, effort: 'arbitrary text', budgetTokens: 0, secret: 'drop' },
        attempts: [
          {
            leg: 'primary',
            index: 0,
            sent: { effort: 'medium', payload: 'drop' },
            mapping: 'clamped',
            reasoningTokens: 0,
          },
          { leg: 'primary', index: 0, sent: { effort: 'high' } },
          { leg: 'personally identifying text', index: 0, sent: {} },
        ],
      };
      writer.enqueue(
        draft({ usage, thinkingTrace: thinkingTrace as RequestLogDraft['thinkingTrace'] & object }),
      );
      writer.enqueue(draft({ usage }));
      await writer.flush();
      const [, rows] = insertMany.mock.calls[0] as [Principal, Record<string, unknown>[]];
      expect(rows[0]).toMatchObject({
        thinkingTrace: {
          requested: { enabled: false, budgetTokens: 0 },
          attempts: [
            {
              leg: 'primary',
              index: 0,
              sent: { effort: 'medium' },
              mapping: 'clamped',
              reasoningTokens: 0,
            },
          ],
        },
        cost: computeCost(usage, snapshot(), 'openai_compatible'),
        inputTokens: 100,
        outputTokens: 50,
        usageEstimated: estimated,
        priceVersionId: 'v1',
      });
      expect(JSON.stringify(rows[0]?.['thinkingTrace'])).not.toMatch(/arbitrary|drop|identifying/);
      expect(rows[1]).toHaveProperty('thinkingTrace', null);
    },
  );
});

describe('LogWriter', () => {
  it('resolves price + cost and inserts on flush', async () => {
    const { writer, insertMany, resolveForModel } = makeWriter({});
    writer.enqueue(draft());
    await writer.flush();
    expect(resolveForModel).toHaveBeenCalledTimes(1);
    expect(insertMany).toHaveBeenCalledTimes(1);
    const [, rows] = insertMany.mock.calls[0] as [
      Principal,
      { cost: number; inputPriceSnapshot: number }[],
    ];
    // 10/1e6*2.5 + 5/1e6*10 = 0.0000250 + 0.0000500 = 0.000075
    expect(rows[0]!.cost).toBeCloseTo(0.000075, 9);
    expect(rows[0]!.inputPriceSnapshot).toBe(2.5);
  });

  it('carries the decision-time scope beside the epoch, both null when absent (add-per-agent-calibration)', async () => {
    // The pair is the key: both counters default to 0 and advance on their own
    // events, so an epoch with no scope cannot say whose evidence a row is.
    // This test exists because the field WAS silently dropped once — a spread
    // of an unknown property is not an excess-property error in TypeScript, so
    // the stamp typechecked and never reached the column.
    const { writer, insertMany } = makeWriter({});
    writer.enqueue(draft({ structuralEpoch: 3, structuralScope: 'agent' }));
    writer.enqueue(draft({ id: randomUUID(), structuralEpoch: 3, structuralScope: 'tenant' }));
    writer.enqueue(draft({ id: randomUUID() })); // non-auto: neither is stamped
    await writer.flush();
    const [, rows] = insertMany.mock.calls[0] as [
      Principal,
      { structuralEpoch: number | null; structuralScope: string | null }[],
    ];
    expect(rows.map((r) => [r.structuralScope, r.structuralEpoch])).toEqual([
      ['agent', 3],
      ['tenant', 3],
      [null, null],
    ]);
  });

  it('maps the per-attempt trail to the attempt_failures column, null when absent (add-fallback-attempt-detail)', async () => {
    const { writer, insertMany } = makeWriter({});
    const attemptFailures = [
      {
        index: 0,
        providerId: 'p1',
        model: 'a',
        kind: 'unavailable',
        status: 529,
        dispatched: true,
      },
      {
        index: 1,
        providerId: 'p2',
        model: 'b',
        kind: 'unavailable',
        dispatched: false,
        terminal: true,
      },
    ];
    writer.enqueue(draft({ status: 'error', attemptFailures }));
    writer.enqueue(draft({ id: randomUUID() }));
    await writer.flush();
    const [, rows] = insertMany.mock.calls[0] as [
      Principal,
      { attemptFailures: unknown; status: string }[],
    ];
    const errorRow = rows.find((r) => r.status === 'error')!;
    const successRow = rows.find((r) => r.status === 'success')!;
    expect(errorRow.attemptFailures).toEqual(attemptFailures);
    expect(successRow.attemptFailures).toBeNull();
  });

  it('records the snapshot priceSource verbatim on BOTH ledgers (add-native-price-fallback)', async () => {
    const native = { ...snapshot(), source: 'native_family' as const };
    const { writer, insertMany, attemptInsertMany } = makeWriter({
      resolveForModel: jest.fn().mockResolvedValue(native),
    });
    writer.enqueue(draft({ id: 'L1' }));
    writer.enqueueAttempt(attemptDraft({ id: 'A1', requestLogId: 'L1' }));
    await writer.flush();
    const [, logRows] = insertMany.mock.calls[0] as [unknown, { priceSource: string }[]];
    expect(logRows[0]!.priceSource).toBe('native_family');
    const [, attemptRows] = attemptInsertMany.mock.calls[0] as [unknown, { priceSource: string }[]];
    expect(attemptRows[0]!.priceSource).toBe('native_family');
    // And an unpriced draft records null, not a stale source.
    const { writer: w2, insertMany: i2 } = makeWriter({
      resolveForModel: jest.fn().mockResolvedValue(null),
    });
    w2.enqueue(draft({ id: 'L2' }));
    await w2.flush();
    const [, unpriced] = i2.mock.calls[0] as [unknown, { priceSource: string | null }[]];
    expect(unpriced[0]!.priceSource).toBeNull();
  });

  it('passes the listed cache rates of a draft to the price lookup on BOTH ledgers (add-batch-cache-pricing)', async () => {
    // The writer copies the listed fields one by one into `resolveForModel`'s model
    // literal, once for the request_log row and once for the request_attempt row. A
    // literal that left the cache rates out would record a listed-priced cached
    // request as an unknown cost on that ledger alone.
    const listed = {
      listedInputPricePer1m: 4,
      listedOutputPricePer1m: 16,
      listedCacheReadPricePer1m: 0.4,
      listedCacheWritePricePer1m: 5,
    };
    const resolveForModel = jest.fn().mockResolvedValue(snapshot());
    const { writer } = makeWriter({ resolveForModel });
    const base = draft({ id: 'L1' });
    writer.enqueue({ ...base, pricing: { ...base.pricing, ...listed } });
    const att = attemptDraft({ id: 'A1', requestLogId: 'L1' });
    writer.enqueueAttempt({ ...att, pricing: { ...att.pricing, ...listed } });
    await writer.flush();
    expect(resolveForModel).toHaveBeenCalledTimes(2); // one per ledger
    for (const [model] of resolveForModel.mock.calls as [Record<string, unknown>][]) {
      expect(model).toMatchObject(listed);
    }
  });

  it('hands the dispatch-time billing mode to the price lookup on BOTH ledgers, beside the kind (stop-pricing-subscriptions D13)', async () => {
    // The writer reads the mode from the draft, never from the provider row: the draft carries the
    // values captured at dispatch, so an edit made while the request was in flight cannot change the
    // recorded price source. A call that dropped the argument would record a flat-rate or free
    // custom provider as per-token on that ledger alone.
    const resolveForModel = jest.fn().mockResolvedValue(snapshot());
    const { writer } = makeWriter({ resolveForModel });
    const base = draft({ id: 'B1' });
    writer.enqueue({
      ...base,
      pricing: { ...base.pricing, providerKind: 'custom', billingMode: 'flat_rate' },
    });
    const att = attemptDraft({ id: 'BA1', requestLogId: 'B1' });
    writer.enqueueAttempt({
      ...att,
      pricing: { ...att.pricing, providerKind: 'custom', billingMode: 'free' },
    });
    await writer.flush();
    expect(resolveForModel).toHaveBeenCalledTimes(2);
    const calls = resolveForModel.mock.calls as [unknown, string | null, string, Date, string][];
    // (model, baseUrl, kind, at, billingMode): the kind and the mode of EACH draft.
    expect(calls.map((c) => [c[2], c[4]]).sort()).toEqual([
      ['custom', 'flat_rate'],
      ['custom', 'free'],
    ]);
  });

  it('records what the resolver answers for a flat-rate or free draft: included, a zero cost and the zero snapshots, on both ledgers (stop-pricing-subscriptions D1/D2)', async () => {
    const zero = (source: 'included' | 'provider'): PriceSnapshot =>
      snapshot({
        priceVersionId: null,
        modelKey: null,
        inputPricePer1m: 0,
        outputPricePer1m: 0,
        cacheReadPricePer1m: 0,
        cacheWritePricePer1m: 0,
        cacheWrite1hPricePer1m: 0,
        isFree: source === 'provider',
        source,
        validFrom: null,
      });
    for (const source of ['included', 'provider'] as const) {
      const { writer, insertMany, attemptInsertMany } = makeWriter({
        resolveForModel: jest.fn().mockResolvedValue(zero(source)),
      });
      const base = draft({ id: 'Z1' });
      // Cached reads and a write on an Anthropic-protocol upstream: the null-rate trap.
      writer.enqueue({
        ...base,
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 400,
          cacheWriteTokens: 30,
          estimated: false,
        },
        pricing: {
          ...base.pricing,
          providerKind: 'custom',
          billingMode: source === 'included' ? 'flat_rate' : 'free',
          providerProtocol: 'anthropic_compatible',
        },
      });
      const att = attemptDraft({ id: 'ZA1', requestLogId: 'Z1' });
      writer.enqueueAttempt({
        ...att,
        pricing: { ...att.pricing, providerKind: 'custom', billingMode: 'flat_rate' },
      });
      await writer.flush();
      const [, rows] = insertMany.mock.calls[0] as [Principal, Record<string, unknown>[]];
      expect(rows[0]).toMatchObject({
        priceSource: source,
        providerKind: 'custom',
        inputPriceSnapshot: 0,
        outputPriceSnapshot: 0,
        cacheReadPriceSnapshot: 0,
        cacheWritePriceSnapshot: 0,
        cacheWrite1hPriceSnapshot: 0,
        cost: 0,
      });
      const [, attempts] = attemptInsertMany.mock.calls[0] as [
        Principal,
        Record<string, unknown>[],
      ];
      expect(attempts[0]).toMatchObject({
        priceSource: source,
        providerKind: 'custom',
        inputPriceSnapshot: 0,
        cost: 0,
      });
    }
  });

  it('batches per principal (a deleted owner cannot poison another tenant)', async () => {
    const { writer, insertMany } = makeWriter({});
    writer.enqueue(draft({ principal: userPrincipal('u1') }));
    writer.enqueue(draft({ principal: userPrincipal('u2') }));
    await writer.flush();
    expect(insertMany).toHaveBeenCalledTimes(2); // one batch per principal
  });

  it('retries a failing insert then drops without throwing', async () => {
    const insertMany = jest.fn().mockRejectedValue(new Error('db down'));
    const { writer } = makeWriter({ insertMany });
    writer.enqueue(draft());
    await expect(writer.flush()).resolves.toBeUndefined(); // never throws
    expect(insertMany).toHaveBeenCalledTimes(CONFIG.maxRetries + 1); // tried then dropped
  });

  it('retries a failing PRICE lookup too (the whole attempt is wrapped)', async () => {
    const resolveForModel = jest.fn().mockRejectedValue(new Error('pricing db down'));
    const { writer, insertMany } = makeWriter({ resolveForModel });
    writer.enqueue(draft());
    await expect(writer.flush()).resolves.toBeUndefined();
    expect(resolveForModel).toHaveBeenCalledTimes(CONFIG.maxRetries + 1);
    expect(insertMany).not.toHaveBeenCalled(); // never reached insert
  });

  // pricing-catalog, "Resolution that does not depend on the catalog does not read it":
  // a catalog read failure SHALL NOT fail a row whose price does not depend on the
  // catalog — and that row must still be WRITTEN, not merely resolved. A plan/free row
  // and a metered row for the same owner share one insert group, so the group must
  // isolate the failing lookup instead of rejecting the whole insert.
  it('a plan row is still written when a SIBLING draft in its group fails its price lookup', async () => {
    const zero = (): PriceSnapshot => ({
      priceVersionId: null,
      modelKey: null,
      inputPricePer1m: 0,
      outputPricePer1m: 0,
      cacheReadPricePer1m: 0,
      cacheWritePricePer1m: 0,
      cacheWrite1hPricePer1m: 0,
      cacheWrite1hBasis: null,
      isFree: false,
      source: 'included',
      validFrom: null,
      mode: 'sync',
    });
    // The metered draft's lookup fails through the whole retry budget; the plan draft's
    // resolves every time (its price never depends on the catalog).
    const resolveForModel = jest.fn((model: { externalModelId: string }) =>
      model.externalModelId === 'metered'
        ? Promise.reject(new Error('pricing db down'))
        : Promise.resolve(zero()),
    );
    const { writer, insertMany } = makeWriter({ resolveForModel });
    writer.enqueue(
      draft({
        id: 'L-plan',
        pricing: {
          ...draft().pricing,
          externalModelId: 'plan',
          providerKind: 'subscription',
        },
      }),
    );
    writer.enqueue(
      draft({ id: 'L-metered', pricing: { ...draft().pricing, externalModelId: 'metered' } }),
    );
    await expect(writer.flush()).resolves.toBeUndefined();
    // The plan row landed with its included snapshot and a known zero cost.
    const inserted = insertMany.mock.calls.flatMap(
      (c) => (c as [Principal, { id: string; priceSource: string; cost: number }[]])[1],
    );
    expect(inserted.map((r) => r.id)).toEqual(['L-plan']);
    expect(inserted[0]!.priceSource).toBe('included');
    expect(inserted[0]!.cost).toBe(0);
    // The metered row alone was retried to the budget and dropped; the plan row's own
    // lookup ran once, because a retry re-resolves ONLY the drafts that failed.
    expect(resolveForModel).toHaveBeenCalledTimes(1 + (CONFIG.maxRetries + 1));
  });

  it('a resolved ATTEMPT row is still written when a sibling attempt fails its price lookup', async () => {
    const resolveForModel = jest.fn((model: { externalModelId: string }) =>
      model.externalModelId === 'metered'
        ? Promise.reject(new Error('pricing db down'))
        : Promise.resolve(snapshot()),
    );
    const { writer, insertMany, attemptInsertMany } = makeWriter({ resolveForModel });
    const parent = draft({ id: 'L1' });
    writer.enqueue(parent);
    writer.enqueueAttempt(
      attemptDraft({
        id: 'A-plan',
        requestLogId: 'L1',
        pricing: { ...attemptDraft().pricing, externalModelId: 'plan' },
      }),
    );
    writer.enqueueAttempt(
      attemptDraft({
        id: 'A-metered',
        requestLogId: 'L1',
        pricing: { ...attemptDraft().pricing, externalModelId: 'metered' },
      }),
    );
    await writer.flush();
    expect(insertMany).toHaveBeenCalled();
    const attempts = attemptInsertMany.mock.calls.flatMap(
      (c) => (c as [Principal, { id: string }[]])[1],
    );
    expect(attempts.map((r) => r.id)).toEqual(['A-plan']);
  });

  it('emits cost once and never re-inserts a row already written before a sibling failed', async () => {
    // The plan row is inserted on the first attempt; the metered sibling fails its lookup
    // and is retried. The retry must not insert (or re-emit) the row that already landed.
    let calls = 0;
    const resolveForModel = jest.fn((model: { externalModelId: string }) => {
      if (model.externalModelId !== 'metered') return Promise.resolve(snapshot());
      calls += 1;
      return calls === 1
        ? Promise.reject(new Error('pricing db down'))
        : Promise.resolve(snapshot());
    });
    const { writer, insertMany, metrics } = makeWriter({ resolveForModel });
    writer.enqueue(draft({ id: 'L-a', pricing: { ...draft().pricing, externalModelId: 'a' } }));
    writer.enqueue(
      draft({ id: 'L-b', pricing: { ...draft().pricing, externalModelId: 'metered' } }),
    );
    await writer.flush();
    const inserted = insertMany.mock.calls.flatMap((c) => (c as [Principal, { id: string }[]])[1]);
    expect(inserted.map((r) => r.id).sort()).toEqual(['L-a', 'L-b']);
    expect(inserted.filter((r) => r.id === 'L-a')).toHaveLength(1);
    // Exactly one cost series emission per distinct row, never doubled by the retry.
    const text = await metrics.metricsText();
    expect(text).toContain('polyrouter_cost_microusd_total{provider="openai",model="a"} 75');
    expect(text).toContain('polyrouter_cost_microusd_total{provider="openai",model="metered"} 75');
  });

  it('a failed insert is logged without its bound parameters, so no client tag (add-request-id-echo-and-tag)', async () => {
    const cause = Object.assign(new Error('connection terminated'), { code: '57P01' });
    // The shape drizzle-orm throws: the statement and every bound value in the message.
    const failure = new Error('Failed query: insert into "request_log"\nparams: cron:secret-job', {
      cause,
    });
    const insertMany = jest.fn().mockRejectedValue(failure);
    const attemptInsertMany = jest.fn().mockRejectedValue(failure);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // Two writers: an attempt is only inserted once its parent row has landed.
    const parent = makeWriter({ insertMany }).writer;
    parent.enqueue(draft({ clientTag: 'cron:secret-job' }));
    await parent.flush();
    const ledger = makeWriter({ attemptInsertMany }).writer;
    ledger.enqueue(draft({ id: 'L1', clientTag: 'cron:secret-job' }));
    ledger.enqueueAttempt(attemptDraft({ requestLogId: 'L1' }));
    await ledger.flush();
    const lines = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(lines.filter((l) => l.includes('57P01 connection terminated'))).toHaveLength(2);
    expect(lines.join('\n')).not.toContain('cron:secret-job');
  });

  it('drops the oldest on queue overflow, still flushing the rest', async () => {
    const { writer, insertMany } = makeWriter({});
    for (let i = 0; i < CONFIG.maxQueue + 2; i++) writer.enqueue(draft({ id: `d${i}` }));
    await writer.flush();
    const [, rows] = insertMany.mock.calls[0] as [Principal, { id: string }[]];
    expect(rows.length).toBe(CONFIG.maxQueue); // 2 oldest dropped
    expect(rows.some((r) => r.id === 'd0')).toBe(false);
  });

  // --- #21 metrics at the writer ---

  it('emits cost exactly once when the first insert fails and the retry succeeds', async () => {
    const insertMany = jest
      .fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue(undefined);
    const { writer, metrics } = makeWriter({ insertMany });
    writer.enqueue(draft());
    await writer.flush();
    expect(insertMany).toHaveBeenCalledTimes(2); // failed once, then succeeded
    // 0.000075 USD → 75 µ$, counted ONCE despite the retry rebuilding rows.
    expect(await metrics.metricsText()).toContain(
      'polyrouter_cost_microusd_total{provider="openai",model="gpt-4o"} 75',
    );
  });

  it('emits no cost for unpriced rows or dropped batches; drops hit the counter', async () => {
    // Unpriced: no snapshot → cost null → no cost series.
    const unpriced = makeWriter({ resolveForModel: jest.fn().mockResolvedValue(null) });
    unpriced.writer.enqueue(draft());
    await unpriced.writer.flush();
    expect(await unpriced.metrics.metricsText()).not.toContain('polyrouter_cost_microusd_total{');

    // Give-up: every insert fails → the row drops, no cost, drop counter = 1.
    const failing = makeWriter({ insertMany: jest.fn().mockRejectedValue(new Error('db down')) });
    failing.writer.enqueue(draft());
    await failing.writer.flush();
    const text = await failing.metrics.metricsText();
    expect(text).not.toContain('polyrouter_cost_microusd_total{');
    expect(text).toContain('polyrouter_log_rows_dropped_total 1');
  });

  it('counts queue-overflow drops on the same counter', async () => {
    const { writer, metrics } = makeWriter({});
    for (let i = 0; i < CONFIG.maxQueue + 2; i++) writer.enqueue(draft({ id: `q${i}` }));
    await writer.flush();
    expect(await metrics.metricsText()).toContain('polyrouter_log_rows_dropped_total 2');
  });

  // --- E5.1: the shutdown flush drains to completion, bounded ---

  it('the shutdown drain writes a draft enqueued while a flush is in flight', async () => {
    let resolveFirst!: () => void;
    const firstInsert = new Promise<void>((r) => (resolveFirst = () => r()));
    const insertMany = jest.fn().mockReturnValueOnce(firstInsert).mockResolvedValue(undefined);
    const { writer } = makeWriter({ insertMany });
    writer.enqueue(draft({ id: 'first' }));
    const first = writer.flush(); // flush #1 — insertMany pending on 'first'
    writer.enqueue(draft({ id: 'late' })); // enqueued AFTER flush #1's splice
    const shutdown = writer.onApplicationShutdown(); // coalesces, then re-drains
    resolveFirst();
    await Promise.all([first, shutdown]);
    expect(insertMany).toHaveBeenCalledTimes(2); // NOT a silent no-op
    const secondRows = insertMany.mock.calls[1]![1] as { id: string }[];
    expect(secondRows.map((r) => r.id)).toEqual(['late']); // the late draft survived
  });

  it('body drafts are BYTE-evicted oldest-first under queue pressure, with counted drops (add-body-capture)', async () => {
    // Queue budget below two cap-sized bodies: the second enqueue must evict
    // the FIRST draft's bodies (log rows untouched) and count the drop.
    const h = makeWriter({});
    const bodies = (tag: string) => [
      {
        direction: 'request' as const,
        content: tag.repeat(600), // ~600B per body
        bytes: 600,
        truncated: false,
        partial: false,
        epoch: 0,
        capturedAt: new Date('2026-07-15T00:00:00Z'),
      },
    ];
    (h.writer as unknown as { bodyCfg: { queueBudgetBytes: number } }).bodyCfg.queueBudgetBytes =
      1000;
    const first = draft({ id: 'B1' });
    first.bodies = bodies('a');
    const second = draft({ id: 'B2' });
    second.bodies = bodies('b');
    h.writer.enqueue(first);
    h.writer.enqueue(second);
    expect(first.bodies).toBeUndefined(); // oldest bodies evicted, draft kept
    expect(second.bodies).toBeDefined();
    await h.writer.flush();
    expect(h.insertMany).toHaveBeenCalledTimes(1); // BOTH log rows still landed
    const db = (h.writer as unknown as { db: { bodyCapture: { incrementDropped: jest.Mock } } }).db;
    expect(db.bodyCapture.incrementDropped).toHaveBeenCalledWith(expect.anything(), 1);
  });

  it('a concurrent enqueue during a blocked flush DROPS its bodies rather than busting the byte budget', async () => {
    let releaseInsert!: () => void;
    const gate = new Promise<void>((r) => (releaseInsert = r));
    const h = makeWriter({
      insertMany: jest.fn().mockImplementation(async () => {
        await gate; // the flush holds its spliced batch mid-insert
      }),
    });
    const w = h.writer as unknown as {
      bodyCfg: { queueBudgetBytes: number };
      bodyBytesQueued: number;
    };
    w.bodyCfg.queueBudgetBytes = 1000;
    const mk = (id: string) => {
      const d = draft({ id });
      d.bodies = [
        {
          direction: 'request' as const,
          content: 'z'.repeat(600),
          bytes: 600,
          truncated: false,
          partial: false,
          epoch: 0,
          capturedAt: new Date('2026-07-15T00:00:00Z'),
        },
      ];
      return d;
    };
    h.writer.enqueue(mk('F1'));
    const inFlight = h.writer.flush(); // splices F1; insert blocks on the gate
    const second = mk('F2');
    h.writer.enqueue(second); // nothing evictable (queue empty) → must drop, not exceed
    expect(second.bodies).toBeUndefined();
    expect(w.bodyBytesQueued).toBeLessThanOrEqual(1000);
    releaseInsert();
    await inFlight;
  });

  it('the shutdown drain terminates on a hung insert, counting the rows as dropped', async () => {
    const insertMany = jest.fn().mockReturnValue(new Promise<void>(() => undefined)); // never resolves
    const { writer, metrics } = makeWriter({
      insertMany,
      config: { opTimeoutMs: 20, backoffMs: 1 },
    });
    writer.enqueue(draft({ id: 'stuck' }));
    await writer.onApplicationShutdown(); // MUST NOT hang
    expect(insertMany).toHaveBeenCalledTimes(CONFIG.maxRetries + 1); // timed out each attempt
    expect(await metrics.metricsText()).toContain('polyrouter_log_rows_dropped_total 1');
  });

  it('a log + its attempt enqueued during a flush are written in one cycle, attempt after log', async () => {
    let resolveFirst!: () => void;
    const order: string[] = [];
    const firstInsert = new Promise<void>((r) => (resolveFirst = () => r()));
    const insertMany = jest
      .fn()
      .mockReturnValueOnce(firstInsert)
      .mockImplementation((_p: unknown, rows: { id: string }[]) => {
        order.push(`log:${rows.map((r) => r.id).join(',')}`);
        return Promise.resolve();
      });
    const attemptInsertMany = jest
      .fn()
      .mockImplementation((_p: unknown, rows: { id: string }[]) => {
        order.push(`attempt:${rows.map((r) => r.id).join(',')}`);
        return Promise.resolve();
      });
    const { writer } = makeWriter({ insertMany, attemptInsertMany });
    writer.enqueue(draft({ id: 'L1' }));
    const first = writer.flush(); // flush #1 — pending on L1
    writer.enqueue(draft({ id: 'L2' })); // a NEW log + its attempt during the in-flight flush
    writer.enqueueAttempt(attemptDraft({ id: 'A2', requestLogId: 'L2' }));
    const shutdown = writer.onApplicationShutdown();
    resolveFirst();
    await Promise.all([first, shutdown]);
    // L2 (parent) is written before A2 (child) in the same cycle — no FK-order drop.
    expect(order).toEqual(['log:L2', 'attempt:A2']);
  });

  // --- A-14: an orphaned attempt must not FK-poison its per-owner batch ---

  it('drops an orphaned attempt without dropping its valid siblings', async () => {
    const attemptInsertMany = jest.fn().mockResolvedValue(undefined);
    const { writer, metrics } = makeWriter({ attemptInsertMany });
    // A valid parent+attempt pair, plus an attempt whose parent 'L-missing' was never
    // enqueued — all owner u1, so pre-fix they share ONE insertMany batch.
    writer.enqueue(draft({ id: 'L-ok' }));
    writer.enqueueAttempt(attemptDraft({ id: 'A-ok', requestLogId: 'L-ok' }));
    writer.enqueueAttempt(attemptDraft({ id: 'A-orphan', requestLogId: 'L-missing' }));
    await writer.flush();
    // Only the attempt whose parent was written this cycle reaches the insert; the
    // orphan (which would FK-violate and fail the whole batch) is filtered out first.
    const insertedAttemptIds = attemptInsertMany.mock.calls.flatMap(
      ([, rows]: [unknown, { id: string }[]]) => rows.map((r) => r.id),
    );
    expect(insertedAttemptIds).toEqual(['A-ok']);
    // The orphan is a counted/logged drop, never a silent loss.
    expect(await metrics.metricsText()).toContain('polyrouter_log_rows_dropped_total 1');
  });

  it('a threshold-triggered flush keeps a same-tick parent+attempt in one cycle (A-14 race)', async () => {
    const attemptInsertMany = jest.fn().mockResolvedValue(undefined);
    // batchSize=1: enqueue(parent) crosses the threshold. A synchronous flush would
    // splice the log queue before the attempt (enqueued in the SAME tick) lands,
    // orphaning it. The deferred (microtask) flush must keep them together.
    const { writer } = makeWriter({ attemptInsertMany, config: { batchSize: 1 } });
    writer.enqueue(draft({ id: 'P' })); // hits batchSize → schedules a microtask flush
    writer.enqueueAttempt(attemptDraft({ id: 'C', requestLogId: 'P' })); // same tick, after
    await writer.onApplicationShutdown(); // drain to completion
    const attemptIds = attemptInsertMany.mock.calls.flatMap(
      ([, rows]: [unknown, { id: string }[]]) => rows.map((r) => r.id),
    );
    expect(attemptIds).toEqual(['C']); // inserted, NOT dropped as an orphan
  });

  it('orphans an attempt whose parent log insert gave up (parent never durable)', async () => {
    const insertMany = jest.fn().mockRejectedValue(new Error('db down')); // parent always fails
    const attemptInsertMany = jest.fn().mockResolvedValue(undefined);
    const { writer } = makeWriter({ insertMany, attemptInsertMany });
    writer.enqueue(draft({ id: 'L-fail' }));
    writer.enqueueAttempt(attemptDraft({ id: 'A-child', requestLogId: 'L-fail' }));
    await writer.flush();
    // Parent never became durable → its child is orphaned and not inserted (rather than
    // repeatedly FK-failing the attempt batch).
    expect(attemptInsertMany).not.toHaveBeenCalled();
  });
});

// zero-cost-unbilled-errors D3: the writer derives (cost, billed) TOGETHER from the
// draft's verdict + status, so the `request_log_not_billed_consistent` CHECK can
// never be violated from here.
describe('LogWriter not-billed rows (zero-cost-unbilled-errors)', () => {
  type Row = {
    cost: number | null;
    billed: boolean;
    status: string;
    inputTokens: number;
    outputTokens: number;
    usageEstimated: boolean;
    inputPriceSnapshot: number | null;
    priceSource: string | null;
    priceVersionId: string | null;
  };
  const estimated = { inputTokens: 54_040, outputTokens: 0, estimated: true } as const;
  const rowOf = (insertMany: jest.Mock, i = 0): Row =>
    (insertMany.mock.calls[0] as [Principal, Row[]])[1][i]!;

  it('writes cost 0 + billed false, and still stores the snapshot, source, tokens and estimate flag', async () => {
    const native = { ...snapshot(), source: 'native_family' as const };
    const { writer, insertMany, resolveForModel } = makeWriter({
      resolveForModel: jest.fn().mockResolvedValue(native),
    });
    writer.enqueue(draft({ status: 'error', billed: false, usage: estimated }));
    await writer.flush();
    // The snapshot is still resolved: it is the rate that WOULD have applied.
    expect(resolveForModel).toHaveBeenCalledTimes(1);
    expect(rowOf(insertMany)).toMatchObject({
      cost: 0,
      billed: false,
      status: 'error',
      inputTokens: 54_040,
      outputTokens: 0,
      usageEstimated: true,
      inputPriceSnapshot: 2.5,
      priceSource: 'native_family',
      priceVersionId: 'v1',
    });
  });

  it('an UNPRICED not-billed draft writes cost 0 (a known zero), not NULL (unknown)', async () => {
    const { writer, insertMany } = makeWriter({
      resolveForModel: jest.fn().mockResolvedValue(null),
    });
    writer.enqueue(draft({ id: 'nb', status: 'error', billed: false, usage: estimated }));
    writer.enqueue(draft({ id: 'b', status: 'error', billed: true, usage: estimated }));
    await writer.flush();
    const rows = (insertMany.mock.calls[0] as [Principal, (Row & { id: string })[]])[1];
    const notBilled = rows.find((r) => r.id === 'nb')!;
    const billed = rows.find((r) => r.id === 'b')!;
    expect(notBilled.cost).toBe(0);
    expect(notBilled.cost).not.toBeNull();
    expect(notBilled.billed).toBe(false);
    expect(notBilled.inputPriceSnapshot).toBeNull();
    expect(notBilled.priceSource).toBeNull();
    // Contrast: an unpriced BILLED row stays unknown (null), exactly as before.
    expect(billed.cost).toBeNull();
    expect(billed.billed).toBe(true);
  });

  it('a billed draft is written with the byte-identical computed cost and billed true', async () => {
    const { writer, insertMany } = makeWriter({});
    const usage = { inputTokens: 1234, outputTokens: 567, estimated: false } as const;
    writer.enqueue(draft({ id: 'ok', status: 'success', billed: true, usage }));
    writer.enqueue(draft({ id: 'err', status: 'error', billed: true, usage: estimated }));
    await writer.flush();
    const rows = (insertMany.mock.calls[0] as [Principal, (Row & { id: string })[]])[1];
    expect(rows.find((r) => r.id === 'ok')).toMatchObject({
      billed: true,
      cost: computeCost(usage, snapshot(), 'openai_compatible'),
    });
    // A billed ERROR keeps today's estimate cost (a first-event timeout, say).
    const billedError = rows.find((r) => r.id === 'err')!;
    expect(billedError.billed).toBe(true);
    expect(billedError.cost).toBe(computeCost(estimated, snapshot(), 'openai_compatible'));
    expect(billedError.cost).toBeGreaterThan(0);
  });

  it('a cancelled not-billed draft is written not-billed too', async () => {
    const { writer, insertMany } = makeWriter({});
    writer.enqueue(draft({ status: 'cancelled', billed: false, usage: estimated }));
    await writer.flush();
    expect(rowOf(insertMany)).toMatchObject({ cost: 0, billed: false, status: 'cancelled' });
  });

  it('emits a zero to recordCost for a not-billed row and no cost series', async () => {
    const { writer, metrics } = makeWriter({});
    const spy = jest.spyOn(metrics, 'recordCost');
    writer.enqueue(draft({ id: 'nb', status: 'error', billed: false, usage: estimated }));
    writer.enqueue(draft({ id: 'b', status: 'success', billed: true }));
    await writer.flush();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]).toEqual(['openai', 'gpt-4o', 0]);
    expect(spy.mock.calls[1]![2]).toBeGreaterThan(0); // the billed sibling still counts
    // 75 µ$ for the billed row only — the not-billed row added nothing.
    expect(await metrics.metricsText()).toContain(
      'polyrouter_cost_microusd_total{provider="openai",model="gpt-4o"} 75',
    );
  });

  it.each(['success', 'fallback'] as const)(
    'a malformed draft (billed=false with status %s) degrades to billed with its computed cost',
    async (status) => {
      const { writer, insertMany } = makeWriter({});
      const usage = { inputTokens: 10, outputTokens: 5, estimated: false } as const;
      // A sibling valid row in the same owner group must survive: one bad draft must
      // not fail the group's insert (which is retried and then DROPPED).
      writer.enqueue(draft({ id: 'bad', status, billed: false, usage }));
      writer.enqueue(draft({ id: 'sib', status: 'error', billed: false, usage: estimated }));
      await writer.flush();
      expect(insertMany).toHaveBeenCalledTimes(1);
      const rows = (insertMany.mock.calls[0] as [Principal, (Row & { id: string })[]])[1];
      expect(rows).toHaveLength(2);
      const bad = rows.find((r) => r.id === 'bad')!;
      expect(bad.billed).toBe(true);
      expect(bad.cost).toBe(computeCost(usage, snapshot(), 'openai_compatible'));
      expect(bad.cost).toBeGreaterThan(0);
      expect(rows.find((r) => r.id === 'sib')).toMatchObject({ billed: false, cost: 0 });
    },
  );

  it('never writes the marker on the attempt ledger — a superseded cheap call ran', async () => {
    const { writer, attemptInsertMany } = makeWriter({});
    writer.enqueue(draft({ id: 'L1', status: 'error', billed: false, usage: estimated }));
    writer.enqueueAttempt(attemptDraft({ id: 'A1', requestLogId: 'L1' }));
    await writer.flush();
    const [, attemptRows] = attemptInsertMany.mock.calls[0] as [
      unknown,
      (Record<string, unknown> & { cost: number })[],
    ];
    expect('billed' in attemptRows[0]!).toBe(false);
    expect(attemptRows[0]!.cost).toBeGreaterThan(0); // the cheap call keeps its real cost
  });
});

// record-route-legs design D6: `route_legs` has no CHECK, so the writer is its gate. It
// rebuilds the record from the allowlist, drops a leg that breaks a rule, nulls a
// sequence a walk cannot produce, and never fails (or logs) an insert.
describe('routeLegsColumn — the writer rebuilds the route record', () => {
  const cheapLeg = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    leg: 'cheap',
    end: 'exhausted',
    endedMs: 30,
    ...over,
  });
  const primary = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    leg: 'primary',
    end: 'served',
    endedMs: 12,
    servedIndex: 0,
    ...over,
  });
  /** One leg through the sanitizer: the kept leg, or null when it was dropped. */
  const one = (leg: Record<string, unknown>): unknown => {
    const out = routeLegsColumn([leg]);
    return out === null ? null : out[0];
  };
  const FULL: RouteLeg[] = [
    {
      leg: 'cheap',
      end: 'stopped',
      endedMs: 40,
      stopped: { index: 1, model: 'cheap-b', sent: true, kind: 'unavailable', status: 503 },
      ask: 100_000,
      deferred: [
        { index: 1, model: 'cheap-b', reason: 'capability', capabilities: ['tools', 'vision'] },
        { index: 1, model: 'cheap-b', reason: 'output_cap', cap: 16_384 },
      ],
      clamps: [{ index: 1, model: 'cheap-b', to: 16_384 }],
    },
    { leg: 'escalation', end: 'served', endedMs: 900, servedIndex: 0 },
  ];

  it('keeps every well-formed field a walk produces, exactly', () => {
    expect(routeLegsColumn(FULL)).toEqual(FULL);
    expect(routeLegsColumn([primary()])).toEqual([primary()]);
    expect(routeLegsColumn([cheapLeg()])).toEqual([cheapLeg()]);
    for (const end of ['deadline', 'cancelled'] as const) {
      const leg = cheapLeg({ end, stopped: { index: 0, model: 'm', sent: false } });
      expect(one(leg)).toEqual(leg);
      expect(one(cheapLeg({ end }))).toEqual(cheapLeg({ end })); // between members: no stopper
    }
    // a stopped end with no upstream status (an unclassified error) is well-formed
    const noStatus = cheapLeg({
      end: 'stopped',
      stopped: { index: 0, model: 'm', sent: true, kind: 'unavailable' },
    });
    expect(one(noStatus)).toEqual(noStatus);
  });

  it('rebuilds from the allowlist: unknown fields never reach the column', () => {
    const out = routeLegsColumn([
      {
        ...FULL[0],
        message: 'provider said: secret prompt text',
        stopped: { ...FULL[0]!.stopped, providerId: 'prov-1', message: 'x' },
        deferred: [{ ...FULL[0]!.deferred![1], label: 'Friendly name' }],
        clamps: [{ ...FULL[0]!.clamps![0], providerId: 'prov-1' }],
      },
      { ...FULL[1], prompt: 'hi there' },
    ]);
    expect(out).toEqual([{ ...FULL[0], deferred: [FULL[0]!.deferred![1]] }, FULL[1]]);
    const text = JSON.stringify(out);
    for (const leaked of [
      'message',
      'secret',
      'providerId',
      'prov-1',
      'label',
      'Friendly',
      'prompt',
    ]) {
      expect(text).not.toContain(leaked);
    }
  });

  it('checks every enum: leg, end, deferral reason, capability, error kind', () => {
    expect(one(primary({ leg: 'strong' }))).toBeNull();
    expect(one(primary({ end: 'committed' }))).toBeNull();
    expect(
      one(cheapLeg({ deferred: [{ index: 0, model: 'm', reason: 'cost', cap: 1 }] })),
    ).toBeNull();
    expect(
      one(
        cheapLeg({
          deferred: [{ index: 0, model: 'm', reason: 'capability', capabilities: ['audio'] }],
        }),
      ),
    ).toBeNull();
    // an unknown kind drops the leg: the column holds only the provider-error taxonomy
    expect(
      one(
        cheapLeg({ end: 'stopped', stopped: { index: 0, model: 'm', sent: true, kind: 'teapot' } }),
      ),
    ).toBeNull();
  });

  it.each([
    ['servedIndex -1', primary({ servedIndex: -1 })],
    ['servedIndex 1.5', primary({ servedIndex: 1.5 })],
    ['servedIndex "0"', primary({ servedIndex: '0' })],
    ['endedMs -1', primary({ endedMs: -1 })],
    ['endedMs 2.5', primary({ endedMs: 2.5 })],
    ['endedMs NaN', primary({ endedMs: Number.NaN })],
    ['endedMs Infinity', primary({ endedMs: Infinity })],
    ['endedMs missing', primary({ endedMs: undefined })],
    ['ask -5', primary({ ask: -5, clamps: [{ index: 0, model: 'm', to: 4 }] })],
    ['ask 0.5', primary({ ask: 0.5, clamps: [{ index: 0, model: 'm', to: 4 }] })],
    ['clamp to -1', primary({ clamps: [{ index: 0, model: 'm', to: -1 }] })],
    ['clamp index 0.5', primary({ clamps: [{ index: 0.5, model: 'm', to: 4 }] })],
    [
      'deferral cap 1.5',
      primary({ deferred: [{ index: 1, model: 'm', reason: 'output_cap', cap: 1.5 }] }),
    ],
    [
      'deferral index -2',
      primary({ deferred: [{ index: -2, model: 'm', reason: 'output_cap', cap: 8 }] }),
    ],
    [
      'stopper index -1',
      cheapLeg({ end: 'cancelled', stopped: { index: -1, model: 'm', sent: true } }),
    ],
  ])('drops a leg whose %s is not a non-negative integer', (_name, leg) => {
    expect(routeLegsColumn([leg])).toBeNull();
  });

  it('bounds every model id: 1–256 characters, no control character, well-formed', () => {
    const at = (model: unknown) =>
      one(cheapLeg({ end: 'cancelled', stopped: { index: 0, model, sent: true } }));
    expect(at('m'.repeat(256))).not.toBeNull();
    expect(at('m'.repeat(257))).toBeNull();
    expect(at('')).toBeNull();
    expect(at('gpt-4o\u0000')).toBeNull(); // jsonb cannot store \u0000
    expect(at('gpt\n4o')).toBeNull();
    expect(at('gpt\u007f4o')).toBeNull();
    expect(at('gpt\ud8004o')).toBeNull(); // a lone surrogate jsonb would reject
    expect(at('model-😀')).not.toBeNull(); // a well-formed pair is a character
    expect(at(42)).toBeNull();
    // the same bound on a deferral's and a clamp's model
    expect(
      one(
        primary({ deferred: [{ index: 1, model: 'x'.repeat(300), reason: 'output_cap', cap: 8 }] }),
      ),
    ).toBeNull();
    expect(one(primary({ clamps: [{ index: 0, model: 'a\u0001', to: 8 }] }))).toBeNull();
  });

  it('checks the stopper: sent a boolean, status an integer 100–599', () => {
    const stop = (s: Record<string, unknown>) =>
      one(
        cheapLeg({ end: 'stopped', stopped: { index: 0, model: 'm', kind: 'policy_block', ...s } }),
      );
    expect(stop({ sent: true, status: 451 })).not.toBeNull();
    expect(stop({ sent: true, status: 100 })).not.toBeNull();
    expect(stop({ sent: true, status: 599 })).not.toBeNull();
    expect(stop({ sent: 'true', status: 451 })).toBeNull();
    expect(stop({ status: 451 })).toBeNull(); // sent missing
    expect(stop({ sent: true, status: 99 })).toBeNull();
    expect(stop({ sent: true, status: 600 })).toBeNull();
    expect(stop({ sent: true, status: 451.5 })).toBeNull();
    expect(stop({ sent: true, status: '451' })).toBeNull();
  });

  describe('validates each leg by its end', () => {
    it.each(['served', 'gate_failed', 'replay_failed'])('servedIndex is required on %s', (end) => {
      expect(one(cheapLeg({ end, servedIndex: 2 }))).toEqual(cheapLeg({ end, servedIndex: 2 }));
      expect(one(cheapLeg({ end }))).toBeNull();
    });

    it.each(['exhausted', 'stopped', 'deadline', 'cancelled'])(
      'servedIndex is refused on %s',
      (end) => {
        const stopped = { index: 0, model: 'm', sent: true, kind: 'policy_block' };
        expect(
          one(cheapLeg({ end, servedIndex: 0, ...(end === 'stopped' ? { stopped } : {}) })),
        ).toBeNull();
      },
    );

    it.each(['served', 'gate_failed', 'replay_failed', 'exhausted'])(
      'stopped is refused on %s',
      (end) => {
        const stopped = { index: 0, model: 'm', sent: true };
        const served = end === 'exhausted' ? {} : { servedIndex: 0 };
        expect(one(cheapLeg({ end, stopped, ...served }))).toBeNull();
      },
    );

    it('a stopped end always carries its stopper with a kind', () => {
      expect(one(cheapLeg({ end: 'stopped' }))).toBeNull();
      expect(
        one(cheapLeg({ end: 'stopped', stopped: { index: 0, model: 'm', sent: true } })),
      ).toBeNull();
    });

    it.each(['deadline', 'cancelled'])('kind and status are refused on a %s stopper', (end) => {
      const base = { index: 0, model: 'm', sent: true };
      expect(one(cheapLeg({ end, stopped: { ...base, kind: 'unavailable' } }))).toBeNull();
      expect(one(cheapLeg({ end, stopped: { ...base, status: 503 } }))).toBeNull();
      expect(one(cheapLeg({ end, stopped: base }))).not.toBeNull();
    });

    it.each(['gate_failed', 'replay_failed'])('%s is a cheap-leg end only', (end) => {
      expect(one(primary({ end }))).toBeNull();
      // The escalation leg is dropped; the cheap leg alone is still a walk's sequence.
      expect(
        routeLegsColumn([cheapLeg(), { leg: 'escalation', end, endedMs: 50, servedIndex: 0 }]),
      ).toEqual([cheapLeg()]);
      expect(one(cheapLeg({ end, servedIndex: 0 }))).not.toBeNull();
    });
  });

  it('keeps an executed-leg sequence a walk can produce, and nulls any other', () => {
    const esc = { leg: 'escalation', end: 'served', endedMs: 50, servedIndex: 0 };
    expect(routeLegsColumn([primary()])).not.toBeNull();
    expect(routeLegsColumn([cheapLeg()])).not.toBeNull();
    expect(routeLegsColumn([cheapLeg(), esc])).not.toBeNull();
    expect(routeLegsColumn([esc])).toBeNull();
    expect(routeLegsColumn([esc, cheapLeg()])).toBeNull();
    expect(routeLegsColumn([cheapLeg(), cheapLeg()])).toBeNull();
    expect(routeLegsColumn([primary(), esc])).toBeNull();
    expect(routeLegsColumn([primary(), primary()])).toBeNull();
    expect(routeLegsColumn([cheapLeg(), primary()])).toBeNull();
  });

  it('keeps at most 2 legs, dropping a malformed one first', () => {
    const esc = { leg: 'escalation', end: 'served', endedMs: 50, servedIndex: 0 };
    expect(routeLegsColumn([cheapLeg(), esc, esc])).toEqual([cheapLeg(), esc]);
    // a malformed leg is dropped, and what remains is judged as a sequence
    expect(routeLegsColumn([primary({ end: 'bogus' }), primary()])).toEqual([primary()]);
    // dropping the cheap leg leaves an escalation alone: not a walk's sequence
    expect(routeLegsColumn([cheapLeg({ endedMs: -1 }), esc])).toBeNull();
  });

  it('truncates the deferral and clamp lists at 32', () => {
    const deferred = Array.from({ length: 40 }, (_, i) => ({
      index: i + 1,
      model: `m${i}`,
      reason: 'output_cap',
      cap: 8,
    }));
    const clamps = Array.from({ length: 40 }, (_, i) => ({ index: i, model: `m${i}`, to: 8 }));
    const leg = one(primary({ ask: 100, deferred, clamps })) as RouteLeg;
    expect(leg.deferred).toHaveLength(ROUTE_LEG_LIST_MAX);
    expect(leg.clamps).toHaveLength(ROUTE_LEG_LIST_MAX);
    expect(leg.deferred).toEqual(deferred.slice(0, 32));
  });

  it('drops a leg whose list is malformed: not a list, a bad entry, a bad capability set', () => {
    expect(one(primary({ deferred: 'A' }))).toBeNull();
    expect(one(primary({ clamps: { index: 0 } }))).toBeNull();
    expect(one(primary({ deferred: [null] }))).toBeNull();
    const cap = (capabilities: unknown) =>
      one(primary({ deferred: [{ index: 1, model: 'm', reason: 'capability', capabilities }] }));
    expect(cap(['vision'])).not.toBeNull();
    expect(cap([])).toBeNull();
    expect(cap(['vision', 'vision'])).toBeNull();
    expect(cap('vision')).toBeNull();
  });

  it('keeps the ask only beside an output-cap deferral or a clamp', () => {
    const capOnly = [{ index: 1, model: 'm', reason: 'capability', capabilities: ['tools'] }];
    expect(one(primary({ ask: 100, deferred: capOnly }))).toEqual(primary({ deferred: capOnly }));
    expect(one(primary({ ask: 100 }))).toEqual(primary());
    const outputCap = [{ index: 1, model: 'm', reason: 'output_cap', cap: 8 }];
    expect(one(primary({ ask: 100, deferred: outputCap }))).toEqual(
      primary({ ask: 100, deferred: outputCap }),
    );
  });

  // record-route-legs (codex review of the implementation): an output-cap fact is stated
  // against the request's ask, so a deferral or a clamp without its ask drops the leg.
  it('drops a leg whose output-cap deferral or clamp has no ask', () => {
    const outputCap = [{ index: 1, model: 'm', reason: 'output_cap', cap: 8 }];
    const clamps = [{ index: 0, model: 'm', to: 4 }];
    expect(one(primary({ deferred: outputCap }))).toBeNull();
    expect(one(primary({ clamps }))).toBeNull();
    expect(one(primary({ ask: 100, clamps }))).toEqual(primary({ ask: 100, clamps }));
  });

  it('writes null for anything that leaves no leg', () => {
    for (const v of [
      undefined,
      null,
      [],
      {},
      'primary',
      7,
      [null],
      [[]],
      [primary({ end: 'x' })],
    ]) {
      expect(routeLegsColumn(v)).toBeNull();
    }
  });

  it('never throws, even on a hostile value', () => {
    const hostile = [
      Object.defineProperty({}, 'leg', {
        get() {
          throw new Error('boom');
        },
        enumerable: true,
      }),
    ];
    expect(() => routeLegsColumn(hostile)).not.toThrow();
    expect(routeLegsColumn(hostile)).toBeNull();
  });

  it('pins a malformed record to null without failing the batch insert, and logs no value', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const log = jest.spyOn(Logger.prototype, 'log');
    const error = jest.spyOn(Logger.prototype, 'error');
    try {
      const { writer, insertMany, metrics } = makeWriter({});
      const garbage = [
        { leg: 'primary', end: 'served', endedMs: -1, servedIndex: 0, stopped: 'gpt-secret' },
      ] as unknown as RouteLeg[];
      const good: RouteLeg[] = [{ leg: 'primary', end: 'served', endedMs: 4, servedIndex: 0 }];
      writer.enqueue(draft({ id: 'bad', routeLegs: garbage }));
      writer.enqueue(draft({ id: 'good', routeLegs: good }));
      writer.enqueue(draft({ id: 'none' }));
      await writer.flush();
      expect(insertMany).toHaveBeenCalledTimes(1); // one batch, no retry
      const rows = (
        insertMany.mock.calls[0] as [Principal, { id: string; routeLegs: unknown }[]]
      )[1];
      expect(rows.map((r) => [r.id, r.routeLegs])).toEqual([
        ['bad', null],
        ['good', good],
        ['none', null],
      ]);
      expect(await metrics.metricsText()).not.toContain('polyrouter_log_rows_dropped_total 1');
      for (const spy of [warn, log, error]) {
        for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain('gpt-secret');
      }
    } finally {
      warn.mockRestore();
      log.mockRestore();
      error.mockRestore();
    }
  });
});

// record-commit-time task 4.2 (design D3): the writer's defence-in-depth sanitizer — a
// finite non-negative integer within the Postgres `integer` range passes, anything else
// is nulled, and it never throws (an insert can never fail on telemetry).
describe('committedMsColumn — the writer keeps the commit time an integer', () => {
  it.each([0, 412, 2_147_483_647])('keeps %p', (v) => {
    expect(committedMsColumn(v)).toBe(v);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, '412', null, undefined, 2 ** 31, {}])(
    'nulls %p',
    (v) => {
      expect(committedMsColumn(v)).toBeNull();
    },
  );

  it('maps a draft’s commit time onto the row, and null when the draft has none', async () => {
    const { writer, insertMany } = makeWriter({});
    writer.enqueue(draft({ committedMs: 412 }));
    writer.enqueue(draft({ id: randomUUID() }));
    writer.enqueue(draft({ id: randomUUID(), committedMs: -5 }));
    await writer.flush();
    const [, rows] = insertMany.mock.calls[0] as [Principal, { committedMs: number | null }[]];
    expect(rows.map((r) => r.committedMs)).toEqual([412, null, null]);
  });
});

describe('LogWriter client tag (add-request-id-echo-and-tag)', () => {
  it('writes the tag, null without one, and null for an out-of-grammar value', async () => {
    const { writer, insertMany } = makeWriter({});
    writer.enqueue(draft({ clientTag: 'nightly:summarize' }));
    writer.enqueue(draft());
    writer.enqueue(draft({ clientTag: 'has space' }));
    await writer.flush();
    const [, rows] = insertMany.mock.calls[0] as [Principal, { clientTag: string | null }[]];
    expect(rows.map((r) => r.clientTag)).toEqual(['nightly:summarize', null, null]);
  });
});

describe('LogWriter cache-write columns (add-batch-cache-pricing)', () => {
  // The 2048 / 1800 / 248 (148 five-minute + 100 one-hour) / 503 scenario: write 2.50,
  // 1-hour 4, read 0.10, input 2, output 10 per 1M.
  const sonnet = (): PriceSnapshot =>
    snapshot({
      modelKey: 'anthropic:claude-sonnet-5-5',
      inputPricePer1m: 2,
      outputPricePer1m: 10,
      cacheReadPricePer1m: 0.1,
      cacheWritePricePer1m: 2.5,
      cacheWrite1hPricePer1m: 4,
    });
  const split = {
    inputTokens: 2048,
    outputTokens: 503,
    cacheReadTokens: 1800,
    cacheWriteTokens: 248,
    cacheWrite1hTokens: 100,
    estimated: false,
  } as const;
  const anthropicPricing = {
    ...draft().pricing,
    externalModelId: 'claude-sonnet-5-5',
    providerBaseUrl: 'https://api.anthropic.com',
    providerProtocol: 'anthropic_compatible',
  };

  type Cols = {
    id: string;
    cost: number | null;
    cacheWriteTokens: number | null;
    cacheWrite1hTokens: number | null;
    cacheWritePriceSnapshot: number | null;
    cacheWrite1hPriceSnapshot: number | null;
    cacheWrite1hBasis?: string | null;
    cacheWrite1hBasisUrl?: string | null;
  };

  it('writes the 1-hour tokens and the 1-hour price snapshot on BOTH ledgers, and prices the split', async () => {
    const resolveForModel = jest.fn().mockResolvedValue(sonnet());
    const { writer, insertMany, attemptInsertMany } = makeWriter({ resolveForModel });
    writer.enqueue(draft({ id: 'L1', usage: split, pricing: anthropicPricing }));
    writer.enqueueAttempt(
      attemptDraft({ id: 'A1', requestLogId: 'L1', usage: split, pricing: anthropicPricing }),
    );
    await writer.flush();
    const [, logRows] = insertMany.mock.calls[0] as [Principal, Cols[]];
    const [, attemptRows] = attemptInsertMany.mock.calls[0] as [Principal, Cols[]];
    // 2048*2 + 503*10 + 1800*0.1 + 148*2.5 + 100*4 = 10076 micro-dollars.
    for (const row of [logRows[0]!, attemptRows[0]!]) {
      expect(row).toMatchObject({
        cacheWriteTokens: 248,
        cacheWrite1hTokens: 100,
        cacheWritePriceSnapshot: 2.5,
        cacheWrite1hPriceSnapshot: 4,
      });
      // A synchronous snapshot never carries a computed rate, so the synchronous writer
      // states no provenance: both columns stay NULL (add-bridge-cache-policy).
      expect(row.cacheWrite1hBasis ?? null).toBeNull();
      expect(row.cacheWrite1hBasisUrl ?? null).toBeNull();
      expect(row.cost).toBeCloseTo(0.010076, 9);
    }
  });

  it('a 1-hour part with no 1-hour rate is a null cost that the row explains, on both ledgers', async () => {
    const resolveForModel = jest
      .fn()
      .mockResolvedValue({ ...sonnet(), cacheWrite1hPricePer1m: null });
    const { writer, insertMany, attemptInsertMany } = makeWriter({ resolveForModel });
    writer.enqueue(draft({ id: 'L1', usage: split, pricing: anthropicPricing }));
    writer.enqueueAttempt(
      attemptDraft({ id: 'A1', requestLogId: 'L1', usage: split, pricing: anthropicPricing }),
    );
    await writer.flush();
    const [, logRows] = insertMany.mock.calls[0] as [Principal, Cols[]];
    const [, attemptRows] = attemptInsertMany.mock.calls[0] as [Principal, Cols[]];
    for (const row of [logRows[0]!, attemptRows[0]!]) {
      expect(row.cost).toBeNull();
      expect(row.cacheWrite1hTokens).toBe(100);
      expect(row.cacheWrite1hPriceSnapshot).toBeNull();
    }
  });

  it('clamps the 1-hour tokens to the write total, and writes null when there is no breakdown or no total', async () => {
    const { writer, insertMany, attemptInsertMany } = makeWriter({ config: { maxQueue: 100 } });
    const base = { inputTokens: 5, outputTokens: 5, estimated: false } as const;
    const cases: [string, ResolvedUsage, number | null][] = [
      ['clamped', { ...base, cacheWriteTokens: 248, cacheWrite1hTokens: 9999 }, 248],
      ['negative', { ...base, cacheWriteTokens: 248, cacheWrite1hTokens: -5 }, 0],
      ['zero', { ...base, cacheWriteTokens: 248, cacheWrite1hTokens: 0 }, 0],
      ['whole', { ...base, cacheWriteTokens: 248, cacheWrite1hTokens: 100.9 }, 100],
      ['no-breakdown', { ...base, cacheWriteTokens: 248 }, null],
      ['no-total', { ...base, cacheWrite1hTokens: 100 }, null],
      ['nan', { ...base, cacheWriteTokens: 248, cacheWrite1hTokens: Number.NaN }, null],
    ];
    for (const [id, usage] of cases) {
      writer.enqueue(draft({ id: `L-${id}`, usage }));
      writer.enqueueAttempt(attemptDraft({ id: `A-${id}`, requestLogId: `L-${id}`, usage }));
    }
    await writer.flush();
    const [, logRows] = insertMany.mock.calls[0] as [Principal, Cols[]];
    const [, attemptRows] = attemptInsertMany.mock.calls[0] as [Principal, Cols[]];
    for (const [id, , expected] of cases) {
      expect(logRows.find((r) => r.id === `L-${id}`)!.cacheWrite1hTokens).toBe(expected);
      expect(attemptRows.find((r) => r.id === `A-${id}`)!.cacheWrite1hTokens).toBe(expected);
    }
  });

  it("prices an openai_compatible draft's write with no write rate (non-null) and an anthropic_compatible one's as null, on both ledgers", async () => {
    // 1000 uncached input, 4000 read at 1.25, 7000 written, 5 out; input 2.50, no write rate.
    const usage = {
      inputTokens: 1000,
      outputTokens: 5,
      cacheReadTokens: 4000,
      cacheWriteTokens: 7000,
      estimated: false,
    } as const;
    const noWriteRate = snapshot({ cacheReadPricePer1m: 1.25 });
    const resolveForModel = jest.fn().mockResolvedValue(noWriteRate);
    const { writer, insertMany, attemptInsertMany } = makeWriter({ resolveForModel });
    const openai = { ...draft().pricing, providerProtocol: 'openai_compatible' };
    const anthropic = { ...draft().pricing, providerProtocol: 'anthropic_compatible' };
    writer.enqueue(draft({ id: 'L-oai', usage, pricing: openai }));
    writer.enqueue(draft({ id: 'L-ant', usage, pricing: anthropic }));
    writer.enqueueAttempt(
      attemptDraft({ id: 'A-oai', requestLogId: 'L-oai', usage, pricing: openai }),
    );
    writer.enqueueAttempt(
      attemptDraft({ id: 'A-ant', requestLogId: 'L-ant', usage, pricing: anthropic }),
    );
    await writer.flush();
    const [, logRows] = insertMany.mock.calls[0] as [Principal, Cols[]];
    const [, attemptRows] = attemptInsertMany.mock.calls[0] as [Principal, Cols[]];
    for (const rows of [logRows, attemptRows]) {
      const oai = rows.find((r) => r.id.endsWith('oai'))!;
      const ant = rows.find((r) => r.id.endsWith('ant'))!;
      // 1000*2.5 + 5*10 + 4000*1.25 + 7000*2.5 = 25050 micro-dollars.
      expect(oai.cost).toBeCloseTo(0.02505, 9);
      expect(oai.cost).toBe(computeCost(usage, noWriteRate, 'openai_compatible'));
      expect(ant.cost).toBeNull();
      // The rule is a cost rule only: no snapshot gains a write rate.
      for (const r of [oai, ant]) {
        expect(r.cacheWritePriceSnapshot).toBeNull();
        expect(r.cacheWrite1hTokens).toBeNull();
        expect(r.cacheWrite1hPriceSnapshot).toBeNull();
      }
    }
  });

  it('an openai_responses draft takes the same rule, and a snapshot write rate always wins', async () => {
    const usage = {
      inputTokens: 1000,
      outputTokens: 5,
      cacheWriteTokens: 7000,
      estimated: false,
    } as const;
    const resolveForModel = jest
      .fn()
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(snapshot({ cacheWritePricePer1m: 3.125 }));
    const { writer, insertMany } = makeWriter({ resolveForModel });
    const responses = { ...draft().pricing, providerProtocol: 'openai_responses' };
    writer.enqueue(draft({ id: 'no-rate', usage, pricing: responses }));
    writer.enqueue(draft({ id: 'rate', usage, pricing: responses }));
    await writer.flush();
    const [, rows] = insertMany.mock.calls[0] as [Principal, Cols[]];
    // 1000*2.5 + 5*10 + 7000*2.5 = 20050 micros; with a 3.125 write rate: 24425.
    expect(rows.find((r) => r.id === 'no-rate')!.cost).toBeCloseTo(0.02005, 9);
    const premium = rows.find((r) => r.id === 'rate')!;
    expect(premium.cost).toBeCloseTo(0.024425, 9);
    expect(premium.cacheWritePriceSnapshot).toBe(3.125);
  });

  it('a not-billed row is a known zero and still carries its 1-hour snapshot', async () => {
    const resolveForModel = jest.fn().mockResolvedValue(sonnet());
    const { writer, insertMany } = makeWriter({ resolveForModel });
    writer.enqueue(
      draft({ id: 'nb', status: 'error', billed: false, usage: { ...split, estimated: true } }),
    );
    await writer.flush();
    const [, rows] = insertMany.mock.calls[0] as [Principal, Cols[]];
    expect(rows[0]).toMatchObject({
      cost: 0,
      cacheWrite1hPriceSnapshot: 4,
      cacheWrite1hTokens: 100,
    });
  });
});

describe('finish reason writer guard', () => {
  it.each(['stop', 'length', 'tool_use', 'content_filter', 'pause', 'error', 'other'])(
    'allows %s',
    (reason) => {
      expect(finishReasonColumn(reason)).toBe(reason);
    },
  );
  it.each([undefined, null, 'provider details', 'constructor', {}, 42])(
    'discards unknown reason %j',
    (reason) => {
      expect(finishReasonColumn(reason)).toBeNull();
    },
  );
});
