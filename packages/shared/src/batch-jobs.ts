/**
 * Batch-job vocabulary (add-batch-inference). Shared by the schema CHECKs, the
 * persistence seam, the poller, the API's batch object, and the dashboard — one
 * definition, so a status the database admits is exactly a status the code
 * handles, and vice versa.
 */

/** A job's lifecycle. `submitting` → (`submission_unknown`) → `validating` →
 * `in_progress` → `finalizing` → a terminal state; `cancelling` holds until the
 * partial settlement is durable. Terminal means DEFINITIVE — the upstream said so
 * and settlement is durable — never a local guess. */
export const BATCH_JOB_STATUSES = [
  'submitting',
  'submission_unknown',
  'validating',
  'in_progress',
  'finalizing',
  'completed',
  'failed',
  'expired',
  'cancelling',
  'cancelled',
] as const;
export type BatchJobStatus = (typeof BATCH_JOB_STATUSES)[number];

/** The states in which a job holds no further work — and no reservation. */
export const BATCH_JOB_TERMINAL_STATUSES = ['completed', 'failed', 'expired', 'cancelled'] as const;
export type BatchJobTerminalStatus = (typeof BATCH_JOB_TERMINAL_STATUSES)[number];

export function isBatchJobTerminal(status: BatchJobStatus): status is BatchJobTerminalStatus {
  return (BATCH_JOB_TERMINAL_STATUSES as readonly string[]).includes(status);
}

/** The states in which a job still holds work (and a reservation): every status that is not
 * terminal. DERIVED from the two lists above, never a second hand-typed copy, so the bridge's
 * claim index (`batch_job_bridge_claim_unique`) and every other partial predicate over a live
 * row can only ever agree with `BATCH_JOB_TERMINAL_STATUSES` (add-batch-bridge). */
export const BATCH_JOB_NON_TERMINAL_STATUSES = BATCH_JOB_STATUSES.filter(
  (s): s is Exclude<BatchJobStatus, BatchJobTerminalStatus> => !isBatchJobTerminal(s),
);

/** Where a job came from (add-batch-bridge): `api` is a `/v1/batches` job the caller
 * created and polls itself; `bridge` is the one-item job the batch bridge submits on behalf
 * of an interactive request. Closed at the database (`batch_job_origin_valid`); an `api` row
 * carries no bridge state (`batch_job_api_has_no_bridge_state`). */
export const BATCH_JOB_ORIGINS = ['api', 'bridge'] as const;
export type BatchJobOrigin = (typeof BATCH_JOB_ORIGINS)[number];

/** The cache lifetime a bridged job's submitted item carried (add-bridge-cache-policy): a fact
 * about the paid item, set once at the row's insert and never changed. `1h` when any marker is
 * a one-hour marker, `5m` when it has markers and none is. NULL (outside this list) means the
 * item carries no marker, or its seam declares no TTL lever. Closed at the database
 * (`batch_job_cache_ttl_valid`). */
export const BATCH_JOB_CACHE_TTLS = ['5m', '1h'] as const;
export type BatchJobCacheTtl = (typeof BATCH_JOB_CACHE_TTLS)[number];

/** The turn a bridged row belongs to (add-bridge-fallback): its first attempt's job id. A row
 * written before the walk (or by an older image) carries no turn id and reads as its own
 * single-attempt turn. */
export function turnOf(row: { readonly id: string; readonly bridgeTurnId: string | null }): string {
  return row.bridgeTurnId ?? row.id;
}

/** The shape of every item in a batch — the caller's protocol. */
export const BATCH_ENDPOINTS = ['/v1/chat/completions', '/v1/messages'] as const;
export type BatchEndpoint = (typeof BATCH_ENDPOINTS)[number];

/** Why a job failed, fixed vocabulary: the provider-error taxonomy for a rejected
 * submit (mirrors `PROVIDER_ERROR_KINDS` in the data plane, which cannot be
 * imported here), plus the batch-only kinds. Its compile-time link to the data-plane
 * list is `BATCH_KIND_OF` (`control-plane/src/batch/batch-error-kind.ts`), a total
 * `Record<ProviderErrorKind, BatchJobErrorKind>`: a new provider kind without a batch
 * mapping is a build error, not a CHECK violation at runtime. The four plan kinds
 * (classify-plan-quota-errors) are deliberately NOT listed here: batch is unreachable
 * for a dialect row, and `BATCH_KIND_OF` maps them to `upstream_rejected`, so no
 * migration is needed. */
export const BATCH_JOB_ERROR_KINDS = [
  // provider-error taxonomy — a rejected create classifies like any provider call
  'auth',
  'permission',
  'rate_limit',
  'unavailable',
  'bad_request',
  'unknown_model',
  'insufficient_funds',
  'content_policy',
  'policy_block',
  'upstream_rejected',
  // fix-bad-request-dead-end: this mirror has NO compile-time link to
  // PROVIDER_ERROR_KINDS, and the batch transport is byte-bounded too — so a submit
  // that hits the ceiling raises this kind and the CHECK constraint below would
  // reject the durable settlement write without it.
  'oversized_response',
  'credential',
  // batch-only
  'submit_lost', // the upstream provably never received the create
  'submit_unresolved', // reconciliation window elapsed with no answer either way
  'upstream_status_unknown', // an unmapped upstream status; NOT terminal on its own
  'provider_missing', // the provider row was deleted while the job was in flight
  // add-bridge-fallback (design D8): written ONLY by the bridge's deadline cancel, for a
  // cancelled attempt that settled no item. A fallback trigger: the walk tries the next entry.
  'bridge_deadline',
] as const;
export type BatchJobErrorKind = (typeof BATCH_JOB_ERROR_KINDS)[number];

/**
 * The completion window every batch provider polyrouter supports documents: a batch
 * may take up to 24 hours (add-batch-mode-help).
 *
 * ONE declaration, referenced by each adapter and by the dashboard's help text. The
 * adapters each declared their own copy of this number, which meant a fourth adapter
 * with a different window would have left the interface quietly asserting a figure
 * that provider does not honour. Sharing it makes that drift unrepresentable rather
 * than merely detectable: a provider needing a different window has to introduce a
 * per-provider one deliberately, and the test in the data plane fails until it does.
 *
 * It lives here because the frontend depends on `@polyrouter/shared` and NOT on
 * `@polyrouter/data-plane`, so this is the only place both sides can read.
 */
export const BATCH_COMPLETION_WINDOW_MS = 86_400_000;

/** How that window is written for a reader. Kept beside the number so the two cannot
 * disagree — a change to one is a visible change to the other. */
export const BATCH_COMPLETION_WINDOW_TEXT = '24 hours';
