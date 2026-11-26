/**
 * fix-4xx-error-taxonomy — the client-facing and operator-facing surfaces of the
 * provider-error taxonomy, driven by the CANONICAL kind array so a kind added later
 * cannot slip through with a silent default.
 *
 * `PROVIDER_MAP` is a `Record<ProviderErrorKind, …>` and so is compiler-enforced;
 * `FIXED_MESSAGE` is a `Record<string, …>` with a `?? 'provider error'` fallback and
 * is NOT — that silent-degradation path is closed here by test instead.
 */
import { PROVIDER_ERROR_KINDS, ProviderError, ROUTE_ERROR_KINDS } from '@polyrouter/data-plane';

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
  ProxyError,
  asProxyError,
  badRequest,
  budgetBlocked,
  budgetEnforcementUnavailable,
  internalError,
  providerErrorToProxy,
  proxyErrorFrame,
  renderProxyError,
  requestTooLarge,
  routeError,
  serviceUnavailable,
  toProxyError,
  unauthorized,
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
