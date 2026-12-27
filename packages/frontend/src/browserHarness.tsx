/** Browser-test fixture seam (phase1-responsive-dashboard-layout, task 8.2).
 *
 * Mounts the REAL `App` against the existing `FakeApiClient`, so the responsive browser
 * suite needs no Postgres, no Redis and no running backend — and, more importantly, gets
 * byte-identical data on every run. A suite that asserts layout cannot tolerate rows that
 * change between runs.
 *
 * Deliberately NOT part of the shipped app: this module is referenced only by
 * `browser-harness.html`, which the production build excludes (see `vite.config.ts`).
 *
 * Content is adversarial on purpose (task 8.3). Overflow is the whole subject of this
 * change, so the fixture carries the longest realistic values a self-hoster would see —
 * a 26-character model id, a 50-character enterprise email, a long provider label —
 * rather than the short placeholders that would make every assertion pass trivially.
 */
// MUST STAY FIRST — see the note in `index.tsx`. The harness pulls in the same eager
// `App → Overview → Chart → uplot` chain, so it has the same failure and needs the same guard.
import './localeGuard';
import { render } from 'solid-js/web';
import { App } from './App';
import { createAppStore } from './state/appState';
import { AppProvider } from './state/context';
import {
  breakdownWithModels,
  DEFAULT_AUTO_PERF,
  DEFAULT_CALIBRATION,
  FakeApiClient,
  SIX_MODELS,
  UNRECORDED_HEALTH,
} from './test/fakeClient';
import { fakeBudgetProgress } from './test/budgetProgressFixture';
import { BRIDGE_WAIT_MIN_SAMPLES } from '@polyrouter/shared';
import type {
  AdminInviteDto,
  AgentDto,
  AutoPerformance,
  BatchJobDto,
  BudgetDto,
  RequestRow,
  WorkloadMix,
} from './data/api';
import './styles.css';

const params = new URLSearchParams(globalThis.location.search);
const role = params.get('role') === 'member' ? 'member' : 'admin';

// Workload-mix fixture variants (fix-workload-mix-phone-overflow), opt-in via
// `?workload=…` so the DEFAULT harness stays byte-identical for every other
// browser suite. The default fixture already reproduces the shipped 320px
// overflow; these two variants exercise the row states the default never
// carries, so the narrow-width geometry checks cover the whole contract.
//
// `boundary` covers, in one range: a positive routed count, a null-spend row
// (the bare word `unknown`, no dash), a free row (`$0.0000` with no qualifier), an
// ordinary priced row,
// a partial-pricing row (`N unknown`), and a request-zero attempt-only class
// (`0%`). Requests sum to `evaluated` so the shares read 100%.
const BOUNDARY_WORKLOAD_MIX: WorkloadMix = {
  evaluated: 20,
  unclassified: 0,
  since: '2026-07-12T00:00:00.000Z',
  revisions: [{ revision: 'structural/v1/c1/boundary01', requests: 20 }],
  classes: [
    // ordinary priced + positive routed count
    {
      class: 'code',
      requests: 10,
      unpricedRequests: 0,
      unpricedAttempts: 0,
      spendUsd: 12.34,
      routed: 7,
    },
    // null spend → the bare word "unknown", with no dash (adopt-figure-states 4.2).
    // Producer-reachable: the aggregation only reports `spendUsd: null` when NOTHING is
    // costable, i.e. every request is of unknown cost (workload-mix.ts: costable = requests -
    // unpricedRequests > 0 || …), so all 5 requests must be unknown. The numeric
    // qualifier is suppressed when spend is null, so this renders exactly "unknown".
    // (The wire fields keep the name `unpriced…`; only the painted word moved, D5.)
    {
      class: 'vision',
      requests: 5,
      unpricedRequests: 5,
      unpricedAttempts: 0,
      spendUsd: null,
      routed: 0,
    },
    // priced but partially unknown → "1 unknown" qualifier beside the figure
    {
      class: 'structured',
      requests: 3,
      unpricedRequests: 1,
      unpricedAttempts: 0,
      spendUsd: 9.99,
      routed: 2,
    },
    // free (a no-charge model) → "$0.0000" with NO qualifier, never "unknown"
    {
      class: 'none',
      requests: 2,
      unpricedRequests: 0,
      unpricedAttempts: 0,
      spendUsd: 0,
      routed: 0,
    },
    // request-zero class reachable only through attempt spend → 0% share
    {
      class: 'writing',
      requests: 0,
      unpricedRequests: 0,
      unpricedAttempts: 1,
      spendUsd: 3.21,
      routed: 0,
    },
  ],
};

// `attempt-only` is the non-empty `evaluated === 0` path: no classified parent
// rows, but a class carrying attempt spend — the block renders the row + the
// attempt-only note, NOT the empty affordance.
const ATTEMPT_ONLY_WORKLOAD_MIX: WorkloadMix = {
  evaluated: 0,
  unclassified: 0,
  since: '2026-07-12T00:00:00.000Z',
  revisions: [],
  classes: [
    {
      class: 'code',
      requests: 0,
      unpricedRequests: 0,
      unpricedAttempts: 0,
      spendUsd: 4.56,
      routed: 0,
    },
  ],
};

function workloadAutoPerf(): AutoPerformance | undefined {
  const which = params.get('workload');
  // `exits.workload` is Σ classes[].routed (7 code + 2 structured), taken from the
  // confident-band exit so the five still sum to `evaluated`.
  if (which === 'boundary')
    return {
      ...DEFAULT_AUTO_PERF,
      exits: { workload: 9, structural: 13, semantic: 5, cascade: 10, default: 3 },
      workloadMix: BOUNDARY_WORKLOAD_MIX,
    };
  // Every class routes 0, so the default fixture's exits already hold.
  if (which === 'attempt-only')
    return { ...DEFAULT_AUTO_PERF, workloadMix: ATTEMPT_ONLY_WORKLOAD_MIX };
  return undefined;
}

// Pipeline-state fixtures (adopt-figure-states task 4.3, design Risk "Wider strings in fixed
// tracks"), opt-in via `?auto=…` so the default harness stays byte-identical for every other
// suite. `zero` is a range with no evaluated requests: the `No requests` notice, and every
// stage share reading the words `not applicable`, which are wider than the share track.
// `legacy` is an older server that sends no stage breakdown: the `Unavailable` notice, and no
// per-stage figure on stages 2–6.
function pipelineAutoPerf(): AutoPerformance | undefined {
  const which = params.get('auto');
  if (which === 'zero')
    return {
      ...DEFAULT_AUTO_PERF,
      evaluated: 0,
      bands: {
        high: { requests: 0, declared: 0, unroutable: 0 },
        low: { requests: 0, declared: 0, unroutable: 0 },
        ambiguous: { requests: 0 },
      },
      cascade: {
        requests: 0,
        qualityPassed: 0,
        qualityUnknown: 0,
        failedOrCancelled: 0,
        escalated: 0,
      },
      semantic: {
        evaluated: 0,
        routed: { high: 0, low: 0 },
        outcomes: { success: 0, fallback: 0, error: 0, cancelled: 0 },
        source: { bundled: 0, learned: 0 },
      },
      fallthrough: 0,
      exits: { workload: 0, structural: 0, semantic: 0, cascade: 0, default: 0 },
      series: [],
      savings: null,
      signalQuality: [],
      workloadMix: { evaluated: 0, unclassified: 0, since: null, revisions: [], classes: [] },
    };
  if (which === 'legacy') {
    const legacy: AutoPerformance = { ...DEFAULT_AUTO_PERF };
    delete legacy.exits;
    return legacy;
  }
  return undefined;
}

const LONG_MODEL = 'claude-sonnet-4-5-20250929';
const LONG_PROVIDER = 'anthropic-production-eu-west-1';
const LONG_EMAIL = 'alexandra.hartmann@enterprise-customer.example.com';

const AGENTS: AgentDto[] = [
  {
    bridgeReady: false,
    modelListing: 'all',
    maxRequestsPerMinute: null,
    maxConcurrent: null,
    silentAfterMinutes: null,
    defaultTierKey: null,
    id: 'a1',
    name: 'claude-code-production-worker',
    harness: 'claude-code',
    prefix: 'poly_a1b2c3d4',
    lastUsedAt: '2026-08-06T11:58:00.000Z',
    createdAt: '2026-08-01T09:00:00.000Z',
  },
  {
    bridgeReady: false,
    modelListing: 'all',
    maxRequestsPerMinute: 30,
    maxConcurrent: 2,
    // Not one of the control's presets, so the read-only custom option is drawn.
    silentAfterMinutes: 90,
    // add-agent-default-tier: a pin whose tier is gone, so the missing state is drawn.
    defaultTierKey: 'overnight-summaries-retired',
    id: 'a2',
    name: 'nightly-batch',
    harness: 'custom',
    prefix: 'poly_e5f6g7h8',
    lastUsedAt: null,
    createdAt: '2026-08-02T09:00:00.000Z',
  },
];

const ADMIN_USERS = [
  {
    id: 'u1',
    email: LONG_EMAIL,
    name: 'Alexandra Hartmann',
    role: 'admin',
    disabled: false,
    createdAt: '2026-08-01T09:00:00.000Z',
  },
  {
    id: 'u2',
    email: 'sam@example.com',
    name: 'Sam',
    role: 'member',
    disabled: true,
    createdAt: '2026-08-03T09:00:00.000Z',
  },
];

const INVITES: AdminInviteDto[] = [
  {
    id: 'i1',
    email: LONG_EMAIL,
    tokenPrefix: 'poly_inv_9f3a2b',
    createdAt: '2026-08-05T09:00:00.000Z',
    expiresAt: '2026-08-12T09:00:00.000Z',
    consumedAt: null,
  },
];

// A populated default tier, so the Routing page renders real chain rows
// (phase3-touch-reorder). The fake defaults to an EMPTY chain, which meant the row that
// carries the reorder controls did not exist in the browser fixture at all — a suite
// asserting it would have found nothing and passed.
//
// Three entries, not one: the reorder boundaries (first, last) and the middle behave
// differently, and a single-entry chain exercises none of them.
//
// OPT-IN via `?chain=1`, not the default. Populating the chain makes the Routing page
// ~96px taller, which moves everything below it — enough to invalidate the picker's pinned
// desktop geometry and to push the auto-layer switch out of reach of a hit test. Those
// suites are asserting other things entirely, so the fixture this change needs is scoped
// to the suite that needs it rather than perturbing them.
// FOUR entries, and deliberately NOT uniform: the columns can only be shown to be
// shared if the rows differ in what would otherwise size them
// (fix-batch-capability-and-chain-alignment). One row carries no reservation control
// (so its cell is the empty placeholder), one model id is long enough to wrap, and the
// price label differs in width on every row — under a per-ROW grid each of those sizes
// its own tracks and the trailing cells land at four different positions, which is the
// defect these fixtures exist to expose.
const TIER_ENTRIES = [
  'claude-sonnet-4-5-20250929',
  'gpt-5-mini-2025-08-07',
  'llama-3.3-70b',
  'deepseek-ai/deepseek-v4-0324-instruct-experimental-longcontext-preview-20260401',
].map((externalModelId, i) => ({
  id: `te-${String(i)}`,
  tierId: 'tier-default',
  modelId: `m-${String(i)}`,
  position: i,
  // The middle entry is RESERVED for batch (add-batch-mode-routing), so the
  // browser suite measures a chain that actually carries the reservation control
  // and its warning states rather than a uniform row.
  mode: i === 1 ? ('batch' as const) : ('any' as const),
  model: {
    id: `m-${String(i)}`,
    providerId: 'p1',
    externalModelId,
    displayName: null,
  },
}));

// A WHOLLY reserved default tier (clarify-batch-reserved-tier-refusal task 6.5), opt-in via
// `?chain=batch` so every other suite keeps the mixed chain above. The same four entries,
// every one held for batch, in reverse order, so the fixture's longest model is first. The
// statement ("Batches ... use {first reserved label} only") and every later row's "Not used"
// note name the lowest-position reserved entry, so whatever that entry is called is the
// longest token the new text carries.
//
// That entry's id is given NO break opportunity (underscores, no hyphen or slash): a
// hyphenated id wraps at its hyphens whatever the stylesheet says, so it could never show
// that `overflow-wrap: anywhere` is doing any work. A tenant-chosen id or tier key without
// hyphens is the case that rule exists for. No rule is fixtured, so the seeded `default`
// tier is the fall-through and the caution shows.
const batchOnlyChain = params.get('chain') === 'batch';
const UNBROKEN_MODEL_ID = 'claude_sonnet_4_5_20250929_enterprise_long_context_preview_edition';
const BATCH_ONLY_ENTRIES = [...TIER_ENTRIES].reverse().map((e, i) => ({
  ...e,
  position: i,
  mode: 'batch' as const,
  model: i === 0 ? { ...e.model, externalModelId: UNBROKEN_MODEL_ID } : e.model,
}));

// Batch jobs (add-batch-inference, task 7.3). Ten columns is the widest table in the
// app, so the batches fixture carries the worst case for EVERY one of them at once: the
// long model id and provider label that already drive requests-table overflow, plus the
// three cells that are wider than their header — a stacked ceiling with its "reserved,
// not spent" caption, a progress column carrying a count AND a status note, and a
// retention cell that falls back to the full "retention unknown" sentence.
//
// Four rows, because the row STATES render differently: one active (bar, ceiling,
// Cancel), one reconciling (the note under the count), one terminal (settled cost, a
// retention date, no action), and one lost submission (the "nothing charged" note).
const BATCH_JOBS: BatchJobDto[] = [
  {
    origin: 'api',
    upstreamIdWithheld: false,
    claimOpen: false,
    deliveredAt: null,
    id: 'bj-active',
    upstreamBatchId: 'batch_01HZX9K2QRSTUVWXYZ0123456',
    status: 'in_progress',
    terminal: false,
    endpoint: '/v1/chat/completions',
    agentId: 'a2',
    providerId: 'p1',
    providerLabel: LONG_PROVIDER,
    modelId: 'm-0',
    modelLabel: LONG_MODEL,
    tierAssigned: 'nightly-reprocessing',
    counts: { total: 12_500, completed: 4_318, failed: 12 },
    submittedAt: '2026-08-06T02:14:00.000Z',
    updatedAt: '2026-08-06T11:58:00.000Z',
    terminalAt: null,
    reservedCeilingMicros: 184_250_000,
    settledCostMicros: null,
    costEstimated: false,
    resultsExpireAt: null,
    errorKind: null,
  },
  {
    origin: 'api',
    upstreamIdWithheld: false,
    claimOpen: false,
    deliveredAt: null,
    id: 'bj-reconciling',
    upstreamBatchId: null,
    status: 'submission_unknown',
    terminal: false,
    endpoint: '/v1/messages',
    agentId: 'a2',
    providerId: 'p1',
    providerLabel: LONG_PROVIDER,
    modelId: 'm-1',
    modelLabel: LONG_MODEL,
    tierAssigned: null,
    counts: { total: 800, completed: 0, failed: 0 },
    submittedAt: '2026-08-06T11:52:00.000Z',
    updatedAt: '2026-08-06T11:58:00.000Z',
    terminalAt: null,
    reservedCeilingMicros: 9_600_000,
    settledCostMicros: null,
    costEstimated: false,
    resultsExpireAt: null,
    errorKind: null,
  },
  {
    origin: 'api',
    upstreamIdWithheld: false,
    claimOpen: false,
    deliveredAt: null,
    id: 'bj-done',
    upstreamBatchId: 'msgbatch_01HZX9K2QRSTUVWXYZ0123456',
    status: 'completed',
    terminal: true,
    endpoint: '/v1/chat/completions',
    agentId: 'a1',
    providerId: 'p1',
    providerLabel: LONG_PROVIDER,
    modelId: 'm-0',
    modelLabel: LONG_MODEL,
    tierAssigned: 'nightly-reprocessing',
    counts: { total: 12_500, completed: 12_461, failed: 39 },
    submittedAt: '2026-08-05T02:14:00.000Z',
    updatedAt: '2026-08-05T09:41:00.000Z',
    terminalAt: '2026-08-05T09:41:00.000Z',
    reservedCeilingMicros: null,
    settledCostMicros: 172_913_400,
    costEstimated: false,
    resultsExpireAt: '2026-09-03T09:41:00.000Z',
    errorKind: null,
  },
  {
    origin: 'api',
    upstreamIdWithheld: false,
    claimOpen: false,
    deliveredAt: null,
    id: 'bj-lost',
    upstreamBatchId: null,
    status: 'failed',
    terminal: true,
    endpoint: '/v1/chat/completions',
    agentId: 'a2',
    providerId: 'p1',
    providerLabel: LONG_PROVIDER,
    modelId: 'm-2',
    modelLabel: 'llama-3.3-70b-instruct-turbo',
    tierAssigned: null,
    counts: { total: 400, completed: 0, failed: 0 },
    submittedAt: '2026-08-04T22:03:00.000Z',
    updatedAt: '2026-08-04T22:08:00.000Z',
    terminalAt: '2026-08-04T22:08:00.000Z',
    reservedCeilingMicros: null,
    settledCostMicros: 0,
    costEstimated: false,
    resultsExpireAt: null,
    errorKind: 'submit_lost',
  },
];

// Batch figure-state fixture (adopt-figure-states task 5.3, design Risk "Wider strings in
// fixed tracks"), opt-in via `?batches=states` so the default harness stays byte-identical for
// every other suite. It heads the list with the two Cost-cell states the vocabulary adds: an
// active job's `≤ $3.00` ceiling above `reserved, not spent`, and a terminal job whose settled
// cost is null, which reads `unknown`. Both carry the long model id and provider label.
const BATCH_STATE_JOBS: BatchJobDto[] = [
  {
    ...BATCH_JOBS[0]!,
    id: 'bj-ceiling',
    upstreamBatchId: 'batch_01HZX9K2QRSTUVWXYZ0CEILING',
    reservedCeilingMicros: 3_000_000,
  },
  {
    ...BATCH_JOBS[2]!,
    id: 'bj-unknown',
    upstreamBatchId: 'msgbatch_01HZX9K2QRSTUVWXYZ0UNKNOWN0',
    settledCostMicros: null,
  },
];

// Batch-bridge fixture (add-batch-bridge task 14.6), opt-in via `?bridge=1` so the default harness
// stays byte-identical for every other suite. Two bridged jobs head the Batches list, each with the
// long model id and provider label: one whose agent is still held (`claimOpen`), and one whose
// agent is not and whose provider match is unverified (the withheld id), so the cancel
// confirmation's longest wording is measured beside its shortest. The Routing page carries four
// bridge states (see the block that follows the targets fixture).
const BRIDGE_JOBS: BatchJobDto[] = [
  {
    ...BATCH_JOBS[0]!,
    origin: 'bridge',
    claimOpen: true,
    id: 'bj-bridged-held',
    upstreamBatchId: 'batch_01HZX9K2QRSTUVWXYZ0BRIDGED',
    counts: { total: 1, completed: 0, failed: 0 },
    tierAssigned: 'nightly-reprocessing-batch-queue',
  },
  {
    ...BATCH_JOBS[0]!,
    origin: 'bridge',
    claimOpen: false,
    upstreamIdWithheld: true,
    id: 'bj-bridged-released',
    upstreamBatchId: null,
    counts: { total: 1, completed: 0, failed: 0 },
    tierAssigned: 'nightly-reprocessing-batch-queue',
  },
];

/** The chain fixture's models, so the reservation control has a capability to read
 * (add-batch-mode-routing task 5.5). Without these the entries reference ids absent
 * from the catalog and the control renders only where a reservation is already
 * stored — a real state, but not the one the geometry checks need to measure. */
const CHAIN_PRICES = [
  {
    inputPricePer1m: 3,
    outputPricePer1m: 15,
    cacheReadPricePer1m: null,
    cacheWritePricePer1m: null,
    cacheWrite1hPricePer1m: null,
    cacheWrite1hBasis: null,
    isFree: false,
    source: 'bundled',
    estimated: false,
  },
  {
    inputPricePer1m: 0,
    outputPricePer1m: 0,
    cacheReadPricePer1m: null,
    cacheWritePricePer1m: null,
    cacheWrite1hPricePer1m: null,
    cacheWrite1hBasis: null,
    isFree: true,
    source: 'local',
    estimated: false,
  },
  {
    inputPricePer1m: 0.3,
    outputPricePer1m: 1.1,
    cacheReadPricePer1m: null,
    cacheWritePricePer1m: null,
    cacheWrite1hPricePer1m: null,
    cacheWrite1hBasis: null,
    isFree: false,
    source: 'listed',
    estimated: true,
  },
  null,
] as const;
const CHAIN_MODELS = TIER_ENTRIES.map((e, i) => ({
  id: e.modelId,
  providerId: 'p1',
  // The `?chain=batch` fixture renames the last model (see BATCH_ONLY_ENTRIES), and the
  // catalog must agree with the entry that embeds it.
  externalModelId:
    batchOnlyChain && e.modelId === 'm-3' ? UNBROKEN_MODEL_ID : e.model.externalModelId,
  displayName: null,
  // contextWindow omitted: absent = unknown (honest-model-capabilities)
  supportsTools: false,
  supportsVision: false,
  supportsReasoning: false,
  isFree: false,
  inputPricePer1m: 1,
  outputPricePer1m: 2,
  // Four price labels of four different widths ("$3.0000 / $15.0000 per 1M", "free",
  // an ` · est.`-tagged pair, and "unknown"), so a price column that is not shared
  // is measurably not shared.
  effectivePrice: CHAIN_PRICES[i] ?? null,
  listedPrice: null,
  variant: null,
  baseExternalModelId: null,
  // The THIRD row's provider offers no batch tier for it, so that row renders the empty
  // reservation cell rather than the control — the case a grid declared per row gets
  // wrong, because an absent cell there is a zero-width track and every cell after it
  // shifts left.
  batchCapable: i !== 2,
  batchEffectivePrice: null,
  lastSyncedAt: null,
  unlistedSince: null,
}));

// `?bodies=1` (compact-settings-layout): capture on, with enough agents for the override
// grid to have more than one row and column to measure. Opt-in, so the default Settings
// baseline (one agent, capture off) is untouched.
const BODY_CAPTURE_AGENTS = [
  'Eigent',
  'Warp',
  'Zed',
  'BrowserOS',
  'markus',
  'Lobechat',
  'Cline',
  'Aider',
].map((name, i) => ({ id: `bc-agent-${String(i)}`, name, override: null }));
const bodyCaptureStatus =
  params.get('bodies') === '1'
    ? {
        mode: 'all' as const,
        retentionDays: 30,
        droppedCount: 0,
        lastPurgeAt: null,
        lastPurgeCount: 0,
        available: true,
        agents: BODY_CAPTURE_AGENTS,
      }
    : undefined;

// Semantic-layer fixture (split-auto-routing-readout-setup, task 3.3), opt-in via
// `?semantic=1` so the default harness stays byte-identical for every other suite. The
// default fake has Layer 2 unavailable, so the Semantic learning drawer — gated on the
// semantic layer being EFFECTIVE — could never open; this makes it effective, with a
// learned state that offers the revert confirmation.
const semanticFixture =
  params.get('semantic') === '1'
    ? {
        autoLayers: {
          structural: true,
          cascade: true,
          structuralAvailable: true,
          cascadeAvailable: true,
          semantic: true,
          semanticAvailable: true,
          semanticLearning: true,
          semanticLearningAvailable: true,
          sticky: false,
          stickyAvailable: true,
          stickyFlagEnabled: true,
          calibration: DEFAULT_CALIBRATION,
        },
        semanticLearningStatus: {
          enabled: true,
          available: true,
          epoch: 1,
          generation: 2,
          source: 'learned' as const,
          freshHigh: 5,
          freshLow: 12,
          lastAppliedAt: '2026-07-03T00:00:00.000Z',
          history: [],
        },
      }
    : {};

const autoPerf = workloadAutoPerf() ?? pipelineAutoPerf();
const client = new FakeApiClient({
  ...semanticFixture,
  agents: AGENTS,
  adminUsers: ADMIN_USERS,
  adminInvites: INVITES,
  batchJobs: [
    ...(params.get('bridge') === '1' ? BRIDGE_JOBS : []),
    ...(params.get('batches') === 'states' ? [...BATCH_STATE_JOBS, ...BATCH_JOBS] : BATCH_JOBS),
  ],
  ...(params.get('chain') === '1' || batchOnlyChain
    ? {
        tierEntries: { 'tier-default': batchOnlyChain ? BATCH_ONLY_ENTRIES : TIER_ENTRIES },
        models: { p1: CHAIN_MODELS },
      }
    : {}),
  // The `?chain=batch` tier carries a display name whose longest word cannot shrink, so at
  // the narrowest width the tier name, that name and the "Batch only" chip together are wider
  // than the header's own line and the chip has to wrap beneath them.
  ...(batchOnlyChain
    ? {
        tiers: [
          {
            id: 'tier-default',
            key: 'default',
            displayName: 'Nightly reprocessing',
            description: null,
            createdAt: '2026-08-01T09:00:00.000Z',
            interactiveMode: 'refuse' as const,
            bridgeAttemptDeadlineMs: 10_800_000,
            bridgeTurnTotalMs: 86_400_000,
            bridgeCacheTtl: 'keep' as const,
          },
        ],
      }
    : {}),
  ...(autoPerf ? { autoPerf } : {}),
  ...(bodyCaptureStatus ? { bodyCaptureStatus } : {}),
});
// Budget-progress fixtures are opt-in; the existing layout baselines retain their data.
if (params.has('budget')) {
  const base: BudgetDto = {
    id: 'budget-progress-1',
    name: 'Daily cap for Lobechat — production research and document processing',
    scope: 'agent',
    agentId: AGENTS[0]!.id,
    amount: 25,
    window: 'day',
    action: 'block',
    meteringBasis: 'cash',
    enabled: true,
    notifyChannelIds: [],
    createdAt: '2026-10-08T00:00:00.000Z',
  };
  client.budgets = [
    base,
    {
      ...base,
      id: 'budget-progress-2',
      name: 'Monthly subscription value',
      scope: 'global',
      agentId: null,
      window: 'month',
      meteringBasis: 'notional',
      action: 'alert',
      amount: 100,
    },
    {
      ...base,
      id: 'budget-progress-3',
      name: 'Disabled budget with recorded overage',
      enabled: false,
    },
    {
      ...base,
      id: 'budget-progress-4',
      name: 'Tiny threshold with missing and estimated usage',
      amount: 0.0000001,
    },
    { ...base, id: 'budget-progress-5', name: 'Weekly budget with no activity', window: 'week' },
  ];
  client.progressReply = (ids) => {
    if (params.get('budget') === 'unavailable')
      return Promise.reject(new Error('progress unavailable'));
    const asOf = '2026-10-08T12:00:00.000Z';
    return Promise.resolve({
      asOf,
      results: ids.map((id) => {
        const b = client.budgets.find((row) => row.id === id);
        if (!b) return { id, availability: 'not_found' as const };
        const spent =
          id === 'budget-progress-5'
            ? 0
            : id === 'budget-progress-3'
              ? 26500000
              : id === 'budget-progress-4'
                ? 1
                : 12400000;
        const result = fakeBudgetProgress(b, asOf, spent, id === 'budget-progress-1' ? 3000000 : 0);
        if (id === 'budget-progress-4')
          result.provenance = {
            meteredRows: 4,
            unpricedRows: 1,
            unknownSpendMicros: 1,
            usageEstimated: true,
            priceEstimated: true,
          };
        if (spent > 1) {
          const start = Date.parse(result.period.start),
            end = Date.parse(asOf);
          result.points = [0, 0.2, 0.4, 0.6, 0.8, 1].map((fraction, i) => ({
            at: new Date(start + (end - start) * fraction).toISOString(),
            spentMicros: Math.round(spent * [0, 0.1, 0.15, 0.65, 0.8, 1][i]!),
          }));
        }
        return result;
      }),
    });
  };
}
if (client.session) client.session = { ...client.session, role, email: LONG_EMAIL };
// Keep the fake's own well-formed rows and lengthen only what drives overflow: a long
// model id and provider label are the realistic worst case for the requests table.
client.requestRows = client.requestRows.map((r) => ({
  ...r,
  modelLabel: LONG_MODEL,
  providerLabel: LONG_PROVIDER,
}));

// Tier-path fixture (add-tier-path-prefix), opt-in via `?path=1`: the newest row is a tier
// pinned by the base URL, so it records the `path` layer and no matched header.
if (params.get('path') === '1') {
  client.requestRows = client.requestRows.map((r, i) =>
    i === 0
      ? {
          ...r,
          decisionLayer: 'path',
          routingReason: 'tier path: default',
          tierAssigned: 'default',
          escalated: false,
          routingHeaderName: null,
          routingHeaderValue: null,
          clientTag: null,
        }
      : r,
  );
}

// Held-row fixture (add-sticky-auto-routing), opt-in via `?held=1`: the newest row is a turn a
// sticky hold routed, so it records the `sticky` layer and no classifier verdict. `?held=off`
// instead draws the Routing page's sticky switch as unavailable (the instance kill switch).
if (params.get('held') === '1') {
  client.requestRows = client.requestRows.map((r, i) =>
    i === 0
      ? {
          ...r,
          decisionLayer: 'sticky',
          routingReason: 'sticky: held tier:heavy (set by structural)',
          tierAssigned: 'heavy',
          escalated: false,
          escalationSource: null,
          qualitySignal: null,
          routingHeaderName: null,
          routingHeaderValue: null,
          clientTag: null,
          semanticBand: null,
          semanticSource: null,
          workloadClass: null,
          workloadSource: null,
        }
      : r,
  );
}
if (params.get('held') === 'off') {
  client.autoLayers = {
    ...client.autoLayers,
    sticky: false,
    stickyAvailable: false,
    stickyFlagEnabled: false,
  };
}

// Not-billed fixture (zero-cost-unbilled-errors), opt-in via `?unbilled=1` so the default
// harness stays byte-identical for every other suite. `$0 · not billed` is wider than the
// 0.6fr cost track, so a layout suite needs a row that actually carries it: every error
// row becomes a request no provider ran (cost 0, `billed = false`, estimated tokens kept),
// and the summary reports them so the Costs caption renders.
if (params.get('unbilled') === '1') {
  client.requestRows = client.requestRows.map((r) =>
    r.status === 'error'
      ? { ...r, billed: false, cost: 0, attemptCostMicros: 0, usageEstimated: true }
      : r,
  );
  client.summaryResult = { ...client.summaryResult, notBilledRequests: 6 };
}

// Figure-state fixture (adopt-figure-states task 2.2, design Risks 1 and 2), opt-in via
// `?requests=states` so the default harness stays byte-identical for every other suite. One
// row per cost-cell state the vocabulary adds (the bare word `included` among them), each wider
// than the old `$0.0000` in the 0.7fr cost track, plus the usage-estimated row whose
// `· est. usage` marker may wrap the tokens cell onto a second line (at adversarial counts,
// `912.3k↑ 45.7k↓ · est. usage`). They are the newest rows, so they head the list, and carry the
// long model id and provider label.
if (params.get('requests') === 'states') {
  const head = client.requestRows[0]!;
  const at = (n: number): string => new Date(Date.parse(head.createdAt) + n * 1000).toISOString();
  const row = (id: string, n: number, over: Partial<RequestRow>): RequestRow => ({
    ...head,
    id,
    createdAt: at(n),
    status: 'success',
    billed: true,
    attemptCostMicros: 0,
    usageEstimated: false,
    priceEstimated: false,
    priceSource: 'bundled',
    inputPriceSnapshot: 3,
    outputPriceSnapshot: 15,
    cost: 0.0123,
    ...over,
  });
  const free = { cost: 0, inputPriceSnapshot: 0, outputPriceSnapshot: 0 };
  client.requestRows = [
    // `· est. usage` on the tokens cell, at counts that fill the track.
    row('state-usage', 7, { usageEstimated: true, inputTokens: 912_345, outputTokens: 45_678 }),
    row('state-free', 6, free), // `$0 free`
    // `$0 free · est.`, the widest priced state; usage estimated too, so both axes at once.
    row('state-free-est', 5, {
      ...free,
      priceSource: 'listed',
      priceEstimated: true,
      usageEstimated: true,
      inputTokens: 912_345,
      outputTokens: 45_678,
    }),
    // `included`, the bare word in Ink 2: plan traffic recorded at zero against zero snapshots,
    // decided from the recorded kind and source, never from the zero alone (stop-pricing-
    // subscriptions D4, D6). The same width as the `unknown` row below it.
    row('state-included', 4, {
      cost: 0,
      inputPriceSnapshot: 0,
      outputPriceSnapshot: 0,
      providerKind: 'subscription',
      priceSource: 'included',
    }),
    row('state-unknown', 3, { cost: null, priceSource: null }), // `unknown`
    row('state-speck', 2, { cost: 0.00004 }), // `<$0.0001`
    // `$0 · not billed`, the widest cost string of all.
    row('state-not-billed', 1, {
      status: 'error',
      cost: 0,
      billed: false,
      usageEstimated: true,
      priceSource: 'native_family',
      priceEstimated: true,
    }),
    ...client.requestRows,
  ];
}

// State-marks fixture (add-docked-inspector task 6.1), opt-in via `?marks=1` so the default
// harness stays byte-identical for every other suite. The default rows have escalated cascade
// requests but no settled batch item (`batchId` and `priceMode` are null on every one), so the
// newest row here carries BOTH marks — the escalated mark and the `batch` chip — the widest
// status cell the docked compact list can show, where both move from the Decided-by cell. A
// synthetic worst case (a batch item's decision is explicit in practice): it proves each mark
// is named exactly once in every form. A served row, so the inspector lights its trace.
if (params.get('marks') === '1') {
  const head = client.requestRows[0]!;
  client.requestRows = [
    {
      ...head,
      id: 'marks-batch-escalated',
      createdAt: new Date(Date.parse(head.createdAt) + 8000).toISOString(),
      status: 'success',
      decisionLayer: 'cascade',
      escalated: true,
      escalationSource: 'quality_gate',
      batchId: 'bj-marks',
      priceMode: 'batch',
      // Priced at the batch rate, so the inspector's receipt carries its provenance (the
      // "recorded at submission" caption and the `batch · bundled` source row).
      cost: 0.0042,
      inputPriceSnapshot: 0.75,
      outputPriceSnapshot: 3,
      priceSource: 'bundled',
      priceEstimated: false,
      durationMs: 2 * 3_600_000 + 7 * 60_000,
      errorKind: null,
      errorStatus: null,
      errorMessage: null,
      errorRequestId: null,
      errorMarkers: null,
      attemptFailures: null,
    },
    ...client.requestRows,
  ];
}

// Route-trace fixture (add-route-trace-inspector task 4.6), opt-in via `?trace=cascade` so the
// default harness stays byte-identical for every other suite. The longest route the trace can
// draw, as the newest row (so the first `button.req-row` opens it): an escalated cascade walk
// with a failed cheap-leg member carrying its markers, a skipped one, the superseded call with
// its score and an estimated attempt cost, a failed escalation member, and the served outcome
// on the long model id. Every label is wider than a 320px sheet's 248px text column, so the
// narrow sheet is measured with wrapped labels and Mono ids that must break rather than
// overflow. The agent and provider names are free text of up to 80 characters (the agent and
// provider DTOs' limit), here at that limit as one camel-case run with no break opportunity,
// wider than the 440px drawer's 368px text column too.
const TRACE_AGENT =
  'NightlySummariserBatchRunnerForTheEuropeanCustomerSupportTriageQueueProduction01';
const TRACE_PROVIDER =
  'AnthropicProductionEuWest1PrimaryAccountReservedCapacityForBatchSummariesTeam001';
if (params.get('trace') === 'cascade') {
  const head = client.requestRows[0]!;
  client.requestRows = [
    {
      ...head,
      id: 'trace-cascade',
      ...(params.get('thinking') === '1'
        ? {
            routeLegs: [
              { leg: 'cheap' as const, end: 'gate_failed' as const, endedMs: 812, servedIndex: 2 },
              {
                leg: 'escalation' as const,
                end: 'served' as const,
                endedMs: 2_430,
                servedIndex: 1,
              },
            ],
            thinkingTrace: {
              requested: { effort: 'high' as const, budgetTokens: Number.MAX_SAFE_INTEGER },
              attempts: [
                { leg: 'cheap' as const, index: 2, sent: {} },
                {
                  leg: 'escalation' as const,
                  index: 1,
                  sent: { effort: 'medium' as const },
                  mapping: 'clamped' as const,
                  reasoningTokens: 0,
                },
              ],
            },
          }
        : {}),
      createdAt: new Date(Date.parse(head.createdAt) + 7000).toISOString(),
      agentLabel: TRACE_AGENT,
      providerLabel: TRACE_PROVIDER,
      status: 'fallback',
      decisionLayer: 'cascade',
      routingReason: `cascade cheap → quality_gate q=0.42 → strong ${LONG_MODEL}`,
      tierAssigned: 'default',
      escalated: true,
      escalationSource: 'quality_gate',
      qualitySignal: 0.42,
      attemptCostMicros: 3_100,
      cost: 0.012346,
      billed: true,
      priceSource: 'bundled',
      priceEstimated: true,
      usageEstimated: false,
      inputPriceSnapshot: 3,
      outputPriceSnapshot: 15,
      errorKind: null,
      errorStatus: null,
      errorMessage: null,
      errorRequestId: null,
      errorMarkers: null,
      attemptFailures: [
        {
          index: 0,
          providerId: 'prov-0',
          model: 'meta-llama/llama-3.3-70b-instruct-turbo-free',
          kind: 'rate_limit',
          status: 429,
          dispatched: true,
          markers: ['rate_limit_exceeded', 'tokens_per_minute'],
          leg: 'cheap',
        },
        {
          // An Azure-style deployment name: user-chosen, often one camel-case run with no
          // break opportunity, wider than the sheet's 248px text column in Mono.
          index: 1,
          providerId: 'prov-1',
          model: 'azureGpt4oMiniEuWestProductionDeployment01',
          kind: 'unavailable',
          dispatched: false,
          leg: 'cheap',
        },
        {
          index: 0,
          providerId: 'prov-0',
          model: 'anthropic/claude-opus-4-1-20250805-thinking',
          kind: 'server_error',
          status: 503,
          dispatched: true,
          leg: 'escalation',
        },
      ],
    },
    // add-route-trace-cascade-legs (task 3.5): the second and third rows, so the first row stays
    // the longest route. An escalation whose cheap leg did not serve and left no record — a row
    // recorded before keep-cheap-leg-attempt-trail, which now keeps the cheap leg's trail on a
    // served escalation — whose two leg-row details must fit one line of a 320px sheet; and a
    // kept cheap answer whose passing verdict rides the served node's second line.
    {
      ...head,
      id: 'trace-cascade-unrecorded',
      createdAt: new Date(Date.parse(head.createdAt) + 6000).toISOString(),
      agentLabel: 'Lobechat',
      providerLabel: 'XiaomiMiMo',
      status: 'success',
      decisionLayer: 'cascade',
      routingReason:
        'cascade: escalated cheap→heavy; esc[capability_deferred ~z-ai/glm-latest(vision)] (q=0.00)',
      tierAssigned: 'heavy',
      escalated: true,
      escalationSource: 'cheap_error',
      qualitySignal: 0,
      attemptCostMicros: 0,
      errorKind: null,
      errorStatus: null,
      errorMessage: null,
      errorRequestId: null,
      errorMarkers: null,
      attemptFailures: null,
    },
    {
      ...head,
      id: 'trace-cascade-kept',
      createdAt: new Date(Date.parse(head.createdAt) + 5000).toISOString(),
      status: 'success',
      decisionLayer: 'cascade',
      routingReason: 'cascade: cheap served (q=0.87)',
      tierAssigned: 'default',
      escalated: false,
      escalationSource: null,
      qualitySignal: 0.87,
      attemptCostMicros: 0,
      errorKind: null,
      errorStatus: null,
      errorMessage: null,
      errorRequestId: null,
      errorMarkers: null,
      attemptFailures: null,
    },
    // keep-cheap-leg-attempt-trail (task 5.3): the fourth row is the same escalation as it
    // now records — the cheap call the cheap deadline cut off, on a long model id, and the
    // heavy tier served cleanly, so the row is still `success`.
    {
      ...head,
      id: 'trace-cascade-deadline',
      createdAt: new Date(Date.parse(head.createdAt) + 4000).toISOString(),
      agentLabel: 'Lobechat',
      providerLabel: 'XiaomiMiMo',
      status: 'success',
      decisionLayer: 'cascade',
      routingReason: 'cascade: escalated cheap→heavy (q=0.00)',
      tierAssigned: 'heavy',
      escalated: true,
      escalationSource: 'cheap_error',
      qualitySignal: 0,
      attemptCostMicros: 0,
      errorKind: null,
      errorStatus: null,
      errorMessage: null,
      errorRequestId: null,
      errorMarkers: null,
      attemptFailures: [
        {
          index: 0,
          providerId: 'prov-0',
          model: 'meta-llama/llama-3.3-70b-instruct-turbo-free',
          kind: 'unavailable',
          dispatched: true,
          leg: 'cheap',
          stopReason: 'deadline',
        },
      ],
    },
    // record-route-legs (task 7.4): three rows that carry a route record, listed after the
    // deadline row so the four rows above keep their places. Their model ids are realistic, so
    // the layout suite holds each new row (a deferral, a clamped or stopping member, an escalation
    // row with its time) to at most two lines of the 320px sheet.
    //
    // The fifth row: an escalation whose cheap leg the cheap deadline ended at 30.02s, with a
    // deferral on each leg, the cut cheap call clamped, and the served member clamped too.
    {
      ...head,
      id: 'trace-cascade-deferral',
      createdAt: new Date(Date.parse(head.createdAt) + 3000).toISOString(),
      agentLabel: 'Lobechat',
      providerLabel: 'XiaomiMiMo',
      status: 'success',
      // record-commit-time (design D7): its streamed escalation committed at 38.09s, after the
      // cheap leg's end and under the latency, so the served node carries a clamp line AND a
      // commit line — the longest outcome the trace can draw.
      committedMs: 38_090,
      decisionLayer: 'cascade',
      // A short reason: this row measures the trace. (A real reason's capacity note, such as
      // `cheap[output_cap_deferred gemma2-9b-it(8192<100000)]`, is one unbroken run the Decision
      // section's reason row does not wrap at 320px: a separate, pre-existing layout gap.)
      routingReason: 'cascade: escalated cheap→heavy (q=0.00)',
      tierAssigned: 'heavy',
      escalated: true,
      escalationSource: 'cheap_error',
      qualitySignal: 0,
      attemptCostMicros: 0,
      durationMs: 38_890,
      errorKind: null,
      errorStatus: null,
      errorMessage: null,
      errorRequestId: null,
      errorMarkers: null,
      attemptFailures: [
        {
          index: 0,
          providerId: 'prov-0',
          model: 'llama-3.1-8b-instant',
          kind: 'unavailable',
          dispatched: true,
          leg: 'cheap',
          stopReason: 'deadline',
        },
      ],
      routeLegs: [
        {
          leg: 'cheap',
          end: 'deadline',
          endedMs: 30_020,
          ask: 100_000,
          stopped: { index: 0, model: 'llama-3.1-8b-instant', sent: true },
          deferred: [
            { index: 1, model: 'gemma2-9b-it', reason: 'capability', capabilities: ['tools'] },
            { index: 1, model: 'gemma2-9b-it', reason: 'output_cap', cap: 8_192 },
          ],
          clamps: [{ index: 0, model: 'llama-3.1-8b-instant', to: 4_096 }],
        },
        {
          leg: 'escalation',
          end: 'served',
          endedMs: 38_100,
          servedIndex: 0,
          ask: 100_000,
          deferred: [
            { index: 1, model: 'gpt-4o-mini', reason: 'capability', capabilities: ['vision'] },
          ],
          clamps: [{ index: 0, model: LONG_MODEL, to: 16_384 }],
        },
      ],
    },
    // The sixth row: a cascade request whose cheap leg a non-retryable `policy_block` stopped at
    // its second member, so the outcome names no provider or model.
    {
      ...head,
      id: 'trace-cascade-stopped',
      createdAt: new Date(Date.parse(head.createdAt) + 2000).toISOString(),
      agentLabel: 'Lobechat',
      status: 'error',
      decisionLayer: 'cascade',
      routingReason: 'cascade: cheap stopped (policy_block@claude-3-5-haiku-latest)',
      tierAssigned: 'default',
      escalated: false,
      escalationSource: null,
      qualitySignal: null,
      attemptCostMicros: 0,
      durationMs: 1_900,
      errorKind: 'policy_block',
      errorStatus: 451,
      errorMessage: 'The request was blocked by the provider’s content policy.',
      errorRequestId: null,
      errorMarkers: null,
      attemptFailures: [
        {
          index: 0,
          providerId: 'prov-0',
          model: 'llama-3.1-8b-instant',
          kind: 'rate_limit',
          status: 429,
          dispatched: true,
          leg: 'cheap',
        },
      ],
      routeLegs: [
        {
          leg: 'cheap',
          end: 'stopped',
          endedMs: 1_840,
          stopped: {
            index: 1,
            model: 'claude-3-5-haiku-latest',
            sent: true,
            kind: 'policy_block',
            status: 451,
          },
        },
      ],
    },
    // The seventh row: an escalation the client left while its clamped member was in flight.
    {
      ...head,
      id: 'trace-cascade-in-flight',
      createdAt: new Date(Date.parse(head.createdAt) + 1000).toISOString(),
      agentLabel: 'Lobechat',
      status: 'cancelled',
      decisionLayer: 'cascade',
      routingReason: 'cascade: escalated cheap→heavy (q=0.00)',
      tierAssigned: 'heavy',
      escalated: true,
      escalationSource: 'cheap_error',
      qualitySignal: 0,
      attemptCostMicros: 0,
      durationMs: 4_200,
      errorKind: null,
      errorStatus: null,
      errorMessage: null,
      errorRequestId: null,
      errorMarkers: null,
      attemptFailures: [
        {
          index: 0,
          providerId: 'prov-0',
          model: 'llama-3.1-8b-instant',
          kind: 'server_error',
          status: 503,
          dispatched: true,
          leg: 'cheap',
        },
      ],
      routeLegs: [
        { leg: 'cheap', end: 'exhausted', endedMs: 2_450 },
        {
          leg: 'escalation',
          end: 'cancelled',
          endedMs: 4_190,
          ask: 100_000,
          stopped: { index: 0, model: 'claude-3-5-sonnet-latest', sent: true },
          clamps: [{ index: 0, model: 'claude-3-5-sonnet-latest', to: 8_192 }],
        },
      ],
    },
    // The eighth row (record-commit-time design D7): a stream that committed at 412ms and then
    // failed, so its unlit outcome names the committed member on the long model id and carries
    // the commit line.
    {
      ...head,
      id: 'trace-committed-failed',
      createdAt: new Date(Date.parse(head.createdAt) + 500).toISOString(),
      agentLabel: 'Lobechat',
      providerLabel: 'XiaomiMiMo',
      modelLabel: LONG_MODEL,
      status: 'error',
      decisionLayer: 'explicit',
      routingReason: `explicit ${LONG_MODEL}`,
      tierAssigned: null,
      escalated: false,
      escalationSource: null,
      qualitySignal: null,
      attemptCostMicros: 0,
      durationMs: 1_200,
      errorKind: 'unavailable',
      errorStatus: null,
      errorMessage: null,
      errorRequestId: null,
      errorMarkers: null,
      attemptFailures: null,
      routeLegs: [{ leg: 'primary', end: 'served', endedMs: 413, servedIndex: 0 }],
      committedMs: 412,
    },
    ...client.requestRows,
  ];
}

// Costs-split fixture (adopt-design-tokens-v2 task 12.2), opt-in via `?costs=split` so the
// default harness stays byte-identical for every other suite. The range holds every figure the
// Costs readout strip can state at once — an estimate-priced portion, spend from before
// subscription tracking and, still held in the summary for history, `subscriptionSpend`, which
// no cell states (stop-pricing-subscriptions D10) — so the strip's narrow layout is measured with
// every cell and the longest spend qualification, not with the spend cell alone.
if (params.get('costs') === 'split') {
  client.summaryResult = {
    ...client.summaryResult,
    subscriptionSpend: 48.1234,
    nativeFamilySpend: 3.4567,
    unknownSpend: 12.3456,
    estimatedCount: 1234,
  };
}

// By-model chart fixture (add-model-stack-chart task 4.7), opt-in via `?stack=long` so the default
// harness stays byte-identical for every other suite. Six models (three drawn and three folded into
// `Other`, so the key states the cut) and a rank-1 series named by 60 characters with NO break
// opportunity: a hyphenated id wraps at its hyphens whatever the stylesheet says, so it could never
// show that the key's `overflow-wrap: anywhere` is doing any work at 320px. Only the chart's read
// carries the long name: the Spend by model card beside it keeps the fixture's short labels, so
// what the suite measures is the key and not that card's own bars (which this change leaves be).
const UNBROKEN_STACK_NAME = 'claude_sonnet_4_5_20250929_enterprise_long_context_preview_2';
if (params.get('stack') === 'long') {
  client.breakdownResult = breakdownWithModels(SIX_MODELS);
  const read = client.timeseriesByModel.bind(client);
  client.timeseriesByModel = async (...args) => {
    const view = await read(...args);
    return {
      ...view,
      series: view.series.map((s, i) => (i === 0 ? { ...s, label: UNBROKEN_STACK_NAME } : s)),
    };
  };
}

// Targets-matrix fixture (redesign-auto-routing-pipeline, task 7.2), opt-in via
// `?targets=1` so the default harness stays byte-identical for every other suite. It is
// the measured worst case for the matrix's `table-fit-targets` threshold: every cell
// state at once — a model target carrying the long model id, the long provider label and
// a price, a tier target with fallbacks, a shadowed duplicate, an unresolved scoped rule
// under a usable claim, an empty-tier claim and scoped band, and an API-created rule on
// an inert reserved row — over a catalog whose labels push every picker to its cap.
if (params.get('targets') === '1' || params.get('targets') === 'batch') {
  const pid = 'p-targets';
  client.providers = [
    {
      id: pid,
      name: LONG_PROVIDER,
      kind: 'api_key',
      protocol: 'anthropic',
      baseUrl: null,
      status: 'ok',
      maxTokensSpelling: 'auto',
      hasCredential: true,
      oauthPreset: null,
      credentialExpiresAt: null,
      credentialError: null,
      firstByteTimeoutMs: null,
      idleTimeoutMs: null,
      createdAt: '2026-08-01T09:00:00.000Z',
      ...UNRECORDED_HEALTH,
    },
  ];
  const ids = [
    LONG_MODEL,
    'gpt-5-mini-2025-08-07',
    'deepseek-ai/deepseek-v4-0324-instruct-experimental-longcontext-preview-20260401',
  ];
  client.models = {
    [pid]: ids.map((externalModelId, i) => ({
      ...CHAIN_MODELS[i]!,
      id: `m-t${String(i)}`,
      providerId: pid,
      externalModelId,
    })),
  };
  const tier = (id: string, key: string) => ({
    id,
    key,
    displayName: null,
    description: null,
    createdAt: '2026-08-01T09:00:00.000Z',
    interactiveMode: 'refuse' as const,
    bridgeAttemptDeadlineMs: 10_800_000,
    bridgeTurnTotalMs: 86_400_000,
    bridgeCacheTtl: 'keep' as const,
  });
  client.tiers = [
    tier('tier-default', 'default'),
    tier('t-nightly', 'nightly-reprocessing'),
    tier('t-empty', 'empty-staging'),
  ];
  client.tierEntries = {
    't-nightly': ids.map((_, i) => ({
      id: `te-n${String(i)}`,
      tierId: 't-nightly',
      modelId: `m-t${String(i)}`,
      position: i,
      // `?targets=batch` holds every entry of the nightly tier for batch, so the cells that
      // target it (a generic band, a scoped band, a claim) render the batch-only state beside
      // the empty tier's (clarify-batch-reserved-tier-refusal task 6.6).
      mode: params.get('targets') === 'batch' ? ('batch' as const) : ('any' as const),
      model: null,
    })),
    't-empty': [],
  };
  const rule = (
    id: string,
    matchType: 'auto_high' | 'auto_low' | 'auto_workload',
    workloadClass: string | null,
    target: string,
    priority = 0,
  ) => ({
    id,
    matchType,
    workloadClass,
    headerName: 'x-polyrouter-tier',
    headerValue: null,
    target,
    priority,
    createdAt: '2026-08-01T09:00:00.000Z',
  });
  client.rules = [
    rule('g-high', 'auto_high', null, 'model:m-t0', 5),
    rule('g-high-dupe', 'auto_high', null, 'model:m-t1'),
    rule('g-low', 'auto_low', null, 'tier:nightly-reprocessing'),
    rule('code-claim', 'auto_workload', 'code', 'tier:nightly-reprocessing'),
    rule('code-high', 'auto_high', 'code', 'tier:retired-coding-tier', 5),
    rule('code-high-dupe', 'auto_high', 'code', 'tier:retired-coding-tier'),
    rule('vision-high', 'auto_high', 'vision', 'model:m-t0'),
    rule('structured-claim', 'auto_workload', 'structured', 'tier:empty-staging'),
    rule('structured-high', 'auto_high', 'structured', 'tier:empty-staging'),
    rule('research-claim', 'auto_workload', 'research', 'model:m-t0', 5),
    rule('research-claim-dupe', 'auto_workload', 'research', 'model:m-t1'),
  ];
  // The batch-only variant adds the third cell type that can target the reserved tier (a
  // class-scoped band), beside the generic band (`g-low`) and the claim (`code-claim`) the
  // base rules already point at it.
  if (params.get('targets') === 'batch')
    client.rules = [
      ...client.rules,
      rule('vision-low', 'auto_low', 'vision', 'tier:nightly-reprocessing'),
    ];
}

// The wholly reserved tier's other implicit path (clarify-batch-reserved-tier-refusal task 6.5):
// a header rule that sends matching requests to it. It adds a second caution line to the tier
// card and the "tier is batch only" note to the Header rules row, so the browser suite measures
// both at the locked widths. Still no `default`-match rule, so the fall-through caution stays.
if (batchOnlyChain) {
  client.rules = [
    {
      id: 'batch-only-header',
      matchType: 'header',
      workloadClass: null,
      headerName: 'x-polyrouter-tier',
      headerValue: 'nightly-reprocessing-batch-queue',
      target: 'tier:default',
      priority: 0,
      createdAt: '2026-08-01T09:00:00.000Z',
    },
  ];
}

// Batch-bridge Routing fixture (add-batch-bridge task 14.6), opt-in via `?bridge=1`. One provider
// whose host is OpenRouter's, so the confirm dialog carries its longest term (the text-only
// disclosure), and five tiers that show every state of the tier header's bridge control:
//   - `nightly-reprocessing-batch-queue`: wholly reserved, stored `refuse`: the switch is OFF and
//     turning it on opens the dialog, over three reserved entries with a long unbroken model id
//     first (the serving entry), a second with no batch cache-read rate, and a third with no batch
//     rate at all, so every rate status and the break-even share are on screen;
//   - `overnight-agents`: stored `bridge`, wholly reserved: ON, with the card's active statement;
//   - `staging-agents`: stored `bridge`, one entry unreserved: ON with the word "inactive";
//   - `legacy-batch`: wholly reserved, its first reserved entry on a provider with no batch API:
//     the switch is the inert "unavailable" drawing and the card says why.
// The `default` tier is wholly reserved too and carries no control, as it never can.
if (params.get('bridge') === '1') {
  const pid = 'p-bridge';
  client.providers = [
    {
      id: pid,
      name: LONG_PROVIDER,
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      status: 'ok',
      maxTokensSpelling: 'auto',
      hasCredential: true,
      oauthPreset: null,
      credentialExpiresAt: null,
      credentialError: null,
      firstByteTimeoutMs: null,
      idleTimeoutMs: null,
      autoPruneUnlisted: true,
      imitateClientIdentity: false,
      clientIdentity: null,
      createdAt: '2026-08-01T09:00:00.000Z',
      ...UNRECORDED_HEALTH,
    },
  ];
  const price = (over: Record<string, unknown>) => ({
    inputPricePer1m: 3,
    outputPricePer1m: 15,
    cacheReadPricePer1m: 0.3,
    cacheWritePricePer1m: 3.75,
    cacheWrite1hPricePer1m: null,
    cacheWrite1hBasis: null,
    isFree: false,
    source: 'bundled' as const,
    estimated: false,
    ...over,
  });
  const bridgeModel = (
    id: string,
    externalModelId: string,
    over: Record<string, unknown> = {},
  ) => ({
    id,
    providerId: pid,
    externalModelId,
    displayName: null,
    supportsTools: false,
    supportsVision: false,
    supportsReasoning: false,
    isFree: false,
    inputPricePer1m: 3,
    outputPricePer1m: 15,
    effectivePrice: price({}),
    listedPrice: null,
    variant: null,
    baseExternalModelId: null,
    batchCapable: true,
    batchEffectivePrice: price({
      inputPricePer1m: 1.5,
      outputPricePer1m: 7.5,
      cacheReadPricePer1m: 0.15,
      cacheWritePricePer1m: null,
    }),
    lastSyncedAt: null,
    unlistedSince: null,
    ...over,
  });
  client.models = {
    [pid]: [
      bridgeModel('bm-0', UNBROKEN_MODEL_ID),
      bridgeModel('bm-1', 'gemini-4-neon-preview-20261101', {
        batchEffectivePrice: price({
          inputPricePer1m: 0.5,
          outputPricePer1m: 2.5,
          cacheReadPricePer1m: null,
          cacheWritePricePer1m: null,
        }),
      }),
      bridgeModel('bm-2', 'gpt-6.2-sol', { batchEffectivePrice: null }),
      bridgeModel('bm-3', 'llama-3.3-70b', { batchCapable: false, batchEffectivePrice: null }),
    ],
  };
  const tier = (id: string, key: string, interactiveMode: 'refuse' | 'bridge' = 'refuse') => ({
    id,
    key,
    displayName: null,
    description: null,
    createdAt: '2026-08-01T09:00:00.000Z',
    interactiveMode,
    bridgeAttemptDeadlineMs: 10_800_000,
    bridgeTurnTotalMs: 86_400_000,
    bridgeCacheTtl: 'keep' as const,
  });
  client.tiers = [
    tier('tier-default', 'default'),
    tier('t-queue', 'nightly-reprocessing-batch-queue'),
    tier('t-overnight', 'overnight-agents', 'bridge'),
    tier('t-staging', 'staging-agents', 'bridge'),
    tier('t-legacy', 'legacy-batch'),
  ];
  const entries = (tierId: string, spec: readonly (readonly [string, 'any' | 'batch'])[]) =>
    spec.map(([modelId, mode], i) => ({
      id: `${tierId}-e${String(i)}`,
      tierId,
      modelId,
      position: i,
      mode,
      model: null,
    }));
  client.tierEntries = {
    'tier-default': entries('tier-default', [['bm-2', 'batch']]),
    't-queue': entries('t-queue', [
      ['bm-0', 'batch'],
      ['bm-1', 'batch'],
      ['bm-2', 'batch'],
    ]),
    't-overnight': entries('t-overnight', [
      ['bm-0', 'batch'],
      ['bm-1', 'batch'],
    ]),
    't-staging': entries('t-staging', [
      ['bm-0', 'batch'],
      ['bm-1', 'any'],
    ]),
    't-legacy': entries('t-legacy', [
      ['bm-3', 'batch'],
      ['bm-0', 'batch'],
    ]),
  };
}

// Client-identity fixture (allow-preset-client-identity task 8.5), opt-in via `?identity=1` so
// the default harness stays byte-identical for every other suite. One OAuth-connected
// subscription provider whose preset declares an identity, so its edit modal carries the
// imitation switch and the `confirm:clientIdentity` surface can be opened from it.
if (params.get('identity') === '1') {
  client.providers = [
    {
      id: 'p-identity',
      name: 'Fixture Plan',
      kind: 'subscription',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.fixture.example/v1',
      status: 'ok',
      maxTokensSpelling: 'auto',
      hasCredential: true,
      oauthPreset: 'stub-identity',
      credentialExpiresAt: '2026-11-07T09:00:00.000Z',
      credentialError: null,
      firstByteTimeoutMs: null,
      idleTimeoutMs: null,
      autoPruneUnlisted: true,
      imitateClientIdentity: false,
      clientIdentity: { label: 'Fixture Client' },
      createdAt: '2026-11-01T09:00:00.000Z',
      ...UNRECORDED_HEALTH,
    },
  ];
}

// Plan-pause fixture (classify-plan-quota-errors task 9.3), opt-in via `?pause=1` so the default
// harness stays byte-identical for every other suite. One key-preset subscription provider paused
// for `risk_control`, so its card carries the pause line and Resume now, and the
// `confirm:planCooldownResume` surface can be opened from it. The end is far ahead, so no expiry
// timer fires during a sweep.
if (params.get('pause') === '1') {
  client.providers = [
    {
      id: 'p-paused',
      name: 'Kimi Code',
      kind: 'subscription',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.kimi.com/coding/v1',
      status: 'ok',
      maxTokensSpelling: 'auto',
      hasCredential: true,
      oauthPreset: null,
      keyPreset: 'kimi-code',
      credentialExpiresAt: null,
      credentialError: null,
      firstByteTimeoutMs: null,
      idleTimeoutMs: null,
      autoPruneUnlisted: true,
      imitateClientIdentity: false,
      clientIdentity: null,
      createdAt: '2026-11-01T09:00:00.000Z',
      ...UNRECORDED_HEALTH,
      planCooldown: {
        kind: 'risk_control',
        until: new Date(Date.now() + 5 * 3_600_000).toISOString(),
        untilSource: 'default',
      },
    },
  ];
}

// Plan-usage fixture (add-subscription-quota-display task 7.4), opt-in via `?usage=1` so the
// default harness stays byte-identical for every other suite. Adversarial on purpose: a Claude plan
// whose line carries five windows, a scoped one, the billing phrase and a bucket with a 26-character
// name; a Kimi Code key plan with an unlabelled summary window and a Refresh usage button at rest;
// and a second key plan whose refresh is cooling down, so its text beside the button is on screen.
// Every reset is far ahead, so no timer fires during a sweep.
if (params.get('usage') === '1') {
  const hour = 3_600_000;
  const at = (ms: number): string => new Date(Date.now() + ms).toISOString();
  const seen = at(-5 * 60_000);
  const win = (
    key: string,
    span: '5h' | 'daily' | 'weekly' | 'monthly' | 'annual' | null,
    usedPercent: number,
    resetMs: number,
    over: Record<string, unknown> = {},
  ) => ({
    key,
    group: 'account' as const,
    span,
    minutes: null,
    scope: null,
    usedPercent,
    resetAt: at(resetMs),
    observedAt: seen,
    source: 'traffic' as const,
    ...over,
  });
  const base = {
    kind: 'subscription',
    status: 'ok',
    maxTokensSpelling: 'auto',
    hasCredential: true,
    credentialError: null,
    firstByteTimeoutMs: null,
    idleTimeoutMs: null,
    autoPruneUnlisted: true,
    imitateClientIdentity: false,
    clientIdentity: null,
    createdAt: '2026-11-01T09:00:00.000Z',
    ...UNRECORDED_HEALTH,
  } as const;
  client.providers = [
    {
      ...base,
      id: 'p-usage-claude',
      name: 'Claude Max',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      oauthPreset: 'claude',
      credentialExpiresAt: at(8 * hour),
      planUsage: {
        windows: [
          win('account:5h', '5h', 100, 2 * hour),
          win('account:daily', 'daily', 64, 10 * hour),
          win('account:weekly', 'weekly', 31, 72 * hour),
          win('account:weekly:Fable', 'weekly', 12, 72 * hour, { scope: 'Fable' }),
          win('account:monthly', 'monthly', 8, 400 * 24 * hour),
          win('model:gpt_5_2_codex_sonic', null, 80, 5 * hour, {
            group: 'model',
            scope: 'gpt-5.2-codex-sonic-ex',
          }),
          win('model:other', null, 3, 9 * hour, { group: 'model', scope: 'other' }),
        ],
        billing: { state: 'extra_usage', observedAt: seen },
      },
      // add-subscription-usage-history: the Claude preset now declares a usage endpoint, so its
      // card offers Refresh usage and carries its graphs.
      planUsageRefresh: { availableAt: null },
    },
    {
      ...base,
      id: 'p-usage-kimi',
      name: 'Kimi Code',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.kimi.com/coding/v1',
      oauthPreset: null,
      keyPreset: 'kimi-code',
      credentialExpiresAt: null,
      planUsage: {
        windows: [
          win('account:m300', null, 40, 3 * hour, { minutes: 300 }),
          win('account:unsized', null, 22, 40 * 24 * hour),
        ],
        billing: null,
      },
      planUsageRefresh: { availableAt: null },
    },
    {
      ...base,
      id: 'p-usage-cooling',
      name: 'Z.ai GLM Coding Plan',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.z.ai/api/coding/paas/v4',
      oauthPreset: null,
      keyPreset: 'zai-coding-plan',
      credentialExpiresAt: null,
      planUsage: { windows: [win('account:5h', '5h', 55, 4 * hour)], billing: null },
      planUsageRefresh: { availableAt: at(4 * 60_000) },
    },
  ];
  // add-subscription-usage-history: each card's graphs. Claude's 5h and weekly windows and one
  // model bucket have samples (the 5h one with an unknown reading, a gap); its other windows read
  // `no reading yet`. Kimi's 5-hour window has a lone reading between unknown ones (a dot). The
  // cooling Z.ai card has no sample at all, so it shows its window as the empty track.
  const series = (
    resetMs: number,
    lengthMs: number,
    stepMs: number,
    percents: readonly (number | null)[],
  ) => {
    const from = Date.now() + resetMs - lengthMs;
    return {
      from: new Date(from).toISOString(),
      resetAt: at(resetMs),
      samples: percents.map((usedPercent, i) => ({
        at: new Date(from + (i + 1) * stepMs).toISOString(),
        usedPercent,
        resetAt: at(resetMs),
      })),
    };
  };
  const rising = (n: number, to: number): (number | null)[] =>
    Array.from({ length: n }, (_, i) => Math.round(((i + 1) / n) * to));
  client.planUsageHistories = {
    'p-usage-claude': {
      windows: [
        {
          key: 'account:5h',
          group: 'account',
          span: '5h',
          minutes: 300,
          scope: null,
          label: '5h',
          ...series(2 * hour, 5 * hour, 15 * 60_000, [...rising(5, 60), null, ...rising(6, 100)]),
        },
        {
          key: 'account:weekly',
          group: 'account',
          span: 'weekly',
          minutes: 10_080,
          scope: null,
          label: 'weekly',
          ...series(72 * hour, 168 * hour, 6 * hour, rising(16, 31)),
        },
        {
          key: 'model:gpt_5_2_codex_sonic',
          group: 'model',
          span: null,
          minutes: null,
          scope: 'gpt-5.2-codex-sonic-ex',
          label: 'gpt-5.2-codex-sonic-ex',
          ...series(5 * hour, 168 * hour, 12 * hour, rising(10, 80)),
        },
      ],
    },
    'p-usage-kimi': {
      windows: [
        {
          key: 'account:m300',
          group: 'account',
          span: null,
          minutes: 300,
          scope: null,
          label: '5h window',
          ...series(3 * hour, 5 * hour, 15 * 60_000, [12, 18, 25, null, 33, null, 40, null]),
        },
      ],
    },
  };
}

// Paused-member trace fixture (classify-plan-quota-errors task 9.4), opt-in via `?trace=paused`: a
// request whose terminal member was skipped because its provider's plan was paused, so the route
// trace draws the pause label and the ERROR card names the pause. The default and `?trace=cascade`
// harnesses are untouched.
if (params.get('trace') === 'paused') {
  const head = client.requestRows[0]!;
  client.requestRows = [
    {
      ...head,
      id: 'trace-paused',
      createdAt: new Date(Date.parse(head.createdAt) + 7000).toISOString(),
      status: 'error',
      errorKind: 'quota_exhausted',
      errorStatus: null,
      errorMessage: null,
      errorRequestId: null,
      errorMarkers: null,
      attemptFailures: [
        {
          index: 0,
          providerId: 'prov-0',
          model: 'kimi-for-coding',
          kind: 'quota_exhausted',
          dispatched: false,
          terminal: true,
          skipReason: 'plan_cooldown',
        },
      ],
    },
    ...client.requestRows,
  ];
}

// Bridge operating-view fixture (add-bridge-dashboard task 8.1), opt-in via `?operating=1` so
// the default harness and the `?bridge=1` suites stay byte-identical. One bridged job per state
// the view tells apart (running, finished and waiting to be collected, never delivered, and
// delivered), a delivered bridged request and a bridged `submit_lost` one, and the two reads the
// Batches page draws, all on the long model id and provider label. The times are relative to the
// load, so the ages and waits read the same on every run.
if (params.get('operating') === '1') {
  const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
  const job = (id: string, over: Partial<BatchJobDto>): BatchJobDto => ({
    ...BATCH_JOBS[0]!,
    id,
    upstreamBatchId: `batch_01HZX9K2QRSTUVWXYZ0${id.toUpperCase()}`,
    origin: 'bridge',
    turnId: id,
    attempt: 1,
    tierAssigned: 'nightly-reprocessing-batch-queue',
    counts: { total: 1, completed: 0, failed: 0 },
    ...over,
  });
  const finished: Partial<BatchJobDto> = {
    status: 'completed',
    terminal: true,
    counts: { total: 1, completed: 1, failed: 0 },
    reservedCeilingMicros: null,
    settledCostMicros: 4_200,
    resultsExpireAt: '2026-09-03T09:41:00.000Z',
  };
  client.batchJobs = [
    job('bj-op-running', {
      claimOpen: true,
      submittedAt: ago(134),
      updatedAt: ago(1),
      reservedCeilingMicros: 840_000,
    }),
    job('bj-op-awaiting', {
      ...finished,
      claimOpen: true,
      submittedAt: ago(60),
      updatedAt: ago(21),
      terminalAt: ago(21),
    }),
    job('bj-op-never-delivered', {
      status: 'failed',
      terminal: true,
      claimOpen: false,
      reservedCeilingMicros: null,
      settledCostMicros: 3_100,
      costEstimated: true,
      errorKind: 'submit_unresolved',
      submittedAt: ago(600),
      updatedAt: ago(540),
      terminalAt: ago(540),
    }),
    job('bj-op-delivered', {
      ...finished,
      claimOpen: false,
      deliveredAt: ago(40),
      submittedAt: ago(80),
      updatedAt: ago(40),
      terminalAt: ago(41),
    }),
    ...client.batchJobs,
  ];

  const head = client.requestRows[0]!;
  const at = (n: number): string => new Date(Date.parse(head.createdAt) + n * 1000).toISOString();
  const bridgedRow = (id: string, n: number, over: Partial<RequestRow>): RequestRow => ({
    ...head,
    id,
    createdAt: at(n),
    decisionLayer: 'explicit',
    routingReason: 'explicit model bridge',
    tierAssigned: 'nightly-reprocessing-batch-queue',
    escalated: false,
    escalationSource: null,
    qualitySignal: null,
    attemptCostMicros: 0,
    priceMode: 'batch',
    priceSource: 'bundled',
    priceEstimated: false,
    hasBodies: false,
    errorKind: null,
    errorStatus: null,
    errorMessage: null,
    errorRequestId: null,
    errorMarkers: null,
    attemptFailures: null,
    routeLegs: null,
    committedMs: null,
    ...over,
  });
  client.requestRows = [
    bridgedRow('op-bridged-delivered', 9, {
      status: 'success',
      billed: true,
      usageEstimated: false,
      cost: 0.0042,
      batchId: 'bj-op-delivered',
      durationMs: 39 * 60_000,
      bridge: {
        submittedAt: ago(80),
        terminalAt: ago(41),
        deliveredAt: ago(40),
        claimOpen: false,
        attempt: 1,
      },
    }),
    bridgedRow('op-bridged-lost', 8, {
      status: 'error',
      billed: false,
      usageEstimated: true,
      cost: 0,
      batchId: 'bj-op-lost',
      durationMs: 5 * 60_000,
      errorKind: 'submit_lost',
      bridge: {
        submittedAt: ago(300),
        terminalAt: ago(295),
        deliveredAt: null,
        claimOpen: false,
        attempt: 1,
      },
    }),
    // A walked turn (BR-5): its first attempt was cancelled at its deadline and the second one
    // served it. The request's latency is the whole turn's 3h 9m; the job that served it ran 12m.
    bridgedRow('op-bridged-walked', 7, {
      status: 'fallback',
      billed: true,
      usageEstimated: false,
      cost: 0.0042,
      batchId: 'bj-op-walked',
      durationMs: 189 * 60_000,
      routingReason: `explicit model bridge; fell back after: bridge_deadline@${LONG_MODEL}`,
      attemptFailures: [
        {
          index: 0,
          providerId: 'p1',
          model: LONG_MODEL,
          kind: 'bridge_deadline',
          dispatched: true,
        },
      ],
      bridge: {
        submittedAt: ago(30),
        terminalAt: ago(18),
        deliveredAt: ago(17),
        claimOpen: false,
        attempt: 2,
      },
    }),
    ...client.requestRows,
  ];

  const entry = {
    tier: 'nightly-reprocessing-batch-queue',
    providerId: 'p1',
    providerLabel: LONG_PROVIDER,
    modelId: 'm-0',
    modelLabel: LONG_MODEL,
  };
  const unbroken = { ...entry, modelId: 'm-1', modelLabel: UNBROKEN_MODEL_ID };
  client.bridgeHeldResult = {
    generatedAt: ago(0),
    running: 3,
    awaiting: 1,
    betweenEntries: 2,
    oldestRunningAt: ago(134),
    reservedCeilingMicros: 840_000,
    unboundedRunning: 1,
    entries: [
      { ...entry, running: 2, awaiting: 0, betweenEntries: 2, oldestRunningAt: ago(134) },
      { ...unbroken, running: 1, awaiting: 1, betweenEntries: 0, oldestRunningAt: ago(12) },
    ],
    truncated: false,
  };
  client.bridgeSummaryResult = {
    range: { from: ago(7 * 24 * 60), to: ago(0) },
    wait: {
      minSamples: BRIDGE_WAIT_MIN_SAMPLES,
      entries: [
        {
          ...entry,
          completed: 41,
          p50S: 38 * 60,
          p90S: 124 * 60,
          maxS: 362 * 60,
          open: 2,
          oldestOpenS: 134 * 60,
          failed: 1,
          expired: 0,
          deadlineCut: 3,
        },
        {
          ...unbroken,
          completed: 7,
          p50S: null,
          p90S: null,
          maxS: 541 * 60,
          open: 0,
          oldestOpenS: null,
          failed: 0,
          expired: 0,
          deadlineCut: 0,
        },
      ],
      truncated: false,
    },
    economics: {
      turns: 38,
      paidMicros: 4_231_000,
      syncEstimateMicros: 3_104_000,
      notCompared: { noSynchronousRate: 2, unknownOrEstimated: 1 },
      onEstimatedRates: 4,
    },
    undelivered: { resultJobs: 2, resultMicros: 62_000, noResultJobs: 1, noResultMicros: 3_100 },
  };
}

// The Live page's crowd (add-live-concurrency-view): `?live=crowd` is twelve active agents, one of
// them a burst of forty overlapping streams, on the longest realistic names, so the row cap, the
// lane cap, the density strip and the bounded scroll box are all in play. Times are relative to the
// load; the page is opened by hash (`#/live`).
if (params.get('live') === 'crowd') {
  const now = Date.now();
  const live = Array.from({ length: 12 }, (_, i) => ({
    id: `live-agent-${String(i)}`,
    name: i === 0 ? 'claude-code on a long-named workstation (production)' : `agent-${String(i)}`,
    harness: 'claude_code' as const,
    prefix: `poly_l${String(i)}`,
    lastUsedAt: null,
    createdAt: '2026-08-01T09:00:00.000Z',
    bridgeReady: false,
    modelListing: 'all' as const,
    maxRequestsPerMinute: null,
    maxConcurrent: null,
    silentAfterMinutes: null,
    defaultTierKey: null,
  }));
  client.agents = [...client.agents, ...live];
  const providers = ['openrouter', 'anthropic', 'openai', 'a-very-long-provider-label'];
  const burst = Array.from({ length: 40 }, (_, k) => ({ agent: 0, k }));
  const singles = Array.from({ length: 11 }, (_, i) => ({ agent: i + 1, k: i }));
  client.inflightResult = {
    available: true,
    truncated: false,
    items: [...burst, ...singles].map(({ agent, k }, n) => ({
      id: `live-req-${String(n)}`,
      startedAt: now - 1_000 - ((k * 1_300) % 52_000),
      decisionLayer: 'explicit' as const,
      tierAssigned: null,
      modelLabel: 'anthropic/claude-3-5-sonnet-20241022',
      providerLabel: providers[agent % providers.length]!,
      protocol: 'openai' as const,
      status: 'running' as const,
      agentId: `live-agent-${String(agent)}`,
      stream: k % 3 !== 0,
      firstTokenAt: k % 2 === 0 ? now - 500 - ((k * 700) % 20_000) : null,
    })),
  };
}

const store = createAppStore(client);
const host = document.getElementById('root');
if (!host) throw new Error('harness root missing');

// `live={false}` — no polling and no event stream. A layout suite must not race a timer.
render(
  () => (
    <AppProvider store={store}>
      <App live={false} />
    </AppProvider>
  ),
  host,
);

// Store handle for the overlay suite (phase2-responsive-overlays, task 9.1).
//
// Driving every overlay through the UI is not viable for an ENUMERATION: the six modal
// kinds are reached from six different pages behind buttons whose labels change, and a
// selector that silently matches nothing yields a test that passes without opening
// anything — which is exactly how a first pass at this measured only `newAgent` and
// concluded the modals were fine.
//
// Deliberately only on the harness, which the production build excludes
// (`rollupOptions.input`), so this cannot reach a shipped bundle. Assertions still run
// against the real rendered surface; this only decides WHICH surface is on screen.
(globalThis as unknown as { __harnessStore?: unknown }).__harnessStore = store;
if (params.get('live') !== null) {
  store.go('live');
  void store.loadInflight();
}

// Signals readiness to Playwright. Waits for FONTS, not just a paint: Geist's metrics
// decide every height and wrap point in this suite, and measuring against the fallback
// face silently produces different numbers.
void document.fonts.ready.then(() => {
  document.documentElement.dataset['harnessReady'] = 'true';
});
