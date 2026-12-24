import {
  BatchUpstreamNotFoundError,
  PROVIDER_ERROR_KINDS,
  ProviderError,
  getAdapter,
  replayBufferedStream,
  type BatchItemOutcome,
  type NormalizedResponse,
  type ProviderErrorKind,
} from '@polyrouter/data-plane';
import type { BatchJobTurnRow, PersistencePort, Principal } from '@polyrouter/shared/server';
import type { BatchService } from '../batch/batch.service';
import { bridgedCustomId } from '../batch/bridged-outcome';
import {
  ProxyError,
  batchExpired,
  batchFailed,
  bridgeError,
  bridgedItemError,
  internalError,
} from '../proxy/proxy-errors';
import type { BridgeProtocol } from './bridge.types';
import { isDeadlineCut } from './deadline-rule';

// Delivery of a bridged job's outcome (add-batch-bridge, design D13, D16, tasks 9.1 and 9.2).
//
// A terminal job answers its waiter, or its retry, with exactly one of: the result the upstream
// holds for the job's one item, rendered exactly as a synchronous answer; or a fixed, protocol-
// shaped failure with an honest retry signal. Nothing is read from polyrouter's own storage: the
// result is re-read from the UPSTREAM at each delivery (invariant 8, `batch-bridge`), as the item
// whose `custom_id` is the job's derived token, passes through memory only, and is never kept.
//
// This module decides and renders. It binds nothing, registers nothing and stamps nothing: the
// service owns the waiter, the header binding and the delivered stamp.

/** What a delivery gives the attempt. `delivery` says whether a failure answers for the JOB (its
 * outcome, delivered) or is only a failed read of it (the claim still owes the answer, so nothing
 * is stamped and a retry reads again). */
export type DeliveryResult =
  | { readonly kind: 'wire'; readonly wire: unknown }
  | { readonly kind: 'frames'; readonly frames: AsyncGenerator<string> }
  | { readonly kind: 'error'; readonly error: ProxyError; readonly delivery: boolean };

/** What a terminal row says to answer with before any upstream call. */
export type RowAnswer =
  /** An item settled: it is re-read from the upstream. */
  | { readonly kind: 'read' }
  /** The job ended with nothing to read: this is its answer. */
  | { readonly kind: 'error'; readonly error: ProxyError };

const PROVIDER_KINDS: ReadonlySet<string> = new Set(PROVIDER_ERROR_KINDS);

/** The provider-error kind a job's stored error kind names, or null for the batch-only kinds
 * (`submit_lost`, `submit_unresolved`, `upstream_status_unknown`, `provider_missing`,
 * `bridge_deadline`). A rejected create, and a bridged job's failed item, store the provider kind
 * through `BATCH_KIND_OF`, which maps each to a kind in both. */
export function providerKindOf(errorKind: string | null): ProviderErrorKind | null {
  return errorKind !== null && PROVIDER_KINDS.has(errorKind)
    ? (errorKind as ProviderErrorKind)
    : null;
}

/**
 * What a TERMINAL bridged row answers with, from the row alone (design D13). The owner's cancel
 * and a bridge-initiated cancel are decided before this, by the caller, because they outrank
 * everything here and depend on the claim.
 *
 * - An item settled (completed or failed): read it from the upstream.
 * - A deadline cut with no item (add-bridge-fallback D9): `batch_expired`, like an expiry.
 * - `expired`: `batch_expired`, retryable (a retry is new, capped work).
 * - `completed` with nothing settled and its claim still open: the upstream ended it but its
 *   results were gone when settlement read them, so `410 batch_results_expired` (a retry would be
 *   new paid work the agent must choose). With its claim closed at the transition: the readable
 *   results held no line carrying the job's `custom_id`, so `batch_failed`, retryable.
 * - `failed`: a rejected create (the stored kind is a provider kind) is that kind's mapped error
 *   with `x-should-retry` by kind and `Retry-After` for a transient one; anything else (`submit_*`,
 *   `provider_missing`, an upstream-reported `failed` with no item) is `batch_failed`, retryable.
 * - Anything else a terminal row cannot be: `batch_failed`, retryable.
 */
export function answerFor(job: BatchJobTurnRow, retryAfterS: number): RowAnswer {
  if (job.completedCount + job.failedCount > 0) return { kind: 'read' };
  if (isDeadlineCut(job)) return { kind: 'error', error: batchExpired(retryAfterS) };
  const retryable = (): RowAnswer => ({
    kind: 'error',
    error: batchFailed({ retry: true, retryAfterS }),
  });
  switch (job.status) {
    case 'expired':
      return { kind: 'error', error: batchExpired(retryAfterS) };
    case 'completed':
      return job.bridgeClosedAt === null
        ? { kind: 'error', error: bridgeError('batch_results_expired') }
        : retryable();
    case 'failed': {
      const kind = providerKindOf(job.errorKind);
      return kind === null
        ? retryable()
        : { kind: 'error', error: bridgedItemError({ kind }, { retryAfterS }) };
    }
    default:
      return retryable();
  }
}

/** The collaborators a delivery reads through: the owner-scoped provider lookup, and the batch
 * service's `batchFor`, which builds the adapter exactly as polling and settlement do. */
export interface DeliveryDeps {
  readonly db: Pick<PersistencePort, 'providers'>;
  readonly batch: Pick<BatchService, 'batchFor'>;
}

export interface DeliveryInput {
  readonly principal: Principal;
  /** The terminal row that answers: the head of the attempt's turn, its final attempt. */
  readonly job: BatchJobTurnRow;
  /** THIS attempt's client protocol: a retry's rendering follows its own request. */
  readonly protocol: BridgeProtocol;
  /** The attempt streams: the result is built as frames, in full, before the first is written. */
  readonly stream: boolean;
  /** This attempt's own `stream_options.include_usage`. */
  readonly includeUsage: boolean;
  /** `BRIDGE_RETRY_AFTER_S`. */
  readonly retryAfterS: number;
  /** The client's abort: it cancels the upstream read, nothing else. */
  readonly signal: AbortSignal;
  /** The clock, for the retention check. */
  readonly now?: Date;
}

/** What the upstream read found for the job's one item. */
type ItemRead =
  | { readonly kind: 'item'; readonly outcome: BatchItemOutcome }
  /** The upstream no longer holds the results (retention, a removed provider). */
  | { readonly kind: 'gone' }
  /** Nothing readable: the job has no upstream id, or its id has not verified its echo, or the
   * readable results hold no line carrying the job's `custom_id`. */
  | { readonly kind: 'absent' };

/**
 * Reads the job's one item from the upstream: the line whose `custom_id` is the derived token.
 * Never reads for a job with no upstream id or with an id that has not verified its echo (it may
 * name a stranger's batch: `batch-inference`, "no results read for an unverified match"), and
 * never past the retention deadline, so no upstream call is made for either.
 */
async function readItem(deps: DeliveryDeps, input: DeliveryInput): Promise<ItemRead> {
  const { job, principal } = input;
  if (job.upstreamBatchId === null || job.bridgeEchoUnverified) return { kind: 'absent' };
  const now = (input.now ?? new Date()).getTime();
  if (job.resultsExpireAt !== null && job.resultsExpireAt.getTime() <= now) {
    return { kind: 'gone' };
  }
  const provider = await deps.db.providers.findById(principal, job.providerId);
  if (provider === null) return { kind: 'gone' };
  const batch = await deps.batch.batchFor(principal, provider);
  const customId = bridgedCustomId(job.id);
  const results = batch.results(job.upstreamBatchId, { signal: input.signal });
  const lines = results[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await lines.next();
      if (next.done === true) return { kind: 'absent' };
      if (next.value.customId === customId) return { kind: 'item', outcome: next.value };
    }
  } finally {
    // The first matching line is all there is: release the upstream's body at once.
    await lines.return?.().catch(() => undefined);
  }
}

/** Renders a delivered result in the attempt's protocol, exactly as a synchronous answer. Built
 * in full before any byte is written: a stream's frames are all materialised first. */
async function render(input: DeliveryInput, response: NormalizedResponse): Promise<DeliveryResult> {
  const client = getAdapter(input.protocol);
  // The job's submission time, never the clock: a redelivery is byte-identical, and a stream's
  // `created` is when the work was asked for (design D13).
  const created = Math.floor(input.job.submittedAt.getTime() / 1000);
  if (!input.stream) {
    return { kind: 'wire', wire: client.responseOut(response, { created }) };
  }
  const replay = await replayBufferedStream(client, response, {
    created,
    includeUsage: input.includeUsage,
  });
  if (replay.kind === 'failed') return { kind: 'error', error: internalError(), delivery: false };
  return { kind: 'frames', frames: replay.frames };
}

const isNotSupported = (err: ProxyError): boolean => err.code === 'batch_not_supported';

/**
 * Delivers a terminal bridged row's outcome (design D13, D16). Never throws for a job outcome or
 * an upstream failure: each is returned as a `DeliveryResult`, so the caller decides what to stamp
 * and write. Only the client's own abort is rethrown, because nothing is written for it.
 */
export async function deliverTerminal(
  deps: DeliveryDeps,
  input: DeliveryInput,
): Promise<DeliveryResult> {
  const answer = answerFor(input.job, input.retryAfterS);
  if (answer.kind === 'error') return { kind: 'error', error: answer.error, delivery: true };
  let read: ItemRead;
  try {
    read = await readItem(deps, input);
  } catch (err) {
    if (input.signal.aborted) throw err;
    return readFailure(err, input.retryAfterS);
  }
  switch (read.kind) {
    case 'gone':
      // Results past retention, whether settlement or this re-read found them gone.
      return { kind: 'error', error: bridgeError('batch_results_expired'), delivery: true };
    case 'absent':
      // An item settled, yet the upstream now holds no line for it (or none may be read): the job
      // has nothing to deliver, and a retry is new work.
      return {
        kind: 'error',
        error: batchFailed({ retry: true, retryAfterS: input.retryAfterS }),
        delivery: true,
      };
    case 'item': {
      const outcome = read.outcome;
      // A failed item is its kind's mapped provider error with `x-should-retry` by kind and NO
      // `Retry-After` for any kind (U6 Q9): only a rejected create passes one.
      if (!outcome.ok) {
        return { kind: 'error', error: bridgedItemError({ kind: outcome.kind }), delivery: true };
      }
      return await renderResult(input, outcome.response);
    }
  }
}

async function renderResult(
  input: DeliveryInput,
  response: NormalizedResponse,
): Promise<DeliveryResult> {
  try {
    return await render(input, response);
  } catch {
    // A serialization failure of a result the upstream completed: nothing a retry can change.
    return { kind: 'error', error: internalError(), delivery: false };
  }
}

/** A failed READ of the job's result (not the job's outcome): the claim still owes the answer, so
 * nothing is stamped and a retry reads again. A classified upstream failure keeps its mapped
 * status and a retry signal by kind; a build refusal keeps its fixed message; anything else is a
 * retryable `batch_failed`. */
function readFailure(err: unknown, retryAfterS: number): DeliveryResult {
  if (err instanceof BatchUpstreamNotFoundError) {
    return { kind: 'error', error: bridgeError('batch_results_expired'), delivery: true };
  }
  if (err instanceof ProviderError) {
    return { kind: 'error', error: bridgedItemError(err, { retryAfterS }), delivery: false };
  }
  if (err instanceof ProxyError && !isNotSupported(err)) {
    return { kind: 'error', error: err, delivery: false };
  }
  return {
    kind: 'error',
    error: batchFailed({ retry: true, retryAfterS }),
    delivery: false,
  };
}
