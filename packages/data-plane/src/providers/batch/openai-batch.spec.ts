// add-batch-inference Phase C (tasks 6.1/6.2): golden-file contract tests for the
// OpenAI batch adapter against a stub implementing the FILES + BATCHES shape —
// what polyrouter uploads, that it streams rather than buffering or writing a
// temp file, and how it reads a partially-failed batch back from two files.
import {
  anthropicAdapter,
  canonRequest,
  canonResponse,
  createOpenaiAdapter,
  openaiAdapter,
} from '../../proxy/translate';
import { BatchUpstreamNotFoundError } from '../batch';
import { OPENAI_ADMISSION_PROFILE } from './admission-profiles';
import { POLYROUTER_USER_AGENT } from '@polyrouter/shared/server';
import { CallCancelledError, ProviderError } from '../errors';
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
import fileDelete from './golden/openai/file-delete.json';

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
      admission: OPENAI_ADMISSION_PROFILE,
      // No post-create lag was seen on OpenAI: a not-found on an accepted job is real.
      idVisibilityLagMs: 0,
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

/** The multipart envelope with its random boundary replaced by `B`, so two uploads compare. */
function normalizedUpload(call: { init: HttpInit }, body: string): string {
  const boundary = /boundary=(.+)$/.exec(call.init.headers['Content-Type']!)![1]!;
  return body.split(boundary).join('B');
}

const PURPOSE_PART = '--B\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nbatch\r\n';
const FILE_PART =
  '--B\r\nContent-Disposition: form-data; name="file"; filename="polyrouter-job-1.jsonl"\r\n' +
  'Content-Type: application/jsonl\r\n\r\n';
const EXPIRY_PARTS =
  '--B\r\nContent-Disposition: form-data; name="expires_after[anchor]"\r\n\r\ncreated_at\r\n' +
  '--B\r\nContent-Disposition: form-data; name="expires_after[seconds]"\r\n\r\n172800\r\n';
/** The upload as it was before this change: `purpose`, then the file, nothing between. */
const LEGACY_PREAMBLE = PURPOSE_PART + FILE_PART;
/** The same upload with the expiry: exactly the two documented parts between the two. */
const EXPIRY_PREAMBLE = PURPOSE_PART + EXPIRY_PARTS + FILE_PART;
const CLOSING = '\r\n--B--\r\n';

describe('OpenAI batch adapter — the input file expires (add-batch-admission-limits, D11 layer 1)', () => {
  async function upload(extra: Record<string, unknown>) {
    const { batch, calls } = build(happyPath);
    await batch.submit({ items, model: 'gpt-4o', jobId: 'job-1', ...extra });
    const body = normalizedUpload(calls[0]!, await drain(calls[0]!.init.body));
    return { body, calls };
  }

  it('carries the creation-anchored expiry between purpose and the file, JSONL unchanged', async () => {
    const plain = await upload({});
    const withExpiry = await upload({ inputExpiresAfterS: 172_800 });

    const jsonlOf = (body: string, preamble: string): string => {
      expect(body.startsWith(preamble)).toBe(true);
      expect(body.endsWith(CLOSING)).toBe(true);
      return body.slice(preamble.length, body.length - CLOSING.length);
    };
    // Exactly the two documented parts, in this order, after `purpose` and before the file.
    const lines = jsonlOf(withExpiry.body, EXPIRY_PREAMBLE);
    expect(lines).toBe(jsonlOf(plain.body, LEGACY_PREAMBLE));
    expect(lines.trim().split('\n')).toHaveLength(2);

    // The create is untouched: no output expiry, nothing the golden request does not hold.
    const create = JSON.parse(withExpiry.calls[1]!.init.body as string) as Record<string, unknown>;
    expect(create).toEqual(submit.createRequest);
    expect(create).not.toHaveProperty('output_expires_after');
  });

  it('with the number absent the upload is the bytes sent before this change', async () => {
    const { body } = await upload({});
    // The literal envelope, not a comparison against a second run of the same code.
    expect(body.startsWith(LEGACY_PREAMBLE)).toBe(true);
    expect(body.endsWith(CLOSING)).toBe(true);
    expect(body).not.toContain('expires_after');
    const jsonlPart = body.slice(LEGACY_PREAMBLE.length, body.length - CLOSING.length);
    const parsed = jsonlPart
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.map((l) => l['custom_id'])).toEqual(['req-1', 'req-2']);
    // The other three members change no upload byte either.
    const others = await upload({
      outputExpiresAfterS: 172_800,
      rejectedDeleteTimeoutMs: 5_000,
      onInputDeleteFailure: (): void => undefined,
    });
    expect(others.body).toBe(body);
  });

  it('writes the seconds it was given, as a decimal string', async () => {
    const { body } = await upload({ inputExpiresAfterS: 3_600 });
    expect(body).toContain('name="expires_after[anchor]"\r\n\r\ncreated_at\r\n');
    expect(body).toContain('name="expires_after[seconds]"\r\n\r\n3600\r\n');
  });

  it('composes extra parts lazily and leaves the call without them as it was', async () => {
    const read = async (
      parts: readonly (readonly [string, string])[] | undefined,
    ): Promise<string> => {
      const stream =
        parts === undefined
          ? multipartJsonl('B', 'batch', 'f.jsonl', ['{"i":1}\n'])
          : multipartJsonl('B', 'batch', 'f.jsonl', ['{"i":1}\n'], parts);
      return drain(stream);
    };
    expect(await read(undefined)).toBe(await read([]));
    expect(await read([['k', 'v']])).toContain(
      'name="purpose"\r\n\r\nbatch\r\n--B\r\nContent-Disposition: form-data; name="k"\r\n\r\nv\r\n--B\r\nContent-Disposition: form-data; name="file"',
    );
  });
});

describe('OpenAI batch adapter — the output file expires (add-batch-admission-limits, D12)', () => {
  async function create(extra: Record<string, unknown>) {
    const { batch, calls } = build(happyPath);
    const out = await batch.submit({ items, model: 'gpt-4o', jobId: 'job-1', ...extra });
    return { out, createBody: calls[1]!.init.body as string, calls };
  }

  it('carries the creation-anchored output expiry and changes nothing else', async () => {
    const { out, createBody } = await create({ outputExpiresAfterS: 172_800 });
    expect(JSON.parse(createBody)).toEqual({
      ...submit.createRequest,
      output_expires_after: { anchor: 'created_at', seconds: 172_800 },
    });
    expect(out.resultsExpireAt).toBeNull();
  });

  it('without the number the create body is byte-identical to the one sent before', async () => {
    const plain = await create({});
    expect(plain.createBody).toBe(JSON.stringify(submit.createRequest));
    // The input expiry belongs to the upload and never leaks onto the create, nor the reverse.
    const inputOnly = await create({ inputExpiresAfterS: 172_800 });
    expect(inputOnly.createBody).toBe(plain.createBody);
    const withHooks = await create({
      rejectedDeleteTimeoutMs: 5_000,
      onInputDeleteFailure: (): void => undefined,
    });
    expect(withHooks.createBody).toBe(plain.createBody);
    expect(plain.out.resultsExpireAt).toBeNull();
    expect(inputOnly.out.resultsExpireAt).toBeNull();
  });

  it('writes the seconds it was given and leaves the upload without an expiry', async () => {
    const { createBody, calls } = await create({ outputExpiresAfterS: 3_600 });
    expect(JSON.parse(createBody)).toMatchObject({
      output_expires_after: { anchor: 'created_at', seconds: 3_600 },
    });
    expect(normalizedUpload(calls[0]!, await drain(calls[0]!.init.body))).not.toContain(
      'expires_after',
    );
  });
});

describe('OpenAI batch adapter — a rejected create deletes its upload (add-batch-admission-limits, D11 layer 2)', () => {
  const DELETE_URL = `${FILES}/file-abc123`;
  const input = { items, model: 'gpt-4o', jobId: 'job-1' };
  const deletesOf = (calls: readonly { init: HttpInit }[]) =>
    calls.filter((c) => c.init.method === 'DELETE');

  /** Upload succeeds, the create is refused with `status`, the delete answers as told. */
  function refusing(
    status: number,
    deleteAnswer: () => HttpResponse | Promise<HttpResponse> = () => jsonResponse(fileDelete),
  ): (url: string, init: HttpInit) => HttpResponse | Promise<HttpResponse> {
    return (url, init) => {
      if (init.method === 'DELETE') return deleteAnswer();
      if (url === FILES) return jsonResponse(submit.file);
      if (url === BATCHES) return errorResponse(status, JSON.stringify(rejected.body));
      return errorResponse(404, '{}');
    };
  }

  /** A transport that settles only when its call is aborted, as a real socket would. */
  const hangsUntilAborted = (init: HttpInit): Promise<HttpResponse> =>
    new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('socket aborted')), {
        once: true,
      });
    });

  it.each([
    [429, 'rate_limit'],
    [400, 'bad_request'],
    [500, 'unavailable'],
  ])(
    'a %i on the create deletes the uploaded file once and rethrows the original error',
    async (status, kind) => {
      const { batch, calls } = build(refusing(status));
      const err = await batch
        .submit({ ...input, rejectedDeleteTimeoutMs: 5_000 })
        .catch((e: unknown) => e);

      expect(calls.map((c) => [c.init.method, c.url])).toEqual([
        ['POST', FILES],
        ['POST', BATCHES],
        ['DELETE', DELETE_URL],
      ]);
      // The delete goes through the same transport: the credential and the one User-Agent.
      expect(calls[2]!.init.headers['Authorization']).toBe(`Bearer ${CREDENTIAL}`);
      expect(uaOf(calls[2]!.init.headers)).toEqual([['User-Agent', POLYROUTER_USER_AGENT]]);
      expect(calls[2]!.init.body).toBeUndefined();
      // The ORIGINAL error: its kind and status are the create's, and it is what a caller
      // that sets no bound would have been given.
      expect(err).toBeInstanceOf(ProviderError);
      expect(err).toMatchObject({ kind, status });
      const unbounded = build(refusing(status));
      const original = await unbounded.batch.submit(input).catch((e: unknown) => e);
      expect((err as Error).message).toBe((original as Error).message);
      expect((err as Error).message).not.toContain(CREDENTIAL);
    },
  );

  it('a create that ended without an answer deletes nothing: the batch may exist', async () => {
    // A socket fault.
    const socket = build((url, init) => {
      if (url === FILES) return jsonResponse(submit.file);
      if (init.method === 'DELETE') return jsonResponse(fileDelete);
      return Promise.reject(new Error('socket hang up'));
    });
    const socketErr = await socket.batch
      .submit({ ...input, rejectedDeleteTimeoutMs: 5_000 })
      .catch((e: unknown) => e);
    expect(socketErr).toMatchObject({ kind: 'unavailable' });
    expect(deletesOf(socket.calls)).toHaveLength(0);

    // A first-byte timeout, through the real transport timer.
    const { client, calls } = recordingClient((url, init) =>
      url === FILES ? jsonResponse(submit.file) : hangsUntilAborted(init),
    );
    const slow = createOpenaiProviderAdapter(
      { ...config, firstByteTimeoutMs: 20 },
      { httpClient: client, batch: createOpenAiBatchAdapter },
    ).batch!;
    const timeoutErr = await slow
      .submit({ ...input, rejectedDeleteTimeoutMs: 5_000 })
      .catch((e: unknown) => e);
    expect(timeoutErr).toMatchObject({
      kind: 'unavailable',
      message: 'provider first-byte timeout',
    });
    expect(deletesOf(calls)).toHaveLength(0);

    // A caller abort during the create.
    const controller = new AbortController();
    const aborted = recordingClient((url, init) => {
      if (url === FILES) return jsonResponse(submit.file);
      queueMicrotask(() => controller.abort());
      return hangsUntilAborted(init);
    });
    const abortAdapter = createOpenaiProviderAdapter(config, {
      httpClient: aborted.client,
      batch: createOpenAiBatchAdapter,
    }).batch!;
    const abortErr = await abortAdapter
      .submit({ ...input, rejectedDeleteTimeoutMs: 5_000 }, { signal: controller.signal })
      .catch((e: unknown) => e);
    expect(abortErr).toBeInstanceOf(CallCancelledError);
    expect(deletesOf(aborted.calls)).toHaveLength(0);
  });

  it('a failed upload, and one that returns no file id, have nothing to delete', async () => {
    const failed = build((url, init) =>
      init.method === 'DELETE' || url !== FILES
        ? jsonResponse(fileDelete)
        : errorResponse(500, '{}'),
    );
    const failedErr = await failed.batch
      .submit({ ...input, rejectedDeleteTimeoutMs: 5_000 })
      .catch((e: unknown) => e);
    expect(failedErr).toMatchObject({ kind: 'unavailable', status: 500 });
    expect(failed.calls.map((c) => c.url)).toEqual([FILES]);

    const idless = build((url) =>
      url === FILES ? jsonResponse({ object: 'file' }) : jsonResponse(fileDelete),
    );
    const idlessErr = await idless.batch
      .submit({ ...input, rejectedDeleteTimeoutMs: 5_000 })
      .catch((e: unknown) => e);
    expect(idlessErr).toMatchObject({
      kind: 'unavailable',
      message: expect.stringContaining('malformed'),
    });
    expect(idless.calls.map((c) => c.url)).toEqual([FILES]);
  });

  it('a delete that fails changes nothing and is reported once, by class only', async () => {
    const failures: string[] = [];
    const { batch, calls } = build(
      refusing(429, () => errorResponse(500, 'file-abc123 quota body sk-proj-SECRET')),
    );
    const err = await batch
      .submit({
        ...input,
        rejectedDeleteTimeoutMs: 5_000,
        onInputDeleteFailure: (c) => failures.push(c),
      })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'rate_limit', status: 429 });
    expect(deletesOf(calls)).toHaveLength(1);
    expect(failures).toEqual(['ProviderError']);
  });

  it('a delete answered 404 is not a failure: the file is already gone', async () => {
    const failures: string[] = [];
    const { batch } = build(refusing(400, () => errorResponse(404, '{}')));
    const err = await batch
      .submit({
        ...input,
        rejectedDeleteTimeoutMs: 5_000,
        onInputDeleteFailure: (c) => failures.push(c),
      })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'bad_request', status: 400 });
    expect(failures).toEqual([]);
  });

  it('a hook that throws cannot replace the original error', async () => {
    const { batch } = build(refusing(400, () => errorResponse(500, '{}')));
    const err = await batch
      .submit({
        ...input,
        rejectedDeleteTimeoutMs: 5_000,
        onInputDeleteFailure: () => {
          throw new Error('logger down');
        },
      })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'bad_request', status: 400 });
  });

  it('a delete that never answers is abandoned at the bound, even if the transport ignores the signal', async () => {
    jest.useFakeTimers();
    try {
      const failures: string[] = [];
      // Never settles, whatever the signal does: only the adapter's own race can end it.
      const { batch, calls } = build(
        refusing(400, () => new Promise<HttpResponse>(() => undefined)),
      );
      let settled = false;
      const outcome = batch
        .submit({
          ...input,
          rejectedDeleteTimeoutMs: 5_000,
          onInputDeleteFailure: (c) => failures.push(c),
        })
        .catch((e: unknown) => e)
        .finally(() => {
          settled = true;
        });

      await jest.advanceTimersByTimeAsync(4_999);
      expect(deletesOf(calls)).toHaveLength(1);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(await outcome).toMatchObject({ kind: 'bad_request', status: 400 });
      expect(failures).toEqual(['InputDeleteTimeoutError']);
      expect(settled).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('sets no bound, deletes nothing', async () => {
    const { batch, calls } = build(refusing(400));
    const err = await batch
      .submit({ ...input, onInputDeleteFailure: () => undefined })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'bad_request', status: 400 });
    expect(deletesOf(calls)).toHaveLength(0);
  });

  it('deletes the id the upload returned, path-encoded', async () => {
    const { batch, calls } = build((url, init) => {
      if (init.method === 'DELETE') return jsonResponse(fileDelete);
      if (url === FILES) return jsonResponse({ ...submit.file, id: 'file-../batches/x y' });
      return errorResponse(400, JSON.stringify(rejected.body));
    });
    await batch.submit({ ...input, rejectedDeleteTimeoutMs: 5_000 }).catch(() => undefined);
    const del = deletesOf(calls);
    expect(del).toHaveLength(1);
    expect(calls.find((c) => c.init.method === 'DELETE')!.url).toBe(
      `${FILES}/file-..%2Fbatches%2Fx%20y`,
    );
  });
});

describe('OpenAI batch adapter — deleteInput (add-batch-admission-limits, D11 layer 3)', () => {
  const BATCH_URL = `${BATCHES}/batch_abc123`;
  const DELETE_URL = `${FILES}/file-abc123`;
  const BODY_TEXT = 'No such file file-abc123 sk-proj-SECRET and the prompt text';

  /** The batch reads as `completed`; the file answers the delete as told. */
  function reading(
    deleteAnswer: () => HttpResponse = () => jsonResponse(fileDelete),
    batchObject: unknown = completed,
  ): (url: string, init: HttpInit) => HttpResponse {
    return (url, init) => {
      if (init.method === 'DELETE') return deleteAnswer();
      if (url === BATCH_URL) return jsonResponse(batchObject);
      return errorResponse(404, '{}');
    };
  }

  it('reads the input file id from the batch, then deletes that file once', async () => {
    const { batch, calls } = build(reading());
    expect(typeof batch.deleteInput).toBe('function');
    expect(await batch.deleteInput!('batch_abc123')).toBe('deleted');
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ['GET', BATCH_URL],
      ['DELETE', DELETE_URL],
    ]);
    for (const call of calls) {
      expect(call.init.headers['Authorization']).toBe(`Bearer ${CREDENTIAL}`);
      expect(uaOf(call.init.headers)).toEqual([['User-Agent', POLYROUTER_USER_AGENT]]);
    }
    expect(calls[1]!.init.body).toBeUndefined();
  });

  it('reads a missing file or batch as already gone, and a batch without an input file as nothing to delete', async () => {
    for (const status of [404, 410]) {
      const { batch, calls } = build(reading(() => errorResponse(status, '{}')));
      expect(await batch.deleteInput!('batch_abc123')).toBe('already_gone');
      expect(calls).toHaveLength(2);
    }
    // The batch itself is gone: no delete is attempted.
    const missing = build(() => errorResponse(404, '{}'));
    expect(await missing.batch.deleteInput!('batch_abc123')).toBe('already_gone');
    expect(missing.calls).toHaveLength(1);
    // The batch object names no input file (or a malformed one): there is nothing to delete.
    for (const input_file_id of [undefined, null, '', 7]) {
      const bare = build(reading(undefined, { ...completed, input_file_id }));
      expect(await bare.batch.deleteInput!('batch_abc123')).toBe('already_gone');
      expect(bare.calls.map((c) => c.init.method)).toEqual(['GET']);
    }
  });

  it('path-encodes a returned id, so it can reach no other route', async () => {
    const hostile = '../batches/b_1';
    const { batch, calls } = build(reading(undefined, { ...completed, input_file_id: hostile }));
    expect(await batch.deleteInput!('batch_abc123')).toBe('deleted');
    // One read of the batch, then ONE request: a DELETE directly under /files/.
    expect(calls).toHaveLength(2);
    const del = calls[1]!;
    expect(del.init.method).toBe('DELETE');
    expect(del.url).toBe(`${FILES}/..%2Fbatches%2Fb_1`);
    const path = new URL(del.url).pathname;
    expect(path.startsWith('/v1/files/')).toBe(true);
    expect(path.slice('/v1/files/'.length)).not.toContain('/');
  });

  it.each([
    [500, 'unavailable'],
    [429, 'rate_limit'],
    [400, 'bad_request'],
  ])(
    'a %i on the delete is a typed error with nothing of the answer on it',
    async (status, kind) => {
      const { batch } = build(
        reading(() =>
          errorResponse(status, JSON.stringify({ error: { message: BODY_TEXT, type: 'x' } })),
        ),
      );
      const err = await batch.deleteInput!('batch_abc123').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err).toMatchObject({ kind, status });
      const e = err as ProviderError;
      for (const secret of [CREDENTIAL, 'file-abc123', 'prompt text', 'No such file']) {
        expect(e.message).not.toContain(secret);
      }
      expect(e.providerMessage).toBeUndefined();
      expect(e.markers).toBeUndefined();
    },
  );

  it('a failing batch read is the same bare typed error', async () => {
    const { batch, calls } = build(() => errorResponse(500, BODY_TEXT));
    const err = await batch.deleteInput!('batch_abc123').catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'unavailable', status: 500 });
    expect((err as Error).message).not.toContain('sk-proj-SECRET');
    expect(calls).toHaveLength(1);
  });

  it('a caller abort passes through as itself, with no call made', async () => {
    const { batch, calls } = build(reading());
    const controller = new AbortController();
    controller.abort();
    await expect(
      batch.deleteInput!('batch_abc123', { signal: controller.signal }),
    ).rejects.toBeInstanceOf(CallCancelledError);
    expect(calls).toHaveLength(0);
  });

  it('never requests an output or error file, and never falls back to one', async () => {
    const withIt = build(reading());
    await withIt.batch.deleteInput!('batch_abc123');
    // Without an input file id, the output and error ids on the object are not substitutes.
    const without = build(reading(undefined, { ...completed, input_file_id: null }));
    await without.batch.deleteInput!('batch_abc123');
    for (const call of [...withIt.calls, ...without.calls]) {
      expect(call.url).not.toMatch(/file-out123|file-err123/);
    }
    expect(without.calls.map((c) => c.init.method)).toEqual(['GET']);
  });

  it('keeps the seam’s documented limits as they were', () => {
    expect(build(happyPath).batch.limits).toEqual({
      maxItems: 50_000,
      maxBytes: 200_000_000,
      customIdPattern: null,
      completionWindowMs: 86_400_000,
      textOnly: false,
      echoesJobId: true,
      cacheLevers: { ttl: false, cacheKey: true },
      admission: OPENAI_ADMISSION_PROFILE,
      // No post-create lag was seen on OpenAI: a not-found on an accepted job is real.
      idVisibilityLagMs: 0,
    });
  });

  it('parses the input file id from the batch object', () => {
    expect(parseOpenAiBatch(completed).inputFileId).toBe('file-abc123');
    expect(parseOpenAiBatch({ id: 'b' }).inputFileId).toBeNull();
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
    // The cancel route's own 404 is not-found too (the assertion this spec lacked).
    const { batch: b2 } = build(() => errorResponse(404, '{}'));
    await expect(b2.cancel('gone')).rejects.toBeInstanceOf(BatchUpstreamNotFoundError);
  });

  it('a cancel 403 is a plain `permission` provider error: only OpenRouter reports a refusal (fix-openrouter-batch-visibility-lag D6)', async () => {
    const { batch } = build(() => errorResponse(403, '{"error":{"message":"nope"}}'));
    const err = await batch.cancel('batch_abc123').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: 'permission', status: 403 });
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

describe('OpenAI batch adapter — a system message inside the conversation (BR-8)', () => {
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
    const { batch, calls } = build(happyPath);
    await batch.submit({
      items: [{ customId: 'req-1', request }],
      model: 'gpt-4o',
      jobId: 'job-1',
    });
    const upload = normalizedUpload(calls[0]!, await drain(calls[0]!.init.body));
    const line = JSON.parse(
      upload.slice(LEGACY_PREAMBLE.length, upload.length - CLOSING.length).trim(),
    ) as { body: { messages: unknown[] } };
    // The item's messages are the synchronous serialization of the same request...
    const sync = createOpenaiAdapter(config.quirks).requestOut({ ...request, model: 'gpt-4o' }) as {
      messages: unknown[];
    };
    expect(line.body.messages).toEqual(sync.messages);
    // ...stated literally too: a system message in each place, no user turn standing in.
    expect(line.body.messages).toEqual([
      { role: 'system', content: 'You are a code reviewer.' },
      { role: 'user', content: 'Review the diff.' },
      { role: 'system', content: 'The working tree is clean.' },
      { role: 'assistant', content: 'Which diff?' },
      { role: 'user', content: 'The last one.' },
      { role: 'system', content: 'Be brief.' },
    ]);
    expect(JSON.stringify(line.body)).not.toContain('cache_control');
  });
});
