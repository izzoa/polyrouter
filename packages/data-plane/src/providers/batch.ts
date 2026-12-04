/**
 * The optional batch seam (add-batch-inference; provider-adapters delta). An
 * adapter MAY expose `batch` when its provider family has an asynchronous batch
 * API; the factory decides presence from the family, so a custom/local provider
 * never carries one. Items are the SAME `Normalized*` IR the chat path consumes
 * and are serialized by the translate module — the seam defines no request shape
 * of its own (invariant 2). Results stream per item, beyond the buffered-response
 * byte cap: no adapter ever buffers a whole result set.
 */
import type { BatchJobStatus } from '@polyrouter/shared';
import { capabilityDemandOf } from '../proxy/output-caps';
import type { NormalizedRequest, NormalizedResponse } from '../proxy/translate';
import type { CallContext } from './adapter';
import type { BatchAdmissionProfile } from './batch/admission-profiles';
import type { ProviderErrorKind } from './errors';

/** What an upstream can report: the job vocabulary minus polyrouter's two local
 * pre-acceptance states. */
export type BatchUpstreamStatus = Exclude<BatchJobStatus, 'submitting' | 'submission_unknown'>;

export interface BatchItem {
  /** The client-authored id, echoed by the upstream on every result line. Passes
   * through memory only — never stored, logged, or put in an error (D2). */
  readonly customId: string;
  readonly request: NormalizedRequest;
}

export interface BatchSubmitInput {
  readonly items: readonly BatchItem[];
  /** The external model id every item runs on. */
  readonly model: string;
  /** polyrouter's job id: the idempotency key where the upstream honours one, and
   * the metadata echo reconciliation searches for (D6). */
  readonly jobId: string;
  /** `anthropic-beta` values for this create, from configuration and never from a client
   * (add-bridge-cache-policy). Read ONLY by the Anthropic seam, which joins them into one
   * header; every other seam ignores them. */
  readonly betaHeaders?: readonly string[];
  /** Seconds the uploaded input file may live at the provider, counted from its creation
   * (add-batch-admission-limits). Plain and provider-neutral: a seam with no file plane ignores
   * it, and absent means the bytes sent before this change. Only the OpenAI seam turns it into
   * the provider's field; the range is the caller's to validate, not the adapter's. */
  readonly inputExpiresAfterS?: number;
  /** Seconds the batch's output file may live at the provider, counted from the file's creation.
   * Same rules as `inputExpiresAfterS`; a bridged create sets it, a `/v1/batches` create never
   * does. */
  readonly outputExpiresAfterS?: number;
  /** The bound, in milliseconds, on the ONE best-effort delete of an uploaded input file after
   * its create was rejected. Absent means that seam deletes nothing. Ignored by a seam with no
   * file plane. */
  readonly rejectedDeleteTimeoutMs?: number;
  /** Called once with an error CLASS name (never a message, body, credential or file id) when
   * the delete above fails. The data plane has no logger, so this is the one logging hook; the
   * seam contains every throw from it. */
  readonly onInputDeleteFailure?: (errorClass: string) => void;
}

export interface BatchSubmitResult {
  readonly upstreamId: string;
  readonly status: BatchUpstreamStatus | null;
  /** The provider's declared completion window for this job. */
  readonly completionWindowMs: number;
  /** The upstream's results-retention deadline, or null when it states none (D23). */
  readonly resultsExpireAt: Date | null;
}

export interface BatchCounts {
  readonly total: number;
  readonly completed: number;
  readonly failed: number;
}

export interface BatchStatusView {
  /** The mapped status, or null when the upstream's value has NO mapping — the
   * caller records `upstream_status_unknown` and keeps polling; null is never
   * terminal (D21). */
  readonly status: BatchUpstreamStatus | null;
  readonly counts: BatchCounts | null;
  readonly resultsExpireAt: Date | null;
}

/** One item's outcome, extracted from the results stream. A failed item carries
 * the taxonomy kind and the upstream status code only — never the upstream's
 * message text (the results pass-through renders a fixed message per kind). */
export type BatchItemOutcome =
  | {
      readonly customId: string;
      readonly ok: true;
      readonly statusCode: number;
      readonly response: NormalizedResponse;
    }
  | {
      readonly customId: string;
      readonly ok: false;
      readonly statusCode: number | null;
      readonly kind: ProviderErrorKind;
      /** True ONLY when the result positively reports the item failed: an item-level
       * error result, an item response with a non-2xx status, or an `error` object
       * (an error-file line, an error entry), whatever status it carries. False for
       * a 2xx result whose body could not be read, and for a line that names its
       * `custom_id` but carries neither a `response` nor an `error` (an unrecognised
       * or changed shape). Settlement bills by this mark and never by `statusCode`:
       * a null status covers both an error-file line and an unrecognised line, so it
       * cannot tell "the provider never completed it" from "this adapter could not
       * read it" (add-batch-cache-pricing, design D7). A new shape is never marked,
       * so a changed provider format over-records by one estimate per item rather
       * than recording a charged item as not billed (invariant 4). */
      readonly reportedFailed: boolean;
    };

/** One upstream job as its listing reports it — enough for `submission_unknown`
 * reconciliation to find a job by the id polyrouter attached at create time, or, where the
 * upstream echoes none, to find a one-item job by when it was created and how many items it
 * holds (add-batch-bridge D10). */
export interface BatchListEntry {
  readonly upstreamId: string;
  /** polyrouter's job id if the upstream echoes it (idempotency key / metadata), else null. */
  readonly jobId: string | null;
  readonly status: BatchUpstreamStatus | null;
  /** The upstream's own creation instant for the job. NULL when the listing omits or malforms
   * it — never a guessed, defaulted or locally-clocked value, because a match decides on it. */
  readonly createdAt: Date | null;
  /** The number of items the job holds, as the listing reports it (for Anthropic the sum of
   * its processing, succeeded, errored, canceled and expired counts). NULL when the listing
   * omits or malforms it — never zero. */
  readonly total: number | null;
}

/** The upstream no longer knows the job (retention ended, or it was never
 * created). Distinct from a provider fault: a caller maps it to `results_expired`
 * / `submit_lost` rather than to the breaker-classified taxonomy. */
export class BatchUpstreamNotFoundError extends Error {
  constructor(message = 'upstream batch not found') {
    super(message);
    this.name = 'BatchUpstreamNotFoundError';
  }
}

/** The upstream refused a cancel request for this account (OpenRouter answers `403 Batch
 * cancellation is not enabled for this organization` where the feature is off). A typed seam
 * outcome beside `BatchUpstreamNotFoundError`, NOT a `ProviderError`: a refusal is a fact about
 * one route for one account, never a provider fault, so it must not enter the breaker-classified
 * taxonomy or the fallback walk (fix-openrouter-batch-visibility-lag D6).
 *
 * It carries the numeric status only. Its message asserts no cause (a `403` may also mean a
 * restricted key), and it holds no body, credential or request id: the upstream's text is
 * withheld by policy (invariant 8). */
export class BatchCancelRefusedError extends Error {
  readonly status: number;
  constructor(status: number) {
    super('the upstream refused the cancel request');
    this.name = 'BatchCancelRefusedError';
    this.status = status;
  }
}

/** Which prompt-cache levers a seam's ITEM WIRE has (add-bridge-cache-policy). Callers read
 * this declaration, never a provider's kind, protocol or URL. */
export interface CacheLevers {
  /** The item carries `cache_control` markers that have a lifetime. Exactly that fact makes a
   * marker's TTL a fact about the paid item, so it alone gates the layout check, the rewrite,
   * the recorded `cache_ttl` and the ceiling's x2. */
  readonly ttl: boolean;
  /** The item may carry `prompt_cache_key`. */
  readonly cacheKey: boolean;
}

/** What an upstream accepts, so the ingress can refuse BEFORE a job row exists.
 * Null = the upstream documents no bound (polyrouter's own config still applies). */
export interface BatchLimits {
  readonly maxItems: number | null;
  readonly maxBytes: number | null;
  /** A `custom_id` grammar the upstream enforces (Anthropic: `^[a-zA-Z0-9_-]{1,64}$`). */
  readonly customIdPattern: RegExp | null;
  /** The upstream's completion window (both shipped APIs: 24h) — declared, so
   * the job row can carry it BEFORE the create (the D6 order). */
  readonly completionWindowMs: number;
  /** True when the upstream's BATCH API accepts text only (prepare-bridge-seams
   * D6) — a property of that API, not of the model, which may well take images on
   * the synchronous path (OpenRouter: text-only batch, vision-capable sync).
   * REQUIRED, so every batch factory states it at compile time and a new adapter
   * cannot omit it. A caller decides a violation with `violatesBatchLimits`. */
  readonly textOnly: boolean;
  /** True when the upstream's listing echoes polyrouter's job id back (OpenAI's `metadata`),
   * so a `submission_unknown` job can be found by identity and an orphan it finds is safe to
   * cancel (add-batch-bridge D10). False where the listing echoes nothing (Anthropic,
   * OpenRouter): a job there can only be reconciled by a match, which is not proof of
   * identity. REQUIRED, like `textOnly`, so a new adapter states it at compile time. */
  readonly echoesJobId: boolean;
  /** The seam's prompt-cache levers. REQUIRED, like `textOnly` and `echoesJobId`, so a new
   * adapter states them at compile time. */
  readonly cacheLevers: CacheLevers;
  /** What this family limits and whether every call against it counts, as a static profile
   * (add-batch-admission-limits, design D3). REQUIRED, like the declarations above, so a new
   * adapter states it at compile time and cannot omit it. The numbers are not here: the control
   * plane's `batch-admission` knobs supply them. */
  readonly admission: BatchAdmissionProfile;
  /** How long, in whole milliseconds, a job this seam has just accepted may stay invisible by
   * id: a status read of a job the create returned a `202` for can answer not-found for a short
   * while (OpenRouter's does, about four seconds). The poller reads a not-found as "not visible
   * yet" rather than as proof the job never ran until that long after the create timeout has
   * passed (fix-openrouter-batch-visibility-lag). 0 means no lag is known. REQUIRED, like the
   * declarations above, so a new adapter states it at compile time and cannot omit it. */
  readonly idVisibilityLagMs: number;
}

/** Whether `request` breaks what the batch upstream documents it accepts, decided
 * BEFORE any job row, reservation, or upstream call exists (prepare-bridge-seams).
 * Today the one content limit is text-only: a request that DEMANDS VISION — an image
 * anywhere in its normalized form, including inside a tool result or the system
 * prompt — violates a text-only seam. The test is `capabilityDemandOf`, the ONE image
 * walk the router's deliverability already uses (`fallback-routing`); this function
 * never writes a second one, so two predicates cannot drift on one question. Pure:
 * it does not modify `request`.
 *
 * It reads only the flag, so it takes `Pick<BatchLimits, 'textOnly'>`: a full
 * `BatchLimits` (an adapter's `limits`) is accepted as is, and the `/v1/batches`
 * ingress, which carries just the flag in its bounds, calls it without inventing the
 * limits it never reads. */
export function violatesBatchLimits(
  limits: Pick<BatchLimits, 'textOnly'>,
  request: NormalizedRequest,
): boolean {
  return limits.textOnly && capabilityDemandOf(request).includes('vision');
}

/** What `deleteInput` reports: the input file was deleted, or the provider no longer has it. */
export type BatchInputDeletion = 'deleted' | 'already_gone';

export interface BatchAdapter {
  readonly limits: BatchLimits;
  /** Create the upstream job. Classifies through the provider-error taxonomy like
   * any provider call (a rejected create is an ordinary upstream failure). */
  submit(input: BatchSubmitInput, ctx?: CallContext): Promise<BatchSubmitResult>;
  /** Breaker-neutral status probe (D14). */
  status(upstreamId: string, ctx?: CallContext): Promise<BatchStatusView>;
  /** Streamed per-item outcomes keyed by the echoed `custom_id`; NOT subject to
   * the buffered byte cap; may repeat a `custom_id` (the caller deduplicates). */
  results(upstreamId: string, ctx?: CallContext): AsyncIterable<BatchItemOutcome>;
  /** Bounded, most-recent-first listing for reconciliation (D6). */
  list(ctx?: CallContext): Promise<readonly BatchListEntry[]>;
  cancel(upstreamId: string, ctx?: CallContext): Promise<void>;
  /** OPTIONAL (add-batch-admission-limits): delete a finished job's INPUT file at the provider.
   * Implemented by the OpenAI seam only, the one family whose prompt sits in a file; a caller
   * that finds none treats the cleanup as skipped without an upstream call. A file the provider
   * no longer has is `'already_gone'`, not a failure; any other failure is a typed provider
   * error that carries no body, credential or file id. Never reads or deletes an output or
   * error file. */
  deleteInput?(upstreamId: string, ctx?: CallContext): Promise<BatchInputDeletion>;
}

/**
 * Map an upstream's status token through a per-adapter table into the fixed
 * vocabulary. The table is typed over the upstream's DOCUMENTED status list, so
 * the compiler enforces totality over that list; anything outside it (a new value
 * the upstream ships tomorrow) is null — recorded as `upstream_status_unknown`,
 * never guessed terminal.
 */
export function mapUpstreamStatus<K extends string>(
  table: Readonly<Record<K, BatchUpstreamStatus>>,
  raw: unknown,
): BatchUpstreamStatus | null {
  if (typeof raw !== 'string') return null;
  return Object.prototype.hasOwnProperty.call(table, raw) ? table[raw as K] : null;
}
