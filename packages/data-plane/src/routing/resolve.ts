/**
 * Pure Layer-0 route resolution (#10, spec §6.1/§7.2). Given an owned config
 * snapshot + the request's model field and headers, decide the concrete
 * provider+model — or return a typed error. No DB, no Nest, no clock, no I/O;
 * the proxy (control-plane) loads the snapshot and acts on the decision.
 */
import {
  AUTO_ALIAS,
  DEFAULT_TIER_KEY,
  TIER_HEADER_NAME,
  WORKLOAD_CLASSES,
  CLIENT_TAG_HEADER,
  type TierBridgeCacheTtl,
  type TierInteractiveMode,
  batchReservedEntries,
  isNonRoutableVariant,
  isWhollyBatchReserved,
  parseModelVariant,
  parseRoutingTarget,
} from '@polyrouter/shared/server';

export interface RouteTier {
  readonly id: string;
  readonly key: string;
  /** How an interactive request that would use this tier's batch-reserved entry is answered
   * (add-batch-bridge): `refuse` (the default, today's `batch_reserved_tier`) or `bridge`.
   * REQUIRED, like `RouteEntry.mode`, and for the same reason: a snapshot builder or a fixture
   * that omitted it would silently read as `refuse` and quietly disable a tier the owner
   * opted in. */
  readonly interactiveMode: TierInteractiveMode;
  /** The latest instant an open bridged claim on this tier could still answer a lookup, or
   * null when none can (add-batch-bridge D5, D7). A tier switched back to `refuse` keeps
   * re-attaching to work already bought until then. REQUIRED-nullable for the same reason as
   * `interactiveMode`. */
  readonly bridgeDrainUntil: Date | null;
  /** How long a non-final attempt of a bridged turn may run before it is cancelled and the next
   * reserved entry is tried (add-bridge-fallback D13), so a claim's first attempt reads it with
   * the tier it already holds. REQUIRED, like `interactiveMode`: a snapshot builder or a
   * fixture that omitted it would give an attempt no per-attempt deadline at all. */
  readonly bridgeAttemptDeadlineMs: number;
  /** The prompt-cache lifetime a bridged item of this tier asks for (add-bridge-cache-policy):
   * `keep` (the client's own lifetimes) or the opt-in `1h`, read with the tier the request
   * already holds. REQUIRED, like `interactiveMode`: a snapshot builder or a fixture that
   * omitted it would silently read as `keep` and quietly switch a tier's policy off. */
  readonly bridgeCacheTtl: TierBridgeCacheTtl;
}
export interface RouteEntry {
  readonly modelId: string;
  readonly position: number;
  /** Which execution mode this entry is reserved for (add-batch-mode-routing).
   * REQUIRED, like `RouteModel.variant` and for the same reason: a snapshot
   * builder or fixture omitting an optional field would silently make every
   * entry unreserved, restoring the synchronous use of capacity a tenant
   * deliberately set aside. */
  readonly mode: EntryMode;
}

/** `any` = no restriction (what every entry predating the field is). `batch` =
 * reserved for batch work: excluded from a synchronous walk, preferred by a
 * batch submission. */
export type EntryMode = 'any' | 'batch';

/** Which mode a resolution is FOR. Absent means synchronous — the batch path
 * passes it explicitly, because a resolver that applied the synchronous
 * reservation exclusion to a batch would answer `empty_tier` for the one
 * configuration a batch is entitled to use (add-batch-mode-routing D13). */
export type ResolutionMode = 'sync' | 'batch';
export interface RouteRule {
  readonly id: string;
  readonly matchType: string;
  readonly headerName: string;
  readonly headerValue: string | null;
  /** The workload class an `auto_workload` rule binds (add-workload-routing),
   * or the class SCOPE of an `auto_high`/`auto_low` band rule (add-workload-
   * scoped-bands); null = a generic (unscoped) band rule / every other match
   * type. Optional so pre-existing snapshots and fixtures stay valid. */
  readonly workloadClass?: string | null;
  readonly target: string;
  readonly priority: number;
  readonly createdAt: Date;
}
export interface RouteModel {
  readonly id: string;
  readonly providerId: string;
  readonly externalModelId: string;
  /** Derived aggregator SKU variant (add-model-variant-detection); null = none.
   * REQUIRED-nullable on purpose: an optional field omitted by a snapshot builder
   * or a fixture would silently restore routability to a model that cannot serve. */
  readonly variant: string | null;
}

/** A model no request can be sent to (today: a batch-priced twin). Chains exclude
 * these members; explicit asks are refused by name rather than rerouted. */
function isRoutable(m: RouteModel): boolean {
  return !isNonRoutableVariant(m.variant);
}

export interface RoutingSnapshot {
  readonly tiers: readonly RouteTier[];
  /** Ordered entries per tier id (any order — the resolver selects position 0). */
  readonly entriesByTierId: ReadonlyMap<string, readonly RouteEntry[]>;
  readonly rules: readonly RouteRule[];
  readonly models: readonly RouteModel[];
}

/** Headers with LOWER-CASED keys (HTTP header names are case-insensitive). */
export interface ParsedRoute {
  readonly modelField: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Defaults to `sync`; the batch path sets `batch`. */
  readonly mode?: ResolutionMode;
  /** Batch mode ONLY (add-bridge-fallback D2): resolve a tier to the batch-reserved entry at
   * exactly this `position`, the entry a bridged attempt was picked for. Absent means the
   * first reserved entry, which is all `/v1/batches` ever asks for. A position that is no
   * longer a reserved entry is `unresolved_target`. A synchronous resolution ignores it. */
  readonly batchEntryPosition?: number;
  /** The tier ask a `/tier/<key>/v1` base URL carried (add-tier-path-prefix). It replaces
   * `x-polyrouter-tier` as the ask and is HARD: a value naming no remap rule and no owned
   * tier is `unknown_tier`, never a fall-through. Never read from a header. */
  readonly pinnedTier?: string;
  /** The tier key the calling agent is pinned to (add-agent-default-tier), from its own
   * record, never from the request. Consulted after the tier ask and the other-header rules,
   * before the default rule; a key naming no tier is skipped. */
  readonly agentDefaultTier?: string;
}

export type DecisionLayer =
  | 'explicit'
  | 'header'
  | 'default'
  | 'structural'
  | 'cascade'
  | 'semantic'
  | 'workload'
  | 'path'
  | 'agent'
  /** A per-conversation hold on an earlier `auto` decision (add-sticky-auto-routing). */
  | 'sticky';

/** The complete decision-layer value list (add-semantic-routing): the one
 * source the analytics `layer` filter validates against per-element. */
export const DECISION_LAYERS: readonly DecisionLayer[] = [
  'explicit',
  'header',
  'default',
  'structural',
  'cascade',
  'semantic',
  'workload',
  'path',
  'agent',
  'sticky',
];

/** One member of a fallback chain (#12). */
export interface RouteTarget {
  readonly providerId: string;
  readonly modelId: string;
  readonly externalModelId: string;
}

/** The header that CHOSE the route (add-routing-header-visibility). `value` is
 * the matched OWNED config string, never raw client bytes, and only for the
 * `x-polyrouter-tier` header (a routing-category selector, record-tier-header-value):
 * a direct tier lookup carries the matched tier key (already recorded as
 * tier_assigned), a tier-header remap carries the matched rule's header_value
 * (the tier-ask category). A rule on ANY OTHER header carries its normalized name
 * with a null value — a configured header_value there can itself be a credential
 * ("never log secrets", fail-closed, no denylist). */
export interface MatchedHeader {
  readonly name: string;
  readonly value: string | null;
}

export interface RouteDecision {
  readonly providerId: string;
  readonly modelId: string;
  readonly externalModelId: string;
  /** The resolved tier key, or null for a directly-named model (#11 tier_assigned). */
  readonly tierKey: string | null;
  readonly decisionLayer: DecisionLayer;
  readonly routingReason: string;
  /** The class of the CLASS-SCOPED band rule that decided (add-workload-
   * scoped-bands) — carried as DATA, never inside `routingReason`: the proxy
   * appends ` scope=<class>` as the TERMINAL fragment of the recorded reason
   * (after any quality marker, fall-back trail, capacity note, or
   * classification trail). Absent on generic band decisions and every other
   * layer. */
  readonly scope?: string;
  /** Non-null ONLY for `header`-layer decisions; null everywhere else, including
   * the advisory fall-through (a non-matching client value is never captured). */
  readonly matchedHeader: MatchedHeader | null;
  /** The ordered fallback chain (#12); `chain[0]` is the primary (= the fields
   * above). A tier resolves to all its entries in position order; a direct model
   * to a single-element chain. */
  readonly chain: readonly RouteTarget[];
}

/** The canonical list of resolver error kinds (clarify-batch-reserved-tier-refusal).
 * `RouteErrorKind` derives from it, so the list cannot drift from the type, and the
 * proxy's error-taxonomy test iterates it — every kind is checked in BOTH client
 * envelopes rather than a hand-kept subset. A new kind lands here first; the
 * control plane's `Record<RouteErrorKind, Mapped>` then fails to compile until the
 * kind is mapped (the compile-time totality guard). */
export const ROUTE_ERROR_KINDS = [
  'unknown_model',
  'ambiguous_model',
  'empty_tier',
  'unresolved_target',
  'no_default',
  'batch_only_model',
  'batch_reserved_tier',
  'unknown_tier',
] as const;

export type RouteErrorKind = (typeof ROUTE_ERROR_KINDS)[number];

export interface RouteError {
  readonly error: RouteErrorKind;
  readonly detail?: string;
  /** `batch_only_model` only: the base id derived from the asked-for model, and
   * whether a ROUTABLE model bearing it exists on the SAME provider. The renderer
   * offers it as an alternative only when it does — the router never promises a
   * route it does not have. Derived from owned config, never from client bytes. */
  readonly baseModelId?: string;
  readonly baseIsRoutable?: boolean;
}

/** Build the refusal for an explicit ask that landed on a non-routable model. */
function batchOnlyError(snap: RoutingSnapshot, model: RouteModel): RouteError {
  const parsed = parseModelVariant(model.externalModelId);
  if (parsed === null) return { error: 'batch_only_model', detail: model.externalModelId };
  const sibling = snap.models.find(
    (m) => m.providerId === model.providerId && m.externalModelId === parsed.base,
  );
  return {
    error: 'batch_only_model',
    detail: model.externalModelId,
    baseModelId: parsed.base,
    baseIsRoutable: sibling !== undefined && isRoutable(sibling),
  };
}

export function isRouteError(r: RouteDecision | RouteError): r is RouteError {
  return 'error' in r;
}

function target(model: RouteModel): RouteTarget {
  return {
    providerId: model.providerId,
    modelId: model.id,
    externalModelId: model.externalModelId,
  };
}

function modelDecision(
  model: RouteModel,
  decisionLayer: DecisionLayer,
  routingReason: string,
  tierKey: string | null = null,
): RouteDecision {
  return {
    providerId: model.providerId,
    modelId: model.id,
    externalModelId: model.externalModelId,
    tierKey,
    decisionLayer,
    routingReason,
    matchedHeader: null, // only resolveRoute's header phases override
    chain: [target(model)], // a directly-named model has no fallback
  };
}

function resolveTier(
  snap: RoutingSnapshot,
  tier: RouteTier,
  layer: DecisionLayer,
  reason: string,
  mode: ResolutionMode = 'sync',
  batchEntryPosition?: number,
): RouteDecision | RouteError {
  // Primary is position 0 exactly (if a cascade removed it, the tier is unusable
  // here rather than silently promoting a fallback). The chain is all resolvable
  // entries in position order (#12), chain[0] = the position-0 primary.
  //
  // ONE stated exception (add-model-variant-detection): an entry whose model is
  // NON-ROUTABLE by variant is dropped BEFORE the position-0 rule, because it
  // could never serve — so `[twin@0, base@1]`, which works today only by spending
  // a failed upstream attempt, promotes `base` instead of breaking. This is not
  // the no-silent-promotion case: that rule protects a DELETED position-0 entry
  // (a config accident), whereas a twin is a row we can prove is unservable.
  const all = [...(snap.entriesByTierId.get(tier.id) ?? [])].sort(
    (a, b) => a.position - b.position,
  );
  // A tier whose EVERY stored entry is reserved for batch is refused to a synchronous
  // request as its own kind, `batch_reserved_tier` (clarify-batch-reserved-tier-
  // refusal): the tenant set the whole tier aside, so "no models configured" would
  // be false and the dashboard shows the entries. Three rules, each load-bearing:
  //  - The condition is read from the STORED chain (`all`), never from what the
  //    exclusions below left over. A later edit to the exclusion bookkeeping or to
  //    the primary selection therefore cannot change which kind is returned, and a
  //    chain with an UNRESERVED member (even a non-routable twin) is not a
  //    reservation: it keeps `empty_tier`, because the tenant never reserved it.
  //  - A wholly reserved chain whose position-0 entry is missing still reports the
  //    reservation. The position-0 rule below guards against a config accident
  //    silently promoting a fallback; here no member could serve a synchronous
  //    request whatever sits at position 0, so the reservation is the operative
  //    cause and `empty_tier` would repeat the false message.
  //  - A reserved NON-ROUTABLE entry counts as reserved (the exclusion bookkeeping
  //    below already gives the reservation precedence). In batch mode the same
  //    entry is refused by name with `batch_only_model`.
  // Batch mode never takes this branch: a batch is entitled to a reserved chain.
  if (mode === 'sync' && isWhollyBatchReserved(all)) {
    return { error: 'batch_reserved_tier', detail: tier.key };
  }
  const modelById = (id: string): RouteModel | undefined => snap.models.find((m) => m.id === id);
  const nonRoutable = (e: RouteEntry): boolean => {
    const m = modelById(e.modelId);
    return m !== undefined && !isRoutable(m);
  };
  // A SECOND exclusion (add-batch-mode-routing): an entry RESERVED for batch cannot
  // serve a synchronous request either, so it drops before the position-0 rule on
  // exactly the same terms. Counted separately from the non-routable exclusion —
  // reporting a tenant's deliberate reservation as "batch-only" would describe
  // their configuration as a catalog defect.
  //
  // A BATCH resolution applies neither this exclusion nor a preference for the
  // unreserved: it selects ONE candidate below, so the reservation is what claims
  // batch rather than something the chain composition has to encode.
  const reserved = (e: RouteEntry): boolean => mode === 'sync' && e.mode === 'batch';
  const excludedVariant = all.filter((e) => nonRoutable(e) && !reserved(e)).length;
  const excludedReserved = all.filter(reserved).length;
  const dropped = (e: RouteEntry): boolean => nonRoutable(e) || reserved(e);
  const entries = all.filter((e) => !dropped(e));
  // Promotion is justified ONLY by an exclusion. A position-0 entry that is simply
  // MISSING (deleted, or removed by a cascade) still errors, exactly as before —
  // otherwise an unrelated non-routable member elsewhere in the chain would quietly
  // buy a promotion the no-silent-promotion rule exists to forbid.
  const atZero = all.find((e) => e.position === 0);
  // The bridge walk's exact ask (add-bridge-fallback): THAT reserved entry or nothing. Matched
  // on `position`, never an array index, and never replaced by a neighbour, so a chain edit
  // between the pick and the submission cannot move the job onto another entry's price.
  const asked = mode === 'batch' ? batchEntryPosition : undefined;
  if (asked !== undefined && !batchReservedEntries(all).some((e) => e.position === asked)) {
    return { error: 'unresolved_target', detail: tier.key };
  }
  const primary =
    mode === 'batch'
      ? // ONE candidate, never promoted (add-batch-mode-routing D3): the
        // lowest-position RESERVED entry when the chain holds any, else position 0.
        // The order is the ONE shared rule, `batchReservedEntries` (prepare-bridge-
        // seams): its first member is this candidate, and the Routing page and the
        // batch bridge read the same list. "Holds any" is literal — a reservation that turns out to be unserviceable
        // does not fall back to unreserved capacity, because a later member can be
        // a different provider at a different price and moving bulk work onto
        // billable capacity the tenant did not name is not the router's call.
        //
        // Routability is NOT filtered into this choice, deliberately: a candidate
        // that is non-routable by variant is REFUSED BY NAME below rather than
        // skipped, the same way an explicit ask for a twin is refused. Filtering it
        // here would either dispatch the twin's id upstream (a chain can still hold
        // one — classification never rewrites a stored entry) or mislabel a tier
        // that does hold an entry as `empty_tier`.
        asked === undefined
        ? (batchReservedEntries(all)[0] ?? atZero)
        : batchReservedEntries(all).find((e) => e.position === asked)
      : atZero === undefined
        ? undefined
        : dropped(atZero)
          ? entries[0] // position 0 was excluded → the next eligible member leads
          : atZero;
  // No primary: the tier is unusable here, surfaced as `empty_tier` before any
  // attempt, never a walk that cannot win. A wholly batch-reserved chain was
  // already answered above, so what still lands here is: a tier with no entries;
  // a chain whose members are all non-routable with at least one UNRESERVED; reserved
  // entries mixed with at least one unreserved non-routable entry; and a chain that
  // is not wholly reserved but has no position-0 entry (no silent promotion).
  // A batch resolution reaches it only for an empty tier, or for a chain with no
  // reserved entry and no position 0.
  if (!primary) return { error: 'empty_tier', detail: tier.key };
  const chain: RouteTarget[] = [];
  if (mode === 'batch') {
    // A batch submits exactly once and never falls back across the completion
    // window, so its "chain" is the single candidate — a longer one would imply a
    // promotion this rule forbids.
    const m = modelById(primary.modelId);
    if (m) chain.push(target(m));
  } else {
    for (const e of entries) {
      const m = modelById(e.modelId);
      if (m) chain.push(target(m));
    }
  }
  const primaryModel = modelById(primary.modelId);
  // FK guarantees the model exists; guard defensively as an unresolved target.
  if (!primaryModel || chain.length === 0) return { error: 'unresolved_target', detail: tier.key };
  // A batch's single candidate must still be routable. Refused BY NAME (naming the
  // base id) rather than skipped: `model-variants` forbids dispatching to a twin
  // through ANY path, and skipping would be the promotion D3 rules out. The
  // synchronous branch excludes such members from the chain instead, which is why
  // only this branch needs the check.
  if (mode === 'batch' && !isRoutable(primaryModel)) return batchOnlyError(snap, primaryModel);
  // The exclusion is visible in the recorded reason, on the same terms as #12's
  // capacity-deferral trail — a promoted primary is never silent.
  const parts: string[] = [];
  if (excludedVariant > 0) parts.push(`${String(excludedVariant)} batch-only`);
  if (excludedReserved > 0) parts.push(`${String(excludedReserved)} batch-reserved`);
  const effectiveReason = parts.length > 0 ? `${reason} (excluded ${parts.join(', ')})` : reason;
  return {
    providerId: primaryModel.providerId,
    modelId: primaryModel.id,
    externalModelId: primaryModel.externalModelId,
    tierKey: tier.key,
    decisionLayer: layer,
    routingReason: effectiveReason,
    matchedHeader: null, // only resolveRoute's header phases override
    chain,
  };
}

/** Resolve a structured `tier:<key>` / `model:<id>` target into a decision.
 * Exported so Layer 1 (#13) reuses tier chain-building (§7.4) under the
 * `'structural'` layer; a `tier:` target carries the tier's fallback chain, a
 * `model:` target a single-element chain. */
export function resolveTarget(
  snap: RoutingSnapshot,
  target: string,
  layer: DecisionLayer,
  reason: string,
): RouteDecision | RouteError {
  const parsed = parseRoutingTarget(target);
  if (!parsed) return { error: 'unresolved_target', detail: target };
  if (parsed.kind === 'tier') {
    const tier = snap.tiers.find((t) => t.key === parsed.key);
    if (!tier) return { error: 'unresolved_target', detail: target };
    return resolveTier(snap, tier, layer, reason);
  }
  const model = snap.models.find((m) => m.id === parsed.id);
  if (!model) return { error: 'unresolved_target', detail: target };
  // A stored target that has since become non-routable is a THIRD state, distinct
  // from unresolved: the row exists and the dashboard shows it. Layer-0 callers
  // surface this by name; the smart layers treat any error as degrade-safe.
  if (!isRoutable(model)) return batchOnlyError(snap, model);
  return modelDecision(model, layer, reason);
}

/** The single deterministic RoutingRule ordering (priority desc, then oldest,
 * then id). Exported and generic over the ordering fields (A-45), so Layer 1
 * (#13) band-rule selection AND the config layer's rule listing share ONE
 * comparator — no drift between how rules are evaluated and how they're shown. */
export const ruleOrder = <T extends { priority: number; createdAt: Date; id: string }>(
  a: T,
  b: T,
): number =>
  b.priority - a.priority ||
  a.createdAt.getTime() - b.createdAt.getTime() ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Resolve a structural/cascade band target: the highest-priority rule of
 * `matchType` (auto_high / auto_low), resolved to a decision — or `null` when no
 * such rule exists or its target is unresolvable. Shared by #13 (structural),
 * #14 (cascade), and Layer 2 so all select band rules with the one
 * deterministic ordering.
 *
 * `scope` (add-workload-scoped-bands): the request's deciding workload class.
 * With a scope, the CLASS-SCOPED rules of the band (`workloadClass === scope`)
 * are consulted first — if any exists, the highest-priority one DECIDES for
 * this request (resolved → its target carrying `scope` — the proxy appends the
 * terminal ` scope=<class>` reason fragment;
 * unresolvable → `null`, i.e. the band is unroutable for the class — never a
 * silent fall-back to the generic rule); only when NO scoped rule of the band
 * exists do the GENERIC (unscoped) rules apply exactly as without a scope.
 * A null/undefined scope is byte-identical to the pre-scope behaviour. */
export function resolveBandTarget(
  snap: RoutingSnapshot,
  matchType: string,
  layer: DecisionLayer,
  reason: string,
  scope?: string | null,
): RouteDecision | null {
  const ofBand = snap.rules.filter((r) => r.matchType === matchType);
  const isGeneric = (r: RouteRule): boolean =>
    r.workloadClass === null || r.workloadClass === undefined;
  let rule: RouteRule | undefined;
  let scoped = false;
  if (scope !== undefined && scope !== null) {
    rule = ofBand.filter((r) => r.workloadClass === scope).sort(ruleOrder)[0];
    scoped = rule !== undefined;
  }
  if (rule === undefined) rule = ofBand.filter(isGeneric).sort(ruleOrder)[0];
  if (rule === undefined) return null;
  const decision = resolveTarget(snap, rule.target, layer, reason);
  if (isRouteError(decision)) return null;
  return scoped ? { ...decision, scope: String(scope) } : decision;
}

/** Whether the band's SELECTED rule for `scope` is class-scoped (add-workload-
 * scoped-bands): the cascade plan records per-leg provenance with this so the
 * learning contributor can tell a scoped cheap leg from the generic one. */
export function bandRuleIsScoped(
  snap: RoutingSnapshot,
  matchType: string,
  scope: string | null | undefined,
): boolean {
  if (scope === undefined || scope === null) return false;
  return snap.rules.some((r) => r.matchType === matchType && r.workloadClass === scope);
}

/** Resolve a WORKLOAD target (add-workload-routing): the highest-priority
 * `auto_workload` rule bound to `cls` — the SAME comparator band rules use, so
 * `priority` orders duplicates within a class — rendered with layer
 * `workload` and the verdict's numbers-only reason (a `tier:` target carries
 * its chain, a `model:` target is that single model). `null` when no rule
 * binds the class or its target is unresolved/empty: the caller treats null
 * as "unclaimed" — degrade-safe, never a client-facing error (invariant 1). */
export function resolveWorkloadTarget(
  snap: RoutingSnapshot,
  cls: string,
  reason: string,
): RouteDecision | null {
  const rule = [...snap.rules]
    .filter((r) => r.matchType === 'auto_workload' && r.workloadClass === cls)
    .sort(ruleOrder)[0];
  if (rule === undefined) return null;
  const decision = resolveTarget(snap, rule.target, 'workload', reason);
  return isRouteError(decision) ? null : decision;
}

/** The stored targets `auto` can reach when a request sends no routing header. */
export interface AutoReachTargets {
  /** The Layer-0 baseline (also the cascade's rescue leg): the first `default` rule's
   * target, else the `default` tier; null when the tenant has neither. */
  readonly baseline: string | null;
  /** What the automatic layers can select instead of the baseline. */
  readonly others: readonly string[];
}

/**
 * The one definition of the set `auto` counts (add-tier-limits-to-models-listing): the
 * baseline, the selected `auto_workload` rule of each class, and per band the selected
 * generic rule and the selected rule of each class scope. A static function of the owner's
 * rules: no environment, layer flag, semantic state or tier interactive mode, and nothing a
 * request header or a tier path pin selects, since those requests never enter `auto`.
 *
 * `pinnedTierKey` is the CALLING AGENT's pinned tier (the seam `add-agent-default-tier`
 * wires), not a path pin: a key naming a snapshot tier is then the whole set, any other
 * value is ignored.
 */
export function autoReachTargets(
  snap: RoutingSnapshot,
  pinnedTierKey?: string | null,
): AutoReachTargets {
  if (pinnedTierKey && snap.tiers.some((t) => t.key === pinnedTierKey)) {
    return { baseline: `tier:${pinnedTierKey}`, others: [] };
  }
  const rules = [...snap.rules].sort(ruleOrder);
  const fallback = snap.tiers.some((t) => t.key === DEFAULT_TIER_KEY)
    ? `tier:${DEFAULT_TIER_KEY}`
    : null;
  const baseline = rules.find((r) => r.matchType === 'default')?.target ?? fallback;
  const others: string[] = [];
  const select = (matchType: string, workloadClass: string | null): void => {
    const rule = rules.find(
      (r) => r.matchType === matchType && (r.workloadClass ?? null) === workloadClass,
    );
    if (rule !== undefined) others.push(rule.target);
  };
  for (const cls of WORKLOAD_CLASSES) select('auto_workload', cls);
  for (const band of ['auto_high', 'auto_low']) {
    for (const scope of [null, ...WORKLOAD_CLASSES]) select(band, scope);
  }
  return { baseline, others };
}

/** What a non-empty, non-`auto` `model` field SELECTS in phase 1 (add-batch-bridge D3):
 * an owned model (or several sharing the bare id) or a tier. `alias` is present when a
 * tier-header remap value named the selection (add-tier-aliases), and is that owned value. */
export type ExplicitSelection =
  | {
      readonly kind: 'model';
      /** Every owned model the field names, routable or not: exactly one for a
       * provider-qualified id or an alias, one or more for a bare external id. */
      readonly models: readonly RouteModel[];
      /** True when one exact row is named: a provider-qualified
       * `<providerId>:<externalId>`, or an alias of a `model:<rowId>` target. */
      readonly qualified: boolean;
      readonly alias?: string;
    }
  | { readonly kind: 'tier'; readonly tier: RouteTier; readonly alias?: string }
  /** An alias whose rule names a tier or model the owner no longer has. */
  | { readonly kind: 'unresolved_alias'; readonly alias: string; readonly target: string };

/**
 * The pure phase-1 precedence — the ONE place a `model` field is read as a model, a tier or
 * an alias. An owned model id wins, bare or provider-qualified, routable or not: a name that
 * is both a model and a tier selects the model (a non-routable twin is refused by name, an
 * ambiguous id by `ambiguous_model`, never silently rerouted to the tier). Next, the tier
 * whose key equals it. Last, a tier alias (add-tier-aliases): the value of an
 * `x-polyrouter-tier` remap rule, selecting that rule's target. Empty, `auto` and an
 * unrecognized name select nothing (null).
 *
 * `resolveRoute` calls it, and the batch bridge reads it to learn whether a request reaches
 * a tier at all, so the two can never disagree about what a name selects.
 */
export function explicitTierOf(
  snap: Pick<RoutingSnapshot, 'tiers' | 'rules' | 'models'>,
  modelField: string,
): ExplicitSelection | null {
  if (modelField.length === 0 || modelField === AUTO_ALIAS) return null;
  // provider-qualified "<providerId>:<externalId>" (providerId is a UUID → no colon)
  const colon = modelField.indexOf(':');
  if (colon > 0) {
    const providerId = modelField.slice(0, colon);
    const externalModelId = modelField.slice(colon + 1);
    const qualified = snap.models.find(
      (m) => m.providerId === providerId && m.externalModelId === externalModelId,
    );
    if (qualified) return { kind: 'model', models: [qualified], qualified: true };
    // else: the colon was part of a bare model id — fall through.
  }
  const matches = snap.models.filter((m) => m.externalModelId === modelField);
  if (matches.length > 0) return { kind: 'model', models: matches, qualified: false };
  const tier = snap.tiers.find((t) => t.key === modelField);
  if (tier !== undefined) return { kind: 'tier', tier };
  const rule = findTierRemap(snap.rules, modelField);
  return rule === undefined ? null : aliasSelection(snap, modelField, rule.target);
}

/** What an alias's `tier:<key>` / `model:<rowId>` target selects. */
function aliasSelection(
  snap: Pick<RoutingSnapshot, 'tiers' | 'models'>,
  alias: string,
  stored: string,
): ExplicitSelection {
  const parsed = parseRoutingTarget(stored);
  if (parsed?.kind === 'tier') {
    const tier = snap.tiers.find((t) => t.key === parsed.key);
    if (tier !== undefined) return { kind: 'tier', tier, alias };
  } else if (parsed?.kind === 'model') {
    const model = snap.models.find((m) => m.id === parsed.id);
    if (model !== undefined) return { kind: 'model', models: [model], qualified: true, alias };
  }
  return { kind: 'unresolved_alias', alias, target: stored };
}

/** The tier aliases the listing may advertise (add-tier-aliases D5), in rule order: each
 * remap value that `explicitTierOf` reads as an alias with an existing, routable target, so
 * a listed id resolves by construction. */
export function listTierAliases(
  snap: Pick<RoutingSnapshot, 'tiers' | 'rules' | 'models'>,
): string[] {
  const aliases = new Set<string>();
  for (const rule of [...snap.rules].sort(ruleOrder)) {
    if (rule.headerValue === null) continue;
    const selected = explicitTierOf(snap, rule.headerValue);
    if (selected === null || selected.kind === 'unresolved_alias') continue;
    if (selected.alias === undefined) continue;
    if (selected.kind === 'model' && !selected.models.every(isRoutable)) continue;
    aliases.add(selected.alias);
  }
  return [...aliases];
}

/** What a tier ask names: the owned remap rule or the owned tier key it matched. */
type TierAskMatch =
  | { readonly kind: 'remap'; readonly rule: RouteRule; readonly value: string }
  | { readonly kind: 'tier'; readonly tier: RouteTier };

/** The value remap an ask names: the first tier-header rule, in rule order, whose value
 * equals it exactly. Shared by the tier ask (header and path pin) and the `model`-field
 * alias, so the two read the same rules. */
function findTierRemap(rules: readonly RouteRule[], ask: string): RouteRule | undefined {
  return [...rules]
    .sort(ruleOrder)
    .find(
      (r) =>
        r.matchType === 'header' &&
        r.headerValue === ask &&
        r.headerName.toLowerCase() === TIER_HEADER_NAME,
    );
}

/** The one lookup order for a tier ask, header and path pin alike: value remaps first
 * (tier-header rules matching the value, in rule order), so a remap stays effective even
 * when its value collides with a literal tier key; then the owned tier key. Both matches
 * are exact and case-sensitive. */
function matchTierAsk<T extends Pick<RouteTier, 'key'>>(
  tiers: readonly T[],
  rules: readonly RouteRule[],
  ask: string,
): Exclude<TierAskMatch, { kind: 'tier' }> | { readonly kind: 'tier'; readonly tier: T } | null {
  const rule = findTierRemap(rules, ask);
  if (rule !== undefined) return { kind: 'remap', rule, value: ask };
  const tier = tiers.find((t) => t.key === ask);
  return tier === undefined ? null : { kind: 'tier', tier };
}

/** Whether a tier ask MATCHES anything the owner configured (add-tier-path-prefix), for the
 * models surface. It does not judge whether the match can serve: an empty tier or a remap
 * with a deleted target still matches, and fails on chat with its own error. */
export function tierAskResolves(
  snap: {
    readonly tiers: readonly Pick<RouteTier, 'key'>[];
    readonly rules: readonly RouteRule[];
  },
  ask: string,
): boolean {
  return matchTierAsk(snap.tiers, snap.rules, ask) !== null;
}

/** How one kind of tier ask is recorded. */
interface TierAskRecording {
  readonly layer: DecisionLayer;
  readonly remapReason: (rule: RouteRule, value: string) => string;
  readonly tierReason: (key: string) => string;
  /** Absent = no header chose the route (a path pin), so `matchedHeader` stays null. */
  readonly matchedHeader?: (name: string, value: string) => MatchedHeader;
}

const HEADER_ASK: TierAskRecording = {
  layer: 'header',
  remapReason: (rule) => `header rule ${rule.headerName}`,
  tierReason: (key) => `${TIER_HEADER_NAME}: ${key}`,
  matchedHeader: (name, value) => ({ name, value }),
};

const PATH_ASK: TierAskRecording = {
  layer: 'path',
  remapReason: (_rule, value) => `tier path rule: ${value}`,
  tierReason: (key) => `tier path: ${key}`,
};

/** Resolve a tier ask; null = it matched nothing (the caller decides what a miss means).
 * Everything recorded comes from the OWNED config that matched, never the client's string:
 * a remap records its rule's value (the tier-ask category, e.g. `shopping`), a direct
 * lookup the tier's key. A match that cannot serve surfaces its own error. */
function lookupTierAsk(
  snap: RoutingSnapshot,
  ask: string,
  mode: ResolutionMode,
  batchEntryPosition: number | undefined,
  recording: TierAskRecording,
): RouteDecision | RouteError | null {
  const match = matchTierAsk(snap.tiers, snap.rules, ask);
  if (match === null) return null;
  const d =
    match.kind === 'remap'
      ? resolveTarget(
          snap,
          match.rule.target,
          recording.layer,
          recording.remapReason(match.rule, match.value),
        )
      : resolveTier(
          snap,
          match.tier,
          recording.layer,
          recording.tierReason(match.tier.key),
          mode,
          batchEntryPosition,
        );
  if (isRouteError(d) || recording.matchedHeader === undefined) return d;
  const matchedHeader =
    match.kind === 'remap'
      ? recording.matchedHeader(match.rule.headerName, match.value)
      : recording.matchedHeader(TIER_HEADER_NAME, match.tier.key);
  return { ...d, matchedHeader };
}

export function resolveRoute(
  snap: RoutingSnapshot,
  parsed: ParsedRoute,
): RouteDecision | RouteError {
  const mf = parsed.modelField;
  // Which mode this resolution is FOR. Rules are unreachable on the batch path (a
  // batch always names a non-empty explicit model or tier, so phase 1 terminates
  // first), so only the tier phases need it.
  const resolutionMode: ResolutionMode = parsed.mode ?? 'sync';

  // Phase 1 — an explicit selection in the `model` field terminates here. WHAT the field
  // selects is decided by `explicitTierOf`, the one precedence the batch bridge shares, so
  // the bridge and this resolution can never disagree about what a name selects.
  if (mf.length > 0 && mf !== AUTO_ALIAS) {
    const selected = explicitTierOf(snap, mf);
    // non-empty, unrecognized → a clear error, never a silent default
    if (selected === null) return { error: 'unknown_model', detail: mf };
    if (selected.kind === 'unresolved_alias') {
      return { error: 'unresolved_target', detail: selected.target };
    }
    const aliasReason = selected.alias === undefined ? null : `explicit alias ${selected.alias}`;
    // tier key or alias (a name that is both a model and a tier resolved to the model above)
    if (selected.kind === 'tier') {
      return resolveTier(
        snap,
        selected.tier,
        'explicit',
        aliasReason ?? `explicit tier ${mf}`,
        resolutionMode,
        parsed.batchEntryPosition,
      );
    }
    if (selected.qualified) {
      // The exact row decides — even if a routable model elsewhere shares the
      // bare id, a qualified ask names THIS one (add-model-variant-detection).
      const qualified = selected.models[0]!;
      if (!isRoutable(qualified)) return batchOnlyError(snap, qualified);
      return modelDecision(
        qualified,
        'explicit',
        aliasReason ?? `explicit model ${qualified.externalModelId}`,
      );
    }
    // Bare external id. Ambiguity is counted over ROUTABLE matches only, so this
    // phase and `GET /v1/models` (which advertises only routable ids) can never
    // disagree about whether an advertised id resolves.
    const routable = selected.models.filter(isRoutable);
    if (routable.length === 1)
      return modelDecision(routable[0]!, 'explicit', `explicit model ${mf}`);
    if (routable.length > 1) return { error: 'ambiguous_model', detail: mf };
    // No routable match, but the id IS a model the tenant owns: refuse by name
    // rather than send them to qualify an id that cannot serve under any provider.
    return batchOnlyError(snap, selected.models[0]!);
  }

  // Phase 1 made no selection (empty or `auto`): fall through to header/default.
  const rules = [...snap.rules].sort(ruleOrder);

  // Phase 2 — the tier ask. A path pin (add-tier-path-prefix) is the ask when present, the
  // header is then not consulted, and a miss is an error: a typo in a base URL must not
  // bill the default tier for as long as the client runs.
  if (parsed.pinnedTier !== undefined) {
    return (
      lookupTierAsk(
        snap,
        parsed.pinnedTier,
        resolutionMode,
        parsed.batchEntryPosition,
        PATH_ASK,
      ) ?? { error: 'unknown_tier' }
    );
  }
  // The tier header (add-tier-header-precedence): a request carrying a non-empty
  // `x-polyrouter-tier` that RESOLVES here wins structurally — no rule on another header, of
  // any priority, can shadow the per-request tier ask. `x-polyrouter-tier` is a
  // routing-CATEGORY header, so its matched value is recorded (record-tier-header-value);
  // rules on any OTHER header still emit the name only — a value there can be a credential.
  const builtin = parsed.headers[TIER_HEADER_NAME];
  if (builtin !== undefined && builtin.length > 0) {
    const asked = lookupTierAsk(
      snap,
      builtin,
      resolutionMode,
      parsed.batchEntryPosition,
      HEADER_ASK,
    );
    if (asked !== null) return asked;
    // a value matching no remap and no tier is advisory — fall through.
  }

  // Phase 3 — rules on OTHER headers (tier-header rules are exclusively
  // phase-2 remaps; without the tier header they could never match anyway).
  for (const r of rules) {
    if (r.matchType !== 'header' || r.headerValue === null) continue;
    if (r.headerName.toLowerCase() === TIER_HEADER_NAME) continue;
    // The client tag is a label, never a routing input: a rule stored under its name before
    // the header had that meaning no longer matches (add-request-id-echo-and-tag).
    if (r.headerName.toLowerCase() === CLIENT_TAG_HEADER) continue;
    if (parsed.headers[r.headerName.toLowerCase()] === r.headerValue) {
      const d = resolveTarget(snap, r.target, 'header', `header rule ${r.headerName}`);
      if (isRouteError(d)) return d;
      return { ...d, matchedHeader: { name: r.headerName, value: null } };
    }
  }

  // The agent's default tier (add-agent-default-tier): a pin on the calling agent, replacing
  // the tenant-wide default below. Its own layer, so no automatic layer runs, and a tier that
  // cannot serve is its own error. A key naming no tier (deleted) is skipped, and the default
  // decision's reason says so; the key is the owner's stored value, never request bytes.
  const pin = parsed.agentDefaultTier;
  const pinned = pin === undefined ? undefined : snap.tiers.find((t) => t.key === pin);
  if (pinned !== undefined) {
    return resolveTier(
      snap,
      pinned,
      'agent',
      `agent default tier ${pinned.key}`,
      resolutionMode,
      parsed.batchEntryPosition,
    );
  }

  const fallback = resolveDefault(snap, rules, mf, resolutionMode, parsed.batchEntryPosition);
  if (pin === undefined || isRouteError(fallback)) return fallback;
  return {
    ...fallback,
    routingReason: `${fallback.routingReason} (agent default tier "${pin}" unavailable)`,
  };
}

/** The tenant-wide default: a `default`-match rule, else the seeded `default` tier. */
function resolveDefault(
  snap: RoutingSnapshot,
  rules: readonly RouteRule[],
  modelField: string,
  mode: ResolutionMode,
  batchEntryPosition: number | undefined,
): RouteDecision | RouteError {
  // Phase 4 — a `default`-match rule.
  for (const r of rules) {
    if (r.matchType === 'default') {
      return resolveTarget(snap, r.target, 'default', 'default rule');
    }
  }

  // Phase 5 — the seeded `default` tier.
  const def = snap.tiers.find((t) => t.key === DEFAULT_TIER_KEY);
  if (!def) return { error: 'no_default' };
  return resolveTier(
    snap,
    def,
    'default',
    modelField === AUTO_ALIAS ? 'auto → default tier' : 'default tier',
    mode,
    batchEntryPosition,
  );
}
