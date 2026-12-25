/** Routing-config constants shared by the management API (#9) and the proxy
 * (#10) so both sides agree on keys, the tier header, and the fallback cap.
 * Pure — no DB, no clock, no network. */

/** The always-present, seeded tier every tenant has (spec §5). */
export const DEFAULT_TIER_KEY = 'default';

/** How a tier answers an interactive request whose batch-reserved entry it would have to use
 * (add-batch-bridge): `refuse` is today's `batch_reserved_tier` refusal and the default for
 * every tier; `bridge` serves it through the batch API. Closed at the database
 * (`tier_interactive_mode_valid`), and the seeded `default` tier is never `bridge`
 * (`tier_default_never_bridged`). */
export const TIER_INTERACTIVE_MODES = ['refuse', 'bridge'] as const;
export type TierInteractiveMode = (typeof TIER_INTERACTIVE_MODES)[number];

/** The prompt-cache lifetime a bridged tier asks for (add-bridge-cache-policy): `keep` (the
 * default) leaves the client's own lifetimes; `1h` is the opt-in policy that gives the
 * client's plain cache markers a one-hour lifetime. Stored per tier, never `1h` on the seeded
 * `default` tier (`tier_default_never_cache_ttl`), and gated in the API on a known batch
 * 1-hour write rate (`routing-config`). Closed at the database
 * (`tier_bridge_cache_ttl_valid`). */
export const TIER_BRIDGE_CACHE_TTLS = ['keep', '1h'] as const;
export type TierBridgeCacheTtl = (typeof TIER_BRIDGE_CACHE_TTLS)[number];

/** A tier's per-attempt deadline for the bridge walk (add-bridge-fallback, design D13): how long
 * a non-final attempt may run before it is cancelled and the next reserved entry is tried. One
 * source for the database CHECK, the DTO and the dashboard. The floor sits above the usual batch
 * turnaround, so a deadline does not cancel healthy jobs and pay cold hops; the ceiling is the
 * providers' completion window. */
export const TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS = 600_000;
export const TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS = 86_400_000;
export const TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS = 10_800_000;

/** Default header a `header` RoutingRule matches on to force a tier (spec §7.2).
 * Stored lower-cased; HTTP header names are case-insensitive. */
export const TIER_HEADER_NAME = 'x-polyrouter-tier';

/** The client's own label for a request (add-request-id-echo-and-tag). It is recorded and never
 * routed on: the resolver skips a header rule keyed on it and a rule write naming it is refused. */
export const CLIENT_TAG_HEADER = 'x-polyrouter-tag';

/** The opt-in automatic-routing alias (spec §2, §6.1). Reserved — it can never
 * be a user-defined tier key, so it cannot shadow the alias. */
export const AUTO_ALIAS = 'auto';

/** Max ordered models in a tier's fallback chain (spec §7.4). Mirrors the
 * `routing_entry.position BETWEEN 0 AND 4` CHECK — positions `0..4`. */
export const MAX_MODELS_PER_TIER = 5;

/** A tier key is a lowercase slug (1–64 chars): starts alphanumeric, then
 * alphanumerics / `-` / `_`. Keeps keys safe as header values and stable ids. */
export const TIER_KEY_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,63})$/;

/** A tier is WHOLLY batch-reserved when it holds at least one entry and EVERY
 * stored entry has `mode: 'batch'` (clarify-batch-reserved-tier-refusal). Such a
 * tier can never serve a synchronous request, whichever entry sits at position 0,
 * so the proxy refuses it with `batch_reserved_tier` rather than `empty_tier`.
 *
 * ONE rule for both sides: the resolver (data plane) and the dashboard's Routing
 * page call this same function, so the page and the proxy cannot disagree about
 * which tiers are "batch only". An EMPTY list is false — an empty tier is a
 * different state (`empty_tier`). Order-independent; reads only each entry's
 * stored `mode`, never the position, the model, or what an exclusion left. */
export function isWhollyBatchReserved(entries: readonly { readonly mode: string }[]): boolean {
  return entries.length > 0 && entries.every((e) => e.mode === 'batch');
}

/** A tier's batch-reserved entries — the stored `mode: 'batch'` entries in
 * ascending `position` (prepare-bridge-seams). ONE ordering rule for every reader:
 * a batch's single candidate is the FIRST member, the Routing page names that same
 * entry as the one a batch uses, and the batch bridge (BR-4) and its walk (BR-5)
 * read this same list. Returns a NEW array and never mutates its input, so it is
 * safe over a frozen or shared chain whatever order storage returned it in.
 *
 * Eligibility is NOT this list's length: whether a tier is wholly reserved stays
 * `isWhollyBatchReserved` (a mixed chain lists its reserved entries yet is not
 * wholly reserved). An empty result means no entry is reserved. */
export function batchReservedEntries<
  E extends { readonly mode: string; readonly position: number },
>(entries: readonly E[]): E[] {
  return entries.filter((e) => e.mode === 'batch').sort((a, b) => a.position - b.position);
}

/** The bridge walk's candidate rule (BR-5, add-bridge-fallback): the first batch-reserved
 * entry whose `position` is above `afterPosition`, or the first reserved entry when it is
 * `null`; `null` when none is left. It reads the same shared order as every other reader
 * (`batchReservedEntries`), over the chain as stored NOW, and compares positions, never array
 * indexes: a deleted or inserted entry changes only the answers for the positions it occupies,
 * so a mid-turn edit neither repeats an entry nor skips one that was not yet tried. Never
 * mutates its input. */
export function nextBatchReservedEntry<
  E extends { readonly mode: string; readonly position: number },
>(entries: readonly E[], afterPosition: number | null): E | null {
  const next = batchReservedEntries(entries).find(
    (e) => afterPosition === null || e.position > afterPosition,
  );
  return next ?? null;
}

/** Valid rule match types (spec §5, §7.2). `header`/`default` drive Layer-0
 * resolution; `auto_high`/`auto_low` are Layer-1 structural band targets —
 * consumed only by the structural router (#13) and inert in Layer 0;
 * `auto_workload` binds ONE workload class to a target (add-workload-routing)
 * — consumed only by the workload stage, inert in Layer 0, degrade-safe. */
export const RULE_MATCH_TYPES = [
  'header',
  'default',
  'auto_high',
  'auto_low',
  'auto_workload',
] as const;
export type RuleMatchType = (typeof RULE_MATCH_TYPES)[number];

/* ── Workload taxonomy (add-workload-telemetry, Epic W) ─────────────────────────
 *
 * The categorical "what KIND of work is this?" axis beside the complexity axis.
 * ONE shared contract for the proxy, the management API, analytics, and the
 * dashboard: adding/removing/renaming a class is a taxonomy REVISION delivered
 * by a change — never a silent edit. Class keys are lowercase slugs under
 * `TIER_KEY_PATTERN` so they stay header-safe and stable as ids.
 */

/** Bumps when the CLASS LIST changes (add/remove/rename). */
export const WORKLOAD_TAXONOMY_VERSION = 'v1';

/** Bumps for ANY change that affects how the STRUCTURAL source assigns a class —
 * a signal's interpretation, the precedence order, the share rule, or the
 * contributing extractor's semantics (including its scan boundary) — so
 * behaviorally different classifiers never share a `workload_revision` even
 * when thresholds and the class list are unchanged. */
export const STRUCTURAL_WORKLOAD_CLASSIFIER_VERSION = 'c1';

/** The routable workload classes. `research`/`writing` are reserved for the
 * semantic source (a later change) and are never produced structurally. */
export const WORKLOAD_CLASSES = ['code', 'research', 'vision', 'structured', 'writing'] as const;
export type WorkloadClass = (typeof WORKLOAD_CLASSES)[number];

/** Telemetry-only: "evaluated, no specialist workload detected". NEVER a
 * routable class (a rule may not target it). */
export const WORKLOAD_NONE = 'none' as const;
export type WorkloadVerdictClass = WorkloadClass | typeof WORKLOAD_NONE;

/** What the structural source can emit (besides `none`). */
export const STRUCTURAL_WORKLOAD_CLASSES = ['code', 'vision', 'structured'] as const;
export type StructuralWorkloadClass = (typeof STRUCTURAL_WORKLOAD_CLASSES)[number];

/** What the SEMANTIC source can emit besides `none` (add-semantic-workloads):
 * the reserved classes only — the structural classes stay the structural
 * source's by construction (the five-way argmax is internal to the classifier). */
export const SEMANTIC_WORKLOAD_CLASSES = ['research', 'writing'] as const;
export type SemanticWorkloadClass = (typeof SEMANTIC_WORKLOAD_CLASSES)[number];

/** Bumps for ANY change to how the SEMANTIC source assigns a class (the
 * emission rule, the rails' meaning, the argmax/margin semantics) — thresholds,
 * anchors, embedder, and extractor are digested separately into the revision. */
export const SEMANTIC_WORKLOAD_CLASSIFIER_VERSION = 's1';

/** Which classifier produced a verdict. */
export const WORKLOAD_SOURCES = ['structural', 'semantic'] as const;
export type WorkloadSource = (typeof WORKLOAD_SOURCES)[number];
