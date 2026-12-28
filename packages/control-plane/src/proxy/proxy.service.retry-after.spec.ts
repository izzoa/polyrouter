// add-retry-after-on-throttle: the service's synchronous chain-failure sites render through
// `walkError`, with the walkers given the configured default. The service is built bare and
// only the recording/notification collaborators are stubbed; the walk and breaker are real.
import {
  CircuitBreaker,
  InMemoryBreakerStore,
  ProviderError,
  getAdapter,
  type ChainAttempt,
  type ProviderAdapter,
  type ProviderErrorKind,
} from '@polyrouter/data-plane';
import type { ProxyError } from './proxy-errors';
import { ProxyService } from './proxy.service';

type Served = (p: unknown, signal: AbortSignal) => Promise<unknown>;

const failing = (providerId: string, kind: ProviderErrorKind = 'rate_limit'): ChainAttempt => ({
  providerId,
  externalModelId: providerId,
  buildAdapter: () =>
    Promise.resolve({
      chat: () => Promise.reject(new ProviderError(kind, 'no', failureStatus(kind))),
      // eslint-disable-next-line require-yield, @typescript-eslint/require-await
      chatStream: async function* () {
        throw new ProviderError(kind, 'no', failureStatus(kind));
      },
    } as unknown as ProviderAdapter),
});

const failureStatus = (kind: ProviderErrorKind): { status?: number } =>
  kind === 'rate_limit' ? { status: 429 } : {};

const meta = (id: string) => [{ providerId: id, providerName: id, model: { externalModelId: id } }];

function harness(throttleRetryAfterS: number) {
  const svc = Object.create(ProxyService.prototype) as ProxyService;
  Object.assign(svc, {
    rt: { throttleRetryAfterS, firstEventTimeoutMs: 1_000 },
    breaker: new CircuitBreaker(new InMemoryBreakerStore(), {
      config: { threshold: 1, cooldownMs: 30_000, probeLeaseMs: 10_000, stateTtlMs: 600_000 },
    }),
    recorder: { record: () => 'req-1' },
    failedContext: () => ({}),
    servedFrom: () => ({}),
    notifyFailed: () => undefined,
    onOpenFor: () => () => undefined,
    onBreakerStateFor: () => () => undefined,
  });
  const prepared = (extra: object) => ({
    principal: {},
    client: getAdapter('openai'),
    routed: { model: 'x', messages: [], params: {} },
    created: 1,
    startedAt: new Date(),
    attempts: [failing('p1')],
    meta: meta('p1'),
    ...extra,
  });
  const cascadeOf = (cheap: ChainAttempt, strong: ChainAttempt) => ({
    cascade: {
      cheap: { attempts: [cheap], meta: meta('cheap') },
      escalation: { attempts: [strong], meta: meta('strong') },
      cheapTimeoutMs: 1_000,
      scope: null,
    },
  });
  const cascade = cascadeOf(failing('cheap'), failing('strong'));
  const call = (method: 'completionServed' | 'streamServed', extra: object): Promise<unknown> =>
    (svc as unknown as Record<string, Served>)[method]!.call(
      svc,
      prepared(extra),
      new AbortController().signal,
    );
  return { call, cascade, cascadeOf };
}

const rejection = (p: Promise<unknown>): Promise<ProxyError> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e as ProxyError,
  );

describe('ProxyService attaches the throttle Retry-After (add-retry-after-on-throttle)', () => {
  const cases = [
    ['a buffered failure', 'completionServed', false],
    ['a streamed failure', 'streamServed', false],
    ['a buffered cascade escalation failure', 'completionServed', true],
    ['a streamed cascade escalation failure', 'streamServed', true],
  ] as const;

  it.each(cases)('%s', async (_name, method, isCascade) => {
    const h = harness(7);
    const err = await rejection(h.call(method, isCascade ? h.cascade : {}));
    expect(err).toMatchObject({ status: 429, code: 'rate_limited' });
    expect(err.headers).toEqual({ 'retry-after': '7' });
  });

  it.each(cases)('%s carries none when the knob is 0', async (_name, method, isCascade) => {
    const h = harness(0);
    const err = await rejection(h.call(method, isCascade ? h.cascade : {}));
    expect(err.headers).toEqual({});
  });

  // The header is the minimum over BOTH legs of a failed cascade, not the escalation's own.
  const streamedOrNot = ['completionServed', 'streamServed'] as const;

  it.each(streamedOrNot)('%s: a shorter cheap-leg delay wins', async (method) => {
    const h = harness(7);
    // Trip the strong member's breaker: it is then skipped with 30 s left.
    await rejection(h.call(method, { attempts: [failing('strong', 'unavailable')] }));
    const err = await rejection(h.call(method, h.cascadeOf(failing('cheap'), failing('strong'))));
    expect(err).toMatchObject({ status: 429, code: 'rate_limited' });
    expect(err.headers).toEqual({ 'retry-after': '7' });
  });

  it.each(streamedOrNot)(
    '%s: a final circuit skip preserves an earlier rate limit',
    async (method) => {
      const h = harness(7);
      const down = failing('down', 'unavailable');
      await rejection(h.call(method, { attempts: [down] }));
      const allSkipped = await rejection(h.call(method, { attempts: [down] }));
      expect(allSkipped.status).toBe(503);
      const skippedTail = await rejection(h.call(method, { attempts: [failing('a'), down] }));
      expect(skippedTail).toMatchObject({
        status: 429,
        code: 'rate_limited',
        headers: { 'retry-after': '7' },
      });
      const dispatchedTail = await rejection(
        h.call(method, { attempts: [failing('b'), failing('fresh-down', 'unavailable')] }),
      );
      expect(dispatchedTail.status).toBe(503);
    },
  );

  it.each(streamedOrNot)('%s: a delay only the cheap leg has still counts', async (method) => {
    const h = harness(7);
    // A quota failure with no recorded pause has no delay of its own.
    const err = await rejection(
      h.call(method, h.cascadeOf(failing('cheap'), failing('strong', 'quota_exhausted'))),
    );
    expect(err).toMatchObject({ status: 429, code: 'plan_quota_exhausted' });
    expect(err.headers).toEqual({ 'retry-after': '7' });
  });
});
