import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { AttemptFailureEntry } from '../../attempt-failures';
import type { RouteLeg } from '../../route-legs';
import type { AutoThinkingEffort, ThinkingTrace } from '../../thinking-trace';
import type { ClientVersionMode } from '../../client-version';
import {
  BATCH_ENDPOINTS,
  BATCH_JOB_CACHE_TTLS,
  BATCH_JOB_ERROR_KINDS,
  BATCH_JOB_NON_TERMINAL_STATUSES,
  BATCH_JOB_ORIGINS,
  BATCH_JOB_STATUSES,
  BATCH_JOB_TERMINAL_STATUSES,
} from '../../batch-jobs';
import {
  DEFAULT_TIER_KEY,
  TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS,
  TIER_BRIDGE_CACHE_TTLS,
  TIER_INTERACTIVE_MODES,
} from '../../routing-constants';
import { CACHE_WRITE_1H_BASES } from '../../pricing-rules';
import { MODEL_LISTING_MODES } from '../../harness';
import {
  AGENT_LIMIT_MAX,
  AGENT_LIMIT_MIN,
  AGENT_SILENT_AFTER_MAX,
  AGENT_SILENT_AFTER_MIN,
} from '../../agent-limits';

/** Spec §5 identity/config core. Feature-owned tables (ModelPrice, RequestLog,
 * NotificationChannel, Limit) land with their owning changes, not here. */

const id = () =>
  text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());

const createdAt = () => timestamp('created_at', { withTimezone: true }).defaultNow().notNull();

/** Better Auth-compatible core columns (table name `user`, text ids) so the
 * auth change points its Drizzle adapter here without a rename migration.
 * `role` is server-owned (Better Auth `additionalFields` input:false; first
 * user = admin, #3). */
export const users = pgTable(
  'user',
  {
    id: id(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    emailVerified: boolean('email_verified').default(false).notNull(),
    image: text('image'),
    role: text('role'),
    // Admin-managed lockout (user-administration): a disabled user is denied on
    // BOTH planes (session + agent-key) and cannot mint a new session.
    disabled: boolean('disabled').default(false).notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('user_email_unique').on(t.email)],
);

/** Single-use, hashed, expiring account invites (user-administration). The raw
 * token is never stored — only its prefix + HMAC-style hash, like agent keys. */
export const invites = pgTable(
  'invite',
  {
    id: id(),
    email: text('email').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    tokenHash: text('token_hash').notNull(),
    // Invited role is always non-admin; kept explicit for a future admin-invite.
    role: text('role'),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('invite_token_prefix_unique').on(t.tokenPrefix),
    index('invite_email_idx').on(t.email),
  ],
);

/** Instance-wide, admin-editable runtime settings — a single seeded row
 * (id='singleton'). Holds the registration policy (user-administration).
 * Admission reads this row authoritatively per signup attempt (multi-instance
 * correctness — a per-node cache could leak signups after a close). */
export const instanceSettings = pgTable(
  'instance_settings',
  {
    id: text('id').primaryKey(),
    registrationMode: text('registration_mode').notNull(),
    clientVersionMode: text('client_version_mode')
      .$type<ClientVersionMode>()
      .default('pinned')
      .notNull(),
    /** Saved circuit-breaker trip threshold (add-breaker-threshold-setting);
     * null = `PROXY_BREAKER_THRESHOLD`, else the built-in default. */
    breakerThreshold: integer('breaker_threshold'),
    /** Bootstrap single-winner marker (user-administration): the first-signup
     * race is decided by ONE atomic claim on this column — losers are refused
     * at admission; a stale claim (crashed winner, still zero users) is
     * stealable after a short window, so a failed bootstrap self-heals. */
    bootstrapClaimedAt: timestamp('bootstrap_claimed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check(
      'instance_settings_registration_mode',
      sql`${t.registrationMode} IN ('invite_only', 'open')`,
    ),
    check(
      'instance_settings_client_version_mode',
      sql`${t.clientVersionMode} IN ('pinned', 'latest')`,
    ),
    check('instance_settings_breaker_threshold', sql`${t.breakerThreshold} BETWEEN 1 AND 100`),
  ],
);

/* ---- Better Auth 1.6 auth-plane tables (#3). Complete 1.6.23 shapes;
 * consumed by the drizzle adapter via an explicit singular-model→plural-table
 * map. snake_case columns. ---- */

export const sessions = pgTable(
  'session',
  {
    id: id(),
    token: text('token').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('session_token_unique').on(t.token), index('session_user_idx').on(t.userId)],
);

export const accounts = pgTable(
  'account',
  {
    id: id(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    // scrypt credential for email/password accounts — never logged.
    password: text('password'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('account_user_idx').on(t.userId)],
);

export const verifications = pgTable(
  'verification',
  {
    id: id(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('verification_identifier_idx').on(t.identifier)],
);

/** Schema-only stub — the org/team feature is deferred (TODOS.md Deferred). */
export const organizations = pgTable('organization', {
  id: id(),
  name: text('name').notNull(),
  ownerUserId: text('owner_user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
});

/** Ownership columns shared by every directly-owned table (§11.1). `org_id`
 * is an unused stub until the deferred org change. */
const owned = {
  ownerUserId: () =>
    text('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  orgId: () => text('org_id').references(() => organizations.id),
};

export const agents = pgTable(
  'agent',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    name: text('name').notNull(),
    apiKeyHash: text('api_key_hash').notNull(),
    apiKeyPrefix: text('api_key_prefix').notNull(),
    harnessType: text('harness_type').notNull(),
    /** Per-agent body-capture override (add-body-capture): 'always' | 'never';
     * null = inherit the owner's global mode. INERT while the global mode is
     * 'off' — the master switch is the consent boundary. */
    bodyCaptureOverride: text('body_capture_override'),
    /** Per-agent calibrated thresholds (add-per-agent-calibration). NULL =
     * inherit the tenant pair; there is no promotion event and no per-agent
     * enable flag — an agent has no pair until the calibrator earns it one,
     * exactly as a tenant has none until the calibrator earns it one, under
     * the IDENTICAL rails (same floor, step, drift cap, gap, cooldown).
     *
     * The anchor is the TENANT's effective pair the agent was calibrated
     * against, NOT the instance defaults: anchoring to the instance would
     * fail to stale the child when its parent moves. Drift is bounded twice —
     * from this anchor AND from the instance defaults — so the two levels
     * cannot compound to twice the cap (design Decision 4). */
    calibratedHigh: doublePrecision('calibrated_high'),
    calibratedLow: doublePrecision('calibrated_low'),
    calibratedAnchorHigh: doublePrecision('calibrated_anchor_high'),
    calibratedAnchorLow: doublePrecision('calibrated_anchor_low'),
    calibrationEpoch: integer('calibration_epoch').default(0).notNull(),
    /** The owner's own statement that this agent's client is configured for the long waits a
     * batch-bridged request needs (add-batch-bridge). Default false: an agent that predates the
     * column, or was never marked, is refused a bridged request until the owner ticks it. */
    bridgeReady: boolean('bridge_ready').default(false).notNull(),
    /** What `GET /v1/models` shows this key (add-model-listing-scope): `all`, or `tiers` for
     * `auto` and the tier keys only. It hides ids; it never stops one from routing. */
    modelListing: text('model_listing').default('all').notNull(),
    /** This agent's admission limits on `/v1` (add-agent-rate-and-concurrency-caps): requests
     * per minute and requests in flight. NULL = no limit, the default. */
    maxRequestsPerMinute: integer('max_requests_per_minute'),
    maxConcurrent: integer('max_concurrent'),
    /** Minutes without an authenticated request after which the owner is alerted
     * (add-agent-health-alerts). NULL = no alert, the default. */
    silentAfterMinutes: integer('silent_after_minutes'),
    // The tier key this agent is pinned to (add-agent-default-tier); NULL = the routing
    // defaults. A key, never an id, with no foreign key: a tier is late-bound by key, so
    // deleting one rewrites no agent and recreating it rebinds.
    defaultTierKey: text('default_tier_key'),
    autoThinkingEffort: text('auto_thinking_effort').$type<AutoThinkingEffort>(),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('agent_api_key_prefix_unique').on(t.apiKeyPrefix),
    index('agent_owner_idx').on(t.ownerUserId),
    check(
      'agent_auto_thinking_effort_check',
      sql`${t.autoThinkingEffort} in ('low', 'medium', 'high')`,
    ),
    // The four calibrated_* columns travel together (all null or all set) —
    // the same invariant routing_settings carries one level up. A partial quad
    // would be a pair with half an anchor, which effectiveThresholds inerts
    // silently; rejecting it at the database is how the tenant scope avoids
    // storing one at all.
    check(
      'agent_max_requests_per_minute_range',
      sql`${t.maxRequestsPerMinute} IS NULL OR ${t.maxRequestsPerMinute} BETWEEN ${sql.raw(String(AGENT_LIMIT_MIN))} AND ${sql.raw(String(AGENT_LIMIT_MAX))}`,
    ),
    check(
      'agent_max_concurrent_range',
      sql`${t.maxConcurrent} IS NULL OR ${t.maxConcurrent} BETWEEN ${sql.raw(String(AGENT_LIMIT_MIN))} AND ${sql.raw(String(AGENT_LIMIT_MAX))}`,
    ),
    check(
      'agent_silent_after_minutes_range',
      sql`${t.silentAfterMinutes} IS NULL OR ${t.silentAfterMinutes} BETWEEN ${sql.raw(String(AGENT_SILENT_AFTER_MIN))} AND ${sql.raw(String(AGENT_SILENT_AFTER_MAX))}`,
    ),
    check(
      'agent_model_listing_valid',
      sql`${t.modelListing} IN (${sql.raw(MODEL_LISTING_MODES.map((m) => `'${m}'`).join(', '))})`,
    ),
    check(
      'agent_calibration_quad',
      sql`(${t.calibratedHigh} IS NULL) = (${t.calibratedLow} IS NULL) AND (${t.calibratedHigh} IS NULL) = (${t.calibratedAnchorHigh} IS NULL) AND (${t.calibratedHigh} IS NULL) = (${t.calibratedAnchorLow} IS NULL)`,
    ),
    // Range and ordering on BOTH pairs. The ANCHOR is checked too: an inverted
    // anchor can never equal a valid tenant pair, so the row would be
    // permanently inert rather than merely wrong — fail at write instead.
    check(
      'agent_calibration_range',
      sql`(${t.calibratedHigh} IS NULL OR (${t.calibratedHigh} > 0 AND ${t.calibratedHigh} <= 1 AND ${t.calibratedLow} >= 0 AND ${t.calibratedLow} < ${t.calibratedHigh})) AND (${t.calibratedAnchorHigh} IS NULL OR (${t.calibratedAnchorHigh} > 0 AND ${t.calibratedAnchorHigh} <= 1 AND ${t.calibratedAnchorLow} >= 0 AND ${t.calibratedAnchorLow} < ${t.calibratedAnchorHigh}))`,
    ),
    check(
      'agent_body_capture_override_valid',
      sql`${t.bodyCaptureOverride} IS NULL OR ${t.bodyCaptureOverride} IN ('always', 'never')`,
    ),
  ],
);

/** Per-provider upstream-timeout overrides (fix-long-call-timeouts): null =
 * inherit the instance defaults; set = 1s–1h patience for slow/long-thinking
 * models (research-class), resolved `override ?? env` per chain attempt. */
export const providers = pgTable(
  'provider',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    name: text('name').notNull(),
    kind: text('kind').notNull(), // api_key | subscription | custom | local
    protocol: text('protocol').notNull(), // openai_compatible | anthropic_compatible
    baseUrl: text('base_url'),
    encryptedCredentials: text('encrypted_credentials'),
    status: text('status').default('unknown').notNull(),
    // Per-provider outbound token-cap spelling (add-max-tokens-spelling). Value is the
    // literal OpenAI wire field (`max_completion_tokens` | `max_tokens`) or `auto`
    // (kind-derived: local→max_tokens, else max_completion_tokens). openai_compatible
    // only; inert on other protocols. NOT NULL so the resolver never sees a fourth state.
    maxTokensSpelling: text('max_tokens_spelling').default('auto').notNull(),
    // How a `custom` endpoint is billed (stop-pricing-subscriptions, D13): `per_token`
    // (default, today's behaviour) | `flat_rate` (records included, cost 0) | `free`
    // (records a labelled zero, source `provider`). Validated by the DTO, NO CHECK (the
    // `max_tokens_spelling` precedent), and the resolver treats any other string as
    // `per_token`. Meaningful for `kind = 'custom'` only; the service refuses any other
    // value on another kind and resets it on a kind change away from `custom`. NOT NULL
    // DEFAULT so a constant-default `ADD COLUMN` stays metadata-only on PostgreSQL 16.
    // Holds no secret.
    billingMode: text('billing_mode').default('per_token').notNull(),
    // Subscription-OAuth display/state metadata (add-subscription-oauth). NON-SECRET:
    // tokens live only inside encrypted_credentials (invariant 8). `oauth_preset` names
    // the bundled preset for an OAuth-connected provider; `credential_expires_at` mirrors
    // the access token's expiry for the UI (never an auth input — the envelope is
    // authoritative); `credential_error` is the durable credential state the dashboard
    // reads after reload ('reauthorize_required', extensible).
    oauthPreset: text('oauth_preset'),
    credentialExpiresAt: timestamp('credential_expires_at', { withTimezone: true }),
    credentialError: text('credential_error'),
    // add-key-subscription-presets: the NON-SECRET marker naming the bundled API-key preset
    // (OpenCode Go, MiniMax M Plan, Kimi Code, Z.ai GLM Coding Plan) a row was connected
    // from. Deliberately SEPARATE from `oauth_preset`, which means "OAuth-connected" at
    // more than a dozen sites (refresh sweep, 401 forced refresh, Test repair, reconnect,
    // token line): reusing it would put a key row into an OAuth lifecycle at every site
    // missed (design D2). Set only by the key-preset connect path; the generic create and
    // update DTOs never accept it. No CHECK on its VALUES — registry ids may change across
    // releases and a value CHECK would turn a rename into a failing migration.
    keyPreset: text('key_preset'),
    // Provider health (add-provider-health-signals). TWO non-secret records, each
    // with one ordering authority, so a stale observation can never overwrite a
    // newer one. The CHECK record is `status` plus its reason/source/time — written
    // only by a deliberate check (test, network sync, refresh failure) or reset by a
    // credential/endpoint change (reconnect, edit). The TRAFFIC record is written
    // only on shared-breaker transitions, ordered by the breaker-issued `traffic_seq`.
    // Which record is DISPLAYED is decided by `status_rev` vs `traffic_rev`: every
    // health write bumps the row-serialized `health_rev` and stamps the record it
    // writes — a recording order, never a comparison of clocks. The timestamps are
    // display-only. `traffic_seq` and the revisions are never exposed.
    lastErrorKind: text('last_error_kind'),
    statusSource: text('status_source'), // test | sync | refresh | reconnect | edit
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true }),
    statusRev: bigint('status_rev', { mode: 'number' }),
    trafficState: text('traffic_state'), // ok | failing
    trafficErrorKind: text('traffic_error_kind'),
    trafficAt: timestamp('traffic_at', { withTimezone: true }),
    trafficSeq: bigint('traffic_seq', { mode: 'number' }),
    trafficRev: bigint('traffic_rev', { mode: 'number' }),
    healthRev: bigint('health_rev', { mode: 'number' }).default(0).notNull(),
    firstByteTimeoutMs: integer('first_byte_timeout_ms'),
    idleTimeoutMs: integer('idle_timeout_ms'),
    // add-auto-prune-unlisted-models: when true, a successful listing sync deletes this
    // provider's models that have stayed unlisted for UNLISTED_PRUNE_AFTER_MS and that no
    // tier entry or rule references. Defaults ON, for every existing row too (a constant
    // default is a metadata-only ADD COLUMN in PostgreSQL 16).
    autoPruneUnlisted: boolean('auto_prune_unlisted').default(true).notNull(),
    // allow-preset-client-identity: the per-provider switch for sending a bundled preset's
    // declared client-identity headers. OFF by default (a constant default is a metadata-only
    // ADD COLUMN in PostgreSQL 16); it only takes effect where the preset declares an identity.
    imitateClientIdentity: boolean('imitate_client_identity').default(false).notNull(),
    // add-subscription-usage-history: the per-provider usage-schedule switch (design D7). While
    // true, the 15-minute usage schedule reads this provider's usage endpoint (where its preset
    // declares one) and samples its readings into `plan_usage_sample`; Refresh usage works either
    // way. ON by default, for every existing row too (a constant default is a metadata-only ADD
    // COLUMN in PostgreSQL 16). Holds no secret.
    checkPlanUsage: boolean('check_plan_usage').default(true).notNull(),
    // add-dismissible-terms-risk (design D2): when the owner acknowledged a subscription
    // provider's terms risk by dismissing its card notice. Stamped by the server, first instant
    // kept; NULL until then and again after a kind change (D4). Nullable with no default, so the
    // ADD COLUMN is metadata-only in PostgreSQL 16 and every existing row reads NULL. Display
    // metadata only; holds no secret.
    termsRiskAcknowledgedAt: timestamp('terms_risk_acknowledged_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('provider_owner_idx').on(t.ownerUserId),
    // The OAuth refresh sweep pages connected subscription providers by id.
    index('provider_oauth_sweep_idx')
      .on(t.id)
      .where(sql`${t.oauthPreset} IS NOT NULL`),
    check(
      'provider_first_byte_timeout_range',
      sql`${t.firstByteTimeoutMs} IS NULL OR (${t.firstByteTimeoutMs} >= 1000 AND ${t.firstByteTimeoutMs} <= 3600000)`,
    ),
    check(
      'provider_idle_timeout_range',
      sql`${t.idleTimeoutMs} IS NULL OR (${t.idleTimeoutMs} >= 1000 AND ${t.idleTimeoutMs} <= 3600000)`,
    ),
    // add-key-subscription-presets: a row is OAuth-connected OR key-preset-connected,
    // never both; and only a subscription row can carry a key preset.
    check('provider_key_preset_exclusive', sql`${t.keyPreset} IS NULL OR ${t.oauthPreset} IS NULL`),
    check(
      'provider_key_preset_subscription',
      sql`${t.keyPreset} IS NULL OR ${t.kind} = 'subscription'`,
    ),
  ],
);

/** add-subscription-usage-history (design D4): a bounded history of plan-usage readings, one row
 * per provider window per OBSERVATION, sampled from the merged Redis snapshot after each usage
 * schedule tick (passive traffic readings and scheduled reads alike). Owned THROUGH its provider:
 * every read joins the parent and applies the ownership predicate, and a provider delete cascades.
 * Numbers and instants only (invariant 8): `window_key` is the snapshot window's own key
 * (`account:5h`, `account:weekly:Fable`, `model:<id>`), never a header or body string, and no
 * credential, account id or personal data is stored. `used_percent` is null when the reading was
 * unknown, never 0. The unique key makes a re-sample of an unchanged observation a no-op
 * (`ON CONFLICT DO NOTHING`); samples older than 35 days are pruned by the schedule. */
export const planUsageSamples = pgTable(
  'plan_usage_sample',
  {
    id: id(),
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    windowKey: text('window_key').notNull(),
    usedPercent: numeric('used_percent', { precision: 5, scale: 2, mode: 'number' }),
    resetAt: timestamp('reset_at', { withTimezone: true }),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('plan_usage_sample_observation_uniq').on(t.providerId, t.windowKey, t.observedAt),
    // The owner-scoped history read: one provider's samples by observation time.
    index('plan_usage_sample_provider_observed_idx').on(t.providerId, t.observedAt),
    // The retention prune deletes by age across every provider.
    index('plan_usage_sample_observed_idx').on(t.observedAt),
    check(
      'plan_usage_sample_used_percent_range',
      sql`${t.usedPercent} IS NULL OR (${t.usedPercent} >= 0 AND ${t.usedPercent} <= 100)`,
    ),
  ],
);

export const models = pgTable(
  'model',
  {
    id: id(),
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    externalModelId: text('external_model_id').notNull(),
    displayName: text('display_name'),
    // NOTE (honest-model-capabilities): `context_window` and the three
    // `supports_*` flags used to live HERE and were DROPPED. No sync, CRUD, or
    // migration path ever wrote them, so every row held only the column default
    // — and the two surfaces that read them (`/v1/models` and `api/models`)
    // reported that default as though it were an answer, advertising every model
    // in existence as incapable of tools, vision, and reasoning. Capability is
    // the global catalog's (`model_price`), per the archived provider contracts;
    // what a PROVIDER claims about its own models is captured below under the
    // `listed_` prefix, which names it as a claim rather than a fact.
    inputPricePer1m: doublePrecision('input_price_per_1m'),
    outputPricePer1m: doublePrecision('output_price_per_1m'),
    isFree: boolean('is_free').default(false).notNull(),
    // Provider-listed price captured at sync as an estimate (add-provider-price-
    // sync-and-edit). Deliberately DISTINCT from the user-price columns above: these
    // never enter the `model_prices` catalog. They DO feed `resolveModelPrice` as a
    // clearly-marked, LAST-resort fallback (`source: listed`) when the catalog
    // (exact + native-family) is unknown — never overriding it, snapshotted immutably
    // (invariant 4's listed-fallback exception; record-listed-price-fallback).
    // Per-provider; rewritten on every sync
    // (set from the listed price, or cleared to null when none is listed); cleared on a
    // base_url/protocol change. `listed_is_free` is null when no estimate exists and is
    // true only when every monetary dimension the provider lists is zero.
    listedInputPricePer1m: doublePrecision('listed_input_price_per_1m'),
    listedOutputPricePer1m: doublePrecision('listed_output_price_per_1m'),
    // The provider's listed per-token cache rates (add-batch-cache-pricing): an
    // OpenRouter-style pricing object carries `input_cache_read`/`input_cache_write`
    // beside prompt/completion. Same lifecycle as the listed pair above — rewritten on
    // every sync, cleared when none is listed or on a base_url/protocol change — and the
    // same standing: an estimate that feeds `resolveModelPrice` only as the `listed`
    // last resort (sync) or through the `:batch` twin (batch), never the catalog.
    // Null = the provider lists no such rate. No default, no CHECK.
    listedCacheReadPricePer1m: doublePrecision('listed_cache_read_price_per_1m'),
    listedCacheWritePricePer1m: doublePrecision('listed_cache_write_price_per_1m'),
    listedIsFree: boolean('listed_is_free'),
    listedPriceCapturedAt: timestamp('listed_price_captured_at', { withTimezone: true }),
    listedSupportsTools: boolean('listed_supports_tools'),
    listedSupportsVision: boolean('listed_supports_vision'),
    listedSupportsReasoning: boolean('listed_supports_reasoning'),
    listedContextWindow: integer('listed_context_window'),
    listedCapabilitiesCapturedAt: timestamp('listed_capabilities_captured_at', {
      withTimezone: true,
    }),
    // Provider-listed CAPABILITY claim (honest-model-capabilities) — what the
    // provider's own `/models` response states about its own models, captured at
    // sync under the same discipline as the `listed_*` prices above: per-provider,
    // display-grade, rewritten on EVERY sync (set or cleared to null, so a later
    // claimless response cannot leave a stale claim), and cleared when the
    // provider's base_url/protocol moves. Each flag is independently three-valued
    // — null means the provider did not say, never "it cannot". It is the LAST
    // tier of the display ladder (exact catalog -> native family -> this), is
    // always surfaced as an estimate, and is NEVER routing evidence.
    // DERIVED aggregator SKU variant (add-model-variant-detection): null = none.
    // Written for every admitted model on EVERY sync — set or cleared, and carried
    // in the upsert's ON CONFLICT set so a re-sync corrects it rather than freezing
    // the first-insert value. Scoped to aggregator billing families (a direct or
    // custom provider's id that merely looks suffixed is never classified), cleared
    // when the provider's base_url/protocol moves, and re-derivable at any time from
    // the id — never authored by a user. Routability is DERIVED from this value
    // (`NON_ROUTABLE_VARIANTS`), never stored as its own flag that could drift.
    variant: text('variant'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    // add-live-subscription-models: null while the provider's latest successful,
    // complete listing offers this model; otherwise when polyrouter FIRST saw it
    // absent (kept on later absent listings, cleared when it returns). The row is
    // never pruned for it — history, tiers, and rules keep referencing it — and it is
    // never a routing input: display + guarded removal only.
    unlistedSince: timestamp('unlisted_since', { withTimezone: true }),
    // The OWNER's statement of the reasoning-effort levels this model supports
    // (add-reasoning-effort-mapping). Provenance is in the name, like `owner_*`/`listed_*`:
    // it is never written by sync (the upsert's ON CONFLICT allow-list omits it) and
    // survives a provider re-point. null = unset (resolution falls to the bundled table, then
    // unknown); an EMPTY array means "this model takes no effort", a distinct state. Used only
    // to map an effort ACROSS vendors; a same-family effort is never validated against it.
    ownerReasoningEfforts: text('owner_reasoning_efforts').array(),
  },
  (t) => [
    uniqueIndex('model_provider_external_unique').on(t.providerId, t.externalModelId),
    index('model_provider_idx').on(t.providerId),
  ],
);

export const tiers = pgTable(
  'tier',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    key: text('key').notNull(),
    displayName: text('display_name'),
    description: text('description'),
    // How an interactive request that would use this tier's batch-reserved entry is answered
    // (add-batch-bridge): `refuse` (today's refusal, and what every row predating the column
    // is) or `bridge` (serve it through the batch API). NOT NULL with a default so the
    // migration needs no backfill and no row can present a third state to the resolver.
    interactiveMode: text('interactive_mode').default('refuse').notNull(),
    // A hint, never an authority: the latest instant an open bridged claim on this tier could
    // still answer a lookup. It lets a tier switched back to `refuse` keep re-attaching to
    // work already bought until then (D7), and is only ever raised by the bridge.
    bridgeDrainUntil: timestamp('bridge_drain_until', { withTimezone: true }),
    // How long a non-final attempt of a bridged turn may run before it is cancelled and the
    // next reserved entry is tried (add-bridge-fallback, design D13). NOT NULL with a default,
    // so the migration needs no backfill; an attempt stores its own computed deadline, so a
    // later change here rewrites none.
    bridgeAttemptDeadlineMs: integer('bridge_attempt_deadline_ms')
      .default(TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS)
      .notNull(),
    // The prompt-cache lifetime a bridged item of this tier asks for (add-bridge-cache-policy):
    // `keep` (the client's own lifetimes, and what every row predating the column is) or the
    // opt-in `1h`. NOT NULL with a default, so the migration needs no backfill.
    bridgeCacheTtl: text('bridge_cache_ttl').default('keep').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('tier_owner_key_unique').on(t.ownerUserId, t.key),
    index('tier_owner_idx').on(t.ownerUserId),
    // The taxonomy is closed at the database, so widening it is a deliberate migration.
    check(
      'tier_interactive_mode_valid',
      sql`${t.interactiveMode} IN (${sql.raw(TIER_INTERACTIVE_MODES.map((m) => `'${m}'`).join(', '))})`,
    ),
    // The seeded default tier is the catch-all every other path degrades to (invariant 1):
    // it can never be the one tier whose requests wait hours on a batch.
    check(
      'tier_default_never_bridged',
      sql`${t.key} <> ${sql.raw(`'${DEFAULT_TIER_KEY}'`)} OR ${t.interactiveMode} = 'refuse'`,
    ),
    check(
      'tier_bridge_attempt_deadline_range',
      sql`${t.bridgeAttemptDeadlineMs} BETWEEN ${sql.raw(String(TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS))} AND ${sql.raw(String(TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS))}`,
    ),
    check(
      'tier_bridge_cache_ttl_valid',
      sql`${t.bridgeCacheTtl} IN (${sql.raw(TIER_BRIDGE_CACHE_TTLS.map((v) => `'${v}'`).join(', '))})`,
    ),
    // Like the bridge switch: the catch-all default tier never takes the one-hour policy.
    check(
      'tier_default_never_cache_ttl',
      sql`${t.key} <> ${sql.raw(`'${DEFAULT_TIER_KEY}'`)} OR ${t.bridgeCacheTtl} = 'keep'`,
    ),
  ],
);

/** Ordered tier↔model chain. `position` is NOT NULL — PostgreSQL CHECKs pass
 * NULL and uniques admit multiple NULLs, so nullability would void the §7.4
 * five-models-per-tier cap this table enforces. */
export const routingEntries = pgTable(
  'routing_entry',
  {
    id: id(),
    tierId: text('tier_id')
      .notNull()
      .references(() => tiers.id, { onDelete: 'cascade' }),
    modelId: text('model_id')
      .notNull()
      .references(() => models.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    // Which execution mode this entry is reserved for (add-batch-mode-routing).
    // `any` carries no restriction and is what every entry predating the column
    // is: a synchronous walk may use it and a batch may resolve to it. `batch`
    // RESERVES the entry — a synchronous walk excludes it before position 0
    // (`fallback-routing`), and a batch prefers it (`batch-inference`). NOT NULL
    // with a default so the migration needs no backfill and no row can present a
    // fourth state to the resolver.
    mode: text('mode').default('any').notNull(),
  },
  (t) => [
    uniqueIndex('routing_entry_tier_position_unique').on(t.tierId, t.position),
    index('routing_entry_tier_idx').on(t.tierId),
    check('routing_entry_position_range', sql`${t.position} BETWEEN 0 AND 4`),
    // The taxonomy is closed at the database, so widening it is a deliberate
    // migration rather than an accident of an application write.
    check('routing_entry_mode_valid', sql`${t.mode} IN ('any', 'batch')`),
  ],
);

export const routingRules = pgTable(
  'routing_rule',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    matchType: text('match_type').notNull(), // header | default | auto_high | auto_low | auto_workload
    headerName: text('header_name').default('x-polyrouter-tier').notNull(),
    headerValue: text('header_value'),
    // The ONE workload class an `auto_workload` rule binds (add-workload-routing
    // D1): required on that match type, forbidden on every other; never `none`.
    workloadClass: text('workload_class'), // claim class (auto_workload) or band SCOPE (auto_high/auto_low)
    target: text('target').notNull(),
    priority: integer('priority').default(0).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('routing_rule_owner_idx').on(t.ownerUserId),
    // The class/match-type SCOPE rule is a store guarantee, not a convention
    // (add-workload-scoped-bands replaces W-2's pairing): an `auto_workload`
    // rule REQUIRES a class (the claim), a band rule (`auto_high`/`auto_low`)
    // MAY carry one (a scope — that band target applies only to requests of
    // the class), and `header`/`default` never carry one. Explicit three-way
    // predicate so `(auto_workload, NULL)` cannot slip through a NULL branch.
    check(
      'routing_rule_workload_class_scope',
      sql`(${t.matchType} = 'auto_workload' AND ${t.workloadClass} IS NOT NULL) OR ${t.matchType} IN ('auto_high', 'auto_low') OR (${t.matchType} NOT IN ('auto_workload', 'auto_high', 'auto_low') AND ${t.workloadClass} IS NULL)`,
    ),
    check(
      'routing_rule_workload_class_valid',
      sql`${t.workloadClass} IS NULL OR ${t.workloadClass} IN ('code', 'research', 'vision', 'structured', 'writing')`,
    ),
    check(
      'routing_rule_workload_no_header_value',
      sql`${t.matchType} <> 'auto_workload' OR ${t.headerValue} IS NULL`,
    ),
  ],
);

/** Global (non-tenant) effective-dated pricing/capability catalog (#8, §7.7).
 * Append-only + monotonic: a price change is a new `valid_from` row, never an
 * update — cost is immutable (invariant 4). Keyed by a provider-namespaced
 * `model_key` (`"<litellm_provider>:<model>"`) so a reseller's `gpt-4o` can't
 * inherit OpenAI's price. USD per 1M tokens (single-currency invariant). */
export const modelPrices = pgTable(
  'model_price',
  {
    id: id(),
    modelKey: text('model_key').notNull(),
    inputPricePer1m: doublePrecision('input_price_per_1m').notNull(),
    outputPricePer1m: doublePrecision('output_price_per_1m').notNull(),
    cacheReadPricePer1m: doublePrecision('cache_read_price_per_1m'),
    cacheWritePricePer1m: doublePrecision('cache_write_price_per_1m'),
    contextWindow: integer('context_window'),
    // Output cap (add-output-cap-guardrails): null = unknown, never 0.
    maxOutputTokens: integer('max_output_tokens'),
    // Capability flags are TRI-STATE (honest-model-capabilities): true = the source
    // asserts support, false = the source asserts its absence, null = UNKNOWN, no
    // source has said. The same three-valued meaning `max_output_tokens` above
    // already carries. A non-nullable flag cannot express the third state and so
    // reports every unannotated model as *known to lack* the capability — an
    // assertion no source ever made, which is exactly how `/v1/models` came to
    // advertise `supports_tools: false` for every model in existence. Null is what
    // an omitting source writes; it is never coerced to false between the parser
    // and this column (the coercion used to live in `toInput`/`unchanged`).
    supportsTools: boolean('supports_tools'),
    supportsVision: boolean('supports_vision'),
    supportsReasoning: boolean('supports_reasoning'),
    isFree: boolean('is_free').default(false).notNull(),
    // Asynchronous batch-tier rates (add-batch-inference): USD per 1M, present
    // TOGETHER or absent together (a half rate is never stored), null = batch
    // rate unknown — never "free". Participates in change detection like a cap.
    batchInputPricePer1m: doublePrecision('batch_input_price_per_1m'),
    batchOutputPricePer1m: doublePrecision('batch_output_price_per_1m'),
    // Cache-write rates beyond the default TTL, and batch-tier cache rates
    // (add-batch-cache-pricing): USD per 1M, nullable, null = unknown — never "free"
    // and the catalog never holds a value derived from a multiplier (the one exception, the
    // Anthropic batch 1-hour write rate of the documented rule, is computed in price
    // resolution and never stored here, add-bridge-cache-policy).
    // `cache_write_price_per_1m` keeps meaning
    // the provider's DEFAULT-TTL write rate (5 minutes for Anthropic); the 1-hour
    // write rate is its own column. The three `batch_cache_*` rates exist only
    // beside the batch pair (CHECK below), and each is its own row's figure — a
    // batch snapshot never borrows one from the synchronous rates or another row.
    cacheWrite1hPricePer1m: doublePrecision('cache_write_1h_price_per_1m'),
    batchCacheReadPricePer1m: doublePrecision('batch_cache_read_price_per_1m'),
    batchCacheWritePricePer1m: doublePrecision('batch_cache_write_price_per_1m'),
    batchCacheWrite1hPricePer1m: doublePrecision('batch_cache_write_1h_price_per_1m'),
    // bundled | refresh | manual. A plain text column with NO CHECK, so it would accept any value;
    // the resolver's other labels (`included`, `provider`, `model`, `local`, `native_family`,
    // `listed`) are never stored here: they describe how a price was reached, not a catalog row
    // (stop-pricing-subscriptions D1: the two plan labels are synthesized, never a catalog row).
    source: text('source').notNull(),
    validFrom: timestamp('valid_from', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('model_price_key_valid_from_unique').on(t.modelKey, t.validFrom),
    check(
      'model_price_batch_pair',
      sql`(${t.batchInputPricePer1m} IS NULL) = (${t.batchOutputPricePer1m} IS NULL)`,
    ),
    check(
      'model_price_batch_nonneg',
      sql`(${t.batchInputPricePer1m} IS NULL OR ${t.batchInputPricePer1m} >= 0)
        AND (${t.batchOutputPricePer1m} IS NULL OR ${t.batchOutputPricePer1m} >= 0)`,
    ),
    check(
      'model_price_cache_rates_nonneg',
      sql`(${t.cacheWrite1hPricePer1m} IS NULL OR ${t.cacheWrite1hPricePer1m} >= 0)
        AND (${t.batchCacheReadPricePer1m} IS NULL OR ${t.batchCacheReadPricePer1m} >= 0)
        AND (${t.batchCacheWritePricePer1m} IS NULL OR ${t.batchCacheWritePricePer1m} >= 0)
        AND (${t.batchCacheWrite1hPricePer1m} IS NULL OR ${t.batchCacheWrite1hPricePer1m} >= 0)`,
    ),
    check(
      'model_price_batch_cache_requires_pair',
      sql`${t.batchInputPricePer1m} IS NOT NULL
        OR (${t.batchCacheReadPricePer1m} IS NULL
          AND ${t.batchCacheWritePricePer1m} IS NULL
          AND ${t.batchCacheWrite1hPricePer1m} IS NULL)`,
    ),
    check(
      'model_price_max_output_positive',
      sql`${t.maxOutputTokens} IS NULL OR ${t.maxOutputTokens} > 0`,
    ),
    check(
      'model_price_nonneg',
      sql`${t.inputPricePer1m} >= 0 AND ${t.outputPricePer1m} >= 0
        AND (${t.cacheReadPricePer1m} IS NULL OR ${t.cacheReadPricePer1m} >= 0)
        AND (${t.cacheWritePricePer1m} IS NULL OR ${t.cacheWritePricePer1m} >= 0)`,
    ),
    check(
      'model_price_free_zero',
      sql`NOT ${t.isFree} OR (${t.inputPricePer1m} = 0 AND ${t.outputPricePer1m} = 0)`,
    ),
  ],
);

/** Immutable per-request metadata + cost record (#11, spec §5/§7.5/§7.7;
 * invariant 4). `agent_id`/`provider_id`/`model_id` are DENORMALIZED plain ids
 * (NOT foreign keys): an append-only audit row must survive — and not fail to
 * insert on — a concurrent provider/model/agent deletion, and keep the historical
 * id. Unit prices are SNAPSHOTTED here and cost is computed once at request time
 * (never recomputed); `cost`/snapshots are null when the price is unknown. Token
 * counts are UNCACHED input + output, with cache tokens separate. USD-only. No
 * prompt/response bodies (invariant 8). */
export const requestLogs = pgTable(
  'request_log',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    agentId: text('agent_id'),
    providerId: text('provider_id'),
    modelId: text('model_id'),
    tierAssigned: text('tier_assigned'),
    decisionLayer: text('decision_layer').notNull(),
    routingReason: text('routing_reason').notNull(),
    // The header that CHOSE the route (add-routing-header-visibility): set only
    // on decision_layer='header' rows. x-polyrouter-tier records name + the
    // matched OWNED value — the tier key on a direct lookup, or the remap rule's
    // header_value (the tier-ask category) on a remap (record-tier-header-value).
    // A rule on any OTHER header records its normalized name with a NULL value (a
    // configured header_value there can itself be a credential — never persisted).
    // Null = other layers or rows predating the columns.
    routingHeaderName: text('routing_header_name'),
    routingHeaderValue: text('routing_header_value'),
    // The client's own label from `x-polyrouter-tag` (add-request-id-echo-and-tag); null when
    // absent or invalid. No CHECK: the rows are written in async batches, where one refused
    // value would fail its whole insert group; admission and the writer hold the grammar.
    // No index: it is only ever filtered inside an owner-scoped, range-bounded listing.
    clientTag: text('client_tag'),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    cacheReadTokens: integer('cache_read_tokens'),
    cacheWriteTokens: integer('cache_write_tokens'),
    // The part of `cache_write_tokens` written at the 1-hour TTL, and its snapshotted
    // rate (add-batch-cache-pricing). Null = no split reported / predates the column;
    // the writer clamps it to `cache_write_tokens`, which is why no CHECK guards it
    // (a CHECK here could poison the async writer's batch insert).
    cacheWrite1hTokens: integer('cache_write_1h_tokens'),
    inputPriceSnapshot: doublePrecision('input_price_snapshot'),
    outputPriceSnapshot: doublePrecision('output_price_snapshot'),
    cacheReadPriceSnapshot: doublePrecision('cache_read_price_snapshot'),
    cacheWritePriceSnapshot: doublePrecision('cache_write_price_snapshot'),
    cacheWrite1hPriceSnapshot: doublePrecision('cache_write_1h_price_snapshot'),
    // The provenance of `cache_write_1h_price_snapshot` (add-bridge-cache-policy): the basis and
    // the documenting page of a rate computed by a provider's documented rule, copied verbatim
    // from the job. NULL = that rate is sourced, or absent. No CHECK, as above.
    cacheWrite1hBasis: text('cache_write_1h_basis'),
    cacheWrite1hBasisUrl: text('cache_write_1h_basis_url'),
    priceVersionId: text('price_version_id'),
    // Snapshot provenance verbatim, one of the resolver's nine labels (`PRICE_SOURCES`):
    // model|local|bundled|refresh|manual|native_family|listed|included|provider; null = unknown
    // price or predates the column. 'native_family' and 'listed' are the estimate markers.
    // `included` (stop-pricing-subscriptions) marks plan traffic, a `subscription` kind or a
    // flat-rate `custom` provider: a KNOWN zero against zero snapshots, never an estimate;
    // `provider` marks a `custom` provider the owner billed `free`, its own labelled zero. NO
    // CHECK here (nor on `request_attempt` or `model_price`), so neither label needed a migration;
    // `batch_job`'s two source CHECKs deliberately admit neither.
    priceSource: text('price_source'),
    // Which pricing rule the snapshot came from (add-batch-inference): 'sync' —
    // resolved when the request completed — or 'batch' — the job's submit-time
    // snapshot copied verbatim at settlement. Null = predates the column, read as
    // 'sync'. A synchronous rate is never used for a batch item, nor the reverse.
    priceMode: text('price_mode'),
    // Batch membership (add-batch-inference): the job this item settled under.
    // Plain text, NO foreign key — an item's ledger row outlives its job, and the
    // job carries the `custom_id` mapping only through its results stream (never a
    // column here). Indexed for the listing's `batchId` filter and the live band's
    // targeted existence read. Null = a synchronous request.
    batchId: text('batch_id'),
    // The SERVING provider's kind, snapshotted immutably (split-subscription-spend).
    // Decides whether this row's cost is money owed (`api_key`/`custom`/`local` → cash)
    // or traffic already paid for at a flat rate (`subscription` → the subscription
    // component, excluded from reported spend). A subscription row recorded since
    // stop-pricing-subscriptions is cost 0 (`price_source = 'included'`); only rows recorded
    // BEFORE that change carry a recorded API-equivalent value in that component.
    // NULL = unknown, i.e. predates this column.
    //
    // Do NOT "simplify" this by joining `providers`: `provider_id` above is denormalized
    // with no FK, the provider may be deleted, and `kind` is mutable — a join would let
    // today's configuration reclassify a past request's billing character, which is the
    // same rewrite-history failure cost immutability exists to prevent (invariant 4).
    // Divergence from the current providers row IS the historical record.
    providerKind: text('provider_kind'),
    usageEstimated: boolean('usage_estimated').default(false).notNull(),
    cost: doublePrecision('cost'),
    // The not-billed marker (zero-cost-unbilled-errors): `false` = a pre-commit
    // error/cancel whose every attempt was never sent or provider-rejected, so no
    // provider ran it — `cost` is then a KNOWN 0 (not null = unknown) while the token
    // estimate, `usage_estimated` and the price snapshot stay as evidence. `true` =
    // billed as recorded. NULL = the row predates the column (never backfilled) and
    // reads as billed as recorded, which is also what an older app version writes
    // after a rollback. Every row written by this version carries true or false.
    billed: boolean('billed'),
    durationMs: integer('duration_ms').notNull(),
    status: text('status').notNull(), // success | error (fallback/escalated: #12/#13)
    // L1 decision telemetry (add-auto-decision-telemetry): the verdict of the
    // structural layer when it EVALUATED the request — band high|low|ambiguous,
    // the final adjusted score, and the band's provenance threshold|declared.
    // Null = not evaluated (non-auto, disabled, degradation) or pre-capture.
    structuralBand: text('structural_band'),
    structuralScore: doublePrecision('structural_score'),
    structuralBandSource: text('structural_band_source'),
    // L2 decision telemetry (add-semantic-routing): the semantic verdict when
    // Layer 2 EVALUATED the request — band, 4-decimal score in [-2,2], the
    // active classification source, and the opaque provenance digest. ALL
    // FOUR travel together (CHECK below); null = not evaluated / pre-capture.
    semanticBand: text('semantic_band'),
    semanticScore: doublePrecision('semantic_score'),
    semanticSource: text('semantic_source'),
    semanticRevision: text('semantic_revision'),
    // Workload telemetry (add-workload-telemetry): the workload verdict when the
    // classifier EVALUATED the request — class (taxonomy ∪ 'none'), confidence
    // in [0,1], the producing source (structural|semantic), and the taxonomy +
    // classifier + threshold revision stamp. ALL FOUR travel together (CHECK
    // below); the structural source never carries a reserved class; null =
    // not evaluated / pre-capture (unknown-not-wrong, never backfilled).
    workloadClass: text('workload_class'),
    workloadScore: doublePrecision('workload_score'),
    workloadSource: text('workload_source'),
    workloadRevision: text('workload_revision'),
    // Terminal provider-error detail (add-request-error-detail): set ONLY on
    // status='error' rows; null for non-error rows and rows predating capture
    // (unknown-not-wrong, never backfilled). `error_message` is the factory-
    // sanitized provider-verbatim text (≤300); `error_request_id` allowlisted.
    errorKind: text('error_kind'),
    errorStatus: integer('error_status'),
    errorMessage: text('error_message'),
    errorRequestId: text('error_request_id'),
    // fix-bad-request-dead-end: the provider's retained classification values for the
    // TERMINAL error. `jsonb` (an array of strings) so a marker is queryable by
    // containment rather than by substring-matching a delimited blob. Null for
    // non-error rows and for rows predating capture — never backfilled.
    errorMarkers: jsonb('error_markers').$type<string[]>(),
    // Per-attempt failure metadata (add-fallback-attempt-detail): the pre-commit
    // walked failure/skip trail across every executed leg, set on `error`,
    // `fallback` and `cancelled` rows (a cancel keeps the members walked before the
    // client left; the member in flight did not fail, so `route_legs` names it —
    // record-route-legs) and on an escalated `success` row (keep-cheap-leg-attempt-
    // trail); null on a `success` that did not escalate, on a walk that recorded no
    // entry, and on rows predating the column or the cancelled rule
    // (unknown-not-wrong, never backfilled). Structure only — the entry shape admits
    // no free-text field (invariant 8).
    attemptFailures: jsonb('attempt_failures').$type<AttemptFailureEntry[]>(),
    // The route record (record-route-legs design D1/D6): one entry per executed walk
    // leg — how and when it ended, the member that stopped it, and its deferrals and
    // clamps. Set on every row a proxy chain walk settled, whatever its status; null on
    // batch rows, rows no walk produced and rows predating the column (never
    // backfilled). No default, CHECK or index: the writer sanitizes it so it can never
    // fail an insert. Structure only (invariant 8).
    routeLegs: jsonb('route_legs').$type<RouteLeg[]>(),
    thinkingTrace: jsonb('thinking_trace').$type<ThinkingTrace>(),
    finishReason: text('finish_reason'),
    // The commit time (record-commit-time design D3/D4): whole milliseconds from the
    // request's start (the origin of `duration_ms`) to the instant the proxy committed
    // to the member that served the row — its first successful upstream event, read at
    // the commit gate (invariant 3), never a keepalive, the early response commit or a
    // leg's `endedMs`. Clamped to `duration_ms`. Set on every row whose streamed walk
    // committed, whatever its status; null on buffered rows, a replayed cheap answer, a
    // stream that never committed, batch rows and rows predating the column (never
    // backfilled). No default, CHECK or index: the writer keeps it a non-negative integer.
    committedMs: integer('committed_ms'),
    escalated: boolean('escalated').default(false).notNull(),
    qualitySignal: doublePrecision('quality_signal'),
    /** WHY the cascade escalated (add-auto-threshold-calibration):
     * 'quality_gate' = the gate SCORED the cheap answer below threshold;
     * 'cheap_error' = every other pre-commit escalation (retryable failure,
     * timeout, replay-materialization failure after a passing verdict).
     * Null = not escalated or predates the column (never backfilled). */
    escalationSource: text('escalation_source'),
    /** The tenant's calibration_epoch at DECISION time for evaluated rows —
     * the calibrator's freshness stamp (immune to async writer lag). */
    structuralEpoch: integer('structural_epoch'),
    /** WHICH SCOPE's pair decided this row (add-per-agent-calibration):
     * 'tenant' | 'agent', null when unevaluated or predating the column.
     *
     * Load-bearing because the two epoch counters COLLIDE: both default to 0
     * and both advance on their own events, so `structural_epoch = 1` alone is
     * ambiguous between scopes and would admit agent-decided rows into the
     * tenant's pool. `(structural_scope, structural_epoch)` is the key.
     *
     * Stamped at DECISION time and carried through the recorder like the epoch
     * beside it — never derived at flush time, or a row decided before a scope
     * change would be filed under the scope that replaced it.
     *
     * A null scope on an epoch-stamped row reads as TENANT scope in tenant
     * selection (agent pairs did not exist before this column, so the reading
     * is sound) and is NEVER accepted by agent selection. That asymmetry is
     * what lets the migration run without discarding every tenant's evidence
     * window. */
    structuralScope: text('structural_scope'),
    createdAt: createdAt(),
  },
  (t) => [
    index('request_log_created_idx').on(t.createdAt),
    index('request_log_owner_idx').on(t.ownerUserId),
    // Composite (owner, created) for the #16 per-period budget-reconcile scan
    // (a spend sum over one owner's current window) — the owner-only + created-only
    // singles above don't serve that predicate as tightly.
    index('request_log_owner_created_idx').on(t.ownerUserId, t.createdAt),
    index('request_log_agent_idx').on(t.agentId),
    index('request_log_provider_idx').on(t.providerId),
    index('request_log_model_idx').on(t.modelId),
    index('request_log_batch_idx').on(t.batchId),
    check(
      'request_log_tokens_nonneg',
      sql`${t.inputTokens} >= 0 AND ${t.outputTokens} >= 0
        AND (${t.cacheReadTokens} IS NULL OR ${t.cacheReadTokens} >= 0)
        AND (${t.cacheWriteTokens} IS NULL OR ${t.cacheWriteTokens} >= 0)`,
    ),
    // A header VALUE never exists without its NAME (value-requires-name; the
    // name-only state is legitimate — custom rules record no value).
    check(
      'request_log_routing_header_pair',
      sql`${t.routingHeaderValue} IS NULL OR ${t.routingHeaderName} IS NOT NULL`,
    ),
    // `providers.kind` has no CHECK of its own, so constrain it HERE: the spend
    // classification partitions on this value, and an unexpected one would land in no
    // defined component. NULL stays legal — it is the honest "predates the column".
    check(
      'request_log_provider_kind_known',
      sql`${t.providerKind} IS NULL OR ${t.providerKind} IN ('api_key','subscription','custom','local')`,
    ),
    // Provenance is binary and only ever on escalated rows (fail-closed).
    check(
      'request_log_escalation_source_valid',
      sql`${t.escalationSource} IS NULL OR (${t.escalationSource} IN ('quality_gate', 'cheap_error') AND ${t.escalated})`,
    ),
    // Two values or null (add-per-agent-calibration). Deliberately NOT tied to
    // structural_epoch: a null scope beside a stamped epoch is exactly the
    // pre-migration shape that tenant selection must keep reading.
    check(
      'request_log_structural_scope_valid',
      sql`${t.structuralScope} IS NULL OR ${t.structuralScope} IN ('tenant', 'agent')`,
    ),
    // The four semantic columns travel together; band/source are enums-or-
    // null; the score is DB-bounded to the classifier's [-2, 2] range
    // (add-semantic-routing D4).
    check(
      'request_log_semantic_quad',
      sql`(${t.semanticBand} IS NULL) = (${t.semanticScore} IS NULL) AND (${t.semanticBand} IS NULL) = (${t.semanticSource} IS NULL) AND (${t.semanticBand} IS NULL) = (${t.semanticRevision} IS NULL)`,
    ),
    check(
      'request_log_semantic_band_valid',
      sql`${t.semanticBand} IS NULL OR ${t.semanticBand} IN ('high', 'low', 'ambiguous')`,
    ),
    check(
      'request_log_semantic_source_valid',
      sql`${t.semanticSource} IS NULL OR ${t.semanticSource} IN ('bundled', 'learned')`,
    ),
    check(
      'request_log_semantic_score_range',
      sql`${t.semanticScore} IS NULL OR (${t.semanticScore} >= -2 AND ${t.semanticScore} <= 2)`,
    ),
    // The four workload columns travel together (add-workload-telemetry D4);
    // class/source are enums-or-null; the structural source can never carry a
    // reserved (semantic-only) class; the score is DB-bounded to [0, 1].
    check(
      'request_log_workload_quad',
      sql`(${t.workloadClass} IS NULL) = (${t.workloadScore} IS NULL) AND (${t.workloadClass} IS NULL) = (${t.workloadSource} IS NULL) AND (${t.workloadClass} IS NULL) = (${t.workloadRevision} IS NULL)`,
    ),
    check(
      'request_log_workload_class_valid',
      sql`${t.workloadClass} IS NULL OR ${t.workloadClass} IN ('code', 'research', 'vision', 'structured', 'writing', 'none')`,
    ),
    check(
      'request_log_workload_source_valid',
      sql`${t.workloadSource} IS NULL OR ${t.workloadSource} IN ('structural', 'semantic')`,
    ),
    check(
      'request_log_workload_structural_compat',
      sql`${t.workloadSource} IS DISTINCT FROM 'structural' OR ${t.workloadClass} IN ('code', 'vision', 'structured', 'none')`,
    ),
    check(
      'request_log_workload_score_range',
      sql`${t.workloadScore} IS NULL OR (${t.workloadScore} >= 0 AND ${t.workloadScore} <= 1)`,
    ),
    // Batch rows (add-batch-inference): the mode is an enum-or-null, and a
    // batch-priced row always names its job — a batch snapshot without a job would
    // be a cost nobody can trace to a settlement.
    check(
      'request_log_price_mode_valid',
      sql`${t.priceMode} IS NULL OR ${t.priceMode} IN ('sync', 'batch')`,
    ),
    check(
      'request_log_batch_price_mode_compat',
      sql`${t.priceMode} IS DISTINCT FROM 'batch' OR ${t.batchId} IS NOT NULL`,
    ),
    // A not-billed row is a pre-commit error/cancel with a KNOWN zero cost
    // (zero-cost-unbilled-errors D4). `cost IS NOT NULL` is explicit on purpose: a
    // bare `cost = 0` is NULL (not false) for a NULL cost, and a CHECK only rejects
    // false, so the NULL-cost row the spec forbids would slip through. NULL and
    // true `billed` are unconstrained (legacy rows, rollback writers).
    check(
      'request_log_not_billed_consistent',
      sql`${t.billed} IS DISTINCT FROM false OR (${t.cost} IS NOT NULL AND ${t.cost} = 0 AND ${t.status} IN ('error', 'cancelled'))`,
    ),
  ],
);

/** Per-billable-call cost ledger for a request (#14 cascade). `request_log` is
 * the one-per-request served summary; a `request_attempt` row records each
 * ADDITIONAL billable upstream call (the superseded cheap attempt on a cascade
 * escalation) at its own immutable snapshot price (invariant 4). Total request
 * spend = `request_log.cost` + Σ `request_attempt.cost`. Owner-scoped
 * (invariant 5); cascade-deleted with its request. No prompt/response bodies. */
export const requestAttempts = pgTable(
  'request_attempt',
  {
    id: id(),
    requestLogId: text('request_log_id')
      .notNull()
      .references(() => requestLogs.id, { onDelete: 'cascade' }),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    attemptIndex: integer('attempt_index').notNull(),
    tierKey: text('tier_key'),
    providerId: text('provider_id'),
    modelId: text('model_id'),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    cacheReadTokens: integer('cache_read_tokens'),
    cacheWriteTokens: integer('cache_write_tokens'),
    // The part of `cache_write_tokens` written at the 1-hour TTL, and its snapshotted
    // rate (add-batch-cache-pricing). Null = no split reported / predates the column;
    // the writer clamps it to `cache_write_tokens`, which is why no CHECK guards it
    // (a CHECK here could poison the async writer's batch insert).
    cacheWrite1hTokens: integer('cache_write_1h_tokens'),
    inputPriceSnapshot: doublePrecision('input_price_snapshot'),
    outputPriceSnapshot: doublePrecision('output_price_snapshot'),
    cacheReadPriceSnapshot: doublePrecision('cache_read_price_snapshot'),
    cacheWritePriceSnapshot: doublePrecision('cache_write_price_snapshot'),
    cacheWrite1hPriceSnapshot: doublePrecision('cache_write_1h_price_snapshot'),
    // The provenance of the 1-hour rate above, as on `request_log` (add-bridge-cache-policy).
    cacheWrite1hBasis: text('cache_write_1h_basis'),
    cacheWrite1hBasisUrl: text('cache_write_1h_basis_url'),
    priceVersionId: text('price_version_id'),
    // Same provenance on the attempt ledger — an estimate hiding in a superseded
    // attempt must be discoverable (add-native-price-fallback). The same nine labels, `included` and
    // `provider` among them, and no CHECK (stop-pricing-subscriptions): a superseded cascade leg
    // served by a plan provider records the same labelled zero its parent row would.
    priceSource: text('price_source'),
    // Same snapshot on the attempt ledger — a superseded attempt can be served by a
    // provider of a different kind than the one that finally served the request, so each
    // row records its OWN serving provider's kind (split-subscription-spend).
    providerKind: text('provider_kind'),
    usageEstimated: boolean('usage_estimated').default(false).notNull(),
    cost: doublePrecision('cost'),
    status: text('status').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('request_attempt_request_idx').on(t.requestLogId),
    index('request_attempt_owner_idx').on(t.ownerUserId),
    // Composite (owner, created) for the #16 reconcile scan — the attempt ledger
    // otherwise has no `created_at` index, so a per-period owner spend sum would
    // seq-scan the ledger.
    index('request_attempt_owner_created_idx').on(t.ownerUserId, t.createdAt),
    check(
      'request_attempt_tokens_nonneg',
      sql`${t.inputTokens} >= 0 AND ${t.outputTokens} >= 0
        AND (${t.cacheReadTokens} IS NULL OR ${t.cacheReadTokens} >= 0)
        AND (${t.cacheWriteTokens} IS NULL OR ${t.cacheWriteTokens} >= 0)`,
    ),
    check(
      'request_attempt_provider_kind_known',
      sql`${t.providerKind} IS NULL OR ${t.providerKind} IN ('api_key','subscription','custom','local')`,
    ),
  ],
);

/** Owner-scoped notification channels (#15a, spec §5/§10.1). `encryptedConfig`
 * holds the whole kind-specific config (SMTP host/port/creds or Apprise URLs)
 * AES-GCM at rest (invariant 8); never a plaintext credential. `eventsSubscribed`
 * is a CSV of event types. The delivery layer (queue/worker) lives in the
 * control plane. */
export const notificationChannels = pgTable(
  'notification_channel',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    name: text('name').notNull(),
    kind: text('kind').notNull(), // smtp | apprise
    enabled: boolean('enabled').default(true).notNull(),
    encryptedConfig: text('encrypted_config').notNull(),
    eventsSubscribed: text('events_subscribed').notNull(),
    lastTestAt: timestamp('last_test_at', { withTimezone: true }),
    lastTestStatus: text('last_test_status'),
    createdAt: createdAt(),
  },
  (t) => [index('notification_channel_owner_idx').on(t.ownerUserId)],
);

/** Owner-scoped spend budget (#16, spec §5 Limit / §10). Table name `budget`
 * avoids the `limit` SQL keyword. `scope='global'` meters all of the owner's
 * spend; `scope='agent'` meters one agent (its `agent_id`, denormalized — not an
 * FK, so a deleted agent leaves the budget inert, not a cascade). `window` is a
 * UTC calendar period (day/week/month) that resets at the boundary; `action`
 * `alert` emits a notification, `block` rejects new requests in the proxy path.
 * `amount` is a USD threshold (≤ 1e9 so `round(amount×1e6)` stays a safe
 * integer). `notify_channel_ids` is a CSV of the channels an alert/block targets
 * (empty = all subscribed). The Redis spend counter is reconciled from the
 * request-log ledgers, never a column here (invariant 4/10). */
export const budgets = pgTable(
  'budget',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    name: text('name').notNull(),
    scope: text('scope').notNull(), // global | agent
    agentId: text('agent_id'), // set iff scope='agent'
    window: text('window').notNull(), // day | week | month
    action: text('action').notNull(), // alert | block
    // What this budget meters (split-subscription-spend). `cash` counts money owed
    // (the cash + unknown components); `notional` additionally counts the subscription
    // component, which now holds only the recorded API-equivalent value of rows recorded
    // BEFORE subscriptions stopped being priced (stop-pricing-subscriptions: a plan row
    // recorded since is cost 0 and adds nothing, so `notional` meters what `cash` meters
    // for new traffic).
    // `notional` is DEPRECATED. Every budget on it is converted to `cash` at boot, after its
    // current period's cash counter is seeded (the control plane's NotionalBudgetConversion),
    // and the API stores a write that carries it as `cash`. The enum value, this column and its
    // DEFAULT stay unchanged so a rollback to the previous image and any old client remain
    // valid (the column default is the backfill that once preserved existing budgets'
    // enforcement, and no new budget is ever written onto it: the application writes `cash`).
    meteringBasis: text('metering_basis').default('notional').notNull(),
    amount: doublePrecision('amount').notNull(), // USD threshold
    notifyChannelIds: text('notify_channel_ids').default('').notNull(), // csv
    enabled: boolean('enabled').default(true).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('budget_owner_idx').on(t.ownerUserId),
    check('budget_amount_range', sql`${t.amount} > 0 AND ${t.amount} <= 1000000000`),
    check('budget_scope_valid', sql`${t.scope} IN ('global', 'agent')`),
    check('budget_window_valid', sql`${t.window} IN ('day', 'week', 'month')`),
    check('budget_action_valid', sql`${t.action} IN ('alert', 'block')`),
    check('budget_metering_basis_valid', sql`${t.meteringBasis} IN ('cash', 'notional')`),
    // An agent budget has an agent; a global budget has none.
    check('budget_agent_iff_scope', sql`(${t.scope} = 'agent') = (${t.agentId} IS NOT NULL)`),
  ],
);

/** Per-tenant automatic-routing layer preferences (#20, spec §9). One row per
 * owner (unique) — the tenant's structural/cascade on/off PREFERENCE. Absent =
 * inherit the instance capability (`ROUTING_AUTO_LAYERS`). The proxy reads it on
 * the auto→default path; effective = capability AND (preference, default on).
 * The check backstops the write-time "cascade implies structural" normalization. */
export const routingSettings = pgTable(
  'routing_settings',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    structuralEnabled: boolean('structural_enabled').notNull(),
    cascadeEnabled: boolean('cascade_enabled').notNull(),
    /** L2 preference (add-semantic-routing). Backfilled from structural at
     * migration (a full opt-out stays a full opt-out); semantic⇒structural
     * is DB-checked; PUT normalization is atomic in the upsert. */
    semanticEnabled: boolean('semantic_enabled').default(true).notNull(),
    /** L2 learning preference (add-semantic-learning; default OFF, opt-in).
     * `learning ⇒ semantic ⇒ structural` (DB-checked). The REVOCATION epoch
     * bumps only on revert/config change (invalidates all older learned
     * state); the ACTIVE generation bumps on each successful sweep apply
     * (versions the readable state) — the two are distinct (clink r1 High-3). */
    semanticLearningEnabled: boolean('semantic_learning_enabled').default(false).notNull(),
    semanticLearningEpoch: integer('semantic_learning_epoch').default(0).notNull(),
    semanticLearningGeneration: integer('semantic_learning_generation').default(0).notNull(),
    /** Threshold calibration (add-auto-threshold-calibration). The enabled
     * flag gates the calibrator's MOVES only; a stored pair applies while
     * anchor- and rail-valid regardless (disable = stop moving, keep values).
     * The anchor is the instance defaults the pair was calibrated against —
     * a mismatch inerts the pair until the hygiene pass rebases it. The
     * epoch bumps on EVERY threshold event; evaluated request rows stamp it
     * (decision-time freshness for calibration evidence). */
    calibrationEnabled: boolean('calibration_enabled').default(false).notNull(),
    calibratedHigh: doublePrecision('calibrated_high'),
    calibratedLow: doublePrecision('calibrated_low'),
    calibratedAnchorHigh: doublePrecision('calibrated_anchor_high'),
    calibratedAnchorLow: doublePrecision('calibrated_anchor_low'),
    calibrationEpoch: integer('calibration_epoch').default(0).notNull(),
    /** Tenant MEMBERSHIP generation (add-per-agent-calibration, Decision 7).
     * Advances whenever an agent of this tenant gains or loses its own pair,
     * which is what changes the tenant's own evidence population. Both scopes
     * CAS it: a tenant calibration write fails if membership moved under the
     * evidence it read, and an agent write bumps it while CASing the tenant
     * pair its anchor came from. Without it, a sweep in flight can commit a
     * tenant move computed from a now-promoted agent's rows and demote that
     * agent one sweep after it earned its pair. */
    membershipGeneration: integer('membership_generation').default(0).notNull(),
    /** The sticky hold's tenant switch (add-sticky-auto-routing; default OFF, opt-in). No CHECK
     * ties it to `structural_enabled`: the upsert normalizes that, so a build rolled back to
     * before this column can still turn structural off. */
    stickyEnabled: boolean('sticky_enabled').default(false).notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('routing_settings_owner_unique').on(t.ownerUserId),
    check(
      'routing_settings_cascade_implies_structural',
      sql`NOT ${t.cascadeEnabled} OR ${t.structuralEnabled}`,
    ),
    check(
      'routing_settings_semantic_implies_structural',
      sql`NOT ${t.semanticEnabled} OR ${t.structuralEnabled}`,
    ),
    check(
      'routing_settings_learning_implies_semantic',
      sql`NOT ${t.semanticLearningEnabled} OR ${t.semanticEnabled}`,
    ),
    // The four calibrated_* columns travel together (all null or all set).
    check(
      'routing_settings_calibration_quad',
      sql`(${t.calibratedHigh} IS NULL) = (${t.calibratedLow} IS NULL) AND (${t.calibratedHigh} IS NULL) = (${t.calibratedAnchorHigh} IS NULL) AND (${t.calibratedHigh} IS NULL) = (${t.calibratedAnchorLow} IS NULL)`,
    ),
    check(
      'routing_settings_calibration_range',
      sql`${t.calibratedHigh} IS NULL OR (${t.calibratedLow} >= 0 AND ${t.calibratedHigh} <= 1 AND ${t.calibratedLow} < ${t.calibratedHigh})`,
    ),
  ],
);

/** Owner-scoped body-capture settings singleton (add-body-capture, invariant 8's
 * opt-in door). A MISSING row ≡ mode 'off' (fail-closed); a malformed row reads
 * as 'off'. `capture_epoch` is the deletion-revocation counter: purge-all /
 * disable-with-purge bump it under the row's FOR UPDATE lock — the writer's
 * guarded insert re-reads it post-lock and discards stale drafts. `retention_days`
 * null = infinite, reachable only through the explicit keep-forever choice. */
export const bodyCaptureSettings = pgTable(
  'body_capture_settings',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    mode: text('mode').default('off').notNull(),
    retentionDays: integer('retention_days').default(30),
    captureEpoch: integer('capture_epoch').default(0).notNull(),
    droppedCount: integer('dropped_count').default(0).notNull(),
    lastPurgeAt: timestamp('last_purge_at', { withTimezone: true }),
    lastPurgeCount: integer('last_purge_count').default(0).notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('body_capture_settings_owner_unique').on(t.ownerUserId),
    check('body_capture_mode_valid', sql`${t.mode} IN ('off', 'errors_only', 'all')`),
    check(
      'body_capture_retention_valid',
      sql`${t.retentionDays} IS NULL OR (${t.retentionDays} >= 1 AND ${t.retentionDays} <= 3650)`,
    ),
    check(
      'body_capture_counters_nonneg',
      sql`${t.captureEpoch} >= 0 AND ${t.droppedCount} >= 0 AND ${t.lastPurgeCount} >= 0`,
    ),
  ],
);

/** Captured prompt/response bodies (add-body-capture) — CIPHERTEXT ONLY
 * (encryptSecret output; plaintext never touches the table or logs). Deletable
 * operational data, NOT audit: FK CASCADE with the request row. `bytes` is the
 * pre-encryption plaintext size; `truncated` = stopped at the cap; `partial` =
 * assembly ended early (cancel / post-commit error). */
export const requestBodies = pgTable(
  'request_body',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    requestLogId: text('request_log_id')
      .notNull()
      .references(() => requestLogs.id, { onDelete: 'cascade' }),
    direction: text('direction').notNull(),
    contentEncrypted: text('content_encrypted').notNull(),
    bytes: integer('bytes').notNull(),
    truncated: boolean('truncated').default(false).notNull(),
    partial: boolean('partial').default(false).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('request_body_request_direction_unique').on(t.requestLogId, t.direction),
    index('request_body_owner_created_idx').on(t.ownerUserId, t.createdAt),
    check('request_body_direction_valid', sql`${t.direction} IN ('request', 'response')`),
    check('request_body_bytes_nonneg', sql`${t.bytes} >= 0`),
  ],
);

/** Per-request deletion tombstone (add-body-capture): the guarded insert checks
 * it under the owner lock, so a queued/retrying/timed-out write can never
 * resurrect deleted bodies. Retained for the PARENT ROW'S lifetime (FK CASCADE)
 * — provably outlives every writer path; never age-GC'd. */
export const requestBodyTombstones = pgTable(
  'request_body_tombstone',
  {
    requestLogId: text('request_log_id')
      .primaryKey()
      .references(() => requestLogs.id, { onDelete: 'cascade' }),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    createdAt: createdAt(),
  },
  (t) => [index('request_body_tombstone_owner_idx').on(t.ownerUserId)],
);

/** Append-only refresh-run ledger (add-pricing-refresh-ui): one row per
 * COMPLETED refresh-endpoint/scheduler apply, inserted ATOMICALLY with the
 * version apply inside the pricing advisory-lock transaction. Instance-global
 * (no owner — the catalog is shared); `kind` is the endpoint's full source
 * vocabulary; boot seeding records nothing. `lastRefresh` status derives from
 * the newest `litellm`-kind row. */
export const pricingRefreshRuns = pgTable(
  'pricing_refresh_run',
  {
    id: id(),
    kind: text('kind').notNull(),
    added: integer('added').notNull(),
    skipped: integer('skipped').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('pricing_refresh_run_kind_created_idx').on(t.kind, t.createdAt),
    check('pricing_refresh_run_kind_valid', sql`${t.kind} IN ('litellm', 'body', 'bundled')`),
    check('pricing_refresh_run_counts_nonneg', sql`${t.added} >= 0 AND ${t.skipped} >= 0`),
  ],
);

/** Append-only threshold-calibration audit (add-auto-threshold-calibration).
 * old/new are the FULL numeric effective pairs before/after the event (never
 * null-as-instance); anchor_* is the anchor governing AFTER the event. The
 * reason is a numbers-only serialization (invariant 8). */
export const thresholdCalibrationEvents = pgTable(
  'threshold_calibration_event',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    trigger: text('trigger').notNull(),
    oldHigh: doublePrecision('old_high').notNull(),
    oldLow: doublePrecision('old_low').notNull(),
    newHigh: doublePrecision('new_high').notNull(),
    newLow: doublePrecision('new_low').notNull(),
    anchorHigh: doublePrecision('anchor_high').notNull(),
    anchorLow: doublePrecision('anchor_low').notNull(),
    windowFrom: timestamp('window_from', { withTimezone: true }),
    windowTo: timestamp('window_to', { withTimezone: true }),
    edge: text('edge'),
    edgeSamples: integer('edge_samples'),
    edgeFailures: integer('edge_failures'),
    reason: text('reason').notNull(),
    /** Within-transaction apply order (r3-Med-5): a two-edge move's events
     * share one transaction timestamp — the ordinal is the deterministic
     * secondary sort so the high→low chain always replays in order. */
    ordinal: integer('ordinal').default(0).notNull(),
    /** The agent this event concerns (add-per-agent-calibration); null = a
     * TENANT-scope event, which is every event written before this column.
     * Deliberately NO foreign key: the audit is append-only and must survive
     * the agent being deleted — a retained event naming a vanished agent is
     * the honest record, and a cascade would silently erase the history of a
     * threshold that really did move. The per-edge cooldown reads this, so a
     * per-agent move never consumes another scope's cooldown. */
    agentId: text('agent_id'),
    createdAt: createdAt(),
  },
  (t) => [
    index('threshold_calibration_event_owner_created_idx').on(t.ownerUserId, t.createdAt),
    check(
      'threshold_calibration_event_trigger_valid',
      sql`${t.trigger} IN ('calibrator', 'revert', 'rebase')`,
    ),
    check(
      'threshold_calibration_event_edge_valid',
      sql`${t.edge} IS NULL OR ${t.edge} IN ('high', 'low')`,
    ),
  ],
);

/**
 * Semantic-learning sweep audit (add-semantic-learning D8/D9). SCALARS ONLY —
 * by construction NO vector column exists anywhere in the schema (invariant 8);
 * learned centroids live exclusively in Redis. `occurrence_id` is the
 * deterministic idempotency key (`ownerUserId:sweepDay`), globally unique so a
 * crash-retried occurrence appends exactly one row. `trigger`: `apply` advances
 * the generation and refreshes freshness; `discard_revision` records a
 * stale-revision discard (no generation bump, no refresh — D9); `revert` records
 * a user revocation. Drift/similarity are cosine scalars in [0, 2]; `reason` is a
 * numbers-only serialization (never a vector, never a prompt).
 */
export const semanticLearningEvents = pgTable(
  'semantic_learning_event',
  {
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    occurrenceId: text('occurrence_id').notNull(),
    trigger: text('trigger').notNull(),
    epoch: integer('epoch').notNull(),
    generation: integer('generation').notNull(),
    highSamples: integer('high_samples').default(0).notNull(),
    lowSamples: integer('low_samples').default(0).notNull(),
    highDrift: doublePrecision('high_drift'),
    lowDrift: doublePrecision('low_drift'),
    highSimilarity: doublePrecision('high_similarity'),
    lowSimilarity: doublePrecision('low_similarity'),
    reason: text('reason').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('semantic_learning_event_occurrence_unique').on(t.occurrenceId),
    index('semantic_learning_event_owner_created_idx').on(t.ownerUserId, t.createdAt),
    check(
      'semantic_learning_event_trigger_valid',
      sql`${t.trigger} IN ('apply', 'discard_revision', 'revert')`,
    ),
    check(
      'semantic_learning_event_counts_nonneg',
      sql`${t.highSamples} >= 0 AND ${t.lowSamples} >= 0`,
    ),
    check(
      'semantic_learning_event_drift_finite',
      sql`(${t.highDrift} IS NULL OR (${t.highDrift} >= 0 AND ${t.highDrift} <= 2)) AND (${t.lowDrift} IS NULL OR (${t.lowDrift} >= 0 AND ${t.lowDrift} <= 2))`,
    ),
  ],
);

/** Asynchronous batch jobs (add-batch-inference): the METADATA of a job polyrouter
 * brokered to an upstream batch API. Owned like every owned table (cascade with
 * the owner); `agent_id`/`provider_id`/`model_id`/`tier_assigned` are DENORMALIZED
 * plain ids with no FK — history survives config deletion, the request_log
 * precedent. The shape admits no free-text field: no item body, no result body,
 * and no client-authored `custom_id` (invariant 8). A job maps to its items only
 * through the results stream; each settled item's ledger row names the job
 * (`request_log.batch_id`). Every column past the identity/route block is
 * SYSTEM-owned: written by the submit path, the poller, and settlement — never
 * from caller input. */
export const batchJobs = pgTable(
  'batch_job',
  {
    // Pre-allocated by the submit path: it doubles as the upstream idempotency key,
    // so the row must exist under this id BEFORE the upstream create (D6).
    id: id(),
    ownerUserId: owned.ownerUserId(),
    orgId: owned.orgId(),
    agentId: text('agent_id').notNull(),
    providerId: text('provider_id').notNull(),
    modelId: text('model_id').notNull(),
    tierAssigned: text('tier_assigned'),
    // Null until the upstream create returns (or until reconciliation adopts it).
    upstreamBatchId: text('upstream_batch_id'),
    // The caller's item shape (`/v1/chat/completions` | `/v1/messages`) and the
    // UPSTREAM wire protocol the items were serialized to — snapshotted so results
    // translate exactly as the items were sent, whatever the provider row says later.
    endpoint: text('endpoint').notNull(),
    protocol: text('protocol').notNull(),
    // The serving provider's KIND at submission, snapshotted for the same reason
    // `request_log.provider_kind` is: it decides whether each settled item's cost is
    // money owed or part of a flat-rate plan, and settlement lands up to a day later —
    // reading the provider row then would let a config change reclassify past spend
    // (invariant 4). Null = predates the column.
    providerKind: text('provider_kind'),
    status: text('status').notNull(),
    itemCount: integer('item_count').notNull(),
    completedCount: integer('completed_count').default(0).notNull(),
    failedCount: integer('failed_count').default(0).notNull(),
    // Routing-grade `chars/4` aggregate over every item — a NUMBER, never text; the
    // missing-usage fallback divides it by `item_count` at settlement (D9).
    estimatedInputTokens: integer('estimated_input_tokens').notNull(),
    // The submit-time price snapshot (D7): copied VERBATIM onto every item row at
    // settlement, never re-resolved. Null rates = batch rate unknown (the job was
    // admitted under no `block` budget); the pair and its provenance travel together.
    priceMode: text('price_mode').notNull(),
    inputPriceSnapshot: doublePrecision('input_price_snapshot'),
    outputPriceSnapshot: doublePrecision('output_price_snapshot'),
    cacheReadPriceSnapshot: doublePrecision('cache_read_price_snapshot'),
    cacheWritePriceSnapshot: doublePrecision('cache_write_price_snapshot'),
    cacheWrite1hPriceSnapshot: doublePrecision('cache_write_1h_price_snapshot'),
    // The provenance of the 1-hour rate above (add-bridge-cache-policy): the basis and the
    // documenting page of a rate computed by a provider's documented rule, fixed at submission.
    // NULL = that rate is sourced, or absent (`batch_job_cache_write_1h_basis_valid`).
    cacheWrite1hBasis: text('cache_write_1h_basis'),
    cacheWrite1hBasisUrl: text('cache_write_1h_basis_url'),
    priceVersionId: text('price_version_id'),
    priceSource: text('price_source'),
    // The reserved ceiling in integer micro-USD (the spend counter's unit); null =
    // no finite ceiling could be established and no `block` budget applied (D20).
    // The reconciler recomputes `pending` from every non-terminal row's value.
    reservedCeilingMicros: bigint('reserved_ceiling_micros', { mode: 'number' }),
    // Σ of the job's item rows' immutable costs, written at settlement so a
    // terminal job's cost is read here, never re-summed from the ledger (D9).
    settledCostMicros: bigint('settled_cost_micros', { mode: 'number' }),
    // The SYNCHRONOUS price of the model at submission (add-bridge-dashboard D4), beside the
    // batch rates the job is charged at: it prices an estimate only, never a cost. NULL = the
    // synchronous price was unknown, or the row predates the columns (never backfilled). The
    // source is the price resolver's label, recorded verbatim: one of the seven a batch or bridge
    // job can carry, never `included` or `provider` (the CHECK refuses them: a subscription has no
    // batch seam, and the billing mode is never passed on the batch path).
    syncInputPriceSnapshot: doublePrecision('sync_input_price_snapshot'),
    syncOutputPriceSnapshot: doublePrecision('sync_output_price_snapshot'),
    syncCacheReadPriceSnapshot: doublePrecision('sync_cache_read_price_snapshot'),
    syncCacheWritePriceSnapshot: doublePrecision('sync_cache_write_price_snapshot'),
    syncCacheWrite1hPriceSnapshot: doublePrecision('sync_cache_write_1h_price_snapshot'),
    syncPriceSource: text('sync_price_source'),
    // What the job's completed items would have cost at the rates above, in integer micro-USD,
    // written with `settled_cost_micros` (D5). An ESTIMATE: no ledger row, counter, budget or
    // metric ever takes it. NULL = not comparable, never zero for unknown.
    syncEquivalentMicros: bigint('sync_equivalent_micros', { mode: 'number' }),
    // A cancel recorded before an upstream id existed; honoured by the reconciler
    // the moment an id is adopted (D6).
    cancelRequested: boolean('cancel_requested').default(false).notNull(),
    // The provider's completion window, as declared by the adapter at submission;
    // local expiry = submitted_at + window + BATCH_WINDOW_MARGIN_MS, and even then
    // the job is not terminal until the upstream confirms (D21).
    completionWindowMs: integer('completion_window_ms').notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
    // When the job entered a state that needs an operator after a bound —
    // `submission_unknown`, or an unmapped upstream status; cleared on recovery.
    stalledSince: timestamp('stalled_since', { withTimezone: true }),
    terminalAt: timestamp('terminal_at', { withTimezone: true }),
    // The upstream's results retention deadline; null = the adapter reported none
    // (the UI says "retention unknown" rather than inventing a date, D23).
    resultsExpireAt: timestamp('results_expire_at', { withTimezone: true }),
    errorKind: text('error_kind'),
    // The batch bridge (add-batch-bridge). `api` = a `/v1/batches` job; `bridge` = the one-item
    // job submitted for an interactive request. Every row predating the column is `api`.
    origin: text('origin').default('api').notNull(),
    // The keyed HMAC-SHA256 digest of the bridged request's wire body (D4): the ONE
    // prompt-derived value polyrouter stores (amends invariant 8). A fixed-length lowercase hex
    // string, validated by its inserter rather than a CHECK, because a CHECK violation prints
    // the failing row, digest included, to the database's server log (D5). Erased (NULL) one
    // resubmission window after its claim closes; the row and every other column stay.
    bridgeKey: text('bridge_key'),
    // 0..BRIDGE_IDENTICAL_SLOTS-1: lets a deliberately distinct concurrent call be a second
    // job under the same digest (D6). Range validated by the inserter, not a CHECK.
    bridgeSlot: smallint('bridge_slot'),
    // The client's requested output budget, a number never text, kept for the re-delivery
    // length check (the fingerprint ignores max_tokens, D4).
    requestedMaxTokens: integer('requested_max_tokens'),
    bridgeDeliveredAt: timestamp('bridge_delivered_at', { withTimezone: true }),
    // The instant the claim stopped answering lookups (D6).
    bridgeClosedAt: timestamp('bridge_closed_at', { withTimezone: true }),
    // Set on a match adoption (D10) until the `custom_id` echo verifies.
    bridgeEchoUnverified: boolean('bridge_echo_unverified').default(false).notNull(),
    // The bridge's fallback walk (add-bridge-fallback, design D1). One client request is a TURN
    // and each batch job it submits is an attempt. None of these five is prompt-derived: an id,
    // two small numbers and two instants. All are NULL on an `api` row, and NO check ties them
    // to `origin = 'bridge'`, so an older image's bridged insert keeps working.
    //
    // The turn id: the FIRST attempt's job id, carried by every attempt of the turn. NULL on a
    // bridged row reads as the row's own single-attempt turn (`turnOf`).
    bridgeTurnId: text('bridge_turn_id'),
    // 1-based attempt number. No CHECK (a violation would print the failing row, digest
    // included, in the server log): the inserter validates `1..MAX_MODELS_PER_TIER`.
    bridgeAttempt: smallint('bridge_attempt'),
    // The `routing_entry.position` this attempt was submitted to, snapshotted.
    bridgeEntryPosition: smallint('bridge_entry_position'),
    // The instant the poller's lane cancels this attempt (design D8); never rewritten.
    bridgeDeadlineAt: timestamp('bridge_deadline_at', { withTimezone: true }),
    // Set when the attempt ended with a fallback trigger and the walk can continue (design D4).
    bridgeHopDueAt: timestamp('bridge_hop_due_at', { withTimezone: true }),
    // The cache lifetime this job's submitted item carried (add-bridge-cache-policy): `5m`,
    // `1h`, or NULL (no marker, or no TTL lever; every `/v1/batches` job). A fact fixed at the
    // row's insert, never a marker's content.
    cacheTtl: text('cache_ttl'),
  },
  (t) => [
    index('batch_job_owner_idx').on(t.ownerUserId),
    index('batch_job_owner_submitted_idx').on(t.ownerUserId, t.submittedAt),
    // The job list's own order (live first, then newest), per owner, so a page reads its rows
    // instead of sorting the owner's history (add-bridge-dashboard task 3.7: without it the
    // planner read the whole table for an owner holding most of it).
    index('batch_job_owner_terminal_submitted_idx').on(
      t.ownerUserId,
      sql`(${t.status} IN (${sql.raw(BATCH_JOB_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', '))}))`,
      t.submittedAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    // The poller's sweep reads only non-terminal rows, which stay few while the
    // terminal population only grows — a partial index keeps the sweep cheap.
    index('batch_job_active_idx')
      .on(t.updatedAt)
      .where(
        sql`${t.status} NOT IN (${sql.raw(BATCH_JOB_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', '))})`,
      ),
    check(
      'batch_job_status_valid',
      sql`${t.status} IN (${sql.raw(BATCH_JOB_STATUSES.map((s) => `'${s}'`).join(', '))})`,
    ),
    check(
      'batch_job_endpoint_valid',
      sql`${t.endpoint} IN (${sql.raw(BATCH_ENDPOINTS.map((s) => `'${s}'`).join(', '))})`,
    ),
    check(
      'batch_job_protocol_valid',
      sql`${t.protocol} IN ('openai_compatible', 'anthropic_compatible', 'openai_responses')`,
    ),
    // The same closed vocabulary `request_log.provider_kind` carries, for the same
    // reason: the spend classification partitions on this value.
    check(
      'batch_job_provider_kind_known',
      sql`${t.providerKind} IS NULL OR ${t.providerKind} IN ('api_key','subscription','custom','local')`,
    ),
    check('batch_job_item_count_positive', sql`${t.itemCount} > 0`),
    check(
      'batch_job_counts_bounded',
      sql`${t.completedCount} >= 0 AND ${t.failedCount} >= 0 AND ${t.completedCount} + ${t.failedCount} <= ${t.itemCount}`,
    ),
    check('batch_job_estimated_tokens_nonneg', sql`${t.estimatedInputTokens} >= 0`),
    check('batch_job_price_mode_valid', sql`${t.priceMode} IN ('sync', 'batch')`),
    // The rate pair and its provenance are present together or absent together.
    check(
      'batch_job_price_pair',
      sql`(${t.inputPriceSnapshot} IS NULL) = (${t.outputPriceSnapshot} IS NULL) AND (${t.inputPriceSnapshot} IS NULL) = (${t.priceSource} IS NULL)`,
    ),
    // Batch mode never resolves a model-own or local price (pricing-catalog), and never `included` or
    // `provider` (stop-pricing-subscriptions: a plan covers interactive use, not the batch API). Five
    // values: `PriceSource` minus `included`, `provider`, `model` and `local`; pinned against the
    // resolver's vocabulary by `batch-jobs.queries.spec.ts`.
    check(
      'batch_job_price_source_valid',
      sql`${t.priceSource} IS NULL OR ${t.priceSource} IN ('bundled', 'refresh', 'manual', 'native_family', 'listed')`,
    ),
    // The synchronous pair and its provenance travel together, as the batch pair's do.
    check(
      'batch_job_sync_price_pair',
      sql`(${t.syncInputPriceSnapshot} IS NULL) = (${t.syncOutputPriceSnapshot} IS NULL) AND (${t.syncInputPriceSnapshot} IS NULL) = (${t.syncPriceSource} IS NULL)`,
    ),
    // `PriceSource` minus `included` and `provider` (stop-pricing-subscriptions): a synchronous price,
    // unlike a batch one, can be the model's own or a local one, so this list is the batch pair's five
    // plus `model` and `local`. It is NOT every label the resolver can report: the two plan labels
    // are deliberately refused, because a subscription never batches and the billing mode is never
    // passed on the batch path (the CHECKs are not widened; `batch-jobs.queries.spec.ts` pins both
    // lists against the resolver's vocabulary, so a label added there fails until a decision is made
    // here). A resolver label this list lacked by accident would fail that submission's insert.
    check(
      'batch_job_sync_price_source_valid',
      sql`${t.syncPriceSource} IS NULL OR ${t.syncPriceSource} IN ('bundled', 'refresh', 'manual', 'native_family', 'listed', 'model', 'local')`,
    ),
    check(
      'batch_job_sync_equivalent_nonneg',
      sql`${t.syncEquivalentMicros} IS NULL OR ${t.syncEquivalentMicros} >= 0`,
    ),
    check(
      'batch_job_reserved_nonneg',
      sql`${t.reservedCeilingMicros} IS NULL OR ${t.reservedCeilingMicros} >= 0`,
    ),
    check(
      'batch_job_settled_nonneg',
      sql`${t.settledCostMicros} IS NULL OR ${t.settledCostMicros} >= 0`,
    ),
    check('batch_job_completion_window_positive', sql`${t.completionWindowMs} > 0`),
    check(
      'batch_job_error_kind_valid',
      sql`${t.errorKind} IS NULL OR ${t.errorKind} IN (${sql.raw(BATCH_JOB_ERROR_KINDS.map((s) => `'${s}'`).join(', '))})`,
    ),
    // A terminal row stamps when it became terminal; a live row carries no stamp.
    check(
      'batch_job_terminal_at_pair',
      sql`(${t.terminalAt} IS NULL) = (${t.status} NOT IN (${sql.raw(BATCH_JOB_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', '))}))`,
    ),
    check(
      'batch_job_origin_valid',
      sql`${t.origin} IN (${sql.raw(BATCH_JOB_ORIGINS.map((o) => `'${o}'`).join(', '))})`,
    ),
    check(
      'batch_job_cache_ttl_valid',
      sql`${t.cacheTtl} IS NULL OR ${t.cacheTtl} IN (${sql.raw(BATCH_JOB_CACHE_TTLS.map((v) => `'${v}'`).join(', '))})`,
    ),
    // A `/v1/batches` job carries no cache state. A separate constraint, so
    // `batch_job_api_has_no_bridge_state` is not rewritten.
    check('batch_job_api_has_no_cache_ttl', sql`${t.origin} <> 'api' OR ${t.cacheTtl} IS NULL`),
    // A computed rate is never stored without its label, its page and its value. The basis is
    // tested for NOT NULL by itself: `NULL IN (...)` is NULL, which a CHECK lets through.
    check(
      'batch_job_cache_write_1h_basis_valid',
      sql`(${t.cacheWrite1hBasis} IS NULL AND ${t.cacheWrite1hBasisUrl} IS NULL) OR (${t.cacheWrite1hBasis} IS NOT NULL AND ${t.cacheWrite1hBasis} IN (${sql.raw(CACHE_WRITE_1H_BASES.map((v) => `'${v}'`).join(', '))}) AND ${t.cacheWrite1hBasisUrl} IS NOT NULL AND ${t.cacheWrite1hPriceSnapshot} IS NOT NULL)`,
    ),
    // A `/v1/batches` job never carries claim state: no digest, slot, requested max tokens,
    // delivery stamp or close, and never the unverified-echo flag. Nor any turn state
    // (add-bridge-fallback): no turn id, attempt, entry position, deadline or hop-due stamp.
    check(
      'batch_job_api_has_no_bridge_state',
      sql`${t.origin} <> 'api' OR (${t.bridgeKey} IS NULL AND ${t.bridgeSlot} IS NULL AND ${t.requestedMaxTokens} IS NULL AND ${t.bridgeDeliveredAt} IS NULL AND ${t.bridgeClosedAt} IS NULL AND ${t.bridgeEchoUnverified} = false AND ${t.bridgeTurnId} IS NULL AND ${t.bridgeAttempt} IS NULL AND ${t.bridgeEntryPosition} IS NULL AND ${t.bridgeDeadlineAt} IS NULL AND ${t.bridgeHopDueAt} IS NULL)`,
    ),
    // One OPEN claim per (owner, agent, digest, slot) while the job is live. A concurrent
    // second claim is an `ON CONFLICT DO NOTHING` no-op (so Postgres writes no `Key (…)=(…)`
    // DETAIL line carrying the digest, D5). The status list is the non-terminal set derived
    // from `BATCH_JOB_TERMINAL_STATUSES`, never a second hand-typed list.
    uniqueIndex('batch_job_bridge_claim_unique')
      .on(t.ownerUserId, t.agentId, t.bridgeKey, t.bridgeSlot)
      .where(
        sql`${t.bridgeKey} IS NOT NULL AND ${t.bridgeClosedAt} IS NULL AND ${t.status} IN (${sql.raw(BATCH_JOB_NON_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', '))})`,
      ),
    // The lookup: an agent's rows for a digest, newest first. `DESC NULLS FIRST` is what a bare
    // `ORDER BY submitted_at DESC` means, so the planner can serve that ordering from the index
    // (drizzle's bare `.desc()` would emit `NULLS LAST`, an ordering no plain `DESC` query uses).
    index('batch_job_bridge_lookup_idx')
      .on(t.ownerUserId, t.agentId, t.bridgeKey, t.submittedAt.desc().nullsFirst())
      .where(sql`${t.bridgeKey} IS NOT NULL`),
    // The per-agent open-job cap counts live bridged rows.
    index('batch_job_bridge_open_idx')
      .on(t.ownerUserId, t.agentId)
      .where(
        sql`${t.origin} = 'bridge' AND ${t.status} NOT IN (${sql.raw(BATCH_JOB_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', '))})`,
      ),
    // The bridged lane polls the longest-unpolled live bridged row first; never-polled first.
    index('batch_job_bridge_lane_idx')
      .on(t.lastPolledAt.asc().nullsFirst())
      .where(
        sql`${t.origin} = 'bridge' AND ${t.status} NOT IN (${sql.raw(BATCH_JOB_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', '))})`,
      ),
    // The erasure sweep finds terminal rows still holding a digest.
    index('batch_job_bridge_erasure_idx')
      .on(t.terminalAt)
      .where(sql`${t.bridgeKey} IS NOT NULL`),
    // The already-held test (D10): is this upstream batch id on ANY row of the instance?
    // Spans every owner, provider row and origin by design.
    index('batch_job_upstream_batch_idx')
      .on(t.upstreamBatchId)
      .where(sql`${t.upstreamBatchId} IS NOT NULL`),
    // The walk (add-bridge-fallback, design D1). One row per (turn, attempt), so two hops of
    // one turn cannot both insert.
    uniqueIndex('batch_job_turn_attempt_unique')
      .on(t.bridgeTurnId, t.bridgeAttempt)
      .where(sql`${t.bridgeTurnId} IS NOT NULL`),
    // At most ONE open claim per turn at any instant: "never two live claims" as a constraint.
    // A losing hop is an `ON CONFLICT DO NOTHING` no-op, like a losing claim above.
    uniqueIndex('batch_job_turn_open_claim_unique')
      .on(t.ownerUserId, t.bridgeTurnId)
      .where(sql`${t.bridgeTurnId} IS NOT NULL AND ${t.bridgeClosedAt} IS NULL`),
    // The lane's deadline scan: live bridged rows that carry a deadline.
    index('batch_job_bridge_deadline_idx')
      .on(t.bridgeDeadlineAt)
      .where(
        sql`${t.origin} = 'bridge' AND ${t.bridgeDeadlineAt} IS NOT NULL AND ${t.status} NOT IN (${sql.raw(BATCH_JOB_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', '))})`,
      ),
    // The lane's abandoned-turn scan: hop-due heads whose claim is still open.
    index('batch_job_bridge_hop_due_idx')
      .on(t.bridgeHopDueAt)
      .where(sql`${t.bridgeHopDueAt} IS NOT NULL AND ${t.bridgeClosedAt} IS NULL`),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type AccountRow = typeof accounts.$inferSelect;
export type AgentRow = typeof agents.$inferSelect;
export type ProviderRow = typeof providers.$inferSelect;
export type ModelRow = typeof models.$inferSelect;
export type PlanUsageSampleRow = typeof planUsageSamples.$inferSelect;
export type TierRow = typeof tiers.$inferSelect;
export type RoutingEntryRow = typeof routingEntries.$inferSelect;
export type RoutingRuleRow = typeof routingRules.$inferSelect;
export type ModelPriceRow = typeof modelPrices.$inferSelect;
export type RequestLogRow = typeof requestLogs.$inferSelect;
export type RequestAttemptRow = typeof requestAttempts.$inferSelect;
export type NotificationChannelRow = typeof notificationChannels.$inferSelect;
export type BudgetRow = typeof budgets.$inferSelect;
export type RoutingSettingsRow = typeof routingSettings.$inferSelect;
export type BodyCaptureSettingsRow = typeof bodyCaptureSettings.$inferSelect;
export type RequestBodyRow = typeof requestBodies.$inferSelect;
export type PricingRefreshRunRow = typeof pricingRefreshRuns.$inferSelect;
export type ThresholdCalibrationEventRow = typeof thresholdCalibrationEvents.$inferSelect;
export type SemanticLearningEventRow = typeof semanticLearningEvents.$inferSelect;
export type BatchJobRow = typeof batchJobs.$inferSelect;
export type InviteRow = typeof invites.$inferSelect;
export type InstanceSettingsRow = typeof instanceSettings.$inferSelect;
