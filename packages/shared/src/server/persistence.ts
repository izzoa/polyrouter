import type {
  agents,
  budgets,
  models,
  notificationChannels,
  providers,
  requestAttempts,
  requestLogs,
  routingRules,
  tiers,
  AgentRow,
  BatchJobRow,
  BudgetRow,
  ModelPriceRow,
  ModelRow,
  NotificationChannelRow,
  ProviderRow,
  RequestAttemptRow,
  RequestLogRow,
  RoutingEntryRow,
  RoutingRuleRow,
  TierRow,
} from './db/schema';
import type { Principal } from './tenancy';
import type {
  BatchEndpoint,
  BatchJobCacheTtl,
  BatchJobErrorKind,
  BatchJobOrigin,
  BatchJobStatus,
} from '../batch-jobs';
import type { CacheWrite1hBasis } from '../pricing-rules';
import type { PriceMode, PriceSource } from './pricing/resolve';
import type { BudgetProgressResponse } from '../budget-progress';
import type { BridgeRowFacts, BridgeSummaryView } from '../bridge-insights';
import type { ModelStackMetric, ModelStackView } from '../model-stack';

/** Bounded owner-scoped snapshot; exposes no database or maintenance handle. */
export interface BudgetProgressAccessor {
  read(principal: Principal, ids: readonly string[]): Promise<BudgetProgressResponse>;
}

/** Injection tokens for the persistence seam (spec §11.1 + the workspace
 * dependency matrix): the control-plane database module PROVIDES these; the
 * data-plane (#10/#11) and feature modules INJECT them — nobody outside the
 * database module ever sees a raw Pool/drizzle handle. */
export const PERSISTENCE_PORT = 'polyrouter:persistence-port';
export const PERSISTENCE_FACILITIES = 'polyrouter:persistence-facilities';
/** Instance-level maintenance accessors (add-batch-inference). Provided by the
 * persistence module's SEPARATE maintenance module — never by the database module
 * a request-handling module imports — so a controller-bearing module cannot
 * resolve it (tenant-isolation: a negative DI test pins this). */
export const PERSISTENCE_MAINTENANCE = 'polyrouter:persistence-maintenance';
export const REDIS_CLIENT = 'polyrouter:redis-client';

type InsertInputOf<T extends { $inferInsert: unknown }> = Omit<
  T['$inferInsert'],
  'id' | 'ownerUserId' | 'orgId'
>;
type PatchOf<T extends { $inferInsert: unknown }> = Partial<InsertInputOf<T>>;

export type AgentInsertInput = InsertInputOf<typeof agents>;
export type ProviderInsertInput = InsertInputOf<typeof providers>;
export type TierInsertInput = InsertInputOf<typeof tiers>;
export type RoutingRuleInsertInput = InsertInputOf<typeof routingRules>;
export type NotificationChannelInsertInput = InsertInputOf<typeof notificationChannels>;
export type BudgetInsertInput = InsertInputOf<typeof budgets>;
export type AgentPatch = PatchOf<typeof agents>;
export type ProviderPatch = PatchOf<typeof providers>;
export type TierPatch = PatchOf<typeof tiers>;
export type RoutingRulePatch = PatchOf<typeof routingRules>;
export type NotificationChannelPatch = PatchOf<typeof notificationChannels>;
export type BudgetPatch = PatchOf<typeof budgets>;

/** Every method takes the principal; the ownership predicate is appended
 * centrally. There is NO unscoped by-id method. `id` and ownership columns
 * are immutable through this API (insert forces the owner from the
 * principal; update strips them at type level and runtime). */
export interface OwnedRepository<TRow, TInsertInput, TPatch> {
  findById(principal: Principal, id: string): Promise<TRow | null>;
  list(principal: Principal): Promise<TRow[]>;
  insert(principal: Principal, values: TInsertInput): Promise<TRow>;
  update(principal: Principal, id: string, patch: TPatch): Promise<TRow | null>;
  remove(principal: Principal, id: string): Promise<boolean>;
}

/** Routing rules: the owned repository plus the two writes that take a `FOR KEY SHARE`
 * lock on a `model:` target's row in the SAME transaction as the write
 * (add-auto-prune-unlisted-models). A rule's `target` has no foreign key, so without the
 * lock a prune could delete the model between the service's existence check and the
 * insert, leaving a rule that names a deleted model. `'target_gone'` means the named
 * model no longer exists (or is not the principal's); nothing was written. A `tier:`
 * target takes no lock. */
export interface RoutingRuleAccessor extends OwnedRepository<
  RoutingRuleRow,
  RoutingRuleInsertInput,
  RoutingRulePatch
> {
  insertLockingTarget(
    principal: Principal,
    values: RoutingRuleInsertInput,
  ): Promise<RoutingRuleRow | 'target_gone'>;
  /** `null` when the rule is not the principal's (or gone). The target is locked only
   * when the patch changes it. */
  updateLockingTarget(
    principal: Principal,
    id: string,
    patch: RoutingRulePatch,
  ): Promise<RoutingRuleRow | 'target_gone' | null>;
}

/** Provider health (add-provider-health-signals). The CHECK record is `status` +
 * its reason/source/time; the TRAFFIC record is written only on shared-breaker
 * transitions. Which one is displayed is decided by a row-serialized revision. */
export type ProviderCheckStatus = 'unknown' | 'ok' | 'error';
export type ProviderCheckSource = 'test' | 'sync' | 'refresh' | 'reconnect' | 'edit';
export type ProviderTrafficState = 'ok' | 'failing';

/** One health observation. `kind` is kept only on a failing record (the write
 * normalizes it away otherwise). A traffic observation carries the breaker-issued
 * per-provider `seq` that totally orders traffic writes. */
export type ProviderHealthPatch =
  | {
      readonly record: 'check';
      readonly status: ProviderCheckStatus;
      readonly kind: string | null;
      readonly source: ProviderCheckSource;
    }
  | {
      readonly record: 'traffic';
      readonly state: ProviderTrafficState;
      readonly kind: string | null;
      readonly seq: number;
    };

/** The credential + endpoint an observation was made against. A health write
 * applies only while the row still has exactly this incarnation, so nothing
 * observed against a replaced credential or endpoint is ever recorded against
 * its replacement. `envelope` is the stored ciphertext (random IV per write, so
 * every credential mutation changes it); it is compared, never logged. */
export interface ProviderIncarnation {
  readonly envelope: string | null;
  readonly baseUrl: string | null;
  readonly protocol: string;
}

export interface ProviderAccessor extends OwnedRepository<
  ProviderRow,
  ProviderInsertInput,
  ProviderPatch
> {
  /** One owner-scoped conditional UPDATE: applies only while the row has the
   * observation's incarnation (and, for traffic, only when `seq` is newer than
   * the recorded one); bumps `health_rev` and stamps the written record's
   * revision. Returns whether a row changed. */
  setHealth(
    principal: Principal,
    id: string,
    patch: ProviderHealthPatch,
    guard: ProviderIncarnation,
  ): Promise<boolean>;
  /** `update` plus, in the SAME statement, the check record reset to `unknown`
   * (with `source`) and the traffic record cleared — for a write that changes the
   * provider's incarnation (credential/endpoint edit, reauthorization). */
  updateResettingHealth(
    principal: Principal,
    id: string,
    patch: ProviderPatch,
    source: 'edit' | 'reconnect',
  ): Promise<ProviderRow | null>;
}

export type ModelInsertInput = Omit<(typeof models)['$inferInsert'], 'id' | 'providerId'>;
export type ModelPatch = Partial<ModelInsertInput>;

/** Models are owned THROUGH their provider — every accessor joins the parent
 * and applies the same ownership predicate, including at mutation time.
 * `providerId` is immutable (no repointing rows across tenants). */
export interface ModelAccessor {
  listForPrincipal(principal: Principal): Promise<ModelRow[]>;
  findById(principal: Principal, id: string): Promise<ModelRow | null>;
  /** Atomically validates the parent provider belongs to the principal; returns null (not-found) otherwise. */
  createForProvider(
    principal: Principal,
    providerId: string,
    values: ModelInsertInput,
  ): Promise<ModelRow | null>;
  /** Atomic catalog upsert keyed on `(provider_id, external_model_id)`
   * (#7's `sync-models`): insert-or-update `display_name`/`last_synced_at` in one
   * statement so concurrent syncs and duplicate ids can't violate the unique
   * index. Validates parent ownership in-statement; returns null if unowned. */
  upsertForProvider(
    principal: Principal,
    providerId: string,
    values: ModelInsertInput,
  ): Promise<ModelRow | null>;
  update(principal: Principal, id: string, patch: ModelPatch): Promise<ModelRow | null>;
  remove(principal: Principal, id: string): Promise<boolean>;
  /** Reconcile a provider's rows against a successful, complete listing
   * (add-live-subscription-models), owner-scoped, in one transaction: clear
   * `unlisted_since` on every row whose external id is in `listedIds`, and set it to
   * `now` on every other row still null (the earliest observation is kept). Applies
   * ONLY while the provider still has the incarnation the listing was made with
   * (credential ciphertext, base URL, protocol — the row is locked for the
   * transaction), so a listing from a replaced account or endpoint never flags the
   * new one's models. Resolves whether it applied. */
  reconcileListing(
    principal: Principal,
    providerId: string,
    listedIds: readonly string[],
    now: Date,
    guard: ProviderIncarnation,
  ): Promise<boolean>;
  /** Remove a model ONLY while it is unlisted (add-live-subscription-models): the
   * `unlisted_since IS NOT NULL` condition sits inside the owner-scoped DELETE, so a
   * concurrent re-listing turns it into `'listed'`. Same tier-first lock and tier
   * compaction as `remove`. */
  removeUnlisted(principal: Principal, id: string): Promise<'removed' | 'listed' | 'not_found'>;
  /** Delete the provider's models that have stayed unlisted since `cutoff` or earlier
   * AND that nothing references — no `routing_entry` for the model and no rule whose
   * target is `model:<id>` (add-auto-prune-unlisted-models). Owner-scoped; returns the
   * number of rows deleted (0 when nothing qualified, the provider's
   * `auto_prune_unlisted` is off, the provider no longer has the incarnation the listing
   * was made with, or `isCancelled()` is true once the locks are held).
   *
   * Takes NO tier locks and never waits on a model row: it locks the provider row, then
   * the candidate rows `FOR UPDATE SKIP LOCKED`, then deletes in a second statement. Every
   * writer that creates a reference to a model takes `FOR KEY SHARE` on the row first, so
   * a save and a prune cannot interleave (a row a writer holds is skipped; a row the prune
   * holds makes the writer wait, then reject the save as naming an unknown model). */
  pruneUnlisted(
    principal: Principal,
    providerId: string,
    cutoff: Date,
    guard: ProviderIncarnation,
    isCancelled: () => boolean,
  ): Promise<number>;
  /** Clear all of a provider's models' user-set unit prices (owner-scoped),
   * returning the count cleared. Used when a provider's kind leaves custom/local
   * so a stale price is not kept for a provider that no longer takes one: an
   * api_key provider is priced from the catalog, a subscription provider is
   * included (stop-pricing-subscriptions). */
  clearPricingForProvider(principal: Principal, providerId: string): Promise<number>;
  /** Clear all of a provider's models' provider-listed DISPLAY estimates (`listed_*`)
   * AND their derived `variant` classification (owner-scoped), returning the count
   * cleared. Used when a provider's base_url/protocol changes: both were derived from
   * the prior endpoint — an estimate captured there must not be displayed for a
   * different one (add-provider-price-sync-and-edit), and a family-scoped
   * classification must not keep a retained model non-routable after the provider is
   * repointed away from that family (add-model-variant-detection). The unlisted flag
   * describes the prior endpoint's listing too, so it is cleared with them
   * (add-live-subscription-models). All repopulate on the next sync. Never touches the
   * billing user-price columns. */
  clearListedPricingForProvider(principal: Principal, providerId: string): Promise<number>;
}

/** One model's re-derived classification, as produced by the pure callback the
 * maintenance pass is given. */
export interface ModelVariantDeriveInput {
  /** Nullable: `provider.base_url` is optional (a bundled-preset provider may
   * carry none), and such a provider resolves to no family — hence no variant. */
  readonly providerBaseUrl: string | null;
  readonly externalModelId: string;
}

/** SYSTEM maintenance over model rows (add-model-variant-detection). Deliberately
 * NOT principal-scoped: it is an instance-level pass that re-derives each row's
 * value from that row's OWN provider (joined by `provider_id`), so no data crosses
 * a tenant boundary and no row is read on behalf of another tenant. It carries no
 * policy: the caller supplies the pure derivation, keeping the allowlist and the
 * host->family map in one shared module rather than duplicated in SQL. */
export interface ModelMaintenance {
  /** Re-derive every model's `variant` and write ONLY the rows whose stored value
   * differs, so a converged database takes no writes (idempotent by construction). */
  classifyVariants(
    derive: (input: ModelVariantDeriveInput) => string | null,
  ): Promise<{ scanned: number; updated: number }>;
}

/** Outcome of an atomic chain replacement (#9). Distinguishes the two ownership
 * failures so the service maps them to 404 vs 422 without leaking which tenant
 * owns what. `unknown_models` lists exactly the ids that are not owned models. */
export type ReplaceEntriesResult =
  | { status: 'ok'; entries: RoutingEntryRow[] }
  | { status: 'tier_not_found' }
  | { status: 'unknown_models'; modelIds: string[] };

/** Routing entries are owned through their tier; the linked model must also
 * be reachable by the principal. `tierId`/`modelId` are immutable — only the
 * position may change. */
export interface RoutingEntryAccessor {
  listForTier(principal: Principal, tierId: string): Promise<RoutingEntryRow[]>;
  /** Atomically validates tier AND model ownership; returns null (not-found) if either fails. */
  add(
    principal: Principal,
    entry: { tierId: string; modelId: string; position: number },
  ): Promise<RoutingEntryRow | null>;
  setPosition(principal: Principal, id: string, position: number): Promise<RoutingEntryRow | null>;
  remove(principal: Principal, id: string): Promise<boolean>;
  /** Atomically REPLACE a tier's whole ordered chain with `orderedModelIds`
   * (positions `0..N-1`). Locks the tier row (`FOR UPDATE`) so concurrent
   * replacements serialize instead of racing the non-deferrable
   * `UNIQUE(tier_id,position)`. All-or-nothing: an unowned tier or any unowned
   * model aborts with no write. Cap/dedup are the caller's precondition; the
   * DB CHECK/UNIQUE remain the backstop. */
  replaceForTier(
    principal: Principal,
    tierId: string,
    ordered: readonly ReplaceEntryInput[],
  ): Promise<ReplaceEntriesResult>;
}

/**
 * One member of a replacement chain (add-batch-mode-routing). A bare id — or an
 * object with no `mode` — does NOT assert that the entry is unreserved: it
 * PRESERVES the mode already stored for that model in that tier, defaulting to
 * `any` only for a model the tier did not already hold.
 *
 * That rule lives here, at the one place a chain is written, rather than in an
 * HTTP handler: the wire carries ids only on every path that predates the field
 * (and on the optimistic queue behind the dashboard's drag-and-drop), and a
 * chain-replacing API resubmits every entry on every edit — so reading a bare id
 * as `any` would make silently clearing a tenant's reservations the DEFAULT
 * outcome of reordering, not an edge case.
 */
export type ReplaceEntryInput =
  string | { readonly modelId: string; readonly mode?: 'any' | 'batch' };

/** The model id a replacement member names, whichever form it took. */
export const replaceEntryModelId = (e: ReplaceEntryInput): string =>
  typeof e === 'string' ? e : e.modelId;

/** Narrow identity-plane accessor for infrastructure that predates auth (#3's
 * first-admin race needs a user count inside an advisory lock). */
export interface UsersInfra {
  count(): Promise<number>;
}

/** A catalog price version ready to append. */
export type ModelPriceInput = {
  modelKey: string;
  inputPricePer1m: number;
  outputPricePer1m: number;
  cacheReadPricePer1m?: number | null;
  cacheWritePricePer1m?: number | null;
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  batchInputPricePer1m?: number | null;
  batchOutputPricePer1m?: number | null;
  // Cache-write rate beyond the default TTL and the batch-tier cache rates
  // (add-batch-cache-pricing): nullable, null = unknown. A batch cache rate is
  // only ever stored beside the batch pair (`model_price_batch_cache_requires_pair`).
  cacheWrite1hPricePer1m?: number | null;
  batchCacheReadPricePer1m?: number | null;
  batchCacheWritePricePer1m?: number | null;
  batchCacheWrite1hPricePer1m?: number | null;
  // Tri-state (honest-model-capabilities): null = unknown, no source has stated
  // it. Nullable like the cap above, and for the same reason.
  supportsTools?: boolean | null;
  supportsVision?: boolean | null;
  supportsReasoning?: boolean | null;
  isFree?: boolean;
  source: string;
  validFrom: Date;
};

/** The GLOBAL (non-tenant) pricing catalog (#8, §7.7). Append-only reference
 * data — no owner, no update/delete. The single write path is #8's locked
 * `applyVersions`, which reads `latest` and appends via `insertVersion`. */
export interface PricingRefreshRunInput {
  kind: 'litellm' | 'body' | 'bundled';
  added: number;
  skipped: number;
}

/** Catalog status metadata (add-pricing-refresh-ui): the panel's truth. */
export interface PricingStatusMeta {
  entryCount: number;
  newest: { source: string; validFrom: string; appliedAt: string } | null;
  lastRefresh: { at: string; added: number; skipped: number } | null;
}

export interface PricingCatalog {
  /** The version in effect at `at` (greatest `valid_from ≤ at`), or null. */
  priceAt(modelKey: string, at: Date): Promise<ModelPriceRow | null>;
  /** The versions in effect at `at` for each of `keys`, in ONE query (the effective
   * row per key). For the display effective-price path: resolve only the keys a model
   * set needs, never `N`×`priceAt` nor a full-catalog scan (add-provider-price-sync-and-edit). */
  priceAtMany(keys: readonly string[], at: Date): Promise<ModelPriceRow[]>;
  latest(modelKey: string): Promise<ModelPriceRow | null>;
  /** The current version per `model_key` (latest with `valid_from ≤ now`). */
  listLatest(now: Date): Promise<ModelPriceRow[]>;
  insertVersion(entry: ModelPriceInput): Promise<ModelPriceRow>;
  /** Append a COMPLETED refresh run — called inside the same advisory-lock
   * transaction as the version apply (add-pricing-refresh-ui). */
  insertRefreshRun(input: PricingRefreshRunInput): Promise<void>;
  /** Status metadata: current-key count, newest applied version, newest
   * litellm-kind run. */
  statusMeta(now: Date): Promise<PricingStatusMeta>;
}

/** A request-log row ready to insert. `id` is PRE-ALLOCATED by the recorder (so
 * a retry is idempotent); the owner is NOT here — it is forced from the
 * principal at `insertMany`. */
export type RequestLogInsertInput = Omit<
  (typeof requestLogs)['$inferInsert'],
  'ownerUserId' | 'orgId' | 'billed'
> & {
  id: string;
  /** The not-billed marker (zero-cost-unbilled-errors): REQUIRED so every writer
   * states it — the column is nullable only for rows that predate it and for an
   * older app version after a rollback, never for a row this version writes. */
  billed: boolean;
};

/** Immutable request-log audit records (#11). Written in batches per principal
 * (owner forced from the principal — not caller input), inserted idempotently
 * (`ON CONFLICT (id) DO NOTHING`). Reads are ownership-scoped (invariant 5). */
export interface RequestLogAccessor {
  insertMany(principal: Principal, rows: RequestLogInsertInput[]): Promise<void>;
  /** The DURABLE settlement insert (add-batch-inference D9): same idempotent
   * `ON CONFLICT (id) DO NOTHING` write, but it reports WHICH ids actually landed —
   * a conflict replay (a crashed settlement re-run, a duplicate poll) reports zero
   * new rows, so per-row cost metrics fire once per row, never per attempt. */
  insertManyReturning(
    principal: Principal,
    rows: RequestLogInsertInput[],
  ): Promise<{ insertedIds: string[] }>;
  list(principal: Principal): Promise<RequestLogRow[]>;
  findById(principal: Principal, id: string): Promise<RequestLogRow | null>;
}

/** A batch job ready to insert (add-batch-inference). `id` is pre-allocated by the
 * submit path — it is the upstream idempotency key, so the row must exist under it
 * BEFORE the create (D6). The owner is forced from the principal; the status is
 * forced to `submitting`, the counts to zero, the upstream id to null: every
 * later column is system-owned and reachable only through `update`/`settle`. */
export interface BatchJobInsertInput {
  id: string;
  agentId: string;
  providerId: string;
  modelId: string;
  tierAssigned: string | null;
  endpoint: BatchEndpoint;
  /** The upstream wire protocol the items were serialized to. */
  protocol: string;
  /** The serving provider's kind at submission (spend classification). */
  providerKind: string;
  itemCount: number;
  estimatedInputTokens: number;
  priceMode: PriceMode;
  inputPriceSnapshot: number | null;
  outputPriceSnapshot: number | null;
  cacheReadPriceSnapshot: number | null;
  cacheWritePriceSnapshot: number | null;
  /** The 1-hour cache-write rate of the batch snapshot (add-batch-cache-pricing);
   * null = unknown. Required so a submit path cannot forget to copy it. */
  cacheWrite1hPriceSnapshot: number | null;
  /** The provenance of that rate and the page that documents it
   * (add-bridge-cache-policy): `documented_rule` and the URL when it was computed by a
   * provider's documented rule, both null when it is sourced or absent. Required, like
   * the rate. */
  cacheWrite1hBasis: CacheWrite1hBasis | null;
  cacheWrite1hBasisUrl: string | null;
  priceVersionId: string | null;
  priceSource: string | null;
  /** The model's SYNCHRONOUS price at submission (add-bridge-dashboard D4), which prices the
   * settlement's estimate and never a cost. Required so a submit path cannot forget to copy
   * it; null = unknown, never a batch rate standing in. The input and output rates and the
   * source are present together or absent together; the source is the price resolver's own
   * label, stored verbatim. */
  syncInputPriceSnapshot: number | null;
  syncOutputPriceSnapshot: number | null;
  syncCacheReadPriceSnapshot: number | null;
  syncCacheWritePriceSnapshot: number | null;
  syncCacheWrite1hPriceSnapshot: number | null;
  syncPriceSource: PriceSource | null;
  /** Integer µ$; null = no finite ceiling (admitted under no `block` budget). */
  reservedCeilingMicros: number | null;
  completionWindowMs: number;
  /** The cache lifetime a bridged attempt's item carries (add-bridge-cache-policy), fixed at
   * this insert. Absent or null: no marker, a seam with no lifetime lever, or a `/v1/batches`
   * job, which never holds one. */
  cacheTtl?: BatchJobCacheTtl | null;
}

/** The system-owned columns a job's lifecycle writes (submit → poll → settle).
 * No identity, route, snapshot, or ceiling field is patchable: those are fixed
 * at submission (D7). */
export interface BatchJobSystemPatch {
  status?: BatchJobStatus;
  upstreamBatchId?: string | null;
  completedCount?: number;
  failedCount?: number;
  cancelRequested?: boolean;
  errorKind?: BatchJobErrorKind | null;
  lastPolledAt?: Date | null;
  stalledSince?: Date | null;
  resultsExpireAt?: Date | null;
  /** Set when a bridged row adopts an upstream batch by MATCH (a listing that echoes no job id),
   * cleared once settlement verifies the item's `custom_id` echo (add-batch-bridge, design D10).
   * While it is set no upstream cancel is sent for the id, no read exposes it and nothing is
   * settled from it. Only ever written on a bridged row (the `api` CHECK forbids it). */
  bridgeEchoUnverified?: boolean;
}

/** The one write that ends a job: counts, the summed settled cost, the terminal
 * status with its stamp — applied only from `finalizing`/`cancelling` (D9). */
export interface BatchJobSettlement {
  status: 'completed' | 'failed' | 'expired' | 'cancelled';
  completedCount: number;
  failedCount: number;
  settledCostMicros: number;
  /** The synchronous-equivalent estimate of the completed items (add-bridge-dashboard D5),
   * written by this one terminal write beside the cost and never part of it. Required; null =
   * not comparable, never zero for unknown. */
  syncEquivalentMicros: number | null;
  terminalAt: Date;
  errorKind?: BatchJobErrorKind | null;
  resultsExpireAt?: Date | null;
  /**
   * A bridged job whose outcome is transient asks for its claim to close in the SAME write that
   * makes it terminal (add-batch-bridge, design D6), stamped with `terminalAt`, so no lookup can
   * ever see a terminal row whose claim is still open. The store keeps two rules the caller
   * cannot get wrong: a claim that is already closed keeps its earlier stamp, and a claim that
   * carries its owner's recorded cancel (`cancel_requested` on an open claim) is never closed
   * here, whatever the outcome, because it closes on the fixed windows after this transition
   * (U5 A2). Ignored for a `/v1/batches` job, which carries no claim.
   */
  closeClaim?: boolean;
  /**
   * The walk continues from this attempt (add-bridge-fallback D4): the SAME write that makes the
   * job terminal stamps `bridge_hop_due_at` with `terminalAt`, so no lookup ever sees the ended
   * row with an open claim and no stamp. The store never stamps over an owner's recorded cancel
   * or on a closed claim, nor on a `/v1/batches` job: the returned row says whether it did. Never
   * given together with `closeClaim`.
   */
  hopDue?: boolean;
}

/** Keyset cursor over the job listing's order — active first (non-terminal before
 * terminal), then newest-submitted first, tie-broken by id. `submittedAt` is the
 * full-precision `::text` rendering, like the request listing's cursor. */
export interface BatchJobsCursor {
  terminal: boolean;
  submittedAt: string;
  id: string;
}

export interface BatchJobsListQuery {
  limit: number;
  cursor?: BatchJobsCursor;
  /** Restrict to one agent's jobs (the agent-key plane's `GET /v1/batches`). */
  agentId?: string;
  /** Restrict to one origin (add-bridge-dashboard), inside the owner scope and before the
   * page is cut. */
  origin?: BatchJobOrigin;
}

export interface BatchJobsPage {
  rows: BatchJobRow[];
  nextCursor: string | null;
}

/** Owner-scoped batch jobs (add-batch-inference; invariant 5): every method takes
 * the principal; another tenant's job is a null, indistinguishable from a missing
 * one. Mutations are compare-and-set on status so two pollers or a poller and a
 * cancel cannot both "win" a transition. */
export interface BatchJobAccessor {
  insert(principal: Principal, values: BatchJobInsertInput): Promise<BatchJobRow>;
  findById(principal: Principal, id: string): Promise<BatchJobRow | null>;
  /** Every non-terminal job, newest-submitted first — the live band's source. */
  listActive(
    principal: Principal,
    opts?: { agentId?: string; origin?: BatchJobOrigin },
  ): Promise<BatchJobRow[]>;
  list(principal: Principal, query: BatchJobsListQuery): Promise<BatchJobsPage>;
  /** Patch system-owned columns; with `whenStatusIn`, only when the row is
   * currently in one of those states (CAS). Null = not found, not owned, or not
   * in state — the caller reads first when it must tell those apart. */
  update(
    principal: Principal,
    id: string,
    patch: BatchJobSystemPatch,
    opts?: { whenStatusIn?: readonly BatchJobStatus[] },
  ): Promise<BatchJobRow | null>;
  /**
   * The single terminal write: counts, settled cost, terminal status and stamp.
   * Guarded by a compare-and-set on status, defaulting to `finalizing`/`cancelling`
   * — the states the settlement path holds a job in while its chunks land, so a
   * job can never flip terminal before its rows are durable. A job that ends with
   * NOTHING to settle (an expiry the upstream confirmed, a provably lost
   * submission) passes the wider non-terminal set explicitly. A terminal row is
   * never re-settled either way.
   */
  settle(
    principal: Principal,
    id: string,
    settlement: BatchJobSettlement,
    opts?: { whenStatusIn?: readonly BatchJobStatus[] },
  ): Promise<BatchJobRow | null>;
  /** The listing cursor positioned AT this job (the `after=<id>` idiom of the
   * agent-key plane's list) — null for a job the principal cannot see. */
  cursorForJob(principal: Principal, id: string): Promise<string | null>;
  /** A submit that never reached the upstream (a budget rejection, an ingress
   * failure after the row): delete the `submitting` row that has no upstream id —
   * it never existed for the caller. False when nothing matched. */
  discard(principal: Principal, id: string): Promise<boolean>;
  /** A DEFINITIVE failure with no settlement (a provider-rejected create, a
   * provably lost submission): terminal `failed` from any non-terminal state, with
   * the taxonomy kind and a zero settled cost. Null when already terminal.
   *
   * With `hopDue` (add-bridge-fallback D6, a bridged create the walk follows) the same write
   * stamps `bridge_hop_due_at` with the terminal instant, so no lookup ever sees the failed row
   * with an open claim and no stamp. It is never stamped over an owner's recorded cancel or on a
   * closed claim, nor on a `/v1/batches` job: the returned row says whether it was. */
  fail(
    principal: Principal,
    id: string,
    errorKind: BatchJobErrorKind,
    opts?: { readonly hopDue?: boolean },
  ): Promise<BatchJobRow | null>;
}

/** The caps and windows one bridged claim is admitted under (add-batch-bridge, D5). They come
 * from the bridge's configuration; the store applies them, it does not read configuration. */
export interface BridgeClaimLimits {
  /** `BRIDGE_MAX_OPEN_PER_AGENT`: open bridged jobs one agent may hold. */
  readonly maxOpenPerAgent: number;
  /** `BRIDGE_MAX_RESUBMITS`: CLOSED claims of one fingerprint per `resubmitWindowMs`. An open
   * claim never counts, so concurrent identical calls are not resubmissions. */
  readonly maxResubmits: number;
  /** `BRIDGE_RESUBMIT_WINDOW_MS`. */
  readonly resubmitWindowMs: number;
  /** `BRIDGE_IDENTICAL_SLOTS`: concurrent open claims one fingerprint may hold. */
  readonly identicalSlots: number;
  /** `BRIDGE_RETRY_AFTER_S`: the `Retry-After` of a per-agent or slot-cap refusal. */
  readonly retryAfterS: number;
  /** How far ahead the tier's drain hint is raised when the claim commits: the completion
   * window plus `BATCH_WINDOW_MARGIN_MS` plus `BRIDGE_CLAIM_TTL_MS` plus
   * `BRIDGE_REDELIVERY_GRACE_MS`, the longest a claim can stay answerable when its job ends
   * within its window (D5). */
  readonly drainHorizonMs: number;
}

/** One bridged claim to insert: the job row (the claim IS the row, D5) plus the digest, its
 * slot and the caps it is admitted under. */
export interface BridgeClaimInput {
  /** The row's ordinary columns, `id` pre-allocated like any submit. `tierAssigned` is the
   * tier KEY the request named: it is required, because the claim raises that tier's drain
   * hint. */
  readonly job: BatchJobInsertInput;
  /** The fingerprint: 64 lowercase hex characters. It is the one prompt-derived value polyrouter
   * stores and it must never be logged, labelled or thrown (invariant 8). */
  readonly bridgeKey: string;
  /** 0 .. `identicalSlots - 1`. A slot at or past `identicalSlots` is the slot cap. */
  readonly bridgeSlot: number;
  /** The output budget the client asked for, outside the digest; null when it sent none. */
  readonly requestedMaxTokens: number | null;
  readonly limits: BridgeClaimLimits;
  /** The `routing_entry.position` the claim's attempt is submitted to (add-bridge-fallback D1). */
  readonly entryPosition: number;
  /** When the lane cancels this attempt (D8): computed by the caller's deadline rule at
   * submission, stored once and never rewritten. */
  readonly deadlineAt: Date;
}

/** What a claim attempt answers, as a VALUE: a throw inside the claim's locked transaction
 * would roll it back (`withAdvisoryLock` is a transaction), and a lost race is not an error. */
export type BridgeClaimResult =
  /** The claim committed: this row is the caller's job. */
  | { readonly row: BatchJobRow }
  /** Another claim holds this (owner, agent, fingerprint, slot): nothing was written and the
   * database raised nothing. The caller looks up again and applies the lookup rule. */
  | { readonly lost: true }
  /** A cap refused new work; nothing was written. `retryAfterS` is a whole number of seconds. */
  | { readonly refused: 'bridge_capacity'; readonly retryAfterS: number };

/** One hop of a bridged turn (add-bridge-fallback D6): the hop-due previous attempt, its turn,
 * and the next attempt's own row and entry. It carries NO digest: the store reads it from the
 * locked previous row and moves it, so no caller ever holds or passes it. */
export interface BridgeHopInput {
  /** The hop-due previous attempt's job id. */
  readonly previousJobId: string;
  /** The turn: the first attempt's job id. */
  readonly turnId: string;
  /** The next attempt's own row: its id (pre-allocated like any submit), provider, model, price
   * snapshot, ceiling and window. Nothing of it is copied from the previous attempt. `agentId`
   * names the advisory lock and must be the previous row's; `tierAssigned` is the tier KEY whose
   * drain hint rises. */
  readonly job: BatchJobInsertInput;
  /** The `routing_entry.position` this attempt is submitted to. */
  readonly entryPosition: number;
  /** When the lane cancels this attempt (D8). */
  readonly deadlineAt: Date;
  /** `BRIDGE_IDENTICAL_SLOTS`: the slots the fingerprint's open claims may occupy. */
  readonly identicalSlots: number;
  /** How far ahead the tier's drain hint is raised, as a claim raises it. */
  readonly drainHorizonMs: number;
}

/** What a hop answers, as a VALUE, like a claim. */
export type BridgeHopResult =
  /** The hop committed: the previous claim is closed and this row holds the turn's claim. */
  | { readonly row: BatchJobRow }
  /** Another hopper or an ender got there first (the previous row is gone, not hop-due or
   * already has a successor): nothing was written. */
  | { readonly lost: true }
  /** Every slot of the fingerprint is held by an open claim: nothing was written and the turn
   * stays hop-due. */
  | { readonly refused: 'bridge_capacity' };

/** A bridged turn's row as the walk reads it (add-bridge-fallback D1, D14): every column but the
 * digest, which no turn read selects or returns. */
export type BatchJobTurnRow = Omit<BatchJobRow, 'bridgeKey'>;

/**
 * The batch bridge's claim store (add-batch-bridge, design D5, D6). Owner-scoped like every
 * accessor (invariant 5): every method takes the principal, and another tenant's row is
 * invisible.
 *
 * `claim`, `hop` and `lookupOpen` take or move the fingerprint digest, so every failure of any
 * of them rejects with a `BridgePersistenceError` that carries only a SQLSTATE: no query text,
 * parameter, driver message or cause, because a drizzle error message embeds every bound
 * parameter and the codebase flattens error messages into log lines (D5 *Errors carry no
 * digest*).
 */
export interface BridgeClaimAccessor {
  /**
   * The open claims (`bridge_closed_at IS NULL`) of `agentId` under any of `keys` (the current
   * fingerprint and, inside a version's grace period, the previous one), non-terminal rows
   * first and newest first within each, at most `limit`.
   */
  lookupOpen(
    principal: Principal,
    agentId: string,
    keys: readonly string[],
    limit: number,
  ): Promise<BatchJobRow[]>;
  /**
   * Admits and inserts one claim, in one transaction under an advisory lock on the owner and
   * agent: a request whose slot already holds an open claim answers `{ lost: true }` (it
   * attaches; it is not new work); otherwise it is refused `bridge_capacity` when its slot is
   * at or past the slot cap, the agent holds `maxOpenPerAgent` open bridged rows, or the
   * fingerprint's closed claims inside the window have reached `maxResubmits`; otherwise the
   * row is inserted `ON CONFLICT DO NOTHING` (a lost race writes nothing and raises nothing),
   * the tier's drain hint is raised, and `onInserted(row)` runs.
   *
   * `onInserted` is the waiter binding: it runs INSIDE the transaction, last, before the
   * commit. If it throws, or the commit fails, the transaction rolls back (neither the row nor
   * the hint persists) and `claim` rejects, so the caller must treat a binding made in
   * `onInserted` as undone on ANY rejection. It must be synchronous and must not throw.
   */
  claim(
    principal: Principal,
    input: BridgeClaimInput,
    onInserted: (row: BatchJobRow) => void,
  ): Promise<BridgeClaimResult>;
  /**
   * Moves a hop-due turn's claim to its next attempt (add-bridge-fallback D6), in one
   * transaction under the claim's (owner, agent) advisory lock: the previous row, locked and read
   * only while it is terminal, hop-due, open and of that turn, has its digest read and cleared
   * and its claim closed; the next row is inserted `ON CONFLICT DO NOTHING` with that digest,
   * its slot (or the next free one when an unrelated identical turn took it) and its
   * `requested_max_tokens`, `bridge_attempt` one higher; the tier's drain hint is raised, and
   * `onInserted(row)` runs last, synchronous and non-throwing.
   *
   * It runs NO per-agent or resubmission cap: it replaces the open unit the turn already held,
   * and the digest moves, so no earlier attempt counts as a closed claim. A loser of any race
   * answers `lost` and writes nothing; with every slot held it answers `bridge_capacity`.
   */
  hop(
    principal: Principal,
    input: BridgeHopInput,
    onInserted: (row: BatchJobRow) => void,
  ): Promise<BridgeHopResult>;
  /** The turn's attempts in attempt order (at most `MAX_MODELS_PER_TIER`), without the digest.
   * A bridged row from before the walk (no turn id) is its own turn, matched by id. */
  listTurn(principal: Principal, turnId: string): Promise<BatchJobTurnRow[]>;
  /** The turn's head, its highest attempt, without the digest; null when the turn has none. */
  turnHead(principal: Principal, turnId: string): Promise<BatchJobTurnRow | null>;
  /** The turn's start, attempt 1's `submitted_at`, read by id; null when there is none. */
  turnStart(principal: Principal, turnId: string): Promise<Date | null>;
  /**
   * Ends a hop-due head (D4), as ONE conditional update: its hop-due stamp is cleared, and with
   * `closeClaim` its claim is closed. Of every concurrent caller exactly one gets the row, and
   * every other null: only the winner writes the turn's rows, emits the event and counts it.
   */
  endHopDue(
    principal: Principal,
    headId: string,
    opts: { readonly closeClaim: boolean },
  ): Promise<BatchJobTurnRow | null>;
  /** Stamps `bridge_delivered_at` once, when the first delivery's response finishes. True only
   * for the call that stamped it. */
  stampDelivered(principal: Principal, jobId: string): Promise<boolean>;
  /** Stamps `bridge_closed_at`: the claim stops answering lookups. True only for the call that
   * closed it. */
  closeClaim(principal: Principal, jobId: string): Promise<boolean>;
  /** The owner's open claims (`bridge_closed_at IS NULL`) whose `tier_assigned` is `tierKey`,
   * terminal rows still answering included: what the tier's switch-to-refuse reports. */
  openCountForTier(principal: Principal, tierKey: string): Promise<number>;
  /** Raises the tier's `bridge_drain_until` to `until` if that is later; never lowers it. */
  raiseDrainHint(principal: Principal, tierKey: string, until: Date): Promise<void>;
  /** Moves the tier's `bridge_drain_until` to `now + horizonMs` only when it is unset or less
   * than `aheadMs` ahead of now, so a long-running job keeps the hint ahead while writing about
   * once per `aheadMs`. True when it wrote. */
  keepDrainHintAhead(
    principal: Principal,
    tierKey: string,
    aheadMs: number,
    horizonMs: number,
  ): Promise<boolean>;
}

/** The figures the held read sums (add-bridge-dashboard D2): counts, the oldest running
 * submission, and the running jobs' reserved ceilings (reserved, not spent). */
export interface BridgeHeldTotals {
  running: number;
  /** Finished, waiting to be collected. */
  awaiting: number;
  /** Finished, waiting for the walk's next entry. */
  betweenEntries: number;
  oldestRunningAt: Date | null;
  reservedMicros: number;
  /** Running jobs with no reserved ceiling. */
  unbounded: number;
}

/** The held jobs of one persisted `(tier, provider, model)`. */
export interface BridgeHeldGroup extends BridgeHeldTotals {
  tierAssigned: string | null;
  providerId: string;
  modelId: string;
  /** The same figures over EVERY group of the owner, listed or not, the same on each row: the
   * read returns at most `BRIDGE_HELD_ENTRY_CAP + 1` groups, and a total over those would
   * under-report. */
  overall: BridgeHeldTotals;
}

/** The wait figures of one persisted `(tier, provider, model)` as the store counts them
 * (add-bridge-dashboard D3), over the bridged jobs submitted in a range. Spans are seconds. A
 * turnaround is terminal time minus submission of a `completed` job; the percentiles are over
 * however many there are, and the minimum sample is the caller's judgment. */
export interface BridgeWaitGroup {
  tierAssigned: string | null;
  providerId: string;
  modelId: string;
  completed: number;
  /** Null when no job completed. */
  p50S: number | null;
  p90S: number | null;
  maxS: number | null;
  /** Not terminal yet. */
  open: number;
  /** The age of the oldest open job at the time of the read; null when none is open. */
  oldestOpenS: number | null;
  failed: number;
  expired: number;
  /** Cancelled by the lane at its deadline. */
  deadlineCut: number;
}

/** What the ledger holds for one bridged job (add-bridge-dashboard D8): its rows' cost, and
 * whether a charge above zero in it was computed from estimated usage. */
export interface BridgeJobCharge {
  micros: number;
  estimated: boolean;
}

/**
 * The bridge's operating-view reads (add-bridge-dashboard): read-only aggregates over the
 * owner's bridged jobs and their ledger rows. Owner-scoped like every accessor (invariant 5):
 * every method takes the principal, and another tenant's row is invisible. No method selects,
 * binds or returns the fingerprint digest, a slot or a claim timestamp, and every failure
 * rejects with an error carrying only a SQLSTATE, never a query parameter.
 */
export interface BridgeInsightsAccessor {
  /**
   * The held jobs (an open claim) that are running, finished and waiting to be collected, or
   * between entries, grouped per entry, oldest running first: at most
   * `BRIDGE_HELD_ENTRY_CAP + 1` groups, each carrying the totals over all of them.
   */
  held(principal: Principal): Promise<BridgeHeldGroup[]>;
  /**
   * The bridged jobs SUBMITTED in the range, grouped per entry, the busiest first: at most
   * `BRIDGE_WAIT_ENTRY_CAP + 1` groups.
   */
  waitByEntry(principal: Principal, range: AnalyticsRange): Promise<BridgeWaitGroup[]>;
  /**
   * The recorded batch cost beside the stored synchronous estimate (add-bridge-dashboard D6),
   * over the bridged jobs submitted in the range that completed with a completed item: the sums
   * are the job rows' own columns over the compared turns (those with an estimate), the others
   * are counted by why they are not compared, and nothing is priced or recomputed. No figure is
   * a difference or a ratio.
   */
  economics(principal: Principal, range: AnalyticsRange): Promise<BridgeSummaryView['economics']>;
  /**
   * What the ledger recorded for the bridged jobs submitted in the range that are terminal with
   * their claim closed and no answer ever delivered: jobs that completed an item no agent
   * received, and jobs charged with no result. A job whose claim is still open is waiting, not
   * lost, and is in neither.
   */
  undeliveredSpend(
    principal: Principal,
    range: AnalyticsRange,
  ): Promise<BridgeSummaryView['undelivered']>;
  /**
   * The job facts of those of `jobIds` that are the owner's BRIDGED jobs, by job id: a
   * `/v1/batches` job, another tenant's job and a vanished one are simply absent. No statement
   * is issued for an empty list.
   */
  factsForJobs(
    principal: Principal,
    jobIds: readonly string[],
  ): Promise<Map<string, BridgeRowFacts>>;
  /**
   * Those of `jobIds` that are the owner's bridged jobs of a SUPERSEDED attempt: their turn has
   * a later one (D20). Such an attempt wrote no ledger row of its own, so what it cost is on its
   * job row. No statement is issued for an empty list.
   */
  supersededAmong(principal: Principal, jobIds: readonly string[]): Promise<Set<string>>;
  /**
   * What the ledger recorded for each of `jobIds`, by job id: only the owner's rows, and no
   * entry for a job with none. No statement is issued for an empty list.
   */
  chargeForJobs(
    principal: Principal,
    jobIds: readonly string[],
  ): Promise<Map<string, BridgeJobCharge>>;
}

/** A request-attempt ledger row ready to insert (id pre-allocated; owner forced
 * from the principal at `insertMany`). Records an ADDITIONAL billable call for a
 * request (#14 cascade) at its own immutable snapshot price. */
export type RequestAttemptInsertInput = Omit<
  (typeof requestAttempts)['$inferInsert'],
  'ownerUserId' | 'orgId'
> & { id: string };

/** Per-billable-call cost ledger (#14). Written in batches per principal (owner
 * forced from the principal), idempotent (`ON CONFLICT (id) DO NOTHING`); reads
 * are ownership-scoped (invariant 5). */
export interface RequestAttemptAccessor {
  insertMany(principal: Principal, rows: RequestAttemptInsertInput[]): Promise<void>;
  listForRequest(principal: Principal, requestLogId: string): Promise<RequestAttemptRow[]>;
}

/** Owner-scoped analytics reads over the request-log ledgers (#17, spec §9).
 * Aggregation only — no writes, no cross-owner path. Spend sums BOTH the served
 * `request_log.cost` and the cascade `request_attempt.cost`, with the same
 * per-row µ$ rounding the budget counters use (#16), so dashboard spend
 * reconciles with budgets (invariant 4). */
export interface AnalyticsRange {
  from: Date;
  /** Exclusive upper bound (half-open `[from, to)`). */
  to: Date;
}

export type AnalyticsBucket = 'hour' | 'day' | 'week' | 'month';
export type AnalyticsDimension = 'model' | 'provider' | 'agent' | 'tier';

/** `GET /summary` aggregates. The field NAMES are a stable public contract that did not change
 * when subscriptions stopped being priced (stop-pricing-subscriptions D5); only the WORDS the
 * dashboard paints for them differ, and this is the one place the mapping is written:
 * a row with a NULL cost is rendered **unknown** (`unpricedRequests`, on the listing
 * `unpricedAttempts`, and budget progress `unpricedRows`), and the NULL-provider-kind
 * component (`unknownSpend`) is rendered **unclassified**. */
export interface AnalyticsSummary {
  /** USD, both ledgers, µ$-rounded (matches budgets). */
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
  /** Settled batch items in the range (add-batch-inference). They ARE part of
   * `requests`, `spend` and the token totals — they are spend the owner incurred —
   * so this count makes their share visible rather than silent, and marks the
   * population every latency figure must exclude (a job's wall time is hours). */
  batchRequests: number;
  /** Served-request classification by served cost: 0 / >0 / null. A zero-cost request
   * that was billed (`billed` true or NULL) and is NOT included (below): a free model, a
   * `local` or provider-free row, or a legacy row whose kind and source were never
   * recorded. A `billed = false` request is counted in `notBilledRequests` instead
   * (zero-cost-unbilled-errors), a plan row in `includedRequests`. */
  freeRequests: number;
  /** Zero-cost requests that ran and were served by a plan: their `provider_kind` snapshot is
   * `subscription` OR their `price_source` is `included` (a flat-rate custom endpoint), the
   * second arm also catching a subscription row recorded at 0 before subscriptions stopped
   * being priced. Additive beside `freeRequests`, which no longer counts them, so
   * free + notBilled + paid + unpriced + included = requests. A NULL-cost row stays
   * unpriced and a row with neither a kind nor a source is never inferred included
   * (stop-pricing-subscriptions D4). */
  includedRequests: number;
  /** Requests no provider ran (`billed = false`): pre-commit errors or cancels that
   * were never sent or were rejected. Additive beside `freeRequests`; they are inside
   * `requests`, `errorCount` and the token totals as before, and contribute $0 spend. */
  notBilledRequests: number;
  /** Total priced (cost > 0) requests — retained so existing consumers keep working;
   * the subscription/cash split below is additive beside it. */
  paidRequests: number;
  unpricedRequests: number;
  /** Priced requests served by a `subscription`-kind provider: recorded BEFORE subscriptions
   * stopped being priced (a plan row recorded since is cost 0 and adds none; it is in
   * `includedRequests`). */
  subscriptionPricedRequests: number;
  /** Priced requests that are money owed (includes unclassified rows). */
  cashPricedRequests: number;
  /** USD: the portion of `spend` whose components (either ledger) were priced
   * `native_family` — component-only arithmetic, same µ$ rounding
   * (add-native-price-fallback). Zero when none. */
  /** Estimate-priced spend within the CASH component only — deliberately narrower than
   * the budget reader's per-basis estimate figure; do not unify them. */
  nativeFamilySpend: number;
  /** Spend components. `spend` above is cash + unknown (what a `cash`-basis budget
   * meters); these expose the partition so any basis can be reconstructed and so a
   * presentation layer can show a pure-cash figure without inferring one. */
  cashSpend: number;
  /** The API-equivalent value of subscription rows recorded BEFORE subscriptions stopped being
   * priced. A plan row recorded since is cost 0 and adds nothing, so this figure stops growing
   * and is never recomputed, backfilled or zeroed at read time (invariant 4). Not part of
   * `spend`. */
  subscriptionSpend: number;
  /** Spend on rows with a NULL provider kind (recorded before the snapshot existed): inside
   * `spend`, never described as cash. Rendered `unclassified`; NOT the null-cost count. */
  unknownSpend: number;
}

/** The four recorded token components, summed over BOTH ledgers.
 *
 * Reported as components rather than one total, matching how the summary has always
 * exposed them: `input_tokens` is recorded as *uncached* input (the adapter subtracts
 * cached tokens out — see `translate/usage.ts`), so a single "tokens" figure that dropped
 * the cache components would badly under-report a cached workload while looking precise.
 *
 * Both ledgers, because an escalated cascade attempt consumed tokens the user was billed
 * for. Note this is NOT the same population reported spend uses — spend additionally
 * excludes subscription-backed rows — so a cost-per-token reading is cash spend against
 * all work. */
export interface AnalyticsTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface AnalyticsTimeseriesPoint extends AnalyticsTokens {
  /** UTC-aligned bucket start. */
  bucket: Date;
  requests: number;
  spend: number;
  errorCount: number;
  fallbackCount: number;
  escalatedCount: number;
}

export interface AnalyticsBreakdownRow extends AnalyticsTokens {
  /** Dimension id / tier key (`''` when the dimension is null on the row). */
  key: string;
  /** Owner-scoped human label, null if the catalog row was deleted. */
  label: string | null;
  spend: number;
  /** Served requests only — an attempt is a billable call, not a user request. */
  requests: number;
  /** Tokens from rows whose usage was ESTIMATED rather than reported by the provider.
   * A component of the totals above, never subtracted from them: excluding them would
   * understate real work and make the ranking depend on how well a provider reports. */
  estimatedTokens: number;
}

/** What a breakdown is ranked — and therefore TRUNCATED — by. The ranking has to happen
 * where rows are discarded: selecting the top N by spend and re-sorting them by tokens
 * silently omits anything that ranks highly on tokens and poorly on spend. */
/** What a breakdown is RANKED and truncated by. `requests` exists because a
 * dimension cannot honestly be ranked by a quantity it is not being displayed
 * for: the default is spend at limit 10, so an agent issuing high volume on
 * free, local or fully-cached routes accrues near-zero spend and is truncated
 * out of a request-volume view entirely (add-agent-request-attribution). */
export type AnalyticsMetric = 'spend' | 'tokens' | 'requests';

export interface AnalyticsRequestsCursor {
  /** Full-precision `created_at::text` (µs), NOT a millisecond-truncated JS Date —
   * so a batch of rows sharing one `now()` timestamp pages exactly once (E3). */
  createdAt: string;
  id: string;
}

export interface AnalyticsRequestsQuery {
  from: Date;
  to: Date;
  limit: number;
  cursor?: AnalyticsRequestsCursor;
  status?: string;
  /** Match ANY of these decision layers (the dashboard's multi-value chips). */
  decisionLayers?: string[];
  escalated?: boolean;
  /** Execution mode (add-batch-inference): `sync` excludes settled batch items,
   * `batch` returns only them. A row predating `price_mode` reads as `sync`. */
  mode?: 'sync' | 'batch';
  /** Exactly one owned job's items — the live band's targeted existence read.
   * Another tenant's job id simply matches nothing (the range is owner-scoped). */
  batchId?: string;
  /** Exactly the rows whose RECORDED `agent_id` equals this
   * (add-agent-request-attribution). `agent_id` is denormalized with NO foreign
   * key, so this matches on the recorded value, not on a live agent: a DELETED
   * agent's history still returns (labelled null), and a FOREIGN id returns only
   * the caller's own rows that happen to carry it — the owner scope, applied
   * alongside this, is what makes that safe. */
  agentId?: string;
  /** Exactly the rows recorded with this client tag (add-request-id-echo-and-tag). */
  clientTag?: string;
  /** Exactly the row with this id, if the principal owns it. */
  requestId?: string;
}

/** A request-log row enriched for the dashboard listing: owner-scoped labels
 * (id fallback when a catalog row is gone) + this request's attempt cost in µ$
 * so the UI can show `total = round(cost×1e6) + attemptCostMicros`. */
export type AnalyticsRequestRow = RequestLogRow & {
  modelLabel: string | null;
  providerLabel: string | null;
  agentLabel: string | null;
  attemptCostMicros: number;
  /** True when the served row OR any per-attempt row was priced `native_family`
   * (add-native-price-fallback) — an estimate in the combined total is never
   * invisible. */
  priceEstimated: boolean;
};

export interface AnalyticsRequestsPage {
  rows: AnalyticsRequestRow[];
  nextCursor: string | null;
}

/** A live, in-flight request surfaced from the ephemeral registry (add-inflight-
 * requests). A DISTINCT partial shape — metadata only, NEVER the durable
 * `RequestLogRow` with its fields optionalized, and `running` is not a durable
 * status. `startedAt` is epoch milliseconds (it drives the client-side latency
 * tick and the newest-first ordering). */
export interface InflightRequestRow {
  id: string;
  startedAt: number;
  decisionLayer: string;
  tierAssigned: string | null;
  modelLabel: string | null;
  providerLabel: string | null;
  protocol: string;
  status: 'running';
  /** The owning agent's id (never its name), null when the request has none
   * (add-live-concurrency-view). */
  agentId: string | null;
  /** Whether the client asked for a streamed response. */
  stream: boolean;
  /** Epoch ms of the client-visible first token, null until then and for ever for a
   * buffered request. Set once, from the proxy's recorded commit instant. */
  firstTokenAt: number | null;
  /** Derived, never stored: `waiting` (streamed, no first token yet), `streaming`
   * (first token received), `running` (a buffered request has no phase to report). */
  phase: 'waiting' | 'streaming' | 'running';
}

/** The in-flight read envelope: a bounded, newest-first item list plus
 * completeness flags so a consumer never mistakes a degraded/capped poll for
 * "settled" — a live row absent from a non-authoritative snapshot must be
 * retained, not settled (add-inflight-requests). */
export interface InflightSnapshot {
  items: InflightRequestRow[];
  /** False when the snapshot could not be taken from a healthy registry (Redis
   * down/hung) — distinguishes an authoritative empty from a degraded empty. */
  available: boolean;
  /** True when the owner has more live entries than the returned cap. */
  truncated: boolean;
  /** The owner index's cardinality read with the slice: an UPPER BOUND on live
   * requests (expired members are reclaimed by the sweep, not at read time), null when
   * the read was unavailable. Consumers show it as approximate and ignore it when
   * `truncated` is false (add-live-concurrency-view). */
  total?: number | null;
}

/** Owner-scoped analytics aggregation reads (#17). Every method is scoped to the
 * principal (invariant 5) — no unscoped-by-owner fetch, no cross-tenant path. */
/** Auto-performance aggregation over the decision-telemetry columns
 * (add-auto-performance-view). Counts are DISJOINT partitions; savings math
 * happens in the accessor as per-row integer micro-dollars against the
 * caller-resolved counterfactual rates (null = basis unresolvable → no query). */
export interface AutoCounterfactualRates {
  inputPer1m: number;
  outputPer1m: number;
  cacheReadPer1m: number | null;
  cacheWritePer1m: number | null;
}
export interface AutoSavingsTotals {
  /** Monetary totals are null (unknown, never $0) when zero rows were costable
   * — coverage (`rows`/`uncostedRows`) is still reported (r3-High-2). */
  rows: number;
  /** Quality-passed rows left out of the saving because they cannot be costed: a null
   * recorded cost, cache tokens against a basis with no cache rate, or (stop-pricing-
   * subscriptions D9) a cheap leg served at the included state (a plan: its fee is sunk, so the
   * true saving is unknowable), on the row or an attempt linked to it. */
  uncostedRows: number;
  netMicros: number | null;
  grossMicros: number | null;
  excessMicros: number | null;
}
/** Per-agent L1 signal quality (add-auto-signal-honesty): modal 2-decimal
 * score-bucket concentration over the agent's AMBIGUOUS rows in range (all
 * epochs — threshold moves change bands, not scores). `collapsed` is a
 * tri-state verdict: true (>= SIGNAL_QUALITY_MIN_ROWS ambiguous rows AND
 * modal share >= SIGNAL_QUALITY_COLLAPSE_SHARE), false (assessed, below the
 * share), null (insufficient evidence — never an accusation). Modal fields
 * are null at zero ambiguous rows (defined shape, never NaN). `label` is
 * owner-scoped; keyless/deleted/foreign ids resolve to null. */
export interface AgentSignalQuality {
  agentId: string | null;
  label: string | null;
  bandedRows: number;
  ambiguousRows: number;
  distinctScores: number;
  modalScore: number | null;
  modalShare: number | null;
  collapsed: boolean | null;
}
/** v1 DISPLAY heuristics (add-auto-signal-honesty) — conservative product
 * choices, NOT statistical bounds (codex r1-Low-7). Centralized so a future
 * tuning change edits one place. */
export const SIGNAL_QUALITY_MIN_ROWS = 50;
export const SIGNAL_QUALITY_COLLAPSE_SHARE = 0.5;
/** One class row of the workload mix (add-workload-telemetry D6). */
export interface WorkloadMixClass {
  /** A taxonomy class or the telemetry-only `none`. */
  class: string;
  /** In-range classified PARENT rows (0 for a class reachable only through attempts). */
  requests: number;
  /** In-range parent rows with a null cost. */
  unpricedRequests: number;
  /** In-range attempt rows (under a classified parent) with a null cost. */
  unpricedAttempts: number;
  /** In-range parent rows the workload stage ROUTED for this class
   * (`decision_layer = 'workload'`, add-workload-routing); `none` is always 0. */
  routed: number;
  /** Reported-total basis (cash + unknown, subscription excluded, BOTH ledgers,
   * per-row integer micro-dollars, each ledger in its own range); null ONLY
   * when the class has no non-null-cost component (all-unpriced) — an all-free
   * class reads 0. */
  spendUsd: number | null;
}

/** The workload mix block of the auto aggregation (add-workload-telemetry D6):
 * what kinds of work `auto` carried, over the SAME owner/range population as
 * the rest of the aggregation. Legacy rows (null class) are invisible to the
 * per-class figures and counted in `unclassified`. */
export interface WorkloadMix {
  /** In-range parent rows with a non-null workload class (the denominator). */
  evaluated: number;
  /** In-range parent rows with a structural verdict but a null workload class
   * (pre-capture or classifier fault — not distinguishable from the columns). */
  unclassified: number;
  /** RANGE-INDEPENDENT: the tenant's earliest workload-classified row (ISO) or null. */
  since: string | null;
  /** Distinct `workload_revision` values among in-range evaluated PARENT rows,
   * ordered lexicographically — governs request/share comparability only. */
  revisions: { revision: string; requests: number }[];
  /** Present classes (union of classified parents and attempt-inherited classes),
   * ordered by requests desc, then class slug asc. */
  classes: WorkloadMixClass[];
}

export interface AutoPerformanceData {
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
  /** L2 semantic slice (add-semantic-dashboard D4). `evaluated` = `semantic_band`
   * non-null; `routed` = `decision_layer='semantic'` by band; `outcomes` = the
   * routed terminal-status split (DISJOINT + EXHAUSTIVE — sums to the routed
   * total); `source` = bundled/learned over evaluated. All zero on legacy rows
   * (semantic columns null), so the view stays invisible until L2 runs. */
  semantic: {
    evaluated: number;
    routed: { high: number; low: number };
    outcomes: { success: number; fallback: number; error: number; cancelled: number };
    source: { bundled: number; learned: number };
  };
  fallthrough: number;
  series: { bucket: string; high: number; low: number; ambiguous: number }[];
  /** RANGE-INDEPENDENT: the tenant's earliest banded row ever (ISO), or null. */
  telemetrySince: string | null;
  /** Present only when counterfactual rates were supplied. */
  savings: AutoSavingsTotals | null;
  /** Per-agent signal quality over the SAME range-bounded banded population
   * (add-auto-signal-honesty) — one entry per agent with a banded row. */
  signalQuality: AgentSignalQuality[];
  /** Workload mix (add-workload-telemetry D6). */
  workloadMix: WorkloadMix;
  /** Disjoint per-stage exits (redesign-auto-routing-pipeline D6): the SAME
   * banded population as `evaluated`, partitioned by the stage that ROUTED each
   * row on `decision_layer` alone. Every key but `default` is an equality;
   * `default` is the complement, so the five sum to `evaluated` by construction
   * (a banded row the proxy never writes on the auto path — a seeded `explicit`
   * or `header` — lands in `default`, not in a gap). The band-qualified figures
   * stay SUBSETS: `fallthrough` ⊆ `default`, `cascade.requests` ⊆ `cascade`,
   * `semantic.routed` ⊆ `semantic`. Always present; 0, never null, at zero
   * evaluated rows. */
  exits: {
    workload: number;
    structural: number;
    semantic: number;
    cascade: number;
    default: number;
  };
}

/** Which population a calibration read selects (add-per-agent-calibration).
 *
 * Membership is legislated EXPLICITLY rather than emerging from the scope
 * stamp, because the stamp answers "which pair decided this row" and that is a
 * different question from "whose evidence is this row". Before an agent has a
 * pair the honest answer to the second is BOTH — the tenant pair is what
 * governs it — and conflating the two deadlocks bootstrap: an unpromoted agent
 * has no agent-scoped rows, so it could never earn a first pair.
 *
 * - `tenant` — rows whose agent holds no pair of its own, at the tenant epoch.
 *   Null-scoped rows count here: they predate the column, and agent pairs did
 *   not exist then, so reading them as tenant-scoped is sound and is what keeps
 *   the migration from discarding every tenant's evidence window.
 * - `agent-bootstrap` — one unpromoted agent's OWN tenant-scoped rows. Overlaps
 *   the tenant selection deliberately, and only until that agent is promoted.
 * - `agent` — one promoted agent's rows, agent-scoped only, at the AGENT's
 *   epoch. Never accepts a null scope: a null there would be a pre-migration
 *   row, which no agent pair decided. */
export type CalibrationMembership =
  | { kind: 'tenant' }
  | { kind: 'agent-bootstrap'; agentId: string }
  | { kind: 'agent'; agentId: string };

export interface AnalyticsAccessor {
  summary(principal: Principal, range: AnalyticsRange): Promise<AnalyticsSummary>;
  timeseries(
    principal: Principal,
    range: AnalyticsRange,
    bucket: AnalyticsBucket,
  ): Promise<AnalyticsTimeseriesPoint[]>;
  breakdown(
    principal: Principal,
    range: AnalyticsRange,
    dimension: AnalyticsDimension,
    limit: number,
    /** Ranks AND truncates by this. Ranking after truncation would drop rows that lead on
     * the chosen metric but not on spend — see `AnalyticsMetric`. */
    metric: AnalyticsMetric,
  ): Promise<AnalyticsBreakdownRow[]>;
  /** The by-model timeseries (add-model-stack-chart): the owner's top `limit` models by
   * `metric` over the range, each with per-bucket values, and one folded series for every
   * other model. Reads the `model` breakdown's two-ledger population and ranks it with the
   * breakdown's own ranking, so a series' `total` equals that model's breakdown row and the
   * totals plus `other` equal the summary. Points are per bucket (never cumulative) and sparse;
   * a model with a zero total on the metric is never a series. Owner-scoped on both ledgers and
   * on the label lookup; reads only recorded cost. */
  modelStack(
    principal: Principal,
    range: AnalyticsRange,
    bucket: AnalyticsBucket,
    metric: ModelStackMetric,
    limit: number,
  ): Promise<ModelStackView>;
  listRequests(principal: Principal, query: AnalyticsRequestsQuery): Promise<AnalyticsRequestsPage>;
  autoPerformance(
    principal: Principal,
    range: AnalyticsRange,
    bucket: AnalyticsBucket,
    counterfactual: AutoCounterfactualRates | null,
  ): Promise<AutoPerformanceData>;
  /** Edge-zone calibration evidence (add-auto-threshold-calibration): counts
   * over the tenant's quality-DECIDED, threshold-source, CURRENT-EPOCH
   * ambiguous cascade rows in the window. Fail-closed populations — a pass is
   * served+scored+non-escalated with a null escalation source; a failure is
   * `escalation_source = 'quality_gate'`; everything else is invisible. */
  calibrationStats(
    principal: Principal,
    range: AnalyticsRange,
    args: {
      high: number;
      low: number;
      edgeWidth: number;
      epoch: number;
      /** WHOSE evidence to count (add-per-agent-calibration). Omitted = the
       * tenant's, which is every caller that predates the agent scope. */
      scope?: CalibrationMembership;
    },
  ): Promise<CalibrationEdgeStats>;
  /** PER-AGENT calibration evidence (add-per-agent-calibration-evidence) over the
   * SAME population `calibrationStats` consumes — the shared predicate builders
   * are the mechanism, so the instrument cannot drift from what the calibrator
   * counts. `range` is the CALIBRATION window, never the caller's analytics
   * range: the two answer different questions and agreeing on a fixture while
   * diverging in production is exactly the failure this read exists to avoid. */
  calibrationEvidence(
    principal: Principal,
    range: AnalyticsRange,
    args: { high: number; low: number; edgeWidth: number; epoch: number },
  ): Promise<CalibrationEvidenceData>;
}

export interface CalibrationEdgeStats {
  highEdge: { samples: number; failures: number };
  lowEdge: { samples: number; failures: number };
}

/** One edge under both epoch views. `currentEpoch` is what the calibrator can act
 * on now; `window` is every decided edge row in the calibration window whatever
 * its epoch. Reporting one without the other is the dishonesty this shape exists
 * to prevent: `currentEpoch` alone hides evidence that exists after an epoch bump,
 * `window` alone overstates what is usable. */
export interface CalibrationEdgeViews {
  currentEpoch: { samples: number; failures: number };
  window: { samples: number; failures: number };
}

/** Evidence for one agent (or the tenant total). `middleRows` counts decided
 * ambiguous rows in NEITHER edge zone — without it a zero on both edges cannot be
 * told apart from no traffic, undecided traffic, or confident-band traffic. */
export interface CalibrationEvidenceEntry {
  agentId: string | null;
  label: string | null;
  highEdge: CalibrationEdgeViews;
  lowEdge: CalibrationEdgeViews;
  middleRows: { currentEpoch: number; window: number };
}

export interface CalibrationEvidenceData {
  /** Summed over EVERY agent in the population, BEFORE `agents` is truncated —
   * a total over the visible subset would under-report the one figure the
   * calibrator actually evaluates (fix-calibration-evidence-honesty). */
  total: CalibrationEvidenceEntry;
  agents: CalibrationEvidenceEntry[];
  /** The agent list hit its bound and is a top-N by window evidence. */
  truncated: boolean;
}

/** Per-tenant automatic-routing layer preference (#20) + threshold
 * calibration (add-auto-threshold-calibration). Absent = inherit the
 * instance capability. The calibrated quad travels together (all null or
 * all set); `calibrationEpoch` bumps on every threshold event and is
 * stamped onto evaluated request rows at decision time. */
export interface RoutingSettingsValue {
  structuralEnabled: boolean;
  cascadeEnabled: boolean;
  /** L2 preference (add-semantic-routing); semantic⇒structural holds. */
  semanticEnabled: boolean;
  /** L2 learning preference (add-semantic-learning); learning⇒semantic holds.
   * `epoch` = revocation counter, `generation` = active learned-state version. */
  semanticLearningEnabled: boolean;
  semanticLearningEpoch: number;
  semanticLearningGeneration: number;
  calibrationEnabled: boolean;
  calibratedHigh: number | null;
  calibratedLow: number | null;
  calibratedAnchorHigh: number | null;
  calibratedAnchorLow: number | null;
  calibrationEpoch: number;
  /** Tenant MEMBERSHIP generation (add-per-agent-calibration). Advances when an
   * agent of this tenant gains or loses its own pair — i.e. when the tenant's
   * own evidence population changes. The tenant's conditional write CASes it,
   * so a sweep cannot commit a move computed from evidence that has since
   * changed hands. */
  membershipGeneration: number;
  /** The sticky hold's switch (add-sticky-auto-routing); false unless the tenant set it. */
  stickyEnabled: boolean;
}

/** The upsert input: layer flags required (the existing PUT contract);
 * `calibrationEnabled` optional — OMISSION PRESERVES the stored flag, and
 * the upsert NEVER touches the calibrated quad or epoch. */
export interface RoutingSettingsUpsert {
  structuralEnabled: boolean;
  cascadeEnabled: boolean;
  /** Optional (pre-change clients omit it): omission PRESERVES the stored
   * value — except `structuralEnabled:false`, which also clears semantic in
   * the same atomic upsert (dependency-down; add-semantic-routing D7). */
  semanticEnabled?: boolean;
  /** Optional (pre-change clients omit it): omission PRESERVES the stored
   * value — except when `semanticEnabled` resolves false, which also clears
   * learning in the same atomic upsert (dependency-down; add-semantic-learning). */
  semanticLearningEnabled?: boolean;
  calibrationEnabled?: boolean;
  /** Optional: omission PRESERVES the stored value — except `structuralEnabled:false`, which
   * also clears it in the same atomic upsert (add-sticky-auto-routing). */
  stickyEnabled?: boolean;
}

/** The calibrated quad as written by the calibrator (all four together). */
export interface CalibratedQuad {
  high: number;
  low: number;
  anchorHigh: number;
  anchorLow: number;
}

/** The observed state a conditional calibration write is predicated on —
 * any mismatch (concurrent disable/revert/rebase) skips the write. */
export interface CalibrationExpectedState {
  enabled: boolean | null; // null = don't require the flag (revert/rebase)
  high: number | null;
  low: number | null;
  anchorHigh: number | null;
  anchorLow: number | null;
  epoch: number;
  /** The membership generation the EVIDENCE was read under
   * (add-per-agent-calibration). Omitted by callers that are not acting on
   * evidence — hygiene and revert retreat to the level above and are correct
   * whatever the population did. */
  membershipGeneration?: number;
}

/** A tenant surfaced by the calibration sweeps. */
export interface CalibrationSweepTenant {
  ownerUserId: string;
  value: RoutingSettingsValue;
}

/** One agent's calibration state, as the per-agent sweep sees it
 * (add-per-agent-calibration). */
export interface CalibrationSweepAgent {
  id: string;
  ownerUserId: string;
  /** For the read surface; the sweep itself never needs it. */
  name?: string;
  calibratedHigh: number | null;
  calibratedLow: number | null;
  calibratedAnchorHigh: number | null;
  calibratedAnchorLow: number | null;
  calibrationEpoch: number;
}

/** The agent-side conditional-write state (add-per-agent-calibration). */
export interface AgentCalibrationExpectedState {
  high: number | null;
  low: number | null;
  anchorHigh: number | null;
  anchorLow: number | null;
  epoch: number;
}

/** The TENANT state an agent PROMOTION is pinned to (design Decision 7).
 *
 * Only a promotion carries this: it is deriving a value FROM the tenant pair,
 * so a tenant move that lands first must make it fail rather than produce a
 * pair that is stale on arrival. A hygiene clear or an operator revert passes
 * null — both are retreats to the level above and are correct against ANY
 * parent, and requiring the old tuple would make them unable to clear exactly
 * the stale pairs they exist to clear. */
export interface TenantPin {
  high: number | null;
  low: number | null;
  epoch: number;
  membershipGeneration: number;
}

export interface AgentCalibrationAccessor {
  /** Every agent of this tenant, with its calibration state. Owner-scoped. */
  listForCalibration(principal: Principal): Promise<CalibrationSweepAgent[]>;
  /** EVERY agent holding a pair, across all tenants, regardless of any tenant's
   * calibration flag — the hygiene pass must retire a stale pair even for a
   * tenant that has since switched calibration off, or a disabled tenant's
   * agent pair could lurk and silently reactivate. Trusted-scheduler scope. */
  listWithCalibratedPair(): Promise<CalibrationSweepAgent[]>;
  /** How alive an agent is in the window, for the starvation rail. `rows` is
   * every request it made; `decidedAmbiguous` is the calibration population at
   * its own scope. An agent with rows but no decided ambiguous rows has been
   * silenced BY ITS PAIR; an agent with neither is simply not being used, and
   * clearing its pair would punish absence rather than repair a ratchet. */
  activity(principal: Principal, agentId: string, range: AnalyticsRange): Promise<{ rows: number }>;
  /** Write (or clear) one agent's pair under the two-sided CAS.
   *
   * Locks `routing_settings` FIRST, then the agent row — the fixed order that
   * keeps the lock graph acyclic, since the tenant write takes only the first.
   * Bumps `membership_generation` iff this is a real null-transition, so a
   * repeated or no-op revert cannot manufacture failed tenant writes.
   *
   * Returns false when any condition fails; callers treat that as "a concurrent
   * writer won" and retry on the next occurrence. */
  setCalibrated(
    principal: Principal,
    agentId: string,
    quad: CalibratedQuad | null,
    expected: AgentCalibrationExpectedState,
    /** Promotion pins the parent; clear and revert pass null. */
    tenantPin: TenantPin | null,
    events: ThresholdCalibrationEventInput | ThresholdCalibrationEventInput[],
  ): Promise<boolean>;
}

export interface ThresholdCalibrationEventInput {
  trigger: 'calibrator' | 'revert' | 'rebase';
  oldHigh: number;
  oldLow: number;
  newHigh: number;
  newLow: number;
  anchorHigh: number;
  anchorLow: number;
  windowFrom?: Date | null;
  windowTo?: Date | null;
  edge?: 'high' | 'low' | null;
  edgeSamples?: number | null;
  edgeFailures?: number | null;
  reason: string;
}

export interface ThresholdCalibrationEventRowView {
  id: string;
  trigger: string;
  oldHigh: number;
  oldLow: number;
  newHigh: number;
  newLow: number;
  anchorHigh: number;
  anchorLow: number;
  windowFrom: string | null;
  windowTo: string | null;
  edge: string | null;
  edgeSamples: number | null;
  edgeFailures: number | null;
  reason: string;
  createdAt: string;
  /** Which agent this event concerns (add-per-agent-calibration); null = a
   * TENANT-scope event, which is every event written before the column. The
   * per-edge cooldown reads it, so a tenant move never places an agent's edge
   * in cooldown and one agent's move never places another's. */
  agentId: string | null;
}

/** Owner-scoped read/upsert of the tenant's auto-layer preference (one row per
 * owner) + the calibration write/sweep surface. `get` returns null when the
 * tenant has no preference. `setCalibrated` is the CONDITIONAL row-locked
 * write (calibrator move / revert / rebase): it applies `quad` (or clears on
 * null), bumps the epoch, and returns false — writing nothing — when the row
 * no longer matches `expected`. The two list methods are system-scope sweep
 * enumerations (trusted scheduler); every per-tenant statement elsewhere is
 * ownership-predicated. */
export interface RoutingSettingsAccessor {
  get(principal: Principal): Promise<RoutingSettingsValue | null>;
  upsert(principal: Principal, value: RoutingSettingsUpsert): Promise<RoutingSettingsValue>;
  setCalibrated(
    principal: Principal,
    quad: CalibratedQuad | null,
    expected: CalibrationExpectedState,
    events:
      | ThresholdCalibrationEventInput
      | ThresholdCalibrationEventInput[]
      | ((
          observed: RoutingSettingsValue,
        ) => ThresholdCalibrationEventInput | ThresholdCalibrationEventInput[]),
  ): Promise<boolean>;
  /** The USER-WINS clear (revert, r3-Med-2): one transaction that locks the
   * row and clears WHATEVER pair is present — no pre-read expected state, so
   * a calibrator move landing mid-flight cannot make the user's revert a
   * silent no-op. Returns false (no event) only when no pair existed. */
  clearCalibrated(
    principal: Principal,
    eventOf: (observed: RoutingSettingsValue) => ThresholdCalibrationEventInput,
  ): Promise<boolean>;
  listCalibrationEnabled(): Promise<CalibrationSweepTenant[]>;
  listWithCalibratedPair(): Promise<CalibrationSweepTenant[]>;
  /** The learning sweep's APPLY (add-semantic-learning D5): in ONE row-locked
   * transaction, CAS the tenant's `(epoch, generation)` against `expected`, insert
   * the audit under its unique `occurrenceId`, and advance `generation` to
   * `event.generation` (= expected.generation + 1). Idempotent — see
   * {@link SemanticLearningApplyResult}. */
  recordLearningApply(
    principal: Principal,
    expected: SemanticLearningExpectedState,
    event: SemanticLearningEventInput,
  ): Promise<SemanticLearningApplyResult>;
  /** Audit a `discard_revision` (D9): insert the scalars-only row idempotently on
   * its `occurrenceId`; NO generation/epoch change. Returns false when this
   * occurrence was already audited. */
  recordLearningDiscard(principal: Principal, event: SemanticLearningEventInput): Promise<boolean>;
  /** System-scope sweep enumeration (trusted scheduler) — the learning-enabled tenants. */
  listSemanticLearningEnabled(): Promise<SemanticLearningSweepTenant[]>;
  /** User revert (D4/5.2): in one row-locked transaction bump the revocation
   * epoch (E→E+1), reset the generation to 0, and audit `revert`. Postgres-FIRST:
   * the bump makes any in-flight sweep's CAS fail and every reader's `readActive`
   * gate out the old epoch, so the Redis delete that follows is best-effort. Returns
   * the NEW `(epoch, generation)` coordinates, or null when the tenant has no row. */
  revertLearning(
    principal: Principal,
    reason: string,
  ): Promise<{ epoch: number; generation: number } | null>;
}

/** Owner-scoped calibration history reads (the writes ride `setCalibrated`'s
 * transaction). */
export interface CalibrationEventsAccessor {
  list(
    principal: Principal,
    limit: number,
    /** Narrow to ONE scope (add-per-agent-calibration): an agent id for that
     * agent's events, `'tenant'` for the tenant's own, omitted for both in one
     * chronological order. Always owner-scoped first, so a foreign agent id
     * selects nothing rather than disclosing another tenant's history. */
    scope?: string,
  ): Promise<ThresholdCalibrationEventRowView[]>;
}

/* ---- semantic learning (add-semantic-learning: the sweep's Postgres half) ---- */

/** The `(epoch, generation)` an apply is predicated on (D5 CAS). */
export interface SemanticLearningExpectedState {
  epoch: number;
  generation: number;
}

/** A scalars-only sweep audit row input (invariant 8 — never a vector). Drift /
 * similarity are cosine scalars in [0, 2]; `occurrenceId` is the deterministic
 * idempotency key. For an `apply`, `epoch`/`generation` are the RESULTING coords
 * (generation = G+1); for a `discard_revision`, the unchanged current coords. */
export interface SemanticLearningEventInput {
  occurrenceId: string;
  trigger: 'apply' | 'discard_revision' | 'revert';
  epoch: number;
  generation: number;
  highSamples?: number;
  lowSamples?: number;
  highDrift?: number | null;
  lowDrift?: number | null;
  highSimilarity?: number | null;
  lowSimilarity?: number | null;
  reason: string;
}

/** A tenant surfaced by the learning sweep. */
export interface SemanticLearningSweepTenant {
  ownerUserId: string;
  value: RoutingSettingsValue;
}

/** `applied` = CAS held, generation bumped, audited. `duplicate` = this
 * occurrence already committed (crash-after-commit retry) — the caller promotes.
 * `stale` = a concurrent revert/apply moved the coordinates — the caller skips. */
export type SemanticLearningApplyResult = 'applied' | 'duplicate' | 'stale';

export interface SemanticLearningEventRowView {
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

/** Owner-scoped learning history reads (the writes ride the sweep's transaction). */
export interface SemanticLearningEventsAccessor {
  list(principal: Principal, limit: number): Promise<SemanticLearningEventRowView[]>;
  /** The newest `apply` row (or null) — a TARGETED query (not a top-N scan) so a
   * flurry of discard/revert rows can never hide the last apply from the sweep's
   * crash-recovery + cooldown checks (clink impl High-1/Med-6). */
  lastApply(principal: Principal): Promise<SemanticLearningEventRowView | null>;
}

/* ---- body-capture (add-body-capture, invariant 8's opt-in door) ---- */

export type BodyCaptureMode = 'off' | 'errors_only' | 'all';
export type BodyCaptureOverride = 'always' | 'never';

export interface BodyCaptureSettingsValue {
  mode: BodyCaptureMode;
  retentionDays: number | null;
  captureEpoch: number;
  droppedCount: number;
  lastPurgeAt: Date | null;
  lastPurgeCount: number;
}

export interface BodyCaptureSettingsUpsert {
  mode: BodyCaptureMode;
  /** Omitted preserves the stored value; explicit null = infinite (the caller
   * enforces the keep-forever consent guard before it reaches here). */
  retentionDays?: number | null;
}

/** The per-request capture context the proxy loads at prepare time — ONE query
 * (settings ⟕ agent override). `epoch` is echoed into drafts for revocation. */
export interface BodyCaptureContext {
  mode: BodyCaptureMode;
  override: BodyCaptureOverride | null;
  retentionDays: number | null;
  epoch: number;
}

/** CIPHERTEXT insert item — the writer encrypts before it reaches the port.
 * `epoch`/`capturedAt` feed the guarded insert's revocation checks. */
export interface RequestBodyInsertItem {
  requestLogId: string;
  direction: 'request' | 'response';
  contentEncrypted: string;
  bytes: number;
  truncated: boolean;
  partial: boolean;
  epoch: number;
  capturedAt: Date;
}

export interface RequestBodyView {
  direction: 'request' | 'response';
  contentEncrypted: string;
  bytes: number;
  truncated: boolean;
  partial: boolean;
  createdAt: Date;
}

export interface BodyCaptureAccessor {
  /** Null = no row = mode 'off' (fail-closed). */
  getSettings(principal: Principal): Promise<BodyCaptureSettingsValue | null>;
  upsertSettings(
    principal: Principal,
    value: BodyCaptureSettingsUpsert,
  ): Promise<BodyCaptureSettingsValue>;
  /** One query: settings row + the agent's override. Missing row ⇒ mode off. */
  captureContext(principal: Principal, agentId: string | null): Promise<BodyCaptureContext>;
  /** Batched drop accounting from the writer (upserts the row at 'off'). */
  incrementDropped(principal: Principal, by: number): Promise<void>;
  /** GUARDED insert (D9): one transaction locks the owner's settings row FOR
   * UPDATE, re-reads epoch/tombstones/retention post-lock, discards stale,
   * tombstoned, or already-expired items (counted), inserts the rest. A missing
   * settings row discards everything (fail-closed). */
  insertBodies(
    principal: Principal,
    items: readonly RequestBodyInsertItem[],
  ): Promise<{ inserted: number; discarded: number }>;
  listForRequest(principal: Principal, requestLogId: string): Promise<RequestBodyView[]>;
  /** Delete + tombstone under the same owner lock; false when nothing existed
   * AND no tombstone was needed (unknown/foreign id). */
  deleteForRequest(principal: Principal, requestLogId: string): Promise<boolean>;
  /** Batched existence for the listing's `hasBodies` (no N+1). */
  existsForRequests(principal: Principal, requestLogIds: readonly string[]): Promise<Set<string>>;
  /** Purge-all / disable-with-purge: bumps the epoch and deletes every body,
   * stamping last_purge — one locked transaction. Returns the purged count. */
  purgeAll(principal: Principal): Promise<number>;
  setAgentOverride(
    principal: Principal,
    agentId: string,
    override: BodyCaptureOverride | null,
  ): Promise<boolean>;
  /** PRIVILEGED daily sweep (no principal — the scheduler's seam): one
   * settings⋈bodies pass deleting rows older than each owner's retention
   * (infinite skipped), stamping each swept owner's last_purge. */
  purgeExpiredAllOwners(): Promise<{ owners: number; purged: number }>;
}

/** The ONLY persistence surface exported outside the database module. By
 * construction it has no query/execute/Pool/drizzle member — unscoped SQL is
 * unwritable against it. */
export interface PersistencePort {
  agents: OwnedRepository<AgentRow, AgentInsertInput, AgentPatch>;
  providers: ProviderAccessor;
  tiers: OwnedRepository<TierRow, TierInsertInput, TierPatch>;
  routingRules: RoutingRuleAccessor;
  notificationChannels: OwnedRepository<
    NotificationChannelRow,
    NotificationChannelInsertInput,
    NotificationChannelPatch
  >;
  budgets: OwnedRepository<BudgetRow, BudgetInsertInput, BudgetPatch>;
  budgetProgress: BudgetProgressAccessor;
  models: ModelAccessor;
  routingEntries: RoutingEntryAccessor;
  requestLogs: RequestLogAccessor;
  requestAttempts: RequestAttemptAccessor;
  analytics: AnalyticsAccessor;
  routingSettings: RoutingSettingsAccessor;
  /** Per-agent threshold calibration (add-per-agent-calibration). */
  agentCalibration: AgentCalibrationAccessor;
  calibrationEvents: CalibrationEventsAccessor;
  semanticLearningEvents: SemanticLearningEventsAccessor;
  bodyCapture: BodyCaptureAccessor;
  users: UsersInfra;
  /** Global pricing catalog (#8) — non-owned, append-only. */
  pricing: PricingCatalog;
  /** Owner-scoped batch jobs (add-batch-inference). */
  batchJobs: BatchJobAccessor;
  /** The batch bridge's owner-scoped claim store (add-batch-bridge). */
  bridge: BridgeClaimAccessor;
  /** The bridge's owner-scoped operating-view reads (add-bridge-dashboard). */
  bridgeInsights: BridgeInsightsAccessor;
  /** The owner-scoped read of a provider's plan-usage history (add-subscription-usage-history). */
  planUsageSamples: PlanUsageSampleAccessor;
  /** Idempotent, race-safe `default`-tier provisioning (spec §5); #3 calls this at user creation. */
  ensureDefaultTier(principal: Principal): Promise<TierRow>;
}

/** One plan-usage sample as the usage schedule writes it (add-subscription-usage-history, design
 * D4): a snapshot window's key, its used percent (null when unknown, never 0), its reset (null
 * when unknown) and the instant the figure was observed. Numbers and instants only. */
export interface PlanUsageSampleInput {
  readonly providerId: string;
  readonly windowKey: string;
  readonly usedPercent: number | null;
  readonly resetAt: Date | null;
  readonly observedAt: Date;
}

/** One sample as its owner reads it back. */
export interface PlanUsageSampleView {
  readonly windowKey: string;
  readonly usedPercent: number | null;
  readonly resetAt: Date | null;
  readonly observedAt: Date;
}

/** The owner-scoped history read (design D5). Samples are owned THROUGH their provider: the read
 * joins the parent and applies the ownership predicate, so another tenant's provider id reads
 * nothing (never an error that would reveal it exists). */
export interface PlanUsageSampleAccessor {
  /**
   * The samples of `providerId`, oldest first: for each window key in `sinceByWindow`, those
   * observed at or after its instant; and, when `otherwiseSince` is given, those of every OTHER
   * window key observed at or after it. Empty for a provider the principal does not own, and
   * when neither argument names anything.
   */
  listPlanUsageSamples(
    principal: Principal,
    providerId: string,
    sinceByWindow: ReadonlyMap<string, Date>,
    otherwiseSince?: Date,
  ): Promise<PlanUsageSampleView[]>;
}

/** The batch poller's sweep (add-batch-inference D19): every non-terminal job
 * across owners, each row carrying its own owner — the poller derives the
 * principal it acts under FROM THE ROW and performs every write through the
 * owner-scoped `batchJobs`/`requestLogs` accessors. No by-id read exists here. */
export interface BatchJobMaintenance {
  /**
   * Oldest-updated first (fairness across a slow job), bounded by `limit`.
   *
   * With `opts.bridgedPolledBefore` a bridged row (`origin = 'bridge'`) is returned only when it
   * was last polled before that instant, or never polled and submitted before it: the main
   * sweep's backstop (add-batch-bridge, design D12), which leaves a bridged row to its own lane
   * while that lane keeps up. `/v1/batches` rows are unaffected. Without the option every
   * non-terminal row is returned, as before.
   */
  listNonTerminal(limit: number, opts?: { bridgedPolledBefore?: Date }): Promise<BatchJobRow[]>;
  /**
   * The bridged poll lane's read (add-batch-bridge, design D12): the non-terminal
   * `origin = 'bridge'` rows of every owner, never-polled first and then the longest-unpolled,
   * through the lane index, bounded by `limit`. Like `listNonTerminal`, each row carries its own
   * owner and the lane derives the principal it acts under from the row.
   */
  bridgeLaneRows(limit: number): Promise<BatchJobRow[]>;
  /**
   * Closes every terminal bridged claim that has outlived its window (design D6): `graceMs`
   * after `bridge_delivered_at`, or `ttlMs` after `terminal_at` when it was never delivered,
   * each capped at `results_expire_at`. Stamps `bridge_closed_at = now` and returns what it
   * closed, once: a closed claim is never returned again. A hop-due claim is never closed here
   * (add-bridge-fallback D4): only its hop, its turn's end or its turn's deadline closes it.
   */
  bridgeCloseExpiredClaims(now: Date, graceMs: number, ttlMs: number): Promise<BridgeClosedClaim[]>;
  /**
   * The lane's deadline scan (add-bridge-fallback D8): the bridged, non-terminal rows of every
   * owner whose `bridge_deadline_at` is at or before `now` and that carry an upstream id that
   * may be cancelled (never one adopted by match whose echo is unverified: it may be a
   * stranger's), earliest deadline first, bounded by `limit`. Each row carries its own owner,
   * from which the lane derives the principal it acts under.
   */
  bridgeDeadlineDue(now: Date, limit: number): Promise<BatchJobRow[]>;
  /**
   * The lane's abandoned-hop scan (add-bridge-fallback D4): the hop-due heads of every owner
   * whose claim is still open and whose turn deadline (attempt 1's `submitted_at` plus
   * `turnTotalMs`) is at or before `now`, longest hop-due first, bounded by `limit`.
   */
  bridgeAbandonedHops(now: Date, turnTotalMs: number, limit: number): Promise<BatchJobRow[]>;
  /**
   * Releases the claims of bridged rows still unadopted `windowMs` after `submitted_at`
   * (design D10): no upstream id, not terminal, claim open. It skips every id in `inFlight` (a
   * create still running in this process) and every row whose open claim carries its owner's
   * recorded cancel, which are left untouched and not returned. Stamps `bridge_closed_at = now`
   * and returns what it closed, with each row's provider, so the caller can mark the rows on an
   * adapter that echoes the job id. The row itself stays as it is.
   */
  bridgeReleaseUnadopted(
    now: Date,
    windowMs: number,
    inFlight: ReadonlySet<string>,
  ): Promise<BridgeReleasedClaim[]>;
  /**
   * Erases the digest of every claim closed longer than `windowMs` (design D6): `bridge_key`
   * becomes NULL and the row, with every other column, stays. Resolves the number of rows
   * erased.
   */
  bridgeEraseDigests(now: Date, windowMs: number): Promise<number>;
  /**
   * Whether ANY row of the instance, of any owner, provider row or origin, holds this upstream
   * batch id (design D10, the match-adoption test). Returns only a boolean: never a row, an id
   * or an owner. A terminal row still carrying `bridge_echo_unverified` does not hold: it never
   * acts on its upstream id again, and the id may be a stranger's. A non-terminal row, or a
   * terminal row whose flag is clear, holds.
   */
  upstreamIdHeld(upstreamId: string): Promise<boolean>;
  /**
   * The provider admission heal's read (add-batch-admission-limits, design D5): every
   * non-terminal row of every owner, as the six ids and integers the gate keys a hold by and
   * nothing else, through the sweep's own partial index, oldest-updated first and bounded by
   * `limit`. It returns no `BatchJobRow`, no upstream id, digest, price, tier key or any
   * prompt-shaped value, so a row of another tenant reaches the heal only as the numbers a
   * counter needs. A caller that needs the COMPLETE set (the heal removes a hold no row backs)
   * asks for one more row than it will accept and treats a longer answer as truncated.
   */
  admissionHolds(limit: number): Promise<BatchAdmissionHoldRow[]>;
}

/** One non-terminal job as the admission heal reads it: ids and integers only
 * (`BatchJobMaintenance.admissionHolds`). Every other column is left out on purpose, so a later
 * added column cannot ride along. */
export interface BatchAdmissionHoldRow {
  readonly ownerUserId: string;
  readonly providerId: string;
  readonly modelId: string;
  /** The job id: the field of its hold in a gauge. */
  readonly id: string;
  readonly itemCount: number;
  readonly estimatedInputTokens: number;
}

/** A claim `bridgeCloseExpiredClaims` closed. `undeliveredSuccess` is true when the job
 * completed an item that no response ever delivered: paid work nobody received. */
export interface BridgeClosedClaim {
  readonly id: string;
  readonly ownerUserId: string;
  readonly providerId: string;
  readonly undeliveredSuccess: boolean;
}

/** A claim `bridgeReleaseUnadopted` released: the ids the caller needs to act on the row under
 * its owner, and nothing prompt-shaped (no digest, slot or budget). */
export interface BridgeReleasedClaim {
  readonly id: string;
  readonly ownerUserId: string;
  readonly providerId: string;
}

/** The reconciler's pending read (spend-limits): Σ reserved ceilings of one
 * owner's non-terminal jobs submitted in `[start, endExclusive)` — `submitting`
 * included, so a reconciliation interleaved between a job row and its Redis add
 * can only over-count briefly, never erase a live reservation (D8). Mirrors the
 * budget reader's `spendMicrosFor` shape so the scheduler treats both alike. */
export interface ReservationMaintenance {
  pendingMicrosFor(
    ownerUserId: string,
    agentId: string | null,
    start: Date,
    endExclusive: Date,
  ): Promise<number>;
}

/** Purpose-specific instance-level maintenance (tenant-isolation, add-batch-
 * inference). Each accessor enumerates rows ACROSS owners for one named system
 * purpose, derives every row's owner from the row itself, and writes only the
 * system-owned columns its purpose names; none returns a query builder, a raw
 * handle, or a by-id read of an owned row. Consumed by scheduler and bootstrap
 * providers only — never by a request-handling module. */
/** One OAuth-connected provider as the refresh sweep sees it — NON-SECRET
 * identifying fields only (never the credential envelope). */
export interface OauthSweepRow {
  readonly id: string;
  readonly ownerUserId: string;
  readonly credentialExpiresAt: Date | null;
}

/** The OAuth proactive-refresh sweep's listing (add-provider-health-signals):
 * OAuth-connected subscription providers ACROSS owners, list-only and id-paged
 * (every row reachable every tick; no null-ordering gaps). It writes nothing —
 * each refresh it leads to runs through the scoped `PersistencePort` under the
 * row's own owner. No by-id read exists here. */
/** One provider the daily model-catalog refresh may list (add-live-subscription-
 * models) — identifying fields only, never the credential. */
export interface CatalogRefreshRow {
  readonly id: string;
  readonly ownerUserId: string;
}

/** One provider the usage schedule may read or sample (add-subscription-usage-history, design
 * D1): the NON-SECRET columns the preset gate reads (`planUsageSourcesFor` over the one preset
 * lookup), the schedule switch and the durable credential state. Never the credential. */
export interface PlanUsageScheduleRow {
  readonly id: string;
  readonly ownerUserId: string;
  readonly kind: string;
  readonly protocol: string;
  readonly baseUrl: string | null;
  readonly oauthPreset: string | null;
  readonly keyPreset: string | null;
  readonly checkPlanUsage: boolean;
  readonly credentialError: string | null;
}

/** The usage schedule's history writes (add-subscription-usage-history, design D4). System-owned
 * rows: the sampler derives each provider id from the schedule's own listing, and the prune is a
 * retention sweep across every provider. Neither reads anything back. */
export interface PlanUsageSampleMaintenance {
  /** Insert the samples, skipping one whose `(provider, window, observation)` is already
   * recorded (`ON CONFLICT DO NOTHING`) and the samples of a provider deleted meanwhile. Resolves
   * the number inserted. A percent outside 0-100 is refused by the database (it rejects). */
  insertPlanUsageSamples(samples: readonly PlanUsageSampleInput[]): Promise<number>;
  /** Delete at most `limit` samples observed before `before`; resolves the number deleted. */
  prunePlanUsageSamples(before: Date, limit: number): Promise<number>;
}

export interface ProviderMaintenance {
  listOauthConnected(page: { afterId: string | null; limit: number }): Promise<OauthSweepRow[]>;
  /** The usage schedule's listing (add-subscription-usage-history, design D1): subscription
   * providers bound to a preset (an OAuth or a key preset), holding a credential, with the schedule
   * switch on and no credential awaiting reconnect, across owners. List-only and id-paged; the
   * caller applies the preset gate and each read runs under the row's own owner. */
  listPlanUsageScheduled(page: {
    afterId: string | null;
    limit: number;
  }): Promise<PlanUsageScheduleRow[]>;
  /** The model-catalog refresh's listing (add-live-subscription-models): EVERY
   * provider that can list its models — one holding a credential, or a `local` one
   * (which may run without) — across owners, excluding any whose credential needs
   * reauthorization (listing it would only fail). List-only and id-paged, like the
   * sweep's; each refresh runs through the scoped port under the row's own owner. */
  listCatalogRefreshable(page: {
    afterId: string | null;
    limit: number;
    /** `local` providers are listable only where a loopback endpoint is allowed
     * (`MODE=selfhosted`); in cloud they would fail every attempt. */
    includeLocal: boolean;
  }): Promise<CatalogRefreshRow[]>;
}

export interface PersistenceMaintenance {
  /** B-1's classification pass (add-model-variant-detection), moved here. */
  models: ModelMaintenance;
  batchJobs: BatchJobMaintenance;
  reservations: ReservationMaintenance;
  providers: ProviderMaintenance;
  /** The usage schedule's history writes (add-subscription-usage-history). */
  planUsageSamples: PlanUsageSampleMaintenance;
}

/** Privileged facilities (needed by #3's first-admin transaction). Callbacks
 * receive a TRANSACTION-BOUND PersistencePort — never a raw handle. */
export interface PersistenceFacilities {
  withTransaction<T>(fn: (tx: PersistencePort) => Promise<T>): Promise<T>;
  /** `opts.lockTimeoutMs` bounds the lock WAIT via a transaction-local `lock_timeout`
   * (add-subscription-oauth): exceeding it aborts the transaction with an
   * `AdvisoryLockTimeoutError`, freeing the pooled connection — no detached waiter can
   * outlive its caller. Omitted = today's unbounded wait (the pricing seed path). */
  withAdvisoryLock<T>(
    lockKey: number,
    fn: (tx: PersistencePort) => Promise<T>,
    opts?: { lockTimeoutMs?: number },
  ): Promise<T>;
}
