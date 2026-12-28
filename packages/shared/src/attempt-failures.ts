const CONTEXT_SIZE_CODES = [
  'context_length_exceeded',
  'context_window_exceeded',
  'model_context_window_exceeded',
  'exceed_context_size_error',
  'request_too_large',
] as const;

type ContextSizeCode = (typeof CONTEXT_SIZE_CODES)[number];

export function contextSizeCode(
  markers: readonly string[] | undefined,
): ContextSizeCode | undefined {
  return CONTEXT_SIZE_CODES.find((code) => markers?.includes(code));
}

/**
 * Per-attempt failure metadata recorded on request-log rows (add-fallback-attempt-
 * detail): kept on `error` and `fallback` rows and on an escalated cascade row that
 * settles `success` (keep-cheap-leg-attempt-trail); null on a `success` row that did
 * not escalate and on every `cancelled` row. One ordered entry per PRE-COMMIT
 * walked-and-failed, circuit- or plan-skipped, or deadline-cut chain member,
 * aggregated across every executed leg (cascade: cheap leg first, then
 * escalation; indices are leg-relative with `leg` as the discriminator).
 * Structure only — the shape deliberately admits
 * NO free-text field (kinds are taxonomy values; provider/model identifiers
 * already appear in the routing reason, and retained markers are allowlisted
 * identifiers), preserving the recorded decision that superseded members
 * contribute no verbatim PROSE.
 */
export interface AttemptFailureEntry {
  /** Leg-relative walk position (`leg` disambiguates across legs). */
  readonly index: number;
  readonly providerId: string | null;
  /** The member's external model id (already present in the routing reason). */
  readonly model: string;
  /** The mapped provider-error taxonomy kind. A circuit-open skip maps to
   * `unavailable` mechanically — skip-ness is `dispatched: false`, not a kind. */
  readonly kind: string;
  /** Upstream HTTP status, ONLY when one existed (timeouts, socket faults,
   * SSRF refusals, and breaker skips have none — that absence is the signal). */
  readonly status?: number;
  /** False ONLY for a circuit-open skip — the member was never sent upstream. */
  readonly dispatched: boolean;
  /** Why a never-dispatched member was skipped, when the reason is not a circuit
   * (classify-plan-quota-errors): `plan_cooldown` = the provider is paused after a
   * recognized plan-quota failure. A fixed enum, never free text. Absent on circuit
   * skips and on every dispatched entry, so every stored row reads unchanged. */
  readonly skipReason?: 'plan_cooldown';
  /** Why a DISPATCHED member stopped, when the walk itself stopped it rather than
   * the provider (keep-cheap-leg-attempt-trail): `deadline` = the walk's own
   * deadline (today only the cascade cheap leg carries one) cut this member off
   * while the client was still connected, before or after its response headers.
   * `kind` stays `unavailable` with no `status`; this says why. A fixed enum, never
   * free text. Absent on every other entry, so every stored row reads unchanged. */
  readonly stopReason?: 'deadline';
  /** The provider's retained classification values for THIS attempt
   * (fix-bad-request-dead-end), admitted through the marker gates. An allowlisted
   * identifier is not free text: the recorded decision that superseded members
   * contribute no verbatim PROSE is preserved — no message field exists here.
   * Absent on entries predating capture, which read as unknown. */
  readonly markers?: readonly string[];
  /** Exact match from the sanitized structured provider markers. */
  readonly contextSizeCode?: ContextSizeCode;
  /** The executed cascade leg; absent for a primary (non-cascade) chain. */
  readonly leg?: 'cheap' | 'escalation';
  /** Recorder-set: this entry supplied the error answered on exhaustion.
   * A non-retryable stop's or a post-commit stream failure's
   * terminal error never enters the failure list, so no entry is marked then. */
  readonly terminal?: boolean;
}

/** Hard bound on recorded entries (real chains are ≤ ~10 even concatenated;
 * the routing reason's trail remains the complete record regardless). */
export const ATTEMPT_FAILURES_MAX = 32;
