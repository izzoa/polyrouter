/**
 * Public surface of the Layer-0 routing engine (#10). Pure resolution over an
 * owned config snapshot; consumed by the control-plane proxy service.
 */
export {
  resolveRoute,
  tierAskResolves,
  explicitTierOf,
  listTierAliases,
  isRouteError,
  resolveTarget,
  ruleOrder,
  resolveBandTarget,
  resolveWorkloadTarget,
  bandRuleIsScoped,
  autoReachTargets,
  DECISION_LAYERS,
  ROUTE_ERROR_KINDS,
} from './resolve';
export * from './structural';
export type {
  AutoReachTargets,
  ExplicitSelection,
  RoutingSnapshot,
  ParsedRoute,
  RouteTier,
  RouteEntry,
  EntryMode,
  ResolutionMode,
  RouteRule,
  RouteModel,
  RouteTarget,
  MatchedHeader,
  RouteDecision,
  RouteError,
  RouteErrorKind,
  DecisionLayer,
} from './resolve';
export type {
  SemanticWorkloadVerdict,
  SemanticWorkloadVerdictClass,
  StructuralWorkloadVerdict,
} from './workload-verdict';
