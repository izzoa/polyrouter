// A terminal bridged job's outcome, as the delivery decides it (add-batch-bridge tasks 9.1 and
// 9.2, design D13, D16): which fixed error each job-level outcome becomes, which headers it
// carries, and what is read from the upstream, never beyond a retention deadline and never for an
// id that has not verified its echo.
import {
  BatchUpstreamNotFoundError,
  ProviderError,
  getAdapter,
  type BatchItemOutcome,
  type ProviderErrorKind,
} from '@polyrouter/data-plane';
import type { BatchJobRow } from '@polyrouter/shared/server';
import { userPrincipal } from '@polyrouter/shared/server';
import { bridgedCustomId } from '../batch/bridged-outcome';
import type { ProxyError } from '../proxy/proxy-errors';
import {
  answerFor,
  deliverTerminal,
  type DeliveryDeps,
  type DeliveryInput,
  type DeliveryResult,
} from './bridge-delivery';

const RETRY = 10;
const JOB_ID = 'job-1';
const TOKEN = bridgedCustomId(JOB_ID);

const row = (over: Partial<BatchJobRow> = {}): BatchJobRow =>
  ({
    id: JOB_ID,
    providerId: 'prov-1',
    upstreamBatchId: 'up-1',
    status: 'completed',
    errorKind: null,
    completedCount: 1,
    failedCount: 0,
    bridgeEchoUnverified: false,
    bridgeClosedAt: null,
    resultsExpireAt: null,
    submittedAt: new Date('2026-11-25T10:00:00.000Z'),
    ...over,
  }) as unknown as BatchJobRow;

const errorOf = (a: ReturnType<typeof answerFor>): ProxyError => {
  if (a.kind !== 'error') throw new Error('expected an error answer');
  return a.error;
};

describe('answerFor: what a terminal row answers with, from the row alone (design D13)', () => {
  it('reads the item when one settled, whichever way it settled', () => {
    expect(answerFor(row({ completedCount: 1 }), RETRY).kind).toBe('read');
    expect(answerFor(row({ completedCount: 0, failedCount: 1 }), RETRY).kind).toBe('read');
  });

  it('an expiry is 504 batch_expired, retryable with a Retry-After', () => {
    const e = errorOf(
      answerFor(row({ status: 'expired', completedCount: 0, failedCount: 0 }), RETRY),
    );
    expect(e.status).toBe(504);
    expect(e.code).toBe('batch_expired');
    expect(e.headers).toEqual({ 'retry-after': '10', 'x-should-retry': 'true' });
  });

  it.each([
    'submit_lost',
    'submit_unresolved',
    'provider_missing',
    'upstream_status_unknown',
    null,
  ])('a failed job with the batch-only kind %s is 502 batch_failed, retryable', (errorKind) => {
    const e = errorOf(
      answerFor(row({ status: 'failed', errorKind, completedCount: 0, failedCount: 0 }), RETRY),
    );
    expect(e.status).toBe(502);
    expect(e.code).toBe('batch_failed');
    expect(e.headers).toEqual({ 'retry-after': '10', 'x-should-retry': 'true' });
  });

  it('a completed job with its claim open and nothing settled is the 410, not retryable', () => {
    const e = errorOf(answerFor(row({ completedCount: 0, failedCount: 0 }), RETRY));
    expect(e.status).toBe(410);
    expect(e.code).toBe('batch_results_expired');
    expect(e.headers).toEqual({ 'x-should-retry': 'false' });
  });

  it('a completed job whose claim closed at the transition (no line carried its custom_id) is a retryable 502', () => {
    const e = errorOf(
      answerFor(row({ completedCount: 0, failedCount: 0, bridgeClosedAt: new Date() }), RETRY),
    );
    expect(e.status).toBe(502);
    expect(e.code).toBe('batch_failed');
    expect(e.headers['x-should-retry']).toBe('true');
    expect(e.headers['retry-after']).toBe('10');
  });

  describe('a rejected create is its kind’s mapped error with x-should-retry by kind (U5 A4, U6 Q6)', () => {
    const rejected = (errorKind: string) =>
      errorOf(
        answerFor(row({ status: 'failed', errorKind, completedCount: 0, failedCount: 0 }), RETRY),
      );

    it.each(['bad_request', 'content_policy', 'policy_block', 'permission', 'unknown_model'])(
      'the deterministic kind %s: x-should-retry false and no Retry-After',
      (kind) => {
        expect(rejected(kind).headers).toEqual({ 'x-should-retry': 'false' });
      },
    );

    it.each([
      'rate_limit',
      'unavailable',
      'oversized_response',
      'auth',
      'credential',
      'insufficient_funds',
      'upstream_rejected',
    ])('the other kind %s: x-should-retry true with the bridge’s own Retry-After', (kind) => {
      expect(rejected(kind).headers).toEqual({ 'retry-after': '10', 'x-should-retry': 'true' });
    });

    it('keeps the status, type and message /v1/batches gives the kind', () => {
      const e = rejected('rate_limit');
      expect(e.status).toBe(429);
      expect(e.errorType).toBe('rate_limit_error');
      // A rate-limited create is NOT the bridge's `batch_pending`: its message is the provider's.
      expect(e.code).not.toBe('batch_pending');
    });
  });
});

interface Upstream {
  readonly deps: DeliveryDeps;
  readonly calls: { providers: number; batchFor: number; results: number };
  readonly closed: { count: number };
}

function upstream(
  lines: readonly BatchItemOutcome[] | (() => AsyncIterable<BatchItemOutcome>),
  opts: { provider?: boolean; failResults?: unknown } = {},
): Upstream {
  const calls = { providers: 0, batchFor: 0, results: 0 };
  const closed = { count: 0 };
  const deps: DeliveryDeps = {
    db: {
      providers: {
        findById: () => {
          calls.providers += 1;
          return Promise.resolve(opts.provider === false ? null : { id: 'prov-1' });
        },
      },
    } as never,
    batch: {
      batchFor: () => {
        calls.batchFor += 1;
        return Promise.resolve({
          results: () => {
            calls.results += 1;
            if (typeof lines === 'function') return lines();
            return (async function* () {
              try {
                await Promise.resolve();
                if (opts.failResults !== undefined) throw opts.failResults as Error;
                for (const l of lines) yield l;
              } finally {
                closed.count += 1;
              }
            })();
          },
        });
      },
    } as never,
  };
  return { deps, calls, closed };
}

const ok = (text = 'hello', customId = TOKEN): BatchItemOutcome => ({
  customId,
  ok: true,
  statusCode: 200,
  response: getAdapter('openai').responseIn({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1,
    model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }),
});

const failed = (kind: ProviderErrorKind, customId = TOKEN): BatchItemOutcome => ({
  customId,
  ok: false,
  statusCode: 400,
  kind,
  reportedFailed: true,
});

const input = (over: Partial<DeliveryInput> = {}): DeliveryInput => ({
  principal: userPrincipal('owner-1'),
  job: row(),
  protocol: 'openai',
  stream: false,
  includeUsage: false,
  retryAfterS: RETRY,
  signal: new AbortController().signal,
  ...over,
});

const errorResult = (r: DeliveryResult): { error: ProxyError; delivery: boolean } => {
  if (r.kind !== 'error') throw new Error(`expected an error, got ${r.kind}`);
  return r;
};

describe('deliverTerminal (tasks 9.1 and 9.2, design D13)', () => {
  it('takes the item whose custom_id is the job’s derived token, whatever else the stream holds', async () => {
    const up = upstream([ok('stranger', 'pr-someone-else'), ok('mine')]);
    const r = await deliverTerminal(up.deps, input());
    expect(r.kind).toBe('wire');
    const wire = (r as { wire: { choices: Array<{ message: { content: string } }> } }).wire;
    expect(wire.choices[0]!.message.content).toBe('mine');
  });

  it('releases the upstream body as soon as the line is found', async () => {
    const up = upstream([ok(), ok('never read')]);
    await deliverTerminal(up.deps, input());
    expect(up.closed.count).toBe(1);
  });

  it('reads nothing past a retention deadline that has passed', async () => {
    const up = upstream([ok()]);
    const r = await deliverTerminal(
      up.deps,
      input({ job: row({ resultsExpireAt: new Date(Date.now() - 1_000) }) }),
    );
    const { error, delivery } = errorResult(r);
    expect(error.status).toBe(410);
    expect(error.code).toBe('batch_results_expired');
    expect(error.headers).toEqual({ 'x-should-retry': 'false' });
    expect(delivery).toBe(true);
    expect(up.calls).toEqual({ providers: 0, batchFor: 0, results: 0 });
  });

  it('never calls the upstream for an id that has not verified its echo, or for no id at all', async () => {
    for (const job of [row({ bridgeEchoUnverified: true }), row({ upstreamBatchId: null })]) {
      const up = upstream([ok()]);
      const { error } = errorResult(await deliverTerminal(up.deps, input({ job })));
      expect(error.code).toBe('batch_failed');
      expect(up.calls.results).toBe(0);
    }
  });

  it('a removed provider is the 410 (its results cannot be read), with no upstream call', async () => {
    const up = upstream([ok()], { provider: false });
    const { error } = errorResult(await deliverTerminal(up.deps, input()));
    expect(error.code).toBe('batch_results_expired');
    expect(up.calls.batchFor).toBe(0);
  });

  it('results the upstream answers 404 are the 410, as a delivered outcome', async () => {
    const up = upstream([], { failResults: new BatchUpstreamNotFoundError() });
    const r = errorResult(await deliverTerminal(up.deps, input()));
    expect(r.error.status).toBe(410);
    expect(r.delivery).toBe(true);
  });

  it('a settled item the upstream no longer holds a line for is a retryable 502', async () => {
    const up = upstream([ok('other', 'pr-other')]);
    const r = errorResult(await deliverTerminal(up.deps, input()));
    expect(r.error.code).toBe('batch_failed');
    expect(r.error.headers).toEqual({ 'retry-after': '10', 'x-should-retry': 'true' });
    expect(r.delivery).toBe(true);
  });

  describe('a failed item is its kind’s mapped error, x-should-retry by kind, NEVER a Retry-After (U6 Q9)', () => {
    it.each([
      'bad_request',
      'content_policy',
      'policy_block',
      'permission',
      'unknown_model',
    ] as const)('the deterministic kind %s is x-should-retry false', async (kind) => {
      const r = errorResult(
        await deliverTerminal(
          upstream([failed(kind)]).deps,
          input({ job: row({ completedCount: 0, failedCount: 1 }) }),
        ),
      );
      expect(r.error.headers).toEqual({ 'x-should-retry': 'false' });
      expect(r.delivery).toBe(true);
    });

    it.each([
      'rate_limit',
      'unavailable',
      'oversized_response',
      'auth',
      'credential',
      'insufficient_funds',
      'upstream_rejected',
      'quota_exhausted',
      'risk_control',
      'plan_entitlement',
      'plan_inactive',
    ] as const)('the kind %s is x-should-retry true and carries no Retry-After', async (kind) => {
      const r = errorResult(
        await deliverTerminal(
          upstream([failed(kind)]).deps,
          input({ job: row({ completedCount: 0, failedCount: 1 }) }),
        ),
      );
      expect(r.error.headers).toEqual({ 'x-should-retry': 'true' });
      expect(r.error.headers['retry-after']).toBeUndefined();
    });
  });

  describe('a failed READ of the result is not a delivery', () => {
    it('a classified upstream failure keeps its mapped status, with the bridge’s Retry-After for a transient kind', async () => {
      const up = upstream([], {
        failResults: new ProviderError('unavailable', 'upstream 503', { status: 503 }),
      });
      const r = errorResult(await deliverTerminal(up.deps, input()));
      expect(r.delivery).toBe(false);
      expect(r.error.status).toBe(503);
      expect(r.error.headers).toEqual({ 'retry-after': '10', 'x-should-retry': 'true' });
    });

    it('anything else is a retryable batch_failed', async () => {
      const up = upstream([], { failResults: new Error('socket hang up with secret-sk-123') });
      const r = errorResult(await deliverTerminal(up.deps, input()));
      expect(r.delivery).toBe(false);
      expect(r.error.code).toBe('batch_failed');
      expect(JSON.stringify([r.error.publicMessage, r.error.headers])).not.toContain('secret');
    });

    it('the client’s own abort is rethrown, because nothing is written for it', async () => {
      const abort = new AbortController();
      const cancelled = new Error('cancelled');
      const up = upstream([], { failResults: cancelled });
      abort.abort();
      await expect(deliverTerminal(up.deps, input({ signal: abort.signal }))).rejects.toBe(
        cancelled,
      );
    });
  });

  it('a stream is built in full: the frames are the result’s, and a stream attempt never gets a wire body', async () => {
    const r = await deliverTerminal(upstream([ok('streamed')]).deps, input({ stream: true }));
    expect(r.kind).toBe('frames');
  });
});
