import { SpanStatusCode, context, trace, type Span } from '@opentelemetry/api';
import {
  ProviderError,
  type BatchAdapter,
  type BatchItemOutcome,
  type CallContext,
  type NormalizedRequest,
  type NormalizedResponse,
  type NormalizedStreamEvent,
  type ProviderAdapter,
} from '@polyrouter/data-plane';
import type { BatchSeamOp, ProxyMetrics, UpstreamOutcome } from './proxy-metrics';
import { TRACER_NAME } from './tracing';

export interface ObserveAdapterOptions {
  /** Provider display name — the metric/span attribution label (#21). */
  readonly provider: string;
  /** Whether the CLIENT's request signal is aborted — distinguishes a client
   * cancellation (`canceled`, never a provider fault) from an infrastructure
   * abort like the first-byte timeout (`error`). */
  readonly clientAborted: () => boolean;
  readonly metrics: ProxyMetrics;
}

/**
 * Wrap a provider adapter with the `upstream` span + upstream metrics (#21).
 * One span/counter per actual upstream call — breaker-skipped members never
 * reach a decorated adapter (no call happened), and setup failures are counted
 * separately in `buildAdapter`. Outcome rules mirror the breaker's stream
 * semantics: a yielded `error` event or a stream ending without a terminal
 * stop is `error`; a consumer abort is `canceled` only when the CLIENT went
 * away, else it was an infra abort (timeout) and stays `error`.
 * `listModels`/`testConnection` (control-plane CRUD) pass through untouched.
 */
export function observeAdapter(
  adapter: ProviderAdapter,
  opts: ObserveAdapterOptions,
): ProviderAdapter {
  return {
    protocol: adapter.protocol,

    async chat(request: NormalizedRequest, ctx?: CallContext): Promise<NormalizedResponse> {
      const { span, startedAt } = openSpan(opts, request.model, false);
      try {
        const response = await adapter.chat(request, ctx);
        settle(opts, span, request.model, startedAt, 'success');
        return response;
      } catch (err) {
        settle(opts, span, request.model, startedAt, outcomeOfThrow(opts));
        throw err;
      }
    },

    chatStream(
      request: NormalizedRequest,
      ctx?: CallContext,
    ): AsyncGenerator<NormalizedStreamEvent> {
      const inner = adapter.chatStream(request, ctx);
      // The wrapper IS the generator: its body (and the span) starts on FIRST
      // iteration — a never-iterated call creates no span — and the `finally`
      // runs exactly once on completion, throw, or consumer `return()`.
      return observeStream(inner, opts, request.model);
    },

    listModels: (ctx?: CallContext) => adapter.listModels(ctx),
    testConnection: (ctx?: CallContext) => adapter.testConnection(ctx),
    // The optional batch seam is FORWARDED, wrapped for spans (add-batch-inference
    // D4): a decorator that rebuilt the adapter without it would silently strip a
    // provider's batch capability. Batch calls carry no `recordUpstream` metric —
    // they are not requests and must not feed the request histograms (D10);
    // their own gauges/counters live with the poller.
    ...(adapter.batch !== undefined ? { batch: observeBatch(adapter.batch, opts) } : {}),
  };
}

/** What the batch seam's spans read: the attribution label and whether the caller left. */
export interface ObserveBatchOptions extends Pick<
  ObserveAdapterOptions,
  'provider' | 'clientAborted'
> {
  /**
   * Called once for each seam call the provider answers with a rate limit (a `ProviderError` of
   * kind `rate_limit`), of any cause, by the seam method's own name (add-batch-admission-limits
   * D15). Only the five seam methods feed it: a `deleteInput` span never does. A throwing sink
   * never changes the call or the error it raised.
   */
  readonly onRefusal?: (op: BatchSeamOp) => void;
}

/** A span's `polyrouter.batch.op`: a seam method, or the cleanup delete, which is a span only. */
type SpanOp = BatchSeamOp | 'delete_input';

/** Tells the sink about a rate-limit answer; any other failure, and a sink that throws, change
 * nothing. */
function reportRefusal(opts: ObserveBatchOptions, op: SpanOp, err: unknown): void {
  if (opts.onRefusal === undefined || op === 'delete_input') return;
  if (!(err instanceof ProviderError) || err.kind !== 'rate_limit') return;
  try {
    opts.onRefusal(op);
  } catch {
    // A counter is not allowed to turn a refused call into a different failure.
  }
}

/**
 * Wrap a batch seam so every call is an `upstream.batch` span (add-batch-inference D4). Exported
 * for `BatchService`, whose adapters are built by the batch factory and never pass through
 * {@link observeAdapter}: a bridged claim's create (add-batch-bridge, design D19) is this span, in
 * the trace of the request that made it. Batch calls carry no upstream metric (D10).
 */
export function observeBatch(batch: BatchAdapter, opts: ObserveBatchOptions): BatchAdapter {
  const spanned = async <T>(op: SpanOp, fn: () => Promise<T>): Promise<T> => {
    const span = trace
      .getTracer(TRACER_NAME)
      .startSpan(
        'upstream.batch',
        { attributes: { 'polyrouter.provider': opts.provider, 'polyrouter.batch.op': op } },
        context.active(),
      );
    try {
      const out = await fn();
      span.setAttribute('polyrouter.outcome', 'success');
      return out;
    } catch (err) {
      span.setAttribute('polyrouter.outcome', opts.clientAborted() ? 'canceled' : 'error');
      span.setStatus({ code: SpanStatusCode.ERROR });
      reportRefusal(opts, op, err);
      throw err;
    } finally {
      span.end();
    }
  };
  // Built as a literal of the seam's methods, so an optional one must be forwarded by name: a
  // decorator that dropped `deleteInput` would silently turn every terminal job's cleanup into
  // `skipped` (add-batch-admission-limits D16). A seam built without it gains none.
  const deleteInput = batch.deleteInput?.bind(batch);
  return {
    limits: batch.limits,
    submit: (input, ctx) => spanned('submit', () => batch.submit(input, ctx)),
    status: (id, ctx) => spanned('status', () => batch.status(id, ctx)),
    list: (ctx) => spanned('list', () => batch.list(ctx)),
    cancel: (id, ctx) => spanned('cancel', () => batch.cancel(id, ctx)),
    results: (id, ctx) => observeResults(batch.results(id, ctx), opts),
    ...(deleteInput !== undefined
      ? { deleteInput: (id, ctx) => spanned('delete_input', () => deleteInput(id, ctx)) }
      : {}),
  };
}

/** The results stream is wrapped like `chatStream`: the span opens on first
 * iteration and settles exactly once on completion, throw, or consumer return —
 * and the wrapper touches only the outcome objects, never their bodies. */
async function* observeResults(
  inner: AsyncIterable<BatchItemOutcome>,
  opts: ObserveBatchOptions,
): AsyncGenerator<BatchItemOutcome> {
  const span = trace
    .getTracer(TRACER_NAME)
    .startSpan(
      'upstream.batch',
      { attributes: { 'polyrouter.provider': opts.provider, 'polyrouter.batch.op': 'results' } },
      context.active(),
    );
  let items = 0;
  let completed = false;
  try {
    for await (const item of inner) {
      items += 1;
      yield item;
    }
    completed = true;
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    reportRefusal(opts, 'results', err);
    throw err;
  } finally {
    span.setAttribute('polyrouter.batch.items', items);
    span.setAttribute(
      'polyrouter.outcome',
      completed ? 'success' : opts.clientAborted() ? 'canceled' : 'error',
    );
    span.end();
  }
}

async function* observeStream(
  inner: AsyncGenerator<NormalizedStreamEvent>,
  opts: ObserveAdapterOptions,
  model: string,
): AsyncGenerator<NormalizedStreamEvent> {
  const { span, startedAt } = openSpan(opts, model, true);
  let sawTerminalStop = false;
  let sawError = false;
  let completed = false;
  let thrown: unknown;
  try {
    for await (const ev of inner) {
      if (ev.type === 'message_delta' && ev.stopReason !== undefined) sawTerminalStop = true;
      if (ev.type === 'error') sawError = true;
      yield ev;
    }
    completed = true;
  } catch (err) {
    thrown = err;
    throw err;
  } finally {
    let outcome: UpstreamOutcome;
    if (thrown !== undefined) outcome = outcomeOfThrow(opts);
    else if (completed) {
      outcome = sawError || !sawTerminalStop ? 'error' : 'success';
      // Ended without a terminal stop = truncated (the breaker's trip rule).
      if (!sawError && !sawTerminalStop) span.setAttribute('polyrouter.truncated', true);
    }
    // Abandoned before completion (consumer return()): the client went away or
    // an infra abort (e.g. first-byte timeout) tore the pump down.
    else outcome = opts.clientAborted() ? 'canceled' : 'error';
    settle(opts, span, model, startedAt, outcome);
  }
}

/** A throw with the CLIENT gone is a cancellation regardless of the error's
 * shape: a mid-body abort is often normalized to `ProviderError('unavailable')`
 * by the adapter before it reaches us (the raw undici error is not typed), and
 * counting the client's own disconnect as a provider error would corrupt the
 * error-rate attribution. Conversely a cancellation-shaped throw with the
 * client still present is an INFRA abort (first-byte/idle timeout) — an error.
 * A genuine provider failure racing a disconnect is indistinguishable and rare
 * — preferring `canceled` is the safe side. */
function outcomeOfThrow(opts: ObserveAdapterOptions): UpstreamOutcome {
  return opts.clientAborted() ? 'canceled' : 'error';
}

function openSpan(
  opts: ObserveAdapterOptions,
  model: string,
  streaming: boolean,
): { span: Span; startedAt: number } {
  const span = trace.getTracer(TRACER_NAME).startSpan(
    'upstream',
    {
      attributes: {
        'polyrouter.provider': opts.provider,
        'polyrouter.model': model,
        'polyrouter.streaming': streaming,
      },
    },
    context.active(),
  );
  return { span, startedAt: Date.now() };
}

function settle(
  opts: ObserveAdapterOptions,
  span: Span,
  model: string,
  startedAt: number,
  outcome: UpstreamOutcome,
): void {
  span.setAttribute('polyrouter.outcome', outcome);
  if (outcome === 'error') span.setStatus({ code: SpanStatusCode.ERROR });
  span.end();
  // Clamped: a backwards wall-clock step must not feed a negative histogram value.
  const seconds = Math.max(0, Date.now() - startedAt) / 1000;
  opts.metrics.recordUpstream(opts.provider, model, outcome, seconds);
}
