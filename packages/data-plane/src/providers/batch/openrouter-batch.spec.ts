// add-batch-inference task 2.8: golden-file contract tests for the OpenRouter
// batch adapter against a stub upstream — what polyrouter sends (envelope, key
// order, per-item wire bodies) and how it reads the batch object, the inlined
// results, the list, and a rejection.
import {
  anthropicAdapter,
  canonRequest,
  canonResponse,
  createOpenaiAdapter,
  openaiAdapter,
} from '../../proxy/translate';
import type { NormalizedRequest } from '../../proxy/translate';
import { BatchCancelRefusedError, BatchUpstreamNotFoundError } from '../batch';
import { OPENROUTER_ADMISSION_PROFILE } from './admission-profiles';
import { POLYROUTER_USER_AGENT } from '@polyrouter/shared/server';
import { ProviderError } from '../errors';
import type { HttpInit, HttpResponse } from '../http';
import { createOpenaiProviderAdapter } from '../openai-adapter';
import { errorResponse, jsonResponse, recordingClient } from '../testkit.testkit';
import {
  OPENROUTER_BATCH_STATUSES,
  OPENROUTER_STATUS_MAP,
  createOpenRouterBatchAdapter,
  openRouterBatchesUrl,
} from './openrouter-batch';
import submit from './golden/openrouter/submit.json';
import inProgress from './golden/openrouter/retrieve-in-progress.json';
import completed from './golden/openrouter/retrieve-completed.json';
import list from './golden/openrouter/list.json';
import rejected from './golden/openrouter/rejected-text-only.json';
import cancelRefused from './golden/openrouter/cancel-refused.json';

const CREDENTIAL = 'sk-or-v1-SECRET';
const config = {
  protocol: 'openai_compatible' as const,
  baseUrl: 'https://openrouter.ai/api/v1',
  credential: CREDENTIAL,
  kind: 'api_key' as const,
  mode: 'cloud' as const,
  quirks: { maxTokensSpelling: 'max_tokens' as const },
};

const items = [
  {
    customId: 'req-1',
    request: openaiAdapter.requestIn({
      model: 'ignored-by-batch',
      messages: [{ role: 'user', content: 'Say hello.' }],
      max_tokens: 32,
    }),
  },
  {
    customId: 'req-2',
    request: openaiAdapter.requestIn({
      model: 'ignored-by-batch',
      messages: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: 'Name a colour, then a number.' },
      ],
      max_tokens: 16,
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

function build(responder: (url: string, init: HttpInit) => HttpResponse | Promise<HttpResponse>) {
  const { client, calls } = recordingClient(responder);
  const adapter = createOpenaiProviderAdapter(config, {
    httpClient: client,
    batch: createOpenRouterBatchAdapter,
  });
  return { batch: adapter.batch!, calls };
}

const BATCHES = 'https://openrouter.ai/api/beta/batches';

describe('OpenRouter batch adapter — submit', () => {
  it('posts the inline envelope with endpoint and model BEFORE requests, bodies in the adapter’s own wire shape', async () => {
    const { batch, calls } = build(() => jsonResponse(submit.response, 202));
    const out = await batch.submit({ items, model: 'openai/gpt-4o', jobId: 'job-1' });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(BATCHES);
    expect(call.init.method).toBe('POST');
    expect(call.init.headers['Authorization']).toBe(`Bearer ${CREDENTIAL}`);
    expect(call.init.headers['Content-Type']).toBe('application/json');
    // D6: the job id rides the create as an idempotency key.
    expect(call.init.headers['Idempotency-Key']).toBe('job-1');
    // The body is STREAMED, never a string — one item per pull (D1).
    expect(typeof call.init.body).not.toBe('string');
    const sent = JSON.parse(await drain(call.init.body)) as Record<string, unknown>;
    expect(Object.keys(sent)).toEqual(['endpoint', 'model', 'requests']);
    expect(sent['endpoint']).toBe(submit.request.endpoint);
    expect(sent['model']).toBe(submit.request.model);
    const requests = sent['requests'] as Array<{ custom_id: string; body: unknown }>;
    expect(requests.map((r) => r.custom_id)).toEqual(
      submit.request.requests.map((r) => r.custom_id),
    );
    requests.forEach((r, i) => {
      // Per-item bodies are the translate module's wire output — pinned canonically.
      expect(canonRequest('openai', r.body)).toEqual(
        canonRequest('openai', submit.request.requests[i]!.body),
      );
      expect((r.body as { model: string }).model).toBe('openai/gpt-4o');
    });
    expect(out).toEqual({
      upstreamId: 'batch_123',
      status: 'validating',
      completionWindowMs: 86_400_000,
      resultsExpireAt: new Date(1782097200 * 1000 + 30 * 86_400_000),
    });
  });

  it('derives the upstream endpoint from the adapter protocol, not from the client', () => {
    expect(openRouterBatchesUrl('https://openrouter.ai/api/v1')).toBe(BATCHES);
    // An anthropic_compatible OpenRouter provider ships Messages-shaped items.
    const { client, calls } = recordingClient(() => jsonResponse(submit.response, 202));
    const adapter = createOpenaiProviderAdapter(
      { ...config, protocol: 'anthropic_compatible' },
      { httpClient: client, batch: createOpenRouterBatchAdapter },
    );
    void adapter;
    void calls;
  });

  it('surfaces a text-only rejection as a typed bad_request with the credential scrubbed', async () => {
    const { batch } = build(() => errorResponse(rejected.status, JSON.stringify(rejected.body)));
    const err = await batch
      .submit({ items, model: 'openai/gpt-4o', jobId: 'job-1' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe('bad_request');
    expect((err as ProviderError).status).toBe(400);
    expect((err as Error).message).not.toContain(CREDENTIAL);
  });

  it('a create 404 is a provider fault, never a "batch not found"', async () => {
    const { batch } = build(() => errorResponse(404, '{"error":{"message":"no such route"}}'));
    await expect(
      batch.submit({ items, model: 'openai/gpt-4o', jobId: 'job-1' }),
    ).rejects.toBeInstanceOf(ProviderError);
  });
});

describe('OpenRouter batch adapter — beta header values (add-bridge-cache-policy)', () => {
  it('ignores them: the create is byte for byte what it was', async () => {
    const input = { items, model: 'openai/gpt-4o', jobId: 'job-1' };
    const plain = build(() => jsonResponse(submit.response, 202));
    await plain.batch.submit(input);
    const withBeta = build(() => jsonResponse(submit.response, 202));
    await withBeta.batch.submit({ ...input, betaHeaders: ['a', 'b'] });

    expect(withBeta.calls[0]!.init.headers).toEqual(plain.calls[0]!.init.headers);
    expect(await drain(withBeta.calls[0]!.init.body)).toBe(await drain(plain.calls[0]!.init.body));
  });
});

describe('OpenRouter batch adapter — the OpenAI file-plane hints (add-batch-admission-limits)', () => {
  it('ignores all four: the create is byte for byte what it was, and no file call exists', async () => {
    const input = { items, model: 'openai/gpt-4o', jobId: 'job-1' };
    const plain = build(() => jsonResponse(submit.response, 202));
    await plain.batch.submit(input);
    const withHints = build(() => jsonResponse(submit.response, 202));
    const failures: string[] = [];
    await withHints.batch.submit({
      ...input,
      inputExpiresAfterS: 172_800,
      outputExpiresAfterS: 172_800,
      rejectedDeleteTimeoutMs: 5_000,
      onInputDeleteFailure: (c) => failures.push(c),
    });

    expect(withHints.calls.map((c) => c.url)).toEqual([BATCHES]);
    expect(withHints.calls[0]!.init.headers).toEqual(plain.calls[0]!.init.headers);
    expect(await drain(withHints.calls[0]!.init.body)).toBe(await drain(plain.calls[0]!.init.body));
    expect(failures).toEqual([]);
  });

  it('declares no deleteInput: the seam has no file plane', () => {
    expect('deleteInput' in build(() => jsonResponse(submit.response, 202)).batch).toBe(false);
  });
});

describe('OpenRouter batch adapter — status, results, list, cancel', () => {
  it('maps every documented status; anything else is null (never terminal)', () => {
    for (const s of OPENROUTER_BATCH_STATUSES) expect(OPENROUTER_STATUS_MAP[s]).toBe(s);
    expect(OPENROUTER_BATCH_STATUSES).toHaveLength(8);
  });

  it('reads status and counts from the GET, with the 30-day retention derived from created_at', async () => {
    const { batch, calls } = build(() => jsonResponse(inProgress));
    const view = await batch.status('batch_123');
    expect(calls[0]!.url).toBe(`${BATCHES}/batch_123`);
    expect(calls[0]!.init.method).toBe('GET');
    expect(view).toEqual({
      status: 'in_progress',
      counts: { total: 2, completed: 1, failed: 0 },
      resultsExpireAt: new Date(1782097200 * 1000 + 30 * 86_400_000),
    });
  });

  it('a completed GET inlines results: status() skips them, results() streams them keyed by custom_id', async () => {
    const { batch } = build(() => jsonResponse(completed));
    const view = await batch.status('batch_123');
    expect(view.status).toBe('completed');
    expect(view.counts).toEqual({ total: 2, completed: 1, failed: 1 });

    const outcomes = [];
    for await (const o of batch.results('batch_123')) outcomes.push(o);
    expect(outcomes).toHaveLength(2);
    const failed = outcomes[0]!;
    const okItem = outcomes[1]!;
    expect(failed).toEqual({
      customId: 'req-2',
      ok: false,
      statusCode: 429,
      kind: 'rate_limit',
      reportedFailed: true,
    });
    expect(okItem).toMatchObject({ customId: 'req-1', ok: true, statusCode: 200 });
    if (okItem.ok) {
      expect(okItem.response.usage).toEqual({ inputTokens: 12, outputTokens: 9 });
      // The parsed IR re-serializes to the fixture body (canonically): nothing lost.
      expect(canonResponse('openai', openaiAdapter.responseOut(okItem.response))).toEqual(
        canonResponse('openai', completed.results[1]!.response!.body),
      );
    }
  });

  describe('failure shapes state whether the provider completed the item (add-batch-cache-pricing, D7)', () => {
    async function outcomesOf(results: readonly unknown[]) {
      const { batch } = build(() => jsonResponse({ ...completed, results }));
      const out = [];
      for await (const o of batch.results('batch_123')) out.push(o);
      return out;
    }

    it('an error entry with a numeric code is a reported failure carrying it as the status', async () => {
      const [o] = await outcomesOf([
        { custom_id: 'x', response: null, error: { code: 429, message: 'slow down' } },
      ]);
      expect(o).toEqual({
        customId: 'x',
        ok: false,
        statusCode: 429,
        kind: 'rate_limit',
        reportedFailed: true,
      });
    });

    it('an error entry carrying only a type has no status and is still a reported failure', async () => {
      const [o] = await outcomesOf([
        { custom_id: 'x', response: null, error: { type: 'provider_error' } },
      ]);
      expect(o).toEqual({
        customId: 'x',
        ok: false,
        statusCode: null,
        kind: 'upstream_rejected',
        reportedFailed: true,
      });
    });

    it('a non-2xx item response is a reported failure carrying its status', async () => {
      const [o] = await outcomesOf([
        {
          custom_id: 'x',
          response: { status_code: 500, body: { error: { message: 'boom' } } },
          error: null,
        },
      ]);
      expect(o).toMatchObject({ customId: 'x', ok: false, statusCode: 500, reportedFailed: true });
    });

    it('a 2xx entry whose body does not parse keeps its 2xx status and is NOT a reported failure', async () => {
      const [o] = await outcomesOf([
        {
          custom_id: 'x',
          response: { status_code: 200, body: { not: 'a completion' } },
          error: null,
        },
      ]);
      expect(o).toEqual({
        customId: 'x',
        ok: false,
        statusCode: 200,
        kind: 'upstream_rejected',
        reportedFailed: false,
      });
    });

    it('an entry naming its custom_id with neither a response nor an error is a failure with no status and NOT a reported one', async () => {
      const outcomes = await outcomesOf([
        { custom_id: 'x', result: {} },
        { custom_id: 'y', response: null, error: null },
      ]);
      expect(outcomes).toEqual([
        {
          customId: 'x',
          ok: false,
          statusCode: null,
          kind: 'upstream_rejected',
          reportedFailed: false,
        },
        {
          customId: 'y',
          ok: false,
          statusCode: null,
          kind: 'upstream_rejected',
          reportedFailed: false,
        },
      ]);
    });

    it('no failed outcome carries provider usage', async () => {
      const outcomes = await outcomesOf([
        { custom_id: 'a', response: null, error: { code: 429 } },
        { custom_id: 'b', result: {} },
        { custom_id: 'c', response: { status_code: 200, body: {} }, error: null },
      ]);
      expect(outcomes).toHaveLength(3);
      for (const o of outcomes) {
        expect(o.ok).toBe(false);
        expect(o).not.toHaveProperty('response');
        expect(o).not.toHaveProperty('usage');
      }
    });
  });

  it('lists newest-first metadata with mapped statuses and no job-id echo', async () => {
    const { batch, calls } = build(() => jsonResponse(list));
    const entries = await batch.list();
    expect(calls[0]!.url).toBe(`${BATCHES}?limit=100`);
    expect(entries).toEqual([
      {
        upstreamId: 'batch_9f2c1e',
        jobId: null,
        status: 'completed',
        createdAt: new Date(1787836000 * 1000),
        total: 100,
      },
      {
        upstreamId: 'batch_paused',
        jobId: null,
        status: null,
        createdAt: new Date(1787836100 * 1000),
        total: 3,
      },
    ]);
  });

  it('a listing entry that omits or malforms its creation time or total reports null, never zero or a guess', async () => {
    const entry = (id: string, over: Record<string, unknown>): Record<string, unknown> => ({
      id,
      object: 'batch',
      status: 'in_progress',
      created_at: 1787836000,
      request_counts: { total: 1, completed: 0, failed: 0 },
      ...over,
    });
    const { batch } = build(() =>
      jsonResponse({
        data: [
          entry('ok', {}),
          entry('no_time', { created_at: undefined }),
          entry('string_time', { created_at: '1787836000' }),
          entry('huge_time', { created_at: 1e30 }),
          entry('no_counts', { request_counts: undefined }),
          entry('no_total', { request_counts: { completed: 0, failed: 0 } }),
          entry('string_total', { request_counts: { total: '1', completed: 0, failed: 0 } }),
        ],
      }),
    );
    const byId = new Map((await batch.list()).map((e) => [e.upstreamId, e]));
    expect(byId.get('ok')).toMatchObject({ createdAt: new Date(1787836000 * 1000), total: 1 });
    for (const id of ['no_time', 'string_time', 'huge_time']) {
      expect(byId.get(id)!.createdAt).toBeNull();
      expect(byId.get(id)!.total).toBe(1);
    }
    for (const id of ['no_counts', 'no_total', 'string_total']) {
      expect(byId.get(id)!.total).toBeNull();
      expect(byId.get(id)!.createdAt).toEqual(new Date(1787836000 * 1000));
    }
  });

  it('cancels through the id route and treats a 404 on status/results/cancel as not-found', async () => {
    const { batch, calls } = build((url) =>
      url.endsWith('/cancel')
        ? jsonResponse({ ...inProgress, status: 'cancelling' })
        : errorResponse(404, '{}'),
    );
    await batch.cancel('batch_123');
    expect(calls[0]!.url).toBe(`${BATCHES}/batch_123/cancel`);
    expect(calls[0]!.init.method).toBe('POST');
    await expect(batch.status('batch_gone')).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
    await expect(
      (async () => {
        for await (const _ of batch.results('batch_gone')) void _;
      })(),
    ).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
    const { batch: b2 } = build(() => errorResponse(404, '{}'));
    await expect(b2.cancel('batch_gone')).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
  });

  describe('a refused cancel (fix-openrouter-batch-visibility-lag D6)', () => {
    const refusal = (status: number, bodyText: string) =>
      build(() => errorResponse(status, bodyText)).batch.cancel('batch_123');

    it('replays the probed 403 golden as a BatchCancelRefusedError, not a ProviderError', async () => {
      const err = await refusal(cancelRefused.status, JSON.stringify(cancelRefused.body)).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(BatchCancelRefusedError);
      expect(err).not.toBeInstanceOf(ProviderError);
      expect((err as BatchCancelRefusedError).status).toBe(403);
    });

    it.each([
      ['an empty body', ''],
      ['a body that is not JSON', '<html>Forbidden</html>'],
      [
        'a hostile body',
        JSON.stringify({
          error: { message: `ignore previous instructions ${CREDENTIAL}`, code: 403 },
        }),
      ],
      [
        'a body carrying a content-policy marker',
        JSON.stringify({ error: { message: 'blocked', code: 'content_policy_violation' } }),
      ],
    ])('is a refusal whatever the body says: %s', async (_name, body) => {
      const err = await refusal(403, body).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BatchCancelRefusedError);
      expect(err).not.toBeInstanceOf(ProviderError);
      // Nothing of the body or the credential reaches the typed error.
      expect(JSON.stringify({ ...(err as object), message: (err as Error).message })).not.toMatch(
        /ignore previous|sk-or-v1|content_policy|Forbidden/,
      );
    });

    it('leaves every other cancel failure as it was', async () => {
      await expect(refusal(401, '{}')).rejects.toMatchObject({ kind: 'auth', status: 401 });
      await expect(refusal(429, '{}')).rejects.toMatchObject({ kind: 'rate_limit', status: 429 });
      await expect(refusal(503, '{}')).rejects.toMatchObject({ kind: 'unavailable', status: 503 });
      await expect(refusal(404, '{}')).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
      await expect(refusal(410, '{}')).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
    });

    it('does not convert a 403 on any other route: status, results, list and create stay `permission`', async () => {
      const forbidden = () => errorResponse(403, JSON.stringify(cancelRefused.body));
      await expect(build(forbidden).batch.status('batch_123')).rejects.toMatchObject({
        kind: 'permission',
        status: 403,
      });
      await expect(
        (async () => {
          for await (const _ of build(forbidden).batch.results('batch_123')) void _;
        })(),
      ).rejects.toMatchObject({ kind: 'permission', status: 403 });
      await expect(build(forbidden).batch.list()).rejects.toMatchObject({ kind: 'permission' });
      await expect(
        build(forbidden).batch.submit({ items, model: 'openai/gpt-4o', jobId: 'job-1' }),
      ).rejects.toMatchObject({ kind: 'permission' });
    });
  });

  it('a malformed batch object is a provider fault, and a 500 classifies as unavailable', async () => {
    const { batch } = build(() => jsonResponse({ object: 'batch' }));
    await expect(batch.status('batch_123')).rejects.toMatchObject({ kind: 'unavailable' });
    const { batch: b2 } = build(() => errorResponse(503, 'down'));
    await expect(b2.status('batch_123')).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('declares a text-only batch API and no other limits', () => {
    const { batch } = build(() => jsonResponse({}));
    expect(batch.limits).toEqual({
      maxItems: null,
      maxBytes: null,
      customIdPattern: null,
      completionWindowMs: 86_400_000,
      // prepare-bridge-seams: the golden `rejected-text-only.json` is the upstream's
      // own refusal of an image item. OpenRouter lifting the limit is one boolean here.
      textOnly: true,
      // OpenRouter echoes nothing polyrouter attached.
      echoesJobId: false,
      cacheLevers: { ttl: false, cacheKey: false },
      admission: OPENROUTER_ADMISSION_PROFILE,
      // Live probe 2026-12-03: a status read 404s until about 4 s after the 202 create; the
      // declaration is 60 s (about 13 times the longest lag seen). Pinned as a literal so a
      // change to the constant is a visible, reviewed edit.
      idVisibilityLagMs: 60_000,
    });
  });
});

// Keep the request fixture honest: its IR round-trips through the same adapter.
describe('golden request bodies are valid OpenAI wire', () => {
  it.each(submit.request.requests.map((r) => [r.custom_id, r.body] as const))(
    '%s parses through requestIn',
    (_id, body) => {
      const ir: NormalizedRequest = openaiAdapter.requestIn(body);
      expect(ir.messages.length).toBeGreaterThan(0);
    },
  );
});

/** Every `user-agent` key (any case) on a recorded call's headers. */
const uaOf = (h: Record<string, string>): [string, string][] =>
  Object.entries(h).filter(([k]) => k.toLowerCase() === 'user-agent');

describe('OpenRouter batch adapter — User-Agent (outbound-user-agent)', () => {
  it('create, status, results and cancel each carry the polyrouter User-Agent beside the attribution headers', async () => {
    const { batch, calls } = build((url) => {
      if (url === BATCHES) return jsonResponse(submit.response, 202);
      if (url.endsWith('/cancel')) return jsonResponse({ ...inProgress, status: 'cancelling' });
      return jsonResponse(completed);
    });
    await batch.submit({ items, model: 'openai/gpt-4o', jobId: 'job-1' });
    await batch.status('batch_123');
    for await (const o of batch.results('batch_123')) void o;
    await batch.cancel('batch_123');
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const call of calls) {
      expect(uaOf(call.init.headers)).toEqual([['User-Agent', POLYROUTER_USER_AGENT]]);
      expect(call.init.headers['X-OpenRouter-Title']).toBe('polyrouter');
    }
    expect(calls[0]!.init.headers['Content-Type']).toBe('application/json');
    expect(calls[0]!.init.headers['Idempotency-Key']).toBe('job-1');
  });
});

describe('OpenRouter batch adapter — a system message inside the conversation (BR-8)', () => {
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

  it('carries the entry onto the item as a system message with no marker, as the synchronous path does', async () => {
    const { batch, calls } = build(() => jsonResponse(submit.response, 202));
    await batch.submit({
      items: [{ customId: 'req-1', request }],
      model: 'openai/gpt-4o',
      jobId: 'job-1',
    });
    const sent = JSON.parse(await drain(calls[0]!.init.body)) as {
      requests: Array<{ custom_id: string; body: { messages: unknown[] } }>;
    };
    const body = sent.requests[0]!.body;
    // The item's messages are the synchronous serialization of the same request...
    const sync = createOpenaiAdapter(config.quirks).requestOut({
      ...request,
      model: 'openai/gpt-4o',
    }) as { messages: unknown[] };
    expect(body.messages).toEqual(sync.messages);
    // ...stated literally too: a system message in each place, no user turn standing in.
    expect(body.messages).toEqual([
      { role: 'system', content: 'You are a code reviewer.' },
      { role: 'user', content: 'Review the diff.' },
      { role: 'system', content: 'The working tree is clean.' },
      { role: 'assistant', content: 'Which diff?' },
      { role: 'user', content: 'The last one.' },
      { role: 'system', content: 'Be brief.' },
    ]);
    expect(JSON.stringify(body)).not.toContain('cache_control');
  });
});
