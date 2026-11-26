/**
 * Protocol-shaped, sanitized proxy errors (#10, spec §6.1). Every `/v1` failure
 * is rendered as a fixed message in the caller's own envelope — never the raw
 * upstream body, request id, or credential.
 */
import { HttpException, UnauthorizedException } from '@nestjs/common';
import type { Response } from 'express';
import {
  ProviderCircuitOpenError,
  ProviderError,
  formatSseData,
  formatSseEvent,
  type ProviderErrorKind,
  type RouteError,
  type RouteErrorKind,
} from '@polyrouter/data-plane';
import type { BudgetHit } from '../budgets/budget-service';

export type ClientProtocol = 'openai' | 'anthropic';

/**
 * A `/v1` route whose PATH cannot name its caller's protocol stamps it here, so
 * the exception filter renders a failure in the same envelope the success would
 * have used. Two routes need it: `/v1/batches` learns the protocol from the
 * body's `endpoint` (add-batch-inference D22), and the models surface learns it
 * from the `anthropic-version` header (expand-models-listing) because one URL
 * serves both wires. Every other `/v1` path is decided by `protocolForPath`.
 */
export type ProtocolStamped = { clientProtocol?: ClientProtocol };

export const stampClientProtocol = (req: object, protocol: ClientProtocol): void => {
  (req as ProtocolStamped).clientProtocol = protocol;
};

export const stampedProtocol = (req: object): ClientProtocol | undefined =>
  (req as ProtocolStamped).clientProtocol;

/** The header set of an error that carries none: one frozen object, so a plain error
 * allocates nothing and can never share a mutable record (prepare-bridge-seams). */
const NO_HEADERS: Readonly<Record<string, string>> = Object.freeze({});

/** A mapped, client-safe failure. Carries only fixed, public fields.
 *
 * `headers` are response headers written beside the body when the error is rendered over
 * HTTP (see {@link writeProxyError}), and only while no response byte has been sent; an
 * in-stream frame never carries them. Every value MUST be fixed or derived by the server
 * — never request bytes, upstream text or a credential — because it reaches the client
 * verbatim. A supplied record is copied and frozen, so the caller's object can neither
 * change what is sent nor be changed by it. */
export class ProxyError extends Error {
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    readonly status: number,
    readonly publicMessage: string,
    readonly errorType: string,
    readonly code: string | null,
    headers: Readonly<Record<string, string>> = NO_HEADERS,
  ) {
    super(publicMessage);
    this.name = 'ProxyError';
    this.headers = headers === NO_HEADERS ? NO_HEADERS : Object.freeze({ ...headers });
  }
}

interface Mapped {
  status: number;
  message: string;
  type: string;
  code: string | null;
}

const ROUTE_MAP: Record<RouteErrorKind, Mapped> = {
  unknown_model: {
    status: 404,
    message: 'model not found',
    type: 'invalid_request_error',
    code: 'model_not_found',
  },
  ambiguous_model: {
    status: 404,
    message: 'model id is ambiguous; qualify it as "<providerId>:<model>"',
    type: 'invalid_request_error',
    code: 'ambiguous_model',
  },
  empty_tier: {
    status: 400,
    message: 'the resolved routing tier has no models configured',
    type: 'invalid_request_error',
    code: 'empty_tier',
  },
  unresolved_target: {
    status: 400,
    message: 'the routing target could not be resolved',
    type: 'invalid_request_error',
    code: 'unresolved_target',
  },
  no_default: {
    status: 500,
    message: 'no default routing tier is configured',
    type: 'api_error',
    code: 'no_default',
  },
  // add-model-variant-detection. 400, not the 404 an unknown model gets: the row
  // EXISTS and the dashboard shows it with a price — "model not found" would be a
  // lie. The status is what carries the distinction into the Anthropic envelope,
  // which renders no `code`. This is the one entry whose message is completed at
  // render time (see `routeError`).
  batch_only_model: {
    status: 400,
    message: 'this model is a batch-priced variant and cannot serve a request',
    type: 'invalid_request_error',
    code: 'batch_only_model',
  },
  // clarify-batch-reserved-tier-refusal. Every stored entry of the resolved tier is
  // reserved for batch, so no synchronous request can be served from it. Three
  // choices, each deliberate:
  //  - 400 `invalid_request_error`, not 403 or 404. The tier's configuration cannot
  //    serve this request and retrying cannot change that, which is exactly what a
  //    400 tells an SDK (and an unattended agent) not to retry. A reservation is not
  //    an authorization control, so 403 would misstate it; the tier exists, so 404
  //    would too. It also keeps the status and type the agent already got for this
  //    case when it was reported as `empty_tier`.
  //  - NO tier key (or any other value) in the message. On a rule or `default` path
  //    the tier is configuration the caller never named, so echoing it would disclose
  //    routing config to an agent-key holder. A constant message also keeps the
  //    (status, message) distinctness check a constant.
  //  - The message is the ONLY carrier of the distinction in the Anthropic envelope,
  //    which renders no `code`: it must stay unique among every 400 (`empty_tier`,
  //    `unresolved_target`, `batch_only_model`, provider `bad_request`, `content_policy`).
  //    `error-taxonomy-surface.spec.ts` enforces that over the whole taxonomy.
  batch_reserved_tier: {
    status: 400,
    message:
      'the resolved routing tier is reserved for batch requests; submit them through POST /v1/batches',
    type: 'invalid_request_error',
    code: 'batch_reserved_tier',
  },
};

const PROVIDER_MAP: Record<ProviderErrorKind, Mapped> = {
  auth: {
    status: 502,
    message: 'upstream authentication failed',
    type: 'api_error',
    code: 'upstream_auth',
  },
  rate_limit: {
    status: 429,
    message: 'upstream rate limited',
    type: 'rate_limit_error',
    code: 'rate_limited',
  },
  unavailable: {
    status: 503,
    message: 'upstream unavailable',
    type: 'api_error',
    code: 'upstream_unavailable',
  },
  // add-subscription-oauth: a subscription credential could not be resolved (revoked
  // OAuth grant needing reauthorization, or an identity-provider outage). Secret-free
  // and generic by design; the dashboard carries the actionable reauthorize state.
  credential: {
    status: 503,
    message: 'upstream credential unavailable',
    type: 'api_error',
    code: 'upstream_credential',
  },
  bad_request: {
    status: 400,
    message: 'invalid request to upstream',
    type: 'invalid_request_error',
    code: 'bad_request',
  },
  // fix-bad-request-dead-end: a buffered upstream body past the transport ceiling.
  // 502 because the UPSTREAM misbehaved — reporting it as the caller's 400 told a
  // well-behaved client not to retry something that was never its fault. Like every
  // other kind it must be distinguishable in BOTH envelopes by status + fixed message,
  // since the Anthropic shape renders no `code`. The message names the cause and never
  // the body, its content, or its size.
  oversized_response: {
    status: 502,
    message: 'upstream response exceeded the size limit',
    type: 'api_error',
    code: 'upstream_oversized',
  },
  // fix-4xx-error-taxonomy. `renderProxyError` drops `code` for the Anthropic
  // envelope, so each of these must be distinguishable by STATUS and fixed MESSAGE
  // in BOTH shapes — `code` is an OpenAI-only affordance, never the sole carrier.
  permission: {
    status: 403,
    message: 'upstream denied permission for this model or region',
    type: 'permission_error',
    code: 'upstream_permission',
  },
  insufficient_funds: {
    status: 502,
    message: 'upstream provider account has insufficient credit',
    type: 'api_error',
    code: 'upstream_credits',
  },
  content_policy: {
    status: 400,
    message: 'upstream refused the request under its content policy',
    type: 'invalid_request_error',
    code: 'content_filter',
  },
  policy_block: {
    status: 451,
    message: 'upstream denied the request for legal reasons',
    type: 'invalid_request_error',
    code: 'policy_block',
  },
  upstream_rejected: {
    status: 502,
    message: 'upstream rejected the request',
    type: 'api_error',
    code: 'upstream_rejected',
  },
  unknown_model: {
    status: 404,
    message: 'model not found upstream',
    type: 'invalid_request_error',
    code: 'model_not_found',
  },
  // classify-plan-quota-errors (design D4): produced only by a preset's error dialect. Each
  // takes the `type` of the existing kind it shares a status and a meaning with, so an SDK
  // that branches on `type` treats a plan 429 as retryable-later exactly as `rate_limited`.
  // The Anthropic envelope renders no `code`, so each message is DISTINCT from every other
  // kind sharing its status (`error-taxonomy-surface.spec.ts` asserts it over every kind).
  quota_exhausted: {
    status: 429,
    message: 'upstream plan usage limit reached',
    type: 'rate_limit_error',
    code: 'plan_quota_exhausted',
  },
  risk_control: {
    status: 429,
    message: 'upstream plan throttled the account',
    type: 'rate_limit_error',
    code: 'plan_risk_control',
  },
  plan_entitlement: {
    status: 403,
    message: 'upstream plan does not include this model',
    type: 'permission_error',
    code: 'plan_entitlement',
  },
  plan_inactive: {
    status: 502,
    message: 'upstream plan is not active for this key',
    type: 'api_error',
    code: 'plan_inactive',
  },
};

const of = (m: Mapped): ProxyError => new ProxyError(m.status, m.message, m.type, m.code);

/**
 * Render a resolver error. Takes the WHOLE typed error, not just its kind, so the
 * batch-only message can name the base model the caller should retarget to.
 *
 * The interpolated id is derived by the resolver from the OWNED config snapshot —
 * never a substring of the client's `model` field — so the no-echo rule holds. The
 * alternative is offered only when a routable model bearing that id actually
 * exists on the same provider; otherwise the base is stated without any promise
 * that it can be routed.
 */
export const routeError = (err: RouteError): ProxyError => {
  const mapped = ROUTE_MAP[err.error];
  if (err.error !== 'batch_only_model' || err.baseModelId === undefined) return of(mapped);
  const suffix =
    err.baseIsRoutable === true
      ? `; use "${err.baseModelId}" instead`
      : `; its base model is "${err.baseModelId}"`;
  return new ProxyError(mapped.status, `${mapped.message}${suffix}`, mapped.type, mapped.code);
};
export const providerErrorToProxy = (err: ProviderError): ProxyError => of(PROVIDER_MAP[err.kind]);

export const badRequest = (message: string): ProxyError =>
  new ProxyError(400, message, 'invalid_request_error', 'bad_request');
export const unauthorized = (): ProxyError =>
  new ProxyError(401, 'invalid API key', 'authentication_error', 'invalid_api_key');
export const serviceUnavailable = (
  message: string,
  headers?: Readonly<Record<string, string>>,
): ProxyError => new ProxyError(503, message, 'api_error', 'unavailable', headers);
/** A `block` budget is at/over threshold — reject the request pre-upstream (#16),
 * naming the budget AND its reset (from the hit) so the caller knows when to retry. */
export const budgetBlocked = (hit: BudgetHit): ProxyError =>
  new ProxyError(
    402,
    `budget exceeded: ${hit.budget.name} (resets ${hit.resetAt.toISOString()})`,
    'invalid_request_error',
    'budget_exceeded',
  );
/** Fail-closed enforcement: the budget check couldn't be trusted (Redis fault /
 * stale reconciliation) and the operator chose to reject rather than allow (#16). */
export const budgetEnforcementUnavailable = (): ProxyError =>
  new ProxyError(
    503,
    'budget enforcement unavailable',
    'api_error',
    'budget_enforcement_unavailable',
  );
export const internalError = (): ProxyError =>
  new ProxyError(500, 'internal proxy error', 'api_error', null);
/** The `/v1` request body exceeded `PROXY_MAX_BODY_BYTES` (E1.1). Raised by the
 * body parser before Nest routing, so it is rendered by the `/v1` body-parse
 * error handler in the Express chain, not the Nest exception filter. */
export const requestTooLarge = (): ProxyError =>
  new ProxyError(413, 'request body too large', 'invalid_request_error', 'request_too_large');

/** Any thrown value → a ProxyError (a #6 ProviderError maps to its kind). */
export function toProxyError(err: unknown): ProxyError {
  if (err instanceof ProxyError) return err;
  if (err instanceof ProviderCircuitOpenError)
    return serviceUnavailable('provider temporarily unavailable');
  if (err instanceof ProviderError) return providerErrorToProxy(err);
  return internalError();
}

/** Render a ProxyError as `{ status, body }` in the client's protocol shape. */
export function renderProxyError(
  err: ProxyError,
  protocol: ClientProtocol,
): { status: number; body: unknown } {
  if (protocol === 'anthropic') {
    return {
      status: err.status,
      body: { type: 'error', error: { type: err.errorType, message: err.publicMessage } },
    };
  }
  return {
    status: err.status,
    body: { error: { message: err.publicMessage, type: err.errorType, code: err.code } },
  };
}

/** The ONE place a ProxyError becomes an HTTP response (prepare-bridge-seams): the `/v1`
 * exception filter and the `/v1` body-parse error handler both call it, so the two can
 * never drift on whether the error's headers are applied. If a response byte has already
 * been sent nothing may be set — the response is only ended. Otherwise each header is set
 * first, then the status and the protocol-shaped body from {@link renderProxyError}.
 * `renderProxyError` and {@link proxyErrorFrame} never read the headers, so an in-stream
 * frame stays byte-identical with or without them. */
export function writeProxyError(res: Response, err: ProxyError, protocol: ClientProtocol): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  for (const [name, value] of Object.entries(err.headers)) res.setHeader(name, value);
  const { status, body } = renderProxyError(err, protocol);
  res.status(status).json(body);
}

/** Map ANY thrown value to the client-safe ProxyError the `/v1` exception filter
 * renders — moved here (add-stream-keepalive) so a stream that has already made its
 * early response commit maps a late pre-commit failure EXACTLY as the HTTP path
 * would, then frames it in-stream. Fixed, non-leaking messages throughout. */
export function asProxyError(exception: unknown): ProxyError {
  if (exception instanceof ProxyError) return exception;
  if (exception instanceof UnauthorizedException) return unauthorized();
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    // Fixed, non-leaking message by status class (never Nest's default body).
    if (status === 401) return unauthorized();
    const message = status < 500 ? 'invalid request' : 'internal proxy error';
    const type = status < 500 ? 'invalid_request_error' : 'api_error';
    return new ProxyError(status, message, type, null);
  }
  // Unknown thrown value (incl. a #6 ProviderError) → mapped or generic 500.
  const mapped = toProxyError(exception);
  return mapped instanceof ProxyError ? mapped : internalError();
}

/** A ProxyError as ONE in-stream SSE frame in the client's own streaming-error shape
 * (add-stream-keepalive): the SAME body `renderProxyError` gives the HTTP path, minus
 * the status the early response commit already spent. OpenAI clients treat a
 * `data: {"error":…}` frame as a stream error and stop at `[DONE]`; Anthropic ends the
 * stream on an `error` event. */
export function proxyErrorFrame(protocol: ClientProtocol, err: ProxyError): string {
  const { body } = renderProxyError(err, protocol);
  if (protocol === 'anthropic') return formatSseEvent('error', body);
  return formatSseData(body) + 'data: [DONE]\n\n';
}

/** Client protocol from the request path (`/v1/messages` is Anthropic;
 * tolerate a trailing slash from Express's non-strict routing). */
export function protocolForPath(path: string): ClientProtocol {
  return /\/messages\/?$/i.test(path) ? 'anthropic' : 'openai';
}
