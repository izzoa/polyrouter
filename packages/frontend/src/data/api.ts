import type {
  AttemptFailureEntry,
  BatchJobOrigin,
  BridgeHeldView,
  BridgeRowFacts,
  BridgeSummaryView,
  CacheWrite1hBasis,
  ClientVersionMode,
  ClientVersionSettings,
  HarnessType,
  ModelListing,
  ModelStackMetric,
  ModelStackView,
  RouteLeg,
  ThinkingTrace,
  RuleMatchType,
  TierBridgeCacheTtl,
  TierInteractiveMode,
} from '@polyrouter/shared';
import { API_BASE, PROXY_BASE } from './catalog';
import { validBudgetProgressIds, type BudgetProgressResponse } from '@polyrouter/shared';

/** The bridge's operating-view contracts (add-bridge-dashboard): one definition for the server
 * that answers and the pages that draw. */
export type { BridgeHeldView, BridgeRowFacts, BridgeSummaryView };

/** The by-model timeseries (add-model-stack-chart D1): one definition for the server that answers
 * and the Overview chart that draws, the bridge contracts' precedent above. */
export type { ModelStackMetric, ModelStackView };

/**
 * Typed `fetch` layer over the real backend (#18). Everything is same-origin in
 * production and Vite-proxied in dev, so paths are RELATIVE (`/api/...`, `/v1/...`)
 * and cookie auth rides along via `credentials: 'include'`. The proxy plane
 * (`/v1`) instead carries an agent key in `Authorization`. The prototype's
 * `BASE_URL` is display-only (snippets) and is never fetched.
 */

/** Normalized error surfaced to the store from any non-2xx response. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function isApiError(e: unknown): e is ApiError {
  return e instanceof ApiError;
}

export type Mode = 'selfhosted' | 'cloud';

export interface SessionInfo {
  userId: string;
  email: string;
  name: string;
  role: string | null;
  mode: Mode;
}

export interface LoginConfig {
  mode: Mode;
  emailPassword: boolean;
  oauthProviders: string[];
  /** Under invite_only the login gate hides public sign-up (user-administration). */
  registration: 'open' | 'invite_only';
}

/** Whitelisted admin user record (user-administration) — identity fields only. */
export interface AdminUserDto {
  id: string;
  email: string;
  name: string;
  role: string | null;
  disabled: boolean;
  createdAt: string;
}

export interface AdminInviteDto {
  id: string;
  email: string;
  tokenPrefix: string;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
}

export interface IssuedInviteDto {
  invite: AdminInviteDto;
  /** One-time link carrying the raw token — shown once for copy/manual delivery. */
  link: string;
  emailSent: boolean;
}

export interface RegistrationSettingsDto {
  mode: 'open' | 'invite_only';
  smtpConfigured: boolean;
}

export interface AgentDto {
  id: string;
  name: string;
  harness: string;
  prefix: string;
  lastUsedAt: string | null;
  createdAt: string;
  /** The owner's attestation that this agent's client is set up for the batch bridge's long
   * waits (add-batch-bridge). It describes the client's settings, not its credential, and a
   * new agent starts off. */
  bridgeReady: boolean;
  /** What `GET /v1/models` shows this agent's key (add-model-listing-scope); a new agent
   * starts at `all`. */
  modelListing: ModelListing;
  /** The agent's `/v1` limits (add-agent-rate-and-concurrency-caps); null = no limit. */
  maxRequestsPerMinute: number | null;
  maxConcurrent: number | null;
  /** Minutes unused before the owner is alerted (add-agent-health-alerts); null = off. */
  silentAfterMinutes: number | null;
  /** The tier key this agent is pinned to (add-agent-default-tier); null = routing defaults. */
  defaultTierKey: string | null;
  autoThinkingEffort?: import('@polyrouter/shared').AutoThinkingEffort | null;
}

/** The pair `PUT /agents/:id/limits` replaces as a unit. */
export interface AgentLimitsDto {
  maxRequestsPerMinute: number | null;
  maxConcurrent: number | null;
}

/** Create/rotate carry the raw key + snippet ONCE — held transiently, never stored. */
export interface AgentReveal extends AgentDto {
  key: string;
  snippet: string;
}

export type ApiProviderKind = 'api_key' | 'subscription' | 'custom' | 'local';
export type ApiProviderProtocol = 'openai_compatible' | 'anthropic_compatible';
/** Outbound token-cap spelling (add-max-tokens-spelling): `auto` (kind-derived) or the
 * literal OpenAI wire field the cap is emitted under. openai_compatible only. */
export type ApiMaxTokensSpelling = 'auto' | 'max_completion_tokens' | 'max_tokens';
/** How a `custom` provider is billed (stop-pricing-subscriptions D13): `per_token` (the default:
 * a model's price comes from its own setting, the catalog or its provider's listing),
 * `flat_rate` (a plan: requests are recorded at $0 and read `included`) or `free` (every model
 * is free). The server accepts anything but `per_token` for a `custom` provider only (422). */
export type ApiBillingMode = 'per_token' | 'flat_rate' | 'free';
export type ProviderStatus = 'unknown' | 'ok' | 'error';

/** add-provider-health-signals: the provider's DISPLAYED health, computed by the
 * server — whichever of its check record and live-traffic record was recorded
 * last. The dashboard renders it and never re-derives precedence. `message` is a
 * fixed operator label for the kind (never an upstream message). */
export type ProviderHealthState = 'reauthorize_required' | 'ok' | 'error' | 'failing' | 'unknown';
export type ProviderHealthSource = 'test' | 'sync' | 'refresh' | 'reconnect' | 'edit' | 'traffic';
export interface ProviderHealthDto {
  state: ProviderHealthState;
  kind: string | null;
  message: string | null;
  source: ProviderHealthSource | null;
  at: string | null;
}

/** classify-plan-quota-errors: why a plan provider is paused, and until when. The server
 * reads the shared cooldown store into every provider view; `until` is an ISO-8601 instant.
 * `untilSource` says whether the PROVIDER stated the end or polyrouter chose it. */
export type PlanCooldownKind = 'quota_exhausted' | 'risk_control' | 'plan_inactive';
export type PlanCooldownSource = 'provider' | 'default';
export interface PlanCooldownDto {
  kind: PlanCooldownKind;
  until: string;
  untilSource: PlanCooldownSource;
}

/** add-subscription-quota-display: a subscription plan's usage as the server holds it. Numbers,
 * enums and ISO-8601 instants only; never header or body text. `resetAt` and a null
 * `usedPercent` are the provider's silence, read as `unknown`, never as a zero. */
export type PlanUsageSpanDto = '5h' | 'daily' | 'weekly' | 'monthly' | 'annual';
export type PlanUsageBillingDto = 'plan' | 'extra_usage' | 'extra_usage_possible';
export interface PlanUsageWindowDto {
  key: string;
  group: 'account' | 'model';
  span: PlanUsageSpanDto | null;
  minutes: number | null;
  scope: string | null;
  usedPercent: number | null;
  resetAt: string | null;
  observedAt: string;
  source: 'traffic' | 'refresh';
}
export interface PlanUsageDto {
  windows: PlanUsageWindowDto[];
  billing: { state: PlanUsageBillingDto; observedAt: string } | null;
}
/** `availableAt` is the shared refresh cooldown's end; null means a refresh is allowed now. */
export interface PlanUsageRefreshDto {
  availableAt: string | null;
}
/** add-subscription-usage-history: one observation of a window, as the history stores it. A null
 * `usedPercent` is a reading whose percent was unknown: a gap in the graph, never a zero. */
export interface PlanUsageHistorySampleDto {
  at: string;
  usedPercent: number | null;
  resetAt: string | null;
}
/** One window's samples over its CURRENT span (`from` until now), oldest first. `key` is the
 * snapshot window's own `key` (`PlanUsageWindowDto.key`); `label` follows the usage line's label
 * rules, or is the key itself for a window the snapshot no longer carries. */
export interface PlanUsageHistoryWindowDto {
  key: string;
  group: 'account' | 'model';
  span: PlanUsageSpanDto | null;
  minutes: number | null;
  scope: string | null;
  label: string;
  from: string;
  resetAt: string | null;
  samples: PlanUsageHistorySampleDto[];
}
/** `GET /providers/:id/plan-usage/history`: only windows with at least one sample in their span,
 * in the usage line's order (`{ windows: [] }` before the first sample). It calls nothing
 * upstream. */
export interface PlanUsageHistoryDto {
  windows: PlanUsageHistoryWindowDto[];
}
/** `POST /providers/:id/plan-usage/refresh`: a failed read still answers 200 with `ok: false`,
 * its kind and a fixed message, and a view whose `planUsage` is unchanged. */
export interface PlanUsageRefreshResultDto {
  ok: boolean;
  kind?: string;
  message?: string;
  provider: ProviderDto;
}

export interface ProviderDto {
  id: string;
  name: string;
  kind: string;
  protocol: string;
  baseUrl: string | null;
  status: string;
  /** Outbound token-cap spelling (add-max-tokens-spelling); `auto` or a literal wire field. */
  maxTokensSpelling: ApiMaxTokensSpelling;
  /** How a `custom` provider is billed (stop-pricing-subscriptions D13): always `per_token` for
   * every other kind. The server always sends it; optional here, like `autoPruneUnlisted`, so
   * older test doubles still type-check, and read as `per_token` (the default) when absent. */
  billingMode?: ApiBillingMode;
  hasCredential: boolean;
  /** Subscription-OAuth display/state metadata (non-secret; add-subscription-oauth). */
  oauthPreset: string | null;
  /** add-key-subscription-presets: the key preset this row was connected from (a non-secret
   * marker, never the key), or null. Separate from `oauthPreset` on purpose: a key-preset
   * row is never OAuth-connected, so it has no token line and no Reconnect. Optional here,
   * like `autoPruneUnlisted`, so older test doubles still type-check; absent reads as null. */
  keyPreset?: string | null;
  credentialExpiresAt: string | null;
  credentialError: string | null;
  /** Upstream patience overrides (fix-long-call-timeouts); null = inherit. */
  firstByteTimeoutMs: number | null;
  idleTimeoutMs: number | null;
  /** add-auto-prune-unlisted-models: sync deletes unreferenced models unlisted 7+ days.
   * The server always sends it; optional here so older test doubles still type-check, and
   * read as on (the server default) when absent. */
  autoPruneUnlisted?: boolean;
  /** allow-preset-client-identity: the per-provider identity-imitation switch (off by
   * default) and, when the provider's preset declares an identity that is available for it,
   * the imitated client's label (never header names or values). Optional here, like
   * `autoPruneUnlisted`, so older test doubles still type-check; absent reads as off / none. */
  imitateClientIdentity?: boolean;
  clientIdentity?: ClientIdentityView | null;
  /** classify-plan-quota-errors: the active plan pause, or null. Always sent by the server. */
  planCooldown: PlanCooldownDto | null;
  /** add-subscription-quota-display: the plan's usage snapshot and whether a refresh is on offer
   * (null: no usage endpoint). Optional here, like `keyPreset`, so older test doubles still
   * type-check; absent reads as null. */
  planUsage?: PlanUsageDto | null;
  planUsageRefresh?: PlanUsageRefreshDto | null;
  /** add-subscription-usage-history: the per-provider usage-schedule switch (on by default for
   * every row). The server always sends it; optional here, like `autoPruneUnlisted`, so older
   * test doubles still type-check, and read as on (the server default) when absent. */
  checkPlanUsage?: boolean;
  /** add-dismissible-terms-risk: the server-stamped acknowledgment of the terms risk, or null.
   * The server always sends it; optional here, like `checkPlanUsage`, so older test doubles still
   * type-check, and read as null (the notice shows) when absent. */
  termsRiskAcknowledgedAt?: string | null;
  createdAt: string;
  health: ProviderHealthDto;
  /** The two raw records (non-secret) behind `health`. */
  lastErrorKind: string | null;
  lastErrorMessage: string | null;
  statusSource: string | null;
  statusChangedAt: string | null;
  trafficState: string | null;
  trafficErrorKind: string | null;
  trafficErrorMessage: string | null;
  trafficAt: string | null;
}

/** The instance timeout defaults (fix-long-call-timeouts) — for honest
 * inherit display in the provider form. */
export interface TimeoutDefaults {
  firstByteTimeoutMs: number;
  idleTimeoutMs: number;
}

/** The client a preset declares an identity for: its label only, never header names or
 * values (allow-preset-client-identity). */
export interface ClientIdentityView {
  label: string;
}

/** An enabled subscription-OAuth preset (server-driven card list). */
export interface OauthPresetDto {
  id: string;
  displayName: string;
  /** The client identity the preset declares, or null/absent when it declares none. */
  clientIdentity?: ClientIdentityView | null;
}

/** One region of an offered key preset: display data only, the host and never a full URL. */
export interface KeyPresetRegionDto {
  id: string;
  label: string;
  host: string;
  /** The provider currently refuses polyrouter's own identity: imitation must be on in Edit. */
  imitationRequired: boolean;
}

/** A listed key-subscription preset (server-driven plan list; add-key-subscription-presets,
 * redesign-subscription-picker). Non-secret display data: no credential, no endpoint URL, no
 * identity value. */
export interface KeyPresetDto {
  id: string;
  displayName: string;
  regions: KeyPresetRegionDto[];
  /** A soft prefix hint, advisory only: a caution, never a rejection. */
  keyHint: { prefix: string | null; note: string } | null;
  /** The EFFECTIVE level (`high` whenever an offered region needs imitation). */
  termsRisk: 'low' | 'medium' | 'high';
  riskCopy: string;
  termsUrl: string;
  requiresAcknowledgement: boolean;
  /** Whether the preset declares an optional client identity (redesign-subscription-picker D3):
   * a boolean only, so the picker can say the identity-imitation switch exists in Edit. */
  declaresIdentity: boolean;
  /** The declared identity's display label ("Claude Code"), or null
   * (add-key-preset-identity-optin D3): the consent copy names the imitated client. */
  clientIdentityLabel: string | null;
}

/** The key-preset connect body. `credential` is key material: sent once, never stored. */
export interface KeyPresetConnectInput {
  preset: string;
  region: string;
  name?: string;
  credential: string;
  acknowledgeTermsRisk?: boolean;
  /** The consented identity opt-in (add-key-preset-identity-optin); sent only when true. */
  imitateClientIdentity?: boolean;
}

export interface OauthStartResult {
  sessionId: string;
  authorizeUrl: string;
}

export interface CreateProviderInput {
  name: string;
  kind: ApiProviderKind;
  protocol: ApiProviderProtocol;
  baseUrl: string;
  credential?: string;
  /** Optional; server defaults to `auto` (kind-derived) when omitted. */
  maxTokensSpelling?: ApiMaxTokensSpelling;
  /** `custom` only (the server answers 422 for any other kind); omitted is `per_token`. */
  billingMode?: ApiBillingMode;
  firstByteTimeoutMs?: number | null;
  idleTimeoutMs?: number | null;
}

export interface UpdateProviderInput {
  name?: string;
  kind?: ApiProviderKind;
  protocol?: ApiProviderProtocol;
  baseUrl?: string;
  credential?: string;
  /** Omitted preserves the stored value; the server rejects an explicit null. */
  maxTokensSpelling?: ApiMaxTokensSpelling;
  /** Sent only for a provider whose RESULTING kind is `custom`, and only when it changed (the
   * server answers 422 otherwise, 400 for an explicit null or an unknown value); omitted
   * preserves. A kind change away from `custom` resets it server-side. */
  billingMode?: ApiBillingMode;
  /** Explicit null clears back to inherit; omitted preserves. */
  firstByteTimeoutMs?: number | null;
  idleTimeoutMs?: number | null;
  /** Omitted preserves the stored value; the server rejects an explicit null. */
  autoPruneUnlisted?: boolean;
  /** allow-preset-client-identity: sent only when the switch changed. */
  imitateClientIdentity?: boolean;
  /** add-subscription-usage-history: sent only when the switch changed, and only for a provider
   * with a usage endpoint (the server answers 422 otherwise, and 400 for an explicit null). */
  checkPlanUsage?: boolean;
}

/** Provenance of a model's effective display price. `listed` is the display-only
 * provider-listed estimate; the rest are billing-resolver sources. `included` and `provider`
 * are the two fixed zeros of stop-pricing-subscriptions: `included` is a plan model (a
 * subscription provider's, or a flat-rate custom provider's), `provider` a model of a
 * custom provider the owner billed `free`. Hand-copied from the server's resolver; a null
 * `effectivePrice` still means the price is unknown. */
export type EffectivePriceSource =
  | 'model'
  | 'local'
  | 'bundled'
  | 'refresh'
  | 'manual'
  | 'native_family'
  | 'listed'
  | 'included'
  | 'provider';

/** A model's current effective price for display (backend-resolved). `estimated` is
 * true for the `listed` provider estimate and the `native_family` fallback
 * (add-native-price-fallback). Never a billing/cost value. */
export interface EffectivePrice {
  inputPricePer1m: number;
  outputPricePer1m: number;
  /** The cache rates of the SAME source that resolved the pair above (add-batch-bridge): the
   * synchronous cache rates on `effectivePrice`, the batch cache rates on
   * `batchEffectivePrice`. Null where no source states one: never `0`, and never the other
   * mode's rate standing in for it. The batch-bridge confirm dialog reads them. */
  cacheReadPricePer1m: number | null;
  cacheWritePricePer1m: number | null;
  /** The 1-hour cache-write rate of that same source (add-bridge-cache-policy), null where none
   * states or computes one. */
  cacheWrite1hPricePer1m: number | null;
  /** `documented_rule` when the 1-hour rate above is computed from Anthropic's documented rule
   * rather than published by a source; null otherwise. */
  cacheWrite1hBasis: CacheWrite1hBasis | null;
  isFree: boolean;
  source: EffectivePriceSource;
  estimated: boolean;
}

export interface ModelDto {
  id: string;
  providerId: string;
  externalModelId: string;
  displayName: string | null;
  /** Resolved server-side from the pricing catalog (honest-model-capabilities),
   * never from the model row. Tri-state: `true`, `false`, or ABSENT = unknown —
   * so a missing flag means "no source has said", not "this model cannot". */
  contextWindow?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  /** Set only when a capability value resolved below the exact catalog key (the
   * aggregator native-family row, or the provider's own captured claim). */
  capabilitiesEstimated?: boolean;
  isFree: boolean;
  inputPricePer1m: number | null;
  outputPricePer1m: number | null;
  effectivePrice: EffectivePrice | null;
  /** The captured provider-listed channel estimate — always exposed when captured,
   * shown alongside a `native_family` effective price. Display only. */
  listedPrice: {
    inputPricePer1m: number;
    outputPricePer1m: number;
    isFree: boolean;
    capturedAt: string | null;
  } | null;
  /** Derived aggregator SKU variant (add-model-variant-detection); null = none.
   * `batch` marks a model that prices an async batch tier and cannot serve a
   * synchronous request — it is shown as a price on its base model, never as a
   * selectable target. */
  variant: string | null;
  /** For a variant row, the SAME provider's model it prices — null for an orphan
   * twin, so the UI never points at a model that is not there. */
  baseExternalModelId: string | null;
  /** Whether this model's PROVIDER carries the batch adapter seam, so an entry
   * naming it may be reserved for batch (add-batch-mode-routing). Server-derived —
   * never re-derived here, where a second copy of the family rule would drift. */
  batchCapable: boolean;
  /** That model's price resolved in BATCH mode (add-batch-mode-help), shaped like
   * `effectivePrice` and flagged `estimated` on the same terms — or null when no
   * batch price resolves from any source. Never the synchronous price standing in. */
  batchEffectivePrice: EffectivePrice | null;
  lastSyncedAt: string | null;
  /** add-live-subscription-models: when the provider's listing FIRST stopped offering
   * this model (ISO), or null while it is offered. Display + guarded removal only —
   * routing still dispatches it. */
  unlistedSince: string | null;
  /** The reasoning-effort levels this model takes (add-reasoning-effort-mapping), resolved
   * server-side: the owner's setting, else the bundled table. ABSENT (with the source) means
   * UNKNOWN, never an empty list; `[]` with source `owner` means the owner said "this model
   * takes no effort". A bundled set may carry a vendor word off the neutral scale. */
  reasoningEfforts?: string[];
  reasoningEffortsSource?: 'owner' | 'bundled';
}

/** Exactly one of these two shapes (enforced server-side, request-shape 422). */
export type ModelPricingInput =
  { isFree: true } | { inputPricePer1m: number; outputPricePer1m: number };

/** The efforts-only body of `PATCH /api/models/:id` (any provider kind): distinct levels from the
 * neutral scale, or `null` to clear the owner's setting (back to the bundled value, else unknown).
 * Sent alone, never beside a price field. */
export interface ModelEffortsInput {
  reasoningEfforts: string[] | null;
}

/** Sanitized provider action result — HTTP 200 even on failure; branch on `ok`. */
export interface ActionResult {
  ok: boolean;
  status: 'ok' | 'error';
  kind?: string;
  message: string;
  traceId: string;
  synced?: number;
  /** Retired, unreferenced models this sync deleted (add-auto-prune-unlisted-models). */
  pruned?: number;
}

export interface TierDto {
  id: string;
  key: string;
  displayName: string | null;
  description: string | null;
  createdAt: string;
  /** What a synchronous request naming this tier gets when every entry is reserved for batch
   * (add-batch-bridge): `refuse` keeps the `batch_reserved_tier` refusal and is every tier's
   * default, `bridge` serves it through the batch API. A stored `bridge` on a tier whose chain
   * is no longer wholly reserved still reads `bridge`: it is inert, and the dashboard derives
   * "inactive" from the chain. */
  interactiveMode: TierInteractiveMode;
  /** After how long, in milliseconds, the bridge cancels a non-final attempt and falls through to
   * the next reserved entry (add-bridge-fallback). Every tier read carries it. */
  bridgeAttemptDeadlineMs: number;
  /** The instance's `BRIDGE_TURN_TOTAL_MS`, the bound on a whole bridged turn. Read-only: it is
   * configuration, never a tier column, so a PATCH that names it is refused. */
  bridgeTurnTotalMs: number;
  /** The prompt-cache lifetime the tier's bridged items ask for (add-bridge-cache-policy): `keep`
   * leaves the agent's own markers as they are, `1h` asks for one hour on the plain ones. Every
   * tier read carries it, and it stays stored while the tier is not bridged. */
  bridgeCacheTtl: TierBridgeCacheTtl;
}

export interface TierEntryModel {
  id: string;
  providerId: string;
  externalModelId: string;
  displayName: string | null;
}

export interface TierEntryDto {
  id: string;
  tierId: string;
  modelId: string;
  position: number;
  /** Which execution mode this entry is reserved for (add-batch-mode-routing).
   * `any` = no restriction; `batch` = only batch work may use it. */
  mode: EntryMode;
  model: TierEntryModel | null;
}

export type EntryMode = 'any' | 'batch';

/** One member of a chain replacement. Omitting `mode` PRESERVES the mode already
 * stored for that model in that tier — it does not assert `any`. */
export interface TierEntryInput {
  modelId: string;
  mode?: EntryMode;
}

// --- Config surfaces (#20) — tiers / rules / budgets / channels / auto-layers ---

export interface CreateTierInput {
  key: string;
  displayName?: string;
  description?: string;
}

export interface UpdateTierInput {
  displayName?: string;
  description?: string;
  /** Opting in (`bridge`) is judged against the stored chain: a tier that is not wholly
   * reserved for batch, the seeded `default`, or one whose first reserved entry has no batch
   * API is refused with a 4xx that names the unmet condition. Opting out is always accepted. */
  interactiveMode?: TierInteractiveMode;
  /** The per-attempt deadline in milliseconds. The server refuses a value outside its bounds, or
   * above the instance's turn total, with a 4xx that names the field. */
  bridgeAttemptDeadlineMs?: number;
  /** `1h` is refused with a 422 that names the unmet condition: the `default` tier, no batch
   * entry on a provider whose batch API takes a cache lifetime, or such an entry whose batch
   * price is unknown. `keep` is always accepted (add-bridge-cache-policy). */
  bridgeCacheTtl?: TierBridgeCacheTtl;
}

/** The tier PATCH answer. A PATCH to `refuse` also says how many of the tier's bridged jobs are
 * still open: they keep being delivered to the requests waiting on them (add-batch-bridge). */
export interface TierUpdateDto extends TierDto {
  openBridgedJobs?: number;
}

/** The CANONICAL routing constants, re-exported from the browser-safe shared
 * root (add-band-target-ui) — the client-side mirror is gone: one source of
 * truth for the cap, the header, and the rule kinds. */
export { MAX_MODELS_PER_TIER, TIER_HEADER_NAME } from '@polyrouter/shared';
export type {
  AttemptFailureEntry,
  RouteDeferral,
  RouteLeg,
  RouteStopper,
  RuleMatchType,
} from '@polyrouter/shared';

export interface RuleDto {
  id: string;
  matchType: string;
  headerName: string;
  headerValue: string | null;
  /** The workload class an `auto_workload` rule binds (add-workload-routing),
   * or the class SCOPE of an `auto_high`/`auto_low` band rule (add-workload-
   * scoped-bands); null = a generic band rule / every other match type. */
  workloadClass: string | null;
  target: string;
  priority: number;
  createdAt: string;
}

export interface CreateRuleInput {
  matchType: RuleMatchType;
  headerName?: string;
  headerValue?: string;
  /** Required on `auto_workload`; an optional class SCOPE on `auto_high`/`auto_low`
   * (add-workload-scoped-bands); forbidden on `header`/`default`. `null` clears on update. */
  workloadClass?: string | null;
  target: string;
  priority?: number;
}

export type BudgetScope = 'global' | 'agent';
export type BudgetWindow = 'day' | 'week' | 'month';
export type BudgetAction = 'alert' | 'block';

/** The API view of a budget (no secrets; channel ids as an array). */
export interface BudgetDto {
  id: string;
  name: string;
  scope: string;
  agentId: string | null;
  window: string;
  action: string;
  /** `cash` meters money owed. `notional` is DEPRECATED (stop-pricing-subscriptions D8): it also
   * counts subscription usage recorded at API rates before subscriptions stopped being priced,
   * and only a budget the server's boot conversion has not reached yet still reports it. */
  meteringBasis: string;
  amount: number;
  notifyChannelIds: string[];
  enabled: boolean;
  createdAt: string;
}

export interface CreateBudgetInput {
  name: string;
  scope: BudgetScope;
  agentId?: string;
  window: BudgetWindow;
  action: BudgetAction;
  /** Optional. The API still accepts the deprecated `notional` and stores it as `cash`; the SPA
   * sends this only when the owner changed it (`data/budgetForm.ts`). */
  meteringBasis?: 'cash' | 'notional';
  amount: number;
  notifyChannelIds?: string[];
  enabled?: boolean;
}

export type UpdateBudgetInput = Partial<CreateBudgetInput>;

export type ChannelKind = 'smtp' | 'apprise';
export type SmtpSecure = 'none' | 'starttls' | 'tls';

/** Notification event types a channel can subscribe to (#15a). Mirrors the
 * server `EVENT_TYPES` (a server-only module the frontend can't import). */
export const EVENT_TYPES = [
  'budget_alert',
  'budget_block',
  'provider_down',
  'request_failures_spike',
  'weekly_spend_summary',
  'batch_stalled',
  'bridge_failed',
  'bridge_cache_below_breakeven',
  'agent_silent',
  'agent_failures_spike',
  'test',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** The channel's safe view — never the decrypted config (invariant 8). */
export interface ChannelDto {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  eventsSubscribed: string[];
  hasConfig: boolean;
  lastTestAt: string | null;
  lastTestStatus: string | null;
}

/** Write-only, kind-specific channel config sent on create/edit; never returned. */
export interface SmtpChannelConfig {
  host: string;
  port: number;
  secure: SmtpSecure;
  user?: string;
  pass?: string;
  from: string;
  to: string[];
}
export interface AppriseChannelConfig {
  urls: string[];
}
export type ChannelConfigInput = SmtpChannelConfig | AppriseChannelConfig;

export interface CreateChannelInput {
  name: string;
  kind: ChannelKind;
  enabled?: boolean;
  eventsSubscribed: EventType[];
  config: ChannelConfigInput;
}

export interface UpdateChannelInput {
  name?: string;
  kind?: ChannelKind;
  enabled?: boolean;
  eventsSubscribed?: EventType[];
  config?: ChannelConfigInput;
}

/** Sanitized test-send result — HTTP 200 even on failure; branch on `ok`. */
export interface ChannelTestResult {
  ok: boolean;
  error?: string;
}

/** Effective auto-layer flags + the instance capability (#20). A layer whose
 * `*Available` is false is off instance-wide (`ROUTING_AUTO_LAYERS`). */
export interface AutoLayers {
  structural: boolean;
  cascade: boolean;
  /** L2 semantic layer (add-semantic-routing): effective preference + capability
   * (the whole classifier ready). */
  semantic: boolean;
  semanticAvailable: boolean;
  /** The semantic capability's two halves (fix-image-healthcheck-and-l2-hint):
   * flag = `semantic ∈ ROUTING_AUTO_LAYERS`; ready = the WHOLE classifier
   * (embedder + centroids). `semanticAvailable` stays their conjunction.
   * Optional so a stale/older response degrades to the both-halves hint,
   * never a wrong single-half claim. */
  semanticFlagEnabled?: boolean;
  /** fix-semantic-boot-embed-budget: the MODEL half split — the embedder alone.
   * `semanticClassifierReady` is embedder ∧ centroids, so a missing bundle and
   * a bundle that loaded but yielded no centroids were indistinguishable, and
   * the copy sent operators after an env var that was already correct.
   * `semanticClassifierReady ⟹ semanticEmbedderReady`. Optional: an older
   * server omits it, and the copy then degrades to naming both halves. */
  semanticEmbedderReady?: boolean;
  semanticClassifierReady?: boolean;
  /** The semantic WORKLOAD source (add-semantic-workloads): capability (semantic
   * capability ∧ the workload centroids ready) and the effective flag (semantic
   * effective ∧ available — no separate tenant toggle). The Workload-targets
   * card's reserved rows go live on the effective flag. Optional: an older
   * server omits both (= false). */
  semanticWorkloadAvailable?: boolean;
  semanticWorkload?: boolean;
  /** L2 learning (add-semantic-learning): effective preference (learning ∧
   * semantic effective) + capability (= semanticAvailable). */
  semanticLearning: boolean;
  semanticLearningAvailable: boolean;
  structuralAvailable: boolean;
  cascadeAvailable: boolean;
  /** The sticky hold (add-sticky-auto-routing): effective, allowed by the instance (kill
   * switch ∧ structural), and the kill-switch half alone. Optional: an older server omits all
   * three, and the dashboard then renders no switch. */
  sticky?: boolean;
  stickyAvailable?: boolean;
  stickyFlagEnabled?: boolean;
  /** Threshold-calibration state (add-auto-threshold-calibration): the pair
   * is null when uncalibrated OR inert; effective always reflects what the
   * router actually uses. */
  calibration: {
    enabled: boolean;
    calibratedHigh: number | null;
    calibratedLow: number | null;
    instanceHigh: number;
    instanceLow: number;
    effectiveHigh: number;
    effectiveLow: number;
    /** Per-agent scope (add-per-agent-calibration). Every agent, so the page
     * can say INHERITING rather than leaving the reader to infer it. */
    agents: AgentCalibration[];
    /** The tenant pair is no longer informed by the traffic it governs; null
     * when there is no tenant pair to freeze. */
    tenantPairStarved: boolean | null;
  };
}

/** One agent's calibration state (add-per-agent-calibration). */
export interface AgentCalibration {
  id: string;
  name: string;
  calibratedHigh: number | null;
  calibratedLow: number | null;
  anchorHigh: number | null;
  anchorLow: number | null;
  epoch: number;
  active: boolean;
  evidence: { highSamples: number; lowSamples: number } | null;
}

/** L2 learning status (add-semantic-learning task 5.3): scalars only, for the
 * learning card. `source` is what the CURRENT classification serves. */
export interface SemanticLearningStatus {
  enabled: boolean;
  available: boolean;
  epoch: number;
  generation: number;
  source: 'learned' | 'bundled';
  freshHigh: number;
  freshLow: number;
  lastAppliedAt: string | null;
  history: SemanticLearningEvent[];
}

/** One learning-sweep audit row (apply / discard_revision / revert), newest first. */
export interface SemanticLearningEvent {
  id: string;
  occurrenceId: string;
  trigger: string;
  epoch: number;
  generation: number;
  highSamples: number;
  lowSamples: number;
  highDrift: number | null;
  lowDrift: number | null;
  highSimilarity: number | null;
  lowSimilarity: number | null;
  reason: string;
  createdAt: string;
}

/** One threshold-change audit row — full numeric before/after pairs (never
 * null-as-instance), newest first from the API. */
export interface CalibrationEvent {
  id: string;
  trigger: 'calibrator' | 'revert' | 'rebase';
  oldHigh: number;
  oldLow: number;
  newHigh: number;
  newLow: number;
  anchorHigh: number;
  anchorLow: number;
  windowFrom: string | null;
  windowTo: string | null;
  edge: 'high' | 'low' | null;
  edgeSamples: number | null;
  edgeFailures: number | null;
  reason: string;
  createdAt: string;
}

export interface ChatMessage {
  role: string;
  content: string;
}

export interface ProxyTestBody {
  model: string;
  messages: ChatMessage[];
}

/** Loosely-typed OpenAI completion — enough to render the assistant reply/usage. */
export interface ChatCompletion {
  id?: string;
  model?: string;
  choices?: { message?: { role?: string; content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

// --- Analytics (#17 `/api/analytics`) — the safe wire shapes the UI consumes ---

/** ISO `[from, to)` window the analytics reads filter by. */
export interface AnalyticsRangeParams {
  from: string;
  to: string;
}

export type TimeseriesBucket = 'hour' | 'day' | 'week' | 'month';
export type BreakdownDimension = 'model' | 'provider' | 'agent' | 'tier';
/** The served-request statuses the dashboard has a treatment for (fallback/error included). */
export type KnownRequestStatus = 'success' | 'fallback' | 'error' | 'cancelled';
/** A request's status as recorded in the log. `request_log.status` is unconstrained text, so
 * the wire value is a known status or any other string, and every surface that maps it to a
 * treatment handles the unknown case (dashboard-analytics "An unrecognised status renders
 * neutrally"). `string & {}` keeps the known literals as completions. */
export type RequestStatus = KnownRequestStatus | (string & {});

const KNOWN_REQUEST_STATUSES: ReadonlySet<string> = new Set<KnownRequestStatus>([
  'success',
  'fallback',
  'error',
  'cancelled',
]);

/** Narrows a recorded status to one the dashboard has a treatment for. */
export function isKnownRequestStatus(status: string): status is KnownRequestStatus {
  return KNOWN_REQUEST_STATUSES.has(status);
}

/** `GET /summary` — owner-scoped aggregates over the range. `spend` is USD (both
 * ledgers, µ$-rounded so it reconciles with budgets); free/paid/unpriced classify
 * served requests by cost 0 / >0 / null — over requests that ran: a not-billed
 * request (zero-cost-unbilled-errors) is counted in `notBilledRequests` instead,
 * never as free. */
export interface AnalyticsSummary {
  spend: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  successCount: number;
  fallbackCount: number;
  errorCount: number;
  escalatedCount: number;
  estimatedCount: number;
  /** Settled batch items in the range (add-batch-inference) — part of `requests`
   * and `spend`, surfaced so their share is visible rather than silent. */
  batchRequests: number;
  /** Zero-cost requests that were billed (billed true or legacy null) and are not included;
   * a `billed = false` row is NOT free (zero-cost-unbilled-errors). */
  freeRequests: number;
  /** Zero-cost requests served by a plan (kind `subscription`, or price source `included`):
   * not free, not unpriced (stop-pricing-subscriptions D4). Additive; free + notBilled + paid
   * + unpriced + included = requests. */
  includedRequests: number;
  /** Requests no provider ran (zero-cost-unbilled-errors): recorded cost 0 and
   * `billed = false`. Part of `requests`, in none of the four mix categories. */
  notBilledRequests: number;
  /** Priced total, retained for compatibility; the split below is additive. */
  paidRequests: number;
  unpricedRequests: number;
  /** Priced requests served by a `subscription`-kind provider, recorded BEFORE subscriptions
   * stopped being priced (a plan row recorded since is cost 0, in `includedRequests`). */
  subscriptionPricedRequests: number;
  /** Priced requests that are money owed (includes unclassified rows). */
  cashPricedRequests: number;
  /** USD portion of `spend` priced by the native-family estimate (component-only). */
  nativeFamilySpend: number;
  /** Strictly-known cash spend — `spend` itself is cash + unclassified. */
  cashSpend: number;
  /** The API-equivalent value of subscription rows recorded BEFORE subscriptions stopped being
   * priced; a plan row recorded since adds 0. NOT part of `spend`. */
  subscriptionSpend: number;
  /** Spend on rows recorded before subscription tracking (NULL provider kind); inside `spend`,
   * but not classifiable, so never presented as known cash. Not the null-cost count (the
   * unknown/unclassified wording is written once, on the server `AnalyticsSummary`). */
  unknownSpend: number;
}

/** `GET /timeseries` — one point per non-empty bucket, ascending. `bucket` is an
 * ISO string (UTC-aligned bucket start). */
export interface TimeseriesPoint {
  bucket: string;
  requests: number;
  spend: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  errorCount: number;
  fallbackCount: number;
  escalatedCount: number;
}

/** What a breakdown is ranked — and TRUNCATED — by. Ranking has to reach the server: it
 * returns a top-N, so re-sorting the response would silently omit anything that leads on
 * the chosen metric and trails on spend. */
/** The USER-SELECTABLE breakdown metric (the Segmented control on Costs and
 * Overview). Deliberately narrower than what the endpoint accepts. */
export type BreakdownMetric = 'spend' | 'tokens';
/** What the endpoint can RANK by. `requests` is asked for programmatically by
 * the Overview agent strip (add-agent-request-attribution) and is deliberately
 * NOT offered as a user preference — it is a property of that one view, not a
 * setting shared with the Costs panels. */
export type BreakdownRanking = BreakdownMetric | 'requests';

/** `GET /breakdown` — top-N by the requested metric, desc. `key` is the dimension id
 * (`''` for a null dimension); `label` is the owner-scoped human label (null if deleted).
 *
 * Token components are reported separately and summed over BOTH ledgers: `inputTokens` is
 * recorded as *uncached* input, so a total that dropped the cache components would
 * under-report a cached workload. Note this is not the same population as `spend`, which
 * additionally excludes subscription-backed rows. */
export interface BreakdownRow {
  key: string;
  label: string | null;
  spend: number;
  /** Served requests only — an attempt is a billable call, not a user request. */
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** A disclosed COMPONENT of the token totals, never subtracted from them. */
  estimatedTokens: number;
}

/** One `GET /requests` row — #17's safe view EXACTLY (no owner columns). Ids,
 * labels, tier, cache tokens, cost, quality signal and all four price snapshots
 * are nullable; `createdAt` is an ISO string; snapshots are $/1M, rendered never
 * recomputed (invariant 4). */
export interface RequestRow {
  id: string;
  createdAt: string;
  agentId: string | null;
  providerId: string | null;
  modelId: string | null;
  tierAssigned: string | null;
  decisionLayer: string;
  routingReason: string;
  /** The header that CHOSE the route (add-routing-header-visibility): name +
   * matched tier key for the built-in header; name with null value for a custom
   * rule (its configured value is never recorded); both null for other layers
   * and legacy rows. */
  routingHeaderName: string | null;
  routingHeaderValue: string | null;
  /** The client's `x-polyrouter-tag` (add-request-id-echo-and-tag); null when the request
   * carried none, or for a legacy row. */
  clientTag: string | null;
  status: RequestStatus;
  escalated: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  inputPriceSnapshot: number | null;
  outputPriceSnapshot: number | null;
  cacheReadPriceSnapshot: number | null;
  cacheWritePriceSnapshot: number | null;
  cost: number | null;
  attemptCostMicros: number;
  durationMs: number;
  usageEstimated: boolean;
  /** zero-cost-unbilled-errors: `false` = no provider ran this request (never
   * sent, or the provider rejected it) so its cost is a known $0 even though its
   * token counts are estimates; `true` = billed; `null` = the row predates the
   * marker and reads as billed as recorded. Verbatim from the listing. */
  billed: boolean | null;
  /** Served row's snapshot provenance; null = unpriced or predates the column. `included`
   * (a plan: a subscription-kind provider or a flat-rate custom one) and `provider` (a custom
   * provider billed free) are exact zero prices, never estimates. */
  priceSource: string | null;
  /** The serving provider's kind SNAPSHOT (`api_key`, `subscription`, `custom`, `local`); null
   * predates the column. Verbatim from the listing: with `priceSource` it decides whether a
   * zero-cost row is included (stop-pricing-subscriptions D4). Never looked up live. */
  providerKind: string | null;
  /** add-batch-inference: the batch job this item settled under; null = a
   * synchronous request. */
  batchId: string | null;
  /** Which pricing rule produced the snapshot: `batch` for a settled batch item,
   * `sync` or null (predating the column, read as sync) otherwise. */
  priceMode: 'sync' | 'batch' | null;
  /** True when the served row OR any attempt was priced `native_family`. */
  priceEstimated: boolean;
  qualitySignal: number | null;
  /** Why the cascade escalated (analytics-api "The request listing exposes the
   * route-trace fields"): `quality_gate` = the gate scored the cheap answer below its
   * threshold; `cheap_error` = any other pre-commit escalation. Null when the row did
   * not escalate or predates the column. Verbatim from the listing. */
  escalationSource: 'quality_gate' | 'cheap_error' | null;
  modelLabel: string | null;
  providerLabel: string | null;
  agentLabel: string | null;
  /** L1 decision telemetry (add-auto-decision-telemetry): the structural
   * verdict when the layer evaluated the request; all null otherwise. */
  structuralBand: string | null;
  structuralScore: number | null;
  structuralBandSource: string | null;
  /** L2 decision telemetry (add-semantic-routing): the semantic verdict when
   * Layer 2 evaluated the request; all four null otherwise. */
  semanticBand: string | null;
  semanticScore: number | null;
  semanticSource: string | null;
  semanticRevision: string | null;
  /** Workload telemetry (add-workload-telemetry): the workload verdict when the
   * classifier evaluated the request — class (taxonomy ∪ `none`), confidence,
   * source (structural|semantic), revision; all four null otherwise. */
  workloadClass: string | null;
  workloadScore: number | null;
  workloadSource: string | null;
  workloadRevision: string | null;
  /** Terminal provider-error detail (add-request-error-detail): non-null only on
   * `status='error'` rows recorded after capture landed; all null otherwise. */
  errorKind: string | null;
  errorStatus: number | null;
  errorMessage: string | null;
  errorRequestId: string | null;
  /** The provider's retained classification values (fix-bad-request-dead-end).
   * Where `errorMessage` is a fixed withheld marker, this is the only field that
   * says WHY the provider refused. Allowlisted identifiers, never prose. */
  errorMarkers: string[] | null;
  /** Per-attempt failure metadata (add-fallback-attempt-detail): the pre-commit
   * walked failure/skip trail, verbatim from the stored column. Present on
   * `error` AND `fallback` rows (fix-bad-request-dead-end: the trail follows the
   * WALK, not the terminal status — a RECOVERED request's trail is the only record
   * of why the chain moved), on `cancelled` rows and on an escalated `success`
   * (record-route-legs design D6); null for any other `success` and for legacy rows
   * (a `cancelled` row recorded before record-route-legs kept none). */
  attemptFailures: AttemptFailureEntry[] | null;
  /** The route record (record-route-legs): one entry per executed leg of the chain walk, in
   * execution order (`[primary]`, `[cheap]` or `[cheap, escalation]`), verbatim from
   * `request_log.route_legs`. It states how and when each leg ended, the member that stopped a
   * walk, and the leg's deferrals and clamps. Null on a row no proxy walk settled (a batch item)
   * and on every row recorded before the column; the route trace then draws what it drew
   * before. */
  routeLegs: RouteLeg[] | null;
  thinkingTrace?: ThinkingTrace | null;
  finishReason?: string | null;
  /** The commit time (record-commit-time): whole milliseconds from the request's start to the
   * instant the proxy committed to the member that served it — that member's first successful
   * upstream event — verbatim from `request_log.committed_ms`, never past `durationMs`. Present on
   * every row whose streamed walk committed, whatever its status (a stream that failed or lost its
   * client after commit keeps it); null on buffered rows, a replayed cheap answer, a stream that
   * never committed, batch items and every row recorded before the column. */
  committedMs: number | null;
  /** add-body-capture: this request has stored bodies (content NEVER rides the
   * listing — the inspector fetches lazily via `requestBodies`). */
  hasBodies: boolean;
  /** add-bridge-dashboard: the job of a bridged row, read from the job itself and never from
   * the reason text; null for a synchronous row and for a `/v1/batches` item. */
  bridge: BridgeRowFacts | null;
}

/** The auto-performance aggregation (add-auto-performance-view) — the AR-3
 * telemetry columns aggregated server-side; savings is a labeled display
 * counterfactual or null (never a fabricated zero). */
export interface AutoPerformance {
  evaluated: number;
  bands: {
    high: { requests: number; declared: number; unroutable: number };
    low: { requests: number; declared: number; unroutable: number };
    ambiguous: { requests: number };
  };
  cascade: {
    requests: number;
    qualityPassed: number;
    qualityUnknown: number;
    failedOrCancelled: number;
    escalated: number;
  };
  /** L2 semantic slice (add-semantic-dashboard D4). Zero on legacy rows. */
  semantic: {
    evaluated: number;
    routed: { high: number; low: number };
    outcomes: { success: number; fallback: number; error: number; cancelled: number };
    source: { bundled: number; learned: number };
  };
  fallthrough: number;
  /** Disjoint per-stage exits (redesign-auto-routing-pipeline D6): the evaluated
   * rows by the stage that ROUTED them, on `decision_layer` alone — `default` is
   * the complement, so the five sum to `evaluated`. Unlike `bands.*`, a
   * workload-claimed confident row counts once, under `workload`. Optional: an
   * older server omits it, and the counts then read as unavailable, never zero. */
  exits?: {
    workload: number;
    structural: number;
    semantic: number;
    cascade: number;
    default: number;
  };
  series: { bucket: string; high: number; low: number; ambiguous: number }[];
  telemetrySince: string | null;
  savings: {
    /** Null when zero rows were costable — unknown, never $0. */
    netUsd: number | null;
    grossUsd: number | null;
    excessUsd: number | null;
    rows: number;
    /** Rows left out of the saving as uncostable (a plan-served cheap leg included). */
    uncostedRows: number;
    basis: {
      kind: 'tier' | 'model';
      label: string;
      model: string;
      /** add-workload-scoped-bands: class-scoped band rules exist — the basis is
       * the GENERIC strong target and does not separate class-scoped traffic.
       * Optional: an older server omits it (= false). */
      scoped?: boolean;
    };
  } | null;
  /** Per-agent L1 signal quality (add-auto-signal-honesty): modal 2-decimal
   * score-bucket share over the agent's AMBIGUOUS rows; `collapsed` is a
   * tri-state verdict (null = below the evidence floor — no verdict). */
  signalQuality: {
    agentId: string | null;
    label: string | null;
    bandedRows: number;
    ambiguousRows: number;
    distinctScores: number;
    modalScore: number | null;
    modalShare: number | null;
    collapsed: boolean | null;
  }[];
  /** Per-agent calibration evidence (add-per-agent-calibration-evidence).
   * CALIBRATION-window scoped — it carries its own `window` and does NOT follow
   * the page's range selector, so the two must never be presented as the same
   * measurement. `actingFloor` and the decision rates ride along because a
   * consumer that hardcoded them breaks silently when they are reconfigured. */
  calibrationEvidence: CalibrationEvidence;
  /** Workload mix (add-workload-telemetry): what kinds of work `auto` carried.
   * `evaluated` = workload-classified parent rows; `unclassified` = structural
   * rows without a class (legacy/fault); `since` is range-independent; classes
   * are the union of classified parents and attempt-inherited classes
   * (`requests: 0` when attempt-only); `spendUsd` null = no costable component. */
  workloadMix: WorkloadMix;
}

/** One edge under both epoch views. `currentEpoch` is what the calibrator can act
 * on now; `window` is everything decided in the calibration window whatever its
 * epoch. Both are reported because either alone misleads. */
export interface CalibrationEdgeViews {
  currentEpoch: { samples: number; failures: number };
  window: { samples: number; failures: number };
}

export interface CalibrationEvidenceEntry {
  agentId: string | null;
  label: string | null;
  highEdge: CalibrationEdgeViews;
  lowEdge: CalibrationEdgeViews;
  /** Decided ambiguous rows in NEITHER edge zone. Without it a 0/0 edge pair
   * cannot be told apart from no traffic at all. */
  middleRows: { currentEpoch: number; window: number };
}

export interface CalibrationEvidence {
  window: { from: string; to: string; days: number };
  high: number;
  low: number;
  edgeWidth: number;
  actingFloor: number;
  rateHigh: number;
  rateLow: number;
  calibrationEpoch: number;
  epochStartedAt: string | null;
  enabled: boolean;
  /** The calibrator declines to evaluate this tenant at all (contracted zones
   * or a degenerate instance pair) — counts without this imply a mechanism that
   * is not running. */
  contracted: boolean;
  /** The agent list is a bounded top-N; `total` still covers every agent. */
  truncated: boolean;
  total: CalibrationEvidenceEntry;
  agents: CalibrationEvidenceEntry[];
}

export interface WorkloadMixClass {
  class: string;
  requests: number;
  unpricedRequests: number;
  unpricedAttempts: number;
  spendUsd: number | null;
  /** Parent rows the workload stage routed for this class (add-workload-routing). */
  routed: number;
}

export interface WorkloadMix {
  evaluated: number;
  unclassified: number;
  since: string | null;
  revisions: { revision: string; requests: number }[];
  classes: WorkloadMixClass[];
}

export interface RequestsPage {
  rows: RequestRow[];
  nextCursor: string | null;
}

/** A live, in-flight request from `GET /analytics/inflight` (add-inflight-requests).
 * DISTINCT partial shape — `status` is always `'running'`; no token/cost/latency
 * fields exist yet. `startedAt` is epoch milliseconds (drives the live latency tick). */
export interface InflightRow {
  id: string;
  startedAt: number;
  decisionLayer: string;
  tierAssigned: string | null;
  modelLabel: string | null;
  providerLabel: string | null;
  protocol: string;
  status: 'running';
  /** add-live-concurrency-view: the AGENT's id (never its name), absent/null for a request no
   * agent key made. Optional on the client so an older server (rolling upgrade) and every
   * existing fixture still type; readers treat absent as `null`. */
  agentId?: string | null;
  /** The request streams (true) or is buffered (false/absent). */
  stream?: boolean;
  /** Epoch ms of the first upstream token, the same instant the durable row records as
   * `committedMs`; null until it arrives and always null for a buffered request. The wire row also
   * carries a derived `phase`, deliberately NOT typed here: `InflightDisplayRow.phase` already
   * means live/settling, and the Live page derives waiting/streaming/running itself (`data/live.ts`)
   * from `stream` + `firstTokenAt`, which is the one derivation both sides share. */
  firstTokenAt?: number | null;
}

/** The in-flight read envelope with completeness flags, so a consumer never treats
 * a degraded (`available:false`) or capped (`truncated:true`) poll as authoritative
 * evidence that an absent request has settled (add-inflight-requests). */
export interface InflightSnapshot {
  items: InflightRow[];
  available: boolean;
  truncated: boolean;
  /** add-live-concurrency-view: the registry's APPROXIMATE count of entries (an upper bound,
   * since an expired entry may linger until a read reclaims it); null when the registry could not
   * be read, absent from an older server. */
  total?: number | null;
}

/** A `GET /requests` query. `decisionLayers` is sent as a comma-separated `layer`
 * param (the dashboard's multi-value chips); undefined fields are omitted. */
export interface RequestsQuery {
  from: string;
  to: string;
  limit?: number;
  cursor?: string;
  status?: string;
  decisionLayers?: string[];
  escalated?: boolean;
  /** add-batch-inference: partition by execution mode. */
  mode?: 'sync' | 'batch';
  /** add-batch-inference: one owned job's settled items (the band's existence read). */
  batchId?: string;
  /** add-agent-request-attribution: rows whose RECORDED `agent_id` equals this.
   * An unknown or foreign id simply matches nothing the caller owns. */
  agentId?: string;
}

/**
 * A batch job as the dashboard reads it (add-batch-inference) — the server's safe
 * view: metadata only, with labels that fall back to ids when a provider or model
 * row has since been deleted. It carries no prompt, response or client-authored id
 * because the job row has no column that could hold one.
 */
export interface BatchJobDto {
  id: string;
  /** Null while a bridged job's provider match is unverified (add-batch-bridge): the id may
   * name another client's batch on a shared upstream key, so the read withholds it and
   * `upstreamIdWithheld` says why. Also null before the provider has returned one. */
  upstreamBatchId: string | null;
  /** Where the job came from: `api` is a `/v1/batches` job the caller polls itself, `bridge`
   * is the one-item job the batch bridge submitted for an interactive request. */
  origin: BatchJobOrigin;
  /** True while `upstreamBatchId` is withheld because the provider match is unverified. */
  upstreamIdWithheld: boolean;
  /** Whether the agent's retries still reach this job: true while a bridged job's claim is
   * open, false once it closed and on every `/v1/batches` job. Beyond it and the turn fields,
   * `deliveredAt` is the one claim fact a read carries. */
  claimOpen: boolean;
  /** add-bridge-dashboard: when an answer about a bridged job finished reaching its agent, an
   * error answer included; null for none yet and on every `/v1/batches` job. */
  deliveredAt: string | null;
  status: string;
  terminal: boolean;
  endpoint: string;
  agentId: string | null;
  providerId: string;
  providerLabel: string | null;
  modelId: string;
  modelLabel: string | null;
  tierAssigned: string | null;
  counts: { total: number; completed: number; failed: number };
  submittedAt: string;
  updatedAt: string;
  terminalAt: string | null;
  /** µ$ reserved while the job is live; null once terminal. A reservation is
   * never rendered as spend (D13). */
  reservedCeilingMicros: number | null;
  /** µ$ settled, once terminal. For a bridged job that settled no item this is what the ledger
   * charged it, and null when that is unknown, never zero (add-bridge-dashboard). */
  settledCostMicros: number | null;
  /** True only when `settledCostMicros` is a charge above zero computed from estimated usage. */
  costEstimated: boolean;
  /** When the UPSTREAM stops serving results; null = the provider states none,
   * which the UI shows as "retention unknown" rather than inventing a date. */
  resultsExpireAt: string | null;
  errorKind: string | null;
  /** A bridged job's turn, its first attempt's job id; absent on a `/v1/batches` job. */
  turnId?: string;
  /** Which attempt of its turn a bridged job is, from 1; absent on a `/v1/batches` job. */
  attempt?: number;
}

export interface BatchJobsPage {
  rows: BatchJobDto[];
  nextCursor: string | null;
}

/** The batch listing's origin filter. `all` is the dashboard's own word for "no filter": it
 * sends no parameter (add-bridge-dashboard). */
export type BatchOriginFilter = 'all' | BatchJobOrigin;

/** A `GET /batches` query. `origin` is applied server-side, inside the owner's own jobs, so a
 * matching job beyond the page's newest rows is never hidden. */
export interface BatchesQuery {
  active?: boolean;
  limit?: number;
  cursor?: string;
  origin?: BatchOriginFilter;
}

/** Micros-exact total request cost = served `cost` (µ$) + this request's attempt
 * ledger (µ$). Integer so it reconciles with summary/budget spend. A null served
 * cost contributes 0 here; the UI distinguishes "unpriced" from `$0.00` upstream. */
export function totalCostMicros(row: { cost: number | null; attemptCostMicros: number }): number {
  return Math.round((row.cost ?? 0) * 1_000_000) + row.attemptCostMicros;
}

/** Owner-scoped label with the documented fallback: label → id → 'unknown'. */
export function labelOf(label: string | null, id: string | null): string {
  return label ?? id ?? 'unknown';
}

/** Catalog status (add-pricing-refresh-ui) — global, non-secret metadata. */
export interface PricingStatus {
  entryCount: number;
  newest: { source: string; validFrom: string; appliedAt: string } | null;
  lastRefresh: { at: string; added: number; skipped: number } | null;
  scheduler: {
    configuredEnabled: boolean;
    modePermitted: boolean;
    effectiveEnabled: boolean;
    cron: string;
  };
}

/** Body-capture settings + status (add-body-capture). */
export interface BodyCaptureStatus {
  mode: 'off' | 'errors_only' | 'all';
  retentionDays: number | null;
  droppedCount: number;
  lastPurgeAt: string | null;
  lastPurgeCount: number;
  available: boolean;
  agents: { id: string; name: string; override: 'always' | 'never' | null }[];
}

/** One decrypted body direction for the inspector's Payload section. */
export interface RequestBodyContent {
  direction: 'request' | 'response';
  content: string;
  bytes: number;
  truncated: boolean;
  partial: boolean;
}

/** The circuit breaker's effective trip threshold and where it comes from
 * (add-breaker-threshold-setting; `GET`/`PUT /api/admin/breaker`). */
export interface BreakerSettings {
  threshold: number;
  source: 'setting' | 'env' | 'default';
}

export interface ApiClient {
  me(): Promise<SessionInfo>;
  loginConfig(): Promise<LoginConfig>;
  acceptInvite(input: { token: string; name: string; password: string }): Promise<void>;
  adminListUsers(): Promise<AdminUserDto[]>;
  adminSetRole(userId: string, role: 'admin' | null): Promise<void>;
  adminSetDisabled(userId: string, disabled: boolean): Promise<void>;
  adminDeleteUser(userId: string): Promise<void>;
  adminCreateInvite(email: string): Promise<IssuedInviteDto>;
  adminListInvites(): Promise<AdminInviteDto[]>;
  adminRevokeInvite(inviteId: string): Promise<void>;
  adminGetRegistration(): Promise<RegistrationSettingsDto>;
  adminSetRegistration(mode: 'open' | 'invite_only'): Promise<void>;
  adminGetBreaker(): Promise<BreakerSettings>;
  /** `null` clears the saved setting (back to the environment or default value). */
  adminSetBreaker(threshold: number | null): Promise<BreakerSettings>;
  adminGetClientVersions(): Promise<ClientVersionSettings>;
  adminSetClientVersionMode(mode: ClientVersionMode): Promise<ClientVersionSettings>;
  signInEmail(input: { email: string; password: string }): Promise<void>;
  signUpEmail(input: { name: string; email: string; password: string }): Promise<void>;
  signOut(): Promise<void>;
  signInSocial(provider: string, callbackURL: string): Promise<{ url: string }>;
  listAgents(): Promise<AgentDto[]>;
  createAgent(input: { name: string; harness: HarnessType }): Promise<AgentReveal>;
  /** Change an agent's owner-editable settings (`PATCH /agents/:id`): the batch-bridge
   * readiness flag (add-batch-bridge) and the model list (add-model-listing-scope). It changes
   * only the fields sent, needs at least one, and answers the agent view without a key. */
  patchAgent(
    id: string,
    patch: { bridgeReady?: boolean; modelListing?: ModelListing },
  ): Promise<AgentDto>;
  /** Replace both of an agent's request limits (`PUT /agents/:id/limits`). */
  setAgentLimits(id: string, limits: AgentLimitsDto): Promise<AgentLimitsDto>;
  /** Set or clear an agent's silence alert (`PUT /agents/:id/silence-alert`). */
  setAgentSilenceAlert(id: string, afterMinutes: number | null): Promise<AgentDto>;
  /** Pin an agent to a tier, or clear the pin (`PUT /agents/:id/default-tier`). */
  setAgentAutoThinkingEffort(
    id: string,
    effort: import('@polyrouter/shared').AutoThinkingEffort | null,
  ): Promise<AgentDto>;
  setAgentDefaultTier(id: string, tierKey: string | null): Promise<AgentDto>;
  rotateAgentKey(id: string): Promise<AgentReveal>;
  deleteAgent(id: string): Promise<{ deleted: boolean }>;
  listProviders(): Promise<ProviderDto[]>;
  providerTimeoutDefaults(): Promise<TimeoutDefaults>;
  createProvider(input: CreateProviderInput): Promise<ProviderDto>;
  updateProvider(id: string, patch: UpdateProviderInput): Promise<ProviderDto>;
  listOauthPresets(): Promise<OauthPresetDto[]>;
  /** `imitateClientIdentity` is passed only as `true` (the consented opt-in); otherwise
   * the field is omitted from the body. */
  oauthStart(
    preset: string,
    name?: string,
    imitateClientIdentity?: boolean,
  ): Promise<OauthStartResult>;
  /** `pasted` is credential material — sent once, never stored client-side. */
  oauthComplete(sessionId: string, pasted: string): Promise<ProviderDto>;
  oauthReauthorize(providerId: string): Promise<OauthStartResult>;
  /** The enabled key presets (add-key-subscription-presets). */
  listKeyPresets(): Promise<KeyPresetDto[]>;
  /** `credential` is key material — sent once, never stored client-side. */
  keyPresetConnect(body: KeyPresetConnectInput): Promise<ProviderDto>;
  deleteProvider(id: string): Promise<{ deleted: boolean }>;
  /** Lift a plan pause now (`DELETE /providers/:id/plan-cooldown`, 204). Rejects on 404 and on
   * 503 (the shared store is unreachable, so the pause may still hold). */
  liftPlanCooldown(id: string): Promise<void>;
  /** Refresh plan usage now (`POST /providers/:id/plan-usage/refresh`). A failed read resolves
   * with `ok: false`; the owner-scope, no-endpoint, cooldown and store refusals (404, 422, 429,
   * 503) reject. */
  refreshPlanUsage(id: string): Promise<PlanUsageRefreshResultDto>;
  /** add-dismissible-terms-risk: acknowledge a subscription provider's terms risk (the card
   * notice's dismiss). Answers the provider view; 404 another tenant's id, 422 not a subscription. */
  acknowledgeTermsRisk(id: string): Promise<ProviderDto>;
  /** The provider's usage history (`GET /providers/:id/plan-usage/history`). A read of stored
   * samples only: no upstream call, no cooldown. Rejects on 404 (another tenant's id). */
  planUsageHistory(id: string): Promise<PlanUsageHistoryDto>;
  testProvider(id: string): Promise<ActionResult>;
  syncModels(id: string): Promise<ActionResult>;
  listModels(providerId?: string): Promise<ModelDto[]>;
  updateModelPricing(id: string, body: ModelPricingInput | ModelEffortsInput): Promise<ModelDto>;
  /** Remove a model the provider no longer lists (204); 409 while it is still listed. */
  removeModel(id: string): Promise<void>;
  listTiers(): Promise<TierDto[]>;
  createTier(input: CreateTierInput): Promise<TierDto>;
  updateTier(id: string, patch: UpdateTierInput): Promise<TierUpdateDto>;
  /** `openBridgedJobs` is how many of the tier's batch-bridged jobs were still open when it
   * was deleted (add-batch-bridge): they still run, settle and are recorded, but a request
   * naming the deleted key can no longer reach them. */
  deleteTier(id: string): Promise<{ deleted: boolean; openBridgedJobs: number }>;
  listTierEntries(tierId: string): Promise<TierEntryDto[]>;
  replaceTierEntries(tierId: string, entries: readonly TierEntryInput[]): Promise<TierEntryDto[]>;
  listRules(): Promise<RuleDto[]>;
  createRule(input: CreateRuleInput): Promise<RuleDto>;
  updateRule(id: string, patch: { target: string }): Promise<RuleDto>;
  deleteRule(id: string): Promise<{ deleted: boolean }>;
  getAutoLayers(): Promise<AutoLayers>;
  setAutoLayers(input: {
    structural: boolean;
    cascade: boolean;
    semantic?: boolean;
    semanticLearning?: boolean;
    calibration?: boolean;
    sticky?: boolean;
  }): Promise<AutoLayers>;
  calibrationRevert(): Promise<AutoLayers>;
  /** Per-agent revert (add-per-agent-calibration). Same idempotent contract as
   * the tenant's: reverting an agent that already inherits is a 200 no-op. */
  agentCalibrationRevert(agentId: string): Promise<AutoLayers>;
  calibrationHistory(limit?: number): Promise<CalibrationEvent[]>;
  semanticLearningStatus(): Promise<SemanticLearningStatus>;
  semanticLearningRevert(): Promise<SemanticLearningStatus>;
  pricingStatus(): Promise<PricingStatus>;
  pricingRefresh(): Promise<{ added: number }>;
  listBudgets(): Promise<BudgetDto[]>;
  budgetProgress(ids: readonly string[]): Promise<BudgetProgressResponse>;
  createBudget(input: CreateBudgetInput): Promise<BudgetDto>;
  updateBudget(id: string, patch: UpdateBudgetInput): Promise<BudgetDto>;
  deleteBudget(id: string): Promise<{ deleted: boolean }>;
  listChannels(): Promise<ChannelDto[]>;
  createChannel(input: CreateChannelInput): Promise<ChannelDto>;
  updateChannel(id: string, patch: UpdateChannelInput): Promise<ChannelDto>;
  deleteChannel(id: string): Promise<{ deleted: boolean }>;
  testChannel(id: string): Promise<ChannelTestResult>;
  proxyTest(agentKey: string, body: ProxyTestBody): Promise<ChatCompletion>;
  summary(range: AnalyticsRangeParams): Promise<AnalyticsSummary>;
  autoPerformance(range: AnalyticsRangeParams, bucket: TimeseriesBucket): Promise<AutoPerformance>;
  timeseries(range: AnalyticsRangeParams, bucket: TimeseriesBucket): Promise<TimeseriesPoint[]>;
  /** add-model-stack-chart: the owner's top models for `metric` with per-bucket values, and one
   * folded `Other` series. Per-bucket (never cumulative) and sparse; the chart cumulates. `limit`
   * is the number of models drawn, at most the palette's three hue slots. */
  timeseriesByModel(
    range: AnalyticsRangeParams,
    bucket: TimeseriesBucket,
    metric: ModelStackMetric,
    limit: number,
  ): Promise<ModelStackView>;
  breakdown(
    dimension: BreakdownDimension,
    range: AnalyticsRangeParams,
    limit?: number,
    metric?: BreakdownRanking,
  ): Promise<BreakdownRow[]>;
  requests(query: RequestsQuery): Promise<RequestsPage>;
  /** add-inflight-requests: the owner's live in-flight snapshot for the Overview card. */
  inflight(): Promise<InflightSnapshot>;
  /** add-batch-inference: the owner's batch jobs. `active` is the live-row band's
   * authoritative read; the full listing pages by cursor. */
  batches(query?: BatchesQuery): Promise<BatchJobsPage>;
  cancelBatch(id: string): Promise<BatchJobDto>;
  /** add-bridge-dashboard: what the batch bridge holds right now. */
  bridgeHeld(): Promise<BridgeHeldView>;
  /** add-bridge-dashboard: the bridge over a range: wait per entry, recorded cost beside a
   * stored synchronous estimate, and spend no agent received an answer for. */
  bridgeSummary(range: AnalyticsRangeParams): Promise<BridgeSummaryView>;
  bodyCaptureStatus(): Promise<BodyCaptureStatus>;
  bodyCaptureUpdate(patch: {
    mode?: 'off' | 'errors_only' | 'all';
    retentionDays?: number | null;
    keepForever?: boolean;
  }): Promise<BodyCaptureStatus>;
  bodyCapturePurge(): Promise<{ purged: number }>;
  bodyCaptureSetOverride(agentId: string, override: 'always' | 'never' | null): Promise<void>;
  requestBodies(requestId: string): Promise<RequestBodyContent[]>;
  deleteRequestBodies(requestId: string): Promise<void>;
}

/** Build a `?a=b&…` query string, omitting undefined params and joining an array
 * (`decisionLayers`) as a comma list. Empty string when there is nothing to send. */
type QueryValue = string | number | boolean | readonly string[] | undefined;
function queryString(params: Record<string, QueryValue>): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      sp.set(key, value.join(','));
    } else {
      sp.set(key, String(value));
    }
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

function pickString(rec: Record<string, unknown>, key: string): string | null {
  const v = rec[key];
  return typeof v === 'string' ? v : null;
}

async function toApiError(res: Response): Promise<ApiError> {
  let code = res.statusText || 'error';
  let message = res.statusText || `HTTP ${String(res.status)}`;
  try {
    const text = await res.text();
    if (text) {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object') {
        const rec = parsed as Record<string, unknown>;
        // Nest envelope is { statusCode, error, message }; Better Auth is { code, message }.
        code = pickString(rec, 'error') ?? pickString(rec, 'code') ?? code;
        const m = rec['message'];
        if (typeof m === 'string') message = m;
        else if (Array.isArray(m)) {
          message = m.filter((x): x is string => typeof x === 'string').join(', ') || message;
        }
      }
    }
  } catch {
    // Non-JSON error body — keep the status line.
  }
  return new ApiError(res.status, code, message);
}

async function readJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  const parsed: unknown = text ? JSON.parse(text) : undefined;
  return parsed as T;
}

async function http<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'include', ...init });
  if (!res.ok) throw await toApiError(res);
  return readJson<T>(res);
}

function jsonInit(
  method: string,
  body: unknown,
  extraHeaders?: Record<string, string>,
): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  };
}

/** The production client. Injectable so tests can swap a `FakeApiClient`. */
export const realClient: ApiClient = {
  me: () => http<SessionInfo>(`${API_BASE}/me`),
  loginConfig: () => http<LoginConfig>(`${API_BASE}/login-config`),
  acceptInvite: (input) => http<void>(`${API_BASE}/invites/accept`, jsonInit('POST', input)),
  adminListUsers: () => http<AdminUserDto[]>(`${API_BASE}/admin/users`),
  adminSetRole: (userId, role) =>
    http<void>(`${API_BASE}/admin/users/${userId}/role`, jsonInit('PATCH', { role })),
  adminSetDisabled: (userId, disabled) =>
    http<void>(`${API_BASE}/admin/users/${userId}/disabled`, jsonInit('PATCH', { disabled })),
  adminDeleteUser: (userId) =>
    http<void>(`${API_BASE}/admin/users/${userId}`, { method: 'DELETE' }),
  adminCreateInvite: (email) =>
    http<IssuedInviteDto>(`${API_BASE}/admin/invites`, jsonInit('POST', { email })),
  adminListInvites: () => http<AdminInviteDto[]>(`${API_BASE}/admin/invites`),
  adminRevokeInvite: (inviteId) =>
    http<void>(`${API_BASE}/admin/invites/${inviteId}`, { method: 'DELETE' }),
  adminGetRegistration: () =>
    http<RegistrationSettingsDto>(`${API_BASE}/admin/settings/registration`),
  adminSetRegistration: (mode) =>
    http<{ mode: string }>(
      `${API_BASE}/admin/settings/registration`,
      jsonInit('PUT', { mode }),
    ).then(() => undefined),
  adminGetBreaker: () => http<BreakerSettings>(`${API_BASE}/admin/breaker`),
  adminSetBreaker: (threshold) =>
    http<BreakerSettings>(`${API_BASE}/admin/breaker`, jsonInit('PUT', { threshold })),
  adminGetClientVersions: () =>
    http<ClientVersionSettings>(`${API_BASE}/admin/settings/client-versions`),
  adminSetClientVersionMode: (mode) =>
    http<ClientVersionSettings>(
      `${API_BASE}/admin/settings/client-versions`,
      jsonInit('PUT', { mode }),
    ),
  signInEmail: (input) => http<void>(`${API_BASE}/auth/sign-in/email`, jsonInit('POST', input)),
  signUpEmail: (input) => http<void>(`${API_BASE}/auth/sign-up/email`, jsonInit('POST', input)),
  signOut: () => http<void>(`${API_BASE}/auth/sign-out`, jsonInit('POST', {})),
  signInSocial: (provider, callbackURL) =>
    http<{ url: string }>(
      `${API_BASE}/auth/sign-in/social`,
      jsonInit('POST', { provider, callbackURL }),
    ),
  listAgents: () => http<AgentDto[]>(`${API_BASE}/agents`),
  createAgent: (input) => http<AgentReveal>(`${API_BASE}/agents`, jsonInit('POST', input)),
  patchAgent: (id, patch) =>
    http<AgentDto>(`${API_BASE}/agents/${encodeURIComponent(id)}`, jsonInit('PATCH', patch)),
  setAgentLimits: (id, limits) =>
    http<AgentLimitsDto>(
      `${API_BASE}/agents/${encodeURIComponent(id)}/limits`,
      jsonInit('PUT', limits),
    ),
  setAgentSilenceAlert: (id, afterMinutes) =>
    http<AgentDto>(
      `${API_BASE}/agents/${encodeURIComponent(id)}/silence-alert`,
      jsonInit('PUT', { afterMinutes }),
    ),
  setAgentAutoThinkingEffort: (id, effort) =>
    http<AgentDto>(
      `${API_BASE}/agents/${encodeURIComponent(id)}/auto-thinking-effort`,
      jsonInit('PUT', { effort }),
    ),
  setAgentDefaultTier: (id, tierKey) =>
    http<AgentDto>(
      `${API_BASE}/agents/${encodeURIComponent(id)}/default-tier`,
      jsonInit('PUT', { tierKey }),
    ),
  rotateAgentKey: (id) =>
    http<AgentReveal>(
      `${API_BASE}/agents/${encodeURIComponent(id)}/rotate-key`,
      jsonInit('POST', {}),
    ),
  deleteAgent: (id) =>
    http<{ deleted: boolean }>(`${API_BASE}/agents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  listProviders: () => http<ProviderDto[]>(`${API_BASE}/providers`),
  providerTimeoutDefaults: () => http<TimeoutDefaults>(`${API_BASE}/providers/timeout-defaults`),
  createProvider: (input) => http<ProviderDto>(`${API_BASE}/providers`, jsonInit('POST', input)),
  updateProvider: (id, patch) =>
    http<ProviderDto>(`${API_BASE}/providers/${encodeURIComponent(id)}`, jsonInit('PATCH', patch)),
  listOauthPresets: () => http<OauthPresetDto[]>(`${API_BASE}/providers/oauth/presets`),
  oauthStart: (preset, name, imitateClientIdentity) =>
    http<OauthStartResult>(
      `${API_BASE}/providers/oauth/start`,
      jsonInit('POST', {
        preset,
        ...(name !== undefined ? { name } : {}),
        ...(imitateClientIdentity === true ? { imitateClientIdentity: true } : {}),
      }),
    ),
  oauthComplete: (sessionId, pasted) =>
    http<ProviderDto>(
      `${API_BASE}/providers/oauth/complete`,
      jsonInit('POST', { sessionId, pasted }),
    ),
  oauthReauthorize: (providerId) =>
    http<OauthStartResult>(
      `${API_BASE}/providers/oauth/reauthorize/${encodeURIComponent(providerId)}`,
      jsonInit('POST', {}),
    ),
  listKeyPresets: () => http<KeyPresetDto[]>(`${API_BASE}/providers/key-presets/available`),
  keyPresetConnect: (body) =>
    http<ProviderDto>(`${API_BASE}/providers/key-presets/connect`, jsonInit('POST', body)),
  deleteProvider: (id) =>
    http<{ deleted: boolean }>(`${API_BASE}/providers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  liftPlanCooldown: (id) =>
    http<void>(`${API_BASE}/providers/${encodeURIComponent(id)}/plan-cooldown`, {
      method: 'DELETE',
    }),
  acknowledgeTermsRisk: (id) =>
    http<ProviderDto>(
      `${API_BASE}/providers/${encodeURIComponent(id)}/terms-risk/acknowledge`,
      jsonInit('POST', {}),
    ),
  refreshPlanUsage: (id) =>
    http<PlanUsageRefreshResultDto>(
      `${API_BASE}/providers/${encodeURIComponent(id)}/plan-usage/refresh`,
      jsonInit('POST', {}),
    ),
  planUsageHistory: (id) =>
    http<PlanUsageHistoryDto>(`${API_BASE}/providers/${encodeURIComponent(id)}/plan-usage/history`),
  testProvider: (id) =>
    http<ActionResult>(
      `${API_BASE}/providers/${encodeURIComponent(id)}/test-connection`,
      jsonInit('POST', {}),
    ),
  syncModels: (id) =>
    http<ActionResult>(
      `${API_BASE}/providers/${encodeURIComponent(id)}/sync-models`,
      jsonInit('POST', {}),
    ),
  listModels: (providerId) =>
    http<ModelDto[]>(
      `${API_BASE}/models${providerId ? `?providerId=${encodeURIComponent(providerId)}` : ''}`,
    ),
  updateModelPricing: (id, body) =>
    http<ModelDto>(`${API_BASE}/models/${encodeURIComponent(id)}`, jsonInit('PATCH', body)),
  removeModel: (id) =>
    http<void>(`${API_BASE}/models/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listTiers: () => http<TierDto[]>(`${API_BASE}/routing/tiers`),
  createTier: (input) => http<TierDto>(`${API_BASE}/routing/tiers`, jsonInit('POST', input)),
  updateTier: (id, patch) =>
    http<TierUpdateDto>(
      `${API_BASE}/routing/tiers/${encodeURIComponent(id)}`,
      jsonInit('PATCH', patch),
    ),
  deleteTier: (id) =>
    http<{ deleted: boolean; openBridgedJobs: number }>(
      `${API_BASE}/routing/tiers/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  listTierEntries: (tierId) =>
    http<TierEntryDto[]>(`${API_BASE}/routing/tiers/${encodeURIComponent(tierId)}/entries`),
  replaceTierEntries: (tierId, entries) =>
    http<TierEntryDto[]>(
      `${API_BASE}/routing/tiers/${encodeURIComponent(tierId)}/entries`,
      // Always the canonical `entries` form — never `modelIds`. The server reads a
      // bare-id body as "preserve whatever mode is stored", which is the right
      // behaviour for a legacy client but would make this one unable to UNRESERVE
      // an entry: an omitted mode could never mean `any`.
      jsonInit('PUT', { entries: entries.map((e) => ({ modelId: e.modelId, mode: e.mode })) }),
    ),
  listRules: () => http<RuleDto[]>(`${API_BASE}/routing/rules`),
  createRule: (input) => http<RuleDto>(`${API_BASE}/routing/rules`, jsonInit('POST', input)),
  updateRule: (id, patch) =>
    http<RuleDto>(`${API_BASE}/routing/rules/${encodeURIComponent(id)}`, jsonInit('PATCH', patch)),
  deleteRule: (id) =>
    http<{ deleted: boolean }>(`${API_BASE}/routing/rules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  getAutoLayers: () => http<AutoLayers>(`${API_BASE}/routing/auto-layers`),
  setAutoLayers: (input) =>
    http<AutoLayers>(`${API_BASE}/routing/auto-layers`, jsonInit('PUT', input)),
  calibrationRevert: () =>
    http<AutoLayers>(`${API_BASE}/routing/calibration/revert`, { method: 'POST' }),
  agentCalibrationRevert: (agentId: string) =>
    http<AutoLayers>(
      `${API_BASE}/routing/calibration/agents/${encodeURIComponent(agentId)}/revert`,
      { method: 'POST' },
    ),
  semanticLearningStatus: () =>
    http<SemanticLearningStatus>(`${API_BASE}/routing/semantic-learning/status`),
  semanticLearningRevert: () =>
    http<SemanticLearningStatus>(`${API_BASE}/routing/semantic-learning/revert`, {
      method: 'POST',
    }),
  pricingStatus: () => http<PricingStatus>(`${API_BASE}/pricing/status`),
  pricingRefresh: () =>
    http<{ added: number }>(`${API_BASE}/pricing/refresh`, jsonInit('POST', { source: 'litellm' })),
  calibrationHistory: (limit) =>
    http<CalibrationEvent[]>(
      `${API_BASE}/routing/calibration/history${limit !== undefined ? `?limit=${String(limit)}` : ''}`,
    ),
  listBudgets: () => http<BudgetDto[]>(`${API_BASE}/budgets`),
  budgetProgress: async (ids) => {
    if (!validBudgetProgressIds(ids))
      throw new ApiError(400, 'invalid_ids', 'Choose 1–20 distinct budget ids');
    try {
      return await http<BudgetProgressResponse>(
        `${API_BASE}/budgets/progress?${new URLSearchParams({ ids: ids.join(',') }).toString()}`,
      );
    } catch (error) {
      throw new ApiError(
        isApiError(error) ? error.status : 503,
        'budget_progress_unavailable',
        'Budget progress is temporarily unavailable',
      );
    }
  },
  createBudget: (input) => http<BudgetDto>(`${API_BASE}/budgets`, jsonInit('POST', input)),
  updateBudget: (id, patch) =>
    http<BudgetDto>(`${API_BASE}/budgets/${encodeURIComponent(id)}`, jsonInit('PATCH', patch)),
  deleteBudget: (id) =>
    http<{ deleted: boolean }>(`${API_BASE}/budgets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  listChannels: () => http<ChannelDto[]>(`${API_BASE}/notification-channels`),
  createChannel: (input) =>
    http<ChannelDto>(`${API_BASE}/notification-channels`, jsonInit('POST', input)),
  updateChannel: (id, patch) =>
    http<ChannelDto>(
      `${API_BASE}/notification-channels/${encodeURIComponent(id)}`,
      jsonInit('PATCH', patch),
    ),
  deleteChannel: (id) =>
    http<{ deleted: boolean }>(`${API_BASE}/notification-channels/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  testChannel: (id) =>
    http<ChannelTestResult>(
      `${API_BASE}/notification-channels/${encodeURIComponent(id)}/test`,
      jsonInit('POST', {}),
    ),
  proxyTest: (agentKey, body) =>
    http<ChatCompletion>(
      `${PROXY_BASE}/chat/completions`,
      jsonInit('POST', body, { authorization: `Bearer ${agentKey}` }),
    ),
  summary: (range) =>
    http<AnalyticsSummary>(
      `${API_BASE}/analytics/summary${queryString({ from: range.from, to: range.to })}`,
    ),
  autoPerformance: (range, bucket) =>
    http<AutoPerformance>(
      `${API_BASE}/analytics/auto${queryString({ from: range.from, to: range.to, bucket })}`,
    ),
  timeseries: (range, bucket) =>
    http<TimeseriesPoint[]>(
      `${API_BASE}/analytics/timeseries${queryString({ from: range.from, to: range.to, bucket })}`,
    ),
  timeseriesByModel: (range, bucket, metric, limit) =>
    http<ModelStackView>(
      `${API_BASE}/analytics/timeseries/by-model${queryString({ from: range.from, to: range.to, bucket, metric, limit })}`,
    ),
  breakdown: (dimension, range, limit, metric) =>
    http<BreakdownRow[]>(
      `${API_BASE}/analytics/breakdown${queryString({ dimension, from: range.from, to: range.to, limit, metric })}`,
    ),
  requests: (query) =>
    http<RequestsPage>(
      `${API_BASE}/analytics/requests${queryString({
        from: query.from,
        to: query.to,
        limit: query.limit,
        cursor: query.cursor,
        status: query.status,
        layer: query.decisionLayers,
        escalated: query.escalated,
        mode: query.mode,
        batchId: query.batchId,
        agentId: query.agentId,
      })}`,
    ),
  inflight: () => http<InflightSnapshot>(`${API_BASE}/analytics/inflight`),
  batches: (query = {}) =>
    http<BatchJobsPage>(
      `${API_BASE}/batches${queryString({
        active: query.active === true ? '1' : undefined,
        limit: query.limit,
        cursor: query.cursor,
        origin: query.origin === 'all' ? undefined : query.origin,
      })}`,
    ),
  cancelBatch: (id) =>
    http<BatchJobDto>(`${API_BASE}/batches/${encodeURIComponent(id)}/cancel`, jsonInit('POST', {})),
  bridgeHeld: () => http<BridgeHeldView>(`${API_BASE}/analytics/bridge/held`),
  bridgeSummary: (range) =>
    http<BridgeSummaryView>(
      `${API_BASE}/analytics/bridge/summary${queryString({ from: range.from, to: range.to })}`,
    ),
  bodyCaptureStatus: () => http<BodyCaptureStatus>(`${API_BASE}/body-capture`),
  bodyCaptureUpdate: (patch) =>
    http<BodyCaptureStatus>(`${API_BASE}/body-capture`, jsonInit('PATCH', patch)),
  bodyCapturePurge: () =>
    http<{ purged: number }>(`${API_BASE}/body-capture/purge`, jsonInit('POST', {})),
  bodyCaptureSetOverride: async (agentId, override) => {
    await http<{ ok: true }>(
      `${API_BASE}/body-capture/agents/${encodeURIComponent(agentId)}/override`,
      jsonInit('PATCH', { override }),
    );
  },
  requestBodies: (requestId) =>
    http<RequestBodyContent[]>(
      `${API_BASE}/analytics/requests/${encodeURIComponent(requestId)}/bodies`,
    ),
  deleteRequestBodies: async (requestId) => {
    await http<{ ok: true }>(
      `${API_BASE}/analytics/requests/${encodeURIComponent(requestId)}/bodies`,
      { method: 'DELETE' },
    );
  },
};
