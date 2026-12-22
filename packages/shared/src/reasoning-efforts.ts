/**
 * Supported reasoning-effort levels per model (add-reasoning-effort-mapping, design Decision 6).
 *
 * Resolution: the owner's `owner_reasoning_efforts` on the model row, then the bundled table
 * below keyed by the exact catalog `model_key`, else UNKNOWN. A level set is NEVER inferred from
 * a model id, a provider family, or a provider listing: an entry exists only where a document
 * (or a recorded probe) states the levels, and carries that source and the date it was checked.
 *
 * The levels are used to map an effort across vendors, and, for the ChatGPT backend only (which
 * rejects values it does not accept), to fit a same-family effort to the closest one. Every
 * other same-family effort is passed as sent. Browser-safe: no server imports.
 */

/** The neutral scale, lowest to highest. Owner-set levels are drawn from it. */
export const REASONING_EFFORT_SCALE = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type ReasoningEffortLevel = (typeof REASONING_EFFORT_SCALE)[number];

/** Where a resolved level set came from. Absent (undefined) means unknown. */
export type ReasoningEffortsSource = 'owner' | 'bundled';

export interface BundledReasoningEfforts {
  /** The levels the source states for this model. May include a vendor word the scale cannot
   * order (for example `ultra`); the clamp ignores those. */
  readonly levels: readonly string[];
  /** The URL of the document or endpoint that states the levels. Required, non-empty. */
  readonly source: string;
  /** ISO date (YYYY-MM-DD) the statement was last checked. Required. */
  readonly verifiedOn: string;
  /** Optional free-text note (how it was observed). */
  readonly note?: string;
}

const CHATGPT_CATALOG_SOURCE = 'https://chatgpt.com/backend-api/codex/models';
const CHATGPT_NOTE =
  'Stated by the ChatGPT Codex catalog (supported_reasoning_levels), probe R0 in scripts/verify-chatgpt-oauth.md; one account, client_version 0.177.4. The catalog also lists ultra and persistent; they are left out because the API rejects both (probe R2).';

const chatgpt = (levels: readonly string[]): BundledReasoningEfforts => ({
  levels,
  source: CHATGPT_CATALOG_SOURCE,
  verifiedOn: '2026-12-21',
  note: CHATGPT_NOTE,
});

const doc = (
  source: string,
  levels: readonly string[],
  verifiedOn: string,
): BundledReasoningEfforts => ({ levels, source, verifiedOn });

const OPENAI_MODEL_DOC = 'https://developers.openai.com/api/docs/models/';
const ANTHROPIC_EFFORT_DOC = 'https://platform.claude.com/docs/en/build-with-claude/effort';
const CHECKED = '2026-12-21';
const NONE_TO_MAX = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const NONE_TO_XHIGH = ['none', 'low', 'medium', 'high', 'xhigh'] as const;

const TO_MAX = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * The curated table, keyed by exact model key. Add an entry only with a stated source.
 * Keys are the catalog form `<family>:<model>`; ChatGPT models use `chatgpt:<model>` (they have no
 * pricing-catalog key, see {@link reasoningEffortKey}).
 */
export const BUNDLED_REASONING_EFFORTS: Readonly<Record<string, BundledReasoningEfforts>> = {
  'chatgpt:gpt-6.3-astra': chatgpt(TO_MAX),
  'chatgpt:gpt-6.2-astra': chatgpt(TO_MAX),
  'chatgpt:gpt-6.2-sol': chatgpt(TO_MAX),
  'chatgpt:gpt-6.1-terra': chatgpt(TO_MAX),
  'chatgpt:gpt-6.1-sol': chatgpt(TO_MAX),
  'chatgpt:gpt-6-astra': chatgpt(TO_MAX),
  'chatgpt:gpt-6-sol': chatgpt(TO_MAX),
  'chatgpt:gpt-6-luna': chatgpt(TO_MAX),
  'chatgpt:gpt-5.6-luna': chatgpt(TO_MAX),

  // Anthropic: only a model whose effort page states all its levels (the page also says
  // Claude Opus 5.x, Sonnet 5.x and others support them, but a key is added only once its exact
  // catalog string is confirmed).
  'anthropic:claude-sonnet-5-5': doc(ANTHROPIC_EFFORT_DOC, TO_MAX, CHECKED),

  // OpenAI API: each model page's `reasoning.effort supports ...` statement. A model whose page
  // gives no full list (for example gpt-6.2-sol) has no entry. Chat Completions may reject some
  // values the Responses API accepts; this table is only used across vendors, never to validate.
  'openai:gpt-6.3-astra': doc(`${OPENAI_MODEL_DOC}gpt-6.3-astra`, TO_MAX, CHECKED),
  'openai:gpt-6.1-terra': doc(`${OPENAI_MODEL_DOC}gpt-6.1-terra`, NONE_TO_MAX, CHECKED),
  'openai:gpt-6.1-sol': doc(`${OPENAI_MODEL_DOC}gpt-6.1-sol`, TO_MAX, CHECKED),
  'openai:gpt-6-astra': doc(`${OPENAI_MODEL_DOC}gpt-6-astra`, TO_MAX, CHECKED),
  'openai:gpt-6-sol': doc(`${OPENAI_MODEL_DOC}gpt-6-sol`, NONE_TO_MAX, CHECKED),
  'openai:gpt-6-luna': doc(`${OPENAI_MODEL_DOC}gpt-6-luna`, NONE_TO_MAX, CHECKED),
  'openai:gpt-5.6-sol': doc(`${OPENAI_MODEL_DOC}gpt-5.6-sol`, NONE_TO_MAX, CHECKED),
  'openai:gpt-5.6-luna': doc(`${OPENAI_MODEL_DOC}gpt-5.6-luna`, NONE_TO_MAX, CHECKED),
  'openai:gpt-5.6-terra': doc(`${OPENAI_MODEL_DOC}gpt-5.6-terra`, NONE_TO_MAX, CHECKED),
  'openai:gpt-5.5': doc(`${OPENAI_MODEL_DOC}gpt-5.5`, NONE_TO_XHIGH, CHECKED),
  'openai:gpt-5.4': doc(`${OPENAI_MODEL_DOC}gpt-5.4`, NONE_TO_XHIGH, CHECKED),
  'openai:gpt-5.2': doc(`${OPENAI_MODEL_DOC}gpt-5.2`, NONE_TO_XHIGH, CHECKED),
};

/**
 * Provider host to the family used ONLY for this table, for a host the pricing catalog does not
 * map (a subscription backend has no catalog key). Kept local on purpose: widening the pricing
 * host map would change cost resolution (owner-approved deviation, 2026-12-21).
 */
const EFFORT_ONLY_HOST_FAMILIES: Readonly<Record<string, string>> = {
  'chatgpt.com': 'chatgpt',
};

/**
 * The table key for a model: the pricing catalog key when the provider has one, else the local
 * host-family key, else null (no bundled entry can apply). Exact: no family or prefix fallback.
 */
export function reasoningEffortKey(
  catalogKey: string | null,
  providerBaseUrl: string,
  externalModelId: string,
): string | null {
  if (catalogKey !== null) return catalogKey;
  let host: string;
  try {
    host = new URL(providerBaseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const family = EFFORT_ONLY_HOST_FAMILIES[host];
  if (family === undefined) return null;
  let id = externalModelId.trim().toLowerCase();
  if (id.startsWith(`${family}/`)) id = id.slice(family.length + 1);
  return id === '' ? null : `${family}:${id}`;
}

export interface ResolvedReasoningEfforts {
  readonly levels: readonly string[];
  readonly source: ReasoningEffortsSource;
}

/**
 * Resolve a model's supported levels. `ownerValue` is the row's `owner_reasoning_efforts`:
 * `null`/`undefined` falls through to the bundled table by EXACT key, else unknown (`null`
 * result, never an empty set); an empty array is the owner saying "takes no effort" and wins.
 */
export function resolveReasoningEfforts(
  modelKey: string | null,
  ownerValue: readonly string[] | null | undefined,
): ResolvedReasoningEfforts | null {
  if (ownerValue !== null && ownerValue !== undefined) {
    return { levels: [...ownerValue], source: 'owner' };
  }
  if (modelKey === null) return null;
  const entry = Object.prototype.hasOwnProperty.call(BUNDLED_REASONING_EFFORTS, modelKey)
    ? BUNDLED_REASONING_EFFORTS[modelKey]
    : undefined;
  return entry === undefined ? null : { levels: [...entry.levels], source: 'bundled' };
}

/** True for a value on the neutral scale (exact, case-sensitive). */
export function isReasoningEffortLevel(value: unknown): value is ReasoningEffortLevel {
  return typeof value === 'string' && (REASONING_EFFORT_SCALE as readonly string[]).includes(value);
}
