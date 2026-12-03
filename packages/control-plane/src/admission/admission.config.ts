import { loadConfig, registerConfig, z } from '@polyrouter/shared';

/** The ceiling of a 32-bit signed integer: past it a Node timer clamps to ~1 ms and fires at
 * once, and a gauge total no longer round-trips through a Redis script's double arithmetic with
 * room to spare. No knob below has a legitimate value near it; it only keeps a typo from becoming
 * a silent clamp. */
const MAX_INT = 2 ** 31 - 1;
/** The ceiling of a cap on calls in a window or on concurrent jobs. No provider documents a figure
 * near it. */
const MAX_COUNT_CAP = 1_000_000;

/** A cap on calls in a rolling window, or on concurrent jobs: `0` (the dimension is off) to a
 * million. */
const countCap = (dflt: number) => z.coerce.number().int().min(0).max(MAX_COUNT_CAP).default(dflt);
/** A cap on a quantity held by non-terminal jobs (requests or tokens): `0` (the dimension is off)
 * to 2^31-1. */
const quantityCap = (dflt: number) => z.coerce.number().int().min(0).max(MAX_INT).default(dflt);

/**
 * The batch admission gate's configuration (add-batch-admission-limits, Phase B, design D14).
 * Exported so the parse/default/bound contract is unit-testable without the global registry. Every
 * knob is boot-validated with an error naming the variable and never its value (the registry's
 * contract).
 *
 * A DEFAULT cap exists only where the provider's current documentation states a figure that holds
 * for every account, at 90 percent of it (OpenAI 2 000 creates an hour; Anthropic's lowest standard
 * tier, 1 000 requests a minute and 200 000 queued). Every cap a provider does not document is `0`,
 * which turns its dimension off, so the gate never enforces a number nobody could source: an
 * operator reads the value from the provider's console or from the `error.message` of its own `429`
 * and sets the knob.
 *
 * There is NO fail-mode knob, on purpose. The gate is an optimization in front of the provider's own
 * limit, so it FAILS OPEN on any Redis fault, always; a variable named for a fail mode is not in
 * this schema, so the registry never reads it (the registry only ever reads the keys a fragment
 * declares).
 */
export const batchAdmissionConfigSchema = z.object({
  // Whether the gate runs at all. On by default (the user's decision, 2026-11-26); only the word
  // `false` turns it off, as `BATCH_ENABLED` is read, so a mistyped value never silently disables a
  // guard against a provider ban.
  BATCH_ADMISSION_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  // The `Retry-After` (whole seconds) a gauge refusal carries, because nobody knows when a running
  // job will end. 60 is the ceiling the common clients honour (see BRIDGE_RETRY_AFTER_S).
  BATCH_ADMISSION_RETRY_AFTER_S: z.coerce.number().int().min(1).max(60).default(10),
  // The bound on one admission call to Redis. A slow or down Redis rejects at once and the request
  // is admitted (the gate fails open), so this is also the most a request can be delayed by it.
  BATCH_ADMISSION_REDIS_TIMEOUT_MS: z.coerce.number().int().min(50).max(5_000).default(1_000),
  // How often the lane's maintenance step reconciles the holds against the job rows. At least 10 s,
  // so the heal is never a hot loop against Postgres.
  BATCH_ADMISSION_HEAL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .max(MAX_INT)
    .default(60_000),
  // OpenAI documents 2 000 batch creates an hour per account; 90 percent of it.
  BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: countCap(1_800),
  // OpenAI's queued-token budget is per model and shown only in the console (UNVERIFIED): off.
  // Read it from the console's rate-limit page for the model, and set it in estimated input tokens
  // (the `chars/4` routing estimate, not the provider's own count).
  BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: quantityCap(0),
  // Anthropic documents 1 000 requests a minute on its Start tier, the lowest standard one; 90
  // percent of it. An operator on Build (2 000) or Scale (4 000) raises it.
  BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: countCap(900),
  // Anthropic documents 200 000 requests queued on the Start tier; 90 percent of it.
  BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: quantityCap(180_000),
  // OpenRouter's beta batch API publishes no limit (UNVERIFIED): off. Set it from the number the
  // provider states in its `429`'s `error.message`; a create counts as one.
  BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: countCap(0),
  BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES: countCap(0),
  BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS: quantityCap(0),
});

registerConfig('batch-admission', batchAdmissionConfigSchema);

export const BATCH_ADMISSION_RUNTIME = 'polyrouter:batch-admission-runtime';

/** The raw, validated environment shape of this namespace (one field per variable). */
export type BatchAdmissionRawConfig = z.infer<typeof batchAdmissionConfigSchema>;

/** The seven cap knobs: exactly the `knob` strings of the three families' admission profiles
 * (`@polyrouter/data-plane`), which spell each name once. */
export type AdmissionCapKnob =
  | 'BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR'
  | 'BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS'
  | 'BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE'
  | 'BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS'
  | 'BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE'
  | 'BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES'
  | 'BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS';

/** The resolved admission settings the counter, the submission wiring and the heal read. */
export interface AdmissionRuntime {
  /** Whether the gate runs (`BATCH_ADMISSION_ENABLED`). Off: nothing in the capability runs. */
  readonly enabled: boolean;
  /** `Retry-After` seconds on a gauge refusal (`BATCH_ADMISSION_RETRY_AFTER_S`). */
  readonly retryAfterS: number;
  /** The bound on one admission call to Redis, in milliseconds (`BATCH_ADMISSION_REDIS_TIMEOUT_MS`). */
  readonly redisTimeoutMs: number;
  /** The least time between two heals on one instance, in milliseconds
   * (`BATCH_ADMISSION_HEAL_INTERVAL_MS`). */
  readonly healIntervalMs: number;
  /** Every cap, keyed by the variable that carries it, which is the `knob` of the profile
   * dimension it limits. `0` turns that dimension off. Read one through {@link capOf}. */
  readonly caps: Readonly<Record<AdmissionCapKnob, number>>;
}

/** The cap a profile dimension's `knob` carries, or `0` (the dimension is off) for a name that is
 * not one of the seven. A profile's `knob` is a plain string, so a lookup that cannot be typed to
 * the closed set goes through here and never reads a prototype member. */
export function capOf(runtime: Pick<AdmissionRuntime, 'caps'>, knob: string): number {
  return Object.hasOwn(runtime.caps, knob) ? (runtime.caps[knob as AdmissionCapKnob] ?? 0) : 0;
}

/** Pure mapping from the validated environment to the runtime, so it is unit-testable without the
 * global registry. */
export function resolveAdmissionRuntime(raw: BatchAdmissionRawConfig): AdmissionRuntime {
  return {
    enabled: raw.BATCH_ADMISSION_ENABLED,
    retryAfterS: raw.BATCH_ADMISSION_RETRY_AFTER_S,
    redisTimeoutMs: raw.BATCH_ADMISSION_REDIS_TIMEOUT_MS,
    healIntervalMs: raw.BATCH_ADMISSION_HEAL_INTERVAL_MS,
    caps: {
      BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: raw.BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR,
      BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS: raw.BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS,
      BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE:
        raw.BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE,
      BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: raw.BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS,
      BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE:
        raw.BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE,
      BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES:
        raw.BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES,
      BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS: raw.BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS,
    },
  };
}

/** Reads the environment once. A provider factory (the module of task 8.7) calls it, so a bad
 * value fails when Nest builds the module, before any port binds. */
export function loadAdmissionRuntime(): AdmissionRuntime {
  return resolveAdmissionRuntime(loadConfig<BatchAdmissionRawConfig>());
}
