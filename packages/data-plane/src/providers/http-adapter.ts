/**
 * Shared HTTP provider adapter. Both protocols differ only in endpoint paths,
 * auth headers, the #5 translate adapter, and the models-list shape; everything
 * else — JSON encode/decode, streaming, timeout/cancellation, error mapping —
 * lives here. Consumes #5's IR; defines no response shape (invariant 2).
 */
import {
  APP_NAME,
  OPENROUTER_HOST,
  PROJECT_URL,
  readThinkingControl,
  readWireOutputLimit,
} from '@polyrouter/shared';
import {
  POLYROUTER_USER_AGENT,
  SsrfError,
  findUserAgent,
  withUserAgent,
} from '@polyrouter/shared/server';
import type { UpstreamProtocolAdapter } from '../proxy/translate';
import type {
  NormalizedRequest,
  NormalizedResponse,
  NormalizedStreamEvent,
} from '../proxy/translate';
import {
  DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_MODEL_ID_LEN,
  MAX_PARSED_MODELS,
  type CallContext,
  type ConnectionResult,
  type ModelListing,
  type ProviderAdapter,
  type ProviderConfig,
  type ProviderModelCapabilities,
  type ProviderModelInfo,
  type ProviderProtocol,
} from './adapter';
import {
  CallCancelledError,
  ProviderError,
  captureProviderMessage,
  retainMarkers,
  classifyNetworkError,
  classifyResponse,
  classifyStreamError,
  sanitizeRequestId,
} from './errors';
import type { ProviderErrorKind } from './errors';
import type { BatchFactory, BatchTransport } from './batch/transport';
import { mergeHeaderLayers } from './header-layers';
import {
  parsePlanUsageHeaders,
  readOpencodeBillingFromJson,
  tapUsageFrames,
  type PlanUsageObservation,
} from './plan-usage';
import {
  createGuardedHttpClient,
  joinUrl,
  openRequest,
  readSseChunks,
  type HttpClient,
  type HttpResponse,
} from './http';

export interface HttpAdapterSpec {
  readonly protocol: ProviderProtocol;
  readonly translate: UpstreamProtocolAdapter;
  readonly chatPath: string;
  /** Optional (add-chatgpt-responses): a protocol without a models endpoint omits BOTH
   * `modelsPath` and `parseModels` — `listModels()` then rejects with a typed,
   * non-tripping error (never an implicit empty list), and `testConnection()` fails
   * typed. No shipped protocol does: no adapter carries a probe model any more
   * (add-live-subscription-models — a bundled probe model went stale on retirement). */
  readonly modelsPath?: string;
  authHeaders(credential: string): Record<string, string>;
  parseModels?(json: unknown): ProviderModelInfo[];
  /** Optional cursor pagination for the models endpoint (e.g. Anthropic's
   * `has_more` + `last_id`). When present, `listModels` follows pages — appending
   * `param=<cursor>` — until `nextCursor` returns null; when absent it fetches once. */
  readonly modelsPagination?: {
    readonly param: string;
    nextCursor(pageJson: unknown): string | null;
  };
}

/** Bound the pagination follow so a hostile/buggy always-`has_more` endpoint (or a
 * cursor that never advances) cannot loop unboundedly; combined with the total
 * `MAX_PARSED_MODELS` cap below it hard-limits the crawl. */
const MAX_MODEL_PAGES = 50;

/** Append a query param, preserving any existing query string. The cursor is
 * provider-supplied, so it is URL-encoded (no injection into the request line). */
function appendQuery(url: string, param: string, value: string): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}${encodeURIComponent(param)}=${encodeURIComponent(value)}`;
}

export interface AdapterDeps {
  readonly httpClient?: HttpClient;
  /** The batch implementation to attach (add-batch-inference): chosen by the
   * factory from the provider family; absent = no batch seam on this adapter. */
  readonly batch?: BatchFactory;
  /** Which batch predicate the factory should apply when `batch` is not supplied
   * (add-batch-mode-routing). `submission` (the default) refuses the kinds that
   * may not START a batch; `servicing` is for a job the system has ALREADY
   * accepted — polling, cancel, settlement, results — and admits kinds that may
   * no longer submit, because narrowing eligibility must never strand accepted
   * work. Naming the PURPOSE rather than pre-selecting a factory keeps the
   * predicate itself in one place. */
  readonly batchPurpose?: 'submission' | 'servicing';
}

export function errMeta(res: HttpResponse): { requestId?: string } {
  // Strict allowlist (add-request-error-detail): an arbitrary response-header
  // value is never copied verbatim into error metadata.
  const id = sanitizeRequestId(
    res.headers.get('x-request-id') ??
      res.headers.get('request-id') ??
      res.headers.get('anthropic-request-id'),
  );
  return id !== undefined ? { requestId: id } : {};
}

/** The response header a plan-error dialect reads (classify-plan-quota-errors). Called only
 * when the adapter has a dialect, so a provider without one never reads it. The value is
 * length-bounded here and validated by the dialect; it is never copied into error text. */
export function planMeta(res: HttpResponse): { retryAfter?: string } {
  const v = res.headers.get('retry-after');
  return v !== null && v.length > 0 && v.length <= 64 ? { retryAfter: v } : {};
}

/**
 * Adapter-stage sanitizer (add-request-error-detail): consume each error event's
 * RAW `diagnostic.wire` through the sanitizing factory — the credential lives
 * HERE, so the mandatory exact-credential redaction is possible only here — and
 * yield events carrying ONLY the branded sanitized message (+ the allowlisted
 * response-header request id). No event leaves the adapter with raw wire text.
 * Synthetic events (truncated/incomplete — no `wire`) pass through untouched.
 */
async function* sanitizeStreamErrors(
  events: AsyncGenerator<NormalizedStreamEvent>,
  secrets: readonly string[],
  requestId: string | undefined,
): AsyncGenerator<NormalizedStreamEvent> {
  for await (const ev of events) {
    if (ev.type !== 'error' || ev.diagnostic?.wire === undefined) {
      yield ev;
      continue;
    }
    const wire = ev.diagnostic.wire;
    const kinds = [wire.type, wire.code, ev.error.type]
      .filter((v): v is string => typeof v === 'string')
      .map(classifyStreamError);
    // Conservative kind (r3-High-1): classify EVERY available field — a generic
    // wire type must not launder a `code=invalid_request_error` into the
    // operational-verbatim path. (The factory re-checks markers itself; this is
    // the belt to its suspenders.) This bias is correct for deciding whether to
    // WITHHOLD text and WRONG for deciding whether to walk the chain, which is why
    // the routing kind below is reduced separately (fix-4xx-error-taxonomy).
    const providerMessage = captureProviderMessage(
      { source: 'stream-wire', ...wire },
      {
        kind: kinds.includes('bad_request') ? 'bad_request' : (kinds[0] ?? 'unavailable'),
        secrets,
      },
    );
    // fix-bad-request-dead-end: retention runs over the SAME wire fields, through the
    // SAME three gates as the buffered path — never a looser rule because the wire
    // shape is narrower. Without this the markers die with `wire` at this stage.
    const markers = retainMarkers(
      [wire.type, wire.code].filter((v): v is string => typeof v === 'string'),
      secrets,
    );
    yield {
      type: 'error',
      error: ev.error,
      diagnostic: {
        kind: routingKind(kinds),
        ...(providerMessage !== null ? { providerMessage } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        ...(markers.length > 0 ? { markers } : {}),
      },
    };
  }
}

/**
 * The ROUTING kind carried on the sanitized diagnostic (fix-4xx-error-taxonomy).
 * Deterministic and specificity-ordered: a field that classifies to something
 * specific outranks one that falls through to the classifier's `unavailable`
 * default, ties broken by field order (`wire.type`, `wire.code`, `error.type`).
 *
 * Deliberately NOT the message policy's reducer, which prefers `bad_request`
 * whenever ANY field looks like validation. That bias is right for withholding
 * text and wrong here: it would make a stream error non-retryable on the strength
 * of one incidental field, and it lets a generic outward `type` outrank a `code`
 * that names the real classification. Same fields, different rule.
 */
function routingKind(kinds: readonly ProviderErrorKind[]): ProviderErrorKind {
  return kinds.find((k) => k !== 'unavailable') ?? kinds[0] ?? 'unavailable';
}

/** Pass typed errors through; wrap everything unexpected as a network fault.
 * Never inspects the credential. */
export function rethrowTyped(err: unknown): never {
  if (
    err instanceof ProviderError ||
    err instanceof CallCancelledError ||
    err instanceof SsrfError
  ) {
    throw err;
  }
  throw classifyNetworkError(err);
}

/**
 * OpenRouter app-attribution headers (add-openrouter-attribution). Returned ONLY when
 * `baseUrl`'s host is exactly `OPENROUTER_HOST` (a single trailing FQDN dot normalized away,
 * so `openrouter.ai.` still matches; an exact match, so a spoofed `…openrouter.ai.evil.com`
 * does not). Guarded: an unparseable URL yields `{}` and never throws — request-time SSRF/URL
 * validation is unaffected. The header names are distinct from `Authorization`/`x-api-key`, so
 * attribution can never combine with or displace authentication regardless of merge order.
 */
export function openRouterAttributionHeaders(baseUrl: string): Record<string, string> {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.replace(/\.$/, '');
  } catch {
    return {};
  }
  return host === OPENROUTER_HOST
    ? { 'HTTP-Referer': PROJECT_URL, 'X-OpenRouter-Title': APP_NAME }
    : {};
}

/** Fixed headroom the dispatcher timeouts sit ABOVE the typed bounds — undici
 * must only ever be a backstop, never the binding constraint (E1.3, one layer
 * down; fix-long-call-timeouts). */
export const DISPATCHER_MARGIN_MS = 5_000;

/** Ceiling stand-in for core's stream bound when the caller didn't supply it:
 * first-byte + the config schema's maximum event margin (60s) — always ≥ the
 * real derived bound, so undici can never beat the typed stream watchdog. */
const MAX_EVENT_MARGIN_MS = 60_000;

/** Derive the dispatcher's explicit timeouts from the effective typed bounds
 * (fix-long-call-timeouts). Headers must clear the first-byte timer; body (a
 * socket-level inter-chunk timer shared by BOTH paths) must clear the wider of
 * the buffered idle bound and the stream first/inter-event bound. Pure —
 * unit-tested directly. */
export function dispatcherTimeouts(
  firstByteTimeoutMs: number,
  idleTimeoutMs: number,
  streamEventTimeoutMs?: number,
): { headersTimeoutMs: number; bodyTimeoutMs: number } {
  const streamBound = streamEventTimeoutMs ?? firstByteTimeoutMs + MAX_EVENT_MARGIN_MS;
  return {
    headersTimeoutMs: firstByteTimeoutMs + DISPATCHER_MARGIN_MS,
    bodyTimeoutMs: Math.max(idleTimeoutMs, streamBound) + DISPATCHER_MARGIN_MS,
  };
}

export function createHttpProviderAdapter(
  config: ProviderConfig,
  deps: AdapterDeps,
  spec: HttpAdapterSpec,
): ProviderAdapter {
  const firstByteTimeoutMs = config.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS;
  // Inter-chunk idle deadline for buffered drains (E4.3). Defaults to the
  // first-byte bound; applied to non-streaming reads only (the stream path is
  // bounded by core's per-event timeout).
  const idleTimeoutMs = config.idleTimeoutMs ?? firstByteTimeoutMs;
  // Byte cap on buffered (non-streaming) drains (E11.1); streaming is exempt. Also
  // handed to the default guarded client so a stream request's buffered *error*
  // body honors the same cap (not just the 10 MiB backstop).
  const maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const dispatcher = dispatcherTimeouts(
    firstByteTimeoutMs,
    idleTimeoutMs,
    config.streamEventTimeoutMs,
  );
  const httpClient =
    deps.httpClient ??
    createGuardedHttpClient({
      mode: config.mode,
      providerKind: config.kind,
      maxResponseBytes,
      headersTimeoutMs: dispatcher.headersTimeoutMs,
      bodyTimeoutMs: dispatcher.bodyTimeoutMs,
    });
  const chatUrl = joinUrl(config.baseUrl, spec.chatPath);
  // A preset's trusted absolute listing URL (add-key-subscription-presets) replaces the joined
  // one, and only when the spec declares a models surface at all.
  const modelsUrl =
    spec.modelsPath !== undefined
      ? (config.modelsUrl ?? joinUrl(config.baseUrl, spec.modelsPath))
      : null;
  // Computed once — base_url is fixed per adapter (add-openrouter-attribution).
  const attribution = openRouterAttributionHeaders(config.baseUrl);

  // The User-Agent is decided HERE, once, after every layer is merged (add-honest-user-agent,
  // design D3/D6): polyrouter's own is the default, a UA on the `extraHeaders` identity seam
  // replaces it, and a UA from any other layer (attribution, authentication) is dropped. The
  // inbound caller's UA never reaches this builder at all. Exactly one `User-Agent` is sent.
  const userAgent = findUserAgent(config.extraHeaders) ?? POLYROUTER_USER_AGENT;
  const headers = (json: boolean, sse: boolean): Record<string, string> =>
    withUserAgent(
      // allow-preset-client-identity (design D5): defaults, then the identity seam (replaces a
      // same-name default case-insensitively), then the protocol's own headers, which an
      // identity header can never displace or sit beside (a case-variant clash is dropped).
      mergeHeaderLayers(attribution, config.extraHeaders ?? {}, {
        ...spec.authHeaders(config.credential),
        ...(json ? { 'Content-Type': 'application/json' } : {}),
        ...(sse ? { Accept: 'text/event-stream' } : {}),
      }),
      userAgent,
    );

  // The ONE place a non-2xx response becomes a typed error for chat, stream-open and listing
  // (classify-plan-quota-errors). `Retry-After` is read only when the preset declared a
  // dialect; in-band stream events never come through here (`sanitizeStreamErrors` stays
  // dialect-free).
  const dialect = config.errorDialect;

  // Plan usage (add-subscription-quota-display, design D2): a per-attempt, contained read of the
  // quota metadata a response already carries. It runs only when the preset declared a usage
  // dialect AND the call carries a callback, so a provider without a source pays nothing, not
  // even a header read (invariant 9). Both the parse and the callback sit in one try/catch, so
  // neither can change the call's result, events or error. `opencode_go` is body-borne: the
  // header parse yields null for it, and its readers run beside translation (chat / chatStream).
  const usageDialect = config.usageDialect;
  const deliverUsage = (obs: PlanUsageObservation, ctx: CallContext | undefined): void => {
    try {
      ctx?.onPlanUsage?.(obs);
    } catch {
      // Contained: a throwing callback never reaches the call.
    }
  };
  const reportUsage = (res: HttpResponse, ctx: CallContext | undefined): void => {
    if (usageDialect === undefined || ctx?.onPlanUsage === undefined) return;
    try {
      const obs = parsePlanUsageHeaders(usageDialect, res, Date.now());
      if (obs !== null) deliverUsage(obs, ctx);
    } catch {
      // Contained: a parser fault never reaches the call.
    }
  };

  const refusal = async (
    res: HttpResponse,
    ctx: CallContext | undefined,
  ): Promise<ProviderError> => {
    // BEFORE classification, beside errMeta/planMeta: an error response (a 429 carrying window
    // headers) still reports, and the thrown kind is unchanged by the dialect.
    reportUsage(res, ctx);
    return classifyResponse(
      res.status,
      await res.text(),
      { ...errMeta(res), ...(dialect !== undefined ? planMeta(res) : {}) },
      [config.credential],
      dialect,
    );
  };

  function encodeChat(request: NormalizedRequest, stream: boolean, ctx?: CallContext): string {
    const wire = spec.translate.requestOut({ ...request, stream });
    const body = JSON.stringify(wire);
    if (ctx?.onThinkingSent !== undefined && !ctx.signal?.aborted) {
      try {
        const protocol =
          spec.protocol === 'openai_compatible'
            ? 'openai'
            : spec.protocol === 'anthropic_compatible'
              ? 'anthropic'
              : 'openai_responses';
        ctx.onThinkingSent(
          readThinkingControl(protocol, wire),
          readWireOutputLimit(protocol, wire) ?? null,
        );
      } catch {
        // Trace collection is best effort.
      }
    }
    return body;
  }

  async function chat(request: NormalizedRequest, ctx?: CallContext): Promise<NormalizedResponse> {
    try {
      const body = encodeChat(request, false, ctx);
      const { res, dispose } = await openRequest(
        httpClient,
        chatUrl,
        { method: 'POST', headers: headers(true, false), body },
        firstByteTimeoutMs,
        ctx,
        idleTimeoutMs,
        maxResponseBytes,
      );
      try {
        if (!res.ok) {
          throw await refusal(res, ctx);
        }
        reportUsage(res, ctx);
        const json = await res.json();
        if (usageDialect === 'opencode_go' && ctx?.onPlanUsage !== undefined) {
          // Body-borne: read from the JSON already parsed, before responseIn (no extra parse).
          try {
            const obs = readOpencodeBillingFromJson(json);
            if (obs !== null) deliverUsage(obs, ctx);
          } catch {
            // Contained.
          }
        }
        return spec.translate.responseIn(json);
      } finally {
        dispose();
      }
    } catch (err) {
      rethrowTyped(err);
    }
  }

  async function* chatStream(
    request: NormalizedRequest,
    ctx?: CallContext,
  ): AsyncGenerator<NormalizedStreamEvent> {
    let opened;
    try {
      const body = encodeChat(request, true, ctx);
      opened = await openRequest(
        httpClient,
        chatUrl,
        { method: 'POST', headers: headers(true, true), body },
        firstByteTimeoutMs,
        ctx,
      );
    } catch (err) {
      rethrowTyped(err);
    }
    const { res, dispose } = opened;
    try {
      if (!res.ok) {
        throw await refusal(res, ctx);
      }
      // The stream is open: its header-borne observation arrives BEFORE the first event.
      reportUsage(res, ctx);
      const chunks = readSseChunks(res, ctx?.onBytes);
      // `opencode_go` only: a pass-through tap that yields every chunk unchanged and in order (scanning its
      // complete lines first), and
      // reports the final usage frame's billing source once (design D4). Translate sees the
      // identical bytes either way.
      const tapped =
        usageDialect === 'opencode_go' && ctx?.onPlanUsage !== undefined
          ? tapUsageFrames(chunks, (obs) => deliverUsage(obs, ctx))
          : chunks;
      // Adapter-stage error-detail sanitization (add-request-error-detail): THIS
      // layer holds the credential, so raw wire fields must not leave it.
      yield* sanitizeStreamErrors(
        spec.translate.streamParse(tapped),
        [config.credential],
        errMeta(res).requestId,
      );
    } catch (err) {
      rethrowTyped(err);
    } finally {
      dispose();
    }
  }

  async function listModels(ctx?: CallContext): Promise<ModelListing> {
    if (modelsUrl === null || spec.parseModels === undefined) {
      // Explicitly unsupported (never an implicit empty list); bad_request is
      // non-tripping and non-fallback — a deliberate "this surface does not exist".
      throw new ProviderError('bad_request', 'model listing is not supported for this provider');
    }
    try {
      const all: ProviderModelInfo[] = [];
      // add-live-subscription-models: every early stop that leaves the provider's
      // catalog unread is MARKED, so the unlisted-model reconciliation never mistakes a
      // partial listing for the whole catalog.
      const partial = (): ModelListing => Object.assign(all, { truncated: true as const });
      const seen = new Set<string>(); // dedup ids across pages
      const seenCursors = new Set<string>(); // detect a stuck/cycling cursor
      let cursor: string | null = null;
      for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
        const url =
          cursor === null
            ? modelsUrl
            : appendQuery(modelsUrl, spec.modelsPagination!.param, cursor);
        const { res, dispose } = await openRequest(
          httpClient,
          url,
          { method: 'GET', headers: headers(false, false) },
          firstByteTimeoutMs,
          ctx,
          idleTimeoutMs,
          maxResponseBytes,
        );
        try {
          if (!res.ok) {
            throw await refusal(res, ctx);
          }
          reportUsage(res, ctx);
          const json = await res.json();
          for (const m of spec.parseModels(json)) {
            if (all.length >= MAX_PARSED_MODELS) return partial(); // total cap across pages
            if (seen.has(m.id)) continue;
            seen.add(m.id);
            all.push(m);
          }
          // Cap reached (the page parser itself stops at it): the rest is unread.
          if (all.length >= MAX_PARSED_MODELS) return partial();
          // No pagination hook → single-page provider (e.g. OpenAI): done after one fetch.
          if (spec.modelsPagination === undefined) return all;
          const next = spec.modelsPagination.nextCursor(json);
          if (next === null) return all; // the provider says there is no more
          // A stuck/repeating cursor (a buggy/hostile endpoint) — stop rather than issue
          // redundant requests until the page bound, and say the listing is partial.
          if (seenCursors.has(next)) return partial();
          seenCursors.add(next);
          cursor = next;
        } finally {
          dispose();
        }
      }
      return partial(); // page-count safety bound reached — bounded, and marked partial
    } catch (err) {
      rethrowTyped(err);
    }
  }

  async function testConnection(ctx?: CallContext): Promise<ConnectionResult> {
    try {
      if (spec.modelsPath === undefined) {
        throw new ProviderError('credential', 'no validating probe configured');
      }
      const models = await listModels(ctx);
      return { ok: true, models: models.length };
    } catch (err) {
      if (err instanceof ProviderError) return { ok: false, kind: err.kind, message: err.message };
      if (err instanceof CallCancelledError) {
        return { ok: false, kind: 'unavailable', message: 'call cancelled' };
      }
      if (err instanceof SsrfError) return { ok: false, kind: 'unavailable', message: err.message };
      return { ok: false, kind: 'unavailable', message: 'connection failed' };
    }
  }

  // The batch seam borrows THIS adapter's client, headers, translate and bounds
  // (add-batch-inference D4) — attached only when the factory chose a family.
  const transport: BatchTransport = {
    baseUrl: config.baseUrl,
    protocol: spec.protocol,
    translate: spec.translate,
    httpClient,
    headers: (json) => headers(json, false),
    credential: config.credential,
    firstByteTimeoutMs,
    idleTimeoutMs,
    maxResponseBytes,
  };
  return {
    protocol: spec.protocol,
    chat,
    chatStream,
    listModels,
    testConnection,
    ...(deps.batch !== undefined ? { batch: deps.batch(transport) } : {}),
  };
}

const PER_MILLION = 1_000_000;

/** Parse a USD amount that a provider may send as a number or a decimal string
 * (OpenRouter sends per-token USD as strings). Empty/non-numeric/non-finite → undefined. */
function toUsdNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') {
    if (v.trim() === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Parse an OpenRouter-style `pricing` extension into a per-1M USD DISPLAY estimate
 * (add-provider-price-sync-and-edit) — NEVER a billing source (invariant 4). Reads only
 * the per-token `prompt`/`completion` rates (×1e6); every other charge dimension
 * (`request`/`image`/reasoning/web-search) is ignored for the displayed rate. Defensive:
 * a missing, non-finite, or negative prompt/completion omits the whole block (never a
 * wrong number). `isFree` is set ONLY when EVERY monetary field the provider lists parses
 * to zero — so a zero-token model with a per-request/image charge is `$0`, not free.
 *
 * Where listed, the per-token `input_cache_read`/`input_cache_write` rates are read the
 * same way (add-batch-cache-pricing). A missing, non-finite or negative cache rate omits
 * THAT rate only — the block and its input/output rates stay intact. The conditional
 * `overrides` list is ignored (an estimate prices the unconditional rate), and the
 * `isFree` rule above is unchanged: it already walks every listed dimension, cache
 * rates included. The write rate carries no TTL, so it prices default-TTL writes only.
 */
function parseListedPricing(rec: Record<string, unknown>): ProviderModelInfo['pricing'] {
  const pricing = rec['pricing'];
  if (typeof pricing !== 'object' || pricing === null) return undefined;
  const p = pricing as Record<string, unknown>;
  const prompt = toUsdNumber(p['prompt']);
  const completion = toUsdNumber(p['completion']);
  if (prompt === undefined || completion === undefined || prompt < 0 || completion < 0) {
    return undefined; // input+output must both resolve non-negative, else omit the block
  }
  let allZero = true;
  for (const v of Object.values(p)) {
    const n = toUsdNumber(v);
    if (n === undefined || n !== 0) {
      allZero = false; // an unparseable or non-zero dimension means freeness is not proven
      break;
    }
  }
  const rawInput = prompt * PER_MILLION;
  const rawOutput = completion * PER_MILLION;
  // Guard the scaling itself: a huge per-token value can overflow to Infinity (which
  // would serialize to JSON null / reach the DB as a bad value) — omit rather than emit it.
  if (!Number.isFinite(rawInput) || !Number.isFinite(rawOutput)) return undefined;
  const cacheRead = parseListedCacheRate(p['input_cache_read']);
  const cacheWrite = parseListedCacheRate(p['input_cache_write']);
  // Normalize the ×1e6 float noise at the boundary (0.0000002 × 1e6 =
  // 0.19999999999999998): 12 significant digits preserves every real price and
  // stores the clean value ("0.2"), not the artifact.
  return {
    inputPricePer1m: Number(rawInput.toPrecision(12)),
    outputPricePer1m: Number(rawOutput.toPrecision(12)),
    ...(cacheRead !== undefined ? { cacheReadPricePer1m: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWritePricePer1m: cacheWrite } : {}),
    ...(allZero ? { isFree: true } : {}),
  };
}

/** One listed per-token cache rate scaled to per-1M USD, on the same 12-significant-digit
 * normalisation as the input/output rates. A missing, non-finite, negative or overflowing
 * rate is `undefined` (omitted), never a wrong number and never a reason to drop the block. */
function parseListedCacheRate(v: unknown): number | undefined {
  const perToken = toUsdNumber(v);
  if (perToken === undefined || perToken < 0) return undefined;
  const scaled = perToken * PER_MILLION;
  if (!Number.isFinite(scaled)) return undefined;
  return Number(scaled.toPrecision(12));
}

/** A string array, or undefined when the value is not one. Entries that are not
 * strings are dropped rather than coerced — a hostile list must not become a
 * capability claim by stringifying. */
function stringList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((e): e is string => typeof e === 'string').map((e) => e.toLowerCase());
}

/**
 * Parse an OpenRouter-style per-model CAPABILITY claim (honest-model-capabilities).
 *
 * Read defensively, on the same terms as the pricing block: an entry states a
 * capability by LISTING it, so a present-but-absent-from-the-list value is a
 * positive `false` while a missing list is silence (`undefined`). The distinction
 * is the whole point — inferring `false` from a missing list would turn every
 * provider that simply does not publish a modality list into a provider whose
 * models are all declared incapable.
 *
 * Only `architecture.input_modalities` (image input), `supported_parameters`
 * (`tools`, `reasoning`), and a positive-integer `context_length` participate.
 * Anything malformed omits that capability and never costs the entry its id,
 * display name, or pricing. No request is issued: this reads the model-list
 * response already fetched.
 */
function parseListedCapabilities(rec: Record<string, unknown>): ProviderModelCapabilities {
  const arch = rec['architecture'];
  const modalities = stringList(
    typeof arch === 'object' && arch !== null
      ? (arch as Record<string, unknown>)['input_modalities']
      : undefined,
  );
  const params = stringList(rec['supported_parameters']);
  const ctx = rec['context_length'];
  const contextWindow =
    typeof ctx === 'number' && Number.isInteger(ctx) && ctx > 0 ? ctx : undefined;
  return {
    ...(params !== undefined ? { supportsTools: params.includes('tools') } : {}),
    ...(modalities !== undefined ? { supportsVision: modalities.includes('image') } : {}),
    ...(params !== undefined ? { supportsReasoning: params.includes('reasoning') } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

/**
 * Parse a `{ data: [{ id, <displayKey?> }] }` model list into ProviderModelInfo[].
 * Skips entries with a non-string, over-long (`> MAX_MODEL_ID_LEN`), or duplicate
 * id **before** counting toward `MAX_PARSED_MODELS` (E11.1) — so a flood of junk or
 * repeated ids from an address-safe-but-hostile endpoint can't consume the parse
 * budget and starve out the legitimate ids that follow. An OpenRouter-style per-model
 * `pricing` block, when present, is parsed into an optional per-1M USD display estimate
 * (aggregators carry it; native OpenAI/Anthropic do not, so it stays absent).
 */
export function parseModelList(json: unknown, displayKey?: string): ProviderModelInfo[] {
  const data = typeof json === 'object' && json !== null && 'data' in json ? json.data : undefined;
  if (!Array.isArray(data)) return [];
  const out: ProviderModelInfo[] = [];
  const seen = new Set<string>();
  for (const entry of data as unknown[]) {
    if (out.length >= MAX_PARSED_MODELS) break;
    if (typeof entry !== 'object' || entry === null) continue;
    const rec = entry as Record<string, unknown>;
    const id = rec['id'];
    // A blank id names no model (add-live-subscription-models): admitted, it would make a
    // listing of nothing look non-empty — and flag the provider's whole catalog.
    if (typeof id !== 'string' || id.trim() === '') continue;
    if (id.length > MAX_MODEL_ID_LEN) continue; // skip before it consumes the cap
    if (seen.has(id)) continue; // dedup before the cap: a repeat can't starve valids
    seen.add(id);
    const display = displayKey !== undefined ? rec[displayKey] : undefined;
    const pricing = parseListedPricing(rec);
    // An all-empty claim is omitted entirely, so a provider that states nothing
    // behaves exactly as it did before this change.
    const capabilities = parseListedCapabilities(rec);
    const hasClaim = Object.keys(capabilities).length > 0;
    out.push({
      id,
      ...(typeof display === 'string' ? { displayName: display } : {}),
      ...(pricing !== undefined ? { pricing } : {}),
      ...(hasClaim ? { capabilities } : {}),
    });
  }
  return out;
}
