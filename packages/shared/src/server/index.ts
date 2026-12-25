/** Server-only entrypoint (`@polyrouter/shared/server`): database schema,
 * tenancy primitives, the persistence seam, and encryption. Importable by
 * `control-plane` and `data-plane`; forbidden to `frontend` by the boundary
 * lint. Never re-export anything from here through the root entrypoint. */

export * from './db/schema';
export { assertUserPrincipal, ownershipPredicate, userPrincipal } from './tenancy';
export type { OwnedTableColumns, Principal } from './tenancy';
export {
  PERSISTENCE_FACILITIES,
  PERSISTENCE_MAINTENANCE,
  PERSISTENCE_PORT,
  REDIS_CLIENT,
  SIGNAL_QUALITY_COLLAPSE_SHARE,
  SIGNAL_QUALITY_MIN_ROWS,
  replaceEntryModelId,
} from './persistence';
export type {
  AgentInsertInput,
  AgentPatch,
  BridgeClaimAccessor,
  BridgeHeldGroup,
  BridgeHeldTotals,
  BridgeInsightsAccessor,
  BridgeJobCharge,
  BridgeWaitGroup,
  BridgeClaimInput,
  BridgeClaimLimits,
  BridgeClaimResult,
  BridgeHopInput,
  BridgeHopResult,
  BatchJobTurnRow,
  BridgeClosedClaim,
  BridgeReleasedClaim,
  AnalyticsAccessor,
  AnalyticsBreakdownRow,
  AnalyticsMetric,
  AnalyticsTokens,
  AutoCounterfactualRates,
  AutoPerformanceData,
  AutoSavingsTotals,
  WorkloadMix,
  WorkloadMixClass,
  AgentSignalQuality,
  AnalyticsBucket,
  AnalyticsDimension,
  AnalyticsRange,
  AnalyticsRequestRow,
  AnalyticsRequestsCursor,
  AnalyticsRequestsPage,
  AnalyticsRequestsQuery,
  AnalyticsSummary,
  AnalyticsTimeseriesPoint,
  InflightRequestRow,
  InflightSnapshot,
  BodyCaptureAccessor,
  BodyCaptureContext,
  BodyCaptureMode,
  BodyCaptureOverride,
  BodyCaptureSettingsUpsert,
  BodyCaptureSettingsValue,
  RequestBodyInsertItem,
  RequestBodyView,
  BudgetInsertInput,
  BudgetPatch,
  BudgetProgressAccessor,
  ModelAccessor,
  ModelInsertInput,
  ModelPatch,
  ModelPriceInput,
  NotificationChannelInsertInput,
  NotificationChannelPatch,
  OwnedRepository,
  PersistenceFacilities,
  PersistencePort,
  PricingCatalog,
  ModelMaintenance,
  ModelVariantDeriveInput,
  PersistenceMaintenance,
  BatchJobMaintenance,
  BatchAdmissionHoldRow,
  ReservationMaintenance,
  BatchJobAccessor,
  BatchJobInsertInput,
  BatchJobSystemPatch,
  BatchJobSettlement,
  BatchJobsCursor,
  BatchJobsListQuery,
  BatchJobsPage,
  ProviderInsertInput,
  ProviderPatch,
  ReplaceEntriesResult,
  RequestAttemptAccessor,
  RequestAttemptInsertInput,
  RequestLogAccessor,
  RequestLogInsertInput,
  RoutingEntryAccessor,
  RoutingRuleAccessor,
  RoutingSettingsAccessor,
  RoutingSettingsUpsert,
  RoutingSettingsValue,
  CalibratedQuad,
  CalibrationExpectedState,
  CalibrationSweepTenant,
  CalibrationSweepAgent,
  AgentCalibrationExpectedState,
  AgentCalibrationAccessor,
  TenantPin,
  CalibrationEdgeStats,
  CalibrationMembership,
  CalibrationEdgeViews,
  CalibrationEvidenceData,
  CalibrationEvidenceEntry,
  PricingRefreshRunInput,
  PricingStatusMeta,
  CalibrationEventsAccessor,
  ThresholdCalibrationEventInput,
  ThresholdCalibrationEventRowView,
  SemanticLearningExpectedState,
  SemanticLearningEventInput,
  SemanticLearningSweepTenant,
  SemanticLearningApplyResult,
  SemanticLearningEventRowView,
  SemanticLearningEventsAccessor,
  RoutingRuleInsertInput,
  RoutingRulePatch,
  TierInsertInput,
  TierPatch,
  UsersInfra,
  ReplaceEntryInput,
  ProviderAccessor,
  OauthSweepRow,
  CatalogRefreshRow,
  PlanUsageSampleAccessor,
  PlanUsageSampleInput,
  PlanUsageSampleMaintenance,
  PlanUsageSampleView,
  PlanUsageScheduleRow,
  ProviderMaintenance,
  ProviderCheckSource,
  ProviderCheckStatus,
  ProviderHealthPatch,
  ProviderIncarnation,
  ProviderTrafficState,
} from './persistence';
export {
  AGGREGATOR_FAMILIES,
  AGGREGATOR_VENDOR_FAMILIES,
  PROVIDER_FAMILY_HOSTS,
  canonicalModelKey,
  deriveModelKey,
  deriveNativeFamilyKey,
  deriveProviderFamily,
  resolveModelPrice,
} from './pricing/resolve';
export {
  MODEL_VARIANTS,
  NON_ROUTABLE_VARIANTS,
  isNonRoutableVariant,
  modelBatchCapable,
  parseModelVariant,
  variantForProvider,
} from './models/variants';
export type { ParsedModelVariant } from './models/variants';
export { BILLING_MODES, PRICE_SOURCES } from './pricing/resolve';
export type {
  BillingMode,
  BundledPrice,
  PriceResolutionInput,
  PriceSnapshot,
  PriceSource,
} from './pricing/resolve';
export { parseLiteLlmCatalog } from './pricing/litellm';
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
} from '../routing-constants';
export type {
  RuleMatchType,
  SemanticWorkloadClass,
  StructuralWorkloadClass,
  TierBridgeCacheTtl,
  TierInteractiveMode,
  WorkloadClass,
  WorkloadSource,
  WorkloadVerdictClass,
} from '../routing-constants';
// Re-exported verbatim from the shared ROOT (add-band-target-ui): the pure
// target helpers are browser-safe and the dashboard needs the CANONICAL
// parser — one source of truth, no server-side churn.
export { formatRoutingTarget, parseRoutingTarget } from '../routing-target';
export type { RoutingTarget } from '../routing-target';
// The bridge walk's turn rule (add-bridge-fallback), re-exported verbatim from the shared
// root like the routing helpers above.
export { turnOf } from '../batch-jobs';
// The bridge cache policy's vocabulary and the one documented price rule
// (add-bridge-cache-policy), re-exported verbatim from the shared root.
export { BATCH_JOB_CACHE_TTLS } from '../batch-jobs';
export type { BatchJobCacheTtl } from '../batch-jobs';
export { CACHE_WRITE_1H_BASES, DOCUMENTED_1H_WRITE_RULE } from '../pricing-rules';
export type { CacheWrite1hBasis } from '../pricing-rules';
export { breakEvenShare } from '../bridge-economics';
export type { BreakEven, BreakEvenRates } from '../bridge-economics';
export { decryptSecret, encryptSecret } from './security/encryption';
export {
  POLYCRED_MARKER,
  TamperedCredentialError,
  credentialLockKey,
  parseCredentialEnvelope,
  resolvePlainCredentialValue,
  serializeOauthCredential,
  serializePlainCredential,
} from './security/credential-envelope';
export type { OauthCredential, ParsedCredential } from './security/credential-envelope';
export {
  SsrfError,
  classifyIp,
  isBlockedIp,
  isAddressPermitted,
  assertEndpointsSafe,
  assertUrlSafe,
  createGuardedDispatcher,
  dispatcherTimeoutOptions,
  guardedFetch,
  fetchGuardedJson,
  readCappedResponse,
} from './security/ssrf';
export type {
  AllowedEndpoint,
  GuardContext,
  IpClass,
  IsBlockedOptions,
  SsrfCode,
  UrlGuardOptions,
} from './security/ssrf';
export { POLYROUTER_USER_AGENT, findUserAgent, withUserAgent } from './outbound-user-agent';
export { assertNetworkHostSafe } from './security/network-host';
export type { NetworkHostOptions } from './security/network-host';
export {
  assertAppriseTargetSafe,
  APPRISE_HOST_BEARING_SCHEMES,
  APPRISE_FIXED_SERVICE_SCHEMES,
} from './security/apprise';
export {
  AUTH_ADAPTER_FACTORY,
  BOOTSTRAP_LOCK,
  FIRST_ADMIN_LOCK,
  IDENTITY_PORT,
  INSTANCE_SETTINGS_ID,
  REGISTRATION_MODES,
} from './identity';
export type {
  AdminInviteRecord,
  AdminUserRecord,
  AgentAuthAccessor,
  AgentAuthRecord,
  AuthAdapterFactory,
  IdentityPort,
  RegistrationMode,
  UserAdminAccessor,
} from './identity';
