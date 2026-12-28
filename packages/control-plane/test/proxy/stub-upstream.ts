// A local stub upstream speaking OpenAI + Anthropic wire (JSON + SSE), used by
// the proxy e2e. Behavior is switched by the (retargeted) model name so tests
// can drive error modes: `*miderror*` fails after a token, `*firsterror*` fails
// as the first event. Bound to 127.0.0.1 so a `local` provider passes the SSRF
// gate under MODE=selfhosted.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export interface StubRequestRecord {
  /** The HTTP method (add-batch-admission-limits: a delete is told from a read by it). */
  method: string;
  path: string;
  auth: string | undefined;
  xApiKey: string | undefined;
  /** The `User-Agent` header the upstream received (add-honest-user-agent). */
  userAgent: string | undefined;
  /** The names of the `x-polyrouter-*` headers the upstream received (add-request-id-echo-and-
   * tag: none may be forwarded). */
  polyrouterHeaders: string[];
  /** How many raw `user-agent` header lines arrived, in any case. Node folds
   * duplicates of this header away in `req.headers`, so only `rawHeaders` can
   * prove "exactly one". */
  userAgentCount: number;
  /** Every `anthropic-beta` header line received, in order, read from `rawHeaders` so a
   * duplicate cannot be folded away (add-bridge-cache-policy); absent when none arrived. */
  anthropicBeta?: string[];
  /** The parsed JSON body of a chat request (path ending in `/chat/completions`
   * or `/messages`); absent for every other path and for an unparseable body
   * (fix-tool-schema-null-keywords: proves what the proxy sent upstream). */
  body?: unknown;
  /** Settles when this request/response pair is torn down — the response ended
   * normally OR the proxy aborted the upstream call (stream-lifecycle e2e). */
  closed: Promise<void>;
  /** Set by the `*stallhdr*` model once its 200 headers are on the wire
   * (keep-cheap-leg-attempt-trail: proves the after-headers deadline case). */
  headersFlushed?: boolean;
}

export interface StubUpstream {
  readonly url: string;
  readonly requests: StubRequestRecord[];
  /** The stub's batch jobs by upstream id (add-batch-inference e2e). */
  readonly batches: Map<string, StubBatch>;
  /** The batch creates parked by a `*createhold*` model (add-batch-bridge): `count()` of them
   * are waiting, `release()` lets every parked create answer. The job already EXISTS upstream
   * while its create is parked, as it does for a slow real create. */
  readonly heldCreates: { count(): number; release(): void };
  /** The OpenAI file plane's upload, create and delete faults and records
   * (add-batch-admission-limits). Everything below is additive: with none of it set the stub
   * answers exactly as before, so no other suite is affected. */
  /** How the next `DELETE /oai/files/:id` is answered; `hang` parks the answer until
   * `heldDeletes.release()` (a provider whose delete never returns). */
  fileDelete: StubFileDeleteMode;
  /** Every `DELETE /oai/files/:id` the stub received, in order, with how it was answered. */
  readonly fileDeletes: StubFileDelete[];
  /** The deletes parked by `fileDelete = 'hang'`: `count()` are waiting, `release()` answers each. */
  readonly heldDeletes: { count(): number; release(): void };
  /** Every successful `POST /oai/files` upload: its text parts, in order, and its file name. */
  readonly uploads: StubOpenAiUpload[];
  /** Every batch create (any of the three shapes), as the stub parsed it, whatever its answer was. */
  readonly creates: StubBatchCreate[];
  /** True: `POST /oai/files` answers `500` and stores nothing. */
  uploadFail: boolean;
  /** Makes `GET /oai/batches/:id` (the status read, and the read a delete starts with) answer a
   * fault instead: a status code, `'malformed'` (a 200 that is no batch) or `'hang'` (no answer). */
  statusFault: StubFault;
  /** The same for the status read of the Anthropic and OpenRouter shapes
   * (`GET /v1/messages/batches/:id`, `GET /api/beta/batches/:id`): the OpenAI knob above never
   * reaches them (add-batch-admission-limits task 10.2). Null is none, and nothing else changes. */
  batchStatusFault: StubFault;
  /** OpenRouter shape only (fix-openrouter-batch-visibility-lag): a batch created while this is
   * above 0 is invisible by id for that many ms after its create, every lookup answering the
   * probed `404`, then visible as normal (a real OpenRouter did this for about four seconds).
   * The OpenAI and Anthropic shapes never read it. Default 0: no delay, nothing else changes. */
  visibleAfterMs: number;
  /** OpenRouter shape only: true makes `POST /api/beta/batches/:id/cancel` answer the probed
   * `403 Batch cancellation is not enabled for this organization`, BEFORE the by-id existence
   * check as the probe observed, leaving the batch untouched. Every cancel, refused or not, is
   * already in `requests` (method POST, path ending `/cancel`). Default false. */
  cancelRefused: boolean;
  /** The same, for `GET /oai/files/:id/content` (the results read). */
  resultsFault: StubFault;
  /** The same, for `POST /oai/batches/:id/cancel`. */
  cancelFault: StubFault;
  /** The same, for `GET /oai/batches` (the listing a lost submission is reconciled by). */
  listFault: StubFault;
  /** When set, every OpenAI batch object names this as its input file, instead of the file its
   * create referenced: a provider returning a hostile id (`../batches/b_1`). */
  hostileInputFileId: string | null;
  /** SSE frames fully handed to the socket by the `bigframes` model. The writer
   * is drain-aware (awaits `res.write() === false` → `'drain'`), so this counter
   * is a sound observable of end-to-end backpressure: it stalls when the proxy
   * stops pulling because ITS client stopped reading. */
  /** Result JSONL lines fully handed to the socket by a batch whose upstream id
   * contains `bigresults`. Written drain-aware, so this counter stalls when the
   * proxy stops pulling because ITS client stopped reading. */
  resultLinesSent(): number;
  framesSent(): number;
  close(): Promise<void>;
}

/** How the stub answers an OpenAI file delete. */
export type StubFileDeleteMode = 'ok' | 'gone' | 'fail' | 'hang';

/** A fault one OpenAI batch route answers instead of its own answer: an HTTP status, a 200 that
 * is not a batch object, or no answer at all; null is none. */
export type StubFault = number | 'malformed' | 'hang' | null;

/** One OpenAI file delete the stub received. */
export interface StubFileDelete {
  /** The id the path carried, decoded: a hostile id arrives here as the provider sent it. */
  id: string;
  /** The request path as it arrived on the wire, never decoded. */
  rawPath: string;
  /** How it was answered (`hang` is the mode it was parked under, answered `ok` once released). */
  mode: StubFileDeleteMode;
}

/** One successful OpenAI file upload, as the stub read its multipart body. */
export interface StubOpenAiUpload {
  /** The file id the stub answered. */
  fileId: string;
  /** The name of every part of the form, in the order it was sent (the file part last). */
  partNames: string[];
  /** The text parts' values by name, e.g. `purpose` and `expires_after[seconds]`. */
  fields: Record<string, string>;
  /** The file part's filename, `polyrouter-<jobId>.jsonl`, which names the job it belongs to. */
  filename: string | null;
}

/** One batch create the stub received, of whichever shape. */
export interface StubBatchCreate {
  /** The route's shape: OpenAI's file plane, OpenRouter's or Anthropic's inline array. */
  shape: 'openai' | 'openrouter' | 'anthropic';
  /** The parsed JSON body. OpenAI's: `input_file_id`, `endpoint`, `metadata`, any
   * `output_expires_after`. */
  body: Record<string, unknown>;
  /** The body as it was sent, so a test can compare bytes and key order. */
  raw: string;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

const sse = (res: ServerResponse): void => {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
};

function openaiJson(res: ServerResponse, model: string): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  // `*empty*` → an empty answer (a cascade quality failure → escalate, #14).
  const content = model.includes('empty') ? '' : 'Hello from stub';
  // `*lenstop*` → a token-cap truncation (finish_reason 'length') — the 0.5
  // quality grade (harden-cascade-quality-gate).
  const finish = model.includes('lenstop') ? 'length' : 'stop';
  // `*toolcall*` (add-responses-endpoint) → one function call instead of text.
  const message = model.includes('toolcall')
    ? {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_stub_2',
            type: 'function',
            function: { name: 'lookup', arguments: '{"q":"b"}' },
          },
        ],
      }
    : { role: 'assistant', content };
  res.end(
    JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      created: 1,
      model,
      choices: [
        { index: 0, message, finish_reason: model.includes('toolcall') ? 'tool_calls' : finish },
      ],
      usage: {
        prompt_tokens: 3,
        completion_tokens: 2,
        total_tokens: 5,
        ...(model.includes('reasonusage')
          ? { completion_tokens_details: { reasoning_tokens: 1 } }
          : {}),
      },
    }),
  );
}

/** `*cached*` (stop-pricing-subscriptions task 1.5) → an Anthropic usage that carries cache reads and
 * writes with the 1-hour split (4000 read; 248 written, 100 of them 1-hour), the shape under which a
 * plan row must cost 0 and never NULL. Every other model reports the plain pair. */
function anthropicCacheUsage(model: string): Record<string, unknown> {
  return model.includes('cached')
    ? {
        cache_read_input_tokens: 4000,
        cache_creation_input_tokens: 248,
        cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 },
      }
    : {};
}

function anthropicJson(res: ServerResponse, model: string): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'msg_stub',
      type: 'message',
      role: 'assistant',
      model,
      // `*toolcall*` (add-responses-endpoint) → one tool_use block instead of text.
      content: model.includes('toolcall')
        ? [{ type: 'tool_use', id: 'toolu_stub_2', name: 'lookup', input: { q: 'b' } }]
        : [{ type: 'text', text: 'Hello from stub' }],
      stop_reason: model.includes('toolcall') ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 3, output_tokens: 2, ...anthropicCacheUsage(model) },
    }),
  );
}

function anthropicStream(res: ServerResponse, model: string): void {
  sse(res);
  const frame = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  if (model.includes('firsterror')) {
    frame('error', { type: 'error', error: { type: 'overloaded_error', message: 'SECRET first' } });
    res.end();
    return;
  }
  frame('message_start', {
    type: 'message_start',
    message: {
      id: 'msg_stub',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      usage: { input_tokens: 3, output_tokens: 0, ...anthropicCacheUsage(model) },
    },
  });
  frame('content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  });
  frame('content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'Hello' },
  });
  if (model.includes('miderror')) {
    frame('error', { type: 'error', error: { type: 'overloaded_error', message: 'SECRET mid' } });
    res.end();
    return;
  }
  frame('content_block_stop', { type: 'content_block_stop', index: 0 });
  frame('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 2 },
  });
  frame('message_stop', { type: 'message_stop' });
  res.end();
}

function openaiStream(res: ServerResponse, model: string): void {
  sse(res);
  const chunk = (choices: unknown[]): void => {
    res.write(
      `data: ${JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', created: 1, model, choices })}\n\n`,
    );
  };
  // `*noout*` (zero-cost-unbilled-errors) → a 200 stream that ends with NO output at all:
  // a pre-commit failure with no upstream status that the provider may have worked on.
  if (model.includes('noout')) {
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  chunk([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]);
  chunk([{ index: 0, delta: { content: 'Hello' }, finish_reason: null }]);
  if (model.includes('miderror')) {
    res.write(
      `data: ${JSON.stringify({ error: { message: 'SECRET mid', type: 'server_error' } })}\n\n`,
    );
    res.end();
    return;
  }
  // `*neverend*` → commit (role + one token) then hold the stream open forever;
  // only an upstream abort (drain deadline, client disconnect) ends it.
  if (model.includes('neverend')) return;
  // `*thinkgap*` (add-stream-keepalive) → commit (role + one token), then ~700ms of
  // reasoning-only chunks the translator DROPS (the client-facing stream goes silent,
  // exactly as a thinking model's does), then the answer and the terminator.
  if (model.includes('thinkgap')) {
    let n = 0;
    const think = setInterval(() => {
      if (res.writableEnded || res.destroyed) return clearInterval(think);
      chunk([{ index: 0, delta: { reasoning_content: 'hmm' }, finish_reason: null }]);
      n += 1;
      if (n >= 7) {
        clearInterval(think);
        chunk([{ index: 0, delta: { content: ' done' }, finish_reason: null }]);
        chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }, 100);
    return;
  }
  // `*slowtail*` → commit immediately, then finish after a delay — an
  // "in-flight" stream the lifecycle e2e can drain/disconnect deterministically.
  if (model.includes('slowtail')) {
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      chunk([{ index: 0, delta: { content: ' tail' }, finish_reason: null }]);
      chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]);
      res.write('data: [DONE]\n\n');
      res.end();
    }, 400);
    return;
  }
  chunk([{ index: 0, delta: {}, finish_reason: model.includes('lenstop') ? 'length' : 'stop' }]);
  // `*withusage*` (add-responses-endpoint) → the trailing usage-only chunk.
  if (model.includes('withusage')) {
    res.write(
      `data: ${JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', created: 1, model, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, ...(model.includes('reasonusage') ? { completion_tokens_details: { reasoning_tokens: 1 } } : {}) } })}\n\n`,
    );
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

/** `*bigframes*` → many large SSE frames, written drain-aware so `onFrame`
 * fires only when a frame has genuinely left for the socket (not parked in an
 * unbounded local buffer). Each content marker is `<i>:<64KiB pad>` so the
 * client can assert complete, ordered delivery. */
const BIG_FRAME_PAD = 'x'.repeat(64 * 1024);
const MiB = 1024 * 1024;

/** The most a host's TCP stack can autotune ONE connection's send and receive
 * buffers to, in bytes, or null when it cannot be read: Linux `tcp_wmem`/`tcp_rmem`
 * maxima from /proc; macOS `autosndbufmax`/`autorcvbufmax` from sysctl. */
function tcpAutotuneCeilings(): { send: number; recv: number } | null {
  const third = (file: string): number => Number(readFileSync(file, 'utf8').trim().split(/\s+/)[2]);
  try {
    if (process.platform === 'linux') {
      return {
        send: third('/proc/sys/net/ipv4/tcp_wmem'),
        recv: third('/proc/sys/net/ipv4/tcp_rmem'),
      };
    }
    if (process.platform === 'darwin') {
      const [send, recv] = execFileSync(
        'sysctl',
        ['-n', 'net.inet.tcp.autosndbufmax', 'net.inet.tcp.autorcvbufmax'],
        { encoding: 'utf8' },
      )
        .trim()
        .split(/\s+/)
        .map(Number);
      return { send: send!, recv: recv! };
    }
  } catch {
    // Unreadable: fall through to the fixed count.
  }
  return null;
}

/** Enough frames that the stream CANNOT fit in every buffer between the stub and a
 * paused client, so "the stub stalled mid-stream" proves backpressure on any host.
 * The chain holds two TCP connections (stub→proxy, proxy→client), each able to
 * autotune to the send ceiling on one end and the receive ceiling on the other,
 * plus a generous allowance for the userland stream buffers in between; 25% on
 * top. A fixed 120 × 64 KiB (7.5 MiB) stream fit inside one receive buffer on a
 * runner whose kernel autotunes `tcp_rmem` to 32 MiB, so whether it stalled came
 * down to autotuning timing (it failed twice in one CI run, passed in the next). */
function bigFrameCount(): number {
  const FIXED = 120;
  const c = tcpAutotuneCeilings();
  if (c === null || !(c.send > 0) || !(c.recv > 0)) return FIXED;
  const capacity = 2 * (c.send + c.recv) + 8 * MiB;
  return Math.max(FIXED, Math.ceil((capacity * 1.25) / BIG_FRAME_PAD.length));
}
export const BIG_FRAME_COUNT = bigFrameCount();

function openaiStreamBigFrames(res: ServerResponse, model: string, onFrame: () => void): void {
  sse(res);
  const write = (payload: string): Promise<void> =>
    new Promise((resolve) => {
      if (res.destroyed || res.writableEnded) return resolve();
      if (res.write(payload)) return resolve();
      const done = (): void => {
        res.off('drain', done);
        res.off('close', done);
        res.off('error', done);
        resolve();
      };
      res.once('drain', done);
      res.once('close', done);
      res.once('error', done);
    });
  const chunk = (choices: unknown[]): string =>
    `data: ${JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', created: 1, model, choices })}\n\n`;
  void (async () => {
    await write(chunk([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]));
    for (let i = 0; i < BIG_FRAME_COUNT; i++) {
      if (res.destroyed || res.writableEnded) return;
      await write(
        chunk([{ index: 0, delta: { content: `${i}:${BIG_FRAME_PAD};` }, finish_reason: null }]),
      );
      onFrame();
    }
    await write(chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]));
    await write('data: [DONE]\n\n');
    if (!res.writableEnded && !res.destroyed) res.end();
  })();
}

/** An upstream batch job the stub holds (add-batch-inference e2e). Shaped like
 * OpenRouter's object; the Anthropic routes render the same record in Message
 * Batch shape. Tests drive status/results through `stub.batches`. */
export interface StubBatch {
  id: string;
  model: string;
  endpoint: string;
  status: string;
  created_at: number;
  requests: { custom_id: string; body: Record<string, unknown> }[];
  /** Results in OpenRouter's result-item shape; the Anthropic routes translate. */
  results: StubBatchResult[] | null;
  cancel_initiated: boolean;
  /** polyrouter's job id, echoed by the upstreams that carry metadata (OpenAI). */
  jobId?: string | null;
  /** The upstream no longer knows this job (add-batch-bridge): every lookup by id (status,
   * cancel, results, files) is a 404 and the listing omits it. */
  gone?: boolean;
  /** The upstream has not yet indexed this job (fix-openrouter-batch-visibility-lag): every
   * lookup by id (status, cancel, results) answers 404 until this epoch-ms instant, then the
   * job is visible as normal. Set at create from the stub's `visibleAfterMs`; a test may also
   * assign it. Absent / 0 is visible at once, which is every other suite's behaviour. */
  visibleAt?: number;
  /** OpenAI file plane: the input file the create referenced, so the batch object names it as a
   * real provider's does (add-batch-admission-limits). Absent for the other shapes. */
  inputFileId?: string;
}

export interface StubBatchResult {
  custom_id: string;
  response: { status_code: number; body: Record<string, unknown> } | null;
  error: {
    code: number;
    message: string;
    /** OpenAI file plane: the error-file line's string `code` (default
     * `rate_limit_exceeded`), e.g. `batch_expired` for an item that never ran. */
    oai_code?: string;
  } | null;
  /** OpenAI file plane: an OUTPUT-file line written verbatim beside `id`/`custom_id`,
   * for a shape the stub's `response`/`error` pair cannot express (a line carrying
   * neither a `response` nor an `error` object). Takes the place of `response`. */
  output_line?: Record<string, unknown>;
}

function openRouterBatchObject(b: StubBatch, withResults: boolean): Record<string, unknown> {
  const completed = b.results?.filter((r) => r.response !== null).length ?? 0;
  const failed = b.results?.filter((r) => r.error !== null).length ?? 0;
  return {
    id: b.id,
    object: 'batch',
    endpoint: b.endpoint,
    model: b.model,
    completion_window: '24h',
    status: b.status,
    created_at: b.created_at,
    finalized_at: b.status === 'completed' ? b.created_at + 60 : null,
    request_counts: { total: b.requests.length, completed, failed },
    usage: null,
    results: withResults && b.status === 'completed' ? b.results : null,
    error: null,
  };
}

function anthropicBatchObject(b: StubBatch): Record<string, unknown> {
  const succeeded = b.results?.filter((r) => r.response !== null).length ?? 0;
  const errored = b.results?.filter((r) => r.error !== null).length ?? 0;
  const ended = ['completed', 'failed', 'expired', 'cancelled'].includes(b.status);
  const processing = ended
    ? Math.max(0, b.requests.length - succeeded - errored)
    : b.requests.length;
  return {
    id: b.id,
    type: 'message_batch',
    processing_status: b.status === 'cancelling' ? 'canceling' : ended ? 'ended' : 'in_progress',
    request_counts: {
      processing: ended ? 0 : processing,
      succeeded,
      errored,
      canceled: b.status === 'cancelled' ? processing : 0,
      expired: b.status === 'expired' ? processing : 0,
    },
    ended_at: ended ? new Date((b.created_at + 60) * 1000).toISOString() : null,
    created_at: new Date(b.created_at * 1000).toISOString(),
    expires_at: new Date((b.created_at + 86_400) * 1000).toISOString(),
    archived_at: null,
    cancel_initiated_at: b.cancel_initiated
      ? new Date((b.created_at + 30) * 1000).toISOString()
      : null,
    results_url: ended ? `/v1/messages/batches/${b.id}/results` : null,
  };
}

/** A deterministic completion for a stub batch: every request succeeds with a
 * small completion (OpenAI or Anthropic wire per the item shape) and fixed usage,
 * except `custom_id`s containing `fail`, which error. */
export function completeStubBatch(b: StubBatch, over: Partial<StubBatch> = {}): void {
  b.results = b.requests.map((r, i) => {
    if (r.custom_id.includes('fail')) {
      return {
        custom_id: r.custom_id,
        response: null,
        error: { code: 429, message: 'stub rate limited' },
      };
    }
    const anthropicShaped = b.endpoint === '/v1/messages';
    const body: Record<string, unknown> = anthropicShaped
      ? {
          id: `msg_stub_${String(i)}`,
          type: 'message',
          role: 'assistant',
          model: b.model,
          content: [{ type: 'text', text: `Hello ${r.custom_id}` }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 3 },
        }
      : {
          id: `gen-batch-${String(i)}`,
          object: 'chat.completion',
          created: b.created_at,
          model: b.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `Hello ${r.custom_id}` },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        };
    return { custom_id: r.custom_id, response: { status_code: 200, body }, error: null };
  });
  b.status = 'completed';
  Object.assign(b, over);
}

/** Rewrites the `custom_id` every result of a completed stub batch echoes (add-batch-bridge): a
 * batch whose results do not carry the job's derived token, as a stranger's one-item batch does. */
export function echoStubCustomIds(b: StubBatch, customId: string): void {
  for (const r of b.results ?? []) r.custom_id = customId;
}

const pathOnlyOf = (path: string): string => path.split('?')[0]!;

/** The create-behaviour markers (add-batch-bridge), read from the batch's external model id: the
 * upstream answers the create with this status BEFORE any job exists (`create429` also carries a
 * `Retry-After` of 37, which a bridged answer must never forward). */
const CREATE_REJECTIONS = [
  { marker: 'create429', status: 429, type: 'rate_limit_error' },
  { marker: 'create529', status: 529, type: 'overloaded_error' },
  { marker: 'create400', status: 400, type: 'invalid_request_error' },
] as const;
const rejectionOf = (model: string): (typeof CREATE_REJECTIONS)[number] | undefined =>
  CREATE_REJECTIONS.find((r) => model.includes(r.marker));

/** Extract the JSONL payload from the streamed multipart envelope polyrouter
 * uploads — the stub's half of the file plane, and proof the parts arrived. */
function jsonlFromMultipart(body: string): string {
  const marker = 'application/jsonl\r\n\r\n';
  const start = body.indexOf(marker);
  if (start === -1) return '';
  const rest = body.slice(start + marker.length);
  const end = rest.lastIndexOf('\r\n--');
  return (end === -1 ? rest : rest.slice(0, end)).trim();
}

/** The text parts of a multipart body, and the file part's name, in the order they were sent
 * (add-batch-admission-limits): the stub's half of "the upload carried the expiry". Only the
 * header lines of each part are read, never a JSONL line, and a part without a `filename` is text. */
function partsFromMultipart(body: string): {
  partNames: string[];
  fields: Record<string, string>;
  filename: string | null;
} {
  const partNames: string[] = [];
  const fields: Record<string, string> = {};
  let filename: string | null = null;
  const boundary = /^--([^\r\n]+)\r\n/.exec(body)?.[1];
  if (boundary === undefined) return { partNames, fields, filename };
  for (const part of body.split(`--${boundary}`).slice(1)) {
    const head =
      /^\r\nContent-Disposition: form-data; name="([^"]*)"(?:; filename="([^"]*)")?/.exec(part);
    if (head === null) continue;
    partNames.push(head[1]!);
    if (head[2] !== undefined) {
      filename = head[2];
      continue;
    }
    // A text part is `\r\n<headers>\r\n\r\n<value>\r\n`.
    const at = part.indexOf('\r\n\r\n');
    if (at !== -1) fields[head[1]!] = part.slice(at + 4).replace(/\r\n$/, '');
  }
  return { partNames, fields, filename };
}

/** The mutable state and records the OpenAI routes share with `startStubUpstream`. */
interface OpenAiStubState {
  fileDelete: StubFileDeleteMode;
  uploadFail: boolean;
  statusFault: StubFault;
  batchStatusFault: StubFault;
  visibleAfterMs: number;
  cancelRefused: boolean;
  resultsFault: StubFault;
  cancelFault: StubFault;
  listFault: StubFault;
  hostileInputFileId: string | null;
  readonly fileDeletes: StubFileDelete[];
  readonly uploads: StubOpenAiUpload[];
  readonly creates: StubBatchCreate[];
}

/**
 * OpenAI's files + batches shape (Phase C). Returns true when it handled the
 * request. `*batchreject*` in a model refuses the CREATE; a batch whose id
 * contains `oaifail` returns a 500 on the create instead.
 */
async function serveOpenAiBatch(
  pathOnly: string,
  method: string,
  raw: string,
  res: ServerResponse,
  ctx: {
    batches: Map<string, StubBatch>;
    files: Map<string, string>;
    nextId: () => number;
    hold: () => Promise<void>;
    holdDelete: () => Promise<void>;
    state: OpenAiStubState;
  },
): Promise<boolean> {
  const json = (status: number, payload: unknown): true => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
    return true;
  };
  /** Answers a route's fault instead of its own answer; false when there is none. */
  const faulted = (fault: StubFault): boolean => {
    if (fault === null) return false;
    // Nothing on the wire: only the caller's own bound ends it (headers are buffered, not sent).
    if (fault === 'hang') return true;
    if (fault === 'malformed') return json(200, { object: 'batch' });
    json(fault, { error: { message: 'stub fault', type: 'server_error' } });
    return true;
  };
  const object = (b: StubBatch): Record<string, unknown> => {
    const completed = b.results?.filter((r) => r.response !== null).length ?? 0;
    const failed = b.results?.filter((r) => r.error !== null).length ?? 0;
    return {
      id: b.id,
      object: 'batch',
      endpoint: b.endpoint,
      // The file the create referenced, as a real provider names it; the old stub's
      // `file-in-<batchId>` never matched the uploaded id. A hostile id replaces it when set.
      input_file_id: ctx.state.hostileInputFileId ?? b.inputFileId ?? `file-in-${b.id}`,
      completion_window: '24h',
      status: b.status,
      output_file_id: b.status === 'completed' ? `file-out-${b.id}` : null,
      error_file_id: b.status === 'completed' && failed > 0 ? `file-err-${b.id}` : null,
      created_at: b.created_at,
      request_counts: { total: b.requests.length, completed, failed },
      metadata: b.jobId !== null ? { polyrouter_job_id: b.jobId } : null,
    };
  };

  if (pathOnly === '/oai/files' && method === 'POST') {
    // `stub.uploadFail` → the upload itself is refused: no file exists, so there is none to delete.
    if (ctx.state.uploadFail) {
      return json(500, { error: { message: 'stub upload failure', type: 'server_error' } });
    }
    const jsonl = jsonlFromMultipart(raw);
    const id = `file-in-${String(ctx.nextId())}`;
    ctx.files.set(id, jsonl);
    ctx.state.uploads.push({ fileId: id, ...partsFromMultipart(raw) });
    return json(200, { id, object: 'file', bytes: jsonl.length, purpose: 'batch' });
  }
  // The delete of a file (add-batch-admission-limits). Every attempt is recorded before it is
  // answered, so a parked one is visible; `ok` answers a real provider's `deleted: true` for any
  // id (a hostile one included), and forgets the file when the stub holds it.
  const fileDelete = /^\/oai\/files\/([^/]+)$/.exec(pathOnly);
  if (fileDelete !== null && method === 'DELETE') {
    const id = decodeURIComponent(fileDelete[1]!);
    const mode = ctx.state.fileDelete;
    ctx.state.fileDeletes.push({ id, rawPath: pathOnly, mode });
    if (mode === 'gone') return json(404, { error: { message: 'no such file' } });
    if (mode === 'fail') {
      return json(500, { error: { message: 'stub delete failure', type: 'server_error' } });
    }
    if (mode === 'hang') {
      await ctx.holdDelete();
      if (res.destroyed) return true;
    }
    ctx.files.delete(id);
    return json(200, { id, object: 'file', deleted: true });
  }
  if (pathOnly === '/oai/batches' && method === 'POST') {
    const doc = raw
      ? (JSON.parse(raw) as {
          input_file_id?: string;
          endpoint?: string;
          metadata?: Record<string, string>;
        })
      : {};
    ctx.state.creates.push({
      shape: 'openai',
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      raw,
    });
    const jsonl = ctx.files.get(doc.input_file_id ?? '') ?? '';
    const requests = jsonl
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as { custom_id: string; body: Record<string, unknown> })
      .map((l) => ({ custom_id: l.custom_id, body: l.body }));
    const model = (requests[0]?.body['model'] as string | undefined) ?? '';
    if (model.includes('batchreject')) {
      return json(400, {
        error: { message: 'stub refused the batch', type: 'invalid_request_error' },
      });
    }
    const rejection = rejectionOf(model);
    if (rejection !== undefined) {
      res.writeHead(rejection.status, {
        'content-type': 'application/json',
        ...(rejection.status === 429 ? { 'retry-after': '37' } : {}),
      });
      res.end(
        JSON.stringify({ error: { message: 'stub rejected the create', type: rejection.type } }),
      );
      return true;
    }
    // `*createlost*` → the connection dies BEFORE the upstream makes a job: the create never
    // landed, and polyrouter cannot tell (add-batch-bridge).
    if (model.includes('createlost')) {
      res.socket?.destroy();
      return true;
    }
    const b: StubBatch = {
      id: `batch_oai_${String(ctx.nextId())}`,
      model,
      endpoint: doc.endpoint ?? '/v1/chat/completions',
      status: 'validating',
      created_at: Math.floor(Date.now() / 1000),
      requests,
      results: null,
      cancel_initiated: false,
      jobId: doc.metadata?.['polyrouter_job_id'] ?? null,
      ...(doc.input_file_id !== undefined ? { inputFileId: doc.input_file_id } : {}),
    };
    ctx.batches.set(b.id, b);
    // `*createdrop*` → the upstream ACCEPTED the create, then the connection dies before the
    // answer: the job exists upstream and polyrouter never learns its id (an ambiguous create).
    if (model.includes('createdrop')) {
      res.socket?.destroy();
      return true;
    }
    // `*createhold*` → the answer is parked until the test releases it (a slow create).
    if (model.includes('createhold')) await ctx.hold();
    return json(200, object(b));
  }
  if (pathOnly === '/oai/batches' && method === 'GET') {
    if (faulted(ctx.state.listFault)) return true;
    return json(200, {
      object: 'list',
      data: [...ctx.batches.values()]
        .filter((b) => b.id.startsWith('batch_oai_') && b.gone !== true)
        .reverse()
        .map(object),
      first_id: null,
      last_id: null,
      has_more: false,
    });
  }
  const file = /^\/oai\/files\/(file-(?:out|err)-[^/]+)\/content$/.exec(pathOnly);
  if (file !== null && method === 'GET') {
    if (faulted(ctx.state.resultsFault)) return true;
    const id = file[1]!;
    const wantErrors = id.startsWith('file-err-');
    const b = ctx.batches.get(id.replace(/^file-(?:out|err)-/, ''));
    if (b === undefined || b.gone === true || b.results === null)
      return json(404, { error: { message: 'no such file' } });
    const lines = b.results
      .filter((r) =>
        wantErrors ? r.error !== null : r.response !== null || r.output_line !== undefined,
      )
      .map((r) =>
        r.output_line !== undefined && !wantErrors
          ? { id: `batch_req_${r.custom_id}`, custom_id: r.custom_id, ...r.output_line }
          : r.response !== null
            ? {
                id: `batch_req_${r.custom_id}`,
                custom_id: r.custom_id,
                response: {
                  status_code: r.response.status_code,
                  request_id: 'req_x',
                  body: r.response.body,
                },
                error: null,
              }
            : {
                id: `batch_req_${r.custom_id}`,
                custom_id: r.custom_id,
                response: null,
                error: {
                  code: r.error?.oai_code ?? 'rate_limit_exceeded',
                  message: r.error?.message ?? '',
                },
              },
      );
    res.writeHead(200, { 'content-type': 'application/jsonl' });
    res.end(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return true;
  }
  const one = /^\/oai\/batches\/([^/]+)(?:\/(cancel))?$/.exec(pathOnly);
  if (one !== null) {
    const b = ctx.batches.get(one[1]!);
    if (b === undefined || b.gone === true)
      return json(404, { error: { message: 'batch not found' } });
    if (one[2] === 'cancel' && method === 'POST') {
      if (faulted(ctx.state.cancelFault)) return true;
      b.cancel_initiated = true;
      if (!['completed', 'failed', 'expired', 'cancelled'].includes(b.status))
        b.status = 'cancelling';
      return json(200, object(b));
    }
    if (faulted(ctx.state.statusFault)) return true;
    return json(200, object(b));
  }
  return false;
}

export async function startStubUpstream(): Promise<StubUpstream> {
  const requests: StubUpstream['requests'] = [];
  const batches = new Map<string, StubBatch>();
  const openAiFiles = new Map<string, string>();
  const parked: (() => void)[] = [];
  const holdCreate = (): Promise<void> => new Promise<void>((resolve) => parked.push(resolve));
  const releaseCreates = (): void => {
    for (const resolve of parked.splice(0)) resolve();
  };
  const parkedDeletes: (() => void)[] = [];
  const holdDelete = (): Promise<void> =>
    new Promise<void>((resolve) => parkedDeletes.push(resolve));
  const releaseDeletes = (): void => {
    for (const resolve of parkedDeletes.splice(0)) resolve();
  };
  // The OpenAI routes' faults and records, shared with the object this function returns.
  const openAi: OpenAiStubState = {
    fileDelete: 'ok',
    uploadFail: false,
    statusFault: null,
    batchStatusFault: null,
    visibleAfterMs: 0,
    cancelRefused: false,
    resultsFault: null,
    cancelFault: null,
    listFault: null,
    hostileInputFileId: null,
    fileDeletes: [],
    uploads: [],
    creates: [],
  };
  let batchSeq = 0;
  let resultLinesSent = 0;
  let bigFramesSent = 0;
  // Track live sockets so close() can sever deliberately-open connections
  // (`neverend`, paused `bigframes` readers) instead of hanging on them.
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = req.url ?? '';
      const raw = await readBody(req);
      // Tolerant: the OpenAI file plane uploads a MULTIPART body, which is not
      // JSON. Throwing here would leave the request hanging with no response.
      let body: { model?: string; stream?: boolean } = {};
      let parsedBody: unknown;
      if (raw) {
        try {
          parsedBody = JSON.parse(raw);
          body = parsedBody as { model?: string; stream?: boolean };
        } catch {
          body = {};
          parsedBody = undefined;
        }
      }
      const isChatPath = /\/(?:chat\/completions|messages)$/.test(pathOnlyOf(path));
      const model = body.model ?? '';
      const stream = body.stream === true;
      const betas = req.rawHeaders.flatMap((name, i) =>
        i % 2 === 0 && name.toLowerCase() === 'anthropic-beta' ? [req.rawHeaders[i + 1]!] : [],
      );
      const record: StubRequestRecord = {
        method: req.method ?? 'GET',
        path,
        ...(betas.length > 0 ? { anthropicBeta: betas } : {}),
        auth: req.headers.authorization,
        xApiKey:
          typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
        userAgent:
          typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
        polyrouterHeaders: Object.keys(req.headers).filter((h) => h.startsWith('x-polyrouter-')),
        userAgentCount: req.rawHeaders.filter(
          (v, i) => i % 2 === 0 && v.toLowerCase() === 'user-agent',
        ).length,
        ...(isChatPath && parsedBody !== undefined ? { body: parsedBody } : {}),
        closed: new Promise<void>((resolve) => res.once('close', resolve)),
      };
      requests.push(record);
      // --- OpenAI's FILE plane (add-batch-inference Phase C) -----------------
      // Mounted under `/oai` so one stub can serve all three upstream shapes.
      if (pathOnlyOf(path).startsWith('/oai/')) {
        const handled = await serveOpenAiBatch(pathOnlyOf(path), req.method ?? 'GET', raw, res, {
          batches,
          files: openAiFiles,
          nextId: () => {
            batchSeq += 1;
            return batchSeq;
          },
          hold: holdCreate,
          holdDelete,
          state: openAi,
        });
        if (handled) return;
      }
      // --- batch routes (add-batch-inference e2e) ---------------------------
      const json = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const pathOnly = pathOnlyOf(path);
      const orBatch = /\/api\/beta\/batches(?:\/([^/]+))?(?:\/(cancel))?$/.exec(pathOnly);
      const antBatch = /\/v1\/messages\/batches(?:\/([^/]+))?(?:\/(cancel|results))?$/.exec(
        pathOnly,
      );
      const m = orBatch ?? antBatch;
      if (m !== null && !model.includes('srvfail')) {
        const isAnthropic = antBatch !== null;
        const render = (b: StubBatch, withResults: boolean): unknown =>
          isAnthropic ? anthropicBatchObject(b) : openRouterBatchObject(b, withResults);
        const id = m[1];
        const action = m[2];
        if (req.method === 'POST' && id === undefined) {
          openAi.creates.push({
            shape: isAnthropic ? 'anthropic' : 'openrouter',
            body: parsedBody !== undefined ? (parsedBody as Record<string, unknown>) : {},
            raw,
          });
          const doc = body as {
            endpoint?: string;
            model?: string;
            requests?: {
              custom_id: string;
              body?: Record<string, unknown>;
              params?: Record<string, unknown>;
            }[];
          };
          const items = (doc.requests ?? []).map((r) => ({
            custom_id: r.custom_id,
            body: r.body ?? r.params ?? {},
          }));
          const batchModel = doc.model ?? (items[0]?.body['model'] as string | undefined) ?? '';
          // `*batchreject*` → the upstream's own validation refuses the create.
          if (batchModel.includes('batchreject')) {
            return json(
              400,
              isAnthropic
                ? {
                    type: 'error',
                    error: { type: 'invalid_request_error', message: 'stub refused the batch' },
                  }
                : { error: { message: 'Batch API is text-only: stub refused', code: 400 } },
            );
          }
          // `*create429*` / `*create529*` / `*create400*` → the upstream answers the create with
          // that status and makes no job (add-batch-bridge).
          const rejection = rejectionOf(batchModel);
          if (rejection !== undefined) {
            res.writeHead(rejection.status, {
              'content-type': 'application/json',
              ...(rejection.status === 429 ? { 'retry-after': '37' } : {}),
            });
            return res.end(
              JSON.stringify(
                isAnthropic
                  ? { type: 'error', error: { type: rejection.type, message: 'stub rejected' } }
                  : { error: { message: 'stub rejected the create', code: rejection.status } },
              ),
            );
          }
          // `*createlost*` → the connection dies BEFORE a job is made: the create never landed.
          if (batchModel.includes('createlost')) {
            res.socket?.destroy();
            return;
          }
          batchSeq += 1;
          // The upstream id carries any behaviour marker in the batch-level model
          // name, so a test can drive the results route it cannot otherwise name.
          const marker = ['bigresults', 'midfail'].find((m) => batchModel.includes(m));
          const b: StubBatch = {
            id: `${isAnthropic ? 'msgbatch' : 'batch'}_${marker !== undefined ? `${marker}_` : ''}${String(batchSeq)}`,
            model: batchModel,
            endpoint: isAnthropic ? '/v1/messages' : (doc.endpoint ?? '/v1/chat/completions'),
            status: isAnthropic ? 'in_progress' : 'validating',
            created_at: Math.floor(Date.now() / 1000),
            requests: items,
            results: null,
            cancel_initiated: false,
            // OpenRouter shape only: invisible by id until the knob's delay has passed.
            ...(!isAnthropic && openAi.visibleAfterMs > 0
              ? { visibleAt: Date.now() + openAi.visibleAfterMs }
              : {}),
          };
          batches.set(b.id, b);
          // `*createdrop*` → the job exists upstream, but the connection dies before the answer.
          if (batchModel.includes('createdrop')) {
            res.socket?.destroy();
            return;
          }
          // `*createhold*` → the answer is parked until `heldCreates.release()`.
          if (batchModel.includes('createhold')) await holdCreate();
          if (res.destroyed) return;
          return json(isAnthropic ? 200 : 202, render(b, false));
        }
        if (req.method === 'GET' && id === undefined) {
          const data = [...batches.values()]
            .filter((b) => b.gone !== true)
            .reverse()
            .map((b) => render(b, false));
          return json(
            200,
            isAnthropic
              ? {
                  data,
                  first_id: data.length > 0 ? (data[0] as { id: string }).id : null,
                  last_id: null,
                  has_more: false,
                }
              : { object: 'list', data, first_id: null, last_id: null, has_more: false },
          );
        }
        const b = id !== undefined ? batches.get(id) : undefined;
        // The probed refusal comes BEFORE the existence check (the one cancel sent inside the
        // lag was answered 403, not 404) and leaves the batch untouched.
        if (!isAnthropic && action === 'cancel' && req.method === 'POST' && openAi.cancelRefused) {
          return json(403, {
            error: {
              message: 'Batch cancellation is not enabled for this organization.',
              code: 403,
            },
          });
        }
        if (
          b === undefined ||
          b.gone === true ||
          (b.visibleAt !== undefined && b.visibleAt > Date.now())
        ) {
          return json(
            404,
            isAnthropic
              ? { type: 'error', error: { type: 'not_found_error', message: 'nope' } }
              : { error: { message: 'batch not found', code: 404 } },
          );
        }
        // The status read of these two shapes answers `batchStatusFault` instead, when one is set.
        if (action === undefined && req.method === 'GET' && openAi.batchStatusFault !== null) {
          const fault = openAi.batchStatusFault;
          if (fault === 'hang') return;
          if (fault === 'malformed') return json(200, { id: b.id });
          return json(
            fault,
            isAnthropic
              ? { type: 'error', error: { type: 'rate_limit_error', message: 'stub rate limited' } }
              : { error: { message: 'stub rate limited', code: fault } },
          );
        }
        if (action === 'cancel') {
          b.cancel_initiated = true;
          if (!['completed', 'failed', 'expired', 'cancelled'].includes(b.status))
            b.status = 'cancelling';
          return json(200, render(b, false));
        }
        if (action === 'results') {
          if (b.results === null)
            return json(404, {
              type: 'error',
              error: { type: 'not_found_error', message: 'not ended' },
            });
          res.writeHead(200, { 'content-type': 'application/x-jsonl' });
          const results = b.results;
          const render = (r: StubBatchResult): string =>
            `${JSON.stringify(
              r.response !== null
                ? {
                    custom_id: r.custom_id,
                    result: { type: 'succeeded', message: r.response.body },
                  }
                : {
                    custom_id: r.custom_id,
                    result: {
                      type: 'errored',
                      error: {
                        type: 'error',
                        error: { type: 'rate_limit_error', message: r.error?.message ?? '' },
                      },
                    },
                  },
            )}\n`;
          // `*bigresults*` → written DRAIN-AWARE, so `resultLinesSent` is a sound
          // observable of end-to-end backpressure; `*midfail*` → the socket is
          // severed after a few lines (a POST-commit upstream failure).
          const drainAware = b.id.includes('bigresults');
          const midFail = b.id.includes('midfail');
          if (!drainAware && !midFail) {
            for (const r of results) {
              res.write(render(r));
              resultLinesSent += 1;
            }
            return res.end();
          }
          const write = (payload: string): Promise<void> =>
            new Promise((resolve) => {
              if (res.destroyed || res.writableEnded) return resolve();
              if (res.write(payload)) return resolve();
              const done = (): void => {
                res.off('drain', done);
                res.off('close', done);
                res.off('error', done);
                resolve();
              };
              res.once('drain', done);
              res.once('close', done);
              res.once('error', done);
            });
          void (async () => {
            let i = 0;
            for (const r of results) {
              if (res.destroyed || res.writableEnded) return;
              if (midFail && i === 2) {
                res.socket?.destroy();
                return;
              }
              await write(render(r));
              resultLinesSent += 1;
              i += 1;
            }
            if (!res.writableEnded && !res.destroyed) res.end();
          })();
          return;
        }
        return json(200, render(b, true));
      }
      // `*unauth*` → an HTTP 401 (a rejected credential: `auth`, which trips the
      // breaker — add-provider-health-signals).
      if (model.includes('unauth')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            error: { type: 'authentication_error', message: 'invalid credential' },
          }),
        );
      }
      // `*srvfail*` → an HTTP 500 (a retryable upstream error → chain fallback).
      if (model.includes('srvfail')) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'stub failure' } }));
      }
      // `*ratelimit*` (zero-cost-unbilled-errors) → an HTTP 429: a retryable upstream
      // REJECTION (the provider answered with an error status, so the attempt is
      // provably unbilled), unlike a timeout the provider may still be working on.
      if (model.includes('ratelimit')) {
        res.writeHead(429, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'stub rate limited' } }));
      }
      // `*badreq*` → an HTTP 400. fix-bad-request-dead-end: now fallback-ELIGIBLE — a
      // 400 in a router describes the model the router CHOSE, not a defect in the
      // caller's request. The body carries a `code` AND a prompt-echoing message, the
      // exact shape of the reported incident: the code is retained as a marker, the
      // message stays withheld, and the chain walks on.
      if (model.includes('badreq')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            error: {
              code: 'context_length_exceeded',
              message: 'invalid request: messages[3] said "my secret plan is to eat lunch"',
            },
          }),
        );
      }
      // fix-4xx-error-taxonomy. The 4xx statuses whose classification this change
      // corrects — each one a routing decision, not just a label.
      // `*nofunds*` → HTTP 402: an exhausted credit balance. Fallback-ELIGIBLE (a
      // different provider can serve the identical request) and breaker-tripping.
      if (model.includes('nofunds')) {
        res.writeHead(402, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({ error: { message: 'Insufficient credits. Add more to continue.' } }),
        );
      }
      // `*modblock*` → HTTP 403 carrying a moderation marker → `content_policy`.
      if (model.includes('modblock')) {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({ error: { type: 'content_filter', message: 'flagged by moderation' } }),
        );
      }
      // `*noperm*` → a marker-free HTTP 403 → `permission`. The COMMON shape, and
      // the one that used to trip the provider breaker as `auth`.
      if (model.includes('noperm')) {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'your key may not use this model' } }));
      }
      // `*legal*` → HTTP 451 → `policy_block`: the walk STOPS rather than routing
      // around a legally-mandated denial.
      if (model.includes('legal')) {
        res.writeHead(451, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'unavailable for legal reasons' } }));
      }
      // `*oversized*` → a 200 whose BODY exceeds the buffered transport ceiling
      // (DEFAULT_MAX_RESPONSE_BYTES, 10 MiB) → `oversized_response`
      // (fix-bad-request-dead-end). The drain cancels the reader past the cap, so the
      // walk must STOP: walking on would re-drain a second over-cap body on the next
      // member, which is the flood this kind exists to prevent.
      if (model.includes('oversized')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        // 11 MiB of filler — comfortably past the cap, streamed so the drain trips
        // mid-read exactly as it would against a real hostile endpoint.
        const chunk = 'x'.repeat(1024 * 1024);
        for (let i = 0; i < 11; i += 1) res.write(chunk);
        return res.end();
      }
      // `*teapot*` → an unnamed 4xx → `upstream_rejected`: fallback-eligible and
      // strictly breaker-neutral.
      if (model.includes('teapot')) {
        res.writeHead(418, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'no coffee here' } }));
      }
      // `*hang*` → nothing on the wire (tests the #14 cascade cheap-response deadline).
      // `writeHead` alone only BUFFERS the headers — Node sends them with the first body
      // write — so the caller's deadline fires BEFORE response headers arrive.
      if (model.includes('hang')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return; // never end — the caller's deadline aborts it
      }
      // `*stallhdr*` (keep-cheap-leg-attempt-trail) → 200 headers ON THE WIRE, then no
      // body: the caller's deadline fires AFTER response headers, mid body read.
      if (model.includes('stallhdr')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.flushHeaders();
        record.headersFlushed = true;
        return; // never end — the caller's deadline aborts it
      }
      // `*slowfail*` (add-stream-keepalive) → a PRE-HEADERS delay, then a 500: a
      // pre-commit failure that lands AFTER the proxy's early response commit.
      if (model.includes('slowfail')) {
        setTimeout(() => {
          if (res.socket?.destroyed) return;
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ error: { message: 'SECRET slow failure', type: 'server_error' } }),
          );
        }, 700);
        return;
      }
      // `*slowhead*` → a PRE-HEADERS delay (fix-long-call-timeouts): trips the
      // effective first-byte bound unless the provider's override raised it.
      // `*slowheadlong*` (zero-cost-unbilled-errors) waits 5s instead of 1s, so a suite can
      // run a first-byte bound far above its normal request latency (a 300ms bound flaked
      // on a loaded machine) and still have a stall that outlasts it.
      if (model.includes('slowhead')) {
        setTimeout(
          () => {
            if (res.socket?.destroyed) return; // the adapter already aborted
            if (path.endsWith('/chat/completions')) {
              return stream ? openaiStream(res, model) : void openaiJson(res, model);
            }
            res.writeHead(404);
            res.end();
          },
          model.includes('slowheadlong') ? 5_000 : 1_000,
        );
        return;
      }
      if (path.endsWith('/chat/completions')) {
        if (stream && model.includes('bigframes'))
          return openaiStreamBigFrames(res, model, () => bigFramesSent++);
        return stream ? openaiStream(res, model) : openaiJson(res, model);
      }
      if (path.endsWith('/v1/messages'))
        return stream ? anthropicStream(res, model) : anthropicJson(res, model);
      if (path.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'stub-model' }] }));
      }
      res.writeHead(404);
      res.end();
    })();
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    batches,
    heldCreates: { count: () => parked.length, release: releaseCreates },
    heldDeletes: { count: () => parkedDeletes.length, release: releaseDeletes },
    fileDeletes: openAi.fileDeletes,
    uploads: openAi.uploads,
    creates: openAi.creates,
    get fileDelete() {
      return openAi.fileDelete;
    },
    set fileDelete(mode: StubFileDeleteMode) {
      openAi.fileDelete = mode;
    },
    get uploadFail() {
      return openAi.uploadFail;
    },
    set uploadFail(on: boolean) {
      openAi.uploadFail = on;
    },
    get statusFault() {
      return openAi.statusFault;
    },
    set statusFault(fault: StubFault) {
      openAi.statusFault = fault;
    },
    get batchStatusFault() {
      return openAi.batchStatusFault;
    },
    set batchStatusFault(fault: StubFault) {
      openAi.batchStatusFault = fault;
    },
    get visibleAfterMs() {
      return openAi.visibleAfterMs;
    },
    set visibleAfterMs(ms: number) {
      openAi.visibleAfterMs = ms;
    },
    get cancelRefused() {
      return openAi.cancelRefused;
    },
    set cancelRefused(on: boolean) {
      openAi.cancelRefused = on;
    },
    get resultsFault() {
      return openAi.resultsFault;
    },
    set resultsFault(fault: StubFault) {
      openAi.resultsFault = fault;
    },
    get cancelFault() {
      return openAi.cancelFault;
    },
    set cancelFault(fault: StubFault) {
      openAi.cancelFault = fault;
    },
    get listFault() {
      return openAi.listFault;
    },
    set listFault(fault: StubFault) {
      openAi.listFault = fault;
    },
    get hostileInputFileId() {
      return openAi.hostileInputFileId;
    },
    set hostileInputFileId(id: string | null) {
      openAi.hostileInputFileId = id;
    },
    resultLinesSent: () => resultLinesSent,
    framesSent: () => bigFramesSent,
    close: () =>
      new Promise((resolve) => {
        releaseCreates();
        releaseDeletes();
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
