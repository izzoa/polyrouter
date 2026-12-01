/**
 * When a retained figure has aged (dashboard-core "A retained figure that has aged says it is
 * stale"): one rule for every surface that keeps its last figures, so no two of them can part on
 * when `as of <HH:MM> · stale` appears.
 */

/** How old the last successful read may grow before its figures are called stale. */
export const STALE_AFTER_MS = 45_000;

/** Whether figures last read successfully at `loadedAt` are stale at `now`: they are older than
 * `STALE_AFTER_MS`, or a later refresh failed. `now` and `loadedAt` are milliseconds on the
 * same clock, whichever clock the caller keeps. */
export function isStale(loadedAt: number, error: string | null, now: number): boolean {
  return now - loadedAt > STALE_AFTER_MS || error !== null;
}
