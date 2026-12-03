/**
 * What each batch family LIMITS, declared as a static profile (add-batch-admission-limits, Phase B,
 * design D3). A limit is a dimension: a count of events in a rolling window, or a quantity
 * currently held by the family's non-terminal jobs. This module owns the SHAPE of a family's
 * limits and the name of the environment variable that carries each cap; it owns no number. The
 * control plane's `batch-admission` configuration supplies the caps, and its admission service
 * enforces them, so the data plane reads no configuration and calls no Redis.
 *
 * A profile is a constant per family, read from a provider ROW's family without building an
 * adapter or decrypting a credential (the heal needs exactly that), the way `batchCacheLeversFor`
 * reads a seam's cache levers. Every seam also states its profile on `BatchLimits.admission`, which
 * is REQUIRED, so a new batch factory declares one at compile time and cannot omit it.
 */

/** One limit a family has. `window`: events in a rolling window (`creates` per hour, `requests`
 * per minute). `gauge`: a quantity held right now by non-terminal jobs. */
export interface AdmissionDimension {
  readonly id: 'creates' | 'requests' | 'concurrent_jobs' | 'queued_requests' | 'queued_tokens';
  readonly kind: 'window' | 'gauge';
  /** The window's length. Present for a window and absent for a gauge. */
  readonly windowMs?: number;
  /** What one counter covers: a provider row, or one model of it (a per-model gauge keeps one
   * model's backlog from refusing another's). Never a credential: a limit is per provider row. */
  readonly scope: 'provider' | 'model';
  /** The environment variable that carries this dimension's cap. A cap of 0 turns the dimension
   * off. */
  readonly knob: string;
}

/** The families that have an admission profile: the three that have a batch seam with a
 * documented (or probed) limit. */
export type AdmissionFamily = 'openai' | 'anthropic' | 'openrouter';

export interface BatchAdmissionProfile {
  readonly family: AdmissionFamily;
  /** In the order a refusal reports the first that cannot admit. */
  readonly dimensions: readonly AdmissionDimension[];
  /** True when EVERY batch call against the provider counts as one `requests` event, not only a
   * create (Anthropic: the poll, the results read, the list and the cancel are rate-limited like
   * the create). Counting never gates: it only records (design D10). */
  readonly countsEveryCall: boolean;
}

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** OpenAI: 2 000 batch creates an hour per account, and a per-model queued-token budget its
 * console shows and its documentation does not state. */
export const OPENAI_ADMISSION_PROFILE: BatchAdmissionProfile = Object.freeze({
  family: 'openai',
  dimensions: Object.freeze([
    Object.freeze({
      id: 'creates',
      kind: 'window',
      windowMs: HOUR_MS,
      scope: 'provider',
      knob: 'BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR',
    } satisfies AdmissionDimension),
    Object.freeze({
      id: 'queued_tokens',
      kind: 'gauge',
      scope: 'model',
      knob: 'BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS',
    } satisfies AdmissionDimension),
  ]),
  countsEveryCall: false,
});

/** Anthropic: one request limit a minute across the Message Batches API (every call counts, not
 * only the create) and a ceiling on requests queued in processing batches. */
export const ANTHROPIC_ADMISSION_PROFILE: BatchAdmissionProfile = Object.freeze({
  family: 'anthropic',
  dimensions: Object.freeze([
    Object.freeze({
      id: 'requests',
      kind: 'window',
      windowMs: MINUTE_MS,
      scope: 'provider',
      knob: 'BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE',
    } satisfies AdmissionDimension),
    Object.freeze({
      id: 'queued_requests',
      kind: 'gauge',
      scope: 'provider',
      knob: 'BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS',
    } satisfies AdmissionDimension),
  ]),
  countsEveryCall: true,
});

/** OpenRouter: its beta batch API publishes no limit, so every dimension defaults to off and an
 * operator reads the number from the provider's own `429`. A create is one `requests` event. */
export const OPENROUTER_ADMISSION_PROFILE: BatchAdmissionProfile = Object.freeze({
  family: 'openrouter',
  dimensions: Object.freeze([
    Object.freeze({
      id: 'requests',
      kind: 'window',
      windowMs: MINUTE_MS,
      scope: 'provider',
      knob: 'BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE',
    } satisfies AdmissionDimension),
    Object.freeze({
      id: 'concurrent_jobs',
      kind: 'gauge',
      scope: 'provider',
      knob: 'BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES',
    } satisfies AdmissionDimension),
    Object.freeze({
      id: 'queued_requests',
      kind: 'gauge',
      scope: 'provider',
      knob: 'BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS',
    } satisfies AdmissionDimension),
  ]),
  countsEveryCall: false,
});

/** A Map, not an object, so a family string such as `constructor` or `__proto__` can never reach
 * a prototype member. */
const PROFILES: ReadonlyMap<string, BatchAdmissionProfile> = new Map([
  ['openai', OPENAI_ADMISSION_PROFILE],
  ['anthropic', ANTHROPIC_ADMISSION_PROFILE],
  ['openrouter', OPENROUTER_ADMISSION_PROFILE],
]);

/**
 * The admission profile of a provider family, or null when that family has none: any other
 * string, and a family with no batch seam, are never gated. It returns the family's constant, so
 * it builds no adapter and decrypts no credential. The caller maps a provider row to its family
 * (`deriveProviderFamily(baseUrl)`); this function only answers what that family limits.
 */
export function admissionProfileOf(family: string): BatchAdmissionProfile | null {
  return PROFILES.get(family) ?? null;
}
