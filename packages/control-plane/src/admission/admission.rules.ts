import type { AdmissionDimension, BatchAdmissionProfile } from '@polyrouter/data-plane';
import { capOf, type AdmissionRuntime } from './admission.config';

// The pure rules of the batch admission gate (add-batch-admission-limits, Phase B, design D3, D4).
// No Redis, no clock, no configuration read: a function of its arguments, so each rule is
// unit-testable at its edges and the Lua scripts (`admission.scripts.ts`) and the service
// (`batch-admission.service.ts`) share ONE definition of every decision they make.

/** One of the five limits a family can declare (`AdmissionDimension['id']`). */
export type AdmissionDimensionId = AdmissionDimension['id'];

/** What a job contributes to a dimension, read off the job's own row. Integers only: nothing
 * prompt-shaped can reach a counter through here. */
export interface AdmissionJobAmounts {
  /** The number of requests in the job (`batch_job.item_count`). */
  readonly itemCount: number;
  /** The job's `chars/4` routing estimate (`batch_job.estimated_input_tokens`): never a
   * tokenizer count, never a generative call (invariant 9). */
  readonly estimatedInputTokens: number;
}

/** The dimensions whose cap is set, in profile order. A zero or unknown knob means the dimension
 * is off, so it is neither read nor written, and a profile with none left is inert. */
export function activeDimensions(
  profile: BatchAdmissionProfile,
  runtime: Pick<AdmissionRuntime, 'caps'>,
): readonly AdmissionDimension[] {
  return profile.dimensions.filter((d) => capOf(runtime, d.knob) > 0);
}

/** A whole, non-negative number: a window or gauge holds counts, and a script reads them as
 * decimal integers (a fraction or an exponent would be an argument error inside Redis). */
function wholeCount(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

/**
 * What one job adds to a dimension. A window counts one event per call (a create, and for
 * Anthropic each later call, which `countCalls` notes on its own); `concurrent_jobs` holds 1; a
 * gauge of requests holds the job's item count; a gauge of tokens holds its `chars/4` estimate.
 */
export function amountOf(
  dimension: Pick<AdmissionDimension, 'id'>,
  job: AdmissionJobAmounts,
): number {
  switch (dimension.id) {
    case 'creates':
    case 'requests':
    case 'concurrent_jobs':
      return 1;
    case 'queued_requests':
      return wholeCount(job.itemCount);
    case 'queued_tokens':
      return wholeCount(job.estimatedInputTokens);
  }
}

/**
 * Whether one job's own amount exceeds a gauge's WHOLE cap, so it could not fit even an empty
 * counter. Such a request is admitted (and reserves its amount like any hold) and the provider
 * decides: refusing it would wedge it for ever, and admission never makes a request impossible
 * (design D3). Every refusal the gate gives is therefore one a later retry can succeed after.
 */
export function couldNeverFit(amount: number, cap: number): boolean {
  return amount > cap;
}

/** Why a dimension refused: a window (the time until the event that frees a slot leaves it), or a
 * gauge (nobody knows when a running job ends). */
export type AdmissionRefusal =
  { readonly kind: 'window'; readonly retryAfterMs: number } | { readonly kind: 'gauge' };

/** The longest `Retry-After` the gate ever gives, in seconds: the common clients ignore more (the
 * proxy's own clamp, `retryAfterValue` in `proxy/proxy-errors.ts`). */
export const ADMISSION_RETRY_AFTER_MAX_S = 60;

/**
 * The `Retry-After` of a refusal, in whole seconds. A window refusal rounds the milliseconds until
 * the freeing event leaves UP (so a client that waits that long finds room) and clamps to 1 to 60;
 * a gauge refusal gives `BATCH_ADMISSION_RETRY_AFTER_S`. Never the provider's own value.
 */
export function retryAfterOf(
  refusal: AdmissionRefusal,
  runtime: Pick<AdmissionRuntime, 'retryAfterS'>,
): number {
  if (refusal.kind === 'gauge') return runtime.retryAfterS;
  const seconds = Math.ceil(refusal.retryAfterMs / 1000);
  if (!Number.isFinite(seconds)) return ADMISSION_RETRY_AFTER_MAX_S;
  return Math.min(ADMISSION_RETRY_AFTER_MAX_S, Math.max(1, seconds));
}

// -- Keys ----------------------------------------------------------------------------------------

/** Every admission key lives under this prefix, so one `SCAN` pattern finds them all. */
export const ADMISSION_KEY_PREFIX = 'batch:adm:';

/** The field of a gauge hash that holds the running total of its holds. A job id is a UUID, so it
 * can never be this name. */
export const GAUGE_TOTAL_FIELD = '__t';

/** How long past its window a window key lives after its last write (design D4). */
export const WINDOW_KEY_GRACE_MS = 60_000;

/** The lifetime of a gauge key: longer than a job's completion window, its margin and the six hour
 * `submission_unknown` bound together, so a live hold never expires under its job. Refreshed on
 * every reserve and every heal (design D4). */
export const GAUGE_KEY_TTL_MS = 72 * 3_600_000;

/** How old a gauge hold must be before the heal may remove it for want of a row that backs it
 * (design D5): a hold legitimately exists between its reserve and its row's insert, a matter of
 * milliseconds, so a minute is far more than that race and short against the heal interval. The
 * age is the `atMs` stored in the hold, read against the Redis server's clock. */
export const HEAL_GRACE_MS = 60_000;

/** The shape each dimension's key and release depend on. Every family's profile draws from these
 * five; `admission.rules.spec.ts` pins that the three profiles agree with this table, so a new
 * dimension cannot be declared without a layout here. */
export const DIMENSION_LAYOUT: Readonly<
  Record<AdmissionDimensionId, Pick<AdmissionDimension, 'kind' | 'scope'>>
> = Object.freeze({
  creates: { kind: 'window', scope: 'provider' },
  requests: { kind: 'window', scope: 'provider' },
  concurrent_jobs: { kind: 'gauge', scope: 'provider' },
  queued_requests: { kind: 'gauge', scope: 'provider' },
  queued_tokens: { kind: 'gauge', scope: 'model' },
});

/** The lifetime a dimension's key is given on every write: its window plus the grace, or the fixed
 * gauge lifetime. */
export function ttlOf(dimension: Pick<AdmissionDimension, 'kind' | 'windowMs'>): number {
  return dimension.kind === 'window'
    ? (dimension.windowMs ?? 0) + WINDOW_KEY_GRACE_MS
    : GAUGE_KEY_TTL_MS;
}

/** An id as it appears in a key: it must be a plain, non-empty token. A brace would move the hash
 * tag, so the two ids of one provider row would stop sharing a slot. Ids are UUIDs or Better Auth
 * identifiers in practice; the guard turns a violation into a loud error rather than a key that
 * silently lands in another counter. */
function idPart(label: string, id: string): string {
  if (id.length === 0 || id.includes('{') || id.includes('}')) {
    throw new TypeError(`admission key: ${label} must be a non-empty id without a brace`);
  }
  return id;
}

/**
 * The Redis key of one dimension of one provider row of one owner:
 * `batch:adm:{<owner>:<provider>}:<dimension>`, plus `:<model>` for a per-model dimension. The
 * owner id is in every key, so a tenant's counter is invisible to another tenant (invariant 5), and
 * the hash tag holds both ids so one multi-key script is cluster-safe. A key carries ids and a
 * dimension name only, never anything prompt-shaped (invariant 8).
 */
export function keyOf(
  ownerUserId: string,
  providerId: string,
  dimension: Pick<AdmissionDimension, 'id' | 'scope'>,
  modelId?: string,
): string {
  const base = `${ADMISSION_KEY_PREFIX}{${idPart('owner id', ownerUserId)}:${idPart('provider id', providerId)}}:${dimension.id}`;
  if (dimension.scope !== 'model') return base;
  if (modelId === undefined) {
    throw new TypeError(`admission key: ${dimension.id} is per model and needs a model id`);
  }
  return `${base}:${modelId}`;
}

/** The keys of every dimension of one provider row, and of one model of it when `modelId` is
 * given. A release removes a job from the keys it may have used and needs neither the provider's
 * family nor its row, so it asks for them all: a key the family never used holds no such job. */
export type AdmissionKeys = {
  readonly [K in Exclude<AdmissionDimensionId, 'queued_tokens'>]: string;
} & {
  readonly queued_tokens?: string;
};

export function keysOf(ownerUserId: string, providerId: string, modelId?: string): AdmissionKeys {
  const at = (id: AdmissionDimensionId): string =>
    keyOf(ownerUserId, providerId, { id, scope: DIMENSION_LAYOUT[id].scope }, modelId);
  return {
    creates: at('creates'),
    requests: at('requests'),
    concurrent_jobs: at('concurrent_jobs'),
    queued_requests: at('queued_requests'),
    ...(modelId === undefined ? {} : { queued_tokens: at('queued_tokens') }),
  };
}
