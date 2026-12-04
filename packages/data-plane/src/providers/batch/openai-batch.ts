import { BATCH_COMPLETION_WINDOW_MS } from '@polyrouter/shared';
/**
 * OpenAI's Batch API (add-batch-inference Phase C): the one shipped upstream with
 * a FILE plane. Items are framed as JSONL and streamed up to `POST /v1/files`
 * (purpose `batch`) as a multipart body, then `POST /v1/batches` references the
 * uploaded file by id; results come back as two more files, streamed down at
 * settlement. Nothing is written to local disk at any point (D15) — the multipart
 * body is composed as a stream over the in-memory items, and the results are read
 * straight through.
 *
 * Alone among the three, OpenAI's batch object carries `metadata`, so polyrouter's
 * job id is echoed there and `submission_unknown` reconciliation can match a job
 * by id rather than waiting out its bounded window (D6).
 *
 * Shapes pinned from the published OpenAPI document (2026-09): the status enum is
 * exactly polyrouter's vocabulary; `request_counts` is `{total, completed, failed}`;
 * the input file allows 50,000 requests or 200 MB; and `completion_window` accepts only
 * `24h`.
 *
 * Retention (add-batch-admission-limits; https://developers.openai.com/api/docs/guides/batch,
 * retrieved 2026-11-26): OpenAI's output and error files expire 30 days after their creation
 * by default, and the create accepts `output_expires_after` of 3,600 to 2,592,000 seconds
 * counted from the FILE's creation, which is when the batch finishes. The retention deadline
 * stays honestly null, because that anchor is not knowable at submission. The upload accepts
 * the same creation-anchored `expires_after` (the 30-day default for `purpose=batch`). Both
 * are sent only when the caller passes the number, so a request without them is the bytes sent
 * before that change.
 */
import type { CallContext, ProviderProtocol } from '../adapter';
import {
  BatchUpstreamNotFoundError,
  mapUpstreamStatus,
  type BatchCounts,
  type BatchInputDeletion,
  type BatchItemOutcome,
  type BatchListEntry,
  type BatchStatusView,
  type BatchUpstreamStatus,
  type CacheLevers,
} from '../batch';
import { CallCancelledError, ProviderError } from '../errors';
import { joinUrl } from '../http';
import { OPENAI_ADMISSION_PROFILE } from './admission-profiles';
import { bytesOf, readJsonLines } from './json-stream';
import {
  asEpochSeconds,
  asNumber,
  asRecord,
  asString,
  batchCall,
  kindForStatus,
  malformed,
  type OpenedBatchCall,
} from './support';
import type { BatchFactory, BatchTransport } from './transport';

/** Every status the OpenAPI document declares for a batch. */
export const OPENAI_BATCH_STATUSES = [
  'validating',
  'failed',
  'in_progress',
  'finalizing',
  'completed',
  'expired',
  'cancelling',
  'cancelled',
] as const;
export type OpenAiBatchStatus = (typeof OPENAI_BATCH_STATUSES)[number];

/** The vocabularies coincide exactly — which is why the table is written out in
 * full rather than assumed: a future divergence fails the totality check here
 * instead of silently mapping a new status onto the wrong one. */
export const OPENAI_STATUS_MAP: Readonly<Record<OpenAiBatchStatus, BatchUpstreamStatus>> = {
  validating: 'validating',
  failed: 'failed',
  in_progress: 'in_progress',
  finalizing: 'finalizing',
  completed: 'completed',
  expired: 'expired',
  cancelling: 'cancelling',
  cancelled: 'cancelled',
};

/** The metadata key carrying polyrouter's job id (≤64 chars, per `Metadata`). */
export const OPENAI_JOB_ID_KEY = 'polyrouter_job_id';

/** A Chat Completions item has no marker lifetime; it may carry `prompt_cache_key`. */
export const OPENAI_CACHE_LEVERS: CacheLevers = { ttl: false, cacheKey: true };

/** "Currently only `24h` is supported." */
/** The shared window (add-batch-mode-help): one declaration the dashboard reads too,
 * so this provider and the help text cannot state different figures. */
const COMPLETION_WINDOW_MS = BATCH_COMPLETION_WINDOW_MS;
/** "The file can contain up to 50,000 requests, and can be up to 200 MB in size." */
const MAX_ITEMS = 50_000;
const MAX_BYTES = 200_000_000;
/** One JSONL result line (a whole completion), bounded like any value. */
const MAX_LINE_BYTES = 32 * 1024 * 1024;

/** The upstream endpoint every item in the batch runs against, from the adapter's
 * own protocol — the client's endpoint is already translated away by here. */
function upstreamEndpoint(protocol: ProviderProtocol): string {
  return protocol === 'openai_responses' ? '/v1/responses' : '/v1/chat/completions';
}

interface OpenAiBatchMeta {
  readonly id: string;
  readonly status: BatchUpstreamStatus | null;
  readonly counts: BatchCounts | null;
  readonly outputFileId: string | null;
  readonly errorFileId: string | null;
  /** The uploaded JSONL input file the batch was created from, or null when the object names none. */
  readonly inputFileId: string | null;
  readonly jobId: string | null;
  /** The batch's creation instant (`created_at`, Unix seconds), or null when absent/malformed. */
  readonly createdAt: Date | null;
}

export function parseOpenAiBatch(raw: unknown): OpenAiBatchMeta {
  const rec = asRecord(raw);
  const id = rec !== null ? asString(rec['id']) : null;
  if (rec === null || id === null) throw malformed('batch object');
  const rc = asRecord(rec['request_counts']);
  const total = rc !== null ? asNumber(rc['total']) : null;
  const completed = rc !== null ? asNumber(rc['completed']) : null;
  const failed = rc !== null ? asNumber(rc['failed']) : null;
  const metadata = asRecord(rec['metadata']);
  return {
    id,
    status: mapUpstreamStatus(OPENAI_STATUS_MAP, rec['status']),
    counts:
      total !== null && completed !== null && failed !== null ? { total, completed, failed } : null,
    outputFileId: asString(rec['output_file_id']),
    errorFileId: asString(rec['error_file_id']),
    inputFileId: asString(rec['input_file_id']),
    jobId: metadata !== null ? asString(metadata[OPENAI_JOB_ID_KEY]) : null,
    createdAt: asEpochSeconds(rec['created_at']),
  };
}

/**
 * A multipart/form-data body composed as a STREAM (task 6.1). The JSONL lines are
 * produced one at a time from the already-in-memory items, so the upload never
 * materializes a second copy of the batch and never touches disk. A 200 MB batch
 * costs one line of buffer here, not 200 MB.
 */
export function multipartJsonl(
  boundary: string,
  purpose: string,
  filename: string,
  lines: Iterable<string>,
  extraParts: readonly (readonly [name: string, value: string])[] = [],
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  // Further plain text fields (add-batch-admission-limits: the file's expiry), written between
  // `purpose` and the file, which the multipart form requires last. Names and values are the
  // adapter's own constants and numbers, never client text.
  const extras = extraParts
    .map(
      ([name, value]) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    )
    .join('');
  const preamble =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="purpose"\r\n\r\n${purpose}\r\n` +
    extras +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    `Content-Type: application/jsonl\r\n\r\n`;
  const it = lines[Symbol.iterator]();
  let state: 'preamble' | 'lines' | 'closed' = 'preamble';
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state === 'preamble') {
        controller.enqueue(enc.encode(preamble));
        state = 'lines';
        return;
      }
      if (state === 'lines') {
        const next = it.next();
        if (next.done === true) {
          controller.enqueue(enc.encode(`\r\n--${boundary}--\r\n`));
          state = 'closed';
          controller.close();
          return;
        }
        controller.enqueue(enc.encode(next.value));
      }
    },
  });
}

/** A boundary that cannot occur inside JSON: only hex and dashes. */
function newBoundary(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return `----polyrouterBatch${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** One output/error line → an item outcome. The two files share a line shape;
 * only which of `response`/`error` is populated differs. */
function toOutcome(t: BatchTransport, raw: unknown): BatchItemOutcome | null {
  const rec = asRecord(raw);
  const customId = rec !== null ? asString(rec['custom_id']) : null;
  if (rec === null || customId === null) return null;
  const response = asRecord(rec['response']);
  if (response !== null) {
    const statusCode = asNumber(response['status_code']) ?? 200;
    if (statusCode >= 200 && statusCode < 300) {
      try {
        return {
          customId,
          ok: true,
          statusCode,
          response: t.translate.responseIn(response['body']),
        };
      } catch {
        // A 2xx line whose body does not parse: completed upstream, so not a
        // reported failure.
        return {
          customId,
          ok: false,
          statusCode,
          kind: 'upstream_rejected',
          reportedFailed: false,
        };
      }
    }
    // A non-2xx item response is the provider's own report that the item failed.
    return {
      customId,
      ok: false,
      statusCode,
      kind: kindForStatus(statusCode, response['body'], t.credential),
      reportedFailed: true,
    };
  }
  const error = asRecord(rec['error']);
  if (error === null) {
    // The line names its `custom_id` but carries neither a `response` nor an `error`
    // object: an unrecognised (or changed) result shape. It is NOT a reported
    // failure, so settlement bills it at the estimate rather than recording a
    // possibly-charged item as not billed.
    return {
      customId,
      ok: false,
      statusCode: null,
      kind: 'upstream_rejected',
      reportedFailed: false,
    };
  }
  // The error file's line carries `{code, message}` — a code, never a status. The
  // message may quote the item, so only the CODE informs the taxonomy. An `error`
  // object is a positive failure report whatever it carries.
  const code = asString(error['code']);
  return {
    customId,
    ok: false,
    statusCode: null,
    kind: code === 'rate_limit_exceeded' ? 'rate_limit' : 'upstream_rejected',
    reportedFailed: true,
  };
}

/** The class a failed input-file delete is reported under when its own bound ended it. */
class InputDeleteTimeoutError extends Error {
  constructor() {
    super('input file delete exceeded its bound');
    this.name = 'InputDeleteTimeoutError';
  }
}

/** The error CLASS of a failed delete, and nothing else: a message may quote a body, a header or
 * a file id, so it never leaves this module. The one abort source on the delete's call is its own
 * bound, so a cancelled call is the bound's, whichever of the two timers fired first. */
function failureClass(err: unknown): string {
  if (err instanceof CallCancelledError || err instanceof InputDeleteTimeoutError) {
    return InputDeleteTimeoutError.name;
  }
  return err instanceof Error ? err.constructor.name : typeof err;
}

/** A failed input-file delete with nothing of the provider's answer on it. The transport's own
 * error can carry a sanitized echo of the provider's message, and a 4xx message quotes a slice of
 * the body, which could name the file; this one keeps the kind and the status and nothing else. A
 * not-found answer, a caller abort and any other error type pass through unchanged. */
function bareFailure(err: unknown): unknown {
  if (!(err instanceof ProviderError)) return err;
  return new ProviderError(
    err.kind,
    `provider could not delete the input file${err.status !== undefined ? ` (${String(err.status)})` : ''}`,
    err.status !== undefined ? { status: err.status } : {},
  );
}

export const createOpenAiBatchAdapter: BatchFactory = (t) => {
  // BESIDE the chat path on the same base, exactly as `chatPath` is: an
  // OpenAI-compatible `base_url` already carries its own version segment
  // (`https://api.openai.com/v1`), so a hardcoded `/v1/...` would address
  // `/v1/v1/batches` — which is what the contract test caught.
  const batches = joinUrl(t.baseUrl, '/batches');
  const files = joinUrl(t.baseUrl, '/files');
  const byId = (id: string): string => `${batches}/${encodeURIComponent(id)}`;

  const readBatch = async (id: string, ctx: CallContext | undefined): Promise<OpenAiBatchMeta> => {
    const { res, dispose } = await batchCall(
      t,
      byId(id),
      { method: 'GET', notFoundIsBatch: true },
      ctx,
    );
    try {
      return parseOpenAiBatch(await res.json());
    } finally {
      dispose();
    }
  };

  /** One `DELETE /files/{id}`, drained and disposed. A `404` or `410` is the provider saying it
   * no longer has the file (`BatchUpstreamNotFoundError`); any other refusal is the transport's
   * typed error, which `deleteInput` strips to its kind and status (`bareFailure`) and the
   * rejected-create path never lets leave. The id is path-encoded, so a value the provider
   * returned cannot address another route. */
  const deleteFile = async (fileId: string, ctx: CallContext | undefined): Promise<void> => {
    const { res, dispose } = await batchCall(
      t,
      `${files}/${encodeURIComponent(fileId)}`,
      { method: 'DELETE', notFoundIsBatch: true },
      ctx,
    );
    try {
      await res.text();
    } finally {
      dispose();
    }
  };

  /** The ONE best-effort delete of an input file whose batch create was rejected. It can never
   * fail the caller or outlast `boundMs`: it holds its own `AbortSignal.timeout` and a race against
   * the same bound, so the bound stands even for a transport that ignores the signal. Every error
   * is swallowed, a failure other than "the file is already gone" is reported once by class only. */
  const deleteRejectedInput = async (
    fileId: string,
    boundMs: number,
    onFailure: ((errorClass: string) => void) | undefined,
    ctx: CallContext | undefined,
  ): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new InputDeleteTimeoutError()), boundMs);
    });
    try {
      await Promise.race([
        deleteFile(fileId, {
          signal: AbortSignal.timeout(boundMs),
          ...(ctx?.traceId !== undefined ? { traceId: ctx.traceId } : {}),
        }),
        bound,
      ]);
    } catch (err) {
      if (!(err instanceof BatchUpstreamNotFoundError)) {
        try {
          onFailure?.(failureClass(err));
        } catch {
          // The caller's logging hook is not allowed to turn a cleanup into a failure.
        }
      }
    } finally {
      clearTimeout(timer);
    }
  };

  /** Stream one result file's JSONL through, yielding each item's outcome. A file
   * the batch does not have (no failures, or no successes) is simply skipped. */
  async function* linesOf(
    fileId: string | null,
    ctx: CallContext | undefined,
  ): AsyncGenerator<BatchItemOutcome> {
    if (fileId === null) return;
    const url = `${files}/${encodeURIComponent(fileId)}/content`;
    const { res, dispose } = await batchCall(t, url, { method: 'GET', notFoundIsBatch: true }, ctx);
    try {
      for await (const line of readJsonLines(bytesOf(res.body), MAX_LINE_BYTES)) {
        const outcome = toOutcome(t, line);
        if (outcome !== null) yield outcome;
      }
    } finally {
      dispose();
    }
  }

  return {
    limits: {
      maxItems: MAX_ITEMS,
      maxBytes: MAX_BYTES,
      customIdPattern: null,
      completionWindowMs: COMPLETION_WINDOW_MS,
      textOnly: false,
      // The create carries `metadata.polyrouter_job_id`, and the listing echoes it back.
      echoesJobId: true,
      cacheLevers: OPENAI_CACHE_LEVERS,
      // The limits this family has, as a static profile; the control plane's knobs supply the caps.
      admission: OPENAI_ADMISSION_PROFILE,
      // No post-create lag was seen on OpenAI's batch API: a not-found on a job it accepted is real.
      idVisibilityLagMs: 0,
    },

    async submit(input, ctx) {
      const model = input.model;
      const endpoint = upstreamEndpoint(t.protocol);
      const boundary = newBoundary();
      // One JSONL line per item, produced lazily: the upload streams from the
      // items already in memory and never writes a temp file (D15).
      const lines = (function* (): Generator<string> {
        for (const item of input.items) {
          yield `${JSON.stringify({
            custom_id: item.customId,
            method: 'POST',
            url: endpoint,
            body: t.translate.requestOut({ ...item.request, model, stream: false }),
          })}\n`;
        }
      })();
      const upload = await batchCall(
        t,
        files,
        {
          method: 'POST',
          body: multipartJsonl(
            boundary,
            'batch',
            `polyrouter-${input.jobId}.jsonl`,
            lines,
            // The creation-anchored expiry, in the form of OpenAI's own `curl` example for
            // `POST /v1/files`. Sent only when the caller asked for one: a request without
            // it is the bytes sent before this change. The range is the caller's to validate.
            input.inputExpiresAfterS !== undefined
              ? [
                  ['expires_after[anchor]', 'created_at'],
                  ['expires_after[seconds]', String(input.inputExpiresAfterS)],
                ]
              : [],
          ),
          contentType: `multipart/form-data; boundary=${boundary}`,
          notFoundIsBatch: false,
        },
        ctx,
      );
      let inputFileId: string;
      try {
        const file = asRecord(await upload.res.json());
        const id = file !== null ? asString(file['id']) : null;
        if (id === null) throw malformed('file object');
        inputFileId = id;
      } finally {
        upload.dispose();
      }

      const createBody = JSON.stringify({
        input_file_id: inputFileId,
        endpoint,
        completion_window: '24h',
        // The job id echoed back on every read and every list entry, which is
        // what lets reconciliation match a job by id rather than wait out its
        // window (D6). An opaque id — never anything a client authored.
        metadata: { [OPENAI_JOB_ID_KEY]: input.jobId },
        // The output file's lifetime, anchored at ITS creation (the moment the batch
        // finishes). Sent only when the caller asked for one, the same conditional-spread
        // shape as the Anthropic seam's beta headers; the range is the caller's to validate.
        ...(input.outputExpiresAfterS !== undefined
          ? { output_expires_after: { anchor: 'created_at', seconds: input.outputExpiresAfterS } }
          : {}),
      });
      let created: OpenedBatchCall;
      try {
        created = await batchCall(
          t,
          batches,
          {
            method: 'POST',
            body: createBody,
            notFoundIsBatch: false,
            idempotencyKey: input.jobId,
          },
          ctx,
        );
      } catch (err) {
        // The upstream ANSWERED with a rejection (a status), so no batch exists that could
        // reference the uploaded file: delete it, once, best-effort and bounded, then rethrow
        // the ORIGINAL error. A create that ended without an answer (a timeout, a network fault,
        // a caller abort) may have made a batch that does reference it, so nothing is deleted
        // and the upload's own expiry bounds the orphan. A caller that sets no bound deletes
        // nothing at all.
        if (
          input.rejectedDeleteTimeoutMs !== undefined &&
          err instanceof ProviderError &&
          err.status !== undefined
        ) {
          await deleteRejectedInput(
            inputFileId,
            input.rejectedDeleteTimeoutMs,
            input.onInputDeleteFailure,
            ctx,
          );
        }
        throw err;
      }
      const { res, dispose } = created;
      try {
        const meta = parseOpenAiBatch(await res.json());
        return {
          upstreamId: meta.id,
          status: meta.status,
          completionWindowMs: COMPLETION_WINDOW_MS,
          // Null whether or not `output_expires_after` was sent: its anchor is the output
          // file's creation, which is not knowable at submission, so the deadline is
          // honestly unknown rather than invented (D23; add-batch-admission-limits F2).
          resultsExpireAt: null,
        };
      } finally {
        dispose();
      }
    },

    async status(id, ctx): Promise<BatchStatusView> {
      const meta = await readBatch(id, ctx);
      return { status: meta.status, counts: meta.counts, resultsExpireAt: null };
    },

    async *results(id, ctx) {
      // Both files, streamed in turn: a partially-failed batch settles per item,
      // successes from the output file and failures from the error file (task 6.2).
      const meta = await readBatch(id, ctx);
      yield* linesOf(meta.outputFileId, ctx);
      yield* linesOf(meta.errorFileId, ctx);
    },

    async list(ctx): Promise<readonly BatchListEntry[]> {
      const { res, dispose } = await batchCall(
        t,
        `${batches}?limit=100`,
        { method: 'GET', notFoundIsBatch: false },
        ctx,
      );
      try {
        const json = asRecord(await res.json());
        const data =
          json !== null && Array.isArray(json['data']) ? (json['data'] as unknown[]) : [];
        const out: BatchListEntry[] = [];
        for (const raw of data) {
          const rec = asRecord(raw);
          if (rec === null || asString(rec['id']) === null) continue;
          const meta = parseOpenAiBatch(rec);
          out.push({
            upstreamId: meta.id,
            jobId: meta.jobId,
            status: meta.status,
            createdAt: meta.createdAt,
            // The listing's own item total (`request_counts.total`), null when it states none.
            total: asNumber(asRecord(rec['request_counts'])?.['total']),
          });
        }
        return out;
      } finally {
        dispose();
      }
    },

    async cancel(id, ctx) {
      const { res, dispose } = await batchCall(
        t,
        `${byId(id)}/cancel`,
        { method: 'POST', notFoundIsBatch: true },
        ctx,
      );
      try {
        await res.text();
      } finally {
        dispose();
      }
    },

    /** Delete a finished job's INPUT file (add-batch-admission-limits). The id comes from the
     * batch object, which this job's row provably owns, and is path-encoded, so what the provider
     * returned can only ever address `/files/<id>`. Output and error files are never read or
     * deleted here: a bridged delivery re-reads its result, and `/v1/batches` re-streams it. */
    async deleteInput(id, ctx): Promise<BatchInputDeletion> {
      try {
        const meta = await readBatch(id, ctx);
        // A batch object that names no input file leaves nothing to delete.
        if (meta.inputFileId === null) return 'already_gone';
        await deleteFile(meta.inputFileId, ctx);
        return 'deleted';
      } catch (err) {
        // The provider no longer has the batch or the file (a 404 or 410): gone, not a failure.
        // The status of a missing file is not documented, so both are read as gone (probe P-A2).
        if (err instanceof BatchUpstreamNotFoundError) return 'already_gone';
        throw bareFailure(err);
      }
    },
  };
};
