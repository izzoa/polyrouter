import { batchCacheLeversFor, batchFactoryFor, type BatchSeamInput } from '@polyrouter/data-plane';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  AUTO_ALIAS,
  DEFAULT_TIER_KEY,
  MAX_MODELS_PER_TIER,
  PERSISTENCE_PORT,
  TIER_HEADER_NAME,
  CLIENT_TAG_HEADER,
  batchReservedEntries,
  deriveProviderFamily,
  isWhollyBatchReserved,
  isNonRoutableVariant,
  modelBatchCapable,
  parseModelVariant,
  parseRoutingTarget,
  type ModelRow,
  type PersistencePort,
  type Principal,
  type ProviderRow,
  type RoutingEntryRow,
  type RoutingRuleInsertInput,
  type RoutingRulePatch,
  type RoutingRuleRow,
  type RuleMatchType,
  type TierBridgeCacheTtl,
  type TierInsertInput,
  type TierInteractiveMode,
  type TierPatch,
  type TierRow,
  WORKLOAD_CLASSES,
  replaceEntryModelId,
  type ReplaceEntryInput,
} from '@polyrouter/shared/server';
import { ruleOrder } from '@polyrouter/data-plane';
import { BRIDGE_RUNTIME, type BridgeRuntime } from '../bridge/bridge.config';
import { listedTwinOf } from '../pricing/listed-twin';
import { PricingService } from '../pricing/pricing.service';
import type {
  CreateRuleDto,
  CreateTierDto,
  UpdateRuleDto,
  UpdateTierDto,
} from './routing-config.dto';

export interface SafeTier {
  id: string;
  key: string;
  displayName: string | null;
  description: string | null;
  createdAt: Date;
  /** What a synchronous request naming this tier gets when every stored entry is reserved
   * for batch (add-batch-bridge): `refuse` (the default) keeps the `batch_reserved_tier`
   * refusal, `bridge` hands it to the batch bridge. Returned on every tier read. A stored
   * `bridge` on a tier whose chain is no longer wholly reserved reads `bridge` still: it is
   * inert, not changed (the dashboard derives that state from the chain). */
  interactiveMode: TierInteractiveMode;
  /** After how long, in milliseconds, the bridge cancels a non-final attempt and tries the next
   * reserved entry (add-bridge-fallback). Returned on every tier read. */
  bridgeAttemptDeadlineMs: number;
  /** The instance's `BRIDGE_TURN_TOTAL_MS`, the bound on a whole turn: read-only, derived from
   * configuration and never a tier column (add-bridge-fallback Q8). */
  bridgeTurnTotalMs: number;
  /** The prompt-cache lifetime the tier's bridged items ask for (add-bridge-cache-policy):
   * `keep` (the default) or `1h`. Returned on every tier read. Like the mode, it is stored
   * independently of the bridge switch and has effect only while the tier bridges. */
  bridgeCacheTtl: TierBridgeCacheTtl;
}

/** The PATCH answer. A PATCH to `refuse` also states how many of the tier's bridged jobs are
 * still open: they keep being delivered to the requests that wait on them (add-batch-bridge). */
export type SafeTierUpdate = SafeTier & { openBridgedJobs?: number };

export interface SafeEntryModel {
  id: string;
  providerId: string;
  externalModelId: string;
  displayName: string | null;
}

export interface SafeEntry {
  id: string;
  tierId: string;
  modelId: string;
  position: number;
  /** Which execution mode this entry is reserved for (add-batch-mode-routing).
   * `any` = no restriction; `batch` = only batch work may use it. Returned so the
   * dashboard can render the reservation without inferring it. */
  mode: 'any' | 'batch';
  model: SafeEntryModel | null;
}

export interface SafeRule {
  id: string;
  matchType: string;
  headerName: string;
  headerValue: string | null;
  /** The workload class an `auto_workload` rule binds (add-workload-routing);
   * null on every other match type. */
  workloadClass: string | null;
  target: string;
  priority: number;
  createdAt: Date;
}

// RFC 7230 field-name token, lower-cased (HTTP header names are case-insensitive).
const HEADER_NAME_PATTERN = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;

/** Walk the error/cause chain for a PostgreSQL SQLSTATE (e.g. 23505 unique). */
function pgErrorCode(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur; i += 1) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

function toSafeTier(t: TierRow, bridgeTurnTotalMs: number): SafeTier {
  return {
    id: t.id,
    key: t.key,
    displayName: t.displayName,
    description: t.description,
    createdAt: t.createdAt,
    // Anything but an explicit `bridge` reads as `refuse`: the CHECK admits nothing else, and
    // a stale or unknown value must fail closed to today's refusal, never opt a tier in.
    interactiveMode: t.interactiveMode === 'bridge' ? 'bridge' : 'refuse',
    bridgeAttemptDeadlineMs: t.bridgeAttemptDeadlineMs,
    bridgeTurnTotalMs,
    // As above: anything but an explicit `1h` reads as `keep`.
    bridgeCacheTtl: t.bridgeCacheTtl === '1h' ? '1h' : 'keep',
  };
}

function toSafeEntry(e: RoutingEntryRow, model: ModelRow | null): SafeEntry {
  return {
    id: e.id,
    tierId: e.tierId,
    modelId: e.modelId,
    position: e.position,
    mode: e.mode === 'batch' ? 'batch' : 'any',
    model: model
      ? {
          id: model.id,
          providerId: model.providerId,
          externalModelId: model.externalModelId,
          displayName: model.displayName,
        }
      : null,
  };
}

/** The workload-class shape on the EFFECTIVE row (add-workload-routing D5 +
 * add-workload-scoped-bands): an `auto_workload` rule requires exactly one
 * taxonomy class (never `none`) and no `header_value`; a band rule
 * (`auto_high`/`auto_low`) MAY carry a class as its SCOPE (never `none`);
 * `header`/`default` never carry one. Mirrors the DB CHECKs so the shape is
 * a clean 4xx, never a constraint 500. */
function assertWorkloadShape(
  matchType: string,
  workloadClass: string | null,
  headerValue: string | null,
): void {
  const validClass = (c: string): boolean => (WORKLOAD_CLASSES as readonly string[]).includes(c);
  if (matchType === 'auto_workload') {
    if (workloadClass === null) {
      throw new UnprocessableEntityException('an auto_workload rule requires a workload_class');
    }
    if (!validClass(workloadClass)) {
      throw new UnprocessableEntityException(
        `workload_class must be one of ${WORKLOAD_CLASSES.join(', ')} (never none)`,
      );
    }
    // ANY non-null value (including '') is refused — the DB CHECK is `IS NULL`,
    // so a clean 4xx here is the only way an empty string never reaches it.
    if (headerValue !== null) {
      throw new UnprocessableEntityException('an auto_workload rule carries no header_value');
    }
  } else if (matchType === 'auto_high' || matchType === 'auto_low') {
    if (workloadClass !== null && !validClass(workloadClass)) {
      throw new UnprocessableEntityException(
        `a band rule's workload_class scope must be one of ${WORKLOAD_CLASSES.join(', ')} (never none)`,
      );
    }
  } else if (workloadClass !== null) {
    throw new UnprocessableEntityException(
      `workload_class is only valid on an auto_workload rule or as a band scope (got match_type ${matchType})`,
    );
  }
}

function toSafeRule(r: RoutingRuleRow): SafeRule {
  return {
    id: r.id,
    matchType: r.matchType,
    headerName: r.headerName,
    headerValue: r.headerValue,
    workloadClass: r.workloadClass,
    target: r.target,
    priority: r.priority,
    createdAt: r.createdAt,
  };
}

/** What the data plane's seam selectors read from a provider row, or null when it has no URL
 * to select one by. */
function seamInputOf(p: {
  kind: string;
  protocol: string;
  baseUrl: string | null;
}): BatchSeamInput | null {
  if (p.baseUrl === null) return null;
  return {
    kind: p.kind as BatchSeamInput['kind'],
    protocol: p.protocol as BatchSeamInput['protocol'],
    baseUrl: p.baseUrl,
  };
}

/** `/api/routing` service: tier / ordered-entry / rule CRUD, tenant-scoped
 * through the persistence port. No routing execution (that is #10). */
/** Whether a provider row carries the batch adapter seam (add-batch-mode-routing). */
function providerCanBatch(p: { kind: string; protocol: string; baseUrl: string | null }): boolean {
  const seam = seamInputOf(p);
  return seam !== null && batchFactoryFor(seam) !== undefined;
}

/** Whether the provider's batch seam declares the cache TTL lever (add-bridge-cache-policy
 * D4): the seam's own declaration, never a provider kind or URL test of this service's. */
function providerHasTtlLever(p: {
  kind: string;
  protocol: string;
  baseUrl: string | null;
}): boolean {
  const seam = seamInputOf(p);
  return seam !== null && batchCacheLeversFor(seam)?.ttl === true;
}

@Injectable()
export class RoutingConfigService {
  constructor(
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
    @Inject(BRIDGE_RUNTIME) private readonly bridge: Pick<BridgeRuntime, 'turnTotalMs'>,
    private readonly pricing: PricingService,
  ) {}

  // --- tiers ---

  async listTiers(principal: Principal): Promise<SafeTier[]> {
    const rows = await this.db.tiers.list(principal);
    // Oldest first — the seeded `default` tier leads.
    rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return rows.map((row) => this.safeTier(row));
  }

  async getTier(principal: Principal, id: string): Promise<SafeTier> {
    const row = await this.db.tiers.findById(principal, id);
    if (!row) throw new NotFoundException();
    return this.safeTier(row);
  }

  private safeTier(row: TierRow): SafeTier {
    return toSafeTier(row, this.bridge.turnTotalMs);
  }

  async createTier(principal: Principal, dto: CreateTierDto): Promise<SafeTier> {
    if (dto.key === AUTO_ALIAS) {
      throw new UnprocessableEntityException(`"${AUTO_ALIAS}" is a reserved routing alias`);
    }
    const values: TierInsertInput = {
      key: dto.key,
      ...(dto.displayName !== undefined ? { displayName: dto.displayName } : {}),
      ...(dto.description !== undefined ? { description: dto.description } : {}),
    };
    try {
      return this.safeTier(await this.db.tiers.insert(principal, values));
    } catch (err) {
      if (pgErrorCode(err) === '23505') {
        throw new ConflictException(`tier key "${dto.key}" already exists`);
      }
      throw err;
    }
  }

  async updateTier(principal: Principal, id: string, dto: UpdateTierDto): Promise<SafeTierUpdate> {
    // `key` is intentionally absent — a tier key is immutable after creation.
    // Opting IN is judged against the stored chain BEFORE anything is written, so a refusal
    // changes nothing (not even a display name sent in the same body). Opting OUT is always
    // accepted: switching the bridge off must never be blocked (add-batch-bridge D7). The
    // cache lifetime follows the same two rules: `1h` is gated, `keep` never is.
    if (dto.interactiveMode === 'bridge') await this.assertBridgeable(principal, id);
    if (dto.bridgeAttemptDeadlineMs !== undefined) {
      await this.assertWithinTurnTotal(principal, id, dto.bridgeAttemptDeadlineMs);
    }
    if (dto.bridgeCacheTtl === '1h') await this.assertCacheTtlAllowed(principal, id);
    const patch: TierPatch = {
      ...(dto.displayName !== undefined ? { displayName: dto.displayName } : {}),
      ...(dto.description !== undefined ? { description: dto.description } : {}),
      ...(dto.interactiveMode !== undefined ? { interactiveMode: dto.interactiveMode } : {}),
      // Governs attempts submitted afterwards only: a stored attempt deadline is never rewritten.
      ...(dto.bridgeAttemptDeadlineMs !== undefined
        ? { bridgeAttemptDeadlineMs: dto.bridgeAttemptDeadlineMs }
        : {}),
      // Stored whatever the bridge switch says, and never cleared by it (add-bridge-cache-policy).
      ...(dto.bridgeCacheTtl !== undefined ? { bridgeCacheTtl: dto.bridgeCacheTtl } : {}),
    };
    const row = await this.db.tiers.update(principal, id, patch);
    if (!row) throw new NotFoundException();
    const safe = this.safeTier(row);
    if (dto.interactiveMode !== 'refuse') return safe;
    // The jobs a switch-off leaves open keep being delivered (the tier's drain hint keeps the
    // lookup running), so the owner is told how many there are, owner-scoped like every read.
    return { ...safe, openBridgedJobs: await this.db.bridge.openCountForTier(principal, row.key) };
  }

  /** A per-attempt deadline may not outlast the turn it is part of (add-bridge-fallback D13). The
   * DTO holds it to the database's bounds; the instance's total is known only here. Ownership is
   * settled first (invariant 5), so another tenant's tier is a plain 404. */
  private async assertWithinTurnTotal(
    principal: Principal,
    id: string,
    deadlineMs: number,
  ): Promise<void> {
    if ((await this.db.tiers.findById(principal, id)) === null) throw new NotFoundException();
    if (deadlineMs > this.bridge.turnTotalMs) {
      throw new UnprocessableEntityException(
        `bridgeAttemptDeadlineMs must be at most BRIDGE_TURN_TOTAL_MS (${String(this.bridge.turnTotalMs)})`,
      );
    }
  }

  /** The conditions for a tier to opt into the batch bridge (add-batch-bridge D1(b)): not the
   * seeded `default`, a non-empty STORED chain that is wholly reserved for batch (the one
   * shared predicate the proxy and the dashboard read), and a lowest-position reserved entry
   * on a provider that carries the batch seam. Each unmet condition is a 4xx that names it.
   * Ownership is settled first (invariant 5), so another tenant's tier is a plain 404. */
  private async assertBridgeable(principal: Principal, id: string): Promise<void> {
    const tier = await this.db.tiers.findById(principal, id);
    if (!tier) throw new NotFoundException();
    if (tier.key === DEFAULT_TIER_KEY) {
      throw new UnprocessableEntityException('the default tier cannot be bridged');
    }
    const entries = await this.db.routingEntries.listForTier(principal, id);
    if (entries.length === 0) {
      throw new UnprocessableEntityException(
        'a tier with no entries cannot be bridged: reserve a batch model for it first',
      );
    }
    if (!isWhollyBatchReserved(entries)) {
      throw new UnprocessableEntityException(
        'every entry in a bridged tier must be reserved for batch',
      );
    }
    // The candidate is the lowest-position reserved entry: the one a batch naming this tier
    // resolves to, and so the one a bridged request is submitted to.
    const first = batchReservedEntries(entries)[0];
    const model =
      first === undefined ? null : await this.db.models.findById(principal, first.modelId);
    const provider =
      model === null ? null : await this.db.providers.findById(principal, model.providerId);
    if (provider === null || !providerCanBatch(provider)) {
      throw new UnprocessableEntityException(
        "the provider of the tier's first batch entry has no batch API",
      );
    }
  }

  /** The conditions for a tier to take the one-hour cache lifetime (add-bridge-cache-policy
   * D5): not the seeded `default`; at least one batch-reserved entry on a provider whose batch
   * seam declares the TTL lever; and a batch 1-hour write rate for EVERY such entry, because the
   * bridge's walk may serve from any of them. Unreserved entries are not counted: the bridge
   * never serves from one. Each unmet condition is a 422 that names it. The rate comes from the
   * same resolution the submission's price snapshot uses, so a sourced figure and one computed
   * by the documented rule count alike. Ownership is settled first (invariant 5). A later chain
   * or price change is never refused for the setting: submission checks the rate again. */
  private async assertCacheTtlAllowed(principal: Principal, id: string): Promise<void> {
    const tier = await this.db.tiers.findById(principal, id);
    if (!tier) throw new NotFoundException();
    if (tier.key === DEFAULT_TIER_KEY) {
      throw new UnprocessableEntityException(
        'the default tier cannot use the one-hour cache lifetime',
      );
    }
    const reserved = batchReservedEntries(await this.db.routingEntries.listForTier(principal, id));
    const levered: { model: ModelRow; provider: ProviderRow }[] = [];
    for (const entry of reserved) {
      const model = await this.db.models.findById(principal, entry.modelId);
      if (model === null) continue;
      const provider = await this.db.providers.findById(principal, model.providerId);
      if (provider !== null && providerHasTtlLever(provider)) levered.push({ model, provider });
    }
    if (levered.length === 0) {
      throw new UnprocessableEntityException(
        'the one-hour cache lifetime needs a batch entry on a provider whose batch API takes a cache lifetime (Anthropic): reserve such a model for batch first',
      );
    }
    // The listed twin is the submission snapshot's last resort, so the gate reads the same one.
    const models = await this.db.models.listForPrincipal(principal);
    const now = new Date();
    for (const { model, provider } of levered) {
      const { snapshot } = await this.pricing.resolveBatchPricing(
        model,
        provider.baseUrl,
        provider.kind,
        now,
        listedTwinOf(models, provider, model),
      );
      if (!Number.isFinite(snapshot?.cacheWrite1hPricePer1m)) {
        throw new UnprocessableEntityException(
          `the batch price of "${model.displayName ?? model.externalModelId}" is unknown, so its one-hour cache write cannot be priced: supply it as described in docs/batch-bridge.md under "Cache lifetime"`,
        );
      }
    }
  }

  async deleteTier(
    principal: Principal,
    id: string,
  ): Promise<{ deleted: boolean; openBridgedJobs: number }> {
    const tier = await this.db.tiers.findById(principal, id);
    if (!tier) throw new NotFoundException();
    if (tier.key === DEFAULT_TIER_KEY) {
      throw new UnprocessableEntityException('the default tier cannot be deleted');
    }
    // Read BEFORE the delete: deleting the tier ends re-attach for its open bridged jobs (a
    // request naming the deleted key no longer reaches them), though they still run, settle
    // and are recorded. The owner is told how many that is. Refusing the delete was rejected:
    // a completed-but-undelivered claim cannot be cancelled, so it could block for a day.
    const openBridgedJobs = await this.db.bridge.openCountForTier(principal, tier.key);
    // ON DELETE CASCADE clears the tier's routing entries.
    const deleted = await this.db.tiers.remove(principal, id);
    if (!deleted) throw new NotFoundException();
    return { deleted, openBridgedJobs };
  }

  // --- entries ---

  async listEntries(principal: Principal, tierId: string): Promise<SafeEntry[]> {
    const tier = await this.db.tiers.findById(principal, tierId);
    if (!tier) throw new NotFoundException();
    const entries = await this.db.routingEntries.listForTier(principal, tierId);
    entries.sort((a, b) => a.position - b.position);
    const byId = await this.modelsById(principal);
    return entries.map((e) => toSafeEntry(e, byId.get(e.modelId) ?? null));
  }

  // Same predicate the batch path and the dashboard's capability flag use, so a
  // reservation the UI offers can never be refused here (and vice versa).
  // (Module-level helper below.)
  async replaceEntries(
    principal: Principal,
    tierId: string,
    ordered: readonly ReplaceEntryInput[],
  ): Promise<SafeEntry[]> {
    const modelIds = ordered.map(replaceEntryModelId);
    if (modelIds.length > MAX_MODELS_PER_TIER) {
      throw new UnprocessableEntityException(`a tier holds at most ${MAX_MODELS_PER_TIER} models`);
    }
    if (new Set(modelIds).size !== modelIds.length) {
      throw new UnprocessableEntityException('modelIds must not contain duplicates');
    }
    // The WHOLE submitted list is checked, including a member that was already
    // stored: a PUT is a full replacement, so accepting it would re-affirm a member
    // that can never serve (add-model-variant-detection). The stored chain is left
    // untouched on rejection, and the proxy keeps serving around such a member
    // meanwhile, so this is never the first the tenant hears of it.
    // Ownership of the TIER is settled before anything about its contents is judged
    // (invariant 5). `replaceForTier` would answer `tier_not_found` eventually, but
    // every content check above it can throw a 4xx first — so another tenant's tier
    // id would answer 422 "cannot be reserved for batch" instead of the 404 that
    // makes it indistinguishable from a missing one. Pre-existing for the routability
    // check; the seam check would have widened it.
    if ((await this.db.tiers.findById(principal, tierId)) === null) throw new NotFoundException();
    if (modelIds.length > 0) {
      const owned = await this.modelsById(principal);
      for (const id of modelIds) {
        const m = owned.get(id);
        if (m) assertRoutable(m, 'model');
      }
      // A reservation may only name a model that can actually run a batch
      // (add-batch-mode-routing; narrowed to the MODEL by
      // fix-batch-capability-and-chain-alignment). Checked for a member that
      // INTRODUCES or RETAINS `batch` — never for one moving to `any`: a provider can
      // lose its seam, or a catalog sync drop a model's batch tier, beneath a stored
      // reservation, and since a PUT resubmits every entry, a blanket check would
      // leave the tenant unable to edit that tier at all. Unreserving must always be
      // reachable (D12).
      const providers = new Map((await this.db.providers.list(principal)).map((r) => [r.id, r]));
      // Batch twins keyed by (provider, BASE external id) — the aggregator's own record
      // of which models it sells a batch tier for, and the same pairing rule the
      // dashboard's capability flag uses. Built from the models already loaded above,
      // so the evidence costs no query.
      const twins = new Set<string>();
      for (const m of owned.values()) {
        if (m.variant !== 'batch') continue;
        const base = parseModelVariant(m.externalModelId)?.base;
        if (base !== undefined) twins.add(`${m.providerId}\u0000${base}`);
      }
      const stored = new Map(
        (await this.db.routingEntries.listForTier(principal, tierId)).map((e) => [e.modelId, e]),
      );
      for (const e of ordered) {
        const modelId = replaceEntryModelId(e);
        const stated = typeof e === 'string' ? undefined : e.mode;
        const effective = stated ?? stored.get(modelId)?.mode ?? 'any';
        if (effective !== 'batch') continue;
        const m = owned.get(modelId);
        // An id that is not the principal's is NOT a provider-capability problem —
        // it falls through to the `unknown_models` mapping below, which names it as
        // such. Reporting "its provider has no batch API" for a model the tenant does
        // not own would describe someone else's configuration.
        if (m === undefined) continue;
        const prov = providers.get(m.providerId);
        const baseUrl = prov?.baseUrl ?? null;
        if (prov === undefined || baseUrl === null || !providerCanBatch(prov)) {
          throw new UnprocessableEntityException(
            `"${m.externalModelId}" cannot be reserved for batch: its provider has no batch API`,
          );
        }
        // The seam holds, which settles it on a native family. On an aggregator batch is
        // a per-model SKU, so the model needs its own evidence — SAME rule the dashboard
        // gates the reservation control on, so this endpoint can never refuse what the
        // interface offered, nor accept what it withheld.
        if (
          !modelBatchCapable({
            seam: true,
            billingFamily: deriveProviderFamily(baseUrl),
            hasBatchTwin: twins.has(`${m.providerId}\u0000${m.externalModelId}`),
          })
        ) {
          throw new UnprocessableEntityException(
            `"${m.externalModelId}" cannot be reserved for batch: its provider publishes no batch tier for this model`,
          );
        }
      }
    }
    const result = await this.db.routingEntries.replaceForTier(principal, tierId, ordered);
    if (result.status === 'tier_not_found') throw new NotFoundException();
    if (result.status === 'unknown_models') {
      throw new UnprocessableEntityException(
        `${result.modelIds.length} model id(s) are not among your models`,
      );
    }
    const byId = await this.modelsById(principal);
    return result.entries
      .sort((a, b) => a.position - b.position)
      .map((e) => toSafeEntry(e, byId.get(e.modelId) ?? null));
  }

  // --- rules ---

  async listRules(principal: Principal): Promise<SafeRule[]> {
    const rows = await this.db.routingRules.list(principal);
    // The SAME shared `ruleOrder` comparator the resolver applies WITHIN each of
    // its phases (A-45) — a deterministic display order, NOT the end-to-end
    // evaluation order: since add-tier-header-precedence, tier-header remaps
    // execute before rules on other headers regardless of priority.
    rows.sort(ruleOrder);
    return rows.map(toSafeRule);
  }

  async getRule(principal: Principal, id: string): Promise<SafeRule> {
    const row = await this.db.routingRules.findById(principal, id);
    if (!row) throw new NotFoundException();
    return toSafeRule(row);
  }

  async createRule(principal: Principal, dto: CreateRuleDto): Promise<SafeRule> {
    const headerName = this.normalizeHeaderName(dto.headerName);
    if (dto.matchType === 'header' && !hasValue(dto.headerValue)) {
      throw new UnprocessableEntityException('a header rule requires a header_value');
    }
    const workloadClass = dto.workloadClass ?? null;
    assertWorkloadShape(dto.matchType, workloadClass, dto.headerValue ?? null);
    await this.assertTargetOwned(principal, dto.target);
    const values: RoutingRuleInsertInput = {
      matchType: dto.matchType,
      headerName,
      headerValue: dto.headerValue ?? null,
      workloadClass,
      target: dto.target,
      priority: dto.priority ?? 0,
    };
    // The existence check above gives the friendly message; this write re-takes the
    // model row FOR KEY SHARE in the same transaction (add-auto-prune-unlisted-models),
    // so a prune that deleted the model in between turns into the same 422.
    const written = await this.db.routingRules.insertLockingTarget(principal, values);
    if (written === 'target_gone') {
      throw new UnprocessableEntityException('target model does not exist');
    }
    return toSafeRule(written);
  }

  async updateRule(principal: Principal, id: string, dto: UpdateRuleDto): Promise<SafeRule> {
    const existing = await this.db.routingRules.findById(principal, id);
    if (!existing) throw new NotFoundException();

    // Validate the EFFECTIVE merged row so a PATCH can't leave it invalid.
    const matchType = (dto.matchType ?? existing.matchType) as RuleMatchType;
    const headerValue = dto.headerValue !== undefined ? dto.headerValue : existing.headerValue;
    if (matchType === 'header' && !hasValue(headerValue)) {
      throw new UnprocessableEntityException('a header rule requires a header_value');
    }
    // `workload_class` is nullable at the boundary: an explicit null CLEARS it
    // (add-workload-routing D5) — the merged row decides legality.
    const workloadClass =
      dto.workloadClass !== undefined ? dto.workloadClass : existing.workloadClass;
    assertWorkloadShape(matchType, workloadClass, headerValue);
    if (dto.target !== undefined) await this.assertTargetOwned(principal, dto.target);

    const patch: RoutingRulePatch = {
      ...(dto.matchType !== undefined ? { matchType: dto.matchType } : {}),
      ...(dto.headerName !== undefined
        ? { headerName: this.normalizeHeaderName(dto.headerName) }
        : {}),
      ...(dto.headerValue !== undefined ? { headerValue: dto.headerValue } : {}),
      ...(dto.workloadClass !== undefined ? { workloadClass: dto.workloadClass } : {}),
      ...(dto.target !== undefined ? { target: dto.target } : {}),
      ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
    };
    const row = await this.db.routingRules.updateLockingTarget(principal, id, patch);
    if (row === 'target_gone') {
      throw new UnprocessableEntityException('target model does not exist');
    }
    if (!row) throw new NotFoundException();
    return toSafeRule(row);
  }

  async deleteRule(principal: Principal, id: string): Promise<{ deleted: boolean }> {
    const deleted = await this.db.routingRules.remove(principal, id);
    if (!deleted) throw new NotFoundException();
    return { deleted };
  }

  // --- internals ---

  private async modelsById(principal: Principal): Promise<Map<string, ModelRow>> {
    const models = await this.db.models.listForPrincipal(principal);
    return new Map(models.map((m) => [m.id, m]));
  }

  private normalizeHeaderName(name: string | undefined): string {
    const lowered = (name ?? TIER_HEADER_NAME).toLowerCase();
    if (!HEADER_NAME_PATTERN.test(lowered)) {
      throw new UnprocessableEntityException('header_name is not a valid HTTP header name');
    }
    // A rule that could never match is refused when it is written (add-request-id-echo-and-tag).
    if (lowered === CLIENT_TAG_HEADER) {
      throw new UnprocessableEntityException(
        `header_name "${CLIENT_TAG_HEADER}" is a recorded label and never routes a request`,
      );
    }
    return lowered;
  }

  /** Write-time (best-effort) target validation: the target must parse and
   * reference one of the principal's own tiers (by key) or models (by id). */
  private async assertTargetOwned(principal: Principal, target: string): Promise<void> {
    const parsed = parseRoutingTarget(target);
    if (!parsed) {
      throw new UnprocessableEntityException('target must be "tier:<key>" or "model:<id>"');
    }
    if (parsed.kind === 'tier') {
      const tiers = await this.db.tiers.list(principal);
      if (!tiers.some((t) => t.key === parsed.key)) {
        throw new UnprocessableEntityException(`target tier "${parsed.key}" does not exist`);
      }
    } else {
      const model = await this.db.models.findById(principal, parsed.id);
      if (!model) {
        throw new UnprocessableEntityException('target model does not exist');
      }
      // add-model-variant-detection: a batch-priced variant can never serve, so a
      // rule that names one is refused when it is WRITTEN rather than at request
      // time. A `tier:` target is unaffected — late-bound by key, with its
      // membership policed by the entry-replacement path.
      assertRoutable(model, 'target model');
    }
  }
}

/** Refuse a non-routable model at a config write, naming the base id so the
 * message points somewhere real (add-model-variant-detection). */
function assertRoutable(model: ModelRow, label: string): void {
  if (!isNonRoutableVariant(model.variant)) return;
  const base = parseModelVariant(model.externalModelId)?.base;
  const hint = base === undefined ? '' : ` — use "${base}" instead`;
  throw new UnprocessableEntityException(
    `${label} "${model.externalModelId}" is a batch-priced variant and cannot serve requests${hint}`,
  );
}

function hasValue(v: string | null | undefined): boolean {
  return v !== undefined && v !== null && v !== '';
}
