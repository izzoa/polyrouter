/**
 * Bundled pricing snapshot (#8, §7.7) — a vendored subset of LiteLLM's
 * `model_prices_and_context_window.json` covering the §8 BYOK providers plus a
 * curated free set, run through the same `parseLiteLlmCatalog` used for the live
 * refresh. Values are a point-in-time snapshot (USD per token, as LiteLLM ships
 * them); an admin `refresh` supersedes them from the live source.
 *
 * A content change MUST bump `BUNDLED_CATALOG_VERSION` so it lands as a new
 * effective-dated version rather than being swallowed by the same-version row.
 */
import { parseLiteLlmCatalog, type BundledPrice } from '@polyrouter/shared/server';

const LITELLM_SNAPSHOT: Record<string, unknown> = {
  'gpt-4o': {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: 0.0000025,
    output_cost_per_token: 0.00001,
    // Batch-tier pair (add-batch-inference), verbatim from LiteLLM 2026-09-04.
    input_cost_per_token_batches: 0.00000125,
    output_cost_per_token_batches: 0.000005,
    cache_read_input_token_cost: 0.00000125,
    max_input_tokens: 128000,
    max_output_tokens: 16384,
    supports_function_calling: true,
    supports_vision: true,
  },
  'gpt-4o-mini': {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: 0.00000015,
    output_cost_per_token: 0.0000006,
    input_cost_per_token_batches: 0.000000075,
    output_cost_per_token_batches: 0.0000003,
    cache_read_input_token_cost: 0.000000075,
    max_input_tokens: 128000,
    max_output_tokens: 16384,
    supports_function_calling: true,
    supports_vision: true,
  },
  'o3-mini': {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: 0.0000011,
    output_cost_per_token: 0.0000044,
    max_input_tokens: 200000,
    max_output_tokens: 100000,
    supports_function_calling: true,
    supports_reasoning: true,
  },
  // Re-vendored 2026-11-25 (add-batch-cache-pricing): every field below is LiteLLM's
  // value for the keys the parser reads (fetched 2026-11-25), and every figure was
  // cross-checked against the provider's published page (see design.md > Verified
  // prices) before it was typed in. Nothing here is computed from another figure.
  'claude-sonnet-4-5': {
    litellm_provider: 'anthropic',
    mode: 'chat',
    input_cost_per_token: 0.000003,
    output_cost_per_token: 0.000015,
    cache_read_input_token_cost: 3e-7,
    cache_creation_input_token_cost: 0.00000375,
    cache_creation_input_token_cost_above_1hr: 0.000006,
    // Batch pair and batch cache rates (LiteLLM now carries them for the anthropic
    // family). The batch 1-hour write has no LiteLLM key, so it stays unknown.
    input_cost_per_token_batches: 0.0000015,
    output_cost_per_token_batches: 0.0000075,
    cache_read_input_token_cost_batches: 1.5e-7,
    cache_creation_input_token_cost_batches: 0.000001875,
    max_input_tokens: 200000,
    max_output_tokens: 64000,
    supports_function_calling: true,
    supports_reasoning: true,
    supports_vision: true,
  },
  'claude-sonnet-5-5': {
    litellm_provider: 'anthropic',
    mode: 'chat',
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 1e-7,
    cache_creation_input_token_cost: 0.0000025,
    cache_creation_input_token_cost_above_1hr: 0.000004,
    input_cost_per_token_batches: 0.000001,
    output_cost_per_token_batches: 0.000005,
    cache_read_input_token_cost_batches: 5e-8,
    cache_creation_input_token_cost_batches: 0.00000125,
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    supports_function_calling: true,
    supports_reasoning: true,
    supports_vision: true,
  },
  // OpenAI GPT-6.2 Sol: `cache_creation_input_token_cost` is the 30-minute write, the
  // only write Chat Completions can make. The 12-hour write, the 272k-token context
  // tier and the priority / ultrafast service tiers are not read by the parser.
  'gpt-6.2-sol': {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 1e-7,
    cache_creation_input_token_cost: 0.0000025,
    input_cost_per_token_batches: 0.000001,
    output_cost_per_token_batches: 0.000005,
    cache_read_input_token_cost_batches: 5e-8,
    cache_creation_input_token_cost_batches: 0.00000125,
    max_input_tokens: 922000,
    max_output_tokens: 128000,
    supports_function_calling: true,
    supports_reasoning: true,
    supports_vision: true,
  },
  // Gemini 4 Neon: implicit caching only, so LiteLLM (correctly) has no cache write.
  'gemini/gemini-4-neon': {
    litellm_provider: 'gemini',
    mode: 'chat',
    input_cost_per_token: 0.000003,
    output_cost_per_token: 0.000015,
    cache_read_input_token_cost: 1.5e-7,
    input_cost_per_token_batches: 0.0000015,
    output_cost_per_token_batches: 0.0000075,
    cache_read_input_token_cost_batches: 7.5e-8,
    max_input_tokens: 1048576,
    max_output_tokens: 1048576,
    supports_function_calling: true,
    supports_reasoning: true,
    supports_vision: true,
  },
  'claude-3-5-haiku-latest': {
    litellm_provider: 'anthropic',
    mode: 'chat',
    input_cost_per_token: 0.0000008,
    output_cost_per_token: 0.000004,
    max_input_tokens: 200000,
    supports_function_calling: true,
  },
  'gemini/gemini-1.5-pro': {
    litellm_provider: 'gemini',
    mode: 'chat',
    input_cost_per_token: 0.00000125,
    output_cost_per_token: 0.000005,
    max_input_tokens: 2000000,
    supports_function_calling: true,
    supports_vision: true,
  },
  'gemini/gemini-1.5-flash': {
    litellm_provider: 'gemini',
    mode: 'chat',
    input_cost_per_token: 0.000000075,
    output_cost_per_token: 0.0000003,
    max_input_tokens: 1000000,
    supports_function_calling: true,
    supports_vision: true,
  },
  'deepseek-chat': {
    litellm_provider: 'deepseek',
    mode: 'chat',
    input_cost_per_token: 0.00000027,
    output_cost_per_token: 0.0000011,
    cache_read_input_token_cost: 0.00000007,
    max_input_tokens: 65536,
    max_output_tokens: 8192,
    supports_function_calling: true,
  },
  'mistral/mistral-large-latest': {
    litellm_provider: 'mistral',
    mode: 'chat',
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.000006,
    max_input_tokens: 128000,
    max_output_tokens: 262144,
    supports_function_calling: true,
  },
  'groq/llama-3.3-70b-versatile': {
    litellm_provider: 'groq',
    mode: 'chat',
    input_cost_per_token: 0.00000059,
    output_cost_per_token: 0.00000079,
    max_input_tokens: 128000,
    max_output_tokens: 32768,
    supports_function_calling: true,
  },
  // §8 BYOK families (E5.3) — real per-token values vendored from LiteLLM's
  // canonical catalog; keys use LiteLLM's `<family>/<model>` form (canonicalized
  // to `family:model`, matching `deriveModelKey(intl-host, bare-model-id)`).
  'dashscope/qwen-max': {
    litellm_provider: 'dashscope',
    mode: 'chat',
    input_cost_per_token: 0.0000016,
    output_cost_per_token: 0.0000064,
    max_input_tokens: 30720,
    max_output_tokens: 8192,
    supports_function_calling: true,
  },
  'dashscope/qwen-plus': {
    litellm_provider: 'dashscope',
    mode: 'chat',
    input_cost_per_token: 0.0000004,
    output_cost_per_token: 0.0000012,
    max_input_tokens: 129024,
    max_output_tokens: 16384,
    supports_function_calling: true,
  },
  'moonshot/kimi-k2-0905-preview': {
    litellm_provider: 'moonshot',
    mode: 'chat',
    input_cost_per_token: 0.0000006,
    output_cost_per_token: 0.0000025,
    cache_read_input_token_cost: 0.00000015,
    max_input_tokens: 262144,
    max_output_tokens: 262144,
    supports_function_calling: true,
  },
  'minimax/MiniMax-M2': {
    litellm_provider: 'minimax',
    mode: 'chat',
    input_cost_per_token: 0.0000003,
    output_cost_per_token: 0.0000012,
    cache_read_input_token_cost: 0.00000003,
    max_input_tokens: 200000,
    max_output_tokens: 8192,
    supports_function_calling: true,
  },
  'zai/glm-4.5': {
    litellm_provider: 'zai',
    mode: 'chat',
    input_cost_per_token: 0.0000006,
    output_cost_per_token: 0.0000022,
    max_input_tokens: 128000,
    max_output_tokens: 32000,
    supports_function_calling: true,
  },
  'zai/glm-4.5-air': {
    litellm_provider: 'zai',
    mode: 'chat',
    input_cost_per_token: 0.0000002,
    output_cost_per_token: 0.0000011,
    max_input_tokens: 128000,
    max_output_tokens: 32000,
    supports_function_calling: true,
  },
  'xai/grok-4': {
    litellm_provider: 'xai',
    mode: 'chat',
    input_cost_per_token: 0.000003,
    output_cost_per_token: 0.000015,
    max_input_tokens: 256000,
    max_output_tokens: 256000,
    supports_function_calling: true,
  },
  'xai/grok-3-mini': {
    litellm_provider: 'xai',
    mode: 'chat',
    input_cost_per_token: 0.0000003,
    output_cost_per_token: 0.0000005,
    max_input_tokens: 131072,
    max_output_tokens: 131072,
    supports_function_calling: true,
  },
  command: {
    litellm_provider: 'cohere',
    mode: 'completion',
    input_cost_per_token: 0.000001,
    output_cost_per_token: 0.000002,
    max_input_tokens: 4096,
    max_output_tokens: 4096,
  },
  // Curated free set (§8) — $0 tiers routable for simple traffic.
  'openrouter/meta-llama/llama-3.3-70b-instruct:free': {
    litellm_provider: 'openrouter',
    mode: 'chat',
    input_cost_per_token: 0,
    output_cost_per_token: 0,
    max_input_tokens: 65536,
    supports_function_calling: true,
  },
  'text-embedding-3-small': {
    // Non-chat: MUST be skipped by the parser (guards the mode filter).
    litellm_provider: 'openai',
    mode: 'embedding',
    input_cost_per_token: 0.00000002,
    output_cost_per_token: 0,
  },
};

/** UTC instant used as `valid_from` for every bundled row. Bump on any change.
 * 2026-08-19: re-vendored with `max_output_tokens` from the live LiteLLM file
 * (add-output-cap-guardrails); entries whose live counterpart carries no
 * explicit cap (claude-3-5-haiku-latest, gemini-1.5-*, the openrouter free
 * model) deliberately stay cap-less — unknown-not-wrong. */
// 2026-09-05: batch-tier pairs (add-batch-inference). LiteLLM then carried them for
// the `openai` family only, so the two entries that gained one here are the OpenAI
// ones; the anthropic-family pair arrives with the 2026-11-25 re-vendor below.
//
// 2026-09-21: tri-state capability flags (honest-model-capabilities). NOTE that
// the snapshot's JSON below is UNCHANGED by that work — what changed is the
// parser (which now carries an explicit `false`) and the write path (which now
// writes null instead of coercing an unstated flag to false). The derived rows
// therefore differ even though a diff of this file shows no entry edited, so the
// usual "content changed → bump the version" trigger does not fire for a reader
// skimming it. The bump is REQUIRED regardless: `applyVersions` skips any entry
// whose `validFrom` is not later than the stored one, so without it an instance
// that already seeded 2026-09-05 keeps every coerced `false` forever.
//
// 2026-11-25: re-vendored for add-batch-cache-pricing. The parser now reads four more
// LiteLLM keys (`cache_creation_input_token_cost_above_1hr` and the three
// `…_batches` cache keys), so this is the point at which the anthropic-family batch
// pair and the batch cache rates come FROM LiteLLM (LiteLLM has carried the pair for
// every current Claude model since the 2026-09-05 note above; that note is replaced,
// not contradicted). Four entries changed: `claude-sonnet-4-5` was refreshed to
// LiteLLM's current values, and `claude-sonnet-5-5`, `gpt-6.2-sol` and
// `gemini/gemini-4-neon` are new. `gpt-4o`, `gpt-4o-mini` and `claude-3-5-haiku-latest`
// are unchanged: LiteLLM has no batch cache-read key for the two GPT-4o entries
// (OpenAI lists none), and no longer lists the Haiku 3.5 key at all. Anthropic's batch
// 1-hour write rate is published by no source, so no entry carries it. The bump
// (UTC midnight of the apply date) is the mechanism that lands the new rows on an
// instance that already seeded 2026-09-21: the seed skips any version no later than
// the stored one.
export const BUNDLED_CATALOG_VERSION = new Date('2026-11-25T00:00:00.000Z');

export const BUNDLED_PRICES: BundledPrice[] = parseLiteLlmCatalog(LITELLM_SNAPSHOT);
