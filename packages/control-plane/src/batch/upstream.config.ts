import {
  BATCH_COMPLETION_WINDOW_MS,
  ConfigValidationError,
  loadConfig,
  registerConfig,
  z,
  type ConfigProblem,
} from '@polyrouter/shared';
// Registered here and read below: the cross-field rules read `BATCH_WINDOW_MARGIN_MS` and the
// bridge's claim knobs from the merged environment, which holds them only once their own
// fragments are registered. Importing them is what makes that true whichever module is loaded
// first, so a rule can never read `undefined` and compare it as `NaN`.
import './batch.config';
import '../bridge/bridge.config';
import type { BatchRawConfig } from './batch.config';
import type { BridgeRawConfig } from '../bridge/bridge.config';

/** The shortest and longest an upstream file expiry may be, in seconds: the provider's own
 * documented range (3,600 to 2,592,000, which is 30 days). `0` is outside it on purpose: it means
 * "send none", so the provider's own default applies. */
const MIN_EXPIRES_S = 3_600;
const MAX_EXPIRES_S = 2_592_000;
/** The one hour the cross-field minimums add: the lag between a provider finishing and polyrouter
 * observing it (10 to 15 seconds), plus the settlement's retries. */
const SLACK_S = 3_600;

/** An upstream file expiry knob: `0` (send none) or 3,600 to 2,592,000 seconds. */
const expiresS = (dflt: number) =>
  z.coerce
    .number()
    .int()
    // One check for the whole range, so a bad value is reported once, not once per bound.
    .refine((v) => v === 0 || (v >= MIN_EXPIRES_S && v <= MAX_EXPIRES_S), {
      message: 'must be 0 (send none) or between 3600 and 2592000',
    })
    .default(dflt);

/**
 * What polyrouter asks OpenAI to keep of a batch job (add-batch-admission-limits, design D14).
 * Exported so the parse/default/bound contract is unit-testable without the global registry.
 * Every knob is boot-validated with an error naming the variable and never its value (the
 * registry's contract). The two cross-field minimums are asserted in
 * {@link resolveBatchUpstreamRuntime}: they read other namespaces' variables, and a variable has
 * one owner.
 */
export const batchUpstreamConfigSchema = z.object({
  // Whether a rejected create and a terminal job delete the OpenAI input file they leave behind.
  // Only the word `false` turns it off, as `BATCH_ENABLED` is read: an unset or odd value never
  // silently keeps a prompt at the provider.
  BATCH_OPENAI_DELETE_INPUT_FILE: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  // How long an uploaded OpenAI input file lives, from its creation. The backstop under both
  // deletes: it bounds every orphan, a failed delete and a crash included.
  BATCH_OPENAI_INPUT_EXPIRES_S: expiresS(172_800),
  // How long a BRIDGED OpenAI job's output file lives, from the file's creation (the moment the
  // batch finishes). A `/v1/batches` job's output keeps OpenAI's own default.
  BRIDGE_OPENAI_OUTPUT_EXPIRES_S: expiresS(172_800),
  // The bound on one cleanup call, so a slow provider cannot stall the serial poller lane.
  BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(5_000),
});

registerConfig('batch-upstream', batchUpstreamConfigSchema);

export const BATCH_UPSTREAM_RUNTIME = 'polyrouter:batch-upstream-runtime';

/** The raw, validated environment shape of this namespace (one field per variable). */
export type BatchUpstreamRawConfig = z.infer<typeof batchUpstreamConfigSchema>;

/** The merged environment {@link resolveBatchUpstreamRuntime} reads: this namespace, and the three
 * other namespaces' variables the cross-field minimums are computed from. */
export type BatchUpstreamEnv = BatchUpstreamRawConfig &
  Pick<BatchRawConfig, 'BATCH_WINDOW_MARGIN_MS'> &
  Pick<
    BridgeRawConfig,
    'BRIDGE_CLAIM_TTL_MS' | 'BRIDGE_REDELIVERY_GRACE_MS' | 'BRIDGE_TURN_TOTAL_MS'
  >;

/** The resolved settings the batch service and the poller read. */
export interface BatchUpstreamRuntime {
  /** Whether a rejected create and a terminal job delete their input file
   * (`BATCH_OPENAI_DELETE_INPUT_FILE`). */
  readonly deleteInputFile: boolean;
  /** Seconds an uploaded input file lives, or 0 to send none (`BATCH_OPENAI_INPUT_EXPIRES_S`). */
  readonly inputExpiresS: number;
  /** Seconds a bridged job's output file lives, or 0 to send none
   * (`BRIDGE_OPENAI_OUTPUT_EXPIRES_S`). */
  readonly outputExpiresS: number;
  /** The bound on one cleanup call, in milliseconds (`BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS`). */
  readonly cleanupTimeoutMs: number;
}

/**
 * The least an input file's expiry may be: the batch's completion window, the poller's margin
 * past it, and an hour, so the file cannot expire before its batch's own window ends. Whole
 * seconds, rounded up, because the expiry is.
 */
export function minInputExpiresS(env: Pick<BatchUpstreamEnv, 'BATCH_WINDOW_MARGIN_MS'>): number {
  return Math.ceil((BATCH_COMPLETION_WINDOW_MS + env.BATCH_WINDOW_MARGIN_MS) / 1000) + SLACK_S;
}

/**
 * The least a bridged output file's expiry may be: the longer of a claim's last answer plus its
 * redelivery grace and a turn's total, plus an hour (design D12). Whole seconds, rounded up. The
 * claim's own cap at the upstream's retention never applies on OpenAI, whose deadline is unknown,
 * so this rule, and not that cap, keeps a claim inside its file's life.
 */
export function minOutputExpiresS(
  env: Pick<
    BatchUpstreamEnv,
    'BRIDGE_CLAIM_TTL_MS' | 'BRIDGE_REDELIVERY_GRACE_MS' | 'BRIDGE_TURN_TOTAL_MS'
  >,
): number {
  const claimMs = env.BRIDGE_CLAIM_TTL_MS + env.BRIDGE_REDELIVERY_GRACE_MS;
  return Math.ceil(Math.max(claimMs, env.BRIDGE_TURN_TOTAL_MS) / 1000) + SLACK_S;
}

/**
 * Maps the merged environment to the runtime and asserts the two cross-field minimums, throwing the
 * registry's own {@link ConfigValidationError} (`{ variable, reason }`, never a value) when either
 * is broken. It is a provider factory, so it runs when Nest builds the module, before any port
 * binds: a violation is a boot failure, not a first-request one. A non-zero expiry only: `0`
 * sends none, so no rule applies.
 */
export function resolveBatchUpstreamRuntime(
  env: BatchUpstreamEnv = loadConfig<BatchUpstreamEnv>(),
): BatchUpstreamRuntime {
  const problems: ConfigProblem[] = [];
  if (env.BATCH_OPENAI_INPUT_EXPIRES_S !== 0) {
    if (env.BATCH_OPENAI_INPUT_EXPIRES_S < minInputExpiresS(env)) {
      problems.push({
        variable: 'BATCH_OPENAI_INPUT_EXPIRES_S',
        reason:
          'must be at least the batch completion window plus BATCH_WINDOW_MARGIN_MS plus one hour (or 0 to send none)',
      });
    }
  }
  if (env.BRIDGE_OPENAI_OUTPUT_EXPIRES_S !== 0) {
    if (env.BRIDGE_OPENAI_OUTPUT_EXPIRES_S < minOutputExpiresS(env)) {
      problems.push({
        variable: 'BRIDGE_OPENAI_OUTPUT_EXPIRES_S',
        reason:
          'must be at least the longer of BRIDGE_CLAIM_TTL_MS plus BRIDGE_REDELIVERY_GRACE_MS and BRIDGE_TURN_TOTAL_MS, plus one hour (or 0 to send none)',
      });
    }
  }
  if (problems.length > 0) throw new ConfigValidationError(problems);
  return {
    deleteInputFile: env.BATCH_OPENAI_DELETE_INPUT_FILE,
    inputExpiresS: env.BATCH_OPENAI_INPUT_EXPIRES_S,
    outputExpiresS: env.BRIDGE_OPENAI_OUTPUT_EXPIRES_S,
    cleanupTimeoutMs: env.BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS,
  };
}
