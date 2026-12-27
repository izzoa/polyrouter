import { ApiError } from '../data/api';
import {
  type ModelListing,
  batchReservedEntries,
  MODEL_STACK_MAX_LIMIT,
  BRIDGE_WAIT_MIN_SAMPLES,
  connectionSnippet,
  DEFAULT_TIER_KEY,
  TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS,
  type BudgetProgressResponse,
  type ClientVersionMode,
  type ClientVersionSettings,
} from '@polyrouter/shared';
import { fakeBudgetProgress } from './budgetProgressFixture';
import type {
  ActionResult,
  EffectivePrice,
  AdminInviteDto,
  BatchesQuery,
  BatchJobDto,
  BatchJobsPage,
  BridgeHeldView,
  BridgeSummaryView,
  AdminUserDto,
  IssuedInviteDto,
  RegistrationSettingsDto,
  AgentDto,
  AgentLimitsDto,
  AgentReveal,
  AnalyticsRangeParams,
  AnalyticsSummary,
  ApiClient,
  AutoLayers,
  CalibrationEvidence,
  BreakdownDimension,
  BreakdownRanking,
  BreakdownRow,
  BudgetDto,
  ChannelDto,
  ChannelTestResult,
  ChatCompletion,
  CreateBudgetInput,
  CreateChannelInput,
  CreateProviderInput,
  CreateRuleInput,
  CreateTierInput,
  LoginConfig,
  ModelDto,
  ModelEffortsInput,
  ModelPricingInput,
  ModelStackMetric,
  ModelStackView,
  PlanUsageHistoryDto,
  PlanUsageHistorySampleDto,
  PlanUsageRefreshResultDto,
  ProviderDto,
  ProxyTestBody,
  AutoPerformance,
  CalibrationEvent,
  SemanticLearningStatus,
  PricingStatus,
  BodyCaptureStatus,
  RequestBodyContent,
  RequestRow,
  RequestsPage,
  InflightSnapshot,
  RequestsQuery,
  RequestStatus,
  RuleDto,
  SessionInfo,
  TierDto,
  TierUpdateDto,
  TierEntryDto,
  TimeoutDefaults,
  TimeseriesBucket,
  TimeseriesPoint,
  UpdateBudgetInput,
  UpdateChannelInput,
  UpdateProviderInput,
  UpdateTierInput,
  TierEntryInput,
  BreakerSettings,
} from '../data/api';

export const DEFAULT_SESSION: SessionInfo = {
  userId: 'u1',
  email: 'admin@localhost',
  name: 'Admin',
  role: 'admin',
  mode: 'selfhosted',
};

export const DEFAULT_LOGIN_CONFIG: LoginConfig = {
  mode: 'selfhosted',
  emailPassword: true,
  oauthProviders: [],
  registration: 'open',
};

const NOW = '2026-07-15T00:00:00.000Z';

/** The instance's default `BRIDGE_TURN_TOTAL_MS` (24 h), which every tier read carries. */
const BRIDGE_TURN_TOTAL_MS = 86_400_000;

/** The server's refusal of a per-attempt deadline, in its words and statuses: the DTO's bounds
 * are a 400, and a value above the instance's turn total is the service's 422. Null where the
 * value is not sent or is accepted. */
function deadlineRefusal(value: number | undefined, turnTotalMs: number): ApiError | null {
  if (value === undefined) return null;
  const field = 'bridgeAttemptDeadlineMs';
  const bad = (message: string): ApiError => new ApiError(400, 'Bad Request', message);
  if (!Number.isInteger(value)) return bad(`${field} must be an integer number`);
  if (value < TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS) {
    return bad(`${field} must not be less than ${String(TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS)}`);
  }
  if (value > TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS) {
    return bad(`${field} must not be greater than ${String(TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS)}`);
  }
  return value > turnTotalMs
    ? new ApiError(
        422,
        'Unprocessable Entity',
        `${field} must be at most BRIDGE_TURN_TOTAL_MS (${String(turnTotalMs)})`,
      )
    : null;
}

/** A provider with no recorded health (add-provider-health-signals) — spread into
 * `ProviderDto` fixtures. */
export const UNRECORDED_HEALTH = {
  planCooldown: null,
  health: { state: 'unknown', kind: null, message: null, source: null, at: null },
  lastErrorKind: null,
  lastErrorMessage: null,
  statusSource: null,
  statusChangedAt: null,
  trafficState: null,
  trafficErrorKind: null,
  trafficErrorMessage: null,
  trafficAt: null,
} as const satisfies Partial<ProviderDto>;

/** Default calibration evidence (add-per-agent-calibration-evidence), shaped so the
 * four per-edge states are all reachable from the default fake: `sufficient` +
 * `absent` (agent-0), `accumulating` (agent-1), `reset` (agent-2), and a
 * dead-middle agent whose edges are empty while decided rows sit between them. */
export const DEFAULT_CALIBRATION_EVIDENCE: CalibrationEvidence = {
  window: { from: '2026-07-01T00:00:00.000Z', to: '2026-07-15T00:00:00.000Z', days: 14 },
  high: 0.6,
  low: 0.25,
  edgeWidth: 0.05,
  actingFloor: 50,
  rateHigh: 0.65,
  rateLow: 0.15,
  calibrationEpoch: 2,
  epochStartedAt: '2026-07-08T00:00:00.000Z',
  enabled: false,
  contracted: false,
  truncated: false,
  total: {
    agentId: null,
    label: null,
    highEdge: {
      currentEpoch: { samples: 92, failures: 60 },
      window: { samples: 150, failures: 90 },
    },
    lowEdge: { currentEpoch: { samples: 12, failures: 1 }, window: { samples: 12, failures: 1 } },
    middleRows: { currentEpoch: 200, window: 260 },
  },
  agents: [
    {
      agentId: 'agent-0',
      label: 'agent-0',
      // Sufficient AND in the dead zone: 65% is the bound, 60/80 = 75% clears it,
      // so use 40/80 = 50% to sit below it and prove "no move" renders.
      highEdge: {
        currentEpoch: { samples: 80, failures: 40 },
        window: { samples: 120, failures: 60 },
      },
      lowEdge: { currentEpoch: { samples: 0, failures: 0 }, window: { samples: 0, failures: 0 } },
      middleRows: { currentEpoch: 100, window: 130 },
    },
    {
      agentId: 'agent-1',
      label: 'agent-1',
      highEdge: {
        currentEpoch: { samples: 12, failures: 9 },
        window: { samples: 12, failures: 9 },
      },
      lowEdge: { currentEpoch: { samples: 12, failures: 1 }, window: { samples: 12, failures: 1 } },
      middleRows: { currentEpoch: 40, window: 40 },
    },
    {
      agentId: 'agent-2',
      label: 'agent-2',
      // Window evidence with NOTHING current — the epoch bump must read as a
      // reset, not as an absence.
      highEdge: {
        currentEpoch: { samples: 0, failures: 0 },
        window: { samples: 18, failures: 11 },
      },
      lowEdge: { currentEpoch: { samples: 0, failures: 0 }, window: { samples: 0, failures: 0 } },
      middleRows: { currentEpoch: 0, window: 30 },
    },
    {
      agentId: 'agent-dead-middle',
      label: null,
      highEdge: { currentEpoch: { samples: 0, failures: 0 }, window: { samples: 0, failures: 0 } },
      lowEdge: { currentEpoch: { samples: 0, failures: 0 }, window: { samples: 0, failures: 0 } },
      middleRows: { currentEpoch: 60, window: 60 },
    },
  ],
};

export const DEFAULT_SUMMARY: AnalyticsSummary = {
  spend: 12.5,
  requests: 30,
  inputTokens: 120_000,
  outputTokens: 45_000,
  cacheReadTokens: 3_000,
  cacheWriteTokens: 1_500,
  successCount: 24,
  fallbackCount: 4,
  errorCount: 2,
  escalatedCount: 6,
  estimatedCount: 3,
  batchRequests: 0,
  freeRequests: 8,
  includedRequests: 0,
  notBilledRequests: 0,
  paidRequests: 20,
  unpricedRequests: 2,
  nativeFamilySpend: 0,
  subscriptionPricedRequests: 0,
  cashPricedRequests: 0,
  cashSpend: 0,
  subscriptionSpend: 0,
  unknownSpend: 0,
};

export const DEFAULT_TIMESERIES: TimeseriesPoint[] = [
  {
    bucket: '2026-07-15T00:00:00.000Z',
    requests: 5,
    spend: 2,
    inputTokens: 20_000,
    outputTokens: 8_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    errorCount: 0,
    fallbackCount: 1,
    escalatedCount: 1,
  },
  {
    bucket: '2026-07-15T01:00:00.000Z',
    requests: 8,
    spend: 3.5,
    inputTokens: 32_000,
    outputTokens: 12_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    errorCount: 1,
    fallbackCount: 0,
    escalatedCount: 2,
  },
  {
    bucket: '2026-07-15T02:00:00.000Z',
    requests: 6,
    spend: 2.4,
    inputTokens: 24_000,
    outputTokens: 9_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    errorCount: 0,
    fallbackCount: 2,
    escalatedCount: 1,
  },
  {
    bucket: '2026-07-15T03:00:00.000Z',
    requests: 11,
    spend: 4.6,
    inputTokens: 44_000,
    outputTokens: 16_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    errorCount: 1,
    fallbackCount: 1,
    escalatedCount: 2,
  },
];

/** Token components for a fixture row.
 *
 * Deliberately NOT proportional to spend: the metric switch exists because the two
 * rankings differ, so a fixture where they agree would let a broken switch pass. */
function tokens(inTok: number, outTok = Math.round(inTok / 4), estimated = 0) {
  return {
    inputTokens: inTok,
    outputTokens: outTok,
    cacheReadTokens: Math.round(inTok / 10),
    cacheWriteTokens: 0,
    estimatedTokens: estimated,
  };
}

function defaultBreakdown(): Record<BreakdownDimension, BreakdownRow[]> {
  return {
    model: [
      { key: 'model-0', label: 'Model 0', spend: 6.2, requests: 12, ...tokens(40_000) },
      {
        key: 'model-1',
        label: 'Model 1',
        spend: 3.1,
        requests: 8,
        ...tokens(120_000, 30_000, 5_000),
      },
      { key: 'model-2', label: 'Model 2', spend: 1.9, requests: 6, ...tokens(9_000) },
    ],
    provider: [
      { key: 'prov-0', label: 'Provider 0', spend: 7.4, requests: 16, ...tokens(50_000) },
      { key: 'prov-1', label: 'Provider 1', spend: 5.1, requests: 14, ...tokens(150_000) },
    ],
    agent: [
      { key: 'agent-0', label: 'agent-0', spend: 5.0, requests: 11, ...tokens(30_000) },
      { key: 'agent-1', label: 'agent-1', spend: 4.2, requests: 10, ...tokens(80_000) },
      { key: '', label: null, spend: 3.3, requests: 9, ...tokens(12_000) },
    ],
    tier: [{ key: 'default', label: 'default', spend: 12.5, requests: 30, ...tokens(200_000) }],
  };
}

/** The model breakdown with `models` in place of the default three, every other dimension as
 * `defaultBreakdown` has it. */
export function breakdownWithModels(
  models: readonly BreakdownRow[],
): Record<BreakdownDimension, BreakdownRow[]> {
  return { ...defaultBreakdown(), model: [...models] };
}

/** A model row whose token components sum to exactly `totalTokens` (70% input, 10% cache read,
 * the rest output), so a fixture can state the token total it means. */
function modelRow(
  key: string,
  label: string,
  spend: number,
  requests: number,
  totalTokens: number,
): BreakdownRow {
  const inputTokens = Math.round(totalTokens * 0.7);
  const cacheReadTokens = Math.round(totalTokens * 0.1);
  return {
    key,
    label,
    spend,
    requests,
    inputTokens,
    outputTokens: totalTokens - inputTokens - cacheReadTokens,
    cacheReadTokens,
    cacheWriteTokens: 0,
    estimatedTokens: 0,
  };
}

/** Six models for the by-model chart (add-model-stack-chart). The spend and token orders DISAGREE
 * (top three by spend: opus-4, sonnet-4, gemini-pro; by tokens: gemini-pro, sonnet-4, gpt-5), and
 * two models TIE at the cut under each metric (`gemini-pro` and `gpt-5` at $9.25, `gpt-5` and
 * `haiku-4` at 1.1M tokens), so the key tie-break decides who is drawn and who is folded. Every
 * total is non-zero under both metrics. */
export const SIX_MODELS: readonly BreakdownRow[] = [
  modelRow('opus-4', 'Opus 4', 42.1, 31, 300_000),
  modelRow('sonnet-4', 'Sonnet 4', 18.4, 64, 2_400_000),
  modelRow('gpt-5', 'GPT-5', 9.25, 22, 1_100_000),
  modelRow('gemini-pro', 'Gemini Pro', 9.25, 40, 5_000_000),
  modelRow('haiku-4', 'Haiku 4', 2.1, 90, 1_100_000),
  modelRow('local-llama', 'Local Llama', 0.4, 12, 600_000),
];

/** `SIX_MODELS` plus six small ones: twelve models, so the Spend by model card's ten rows OMIT two
 * and `Other` (nine models) is not the sum of the card's rows 4 to 10. */
export const TWELVE_MODELS: readonly BreakdownRow[] = [
  ...SIX_MODELS,
  modelRow('mistral-large', 'Mistral Large', 1.7, 9, 420_000),
  modelRow('qwen-max', 'Qwen Max', 1.3, 8, 380_000),
  modelRow('deepseek-v3', 'DeepSeek V3', 0.9, 7, 700_000),
  modelRow('command-r', 'Command R', 0.35, 5, 150_000),
  modelRow('grok-4', 'Grok 4', 0.22, 4, 90_000),
  modelRow('phi-4', 'Phi 4', 0.11, 3, 60_000),
];

export const sixModelBreakdown = (): Record<BreakdownDimension, BreakdownRow[]> =>
  breakdownWithModels(SIX_MODELS);
export const twelveModelBreakdown = (): Record<BreakdownDimension, BreakdownRow[]> =>
  breakdownWithModels(TWELVE_MODELS);

/** The figure a breakdown row is ranked by under `metric`: the card's own. */
function rowRank(r: BreakdownRow, metric: BreakdownRanking | undefined): number {
  return metric === 'tokens'
    ? r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens
    : metric === 'requests'
      ? r.requests
      : r.spend;
}

/** Ranks, like the server: the metric descending, then the key. THE ordering both `breakdown()` and
 * `timeseriesByModel()` use, so the chart's models and the card's rows can never be ranked by two
 * different rules. A fake that always returned spend order would let a client-side re-sort pass the
 * very tests written to forbid it. */
function rankRows(rows: readonly BreakdownRow[], metric: BreakdownRanking | undefined) {
  return [...rows].sort(
    (a, b) => rowRank(b, metric) - rowRank(a, metric) || a.key.localeCompare(b.key),
  );
}

const HOUR_S = 3600;
const DAY_S = 86_400;

/** The UTC bucket starts (epoch seconds) overlapping `[from, to)`, as the server's `date_trunc`
 * aligns them: the first starts at or before `from`. Relative to the window it is given, never a
 * fixed date, because the dashboard's window ends at the clock. */
function bucketStartsIn(range: AnalyticsRangeParams, bucket: TimeseriesBucket): number[] {
  const fromS = Date.parse(range.from) / 1000;
  const toS = Date.parse(range.to) / 1000;
  const align = (t: number): number => {
    if (bucket === 'hour') return Math.floor(t / HOUR_S) * HOUR_S;
    if (bucket === 'day') return Math.floor(t / DAY_S) * DAY_S;
    if (bucket === 'week') {
      const day = Math.floor(t / DAY_S) * DAY_S;
      return day - ((new Date(day * 1000).getUTCDay() + 6) % 7) * DAY_S;
    }
    const d = new Date(t * 1000);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
  };
  const next = (t: number): number => {
    if (bucket === 'hour') return t + HOUR_S;
    if (bucket === 'day') return t + DAY_S;
    if (bucket === 'week') return t + 7 * DAY_S;
    const d = new Date(t * 1000);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000;
  };
  const starts: number[] = [];
  for (let t = align(fromS); t < toS || starts.length === 0; t = next(t)) starts.push(t);
  return starts;
}

/** The by-model read the fake answers (add-model-stack-chart): ranks the FULL model list (never the
 * card's truncated rows) with the card's own comparator, drops zero totals as the server does, cuts
 * at `limit` and folds the rest into `other`.
 *
 * Each model's total is split over the window's buckets (model `k` begins at bucket `k % 3`, so a
 * model's first spend is sometimes mid-range, with a deterministic uneven weight) in INTEGER units
 * (micro-dollars, tokens), the remainder landing on the last weighted bucket, so a series' points
 * sum to its card row EXACTLY and the chart's end values equal the card's. */
export function modelStackView(
  rows: readonly BreakdownRow[],
  range: AnalyticsRangeParams,
  bucket: TimeseriesBucket,
  metric: ModelStackMetric,
  limit: number,
): ModelStackView {
  const spend = metric === 'spend';
  const unitsOf = (r: BreakdownRow): number =>
    spend ? Math.round(r.spend * 1_000_000) : rowRank(r, 'tokens');
  const starts = bucketStartsIn(range, bucket);
  const n = starts.length;
  const slotsOf = new Map<BreakdownRow, number[]>();
  rows.forEach((r, k) => {
    const first = Math.min(k % 3, n - 1);
    const weights = starts.map((_, i) => (i < first ? 0 : ((i + 2 * k) % 4) + 1));
    const sum = weights.reduce((a, b) => a + b, 0);
    const total = unitsOf(r);
    const cells = weights.map((w) => Math.floor((total * w) / sum));
    const last = weights.reduce((acc, w, i) => (w > 0 ? i : acc), first);
    cells[last] = (cells[last] ?? 0) + (total - cells.reduce((a, b) => a + b, 0));
    slotsOf.set(r, cells);
  });
  const ranked = rankRows(rows, metric).filter((r) => unitsOf(r) > 0);
  const toPoints = (cells: readonly number[]) =>
    cells.flatMap((units, i) =>
      units === 0
        ? []
        : [
            {
              bucket: new Date((starts[i] as number) * 1000).toISOString(),
              value: spend ? units / 1_000_000 : units,
            },
          ],
    );
  const series = ranked.slice(0, limit).map((r) => {
    const cells = slotsOf.get(r) as number[];
    return {
      key: r.key,
      label: r.key === '' ? null : r.label,
      total: unitsOf(r) / (spend ? 1_000_000 : 1),
      points: toPoints(cells),
    };
  });
  const folded = ranked.slice(limit);
  const other =
    folded.length === 0
      ? null
      : (() => {
          const cells = starts.map((_, i) =>
            folded.reduce((sum, r) => sum + ((slotsOf.get(r) as number[])[i] ?? 0), 0),
          );
          return {
            total: folded.reduce((sum, r) => sum + unitsOf(r), 0) / (spend ? 1_000_000 : 1),
            models: folded.length,
            points: toPoints(cells),
          };
        })();
  return { metric, bucket, series, other };
}

/** A deterministic corpus (newest-first by `createdAt`) with a spread of layers,
 * statuses, escalation, estimated usage, null costs and price snapshots — enough
 * to exercise pagination + server-side filtering + the inspector's distinctions. */
export function buildRequestRows(n: number): RequestRow[] {
  const layers = ['explicit', 'header', 'default', 'structural', 'cascade'];
  const statuses: RequestStatus[] = ['success', 'success', 'fallback', 'error'];
  const base = Date.parse(NOW);
  const rows: RequestRow[] = [];
  for (let i = 0; i < n; i += 1) {
    const layer = layers[i % layers.length] ?? 'explicit';
    const status = statuses[i % statuses.length] ?? 'success';
    const unknownCost = i % 6 === 0;
    const free = !unknownCost && i % 5 === 0;
    rows.push({
      id: `req-${String(i).padStart(3, '0')}`,
      createdAt: new Date(base - i * 60_000).toISOString(),
      agentId: `agent-${String(i % 3)}`,
      providerId: `prov-${String(i % 2)}`,
      modelId: `model-${String(i % 4)}`,
      tierAssigned: i % 5 === 0 ? null : 'default',
      decisionLayer: layer,
      routingReason: `reason for ${layer} #${String(i)}`,
      // Header rows (i ≡ 1 mod 5) cycle three shapes via i mod 15: 1 → built-in
      // (name+value), 6 → custom rule (name only), 11 → legacy (all-null);
      // every other layer is null.
      routingHeaderName:
        layer === 'header' && i % 15 !== 11
          ? i % 15 === 1
            ? 'x-polyrouter-tier'
            : 'x-team'
          : null,
      routingHeaderValue: layer === 'header' && i % 15 === 1 ? 'default' : null,
      clientTag: null,
      // Bodies stored for a deterministic slice (add-body-capture): every 5th
      // row starting at 0 — includes success (0), error (15) and req-005.
      hasBodies: i % 5 === 0 || i === 5,
      status,
      escalated: layer === 'cascade',
      inputTokens: 100 + i * 3,
      outputTokens: 40 + i,
      cacheReadTokens: i % 4 === 0 ? null : i,
      cacheWriteTokens: i % 3 === 0 ? null : i * 2,
      inputPriceSnapshot: unknownCost ? null : free ? 0 : 1.5,
      outputPriceSnapshot: unknownCost ? null : free ? 0 : 6,
      cacheReadPriceSnapshot: i % 4 === 0 ? null : 0.3,
      cacheWritePriceSnapshot: i % 3 === 0 ? null : 0.6,
      cost: unknownCost ? null : free ? 0 : 0.001 * (i + 1),
      attemptCostMicros: i % 7 === 0 ? 250 : 0,
      durationMs: 500 + i * 10,
      usageEstimated: i % 8 === 0,
      // Every default row is billed: a not-billed row (zero-cost-unbilled-errors) is a
      // specific recorded state, so the tests that need one build it explicitly.
      billed: true,
      priceSource: null,
      // The serving provider's kind snapshot; no painted word reads it yet.
      providerKind: 'api_key',
      priceEstimated: false,
      batchId: null,
      priceMode: null,
      bridge: null,
      qualitySignal: i % 3 === 0 ? null : 0.7,
      // Why the cascade escalated (add-route-trace-inspector task 2.4). Only escalated
      // rows carry a source, as the recorded column's CHECK requires: the cascade rows
      // alternate the two sources by i mod 10 (4 → quality_gate, 9 → cheap_error), so
      // req-004 / req-014 / req-024 are quality-gate escalations and req-014 also has a
      // superseded attempt cost (i % 7 === 0). Every other row is null.
      escalationSource:
        layer === 'cascade' ? (i % 10 === 4 ? 'quality_gate' : 'cheap_error') : null,
      modelLabel: `Model ${String(i % 4)}`,
      providerLabel: `Provider ${String(i % 2)}`,
      agentLabel: `agent-${String(i % 3)}`,
      structuralBand: null,
      structuralScore: null,
      structuralBandSource: null,
      semanticBand: null,
      semanticScore: null,
      semanticSource: null,
      semanticRevision: null,
      // Workload telemetry (add-workload-telemetry): a spread of classified,
      // `none`, and never-classified rows so the inspector chip's three states
      // are all reachable from the default fake.
      workloadClass: i % 3 === 0 ? 'code' : i % 3 === 1 ? 'none' : null,
      workloadScore: i % 3 === 0 ? 0.42 : i % 3 === 1 ? 0 : null,
      workloadSource: i % 3 === 2 ? null : 'structural',
      workloadRevision: i % 3 === 2 ? null : 'structural/v1/c1/0123456789ab',
      // Error rows carry terminal detail (add-request-error-detail); every other
      // status — and every legacy-shaped row — is all-null.
      errorKind: status === 'error' ? 'rate_limit' : null,
      errorMarkers: status === 'error' ? ['context_length_exceeded'] : null,
      errorStatus: status === 'error' ? 429 : null,
      errorMessage: status === 'error' ? `Rate limit exceeded on #${String(i)}` : null,
      errorRequestId: status === 'error' ? `req_fake_${String(i)}` : null,
      // Per-attempt trail (add-fallback-attempt-detail): error rows carry a
      // small dispatched+skip mix; everything else is null (legacy-shaped).
      attemptFailures:
        status === 'error'
          ? [
              {
                index: 0,
                providerId: 'p1',
                model: 'gpt-x',
                kind: 'unavailable',
                status: 529,
                dispatched: true,
              },
              {
                index: 1,
                providerId: 'p2',
                model: 'fallback-y',
                kind: 'unavailable',
                dispatched: false,
                terminal: true,
              },
            ]
          : null,
      // The route record (record-route-legs): null on every default row, so the default corpus
      // draws what it drew before the column; the tests that need a record build it.
      routeLegs: null,
      // The commit time (record-commit-time): null on every default row, so the default corpus
      // draws no commit line; the tests that need one set it.
      committedMs: null,
    });
  }
  return rows;
}

/** An uncalibrated tenant on instance defaults (add-auto-threshold-calibration). */
export const DEFAULT_CALIBRATION: AutoLayers['calibration'] = {
  enabled: false,
  calibratedHigh: null,
  calibratedLow: null,
  instanceHigh: 0.6,
  instanceLow: 0.25,
  effectiveHigh: 0.6,
  effectiveLow: 0.25,
  agents: [],
  tenantPairStarved: null,
};

export const DEFAULT_SEMANTIC_LEARNING_STATUS: SemanticLearningStatus = {
  enabled: false,
  available: false,
  epoch: 0,
  generation: 0,
  source: 'bundled',
  freshHigh: 0,
  freshLow: 0,
  lastAppliedAt: null,
  history: [],
};

export const DEFAULT_PRICING_STATUS: PricingStatus = {
  entryCount: 67,
  newest: {
    source: 'bundled',
    validFrom: '2026-07-01T00:00:00.000Z',
    appliedAt: '2026-07-10T00:00:00.000Z',
  },
  lastRefresh: null, // never refreshed — the panel's callout case
  scheduler: {
    configuredEnabled: true,
    modePermitted: true,
    effectiveEnabled: true,
    cron: '30 4 * * *',
  },
};

export const DEFAULT_AUTO_PERF: AutoPerformance = {
  calibrationEvidence: DEFAULT_CALIBRATION_EVIDENCE,
  evaluated: 40,
  bands: {
    high: { requests: 12, declared: 2, unroutable: 1 },
    low: { requests: 16, declared: 0, unroutable: 0 },
    ambiguous: { requests: 12 },
  },
  cascade: {
    requests: 10,
    qualityPassed: 7,
    qualityUnknown: 1,
    failedOrCancelled: 1,
    escalated: 1,
  },
  semantic: {
    evaluated: 8,
    routed: { high: 3, low: 2 },
    outcomes: { success: 3, fallback: 1, error: 1, cancelled: 0 },
    source: { bundled: 6, learned: 2 },
  },
  fallthrough: 2,
  // Sums to `evaluated`; default = high.unroutable + low.unroutable + fallthrough,
  // cascade = cascade.requests, workload = Σ workloadMix.classes[].routed (all 0).
  exits: { workload: 0, structural: 22, semantic: 5, cascade: 10, default: 3 },
  series: [
    { bucket: '2026-07-14T00:00:00.000Z', high: 6, low: 8, ambiguous: 5 },
    { bucket: '2026-07-15T00:00:00.000Z', high: 6, low: 8, ambiguous: 7 },
  ],
  telemetrySince: '2026-07-10T00:00:00.000Z',
  savings: {
    netUsd: 1.62,
    grossUsd: 1.84,
    excessUsd: 0.22,
    rows: 6,
    uncostedRows: 1,
    basis: { kind: 'tier', label: 'premium', model: 'gpt-x', scoped: false },
  },
  signalQuality: [],
  workloadMix: {
    evaluated: 30,
    unclassified: 10,
    since: '2026-07-12T00:00:00.000Z',
    revisions: [{ revision: 'structural/v1/c1/0123456789ab', requests: 30 }],
    classes: [
      {
        class: 'none',
        requests: 18,
        unpricedRequests: 0,
        unpricedAttempts: 0,
        spendUsd: 0.42,
        routed: 0,
      },
      {
        class: 'code',
        requests: 9,
        unpricedRequests: 1,
        unpricedAttempts: 0,
        spendUsd: 1.31,
        routed: 0,
      },
      {
        class: 'structured',
        requests: 3,
        unpricedRequests: 0,
        unpricedAttempts: 0,
        spendUsd: 0.05,
        routed: 0,
      },
    ],
  },
};

/** add-bridge-dashboard: a bridge that holds nothing. */
export const EMPTY_BRIDGE_HELD: BridgeHeldView = {
  generatedAt: NOW,
  running: 0,
  awaiting: 0,
  betweenEntries: 0,
  oldestRunningAt: null,
  reservedCeilingMicros: 0,
  unboundedRunning: 0,
  entries: [],
  truncated: false,
};

/** add-bridge-dashboard: a range with no bridged job in it. The fake echoes the requested range
 * over this one, as the server does. */
export const EMPTY_BRIDGE_SUMMARY: BridgeSummaryView = {
  range: { from: NOW, to: NOW },
  wait: { minSamples: BRIDGE_WAIT_MIN_SAMPLES, entries: [], truncated: false },
  economics: {
    turns: 0,
    paidMicros: 0,
    syncEstimateMicros: 0,
    notCompared: { noSynchronousRate: 0, unknownOrEstimated: 0 },
    onEstimatedRates: 0,
  },
  undelivered: { resultJobs: 0, resultMicros: 0, noResultJobs: 0, noResultMicros: 0 },
};

export const DEFAULT_CLIENT_VERSIONS: ClientVersionSettings = {
  mode: 'pinned',
  hardOff: false,
  disabledReason: null,
  pins: {
    codex: { version: '0.177.4', source: 'bundled', lastResolvedAt: null },
    'claude-code': { version: '2.1.346', source: 'bundled', lastResolvedAt: null },
  },
};

export interface FakeOptions {
  adminUsers?: AdminUserDto[];
  adminInvites?: AdminInviteDto[];
  registration?: RegistrationSettingsDto;
  clientVersions?: ClientVersionSettings;
  breaker?: BreakerSettings;
  session?: SessionInfo | null;
  meFailure?: ApiError | null;
  loginConfig?: LoginConfig;
  agents?: AgentDto[];
  providers?: ProviderDto[];
  models?: Record<string, ModelDto[]>;
  /** add-batch-inference: the owner's batch jobs (the live band + the page). */
  batchJobs?: BatchJobDto[];
  batchesFailure?: ApiError | null;
  /** add-bridge-dashboard: what the bridge's two reads answer. */
  bridgeHeld?: BridgeHeldView;
  bridgeSummary?: BridgeSummaryView;
  /** Models a sync installs for the provider it just synced, when the test needs a
   * specific catalog (e.g. a batch twin listed first) and cannot know the generated
   * provider id up front. */
  syncSeed?: (providerId: string) => ModelDto[];
  tiers?: TierDto[];
  tierEntries?: Record<string, TierEntryDto[]>;
  rules?: RuleDto[];
  budgets?: BudgetDto[];
  channels?: ChannelDto[];
  autoLayers?: AutoLayers;
  calibrationEvents?: CalibrationEvent[];
  semanticLearningStatus?: SemanticLearningStatus;
  pricingStatus?: PricingStatus;
  bodyCaptureStatus?: BodyCaptureStatus;
  pricingRefreshAdded?: number;
  channelTestResult?: ChannelTestResult;
  testResult?: ActionResult;
  syncResult?: ActionResult;
  proxyResult?: ChatCompletion;
  proxyFailure?: ApiError | null;
  summary?: AnalyticsSummary;
  timeseries?: TimeseriesPoint[];
  breakdown?: Record<BreakdownDimension, BreakdownRow[]>;
  requestRows?: RequestRow[];
  inflight?: InflightSnapshot;
  autoPerf?: AutoPerformance;
  /** When set, every analytics read rejects (exercise the error/retry states). */
  analyticsFailure?: ApiError | null;
  /** add-subscription-usage-history: each provider's usage history, by provider id. A provider
   * missing here answers `{ windows: [] }` (no sample yet). */
  planUsageHistories?: Record<string, PlanUsageHistoryDto>;
}

/** The 5-hour window's readings, oldest first: the fifth one's percent was unknown (null). */
const FIVE_HOUR_PERCENTS: readonly (number | null)[] = [
  4, 6, 9, 12, 15, 18, 22, 27, 31, 35, 38, 41,
].map((p, i) => (i === 4 ? null : p));
const WEEKLY_PERCENTS: readonly number[] = [
  2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 16, 18, 19, 21, 22, 24,
];
/**
 * A ChatGPT plan's usage history (add-subscription-usage-history), as the history endpoint answers
 * it at `now`: its 5-hour window (`account:5h`, resetting in 2 hours, sampled every 15 minutes
 * since the span began, with ONE reading whose percent was unknown) and its weekly window
 * (`account:weekly`, resetting in 3 days, sampled every 6 hours). The keys are the snapshot's own
 * window keys, so a card whose `planUsage` carries those windows matches them.
 */
export function chatgptPlanUsageHistory(now: number): PlanUsageHistoryDto {
  const minute = 60_000;
  const hour = 60 * minute;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const series = (
    from: number,
    step: number,
    resetAt: number,
    percents: readonly (number | null)[],
  ): PlanUsageHistorySampleDto[] =>
    percents.map((usedPercent, i) => ({
      at: iso(from + (i + 1) * step),
      usedPercent,
      resetAt: iso(resetAt),
    }));
  const reset5h = now + 2 * hour;
  const from5h = reset5h - 5 * hour;
  const resetWeekly = now + 3 * 24 * hour;
  const fromWeekly = resetWeekly - 7 * 24 * hour;
  return {
    windows: [
      {
        key: 'account:5h',
        group: 'account',
        span: '5h',
        minutes: 300,
        scope: null,
        label: '5h',
        from: iso(from5h),
        resetAt: iso(reset5h),
        // Three hours of 15-minute samples up to `now`; the fifth reading's percent was unknown.
        samples: series(from5h, 15 * minute, reset5h, FIVE_HOUR_PERCENTS),
      },
      {
        key: 'account:weekly',
        group: 'account',
        span: 'weekly',
        minutes: 10080,
        scope: null,
        label: 'weekly',
        from: iso(fromWeekly),
        resetAt: iso(resetWeekly),
        // Four days of 6-hour samples up to `now`.
        samples: series(fromWeekly, 6 * hour, resetWeekly, WEEKLY_PERCENTS),
      },
    ],
  };
}

function okResult(synced?: number): ActionResult {
  return synced === undefined
    ? { ok: true, status: 'ok', message: 'connection ok', traceId: 't' }
    : { ok: true, status: 'ok', message: 'catalog synced', traceId: 't', synced };
}

/** The price the server's resolver answers for a model on a plan (stop-pricing-subscriptions D7):
 * a `subscription` provider, or a `custom` one set to a flat-rate plan, is `included` (zero
 * rates, never `isFree`), and a `custom` one set to `free` is its own labelled free `provider`.
 * Any other provider has no price of its own here, so its model stays unknown (`null`). The
 * browser tests carry the marker the real wire does, instead of a priced or unknown model on a
 * plan. */
export function planPriceFor(provider: ProviderDto | undefined): EffectivePrice | null {
  const source =
    provider?.kind === 'subscription' ||
    (provider?.kind === 'custom' && provider.billingMode === 'flat_rate')
      ? 'included'
      : provider?.kind === 'custom' && provider.billingMode === 'free'
        ? 'provider'
        : null;
  if (source === null) return null;
  return {
    inputPricePer1m: 0,
    outputPricePer1m: 0,
    cacheReadPricePer1m: 0,
    cacheWritePricePer1m: 0,
    cacheWrite1hPricePer1m: 0,
    cacheWrite1hBasis: null,
    isFree: source === 'provider',
    source,
    estimated: false,
  };
}

function fakeModel(providerId: string, n: number, plan: EffectivePrice | null = null): ModelDto {
  return {
    id: `model-${providerId}-${String(n)}`,
    providerId,
    externalModelId: `fake-model-${String(n)}`,
    displayName: `Fake Model ${String(n)}`,
    contextWindow: 128000,
    supportsTools: true,
    supportsVision: false,
    supportsReasoning: false,
    isFree: false,
    inputPricePer1m: null,
    outputPricePer1m: null,
    effectivePrice: plan,
    listedPrice: null,
    variant: null,
    baseExternalModelId: null,
    batchCapable: true,
    batchEffectivePrice: null,
    lastSyncedAt: NOW,
    unlistedSince: null,
  };
}

/** In-memory ApiClient double: records every call, mutates like the real backend
 * on CRUD, and exposes mutable fields tests flip mid-flow (e.g. me() failures). */
/** A queued, test-controllable async response (resolve/reject on demand). */
interface DeferredCall<T> {
  settle: (mode: 'resolve' | 'reject') => void;
  input: T;
}

/** The key-preset list as the server returns it for the shipped registry
 * (`GET /api/providers/key-presets/available`; redesign-subscription-picker task 1.4). Display
 * data only, mirrored from `key-presets.ts`: no URL beyond the host and no identity value. */
export const SHIPPED_KEY_PRESETS: readonly import('../data/api').KeyPresetDto[] = [
  {
    id: 'opencode-go',
    displayName: 'OpenCode Go',
    regions: [
      { id: 'default', label: 'OpenCode Go', host: 'opencode.ai', imitationRequired: false },
    ],
    keyHint: null,
    termsRisk: 'low',
    riskCopy:
      'OpenCode Go is open to other coding agents that send typical coding traffic. Check the ' +
      'plan terms for usage limits before relying on it.',
    termsUrl: 'https://opencode.ai/v2/docs/console/go/',
    requiresAcknowledgement: false,
    declaresIdentity: false,
    clientIdentityLabel: null,
  },
  {
    id: 'minimax-m-plan',
    displayName: 'MiniMax M Plan',
    regions: [
      { id: 'intl', label: 'International', host: 'api.minimax.io', imitationRequired: false },
      { id: 'cn', label: 'China', host: 'api.minimaxi.com', imitationRequired: false },
    ],
    keyHint: null,
    termsRisk: 'low',
    riskCopy:
      'MiniMax M Plan is for individual, interactive use with any tool that speaks its ' +
      'protocols. Use a Coding Plan key: a pay-as-you-go key bills your balance instead of the ' +
      'plan. MiniMax’s general terms may add limits beyond the plan docs.',
    termsUrl: 'https://platform.minimax.io/docs/m-plan/faq',
    requiresAcknowledgement: false,
    declaresIdentity: false,
    clientIdentityLabel: null,
  },
  {
    id: 'kimi-code',
    displayName: 'Kimi Code',
    regions: [
      { id: 'intl', label: 'International', host: 'api.kimi.ai', imitationRequired: false },
      { id: 'cn', label: 'China', host: 'api.kimi.com', imitationRequired: false },
    ],
    keyHint: {
      prefix: 'sk-kimi-',
      note: 'Kimi Code keys start with sk-kimi-. A key that does not may be a different Moonshot key.',
    },
    termsRisk: 'medium',
    riskCopy:
      'Kimi Code is meant for interactive use. Its guidelines forbid reverse-proxy sharing, ' +
      'non-interactive automation and altering the client identity it sees, and they name ' +
      'high-risk agents as harmful. A personal router may count as automation, so unattended ' +
      'traffic (model refresh, fallbacks, auto routing) can put the account at risk.',
    termsUrl: 'https://www.kimi.com/code/docs/en/kimi-code/community-guidelines.html',
    requiresAcknowledgement: false,
    declaresIdentity: true,
    clientIdentityLabel: 'Claude Code',
  },
  {
    id: 'zai-coding-plan',
    displayName: 'Z.ai GLM Coding Plan',
    regions: [
      { id: 'intl', label: 'International', host: 'api.z.ai', imitationRequired: false },
      { id: 'cn', label: 'China', host: 'open.bigmodel.cn', imitationRequired: false },
    ],
    keyHint: {
      prefix: null,
      note:
        'Use a Personal Coding Plan (or Team Plan) key. For keys created since 2026-10-16 the ' +
        'key type, not the endpoint, decides billing, so a pay-as-you-go key bills your balance. ' +
        'An older Compatible key bills plan quota only if the account has ever had a Coding Plan.',
    },
    termsRisk: 'high',
    riskCopy:
      'Z.ai’s subscription terms forbid aggregate and proxy use, and calling the model API ' +
      'from your own applications, unless you hold a separate written agreement. Routing ' +
      'through polyrouter is exactly that kind of use and may get the account restricted. ' +
      'Connect only if you have Z.ai’s permission.',
    termsUrl: 'https://docs.z.ai/legal-agreement/subscription-terms',
    requiresAcknowledgement: true,
    declaresIdentity: true,
    clientIdentityLabel: 'Claude Code',
  },
];

/** The snippet an agent create or a rotation returns. A Claude Code agent gets the real one, so a
 * test can read back the JSON the shipped server would send; every other harness keeps the
 * placeholder the older tests were written against. */
function snippetFor(harness: string, key: string): string {
  return harness === 'claude_code'
    ? connectionSnippet('claude_code', 'https://router.example/v1', key)
    : `# snippet for ${key}`;
}

export class FakeApiClient implements ApiClient {
  calls: string[] = [];
  callLog: { method: string; args: unknown[] }[] = [];

  // When set, `replaceTierEntries` / `setAutoLayers` return promises the test
  // settles out of order (via the queues below) to exercise write serialization.
  deferTierWrites = false;
  tierWriteQueue: DeferredCall<{
    tierId: string;
    modelIds: string[];
    ordered: readonly TierEntryInput[];
  }>[] = [];
  deferAutoLayers = false;
  autoLayersQueue: DeferredCall<{
    structural: boolean;
    cascade: boolean;
    semantic?: boolean;
    semanticLearning?: boolean;
    calibration?: boolean;
    sticky?: boolean;
  }>[] = [];

  // When `gateReads` is set, config GET reads snapshot state at call time and then
  // WAIT for `openGate()` — so a test can land a mutation mid-load and assert the
  // loader's (now-stale) result is discarded (stale-loader-overwrite guards).
  gateReads = false;
  private gateResolvers: (() => void)[] = [];
  private gate(): Promise<void> {
    if (!this.gateReads) return Promise.resolve();
    return new Promise<void>((resolve) => this.gateResolvers.push(resolve));
  }
  openGate(): void {
    const resolvers = this.gateResolvers;
    this.gateResolvers = [];
    for (const r of resolvers) r();
  }

  session: SessionInfo | null;
  meFailure: ApiError | null;
  loginConfigResult: LoginConfig;
  adminUsers: AdminUserDto[];
  adminInvites: AdminInviteDto[];
  registration: RegistrationSettingsDto;
  clientVersions: ClientVersionSettings;
  breaker: BreakerSettings;
  /** When set, adminSetRole rejects with a 409 carrying this message (last-admin refusal). */
  adminSetRoleFailure: string | null = null;
  agents: AgentDto[];
  providers: ProviderDto[];
  models: Record<string, ModelDto[]>;
  private readonly syncSeed: ((providerId: string) => ModelDto[]) | null;
  tiers: TierDto[];
  tierEntries: Record<string, TierEntryDto[]>;
  rules: RuleDto[];
  budgets: BudgetDto[];
  channels: ChannelDto[];
  autoLayers: AutoLayers;
  calibrationEvents: CalibrationEvent[];
  semanticLearningStatusResult: SemanticLearningStatus;
  pricingStatusResult: PricingStatus;
  pricingRefreshAdded: number;
  channelTestResult: ChannelTestResult;
  testResult: ActionResult;
  syncResult: ActionResult;
  proxyResult: ChatCompletion;
  proxyFailure: ApiError | null;
  summaryResult: AnalyticsSummary;
  autoPerfResult: AutoPerformance;
  timeseriesResult: TimeseriesPoint[];
  breakdownResult: Record<BreakdownDimension, BreakdownRow[]>;
  requestRows: RequestRow[];
  batchJobs: BatchJobDto[];
  batchesFailure: ApiError | null;
  /** add-bridge-dashboard: the bridge's two reads and their failure switches. */
  bridgeHeldResult: BridgeHeldView;
  bridgeHeldFailure: ApiError | null = null;
  bridgeSummaryResult: BridgeSummaryView;
  bridgeSummaryFailure: ApiError | null = null;
  inflightResult: InflightSnapshot;
  analyticsFailure: ApiError | null;
  planUsageHistories: Record<string, PlanUsageHistoryDto>;
  bodyCaptureState: BodyCaptureStatus;
  storedBodies: Map<string, RequestBodyContent[]>;

  private seq = 0;

  constructor(opts: FakeOptions = {}) {
    // COPY the default: handing out the shared `DEFAULT_SESSION` object means the
    // Solid store ends up holding that very object, and a later session write
    // mutates the module-level fixture in place — silently bleeding one test's
    // identity into every test that runs after it.
    this.session = opts.session === undefined ? { ...DEFAULT_SESSION } : opts.session;
    this.meFailure = opts.meFailure ?? null;
    this.loginConfigResult = opts.loginConfig ?? DEFAULT_LOGIN_CONFIG;
    this.adminUsers = opts.adminUsers ?? [];
    this.adminInvites = opts.adminInvites ?? [];
    this.registration = opts.registration ?? { mode: 'open', smtpConfigured: false };
    this.agents = opts.agents ?? [];
    this.providers = opts.providers ?? [];
    this.models = opts.models ?? {};
    this.syncSeed = opts.syncSeed ?? null;
    this.tiers = opts.tiers ?? [
      {
        id: 'tier-default',
        key: 'default',
        displayName: 'Default',
        description: null,
        createdAt: NOW,
        interactiveMode: 'refuse',
        bridgeAttemptDeadlineMs: TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
        bridgeTurnTotalMs: BRIDGE_TURN_TOTAL_MS,
        bridgeCacheTtl: 'keep',
      },
    ];
    this.tierEntries = opts.tierEntries ?? {};
    this.rules = opts.rules ?? [];
    this.budgets = opts.budgets ?? [];
    this.channels = opts.channels ?? [];
    this.autoLayers = opts.autoLayers ?? {
      structural: true,
      cascade: true,
      structuralAvailable: true,
      cascadeAvailable: true,
      semantic: false,
      semanticAvailable: false,
      semanticWorkloadAvailable: false,
      semanticWorkload: false,
      semanticLearning: false,
      semanticLearningAvailable: false,
      sticky: false,
      stickyAvailable: true,
      stickyFlagEnabled: true,
      calibration: { ...DEFAULT_CALIBRATION },
    };
    this.calibrationEvents = opts.calibrationEvents ?? [];
    this.semanticLearningStatusResult = opts.semanticLearningStatus ?? {
      ...DEFAULT_SEMANTIC_LEARNING_STATUS,
    };
    this.pricingStatusResult = opts.pricingStatus ?? { ...DEFAULT_PRICING_STATUS };
    this.clientVersions = opts.clientVersions ?? DEFAULT_CLIENT_VERSIONS;
    this.breaker = opts.breaker ?? { threshold: 5, source: 'default' };
    this.pricingRefreshAdded = opts.pricingRefreshAdded ?? 124;
    this.channelTestResult = opts.channelTestResult ?? { ok: true };
    this.testResult = opts.testResult ?? okResult();
    this.syncResult = opts.syncResult ?? okResult(2);
    this.proxyResult = opts.proxyResult ?? {
      id: 'cmpl-1',
      model: 'fake-model-0',
      choices: [{ message: { role: 'assistant', content: 'routing works' } }],
    };
    this.proxyFailure = opts.proxyFailure ?? null;
    this.summaryResult = opts.summary ?? DEFAULT_SUMMARY;
    this.autoPerfResult = opts.autoPerf ?? DEFAULT_AUTO_PERF;
    this.timeseriesResult = opts.timeseries ?? DEFAULT_TIMESERIES;
    this.breakdownResult = opts.breakdown ?? defaultBreakdown();
    this.requestRows = opts.requestRows ?? buildRequestRows(30);
    this.inflightResult = opts.inflight ?? { items: [], available: true, truncated: false };
    this.batchJobs = opts.batchJobs ?? [];
    this.batchesFailure = opts.batchesFailure ?? null;
    this.bridgeHeldResult = opts.bridgeHeld ?? EMPTY_BRIDGE_HELD;
    this.bridgeSummaryResult = opts.bridgeSummary ?? EMPTY_BRIDGE_SUMMARY;
    this.analyticsFailure = opts.analyticsFailure ?? null;
    this.planUsageHistories = opts.planUsageHistories ?? {};
    this.bodyCaptureState = opts.bodyCaptureStatus ?? {
      mode: 'off',
      retentionDays: 30,
      droppedCount: 0,
      lastPurgeAt: null,
      lastPurgeCount: 0,
      available: true,
      agents: [{ id: 'agent-0', name: 'agent-0', override: null }],
    };
    // Every hasBodies row gets a deterministic stored payload pair.
    this.storedBodies = new Map(
      this.requestRows
        .filter((r) => r.hasBodies)
        .map((r) => [
          r.id,
          [
            {
              direction: 'request' as const,
              content: `{"model":"auto","messages":[{"role":"user","content":"prompt for ${r.id}"}]}`,
              bytes: 80,
              truncated: false,
              partial: false,
            },
            {
              direction: 'response' as const,
              content: `[{"type":"text","text":"answer for ${r.id}"}]`,
              bytes: 44,
              truncated: r.id === 'req-005',
              partial: r.status === 'error',
            },
          ],
        ]),
    );
  }

  private record(method: string, ...args: unknown[]): void {
    this.calls.push(method);
    this.callLog.push({ method, args });
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${String(this.seq)}`;
  }

  /** Args of the most recent call to `method`, or undefined. */
  lastArgs(method: string): unknown[] | undefined {
    for (let i = this.callLog.length - 1; i >= 0; i -= 1) {
      if (this.callLog[i]?.method === method) return this.callLog[i]?.args;
    }
    return undefined;
  }

  countOf(method: string): number {
    return this.calls.filter((m) => m === method).length;
  }

  acceptInvite(input: { token: string; name: string; password: string }): Promise<void> {
    this.record('acceptInvite', input.token);
    if (input.token === 'expired-or-bad') {
      return Promise.reject(new ApiError(400, 'Bad Request', 'invalid or expired invite'));
    }
    return Promise.resolve();
  }

  adminListUsers(): Promise<AdminUserDto[]> {
    this.record('adminListUsers');
    return Promise.resolve([...this.adminUsers]);
  }

  adminSetRole(userId: string, role: 'admin' | null): Promise<void> {
    this.record('adminSetRole', userId, role);
    if (this.adminSetRoleFailure !== null) {
      return Promise.reject(new ApiError(409, 'Conflict', this.adminSetRoleFailure));
    }
    this.adminUsers = this.adminUsers.map((u) => (u.id === userId ? { ...u, role } : u));
    return Promise.resolve();
  }

  adminSetDisabled(userId: string, disabled: boolean): Promise<void> {
    this.record('adminSetDisabled', userId, disabled);
    this.adminUsers = this.adminUsers.map((u) => (u.id === userId ? { ...u, disabled } : u));
    return Promise.resolve();
  }

  adminDeleteUser(userId: string): Promise<void> {
    this.record('adminDeleteUser', userId);
    this.adminUsers = this.adminUsers.filter((u) => u.id !== userId);
    return Promise.resolve();
  }

  adminCreateInvite(email: string): Promise<IssuedInviteDto> {
    this.record('adminCreateInvite', email);
    const invite: AdminInviteDto = {
      id: `inv-${String(this.adminInvites.length + 1)}`,
      email,
      tokenPrefix: 'faketoken123',
      createdAt: NOW,
      // Relative to the real clock so the UI's pending/expired split sees it as pending.
      expiresAt: new Date(Date.now() + 72 * 3_600_000).toISOString(),
      consumedAt: null,
    };
    this.adminInvites = [invite, ...this.adminInvites];
    return Promise.resolve({
      invite,
      link: `http://localhost:3001/accept-invite#token=faketoken123-raw`,
      emailSent: this.registration.smtpConfigured,
    });
  }

  adminListInvites(): Promise<AdminInviteDto[]> {
    this.record('adminListInvites');
    return Promise.resolve([...this.adminInvites]);
  }

  adminRevokeInvite(inviteId: string): Promise<void> {
    this.record('adminRevokeInvite', inviteId);
    this.adminInvites = this.adminInvites.filter((i) => i.id !== inviteId);
    return Promise.resolve();
  }

  adminGetRegistration(): Promise<RegistrationSettingsDto> {
    this.record('adminGetRegistration');
    return Promise.resolve({ ...this.registration });
  }

  adminSetRegistration(mode: 'open' | 'invite_only'): Promise<void> {
    this.record('adminSetRegistration', mode);
    this.registration = { ...this.registration, mode };
    return Promise.resolve();
  }

  adminGetBreaker(): Promise<BreakerSettings> {
    this.record('adminGetBreaker');
    return Promise.resolve(this.breaker);
  }

  /** A reset lands on the built-in default: the fake has no environment variable. */
  adminSetBreaker(threshold: number | null): Promise<BreakerSettings> {
    this.record('adminSetBreaker', threshold);
    this.breaker =
      threshold === null ? { threshold: 5, source: 'default' } : { threshold, source: 'setting' };
    return Promise.resolve(this.breaker);
  }

  adminGetClientVersions(): Promise<ClientVersionSettings> {
    this.record('adminGetClientVersions');
    return Promise.resolve(this.clientVersions);
  }

  adminSetClientVersionMode(mode: ClientVersionMode): Promise<ClientVersionSettings> {
    this.record('adminSetClientVersionMode', mode);
    this.clientVersions = { ...this.clientVersions, mode };
    return Promise.resolve(this.clientVersions);
  }

  me(): Promise<SessionInfo> {
    this.record('me');
    if (this.meFailure) return Promise.reject(this.meFailure);
    if (!this.session) return Promise.reject(new ApiError(401, 'Unauthorized', 'Unauthorized'));
    return Promise.resolve(this.session);
  }

  loginConfig(): Promise<LoginConfig> {
    this.record('loginConfig');
    return Promise.resolve(this.loginConfigResult);
  }

  signInEmail(input: { email: string; password: string }): Promise<void> {
    this.record('signInEmail', input);
    this.meFailure = null;
    this.session = this.session ?? DEFAULT_SESSION;
    return Promise.resolve();
  }

  signUpEmail(input: { name: string; email: string; password: string }): Promise<void> {
    this.record('signUpEmail', input);
    this.meFailure = null;
    this.session = { ...DEFAULT_SESSION, email: input.email, name: input.name };
    return Promise.resolve();
  }

  signOut(): Promise<void> {
    this.record('signOut');
    // Loopback auto-login: the session survives sign-out (me() stays 200).
    return Promise.resolve();
  }

  signInSocial(provider: string, callbackURL: string): Promise<{ url: string }> {
    this.record('signInSocial', provider, callbackURL);
    return Promise.resolve({
      url: `https://oauth.example/${provider}?cb=${encodeURIComponent(callbackURL)}`,
    });
  }

  listAgents(): Promise<AgentDto[]> {
    this.record('listAgents');
    return Promise.resolve([...this.agents]);
  }

  createAgent(input: { name: string; harness: string }): Promise<AgentReveal> {
    this.record('createAgent', input);
    const key = `poly_${this.nextId('key').replace('-', '')}xxxxxxxxxxxxxxxxxxxx`;
    const agent: AgentDto = {
      id: this.nextId('agent'),
      name: input.name,
      harness: input.harness,
      prefix: key.slice(0, 9),
      lastUsedAt: null,
      createdAt: NOW,
      bridgeReady: false,
      modelListing: 'all',
      maxRequestsPerMinute: null,
      maxConcurrent: null,
      silentAfterMinutes: null,
      defaultTierKey: null,
    };
    this.agents = [agent, ...this.agents];
    return Promise.resolve({ ...agent, key, snippet: snippetFor(agent.harness, key) });
  }

  /** When set, `patchAgent` rejects with this error and changes nothing (a failed write). */
  patchAgentFailure: ApiError | null = null;

  patchAgent(
    id: string,
    patch: { bridgeReady?: boolean; modelListing?: ModelListing },
  ): Promise<AgentDto> {
    this.record('patchAgent', id, patch);
    if (this.patchAgentFailure) return Promise.reject(this.patchAgentFailure);
    const existing = this.agents.find((a) => a.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'Not Found', 'agent not found'));
    const updated: AgentDto = { ...existing, ...patch };
    this.agents = this.agents.map((a) => (a.id === id ? updated : a));
    return Promise.resolve(updated);
  }

  /** When set, `setAgentLimits` rejects with this error and changes nothing. */
  setAgentLimitsFailure: ApiError | null = null;

  setAgentLimits(id: string, limits: AgentLimitsDto): Promise<AgentLimitsDto> {
    this.record('setAgentLimits', id, limits);
    if (this.setAgentLimitsFailure) return Promise.reject(this.setAgentLimitsFailure);
    const existing = this.agents.find((a) => a.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'Not Found', 'agent not found'));
    this.agents = this.agents.map((a) => (a.id === id ? { ...a, ...limits } : a));
    return Promise.resolve({ ...limits });
  }

  /** When set, `setAgentSilenceAlert` rejects with this error and changes nothing. */
  setAgentSilenceAlertFailure: ApiError | null = null;

  setAgentSilenceAlert(id: string, afterMinutes: number | null): Promise<AgentDto> {
    this.record('setAgentSilenceAlert', id, afterMinutes);
    if (this.setAgentSilenceAlertFailure) return Promise.reject(this.setAgentSilenceAlertFailure);
    const existing = this.agents.find((a) => a.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'Not Found', 'agent not found'));
    const updated: AgentDto = { ...existing, silentAfterMinutes: afterMinutes };
    this.agents = this.agents.map((a) => (a.id === id ? updated : a));
    return Promise.resolve(updated);
  }

  /** When set, `setAgentDefaultTier` rejects with this error and changes nothing. */
  setAgentDefaultTierFailure: ApiError | null = null;

  setAgentAutoThinkingEffort(
    id: string,
    effort: import('@polyrouter/shared').AutoThinkingEffort | null,
  ): Promise<AgentDto> {
    this.record('setAgentAutoThinkingEffort', id, { effort });
    const existing = this.agents.find((a) => a.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'Not Found', 'agent not found'));
    const updated = { ...existing, autoThinkingEffort: effort };
    this.agents = this.agents.map((a) => (a.id === id ? updated : a));
    return Promise.resolve(updated);
  }

  setAgentDefaultTier(id: string, tierKey: string | null): Promise<AgentDto> {
    this.record('setAgentDefaultTier', id, { tierKey });
    if (this.setAgentDefaultTierFailure) return Promise.reject(this.setAgentDefaultTierFailure);
    const existing = this.agents.find((a) => a.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'Not Found', 'agent not found'));
    if (tierKey !== null && !this.tiers.some((t) => t.key === tierKey)) {
      return Promise.reject(new ApiError(422, 'Unprocessable Entity', 'tierKey names no tier'));
    }
    const updated: AgentDto = { ...existing, defaultTierKey: tierKey };
    this.agents = this.agents.map((a) => (a.id === id ? updated : a));
    return Promise.resolve(updated);
  }

  rotateAgentKey(id: string): Promise<AgentReveal> {
    this.record('rotateAgentKey', id);
    const existing = this.agents.find((a) => a.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'Not Found', 'agent not found'));
    const key = `poly_${this.nextId('key').replace('-', '')}yyyyyyyyyyyyyyyyyyyy`;
    const updated: AgentDto = { ...existing, prefix: key.slice(0, 9) };
    this.agents = this.agents.map((a) => (a.id === id ? updated : a));
    return Promise.resolve({ ...updated, key, snippet: snippetFor(updated.harness, key) });
  }

  deleteAgent(id: string): Promise<{ deleted: boolean }> {
    this.record('deleteAgent', id);
    this.agents = this.agents.filter((a) => a.id !== id);
    return Promise.resolve({ deleted: true });
  }

  listProviders(): Promise<ProviderDto[]> {
    this.record('listProviders');
    return Promise.resolve([...this.providers]);
  }

  createProvider(input: CreateProviderInput): Promise<ProviderDto> {
    this.record('createProvider', input);
    const provider: ProviderDto = {
      id: this.nextId('prov'),
      name: input.name,
      kind: input.kind,
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      status: 'unknown',
      maxTokensSpelling: input.maxTokensSpelling ?? 'auto',
      hasCredential: input.credential !== undefined && input.credential !== '',
      oauthPreset: null,
      credentialExpiresAt: null,
      credentialError: null,
      firstByteTimeoutMs: input.firstByteTimeoutMs ?? null,
      idleTimeoutMs: input.idleTimeoutMs ?? null,
      autoPruneUnlisted: true,
      checkPlanUsage: true,
      termsRiskAcknowledgedAt: null,
      // The server stores the billing choice a custom provider's create body names
      // (stop-pricing-subscriptions D13); a body that names none leaves the field off here, as
      // every earlier fixture has it.
      ...(input.billingMode !== undefined ? { billingMode: input.billingMode } : {}),
      createdAt: NOW,
      ...UNRECORDED_HEALTH,
    };
    this.providers = [...this.providers, provider];
    return Promise.resolve(provider);
  }

  timeoutDefaults: TimeoutDefaults = { firstByteTimeoutMs: 30_000, idleTimeoutMs: 30_000 };

  providerTimeoutDefaults(): Promise<TimeoutDefaults> {
    this.record('providerTimeoutDefaults');
    return Promise.resolve({ ...this.timeoutDefaults });
  }

  updateProvider(id: string, patch: UpdateProviderInput): Promise<ProviderDto> {
    this.record('updateProvider', id, patch);
    const existing = this.providers.find((p) => p.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'Not Found', 'provider not found'));
    const updated: ProviderDto = { ...existing, ...patch };
    this.providers = this.providers.map((p) => (p.id === id ? updated : p));
    return Promise.resolve(updated);
  }

  /** Subscription-OAuth wizard endpoints (add-subscription-oauth). */
  oauthPresets: import('../data/api').OauthPresetDto[] = [
    { id: 'claude', displayName: 'Claude Pro / Max', clientIdentity: null },
    { id: 'chatgpt', displayName: 'ChatGPT Plus / Pro', clientIdentity: null },
    // A fixture preset that declares a client identity (allow-preset-client-identity): the
    // only entry that opens the connect wizard's identity step.
    {
      id: 'stub-identity',
      displayName: 'Fixture Plan',
      clientIdentity: { label: 'Fixture Client' },
    },
  ];

  oauthCompleteRejects: ApiError | null = null;

  listOauthPresets(): Promise<import('../data/api').OauthPresetDto[]> {
    this.record('listOauthPresets');
    return Promise.resolve(this.oauthPresets);
  }

  oauthStart(
    preset: string,
    name?: string,
    imitateClientIdentity?: boolean,
  ): Promise<import('../data/api').OauthStartResult> {
    // The opt-in is recorded only when given, so a start without it logs exactly as before.
    this.record(
      'oauthStart',
      preset,
      name,
      ...(imitateClientIdentity === true ? [imitateClientIdentity] : []),
    );
    return Promise.resolve({
      sessionId: `sess-${preset}`,
      authorizeUrl: `https://idp.example/authorize?state=st-${preset}`,
    });
  }

  oauthComplete(sessionId: string, pasted: string): Promise<ProviderDto> {
    this.record('oauthComplete', sessionId, pasted);
    if (this.oauthCompleteRejects) return Promise.reject(this.oauthCompleteRejects);
    // A reconnect session renews the SAME row in place and resets its health
    // (mirrors the backend — add-provider-health-signals).
    if (sessionId.startsWith('sess-re-')) {
      const id = sessionId.slice('sess-re-'.length);
      const existing = this.providers.find((p) => p.id === id);
      if (existing) {
        const renewed: ProviderDto = {
          ...existing,
          credentialError: null,
          status: 'unknown',
          ...UNRECORDED_HEALTH,
          statusSource: 'reconnect',
          health: { state: 'unknown', kind: null, message: null, source: 'reconnect', at: NOW },
        };
        this.providers = this.providers.map((p) => (p.id === id ? renewed : p));
        return Promise.resolve(renewed);
      }
    }
    // Mirror the backend: the row is pinned to the session's preset — the ChatGPT
    // preset creates an `openai_responses` row (add-chatgpt-responses).
    const chatgpt = sessionId === 'sess-chatgpt';
    const provider: ProviderDto = {
      id: this.nextId('prov'),
      name: chatgpt ? 'ChatGPT Plus / Pro' : 'Claude Pro / Max',
      kind: 'subscription',
      protocol: chatgpt ? 'openai_responses' : 'anthropic_compatible',
      baseUrl: chatgpt ? 'https://chatgpt.com/' : 'https://api.anthropic.com',
      status: 'unknown',
      maxTokensSpelling: 'auto',
      hasCredential: true,
      oauthPreset: chatgpt ? 'chatgpt' : 'claude',
      firstByteTimeoutMs: null,
      idleTimeoutMs: null,
      credentialExpiresAt: NOW,
      credentialError: null,
      autoPruneUnlisted: true,
      createdAt: NOW,
      ...UNRECORDED_HEALTH,
    };
    this.providers = [...this.providers, provider];
    return Promise.resolve(provider);
  }

  /** Key-subscription presets (add-key-subscription-presets). Defaults to the SHIPPED list
   * (redesign-subscription-picker: every region ships enabled), so every suite starts from what
   * a stock install shows; a test sets its own list where it needs a specific shape. */
  keyPresets: import('../data/api').KeyPresetDto[] = SHIPPED_KEY_PRESETS.map((p) => ({
    ...p,
    regions: p.regions.map((r) => ({ ...r })),
  }));
  /** Set to make the next key-preset connect fail. */
  keyPresetConnectRejects: ApiError | null = null;

  listKeyPresets(): Promise<import('../data/api').KeyPresetDto[]> {
    this.record('listKeyPresets');
    return Promise.resolve(this.keyPresets);
  }

  keyPresetConnect(body: import('../data/api').KeyPresetConnectInput): Promise<ProviderDto> {
    this.record('keyPresetConnect', body);
    if (this.keyPresetConnectRejects) {
      const e = this.keyPresetConnectRejects;
      this.keyPresetConnectRejects = null;
      return Promise.reject(e);
    }
    const preset = this.keyPresets.find((p) => p.id === body.preset);
    const region = preset?.regions.find((r) => r.id === body.region);
    // Mirror the backend: the row is pinned to the region's endpoint, carries the marker,
    // takes the identity opt-in (add-key-preset-identity-optin; off when absent), names a
    // declaring preset's identity label, and is never OAuth-connected.
    const provider: ProviderDto = {
      id: this.nextId('prov'),
      name: body.name ?? preset?.displayName ?? body.preset,
      kind: 'subscription',
      protocol: 'openai_compatible',
      baseUrl: `https://${region?.host ?? 'unknown.invalid'}/v1`,
      status: 'unknown',
      maxTokensSpelling: 'auto',
      hasCredential: true,
      oauthPreset: null,
      keyPreset: body.preset,
      firstByteTimeoutMs: null,
      idleTimeoutMs: null,
      credentialExpiresAt: null,
      credentialError: null,
      autoPruneUnlisted: true,
      imitateClientIdentity: body.imitateClientIdentity === true,
      clientIdentity:
        preset?.clientIdentityLabel !== null && preset?.clientIdentityLabel !== undefined
          ? { label: preset.clientIdentityLabel }
          : null,
      createdAt: NOW,
      ...UNRECORDED_HEALTH,
    };
    this.providers = [...this.providers, provider];
    return Promise.resolve(provider);
  }

  /** Set to make the next reauthorize start fail (add-provider-health-signals). */
  oauthReauthorizeRejects: ApiError | null = null;

  oauthReauthorize(providerId: string): Promise<import('../data/api').OauthStartResult> {
    this.record('oauthReauthorize', providerId);
    if (this.oauthReauthorizeRejects) {
      const e = this.oauthReauthorizeRejects;
      this.oauthReauthorizeRejects = null;
      return Promise.reject(e);
    }
    return Promise.resolve({
      sessionId: `sess-re-${providerId}`,
      authorizeUrl: `https://idp.example/authorize?state=st-re`,
    });
  }

  deleteProvider(id: string): Promise<{ deleted: boolean }> {
    this.record('deleteProvider', id);
    this.providers = this.providers.filter((p) => p.id !== id);
    const rest: Record<string, ModelDto[]> = {};
    for (const [k, v] of Object.entries(this.models)) if (k !== id) rest[k] = v;
    this.models = rest;
    return Promise.resolve({ deleted: true });
  }

  /** classify-plan-quota-errors: set to make the next lift fail (a 503 when the shared store
   * is unreachable, a 404 for a gone id). Cleared once used. */
  liftPlanCooldownRejects: ApiError | null = null;
  /** When set, the next lift parks on it: resolve it to let the request settle (the busy-state
   * tests hold the request in flight this way). */
  liftPlanCooldownGate: Promise<void> | null = null;

  async liftPlanCooldown(id: string): Promise<void> {
    this.record('liftPlanCooldown', id);
    const gate = this.liftPlanCooldownGate;
    if (gate) await gate;
    if (this.liftPlanCooldownRejects) {
      const e = this.liftPlanCooldownRejects;
      this.liftPlanCooldownRejects = null;
      throw e;
    }
    const existing = this.providers.find((p) => p.id === id);
    if (!existing) throw new ApiError(404, 'Not Found', 'provider not found');
    // Mirror the backend: the lift deletes the record, and the next list shows no pause.
    this.providers = this.providers.map((p) => (p.id === id ? { ...p, planCooldown: null } : p));
  }

  /** add-dismissible-terms-risk: set to make the next acknowledgment fail (cleared once used). */
  acknowledgeTermsRiskRejects: ApiError | null = null;
  /** When set, the next acknowledgment parks on it: resolve it to let the request settle. */
  acknowledgeTermsRiskGate: Promise<void> | null = null;
  /** The instant the fake server stamps on a first acknowledgment. */
  acknowledgedAt = '2026-11-10T12:00:00.000Z';

  /** Mirrors the backend: 404 for a gone id, 422 for a provider that is not a subscription, the
   * first instant kept on a repeat. The stored provider is replaced, so a later list agrees. */
  async acknowledgeTermsRisk(id: string): Promise<ProviderDto> {
    this.record('acknowledgeTermsRisk', id);
    const gate = this.acknowledgeTermsRiskGate;
    if (gate) await gate;
    if (this.acknowledgeTermsRiskRejects) {
      const e = this.acknowledgeTermsRiskRejects;
      this.acknowledgeTermsRiskRejects = null;
      throw e;
    }
    const existing = this.providers.find((p) => p.id === id);
    if (!existing) throw new ApiError(404, 'Not Found', 'provider not found');
    if (existing.kind !== 'subscription') {
      throw new ApiError(
        422,
        'Unprocessable Entity',
        'only a subscription provider has a terms risk to acknowledge',
      );
    }
    const next: ProviderDto = {
      ...existing,
      termsRiskAcknowledgedAt: existing.termsRiskAcknowledgedAt ?? this.acknowledgedAt,
    };
    this.providers = this.providers.map((p) => (p.id === id ? next : p));
    return next;
  }

  /** Refresh usage (add-subscription-quota-display). `planUsageRefreshRejects` makes the next call
   * reject (a 429, 503, 422 or 404, cleared once used); `planUsageRefreshGate` parks it until
   * resolved; `planUsageRefreshResult` builds the answer from the stored provider (default: a
   * success that starts the 5-minute cooldown and leaves the usage as it was, like the server's
   * failed read does). The answer's provider replaces the stored one, so a later list agrees. */
  planUsageRefreshRejects: ApiError | null = null;
  planUsageRefreshGate: Promise<void> | null = null;
  planUsageRefreshResult: ((p: ProviderDto) => PlanUsageRefreshResultDto) | null = null;

  async refreshPlanUsage(id: string): Promise<PlanUsageRefreshResultDto> {
    this.record('refreshPlanUsage', id);
    const gate = this.planUsageRefreshGate;
    if (gate) await gate;
    if (this.planUsageRefreshRejects) {
      const e = this.planUsageRefreshRejects;
      this.planUsageRefreshRejects = null;
      throw e;
    }
    const existing = this.providers.find((p) => p.id === id);
    if (!existing) throw new ApiError(404, 'Not Found', 'provider not found');
    const answer = this.planUsageRefreshResult
      ? this.planUsageRefreshResult(existing)
      : {
          ok: true,
          provider: {
            ...existing,
            planUsageRefresh: { availableAt: new Date(Date.now() + 300_000).toISOString() },
          },
        };
    this.providers = this.providers.map((p) => (p.id === id ? answer.provider : p));
    return answer;
  }

  /** The usage history (add-subscription-usage-history). `planUsageHistoryRejects` makes the next
   * read reject (cleared once used); `planUsageHistoryGate` parks it until resolved. A provider
   * with no entry in `planUsageHistories` answers `{ windows: [] }`, the server's answer before
   * the first sample. The answer is a copy, so a test that edits the seed between reads sees its
   * edit on the next read and never mutates one already handed out. */
  planUsageHistoryRejects: ApiError | null = null;
  planUsageHistoryGate: Promise<void> | null = null;

  async planUsageHistory(id: string): Promise<PlanUsageHistoryDto> {
    this.record('planUsageHistory', id);
    const gate = this.planUsageHistoryGate;
    if (gate) await gate;
    if (this.planUsageHistoryRejects) {
      const e = this.planUsageHistoryRejects;
      this.planUsageHistoryRejects = null;
      throw e;
    }
    if (!this.providers.some((p) => p.id === id)) {
      throw new ApiError(404, 'Not Found', 'provider not found');
    }
    return structuredClone(this.planUsageHistories[id] ?? { windows: [] });
  }

  testProvider(id: string): Promise<ActionResult> {
    this.record('testProvider', id);
    this.recordCheck(id, this.testResult, 'test');
    return Promise.resolve(this.testResult);
  }

  /** Mirror the backend's check record (add-provider-health-signals): a Test or a
   * Sync writes the provider's status + health, which the next list returns. */
  private recordCheck(id: string, result: ActionResult, source: 'test' | 'sync'): void {
    this.providers = this.providers.map((p) =>
      p.id !== id
        ? p
        : {
            ...p,
            status: result.ok ? 'ok' : 'error',
            statusSource: source,
            statusChangedAt: NOW,
            lastErrorKind: result.ok ? null : (result.kind ?? 'unavailable'),
            lastErrorMessage: result.ok ? null : result.message,
            health: {
              state: result.ok ? 'ok' : 'error',
              kind: result.ok ? null : (result.kind ?? 'unavailable'),
              message: result.ok ? null : result.message,
              source,
              at: NOW,
            },
          },
    );
  }

  syncModels(id: string): Promise<ActionResult> {
    this.record('syncModels', id);
    const result = this.syncResult;
    this.recordCheck(id, result, 'sync');
    if (result.ok && (result.synced ?? 0) > 0 && this.models[id] === undefined) {
      this.models[id] =
        this.syncSeed === null
          ? Array.from({ length: result.synced ?? 0 }, (_v, i) =>
              fakeModel(id, i, planPriceFor(this.providers.find((p) => p.id === id))),
            )
          : this.syncSeed(id);
    }
    return Promise.resolve(result);
  }

  listModels(providerId?: string): Promise<ModelDto[]> {
    this.record('listModels', providerId);
    const snapshot =
      providerId === undefined
        ? Object.values(this.models).flat()
        : [...(this.models[providerId] ?? [])];
    return this.gate().then(() => snapshot);
  }

  /** add-live-subscription-models: when set, `removeModel` rejects with it. */
  removeModelRejects: ApiError | null = null;

  removeModel(id: string): Promise<void> {
    this.record('removeModel', id);
    if (this.removeModelRejects) return Promise.reject(this.removeModelRejects);
    for (const [pid, list] of Object.entries(this.models)) {
      const model = list.find((m) => m.id === id);
      if (!model) continue;
      // Mirrors the server: only an unlisted model can go (409 otherwise).
      if (model.unlistedSince === null) {
        return Promise.reject(new ApiError(409, 'conflict', 'the provider still lists this model'));
      }
      this.models[pid] = list.filter((m) => m.id !== id);
      for (const [tierId, entries] of Object.entries(this.tierEntries)) {
        this.tierEntries[tierId] = entries.filter((e) => e.modelId !== id);
      }
      return Promise.resolve();
    }
    return Promise.reject(new ApiError(404, 'not_found', 'not found'));
  }

  updateModelPricing(id: string, body: ModelPricingInput | ModelEffortsInput): Promise<ModelDto> {
    this.record('updateModelPricing', id, body);
    for (const [pid, list] of Object.entries(this.models)) {
      const model = list.find((m) => m.id === id);
      if (model) {
        if ('reasoningEfforts' in body) {
          // The efforts-only body: a list is the owner's setting; null drops the owner's setting
          // (the fake carries no bundled table, so the model returns to unknown).
          const next: ModelDto = { ...model };
          delete next.reasoningEfforts;
          delete next.reasoningEffortsSource;
          if (body.reasoningEfforts !== null) {
            next.reasoningEfforts = [...body.reasoningEfforts];
            next.reasoningEffortsSource = 'owner';
          }
          this.models[pid] = list.map((m) => (m.id === id ? next : m));
          return Promise.resolve(next);
        }
        const updated: ModelDto =
          'isFree' in body
            ? {
                ...model,
                isFree: true,
                inputPricePer1m: 0,
                outputPricePer1m: 0,
                effectivePrice: {
                  inputPricePer1m: 0,
                  outputPricePer1m: 0,
                  cacheReadPricePer1m: null,
                  cacheWritePricePer1m: null,
                  cacheWrite1hPricePer1m: null,
                  cacheWrite1hBasis: null,
                  isFree: true,
                  source: 'model',
                  estimated: false,
                },
              }
            : {
                ...model,
                isFree: false,
                inputPricePer1m: body.inputPricePer1m,
                outputPricePer1m: body.outputPricePer1m,
                effectivePrice: {
                  inputPricePer1m: body.inputPricePer1m,
                  outputPricePer1m: body.outputPricePer1m,
                  cacheReadPricePer1m: null,
                  cacheWritePricePer1m: null,
                  cacheWrite1hPricePer1m: null,
                  cacheWrite1hBasis: null,
                  isFree: false,
                  source: 'model',
                  estimated: false,
                },
              };
        this.models[pid] = list.map((m) => (m.id === id ? updated : m));
        return Promise.resolve(updated);
      }
    }
    return Promise.reject(new ApiError(404, 'Not Found', 'model not found'));
  }

  listTiers(): Promise<TierDto[]> {
    this.record('listTiers');
    const snapshot = [...this.tiers];
    return this.gate().then(() => snapshot);
  }

  createTier(input: CreateTierInput): Promise<TierDto> {
    this.record('createTier', input);
    const tier: TierDto = {
      id: this.nextId('tier'),
      key: input.key,
      displayName: input.displayName ?? null,
      description: input.description ?? null,
      createdAt: NOW,
      // A tier is always created `refuse`; opting in needs a chain, so it is a PATCH. It takes
      // the default per-attempt deadline, as the database gives it.
      interactiveMode: 'refuse',
      bridgeAttemptDeadlineMs: TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
      bridgeTurnTotalMs: BRIDGE_TURN_TOTAL_MS,
      bridgeCacheTtl: 'keep',
    };
    this.tiers = [...this.tiers, tier];
    this.tierEntries[tier.id] = [];
    return Promise.resolve(tier);
  }

  /** When set, `updateTier` rejects with this error and changes nothing (the server refusing an
   * opt-in: not wholly reserved, no batch API on the first entry, the default tier). */
  updateTierFailure: ApiError | null = null;
  /** The open bridged jobs a PATCH to `refuse` reports, as the server states them. */
  openBridgedJobs = 0;

  /** The server's 422 for `1h` (add-bridge-cache-policy), in its words, judged over this fake's
   * own chain: the `default` tier, no batch entry on a provider whose batch API takes a cache
   * lifetime, or such an entry whose batch price is unknown. The server reads the lever from the
   * provider's billing family; here an `anthropic_compatible` provider stands for it. */
  private cacheTtlRefusal(tier: TierDto): ApiError | null {
    const refuse = (message: string): ApiError =>
      new ApiError(422, 'Unprocessable Entity', message);
    if (tier.key === DEFAULT_TIER_KEY) {
      return refuse('the default tier cannot use the one-hour cache lifetime');
    }
    const models = Object.values(this.models).flat();
    const levered = batchReservedEntries(this.tierEntries[tier.id] ?? []).flatMap((entry) => {
      const model = models.find((m) => m.id === entry.modelId);
      const provider = this.providers.find((p) => p.id === model?.providerId);
      return model !== undefined &&
        provider?.protocol === 'anthropic_compatible' &&
        provider.kind !== 'subscription'
        ? [model]
        : [];
    });
    if (levered.length === 0) {
      return refuse(
        'the one-hour cache lifetime needs a batch entry on a provider whose batch API takes a cache lifetime (Anthropic): reserve such a model for batch first',
      );
    }
    const noBatchPrice = levered.find((m) => m.batchEffectivePrice === null);
    return noBatchPrice === undefined
      ? null
      : refuse(
          `the batch price of "${noBatchPrice.displayName ?? noBatchPrice.externalModelId}" is unknown, so its one-hour cache write cannot be priced: supply it as described in docs/batch-bridge.md under "Cache lifetime"`,
        );
  }

  updateTier(id: string, patch: UpdateTierInput): Promise<TierUpdateDto> {
    this.record('updateTier', id, patch);
    if (this.updateTierFailure) return Promise.reject(this.updateTierFailure);
    const existing = this.tiers.find((t) => t.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'Not Found', 'tier not found'));
    const refusal = deadlineRefusal(patch.bridgeAttemptDeadlineMs, existing.bridgeTurnTotalMs);
    if (refusal !== null) return Promise.reject(refusal);
    const ttlRefusal = patch.bridgeCacheTtl === '1h' ? this.cacheTtlRefusal(existing) : null;
    if (ttlRefusal !== null) return Promise.reject(ttlRefusal);
    const updated: TierDto = {
      ...existing,
      ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.interactiveMode !== undefined ? { interactiveMode: patch.interactiveMode } : {}),
      ...(patch.bridgeAttemptDeadlineMs !== undefined
        ? { bridgeAttemptDeadlineMs: patch.bridgeAttemptDeadlineMs }
        : {}),
      ...(patch.bridgeCacheTtl !== undefined ? { bridgeCacheTtl: patch.bridgeCacheTtl } : {}),
    };
    this.tiers = this.tiers.map((t) => (t.id === id ? updated : t));
    return Promise.resolve(
      patch.interactiveMode === 'refuse'
        ? { ...updated, openBridgedJobs: this.openBridgedJobs }
        : updated,
    );
  }

  deleteTier(id: string): Promise<{ deleted: boolean; openBridgedJobs: number }> {
    this.record('deleteTier', id);
    this.tiers = this.tiers.filter((t) => t.id !== id);
    const rest: Record<string, TierEntryDto[]> = {};
    for (const [k, v] of Object.entries(this.tierEntries)) if (k !== id) rest[k] = v;
    this.tierEntries = rest;
    return Promise.resolve({ deleted: true, openBridgedJobs: 0 });
  }

  listTierEntries(tierId: string): Promise<TierEntryDto[]> {
    this.record('listTierEntries', tierId);
    const snapshot = (this.tierEntries[tierId] ?? []).map((e) => ({ ...e }));
    return this.gate().then(() => snapshot);
  }

  private buildTierEntries(tierId: string, ordered: readonly TierEntryInput[]): TierEntryDto[] {
    const allModels = Object.values(this.models).flat();
    // Mirrors the server: a member that does not STATE a mode keeps the one already
    // stored for that model in this tier (add-batch-mode-routing D11), so a test can
    // observe a reservation surviving a reorder exactly as production does.
    const prior = new Map((this.tierEntries[tierId] ?? []).map((e) => [e.modelId, e.mode]));
    return ordered.map((e, position) => {
      const modelId = e.modelId;
      const m = allModels.find((x) => x.id === modelId);
      return {
        id: `entry-${tierId}-${String(position)}`,
        tierId,
        modelId,
        position,
        mode: e.mode ?? prior.get(modelId) ?? 'any',
        model: m
          ? {
              id: m.id,
              providerId: m.providerId,
              externalModelId: m.externalModelId,
              displayName: m.displayName,
            }
          : null,
      };
    });
  }

  replaceTierEntries(tierId: string, ordered: readonly TierEntryInput[]): Promise<TierEntryDto[]> {
    this.record('replaceTierEntries', tierId, ordered);
    const entries = this.buildTierEntries(tierId, ordered);
    if (!this.deferTierWrites) {
      this.tierEntries[tierId] = entries;
      return Promise.resolve(entries.map((e) => ({ ...e })));
    }
    return new Promise<TierEntryDto[]>((resolve, reject) => {
      this.tierWriteQueue.push({
        input: { tierId, modelIds: ordered.map((e) => e.modelId), ordered },
        settle: (mode) => {
          if (mode === 'resolve') {
            this.tierEntries[tierId] = entries;
            resolve(entries.map((e) => ({ ...e })));
          } else {
            reject(new ApiError(500, 'Internal', 'tier write failed'));
          }
        },
      });
    });
  }

  listRules(): Promise<RuleDto[]> {
    this.record('listRules');
    const snapshot = [...this.rules];
    return this.gate().then(() => snapshot);
  }

  createRule(input: CreateRuleInput): Promise<RuleDto> {
    this.record('createRule', input);
    const rule: RuleDto = {
      id: this.nextId('rule'),
      matchType: input.matchType,
      headerName: input.headerName ?? 'x-polyrouter-tier',
      headerValue: input.headerValue ?? null,
      workloadClass: input.workloadClass ?? null,
      target: input.target,
      priority: input.priority ?? 0,
      createdAt: NOW,
    };
    this.rules = [...this.rules, rule];
    return Promise.resolve(rule);
  }

  updateRule(id: string, patch: { target: string }): Promise<RuleDto> {
    this.record('updateRule', id, patch);
    const existing = this.rules.find((r) => r.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'NotFound', 'rule not found'));
    const next = { ...existing, target: patch.target };
    this.rules = this.rules.map((r) => (r.id === id ? next : r));
    return Promise.resolve(next);
  }

  deleteRule(id: string): Promise<{ deleted: boolean }> {
    this.record('deleteRule', id);
    this.rules = this.rules.filter((r) => r.id !== id);
    return Promise.resolve({ deleted: true });
  }

  getAutoLayers(): Promise<AutoLayers> {
    this.record('getAutoLayers');
    const snapshot = { ...this.autoLayers };
    return this.gate().then(() => snapshot);
  }

  private applyAutoLayers(input: {
    structural: boolean;
    cascade: boolean;
    semantic?: boolean;
    semanticLearning?: boolean;
    calibration?: boolean;
    sticky?: boolean;
  }): AutoLayers {
    // Mirror the server: cascade implies structural; effective = available × pref;
    // an OMITTED semantic/semanticLearning/calibration flag preserves the stored one.
    const structuralEnabled = input.structural || input.cascade || (input.sticky ?? false);
    const prior = this.autoLayers;
    this.autoLayers = {
      // The sticky fields exist only on a server that has them (add-sticky-auto-routing);
      // omission preserves the preference, and structural off clears it.
      ...(prior.stickyAvailable !== undefined
        ? {
            stickyAvailable: prior.stickyAvailable,
            stickyFlagEnabled: prior.stickyFlagEnabled ?? true,
            sticky:
              prior.stickyAvailable && structuralEnabled && (input.sticky ?? prior.sticky ?? false),
          }
        : {}),
      structuralAvailable: this.autoLayers.structuralAvailable,
      cascadeAvailable: this.autoLayers.cascadeAvailable,
      semanticAvailable: this.autoLayers.semanticAvailable,
      // The capability halves are server-side state a preference write never
      // touches — preserve them like the *Available flags (conditionally:
      // exactOptionalPropertyTypes forbids assigning an explicit undefined).
      ...(this.autoLayers.semanticFlagEnabled !== undefined
        ? { semanticFlagEnabled: this.autoLayers.semanticFlagEnabled }
        : {}),
      ...(this.autoLayers.semanticClassifierReady !== undefined
        ? { semanticClassifierReady: this.autoLayers.semanticClassifierReady }
        : {}),
      semanticLearningAvailable: this.autoLayers.semanticLearningAvailable,
      semanticWorkloadAvailable: this.autoLayers.semanticWorkloadAvailable ?? false,
      structural: this.autoLayers.structuralAvailable && structuralEnabled,
      cascade: this.autoLayers.cascadeAvailable && input.cascade,
      semantic: this.autoLayers.semanticAvailable && (input.semantic ?? this.autoLayers.semantic),
      // The workload source rides the semantic preference (no toggle of its own).
      semanticWorkload:
        (this.autoLayers.semanticWorkloadAvailable ?? false) &&
        this.autoLayers.semanticAvailable &&
        (input.semantic ?? this.autoLayers.semantic),
      semanticLearning:
        this.autoLayers.semanticLearningAvailable &&
        (input.semanticLearning ?? this.autoLayers.semanticLearning),
      calibration: {
        ...this.autoLayers.calibration,
        enabled: input.calibration ?? this.autoLayers.calibration.enabled,
      },
    };
    return { ...this.autoLayers };
  }

  calibrationRevert(): Promise<AutoLayers> {
    this.record('calibrationRevert');
    // Mirror the server: clear the pair, effective returns to instance.
    this.autoLayers = {
      ...this.autoLayers,
      calibration: {
        ...this.autoLayers.calibration,
        calibratedHigh: null,
        calibratedLow: null,
        effectiveHigh: this.autoLayers.calibration.instanceHigh,
        effectiveLow: this.autoLayers.calibration.instanceLow,
        // The AGENT list is deliberately untouched: a tenant revert stales
        // agent anchors, it does not clear agent pairs. Hygiene resolves them
        // on the next sweep, which is what the server does.
      },
    };
    return Promise.resolve({ ...this.autoLayers });
  }

  agentCalibrationRevert(agentId: string): Promise<AutoLayers> {
    this.record('agentCalibrationRevert');
    this.autoLayers = {
      ...this.autoLayers,
      calibration: {
        ...this.autoLayers.calibration,
        // ONE agent returns to inheriting. The tenant pair and every sibling
        // are untouched — the scoping this control has to get right.
        agents: this.autoLayers.calibration.agents.map((a) =>
          a.id === agentId
            ? {
                ...a,
                calibratedHigh: null,
                calibratedLow: null,
                anchorHigh: null,
                anchorLow: null,
                active: false,
                evidence: null,
              }
            : a,
        ),
      },
    };
    return Promise.resolve({ ...this.autoLayers });
  }

  semanticLearningStatus(): Promise<SemanticLearningStatus> {
    this.record('semanticLearningStatus');
    const snapshot: SemanticLearningStatus = {
      ...this.semanticLearningStatusResult,
      history: [...this.semanticLearningStatusResult.history],
    };
    return this.gate().then(() => snapshot);
  }

  semanticLearningRevert(): Promise<SemanticLearningStatus> {
    this.record('semanticLearningRevert');
    // Mirror the server: revert bumps the epoch and drops learned state —
    // source falls back to bundled, fresh counts clear.
    this.semanticLearningStatusResult = {
      ...this.semanticLearningStatusResult,
      epoch: this.semanticLearningStatusResult.epoch + 1,
      generation: 0,
      source: 'bundled',
      freshHigh: 0,
      freshLow: 0,
    };
    const snapshot: SemanticLearningStatus = {
      ...this.semanticLearningStatusResult,
      history: [...this.semanticLearningStatusResult.history],
    };
    return Promise.resolve(snapshot);
  }

  pricingStatus(): Promise<PricingStatus> {
    this.record('pricingStatus');
    return Promise.resolve({ ...this.pricingStatusResult });
  }

  pricingRefresh(): Promise<{ added: number }> {
    this.record('pricingRefresh');
    const added = this.pricingRefreshAdded;
    // Mirror the server: a completed live pull moves lastRefresh (even +0).
    this.pricingStatusResult = {
      ...this.pricingStatusResult,
      newest:
        added > 0
          ? {
              source: 'refresh',
              validFrom: '2026-07-20T00:00:00.000Z',
              appliedAt: '2026-07-20T00:00:00.000Z',
            }
          : this.pricingStatusResult.newest,
      lastRefresh: { at: '2026-07-20T00:00:00.000Z', added, skipped: added > 0 ? 2 : 0 },
    };
    return Promise.resolve({ added });
  }

  calibrationHistory(limit?: number): Promise<CalibrationEvent[]> {
    this.record('calibrationHistory', limit);
    return Promise.resolve(this.calibrationEvents.slice(0, limit ?? 20));
  }

  bodyCaptureStatus(): Promise<BodyCaptureStatus> {
    this.record('bodyCaptureStatus');
    return Promise.resolve({ ...this.bodyCaptureState, agents: [...this.bodyCaptureState.agents] });
  }

  bodyCaptureUpdate(patch: {
    mode?: 'off' | 'errors_only' | 'all';
    retentionDays?: number | null;
    keepForever?: boolean;
  }): Promise<BodyCaptureStatus> {
    this.record('bodyCaptureUpdate', patch);
    if (patch.retentionDays === null && patch.keepForever !== true) {
      return Promise.reject(
        new Error('infinite retention requires the explicit keepForever choice'),
      );
    }
    this.bodyCaptureState = {
      ...this.bodyCaptureState,
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.retentionDays !== undefined ? { retentionDays: patch.retentionDays } : {}),
    };
    return this.bodyCaptureStatus();
  }

  bodyCapturePurge(): Promise<{ purged: number }> {
    this.record('bodyCapturePurge');
    const purged = this.storedBodies.size;
    this.storedBodies.clear();
    this.bodyCaptureState = {
      ...this.bodyCaptureState,
      lastPurgeAt: '2026-07-20T00:00:00.000Z',
      lastPurgeCount: purged,
    };
    return Promise.resolve({ purged });
  }

  bodyCaptureSetOverride(agentId: string, override: 'always' | 'never' | null): Promise<void> {
    this.record('bodyCaptureSetOverride', agentId, override);
    this.bodyCaptureState = {
      ...this.bodyCaptureState,
      agents: this.bodyCaptureState.agents.map((a) => (a.id === agentId ? { ...a, override } : a)),
    };
    return Promise.resolve();
  }

  requestBodies(requestId: string): Promise<RequestBodyContent[]> {
    this.record('requestBodies', requestId);
    const stored = this.storedBodies.get(requestId);
    if (stored === undefined) return Promise.reject(new Error('no stored bodies for this request'));
    return Promise.resolve(stored.map((b) => ({ ...b })));
  }

  deleteRequestBodies(requestId: string): Promise<void> {
    this.record('deleteRequestBodies', requestId);
    this.storedBodies.delete(requestId);
    this.requestRows = this.requestRows.map((r) =>
      r.id === requestId ? { ...r, hasBodies: false } : r,
    );
    return Promise.resolve();
  }

  setAutoLayers(input: {
    structural: boolean;
    cascade: boolean;
    semantic?: boolean;
    semanticLearning?: boolean;
    calibration?: boolean;
    sticky?: boolean;
  }): Promise<AutoLayers> {
    this.record('setAutoLayers', input);
    if (!this.deferAutoLayers) return Promise.resolve(this.applyAutoLayers(input));
    return new Promise<AutoLayers>((resolve, reject) => {
      this.autoLayersQueue.push({
        input,
        settle: (mode) => {
          if (mode === 'resolve') resolve(this.applyAutoLayers(input));
          else reject(new ApiError(500, 'Internal', 'auto-layers write failed'));
        },
      });
    });
  }

  listBudgets(): Promise<BudgetDto[]> {
    this.record('listBudgets');
    const snapshot = [...this.budgets];
    return this.gate().then(() => snapshot);
  }

  progressReply: ((ids: readonly string[]) => Promise<BudgetProgressResponse>) | undefined;
  budgetProgress(ids: readonly string[]): Promise<BudgetProgressResponse> {
    this.record('budgetProgress', ids);
    if (this.progressReply) return this.progressReply(ids);
    const asOf = new Date().toISOString();
    const response: BudgetProgressResponse = {
      asOf,
      results: ids.map((id) => {
        const budget = this.budgets.find((b) => b.id === id);
        return budget ? fakeBudgetProgress(budget, asOf) : { id, availability: 'not_found' };
      }),
    };
    return this.gate().then(() => response);
  }

  createBudget(input: CreateBudgetInput): Promise<BudgetDto> {
    this.record('createBudget', input);
    if (input.scope === 'agent' && (input.agentId === undefined || input.agentId === '')) {
      return Promise.reject(
        new ApiError(422, 'Unprocessable Entity', 'an agent-scoped budget requires an agentId'),
      );
    }
    const budget: BudgetDto = {
      id: this.nextId('budget'),
      name: input.name,
      scope: input.scope,
      agentId: input.scope === 'agent' ? (input.agentId ?? null) : null,
      window: input.window,
      action: input.action,
      meteringBasis: input.meteringBasis ?? 'cash',
      amount: input.amount,
      notifyChannelIds: input.notifyChannelIds ?? [],
      enabled: input.enabled ?? true,
      createdAt: NOW,
    };
    this.budgets = [...this.budgets, budget];
    return Promise.resolve(budget);
  }

  updateBudget(id: string, patch: UpdateBudgetInput): Promise<BudgetDto> {
    this.record('updateBudget', id, patch);
    const existing = this.budgets.find((b) => b.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'Not Found', 'budget not found'));
    const scope = patch.scope ?? existing.scope;
    const agentId = patch.agentId !== undefined ? patch.agentId : existing.agentId;
    if (scope === 'agent' && (agentId === null || agentId === undefined || agentId === '')) {
      return Promise.reject(
        new ApiError(422, 'Unprocessable Entity', 'an agent-scoped budget requires an agentId'),
      );
    }
    const updated: BudgetDto = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.window !== undefined ? { window: patch.window } : {}),
      ...(patch.action !== undefined ? { action: patch.action } : {}),
      ...(patch.amount !== undefined ? { amount: patch.amount } : {}),
      ...(patch.meteringBasis !== undefined ? { meteringBasis: patch.meteringBasis } : {}),
      ...(patch.notifyChannelIds !== undefined ? { notifyChannelIds: patch.notifyChannelIds } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      scope,
      agentId: scope === 'agent' ? (agentId ?? null) : null,
    };
    this.budgets = this.budgets.map((b) => (b.id === id ? updated : b));
    return Promise.resolve(updated);
  }

  deleteBudget(id: string): Promise<{ deleted: boolean }> {
    this.record('deleteBudget', id);
    this.budgets = this.budgets.filter((b) => b.id !== id);
    return Promise.resolve({ deleted: true });
  }

  listChannels(): Promise<ChannelDto[]> {
    this.record('listChannels');
    const snapshot = [...this.channels];
    return this.gate().then(() => snapshot);
  }

  createChannel(input: CreateChannelInput): Promise<ChannelDto> {
    this.record('createChannel', input);
    const channel: ChannelDto = {
      id: this.nextId('chan'),
      name: input.name,
      kind: input.kind,
      enabled: input.enabled ?? true,
      eventsSubscribed: [...input.eventsSubscribed],
      hasConfig: true,
      lastTestAt: null,
      lastTestStatus: null,
    };
    this.channels = [...this.channels, channel];
    return Promise.resolve(channel);
  }

  updateChannel(id: string, patch: UpdateChannelInput): Promise<ChannelDto> {
    this.record('updateChannel', id, patch);
    const existing = this.channels.find((c) => c.id === id);
    if (!existing) return Promise.reject(new ApiError(404, 'Not Found', 'channel not found'));
    // Mirror the backend: changing kind requires a new config for the new kind.
    if (patch.kind !== undefined && patch.kind !== existing.kind && patch.config === undefined) {
      return Promise.reject(
        new ApiError(422, 'Unprocessable Entity', 'changing kind requires a new config'),
      );
    }
    const updated: ChannelDto = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.eventsSubscribed !== undefined
        ? { eventsSubscribed: [...patch.eventsSubscribed] }
        : {}),
      ...(patch.config !== undefined ? { hasConfig: true } : {}),
    };
    this.channels = this.channels.map((c) => (c.id === id ? updated : c));
    return Promise.resolve(updated);
  }

  deleteChannel(id: string): Promise<{ deleted: boolean }> {
    this.record('deleteChannel', id);
    this.channels = this.channels.filter((c) => c.id !== id);
    return Promise.resolve({ deleted: true });
  }

  testChannel(id: string): Promise<ChannelTestResult> {
    this.record('testChannel', id);
    const result = this.channelTestResult;
    const status = result.ok ? 'success' : `failed:${result.error ?? 'error'}`;
    this.channels = this.channels.map((c) =>
      c.id === id ? { ...c, lastTestAt: NOW, lastTestStatus: status } : c,
    );
    return Promise.resolve({ ...result });
  }

  proxyTest(agentKey: string, body: ProxyTestBody): Promise<ChatCompletion> {
    this.record('proxyTest', agentKey, body);
    if (this.proxyFailure) return Promise.reject(this.proxyFailure);
    return Promise.resolve(this.proxyResult);
  }

  summary(range: AnalyticsRangeParams): Promise<AnalyticsSummary> {
    this.record('summary', range);
    if (this.analyticsFailure) return Promise.reject(this.analyticsFailure);
    return Promise.resolve(this.summaryResult);
  }

  autoPerformance(range: AnalyticsRangeParams, bucket: TimeseriesBucket): Promise<AutoPerformance> {
    this.record('autoPerformance', range, bucket);
    if (this.analyticsFailure) return Promise.reject(this.analyticsFailure);
    return Promise.resolve(this.autoPerfResult);
  }

  timeseries(range: AnalyticsRangeParams, bucket: TimeseriesBucket): Promise<TimeseriesPoint[]> {
    this.record('timeseries', range, bucket);
    if (this.analyticsFailure) return Promise.reject(this.analyticsFailure);
    return Promise.resolve([...this.timeseriesResult]);
  }

  breakdown(
    dimension: BreakdownDimension,
    range: AnalyticsRangeParams,
    limit?: number,
    metric?: BreakdownRanking,
  ): Promise<BreakdownRow[]> {
    this.record('breakdown', dimension, range, limit, metric);
    if (this.analyticsFailure) return Promise.reject(this.analyticsFailure);
    // Ranks THEN truncates, like the server (`rankRows`, shared with the by-model read).
    return Promise.resolve(
      rankRows(this.breakdownResult[dimension] ?? [], metric).slice(0, limit ?? 10),
    );
  }

  /** add-model-stack-chart: ranks the FULL model list through the breakdown's own ranking, never the
   * card's truncated rows. Logged as `timeseriesByModel`, never `timeseries`, so the default
   * view's request count can be told from the by-model view's. Refuses a `limit` outside the
   * palette's slots as the server does (400). */
  timeseriesByModel(
    range: AnalyticsRangeParams,
    bucket: TimeseriesBucket,
    metric: ModelStackMetric,
    limit: number,
  ): Promise<ModelStackView> {
    this.record('timeseriesByModel', range, bucket, metric, limit);
    if (this.analyticsFailure) return Promise.reject(this.analyticsFailure);
    if (!Number.isInteger(limit) || limit < 1 || limit > MODEL_STACK_MAX_LIMIT)
      return Promise.reject(new ApiError(400, 'Bad Request', 'limit out of range'));
    return Promise.resolve(
      modelStackView(this.breakdownResult.model ?? [], range, bucket, metric, limit),
    );
  }

  /** Honors the frozen `cursor` + server-side `status`/`escalated`/`decisionLayers`
   * so pagination + filtering are testable. `nextCursor` is the last row's id when
   * more rows remain; the next page starts strictly after it (no dupes/skips). */
  requests(query: RequestsQuery): Promise<RequestsPage> {
    this.record('requests', query);
    if (this.analyticsFailure) return Promise.reject(this.analyticsFailure);
    let rows = this.requestRows;
    if (query.status !== undefined) rows = rows.filter((r) => r.status === query.status);
    if (query.escalated !== undefined) rows = rows.filter((r) => r.escalated === query.escalated);
    if (query.decisionLayers !== undefined) {
      const layers = query.decisionLayers;
      rows = rows.filter((r) => layers.includes(r.decisionLayer));
    }
    // add-batch-inference: the two server-side partitions. `batchId` is the band's
    // targeted existence read, so a fake that ignored it would hand off every job.
    if (query.mode === 'batch') rows = rows.filter((r) => r.batchId !== null);
    if (query.mode === 'sync') rows = rows.filter((r) => r.batchId === null);
    if (query.batchId !== undefined) {
      const id = query.batchId;
      rows = rows.filter((r) => r.batchId === id);
    }
    // add-agent-request-attribution: the server matches the RECORDED `agent_id`.
    // Modelled here so a test asserting a filtered list is not merely asserting
    // that the parameter was sent.
    if (query.agentId !== undefined) {
      const agentId = query.agentId;
      rows = rows.filter((r) => r.agentId === agentId);
    }
    const startIdx =
      query.cursor !== undefined ? rows.findIndex((r) => r.id === query.cursor) + 1 : 0;
    const limit = query.limit ?? 50;
    const page = rows.slice(startIdx, startIdx + limit);
    const last = page[page.length - 1];
    const nextCursor = startIdx + limit < rows.length && last !== undefined ? last.id : null;
    return Promise.resolve({ rows: page, nextCursor });
  }

  inflight(): Promise<InflightSnapshot> {
    this.record('inflight');
    return Promise.resolve(this.inflightResult);
  }

  /** add-batch-inference: the owner's batch jobs. `batchesFailure` degrades the
   * read so the band's retain-on-degraded rule is testable. Like the server it applies
   * `active` and `origin` first and the page limit after, so a matching job beyond the
   * newest rows is still returned (add-bridge-dashboard). */
  batches(query: BatchesQuery = {}): Promise<BatchJobsPage> {
    this.record('batches', query);
    if (this.batchesFailure) return Promise.reject(this.batchesFailure);
    const origin = query.origin === 'all' ? undefined : query.origin;
    const rows = this.batchJobs
      .filter((b) => query.active !== true || !b.terminal)
      .filter((b) => origin === undefined || b.origin === origin);
    return Promise.resolve({ rows: rows.slice(0, query.limit ?? rows.length), nextCursor: null });
  }

  /** add-bridge-dashboard: the held read. `bridgeHeldFailure` degrades it, and `gateReads`
   * holds the answer taken at call time until `openGate()`. */
  bridgeHeld(): Promise<BridgeHeldView> {
    this.record('bridgeHeld');
    const answer = this.bridgeHeldResult;
    const failure = this.bridgeHeldFailure;
    return this.gate().then(() => {
      if (failure) throw failure;
      return answer;
    });
  }

  /** add-bridge-dashboard: the range read, with the same two seams. */
  bridgeSummary(range: AnalyticsRangeParams): Promise<BridgeSummaryView> {
    this.record('bridgeSummary', range);
    const answer = { ...this.bridgeSummaryResult, range: { from: range.from, to: range.to } };
    const failure = this.bridgeSummaryFailure;
    return this.gate().then(() => {
      if (failure) throw failure;
      return answer;
    });
  }

  cancelBatch(id: string): Promise<BatchJobDto> {
    this.record('cancelBatch', id);
    const row = this.batchJobs.find((b) => b.id === id);
    if (row === undefined) return Promise.reject(new Error('batch not found'));
    const next = { ...row, status: 'cancelling' };
    this.batchJobs = this.batchJobs.map((b) => (b.id === id ? next : b));
    return Promise.resolve(next);
  }
}
