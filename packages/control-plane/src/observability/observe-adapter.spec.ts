// observe-adapter (#21): span + upstream-metric semantics per outcome — the
// paths the e2e cannot drive deterministically (client abort vs infra abort,
// truncation, error events, a never-iterated stream). Uses a real in-memory
// tracer (this file is its own module registry — no cross-spec leakage).
import { SpanStatusCode } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import {
  BatchCancelRefusedError,
  CallCancelledError,
  OPENAI_ADMISSION_PROFILE,
  ProviderError,
  type BatchAdapter,
  type NormalizedRequest,
  type NormalizedResponse,
  type NormalizedStreamEvent,
  type ProviderAdapter,
} from '@polyrouter/data-plane';
import { observeAdapter, observeBatch } from './observe-adapter';
import { ProxyMetrics, type BatchSeamOp } from './proxy-metrics';

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
provider.register();
afterAll(() => provider.shutdown());
beforeEach(() => exporter.reset());

const REQ = { model: 'gpt-4o', messages: [] } as unknown as NormalizedRequest;
const RESPONSE = { content: [] } as unknown as NormalizedResponse;

function events(...evs: NormalizedStreamEvent[]): () => AsyncGenerator<NormalizedStreamEvent> {
  // eslint-disable-next-line @typescript-eslint/require-await -- AsyncGenerator by contract
  return async function* gen(): AsyncGenerator<NormalizedStreamEvent> {
    for (const e of evs) yield e;
  };
}
const START: NormalizedStreamEvent = {
  type: 'message_start',
  id: 'm',
  model: 'x',
  role: 'assistant',
};
const TERMINAL: NormalizedStreamEvent = { type: 'message_delta', stopReason: 'stop' };
const ERROR_EV: NormalizedStreamEvent = {
  type: 'error',
  error: { type: 'overloaded_error', message: 'x' },
} as unknown as NormalizedStreamEvent;

function fakeAdapter(over: Partial<ProviderAdapter> = {}): ProviderAdapter {
  return {
    protocol: 'openai_compatible',
    chat: () => Promise.resolve(RESPONSE),
    chatStream: events(START, TERMINAL),
    listModels: () => Promise.resolve([]),
    testConnection: () => Promise.resolve({ ok: true, models: 0 }),
    ...over,
  };
}

function wrap(
  adapter: ProviderAdapter,
  clientAborted = false,
): { wrapped: ProviderAdapter; metrics: ProxyMetrics } {
  const metrics = new ProxyMetrics();
  const wrapped = observeAdapter(adapter, {
    provider: 'prov',
    clientAborted: () => clientAborted,
    metrics,
  });
  return { wrapped, metrics };
}

async function consume(gen: AsyncGenerator<NormalizedStreamEvent>): Promise<void> {
  for await (const _ of gen) {
    void _; // draining
  }
}

const upstreamSpan = () => exporter.getFinishedSpans().find((s) => s.name === 'upstream');
const outcomeCount = async (m: ProxyMetrics, outcome: string): Promise<boolean> =>
  (await m.metricsText()).includes(
    `polyrouter_upstream_requests_total{provider="prov",model="gpt-4o",outcome="${outcome}"} 1`,
  );

describe('observeAdapter (#21)', () => {
  it('chat success → success outcome, OK span', async () => {
    const { wrapped, metrics } = wrap(fakeAdapter());
    await wrapped.chat(REQ);
    expect(upstreamSpan()!.attributes['polyrouter.outcome']).toBe('success');
    expect(await outcomeCount(metrics, 'success')).toBe(true);
  });

  it('chat throw → error outcome, ERROR span, rethrown', async () => {
    const { wrapped, metrics } = wrap(
      fakeAdapter({ chat: () => Promise.reject(new ProviderError('unavailable', 'boom')) }),
    );
    await expect(wrapped.chat(REQ)).rejects.toThrow('boom');
    expect(upstreamSpan()!.status.code).toBe(SpanStatusCode.ERROR);
    expect(await outcomeCount(metrics, 'error')).toBe(true);
  });

  it('a throw with the CLIENT gone → canceled even when normalized to ProviderError', async () => {
    // A mid-body abort is often converted to ProviderError('unavailable') by the
    // adapter before it reaches the decorator — the client signal is the truth.
    const { wrapped, metrics } = wrap(
      fakeAdapter({ chat: () => Promise.reject(new ProviderError('unavailable', 'terminated')) }),
      true,
    );
    await expect(wrapped.chat(REQ)).rejects.toThrow('terminated');
    const span = upstreamSpan()!;
    expect(span.attributes['polyrouter.outcome']).toBe('canceled');
    expect(span.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(await outcomeCount(metrics, 'canceled')).toBe(true);
  });

  it('a clean terminal stream → success', async () => {
    const { wrapped, metrics } = wrap(fakeAdapter());
    await consume(wrapped.chatStream(REQ));
    expect(upstreamSpan()!.attributes['polyrouter.outcome']).toBe('success');
    expect(await outcomeCount(metrics, 'success')).toBe(true);
  });

  it('a stream ending WITHOUT a terminal stop → error (truncated)', async () => {
    const { wrapped, metrics } = wrap(fakeAdapter({ chatStream: events(START) }));
    await consume(wrapped.chatStream(REQ));
    const span = upstreamSpan()!;
    expect(span.attributes['polyrouter.outcome']).toBe('error');
    expect(span.attributes['polyrouter.truncated']).toBe(true);
    expect(await outcomeCount(metrics, 'error')).toBe(true);
  });

  it('a yielded error event → error, even though nothing throws', async () => {
    const { wrapped, metrics } = wrap(fakeAdapter({ chatStream: events(START, ERROR_EV) }));
    await consume(wrapped.chatStream(REQ));
    expect(upstreamSpan()!.attributes['polyrouter.outcome']).toBe('error');
    expect(await outcomeCount(metrics, 'error')).toBe(true);
  });

  it('consumer abort with the CLIENT gone → canceled (never a provider error)', async () => {
    const { wrapped, metrics } = wrap(fakeAdapter(), true);
    const gen = wrapped.chatStream(REQ);
    await gen.next(); // enter the stream (span starts)
    await gen.return(undefined); // client went away
    const span = upstreamSpan()!;
    expect(span.attributes['polyrouter.outcome']).toBe('canceled');
    expect(span.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(await outcomeCount(metrics, 'canceled')).toBe(true);
  });

  it('consumer abort with the client still there (infra abort/timeout) → error', async () => {
    const { wrapped, metrics } = wrap(fakeAdapter(), false);
    const gen = wrapped.chatStream(REQ);
    await gen.next();
    await gen.return(undefined); // torn down, but NOT by the client
    expect(upstreamSpan()!.attributes['polyrouter.outcome']).toBe('error');
    expect(await outcomeCount(metrics, 'error')).toBe(true);
  });

  it('a never-iterated stream call emits no span and no metric', async () => {
    const { wrapped, metrics } = wrap(fakeAdapter());
    wrapped.chatStream(REQ); // returned but never pulled — no upstream work
    expect(upstreamSpan()).toBeUndefined();
    expect(await metrics.metricsText()).not.toContain('polyrouter_upstream_requests_total{');
  });
});

describe('observeAdapter forwards the batch seam (add-batch-inference D4)', () => {
  const batchSpans = () => exporter.getFinishedSpans().filter((s) => s.name === 'upstream.batch');

  it('carries no seam when the adapter has none', () => {
    const { wrapped } = wrap(fakeAdapter());
    expect(wrapped.batch).toBeUndefined();
  });

  it('wraps every batch call in an upstream.batch span and passes results through untouched', async () => {
    const outcomes = [
      { customId: 'a', ok: true as const, statusCode: 200, response: RESPONSE },
      {
        customId: 'b',
        ok: false as const,
        statusCode: 429,
        kind: 'rate_limit' as const,
        reportedFailed: true,
      },
    ];
    const batch = {
      limits: {
        maxItems: null,
        maxBytes: null,
        customIdPattern: null,
        completionWindowMs: 86_400_000,
        textOnly: false,
        echoesJobId: false,
        cacheLevers: { ttl: false, cacheKey: false },
        admission: OPENAI_ADMISSION_PROFILE,
        idVisibilityLagMs: 0,
      },
      submit: jest.fn(() =>
        Promise.resolve({
          upstreamId: 'up',
          status: 'validating' as const,
          completionWindowMs: 1,
          resultsExpireAt: null,
        }),
      ),
      status: jest.fn(() =>
        Promise.resolve({ status: 'in_progress' as const, counts: null, resultsExpireAt: null }),
      ),
      // eslint-disable-next-line @typescript-eslint/require-await -- async iterable by contract
      results: jest.fn(async function* () {
        yield* outcomes;
      }),
      list: jest.fn(() => Promise.resolve([])),
      cancel: jest.fn(() => Promise.reject(new ProviderError('unavailable', 'nope'))),
    };
    const { wrapped } = wrap(fakeAdapter({ batch }));
    expect(wrapped.batch).toBeDefined();
    expect(wrapped.batch!.limits).toBe(batch.limits);
    const input = { items: [], model: 'm', jobId: 'j' };
    await wrapped.batch!.submit(input);
    expect(batch.submit).toHaveBeenCalledWith(input, undefined);
    await wrapped.batch!.status('up');
    await wrapped.batch!.list();
    await expect(wrapped.batch!.cancel('up')).rejects.toThrow('nope');
    const seen: unknown[] = [];
    for await (const item of wrapped.batch!.results('up')) seen.push(item);
    expect(seen).toEqual(outcomes);

    const ops = batchSpans().map((s) => [
      s.attributes['polyrouter.batch.op'],
      s.attributes['polyrouter.outcome'],
    ]);
    expect(ops).toEqual([
      ['submit', 'success'],
      ['status', 'success'],
      ['list', 'success'],
      ['cancel', 'error'],
      ['results', 'success'],
    ]);
    const results = batchSpans().find((s) => s.attributes['polyrouter.batch.op'] === 'results')!;
    expect(results.attributes['polyrouter.batch.items']).toBe(2);
    // Spans carry ids and counts only — never a custom_id or a body.
    for (const span of batchSpans()) {
      expect(JSON.stringify(span.attributes)).not.toMatch(/customId|"a"|"b"/);
    }
    // No request metric was fed: batch calls are not requests (D10).
    const { metrics } = wrap(fakeAdapter({ batch }));
    expect(await metrics.metricsText()).not.toMatch(/polyrouter_upstream_requests_total\{/);
  });
});

// add-batch-admission-limits task 3.3 (design D15, D16): the refusal sink, and the optional
// `deleteInput` the decorator must forward by name.
describe('observeBatch counts a provider rate limit at the batch seam (add-batch-admission-limits D15)', () => {
  const batchSpans = () => exporter.getFinishedSpans().filter((s) => s.name === 'upstream.batch');
  const LIMITS = {
    maxItems: null,
    maxBytes: null,
    customIdPattern: null,
    completionWindowMs: 86_400_000,
    textOnly: false,
    echoesJobId: false,
    cacheLevers: { ttl: false, cacheKey: false },
    admission: OPENAI_ADMISSION_PROFILE,
    idVisibilityLagMs: 0,
  };
  const INPUT = { items: [], model: 'm', jobId: 'j' };
  const OK_STATUS = { status: 'in_progress' as const, counts: null, resultsExpireAt: null };

  /** A seam whose every method fails with `err`; `results` fails on its FIRST iteration. */
  const failing = (err: Error, extra: Partial<BatchAdapter> = {}): BatchAdapter => ({
    limits: LIMITS,
    submit: () => Promise.reject(err),
    status: () => Promise.reject(err),
    list: () => Promise.reject(err),
    cancel: () => Promise.reject(err),
    // eslint-disable-next-line @typescript-eslint/require-await, require-yield -- throws on first pull
    results: async function* () {
      throw err;
    },
    ...extra,
  });

  /** Drives every seam method once, in a fixed order, swallowing each failure. */
  const driveAll = async (seam: BatchAdapter): Promise<void> => {
    await seam.submit(INPUT).catch(() => undefined);
    await seam.status('up').catch(() => undefined);
    await seam.list().catch(() => undefined);
    await seam.cancel('up').catch(() => undefined);
    try {
      for await (const item of seam.results('up')) void item;
    } catch {
      /* the failure is the point */
    }
  };

  const observed = (seam: BatchAdapter, onRefusal?: (op: BatchSeamOp) => void): BatchAdapter =>
    observeBatch(seam, {
      provider: 'prov',
      clientAborted: () => false,
      ...(onRefusal !== undefined ? { onRefusal } : {}),
    });

  const refusal = (): ProviderError =>
    new ProviderError('rate_limit', 'rate limited', { status: 429 });

  it("raises the sink once per method, under that method's own op", async () => {
    const seen: BatchSeamOp[] = [];
    await driveAll(observed(failing(refusal()), (op) => seen.push(op)));
    expect(seen).toEqual(['submit', 'status', 'list', 'cancel', 'results']);
  });

  it('feeds the refusal series under the provider and the op, and nothing else', async () => {
    const metrics = new ProxyMetrics();
    await driveAll(
      observed(failing(refusal()), (op) => metrics.recordBatchProviderRefusal('prov', op)),
    );
    const text = await metrics.metricsText();
    for (const op of ['submit', 'status', 'list', 'cancel', 'results']) {
      expect(text).toContain(
        `polyrouter_batch_provider_refusals_total{provider="prov",op="${op}"} 1`,
      );
    }
    // A refusal is not a request: the synchronous series are untouched.
    expect(text).not.toMatch(/polyrouter_requests_total\{|polyrouter_upstream_requests_total\{/);
  });

  it('counts only a rate limit: no other failure raises the sink', async () => {
    const others: Error[] = [
      new ProviderError('auth', 'unauthenticated', { status: 401 }),
      new ProviderError('unavailable', 'server error', { status: 500 }),
      new ProviderError('unavailable', 'provider returned a malformed batch'),
      new ProviderError('quota_exhausted', 'quota', { status: 429 }),
      new ProviderError('insufficient_funds', 'funds', { status: 402 }),
      new ProviderError('bad_request', 'bad', { status: 400 }),
      new CallCancelledError(),
      new Error('first-byte timeout'),
      // Looks like a rate limit and is not a ProviderError: never counted.
      Object.assign(new Error('x'), { kind: 'rate_limit' }),
    ];
    for (const err of others) {
      const seen: BatchSeamOp[] = [];
      await driveAll(observed(failing(err), (op) => seen.push(op)));
      expect(seen).toEqual([]);
    }
  });

  it('passes a refused cancel through unchanged, as an error span, and never counts it as a provider refusal (fix-openrouter-batch-visibility-lag)', async () => {
    const err = new BatchCancelRefusedError(403);
    const seen: BatchSeamOp[] = [];
    exporter.reset();
    const seam = observed(failing(err), (op) => seen.push(op));
    // The very instance reaches the caller: the consumers branch on its class.
    await expect(seam.cancel('up')).rejects.toBe(err);
    // A refusal of the cancel route is not a rate limit: the refusal series is untouched.
    expect(seen).toEqual([]);
    const cancelSpan = batchSpans().find((s) => s.attributes['polyrouter.batch.op'] === 'cancel');
    expect(cancelSpan?.attributes['polyrouter.outcome']).toBe('error');
  });

  it('counts a rate limit whatever its status, because the seam classifies by kind', async () => {
    const seen: BatchSeamOp[] = [];
    await driveAll(
      observed(failing(new ProviderError('rate_limit', 'no status')), (op) => seen.push(op)),
    );
    expect(seen).toHaveLength(5);
  });

  it('counts a refusal inside results at the first iteration, and a never-iterated stream nothing', async () => {
    const seen: BatchSeamOp[] = [];
    const seam = observed(failing(refusal()), (op) => seen.push(op));
    const stream = seam.results('up')[Symbol.asyncIterator]();
    expect(seen).toEqual([]);
    await expect(stream.next()).rejects.toThrow('rate limited');
    expect(seen).toEqual(['results']);
    // A stream that yields first and fails later counts once, when it fails.
    const later: BatchSeamOp[] = [];
    const partial = observed(
      failing(refusal(), {
        // eslint-disable-next-line @typescript-eslint/require-await -- async iterable by contract
        results: async function* () {
          yield { customId: 'a', ok: true as const, statusCode: 200, response: RESPONSE };
          throw refusal();
        },
      }),
      (op) => later.push(op),
    );
    const pulled: unknown[] = [];
    await expect(
      (async () => {
        for await (const item of partial.results('up')) pulled.push(item);
      })(),
    ).rejects.toThrow('rate limited');
    expect(pulled).toHaveLength(1);
    expect(later).toEqual(['results']);
    // And one that never starts opens no span and counts nothing.
    const idle: BatchSeamOp[] = [];
    exporter.reset();
    observed(failing(refusal()), (op) => idle.push(op)).results('up');
    expect(idle).toEqual([]);
    expect(batchSpans()).toHaveLength(0);
  });

  it('never changes the call: a sink that throws leaves the thrown error and the span as they were', async () => {
    const err = refusal();
    const seam = observed(failing(err), () => {
      throw new Error('sink exploded');
    });
    await expect(seam.submit(INPUT)).rejects.toBe(err);
    await expect(seam.status('up')).rejects.toBe(err);
    await expect(seam.list()).rejects.toBe(err);
    await expect(seam.cancel('up')).rejects.toBe(err);
    await expect(seam.results('up')[Symbol.asyncIterator]().next()).rejects.toBe(err);
    const outcomes = batchSpans().map((s) => s.attributes['polyrouter.outcome']);
    expect(outcomes).toEqual(['error', 'error', 'error', 'error', 'error']);
  });

  it('counts nothing when no sink is given, and a success never raises it', async () => {
    await expect(observed(failing(refusal())).submit(INPUT)).rejects.toThrow('rate limited');
    const seen: BatchSeamOp[] = [];
    const ok = observed(
      failing(refusal(), {
        submit: () =>
          Promise.resolve({
            upstreamId: 'up',
            status: 'validating' as const,
            completionWindowMs: 1,
            resultsExpireAt: null,
          }),
        status: () => Promise.resolve(OK_STATUS),
      }),
      (op) => seen.push(op),
    );
    await ok.submit(INPUT);
    await ok.status('up');
    expect(seen).toEqual([]);
  });

  describe('deleteInput survives decoration', () => {
    /** A class seam, so an unbound `deleteInput` would lose its `this`. */
    class DeletingSeam {
      readonly limits = LIMITS;
      readonly calls: Array<[string, unknown]> = [];
      private readonly outcome: 'deleted' | 'already_gone' = 'deleted';
      submit = (): Promise<never> => Promise.reject(new Error('unused'));
      status = (): Promise<never> => Promise.reject(new Error('unused'));
      list = (): Promise<never> => Promise.reject(new Error('unused'));
      cancel = (): Promise<never> => Promise.reject(new Error('unused'));
      // eslint-disable-next-line @typescript-eslint/require-await, require-yield -- unused
      async *results(): AsyncGenerator<never> {
        throw new Error('unused');
      }
      deleteInput(id: string, ctx?: unknown): Promise<'deleted' | 'already_gone'> {
        this.calls.push([id, ctx]);
        return Promise.resolve(this.outcome);
      }
    }

    it('is present when the wrapped seam has it, and absent when it has not', () => {
      const inner = new DeletingSeam() as unknown as BatchAdapter;
      expect('deleteInput' in observed(inner)).toBe(true);
      expect('deleteInput' in observed(failing(refusal()))).toBe(false);
      // The same through the adapter decorator, which the synchronous path builds.
      const { wrapped } = wrap(fakeAdapter({ batch: inner }));
      expect(wrapped.batch !== undefined && 'deleteInput' in wrapped.batch).toBe(true);
      const { wrapped: bare } = wrap(fakeAdapter({ batch: failing(refusal()) }));
      expect(bare.batch !== undefined && 'deleteInput' in bare.batch).toBe(false);
    });

    it('is an upstream.batch span with op delete_input, bound to its seam, and passes its arguments', async () => {
      const inner = new DeletingSeam();
      const seam = observed(inner as unknown as BatchAdapter);
      const ctx = { traceId: 't' };
      await expect(seam.deleteInput!('up-1', ctx)).resolves.toBe('deleted');
      expect(inner.calls).toEqual([['up-1', ctx]]);
      const span = batchSpans().find((s) => s.attributes['polyrouter.batch.op'] === 'delete_input');
      expect(span?.attributes['polyrouter.outcome']).toBe('success');
      expect(span?.attributes['polyrouter.provider']).toBe('prov');
    });

    it('never feeds the refusal series, even when the provider rate-limits the delete', async () => {
      const seen: BatchSeamOp[] = [];
      const seam = observed(
        failing(refusal(), { deleteInput: () => Promise.reject(refusal()) }),
        (op) => seen.push(op),
      );
      await expect(seam.deleteInput!('up-1')).rejects.toThrow('rate limited');
      expect(seen).toEqual([]);
      const span = batchSpans().find((s) => s.attributes['polyrouter.batch.op'] === 'delete_input');
      expect(span?.attributes['polyrouter.outcome']).toBe('error');
    });
  });
});
