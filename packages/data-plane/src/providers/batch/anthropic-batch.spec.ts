// add-batch-inference task 2.9: golden-file contract tests for the Anthropic
// Message Batches adapter against a stub upstream — including a partially
// failed batch settled per item, and the results path pinned to the configured
// origin rather than an echoed results_url.
import { anthropicAdapter, canonRequest, canonResponse } from '../../proxy/translate';
import { createAnthropicProviderAdapter } from '../anthropic-adapter';
import { BatchUpstreamNotFoundError } from '../batch';
import { ANTHROPIC_ADMISSION_PROFILE } from './admission-profiles';
import { POLYROUTER_USER_AGENT } from '@polyrouter/shared/server';
import { ProviderError } from '../errors';
import type { HttpInit, HttpResponse } from '../http';
import { errorResponse, jsonResponse, recordingClient } from '../testkit.testkit';
import {
  ANTHROPIC_CUSTOM_ID,
  ANTHROPIC_PROCESSING_STATUSES,
  anthropicErrorKind,
  createAnthropicBatchAdapter,
  mapAnthropicStatus,
  parseMessageBatch,
} from './anthropic-batch';
import create from './golden/anthropic/create.json';
import ended from './golden/anthropic/retrieve-ended.json';
import results from './golden/anthropic/results.json';
import resultsCacheSplit from './golden/anthropic/results-cache-split.json';
import list from './golden/anthropic/list.json';
import rejected from './golden/anthropic/rejected.json';

const CREDENTIAL = 'sk-ant-api03-SECRET';
const config = {
  protocol: 'anthropic_compatible' as const,
  baseUrl: 'https://api.anthropic.com',
  credential: CREDENTIAL,
  kind: 'api_key' as const,
  mode: 'cloud' as const,
  defaultMaxOutputTokens: 4096,
};
const BATCHES = 'https://api.anthropic.com/v1/messages/batches';

const items = [
  {
    customId: 'req-1',
    request: anthropicAdapter.requestIn({
      model: 'ignored-by-batch',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'Say hello.' }],
    }),
  },
  {
    customId: 'req_2',
    request: anthropicAdapter.requestIn({
      model: 'ignored-by-batch',
      max_tokens: 16,
      system: 'Be terse.',
      messages: [{ role: 'user', content: 'Name a colour, then a number.' }],
      temperature: 0.2,
    }),
  },
] as const;

async function drain(body: HttpInit['body']): Promise<string> {
  if (body === undefined) return '';
  if (typeof body === 'string') return body;
  const reader = body.getReader();
  const dec = new TextDecoder();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

function jsonl(lines: readonly unknown[]): HttpResponse {
  const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  return errorResponse(200, text, { 'content-type': 'application/x-jsonl' });
}

function build(responder: (url: string, init: HttpInit) => HttpResponse | Promise<HttpResponse>) {
  const { client, calls } = recordingClient(responder);
  const adapter = createAnthropicProviderAdapter(config, {
    httpClient: client,
    batch: createAnthropicBatchAdapter,
  });
  return { batch: adapter.batch!, calls };
}

describe('Anthropic batch adapter — create', () => {
  it('posts requests[{custom_id, params}] with the adapter’s auth headers and Messages-shaped params', async () => {
    const { batch, calls } = build(() => jsonResponse(create.response));
    const out = await batch.submit({ items, model: 'claude-sonnet-4-5', jobId: 'job-1' });
    const call = calls[0]!;
    expect(call.url).toBe(BATCHES);
    expect(call.init.method).toBe('POST');
    expect(call.init.headers['x-api-key']).toBe(CREDENTIAL);
    expect(call.init.headers['anthropic-version']).toBe('2023-06-01');
    // D6: the job id rides the create as an idempotency key.
    expect(call.init.headers['Idempotency-Key']).toBe('job-1');
    expect(typeof call.init.body).not.toBe('string'); // streamed
    const sent = JSON.parse(await drain(call.init.body)) as {
      requests: Array<{ custom_id: string; params: unknown }>;
    };
    expect(Object.keys(sent)).toEqual(['requests']);
    expect(sent.requests.map((r) => r.custom_id)).toEqual(
      create.request.requests.map((r) => r.custom_id),
    );
    sent.requests.forEach((r, i) => {
      expect(canonRequest('anthropic', r.params)).toEqual(
        canonRequest('anthropic', create.request.requests[i]!.params),
      );
      expect((r.params as { model: string; max_tokens: number }).model).toBe('claude-sonnet-4-5');
      expect((r.params as { max_tokens: number }).max_tokens).toBeGreaterThan(0);
    });
    expect(out).toEqual({
      upstreamId: 'msgbatch_013Zva2CMHLNnXjNJJKqJ2EF',
      status: 'in_progress',
      completionWindowMs: 86_400_000,
      resultsExpireAt: new Date(Date.parse('2026-09-05T18:37:24.100435Z') + 29 * 86_400_000),
    });
  });

  it('carries a request-level cache_control (automatic caching) onto the item exactly as the synchronous path does', async () => {
    // add-batch-cache-pricing: batch items go through the same requestIn/requestOut,
    // so the top-level marker reaches the item with no batch-specific code.
    const marker = { type: 'ephemeral', ttl: '1h' };
    const wire = {
      model: 'ignored-by-batch',
      max_tokens: 32,
      cache_control: marker,
      system: [{ type: 'text', text: 'Stable prefix.', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'Say hello.' }],
    };
    const { batch, calls } = build(() => jsonResponse(create.response));
    await batch.submit({
      items: [{ customId: 'req-1', request: anthropicAdapter.requestIn(wire) }],
      model: 'claude-sonnet-5-5',
      jobId: 'job-1',
    });
    const sent = JSON.parse(await drain(calls[0]!.init.body)) as {
      requests: Array<{ custom_id: string; params: Record<string, unknown> }>;
    };
    const params = sent.requests[0]!.params;
    expect(params['cache_control']).toEqual(marker);
    // ...identical to what the synchronous serializer emits for the same request, and
    // the block-level marker is untouched.
    const sync = anthropicAdapter.requestOut({
      ...anthropicAdapter.requestIn(wire),
      model: 'claude-sonnet-5-5',
      stream: false,
    }) as unknown as Record<string, unknown>;
    expect(params).toEqual(sync);
    expect((params['system'] as { cache_control?: unknown }[])[0]!.cache_control).toEqual({
      type: 'ephemeral',
    });
  });

  it('surfaces a rejected create as a typed bad_request without the credential', async () => {
    const { batch } = build(() => errorResponse(rejected.status, JSON.stringify(rejected.body)));
    const err = await batch
      .submit({ items, model: 'claude-sonnet-4-5', jobId: 'job-1' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe('bad_request');
    expect((err as Error).message).not.toContain(CREDENTIAL);
  });

  it('publishes the documented limits, including the custom_id grammar', () => {
    const { batch } = build(() => jsonResponse({}));
    expect(batch.limits).toEqual({
      maxItems: 100_000,
      maxBytes: 256_000_000,
      customIdPattern: ANTHROPIC_CUSTOM_ID,
      completionWindowMs: 86_400_000,
      textOnly: false,
      // A Message Batch echoes nothing polyrouter attached.
      echoesJobId: false,
      cacheLevers: { ttl: true, cacheKey: false },
      admission: ANTHROPIC_ADMISSION_PROFILE,
      // Not probed: 0 states no lag is known.
      idVisibilityLagMs: 0,
    });
    expect(ANTHROPIC_CUSTOM_ID.test('req_2')).toBe(true);
    expect(ANTHROPIC_CUSTOM_ID.test('a'.repeat(64))).toBe(true);
    expect(ANTHROPIC_CUSTOM_ID.test('a'.repeat(65))).toBe(false);
    expect(ANTHROPIC_CUSTOM_ID.test('has space')).toBe(false);
    expect(ANTHROPIC_CUSTOM_ID.test('')).toBe(false);
  });
});

describe('Anthropic batch adapter — status mapping', () => {
  const counts = (
    over: Partial<Record<'processing' | 'succeeded' | 'errored' | 'canceled' | 'expired', number>>,
  ) => ({
    processing: 0,
    succeeded: 0,
    errored: 0,
    canceled: 0,
    expired: 0,
    ...over,
  });

  it('is total over the documented enum and null beyond it', () => {
    expect(ANTHROPIC_PROCESSING_STATUSES).toEqual(['in_progress', 'canceling', 'ended']);
    expect(mapAnthropicStatus('in_progress', counts({ processing: 3 }), false)).toBe('in_progress');
    expect(mapAnthropicStatus('canceling', counts({ processing: 3 }), true)).toBe('cancelling');
    expect(mapAnthropicStatus('paused', counts({}), false)).toBeNull();
    expect(mapAnthropicStatus(undefined, null, false)).toBeNull();
  });

  it('resolves `ended` through the tallies: cancelled, expired wholesale, else completed (partial included)', () => {
    expect(mapAnthropicStatus('ended', counts({ succeeded: 40, canceled: 60 }), true)).toBe(
      'cancelled',
    );
    expect(mapAnthropicStatus('ended', counts({ succeeded: 1 }), true)).toBe('cancelled'); // cancel initiated, nothing interruptible
    expect(mapAnthropicStatus('ended', counts({ expired: 7 }), false)).toBe('expired');
    expect(
      mapAnthropicStatus('ended', counts({ succeeded: 1, errored: 1, expired: 1 }), false),
    ).toBe('completed');
    expect(mapAnthropicStatus('ended', null, false)).toBe('completed');
  });

  it('parses the retrieve object into counts and retention', () => {
    const meta = parseMessageBatch(ended);
    expect(meta).toEqual({
      id: 'msgbatch_013Zva2CMHLNnXjNJJKqJ2EF',
      status: 'completed',
      counts: { total: 3, completed: 1, failed: 1 },
      resultsExpireAt: new Date(Date.parse('2026-09-05T18:37:24.100435Z') + 29 * 86_400_000),
    });
    // The archive stamp, once present, is authoritative.
    expect(parseMessageBatch(list.data[2]).resultsExpireAt).toEqual(
      new Date('2026-10-03T15:00:00.000000Z'),
    );
    expect(() => parseMessageBatch({ type: 'message_batch' })).toThrow(ProviderError);
  });

  it('maps per-item error types onto the taxonomy, unknown types to upstream_rejected', () => {
    expect(anthropicErrorKind('rate_limit_error')).toBe('rate_limit');
    expect(anthropicErrorKind('invalid_request_error')).toBe('bad_request');
    expect(anthropicErrorKind('billing_error')).toBe('insufficient_funds');
    expect(anthropicErrorKind('overloaded_error')).toBe('unavailable');
    expect(anthropicErrorKind('brand_new_error')).toBe('upstream_rejected');
    expect(anthropicErrorKind(undefined)).toBe('upstream_rejected');
  });
});

describe('Anthropic batch adapter — status, results, list, cancel', () => {
  it('reads the batch by its own path and settles a partially failed batch per item, skipping what never ran', async () => {
    const { batch, calls } = build((url) =>
      url.endsWith('/results') ? jsonl(results.lines) : jsonResponse(ended),
    );
    const view = await batch.status('msgbatch_013Zva2CMHLNnXjNJJKqJ2EF');
    expect(calls[0]!.url).toBe(`${BATCHES}/msgbatch_013Zva2CMHLNnXjNJJKqJ2EF`);
    expect(view).toEqual({
      status: 'completed',
      counts: { total: 3, completed: 1, failed: 1 },
      resultsExpireAt: new Date(Date.parse('2026-09-05T18:37:24.100435Z') + 29 * 86_400_000),
    });

    const outcomes = [];
    for await (const o of batch.results('msgbatch_013Zva2CMHLNnXjNJJKqJ2EF')) outcomes.push(o);
    // The results path is the batch's OWN, never the echoed (foreign) results_url.
    expect(calls[1]!.url).toBe(`${BATCHES}/msgbatch_013Zva2CMHLNnXjNJJKqJ2EF/results`);
    expect(calls[1]!.init.headers['x-api-key']).toBe(CREDENTIAL);
    expect(outcomes).toHaveLength(2); // the expired line is not an outcome
    // `errored` is the one positive failure report: no status, marked as reported.
    expect(outcomes[0]).toEqual({
      customId: 'req_2',
      ok: false,
      statusCode: null,
      kind: 'rate_limit',
      reportedFailed: true,
    });
    expect(outcomes[1]).toMatchObject({ customId: 'req-1', ok: true, statusCode: 200 });
    if (outcomes[1]!.ok) {
      expect(outcomes[1]!.response.usage).toEqual({
        inputTokens: 11,
        outputTokens: 12,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });
      expect(
        canonResponse('anthropic', anthropicAdapter.responseOut(outcomes[1]!.response)),
      ).toEqual(canonResponse('anthropic', results.lines[2]!.result.message));
    }
  });

  it('a succeeded item whose message does not parse keeps its 2xx status and is NOT a reported failure', async () => {
    const lines = [
      { custom_id: 'req-9', result: { type: 'succeeded', message: 'not a message' } },
      { custom_id: 'req-10', result: { type: 'succeeded', message: {} } },
    ];
    const { batch } = build(() => jsonl(lines));
    const outcomes = [];
    for await (const o of batch.results('msgbatch_x')) outcomes.push(o);
    expect(outcomes).toEqual([
      {
        customId: 'req-9',
        ok: false,
        statusCode: 200,
        kind: 'upstream_rejected',
        reportedFailed: false,
      },
      {
        customId: 'req-10',
        ok: false,
        statusCode: 200,
        kind: 'upstream_rejected',
        reportedFailed: false,
      },
    ]);
  });

  it('no failed outcome carries provider usage', async () => {
    const lines = [
      ...results.lines,
      { custom_id: 'req-9', result: { type: 'succeeded', message: 'not a message' } },
    ];
    const { batch } = build(() => jsonl(lines));
    const failed = [];
    for await (const o of batch.results('msgbatch_x')) if (!o.ok) failed.push(o);
    expect(failed).toHaveLength(2);
    for (const o of failed) {
      expect(o).not.toHaveProperty('response');
      expect(o).not.toHaveProperty('usage');
    }
  });

  it('a succeeded line with a cache_creation split carries the 1-hour part in the outcome usage', async () => {
    const { batch } = build(() => jsonl(resultsCacheSplit.lines));
    const outcomes = [];
    for await (const o of batch.results('msgbatch_x')) outcomes.push(o);
    expect(outcomes).toHaveLength(1);
    const outcome = outcomes[0]!;
    expect(outcome).toMatchObject({ customId: 'req-4', ok: true, statusCode: 200 });
    if (outcome.ok) {
      expect(outcome.response.usage).toEqual({
        inputTokens: 2048,
        outputTokens: 503,
        cacheReadTokens: 1800,
        cacheWriteTokens: 248,
        cacheWrite1hTokens: 100,
      });
    }
  });

  it('lists with mapped statuses and no job-id echo; cancels via /cancel; 404 is not-found', async () => {
    const { batch, calls } = build((url) => {
      if (url.endsWith('?limit=100')) return jsonResponse(list);
      if (url.endsWith('/cancel'))
        return jsonResponse({
          ...ended,
          processing_status: 'canceling',
          cancel_initiated_at: '2026-09-05T19:00:00Z',
        });
      return errorResponse(
        404,
        JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'nope' } }),
      );
    });
    // Each entry also carries its creation instant and its item total (the sum of the five
    // counts), which a one-item job is matched by (add-batch-bridge D10).
    expect(await batch.list()).toEqual([
      {
        upstreamId: 'msgbatch_canceling',
        jobId: null,
        status: 'cancelling',
        createdAt: new Date('2026-09-05T18:00:00.000Z'),
        total: 8,
      },
      {
        upstreamId: 'msgbatch_cancelled',
        jobId: null,
        status: 'cancelled',
        createdAt: new Date('2026-09-05T16:00:00.000Z'),
        total: 100,
      },
      {
        upstreamId: 'msgbatch_expired',
        jobId: null,
        status: 'expired',
        createdAt: new Date('2026-09-04T15:00:00.000Z'),
        total: 7,
      },
      {
        upstreamId: 'msgbatch_novel',
        jobId: null,
        status: null,
        createdAt: new Date('2026-09-05T18:40:00.000Z'),
        total: 1,
      },
    ]);
    expect(calls[0]!.url).toBe(`${BATCHES}?limit=100`);
    await batch.cancel('msgbatch_x');
    expect(calls[1]!.url).toBe(`${BATCHES}/msgbatch_x/cancel`);
    expect(calls[1]!.init.method).toBe('POST');
    await expect(batch.status('msgbatch_gone')).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
    await expect(
      (async () => {
        for await (const _ of batch.results('msgbatch_gone')) void _;
      })(),
    ).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
    // The cancel route's own 404 is not-found too (the assertion this spec lacked).
    const { batch: gone } = build(() =>
      errorResponse(
        404,
        JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'nope' } }),
      ),
    );
    await expect(gone.cancel('msgbatch_gone')).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
  });

  it('a cancel 403 is a plain `permission` provider error: only OpenRouter reports a refusal (fix-openrouter-batch-visibility-lag D6)', async () => {
    const { batch } = build(() =>
      errorResponse(
        403,
        JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'no' } }),
      ),
    );
    const err = await batch.cancel('msgbatch_x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: 'permission', status: 403 });
  });

  it('a listing entry that omits or malforms its creation time or counts reports null, never zero or a guess', async () => {
    const entry = (id: string, over: Record<string, unknown>): Record<string, unknown> => ({
      id,
      type: 'message_batch',
      processing_status: 'in_progress',
      request_counts: { processing: 1, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
      created_at: '2026-09-05T18:00:00.000000Z',
      ...over,
    });
    const { batch } = build(() =>
      jsonResponse({
        data: [
          entry('ok', {}),
          entry('no_time', { created_at: undefined }),
          entry('bad_time', { created_at: 'yesterday' }),
          entry('number_time', { created_at: 1782097200 }),
          entry('no_counts', { request_counts: undefined }),
          // One count missing: the total cannot be stated, so it is null rather than a partial sum.
          entry('partial_counts', { request_counts: { processing: 1, succeeded: 0 } }),
          entry('string_count', {
            request_counts: { processing: '1', succeeded: 0, errored: 0, canceled: 0, expired: 0 },
          }),
        ],
      }),
    );
    const byId = new Map((await batch.list()).map((e) => [e.upstreamId, e]));
    expect(byId.get('ok')).toMatchObject({
      createdAt: new Date('2026-09-05T18:00:00.000Z'),
      total: 1,
    });
    for (const id of ['no_time', 'bad_time', 'number_time']) {
      expect(byId.get(id)!.createdAt).toBeNull();
      expect(byId.get(id)!.total).toBe(1);
    }
    for (const id of ['no_counts', 'partial_counts', 'string_count']) {
      expect(byId.get(id)!.total).toBeNull();
      expect(byId.get(id)!.createdAt).toEqual(new Date('2026-09-05T18:00:00.000Z'));
    }
  });

  it('a malformed results line is a typed failure, and a 529 overload classifies as unavailable', async () => {
    const { batch } = build(() =>
      errorResponse(200, '{"custom_id":"a","result":{"type":"succeeded","message":{}}}\n{broken\n'),
    );
    await expect(
      (async () => {
        for await (const _ of batch.results('msgbatch_1')) void _;
      })(),
    ).rejects.toMatchObject({ reason: 'malformed' });
    const { batch: b2 } = build(() =>
      errorResponse(
        529,
        '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      ),
    );
    await expect(b2.status('msgbatch_1')).rejects.toMatchObject({ kind: 'unavailable' });
  });
});

describe('Anthropic batch adapter — beta header values (add-bridge-cache-policy)', () => {
  /** Every `anthropic-beta` key (any case) on a recorded call's headers. */
  const betaOf = (h: Record<string, string>): [string, string][] =>
    Object.entries(h).filter(([k]) => k.toLowerCase() === 'anthropic-beta');
  const responder = (url: string): HttpResponse => {
    if (url === BATCHES) return jsonResponse(create.response);
    if (url.endsWith('?limit=100')) return jsonResponse(list);
    if (url.endsWith('/results')) return jsonl(results.lines);
    return jsonResponse(ended);
  };
  const input = { items, model: 'claude-sonnet-4-5', jobId: 'job-1' };

  it('joins them into one anthropic-beta header on the create', async () => {
    const { batch, calls } = build(responder);
    await batch.submit({ ...input, betaHeaders: ['a', 'b'] });
    expect(betaOf(calls[0]!.init.headers)).toEqual([['anthropic-beta', 'a,b']]);
  });

  it('sends none without values, or with an empty list', async () => {
    const { batch, calls } = build(responder);
    await batch.submit(input);
    await batch.submit({ ...input, betaHeaders: [] });
    expect(calls.map((c) => betaOf(c.init.headers))).toEqual([[], []]);
  });

  it('replaces a transport header differing only by case, never sending two', async () => {
    const { client, calls } = recordingClient(responder);
    const adapter = createAnthropicProviderAdapter(
      { ...config, extraHeaders: { 'Anthropic-Beta': 'from-the-transport' } },
      { httpClient: client, batch: createAnthropicBatchAdapter },
    );
    await adapter.batch!.submit({ ...input, betaHeaders: ['a'] });
    expect(betaOf(calls[0]!.init.headers)).toEqual([['anthropic-beta', 'a']]);
  });

  it('sends it on no poll, results read, listing or cancel', async () => {
    const { batch, calls } = build(responder);
    await batch.submit({ ...input, betaHeaders: ['a'] });
    await batch.status('msgbatch_x');
    for await (const o of batch.results('msgbatch_x')) void o;
    await batch.list();
    await batch.cancel('msgbatch_x');
    expect(calls).toHaveLength(5);
    expect(calls.slice(1).map((c) => betaOf(c.init.headers))).toEqual([[], [], [], []]);
  });
});

describe('Anthropic batch adapter — the OpenAI file-plane hints (add-batch-admission-limits)', () => {
  it('ignores all four: the create is what it was, and no file call exists', async () => {
    const input = { items, model: 'claude-sonnet-4-5', jobId: 'job-1' };
    const plain = build(() => jsonResponse(create.response));
    await plain.batch.submit(input);
    const withHints = build(() => jsonResponse(create.response));
    const failures: string[] = [];
    await withHints.batch.submit({
      ...input,
      inputExpiresAfterS: 172_800,
      outputExpiresAfterS: 172_800,
      rejectedDeleteTimeoutMs: 5_000,
      onInputDeleteFailure: (c) => failures.push(c),
    });

    expect(withHints.calls.map((c) => c.url)).toEqual([BATCHES]);
    expect(withHints.calls[0]!.init.method).toBe('POST');
    expect(withHints.calls[0]!.init.headers).toEqual(plain.calls[0]!.init.headers);
    expect(await drain(withHints.calls[0]!.init.body)).toBe(await drain(plain.calls[0]!.init.body));
    expect(failures).toEqual([]);
  });

  it('declares no deleteInput: the seam has no file plane', () => {
    expect('deleteInput' in build(() => jsonResponse(create.response)).batch).toBe(false);
  });
});

/** Every `user-agent` key (any case) on a recorded call's headers. */
const uaOf = (h: Record<string, string>): [string, string][] =>
  Object.entries(h).filter(([k]) => k.toLowerCase() === 'user-agent');

describe('Anthropic batch adapter — User-Agent (outbound-user-agent)', () => {
  it('create, status, results and cancel each carry exactly one polyrouter User-Agent', async () => {
    const { batch, calls } = build((url) => {
      if (url === BATCHES) return jsonResponse(create.response);
      if (url.endsWith('/results')) return jsonl(results.lines);
      if (url.endsWith('/cancel'))
        return jsonResponse({ ...ended, processing_status: 'canceling' });
      return jsonResponse(ended);
    });
    await batch.submit({ items, model: 'claude-sonnet-4-5', jobId: 'job-1' });
    await batch.status('msgbatch_x');
    for await (const o of batch.results('msgbatch_x')) void o;
    await batch.cancel('msgbatch_x');
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(uaOf(call.init.headers)).toEqual([['User-Agent', POLYROUTER_USER_AGENT]]);
    }
    expect(calls[0]!.init.headers['Content-Type']).toBe('application/json');
    expect(calls[0]!.init.headers['Idempotency-Key']).toBe('job-1');
  });
});

describe('Anthropic batch adapter — a system message inside the conversation (BR-8)', () => {
  // An Anthropic client's request with a system-role entry in the middle and a trailing one,
  // each text block carrying a marker: the shape Claude Code sends (probe P-K1) plus a
  // mid-conversation entry. Only an Anthropic client's request can hold such an entry.
  const marker = { type: 'ephemeral' };
  const wire = {
    model: 'ignored-by-batch',
    max_tokens: 64,
    system: [{ type: 'text', text: 'You are a code reviewer.' }],
    messages: [
      { role: 'user', content: 'Review the diff.' },
      {
        role: 'system',
        content: [{ type: 'text', text: 'The working tree is clean.', cache_control: marker }],
      },
      { role: 'assistant', content: 'Which diff?' },
      { role: 'user', content: 'The last one.' },
      { role: 'system', content: [{ type: 'text', text: 'Be brief.', cache_control: marker }] },
    ],
  };
  const request = anthropicAdapter.requestIn(wire);

  it('carries the entry onto the item as role system with its marker, as the synchronous path does', async () => {
    const { batch, calls } = build(() => jsonResponse(create.response));
    await batch.submit({
      items: [{ customId: 'req-1', request }],
      model: 'claude-sonnet-5-5',
      jobId: 'job-1',
    });
    const sent = JSON.parse(await drain(calls[0]!.init.body)) as {
      requests: Array<{ custom_id: string; params: { messages: { role: string }[] } }>;
    };
    const params = sent.requests[0]!.params;
    // The item's messages are the synchronous serialization of the same request...
    const sync = anthropicAdapter.requestOut({ ...request, model: 'claude-sonnet-5-5' }) as {
      messages: unknown;
    };
    expect(params.messages).toEqual(sync.messages);
    // ...stated literally too: role system where the client sent it, never an assistant turn.
    expect(params.messages.map((m) => m.role)).toEqual([
      'user',
      'system',
      'assistant',
      'user',
      'system',
    ]);
    expect(params.messages[1]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'The working tree is clean.', cache_control: marker }],
    });
    expect(params.messages.at(-1)).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'Be brief.', cache_control: marker }],
    });
  });
});
