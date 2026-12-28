import { isReasoningEffortLevel, type ReasoningEffortLevel } from './reasoning-efforts';
import type { RouteLegName } from './route-legs';
import { MAX_MODELS_PER_TIER } from './routing-constants';

export const AUTO_THINKING_EFFORTS = ['low', 'medium', 'high'] as const;
export type AutoThinkingEffort = (typeof AUTO_THINKING_EFFORTS)[number];

export type ThinkingWire = 'openai' | 'openai_responses' | 'anthropic';

export type ThinkingEffort = ReasoningEffortLevel | 'ultra' | 'persistent';
export type ThinkingMode = 'enabled' | 'disabled' | 'adaptive' | 'standard' | 'pro';

/** Closed metadata from a wire object. An empty control means no setting was observed. */
export interface ThinkingControlSnapshot {
  readonly effort?: ThinkingEffort;
  readonly mode?: ThinkingMode;
  readonly budgetTokens?: number;
  readonly enabled?: boolean;
  readonly exclude?: boolean;
  readonly unrecognized?: true;
}

export type ThinkingMappingOutcome =
  'passed' | 'mapped' | 'clamped' | 'dropped_unknown' | 'dropped_unmappable';

export interface ThinkingPolicySnapshot {
  readonly source: 'agent';
  readonly effort: AutoThinkingEffort;
  readonly disposition:
    'applied' | 'client_precedence' | 'unsupported_target' | 'incompatible_request';
}

export interface ThinkingAttemptSnapshot {
  readonly leg: RouteLegName;
  readonly index: number;
  readonly sent: ThinkingControlSnapshot;
  readonly mapping?: ThinkingMappingOutcome;
  readonly policy?: ThinkingPolicySnapshot;
  readonly reasoningTokens?: number;
  /** In wire order, including the original-limit retry. Null means omitted on that wire. */
  readonly outputLimitsSent?: readonly (number | null)[];
}

export interface ThinkingTrace {
  readonly requested: ThinkingControlSnapshot;
  readonly attempts: readonly ThinkingAttemptSnapshot[];
  readonly requestedOutputLimit?: number;
}

/** A cascade can walk one cheap tier followed by the strong and default tiers. */
export const MAX_THINKING_ATTEMPTS = 3 * MAX_MODELS_PER_TIER;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function budget(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function readWireOutputLimit(wire: ThinkingWire, body: unknown): number | undefined {
  const request = object(body);
  switch (wire) {
    case 'openai':
      return budget(request?.['max_completion_tokens'] ?? request?.['max_tokens']);
    case 'anthropic':
      return budget(request?.['max_tokens']);
    case 'openai_responses':
      return budget(request?.['max_output_tokens']);
  }
}

function effort(value: unknown): ThinkingEffort | undefined {
  return isReasoningEffortLevel(value) || value === 'ultra' || value === 'persistent'
    ? value
    : undefined;
}

function modeOf(value: unknown, wire: ThinkingWire): ThinkingMode | undefined {
  if (wire === 'anthropic') {
    return value === 'enabled' || value === 'disabled' || value === 'adaptive' ? value : undefined;
  }
  return value === 'standard' || value === 'pro' ? value : undefined;
}

/** Observe already-parsed inbound or outbound fields without changing the request. */
export function readThinkingControl(wire: ThinkingWire, body: unknown): ThinkingControlSnapshot {
  const request = object(body);
  if (!request) return {};
  const anthropic = wire === 'anthropic';
  const rawControl = request[anthropic ? 'thinking' : 'reasoning'];
  const control = object(rawControl);
  const direct = wire === 'openai' ? request['reasoning_effort'] : undefined;
  const hasDirectEffort =
    direct !== undefined && direct !== null && direct !== '' && typeof direct !== 'object';
  const rawNestedEffort = anthropic
    ? object(request['output_config'])?.['effort']
    : control?.['effort'];
  const rawEffort = hasDirectEffort ? direct : rawNestedEffort;
  const rawMode = control?.[anthropic ? 'type' : 'mode'];
  const rawBudget = control?.[anthropic ? 'budget_tokens' : 'max_tokens'];
  const rawEnabled = anthropic ? undefined : control?.['enabled'];
  const rawExclude = anthropic ? undefined : control?.['exclude'];
  const level = effort(rawEffort);
  const mode = modeOf(rawMode, wire);
  const budgetTokens = budget(rawBudget);
  const enabled = typeof rawEnabled === 'boolean' ? rawEnabled : undefined;
  const exclude = typeof rawExclude === 'boolean' ? rawExclude : undefined;
  const unrecognized =
    (rawControl !== undefined && !control) ||
    (anthropic && control !== undefined && rawMode === undefined) ||
    (direct !== undefined && !effort(direct)) ||
    (rawEffort !== undefined && level === undefined) ||
    (rawMode !== undefined && mode === undefined) ||
    (rawBudget !== undefined && budgetTokens === undefined) ||
    (rawEnabled !== undefined && enabled === undefined) ||
    (rawExclude !== undefined && exclude === undefined);

  return {
    ...(level !== undefined ? { effort: level } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(unrecognized ? { unrecognized: true } : {}),
  };
}

function safeControl(value: Record<string, unknown>): ThinkingControlSnapshot {
  const level = effort(value['effort']);
  const mode = modeOf(value['mode'], 'anthropic') ?? modeOf(value['mode'], 'openai');
  const budgetTokens = budget(value['budgetTokens']);
  const enabled = value['enabled'];
  const exclude = value['exclude'];
  return {
    ...(level !== undefined ? { effort: level } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    ...(typeof enabled === 'boolean' ? { enabled } : {}),
    ...(typeof exclude === 'boolean' ? { exclude } : {}),
    ...(value['unrecognized'] === true ? { unrecognized: true } : {}),
  };
}

/** Rebuild queued traces at the persistence boundary. No caller strings are copied. */
export function sanitizeThinkingTrace(value: unknown): ThinkingTrace | null {
  try {
    return readStoredTrace(value);
  } catch {
    return null;
  }
}

function readStoredTrace(value: unknown): ThinkingTrace | null {
  const trace = object(value);
  const requested = object(trace?.['requested']);
  const entries = trace?.['attempts'];
  if (!requested || !Array.isArray(entries)) return null;
  const attempts: ThinkingAttemptSnapshot[] = [];
  for (const entry of entries.slice(0, MAX_THINKING_ATTEMPTS) as unknown[]) {
    const attempt = object(entry);
    if (!attempt) continue;
    const leg = attempt['leg'];
    if (leg !== 'primary' && leg !== 'cheap' && leg !== 'escalation') continue;
    const index = budget(attempt['index']);
    const sent = object(attempt['sent']);
    const limit = leg === 'escalation' ? 2 * MAX_MODELS_PER_TIER : MAX_MODELS_PER_TIER;
    if (index === undefined || index >= limit || !sent) continue;
    if (attempts.some((prior) => prior.leg === leg && prior.index === index)) continue;
    const mapping = attempt['mapping'];
    const policy = safePolicy(attempt['policy']);
    const reasoningTokens = budget(attempt['reasoningTokens']);
    const rawLimits = attempt['outputLimitsSent'];
    const outputLimitsSent = Array.isArray(rawLimits)
      ? (rawLimits.slice(0, 2) as unknown[]).map((limit) => (limit === null ? null : budget(limit)))
      : [];
    attempts.push({
      leg,
      index,
      sent: safeControl(sent),
      ...(policy !== undefined ? { policy } : {}),
      ...(mapping === 'passed' ||
      mapping === 'mapped' ||
      mapping === 'clamped' ||
      mapping === 'dropped_unknown' ||
      mapping === 'dropped_unmappable'
        ? { mapping }
        : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(outputLimitsSent.length > 0 && outputLimitsSent.every((limit) => limit !== undefined)
        ? { outputLimitsSent }
        : {}),
    });
  }
  const requestedOutputLimit = budget(trace?.['requestedOutputLimit']);
  return {
    requested: safeControl(requested),
    attempts,
    ...(requestedOutputLimit !== undefined ? { requestedOutputLimit } : {}),
  };
}

function safePolicy(value: unknown): ThinkingPolicySnapshot | undefined {
  const policy = object(value);
  if (policy?.['source'] !== 'agent') return undefined;
  const effort = policy['effort'];
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high') return undefined;
  const disposition = policy['disposition'];
  if (
    disposition !== 'applied' &&
    disposition !== 'client_precedence' &&
    disposition !== 'unsupported_target' &&
    disposition !== 'incompatible_request'
  )
    return undefined;
  return { source: 'agent', effort, disposition };
}
