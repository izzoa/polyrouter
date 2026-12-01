import { loadConfig, registerConfig, z } from '@polyrouter/shared';
import { SUBMITTING_GRACE_MS } from '../batch/batch.config';
import { INTERMEDIARY_REAP_FLOOR_MS } from '../intermediary';

/** The ceiling of a 32-bit signed integer: past it a Node timer clamps to ~1 ms and fires at
 * once, and a millisecond count no longer round-trips through a Postgres `integer`. No knob
 * below has a legitimate value near it; it only keeps a typo from becoming a silent clamp. */
const MAX_INT = 2 ** 31 - 1;
/** The longest `BRIDGE_SUBMISSION_UNKNOWN_MS` may be: an ambiguous create is released well
 * inside the batch API's own reconciliation window (design D10). */
const MAX_SUBMISSION_UNKNOWN_MS = 6 * 3_600_000;

/**
 * Batch-bridge config (add-batch-bridge, design D21). Exported so the parse/default/bound
 * contract is unit-testable without the global registry. Every knob is boot-validated with an
 * error naming the variable and never its value (the registry's contract), so a mistyped
 * secret-adjacent value cannot reach a log.
 *
 * The bridge's behaviour is OFF until an owner opts a tier in, so none of these changes a
 * deployment that does not: they only size and bound it once it is on.
 */
export const bridgeConfigSchema = z
  .object({
    // The longest a NON-streaming bridged request is held open before it is told to retry
    // (D11). Strictly below the intermediary idle-reap window, or a reverse proxy would drop
    // the connection first; at least 1 s so the hold is a hold.
    BRIDGE_NONSTREAM_HOLD_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(INTERMEDIARY_REAP_FLOOR_MS - 1)
      .default(50_000),
    // The `Retry-After` (whole seconds) on a retryable bridge answer: the delay the client's
    // own retry waits. 60 is the ceiling the common clients honour (see PROXY_DRAIN_RETRY_AFTER_S).
    BRIDGE_RETRY_AFTER_S: z.coerce.number().int().min(1).max(60).default(10),
    // How often a waiter re-reads its job row as a backstop to the in-process wake (D11).
    BRIDGE_WAKE_POLL_MS: z.coerce.number().int().min(500).max(30_000).default(5_000),
    // How long after the first delivery the claim keeps answering identical retries (D6).
    BRIDGE_REDELIVERY_GRACE_MS: z.coerce.number().int().min(0).max(MAX_INT).default(900_000),
    // How long after a job turns terminal its claim keeps answering (D6). At least the
    // redelivery grace (cross-field, below).
    BRIDGE_CLAIM_TTL_MS: z.coerce.number().int().min(0).max(MAX_INT).default(86_400_000),
    // How long an ambiguous create (`submission_unknown`) holds its claim before it is released
    // (D10). Strictly above the 120 s submitting grace, which would otherwise race it, and
    // strictly below 6 h. There is no bound against the create timeout: a provider row sets
    // that at runtime, so the release skips a create still in flight instead.
    BRIDGE_SUBMISSION_UNKNOWN_MS: z.coerce
      .number()
      .int()
      .min(SUBMITTING_GRACE_MS + 1)
      .max(MAX_SUBMISSION_UNKNOWN_MS - 1)
      .default(600_000),
    // The per-fingerprint resubmission cap: at most `BRIDGE_MAX_RESUBMITS` CLOSED claims per
    // `BRIDGE_RESUBMIT_WINDOW_MS` (D5), so a retry loop cannot buy unbounded batch work.
    BRIDGE_RESUBMIT_WINDOW_MS: z.coerce.number().int().min(1).max(MAX_INT).default(3_600_000),
    BRIDGE_MAX_RESUBMITS: z.coerce.number().int().min(1).max(MAX_INT).default(3),
    // The per-agent cap on open bridged jobs (D5).
    BRIDGE_MAX_OPEN_PER_AGENT: z.coerce.number().int().min(1).max(MAX_INT).default(16),
    // The per-instance cap on held connections (D11).
    BRIDGE_MAX_HELD: z.coerce.number().int().min(1).max(MAX_INT).default(256),
    // The slots a fingerprint's concurrent distinct calls may occupy (D5).
    BRIDGE_IDENTICAL_SLOTS: z.coerce.number().int().min(1).max(16).default(4),
    // The bridged poll lane's interval (D12), separate from `BATCH_POLL_INTERVAL_MS`.
    BATCH_BRIDGE_POLL_INTERVAL_MS: z.coerce.number().int().min(1_000).max(MAX_INT).default(10_000),
    // The whole turn's bound, from its first attempt's submission: every attempt of the fallback
    // walk, the final one included, is cut at it (add-bridge-fallback D8, D13). 24 h by default,
    // the providers' completion window. At least 1 h, so a turn has room for one slow batch (the
    // usual turnaround is 5 to 60 minutes); at most 72 h, so a turn nobody is waiting for cannot
    // stay open for ever.
    BRIDGE_TURN_TOTAL_MS: z.coerce
      .number()
      .int()
      .min(3_600_000)
      .max(259_200_000)
      .default(86_400_000),
    // The least of the total that must remain for a hop to be taken (add-bridge-fallback D8).
    // A batch's best case is about 2 minutes and its usual turnaround 5 to 60, so a hop with
    // less than this cannot plausibly finish and would only be paid for. At least 1 minute; at
    // most the turn's total (cross-field, below).
    BRIDGE_HOP_MIN_REMAINING_MS: z.coerce.number().int().min(60_000).default(900_000),
  })
  .superRefine((cfg, ctx) => {
    // The claim must outlive the redelivery grace, or a result delivered just before the
    // claim closes would have no grace left to be redelivered in. A custom message names the
    // other variable and never a value.
    if (cfg.BRIDGE_CLAIM_TTL_MS < cfg.BRIDGE_REDELIVERY_GRACE_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['BRIDGE_CLAIM_TTL_MS'],
        message: 'must be at least BRIDGE_REDELIVERY_GRACE_MS',
      });
    }
    // A floor above the total would refuse every hop.
    if (cfg.BRIDGE_HOP_MIN_REMAINING_MS > cfg.BRIDGE_TURN_TOTAL_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['BRIDGE_HOP_MIN_REMAINING_MS'],
        message: 'must be at most BRIDGE_TURN_TOTAL_MS',
      });
    }
  });

registerConfig('bridge', bridgeConfigSchema);

export const BRIDGE_RUNTIME = 'polyrouter:bridge-runtime';

/** The raw, validated environment shape (one field per variable). */
export type BridgeRawConfig = z.infer<typeof bridgeConfigSchema>;

/** The resolved bridge settings sections 5-8 read. Every duration is in milliseconds unless
 * its name ends `S` (whole seconds, a `Retry-After`). */
export interface BridgeRuntime {
  /** The longest a non-streaming bridged request is held (`BRIDGE_NONSTREAM_HOLD_MS`). */
  readonly nonstreamHoldMs: number;
  /** `Retry-After` seconds on a retryable bridge answer (`BRIDGE_RETRY_AFTER_S`). */
  readonly retryAfterS: number;
  /** A waiter's backstop re-read interval (`BRIDGE_WAKE_POLL_MS`). */
  readonly wakePollMs: number;
  /** How long after a first delivery the claim keeps answering (`BRIDGE_REDELIVERY_GRACE_MS`). */
  readonly redeliveryGraceMs: number;
  /** How long after the terminal transition the claim keeps answering (`BRIDGE_CLAIM_TTL_MS`). */
  readonly claimTtlMs: number;
  /** How long an ambiguous create holds its claim (`BRIDGE_SUBMISSION_UNKNOWN_MS`). */
  readonly submissionUnknownMs: number;
  /** The resubmission cap's window (`BRIDGE_RESUBMIT_WINDOW_MS`). */
  readonly resubmitWindowMs: number;
  /** Closed claims per fingerprint per window (`BRIDGE_MAX_RESUBMITS`). */
  readonly maxResubmits: number;
  /** Open bridged jobs per agent (`BRIDGE_MAX_OPEN_PER_AGENT`). */
  readonly maxOpenPerAgent: number;
  /** Held connections per instance (`BRIDGE_MAX_HELD`). */
  readonly maxHeld: number;
  /** Concurrent claims per fingerprint (`BRIDGE_IDENTICAL_SLOTS`). */
  readonly identicalSlots: number;
  /** The bridged poll lane's interval (`BATCH_BRIDGE_POLL_INTERVAL_MS`). */
  readonly pollIntervalMs: number;
  /** The whole turn's bound from its first submission (`BRIDGE_TURN_TOTAL_MS`). */
  readonly turnTotalMs: number;
  /** What must remain of it for a hop (`BRIDGE_HOP_MIN_REMAINING_MS`). */
  readonly hopMinRemainingMs: number;
}

/** Pure mapping from the validated environment to the runtime, so it is unit-testable
 * without the global registry. */
export function resolveBridgeRuntime(raw: BridgeRawConfig): BridgeRuntime {
  return {
    nonstreamHoldMs: raw.BRIDGE_NONSTREAM_HOLD_MS,
    retryAfterS: raw.BRIDGE_RETRY_AFTER_S,
    wakePollMs: raw.BRIDGE_WAKE_POLL_MS,
    redeliveryGraceMs: raw.BRIDGE_REDELIVERY_GRACE_MS,
    claimTtlMs: raw.BRIDGE_CLAIM_TTL_MS,
    submissionUnknownMs: raw.BRIDGE_SUBMISSION_UNKNOWN_MS,
    resubmitWindowMs: raw.BRIDGE_RESUBMIT_WINDOW_MS,
    maxResubmits: raw.BRIDGE_MAX_RESUBMITS,
    maxOpenPerAgent: raw.BRIDGE_MAX_OPEN_PER_AGENT,
    maxHeld: raw.BRIDGE_MAX_HELD,
    identicalSlots: raw.BRIDGE_IDENTICAL_SLOTS,
    pollIntervalMs: raw.BATCH_BRIDGE_POLL_INTERVAL_MS,
    turnTotalMs: raw.BRIDGE_TURN_TOTAL_MS,
    hopMinRemainingMs: raw.BRIDGE_HOP_MIN_REMAINING_MS,
  };
}

export function loadBridgeRuntime(): BridgeRuntime {
  return resolveBridgeRuntime(loadConfig<BridgeRawConfig>());
}
