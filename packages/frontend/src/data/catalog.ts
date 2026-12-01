/** Display-only endpoint shown in connection snippets/UI. NEVER fetched — the
 * ApiClient talks to the SPA's own origin via the relative bases below (same
 * origin in prod, Vite-proxied in dev). Derived from the runtime origin (E12.3) so
 * it matches how the instance is actually served and agrees with the server-minted
 * key-reveal snippet, instead of a build-time dev literal. */
export const BASE_URL = `${globalThis.location.origin}/v1`;

/** Origin-relative bases the real ApiClient calls (spec §4 dev/prod topology). */
export const API_BASE = '/api';
export const PROXY_BASE = '/v1';

export function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Local `HH:MM`: the viewer's own time, as the Batches table's Submitted column and the
 * inspector show theirs (add-bridge-dashboard). */
export function fmtHourMinute(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Local calendar date as `YYYY-MM-DD` — unambiguous + sortable, matching the
 * inspector's technical mono treatment. */
export function fmtDate(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** `YYYY-MM-DD HH:MM:SS` — date + time for the request inspector header. */
export function fmtDateTime(ts: number): string {
  return `${fmtDate(ts)} ${fmtTime(ts)}`;
}
