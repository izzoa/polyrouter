import { loadConfig, registerConfig, z } from '@polyrouter/shared';
// One definition of the gap rail, shared with the calibrator that writes the
// pairs this function re-validates (fix-tangent-gap-rail). `calibration.config`
// imports only `@polyrouter/shared`, so this introduces no cycle.
import { gapAdmissible } from '../calibration/calibration.config';
import {
  DEFAULT_REASONING_ADJUST,
  DEFAULT_STRUCTURAL_WEIGHTS,
  DEFAULT_WORKLOAD_THRESHOLDS,
  STRUCTURAL_WEIGHT_KEYS,
  WORKLOAD_THRESHOLD_KEYS,
  workloadRevision,
  type StructuralWeights,
  type WorkloadThresholds,
} from '@polyrouter/data-plane';

/** Automatic-routing config (#13, spec §7.2/§7.6). `ROUTING_AUTO_LAYERS` gates
 * the opt-in smart layers (default `structural`; empty → pure Layer 0); the
 * structural thresholds/alpha/weights are the "expose thresholds/weights for
 * power users" knobs. Semantic cross-field validation (LOW < HIGH, weight
 * shape) runs in the loader and fails boot fast (§12). */

export const ROUTING_CONFIG = 'polyrouter:routing-config';

/** The complete set of recognizable `ROUTING_AUTO_LAYERS` tokens.
 * `semantic` is accepted from add-semantic-embedder onward (capability
 * requires a loaded embedder; consumed by routing from add-semantic-routing). */
export const AUTO_LAYER_TOKENS: ReadonlySet<string> = new Set([
  'structural',
  'cascade',
  'semantic',
]);

registerConfig(
  'routing',
  z.object({
    ROUTING_AUTO_LAYERS: z.string().default('structural'),
    ROUTING_STRUCTURAL_HIGH_THRESHOLD: z.coerce.number().min(0).max(1).default(0.6),
    ROUTING_STRUCTURAL_LOW_THRESHOLD: z.coerce.number().min(0).max(1).default(0.25),
    ROUTING_STRUCTURAL_BASELINE_ALPHA: z.coerce.number().gt(0).max(1).default(0.2),
    ROUTING_STRUCTURAL_WEIGHTS: z.string().optional(),
    ROUTING_WORKLOAD_THRESHOLDS: z.string().optional(),
    ROUTING_CASCADE_QUALITY_THRESHOLD: z.coerce.number().gt(0).max(1).default(0.5),
    ROUTING_CASCADE_CHEAP_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
    // add-sticky-auto-routing: `off` is the instance kill switch; unset means `on`, which only
    // makes the hold AVAILABLE (each tenant still switches it on in the dashboard).
    ROUTING_AUTO_STICKY: z.enum(['off', 'on']).default('on'),
    ROUTING_AUTO_STICKY_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3_600),
    ROUTING_AUTO_STICKY_TIMEOUT_MS: z.coerce.number().int().min(10).max(1_000).default(100),
  }),
);

export type RoutingEnv = {
  ROUTING_AUTO_LAYERS: string;
  ROUTING_STRUCTURAL_HIGH_THRESHOLD: number;
  ROUTING_STRUCTURAL_LOW_THRESHOLD: number;
  ROUTING_STRUCTURAL_BASELINE_ALPHA: number;
  ROUTING_STRUCTURAL_WEIGHTS?: string;
  ROUTING_WORKLOAD_THRESHOLDS?: string;
  ROUTING_CASCADE_QUALITY_THRESHOLD: number;
  ROUTING_CASCADE_CHEAP_TIMEOUT_MS: number;
  ROUTING_AUTO_STICKY?: 'off' | 'on';
  ROUTING_AUTO_STICKY_TTL_SECONDS?: number;
  ROUTING_AUTO_STICKY_TIMEOUT_MS?: number;
};

/** The sticky hold's instance settings (add-sticky-auto-routing). */
export interface StickyConfig {
  /** False only when `ROUTING_AUTO_STICKY=off` (the kill switch). */
  readonly available: boolean;
  readonly ttlSeconds: number;
  readonly timeoutMs: number;
}

export interface StructuralConfig {
  readonly high: number;
  readonly low: number;
  readonly baselineAlpha: number;
  readonly weights: StructuralWeights;
  /** Declared-reasoning adjustment magnitude R (add-auto-hint-features);
   * bounded [0, 0.5]. Configured as the `reasoning` key of
   * ROUTING_STRUCTURAL_WEIGHTS — EXCLUDED from ambient normalization. */
  readonly reasoningAdjust: number;
}

export interface CascadeConfig {
  /** Layer 3 (cascade) enabled — implies structural (the ambiguity signal). */
  readonly enabled: boolean;
  /** Escalate when the cheap answer's quality score is below this (0,1]. */
  readonly qualityThreshold: number;
  /** Bound on the buffered cheap-response drain so a hung upstream still escalates. */
  readonly cheapTimeoutMs: number;
}

/** Structural WORKLOAD classification config (add-workload-telemetry D3/D4):
 * the effective thresholds and the revision stamp computed ONCE at boot —
 * never hashed per request, never from content. */
export interface WorkloadConfig {
  readonly thresholds: WorkloadThresholds;
  /** `structural/<taxonomy v>/<classifier v>/<threshold digest>`. */
  readonly revision: string;
}

export interface RoutingConfig {
  /** Enabled smart layers (e.g. `structural`); empty = pure Layer 0. */
  readonly autoLayers: ReadonlySet<string>;
  readonly structural: StructuralConfig;
  readonly cascade: CascadeConfig;
  readonly workload: WorkloadConfig;
  readonly sticky: StickyConfig;
}

/** Parse + validate the optional workload-threshold override
 * (`ROUTING_WORKLOAD_THRESHOLDS`, add-workload-telemetry D3) with the
 * `ROUTING_STRUCTURAL_WEIGHTS` discipline: known keys merge over the defaults;
 * `codeShare` must be finite in (0, 1]; `codeMinChars` a non-negative integer;
 * malformed JSON, an unknown key, or an out-of-range value REJECTS boot naming
 * the variable — never a silent clamp. */
export function parseWorkloadThresholds(json: string | undefined): WorkloadThresholds {
  if (json === undefined || json.trim() === '') return DEFAULT_WORKLOAD_THRESHOLDS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('ROUTING_WORKLOAD_THRESHOLDS must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('ROUTING_WORKLOAD_THRESHOLDS must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  const known = new Set<string>(WORKLOAD_THRESHOLD_KEYS);
  for (const k of Object.keys(obj)) {
    if (!known.has(k)) throw new Error(`ROUTING_WORKLOAD_THRESHOLDS has unknown key "${k}"`);
  }
  let codeShare = DEFAULT_WORKLOAD_THRESHOLDS.codeShare;
  if ('codeShare' in obj) {
    const v = obj['codeShare'];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 1) {
      throw new Error('ROUTING_WORKLOAD_THRESHOLDS.codeShare must be a finite number in (0, 1]');
    }
    codeShare = v;
  }
  let codeMinChars = DEFAULT_WORKLOAD_THRESHOLDS.codeMinChars;
  if ('codeMinChars' in obj) {
    const v = obj['codeMinChars'];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
      throw new Error('ROUTING_WORKLOAD_THRESHOLDS.codeMinChars must be a non-negative integer');
    }
    codeMinChars = v;
  }
  return { codeShare, codeMinChars };
}

/** Parse + validate the optional weight override: the 7 AMBIENT keys are merged
 * over the built-ins and normalized to sum 1 (byte-identical legacy semantics);
 * the `reasoning` key is the declared-adjustment MAGNITUDE R — excluded from
 * normalization, bounded [0, 0.5] (add-auto-hint-features). Rejects unknown
 * keys and any non-finite/negative value. */
export function parseStructuralWeights(json: string | undefined): {
  weights: StructuralWeights;
  reasoningAdjust: number;
} {
  if (json === undefined || json.trim() === '') {
    return { weights: DEFAULT_STRUCTURAL_WEIGHTS, reasoningAdjust: DEFAULT_REASONING_ADJUST };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('ROUTING_STRUCTURAL_WEIGHTS must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('ROUTING_STRUCTURAL_WEIGHTS must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  const known = new Set<string>([...STRUCTURAL_WEIGHT_KEYS, 'reasoning']);
  for (const k of Object.keys(obj)) {
    if (!known.has(k)) throw new Error(`ROUTING_STRUCTURAL_WEIGHTS has unknown key "${k}"`);
  }
  let reasoningAdjust = DEFAULT_REASONING_ADJUST;
  if ('reasoning' in obj) {
    const r = obj['reasoning'];
    if (typeof r !== 'number' || !Number.isFinite(r) || r < 0 || r > 0.5) {
      throw new Error('ROUTING_STRUCTURAL_WEIGHTS.reasoning must be a finite number in [0, 0.5]');
    }
    reasoningAdjust = r;
  }
  const merged: Record<keyof StructuralWeights, number> = { ...DEFAULT_STRUCTURAL_WEIGHTS };
  for (const k of STRUCTURAL_WEIGHT_KEYS) {
    if (k in obj) {
      const v = obj[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        throw new Error(`ROUTING_STRUCTURAL_WEIGHTS.${k} must be a finite number ≥ 0`);
      }
      merged[k] = v;
    }
  }
  const sum = STRUCTURAL_WEIGHT_KEYS.reduce((a, k) => a + merged[k], 0);
  if (!Number.isFinite(sum) || sum <= 0) {
    throw new Error('ROUTING_STRUCTURAL_WEIGHTS must have a positive finite sum');
  }
  const normalized = {} as Record<keyof StructuralWeights, number>;
  for (const k of STRUCTURAL_WEIGHT_KEYS) {
    const n = merged[k] / sum;
    if (!Number.isFinite(n)) {
      throw new Error('ROUTING_STRUCTURAL_WEIGHTS normalization produced a non-finite value');
    }
    normalized[k] = n;
  }
  return { weights: normalized, reasoningAdjust };
}

/** Pure: apply the semantic (cross-field) validation the zod fragment cannot —
 * `LOW < HIGH`, weight shape — over an already-parsed env. Throws on any problem
 * (boot fails fast). Exposed for unit testing without the global registry. */
export function buildRoutingConfig(env: RoutingEnv): RoutingConfig {
  const autoLayers = new Set(
    env.ROUTING_AUTO_LAYERS.split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  // Validated token list (add-semantic-embedder): an unknown layer name is an
  // operator typo that would otherwise silently disable routing layers —
  // reject boot naming the offending token (fail-fast-on-typo precedent).
  for (const layer of autoLayers) {
    if (!AUTO_LAYER_TOKENS.has(layer)) {
      throw new Error(
        `ROUTING_AUTO_LAYERS contains unknown layer "${layer}" (allowed: ${[...AUTO_LAYER_TOKENS].join(', ')})`,
      );
    }
  }
  // Cascade consumes Layer 1's ambiguity signal, so enabling it implies structural.
  if (autoLayers.has('cascade')) autoLayers.add('structural');
  // Semantic consumes the same ambiguity signal (add-semantic-routing).
  if (autoLayers.has('semantic')) autoLayers.add('structural');
  const high = env.ROUTING_STRUCTURAL_HIGH_THRESHOLD;
  const low = env.ROUTING_STRUCTURAL_LOW_THRESHOLD;
  if (!(low < high)) {
    throw new Error(
      'ROUTING_STRUCTURAL_LOW_THRESHOLD must be strictly less than ROUTING_STRUCTURAL_HIGH_THRESHOLD',
    );
  }
  // The thresholds anchor per-tenant calibration (add-auto-threshold-
  // calibration): one canonical 4-decimal precision keeps the writer's rails,
  // the stored anchors' exact-equality check, and the hot path's rounded
  // difference comparisons in agreement (r3-Med-3).
  const is4dp = (n: number): boolean => Math.round(n * 10_000) / 10_000 === n;
  if (!is4dp(high) || !is4dp(low)) {
    throw new Error('ROUTING_STRUCTURAL_*_THRESHOLD must have at most 4 decimal places');
  }
  const alpha = env.ROUTING_STRUCTURAL_BASELINE_ALPHA;
  if (!(alpha > 0 && alpha <= 1)) {
    throw new Error('ROUTING_STRUCTURAL_BASELINE_ALPHA must be in (0, 1]');
  }
  const structuralWeights = parseStructuralWeights(env.ROUTING_STRUCTURAL_WEIGHTS);
  // Workload thresholds + the boot-time revision stamp (add-workload-telemetry
  // D4): computed exactly once here; the hot path only reads them.
  const workloadThresholds = parseWorkloadThresholds(env.ROUTING_WORKLOAD_THRESHOLDS);
  return {
    autoLayers,
    structural: {
      high,
      low,
      baselineAlpha: alpha,
      weights: structuralWeights.weights,
      reasoningAdjust: structuralWeights.reasoningAdjust,
    },
    cascade: {
      enabled: autoLayers.has('cascade'),
      qualityThreshold: env.ROUTING_CASCADE_QUALITY_THRESHOLD,
      cheapTimeoutMs: env.ROUTING_CASCADE_CHEAP_TIMEOUT_MS,
    },
    workload: {
      thresholds: workloadThresholds,
      revision: workloadRevision(workloadThresholds),
    },
    sticky: {
      available: env.ROUTING_AUTO_STICKY !== 'off',
      ttlSeconds: env.ROUTING_AUTO_STICKY_TTL_SECONDS ?? 3_600,
      timeoutMs: env.ROUTING_AUTO_STICKY_TIMEOUT_MS ?? 100,
    },
  };
}

export function loadRoutingConfig(): RoutingConfig {
  return buildRoutingConfig(loadConfig<RoutingEnv>());
}

/** The instance's auto-layer CAPABILITY, from the boot-resolved config (#20).
 * Pure over the injected `ROUTING_CONFIG` singleton (NOT a fresh env read) so the
 * dashboard's reported capability can't drift from what the routers enforce. */
export function autoLayerCapability(
  cfg: RoutingConfig,
  /** add-semantic-routing: the WHOLE classifier ready (embedder + centroids)
   * — not merely the flag. Callers pass SemanticClassifierService.ready. */
  semanticClassifierReady = false,
  /** add-semantic-workloads: the semantic WORKLOAD source ready (embedder +
   * five validated workload centroids). Its capability is the semantic
   * capability ∧ this — a separate flag so the dashboard never conflates the
   * band classifier with the workload source. */
  semanticWorkloadReady = false,
): {
  structural: boolean;
  cascade: boolean;
  semantic: boolean;
  semanticWorkload: boolean;
  sticky: boolean;
} {
  const semantic = cfg.autoLayers.has('semantic') && semanticClassifierReady;
  return {
    // add-sticky-auto-routing: the kill-switch half alone; structural is applied below.
    sticky: cfg.sticky.available,
    structural: cfg.autoLayers.has('structural'),
    cascade: cfg.cascade.enabled,
    semantic,
    semanticWorkload: semantic && semanticWorkloadReady,
  };
}

/** Per-tenant effective structural thresholds (add-auto-threshold-
 * calibration), PURE and degrade-shaped (invariant 1): a calibrated pair
 * applies ONLY when complete, finite, ordered, ANCHORED to the current
 * instance defaults (exact float equality — persisted, uncomputed boot
 * scalars), and clean under the CURRENT rails (contraction direction, drift
 * cap, minimum gap — a rail-config change is never grandfathered). Anything
 * else → the instance defaults; a poisoned or stale row can never fail or
 * stall routing. */
/** A stored pair, at either scope. */
export interface CalibratedPairRow {
  calibratedHigh: number | null;
  calibratedLow: number | null;
  calibratedAnchorHigh: number | null;
  calibratedAnchorLow: number | null;
}

const r4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/** Apply a stored pair ON TOP OF `base`, or return null when it is unusable.
 *
 * Scope-agnostic (add-per-agent-calibration): `base` is the instance defaults
 * for a tenant pair, and the tenant's EFFECTIVE pair for an agent pair. Every
 * rail reads identically at both levels — that is the whole point, and it is
 * why this is one function rather than two that could drift apart.
 *
 * Returns null rather than `base` so the CALLER knows whether the level applied.
 * `effectiveThresholds` collapses that back to `base` for its three existing
 * callers, byte-identically. */
function applyPair(
  base: { high: number; low: number },
  pref: CalibratedPairRow | null,
  rails: { maxDrift: number; minGap: number },
): { high: number; low: number } | null {
  if (pref === null) return null;
  const { calibratedHigh: h, calibratedLow: l } = pref;
  const { calibratedAnchorHigh: ah, calibratedAnchorLow: al } = pref;
  if (h === null || l === null || ah === null || al === null) return null;
  if (!Number.isFinite(h) || !Number.isFinite(l)) return null;
  if (h < 0 || h > 1 || l < 0 || l > 1 || l >= h) return null;
  if (ah !== base.high || al !== base.low) return null; // anchor mismatch — stale pair is inert
  if (h > ah || l < al) return null; // expansion beyond the anchor — contraction only
  // Derived DIFFERENCES are rounded to 4 decimals before rail comparison:
  // binary floats make 0.58 − 0.48 come out below 0.1 and would wrongly
  // inert a rail-clean pair (the calibrator persists 4-decimal values).
  if (r4(ah - h) > rails.maxDrift || r4(l - al) > rails.maxDrift) return null; // over-drift
  // BOTH gap bounds (fix-tangent-gap-rail): at the shipped constants the
  // minimum gap equals twice the edge width, so a pair admitted at exactly
  // `minGap` by an older writer has tangent edge zones and permanently halts
  // its tenant's calibrator. Re-validating it here is what makes the fix
  // retroactive — the pair reads as inert, routing falls to the level above,
  // the halt clears, and the next run rebases the stale row.
  if (!gapAdmissible(r4(h - l), rails)) return null; // gap breach
  return { high: h, low: l };
}

export function effectiveThresholds(
  cfg: Pick<StructuralConfig, 'high' | 'low'>,
  pref: CalibratedPairRow | null,
  rails: { maxDrift: number; minGap: number },
): { high: number; low: number } {
  const instance = { high: cfg.high, low: cfg.low };
  return applyPair(instance, pref, rails) ?? instance;
}

/** Which level actually decided the thresholds a request was banded against.
 * Stamped onto the row (`request_log.structural_scope`) so the two epoch
 * counters can be told apart — see the schema comment. `instance` is recorded
 * as a null scope: no calibrated pair decided it. */
export type ThresholdScope = 'instance' | 'tenant' | 'agent';

/** The THREE-LEVEL chain: instance defaults -> tenant pair -> agent pair
 * (add-per-agent-calibration).
 *
 * Same degrade contract at each hop, and the direction matters: an unusable
 * AGENT pair falls to the TENANT pair, never past it to the instance defaults.
 * Skipping a level would silently discard a tenant's calibration because its
 * agent's pair went stale, which is the opposite of degrading.
 *
 * The agent anchors to the tenant's EFFECTIVE pair, so a tenant move inerts
 * every agent pair beneath it automatically (the anchor no longer matches) and
 * the existing hygiene pass rebases them — that is the automatic demotion that
 * automatic promotion requires.
 *
 * Drift is bounded TWICE. Anchoring to the tenant does not prevent the two
 * levels compounding, it CREATES it: tenant at +cap and agent at +cap from the
 * tenant is 2x cap from the instance defaults, outside the global safety
 * envelope and potentially narrow enough that the resulting zones overlap. The
 * second bound is what makes the cap mean what it says. */
export function resolveThresholds(
  cfg: Pick<StructuralConfig, 'high' | 'low'>,
  tenantPref: CalibratedPairRow | null,
  agentPref: CalibratedPairRow | null,
  rails: { maxDrift: number; minGap: number },
): { high: number; low: number; scope: ThresholdScope } {
  const instance = { high: cfg.high, low: cfg.low };
  const tenantPair = applyPair(instance, tenantPref, rails);
  const tenant = tenantPair ?? instance;
  const below: ThresholdScope = tenantPair === null ? 'instance' : 'tenant';

  const agent = applyPair(tenant, agentPref, rails);
  if (agent === null) return { ...tenant, scope: below };

  // The GLOBAL bound, measured from the instance defaults rather than the
  // parent. Without it the caps compound and the envelope is a fiction.
  if (r4(cfg.high - agent.high) > rails.maxDrift || r4(agent.low - cfg.low) > rails.maxDrift) {
    return { ...tenant, scope: below };
  }
  return { ...agent, scope: 'agent' };
}

/** The single "effective layers" formula (A-45): a layer is on iff the instance
 * CAN do it (`cap`) AND the tenant preference allows it (default-on when unset).
 * Shared by the dashboard's `AutoLayersService` and the proxy's per-request read so
 * the two can never drift. `structuralAvailable`/`cascadeAvailable` come from `cap`. */
export function effectiveAutoLayers(
  cap: {
    structural: boolean;
    cascade: boolean;
    semantic: boolean;
    semanticWorkload?: boolean;
    sticky?: boolean;
  },
  pref: {
    structuralEnabled: boolean;
    cascadeEnabled: boolean;
    semanticEnabled?: boolean;
    stickyEnabled?: boolean;
  } | null,
): {
  structural: boolean;
  cascade: boolean;
  semantic: boolean;
  semanticWorkload: boolean;
  sticky: boolean;
} {
  const structural = cap.structural && (pref?.structuralEnabled ?? true);
  const semantic = cap.semantic && (pref?.semanticEnabled ?? true);
  return {
    semantic,
    structural,
    // add-sticky-auto-routing: unlike the layers, an ABSENT preference means off.
    sticky: (cap.sticky ?? false) && structural && pref?.stickyEnabled === true,
    cascade: cap.cascade && (pref?.cascadeEnabled ?? true),
    // The workload source rides the SAME tenant preference as Layer 2 (no new
    // toggle — add-semantic-workloads D5): semantic off disables both uses.
    semanticWorkload: semantic && (cap.semanticWorkload ?? false),
  };
}
