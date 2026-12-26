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
  THROTTLE_KINDS,
  assertNever,
  formatSseData,
  formatSseEvent,
  type ProviderErrorKind,
  type RouteError,
  type RouteErrorKind,
} from '@polyrouter/data-plane';
import type { BudgetHit } from '../budgets/budget-service';

export type ClientProtocol = 'openai' | 'anthropic' | 'openai_responses';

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
  // add-tier-path-prefix: a `/tier/<key>/v1` base URL naming no tier. 404 (the addressed
  // resource is not there) with a fixed message that never echoes the path segment.
  unknown_tier: {
    status: 404,
    message: 'routing tier not found',
    type: 'invalid_request_error',
    code: 'tier_not_found',
  },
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

// ---------------------------------------------------------------------------------------------
// The batch bridge's kinds (add-batch-bridge, design D16)
// ---------------------------------------------------------------------------------------------

/** The fixed message `/v1/batches` gives `batch_unbounded`, declared HERE because the bridge
 * reuses it byte for byte and `batch-errors.ts` (which imports this module) reads it back, so
 * the two surfaces cannot drift and there is no import cycle. */
export const BATCH_UNBOUNDED_MESSAGE =
  'the batch cost cannot be bounded under a block budget: set max_tokens on every item or use a model with a known batch rate and output cap';

/**
 * Every kind a batch-bridged `/v1/chat/completions` or `/v1/messages` request can fail with that
 * is not already a resolver, provider or budget kind. Six are the bridge's own; the rest are
 * the bridge's wording of kinds the `/v1/batches` taxonomy already has, where one kind carries
 * two messages (`batch_not_supported`, `batch_item_invalid`) so each gets its own key. The
 * `code` an OpenAI client sees is the entry's `code`, which for a reused kind is the batch
 * kind's name.
 *
 * Listed here, not derived from {@link BRIDGE_MAP}, so the map is compiler-total over the list:
 * a kind added without a client-facing entry is a build failure, never a runtime default.
 */
export const BRIDGE_ERROR_KINDS = [
  'batch_pending',
  'bridge_capacity',
  'batch_provider_limit',
  'batch_failed',
  'batch_expired',
  'bridge_client_unconfigured',
  'batch_not_supported_disabled',
  'batch_not_supported_no_seam',
  'batch_item_invalid_text_only',
  'batch_item_invalid_max_tokens',
  'batch_item_invalid_cache_control',
  'batch_unbounded',
  'batch_results_expired',
] as const;
export type BridgeErrorKind = (typeof BRIDGE_ERROR_KINDS)[number];

/** A bridge entry: like {@link Mapped} but its `code` is always present, plus the headers
 * that do NOT depend on a runtime value (the reused kinds are never retryable). */
interface BridgeMapped {
  readonly status: number;
  readonly message: string;
  readonly type: string;
  readonly code: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** The static header set of a kind a retry cannot change. */
const NOT_RETRYABLE: Readonly<Record<string, string>> = Object.freeze({
  'x-should-retry': 'false',
});

/**
 * Total over {@link BridgeErrorKind}. Each kind must be distinguishable in BOTH envelopes by
 * status and fixed message, because the Anthropic envelope renders no `code`: no (status,
 * message) pair repeats across the resolver, provider and bridge kinds (the taxonomy spec
 * enforces it). Every message is a constant that names no tier key, model id, digest,
 * `custom_id`, spend figure or upstream text, so it can reach any client verbatim.
 *
 * Headers: the four kinds that carry a runtime `Retry-After` are built by their own
 * constructors below and carry none here; `x-polyrouter-batch-id` is never set by any
 * constructor, because the waiter's binding decides whether the answer is given while bound to
 * a committed job row (design D3, D13, U6 Q3).
 */
export const BRIDGE_MAP: Readonly<Record<BridgeErrorKind, BridgeMapped>> = {
  batch_pending: {
    status: 429,
    message: 'the batch job serving this request has not finished; retry after the indicated delay',
    type: 'rate_limit_error',
    code: 'batch_pending',
  },
  bridge_capacity: {
    status: 429,
    message:
      'too many batch-bridged requests are open or were recently retried for this agent; retry after the indicated delay',
    type: 'rate_limit_error',
    code: 'bridge_capacity',
  },
  // add-batch-admission-limits D7: provider admission refused NEW work before any job exists, so
  // it is told apart from `batch_pending` (a job exists) and `bridge_capacity` (an agent's cap)
  // by status and fixed message in both envelopes. The message names no provider, model, tier,
  // dimension, figure or upstream text; which provider and which dimension are in the metrics and
  // the log, never on the wire. `Retry-After` is built by {@link batchProviderLimit}.
  batch_provider_limit: {
    status: 429,
    message:
      "the provider's batch capacity for this request is not available right now; retry after the indicated delay",
    type: 'rate_limit_error',
    code: 'batch_provider_limit',
  },
  batch_failed: {
    status: 502,
    message: 'the batch job serving this request failed',
    type: 'api_error',
    code: 'batch_failed',
  },
  batch_expired: {
    status: 504,
    message: 'the batch job serving this request expired before it completed',
    type: 'api_error',
    code: 'batch_expired',
  },
  // Raised before any job row, reservation or upstream call, so no header is needed: the
  // owner fixes the client (and ticks the agent) rather than retrying.
  bridge_client_unconfigured: {
    status: 400,
    message:
      'this agent is not marked bridge-ready; configure its client for long waits (see the batch bridge recipe) and mark it ready in the dashboard',
    type: 'invalid_request_error',
    code: 'bridge_client_unconfigured',
  },
  // The reused `/v1/batches` kinds, in the bridge's words. None names the derived item id (a
  // bridged client never sees it), and none is retryable: a retry cannot change the cause.
  batch_not_supported_disabled: {
    status: 400,
    message: 'batches are disabled on this instance',
    type: 'invalid_request_error',
    code: 'batch_not_supported',
    headers: NOT_RETRYABLE,
  },
  batch_not_supported_no_seam: {
    status: 400,
    message: 'the batch-reserved model this tier would use has no batch API',
    type: 'invalid_request_error',
    code: 'batch_not_supported',
    headers: NOT_RETRYABLE,
  },
  batch_item_invalid_text_only: {
    status: 400,
    message: "this request cannot be served by a batch: the tier's batch model accepts text only",
    type: 'invalid_request_error',
    code: 'batch_item_invalid',
    headers: NOT_RETRYABLE,
  },
  batch_item_invalid_max_tokens: {
    status: 400,
    message:
      "this request cannot be served by a batch: the requested max tokens exceed the batch model's output limit",
    type: 'invalid_request_error',
    code: 'batch_item_invalid',
    headers: NOT_RETRYABLE,
  },
  // add-bridge-cache-policy D3: a layout the provider rejects only when the batch has ended.
  // The one message states the rules and nothing about the request: no count, no marker.
  batch_item_invalid_cache_control: {
    status: 400,
    message:
      "this request cannot be served by a batch: its cache_control markers break the provider's rules (at most 4 breakpoints, the request-level one included; a longer lifetime before a shorter one, and the request-level marker's lifetime equal to the last block's)",
    type: 'invalid_request_error',
    code: 'batch_item_invalid',
    headers: NOT_RETRYABLE,
  },
  batch_unbounded: {
    status: 400,
    message: BATCH_UNBOUNDED_MESSAGE,
    type: 'invalid_request_error',
    code: 'batch_unbounded',
    headers: NOT_RETRYABLE,
  },
  // Not retryable: a retry would be NEW paid work, which the agent must choose to start.
  batch_results_expired: {
    status: 410,
    message: 'the batch job serving this request finished, but its results are no longer available',
    type: 'invalid_request_error',
    code: 'batch_results_expired',
    headers: NOT_RETRYABLE,
  },
};

/** The bridge kinds whose headers are fixed (no runtime `Retry-After`): built by
 * {@link bridgeError}. The other five have their own constructors. */
export type BridgeFixedKind = Exclude<
  BridgeErrorKind,
  'batch_pending' | 'bridge_capacity' | 'batch_provider_limit' | 'batch_failed' | 'batch_expired'
>;

const BRIDGE_MESSAGES: ReadonlySet<string> = new Set(
  Object.values(BRIDGE_MAP).map((m) => m.message),
);

/** Whether `err` already carries a bridge kind's fixed message (they are unique), so it names
 * nothing a bridged client must not see and needs no re-rendering. A kind that shares its
 * `code` with another can only be told apart this way (add-bridge-cache-policy D3). */
export const isFixedBridgeError = (err: ProxyError): boolean =>
  BRIDGE_MESSAGES.has(err.publicMessage);

/** The longest `Retry-After` any bridge answer carries. 60 s is the largest delay the common
 * clients honour (openai-node ignores `Retry-After` above it; Claude Code gives up at once). */
const BRIDGE_RETRY_AFTER_MAX_S = 60;

/** A whole-second `Retry-After` value, clamped to 1..60 so the cap holds whatever a caller
 * computed: 0 would invite an immediate retry into the same wait, and more than 60 is a delay
 * the common clients ignore. Server-derived only, never a provider's own value. */
const retryAfterValue = (seconds: number): string =>
  String(
    Number.isFinite(seconds)
      ? Math.min(BRIDGE_RETRY_AFTER_MAX_S, Math.max(1, Math.ceil(seconds)))
      : BRIDGE_RETRY_AFTER_MAX_S,
  );

const bridgeOf = (
  kind: BridgeErrorKind,
  headers?: Readonly<Record<string, string>>,
): ProxyError => {
  const m = BRIDGE_MAP[kind];
  return new ProxyError(m.status, m.message, m.type, m.code, headers ?? m.headers);
};

/**
 * The error a synchronous chain walk that served nothing ends on
 * (add-retry-after-on-throttle): the provider mapping, plus `Retry-After` when the answer is a
 * throttle kind and the walk reported when a member could answer. The value is polyrouter's
 * own (breaker, plan pause or the configured default), never upstream text; no
 * `x-should-retry`. `throttleDefaultS` is `PROXY_THROTTLE_RETRY_AFTER_S`: 0 turns the header
 * off. `earlierMs` is the delay of a leg walked before this one (a cascade's failed cheap
 * leg): the header takes the smaller, the kind still comes from `result`.
 */
export const walkError = (
  result: { readonly error: ProviderError; readonly retryAfterMs?: number },
  throttleDefaultS: number,
  earlierMs?: number,
): ProxyError => {
  const m = PROVIDER_MAP[result.error.kind];
  const delayMs = Math.min(result.retryAfterMs ?? Infinity, earlierMs ?? Infinity);
  if (throttleDefaultS === 0 || delayMs === Infinity || !THROTTLE_KINDS.has(result.error.kind)) {
    return of(m);
  }
  return new ProxyError(m.status, m.message, m.type, m.code, {
    'retry-after': retryAfterValue(delayMs / 1000),
  });
};

/**
 * The agent's own requests-per-minute limit (add-agent-rate-and-concurrency-caps). Raised
 * before any row exists and outside the provider, route and bridge taxonomies. The message
 * names no figure and is the only thing that tells it apart for an Anthropic client.
 */
export const agentRateLimited = (retryAfterS: number): ProxyError =>
  new ProxyError(
    429,
    'this agent has reached its request rate limit',
    'rate_limit_error',
    'agent_rate_limit',
    { 'retry-after': retryAfterValue(retryAfterS) },
  );

/** The agent's own concurrent-requests limit. */
export const agentConcurrencyLimited = (retryAfterS: number): ProxyError =>
  new ProxyError(
    429,
    'this agent has reached its concurrent request limit',
    'rate_limit_error',
    'agent_concurrency_limit',
    { 'retry-after': retryAfterValue(retryAfterS) },
  );

/** A bridged request's hold ended before its job finished: retry after the delay. */
export const bridgePending = (retryAfterS: number): ProxyError =>
  bridgeOf('batch_pending', {
    'retry-after': retryAfterValue(retryAfterS),
    'x-should-retry': 'true',
  });

/** New bridged work was refused by a cap (per agent, per fingerprint, slots or held). */
export const bridgeCapacity = (retryAfterS: number): ProxyError =>
  bridgeOf('bridge_capacity', {
    'retry-after': retryAfterValue(retryAfterS),
    'x-should-retry': 'true',
  });

/**
 * Provider admission refused NEW work (add-batch-admission-limits D7): the provider's batch
 * capacity for this request is not available right now. `Retry-After` is the counter's own,
 * server-derived delay in whole seconds (a window's remaining time, or a gauge's fixed one),
 * clamped to 1..60 and never the provider's; `x-should-retry: true` because a retry CAN succeed (a
 * window ages out, a gauge empties, and a request that could never fit is admitted instead).
 * There is no `x-polyrouter-batch-id` here: no job exists, and no constructor sets one.
 */
export const batchProviderLimit = (retryAfterS: number): ProxyError =>
  bridgeOf('batch_provider_limit', {
    'retry-after': retryAfterValue(retryAfterS),
    'x-should-retry': 'true',
  });

/** The job ended with nothing to deliver. Retryable (with a delay) unless its owner cancelled
 * it, which is a decision a retry must not undo: no `Retry-After` then. */
export const batchFailed = (
  opts: { readonly retry: true; readonly retryAfterS: number } | { readonly retry: false },
): ProxyError =>
  bridgeOf(
    'batch_failed',
    opts.retry
      ? { 'retry-after': retryAfterValue(opts.retryAfterS), 'x-should-retry': 'true' }
      : { 'x-should-retry': 'false' },
  );

/** The job expired before it completed: retryable (it is new work), after a delay. */
export const batchExpired = (retryAfterS: number): ProxyError =>
  bridgeOf('batch_expired', {
    'retry-after': retryAfterValue(retryAfterS),
    'x-should-retry': 'true',
  });

/** The agent is not marked bridge-ready. No header: the owner fixes the client. */
export const bridgeClientUnconfigured = (): ProxyError => bridgeOf('bridge_client_unconfigured');

/** The bridge wording of a reused `/v1/batches` kind, carrying `x-should-retry: false`. */
export const bridgeError = (kind: BridgeFixedKind): ProxyError => bridgeOf(kind);

/** The provider kinds a retry cannot change: the request itself is wrong, refused for its
 * content, denied, or names a model the upstream does not have. Every other kind (a rate
 * limit, an outage, an unusable credential, an unclassified refusal) may clear on its own.
 * The ONE list the bridge's claim-close rule (D6), its error headers (D13) and this mapping
 * all read (U5 A1, U6 Q5). */
export const DETERMINISTIC_ITEM_KINDS = [
  'bad_request',
  'content_policy',
  'policy_block',
  'permission',
  'unknown_model',
] as const satisfies readonly ProviderErrorKind[];

const DETERMINISTIC_ITEM_KIND_SET: ReadonlySet<ProviderErrorKind> = new Set(
  DETERMINISTIC_ITEM_KINDS,
);

/**
 * A bridged job's failed item, or a create the upstream rejected, rendered as the client's own
 * error: the provider mapping's status, type and message (what `/v1/batches` renders for the
 * same kind), plus `x-should-retry` by kind (`false` for a deterministic kind, `true` for every
 * other, U5 A4). `Retry-After` is added ONLY when the caller passes `retryAfterS` and the kind
 * is not deterministic: only the create path passes it (U6 Q6), so a failed item carries
 * `x-should-retry` alone whatever its kind (U6 Q9). The provider's own `Retry-After` is never
 * read, because a bridged answer carries only fixed or server-derived headers.
 *
 * Takes the kind, not the error, so a failed item (which has a kind and no error object) and a
 * rejected create (a `ProviderError`) share one constructor.
 */
export const bridgedItemError = (
  providerError: { readonly kind: ProviderErrorKind },
  opts: { readonly retryAfterS?: number } = {},
): ProxyError => {
  const kind = providerError.kind;
  const m = PROVIDER_MAP[kind];
  const deterministic = DETERMINISTIC_ITEM_KIND_SET.has(kind);
  const headers: Record<string, string> = { 'x-should-retry': deterministic ? 'false' : 'true' };
  if (!deterministic && opts.retryAfterS !== undefined) {
    headers['retry-after'] = retryAfterValue(opts.retryAfterS);
  }
  return new ProxyError(m.status, m.message, m.type, m.code, headers);
};

/**
 * The typed hand-off from the proxy to the batch bridge. It IS a `ProxyError` carrying
 * `batch_reserved_tier`'s mapping, so if anything ever lets it reach the `/v1` filter uncaught
 * the client sees exactly today's refusal (design D3: the bridge degrades to the refusal it
 * replaces, never to a stall or a 500). The payload (an attach or a claim request) is typed by
 * the bridge, which owns its shape; this module only fixes the error contract.
 */
export class BridgeRequired<P = unknown> extends ProxyError {
  constructor(readonly payload: P) {
    super(
      ROUTE_MAP.batch_reserved_tier.status,
      ROUTE_MAP.batch_reserved_tier.message,
      ROUTE_MAP.batch_reserved_tier.type,
      ROUTE_MAP.batch_reserved_tier.code,
    );
    this.name = 'BridgeRequired';
  }
}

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
/** A construct the endpoint refuses (add-responses-endpoint). `message` MUST be a fixed one
 * naming only a field (`UnsupportedRequestError`'s closed table), never a client value. */
export const unsupportedParameter = (message: string): ProxyError =>
  new ProxyError(400, message, 'invalid_request_error', 'unsupported_parameter');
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
  switch (protocol) {
    case 'openai':
    case 'openai_responses':
      return {
        status: err.status,
        body: { error: { message: err.publicMessage, type: err.errorType, code: err.code } },
      };
    case 'anthropic':
      return {
        status: err.status,
        body: { type: 'error', error: { type: err.errorType, message: err.publicMessage } },
      };
    default:
      return assertNever(protocol);
  }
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
  switch (protocol) {
    case 'openai':
      return formatSseData(body) + 'data: [DONE]\n\n';
    case 'anthropic':
      return formatSseEvent('error', body);
    // add-responses-endpoint: the Responses `error` event is flat, and there is no `[DONE]`.
    case 'openai_responses':
      return formatSseEvent('error', {
        type: 'error',
        code: err.code,
        message: err.publicMessage,
        param: null,
      });
    default:
      return assertNever(protocol);
  }
}

/** Client protocol from the request path (`/v1/messages` is Anthropic; `/v1/responses`
 * and everything under it is Responses, so its 404s use the same envelope). Tolerates a
 * trailing slash from Express's non-strict routing, and a path already stripped of `/v1`. */
export function protocolForPath(path: string): ClientProtocol {
  if (/\/messages\/?$/i.test(path)) return 'anthropic';
  if (/^(\/v1)?\/responses(\/|$)/i.test(path)) return 'openai_responses';
  return 'openai';
}
