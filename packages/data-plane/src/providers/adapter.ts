/**
 * The provider-call layer's public contract. A `ProviderAdapter` takes the
 * protocol-agnostic `Normalized*` IR (from #5), serializes it to the provider's
 * wire protocol, calls the provider over the SSRF-guarded transport, and parses
 * the reply back into the IR — plus `listModels`/`testConnection`. It defines no
 * response shape of its own (CLAUDE.md invariant 2) and stores nothing; #7
 * supplies the decrypted credential, #10 composes routing/fallback + the breaker.
 */
import type { ThinkingControlSnapshot } from '@polyrouter/shared';
import type {
  AdapterQuirks,
  NormalizedRequest,
  NormalizedResponse,
  NormalizedStreamEvent,
} from '../proxy/translate';
import type { BatchAdapter } from './batch';
import type { PlanErrorDialect } from './plan-errors';
import type { PlanUsageDialect, PlanUsageObservation } from './plan-usage';

export type ProviderKind = 'api_key' | 'subscription' | 'custom' | 'local';
// 'openai_responses' (add-chatgpt-responses) is UPSTREAM/preset-only — no client speaks
// it to /v1, and the public provider-create DTO deliberately does not accept it.
export type ProviderProtocol = 'openai_compatible' | 'anthropic_compatible' | 'openai_responses';
export type RuntimeMode = 'selfhosted' | 'cloud';

/** Per-call context. `signal` aborts the call (breaker-neutral); `traceId` is
 * for the caller's own correlation (never the credential). */
export interface CallContext {
  readonly signal?: AbortSignal;
  readonly onThinkingSent?: (sent: ThinkingControlSnapshot, outputLimit?: number | null) => void;
  readonly traceId?: string;
  /** Per-attempt liveness callback (fix-long-call-timeouts): invoked on
   * upstream body-byte arrival (keepalive comments included). Inert once its
   * attempt settles — a stale callback never re-arms a later attempt. */
  readonly onBytes?: () => void;
  /** Per-attempt plan-usage callback (add-subscription-quota-display, design D2): a sibling of
   * `onBytes`. Invoked only when the adapter's config also carries a `usageDialect`, with the
   * numbers-and-enums observation parsed from a response the call already holds. The adapter
   * contains every throw from it, so it can never alter the call. */
  readonly onPlanUsage?: (obs: PlanUsageObservation) => void;
}

/** How the credential authenticates (add-subscription-oauth). `api_key` (default) is
 * every pre-existing behavior; `oauth_bearer` is set by credential resolution when the
 * envelope is a structured OAuth credential — Anthropic-compatible adapters then send
 * `Authorization: Bearer` + `anthropic-beta: <oauthBeta>` instead of `x-api-key`. */
export type AuthScheme = 'api_key' | 'oauth_bearer';

export interface ProviderConfig {
  readonly protocol: ProviderProtocol;
  readonly baseUrl: string;
  /** Already-decrypted by the caller (#7). Passed only in the auth header. */
  readonly credential: string;
  readonly kind: ProviderKind;
  readonly mode: RuntimeMode;
  /** Defaults to 'api_key' — every existing caller unchanged. */
  readonly authScheme?: AuthScheme;
  /** The preset's OAuth `anthropic-beta` value — TRUSTED registry data threaded by
   * credential resolution, never user input. Required under `oauth_bearer` on the
   * Anthropic protocol (missing → typed configuration error, never a header-less call). */
  readonly oauthBeta?: string;
  /** The ChatGPT account id for the Responses protocol (add-chatgpt-responses) —
   * TRUSTED envelope data threaded by credential resolution, never user input.
   * Emitted as the `chatgpt-account-id` header; required for `openai_responses`. */
  readonly oauthAccountId?: string;
  /** An absolute model-listing URL that replaces `baseUrl` + the protocol's models path for
   * `listModels()` / `testConnection()` only (add-key-subscription-presets). TRUSTED bundled
   * preset data threaded by the adapter builder, never user input; chat and streaming are
   * unaffected, and the guarded transport still SSRF-checks it at connect time. */
  readonly modelsUrl?: string;
  /** Compatibility version sent only on a ChatGPT catalog listing. */
  readonly catalogClientVersion?: string;
  /** A subscription preset's plan-error dialect (classify-plan-quota-errors): when set, a
   * recognized plan code or message in a non-2xx chat, stream-open or listing response takes
   * its plan kind before the generic status map. TRUSTED bundled preset data threaded by the
   * adapter builder, never user input and never derived from the host. */
  readonly errorDialect?: PlanErrorDialect;
  /** A subscription preset's plan-usage dialect (add-subscription-quota-display): when set AND a
   * call carries `onPlanUsage`, the adapter parses that dialect's usage from the response it
   * already holds. TRUSTED bundled preset data threaded by the adapter builder, never user input
   * and never derived from the host. A provider without one is never parsed, not even for a
   * header read (invariant 9). */
  readonly usageDialect?: PlanUsageDialect;
  /** Anthropic requires max_tokens; used when the IR omits maxOutputTokens. */
  readonly defaultMaxOutputTokens?: number;
  /** Abort if no response headers / first stream event arrive in time. */
  readonly firstByteTimeoutMs?: number;
  /** Optional bound on inter-event gaps for a stream (not an overall deadline). */
  readonly idleTimeoutMs?: number;
  /** Core's stream first/inter-event bound for THIS provider's calls
   * (fix-long-call-timeouts): informs the dispatcher body-timeout derivation
   * (`max(idle, this) + margin`). Set by the proxy; a conservative ceiling
   * applies when absent. */
  readonly streamEventTimeoutMs?: number;
  /** Cap on a buffered (non-streaming) response body; defaults to
   * `DEFAULT_MAX_RESPONSE_BYTES`. Overridable mainly for tests (E11.1). */
  readonly maxResponseBytes?: number;
  /** Forwarded to #5's translate adapter (genuine provider deviations). */
  readonly quirks?: AdapterQuirks;
  /** Merged into outbound requests (a seam reserved for a preset-declared client identity; never user input or inbound headers). */
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

/**
 * A provider-listed price estimate (add-provider-price-sync-and-edit) — surfaced
 * from a models endpoint that carries per-model prices (OpenRouter and
 * OpenAI-compatible aggregators). Normalized to per-1M USD at the adapter boundary.
 * NOT an authoritative rate: the cost resolver uses the captured value as a
 * clearly-marked, LAST-resort fallback (`source: listed`) only when the catalog
 * (exact + native-family) is unknown, never overriding it (invariant 4's
 * listed-fallback exception; record-listed-price-fallback). `isFree` is set only
 * when every monetary dimension the provider lists is zero — a zero-token model
 * with a per-request/image charge is `$0` but not free (so the resolver records it
 * as unknown, not free).
 */
export interface ProviderListedPricing {
  readonly inputPricePer1m: number;
  readonly outputPricePer1m: number;
  /** The listed per-token cache-read rate, per-1M USD (OpenRouter `input_cache_read`;
   * add-batch-cache-pricing). Omitted when the provider lists none or it is malformed. */
  readonly cacheReadPricePer1m?: number;
  /** The listed per-token cache-write rate, per-1M USD (OpenRouter `input_cache_write`).
   * States no TTL, so it prices default-TTL writes only. Omitted like the read rate. */
  readonly cacheWritePricePer1m?: number;
  readonly isFree?: boolean;
}

/**
 * A provider's own CLAIM about one of its models (honest-model-capabilities),
 * parallel in status to `ProviderListedPricing` above: non-authoritative
 * information the provider states about its own catalog, which the control plane
 * captures per model (`listed_supports_*`) and only ever surfaces as a clearly
 * marked estimate. It is the LAST tier of the display ladder and is NEVER routing
 * evidence — routing admits the exact catalog key alone (`fallback-routing`).
 *
 * Every field is THREE-valued and INDEPENDENT: present-and-true where the listing
 * states the capability, present-and-false where it positively excludes it, and
 * OMITTED where the listing says nothing. Omission is never rendered as `false` —
 * a provider that enumerates its accepted modalities says nothing about tool
 * calling by doing so, and inferring a negative from that silence would
 * manufacture the exact false-negative this field exists to prevent.
 *
 * The adapter transports the claim and never derives one: no capability is ever
 * inferred from a model id, a provider family, or any other heuristic.
 */
export interface ProviderModelCapabilities {
  readonly supportsTools?: boolean;
  readonly supportsVision?: boolean;
  readonly supportsReasoning?: boolean;
  /** Positive finite integer only; anything else is omitted (unknown-not-wrong). */
  readonly contextWindow?: number;
}

export interface ProviderModelInfo {
  readonly id: string;
  readonly displayName?: string;
  readonly pricing?: ProviderListedPricing;
  readonly capabilities?: ProviderModelCapabilities;
}

/** A model listing (add-live-subscription-models). `truncated` is set when the
 * adapter stopped before the provider's catalog was exhausted — the parse cap, the
 * page bound, or a stuck/repeating cursor — so a partial listing is never read as
 * the full catalog (a model on an unread page must not look retired). */
export type ModelListing = ProviderModelInfo[] & { readonly truncated?: true };

export type ConnectionResult =
  | { readonly ok: true; readonly models: number }
  | { readonly ok: false; readonly kind: string; readonly message: string };

export interface ProviderAdapter {
  readonly protocol: ProviderProtocol;
  chat(request: NormalizedRequest, ctx?: CallContext): Promise<NormalizedResponse>;
  chatStream(request: NormalizedRequest, ctx?: CallContext): AsyncGenerator<NormalizedStreamEvent>;
  listModels(ctx?: CallContext): Promise<ModelListing>;
  testConnection(ctx?: CallContext): Promise<ConnectionResult>;
  /** The optional asynchronous batch seam (add-batch-inference): present ONLY
   * when the provider family has a batch API — attached by the factory, never by
   * a protocol adapter on its own. Every decorator MUST forward it. */
  readonly batch?: BatchAdapter;
}

export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 30_000;

/**
 * Hard cap on a buffered (non-streaming) provider response body (E11.1). A
 * `base_url` only has to pass the SSRF *address* check — a hostile-but-public
 * endpoint is allowed by design — so the buffered drain must bound memory itself.
 * 10 MiB mirrors the `/v1` ingress bound; a real model list or completion JSON is
 * orders of magnitude smaller. Streaming SSE is consumed incrementally and exempt.
 */
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** Parse-time cap on the number of DISTINCT, length-valid model ids
 * `parseModelList` will materialize from one `listModels` response (defense-in-depth
 * under the byte cap; the write-time `MAX_SYNCED_MODELS` bound is what protects the
 * DB). Oversized/duplicate ids are skipped BEFORE they count toward this cap, so a
 * flood of junk ids can't starve out the valid ones (E11.1). */
export const MAX_PARSED_MODELS = 5_000;

/** Max external-model-id length. A longer id is skipped (not truncated — a
 * truncated id is a *wrong* id that could collide on `(provider_id, id)`). Shared
 * by the data-plane parse cap and the control-plane upsert guard. */
export const MAX_MODEL_ID_LEN = 512;
