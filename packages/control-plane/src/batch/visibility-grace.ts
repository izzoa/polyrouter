// The visibility grace (fix-openrouter-batch-visibility-lag, design D1, D2, D5).
//
// A batch API can answer not-found for a job it has just accepted: OpenRouter's `GET
// /api/beta/batches/{id}` is a 404 for about four seconds after a successful `202` create. A
// not-found on a status read is normally the upstream's confirmation that it never ran the job
// (add-batch-bridge D15), so a read that lands in that gap would fail a healthy job. The seam
// declares how long that can last (`BatchLimits.idVisibilityLagMs`); this module answers whether a
// job is still inside the grace that declaration allows.
//
// PURE: no I/O, no Redis, no clock of its own. The row's age is the whole input, so the answer is
// the same on every instance and across restarts, and it is unit-tested without a database.

/**
 * The instant the grace ends: `submittedAt + createTimeoutMs + lagMs`.
 *
 * The lag begins when the create RETURNS, which can be any time up to the create timeout after
 * the row was written, and the row records no "id persisted" instant. Anchoring at `submittedAt`
 * plus the create timeout is therefore the tightest bound that needs no new column. A lag that is
 * not a finite number above zero, or a non-finite input, yields `NaN` (there is no grace).
 */
export function visibilityGraceEndsAt(
  submittedAt: Date,
  createTimeoutMs: number,
  lagMs: number | undefined,
): number {
  if (typeof lagMs !== 'number' || !Number.isFinite(lagMs) || lagMs <= 0) return NaN;
  return submittedAt.getTime() + createTimeoutMs + lagMs;
}

/**
 * Whether `nowMs` is still inside the grace. The end instant is exclusive: at the boundary the
 * grace is over and a not-found is evidence again. False for a lag that is not a finite number
 * above 0 (a seam that declares none, or a test fake that omits the field, behaves as lag 0),
 * so the existing rule applies unchanged.
 */
export function insideVisibilityGrace(
  nowMs: number,
  submittedAt: Date,
  createTimeoutMs: number,
  lagMs: number | undefined,
): boolean {
  const end = visibilityGraceEndsAt(submittedAt, createTimeoutMs, lagMs);
  return Number.isFinite(end) && nowMs < end;
}
