// add-batch-inference Phase C (tasks 6.1/6.2): golden-file contract tests for the
// OpenAI batch adapter against a stub implementing the FILES + BATCHES shape —
// what polyrouter uploads, that it streams rather than buffering or writing a
// temp file, and how it reads a partially-failed batch back from two files.
import { canonRequest, canonResponse, openaiAdapter } from '../../proxy/translate';
import { BatchUpstreamNotFoundError } from '../batch';
import { POLYROUTER_USER_AGENT } from '@polyrouter/shared/server';
import { ProviderError } from '../errors';
import type { HttpInit, HttpResponse } from '../http';
import { createOpenaiProviderAdapter } from '../openai-adapter';
import { errorResponse, jsonResponse, recordingClient } from '../testkit.testkit';
import {
  OPENAI_BATCH_STATUSES,
  OPENAI_JOB_ID_KEY,
  OPENAI_STATUS_MAP,
  createOpenAiBatchAdapter,
  multipartJsonl,
  parseOpenAiBatch,
} from './openai-batch';
import submit from './golden/openai/submit.json';
import completed from './golden/openai/retrieve-completed.json';
import results from './golden/openai/results.json';
import list from './golden/openai/list.json';
import rejected from './golden/openai/rejected.json';

const CREDENTIAL = 'sk-proj-SECRET';
const config = {
  protocol: 'openai_compatible' as const,
  baseUrl: 'https://api.openai.com/v1',
  credential: CREDENTIAL,
  kind: 'api_key' as const,
  mode: 'cloud' as const,
  quirks: { maxTokensSpelling: 'max_tokens' as const },
};
const FILES = 'https://api.openai.com/v1/files';
const BATCHES = 'https://api.openai.com/v1/batches';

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

function jsonl(lines: readonly unknown[]): HttpResponse {
  return errorResponse(200, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', {
    'content-type': 'application/jsonl',
  });
}

/** A stub implementing the two-resource shape: the upload, then the batch. */
function build(responder: (url: string, init: HttpInit) => HttpResponse | Promise<HttpResponse>) {
  const { client, calls } = recordingClient(responder);
  const adapter = createOpenaiProviderAdapter(config, {
    httpClient: client,
    batch: createOpenAiBatchAdapter,
  });
  return { batch: adapter.batch!, calls };
}

const happyPath = (url: string): HttpResponse => {
  if (url === FILES) return jsonResponse(submit.file);
  if (url === BATCHES) return jsonResponse(submit.response);
  return errorResponse(404, '{}');
};

describe('OpenAI batch adapter — the file plane (task 6.1)', () => {
  it('uploads JSONL as a STREAMED multipart body, then creates the batch against the file id', async () => {
    const { batch, calls } = build(happyPath);
    const out = await batch.submit({ items, model: 'gpt-4o', jobId: 'job-1' });
    expect(calls).toHaveLength(2);

    const upload = calls[0]!;
    expect(upload.url).toBe(FILES);
    expect(upload.init.method).toBe('POST');
    expect(upload.init.headers['Authorization']).toBe(`Bearer ${CREDENTIAL}`);
    const ct = upload.init.headers['Content-Type']!;
    expect(ct).toMatch(/^multipart\/form-data; boundary=----polyrouterBatch[0-9a-f]{32}$/);
    // STREAMED, never a string: a 200 MB batch must not be materialized twice,
    // and nothing is written to local disk (D15).
    expect(typeof upload.init.body).not.toBe('string');
    const body = await drain(upload.init.body);
    const boundary = /boundary=(.+)$/.exec(ct)![1]!;
    expect(body.startsWith(`--${boundary}\r\n`)).toBe(true);
    expect(body).toContain('name="purpose"\r\n\r\nbatch\r\n');
    expect(body).toContain('name="file"; filename="polyrouter-job-1.jsonl"');
    expect(body.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);

    // Each JSONL line is `{custom_id, method, url, body}` with the body in the
    // adapter's own wire shape — pinned canonically, not by string equality.
    const jsonlPart = body.slice(
      body.indexOf('application/jsonl\r\n\r\n') + 'application/jsonl\r\n\r\n'.length,
      body.lastIndexOf(`\r\n--${boundary}--`),
    );
    const lines = jsonlPart
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    lines.forEach((line, i) => {
      const golden = submit.inputLines[i]!;
      expect(line['custom_id']).toBe(golden.custom_id);
      expect(line['method']).toBe('POST');
      expect(line['url']).toBe('/v1/chat/completions');
      expect(canonRequest('openai', line['body'])).toEqual(canonRequest('openai', golden.body));
      expect((line['body'] as { model: string }).model).toBe('gpt-4o');
    });

    const create = calls[1]!;
    expect(create.url).toBe(BATCHES);
    expect(JSON.parse(create.init.body as string)).toEqual(submit.createRequest);
    expect(create.init.headers['Idempotency-Key']).toBe('job-1');
    expect(out).toEqual({
      upstreamId: 'batch_abc123',
      status: 'validating',
      completionWindowMs: 86_400_000,
      // No output expiry was requested, so the deadline is unknown — never invented.
      resultsExpireAt: null,
    });
  });

  it('composes the multipart envelope lazily: one line per pull, nothing accumulated', async () => {
    let produced = 0;
    const lines = (function* (): Generator<string> {
      for (let i = 0; i < 5; i += 1) {
        produced += 1;
        yield `{"i":${String(i)}}\n`;
      }
    })();
    const stream = multipartJsonl('BOUND', 'batch', 'f.jsonl', lines);
    const reader = stream.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('name="purpose"');
    await reader.read();
    // Incremental by construction: two chunks read, at most two lines produced —
    // the envelope is never assembled ahead of the consumer.
    expect(produced).toBeGreaterThan(0);
    expect(produced).toBeLessThan(5);
    await reader.cancel();
  });

  it('publishes the documented limits and declares no custom_id grammar', () => {
    const { batch } = build(happyPath);
    expect(batch.limits).toEqual({
      maxItems: 50_000,
      maxBytes: 200_000_000,
      customIdPattern: null,
      completionWindowMs: 86_400_000,
      textOnly: false,
      // The create carries `metadata.polyrouter_job_id` and the listing echoes it.
      echoesJobId: true,
      cacheLevers: { ttl: false, cacheKey: true },
    });
  });

  it('surfaces a rejected create as a typed error with the credential scrubbed, and never uploads twice', async () => {
    const { batch, calls } = build((url) =>
      url === FILES
        ? jsonResponse(submit.file)
        : errorResponse(rejected.status, JSON.stringify(rejected.body)),
    );
    const err = await batch
      .submit({ items, model: 'gpt-4o', jobId: 'job-1' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe('bad_request');
    expect((err as Error).message).not.toContain(CREDENTIAL);
    expect(calls.filter((c) => c.url === FILES)).toHaveLength(1);
  });

  it('a malformed file response fails before any batch is created', async () => {
    const { batch, calls } = build((url) =>
      url === FILES ? jsonResponse({ object: 'file' }) : jsonResponse(submit.response),
    );
    await expect(batch.submit({ items, model: 'gpt-4o', jobId: 'job-1' })).rejects.toMatchObject({
      kind: 'unavailable',
    });
    expect(calls.map((c) => c.url)).toEqual([FILES]);
  });
});

describe('OpenAI batch adapter — beta header values (add-bridge-cache-policy)', () => {
  it('ignores them: the upload and the create are what they were', async () => {
    const input = { items, model: 'gpt-4o', jobId: 'job-1' };
    const plain = build(happyPath);
    await plain.batch.submit(input);
    const withBeta = build(happyPath);
    await withBeta.batch.submit({ ...input, betaHeaders: ['a', 'b'] });

    expect(withBeta.calls.map((c) => Object.keys(c.init.headers))).toEqual(
      plain.calls.map((c) => Object.keys(c.init.headers)),
    );
    expect(withBeta.calls[1]!.init.headers).toEqual(plain.calls[1]!.init.headers);
    expect(withBeta.calls[1]!.init.body).toBe(plain.calls[1]!.init.body);
    expect(JSON.stringify(withBeta.calls.map((c) => c.init.headers))).not.toMatch(/anthropic/i);
  });
});

describe('OpenAI batch adapter — status, results, list, cancel (task 6.2)', () => {
  it('maps every documented status; anything else is null and never terminal', () => {
    for (const s of OPENAI_BATCH_STATUSES) expect(OPENAI_STATUS_MAP[s]).toBe(s);
    expect(OPENAI_BATCH_STATUSES).toHaveLength(8);
    expect(parseOpenAiBatch({ id: 'b', status: 'paused_for_review' }).status).toBeNull();
    expect(() => parseOpenAiBatch({ object: 'batch' })).toThrow(ProviderError);
  });

  it('reads counts from the batch and reports no retention deadline', async () => {
    const { batch, calls } = build(() => jsonResponse(completed));
    const view = await batch.status('batch_abc123');
    expect(calls[0]!.url).toBe(`${BATCHES}/batch_abc123`);
    expect(view).toEqual({
      status: 'completed',
      counts: { total: 3, completed: 2, failed: 1 },
      resultsExpireAt: null,
    });
  });

  it('settles a partially-failed batch from BOTH files, per item', async () => {
    const { batch, calls } = build((url) => {
      if (url === `${BATCHES}/batch_abc123`) return jsonResponse(completed);
      if (url === `${FILES}/file-out123/content`) return jsonl(results.output);
      if (url === `${FILES}/file-err123/content`) return jsonl(results.errors);
      return errorResponse(404, '{}');
    });
    const outcomes = [];
    for await (const o of batch.results('batch_abc123')) outcomes.push(o);
    expect(calls.map((c) => c.url)).toEqual([
      `${BATCHES}/batch_abc123`,
      `${FILES}/file-out123/content`,
      `${FILES}/file-err123/content`,
    ]);
    expect(outcomes).toHaveLength(3);
    const ok = outcomes[0]!;
    expect(ok).toMatchObject({ customId: 'req-1', ok: true, statusCode: 200 });
    if (ok.ok) {
      expect(ok.response.usage).toEqual({ inputTokens: 12, outputTokens: 9 });
      expect(canonResponse('openai', openaiAdapter.responseOut(ok.response))).toEqual(
        canonResponse('openai', results.output[0]!.response!.body),
      );
    }
    // A non-2xx line in the OUTPUT file is a failed item, classified by status.
    expect(outcomes[1]).toEqual({
      customId: 'req-2',
      ok: false,
      statusCode: 400,
      kind: 'bad_request',
      reportedFailed: true,
    });
    // An ERROR-file line carries a code, not a status — only the code informs the
    // taxonomy, because the message may quote the item.
    expect(outcomes[2]).toEqual({
      customId: 'req-3',
      ok: false,
      statusCode: null,
      kind: 'rate_limit',
      reportedFailed: true,
    });
    expect(JSON.stringify(outcomes)).not.toContain('Rate limit reached');
  });

  describe('failure shapes state whether the provider completed the item (add-batch-cache-pricing, D7)', () => {
    /** One batch whose OUTPUT file holds `output` lines and whose ERROR file holds `errors`. */
    async function outcomesOf(output: readonly unknown[], errors: readonly unknown[] = []) {
      const { batch } = build((url) => {
        if (url === `${BATCHES}/b1`) return jsonResponse(completed);
        if (url === `${FILES}/file-out123/content`) return jsonl(output);
        if (url === `${FILES}/file-err123/content`) return jsonl(errors);
        return errorResponse(404, '{}');
      });
      const out = [];
      for await (const o of batch.results('b1')) out.push(o);
      return out;
    }

    it('a non-2xx output line is a reported failure carrying its status', async () => {
      const [o] = await outcomesOf([
        {
          custom_id: 'x',
          response: { status_code: 400, body: { error: { type: 'invalid_request_error' } } },
          error: null,
        },
      ]);
      expect(o).toEqual({
        customId: 'x',
        ok: false,
        statusCode: 400,
        kind: 'bad_request',
        reportedFailed: true,
      });
    });

    it('an error-file batch_expired line has no status and is a reported failure', async () => {
      const [o] = await outcomesOf(
        [],
        [
          {
            custom_id: 'x',
            response: null,
            error: {
              code: 'batch_expired',
              message: 'This request could not be executed before the batch expired.',
            },
          },
        ],
      );
      expect(o).toEqual({
        customId: 'x',
        ok: false,
        statusCode: null,
        kind: 'upstream_rejected',
        reportedFailed: true,
      });
    });

    it('an error object is a reported failure whatever it carries', async () => {
      const [o] = await outcomesOf([{ custom_id: 'x', error: { message: 'no code at all' } }]);
      expect(o).toEqual({
        customId: 'x',
        ok: false,
        statusCode: null,
        kind: 'upstream_rejected',
        reportedFailed: true,
      });
    });

    it('a 2xx output line whose body does not parse keeps its 2xx status and is NOT a reported failure', async () => {
      const outcomes = await outcomesOf([
        {
          custom_id: 'x',
          response: { status_code: 200, body: { not: 'a completion' } },
          error: null,
        },
        { custom_id: 'y', response: { status_code: 201, body: 'garbage' }, error: null },
      ]);
      expect(outcomes).toEqual([
        {
          customId: 'x',
          ok: false,
          statusCode: 200,
          kind: 'upstream_rejected',
          reportedFailed: false,
        },
        {
          customId: 'y',
          ok: false,
          statusCode: 201,
          kind: 'upstream_rejected',
          reportedFailed: false,
        },
      ]);
    });

    it('a line naming its custom_id with neither a response nor an error is a failure with no status and NOT a reported one', async () => {
      const outcomes = await outcomesOf(
        [{ custom_id: 'x', result: {} }],
        [{ custom_id: 'z', response: null, error: null }],
      );
      expect(outcomes).toEqual([
        {
          customId: 'x',
          ok: false,
          statusCode: null,
          kind: 'upstream_rejected',
          reportedFailed: false,
        },
        {
          customId: 'z',
          ok: false,
          statusCode: null,
          kind: 'upstream_rejected',
          reportedFailed: false,
        },
      ]);
    });

    it('a line without a custom_id is still skipped, and no failed outcome carries usage', async () => {
      const outcomes = await outcomesOf([
        { result: {} },
        { custom_id: 'x', result: {} },
        { custom_id: 'y', response: { status_code: 500, body: {} }, error: null },
      ]);
      expect(outcomes.map((o) => o.customId)).toEqual(['x', 'y']);
      for (const o of outcomes) {
        expect(o.ok).toBe(false);
        expect(o).not.toHaveProperty('response');
        expect(o).not.toHaveProperty('usage');
      }
    });
  });

  it('skips a file the batch does not have, and reads a batch with only failures', async () => {
    const { batch, calls } = build((url) => {
      if (url === `${BATCHES}/b1`) {
        return jsonResponse({
          ...completed,
          output_file_id: null,
          request_counts: { total: 1, completed: 0, failed: 1 },
        });
      }
      if (url === `${FILES}/file-err123/content`) return jsonl(results.errors);
      return errorResponse(404, '{}');
    });
    const outcomes = [];
    for await (const o of batch.results('b1')) outcomes.push(o);
    expect(outcomes.map((o) => o.customId)).toEqual(['req-3']);
    expect(calls.some((c) => c.url.includes('file-out'))).toBe(false);
  });

  it('lists with the job id echoed from metadata — the one upstream reconciliation can match by id', async () => {
    const { batch, calls } = build(() => jsonResponse(list));
    // `created_at` is Unix SECONDS; `total` is the listing's own `request_counts.total`.
    expect(await batch.list()).toEqual([
      {
        upstreamId: 'batch_abc123',
        jobId: 'job-1',
        status: 'in_progress',
        createdAt: new Date(1782097200 * 1000),
        total: 2,
      },
      {
        upstreamId: 'batch_nometa',
        jobId: null,
        status: 'completed',
        createdAt: new Date(1782090000 * 1000),
        total: 1,
      },
      {
        upstreamId: 'batch_novel',
        jobId: 'job-9',
        status: null,
        createdAt: new Date(1782095000 * 1000),
        total: 4,
      },
    ]);
    expect(calls[0]!.url).toBe(`${BATCHES}?limit=100`);
    expect(OPENAI_JOB_ID_KEY).toBe('polyrouter_job_id');
  });

  it('a listing entry that omits or malforms its creation time or total reports null, never zero or a guess', async () => {
    const entry = (id: string, over: Record<string, unknown>): Record<string, unknown> => ({
      id,
      object: 'batch',
      status: 'in_progress',
      created_at: 1782097200,
      request_counts: { total: 1, completed: 0, failed: 0 },
      metadata: null,
      ...over,
    });
    const { batch } = build(() =>
      jsonResponse({
        data: [
          entry('ok', {}),
          entry('no_time', { created_at: undefined }),
          entry('string_time', { created_at: '1782097200' }),
          entry('huge_time', { created_at: 1e30 }),
          entry('no_counts', { request_counts: undefined }),
          entry('no_total', { request_counts: { completed: 0, failed: 0 } }),
          entry('string_total', { request_counts: { total: '1', completed: 0, failed: 0 } }),
        ],
      }),
    );
    const byId = new Map((await batch.list()).map((e) => [e.upstreamId, e]));
    expect(byId.get('ok')).toMatchObject({ createdAt: new Date(1782097200 * 1000), total: 1 });
    for (const id of ['no_time', 'string_time', 'huge_time']) {
      expect(byId.get(id)!.createdAt).toBeNull();
      expect(byId.get(id)!.total).toBe(1);
    }
    for (const id of ['no_counts', 'no_total', 'string_total']) {
      expect(byId.get(id)!.total).toBeNull();
      expect(byId.get(id)!.createdAt).toEqual(new Date(1782097200 * 1000));
    }
  });

  it('cancels through the id route, and a 404 on status/results/cancel is not-found', async () => {
    const { batch, calls } = build((url) =>
      url.endsWith('/cancel')
        ? jsonResponse({ ...completed, status: 'cancelling' })
        : errorResponse(404, '{}'),
    );
    await batch.cancel('batch_abc123');
    expect(calls[0]!.url).toBe(`${BATCHES}/batch_abc123/cancel`);
    expect(calls[0]!.init.method).toBe('POST');
    await expect(batch.status('gone')).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
    await expect(
      (async () => {
        for await (const _ of batch.results('gone')) void _;
      })(),
    ).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
  });
});

/** Every `user-agent` key (any case) on a recorded call's headers. */
const uaOf = (h: Record<string, string>): [string, string][] =>
  Object.entries(h).filter(([k]) => k.toLowerCase() === 'user-agent');

describe('OpenAI batch adapter — User-Agent (outbound-user-agent)', () => {
  it('upload, create, status, results and cancel each carry exactly one polyrouter User-Agent', async () => {
    const { batch, calls } = build((url) => {
      if (url === FILES) return jsonResponse(submit.file);
      if (url === BATCHES) return jsonResponse(submit.response);
      if (url.endsWith('/cancel')) return jsonResponse({ ...completed, status: 'cancelling' });
      if (url === `${FILES}/file-out123/content`) return jsonl(results.output);
      if (url === `${FILES}/file-err123/content`) return jsonl(results.errors);
      return jsonResponse(completed);
    });
    await batch.submit({ items, model: 'gpt-4o', jobId: 'job-1' });
    await batch.status('batch_abc123');
    for await (const o of batch.results('batch_abc123')) void o;
    await batch.cancel('batch_abc123');
    expect(calls.length).toBeGreaterThanOrEqual(6);
    for (const call of calls) {
      expect(uaOf(call.init.headers)).toEqual([['User-Agent', POLYROUTER_USER_AGENT]]);
    }
    // The batch's own headers are unchanged.
    expect(calls[0]!.init.headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(calls[1]!.init.headers['Content-Type']).toBe('application/json');
    expect(calls[1]!.init.headers['Idempotency-Key']).toBe('job-1');
  });
});
