export const APP_NAME = 'polyrouter';
export * from './budget-progress';
export * from './client-version';
/** The polyrouter project's canonical public URL — used as the `HTTP-Referer` for OpenRouter
 * app attribution (add-openrouter-attribution). Deliberately NOT named `APP_URL`, which is the
 * operator's own instance origin (auth callbacks/cookies). A project constant, not per-instance. */
export const PROJECT_URL = 'https://polyrouter.app';
/** OpenRouter's API host — the gate for disclosing app-attribution headers. Kept as its own
 * constant (not the pricing `PROVIDER_FAMILY_HOSTS` map) so pricing-map growth can never broaden
 * what identity we disclose to whom. */
export const OPENROUTER_HOST = 'openrouter.ai';

export { formatRoutingTarget, parseRoutingTarget } from './routing-target';
export type { RoutingTarget } from './routing-target';
// Pure model-id variant primitives (add-model-variant-detection): browser-safe and
// shared verbatim with `@polyrouter/shared/server`, so the dashboard and the router
// classify a SKU identically — one parser, no drift.
export {
  MODEL_VARIANTS,
  NON_ROUTABLE_VARIANTS,
  isNonRoutableVariant,
  parseModelVariant,
} from './model-variants';
export type { ParsedModelVariant } from './model-variants';
export {
  AUTO_ALIAS,
  batchReservedEntries,
  DEFAULT_TIER_KEY,
  isWhollyBatchReserved,
  MAX_MODELS_PER_TIER,
  nextBatchReservedEntry,
  RULE_MATCH_TYPES,
  SEMANTIC_WORKLOAD_CLASSES,
  SEMANTIC_WORKLOAD_CLASSIFIER_VERSION,
  STRUCTURAL_WORKLOAD_CLASSES,
  STRUCTURAL_WORKLOAD_CLASSIFIER_VERSION,
  TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS,
  TIER_BRIDGE_CACHE_TTLS,
  TIER_HEADER_NAME,
  CLIENT_TAG_HEADER,
  TIER_INTERACTIVE_MODES,
  TIER_KEY_PATTERN,
  WORKLOAD_CLASSES,
  WORKLOAD_NONE,
  WORKLOAD_SOURCES,
  WORKLOAD_TAXONOMY_VERSION,
} from './routing-constants';
export type {
  RuleMatchType,
  SemanticWorkloadClass,
  StructuralWorkloadClass,
  TierBridgeCacheTtl,
  TierInteractiveMode,
  WorkloadClass,
  WorkloadSource,
  WorkloadVerdictClass,
} from './routing-constants';
export { z } from 'zod';
export {
  ConfigRegistry,
  ConfigValidationError,
  configRegistry,
  registerConfig,
  loadConfig,
} from './config/registry';
export type { ConfigProblem, ConfigShape } from './config/registry';
export { BASE_CONFIG_NAMESPACE, baseConfigSchema } from './config/base';
export type { AppConfig, BaseConfig } from './config/base';
export {
  HARNESS_TYPES,
  HARNESS_LABELS,
  MODEL_LISTING_MODES,
  CLAUDE_CODE_PROJECT_SETTINGS_FILE,
  CLAUDE_CODE_SETTINGS_FILE,
  connectionSnippet,
  isHarnessType,
} from './harness';
export type { HarnessType, ModelListing } from './harness';
export {
  BRIDGE_CANCEL_LIMITED_HOSTS,
  BRIDGE_CANCEL_LIMITED_PROVIDERS,
  BRIDGE_CLIENT_CONTRACT,
  BRIDGE_CODEX_NOTE,
  BRIDGE_CONTRACT_KEY,
  BRIDGE_RECIPES,
  BRIDGE_RECIPE_IDS,
  BRIDGE_TEXT_ONLY_HOSTS,
  BRIDGE_TEXT_ONLY_PROVIDERS,
  HARNESS_BRIDGE_RECIPE,
  bridgeRecipeKeyFor,
  bridgeRecipeSettings,
  bridgeSettingText,
} from './bridge-recipes';
export type {
  BridgeCancelLimitedProvider,
  BridgeClientContract,
  BridgeRecipe,
  BridgeRecipeGroup,
  BridgeRecipeId,
  BridgeRecipeKey,
  BridgeSetting,
  BridgeSettingKind,
  BridgeTextOnlyProvider,
} from './bridge-recipes';
export {
  MODEL_STACK_DEFAULT_LIMIT,
  MODEL_STACK_MAX_LIMIT,
  MODEL_STACK_METRICS,
} from './model-stack';
export type {
  ModelStackBucket,
  ModelStackMetric,
  ModelStackOther,
  ModelStackPoint,
  ModelStackSeries,
  ModelStackView,
} from './model-stack';
export { ATTEMPT_FAILURES_MAX } from './attempt-failures';
export {
  ROUTE_CAPABILITIES,
  ROUTE_LEG_ENDS,
  ROUTE_LEG_LIST_MAX,
  ROUTE_LEG_NAMES,
  ROUTE_LEGS_MAX,
} from './route-legs';
export {
  BATCH_COMPLETION_WINDOW_MS,
  BATCH_COMPLETION_WINDOW_TEXT,
  BATCH_ENDPOINTS,
  BATCH_JOB_CACHE_TTLS,
  BATCH_JOB_ERROR_KINDS,
  BATCH_JOB_NON_TERMINAL_STATUSES,
  BATCH_JOB_ORIGINS,
  BATCH_JOB_STATUSES,
  BATCH_JOB_TERMINAL_STATUSES,
  isBatchJobTerminal,
  turnOf,
} from './batch-jobs';
export type {
  BatchEndpoint,
  BatchJobCacheTtl,
  BatchJobErrorKind,
  BatchJobOrigin,
  BatchJobStatus,
  BatchJobTerminalStatus,
} from './batch-jobs';
export {
  BRIDGE_ESTIMATE_PRICE_SOURCES,
  BRIDGE_HELD_ENTRY_CAP,
  BRIDGE_WAIT_ENTRY_CAP,
  BRIDGE_WAIT_MIN_SAMPLES,
} from './bridge-insights';
export type {
  BridgeHeldEntry,
  BridgeHeldView,
  BridgeRowFacts,
  BridgeSummaryView,
  BridgeWaitEntry,
} from './bridge-insights';
export { contextSizeCode, type AttemptFailureEntry } from './attempt-failures';
export { CACHE_WRITE_1H_BASES, DOCUMENTED_1H_WRITE_RULE } from './pricing-rules';
export type { CacheWrite1hBasis } from './pricing-rules';
export { breakEvenShare } from './bridge-economics';
export type { BreakEven, BreakEvenRates } from './bridge-economics';
export type {
  RouteCapability,
  RouteClamp,
  RouteDeferral,
  RouteLeg,
  RouteLegEnd,
  RouteLegName,
  RouteStopper,
} from './route-legs';
// Supported reasoning-effort levels: owner setting, bundled exact-key table, else unknown
// (add-reasoning-effort-mapping). Browser-safe.
export {
  BUNDLED_REASONING_EFFORTS,
  REASONING_EFFORT_SCALE,
  isReasoningEffortLevel,
  reasoningEffortKey,
  resolveReasoningEfforts,
} from './reasoning-efforts';
export type {
  BundledReasoningEfforts,
  ReasoningEffortLevel,
  ReasoningEffortsSource,
  ResolvedReasoningEfforts,
} from './reasoning-efforts';
export {
  AGENT_LIMIT_MIN,
  AGENT_LIMIT_MAX,
  AGENT_SILENT_AFTER_MIN,
  AGENT_SILENT_AFTER_MAX,
} from './agent-limits';
export {
  AUTO_THINKING_EFFORTS,
  type AutoThinkingEffort,
  MAX_THINKING_ATTEMPTS,
  readThinkingControl,
  readWireOutputLimit,
  sanitizeThinkingTrace,
  type ThinkingAttemptSnapshot,
  type ThinkingControlSnapshot,
  type ThinkingMappingOutcome,
  type ThinkingPolicySnapshot,
  type ThinkingTrace,
  type ThinkingWire,
} from './thinking-trace';
