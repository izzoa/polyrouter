import {
  DEFAULT_TIER_KEY,
  batchReservedEntries,
  isWhollyBatchReserved,
  parseRoutingTarget,
} from '@polyrouter/shared';
import type { RuleDto, TierDto, TierEntryDto } from './api';
import { effectiveRuleOrder } from './bandTargets';

/** View-model for what a tier's batch reservations mean on the Routing page's
 * Tiers & headers card (clarify-batch-reserved-tier-refusal D8). Pure — a function
 * of one tier, its entries and the rules snapshot, so every display rule is
 * unit-testable and the card carries no logic of its own.
 *
 * Two questions, kept apart:
 * - WHICH tiers are batch only is the shared `isWhollyBatchReserved` (the
 *   resolver's own rule), so the page and the proxy cannot disagree.
 * - WHICH implicit Layer-0 paths reach a batch-only tier is the SPA's restatement
 *   of `resolveRoute`'s phase order (2a/2b/3 header rules, 4 `default` rule, 5 the
 *   seeded `default` tier) using the SPA's `effectiveRuleOrder`, the proxy's
 *   `ruleOrder`. That half is not shared by construction, so the tests pin it with
 *   an effective rule placed beside a shadowed one. */

/** One implicit way a request reaches the tier without naming it. */
export type ImplicitPath =
  /** The seeded `default` tier, reached by every request that falls through all
   * rules — `auto` requests included, which are refused before automatic routing
   * runs. Only while no `default`-match rule exists. */
  | { kind: 'default_tier' }
  /** The EFFECTIVE `default`-match rule targets this tier. */
  | { kind: 'default_rule'; rule: RuleDto }
  /** An EFFECTIVE `header` rule (a tier-header remap or a rule on another header)
   * targets this tier. `name` and `value` are the rule's stored header name and
   * exact value. */
  | { kind: 'header_rule'; rule: RuleDto; name: string; value: string };

export interface TierReservation {
  /** Every stored entry is reserved for batch (and there is at least one) — the
   * resolver's `batch_reserved_tier` condition. False for an empty tier. */
  batchOnly: boolean;
  /** The lowest-position reserved entry — the only one a batch submission uses.
   * Null when no entry is reserved. Independent of `batchOnly`: a mixed tier has
   * one too. */
  firstReserved: TierEntryDto | null;
  /** The model ids of every reserved entry AFTER `firstReserved`, in position
   * order: a batch never walks to them, and interactive requests skip them too, so each
   * row carries a "Not used" note. While the tier's batch bridge is active the bridge does
   * walk to them (add-bridge-fallback), and the card words each such row as a fallback
   * instead. Empty when fewer than two entries are reserved. */
  laterReserved: string[];
  /** The implicit Layer-0 paths that reach this tier and are therefore REFUSED. Empty
   * unless `batchOnly` (a tier that serves is never a caution), and empty for a tier
   * reached only by name — the `model` field or a direct `x-polyrouter-tier` value —
   * because a tier set aside for batch work is a supported configuration. Order is
   * stable: the seeded `default` tier, the effective `default`-match rule, then the
   * effective header rules in `effectiveRuleOrder`. Never lists `auto_*` rules
   * (they degrade), `model:` targets, rules targeting another tier, or a shadowed
   * `default` or `header` rule. */
  implicitPaths: ImplicitPath[];
}

/** The `header` rule the proxy consults for this rule's (header name, header value):
 * the FIRST under `effectiveRuleOrder` among `header` rules sharing that name —
 * compared case-insensitively, as the resolver does — and that exact value. A
 * shadowed duplicate is never consulted by phases 2–3, so it reaches nothing.
 *
 * Shared with the Header rules card so its refusal note and the tier card's
 * caution use ONE test. A rule with no value is never matched by the resolver, so
 * it is never effective; a non-`header` rule is not one. */
export function isEffectiveHeaderRule(rule: RuleDto, rules: readonly RuleDto[]): boolean {
  if (rule.matchType !== 'header' || rule.headerValue === null) return false;
  const name = rule.headerName.toLowerCase();
  return !rules.some(
    (r) =>
      r.id !== rule.id &&
      r.matchType === 'header' &&
      r.headerValue === rule.headerValue &&
      r.headerName.toLowerCase() === name &&
      effectiveRuleOrder(r, rule) < 0,
  );
}

function targetsTier(rule: RuleDto, key: string): boolean {
  const parsed = parseRoutingTarget(rule.target);
  return parsed !== null && parsed.kind === 'tier' && parsed.key === key;
}

function implicitPathsOf(tier: TierDto, rules: readonly RuleDto[]): ImplicitPath[] {
  const ordered = [...rules].sort(effectiveRuleOrder);
  const paths: ImplicitPath[] = [];

  // Phase 4 returns the first `default`-match rule's target and never falls through
  // to phase 5, so ANY such rule — whatever it targets, resolvable or not — makes the
  // seeded `default` tier unreachable implicitly. Only while none exists is it listed.
  const defaultRule = ordered.find((r) => r.matchType === 'default');
  if (defaultRule === undefined) {
    if (tier.key === DEFAULT_TIER_KEY) paths.push({ kind: 'default_tier' });
  } else if (targetsTier(defaultRule, tier.key)) {
    // Only the EFFECTIVE one: a later `default`-match rule is shadowed.
    paths.push({ kind: 'default_rule', rule: defaultRule });
  }

  for (const r of ordered) {
    if (r.matchType !== 'header' || r.headerValue === null) continue;
    if (!targetsTier(r, tier.key)) continue;
    if (!isEffectiveHeaderRule(r, rules)) continue;
    paths.push({ kind: 'header_rule', rule: r, name: r.headerName, value: r.headerValue });
  }
  return paths;
}

export function tierReservation(
  tier: TierDto,
  entries: readonly TierEntryDto[],
  rules: readonly RuleDto[],
): TierReservation {
  // The reserved entries in position order are ONE shared rule (prepare-bridge-seams):
  // the resolver's batch candidate is the same list's first member, so the page names
  // exactly the entry a batch uses. Eligibility (`batchOnly`) stays the predicate, never
  // this list's length.
  const reserved = batchReservedEntries(entries);
  const batchOnly = isWhollyBatchReserved(entries);
  return {
    batchOnly,
    firstReserved: reserved[0] ?? null,
    laterReserved: reserved.slice(1).map((e) => e.modelId),
    implicitPaths: batchOnly ? implicitPathsOf(tier, rules) : [],
  };
}
