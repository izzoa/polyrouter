import { createHmac } from 'node:crypto';

// The batch bridge's request fingerprint (add-batch-bridge, design D4).
//
// PURE: it imports only `node:crypto`, reads no clock (`now` is an argument), and takes no
// part of the translate module or the normalized IR. That is the point of keying on the
// CLIENT'S WIRE BODY: polyrouter's own request representation changes across releases, and a
// key derived from it would change for every waiting turn exactly when a deploy releases
// them, so each would be paid for twice. The wire body is what the client resends.
//
// The digest is the one prompt-derived value polyrouter stores (invariant 8, amended by this
// change). It is hex, used only as an index key, and it enters no log line, metric label,
// error, API response or dashboard.

/** One generation of the fingerprint's inputs. Any change to the canonicalisation, the removed
 * fields or the header allow-list is a NEW entry (`v2`), never an edit of an old one: an old
 * entry's key must stay computable for as long as a claim made under it can still answer. */
export interface FingerprintVersion {
  /** The version token that opens the keyed message (`v1`). */
  readonly id: string;
  /** Top-level body fields that are transport or output-budget parameters, not the request. */
  readonly removedFields: readonly string[];
  /** Lowercased names of the request headers that tell apart requests with identical bodies. */
  readonly allowHeaders: readonly string[];
  /** The instant this entry first shipped; null for the first. It starts its predecessor's
   * grace period. */
  readonly activeFrom: Date | null;
}

/** `bridge-fp/v1`: `stream` and `stream_options` (a non-streaming fallback or an
 * `include_usage` toggle must still match), `max_tokens` and `max_completion_tokens` (a
 * re-send that lowers the budget must still match; D6 re-opens a deterministic failure when
 * the budget differs), and the two Claude Code ids that keep parallel sessions and subagents
 * with identical bodies apart. Every other header is ignored. */
export const FINGERPRINT_V1: FingerprintVersion = {
  id: 'v1',
  removedFields: ['stream', 'stream_options', 'max_tokens', 'max_completion_tokens'],
  allowHeaders: ['x-claude-code-agent-id', 'x-claude-code-session-id'],
  activeFrom: null,
};

/** Every version this build knows, oldest first; the last is current. */
export const FINGERPRINT_VERSIONS: readonly FingerprintVersion[] = [FINGERPRINT_V1];

/** How long a superseded version's key keeps matching: one claim lifetime (the completion
 * window plus `BATCH_WINDOW_MARGIN_MS` plus `BRIDGE_CLAIM_TTL_MS`), about 50 hours at the
 * defaults. A caller whose knobs differ passes its own value. */
export const DEFAULT_VERSION_GRACE_MS = 50 * 3_600_000;

/** The ceiling of a 32-bit signed integer: the `requested_max_tokens` column's. */
const MAX_INT32 = 2 ** 31 - 1;

export interface CanonicalWireBody {
  /** The body without the version's removed fields: JSON with recursively sorted keys and no
   * whitespace, numbers as JSON.parse produced them. */
  readonly canonical: string;
  /** The output budget the client asked for (`max_completion_tokens`, else `max_tokens`, as the
   * translate module reads them), kept on the job OUTSIDE the digest; null when absent or not
   * a positive integer that fits the column. */
  readonly requestedMaxTokens: number | null;
}

/** JSON with recursively sorted keys and no whitespace. Numbers, strings and booleans are
 * written by `JSON.stringify`, which is what makes a number "as parsed": `1.0` and `1` are the
 * one value `1` after `JSON.parse`, and the key follows the parse, not the client's spelling. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    // `undefined`, a function or a symbol has no JSON form: JSON.stringify yields undefined.
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const member = record[key];
    // Exactly what JSON.stringify does with an object member that has no JSON form.
    if (member === undefined || typeof member === 'function' || typeof member === 'symbol') {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${canonicalJson(member)}`);
  }
  return `{${parts.join(',')}}`;
}

function positiveInt32(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_INT32
    ? value
    : null;
}

/**
 * The parsed client body, canonicalised for the fingerprint (D4), and the output budget it
 * asked for. Only the TOP-LEVEL fields named by `removedFields` are dropped: a `max_tokens`
 * nested in a tool schema is content, and part of the key.
 */
export function canonicalWireBody(
  body: unknown,
  removedFields: readonly string[] = FINGERPRINT_V1.removedFields,
): CanonicalWireBody {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { canonical: canonicalJson(body), requestedMaxTokens: null };
  }
  const record = body as Record<string, unknown>;
  const removed = new Set(removedFields);
  // `Object.fromEntries` defines each member as an own data property, so a client key named
  // `__proto__` stays content instead of reaching the prototype setter an assignment would.
  const kept = Object.fromEntries(
    Object.keys(record)
      .filter((key) => !removed.has(key))
      .map((key) => [key, record[key]] as const),
  );
  return {
    canonical: canonicalJson(kept),
    requestedMaxTokens:
      positiveInt32(record['max_completion_tokens']) ?? positiveInt32(record['max_tokens']),
  };
}

/** A request's headers as Node parses them: lowercased names, a string or, for a repeated
 * header, a list. */
export type FingerprintHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

/** The sorted `name=value` pairs of the allow-listed headers that are present. An empty value
 * names no session or agent, so it counts as absent. */
function allowHeaderPairs(
  headers: FingerprintHeaders,
  allowHeaders: readonly string[],
): readonly string[] {
  const pairs: string[] = [];
  for (const name of allowHeaders) {
    const raw = headers[name];
    const value = typeof raw === 'string' ? raw : raw === undefined ? '' : raw.join(',');
    if (value.length > 0) pairs.push(`${name}=${value}`);
  }
  return pairs.sort();
}

/** The separator between the keyed message's fields. A NUL cannot occur in an id, a tier key,
 * a protocol name or an HTTP header value, and JSON writes one inside a string as `\u0000`, so
 * no field can run into its neighbour: two different tuples never share a message. */
const FIELD_SEPARATOR = '\u0000';

export interface BridgeKeyInput {
  /** The instance's agent-key HMAC secret (`API_KEY_HMAC_SECRET`); the per-version key is
   * derived from it, so the secret itself never keys a digest. */
  readonly secret: string;
  readonly owner: string;
  readonly agent: string;
  /** The tier key named in the request's `model` field. */
  readonly tierKey: string;
  /** The client's protocol (`openai` or `anthropic`). */
  readonly protocol: string;
  /** The parsed client body, exactly as the client sent it. */
  readonly wireBody: unknown;
  readonly headers: FingerprintHeaders;
  /** The instant of the request; decides which superseded versions still match. */
  readonly now: Date;
  /** One claim lifetime. Defaults to `DEFAULT_VERSION_GRACE_MS`. */
  readonly graceMs?: number;
  /** The known versions, oldest first. Defaults to this build's `FINGERPRINT_VERSIONS`; a
   * test passes a synthetic second version. */
  readonly versions?: readonly FingerprintVersion[];
}

function keyFor(version: FingerprintVersion, input: BridgeKeyInput): string {
  const { canonical } = canonicalWireBody(input.wireBody, version.removedFields);
  const message = [
    version.id,
    input.owner,
    input.agent,
    input.tierKey,
    input.protocol,
    canonical,
    allowHeaderPairs(input.headers, version.allowHeaders).join(','),
  ].join(FIELD_SEPARATOR);
  // K = HMAC(secret, 'bridge-fp/<version>'): a key per version, derived from the secret, so a
  // digest computed for one purpose is never valid for another.
  const versionKey = createHmac('sha256', input.secret).update(`bridge-fp/${version.id}`).digest();
  return createHmac('sha256', versionKey).update(message, 'utf8').digest('hex');
}

/**
 * The fingerprints a request may match, CURRENT version first (D4): the key a new claim is
 * written under, then, while a superseded version is inside its grace period (one claim
 * lifetime after its successor first shipped), that version's key too, so an open claim made
 * before a deploy that changed the canonicalisation is still found by the retry that follows.
 *
 * Each key is a 64-character lowercase hex string. None may be logged, labelled or thrown.
 */
export function bridgeKeys(input: BridgeKeyInput): readonly string[] {
  const versions = input.versions ?? FINGERPRINT_VERSIONS;
  const graceMs = input.graceMs ?? DEFAULT_VERSION_GRACE_MS;
  const current = versions[versions.length - 1];
  if (current === undefined) throw new Error('no fingerprint version is defined');
  const keys = [keyFor(current, input)];
  // Newest superseded version first, so a lookup that prefers the earlier key prefers the
  // newer generation.
  for (let i = versions.length - 2; i >= 0; i -= 1) {
    const successor = versions[i + 1];
    const startedAt = successor?.activeFrom;
    const older = versions[i];
    if (older === undefined || startedAt === null || startedAt === undefined) continue;
    if (input.now.getTime() < startedAt.getTime() + graceMs) keys.push(keyFor(older, input));
  }
  return keys;
}
