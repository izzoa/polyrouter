/**
 * fix-4xx-error-taxonomy — the client-facing and operator-facing surfaces of the
 * provider-error taxonomy, driven by the CANONICAL kind array so a kind added later
 * cannot slip through with a silent default.
 *
 * `PROVIDER_MAP` is a `Record<ProviderErrorKind, …>` and so is compiler-enforced;
 * `FIXED_MESSAGE` is a `Record<string, …>` with a `?? 'provider error'` fallback and
 * is NOT — that silent-degradation path is closed here by test instead.
 */
import {
  PROVIDER_ERROR_KINDS,
  ProviderError,
  ROUTE_ERROR_KINDS,
  terminalErrorFrame,
} from '@polyrouter/data-plane';

import { toSafeProviderMessage } from '../providers/providers.service';
import {
  BATCH_ERROR_MAP,
  batchBudgetBlocked,
  batchError,
  batchItemError,
  type BatchErrorKind,
} from '../batch/batch-errors';
import type { BudgetHit } from '../budgets/budget-service';
import {
  BRIDGE_ERROR_KINDS,
  BRIDGE_MAP,
  BridgeRequired,
  DETERMINISTIC_ITEM_KINDS,
  ProxyError,
  agentConcurrencyLimited,
  agentRateLimited,
  asProxyError,
  badRequest,
  batchExpired,
  batchFailed,
  batchProviderLimit,
  bridgeCapacity,
  bridgeClientUnconfigured,
  bridgeError,
  bridgePending,
  bridgedItemError,
  budgetBlocked,
  budgetEnforcementUnavailable,
  internalError,
  isFixedBridgeError,
  providerErrorToProxy,
  proxyErrorFrame,
  renderProxyError,
  requestTooLarge,
  routeError,
  serviceUnavailable,
  toProxyError,
  unauthorized,
  unsupportedParameter,
  walkError,
  type BridgeErrorKind,
  type BridgeFixedKind,
  type ClientProtocol,
} from './proxy-errors';

describe('every taxonomy kind has a client-facing mapping', () => {
  it.each([...PROVIDER_ERROR_KINDS])('%s maps to a sane proxy error', (kind) => {
    const proxied = providerErrorToProxy(new ProviderError(kind, 'internal detail'));
    expect(proxied.status).toBeGreaterThanOrEqual(400);
    expect(proxied.publicMessage.length).toBeGreaterThan(0);
    // never leaks the upstream's own text, a request id, or a credential
    expect(proxied.publicMessage).not.toContain('internal detail');
  });

  // The statuses the reported incident turned on: a well-formed request refused for
  // credit must NOT come back as a 400 `invalid_request_error`, which is the one
  // class a well-behaved agent will never retry.
  it.each([
    ['insufficient_funds', 502, 'upstream_credits', 'api_error'],
    ['content_policy', 400, 'content_filter', 'invalid_request_error'],
    ['policy_block', 451, 'policy_block', 'invalid_request_error'],
    ['permission', 403, 'upstream_permission', 'permission_error'],
    ['upstream_rejected', 502, 'upstream_rejected', 'api_error'],
    // classify-plan-quota-errors (design D4): each plan kind takes the `type` of the
    // existing kind it shares a status and a meaning with.
    ['quota_exhausted', 429, 'plan_quota_exhausted', 'rate_limit_error'],
    ['risk_control', 429, 'plan_risk_control', 'rate_limit_error'],
    ['plan_entitlement', 403, 'plan_entitlement', 'permission_error'],
    ['plan_inactive', 502, 'plan_inactive', 'api_error'],
  ] as const)('%s → HTTP %i with code %s and type %s', (kind, status, code, type) => {
    const proxied = providerErrorToProxy(new ProviderError(kind, 'x'));
    expect(proxied.status).toBe(status);
    expect(proxied.code).toBe(code);
    expect(proxied.errorType).toBe(type);
  });

  it('an out-of-credit chain exhaustion is never a bare 400 invalid_request_error', () => {
    const proxied = providerErrorToProxy(new ProviderError('insufficient_funds', 'x'));
    expect(proxied.status).not.toBe(400);
    expect(proxied.errorType).not.toBe('invalid_request_error');
  });
});

// The Anthropic envelope renders only `error.type` and `message` — no `code` — so a
// kind whose distinction lives solely in `code` would be invisible to an Anthropic
// client. Every new kind must be separable by STATUS + MESSAGE in both shapes.
describe('both protocol envelopes carry the distinction', () => {
  const NEW_KINDS = [
    'insufficient_funds',
    'content_policy',
    'policy_block',
    'permission',
    'upstream_rejected',
    // fix-bad-request-dead-end: shares 502 with `insufficient_funds`/`auth`/
    // `upstream_rejected`, so its FIXED MESSAGE is the sole carrier of the distinction
    // in the Anthropic shape. The uniqueness assertion below is what enforces that.
    'oversized_response',
    // classify-plan-quota-errors: two of these share 429 with `rate_limit` and the 502 and
    // 403 ones share a status with existing kinds, so the fixed MESSAGE is the sole carrier
    // of the distinction in the Anthropic shape.
    'quota_exhausted',
    'risk_control',
    'plan_entitlement',
    'plan_inactive',
  ] as const;

  it.each([...NEW_KINDS])('%s is distinguishable in the Anthropic shape', (kind) => {
    const rendered = renderProxyError(
      providerErrorToProxy(new ProviderError(kind, 'x')),
      'anthropic',
    );
    const body = rendered.body as { type: string; error: { type: string; message: string } };
    expect(body.type).toBe('error');
    expect(body.error.message.length).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain('code');
  });

  // Widened from the NEW_KINDS list to EVERY kind (classify-plan-quota-errors): NEW_KINDS
  // holds neither `rate_limit`, `auth` nor `unavailable`, so a plan kind could have shared
  // a status and message with one of them unnoticed.
  it('no two kinds share a (status, message) pair in the Anthropic shape', () => {
    const seen = PROVIDER_ERROR_KINDS.map((kind) => {
      const r = renderProxyError(providerErrorToProxy(new ProviderError(kind, 'x')), 'anthropic');
      const body = r.body as { error: { message: string } };
      return `${String(r.status)}|${body.error.message}`;
    });
    expect(new Set(seen).size).toBe(PROVIDER_ERROR_KINDS.length);
  });

  // Each plan kind is distinct from every kind that shares its status.
  it.each([
    ['quota_exhausted', ['rate_limit', 'risk_control']],
    ['risk_control', ['rate_limit', 'quota_exhausted']],
    ['plan_entitlement', ['permission']],
    ['plan_inactive', ['auth', 'insufficient_funds', 'upstream_rejected', 'oversized_response']],
  ] as const)('%s is distinct from the kinds sharing its status', (kind, others) => {
    const anthropic = (k: (typeof PROVIDER_ERROR_KINDS)[number]) => {
      const r = renderProxyError(providerErrorToProxy(new ProviderError(k, 'x')), 'anthropic');
      return {
        status: r.status,
        message: (r.body as { error: { message: string } }).error.message,
      };
    };
    const mine = anthropic(kind);
    for (const other of others) {
      const o = anthropic(other);
      expect(o.status).toBe(mine.status); // the comparison set really shares the status
      expect(o.message).not.toBe(mine.message);
    }
  });

  // inference-proxy scenarios "A plan's exhausted quota reaches the client as its own 429"
  // and "The other plan kinds reach the client with their own status, type and message".
  it.each([
    [
      'quota_exhausted',
      429,
      'rate_limit_error',
      'plan_quota_exhausted',
      'upstream plan usage limit reached',
    ],
    [
      'risk_control',
      429,
      'rate_limit_error',
      'plan_risk_control',
      'upstream plan throttled the account',
    ],
    [
      'plan_entitlement',
      403,
      'permission_error',
      'plan_entitlement',
      'upstream plan does not include this model',
    ],
    [
      'plan_inactive',
      502,
      'api_error',
      'plan_inactive',
      'upstream plan is not active for this key',
    ],
  ] as const)(
    '%s renders both envelopes with status %i, type %s, message and (OpenAI only) code',
    (kind, status, type, code, message) => {
      const err = new ProviderError(kind, 'provider text that must not leak', { status: 429 });
      const openai = renderProxyError(providerErrorToProxy(err), 'openai');
      expect(openai.status).toBe(status);
      expect(
        (openai.body as { error: { type: string; code: string; message: string } }).error,
      ).toEqual({ type, code, message });

      const anthropic = renderProxyError(providerErrorToProxy(err), 'anthropic');
      expect(anthropic.status).toBe(status);
      expect(anthropic.body).toEqual({ type: 'error', error: { type, message } });
      expect(JSON.stringify(anthropic.body)).not.toContain('code');
      expect(JSON.stringify(anthropic.body)).not.toContain('provider text');
    },
  );

  it('the OpenAI shape additionally carries the code', () => {
    const r = renderProxyError(
      providerErrorToProxy(new ProviderError('content_policy', 'x')),
      'openai',
    );
    expect((r.body as { error: { code: string } }).error.code).toBe('content_filter');
  });
});

// clarify-batch-reserved-tier-refusal. The resolver's error kinds had no canonical list and
// so no both-envelope test: `ROUTE_MAP` is compiler-total, but nothing checked that a route
// kind is told apart from every other kind once the Anthropic envelope drops `code`. Driven
// by `ROUTE_ERROR_KINDS`, so a kind added later is covered without editing this block.
describe('every resolver kind has a client-facing mapping', () => {
  const BATCH_RESERVED_MESSAGE =
    'the resolved routing tier is reserved for batch requests; submit them through POST /v1/batches';

  it.each([...ROUTE_ERROR_KINDS])('%s maps to a sane proxy error', (kind) => {
    const proxied = routeError({ error: kind, detail: 'internal-detail' });
    expect(proxied.status).toBeGreaterThanOrEqual(400);
    expect(proxied.publicMessage.length).toBeGreaterThan(0);
    // `detail` is the resolver's internal field (a tier key or an external model id);
    // it is never interpolated here (only `batch_only_model`'s derived base id is).
    expect(proxied.publicMessage).not.toContain('internal-detail');
  });

  // add-tier-path-prefix. (Status, message) uniqueness is asserted over every kind below.
  it.each(['openai', 'anthropic', 'openai_responses'] as const)(
    'unknown_tier is a fixed 404 that echoes no segment (%s)',
    (protocol) => {
      const r = renderProxyError(
        routeError({ error: 'unknown_tier', detail: 'SEGMENT' }),
        protocol,
      );
      expect(r.status).toBe(404);
      const error = (r.body as { error: Record<string, unknown> }).error;
      expect(error['message']).toBe('routing tier not found');
      expect(error['type']).toBe('invalid_request_error');
      if (protocol === 'anthropic') expect(error).not.toHaveProperty('code');
      else expect(error['code']).toBe('tier_not_found');
      expect(JSON.stringify(r.body)).not.toContain('SEGMENT');
    },
  );

  it('batch_reserved_tier is 400 / invalid_request_error / batch_reserved_tier with a fixed message', () => {
    const proxied = routeError({ error: 'batch_reserved_tier', detail: 'batchonly' });
    expect(proxied.status).toBe(400);
    expect(proxied.errorType).toBe('invalid_request_error');
    expect(proxied.code).toBe('batch_reserved_tier');
    expect(proxied.publicMessage).toBe(BATCH_RESERVED_MESSAGE);
  });

  it('batch_reserved_tier renders the OpenAI envelope with its code', () => {
    const r = renderProxyError(routeError({ error: 'batch_reserved_tier', detail: 't' }), 'openai');
    expect(r.status).toBe(400);
    expect(r.body).toEqual({
      error: {
        message: BATCH_RESERVED_MESSAGE,
        type: 'invalid_request_error',
        code: 'batch_reserved_tier',
      },
    });
  });

  it('batch_reserved_tier renders the Anthropic envelope with NO code', () => {
    const r = renderProxyError(
      routeError({ error: 'batch_reserved_tier', detail: 't' }),
      'anthropic',
    );
    expect(r.status).toBe(400);
    expect(r.body).toEqual({
      type: 'error',
      error: { type: 'invalid_request_error', message: BATCH_RESERVED_MESSAGE },
    });
    expect(JSON.stringify(r.body)).not.toContain('code');
  });

  // The tier is configuration the caller never named on a rule or `default` path, so the
  // message is a constant: a tier key in it would disclose routing config to a key holder.
  it('batch_reserved_tier never echoes the tier key in either envelope', () => {
    for (const protocol of ['openai', 'anthropic'] as const) {
      const r = renderProxyError(
        routeError({ error: 'batch_reserved_tier', detail: 'secret-tier' }),
        protocol,
      );
      expect(JSON.stringify(r.body)).not.toContain('secret-tier');
    }
  });

  // The Anthropic envelope renders only `error.type` and `message`, so across the WHOLE
  // taxonomy (resolver kinds and provider kinds, which share one client surface) no two
  // kinds may share a status and message. `batch_only_model` is rendered without its base
  // id here, which is its bare constant message.
  it('no two kinds share a (status, message) pair in the Anthropic shape', () => {
    const pair = (proxied: ReturnType<typeof routeError>): string => {
      const r = renderProxyError(proxied, 'anthropic');
      return `${String(r.status)}|${(r.body as { error: { message: string } }).error.message}`;
    };
    const seen = [
      ...ROUTE_ERROR_KINDS.map((kind) => pair(routeError({ error: kind, detail: 'x' }))),
      ...PROVIDER_ERROR_KINDS.map((kind) =>
        pair(providerErrorToProxy(new ProviderError(kind, 'x'))),
      ),
    ];
    expect(new Set(seen).size).toBe(ROUTE_ERROR_KINDS.length + PROVIDER_ERROR_KINDS.length);
  });

  // The kinds that share batch_reserved_tier's status: its message must differ from each.
  it('batch_reserved_tier is distinct from every other 400 in the Anthropic shape', () => {
    const message = (proxied: ReturnType<typeof routeError>): string =>
      (renderProxyError(proxied, 'anthropic').body as { error: { message: string } }).error.message;
    const mine = message(routeError({ error: 'batch_reserved_tier', detail: 'x' }));
    for (const kind of ROUTE_ERROR_KINDS) {
      if (kind === 'batch_reserved_tier') continue;
      const other = routeError({ error: kind, detail: 'x' });
      if (other.status === 400) expect(message(other)).not.toBe(mine);
    }
    for (const kind of PROVIDER_ERROR_KINDS) {
      const other = providerErrorToProxy(new ProviderError(kind, 'x'));
      if (other.status === 400) expect(message(other)).not.toBe(mine);
    }
  });
});

describe('every taxonomy kind has an operator-facing label', () => {
  it.each([...PROVIDER_ERROR_KINDS])('%s has its own distinct message', (kind) => {
    expect(toSafeProviderMessage(kind)).not.toBe('provider error');
  });

  // classify-plan-quota-errors, provider-management "Each plan kind has its own operator
  // label": the exact wording, never the provider's own text.
  it.each([
    ['quota_exhausted', 'plan usage limit reached'],
    ['risk_control', 'provider throttled the account (risk control)'],
    ['plan_entitlement', 'plan does not include this model'],
    ['plan_inactive', 'no active plan for this key'],
  ] as const)('%s is labelled %j in the provider view', (kind, label) => {
    expect(toSafeProviderMessage(kind)).toBe(label);
  });

  it('no two kinds share a label', () => {
    const labels = PROVIDER_ERROR_KINDS.map((k) => toSafeProviderMessage(k));
    expect(new Set(labels).size).toBe(PROVIDER_ERROR_KINDS.length);
  });
});

// fix-bad-request-dead-end. The client-named path is byte-identical BY CONSTRUCTION
// (a single-element chain has no next member), so the envelope must not move — this
// is the regression guard for that claim, pinned in BOTH shapes.
describe('a client-named model’s 400 renders exactly as before', () => {
  it('OpenAI shape: 400 / invalid_request_error / code bad_request', () => {
    const r = renderProxyError(
      providerErrorToProxy(new ProviderError('bad_request', 'nope')),
      'openai',
    );
    expect(r.status).toBe(400);
    const body = r.body as { error: { type: string; code: string; message: string } };
    expect(body.error.type).toBe('invalid_request_error');
    expect(body.error.code).toBe('bad_request');
  });

  it('Anthropic shape: 400 with no code rendered at all', () => {
    const r = renderProxyError(
      providerErrorToProxy(new ProviderError('bad_request', 'nope')),
      'anthropic',
    );
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain('code');
  });

  it('the transport bound is a DIFFERENT envelope — 502, not the caller’s 400', () => {
    // The one wire-visible status change in this change: an over-cap upstream body
    // used to surface as the caller's 400 and now reports the upstream failure it is.
    const r = renderProxyError(
      providerErrorToProxy(new ProviderError('oversized_response', 'over cap')),
      'openai',
    );
    expect(r.status).toBe(502);
    const body = r.body as { error: { code: string; message: string } };
    expect(body.error.code).toBe('upstream_oversized');
    expect(body.error.message).toBe('upstream response exceeded the size limit');
    expect(body.error.message).not.toContain('bytes'); // never the cap or the body
  });
});

// prepare-bridge-seams (inference-proxy › "A `/v1` error carries only fixed, server-derived
// response headers"). A ProxyError may carry response headers; every constructor that existed
// before this change must keep an EMPTY set, so the only response a header can ever reach is
// one a later raiser asked for. The kinds are enumerated from the canonical arrays, so a kind
// added later is covered without editing this block.
describe('a ProxyError may carry response headers', () => {
  const PROTOCOLS: readonly ClientProtocol[] = ['openai', 'anthropic'];
  const HEADERS = { 'retry-after': '60', 'x-should-retry': 'true' } as const;

  it('defaults to an empty, frozen header set, and every plain error shares it', () => {
    const a = new ProxyError(503, 'm', 'api_error', 'unavailable');
    const b = new ProxyError(400, 'm', 'invalid_request_error', null);
    expect(a.headers).toEqual({});
    expect(Object.isFrozen(a.headers)).toBe(true);
    expect(a.headers).toBe(b.headers); // one frozen constant, nothing allocated per error
  });

  it('copies and freezes a supplied record, so the caller can neither alter nor be altered by it', () => {
    const supplied: Record<string, string> = { 'retry-after': '60' };
    const err = new ProxyError(503, 'm', 'api_error', 'unavailable', supplied);
    expect(err.headers).toEqual({ 'retry-after': '60' });
    expect(Object.isFrozen(err.headers)).toBe(true);
    expect(err.headers).not.toBe(supplied);

    supplied['retry-after'] = '1';
    supplied['injected'] = 'x';
    expect(err.headers).toEqual({ 'retry-after': '60' });
    expect(() => {
      (err.headers as Record<string, string>)['retry-after'] = '1';
    }).toThrow(TypeError); // strict mode: a frozen record rejects the write
  });

  it('leaves status, message, type and code exactly as given', () => {
    const err = new ProxyError(503, 'm', 'api_error', 'unavailable', HEADERS);
    expect([err.status, err.publicMessage, err.errorType, err.code]).toEqual([
      503,
      'm',
      'api_error',
      'unavailable',
    ]);
    expect(err.message).toBe('m');
  });

  it('asProxyError returns an error that carries headers as the SAME instance', () => {
    const err = new ProxyError(503, 'm', 'api_error', 'unavailable', HEADERS);
    expect(asProxyError(err)).toBe(err);
    expect(asProxyError(err).headers).toEqual(HEADERS);
    expect(toProxyError(err)).toBe(err);
  });

  it.each(PROTOCOLS)(
    'proxyErrorFrame is byte-identical with and without headers (%s): a frame never carries them',
    (protocol) => {
      const withHeaders = new ProxyError(503, 'm', 'api_error', 'unavailable', HEADERS);
      const without = new ProxyError(503, 'm', 'api_error', 'unavailable');
      const frame = proxyErrorFrame(protocol, withHeaders);
      expect(frame).toBe(proxyErrorFrame(protocol, without));
      expect(frame).not.toContain('retry-after');
      expect(frame).not.toContain('x-should-retry');
    },
  );

  it.each(PROTOCOLS)(
    'renderProxyError never reads the headers: the same status and body (%s)',
    (protocol) => {
      const withHeaders = new ProxyError(503, 'm', 'api_error', 'unavailable', HEADERS);
      const without = new ProxyError(503, 'm', 'api_error', 'unavailable');
      expect(renderProxyError(withHeaders, protocol)).toEqual(renderProxyError(without, protocol));
    },
  );

  // Every constructor that existed before this change, each over its whole kind set.
  const hit = {
    budget: { name: 'cap' },
    spentMicros: 0,
    pendingMicros: 0,
    periodId: 'p',
    periodStart: new Date(0),
    resetAt: new Date(86_400_000),
  } as unknown as BudgetHit;
  const BATCH_KINDS = Object.keys(BATCH_ERROR_MAP) as BatchErrorKind[];

  type Case = readonly [name: string, make: () => ProxyError];
  const named = (name: string, make: () => ProxyError): Case => [name, make];

  const EXISTING: readonly Case[] = [
    ...ROUTE_ERROR_KINDS.map((kind) =>
      named(`routeError(${kind})`, () => routeError({ error: kind, detail: 'x' })),
    ),
    // the one route kind whose message is completed at render time
    named('routeError(batch_only_model, with a base id)', () =>
      routeError({
        error: 'batch_only_model',
        detail: 'x',
        baseModelId: 'base',
        baseIsRoutable: true,
      }),
    ),
    ...PROVIDER_ERROR_KINDS.map((kind) =>
      named(`providerErrorToProxy(${kind})`, () =>
        providerErrorToProxy(new ProviderError(kind, 'x')),
      ),
    ),
    named('serviceUnavailable', () => serviceUnavailable('m')),
    named('budgetBlocked', () => budgetBlocked(hit)),
    named('budgetEnforcementUnavailable', () => budgetEnforcementUnavailable()),
    named('requestTooLarge', () => requestTooLarge()),
    named('badRequest', () => badRequest('m')),
    named('unauthorized', () => unauthorized()),
    named('internalError', () => internalError()),
    named('toProxyError(unknown value)', () => toProxyError(new Error('x'))),
    named('asProxyError(unknown value)', () => asProxyError('x')),
    ...BATCH_KINDS.map((kind) => named(`batchError(${kind})`, () => batchError(kind, 'detail'))),
    named('batchItemError', () => batchItemError('c1', 'rule')),
    named('batchBudgetBlocked', () => batchBudgetBlocked(hit, 1_500_000)),
  ];

  it.each(EXISTING.map(([name, make]) => [name, make] as const))(
    '%s yields an empty header set',
    (_name, make) => {
      const err = make();
      expect(err).toBeInstanceOf(ProxyError);
      expect(Object.keys(err.headers)).toEqual([]);
      expect(Object.isFrozen(err.headers)).toBe(true);
    },
  );
});

// add-batch-bridge (inference-proxy › "Every bridge kind is distinguishable in both envelopes",
// "A pending bridged request is told to retry, in either envelope", "A bridged job's failure
// reaches the caller with an honest retry signal"; design D16). The mapping half: each kind's
// status, type, fixed message and headers, in both envelopes. The HTTP proof of each kind
// through the filter and the stream is task 12.1.
describe('the batch bridge kinds (add-batch-bridge)', () => {
  const PROTOCOLS: readonly ClientProtocol[] = ['openai', 'anthropic'];
  const RETRY = { 'retry-after': '10', 'x-should-retry': 'true' } as const;
  const NO_RETRY = { 'x-should-retry': 'false' } as const;

  /** [kind, status, type, OpenAI code, fixed message, headers, constructor]. */
  type Row = readonly [
    kind: BridgeErrorKind,
    status: number,
    type: string,
    code: string,
    message: string,
    headers: Record<string, string>,
    make: () => ProxyError,
  ];
  const ROWS: readonly Row[] = [
    [
      'batch_pending',
      429,
      'rate_limit_error',
      'batch_pending',
      'the batch job serving this request has not finished; retry after the indicated delay',
      RETRY,
      () => bridgePending(10),
    ],
    [
      'bridge_capacity',
      429,
      'rate_limit_error',
      'bridge_capacity',
      'too many batch-bridged requests are open or were recently retried for this agent; retry after the indicated delay',
      RETRY,
      () => bridgeCapacity(10),
    ],
    [
      // add-batch-admission-limits D7: new work refused by the provider's admission gate.
      'batch_provider_limit',
      429,
      'rate_limit_error',
      'batch_provider_limit',
      "the provider's batch capacity for this request is not available right now; retry after the indicated delay",
      RETRY,
      () => batchProviderLimit(10),
    ],
    [
      'batch_failed',
      502,
      'api_error',
      'batch_failed',
      'the batch job serving this request failed',
      RETRY,
      () => batchFailed({ retry: true, retryAfterS: 10 }),
    ],
    [
      'batch_expired',
      504,
      'api_error',
      'batch_expired',
      'the batch job serving this request expired before it completed',
      RETRY,
      () => batchExpired(10),
    ],
    [
      'bridge_client_unconfigured',
      400,
      'invalid_request_error',
      'bridge_client_unconfigured',
      'this agent is not marked bridge-ready; configure its client for long waits (see the batch bridge recipe) and mark it ready in the dashboard',
      {},
      () => bridgeClientUnconfigured(),
    ],
    [
      'batch_not_supported_disabled',
      400,
      'invalid_request_error',
      'batch_not_supported',
      'batches are disabled on this instance',
      NO_RETRY,
      () => bridgeError('batch_not_supported_disabled'),
    ],
    [
      'batch_not_supported_no_seam',
      400,
      'invalid_request_error',
      'batch_not_supported',
      'the batch-reserved model this tier would use has no batch API',
      NO_RETRY,
      () => bridgeError('batch_not_supported_no_seam'),
    ],
    [
      'batch_item_invalid_text_only',
      400,
      'invalid_request_error',
      'batch_item_invalid',
      "this request cannot be served by a batch: the tier's batch model accepts text only",
      NO_RETRY,
      () => bridgeError('batch_item_invalid_text_only'),
    ],
    [
      'batch_item_invalid_max_tokens',
      400,
      'invalid_request_error',
      'batch_item_invalid',
      "this request cannot be served by a batch: the requested max tokens exceed the batch model's output limit",
      NO_RETRY,
      () => bridgeError('batch_item_invalid_max_tokens'),
    ],
    [
      'batch_item_invalid_cache_control',
      400,
      'invalid_request_error',
      'batch_item_invalid',
      "this request cannot be served by a batch: its cache_control markers break the provider's rules (at most 4 breakpoints, the request-level one included; a longer lifetime before a shorter one, and the request-level marker's lifetime equal to the last block's)",
      NO_RETRY,
      () => bridgeError('batch_item_invalid_cache_control'),
    ],
    [
      'batch_unbounded',
      400,
      'invalid_request_error',
      'batch_unbounded',
      BATCH_ERROR_MAP.batch_unbounded.message,
      NO_RETRY,
      () => bridgeError('batch_unbounded'),
    ],
    [
      'batch_results_expired',
      410,
      'invalid_request_error',
      'batch_results_expired',
      'the batch job serving this request finished, but its results are no longer available',
      NO_RETRY,
      () => bridgeError('batch_results_expired'),
    ],
  ];
  const ERRORS = ROWS.map(([kind, , , , , , make]) => [kind, make()] as const);

  it('the table covers every bridge kind, and the map is total over the same list', () => {
    expect(ROWS.map((r) => r[0]).sort()).toEqual([...BRIDGE_ERROR_KINDS].sort());
    expect(Object.keys(BRIDGE_MAP).sort()).toEqual([...BRIDGE_ERROR_KINDS].sort());
  });

  it.each(ROWS.map((r) => [r[0], r] as const))(
    '%s carries its stated status, type, code, fixed message and headers',
    (_kind, [, status, type, code, message, headers, make]) => {
      const err = make();
      expect([err.status, err.errorType, err.code, err.publicMessage]).toEqual([
        status,
        type,
        code,
        message,
      ]);
      expect(err.headers).toEqual(headers);
      expect(Object.isFrozen(err.headers)).toBe(true);
    },
  );

  it.each(ROWS.map((r) => [r[0], r] as const))(
    '%s renders both envelopes: the OpenAI one with its code, the Anthropic one with none',
    (_kind, [, status, type, code, message, , make]) => {
      const openai = renderProxyError(make(), 'openai');
      expect(openai.status).toBe(status);
      expect(openai.body).toEqual({ error: { message, type, code } });
      const anthropic = renderProxyError(make(), 'anthropic');
      expect(anthropic.status).toBe(status);
      expect(anthropic.body).toEqual({ type: 'error', error: { type, message } });
      expect(JSON.stringify(anthropic.body)).not.toContain('code');
    },
  );

  it('no (status, message) pair repeats across the resolver, provider and bridge kinds, in the Anthropic shape', () => {
    const pair = (proxied: ProxyError): string => {
      const r = renderProxyError(proxied, 'anthropic');
      return `${String(r.status)}|${(r.body as { error: { message: string } }).error.message}`;
    };
    const seen = [
      ...ROUTE_ERROR_KINDS.map((kind) => pair(routeError({ error: kind, detail: 'x' }))),
      ...PROVIDER_ERROR_KINDS.map((kind) =>
        pair(providerErrorToProxy(new ProviderError(kind, 'x'))),
      ),
      ...ERRORS.map(([, err]) => pair(err)),
    ];
    expect(new Set(seen).size).toBe(
      ROUTE_ERROR_KINDS.length + PROVIDER_ERROR_KINDS.length + BRIDGE_ERROR_KINDS.length,
    );
  });

  it("tells the bridge's own fixed messages from any other refusal's", () => {
    for (const [, err] of ERRORS) expect(isFixedBridgeError(err)).toBe(true);
    expect(new Set(ERRORS.map(([, err]) => err.publicMessage)).size).toBe(
      BRIDGE_ERROR_KINDS.length,
    );
    // A single-item batch refusal shares a code with three bridge kinds and names its item.
    const item = batchItemError('pr-job-1', 'sets stream: true');
    expect(item.code).toBe(BRIDGE_MAP.batch_item_invalid_cache_control.code);
    expect(isFixedBridgeError(item)).toBe(false);
    expect(isFixedBridgeError(routeError({ error: 'unresolved_target' }))).toBe(false);
  });

  it('batch_pending is distinct from every other 429 by its message alone', () => {
    const message = (e: ProxyError): string => e.publicMessage;
    const pending = message(bridgePending(10));
    for (const kind of PROVIDER_ERROR_KINDS) {
      const other = providerErrorToProxy(new ProviderError(kind, 'x'));
      if (other.status === 429) expect(message(other)).not.toBe(pending);
    }
    expect(message(bridgeCapacity(10))).not.toBe(pending);
    expect(message(batchProviderLimit(10))).not.toBe(pending);
  });

  // add-agent-rate-and-concurrency-caps: the two admission refusals join the 429 set. Every
  // constructor that can answer 429 is listed, so an Anthropic client can tell all of them apart.
  describe('the per-agent limit refusals', () => {
    const own = [agentRateLimited(10), agentConcurrencyLimited(5)];
    const every429 = [
      ...PROVIDER_ERROR_KINDS.map((k) => providerErrorToProxy(new ProviderError(k, 'x'))),
      ...ROUTE_ERROR_KINDS.map((k) => routeError({ error: k, detail: 'x' })),
      ...BRIDGE_ERROR_KINDS.map(
        (k) =>
          new ProxyError(
            BRIDGE_MAP[k].status,
            BRIDGE_MAP[k].message,
            BRIDGE_MAP[k].type,
            BRIDGE_MAP[k].code,
          ),
      ),
      ...(Object.keys(BATCH_ERROR_MAP) as BatchErrorKind[]).map((k) => batchError(k)),
    ].filter((e) => e.status === 429);

    it.each(PROTOCOLS)('differ by message alone from each other and every 429 (%s)', (protocol) => {
      const message = (e: ProxyError): string =>
        (renderProxyError(e, protocol).body as { error: { message: string } }).error.message;
      const ownMessages = own.map(message);
      expect(new Set(ownMessages).size).toBe(2);
      expect(every429.map(message)).toContain('upstream rate limited');
      for (const other of every429) expect(ownMessages).not.toContain(message(other));
      for (const m of ownMessages) expect(m).not.toMatch(/\d/);
    });

    it('carry the type, the codes, a clamped Retry-After and no x-should-retry', () => {
      expect(own.map((e) => [e.status, e.errorType, e.code])).toEqual([
        [429, 'rate_limit_error', 'agent_rate_limit'],
        [429, 'rate_limit_error', 'agent_concurrency_limit'],
      ]);
      expect(agentRateLimited(0).headers).toEqual({ 'retry-after': '1' });
      expect(agentRateLimited(3_600).headers).toEqual({ 'retry-after': '60' });
      expect(agentConcurrencyLimited(5).headers).toEqual({ 'retry-after': '5' });
    });
  });

  // add-batch-admission-limits D7 (batch-admission › "The three retryable 429s are told apart in
  // both envelopes", "The message names nothing"): provider admission is a THIRD retryable 429 of
  // the bridge, and the provider's own `429` is a fourth thing, so a client can tell all of them
  // apart by status and fixed message, in the Anthropic envelope too, which renders no `code`.
  describe('batch_provider_limit', () => {
    const wireMessage = (e: ProxyError, protocol: ClientProtocol): string => {
      const body = renderProxyError(e, protocol).body as { error: { message: string } };
      return body.error.message;
    };

    it.each(PROTOCOLS)(
      'is told apart from batch_pending, bridge_capacity and the provider rate limit (%s)',
      (protocol) => {
        const limit = wireMessage(batchProviderLimit(10), protocol);
        const others = [
          wireMessage(bridgePending(10), protocol),
          wireMessage(bridgeCapacity(10), protocol),
          wireMessage(
            providerErrorToProxy(new ProviderError('rate_limit', 'x', { status: 429 })),
            protocol,
          ),
        ];
        expect(others).toContain('upstream rate limited');
        for (const other of others) expect(other).not.toBe(limit);
        expect(new Set([limit, ...others]).size).toBe(4);
        // And from every other 429 a provider kind can give.
        for (const kind of PROVIDER_ERROR_KINDS) {
          const mappedKind = providerErrorToProxy(new ProviderError(kind, 'x'));
          if (mappedKind.status === 429) expect(wireMessage(mappedKind, protocol)).not.toBe(limit);
        }
      },
    );

    it('uses its own status and message pair: no other kind of the three taxonomies shares it', () => {
      const own = BRIDGE_MAP.batch_provider_limit;
      for (const kind of BRIDGE_ERROR_KINDS) {
        if (kind === 'batch_provider_limit') continue;
        expect(BRIDGE_MAP[kind].message).not.toBe(own.message);
      }
      for (const kind of PROVIDER_ERROR_KINDS) {
        const other = providerErrorToProxy(new ProviderError(kind, 'x'));
        expect(other.publicMessage).not.toBe(own.message);
      }
      for (const kind of ROUTE_ERROR_KINDS) {
        const other = routeError({ error: kind, detail: 'x' });
        expect(other.publicMessage).not.toBe(own.message);
      }
    });

    it('names no provider, model, tier, dimension, figure or upstream text', () => {
      const err = batchProviderLimit(37);
      const said = err.publicMessage;
      expect(said).not.toMatch(/\d/);
      expect(said).not.toMatch(
        /tier|model|creates|requests|queued|concurrent|window|gauge|openai|anthropic|openrouter|gpt|claude/i,
      );
      // The retry delay is a header, never part of the message.
      expect(said).not.toContain('37');
      // Whatever the caller computed, the body is the same constant.
      expect(batchProviderLimit(1).publicMessage).toBe(said);
      expect(batchProviderLimit(60).publicMessage).toBe(said);
    });

    it('carries a whole-second Retry-After of 1 to 60 and x-should-retry: true, and nothing else', () => {
      const retryAfter = (e: ProxyError): string | undefined => e.headers['retry-after'];
      expect(batchProviderLimit(10).headers).toEqual({
        'retry-after': '10',
        'x-should-retry': 'true',
      });
      expect(retryAfter(batchProviderLimit(37.2))).toBe('38'); // rounded UP: the retry never lands early
      expect(retryAfter(batchProviderLimit(340))).toBe('60');
      expect(retryAfter(batchProviderLimit(0))).toBe('1');
      expect(retryAfter(batchProviderLimit(-3))).toBe('1');
      expect(retryAfter(batchProviderLimit(Number.NaN))).toBe('60');
      expect(Object.isFrozen(batchProviderLimit(10).headers)).toBe(true);
    });

    it('is not a fixed-header kind: bridgeError cannot build it, so no answer can lose its Retry-After', () => {
      // `BridgeFixedKind` excludes it, so the call below is a COMPILE error (the root typecheck
      // fails if the exclusion is dropped); the one constructor that can build it sets the headers
      // a retry needs.
      // @ts-expect-error `batch_provider_limit` carries a runtime Retry-After, so it has its own constructor
      void (() => bridgeError('batch_provider_limit'));
      expect(batchProviderLimit(10).headers['retry-after']).toBe('10');
    });
  });

  it('every message is a constant: it names no tier key, model id, digest, custom_id, spend figure or upstream text', () => {
    // The constructors take no value that could reach a message, so a constant is the whole
    // guarantee; the checks below pin that none of the wording drifts toward one. The reused
    // `batch_unbounded` is the existing `/v1/batches` message, which names the cost it could
    // not bound (in words, no figure) and is exempt from the spend-wording check.
    for (const [kind, err] of ERRORS) {
      expect(err.publicMessage).not.toMatch(/custom_id|digest|sha|hmac|bridge_key/i);
      // The cache-layout kind states the provider's own limit of 4 breakpoints
      // (add-bridge-cache-policy): a rule, never a count taken from the request.
      const said =
        kind === 'batch_item_invalid_cache_control'
          ? err.publicMessage.replace('at most 4 breakpoints', 'at most N breakpoints')
          : err.publicMessage;
      expect(said).not.toMatch(/\d/); // no figure, key or id
      expect(err.publicMessage).not.toContain('$');
      if (kind !== 'batch_unbounded') {
        expect(err.publicMessage).not.toMatch(/spend|budget|cost|credit|price/i);
      }
    }
    // The pending/failed/expired/capacity kinds also carry no tier or model wording of any kind.
    for (const err of [
      bridgePending(10),
      bridgeCapacity(10),
      batchProviderLimit(10),
      batchFailed({ retry: false }),
      batchExpired(10),
    ]) {
      expect(err.publicMessage).not.toMatch(/tier|model|limit/i);
    }
    expect(BRIDGE_MAP.batch_unbounded.message).toBe(BATCH_ERROR_MAP.batch_unbounded.message);
    expect(BRIDGE_MAP.batch_unbounded.status).toBe(BATCH_ERROR_MAP.batch_unbounded.status);
  });

  it('no bridge answer carries an anthropic-ratelimit-* header or uses status 529', () => {
    for (const [, err] of ERRORS) {
      expect(err.status).not.toBe(529);
      for (const name of Object.keys(err.headers)) {
        expect(name.toLowerCase()).not.toMatch(/^anthropic-ratelimit-/);
      }
    }
  });

  it('no constructor sets x-polyrouter-batch-id: the waiter binding decides which answers carry it', () => {
    const everything: ProxyError[] = [
      ...ERRORS.map(([, e]) => e),
      batchFailed({ retry: false }),
      ...PROVIDER_ERROR_KINDS.flatMap((kind) => [
        bridgedItemError({ kind }),
        bridgedItemError({ kind }, { retryAfterS: 10 }),
      ]),
    ];
    for (const err of everything) {
      expect(Object.keys(err.headers).map((h) => h.toLowerCase())).not.toContain(
        'x-polyrouter-batch-id',
      );
    }
  });

  it.each(PROTOCOLS)(
    'proxyErrorFrame is byte-identical with and without headers for every bridge kind (%s)',
    (protocol) => {
      for (const [, err] of ERRORS) {
        const bare = new ProxyError(err.status, err.publicMessage, err.errorType, err.code);
        const frame = proxyErrorFrame(protocol, err);
        expect(frame).toBe(proxyErrorFrame(protocol, bare));
        expect(frame).not.toContain('retry-after');
        expect(frame).not.toContain('x-should-retry');
      }
    },
  );

  describe('Retry-After', () => {
    it('is whole seconds, never above 60 and never below 1, whatever the caller computed', () => {
      const retryAfter = (e: ProxyError): string | undefined => e.headers['retry-after'];
      expect(retryAfter(bridgePending(10))).toBe('10');
      expect(retryAfter(bridgePending(60))).toBe('60');
      expect(retryAfter(bridgePending(61))).toBe('60');
      expect(retryAfter(bridgePending(100_000))).toBe('60');
      expect(retryAfter(bridgePending(0))).toBe('1');
      expect(retryAfter(bridgePending(-5))).toBe('1');
      expect(retryAfter(bridgeCapacity(4.2))).toBe('5'); // rounded UP, so the retry never lands early
      expect(retryAfter(batchProviderLimit(100_000))).toBe('60');
      expect(retryAfter(batchExpired(Number.NaN))).toBe('60');
      expect(retryAfter(batchFailed({ retry: true, retryAfterS: 900 }))).toBe('60');
      expect(retryAfter(bridgedItemError({ kind: 'rate_limit' }, { retryAfterS: 900 }))).toBe('60');
    });

    it('batch_failed carries none for an owner cancel, and x-should-retry: false', () => {
      expect(batchFailed({ retry: false }).headers).toEqual({ 'x-should-retry': 'false' });
      expect(batchFailed({ retry: true, retryAfterS: 7 }).headers).toEqual({
        'retry-after': '7',
        'x-should-retry': 'true',
      });
    });
  });

  describe('bridgedItemError (a failed item, or a create the upstream rejected)', () => {
    const DETERMINISTIC: readonly string[] = DETERMINISTIC_ITEM_KINDS;

    it('names exactly the five deterministic kinds', () => {
      expect([...DETERMINISTIC_ITEM_KINDS].sort()).toEqual([
        'bad_request',
        'content_policy',
        'permission',
        'policy_block',
        'unknown_model',
      ]);
      // each is a real provider kind
      for (const kind of DETERMINISTIC_ITEM_KINDS) {
        expect(PROVIDER_ERROR_KINDS).toContain(kind);
      }
    });

    it.each([...PROVIDER_ERROR_KINDS])(
      '%s keeps the provider mapping and carries x-should-retry by kind, with no Retry-After for a failed item',
      (kind) => {
        const mapped = providerErrorToProxy(new ProviderError(kind, 'x'));
        const item = bridgedItemError({ kind });
        expect([item.status, item.errorType, item.code, item.publicMessage]).toEqual([
          mapped.status,
          mapped.errorType,
          mapped.code,
          mapped.publicMessage,
        ]);
        // exactly the deterministic kinds are not retryable; every other kind is, including
        // `insufficient_funds`, `upstream_rejected` and the plan kinds (U5 A1)
        expect(item.headers).toEqual({
          'x-should-retry': DETERMINISTIC.includes(kind) ? 'false' : 'true',
        });
        expect('retry-after' in item.headers).toBe(false);
      },
    );

    it.each([...PROVIDER_ERROR_KINDS])(
      '%s as a rejected create adds Retry-After only when it is retryable',
      (kind) => {
        const create = bridgedItemError({ kind }, { retryAfterS: 10 });
        if (DETERMINISTIC.includes(kind)) {
          expect(create.headers).toEqual({ 'x-should-retry': 'false' });
        } else {
          expect(create.headers).toEqual({ 'x-should-retry': 'true', 'retry-after': '10' });
        }
      },
    );

    it('names the transient create rejections the spec lists', () => {
      for (const kind of [
        'rate_limit',
        'unavailable',
        'insufficient_funds',
        'upstream_rejected',
        'plan_inactive',
        'oversized_response',
        'auth',
        'credential',
      ] as const) {
        expect(bridgedItemError({ kind }, { retryAfterS: 10 }).headers).toEqual({
          'x-should-retry': 'true',
          'retry-after': '10',
        });
      }
      expect(bridgedItemError({ kind: 'bad_request' }, { retryAfterS: 10 }).headers).toEqual({
        'x-should-retry': 'false',
      });
    });

    it('never forwards the provider error’s own Retry-After', () => {
      // A ProviderError cannot carry the header (its meta has no such field), and a bridged
      // answer reads only the kind; pin the property from the answer's side.
      const upstream = new ProviderError('rate_limit', 'x', { status: 429 });
      Object.assign(upstream, { retryAfter: 3600, headers: { 'retry-after': '3600' } });
      expect(bridgedItemError(upstream).headers).toEqual({ 'x-should-retry': 'true' });
      expect(bridgedItemError(upstream, { retryAfterS: 12 }).headers).toEqual({
        'x-should-retry': 'true',
        'retry-after': '12',
      });
    });

    it('accepts a ProviderError as well as a bare kind', () => {
      const asError = bridgedItemError(new ProviderError('content_policy', 'x'));
      const asKind = bridgedItemError({ kind: 'content_policy' });
      expect([asError.status, asError.publicMessage, asError.headers]).toEqual([
        asKind.status,
        asKind.publicMessage,
        asKind.headers,
      ]);
    });
  });

  describe('BridgeRequired', () => {
    it.each(PROTOCOLS)(
      'an uncaught hand-off renders batch_reserved_tier today (%s)',
      (protocol) => {
        const handoff = new BridgeRequired({ kind: 'claim' });
        const today = routeError({ error: 'batch_reserved_tier', detail: 'any-tier' });
        expect(handoff).toBeInstanceOf(ProxyError);
        expect(renderProxyError(handoff, protocol)).toEqual(renderProxyError(today, protocol));
        expect(handoff.headers).toEqual({});
      },
    );

    it('is carried through asProxyError and toProxyError unchanged, with its payload', () => {
      const payload = { kind: 'attach', job: 'j1' } as const;
      const handoff = new BridgeRequired(payload);
      expect(asProxyError(handoff)).toBe(handoff);
      expect(toProxyError(handoff)).toBe(handoff);
      expect(handoff.payload).toBe(payload);
      expect(handoff.name).toBe('BridgeRequired');
    });
  });

  it('bridgeError accepts exactly the kinds whose headers are fixed', () => {
    const fixed: readonly BridgeFixedKind[] = [
      'bridge_client_unconfigured',
      'batch_not_supported_disabled',
      'batch_not_supported_no_seam',
      'batch_item_invalid_text_only',
      'batch_item_invalid_max_tokens',
      'batch_item_invalid_cache_control',
      'batch_unbounded',
      'batch_results_expired',
    ];
    for (const kind of fixed) expect(bridgeError(kind).code).toBe(BRIDGE_MAP[kind].code);
  });
});

// fix-openrouter-batch-visibility-lag D9 (batch-inference › "A refused cancel has its own public
// answer"). The existing surface tests cover the provider, route and bridge kinds for
// distinctness and enumerate `BATCH_ERROR_MAP` only for its empty-header loop, so nothing checked
// a BATCH kind. The new kind sits beside two other 403 kinds (`permission`, `plan_entitlement`)
// and the Anthropic envelope drops `code`, so a client there tells them apart by status and
// message alone.
describe('batch_cancel_refused (fix-openrouter-batch-visibility-lag)', () => {
  const PROTOCOLS: readonly ClientProtocol[] = ['openai', 'anthropic'];
  const refused = (): ProxyError => batchError('batch_cancel_refused');
  const wire = (e: ProxyError, protocol: ClientProtocol) => renderProxyError(e, protocol);
  const messageOf = (e: ProxyError, protocol: ClientProtocol): string =>
    (wire(e, protocol).body as { error: { message: string } }).error.message;
  const pairOf = (e: ProxyError, protocol: ClientProtocol): string =>
    `${String(wire(e, protocol).status)}|${messageOf(e, protocol)}`;

  /** Every other kind of every taxonomy that has a 403, by name, for the failure message. */
  const others = (): Array<readonly [string, ProxyError]> => [
    ...ROUTE_ERROR_KINDS.map(
      (kind) => [`route:${kind}`, routeError({ error: kind, detail: 'x' })] as const,
    ),
    ...PROVIDER_ERROR_KINDS.map(
      (kind) => [`provider:${kind}`, providerErrorToProxy(new ProviderError(kind, 'x'))] as const,
    ),
    ...BRIDGE_ERROR_KINDS.map((kind) => {
      const m = BRIDGE_MAP[kind];
      return [`bridge:${kind}`, new ProxyError(m.status, m.message, m.type, m.code)] as const;
    }),
    ...(Object.keys(BATCH_ERROR_MAP) as BatchErrorKind[])
      .filter((kind) => kind !== 'batch_cancel_refused')
      .map((kind) => [`batch:${kind}`, batchError(kind)] as const),
  ];

  it('is a 403 permission_error with its own code and a fixed message', () => {
    const err = refused();
    expect(err.status).toBe(403);
    expect(err.errorType).toBe('permission_error');
    expect(err.code).toBe('batch_cancel_refused');
    expect(err.publicMessage).toBe(BATCH_ERROR_MAP.batch_cancel_refused.message);
  });

  it.each(PROTOCOLS)(
    'differs by status and message from every other 403 kind in the %s shape',
    (protocol) => {
      const own = pairOf(refused(), protocol);
      for (const [name, other] of others()) {
        // `routeError` and the provider kinds each carry a fixed message; a kind that is not a 403
        // cannot be confused with it, but the check is by (status, message) so it asserts both.
        expect([name, pairOf(other, protocol)]).not.toEqual([name, own]);
      }
      // And the two named neighbours explicitly: the 403s a client could mistake it for.
      const permission = providerErrorToProxy(new ProviderError('permission', 'x'));
      const entitlement = providerErrorToProxy(new ProviderError('plan_entitlement', 'x'));
      expect(permission.status).toBe(403);
      expect(entitlement.status).toBe(403);
      expect(messageOf(refused(), protocol)).not.toBe(messageOf(permission, protocol));
      expect(messageOf(refused(), protocol)).not.toBe(messageOf(entitlement, protocol));
    },
  );

  it('does not repeat any (status, message) pair across the batch kinds, in the Anthropic shape', () => {
    const kinds = Object.keys(BATCH_ERROR_MAP) as BatchErrorKind[];
    const pairs = kinds.map((kind) => pairOf(batchError(kind), 'anthropic'));
    expect(new Set(pairs).size).toBe(kinds.length);
  });

  it('renders its code in the OpenAI shape only', () => {
    const { message } = BATCH_ERROR_MAP.batch_cancel_refused;
    expect(wire(refused(), 'openai').body).toEqual({
      error: { message, type: 'permission_error', code: 'batch_cancel_refused' },
    });
    const anthropic = wire(refused(), 'anthropic');
    expect(anthropic.status).toBe(403);
    expect(anthropic.body).toEqual({
      type: 'error',
      error: { type: 'permission_error', message },
    });
    expect(JSON.stringify(anthropic.body)).not.toContain('code');
  });

  it('carries no header: it is not retryable and not a rate limit', () => {
    expect(Object.keys(refused().headers)).toEqual([]);
  });

  it('names no provider, model, tier or job, and no figure', () => {
    const said = refused().publicMessage;
    expect(said).not.toMatch(/openrouter|openai|anthropic|gpt|claude|tier|model|job\b|custom_id/i);
    expect(said).not.toMatch(/\d/);
    // The detail argument is never part of the public message for this kind's own answer.
    expect(batchError('batch_cancel_refused').publicMessage).toBe(said);
  });

  it('leaves the provider-permission mapping untouched', () => {
    const permission = providerErrorToProxy(new ProviderError('permission', 'x'));
    expect(permission.code).toBe('upstream_permission');
    expect(permission.publicMessage).toBe('upstream denied permission for this model or region');
  });
});

// add-responses-endpoint: the one mapped kind the Responses refusals add.
describe('unsupported_parameter', () => {
  const err = unsupportedParameter('store: true is not supported: this endpoint is stateless');

  it('is a 400 invalid_request_error carrying its fixed message', () => {
    expect([err.status, err.errorType, err.code]).toEqual([
      400,
      'invalid_request_error',
      'unsupported_parameter',
    ]);
    expect(asProxyError(err)).toBe(err);
  });

  it('is rendered in the Responses envelope with its code', () => {
    expect(renderProxyError(err, 'openai_responses').body).toEqual({
      error: { message: err.publicMessage, type: err.errorType, code: 'unsupported_parameter' },
    });
  });
});

describe('a committed Responses failure carries the mapped code', () => {
  it.each(PROVIDER_ERROR_KINDS)('%s', (kind) => {
    const frame = terminalErrorFrame('openai_responses', 'm', kind);
    const data = JSON.parse(frame.split('data: ')[1]!) as { code: string };
    expect(data.code).toBe(providerErrorToProxy(new ProviderError(kind, 'x')).code);
  });
});

// add-retry-after-on-throttle: which answers may carry `Retry-After`, over every kind.
describe('walkError: only throttle kinds gain Retry-After', () => {
  const THROTTLED: readonly string[] = [
    'rate_limit',
    'quota_exhausted',
    'risk_control',
    'unavailable',
  ];
  const protocols = ['openai', 'anthropic', 'openai_responses'] as const;

  it.each([...PROVIDER_ERROR_KINDS])('%s', (kind) => {
    const error = new ProviderError(kind, 'retry after 3600', {
      status: 429,
      markers: ['3600'],
    });
    const plain = providerErrorToProxy(error);
    const out = walkError({ error, retryAfterMs: 12_300 }, 5);
    expect(out.headers).toEqual(THROTTLED.includes(kind) ? { 'retry-after': '13' } : {});
    expect([out.status, out.errorType, out.code, out.publicMessage]).toEqual([
      plain.status,
      plain.errorType,
      plain.code,
      plain.publicMessage,
    ]);
    for (const protocol of protocols) {
      expect(renderProxyError(out, protocol)).toEqual(renderProxyError(plain, protocol));
      expect(proxyErrorFrame(protocol, out)).toBe(proxyErrorFrame(protocol, plain));
    }
    // No reported value, or the knob at 0: no header at all.
    expect(walkError({ error }, 5).headers).toEqual({});
    expect(walkError({ error, retryAfterMs: 12_300 }, 0).headers).toEqual({});
  });

  it.each([
    [1, '1'],
    [0.5, '1'],
    [18_000, '18'],
    [18_001, '19'],
    [240_000, '60'],
  ])('%s ms is sent as %s whole seconds, clamped to 1..60', (retryAfterMs, header) => {
    const error = new ProviderError('unavailable', 'x');
    expect(walkError({ error, retryAfterMs }, 5).headers).toEqual({ 'retry-after': header });
  });
});
