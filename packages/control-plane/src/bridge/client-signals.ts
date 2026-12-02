// The request headers the batch bridge's three fixed rules read (add-batch-bridge, design D6 and
// D11; add-batch-admission-limits, design D17): which client sent the request, how long it will
// wait, whether it says this is a brand-new call, and whether it asks to keep its own cache
// lifetimes. PURE: a header map in, a plain value out, no clock and no I/O, so the hold rule
// (hold-rule.ts), the retry rule (retry-rule.ts) and the cache-policy wiring can share one
// reading of them.
//
// A malformed value is never an error here. It reads as ABSENT, so a header a client got wrong
// can neither pick a row of either rule nor bound a hold, and the request is never refused for
// it (U5 A5).

/** A request's headers as Node parses them: lowercased names, a string or, for a repeated
 * header, a list. The same shape the fingerprint reads. */
export type RequestHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

/** The wait a client declares for itself, in seconds (design D11). Below the 60 s reap floor
 * it asks for a pre-header hold; at or above it asks for the long hold bounded at that value. */
export const BRIDGE_HOLD_HEADER = 'x-polyrouter-bridge-hold';
/** A deliberate repeat: it starts new work for a terminal match and never skips a live job
 * (design D6). */
export const BRIDGE_FRESH_HEADER = 'x-polyrouter-bridge-fresh';
/** A bridged request that asks to keep its cache markers exactly as it sent them, whatever a
 * `1h` tier would otherwise do to them (add-batch-admission-limits, design D17). The one value
 * that means anything is `keep`; see `declaresCacheKeep`. */
export const BRIDGE_CACHE_TTL_HEADER = 'x-polyrouter-cache-ttl';
/** The Stainless SDKs' per-attempt deadlines, in seconds. */
export const STAINLESS_TIMEOUT_HEADER = 'x-stainless-timeout';
export const STAINLESS_READ_TIMEOUT_HEADER = 'x-stainless-read-timeout';
/** The Stainless SDKs' retry counter: `0` on a call's first attempt. */
export const STAINLESS_RETRY_COUNT_HEADER = 'x-stainless-retry-count';
/** Claude Code's per-session id. */
export const CLAUDE_CODE_SESSION_HEADER = 'x-claude-code-session-id';

/** The header's value as one trimmed string, or undefined when it is absent or empty. A
 * repeated header is joined with commas, so a value that is not one clean token reads as
 * malformed in the readers below instead of silently choosing a member. */
function textOf(headers: RequestHeaders, name: string): string | undefined {
  const raw = headers[name];
  const value = (typeof raw === 'string' ? raw : (raw ?? []).join(',')).trim();
  return value.length > 0 ? value : undefined;
}

/** A plain non-negative decimal: digits, optionally one fractional part. No sign, exponent,
 * hex, whitespace inside, `Infinity` or `NaN`. */
const DECIMAL = /^\d+(?:\.\d+)?$/;

/**
 * The header's value as whole MILLISECONDS, read as a non-negative decimal number of SECONDS;
 * null when the header is absent, empty, non-numeric or negative (U5 A5). `0` is a valid
 * value (`x-polyrouter-bridge-hold: 0` is pure polling).
 */
export function declaredMs(headers: RequestHeaders, name: string): number | null {
  const text = textOf(headers, name);
  if (text === undefined || !DECIMAL.test(text)) return null;
  const ms = Math.round(Number(text) * 1000);
  return Number.isFinite(ms) ? ms : null;
}

/** Claude Code, detected by its session header or a `claude-cli/` User-Agent (design D11). The
 * User-Agent is matched as its first product token, case-insensitively. */
export function isClaudeCode(headers: RequestHeaders): boolean {
  if (textOf(headers, CLAUDE_CODE_SESSION_HEADER) !== undefined) return true;
  const userAgent = textOf(headers, 'user-agent');
  return userAgent !== undefined && userAgent.toLowerCase().startsWith('claude-cli/');
}

/** The value of `x-stainless-retry-count` as a whole number, or null when it is absent or not
 * a non-negative integer. */
export function stainlessRetryCount(headers: RequestHeaders): number | null {
  const text = textOf(headers, STAINLESS_RETRY_COUNT_HEADER);
  return text !== undefined && /^\d+$/.test(text) ? Number(text) : null;
}

/** Whether the request carries `x-polyrouter-bridge-fresh`. An empty value is absent, like
 * every header here, and an explicit `0`, `false`, `no` or `off` switches it off. */
export function declaresFresh(headers: RequestHeaders): boolean {
  const text = textOf(headers, BRIDGE_FRESH_HEADER);
  return text !== undefined && !['0', 'false', 'no', 'off'].includes(text.toLowerCase());
}

/**
 * Whether the request carries `x-polyrouter-cache-ttl: keep` (design D17, H-F6, H-F7). The
 * value is read as exactly `keep`, case-insensitively and with surrounding whitespace ignored;
 * every other value, an empty one and a repeated header (joined, so never a clean `keep`) read
 * as absent. It deliberately does not copy `declaresFresh`'s "any non-empty value except an
 * explicit off": that shape would read `1h` or `5m` as `keep`, the opposite of what the sender
 * meant.
 */
export function declaresCacheKeep(headers: RequestHeaders): boolean {
  return textOf(headers, BRIDGE_CACHE_TTL_HEADER)?.toLowerCase() === 'keep';
}
