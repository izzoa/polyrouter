import {
  connectionSnippet,
  isHarnessType,
  MODEL_STACK_DEFAULT_LIMIT,
  type ClientVersionMode,
  type ClientVersionSettings,
  type HarnessType,
  WORKLOAD_CLASSES,
  type WorkloadClass,
  isNonRoutableVariant,
  type TierBridgeCacheTtl,
  type ModelListing,
  type TierInteractiveMode,
} from '@polyrouter/shared';
import {
  createEventStream,
  type BatchNudge,
  type EventSourceFactory,
  type EventStreamHandle,
  type StreamHealth,
} from '../data/eventStream';
import { untrack } from 'solid-js';
import {
  kindAccessor,
  layerEntry,
  layerZ as zForIndex,
  promotedToDialog,
  supersededByDialog,
  topDialogRoot,
  type LayerEntry,
  type LayerKindSource,
  type LayerToken,
} from '../a11y';
import { createStore, produce, reconcile, type SetStoreFunction } from 'solid-js/store';
import {
  channelFields,
  FIELD_CHECKS,
  FIELD_IDS,
  focusFirstFailing,
  MODAL_FIELD_IDS,
  splitList,
  timeoutProblem,
  type FieldId,
} from './fieldChecks';
import { DEFAULT_PAGE, hashForPage, pageFromHash } from './route';
import { LIVE_WINDOW_DEFAULT, REVEAL_DEFAULT, type LiveGrouping } from '../data/live';
import {
  agentToRequestParams,
  filterToRequestParams,
  modeToRequestParams,
} from '../data/analytics';
import { stepTarget, type StepDirection } from '../data/step';
import {
  type BreakerSettings,
  EVENT_TYPES,
  type AdminInviteDto,
  type AdminUserDto,
  type RegistrationSettingsDto,
  isApiError,
  MAX_MODELS_PER_TIER,
  realClient,
  TIER_HEADER_NAME,
  type AgentDto,
  AgentLimitsDto,
  type AnalyticsSummary,
  type ApiBillingMode,
  type ApiClient,
  type ApiProviderKind,
  type AutoLayers,
  type BreakdownMetric,
  type BreakdownRow,
  type BudgetDto,
  type ChannelConfigInput,
  type ChannelDto,
  type ChannelTestResult,
  type CreateBudgetInput,
  type CreateProviderInput,
  type UpdateProviderInput,
  type UpdateTierInput,
  type ModelPricingInput,
  type KeyPresetDto,
  type ModelStackView,
  type OauthPresetDto,
  type PlanUsageHistoryDto,
  type ProviderDto,
  type AutoPerformance,
  type CalibrationEvent,
  type SemanticLearningStatus,
  type PricingStatus,
  type BodyCaptureStatus,
  type RequestBodyContent,
  type BatchJobsPage,
  type BatchesQuery,
  type BatchOriginFilter,
  type BridgeHeldView,
  type BridgeSummaryView,
  type InflightSnapshot,
  type RequestRow,
  type RuleDto,
  type TierDto,
  type TierEntryDto,
  type EntryMode,
  type TierEntryInput,
  type TimeseriesPoint,
  type UpdateBudgetInput,
  type UpdateChannelInput,
} from '../data/api';
import {
  applySettled,
  applyStarted,
  applyUpdated,
  applyStreamSnapshot,
  emptyStream,
  inflightDisplay,
  type InflightDisplayRow,
  reconcile as reconcileInflightState,
  type StreamState,
} from '../data/inflight';
import {
  BATCH_POLL_MS,
  batchDisplay,
  emptyBatchBand,
  foldBatch,
  reconcileBatch,
  type BatchBandState,
  type BatchDisplayRow,
} from '../data/batchBand';
import { BRIDGE_SUMMARY_POLL_MS } from '../data/bridgeInsights';
import { assignSlots, drawnKeys, type SlotMemory } from '../data/modelStack';
import { effectiveRuleOrder } from '../data/bandTargets';
import { basisToSend } from '../data/budgetForm';
import { billingLabel } from '../data/providerBilling';

/** A band rule belongs to the (band, scope) selection (add-workload-scoped-bands):
 * scope null → the GENERIC rules (no class); a class → that class's rules only. */
function bandRuleInScope(
  r: { matchType: string; workloadClass?: string | null },
  band: 'auto_high' | 'auto_low',
  scope: string | null,
): boolean {
  if (r.matchType !== band) return false;
  const cls = r.workloadClass ?? null;
  return scope === null ? cls === null : cls === scope;
}
import { BASE_URL } from '../data/catalog';
import { rangeToParams } from '../data/range';
import {
  budgetFingerprint,
  createBudgetProgressLoader,
  type BudgetProgressEntry,
} from '../data/budgetProgress';
import type {
  Agent,
  AuthView,
  BudgetForm,
  ChannelForm,
  Harness,
  LoginConfig,
  Model,
  ModalKind,
  OnboardingState,
  Page,
  Provider,
  ProviderForm,
  ProviderKindId,
  ProviderStatus,
  Range,
  RequestFilter,
  RequestMode,
  RoutingSection,
  SessionInfo,
  Theme,
} from '../types';

/** Rows fetched per page of the requests list / "Load more". */
const REQUEST_PAGE_SIZE = 25;
/** The Overview agent strip asks for the API's hard cap EXPLICITLY
 * (add-agent-request-attribution). The endpoint's default is 10 ranked by spend,
 * which truncates out a high-volume agent on free or cached routes — the exact
 * row the strip exists to surface. */
const AGENT_STRIP_LIMIT = 100;
/** The Overview chart card's two views (add-model-stack-chart D4): the requests-over-time chart
 * (the default, and what the card always drew) or cumulative usage by model. */
export type OverviewChartView = 'requests' | 'by-model';
/** Cost breakdown dimensions the dashboard renders (the tier dimension is unused). */
type CostDimension = 'model' | 'provider' | 'agent';

/** Frozen window for the requests list — appends reuse it so a moving clock never
 * shifts the range and skips/duplicates boundary rows. */
export interface RequestWindow {
  from: string;
  to: string;
  filter: RequestFilter;
  /** The mode the window was frozen under (add-batch-inference), so the
   * new-rows probe counts exactly what the list would show. */
  mode: RequestMode;
  /** The agent the window was frozen under (add-agent-request-attribution).
   * On the window for the same reason `mode` is: the freshness probe builds its
   * query from here, and a probe that ignored the agent would announce "N new"
   * for traffic the user has filtered out. `null` = no selection. */
  agentId: string | null;
}

/** A toast's role (adopt-design-tokens-v2 D13). A `confirm` toast confirms a completed action
 * in the polite `role="status"` region and clears after 4s; a `failure` toast reports a
 * failure that has no inline home yet in the `role="alert"` region and clears after 8s. */
export type ToastKind = 'confirm' | 'failure';

export interface ToastMessage {
  kind: ToastKind;
  text: string;
}

/** How long each kind stays, in ms, while neither hovered nor focused (dashboard-core "A toast
 * gives its reader time"). */
export const TOAST_MS: Readonly<Record<ToastKind, number>> = { confirm: 4000, failure: 8000 };

/** A second action in the shared destructive confirmation, such as Keep until retention
 * (adopt-red-destructive-actions D6). It takes the commit's busy and failure path: awaited,
 * with its own progressive label, never fired after the dialog closes. */
export interface DestructiveSecondary {
  label: string;
  busyLabel: string;
  run: () => Promise<void>;
}

/** How a tier's bridge write ended (add-batch-bridge). `openBridgedJobs` is the count the server
 * reports when a tier is turned off: bridged jobs still open, still delivered to their agents. A
 * refusal carries the server's reason, which names the unmet condition; `deadlineRefused` says the
 * condition was the per-attempt deadline's, so the field that holds it states it
 * (add-bridge-fallback). */
export type TierBridgeResult =
  | { ok: true; openBridgedJobs: number | null }
  | { ok: false; message: string; deadlineRefused?: boolean };

/** One request to the shared destructive confirmation (`components/ConfirmDialog.tsx`,
 * adopt-red-destructive-actions D6), opened with `app.confirmDestructive`. */
export interface DestructiveRequest {
  /** The action and the resource, e.g. `Delete agent "ci-bot"?`. It is also the dialog's
   * accessible name, unless `label` is given. */
  title: string;
  /** The consequence, as a forward-looking guarantee (D7): never "immediately" or "now". */
  body: string;
  /** The commit's verb, e.g. `Delete agent`, never `OK`. */
  commitLabel: string;
  /** The commit's progressive label while `run` is in flight, e.g. `Deleting…`. */
  busyLabel: string;
  /** The accessible name, when it must differ from the title. Only the two dialogs that moved
   * onto the shared one pass it (`Cancel batch`, `Disable body capture`), so they keep the
   * names that selectors, pins and fixtures key on. */
  label?: string;
  /** The dismissing action's label. `Cancel` when omitted. */
  dismissLabel?: string;
  secondary?: DestructiveSecondary;
  /** The commit's request. It rejects on failure, with the reason the dialog's alert names,
   * and reports that failure nowhere else (no toast, no page or card error). */
  run: () => Promise<void>;
  /** Where focus goes when a commit removed the control that opened the dialog: a stable
   * `tabindex="-1"` element on the same surface (D8). */
  fallbackFocus: () => HTMLElement | null;
}

/** How a destructive store method reports its outcome (adopt-red-destructive-actions D6).
 * Passed by the shared dialog's `run`, it makes the method reject on failure with the reason
 * the dialog's alert names, and report that failure nowhere else: no toast, and no
 * `ua.error`, `bc.error` or `selBodies.error` behind the dialog. On success the method keeps
 * its success toast and its list or state update. Without it, a method keeps its own channel. */
export interface DestructiveCall {
  readonly from: 'dialog';
}
export const FROM_DIALOG: DestructiveCall = { from: 'dialog' };

/** What a model's Remove trigger hands `removeUnlistedModel` (adopt-red-destructive-actions
 * task 4.2): the store opens the confirmation, but it cannot reach the page's DOM, so the
 * trigger says where focus lands when the removal took its row (D8). */
export interface RemoveTrigger {
  readonly fallbackFocus: () => HTMLElement | null;
}

/** A bridge read as the store keeps it (add-bridge-dashboard D16). A failed read keeps the last
 * `data`, records `error` and leaves `loadedAt` where it was, so a surface can say how old its
 * figures are. */
export interface BridgeSlice<T> {
  data: T | null;
  /** When the figures held were read, in `Date.now()` milliseconds; null before a first read. */
  loadedAt: number | null;
  error: string | null;
  loading: boolean;
}

export interface AppState {
  // chrome / navigation
  page: Page;
  theme: Theme;
  /** The sidebar setup-guide card was dismissed (persisted per browser). */
  setupDismissed: boolean;
  range: Range;
  /** The Routing page's active tab (redesign-auto-routing-pipeline). Both tabs are
   * always offered, so this is exactly what renders — a session-scoped choice that
   * survives in-app navigation and is never written to the URL. */
  routingSection: RoutingSection;
  /** Auto-performance section (add-auto-performance-view), Routing-local range. */
  autoPerf: {
    data: AutoPerformance | null;
    loaded: boolean;
    error: string | null;
    range: Range;
  };
  /** add-bridge-dashboard D16: what the batch bridge holds right now, read only for the Batches
   * page. */
  bridgeHeld: BridgeSlice<BridgeHeldView>;
  /** The bridge over the Batches page's own range, never the global Observe range. */
  bridgeSummary: BridgeSlice<BridgeSummaryView> & { range: Range };
  /** The Batches page's origin filter: kept across pages, reset with the account, stored
   * nowhere. */
  batchesOrigin: BatchOriginFilter;
  /** Overview's agent strip (add-agent-request-attribution): per-agent request
   * counts for the SELECTED range, ranked by requests. Its own slice, NOT
   * `analyticsBreakdown.agent` — that one follows the shared spend/tokens
   * preference, and a volume strip must not inherit a spend ranking. */
  agentStrip: BreakdownRow[];
  agentStripLoaded: boolean;
  /** A FAILED strip load is not a slow one. Without this the strip renders its
   * loading state forever, which reads as "still working" rather than "this did
   * not load" — an absence presented as progress. */
  agentStripError: string | null;
  /** True when the request hit the cap, so the UI can disclose a top-N rather
   * than present a partial list as complete. */
  agentStripTruncated: boolean;
  reqFilter: RequestFilter;
  /** The selected agent for the requests listing, or null for all
   * (add-agent-request-attribution). Independent of `reqFilter` and `reqMode`
   * so all three compose. Identity-scoped: an agent id belongs to ONE tenant,
   * so unlike `reqFilter` it is cleared on a principal change. */
  reqAgentId: string | null;
  /** add-batch-inference: the Requests page's execution-mode partition. Orthogonal
   * to `reqFilter` — one asks "how was it routed", the other "how was it run". */
  reqMode: RequestMode;
  selId: string | null;
  /** The inspector's retained copy of the selected request (add-docked-inspector design D7):
   * captured from the loaded row on select and on every step, replaced by the newer same-id
   * row of a later load, and NEVER cleared by that row's absence — a refresh, a filter, the
   * "N new" offer or a failed read that drops it leaves the inspector open on it. The inspector
   * renders this, so it is the open-inspector signal; the row's Selected state still compares
   * `selId`. Identity-scoped with `selId` and `selBodies`: `select(null)`, `setPage` and the
   * identity reset clear all three in one write. A recorded request is immutable (invariant 4),
   * so keeping it is never "stale as current"; the one in-place row write, a payload delete,
   * patches it too. */
  selRecord: RequestRow | null;
  /** How many steps of the selection have happened (add-docked-inspector design D10): bumped by
   * `stepSelection` alone — a row's arrow key, or Previous / Next — and never by opening a row,
   * closing, a load or a live-band change. The inspector's step announcement watches it, so only
   * a step is announced. A count, not a record: it names no request and no owner. */
  stepSeq: number;
  /** The one toast showing, if any. Its `kind` picks the region it lands in (D13). A toast of
   * the other kind raised meanwhile waits for this one's time (`showToast`), so neither cuts the
   * other short. */
  toast: ToastMessage | null;
  modal: ModalKind | null;
  /** The shared destructive confirmation's one request, while it is open
   * (adopt-red-destructive-actions D6). One slot: a second request is ignored. */
  destructive: DestructiveRequest | null;

  /** Narrow-width navigation (phase1-responsive-dashboard-layout). Below the locked
   * `narrow` threshold the sidebar collapses to an icon rail; this is the user-driven
   * expanded state, which overlays the page content. It is UI state, not layout — the
   * layout adaptation itself is declarative CSS. */
  /** Open overlay layers, most-recently-registered LAST — the registry the arbiter
   * resolves "topmost" from (centralize-overlay-layering). Not reactive-rendered; held
   * here so one fact drives keyboard, pointer and paint order. */
  layers: LayerEntry[];

  navExpanded: boolean;
  /** The viewport is at or above the locked dock threshold ({@link DOCK_QUERY}), as the
   * shell's `matchMedia` listener last read it (add-docked-inspector D4). A viewport fact, not
   * identity-scoped; `false` until {@link AppStore.followDockViewport} runs, so a store built
   * without the shell (and every happy-dom suite, whose viewport is 1024px) sees the modal
   * inspector. */
  dockViewport: boolean;
  /** The account menu's open state, lifted out of `UserMenu` so overlay layering can be
   * decided by STATE rather than by document-listener registration order (the contract
   * `dialogKeyboard` states). The account menu lives inside the expanded nav, so the nav's
   * Escape handling must stand down while the menu owns the key. */
  accountMenuOpen: boolean;

  // auth / account (realized)
  authView: AuthView;
  authError: string | null;
  authBusy: boolean;
  session: SessionInfo | null;
  loginConfig: LoginConfig | null;

  // realized data slices — initialize EMPTY, loaded from the API on `ready`
  agents: Agent[];
  agentsError: string | null;
  /** Per-agent bridge-ready write status (add-batch-bridge), keyed by agent id: `saving` while
   * its PATCH is in flight (the switch is locked, so a double press cannot send two), and
   * `failed` after one the server did not accept, until the next try. In place only: the
   * row says the change was not saved, and no toast repeats it. */
  agentBridgeSaving: Record<string, boolean>;
  agentBridgeFailed: Record<string, boolean>;
  /** The same two for the per-agent Model list write (add-model-listing-scope). */
  agentListingSaving: Record<string, boolean>;
  agentListingFailed: Record<string, boolean>;
  agentSilenceSaving: Record<string, boolean>;
  agentSilenceFailed: Record<string, boolean>;
  /** The Agents page's own read of the tier keys (add-agent-default-tier): null until one
   * succeeds and after one fails, so a pin is only called missing on a current list. */
  agentTierKeys: string[] | null;
  agentTierKeysFailed: boolean;
  agentDefaultTierSaving: Record<string, boolean>;
  /** The choice a failed save asked for, kept for Retry. */
  agentDefaultTierFailed: Record<string, { tierKey: string | null } | undefined>;
  /** The same two for the per-agent request-limits write
   * (add-agent-rate-and-concurrency-caps). */
  agentLimitsSaving: Record<string, boolean>;
  agentLimitsFailed: Record<string, boolean>;
  /** Per-agent recent (24h) request count + spend, keyed by agent id — the `agent`
   * analytics breakdown, loaded on the Agents page. `agentStatsLoaded` distinguishes a
   * genuine zero (loaded, no activity) from figures not loaded yet; once set it stays set
   * through a reload (a refetch keeps the previous figures until the new ones commit), and
   * only the identity-scope reset clears it (adopt-figure-states D5). */
  agentStats: Record<string, { requests: number; spend: number }>;
  agentStatsLoaded: boolean;
  /** A per-agent figures read is in flight. */
  agentStatsLoading: boolean;
  /** The last per-agent figures read failed: set on a failed load, cleared when the next
   * load starts and on success. The page then removes the figures that read would have
   * replaced and shows a failure notice with Retry. */
  agentStatsError: string | null;
  providers: Provider[];
  providersError: string | null;
  /** add-provider-health-signals: providers whose post-reconnect Test is in flight
   * (the card reads "Reconnected — checking…"); cleared when that Test settles. */
  reconnectChecking: string[];
  models: Record<string, Model[]>;

  // user administration (admin-only Users page + public accept-invite)
  ua: {
    users: AdminUserDto[];
    invites: AdminInviteDto[];
    reg: RegistrationSettingsDto | null;
    loading: boolean;
    error: string | null;
    inviteEmail: string;
    inviteBusy: boolean;
    /** Shown once after issuing: the copyable link + whether email went out. */
    issued: { email: string; link: string; emailSent: boolean } | null;
  };
  /** Raw invite token captured from /accept-invite (scrubbed from the URL). */
  inviteToken: string | null;
  /** Accept-invite form. */
  ai: { name: string; password: string; busy: boolean; error: string | null };

  // realized modal/form state
  na: { name: string; harness: Harness; busy: boolean; error: string | null };
  // Shared by the create AND edit provider modals. `editingId` set ⇒ edit mode (submit
  // PATCHes). `hadCredential`/`clearCredential` drive the write-only credential UX: blank
  // preserves the stored key, the explicit clear sends an empty credential.
  np: ProviderForm & {
    busy: boolean;
    error: string | null;
    editingId: string | null;
    hadCredential: boolean;
    clearCredential: boolean;
    /** The kind the provider had when edit opened — so the kind-change note (what the new kind
     * does to model prices) shows only on a real kind change. */
    origKind: ProviderKindId;
    /** stop-pricing-subscriptions D13: how a `custom` provider is billed, as the Billing control
     * has it picked, and the value the dialog opened with (`per_token` for a new provider and
     * for every other kind). The PATCH carries `billingMode` only for a `custom` form and only
     * when it differs from `origBillingMode`. */
    billingMode: ApiBillingMode;
    origBillingMode: ApiBillingMode;
    /** Set when editing an OAuth-connected row (add-chatgpt-responses): endpoint/
     * kind/protocol are preset-pinned server-side, so the edit submits a NAME-ONLY
     * patch (credential rotate/clear still follows the SO-1 rules) and the modal
     * renders those fields read-only. */
    oauthPreset: string | null;
    /** add-key-subscription-presets: set when editing a key-preset row. Endpoint, kind and
     * protocol are pinned server-side, so the modal renders them read-only and the PATCH
     * carries only the fields that changed. */
    keyPreset: string | null;
    /** add-auto-prune-unlisted-models: the edit-only toggle, and the value the modal
     * opened with — the PATCH carries the field only when it changed. */
    autoPruneUnlisted: boolean;
    origAutoPruneUnlisted: boolean;
    /** allow-preset-client-identity: the edit-only identity-imitation switch, the value the
     * modal opened with (sent only when changed), and the imitated client's label (null =
     * the provider's preset declares none, so no switch is shown). */
    imitateClientIdentity: boolean;
    origImitateClientIdentity: boolean;
    clientIdentity: { label: string } | null;
    /** add-subscription-usage-history: the edit-only usage-schedule switch, the value the modal
     * opened with (sent only when changed), and whether the provider has a usage endpoint at all
     * (`planUsageRefresh` non-null): without one, no switch is shown. */
    checkPlanUsage: boolean;
    origCheckPlanUsage: boolean;
    planUsageSource: boolean;
  };
  /** Transient key-reveal — raw key/snippet live here ONLY, never persisted. */
  kr: { title: string; key: string; snippet: string; harness: Harness };
  /** Subscription-OAuth connect wizard (add-subscription-oauth). `active` holds the
   * server-minted session; `pasted` is credential material — cleared after submit,
   * never persisted. */
  ow: {
    presets: OauthPresetDto[];
    active: {
      preset: string;
      sessionId: string;
      authorizeUrl: string;
      reauthorizeProviderId: string | null;
    } | null;
    pasted: string;
    busy: boolean;
    error: string | null;
    /** "Other subscription (advanced)" — the classic paste form instead of a preset. */
    advanced: boolean;
    /** Reconnect mode (add-provider-health-signals): the provider being renewed in
     * place. While set, the modal shows ONLY the sign-in steps for it — independent
     * of the preset list (a reconnect works even for a since-disabled preset) and of
     * the "advanced" paste toggle. */
    reconnect: { providerId: string; name: string } | null;
    /** allow-preset-client-identity: the connect wizard's identity step. Set when a preset
     * that declares a client identity is picked; `optIn` is the (consented) switch, off until
     * the user confirms. Null = the preset list is showing. */
    identity: { preset: string; label: string; optIn: boolean } | null;
  };

  /** Key-subscription connect form (add-key-subscription-presets). `presets` is the server's
   * offered list (empty = the failure fallback, cards hidden). `preset` is the chosen card, or
   * null while the card list shows. `key` is CREDENTIAL MATERIAL: cleared after every submit
   * attempt and with the modal, never persisted. The whole slice is in-memory only. */
  kp: {
    presets: KeyPresetDto[];
    preset: string | null;
    /** The chosen region id; '' until picked (a sole region is pre-selected on choosing). */
    region: string;
    name: string;
    key: string;
    /** The terms-risk acknowledgement; starts unchecked. */
    ack: boolean;
    /** The identity-imitation opt-in (add-key-preset-identity-optin D2): off, set only by the
     * consent confirmation, cleared with the rest of the form. */
    imitate: boolean;
    busy: boolean;
    error: string | null;
  };

  /** The subscription picker (redesign-subscription-picker, design D6): the chosen preset id
   * (unique across the OAuth and key registries), the narrow-layout step, and whether the user
   * made the choice (an automatic first-plan choice follows the lists as they load; a user's
   * choice is kept). */
  sp: { chosen: string | null; step: 'list' | 'detail'; picked: boolean };

  // Observe (analytics) slices — fetched from /api/analytics (#17). Each carries
  // loading + error; a per-shared-slice `generation` guard discards stale replies.
  analyticsSummary: AnalyticsSummary | null;
  analyticsSummaryLoading: boolean;
  analyticsSummaryError: string | null;
  analyticsSeries: TimeseriesPoint[];
  analyticsSeriesLoading: boolean;
  analyticsSeriesError: string | null;
  /** A read has committed `analyticsSeries` (adopt-figure-states D5): an empty series is a
   * measured empty range only once it has; before that it is loading, never "no requests". */
  analyticsSeriesLoaded: boolean;
  analyticsBreakdown: { model: BreakdownRow[]; provider: BreakdownRow[]; agent: BreakdownRow[] };
  analyticsBreakdownLoading: boolean;
  analyticsBreakdownError: string | null;
  /** What the Costs breakdown panels are ranked by. ONE selection for all three: three
   * independent metric states on one screen is more machinery than the question deserves,
   * and re-ranking model/provider/agent together is what makes the comparison legible. */
  breakdownMetric: BreakdownMetric;
  /** The `{range, metric}` the loaded rows actually belong to.
   *
   * Rows stay on screen while a refetch is in flight, so without this a flip of the
   * selector would relabel dollar values under a "tokens" heading until the new response
   * landed. The panel renders only when this matches the current selection. */
  breakdownLoadedFor: { range: Range; metric: BreakdownMetric } | null;
  /** Which view the Overview's chart card shows (add-model-stack-chart D4): the requests-over-time
   * chart, or cumulative usage by model. A DISPLAY preference: it lasts the session, is never
   * stored, and is kept across an account change. The by-model read below is made only while this
   * is `by-model` AND the Overview is the open page (`modelStackShown`). */
  overviewChartView: OverviewChartView;
  /** The by-model read's last committed answer (add-model-stack-chart D5), or null before one.
   * Per-bucket values; the chart cumulates them. Identity data: names are tenant data. */
  modelStack: ModelStackView | null;
  modelStackLoading: boolean;
  modelStackError: string | null;
  /** What the committed `modelStack` was read for. `range` and `metric` decide whether it may be
   * drawn under the current selection (figures for another metric or range are labelled wrongly,
   * so they are never shown, as `breakdownLoadedFor` does for the card); `from` and `to` are the
   * window it was read over, which the chart uses as its x extent (never the clock at render). A
   * poll moves `to` and nothing else, so it keeps the chart on screen. It is cleared, with the
   * figures, when the view or the Overview is left, so a read made on return is a first load. */
  modelStackLoadedFor: { range: Range; metric: BreakdownMetric; from: string; to: string } | null;
  /** Which colour slot each drawn model holds, for the session (design D6). Memory, never
   * persisted; cleared at an account change. */
  modelStackSlots: SlotMemory;
  /** Overview's unfiltered first-6 — independent of the Requests page's window. */
  recentRequests: RequestRow[];
  recentRequestsLoading: boolean;
  recentRequestsError: string | null;
  /** A read has committed `recentRequests`, so an empty list is a measured one (D5). */
  recentRequestsLoaded: boolean;
  /** add-inflight-requests: live in-flight rows merged above the recent list. */
  inflightRows: InflightDisplayRow[];
  /** add-live-concurrency-view: the completeness of the last in-flight read (the Live page's
   * degraded / truncated / approximate-total figures); null before any read. */
  inflightMeta: { available: boolean; truncated: boolean; total: number | null } | null;
  /** The durable rows of the Live page's window (settled bars), and whether a read committed. */
  liveRows: RequestRow[];
  liveRowsLoaded: boolean;
  liveRowsError: string | null;
  /** Live page display preferences, kept for the session like `reqFilter`. */
  liveGrouping: LiveGrouping;
  liveWindowMs: number;
  liveRevealed: number;
  /** add-batch-inference: live batch JOB rows — a SECOND live partition, combined
   * with `inflightRows` only at render (D11). */
  batchRows: BatchDisplayRow[];
  /** Live-view transport health (phase2-add-dashboard-event-stream). */
  streamHealth: StreamHealth;
  /** When the live stream last delivered a DATA event (every event but `heartbeat` and
   * `resync`), or `null` — the Live lamp blinks on each new stamp (adopt-design-tokens-v2
   * D12). Only the current identity's stream writes it, and closing the stream or crossing an
   * identity clears it, so the next stream never blinks on a stale stamp. */
  lastDataEventAt: number | null;
  requestList: RequestRow[];
  requestListLoading: boolean;
  requestListError: string | null;
  requestCursor: string | null;
  requestWindow: RequestWindow | null;
  /** Set when an append STARTS (add-requests-freshness). Not on commit: while "Load more"
   * is in flight a commit-time flag still reads false, so a poll or nudge could reset the
   * list, discard the append, and silently undo the click the user just made. */
  requestsPaged: boolean;
  /** Requests newer than the frozen window, for the "N new" disclosure. `atLeast` when the
   * probe hit its cap; `unknown` when it failed — a failed probe must not read as "nothing
   * new", which would present a stale list as current. */
  requestsNew: { count: number; atLeast: boolean; unknown: boolean } | null;

  // Routing config (#20) — loaded on the Routing page mount. `tierEntries` is the
  // (optimistic) ordered chain per tier id; `confirmedEntries` is the last
  // server-CONFIRMED order per tier (the rollback target); `allModels` feeds the
  // picker + labels/prices.
  routingTiers: TierDto[];
  tierEntries: Record<string, TierEntryDto[]>;
  /** The last SERVER-CONFIRMED chain per tier — `{modelId, mode}`, not bare ids,
   * so a rollback restores reservations as well as order (add-batch-mode-routing). */
  confirmedEntries: Record<string, TierEntryInput[]>;
  allModels: Model[];
  rules: RuleDto[];
  /** Band-targets section state (add-band-target-ui): PER-BAND busy +
   * row-scoped errors, and the section-level UNVERIFIED flag (a write landed
   * or may have landed but verification failed — display can't claim truth). */
  bt: {
    busy: { auto_high: boolean; auto_low: boolean };
    errors: { auto_high: string | null; auto_low: string | null };
    /** The SCOPE of the write that raised `errors[band]` (add-workload-scoped-
     * bands): null = the generic row, else the class — a failed scoped write
     * shows under ITS row, never under the generic one. */
    errorScope: { auto_high: string | null; auto_low: string | null };
    unverified: boolean;
  };
  /** Workload-targets card state (add-workload-routing D6): PER-CLASS busy +
   * row-scoped errors and the section-level UNVERIFIED flag — the band
   * card's contract, keyed by taxonomy class. */
  wt: {
    busy: Record<WorkloadClass, boolean>;
    errors: Record<WorkloadClass, string | null>;
    unverified: boolean;
  };
  autoLayers: AutoLayers | null;
  /** Threshold-calibration history (add-auto-threshold-calibration). */
  calHistory: { rows: CalibrationEvent[]; loaded: boolean; error: string | null };
  /** L2 semantic-learning card state (add-semantic-dashboard). */
  semLearn: { status: SemanticLearningStatus | null; loaded: boolean; error: string | null };
  /** Pricing-catalog panel state (add-pricing-refresh-ui). */
  pc: {
    status: PricingStatus | null;
    loaded: boolean;
    loadError: string | null;
    refreshError: string | null;
    busy: boolean;
  };
  breaker: {
    status: BreakerSettings | null;
    loading: boolean;
    saving: boolean;
    loadError: string | null;
    saveError: string | null;
  };
  clientVersions: {
    status: ClientVersionSettings | null;
    loading: boolean;
    saving: boolean;
    loadError: string | null;
    saveError: string | null;
  };
  /** Instance timeout defaults (fix-long-call-timeouts) — provider-form
   * placeholders; null until fetched. */
  tdefaults: { firstByteTimeoutMs: number; idleTimeoutMs: number } | null;
  /** Body-capture card state (add-body-capture). */
  bc: {
    status: BodyCaptureStatus | null;
    loaded: boolean;
    error: string | null;
    busy: boolean;
  };
  /** Inspector Payload section (add-body-capture): the SELECTED request's
   * lazily-fetched bodies; null until expanded, cleared on re-select. */
  selBodies: { rows: RequestBodyContent[] | null; loading: boolean; error: string | null };
  routingLoading: boolean;
  routingError: string | null;
  /** New header-rule form: a tier-header value routed to a target tier key. */
  rf: { value: string; target: string; busy: boolean; error: string | null };
  /** New-tier form. */
  tf: { key: string; displayName: string; busy: boolean; error: string | null };

  // Budgets (#20) — Limits page.
  budgets: BudgetDto[];
  budgetProgress: Record<string, BudgetProgressEntry>;
  budgetsLoading: boolean;
  budgetsError: string | null;
  bf: BudgetForm;

  // Notification channels (#20) — Settings page (also feeds the budget notify
  // picker). `channelTests` holds the last inline test-send result per channel;
  // `channelTesting` is the per-channel test-send in-flight guard (no double-fire).
  channels: ChannelDto[];
  channelsLoading: boolean;
  channelsError: string | null;
  channelTests: Record<string, ChannelTestResult>;
  channelTesting: Record<string, boolean>;
  /** Per-channel enable-toggle in-flight guard (coalesce rapid clicks). */
  channelToggling: Record<string, boolean>;
  cf: ChannelForm;

  // onboarding (realized, failure-aware)
  ob: OnboardingState;

  /** Entry-field check messages (adopt-design-tokens-v2 task 8.2, design.md D20), keyed by
   * the field's DOM id (`fieldChecks.ts`). A field's own check fills its slot on blur and on
   * submit and clears it once the value passes; a failure only the server reports names no
   * field and stays in its form's `error`. */
  fieldErrors: Partial<Record<FieldId, string>>;
}

export interface ProviderKindDef {
  id: ProviderKindId;
  name: string;
  desc: string;
  field: string;
  ph: string;
}

export const PROVIDER_KINDS: ProviderKindDef[] = [
  {
    id: 'api',
    name: 'API key',
    desc: 'OpenAI, Anthropic, DeepSeek, Groq… pay per token',
    field: 'API key',
    ph: 'sk-…',
  },
  {
    id: 'sub',
    name: 'Subscription',
    desc: 'Reuse a flat-rate plan: ChatGPT, Claude or a coding plan (check ToS)',
    field: 'Session credential',
    ph: 'paste from provider',
  },
  {
    // `field`/`ph` label the CREDENTIAL input — the Base URL has its own dedicated
    // field in the form (a 'Base URL' value here would label the key field wrongly).
    id: 'custom',
    name: 'Custom endpoint',
    desc: 'Any OpenAI/Anthropic-compatible base URL',
    field: 'API key',
    ph: 'sk-… or bearer token',
  },
  {
    id: 'local',
    name: 'Local',
    desc: 'Ollama, LM Studio, llama.cpp — free, on this box',
    field: 'API key',
    ph: 'usually empty for local runtimes',
  },
];

const UI_TO_API_KIND: Record<ProviderKindId, ApiProviderKind> = {
  api: 'api_key',
  sub: 'subscription',
  custom: 'custom',
  local: 'local',
};

/** API provider kind → the prototype's UI kind id. */
export function apiKindToUi(kind: string): ProviderKindId {
  return kind === 'api_key'
    ? 'api'
    : kind === 'subscription'
      ? 'sub'
      : kind === 'local'
        ? 'local'
        : 'custom';
}

/** Human label for a stored (API) provider kind. */
export function providerKindLabel(kind: string): string {
  return kind === 'api_key'
    ? 'API key'
    : kind === 'subscription'
      ? 'subscription'
      : kind === 'custom'
        ? 'custom endpoint'
        : kind === 'local'
          ? 'local'
          : kind;
}

/** True for provider kinds whose model prices the user edits directly (#18 §7.7). */
export function isPriceEditableKind(kind: string): boolean {
  return kind === 'custom' || kind === 'local';
}

/** Delegates to the canonical shared snippet builder (spec §2.1). Server-returned
 * snippets are preferred; this is a display fallback. */
export function snippetFor(harness: HarnessType, key: string): string {
  return connectionSnippet(harness, BASE_URL, key);
}

function toHarness(value: string): Harness {
  return isHarnessType(value) ? value : 'curl';
}

function asStatus(value: string): ProviderStatus {
  return value === 'ok' || value === 'error' ? value : 'unknown';
}

function toAgent(a: AgentDto): Agent {
  return {
    id: a.id,
    name: a.name,
    harness: toHarness(a.harness),
    prefix: a.prefix,
    lastUsedAt: a.lastUsedAt,
    createdAt: a.createdAt,
    bridgeReady: a.bridgeReady,
    modelListing: a.modelListing,
    silentAfterMinutes: a.silentAfterMinutes,
    defaultTierKey: a.defaultTierKey,
    autoThinkingEffort: a.autoThinkingEffort ?? null,
    maxRequestsPerMinute: a.maxRequestsPerMinute,
    maxConcurrent: a.maxConcurrent,
  };
}

/** What a Refresh usage press came to: done, or the reason it was not, in words. */
export type PlanUsageRefreshOutcome = { ok: true } | { ok: false; reason: string };

function toProvider(p: ProviderDto): Provider {
  return {
    id: p.id,
    name: p.name,
    kind: p.kind,
    protocol: p.protocol,
    baseUrl: p.baseUrl,
    status: asStatus(p.status),
    hasCredential: p.hasCredential,
    oauthPreset: p.oauthPreset,
    keyPreset: p.keyPreset ?? null,
    credentialExpiresAt: p.credentialExpiresAt,
    credentialError: p.credentialError,
    firstByteTimeoutMs: p.firstByteTimeoutMs,
    idleTimeoutMs: p.idleTimeoutMs,
    billingMode: p.billingMode ?? 'per_token',
    autoPruneUnlisted: p.autoPruneUnlisted ?? true,
    imitateClientIdentity: p.imitateClientIdentity ?? false,
    clientIdentity: p.clientIdentity ?? null,
    planCooldown: p.planCooldown,
    planUsage: p.planUsage ?? null,
    planUsageRefresh: p.planUsageRefresh ?? null,
    checkPlanUsage: p.checkPlanUsage ?? true,
    termsRiskAcknowledgedAt: p.termsRiskAcknowledgedAt ?? null,
    createdAt: p.createdAt,
    health: p.health,
  };
}

function errMessage(e: unknown): string {
  if (isApiError(e)) return e.message;
  if (e instanceof Error) return e.message;
  return 'Unexpected error';
}

function emptyProviderForm(): ProviderForm {
  return {
    name: '',
    kind: 'api',
    protocol: 'openai_compatible',
    baseUrl: '',
    credential: '',
    firstByteTimeoutS: '',
    idleTimeoutS: '',
  };
}

/** Fresh create/edit-provider modal state (shared `np`). */
/** Persisted per browser, like the theme — storage failures just mean no persistence. */
function readSetupDismissed(): boolean {
  try {
    return localStorage.getItem('polyrouter-setup-dismissed') === '1';
  } catch {
    return false;
  }
}

function emptyNp(): AppState['np'] {
  return {
    ...emptyProviderForm(),
    busy: false,
    error: null,
    editingId: null,
    hadCredential: false,
    clearCredential: false,
    origKind: 'api',
    billingMode: 'per_token',
    origBillingMode: 'per_token',
    oauthPreset: null,
    keyPreset: null,
    autoPruneUnlisted: true,
    origAutoPruneUnlisted: true,
    imitateClientIdentity: false,
    origImitateClientIdentity: false,
    clientIdentity: null,
    checkPlanUsage: true,
    origCheckPlanUsage: true,
    planUsageSource: false,
  };
}

/**
 * The PATCH for a key-preset row's Edit (add-key-subscription-presets task 9.4): only the
 * fields that changed. Endpoint, kind and protocol never ride along (they are pinned
 * server-side); name and the two patience overrides are sent only when they differ from the
 * row the dialog opened on. The credential, the prune toggle and the identity switch are
 * added by the caller under their own changed-only rules.
 */
function keyPresetPatch(form: AppState['np'], original: Provider | undefined): UpdateProviderInput {
  const patch: UpdateProviderInput = {};
  const name = form.name.trim();
  if (original === undefined || name !== original.name) patch.name = name;
  const firstByte = parseTimeoutS(form.firstByteTimeoutS, 'First-byte patience') ?? null;
  if (original === undefined || firstByte !== original.firstByteTimeoutMs) {
    patch.firstByteTimeoutMs = firstByte;
  }
  const idle = parseTimeoutS(form.idleTimeoutS, 'Idle patience') ?? null;
  if (original === undefined || idle !== original.idleTimeoutMs) patch.idleTimeoutMs = idle;
  return patch;
}

/** Parse a patience field (SECONDS text) → ms; '' = absent; invalid/out-of-range
 * throws the inline-error message (fix-long-call-timeouts). */
function parseTimeoutS(raw: string, label: string): number | undefined {
  const problem = timeoutProblem(raw, label);
  if (problem !== null) throw new Error(problem);
  const t = raw.trim();
  return t === '' ? undefined : Number(t) * 1000;
}

function buildProviderInput(form: ProviderForm): CreateProviderInput {
  if (form.protocol === 'openai_responses') {
    // Unreachable: the connect-only protocol appears only on edit-seeded forms,
    // never in the create UI — and the server would reject it anyway.
    throw new Error('ChatGPT providers are created through the subscription connect flow');
  }
  const firstByteTimeoutMs = parseTimeoutS(form.firstByteTimeoutS, 'First-byte patience');
  const idleTimeoutMs = parseTimeoutS(form.idleTimeoutS, 'Idle patience');
  const base: CreateProviderInput = {
    name: form.name.trim(),
    kind: UI_TO_API_KIND[form.kind],
    protocol: form.protocol,
    baseUrl: form.baseUrl.trim(),
    ...(firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs } : {}),
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    // The Billing control exists for a custom endpoint alone, and the server refuses any other
    // mode on another kind (422), so a mode the form still holds from a kind the owner left is
    // never sent. `per_token` is the default, so it is left unsaid.
    ...(form.kind === 'custom' && form.billingMode !== undefined && form.billingMode !== 'per_token'
      ? { billingMode: form.billingMode }
      : {}),
  };
  const credential = form.credential.trim();
  return credential ? { ...base, credential } : base;
}

/** A fresh key-preset connect form: nothing chosen, no key. `presets` is the loaded list. */
function emptyKp(presets: KeyPresetDto[]): AppState['kp'] {
  return {
    presets,
    preset: null,
    region: '',
    name: '',
    key: '',
    ack: false,
    imitate: false,
    busy: false,
    error: null,
  };
}

/** A fresh subscription-picker choice: nothing chosen yet, the list step showing. */
function emptySp(): AppState['sp'] {
  return { chosen: null, step: 'list', picked: false };
}

function emptyKeyReveal(): AppState['kr'] {
  return { title: '', key: '', snippet: '', harness: 'openai_sdk' };
}

function emptyBudgetForm(): BudgetForm {
  return {
    id: null,
    name: '',
    scope: 'global',
    agentId: '',
    window: 'day',
    action: 'alert',
    // New budgets meter money owed. `notional` is deprecated (stop-pricing-subscriptions D8):
    // the form never offers it, and a legacy budget keeps the basis it loaded with.
    meteringBasis: 'cash',
    loadedBasis: 'cash',
    amount: '10.00',
    notifyChannelIds: [],
    enabled: true,
    busy: false,
    error: null,
  };
}

/** Populate the budget form from an existing budget (edit), or empty (create). A budget
 * still on the deprecated `notional` basis keeps it as both the picked and the LOADED basis,
 * so saving an unrelated field leaves it as stored (`basisToSend`). */
function budgetFormFrom(b: BudgetDto): BudgetForm {
  const basis: BudgetForm['meteringBasis'] = b.meteringBasis === 'notional' ? 'notional' : 'cash';
  return {
    id: b.id,
    name: b.name,
    scope: b.scope === 'agent' ? 'agent' : 'global',
    agentId: b.agentId ?? '',
    window: b.window === 'week' ? 'week' : b.window === 'month' ? 'month' : 'day',
    action: b.action === 'block' ? 'block' : 'alert',
    meteringBasis: basis,
    loadedBasis: basis,
    amount: String(b.amount),
    notifyChannelIds: [...b.notifyChannelIds],
    enabled: b.enabled,
    busy: false,
    error: null,
  };
}

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(EVENT_TYPES);

function emptyChannelForm(): ChannelForm {
  return {
    id: null,
    name: '',
    kind: 'smtp',
    originalKind: null,
    events: ['budget_alert', 'budget_block'],
    smtpHost: '',
    smtpPort: '587',
    smtpSecure: 'starttls',
    smtpUser: '',
    smtpPass: '',
    smtpFrom: '',
    smtpTo: '',
    appriseUrls: '',
    busy: false,
    error: null,
  };
}

/** Populate the channel form for edit — config fields stay BLANK (write-only,
 * invariant 8); the existing kind + events are prefilled. */
function channelFormFrom(c: ChannelDto): ChannelForm {
  const form = emptyChannelForm();
  const kind: ChannelForm['kind'] = c.kind === 'apprise' ? 'apprise' : 'smtp';
  return {
    ...form,
    id: c.id,
    name: c.name,
    kind,
    originalKind: kind,
    events: c.eventsSubscribed.filter((e): e is ChannelForm['events'][number] =>
      EVENT_TYPE_SET.has(e),
    ),
  };
}

/** Build the write-only channel config from the form. On EDIT of the SAME kind with
 * all config fields blank, returns `null` so the stored secret is left untouched
 * (invariant 8). On CREATE — or on an edit that CHANGES the kind — a complete config for
 * the (new) kind is required (the old config belongs to the old kind's schema; the
 * backend re-validates config against `kind`). Completeness is checked per field before
 * this runs (`smtpProblems` / `appriseProblem` in `fieldChecks.ts`, adopt-design-tokens-v2
 * task 8.2), so this only assembles what those checks passed. */
function buildChannelConfig(f: ChannelForm): ChannelConfigInput | null {
  const kindChanged = f.id !== null && f.originalKind !== null && f.kind !== f.originalKind;
  const blankPreserve = f.id !== null && !kindChanged;
  if (f.kind === 'smtp') {
    const host = f.smtpHost.trim();
    const from = f.smtpFrom.trim();
    const user = f.smtpUser.trim();
    const to = splitList(f.smtpTo);
    const anyProvided =
      host !== '' || from !== '' || user !== '' || f.smtpPass !== '' || to.length > 0;
    if (blankPreserve && !anyProvided) return null;
    return {
      host,
      port: Number(f.smtpPort),
      secure: f.smtpSecure,
      ...(user !== '' ? { user } : {}),
      ...(f.smtpPass !== '' ? { pass: f.smtpPass } : {}),
      from,
      to,
    };
  }
  const urls = splitList(f.appriseUrls);
  if (blankPreserve && urls.length === 0) return null;
  return { urls };
}

function initialOnboarding(): OnboardingState {
  return {
    step: 1,
    name: 'my-agent',
    harness: 'openai_sdk',
    agentId: null,
    key: '',
    snippet: '',
    done1: false,
    busy1: false,
    error1: null,
    prov: emptyProviderForm(),
    providerId: null,
    provInput: null,
    assignedModel: null,
    done2: false,
    busy2: false,
    error2: null,
    busy3: false,
    error3: null,
    verifyReply: null,
    verifyModel: null,
  };
}

/** The storage key the theme toggle writes and `index.html`'s pre-paint script reads. */
export const THEME_KEY = 'polyrouter-theme';
/** The system preference the theme follows until the user chooses (D9). */
export const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

/** The Request Inspector's dock threshold and docked width (add-docked-inspector D1, D4;
 * STYLESEED.md `inspector-dock` / `inspector-dock-width`). On the Requests page, at a viewport
 * at or above `DOCK_MIN_WIDTH`, the open inspector is a `DOCK_WIDTH`-wide non-modal panel.
 *
 * Script copies of stylesheet literals, as the sidebar's `narrow` query is: a media prelude
 * cannot read a custom property, so the number lives in `styles.css` (the
 * `@media (min-width: 1440px)` prelude and its two 480px declarations), in the lock, and here,
 * and `responsive.test.ts` fails when any two copies disagree. */
export const DOCK_MIN_WIDTH = 1440;
export const DOCK_WIDTH = 480;
/** The query the inspector's modality follows — the same prelude the docked rules sit in. */
export const DOCK_QUERY = `(min-width: ${String(DOCK_MIN_WIDTH)}px)`;

/**
 * The subscription picker's container fit (redesign-subscription-picker D5, STYLESEED.md
 * `picker-fit`): below this card width the list and the detail are two steps. The stylesheet's
 * `@container picker (width < …)` rule carries the same literal (responsive.test.ts checks the
 * copies agree).
 */
export const PICKER_FIT = 660;

/** The theme `index.html`'s pre-paint script already resolved before first paint
 * (adopt-design-tokens-v2 D9): the store starts from it rather than assuming light, so the
 * first render agrees with the first frame. Light when no script ran (the test harness). */
function initialTheme(): Theme {
  return typeof document !== 'undefined' && document.documentElement.dataset['theme'] === 'dark'
    ? 'dark'
    : 'light';
}

/** The stored theme choice, or `null` when there is none or storage throws. */
function readStoredTheme(): Theme | null {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return stored === 'dark' || stored === 'light' ? stored : null;
  } catch {
    return null;
  }
}

const emptyBridgeHeld = (): AppState['bridgeHeld'] => ({
  data: null,
  loadedAt: null,
  error: null,
  loading: false,
});

const emptyBridgeSummary = (range: Range = '7d'): AppState['bridgeSummary'] => ({
  data: null,
  loadedAt: null,
  error: null,
  loading: false,
  range,
});

function initialState(): AppState {
  return {
    page: 'overview',
    theme: initialTheme(),
    setupDismissed: readSetupDismissed(),
    range: '24h',
    routingSection: 'tiers',
    autoPerf: { data: null, loaded: false, error: null, range: '7d' },
    bridgeHeld: emptyBridgeHeld(),
    bridgeSummary: emptyBridgeSummary(),
    batchesOrigin: 'all',
    agentStrip: [],
    agentStripLoaded: false,
    agentStripError: null,
    agentStripTruncated: false,
    reqFilter: 'all',
    reqAgentId: null,
    reqMode: 'all',
    selId: null,
    selRecord: null,
    stepSeq: 0,
    toast: null,
    modal: null,
    destructive: null,
    layers: [],
    navExpanded: false,
    dockViewport: false,
    accountMenuOpen: false,

    authView: 'loading',
    authError: null,
    authBusy: false,
    session: null,
    loginConfig: null,

    agents: [],
    agentsError: null,
    agentBridgeSaving: {},
    agentBridgeFailed: {},
    agentListingSaving: {},
    agentListingFailed: {},
    agentSilenceSaving: {},
    agentSilenceFailed: {},
    agentTierKeys: null,
    agentTierKeysFailed: false,
    agentDefaultTierSaving: {},
    agentDefaultTierFailed: {},
    agentLimitsSaving: {},
    agentLimitsFailed: {},
    agentStats: {},
    agentStatsLoaded: false,
    agentStatsLoading: false,
    agentStatsError: null,
    providers: [],
    providersError: null,
    reconnectChecking: [],
    models: {},

    ua: {
      users: [],
      invites: [],
      reg: null,
      loading: false,
      error: null,
      inviteEmail: '',
      inviteBusy: false,
      issued: null,
    },
    inviteToken: null,
    ai: { name: '', password: '', busy: false, error: null },

    na: { name: '', harness: 'openai_sdk', busy: false, error: null },
    np: emptyNp(),
    ow: {
      presets: [],
      active: null,
      pasted: '',
      busy: false,
      error: null,
      advanced: false,
      reconnect: null,
      identity: null,
    },
    kr: emptyKeyReveal(),
    kp: emptyKp([]),
    sp: emptySp(),

    analyticsSummary: null,
    analyticsSummaryLoading: false,
    analyticsSummaryError: null,
    analyticsSeries: [],
    analyticsSeriesLoading: false,
    analyticsSeriesError: null,
    analyticsSeriesLoaded: false,
    analyticsBreakdown: { model: [], provider: [], agent: [] },
    analyticsBreakdownLoading: false,
    analyticsBreakdownError: null,
    breakdownMetric: 'spend',
    breakdownLoadedFor: null,
    overviewChartView: 'requests',
    modelStack: null,
    modelStackLoading: false,
    modelStackError: null,
    modelStackLoadedFor: null,
    modelStackSlots: [],
    recentRequests: [],
    recentRequestsLoading: false,
    recentRequestsError: null,
    recentRequestsLoaded: false,
    inflightRows: [],
    inflightMeta: null,
    liveRows: [],
    liveRowsLoaded: false,
    liveRowsError: null,
    liveGrouping: 'agent',
    liveWindowMs: LIVE_WINDOW_DEFAULT,
    liveRevealed: REVEAL_DEFAULT,
    batchRows: [],
    streamHealth: 'polling',
    lastDataEventAt: null,
    requestList: [],
    requestListLoading: false,
    requestListError: null,
    requestCursor: null,
    requestWindow: null,
    requestsPaged: false,
    requestsNew: null,

    routingTiers: [],
    tierEntries: {},
    confirmedEntries: {},
    allModels: [],
    rules: [],
    bt: {
      busy: { auto_high: false, auto_low: false },
      errors: { auto_high: null, auto_low: null },
      errorScope: { auto_high: null, auto_low: null },
      unverified: false,
    },
    wt: {
      busy: Object.fromEntries(WORKLOAD_CLASSES.map((c) => [c, false])) as Record<
        WorkloadClass,
        boolean
      >,
      errors: Object.fromEntries(WORKLOAD_CLASSES.map((c) => [c, null])) as Record<
        WorkloadClass,
        string | null
      >,
      unverified: false,
    },
    autoLayers: null,
    calHistory: { rows: [], loaded: false, error: null },
    semLearn: { status: null, loaded: false, error: null },
    pc: { status: null, loaded: false, loadError: null, refreshError: null, busy: false },
    breaker: {
      status: null,
      loading: false,
      saving: false,
      loadError: null,
      saveError: null,
    },
    clientVersions: {
      status: null,
      loading: false,
      saving: false,
      loadError: null,
      saveError: null,
    },
    tdefaults: null,
    bc: { status: null, loaded: false, error: null, busy: false },
    selBodies: { rows: null, loading: false, error: null },
    routingLoading: false,
    routingError: null,
    rf: { value: '', target: '', busy: false, error: null },
    tf: { key: '', displayName: '', busy: false, error: null },

    budgets: [],
    budgetProgress: {},
    budgetsLoading: false,
    budgetsError: null,
    bf: emptyBudgetForm(),

    channels: [],
    channelsLoading: false,
    channelsError: null,
    channelTests: {},
    channelTesting: {},
    channelToggling: {},
    cf: emptyChannelForm(),

    ob: initialOnboarding(),

    fieldErrors: {},
  };
}

export interface AppStore {
  state: AppState;
  setState: SetStoreFunction<AppState>;
  // navigation & chrome
  go: (page: Page) => void;
  /** Start URL routing (add-dashboard-hash-routing): captures the requested
   * page from the fragment and subscribes the browser-navigation listeners.
   * Owned by `App`'s lifecycle, NOT the store constructor — production has one
   * store while the test suites build many, so a constructor-attached global
   * listener would leak handlers across tests. Returns its unsubscribe.
   * Inert on the public `accept-invite` route (that fragment holds a secret). */
  startRouting: () => () => void;
  /** Browser-originated transition: back/forward, a manually edited URL, or
   * admitting a held page. NEVER pushes; replaces ONLY to canonicalize an
   * unrecognized or unauthorized location. Idempotent. */
  applyLocation: () => void;
  /** The user's manual theme choice: applied, stored per browser (best effort), and it ends
   * {@link followSystemTheme}'s listening — from then on the choice wins (D9). */
  toggleTheme: () => void;
  /** Applies the stored theme choice, or with none — or storage that throws — the system
   * color-scheme preference, and keeps following that preference's changes until the user
   * toggles. With a stored choice nothing is followed. Owned by `App`'s lifecycle like
   * {@link startRouting}; returns the function that stops listening. */
  followSystemTheme: () => () => void;
  /** Reads {@link DOCK_QUERY} into `state.dockViewport` and keeps following its changes
   * (add-docked-inspector D4). Owned by the mounted shell, like the layer arbiter, so the
   * suites that build many stores accumulate no listeners; returns the function that stops
   * listening. Without `matchMedia` the viewport simply stays below the threshold. */
  followDockViewport: () => () => void;
  /** The open inspector presents as the docked panel rather than a modal: the Requests page,
   * at a viewport at or above the dock threshold. The Overview card's inspector is modal at
   * every width (D4; dashboard-analytics "The Overview card never docks"). This is the
   * inspector's own modality signal — it only renders while a record is open. */
  inspectorDockable: () => boolean;
  /** The inspector IS docked: {@link inspectorDockable} and a record is open (design D4). The
   * one source for every consumer outside the inspector — the content pane's width
   * reservation, the request list's compact form and the rows' activation. */
  inspectorDocked: () => boolean;
  dismissSetupGuide: () => void;
  /** Narrow-width nav overlay. Collapsing also closes the account menu inside it. */
  /** Register an overlay layer; returns its token. Opening a `dialog` supersedes every
   * transient not opened from it. `kind` may be an accessor: the entry's `kind` is then a
   * getter over it, so the registry always reads the current kind (add-docked-inspector D2). */
  registerLayer: (opts: {
    kind: LayerKindSource;
    root: () => HTMLElement | undefined;
    onDismiss: () => void;
  }) => LayerToken;
  /** Remove by TOKEN, from anywhere in the registry. Idempotent. */
  removeLayer: (token: LayerToken) => void;
  /** A registered layer's kind changed in place (add-docked-inspector D2). Runs what a
   * dialog opening at that position would — superseding the transients above it — unless a
   * dialog is already above it; returns whether the layer should now take focus. Changing
   * to a non-dialog kind does nothing. The token, position and z-slot never change. */
  layerKindChanged: (token: LayerToken) => boolean;
  /** The root of the topmost layer that is currently a dialog — what `layerFocus` reads at
   * restore time so focus never returns into content that modal makes inert. */
  topDialogRoot: () => HTMLElement | undefined;
  /** Paint order for a registered layer, derived from the SAME ordering the keyboard uses.
   * Returns the base band for an unregistered token so a surface rendering before its
   * effect runs is never invisible. */
  layerZ: (token: LayerToken) => { backdrop: number; surface: number };
  setNavExpanded: (open: boolean) => void;
  setAccountMenuOpen: (open: boolean) => void;
  setRange: (range: Range) => void;
  /** Routing-page tab (redesign-auto-routing-pipeline). */
  setRoutingSection: (section: RoutingSection) => void;
  /** Refetches; it does not re-sort. See `loadBreakdowns`. */
  setBreakdownMetric: (metric: BreakdownMetric) => void;
  /** The Overview chart card's view (add-model-stack-chart D4, D5). Selecting `by-model` reads the
   * by-model slice for the current range and metric; pressing the pressed option reads nothing;
   * selecting `requests` retires any read in flight and clears the slice's error and loading, so a
   * failure cannot outlive the view it belonged to. */
  setOverviewChartView: (view: OverviewChartView) => void;
  /** Auto-performance section (add-auto-performance-view): Routing-local range. */
  loadAutoPerf: () => Promise<void>;
  /** The failure state's Retry (redesign-auto-routing-pipeline): refetches for
   * the CURRENT range through `loadAutoPerf`, so its race guards still apply. */
  retryAutoPerf: () => Promise<void>;
  setAutoPerfRange: (range: Range) => void;
  /** Threshold calibration (add-auto-threshold-calibration). */
  /** Pricing catalog (add-pricing-refresh-ui). */
  loadPricingStatus: () => Promise<void>;
  runPricingRefresh: () => Promise<void>;
  loadBreaker: () => Promise<void>;
  setBreakerThreshold: (threshold: number | null) => Promise<boolean>;
  loadClientVersions: () => Promise<void>;
  setClientVersionMode: (mode: ClientVersionMode) => Promise<boolean>;
  /** Body capture (add-body-capture). */
  loadBodyCapture: () => Promise<void>;
  /** With {@link FROM_DIALOG} (the keep-or-purge dialog), a dialog-scoped sibling of the card's
   * single-flight runner: it rejects instead of returning when another capture change is in
   * flight or the request fails, and leaves `bc.error` unwritten. */
  setBodyCaptureMode: (
    mode: 'off' | 'errors_only' | 'all',
    call?: DestructiveCall,
  ) => Promise<void>;
  setBodyCaptureRetention: (retentionDays: number | null) => Promise<void>;
  /** With {@link FROM_DIALOG}, the same dialog-scoped runner as `setBodyCaptureMode`'s. */
  purgeBodies: (call?: DestructiveCall) => Promise<void>;
  setAgentBodyOverride: (agentId: string, override: 'always' | 'never' | null) => Promise<void>;
  loadSelectedBodies: (id: string) => Promise<void>;
  deleteSelectedBodies: (id: string, call?: DestructiveCall) => Promise<void>;
  setCalibration: (on: boolean) => Promise<void>;
  revertCalibration: () => Promise<void>;
  /** Revert ONE agent to inheriting; leaves the tenant pair and every sibling
   * untouched (add-per-agent-calibration). */
  revertAgentCalibration: (agentId: string) => Promise<void>;
  loadCalHistory: () => Promise<void>;
  setSemanticLearning: (on: boolean) => Promise<void>;
  revertSemanticLearning: () => Promise<void>;
  loadSemanticLearning: () => Promise<void>;
  setFilter: (filter: RequestFilter) => void;
  setMode: (mode: RequestMode) => void;
  /** Select one agent for the requests listing, or null for all. Re-freezes the
   * window exactly as `setFilter`/`setMode` do (add-agent-request-attribution). */
  setAgentFilter: (agentId: string | null) => void;
  /** Select a request — capturing its retained record (`selRecord`) — or close the inspector
   * with `null` (add-docked-inspector D7). */
  select: (id: string | null) => void;
  /** Step the selection to the openable row beside `fromId` (the selection by default), or do
   * nothing at a bound; returns the id stepped to, or `null` (add-docked-inspector D8). */
  stepSelection: (dir: StepDirection, fromId?: string | null) => string | null;
  /** Whether Previous (or Next) has a row to step to from the selection (D8). */
  canStep: (dir: StepDirection) => boolean;
  /** Confirm a completed action: the polite status region, cleared after 4s (D13). */
  say: (msg: string) => void;
  /** Report a failure that is still a toast — it has no inline home yet — in the alert
   * region, cleared after 8s (D13). `toastRoles.test.ts` fails a failure sent through
   * `say()`. */
  sayFailure: (msg: string) => void;
  /** The pointer rests on the toast, or focus is inside it (true), or neither (false). Its
   * timer pauses while held and resumes with the time it had left (D13). */
  holdToast: (held: boolean) => void;
  /** A field lost focus: run its own check and show (or clear) its message (task 8.2,
   * design.md D20 — "validation runs on blur and on submit"). */
  checkField: (id: FieldId) => void;
  /** A field's value changed: clear its shown message once the value passes. It never
   * sets one, so nothing turns invalid on a keystroke. */
  editField: (id: FieldId) => void;
  clearToast: () => void;
  /** Copy to the clipboard and confirm it; a failed write is reported as a failure. `onCopied`
   * runs only after a successful write, so a control can say it was ITS copy (the endpoint
   * chip's `Copied`), never inferred from a toast another control raised. */
  copy: (txt: string, msg?: string, onCopied?: () => void) => void;
  // observe (analytics, realized)
  loadOverview: () => Promise<void>;
  /** Overview's agent strip. Deliberately NOT part of `loadOverview`: that is the
   * POLLED fan-out, and per-agent range volume does not need 15-second freshness.
   * Driven by the page's range effect — mount and range change only. */
  loadAgentStrip: () => Promise<void>;
  loadCosts: () => Promise<void>;
  loadRecentRequests: () => Promise<void>;
  loadInflight: () => Promise<void>;
  /** add-live-concurrency-view: read the durable rows of the Live page's window (settled bars). */
  loadLiveRows: () => Promise<void>;
  setLiveGrouping: (g: LiveGrouping) => void;
  setLiveWindow: (ms: number) => void;
  setLiveRevealed: (n: number) => void;
  /** add-batch-inference: refresh the batch partition from its authoritative read. */
  loadBatchBand: () => Promise<void>;
  cancelBatch: (id: string) => Promise<void>;
  /** add-bridge-dashboard D16: read what the bridge holds, whatever was read last. */
  loadBridgeHeld: () => Promise<void>;
  /** Read the bridge over `range`. Another range's figures are dropped first, so a slow older
   * answer can never stand under the new label. */
  loadBridgeSummary: (range: Range) => Promise<void>;
  /** The same two reads through their poll+nudge budgets: skipped when the slice was read
   * within its own cadence, unless forced (the hidden-to-visible catch-up). */
  refreshBridgeHeld: (force?: boolean) => Promise<void>;
  refreshBridgeSummary: (force?: boolean) => Promise<void>;
  setBatchesOrigin: (origin: BatchOriginFilter) => void;
  /** The Batches page's mount flag: only while it is set does a `batch.updated` nudge start a
   * held or summary read. */
  setBridgeSurfacesActive: (active: boolean) => void;
  /** add-batch-inference (Phase D): the Batches page's owner-scoped listing, optionally of one
   * origin (add-bridge-dashboard). */
  listBatches: (query: Pick<BatchesQuery, 'limit' | 'cursor' | 'origin'>) => Promise<BatchJobsPage>;
  /** Dashboard event stream (phase2-add-dashboard-event-stream): the app shell opens
   * it while visible + live and closes it when hidden, releasing its slot in the
   * SHARED per-origin connection pool rather than merely pausing a timer. */
  connectStream: () => void;
  disconnectStream: () => void;
  /** Test seam: inject a transport factory before connecting. */
  setStreamFactory: (factory: EventSourceFactory) => void;
  /** Aggregate refresh through the shared poll+nudge budget. `force` is the mandatory
   * hidden→visible catch-up, which the floor must never suppress. */
  requestAggregateRefresh: (load: () => Promise<void>, force?: boolean) => Promise<void>;
  loadRequests: (reset: boolean) => Promise<void>;
  /** Refresh page 1, or probe for the disclosure if the user is paging. */
  refreshRequestsPage: () => Promise<void>;
  // auth / account
  bootstrap: () => Promise<void>;
  retry: () => Promise<void>;
  signIn: (input: { email: string; password: string }) => Promise<void>;
  signUp: (input: { name: string; email: string; password: string }) => Promise<void>;
  oauth: (provider: string) => Promise<void>;
  signOut: () => Promise<void>;

  // user administration (admin-only Users page) + public accept-invite
  loadUserAdmin: () => Promise<void>;
  uaCreateInvite: () => Promise<void>;
  uaRevokeInvite: (inviteId: string) => Promise<void>;
  uaSetRole: (userId: string, role: 'admin' | null) => Promise<void>;
  /** From the dialog ({@link FROM_DIALOG}), disabling the viewer's own account closes the
   * dialog before the session is torn down (D8). */
  uaSetDisabled: (userId: string, disabled: boolean, call?: DestructiveCall) => Promise<void>;
  uaDeleteUser: (userId: string, call?: DestructiveCall) => Promise<void>;
  uaSetRegistration: (mode: 'open' | 'invite_only') => Promise<void>;
  acceptInvite: () => Promise<void>;
  // agents (realized)
  loadAgents: () => Promise<void>;
  loadAgentStats: () => Promise<void>;
  createAgent: () => Promise<void>;
  rotateKey: (agent: Agent) => Promise<void>;
  /** Mark an agent's client as set up (or not) for the batch bridge (add-batch-bridge). The
   * switch shows the requested state while the PATCH runs, then the server's answer; a write
   * the server did not accept returns it to the state it had and flags the row. */
  setAgentBridgeReady: (agent: Agent, ready: boolean) => Promise<void>;
  /** Set what `GET /v1/models` shows an agent (add-model-listing-scope): optimistic, the
   * server's value wins, a failed write restores the old one. One write per agent at a time. */
  setAgentModelListing: (agent: Agent, listing: ModelListing) => Promise<void>;
  /** Replace an agent's request limits. Not optimistic: the row shows the stored pair until
   * the server answers. False = not saved. */
  setAgentLimits: (agent: Agent, limits: AgentLimitsDto) => Promise<boolean>;
  clearAgentLimitsFailure: (id: string) => void;
  setAgentSilenceAlert: (agent: Agent, afterMinutes: number | null) => Promise<void>;
  /** The tier keys the Agents page's Default tier controls offer (add-agent-default-tier). */
  loadAgentTiers: () => Promise<void>;
  /** Pin an agent to a tier, or clear the pin: optimistic, the server's value wins, a failed
   * write restores the old one and keeps the choice for Retry. One write per agent at a time. */
  setAgentAutoThinkingEffort: (
    agent: Agent,
    effort: import('@polyrouter/shared').AutoThinkingEffort | null,
  ) => Promise<boolean>;
  setAgentDefaultTier: (agent: Agent, tierKey: string | null) => Promise<void>;
  deleteAgent: (agent: Agent, call?: DestructiveCall) => Promise<void>;
  // providers (realized)
  loadProviders: () => Promise<void>;
  /** Instance timeout defaults for the provider form (fix-long-call-timeouts). */
  loadTimeoutDefaults: () => Promise<void>;
  addProvider: () => Promise<void>;
  /** Open the shared provider modal in edit mode, prefilled from `p`. */
  openEditProvider: (p: Provider) => void;
  /** Subscription-OAuth wizard (add-subscription-oauth). */
  loadOauthPresets: () => Promise<void>;
  /** `imitateClientIdentity` is the consented identity opt-in; it is sent only when true. */
  startOauthConnect: (preset: string, imitateClientIdentity?: boolean) => Promise<void>;
  startOauthReauthorize: (p: Provider) => Promise<void>;
  completeOauthConnect: () => Promise<void>;
  cancelOauthConnect: () => void;
  /** Key-subscription connect form (add-key-subscription-presets). */
  loadKeyPresets: () => Promise<void>;
  chooseKeyPreset: (id: string) => void;
  cancelKeyPreset: () => void;
  connectKeyPreset: () => Promise<void>;
  /** Subscription picker (redesign-subscription-picker). Choose a listed OAuth or key preset:
   * the previous plan's half-filled name, key and acknowledgement are discarded. Ignored while a
   * sign-in session is active or any connect is in flight (design D9). */
  choosePlan: (id: string) => void;
  /** Narrow layout: return from a plan's detail to the plan list. */
  backToPlans: () => void;
  /** "Other subscription (paste a credential)": leave the picker for the classic paste form,
   * discarding any pasted key. */
  openOtherSubscription: () => void;
  /** Leave the picker (kind change, modal close): discard the key form and the choice. */
  resetPlanPicker: () => void;
  /** The picker is shown again (after a kind change or the classic form): keep a still-listed
   * user choice, otherwise choose the first listed plan, so the detail is never empty. */
  ensurePlanChoice: () => void;
  testProviderById: (id: string) => Promise<void>;
  syncProvider: (id: string) => Promise<void>;
  /** Resume now (classify-plan-quota-errors): lift a plan pause, then reload the provider list so
   * the card shows the provider's displayed health. Resolves to `null` on success, or to the
   * failure's reason in words (the card and the risk-control dialog report it in place, so
   * nothing is toasted). A `503` means the shared pause store was unreachable: the pause may
   * still hold. */
  resumeProviderPlan: (id: string) => Promise<string | null>;
  /** Dismiss a subscription provider's Terms-risk notice (add-dismissible-terms-risk, design D6):
   * the server records the acknowledgment, and the answer's provider is merged into the store BY
   * ID, in place, so the card keeps its element and its other focus targets. Resolves `true` on
   * success; on failure it shows the failure toast and resolves `false`, leaving the provider as
   * it was (the notice stays). */
  acknowledgeTermsRisk: (id: string) => Promise<boolean>;
  /** Refresh usage (add-subscription-quota-display): one attended read of the provider's usage
   * endpoint. A success or a failed read merges the response's provider into the store BY ID, in
   * place (never swapped, no list reload), so the card keeps its element, its focus and an open
   * model-limits disclosure. Resolves to `{ ok: true }`, or to the reason as a sentence (a `429` also
   * reloads the list once, to learn the cooldown's end). Nothing is toasted: the card reports the
   * outcome next to its button. */
  refreshPlanUsage: (id: string) => Promise<PlanUsageRefreshOutcome>;
  /** The provider's usage history (add-subscription-usage-history), for its card's graphs. A plain
   * read the card holds itself (once per mount, and again after a Refresh usage succeeds), so it
   * never enters the shared store; it rejects on any failure, which the card states in place. */
  loadPlanUsageHistory: (id: string) => Promise<PlanUsageHistoryDto>;
  deleteProvider: (id: string, call?: DestructiveCall) => Promise<void>;
  loadModels: (providerId: string) => Promise<void>;
  /** The Billing control on a custom provider's card (stop-pricing-subscriptions D13): saves the
   * choice at once, then reads the provider's models again (a billing mode moves every model's
   * resolved price, which the server derives on read). A refusal is spoken and changes nothing,
   * so the control reads the stored mode again. */
  setProviderBilling: (providerId: string, mode: ApiBillingMode) => Promise<void>;
  setModelPrice: (providerId: string, modelId: string, body: ModelPricingInput) => Promise<void>;
  /** Set (a list of scale levels) or clear (`null`) the owner's reasoning-effort levels on a
   * model of any provider kind (add-reasoning-effort-mapping). */
  setModelEfforts: (providerId: string, modelId: string, levels: string[] | null) => Promise<void>;
  /** Remove a model the provider no longer lists (add-live-subscription-models), after
   * a confirmation that states how many tier entries and rules the removal affects.
   *
   * From the trigger ({@link RemoveTrigger}, or nothing) it counts the impact and then opens
   * the shared destructive confirmation, holding its one slot from before the count, so a
   * Remove activated again meanwhile cannot stack a second dialog. With {@link FROM_DIALOG}
   * it is only the removal step, run from that confirmation's commit. */
  removeUnlistedModel: (
    providerId: string,
    model: Model,
    from?: DestructiveCall | RemoveTrigger,
  ) => Promise<void>;
  // modals
  openModal: (modal: ModalKind) => void;
  closeModal: () => void;
  /** Open the shared destructive confirmation (adopt-red-destructive-actions D6). Ignored
   * while one is open or still being prepared, so a trigger activated twice cannot stack two
   * dialogs. Every destructive action goes through it. */
  confirmDestructive: (request: DestructiveRequest) => void;
  /** Close the shared destructive confirmation. The dialog calls it; whether a dismissal is
   * allowed (never while busy) is the dialog's decision, not this one's. */
  closeDestructive: () => void;
  // routing config (#20)
  loadRouting: () => Promise<void>;
  moveTierEntry: (tierId: string, from: number, to: number) => void;
  commitTierOrder: (tierId: string) => Promise<void>;
  /** Hold this tier's visible chain against async server state for the drag's duration. */
  beginTierDrag: (tierId: string) => void;
  /** Resolve a hold. `changed` commits the user's order and drops deferred state;
   *  `unchanged` applies deferred state without writing; `abandon` discards both
   *  (tier deletion, sign-out) — a boolean cannot express that third case. `revert`
   *  abandons too, then repaints the chain from server truth: for chains torn down
   *  mid-drag (a page or tab change), where nothing else would correct the
   *  half-dragged order the user would otherwise come back to
   *  (redesign-auto-routing-pipeline). */
  endTierDrag: (tierId: string, outcome: 'changed' | 'unchanged' | 'abandon' | 'revert') => void;
  /** Add a model to a tier's chain. `mode` reserves it (add-batch-mode-routing);
   * for a model already in the chain a stated mode sets it in place rather than
   * being a no-op, since a duplicate entry would be refused. */
  addTierModel: (tierId: string, modelId: string, mode?: EntryMode) => void;
  /** Reserve or unreserve one entry, leaving every other entry's mode alone. */
  setTierEntryMode: (tierId: string, modelId: string, mode: EntryMode) => void;
  /** Turn a tier's batch bridge on (`bridge`) or off (`refuse`) with the tier PATCH
   * (add-batch-bridge). It never throws: the answer says whether the server accepted it and,
   * for `refuse`, how many bridged jobs are still open. The tier shows the state the server
   * returned, and a refused opt-in leaves it as it was. */
  setTierInteractiveMode: (
    tier: TierDto,
    mode: TierInteractiveMode,
    /** Turning on only: the per-attempt deadline, stored with the same PATCH
     * (add-bridge-fallback). */
    attemptDeadlineMs?: number,
  ) => Promise<TierBridgeResult>;
  /** Change a stored bridge's per-attempt deadline without touching its mode: the PATCH carries
   * that one field (add-bridge-fallback). Never throws, like the mode write. */
  setTierBridgeDeadline: (tier: TierDto, attemptDeadlineMs: number) => Promise<TierBridgeResult>;
  /** Change a tier's bridged prompt-cache lifetime: the PATCH carries that one field, with no
   * interactive mode and no deadline (add-bridge-cache-policy). Never throws: a refusal answers
   * with the server's reason, for the control to state in place, and the tier keeps its value. */
  setTierBridgeCacheTtl: (tier: TierDto, ttl: TierBridgeCacheTtl) => Promise<TierBridgeResult>;
  removeTierModel: (tierId: string, modelId: string) => void;
  setPrimaryTierModel: (tierId: string, modelId: string) => void;
  createTier: () => Promise<void>;
  deleteTier: (tierId: string) => Promise<void>;
  createRule: () => Promise<void>;
  deleteRule: (id: string) => Promise<void>;
  /** Band targets (add-band-target-ui). `scope` (add-workload-scoped-bands): a
   * workload class → the action touches ONLY that class's rules of the band;
   * omitted/null → ONLY the generic (unscoped) rules. */
  setBandTarget: (
    band: 'auto_high' | 'auto_low',
    target: string,
    scope?: string | null,
  ) => Promise<void>;
  clearBand: (band: 'auto_high' | 'auto_low', scope?: string | null) => Promise<void>;
  cleanShadowed: (band: 'auto_high' | 'auto_low', scope?: string | null) => Promise<void>;
  /** Workload targets (add-workload-routing) — the band contract per class. */
  setWorkloadTarget: (cls: WorkloadClass, target: string) => Promise<void>;
  clearWorkload: (cls: WorkloadClass) => Promise<void>;
  cleanWorkloadShadowed: (cls: WorkloadClass) => Promise<void>;
  retryRulesReconcile: () => Promise<void>;
  toggleAutoLayer: (layer: 'structural' | 'cascade' | 'semantic') => Promise<void>;
  /** Flip the sticky hold (add-sticky-auto-routing); inert where the instance disallows it. */
  toggleSticky: () => Promise<void>;
  // limits (#20)
  loadLimits: () => Promise<void>;
  loadBudgetProgress: (force?: boolean) => Promise<void>;
  stopLimitsProgress: () => void;
  openBudget: (budget?: BudgetDto) => void;
  saveBudget: () => Promise<void>;
  deleteBudget: (id: string, call?: DestructiveCall) => Promise<void>;
  // notifications (#20)
  loadChannels: () => Promise<void>;
  openChannel: (channel?: ChannelDto) => void;
  saveChannel: () => Promise<void>;
  deleteChannel: (id: string, call?: DestructiveCall) => Promise<void>;
  toggleChannelEnabled: (channel: ChannelDto) => Promise<void>;
  testChannelById: (id: string) => Promise<void>;
  // onboarding (realized)
  obGo: (step: 1 | 2 | 3) => void;
  obCreateAgent: () => Promise<void>;
  obConnectProvider: () => Promise<void>;
  obVerify: () => Promise<void>;
  obFinish: () => void;
}

/** Monotonic layer tokens. Module-level so tokens stay unique across the many stores the
 * test suites construct — a token must never collide with one from another store. */
let nextLayerToken = 1;

export function createAppStore(client: ApiClient = realClient): AppStore {
  const [state, setState] = createStore<AppState>(initialState());
  // The toast's timer (D13): armed for the kind's time when a toast shows, paused while the
  // toast is held (hovered or focused) with the time it had left, and re-armed on release.
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let toastRemaining = 0;
  let toastArmedAt = 0;
  let toastHeld = false;
  // The toast of the OTHER kind raised while one shows, waiting for that one's time (dashboard-
  // core "A toast gives its reader time": a confirmation then a clipboard failure each get their
  // full 4s and 8s). At most one: the latest of its kind wins the wait.
  let pendingToast: ToastMessage | null = null;
  // Monotonic stamp for auto-performance loads (r3-High-1 race guard).
  let autoPerfSeq = 0;
  // The same guard for the two card-scoped loaders, which became racy once their
  // cards mount and unmount with the page's layout (section-routing-rail D8; now the
  // Auto routing tab): flipping away and back starts a second GET while the first
  // is still in flight.
  let calHistorySeq = 0;
  // Semantic learning's counter is a GENERATION over every `semLearn` writer, not
  // just its loader: `revertSemanticLearning` commits an authoritative response, so
  // a status GET started before it must not land afterwards and restore
  // `source: learned`.
  let semLearnGen = 0;

  const stopToastTimer = (): void => {
    if (toastTimer === undefined) return;
    clearTimeout(toastTimer);
    toastTimer = undefined;
    toastRemaining = Math.max(0, toastRemaining - (Date.now() - toastArmedAt));
  };
  /** Put a toast on screen for its kind's full time. A fresh object, never a merge into the
   * previous toast: Solid merges an object set into an object, which would keep a stale field
   * if the shape ever grows. */
  const putToast = (kind: ToastKind, text: string): void => {
    stopToastTimer();
    toastRemaining = TOAST_MS[kind];
    setState('toast', () => ({ kind, text }));
    startToastTimer();
  };
  const startToastTimer = (): void => {
    if (toastTimer !== undefined || toastHeld || state.toast === null) return;
    toastArmedAt = Date.now();
    toastTimer = setTimeout(() => {
      toastTimer = undefined;
      const next = pendingToast;
      pendingToast = null;
      // The showing toast's time is up: the waiting one (of the other kind) takes its turn.
      if (next !== null) putToast(next.kind, next.text);
      else setState('toast', null);
    }, toastRemaining);
  };
  /** Show a toast without cutting another short (D13; dashboard-core "A toast gives its reader
   * time"):
   * - nothing showing: it shows at once;
   * - the same kind showing: it takes that region's place, as a live region holds its latest
   *   message (the same text again re-arms its full time). A held bar stays held; the Toast
   *   component releases the hold when the held bar unmounts;
   * - the other kind showing: it waits until the showing toast's time is up, pauses included,
   *   then runs its own full time. */
  const showToast = (kind: ToastKind, text: string): void => {
    const current = state.toast;
    if (current !== null && current.kind !== kind) {
      pendingToast = { kind, text };
      return;
    }
    putToast(kind, text);
  };
  const say = (msg: string): void => {
    showToast('confirm', msg);
  };
  const sayFailure = (msg: string): void => {
    showToast('failure', msg);
  };
  const holdToast = (held: boolean): void => {
    if (held === toastHeld) return;
    toastHeld = held;
    if (held) stopToastTimer();
    else startToastTimer();
  };

  // Entry-field checks (adopt-design-tokens-v2 task 8.2, design.md D20). Each check reports
  // on the field it concerns (`fieldChecks.ts`): a submit runs its form's fields and stops on
  // any failure, a blur runs the one field, an edit only clears a message the value now
  // passes. Messages are keyed by the field's DOM id, which its `.field-error` node derives.
  const setFieldError = (id: FieldId, message: string | null): void => {
    setState('fieldErrors', id, message ?? undefined);
  };
  /** Run each field's check; true when every one passes. */
  const checkFields = (ids: readonly FieldId[]): boolean => {
    let ok = true;
    for (const id of ids) {
      const message = FIELD_CHECKS[id](state);
      setFieldError(id, message);
      if (message !== null) ok = false;
    }
    return ok;
  };
  /** A form's submit: run its fields' checks, and on a failure move focus to the first failing
   * field so its message is announced (`focusFirstFailing`). The blur path is `checkFields`. */
  const submitFields = (ids: readonly FieldId[]): boolean => {
    const ok = checkFields(ids);
    if (!ok) focusFirstFailing(ids.filter((id) => state.fieldErrors[id] !== undefined));
    return ok;
  };
  const clearFields = (ids: readonly FieldId[]): void => {
    for (const id of ids) if (state.fieldErrors[id] !== undefined) setFieldError(id, null);
  };

  // Shared error funnel (E12.1). A 401 after we've reached `ready` means the session
  // expired mid-session: re-probe via `bootstrap()` (which re-gates to login and
  // reloads login-config) instead of stranding the shell where every action fails
  // and the poll paints a permanent, unretryable error. The `ready` guard prevents
  // recursion — during bootstrap `authView` is `loading`, on the gate it's `gate`.
  // `bootstrap` is declared later in this closure but only ever CALLED here at event
  // time (well after init), so there is no temporal-dead-zone hazard.
  const err = (e: unknown): string => {
    if (isApiError(e) && e.status === 401 && state.authView === 'ready') void bootstrap();
    return errMessage(e);
  };
  /** A failure for the shared destructive dialog to name (adopt-red-destructive-actions D6):
   * read through `err`, so a 401 still re-gates, and thrown as an Error whose message is the
   * reason. The method reports it nowhere else. */
  const dialogFailure = (e: unknown): Error => {
    const reason = err(e);
    return e instanceof Error && e.message === reason ? e : new Error(reason);
  };

  // Keeps the `=> void` signature (onClick handlers stay void), but the clipboard
  // write is now authoritative (E12.2): on a non-secure origin `navigator.clipboard`
  // is undefined and on failure the write rejects — either way we toast a distinct
  // failure, never a false "Copied", so a user doesn't dismiss the shown-once key
  // reveal believing a copy that never happened.
  const copy = (txt: string, msg?: string, onCopied?: () => void): void => {
    void (async () => {
      try {
        if (!navigator.clipboard) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(txt);
        say(msg ?? 'Copied');
        onCopied?.();
      } catch {
        sayFailure('Copy failed — select the text manually');
      }
    })();
  };

  // --- realized loaders ---

  const loadAgents = async (): Promise<void> => {
    const gen = identityGen;
    try {
      const rows = await client.listAgents();
      if (gen !== identityGen) return;
      setState({ agents: rows.map(toAgent), agentsError: null });
    } catch (e) {
      if (gen !== identityGen) return;
      setState('agentsError', err(e));
    }
  };

  /** Orders the Agents page's tier reads: the mount load, a Retry and the re-read after a
   * refused save can overlap, and only the latest may commit. */
  let agentTiersGen = 0;
  const loadAgentTiers = async (): Promise<void> => {
    const idGen = identityGen;
    const token = (agentTiersGen += 1);
    const current = (): boolean => token === agentTiersGen && idGen === identityGen;
    setState('agentTierKeysFailed', false);
    try {
      const tiers = await client.listTiers();
      if (current())
        setState(
          'agentTierKeys',
          tiers.map((t) => t.key),
        );
    } catch {
      // An older list may no longer be true: drop it, so it is neither offered nor used to
      // call a pin missing.
      if (current()) setState({ agentTierKeys: null, agentTierKeysFailed: true });
    }
  };

  /** Orders per-agent figure reads: the mount load and a Retry can overlap, and only the
   * latest may commit. */
  let agentStatsGen = 0;
  /** Per-agent recent (24h) requests + spend from the `agent` analytics breakdown (A-29).
   * Requests the API cap (100 rows) so it isn't limited to the default top-10-by-spend.
   *
   * Figure states (adopt-figure-states D5): `agentStatsLoaded` is NOT cleared as a reload
   * starts, so a refetch keeps the previous figures until the new ones commit, and a first
   * load shows skeletons, never `—` or a false zero. A failure sets `agentStatsError`; the
   * page then removes the figures the read would have replaced, rather than keeping them as
   * current, and offers Retry. The agent list still renders either way. */
  const loadAgentStats = async (): Promise<void> => {
    const idGen = identityGen;
    const token = (agentStatsGen += 1);
    const current = (): boolean => token === agentStatsGen && idGen === identityGen;
    setState({ agentStatsLoading: true, agentStatsError: null });
    try {
      const now = Date.now();
      const range = {
        from: new Date(now - 86_400_000).toISOString(),
        to: new Date(now).toISOString(),
      };
      const rows = await client.breakdown('agent', range, 100);
      if (!current()) return;
      setState(
        produce((s) => {
          const next: Record<string, { requests: number; spend: number }> = {};
          for (const r of rows) next[r.key] = { requests: r.requests, spend: r.spend };
          s.agentStats = next;
          s.agentStatsLoaded = true;
          s.agentStatsLoading = false;
          s.agentStatsError = null;
        }),
      );
    } catch (e) {
      if (!current()) return;
      setState({ agentStatsLoading: false, agentStatsError: err(e) });
    }
  };

  const loadProviders = async (): Promise<void> => {
    try {
      const rows = await client.listProviders();
      // Reconciled by id, not replaced: a reload (every Test and Sync models ends with one)
      // updates each provider in place, so its card is not re-created mid-action — the card's
      // busy button stays busy until its whole action settles, and keeps the focus it had
      // (adopt-design-tokens-v2 D14). A replaced array gave every row a new object, and
      // `<For>` re-created every card.
      setState('providers', reconcile(rows.map(toProvider), { key: 'id' }));
      setState('providersError', null);
    } catch (e) {
      setState('providersError', err(e));
    }
  };

  const loadOauthPresets = async (): Promise<void> => {
    try {
      const presets = await client.listOauthPresets();
      setState('ow', 'presets', presets);
    } catch {
      setState('ow', 'presets', []); // no enabled presets ≡ cards hidden
    }
    settlePlanChoice();
  };

  /** The listed preset ids, OAuth group first (the picker's order). */
  const listedPlanIds = (): string[] => [
    ...state.ow.presets.map((p) => p.id),
    ...state.kp.presets.map((p) => p.id),
  ];

  /** Point the picker's detail at `id` without touching the narrow step: a key preset opens
   * its connect form, an OAuth preset drops any key form. */
  const showPlan = (id: string): void => {
    clearFields(['f-kp-key', 'f-kp-region']);
    const key = state.kp.presets.find((p) => p.id === id);
    const first = key?.regions[0]?.id ?? '';
    setState('kp', {
      preset: key === undefined ? null : id,
      region: key === undefined ? '' : first,
      name: '',
      key: '',
      ack: false,
      imitate: false,
      error: null,
    });
    setState('ow', { error: null, identity: null });
    setState('sp', 'chosen', id);
  };

  /** After a preset list loads: keep a user's choice while it is still listed; otherwise choose
   * the first listed plan, so the detail pane is never empty (design D6). An automatic choice is
   * never moved away from a form the user has started typing into. */
  const settlePlanChoice = (): void => {
    if (state.modal !== 'newProvider' || state.np.editingId !== null) return;
    if (state.ow.active !== null || state.ow.busy || state.kp.busy) return;
    const ids = listedPlanIds();
    const chosen = state.sp.chosen;
    if (chosen !== null && ids.includes(chosen)) {
      const typed = state.kp.key !== '' || state.kp.name !== '' || state.np.name.trim() !== '';
      if (state.sp.picked || typed || ids[0] === chosen) return;
    }
    const first = ids[0];
    if (first === undefined) {
      setState('kp', {
        preset: null,
        region: '',
        name: '',
        key: '',
        ack: false,
        imitate: false,
        error: null,
      });
      setState('sp', emptySp());
      return;
    }
    showPlan(first);
    setState('sp', 'picked', false);
  };

  const loadKeyPresets = async (): Promise<void> => {
    try {
      const presets = await client.listKeyPresets();
      setState('kp', 'presets', presets);
    } catch {
      setState('kp', 'presets', []); // no offered presets ≡ cards hidden
    }
    settlePlanChoice();
  };

  /** Per-provider model reads in flight, and the generation of the latest one. A model's
   * effective price is derived on read, so a read issued BEFORE a billing-mode save can resolve
   * AFTER the post-save read and write the pre-change prices back over them. Only the newest
   * read per provider commits, so an older response can never win; `modelsInFlight` lets the
   * Billing save know a read is outstanding (its own refresh must then still run, or the card
   * would keep stale prices). */
  const modelsInFlight = new Map<string, number>();
  let modelsGen = 0;
  const loadModels = async (providerId: string): Promise<void> => {
    const gen = (modelsGen += 1);
    modelsInFlight.set(providerId, gen);
    try {
      const rows = await client.listModels(providerId);
      // A read that a NEWER read for the same provider has superseded writes nothing.
      if (modelsInFlight.get(providerId) !== gen) return;
      setState('models', providerId, rows);
    } catch (e) {
      if (modelsInFlight.get(providerId) !== gen) return;
      sayFailure(err(e));
    } finally {
      if (modelsInFlight.get(providerId) === gen) modelsInFlight.delete(providerId);
    }
  };

  // --- config (#20): routing / limits / notifications loaders + helpers ---

  // Per-tier single-flight write coordination. `tierDesired` holds the LATEST
  // desired ordered modelIds per tier; `tierInFlight` marks a tier whose drain loop
  // is running. Writes are serialized per tier — one PUT at a time, always sending
  // the latest desired order — so overlapping edits can't lose a newer edit or roll
  // back across a later success. Rollback restores `confirmedEntries` (the last
  // SERVER-confirmed order), never a mid-drag optimistic order (blockers #1/#2).
  // Orders are generation-tagged: a queued order belongs to the identity that queued it,
  // so an old principal's write can never be sent (or applied) under a new session.
  const tierDesired = new Map<string, { ordered: TierEntryInput[]; gen: number }>();
  const tierInFlight = new Set<string>();
  // ── Drag hold (fix-tier-chain-drag-reorder) ────────────────────────────────────────
  // `<For>` is keyed by reference, so ANY write that installs fresh server objects
  // disposes and rebuilds every row — destructive mid-drag. While a tier is held, writes
  // to its VISIBLE state are deferred as an immutable snapshot (never a thunk: a thunk
  // would re-read live state at apply time and could paint something never suppressed).
  // The confirmed baseline is server truth and keeps updating regardless.
  let dragHold: string | null = null;
  const tierPending = new Map<string, TierEntryDto[]>();
  const isHeld = (tierId: string): boolean => dragHold === tierId;
  /** Paint a deferred snapshot, unless the tier has since been deleted. */
  const applyPending = (tierId: string): void => {
    const pending = tierPending.get(tierId);
    tierPending.delete(tierId);
    if (pending === undefined || deletedTiers.has(tierId)) return;
    if (state.tierEntries[tierId] === undefined) return; // tier no longer present
    setState('tierEntries', tierId, pending);
  };
  const dropPending = (tierId: string): void => void tierPending.delete(tierId);

  // Auto-layer single-flight: serialize `setAutoLayers` so rapid toggles apply in
  // order, sending the latest desired state; roll back to the last confirmed view.
  let autoLayersDesired: {
    structural: boolean;
    cascade: boolean;
    semantic?: boolean;
    semanticLearning?: boolean;
    sticky?: boolean;
  } | null = null;
  let autoLayersInFlight = false;
  let autoLayersConfirmed: AutoLayers | null = null;

  // Per-domain mutation sequences (the #19 generation-guard pattern applied to
  // load-vs-mutation): every config mutation bumps its domain counter; each loader
  // captures the counter before its GET(s) and discards its (now-stale) result if a
  // mutation raced in during the load — the optimistic/confirmed state is newer.
  let routingSeq = 0;
  let budgetsSeq = 0;
  let channelsSeq = 0;
  // Identity generation (add-auto-threshold-calibration r3-High-1): bumped on
  // sign-out and on session replacement, so identity-scoped routing/telemetry
  // caches can neither survive an account change nor be repopulated by an
  // in-flight response captured under the previous principal.
  let identityGen = 0;
  // The shared destructive confirmation's one slot (adopt-red-destructive-actions D6). A
  // request occupies it from `reserveDestructive` until the dialog closes, including while a
  // site is still preparing its request (`removeUnlistedModel` counts the impact first), so a
  // trigger activated twice can never stack two dialogs. `destructiveHold` is the token of
  // the reservation being prepared, 0 when none is.
  let destructiveHold = 0;
  let destructiveHolds = 0;
  /** Take the slot, or null when a request is already open or being prepared. The returned
   * opener opens the request it is given, or with null gives the slot back; either way it
   * acts once, and not at all after an identity change. */
  const reserveDestructive = (): ((request: DestructiveRequest | null) => void) | null => {
    if (state.destructive !== null || destructiveHold !== 0) return null;
    destructiveHolds += 1;
    const mine = destructiveHolds;
    destructiveHold = mine;
    const gen = identityGen;
    return (request) => {
      if (destructiveHold !== mine) return; // already used, or dropped at an identity change
      destructiveHold = 0;
      if (request !== null && gen === identityGen) setState('destructive', { ...request });
    };
  };
  const bumpRouting = (): void => {
    routingSeq += 1;
  };
  // Dedicated LATEST-WINS rules generation (add-band-target-ui r2-High-1):
  // bumped when a reconcile (or a full routing load) STARTS; only the newest
  // committer wins. The domain-wide routingSeq cannot order concurrent rule
  // re-lists (any tier mutation bumps it), so rules convergence gets its own
  // counter. A SUPERSEDED run never reports success of its own (r3-High-1) —
  // it defers to the newest run's outcome, so `unverified` can only be
  // cleared by a reconcile that actually committed.
  let rulesGen = 0;
  let newestReconcile: Promise<'committed' | 'failed'> | null = null;
  const reconcileRules = (): Promise<'committed' | 'failed'> => {
    const gen = ++rulesGen;
    const idGen = identityGen;
    const holder: { run: Promise<'committed' | 'failed'> | null } = { run: null };
    const run: Promise<'committed' | 'failed'> = (async () => {
      let outcome: 'committed' | 'failed';
      try {
        const rows = await client.listRules();
        if (gen !== rulesGen || idGen !== identityGen) {
          outcome = 'failed'; // superseded — resolved below via the newest run
        } else {
          setState('rules', rows);
          setState('bt', 'unverified', false);
          setState('wt', 'unverified', false);
          outcome = 'committed';
        }
      } catch {
        outcome = 'failed';
      }
      // Superseded (a newer run started): our own result is meaningless —
      // report the NEWEST authoritative outcome instead (finite chain: each
      // hop awaits a strictly newer run).
      if (gen !== rulesGen && newestReconcile !== null && newestReconcile !== holder.run) {
        return newestReconcile;
      }
      return outcome;
    })();
    holder.run = run;
    newestReconcile = run;
    return run;
  };

  const resetIdentityScoped = (): void => {
    identityGen += 1;
    setState('breaker', {
      status: null,
      loading: false,
      saving: false,
      loadError: null,
      saveError: null,
    });
    setState('clientVersions', {
      status: null,
      loading: false,
      saving: false,
      loadError: null,
      saveError: null,
    });
    // A field message is identity-scoped like the form it sits on.
    clearFields(FIELD_IDS);
    bumpBudgets();
    bumpChannels();
    limitsReadGen += 1;
    progressLoader.cancel();
    deletedBudgets.clear();
    pendingBudgets.clear();
    lastAggregateAt = 0;
    // Overlay state is identity-scoped: an expanded narrow-width nav that outlives a
    // sign-out would greet the next session with a scrim over `inert` content.
    setState('navExpanded', false);
    setState('accountMenuOpen', false);
    // So is the destructive confirmation: a request names the previous account's resource,
    // and one being prepared must not open under the next session.
    destructiveHold = 0;
    setState('destructive', null);
    bumpRouting(); // discard in-flight routing loads captured under the old principal
    // The tier writer's bookkeeping is identity-scoped too: a queued order, a tombstone
    // or a deferred drag snapshot from the previous principal must never be sent or
    // painted under the new session. `tierInFlight` is not cleared — its drain loop owns
    // it and self-clears; the generation check makes those completions inert.
    tierDesired.clear();
    deletedTiers.clear();
    tierPending.clear();
    dragHold = null;
    rulesGen += 1; // an old account's in-flight rules reconcile can never commit (r3-High-2)
    // Live-view state is identity-scoped too (phase1-tune-dashboard-polling): the fold
    // state is closure-held, and the settle handoff's durable refresh is guarded only by
    // its SLICE generation (which orders requests *within* one identity and cannot detect
    // an identity change). Clear both, and invalidate `recent` so a refresh started under
    // the previous owner can never commit under the new one. At an identity boundary
    // tenant isolation overrides handoff continuity — dropping a row mid-settling-grace
    // is correct and required.
    inflightState = emptyStream();
    batchState = emptyBatchBand();
    batchHandedOff.clear();
    // So is the bridge's operating view (add-bridge-dashboard D16), one account's held jobs,
    // waits and spend: the epochs retire any read still in flight, and the next account's first
    // reads are not held back by this one's.
    heldEpoch += 1;
    summaryEpoch += 1;
    lastHeldReadAt = 0;
    lastSummaryReadAt = 0;
    bump('recent');
    // The REQUEST VIEW crosses the boundary too (fix-request-view-identity-scope): the
    // paginated list with its cursor and frozen window, and — the part that matters most —
    // the inspector's cached payloads, which hold prompt and response TEXT.
    //
    // This `bump` is the ONLY thing stopping an in-flight `loadRequests` from committing
    // under the next account: that loader carries a slice token, which cannot see an
    // identity change on its own. Do not remove it.
    //
    // Bumping alone is not enough either — a superseded loader's `finally` is inert by
    // design, so the loading and error indicators must be reset here or the page latches a
    // spinner it can never clear. `reqFilter` is deliberately kept: a display preference,
    // not another owner's data.
    //
    // `reqAgentId` is the EXCEPTION to that rule (add-agent-request-attribution): an
    // agent id belongs to exactly one tenant, so carrying it across a principal change
    // would issue the next account's very first listing query under the previous
    // account's agent. It is tenant data wearing a preference's clothes.
    setState('reqAgentId', null);
    // The toast below is cleared with the rest; its timer goes with it, so a toast the next
    // account raises starts on its own full time (D13). A waiting toast was the previous
    // account's too.
    stopToastTimer();
    pendingToast = null;
    bump('requests');
    bump('newRows');
    // The Observe aggregates cross the boundary too (fix-analytics-identity-scope): spend
    // totals, the timeseries and the cost breakdowns are as much one account's data as its
    // request rows. Invalidate them AND clear what they populated — guarding the in-flight
    // response alone would leave the previous account's spend on screen — and normalise
    // their indicators, since a superseded slice's completion path is inert by design.
    bump('summary');
    bump('series');
    bump('breakdown');
    // The by-model figures are tenant data too (their model names), so a read begun as the previous
    // account is retired here and cannot commit under the next one (add-model-stack-chart D5).
    bump('modelStack');
    bump('agentStrip');
    setState(
      produce((s) => {
        s.budgets = [];
        s.budgetProgress = {};
        s.budgetsLoading = false;
        s.budgetsError = null;
        s.agents = [];
        s.agentsError = null;
        s.agentBridgeSaving = {};
        s.agentBridgeFailed = {};
        s.agentListingSaving = {};
        s.agentListingFailed = {};
        s.agentSilenceSaving = {};
        s.agentSilenceFailed = {};
        s.agentTierKeys = null;
        s.agentTierKeysFailed = false;
        s.agentDefaultTierSaving = {};
        s.agentDefaultTierFailed = {};
        s.agentLimitsSaving = {};
        s.agentLimitsFailed = {};
        // The per-agent figures are one account's data: the ONLY place `agentStatsLoaded` is
        // cleared (adopt-figure-states D5). `loadAgentStats` checks `identityGen`, so a read
        // begun as the previous account cannot commit under the next.
        s.agentStats = {};
        s.agentStatsLoaded = false;
        s.agentStatsLoading = false;
        s.agentStatsError = null;
        s.channels = [];
        s.channelsLoading = false;
        s.channelsError = null;
        s.bf = emptyBudgetForm();
        s.toast = null;
        s.modal = null;
        s.inflightRows = [];
        s.inflightMeta = null;
        s.liveRows = [];
        s.liveRowsLoaded = false;
        s.liveRowsError = null;
        s.batchRows = [];
        s.recentRequests = [];
        s.agentStrip = [];
        s.agentStripLoaded = false;
        s.agentStripError = null;
        s.agentStripTruncated = false;
        s.analyticsSummary = null;
        s.analyticsSummaryLoading = false;
        s.analyticsSummaryError = null;
        s.analyticsSeries = [];
        s.analyticsSeriesLoading = false;
        s.analyticsSeriesError = null;
        s.analyticsSeriesLoaded = false;
        s.analyticsBreakdown = { model: [], provider: [], agent: [] };
        s.analyticsBreakdownLoading = false;
        s.analyticsBreakdownError = null;
        // The by-model slice and the colour slots each model held: one account's figures and
        // names. `overviewChartView` is deliberately kept, a display preference like `reqFilter`.
        s.modelStack = null;
        s.modelStackLoading = false;
        s.modelStackError = null;
        s.modelStackLoadedFor = null;
        s.modelStackSlots = [];
        s.recentRequestsLoading = false;
        s.recentRequestsLoaded = false;
        s.requestList = [];
        s.requestCursor = null;
        s.requestWindow = null;
        s.requestListLoading = false;
        s.requestListError = null;
        // Freshness state belongs to one owner and one frozen window.
        s.requestsPaged = false;
        s.requestsNew = null;
        // The inspector's retained record is one owner's request, like the selection and the
        // payload text beside it (add-docked-inspector D7). Cleared in this same write, and
        // `newerRecord` only ever REPLACES a record, so a list begun as the previous owner —
        // already inert through the `requests` / `recent` bumps above — has none to restore.
        s.selId = null;
        s.selRecord = null;
        s.selBodies = { rows: null, loading: false, error: null };
        s.streamHealth = 'polling';
        s.lastDataEventAt = null;
        s.autoLayers = null;
        s.calHistory = { rows: [], loaded: false, error: null };
        s.semLearn = { status: null, loaded: false, error: null };
        s.autoPerf = { data: null, loaded: false, error: null, range: '7d' };
        s.bridgeHeld = emptyBridgeHeld();
        s.bridgeSummary = emptyBridgeSummary();
        s.batchesOrigin = 'all';
        s.bt = {
          busy: { auto_high: false, auto_low: false },
          errors: { auto_high: null, auto_low: null },
          errorScope: { auto_high: null, auto_low: null },
          unverified: false,
        };
        s.pc = { status: null, loaded: false, loadError: null, refreshError: null, busy: false };
      }),
    );
  };
  const bumpBudgets = (): void => {
    budgetsSeq += 1;
  };
  const bumpChannels = (): void => {
    channelsSeq += 1;
  };
  // Tombstoned tier ids — a delete retires any queued/in-flight writer so a late PUT
  // response can't resurrect the tier's snapshot or raise a misleading 404 toast.
  const deletedTiers = new Set<string>();

  const loadRouting = async (): Promise<void> => {
    setState({ routingLoading: true, routingError: null });
    // Capture the mutation counter BEFORE the GETs; if any routing mutation lands
    // while we load, this GET saw the old config and must be discarded (else it
    // would restore stale visible state AND the stale rollback baseline).
    const seq = routingSeq;
    // A full routing load is an authoritative rules read too (r3-High-2): it
    // joins the rules generation so an in-flight reconcile can't overwrite it
    // (or vice versa), and its successful commit counts as verification.
    const rGen = ++rulesGen;
    try {
      // Providers ride along so the Routing page can label its model groups by
      // provider name even when the Providers page was never visited.
      const [tiers, models, rules, autoLayers, providerRows] = await Promise.all([
        client.listTiers(),
        client.listModels(),
        client.listRules(),
        client.getAutoLayers(),
        client.listProviders(),
      ]);
      const entries = await Promise.all(tiers.map((t) => client.listTierEntries(t.id)));
      if (routingSeq !== seq) return; // a mutation raced in — keep the newer state
      setState(
        produce((s) => {
          s.routingTiers = tiers;
          s.allModels = models;
          if (rGen === rulesGen) {
            s.rules = rules;
            s.bt.unverified = false; // an authoritative full read verified the truth
          }
          s.autoLayers = autoLayers;
          s.providers = providerRows.map(toProvider);
          // A refresh rebuilds every chain — which would rip the rows out from under a
          // live drag. The held tier keeps its visible order; its loaded list is deferred
          // and applied when the drag ends. Everything else loads normally, and the
          // confirmed baseline always tracks server truth.
          const held = dragHold;
          const heldVisible = held !== null ? s.tierEntries[held] : undefined;
          s.tierEntries = {};
          s.confirmedEntries = {};
          tiers.forEach((t, i) => {
            const list = entries[i] ?? [];
            s.confirmedEntries[t.id] = list.map((e) => ({ modelId: e.modelId, mode: e.mode }));
            if (t.id === held && heldVisible !== undefined) {
              s.tierEntries[t.id] = heldVisible;
              tierPending.set(t.id, list);
            } else {
              s.tierEntries[t.id] = list;
            }
          });
          // The held tier is GONE from an authoritative load — deleted by another
          // session. Preserving entries for a tier the load no longer lists would strand
          // an orphan array for a card that is no longer rendered, so abandon the drag
          // outright and let the load apply in full.
          if (held !== null && !tiers.some((t) => t.id === held)) {
            dragHold = null;
            tierPending.delete(held);
            tierDesired.delete(held);
            // Tombstone it exactly as a local delete would: an authoritative load saying
            // the tier is gone must also make a late `dragend` a no-op rather than PUT a
            // chain to a tier that no longer exists.
            deletedTiers.add(held);
          }
        }),
      );
      // A COPY: the store merges optimistic writes into the object it was given, which would
      // otherwise rewrite the value a failed save rolls back to.
      autoLayersConfirmed = { ...autoLayers };
    } catch (e) {
      if (routingSeq === seq) setState('routingError', err(e));
    } finally {
      setState('routingLoading', false);
    }
  };

  /** The one write behind the bridge switch, its deadline field and its cache lifetime
   * (add-batch-bridge, add-bridge-fallback, add-bridge-cache-policy): it never throws, and what the card then shows is what the server
   * returned, so a refused write leaves the tier as it was. */
  const writeTierBridge = async (
    tierId: string,
    patch: UpdateTierInput,
  ): Promise<TierBridgeResult> => {
    const gen = identityGen;
    try {
      const updated = await client.updateTier(tierId, patch);
      // Completed under a previous principal: inert, and nothing of it is this session's.
      if (gen !== identityGen) return { ok: false, message: '' };
      // A routing load that began before this write would put the old values back.
      bumpRouting();
      // The server's state, not the requested one.
      setState('routingTiers', (t) => t.id === tierId, {
        interactiveMode: updated.interactiveMode,
        bridgeAttemptDeadlineMs: updated.bridgeAttemptDeadlineMs,
        bridgeTurnTotalMs: updated.bridgeTurnTotalMs,
        bridgeCacheTtl: updated.bridgeCacheTtl,
      });
      return { ok: true, openBridgedJobs: updated.openBridgedJobs ?? null };
    } catch (e) {
      if (gen !== identityGen) return { ok: false, message: '' };
      // A bounds refusal is a 400 (the DTO) or a 422 (above the instance's total) that names
      // the field.
      const deadlineRefused =
        isApiError(e) &&
        (e.status === 400 || e.status === 422) &&
        e.message.includes('bridgeAttemptDeadlineMs');
      return { ok: false, message: err(e), ...(deadlineRefused ? { deadlineRefused } : {}) };
    }
  };

  const modelEntryInfo = (modelId: string): TierEntryDto['model'] => {
    const m = state.allModels.find((x) => x.id === modelId);
    return m
      ? {
          id: m.id,
          providerId: m.providerId,
          externalModelId: m.externalModelId,
          displayName: m.displayName,
        }
      : null;
  };

  const buildEntries = (tierId: string, ordered: readonly TierEntryInput[]): TierEntryDto[] =>
    ordered.map((e, position) => ({
      id: `pending-${tierId}-${e.modelId}`,
      tierId,
      modelId: e.modelId,
      position,
      mode: e.mode ?? 'any',
      model: modelEntryInfo(e.modelId),
    }));

  const currentModelIds = (tierId: string): string[] =>
    (state.tierEntries[tierId] ?? []).map((e) => e.modelId);

  /** The visible chain as replacement input — each id paired with the mode it
   * currently carries. Every reorder/remove/set-primary goes through this, so no
   * local path can drop a reservation before a request is even sent
   * (add-batch-mode-routing task 5.1). */
  const currentEntries = (tierId: string): TierEntryInput[] =>
    (state.tierEntries[tierId] ?? []).map((e) => ({ modelId: e.modelId, mode: e.mode }));

  /** Re-pair an ordering of ids with the modes those ids currently hold. */
  const withCurrentModes = (tierId: string, modelIds: readonly string[]): TierEntryInput[] => {
    const byId = new Map(currentEntries(tierId).map((e) => [e.modelId, e.mode]));
    return modelIds.map((modelId) => ({ modelId, mode: byId.get(modelId) ?? 'any' }));
  };

  /** Apply an ordered chain optimistically (immediate UI), then schedule a
   * serialized PUT that sends the latest desired order. */
  const applyTierOrder = (tierId: string, modelIds: string[]): void =>
    applyTierEntries(tierId, withCurrentModes(tierId, modelIds));

  const applyTierEntries = (tierId: string, ordered: TierEntryInput[]): void => {
    setState('tierEntries', tierId, buildEntries(tierId, ordered));
    scheduleTierWrite(tierId, ordered);
  };

  const scheduleTierWrite = (tierId: string, ordered: TierEntryInput[]): void => {
    if (deletedTiers.has(tierId)) return; // tombstoned — no writes for a deleted tier
    bumpRouting(); // a mutation is starting — invalidate any in-flight loadRouting
    tierDesired.set(tierId, { ordered, gen: identityGen });
    if (!tierInFlight.has(tierId)) void drainTierWrites(tierId);
  };

  const drainTierWrites = async (tierId: string): Promise<void> => {
    tierInFlight.add(tierId);
    try {
      while (tierDesired.has(tierId)) {
        const queued = tierDesired.get(tierId);
        tierDesired.delete(tierId);
        if (queued === undefined) continue;
        // An order queued by a PREVIOUS principal must never be sent under this session.
        // Skipping only the state writes would not be enough: the send itself happens
        // below, and the loop keeps draining.
        if (queued.gen !== identityGen) continue;
        const gen = queued.gen;
        try {
          const entries = await client.replaceTierEntries(tierId, queued.ordered);
          if (gen !== identityGen) continue; // identity changed mid-flight — inert
          if (deletedTiers.has(tierId)) continue; // deleted mid-flight — don't resurrect
          bumpRouting();
          setState(
            'confirmedEntries',
            tierId,
            entries.map((e) => ({ modelId: e.modelId, mode: e.mode })),
          );
          // Reconcile the visible chain to the server truth ONLY when no newer edit
          // is queued — else the newer optimistic state stays and the next PUT wins.
          // A live drag counts as a queued edit: defer rather than repaint under it.
          if (!tierDesired.has(tierId)) {
            if (isHeld(tierId)) tierPending.set(tierId, entries);
            else setState('tierEntries', tierId, entries);
          }
        } catch (e) {
          if (gen !== identityGen) continue; // stale: no state write AND no toast
          if (deletedTiers.has(tierId)) continue; // deleted — no misleading 404 toast
          // Roll back to the last CONFIRMED order (never the failed optimistic one),
          // and only when no newer edit is queued. Read the baseline HERE, after the
          // await — a value captured before it can be older than a reconcile that
          // landed while this PUT was in flight, and would then overwrite it.
          if (!tierDesired.has(tierId)) {
            const rollback = buildEntries(tierId, [...(state.confirmedEntries[tierId] ?? [])]);
            if (isHeld(tierId)) tierPending.set(tierId, rollback);
            else setState('tierEntries', tierId, rollback);
          }
          sayFailure(err(e));
        }
      }
    } finally {
      tierInFlight.delete(tierId);
    }
  };

  const scheduleAutoLayers = (desired: {
    structural: boolean;
    cascade: boolean;
    semantic?: boolean;
    semanticLearning?: boolean;
    sticky?: boolean;
  }): void => {
    bumpRouting(); // an auto-layer mutation is starting — invalidate in-flight loads
    // A write not yet sent is replaced by the newer one. Carry forward what the newer one
    // omits (add-sticky-auto-routing): a queued sticky flip (cleared by structural off, as
    // the server would), and, under a sticky write, a queued layer or learning choice.
    const pending = autoLayersDesired;
    const merged = { ...desired };
    if (merged.sticky === undefined && pending?.sticky !== undefined) {
      merged.sticky = merged.structural && pending.sticky;
    }
    if (merged.semantic === undefined && pending?.semantic !== undefined) {
      merged.semantic = pending.semantic;
      if (pending.semanticLearning !== undefined) {
        merged.semanticLearning = pending.semanticLearning;
      }
    }
    autoLayersDesired = merged;
    if (!autoLayersInFlight) void drainAutoLayers();
  };

  const drainAutoLayers = async (): Promise<void> => {
    autoLayersInFlight = true;
    try {
      while (autoLayersDesired !== null) {
        const desired = autoLayersDesired;
        autoLayersDesired = null;
        const confirmed = autoLayersConfirmed;
        try {
          const next = await client.setAutoLayers(desired);
          bumpRouting();
          autoLayersConfirmed = next;
          if (autoLayersDesired === null) setState('autoLayers', next);
        } catch (e) {
          if (autoLayersDesired === null && confirmed !== null) {
            setState('autoLayers', confirmed);
          }
          sayFailure(err(e));
        }
      }
    } finally {
      autoLayersInFlight = false;
    }
    // Any layer mutation can change L2 effectiveness (a dependency-down clears
    // learning server-side); refresh the card so it never shows a stale enabled/
    // source (clink change-4 Med-3). Guarded on capability so non-semantic
    // instances never fetch. All auto-layer writes serialize through this drain,
    // so semantic-learning toggles ride the same queue (clink change-4 Med-2).
    if (autoLayersConfirmed?.semanticAvailable === true) void loadSemanticLearning();
  };

  const loadCalHistory = async (): Promise<void> => {
    const seq = ++calHistorySeq; // a superseded response never overwrites a newer one
    const gen = identityGen;
    try {
      const rows = await client.calibrationHistory();
      if (seq !== calHistorySeq || gen !== identityGen) return; // superseded, or a different account
      setState('calHistory', { rows, loaded: true, error: null });
    } catch (e) {
      if (seq !== calHistorySeq || gen !== identityGen) return;
      setState('calHistory', (c) => ({ ...c, loaded: true, error: err(e) }));
    }
  };

  const loadSemanticLearning = async (): Promise<void> => {
    const gen = identityGen;
    const sgen = ++semLearnGen; // superseded by a later load OR by a revert's commit
    try {
      const status = await client.semanticLearningStatus();
      if (sgen !== semLearnGen || gen !== identityGen) return;
      setState('semLearn', { status, loaded: true, error: null });
    } catch (e) {
      if (sgen !== semLearnGen || gen !== identityGen) return;
      setState('semLearn', (c) => ({ ...c, loaded: true, error: err(e) }));
    }
  };

  const loadPricingStatus = async (): Promise<void> => {
    const gen = identityGen;
    try {
      const status = await client.pricingStatus();
      if (gen !== identityGen) return;
      setState('pc', (c) => ({ ...c, status, loaded: true, loadError: null }));
    } catch (e) {
      if (gen !== identityGen) return;
      setState('pc', (c) => ({ ...c, loaded: true, loadError: err(e) }));
    }
  };

  /** Instance-wide, so admin and self-host only (the API refuses anyone else). */
  const breakerAllowed = (): boolean =>
    state.session?.role === 'admin' && state.session.mode === 'selfhosted';

  const loadBreaker = async (): Promise<void> => {
    if (!breakerAllowed() || state.breaker.loading || state.breaker.saving) return;
    const gen = identityGen;
    setState('breaker', 'loading', true);
    try {
      const status = await client.adminGetBreaker();
      if (gen === identityGen && breakerAllowed()) {
        setState('breaker', { status, loadError: null, saveError: null });
      }
    } catch (error) {
      if (gen === identityGen) setState('breaker', { status: null, loadError: err(error) });
    } finally {
      if (gen === identityGen) setState('breaker', 'loading', false);
    }
  };

  const setBreakerThreshold = async (threshold: number | null): Promise<boolean> => {
    const { status, loading, saving } = state.breaker;
    if (!breakerAllowed() || loading || saving || !status) return false;
    const gen = identityGen;
    setState('breaker', { saving: true, saveError: null });
    try {
      const updated = await client.adminSetBreaker(threshold);
      if (gen !== identityGen || !breakerAllowed()) return false;
      setState('breaker', 'status', updated);
      return true;
    } catch (error) {
      if (gen === identityGen) setState('breaker', 'saveError', err(error));
      return false;
    } finally {
      if (gen === identityGen) setState('breaker', 'saving', false);
    }
  };

  const loadClientVersions = async (): Promise<void> => {
    if (
      state.session?.role !== 'admin' ||
      state.clientVersions.loading ||
      state.clientVersions.saving
    )
      return;
    const gen = identityGen;
    setState('clientVersions', (slice) => ({ ...slice, loading: true }));
    try {
      const status = await client.adminGetClientVersions();
      if (gen === identityGen && state.session?.role === 'admin') {
        setState('clientVersions', { status, loadError: null, saveError: null });
      }
    } catch (error) {
      if (gen === identityGen) setState('clientVersions', { status: null, loadError: err(error) });
    } finally {
      if (gen === identityGen) setState('clientVersions', 'loading', false);
    }
  };

  const setClientVersionMode = async (mode: ClientVersionMode): Promise<boolean> => {
    const { status, loading, saving } = state.clientVersions;
    if (
      state.session?.role !== 'admin' ||
      loading ||
      saving ||
      !status ||
      status.hardOff ||
      status.mode === mode
    ) {
      return false;
    }
    const gen = identityGen;
    setState('clientVersions', { saving: true, saveError: null });
    try {
      const updated = await client.adminSetClientVersionMode(mode);
      if (gen !== identityGen || state.session?.role !== 'admin') return false;
      setState('clientVersions', 'status', updated);
      return true;
    } catch (error) {
      if (gen === identityGen) setState('clientVersions', 'saveError', err(error));
      return false;
    } finally {
      if (gen === identityGen) setState('clientVersions', 'saving', false);
    }
  };

  const runPricingRefresh = async (): Promise<void> => {
    if (state.pc.busy) return; // single-flight
    // Identity captured BEFORE the POST: every completion-side write below is
    // guarded, so a sign-out/replacement mid-flight discards the effects
    // entirely (add-pricing-refresh-ui r1-Med-5).
    const gen = identityGen;
    setState('pc', (c) => ({ ...c, busy: true, refreshError: null }));
    try {
      const { added } = await client.pricingRefresh();
      if (gen !== identityGen) return;
      say(added > 0 ? `+${String(added)} price versions` : '+0 — no changes');
      await loadPricingStatus();
      if (gen !== identityGen) return;
      setState('pc', 'busy', false);
    } catch (e) {
      if (gen !== identityGen) return;
      // The REFRESH failed — its retry is the Refresh button itself, never a
      // status GET masquerading as one (r3-Med-4).
      setState('pc', (c) => ({ ...c, busy: false, refreshError: err(e) }));
    }
  };

  const loadAutoPerf = async (): Promise<void> => {
    // Race guard (r3-High-1): stamp each request; commit only if it is still
    // the newest AND the selected range hasn't moved — a slow older response
    // must never be labeled as the newly selected range.
    const requested = state.autoPerf.range;
    const seq = ++autoPerfSeq;
    const gen = identityGen; // never label another account's data (r3-High-1)
    const { from, to, bucket } = rangeToParams(requested, Date.now());
    try {
      const data = await client.autoPerformance({ from, to }, bucket);
      if (seq !== autoPerfSeq || gen !== identityGen || state.autoPerf.range !== requested) return;
      setState('autoPerf', { data, loaded: true, error: null, range: requested });
    } catch (e) {
      if (seq !== autoPerfSeq || gen !== identityGen || state.autoPerf.range !== requested) return;
      setState('autoPerf', 'error', err(e));
      setState('autoPerf', 'loaded', true);
    }
  };

  const loadTimeoutDefaults = async (): Promise<void> => {
    if (state.tdefaults !== null) return; // instance-constant — fetch once
    try {
      const d = await client.providerTimeoutDefaults();
      setState('tdefaults', d);
    } catch {
      // Placeholder-only data — the form falls back to neutral copy.
    }
  };

  const loadBodyCapture = async (): Promise<void> => {
    const gen = identityGen;
    try {
      const status = await client.bodyCaptureStatus();
      if (gen !== identityGen) return;
      setState('bc', { status, loaded: true, error: null, busy: false });
    } catch (e) {
      if (gen !== identityGen) return;
      setState('bc', (c) => ({ ...c, loaded: true, error: err(e), busy: false }));
    }
  };

  /** One guarded mutation runner for the capture card (single-flight). */
  const bcMutate = async (fn: () => Promise<unknown>, okMsg?: string): Promise<void> => {
    if (state.bc.busy) return;
    const gen = identityGen;
    setState('bc', (c) => ({ ...c, busy: true, error: null }));
    try {
      await fn();
      if (gen !== identityGen) return;
      if (okMsg !== undefined) say(okMsg);
      await loadBodyCapture();
    } catch (e) {
      if (gen !== identityGen) return;
      setState('bc', (c) => ({ ...c, busy: false, error: err(e) }));
    }
  };

  /** `bcMutate`'s sibling for the shared destructive dialog (adopt-red-destructive-actions
   * D6). `bcMutate` returns at once, sending nothing, while `bc.busy` is set, and catches a
   * failure into `bc.error` and resolves: a dialog step built on it would close the dialog as
   * a success after a failure, or with nothing sent. This one shares the busy flag but
   * rejects instead, with a reason the dialog's alert names, and leaves `bc.error` unwritten,
   * so the card behind the dialog does not repeat the failure. On success it keeps the toast
   * and the status reload. The card's own calls keep `bcMutate` as it is. */
  const bcMutateInDialog = async (fn: () => Promise<unknown>, okMsg?: string): Promise<void> => {
    if (state.bc.busy) {
      throw new Error('Another body-capture change is still saving. Try again once it finishes.');
    }
    const gen = identityGen;
    setState('bc', 'busy', true);
    try {
      await fn();
    } catch (e) {
      if (gen !== identityGen) return;
      setState('bc', 'busy', false);
      throw dialogFailure(e);
    }
    if (gen !== identityGen) return;
    if (okMsg !== undefined) say(okMsg);
    await loadBodyCapture();
  };
  const bcRunner = (call?: DestructiveCall): typeof bcMutate =>
    call?.from === 'dialog' ? bcMutateInDialog : bcMutate;

  const setBodyCaptureMode = (
    mode: 'off' | 'errors_only' | 'all',
    call?: DestructiveCall,
  ): Promise<void> =>
    bcRunner(call)(
      () => client.bodyCaptureUpdate({ mode }),
      mode === 'off' ? 'Body capture off' : 'Body capture on',
    );

  const setBodyCaptureRetention = (retentionDays: number | null): Promise<void> =>
    bcMutate(() =>
      client.bodyCaptureUpdate(
        retentionDays === null ? { retentionDays: null, keepForever: true } : { retentionDays },
      ),
    );

  const purgeBodies = (call?: DestructiveCall): Promise<void> =>
    bcRunner(call)(async () => {
      const { purged } = await client.bodyCapturePurge();
      say(`Purged ${String(purged)} stored bod${purged === 1 ? 'y' : 'ies'}`);
    });

  const setAgentBodyOverride = (
    agentId: string,
    override: 'always' | 'never' | null,
  ): Promise<void> => bcMutate(() => client.bodyCaptureSetOverride(agentId, override));

  // --- the inspector's retained record (add-docked-inspector design D7) ---

  /** The loaded row for `id`: the request list first, then the Overview card's recent
   * requests, as the inspector's old live lookup searched. `null` when neither holds it. */
  const loadedRow = (id: string): RequestRow | null =>
    state.requestList.find((r) => r.id === id) ??
    state.recentRequests.find((r) => r.id === id) ??
    // add-live-concurrency-view: a settled request opened from the Live page's panel.
    state.liveRows.find((r) => r.id === id) ??
    null;

  /** The record `select(id)` captures: the loaded row, or — for the SAME id only — the record
   * already retained, so re-selecting a request that has left the lists keeps it open. Any
   * other id found in neither list captures `null`, never the previous record, so
   * `select('no-such-request')` closes the inspector. */
  const captureRecord = (id: string | null): RequestRow | null => {
    if (id === null) return null;
    const loaded = loadedRow(id);
    if (loaded !== null) return loaded;
    return state.selRecord?.id === id ? state.selRecord : null;
  };

  /** The newer same-id row a load brings for the retained record, written in that load's own
   * `setState`. `undefined` when there is no record or the load does not carry it: absence
   * never clears the record, and a load never opens one. */
  const newerRecord = (rows: readonly RequestRow[]): RequestRow | undefined => {
    const id = state.selRecord?.id;
    return id === undefined ? undefined : rows.find((r) => r.id === id);
  };

  /** Select a request, or close the inspector with `null`: the selection, its retained record
   * and the cached payload text in ONE write, so the identity boundary that clears one clears
   * all three, and the Payload section starts collapsed on every selection (D7, D8). */
  const select = (id: string | null): void => {
    setState({
      selId: id,
      selRecord: captureRecord(id),
      selBodies: { rows: null, loading: false, error: null },
    });
  };

  const loadSelectedBodies = async (id: string): Promise<void> => {
    const gen = identityGen;
    setState('selBodies', { rows: null, loading: true, error: null });
    try {
      const rows = await client.requestBodies(id);
      if (gen !== identityGen || state.selId !== id) return; // stale expand
      setState('selBodies', { rows, loading: false, error: null });
    } catch (e) {
      if (gen !== identityGen || state.selId !== id) return;
      setState('selBodies', { rows: null, loading: false, error: err(e) });
    }
  };

  const deleteSelectedBodies = async (id: string, call?: DestructiveCall): Promise<void> => {
    const gen = identityGen;
    try {
      await client.deleteRequestBodies(id);
    } catch (e) {
      if (gen !== identityGen) return;
      if (call?.from === 'dialog') throw dialogFailure(e);
      setState('selBodies', (c) => ({ ...c, error: err(e) }));
      return;
    }
    if (gen !== identityGen) return;
    say('Payloads deleted');
    setState('selBodies', { rows: null, loading: false, error: null });
    // The row's flag clears so the section disappears (data-driven gate). This is the store's
    // one in-place write to a loaded row — no load follows it — so the inspector's retained
    // record is patched in the SAME write (add-docked-inspector D7): the inspector renders the
    // record, not the list, and a record left alone would keep a Payload section whose bodies
    // are gone. Patched whether or not the row is still in either list, and only after the
    // identity guard above, so a delete resolving after an account change patches nothing.
    const flagged = (r: RequestRow): RequestRow => (r.id === id ? { ...r, hasBodies: false } : r);
    setState(
      produce((s) => {
        s.requestList = s.requestList.map(flagged);
        s.recentRequests = s.recentRequests.map(flagged);
        if (s.selRecord?.id === id) s.selRecord = { ...s.selRecord, hasBodies: false };
      }),
    );
  };

  const loadLimits = async (): Promise<void> => {
    const gen = identityGen;
    await Promise.all([loadBudgetConfiguration(), loadChannels(), loadAgents()]);
    if (gen === identityGen) await requestAggregateRefresh(() => progressLoader.load(true), true);
  };

  let limitsReadGen = 0;
  const deletedBudgets = new Set<string>();
  const pendingBudgets = new Set<string>();
  const loadBudgetConfiguration = async (): Promise<void> => {
    const read = ++limitsReadGen;
    const gen = identityGen;
    const seq = budgetsSeq;
    const current = () => gen === identityGen && seq === budgetsSeq && read === limitsReadGen;
    setState({ budgetsLoading: true, budgetsError: null });
    try {
      const budgets = await client.listBudgets();
      if (!current()) return;
      setState(
        produce((s) => {
          s.budgets = budgets.filter((b) => !deletedBudgets.has(b.id));
          for (const id of Object.keys(s.budgetProgress)) {
            const b = s.budgets.find((item) => item.id === id);
            const snap = s.budgetProgress[id]?.snapshot;
            if (!b || (snap && budgetFingerprint(b) !== budgetFingerprint(snap.budget)))
              delete s.budgetProgress[id];
          }
        }),
      );
    } catch (e) {
      if (current()) setState('budgetsError', err(e));
    } finally {
      if (current()) setState('budgetsLoading', false);
    }
  };
  const progressLoader = createBudgetProgressLoader({
    client,
    budgets: () => state.budgets.filter((b) => !pendingBudgets.has(b.id)),
    entries: () => state.budgetProgress,
    identity: () => identityGen,
    active: () => state.page === 'limits' && globalThis.document?.visibilityState !== 'hidden',
    reconcile: loadBudgetConfiguration,
    // A forced trailing cycle starts later than the original gate call. Count
    // that actual start in the shared floor so a poller's deferred resume cannot
    // add another immediate read when the single-flight cycle finishes.
    onCycleStart: () => {
      lastAggregateAt = Date.now();
    },
    set: (id, entry) =>
      setState(
        produce((s) => {
          if (entry) s.budgetProgress[id] = entry;
          else delete s.budgetProgress[id];
        }),
      ),
  });

  const loadChannels = async (): Promise<void> => {
    setState({ channelsLoading: true, channelsError: null });
    const cSeq = channelsSeq;
    const gen = identityGen;
    try {
      const channels = await client.listChannels();
      if (gen === identityGen && channelsSeq === cSeq) setState('channels', channels);
    } catch (e) {
      if (gen === identityGen && channelsSeq === cSeq) setState('channelsError', err(e));
    } finally {
      if (gen === identityGen && channelsSeq === cSeq) setState('channelsLoading', false);
    }
  };

  // --- observe (analytics) loaders ---

  // A monotonic generation PER SHARED mutable slice: whichever loader writes a
  // slice bumps its counter and applies its response only if still current, so a
  // stale (old-range) reply can't overwrite newer state — last-writer-wins across
  // pages (loadOverview/loadCosts share `summary` + the model breakdown).
  // `newRows` is the freshness probe's OWN generation (add-requests-freshness). Sharing
  // `requests` would let a probe cancel an append (or the reverse), and would let a late
  // probe restore the pill after the user had already clicked it or changed filters.
  const generation = {
    summary: 0,
    series: 0,
    breakdown: 0,
    modelStack: 0,
    agentStrip: 0,
    recent: 0,
    requests: 0,
    newRows: 0,
  };
  type SliceKey = keyof typeof generation;
  const bump = (key: SliceKey): number => (generation[key] += 1);
  const isCurrent = (key: SliceKey, token: number): boolean => generation[key] === token;

  /** Run a single-slice fetch with loading/error + the stale-response guard.
   *
   * Identity-aware HERE rather than at each call site (fix-analytics-identity-scope). The
   * slice token orders responses within one identity — its comment above says as much: it
   * exists so a stale *old-range* reply cannot overwrite newer state — and by construction
   * cannot observe an account change.
   *
   * Be precise about what this line does and does not do. For every slice that exists today
   * it is **unreachable**: `resetIdentityScoped` bumps all four, and `identityGen += 1`
   * happens inside it, so the token check alone already rejects a response that crosses the
   * boundary — degrading this check leaves every test passing. It is kept because this is a
   * SHARED runner: a slice added later and not bumped at the boundary would otherwise be
   * unprotected, and being safe by default is worth one line. It is deliberately not
   * presented as tested, because it cannot be from outside this closure.
   */
  async function runSlice<T>(
    key: SliceKey,
    setLoading: (v: boolean) => void,
    setError: (v: string | null) => void,
    fetchFn: () => Promise<T>,
    apply: (data: T) => void,
  ): Promise<void> {
    const idGen = identityGen;
    const token = bump(key);
    const current = (): boolean => isCurrent(key, token) && idGen === identityGen;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchFn();
      if (!current()) return;
      apply(data);
    } catch (e) {
      if (!current()) return;
      setError(err(e));
    } finally {
      if (current()) setLoading(false);
    }
  }

  const currentRange = (): { from: string; to: string; bucket: 'hour' | 'day' } =>
    rangeToParams(state.range, Date.now());

  const loadSummary = (range: { from: string; to: string }): Promise<void> =>
    runSlice(
      'summary',
      (v) => setState('analyticsSummaryLoading', v),
      (v) => setState('analyticsSummaryError', v),
      () => client.summary(range),
      (data) => setState('analyticsSummary', data),
    );

  // The breakdowns are one shared slice (Overview loads `model`; Costs loads all
  // three) — one generation so a stale reply is discarded wholesale.
  /** Overview's agent strip (add-agent-request-attribution): per-agent request
   * counts over the SELECTED range.
   *
   * Ranked by `requests` with an EXPLICIT limit, never the endpoint's defaults —
   * those are spend at limit 10, which omits exactly what this strip exists to
   * show. Best-effort: a failure leaves `agentStripLoaded` false so the strip
   * shows a neutral state rather than presenting an absence as a measured zero. */
  const loadAgentStrip = async (): Promise<void> => {
    const token = bump('agentStrip');
    setState({ agentStripLoaded: false, agentStripError: null });
    try {
      const { from, to } = currentRange();
      const rows = await client.breakdown('agent', { from, to }, AGENT_STRIP_LIMIT, 'requests');
      if (!isCurrent('agentStrip', token)) return;
      setState(
        produce((s) => {
          s.agentStrip = rows;
          s.agentStripLoaded = true;
          s.agentStripError = null;
          // A full page means the cap may have hidden agents; the UI discloses it.
          s.agentStripTruncated = rows.length >= AGENT_STRIP_LIMIT;
        }),
      );
    } catch (e) {
      if (!isCurrent('agentStrip', token)) return;
      setState({ agentStripLoaded: false, agentStripError: err(e) });
    }
  };

  const loadBreakdowns = async (
    dims: CostDimension[],
    /** Overview passes `spend` EXPLICITLY: it shares this slice with Costs and must stay
     * spend-only, rather than inheriting whatever the Costs panels last selected. */
    metric: BreakdownMetric = 'spend',
    /** The window to read, when the caller already fixed one: the Overview's refresh and a metric
     * flip read the card and the by-model chart over ONE window, so the figures that must
     * reconcile were read over the same range (add-model-stack-chart D5). */
    window?: { from: string; to: string },
  ): Promise<void> => {
    const { from, to } = window ?? currentRange();
    const range = { from, to };
    // Snapshot the axes BEFORE awaiting — a reply must be attributed to the selection it
    // was made under, not to whatever is selected when it lands.
    const forKey = { range: state.range, metric };
    const token = bump('breakdown');
    setState({ analyticsBreakdownLoading: true, analyticsBreakdownError: null });
    try {
      const results = await Promise.all(
        dims.map((d) => client.breakdown(d, range, undefined, metric)),
      );
      if (!isCurrent('breakdown', token)) return;
      setState(
        produce((s) => {
          dims.forEach((d, i) => {
            s.analyticsBreakdown[d] = results[i] ?? [];
          });
          s.breakdownLoadedFor = forKey;
        }),
      );
    } catch (e) {
      if (!isCurrent('breakdown', token)) return;
      setState('analyticsBreakdownError', err(e));
    } finally {
      if (isCurrent('breakdown', token)) setState('analyticsBreakdownLoading', false);
    }
  };

  /** The by-model chart's data is read only while it is SHOWN: the Overview is the open page and
   * `by model` is selected (add-model-stack-chart D5). Never from selection alone: the selection
   * survives navigation, and `setBreakdownMetric` is also called from Costs. */
  const modelStackShown = (): boolean =>
    state.page === 'overview' && state.overviewChartView === 'by-model';

  /** Read the by-model slice for the CURRENT range and metric over `window`, through the same
   * generation-guarded runner as the other slices, so a reply overtaken by a newer read, or begun
   * under the previous account, is discarded. The axes are snapshotted BEFORE awaiting: a reply is
   * attributed to the selection it was made under, never to whatever is selected when it lands.
   * The apply step commits the figures, the stamp and the colour slots together. */
  const loadModelStack = (
    window: { from: string; to: string },
    bucket: 'hour' | 'day',
  ): Promise<void> => {
    const forKey = { range: state.range, metric: state.breakdownMetric, ...window };
    return runSlice(
      'modelStack',
      (v) => setState('modelStackLoading', v),
      (v) => setState('modelStackError', v),
      () => client.timeseriesByModel(window, bucket, forKey.metric, MODEL_STACK_DEFAULT_LIMIT),
      (view) =>
        setState(
          produce((s) => {
            s.modelStack = view;
            s.modelStackLoadedFor = forKey;
            // A model that stays drawn keeps its slot, a newcomer takes the lowest free one.
            s.modelStackSlots = assignSlots(s.modelStackSlots, drawnKeys(view));
          }),
        ),
    );
  };

  // add-inflight-requests: the live-view fold state is closure-held; only the
  // derived display array `inflightRows` lives in the reactive store.
  // ONE fold state for both drivers (phase2-add-dashboard-event-stream): the stream
  // and the poll must never diverge, so the appliers and the poll fold share it.
  let inflightState: StreamState = emptyStream();

  /** Fold-application epoch (add-requests-inflight-band).
   *
   * `loadInflight` captures this on START and refuses to commit if it has moved, so a
   * snapshot that lost the race cannot overwrite newer state. It is bumped by BOTH a newer
   * load and any stream mutation, because the two write the same fold: a poll still in
   * flight can land after an `onStarted`/`onSettled`/`onSnapshot` and undo it — the likelier
   * collision of the two on a healthy stream, where the stream is the continuous driver and
   * the poll is only reconciliation.
   *
   * `createPoller`'s single-flight is per instance, so it does not span a navigation: with
   * a second page mounting the poller, Overview's pending request outliving its unmount is
   * an ordinary occurrence rather than a remount edge case. */
  let inflightEpoch = 0;
  const bumpInflight = (): void => {
    inflightEpoch += 1;
  };
  const recentIdSet = (): ReadonlySet<string> => new Set(state.recentRequests.map((r) => r.id));
  const reconcileInflightDisplay = (): void => {
    const ids = recentIdSet();
    inflightState = { ...inflightState, ...reconcileInflightState(inflightState, ids) };
    setState('inflightRows', inflightDisplay(inflightState, ids));
  };

  const loadRecentRequests = async (): Promise<void> => {
    const { from, to } = currentRange();
    await runSlice(
      'recent',
      (v) => setState('recentRequestsLoading', v),
      (v) => setState('recentRequestsError', v),
      () => client.requests({ from, to, limit: 6 }),
      (page) => {
        // The Overview card's six-row window moves on every settle; an inspector opened from
        // it keeps its record, and follows a newer copy when the window still holds it (D7).
        const newer = newerRecord(page.rows);
        setState({
          recentRequests: page.rows,
          recentRequestsLoaded: true,
          ...(newer === undefined ? {} : { selRecord: newer }),
        });
        reconcileInflightDisplay(); // durable rows arrived → drop covered live rows
      },
    );
  };

  /** Poll the live in-flight snapshot (add-inflight-requests). Any error degrades to
   * an unavailable snapshot — retain cached rows, never settle on it. */
  const loadInflight = async (): Promise<void> => {
    // Identity guard (phase1-tune-dashboard-polling): the fold applies EVERY response
    // unconditionally, so without this a response captured under the previous owner
    // could commit under the new one (invariant 5). Same discipline as the routing and
    // rules loaders.
    const idGen = identityGen;
    // Captured BEFORE awaiting: what this response is allowed to commit against.
    const epoch = ++inflightEpoch;
    let snap: InflightSnapshot;
    try {
      snap = await client.inflight();
    } catch {
      snap = { items: [], available: false, truncated: false };
    }
    if (idGen !== identityGen) return; // a different account signed in mid-flight
    // A newer load, or ANY stream mutation, has since written the fold. Applying this
    // snapshot now would resurrect rows that settled or settle rows that just started.
    if (epoch !== inflightEpoch) return;
    setInflightMeta(snap);
    const ids = recentIdSet();
    const { next, refresh } = applyStreamSnapshot(inflightState, snap, ids, Date.now());
    inflightState = next;
    setState('inflightRows', inflightDisplay(next, ids));
    if (refresh) afterSettle(); // a settle was observed → durable refresh
  };

  /** A settle was observed: refresh the durable list, and the Live page's window after the
   * writer's flush gap (≤ 1s) so the settled bar's durable row exists to read. Event-driven, not a
   * poll: it fires only when a request actually settled. */
  let liveRowsTimer: ReturnType<typeof setTimeout> | undefined;
  function afterSettle(): void {
    void loadRecentRequests();
    if (state.page !== 'live') return;
    if (liveRowsTimer !== undefined) clearTimeout(liveRowsTimer);
    liveRowsTimer = setTimeout(() => {
      liveRowsTimer = undefined;
      void loadLiveRows();
    }, 1_500);
  }

  const setInflightMeta = (snap: InflightSnapshot): void => {
    setState('inflightMeta', {
      available: snap.available,
      truncated: snap.truncated,
      total: snap.total ?? null,
    });
  };

  // add-live-concurrency-view: the Live page's own window read. NOT one of `runSlice`'s closed
  // slices and not part of the polled fan-out: it runs from the Live page only, against the same
  // `GET /requests` the Requests page reads, bounded to one page (the cap is the server's 100).
  let liveEpoch = 0;
  const loadLiveRows = async (): Promise<void> => {
    const idGen = identityGen;
    const epoch = ++liveEpoch;
    if (state.liveRowsError !== null) setState('liveRowsError', null); // a Retry clears its notice
    const to = new Date(Date.now() + 1_000).toISOString();
    const from = new Date(Date.now() - state.liveWindowMs - 10_000).toISOString();
    try {
      const page = await client.requests({ from, to, limit: 100 });
      if (idGen !== identityGen || epoch !== liveEpoch) return;
      setState({ liveRows: page.rows, liveRowsLoaded: true, liveRowsError: null });
    } catch (e) {
      if (idGen !== identityGen || epoch !== liveEpoch) return;
      setState('liveRowsError', err(e));
    }
  };

  // ---------------------------------------------------------------------------
  // The BATCH partition of the live band (add-batch-inference D11/D18, task 5.1).
  //
  // Its own fold, its own authoritative read, its own gate — beside the in-flight
  // partition, never inside it. `foldInflight` replaces the whole live set from
  // each snapshot, so a job riding it would be settled by any in-flight poll that
  // did not mention it, and an in-flight entry would be settled by a batch read.
  // ---------------------------------------------------------------------------
  let batchState: BatchBandState = emptyBatchBand();
  /** Job ids whose settled item rows are known to be visible — the handoff. */
  const batchHandedOff = new Set<string>();
  let batchEpoch = 0;

  /** Ids proven handed off, plus any job already represented by a loaded item row.
   * Both halves matter: the existence read is targeted, and the ordinary list can
   * surface a job's items before that read ever runs. */
  const batchHandedOffIds = (): ReadonlySet<string> => {
    const ids = new Set(batchHandedOff);
    for (const r of state.recentRequests) if (r.batchId !== null) ids.add(r.batchId);
    for (const r of state.requestList) if (r.batchId !== null) ids.add(r.batchId);
    return ids;
  };

  const renderBatchRows = (): void => {
    const ids = batchHandedOffIds();
    batchState = reconcileBatch(batchState, ids);
    setState('batchRows', batchDisplay(batchState, ids));
  };

  /**
   * The targeted existence read (D11): the Overview refresh fetches only six rows,
   * so a small batch's items may never appear in that window. `limit: 1` on the
   * job's own id answers "are its rows visible yet?" without paging anything.
   *
   * A FAILED probe proves nothing and must not hand off — the job stays bridged
   * and its grace retires it, which is the honest outcome either way.
   */
  const probeBatchItems = async (jobId: string): Promise<void> => {
    const { from, to } = currentRange();
    try {
      const page = await client.requests({ from, to, limit: 1, batchId: jobId });
      if (page.rows.length > 0) batchHandedOff.add(jobId);
    } catch {
      /* not evidence — the grace retires the bridged row */
    }
  };

  /** Poll the owner's ACTIVE jobs. Any error degrades to an unavailable read:
   * cached job rows are retained and nothing is settled on it. */
  const loadBatchBand = async (): Promise<void> => {
    const idGen = identityGen;
    const epoch = ++batchEpoch;
    let rows: BatchDisplayRow[] | null = null;
    let available = true;
    try {
      rows = (await client.batches({ active: true })).rows as unknown as BatchDisplayRow[];
    } catch {
      available = false;
    }
    if (idGen !== identityGen) return;
    if (epoch !== batchEpoch) return; // a newer read has since written the fold
    const { next, settledIds } = foldBatch(
      batchState,
      { rows: rows ?? [], available },
      batchHandedOffIds(),
      Date.now(),
    );
    batchState = next;
    renderBatchRows();
    // A job just went terminal: ask whether its item rows are visible yet, and
    // refresh the durable list so they can be.
    if (settledIds.length > 0) {
      void loadRecentRequests();
      for (const id of settledIds) {
        void probeBatchItems(id).then(renderBatchRows);
      }
    }
  };

  /**
   * A `batch.updated` nudge CONSUMES the next scheduled read rather than adding
   * one (D18, the `analytics.invalidated` rule): the combined nudge+poll rate can
   * never exceed the poll cadence, so a job advancing item by item cannot turn
   * into a read storm.
   */
  let lastBatchReadAt = 0;
  const requestBatchRefresh = async (force = false): Promise<void> => {
    const t = Date.now();
    if (!force && t - lastBatchReadAt < BATCH_POLL_MS) return;
    lastBatchReadAt = t;
    await loadBatchBand();
  };

  const cancelBatch = async (id: string): Promise<void> => {
    await client.cancelBatch(id);
    await requestBatchRefresh(true); // the user just acted — never suppressed
  };

  // ---------------------------------------------------------------------------
  // The bridge's operating view (add-bridge-dashboard D13, D16): the held read and the range
  // summary the Batches page draws. Each slice has its own epoch beside the identity
  // generation, and its own consumed budget, so a `batch.updated` nudge takes the slice's next
  // scheduled read rather than adding one.
  // ---------------------------------------------------------------------------
  let bridgeSurfacesActive = false;
  let heldEpoch = 0;
  let summaryEpoch = 0;
  let lastHeldReadAt = 0;
  let lastSummaryReadAt = 0;

  const loadBridgeHeld = async (): Promise<void> => {
    const idGen = identityGen;
    const epoch = ++heldEpoch;
    lastHeldReadAt = Date.now();
    // A retry is not a success: figures kept from a failed refresh keep their failure mark
    // until fresh ones land.
    setState(
      'bridgeHeld',
      state.bridgeHeld.data === null ? { error: null, loading: true } : { loading: true },
    );
    try {
      const data = await client.bridgeHeld();
      if (idGen !== identityGen || epoch !== heldEpoch) return;
      setState('bridgeHeld', { data, loadedAt: Date.now(), error: null, loading: false });
    } catch (e) {
      if (idGen !== identityGen || epoch !== heldEpoch) return;
      setState('bridgeHeld', { error: err(e), loading: false });
    }
  };

  const loadBridgeSummary = async (range: Range): Promise<void> => {
    const idGen = identityGen;
    const epoch = ++summaryEpoch;
    lastSummaryReadAt = Date.now();
    const kept = state.bridgeSummary.range === range && state.bridgeSummary.data !== null;
    setState(
      'bridgeSummary',
      kept ? { loading: true } : { ...emptyBridgeSummary(range), loading: true },
    );
    const { from, to } = rangeToParams(range, Date.now());
    try {
      const data = await client.bridgeSummary({ from, to });
      if (idGen !== identityGen || epoch !== summaryEpoch) return;
      setState('bridgeSummary', { data, loadedAt: Date.now(), error: null, loading: false });
    } catch (e) {
      if (idGen !== identityGen || epoch !== summaryEpoch) return;
      setState('bridgeSummary', { error: err(e), loading: false });
    }
  };

  const refreshBridgeHeld = async (force = false): Promise<void> => {
    if (!force && Date.now() - lastHeldReadAt < BATCH_POLL_MS) return;
    await loadBridgeHeld();
  };

  const refreshBridgeSummary = async (force = false): Promise<void> => {
    if (!force && Date.now() - lastSummaryReadAt < BRIDGE_SUMMARY_POLL_MS) return;
    await loadBridgeSummary(state.bridgeSummary.range);
  };

  /** Which of the bridge's reads a `batch.updated` nudges (D13): a bridged job the held read,
   * and the summary too once it ends, which is the only time the summary changes. An origin the
   * client does not recognise nudges both: unknown is never read as "not mine". */
  const nudgeBridge = (nudge: BatchNudge): void => {
    if (!bridgeSurfacesActive || nudge.origin === 'api') return;
    // A hidden tab reads nothing; the polls' catch-up covers the return.
    if (globalThis.document?.visibilityState === 'hidden') return;
    void refreshBridgeHeld();
    if (nudge.origin === null || nudge.terminal) void refreshBridgeSummary();
  };

  /**
   * The SHARED aggregate-refresh budget (phase2-add-dashboard-event-stream).
   *
   * A nudge must not ADD to the analytics poll — it CONSUMES the next scheduled one, so
   * the COMBINED poll+nudge rate can never exceed the poll cadence. Routing both through
   * one floored gate is what makes that a property rather than a hope: a burst of 10k
   * settles cannot turn into a query storm. `force` is the mandatory hidden→visible
   * catch-up, which must never be suppressed.
   */
  const AGGREGATE_FLOOR_MS = 15_000;
  let lastAggregateAt = 0;
  const requestAggregateRefresh = async (
    load: () => Promise<void>,
    force = false,
  ): Promise<void> => {
    const t = Date.now();
    // `force` is phase 1's mandatory hidden→visible catch-up: it RESETS the shared
    // floor, so a nudge racing a visibility transition can neither fetch while hidden
    // nor suppress the catch-up.
    if (!force && t - lastAggregateAt < AGGREGATE_FLOOR_MS) return;
    lastAggregateAt = t;
    await load();
  };
  /** The loader for whichever aggregate page is on screen, or null elsewhere. */
  /** Requests newer than the frozen window (add-requests-freshness).
   *
   * `[window.to, now)`, exactly complementary to the list's `[window.from, window.to)` —
   * the API's range is half-open (`createdAt >= from AND createdAt < to`), so a row created
   * at precisely `window.to` is excluded from the list and counted here, once. Carries the
   * window's FROZEN filter, or it would count rows the filtered list would never show.
   *
   * Its own generation, so it can never cancel a list load or be restored by a late reply
   * after the user acted. It writes only `requestsNew` — never the list's own
   * loading/error/cursor/window. */
  const NEW_ROWS_CAP = 50;
  const probeNewRequests = async (): Promise<void> => {
    const window = state.requestWindow;
    if (window === null) return;
    const now = new Date().toISOString();
    // Never probe an inverted or empty range (clock skew, or an immediate re-probe).
    if (now <= window.to) return;
    const idGen = identityGen;
    const token = bump('newRows');
    const current = (): boolean => isCurrent('newRows', token) && idGen === identityGen;
    try {
      const page = await client.requests({
        from: window.to,
        to: now,
        limit: NEW_ROWS_CAP,
        ...filterToRequestParams(window.filter),
        ...modeToRequestParams(window.mode),
        ...agentToRequestParams(window.agentId),
      });
      if (!current()) return;
      setState('requestsNew', {
        count: page.rows.length,
        // "more than this" comes from the CURSOR, not a full page: a page of exactly CAP
        // rows is not proof that more exist.
        atLeast: page.nextCursor !== null,
        unknown: false,
      });
    } catch {
      if (!current()) return;
      // A failed probe must NOT read as "nothing new" — that would present a stale list as
      // current, which is the thing this feature exists to prevent.
      setState('requestsNew', { count: 0, atLeast: false, unknown: true });
    }
  };

  /**
   * What the Requests page does when the shared budget offers it a refresh.
   *
   * Not `loadRequests(true)` directly: this seam is called by both the poll and the
   * `analytics.invalidated` nudge, and the right action depends on whether the user is in a
   * paging session. Wiring the reset in would let a nudge discard pages they asked for.
   */
  const refreshRequestsPage = async (): Promise<void> => {
    if (state.requestsPaged) return probeNewRequests();
    return loadRequests(true);
  };

  const currentAggregateLoader = (): (() => Promise<void>) | null =>
    state.page === 'limits'
      ? () => progressLoader.load()
      : state.page === 'costs'
        ? loadCosts
        : state.page === 'overview'
          ? loadOverview
          : // Returned `null` before add-requests-freshness, which is why the
            // `analytics.invalidated` nudge was silently dropped on the Requests page.
            state.page === 'requests'
            ? refreshRequestsPage
            : null;
  /** A nudge NEVER fetches while hidden — the stream is closed then anyway, and phase
   * 1's single catch-up owns the return. */
  const onAnalyticsNudge = (): void => {
    const load = currentAggregateLoader();
    if (load === null) return;
    // CANCELLED, not queued: the stream is closed while hidden anyway, and phase 1's
    // single mandatory catch-up on return covers the staleness.
    if (globalThis.document?.visibilityState === 'hidden') return;
    void requestAggregateRefresh(load);
  };

  /** A cheap authorization probe for stream failures: on success nothing changes (no
   * shell remount, no flicker); only a real `401` escalates to the full re-gate. */
  const probeSession = async (): Promise<void> => {
    try {
      await client.me();
    } catch (e) {
      if (isApiError(e) && e.status === 401) await bootstrap();
    }
  };

  // --- dashboard event stream ---
  let stream: EventStreamHandle | null = null;
  let reconcileTimer: ReturnType<typeof setInterval> | undefined;
  let streamFactory: EventSourceFactory | undefined;

  const stopReconcile = (): void => {
    if (reconcileTimer !== undefined) {
      clearInterval(reconcileTimer);
      reconcileTimer = undefined;
    }
  };

  const disconnectStream = (): void => {
    stopReconcile();
    stream?.close();
    stream = null;
    setState('streamHealth', 'polling');
    // A hidden tab or a sign-out leaves no stamp for the next stream to blink on (D12).
    setState('lastDataEventAt', null);
  };

  const connectStream = (): void => {
    if (stream !== null) return;
    // Every handler is bound to the identity generation: a frame from the previous
    // owner is DISCARDED, never folded (invariant 5).
    const idGen = identityGen;
    const fresh = (): boolean => idGen === identityGen;
    const handle = createEventStream({
      ...(streamFactory === undefined ? {} : { factory: streamFactory }),
      onSnapshot: (snap) => {
        if (!fresh()) return;
        bumpInflight(); // supersede any poll still in flight
        setInflightMeta(snap);
        const ids = recentIdSet();
        const { next, refresh } = applyStreamSnapshot(inflightState, snap, ids, Date.now());
        inflightState = next;
        setState('inflightRows', inflightDisplay(next, ids));
        if (refresh) afterSettle();
      },
      onStarted: (row) => {
        if (!fresh()) return;
        bumpInflight();
        const ids = recentIdSet();
        inflightState = applyStarted(inflightState, row, ids, Date.now());
        setState('inflightRows', inflightDisplay(inflightState, ids));
      },
      onUpdated: (row) => {
        if (!fresh()) return;
        bumpInflight(); // supersede any poll still in flight
        const ids = recentIdSet();
        inflightState = applyUpdated(inflightState, row, ids, Date.now());
        setState('inflightRows', inflightDisplay(inflightState, ids));
      },
      onSettled: (id) => {
        if (!fresh()) return;
        bumpInflight();
        const { next, refresh } = applySettled(inflightState, id, Date.now());
        inflightState = next;
        setState('inflightRows', inflightDisplay(next, recentIdSet()));
        // An explicit settle is POSITIVE evidence — no waiting for a poll interval.
        if (refresh) afterSettle();
      },
      onInvalidated: () => {
        if (!fresh()) return;
        onAnalyticsNudge();
      },
      onBatchUpdated: (nudge) => {
        if (!fresh()) return;
        // A NUDGE, not a row source: it consumes the next scheduled batch read
        // rather than adding one, so a job advancing item by item cannot become a
        // read storm (D18).
        void requestBatchRefresh();
        nudgeBridge(nudge);
        if (state.page === 'limits') onAnalyticsNudge();
      },
      onResync: () => {
        if (!fresh()) return;
        // Drop delta state and re-establish authoritatively. The settling bridge is
        // preserved by the applier, so a resync mid-handoff never blinks a row.
        void loadInflight();
      },
      onUnexpectedFailure: () => {
        // A native EventSource reports no status or reason, so an auth-driven close is
        // indistinguishable from any other failure — probe unconditionally, which is
        // what makes the mid-session re-gate reliable. Use the LIGHT probe: a full
        // bootstrap would flip `authView` to 'loading' and remount the whole shell on
        // every transient stream hiccup.
        void probeSession();
      },
      onHealth: (h) => {
        if (fresh()) setState('streamHealth', h);
      },
      // The Live lamp's signal (adopt-design-tokens-v2 D12), bound to the identity generation
      // like every other handler: a frame from a superseded identity never reaches the UI.
      onDataEvent: (at) => {
        if (fresh()) setState('lastDataEventAt', at);
      },
      onReconcileMs: (ms) => {
        // While streaming, verify CONTENT (not just liveness) on a bounded low-rate
        // read: publication is best-effort, so a dropped started/settled must
        // self-correct rather than leave a heart-beating stream showing a wrong set.
        stopReconcile();
        reconcileTimer = setInterval(() => {
          if (fresh() && stream?.health() === 'live') void loadInflight();
        }, ms);
        reconcileTimer.unref?.();
      },
    });
    stream = handle;
  };

  const loadOverview = async (): Promise<void> => {
    const { from, to, bucket } = currentRange();
    const range = { from, to };
    await Promise.all([
      loadSummary(range),
      runSlice(
        'series',
        (v) => setState('analyticsSeriesLoading', v),
        (v) => setState('analyticsSeriesError', v),
        () => client.timeseries(range, bucket),
        (data) => setState({ analyticsSeries: data, analyticsSeriesLoaded: true }),
      ),
      // Follows the shared metric rather than hardcoding spend: the Overview's panel now
      // offers the selector too, and requesting a metric the panel is not showing is what
      // made a flip on Costs briefly render the token top-N under a spend heading.
      loadBreakdowns(['model'], state.breakdownMetric, range),
      loadRecentRequests(),
      // Rides this fan-out only while shown (so it inherits the visibility gate, the single flight
      // and the 15 s floor, and the default view issues none), over the SAME window as the card.
      ...(modelStackShown() ? [loadModelStack(range, bucket)] : []),
    ]);
  };

  const loadCosts = async (): Promise<void> => {
    const { from, to } = currentRange();
    await Promise.all([
      loadSummary({ from, to }),
      loadBreakdowns(['model', 'provider', 'agent'], state.breakdownMetric),
    ]);
  };

  /** Switching the metric REFETCHES rather than re-sorting: the server returns a top-N, so
   * the rows for one metric are not the rows for the other. */
  const setBreakdownMetric = (metric: BreakdownMetric): void => {
    if (state.breakdownMetric === metric) return;
    setState('breakdownMetric', metric);
    // One window for both reads, so the card and the chart that must reconcile were read over the
    // same range. A flip made on Costs reads no by-model figures: it is not shown there.
    const { from, to, bucket } = currentRange();
    const window = { from, to };
    void loadBreakdowns(['model', 'provider', 'agent'], metric, window);
    if (modelStackShown()) void loadModelStack(window, bucket);
  };

  /** The by-model chart stops being shown, because its view was left or the Overview was.
   * Retire any read in flight (its reply is discarded, not committed), clear the indicators so a
   * failure never outlives its view and a loading flag is not latched, and withdraw the figures
   * with the stamp that says what they were read for: the next read, made when it is shown again,
   * is then a first load (the skeleton) and never a refresh of figures that were read for another
   * window. Only a poll WITHIN the shown view keeps the chart (design D5). The colour slots are
   * a session memory, not figures, and stay. */
  const withdrawModelStack = (): void => {
    bump('modelStack');
    setState({
      modelStack: null,
      modelStackLoadedFor: null,
      modelStackLoading: false,
      modelStackError: null,
    });
  };

  const setOverviewChartView = (view: OverviewChartView): void => {
    if (state.overviewChartView === view) return;
    setState('overviewChartView', view);
    if (view === 'by-model') {
      if (modelStackShown()) {
        const { from, to, bucket } = currentRange();
        void loadModelStack({ from, to }, bucket);
      }
      return;
    }
    withdrawModelStack();
  };

  // On `reset` FREEZE {from,to}+filter into `requestWindow` and fetch page 1; on
  // append reuse the frozen window + cursor (never re-derive the range from the
  // clock). Window/list/cursor update atomically on success. A failed reset removes the
  // list and its cursor together (adopt-figure-states D5); a failed append keeps both.
  const loadRequests = async (reset: boolean): Promise<void> => {
    if (!reset && (state.requestWindow === null || state.requestCursor === null)) return;
    // The slice token orders requests WITHIN one identity — it stops an older page-1 load
    // overwriting a newer one — and by construction cannot observe an identity change. What
    // makes it identity-safe is that `resetIdentityScoped` BUMPS it
    // (fix-request-view-identity-scope): removing that bump silently re-opens a hole where a
    // list begun as one account commits under the next. Guarded by
    // `requestViewIdentity.test.tsx`, which fails if it goes.
    const token = bump('requests');
    const current = (): boolean => isCurrent('requests', token);
    setState({ requestListLoading: true, requestListError: null });
    try {
      if (reset) {
        // A reset ends the paging session and retires any pending disclosure.
        setState({ requestsPaged: false, requestsNew: null });
        const { from, to } = currentRange();
        const window: RequestWindow = {
          from,
          to,
          filter: state.reqFilter,
          mode: state.reqMode,
          agentId: state.reqAgentId,
        };
        const page = await client.requests({
          from,
          to,
          limit: REQUEST_PAGE_SIZE,
          ...filterToRequestParams(window.filter),
          ...modeToRequestParams(window.mode),
          ...agentToRequestParams(window.agentId),
        });
        if (!current()) return;
        const newer = newerRecord(page.rows);
        setState(
          produce((s) => {
            s.requestWindow = window;
            s.requestList = page.rows;
            s.requestCursor = page.nextCursor;
            // The inspector's record follows its newer same-id row; a page that no longer
            // holds it leaves the record as it was (add-docked-inspector D7).
            if (newer !== undefined) s.selRecord = newer;
          }),
        );
      } else {
        const window = state.requestWindow;
        const cursor = state.requestCursor;
        if (window === null || cursor === null) return;
        // Marked HERE, before awaiting: a freshness refresh landing mid-append must see a
        // paging session in progress and stand down, or it would discard this very call.
        setState('requestsPaged', true);
        const page = await client.requests({
          from: window.from,
          to: window.to,
          limit: REQUEST_PAGE_SIZE,
          cursor,
          ...filterToRequestParams(window.filter),
          ...modeToRequestParams(window.mode),
          ...agentToRequestParams(window.agentId),
        });
        if (!current()) return;
        const newer = newerRecord(page.rows);
        setState(
          produce((s) => {
            s.requestList = [...s.requestList, ...page.rows];
            s.requestCursor = page.nextCursor;
            if (newer !== undefined) s.selRecord = newer;
          }),
        );
      }
    } catch (e) {
      if (!isCurrent('requests', token)) return;
      if (!current()) return;
      setState(
        produce((s) => {
          s.requestListError = err(e);
          // A failed page-1 load removes the rows it would have replaced: they are never
          // shown stale as current (adopt-figure-states D5). The list and its cursor go
          // together, so no Load more can append to rows that are gone. A failed load-more
          // keeps the pages already loaded, which were not part of the failed read.
          if (reset) {
            s.requestList = [];
            s.requestCursor = null;
          }
        }),
      );
    } finally {
      if (current()) setState('requestListLoading', false);
    }
  };

  // --- URL routing (add-dashboard-hash-routing) ---

  /** Pages gated on a predicate over the CURRENT state. A URL must not reach a
   * surface the chrome hides: the Users area is admin-only
   * (`user-administration`), enforced today only by the sidebar omitting its
   * nav entry — which a fragment walks straight around. Generic by design, so
   * a future gated page inherits the rule by adding one entry. */
  const PAGE_ALLOWED: Partial<Record<Page, () => boolean>> = {
    users: () => state.session?.role === 'admin',
  };
  const pageAllowed = (page: Page): boolean => PAGE_ALLOWED[page]?.() ?? true;

  /** The page requested by URL but not yet adjudicated. Held (not rendered)
   * until the authorization probe resolves, so a gated surface never mounts on
   * a guess. Retained across the login gate — authenticating re-runs
   * `bootstrap`, which adjudicates again — and cleared once decided. */
  let heldPage: Page | null = null;
  /** False on the public accept-invite route: the router never runs there, so
   * it can neither parse the token fragment as a page nor write over it. */
  let routingActive = false;

  /** Write the canonical fragment for `page` IN PLACE, and only when it differs.
   * `replaceState` edits the current entry, so it never disturbs the forward
   * stack — which is why browser-originated transitions may use it. */
  const canonicalize = (page: Page): void => {
    if (!routingActive) return;
    const want = hashForPage(page);
    if (globalThis.location.hash !== want) {
      globalThis.history.replaceState(null, '', want);
    }
  };

  /** Set the page and clear the page-local selection. Both directions share
   * this, so a record inspector opened on one page is never left open over
   * another however the change arrived. */
  const setPage = (page: Page): void => {
    if (state.page !== page) progressLoader.cancel();
    // Leaving the Overview ends the by-model chart's showing whether or not it is selected (the
    // selection survives; the figures and any read in flight do not).
    if (state.page === 'overview' && page !== 'overview') withdrawModelStack();
    // The inspector's retained record and its cached payload text go with the selection, in
    // the same write (add-docked-inspector D7; dashboard-analytics "Closing, navigating and an
    // account change clear the record").
    if (state.page !== page || state.selId !== null || state.selRecord !== null) {
      setState({
        page,
        selId: null,
        selRecord: null,
        selBodies: { rows: null, loading: false, error: null },
      });
    }
  };

  /** APP-originated transition (nav click, onboarding reset). May write
   * history: pushes on a real change, replaces when already on that page so
   * repeat clicks accumulate nothing. */
  const navigate = (page: Page): void => {
    const target = pageAllowed(page) ? page : DEFAULT_PAGE;
    if (routingActive) {
      const want = hashForPage(target);
      if (target === state.page) globalThis.history.replaceState(null, '', want);
      else globalThis.history.pushState(null, '', want);
    }
    setPage(target);
  };

  /** BROWSER-originated transition. Never pushes. Writes nothing when the
   * location is recognized AND admitted; replaces only to canonicalize an
   * unrecognized or unauthorized one. Idempotent, so `hashchange` and
   * `popstate` both firing for one traversal is harmless. */
  function applyLocation(): void {
    if (!routingActive) return;
    const want = pageFromHash(globalThis.location.hash);
    if (want === null) {
      setPage(DEFAULT_PAGE);
      canonicalize(DEFAULT_PAGE);
      return;
    }
    // Unresolved authorization: hold rather than decide. `bootstrap` will
    // adjudicate once a session (or its absence) is known.
    if (state.authView !== 'ready') {
      heldPage = want;
      return;
    }
    if (!pageAllowed(want)) {
      setPage(DEFAULT_PAGE);
      canonicalize(DEFAULT_PAGE);
      return;
    }
    setPage(want); // recognized + admitted → no history write at all
  }

  /** Adjudicate a held (or currently-rendered) page against the resolved
   * session, just before the shell renders. Three states, not two:
   * unresolved/unauthenticated retains (handled by not calling this), admitted
   * lands with no history write, denied is replaced with the default. Also
   * re-runs on every identity change, so an admin's Users page is not left
   * rendered after re-authenticating as a non-admin. */
  const adjudicateRoute = (): void => {
    const target = heldPage ?? state.page;
    heldPage = null;
    if (!routingActive) {
      // No URL to reconcile (accept-invite): still enforce the predicate.
      if (!pageAllowed(target)) setPage(DEFAULT_PAGE);
      return;
    }
    if (pageAllowed(target)) {
      setPage(target);
      canonicalize(target); // no-op when the fragment already matches
    } else {
      setPage(DEFAULT_PAGE);
      canonicalize(DEFAULT_PAGE);
    }
  };

  // --- theme (adopt-design-tokens-v2 D9) ---
  /** Set while the theme follows the system preference; a manual toggle calls it. */
  let stopFollowingTheme: (() => void) | null = null;
  const applyTheme = (theme: Theme): void => {
    document.documentElement.dataset['theme'] = theme;
    setState('theme', theme);
  };
  function followSystemTheme(): () => void {
    stopFollowingTheme?.();
    const stored = readStoredTheme();
    if (stored !== null) {
      // A stored choice wins on every visit, and a later system change moves nothing.
      applyTheme(stored);
      return () => undefined;
    }
    let mq: MediaQueryList;
    try {
      mq = globalThis.matchMedia(DARK_SCHEME_QUERY);
    } catch {
      return () => undefined; // no media queries: the resolved theme simply stays
    }
    applyTheme(mq.matches ? 'dark' : 'light');
    const onChange = (e: MediaQueryListEvent): void => {
      applyTheme(e.matches ? 'dark' : 'light');
    };
    mq.addEventListener('change', onChange);
    const stop = (): void => {
      mq.removeEventListener('change', onChange);
      if (stopFollowingTheme === stop) stopFollowingTheme = null;
    };
    stopFollowingTheme = stop;
    return stop;
  }

  function followDockViewport(): () => void {
    let mq: MediaQueryList;
    try {
      mq = globalThis.matchMedia(DOCK_QUERY);
    } catch {
      return () => undefined; // no media queries: the inspector stays modal
    }
    setState('dockViewport', mq.matches);
    // A viewport LISTENER, not viewport-driven layout: the docked geometry itself is the
    // `@media (min-width: 1440px)` block in styles.css. What script needs is the modality —
    // the layer kind, the role and `aria-modal` cannot come from CSS (D2, D5).
    const onChange = (e: MediaQueryListEvent): void => {
      setState('dockViewport', e.matches);
    };
    mq.addEventListener('change', onChange);
    return () => {
      mq.removeEventListener('change', onChange);
    };
  }

  const inspectorDockable = (): boolean => state.page === 'requests' && state.dockViewport;
  /** A record is open in the inspector: the retained record the inspector renders (design D4,
   * D7) — never a lookup in the loaded lists, which a refresh can empty under an open panel. */
  const inspectorOpen = (): boolean => state.selRecord !== null;
  const inspectorDocked = (): boolean =>
    (inspectorDockable() && inspectorOpen()) ||
    // add-live-concurrency-view: the Live page's panel is docked beside it at the dock viewport
    // even with nothing selected (its idle state shows the in-flight split).
    (state.page === 'live' && state.dockViewport);

  /** The completed-row order a step moves through (design D8): the loaded request list on
   * Requests, the Overview card's recent requests there. No other page shows the inspector. */
  const stepOrder = (): string[] => {
    const rows =
      state.page === 'requests'
        ? state.requestList
        : state.page === 'overview'
          ? state.recentRequests
          : [];
    return rows.map((r) => r.id);
  };
  /** Whether a step from the selection has somewhere to go — Previous / Next are unavailable
   * at a bound and when the request shown has left the loaded rows (D8). */
  const canStep = (dir: StepDirection): boolean =>
    stepTarget(stepOrder(), state.selId, dir) !== null;
  /** Step the selection (design D8): to the openable row beside `fromId` — the focused row for
   * a row's arrow key, the selection itself for Previous / Next. Selecting it captures its
   * record and collapses the Payload section exactly as `select` does, so a step changes only
   * the selection: it never fetches bodies, never loads a page and never takes the "N new"
   * offer. Returns the id stepped to, or `null` when there is none (nothing changes). */
  const stepSelection = (
    dir: StepDirection,
    fromId: string | null = state.selId,
  ): string | null => {
    const target = stepTarget(stepOrder(), fromId, dir);
    if (target === null) return null;
    select(target);
    // After the selection, so whatever watches the step reads the record stepped to (D10).
    setState('stepSeq', (n) => n + 1);
    return target;
  };

  function startRouting(): () => void {
    // The accept-invite fragment carries a SECRET that `bootstrap` scrubs. The
    // router does not start here at all: it never parses that fragment as a
    // page and never writes over it.
    if (globalThis.location.pathname === '/accept-invite') return () => undefined;
    routingActive = true;
    heldPage = pageFromHash(globalThis.location.hash);
    const onNav = (): void => applyLocation();
    globalThis.addEventListener('hashchange', onNav);
    globalThis.addEventListener('popstate', onNav);
    return () => {
      globalThis.removeEventListener('hashchange', onNav);
      globalThis.removeEventListener('popstate', onNav);
      routingActive = false;
      heldPage = null;
    };
  }

  // --- auth bootstrap / gate ---

  const bootstrap = async (): Promise<void> => {
    // Public accept-invite page: the token travels in the URL FRAGMENT (never
    // sent to the server, so no access-log/Referer exposure). Capture it, scrub
    // it from the URL immediately, and render WITHOUT a session.
    if (globalThis.location.pathname === '/accept-invite') {
      const token = new URLSearchParams(globalThis.location.hash.replace(/^#/, '')).get('token');
      globalThis.history.replaceState(null, '', '/accept-invite');
      setState({ inviteToken: token, authView: 'invite', authError: null });
      return;
    }
    setState({ authView: 'loading', authError: null });
    let session: SessionInfo;
    try {
      session = await client.me();
    } catch (e) {
      if (isApiError(e) && e.status === 401) {
        // Clear identity-scoped state EAGERLY, while we still have the previous
        // session (phase1-tune-dashboard-polling). The detect-a-change reset below
        // requires a non-null previous session — so once this branch nulls it, a
        // later sign-in as a DIFFERENT user is undetectable and `identityGen` would
        // never bump, leaving the old owner's cached rows and in-flight responses
        // able to commit under the new one.
        if (state.session !== null) resetIdentityScoped();
        let cfg: LoginConfig | null = null;
        try {
          cfg = await client.loginConfig();
        } catch {
          // keep cfg null — the gate renders email/password without OAuth buttons
        }
        setState({ session: null, loginConfig: cfg, authView: 'gate' });
      } else {
        setState({ authView: 'error', authError: err(e) });
      }
      return;
    }
    // A DIFFERENT principal than the one whose data is cached → hard reset of
    // identity-scoped slices before anything renders (r3-High-1).
    if (state.session !== null && state.session.userId !== session.userId) {
      resetIdentityScoped();
    }
    setState('session', session);
    await Promise.all([loadAgents(), loadProviders()]);
    // Adjudicate the requested/current page BEFORE the shell renders: `App`
    // gates `Shell` on `authView === 'ready'`, so deciding first means a gated
    // surface never mounts, not even for a frame. Re-runs on every successful
    // probe, which is also every identity change.
    adjudicateRoute();
    setState({ authView: 'ready', authError: null });
  };

  const runEmailAuth = async (fn: () => Promise<void>): Promise<void> => {
    setState({ authBusy: true, authError: null });
    try {
      await fn();
      await bootstrap();
    } catch (e) {
      setState('authError', err(e));
    } finally {
      setState('authBusy', false);
    }
  };

  // --- user administration (admin-only) + accept-invite ---

  const loadUserAdmin = async (): Promise<void> => {
    setState('ua', { loading: true, error: null });
    try {
      const [users, invites, reg] = await Promise.all([
        client.adminListUsers(),
        client.adminListInvites(),
        client.adminGetRegistration(),
      ]);
      setState('ua', { users, invites, reg, loading: false });
    } catch (e) {
      setState('ua', { loading: false, error: err(e) });
    }
  };

  /** Shared shape for the mutate-then-reload admin actions. */
  const uaMutate = async (fn: () => Promise<void>): Promise<void> => {
    setState('ua', 'error', null);
    try {
      await fn();
      await loadUserAdmin();
    } catch (e) {
      setState('ua', 'error', err(e));
    }
  };
  /** `uaMutate` for the shared destructive dialog (adopt-red-destructive-actions D6): it
   * rejects with the reason and leaves `ua.error` unwritten, because the dialog names the
   * failure and the Users page behind it must not repeat it. */
  const uaMutateInDialog = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (e) {
      throw dialogFailure(e);
    }
    await loadUserAdmin();
  };
  /** The viewer's own account just went (disabled or deleted from the dialog): the dialog
   * closes BEFORE the session is torn down, so focus follows the sign-in gate's own rules
   * and no fallback on a page that is about to go takes it (D8). */
  const leaveOwnAccount = (): void => {
    destructiveHold = 0;
    setState('destructive', null);
    globalThis.location.assign('/');
  };

  const uaCreateInvite = async (): Promise<void> => {
    if (state.ua.inviteBusy) return;
    // Required, and the browser's email-format check: both report on the field (D20).
    if (!submitFields(['f-ua-email'])) return;
    const email = state.ua.inviteEmail.trim();
    setState('ua', { inviteBusy: true, error: null });
    try {
      const res = await client.adminCreateInvite(email);
      setState('ua', {
        inviteBusy: false,
        inviteEmail: '',
        issued: { email: res.invite.email, link: res.link, emailSent: res.emailSent },
      });
      await loadUserAdmin();
    } catch (e) {
      setState('ua', { inviteBusy: false, error: err(e) });
    }
  };

  const testProviderById = async (id: string): Promise<void> => {
    try {
      const result = await client.testProvider(id);
      setState('providers', (p) => p.id === id, 'status', result.status);
      // Split out of one ternary (D13): the success confirms, the failure is an alert.
      if (result.ok) say('Connection ok');
      else sayFailure(`Connection failed — ${result.message}`);
      // add-provider-health-signals: reload so the card shows the test's RECORDED
      // health (reason, source, time) — not just the status this result carries.
      await loadProviders();
    } catch (e) {
      sayFailure(err(e));
    }
  };

  const acceptInvite = async (): Promise<void> => {
    if (state.ai.busy) return;
    const token = state.inviteToken;
    if (token === null || token === '') {
      setState('ai', 'error', 'this invite link is missing its token — ask for a fresh link');
      return;
    }
    setState('ai', { busy: true, error: null });
    try {
      await client.acceptInvite({ token, name: state.ai.name.trim(), password: state.ai.password });
      // The accept response set the session cookie; boot fresh as a signed-in user.
      globalThis.location.assign('/');
    } catch (e) {
      setState('ai', { busy: false, error: err(e) });
    }
  };

  /** `removeUnlistedModel`'s removal step. From the shared destructive dialog it rejects on
   * failure, with the reason the dialog names, and toasts nothing; otherwise it toasts the
   * failure. On success both keep the list update and the toast. */
  const removeUnlisted = async (
    providerId: string,
    model: Model,
    call?: DestructiveCall,
  ): Promise<void> => {
    const name = model.displayName ?? model.externalModelId;
    try {
      await client.removeModel(model.id);
    } catch (e) {
      if (call?.from === 'dialog') throw dialogFailure(e);
      sayFailure(`Couldn’t remove ${name}: ${err(e)}`);
      return;
    }
    setState(
      produce((s) => {
        s.models[providerId] = (s.models[providerId] ?? []).filter((m) => m.id !== model.id);
        s.allModels = s.allModels.filter((m) => m.id !== model.id);
        for (const tierId of Object.keys(s.tierEntries)) {
          s.tierEntries[tierId] = s.tierEntries[tierId]!.filter((e) => e.modelId !== model.id);
        }
        for (const tierId of Object.keys(s.confirmedEntries)) {
          s.confirmedEntries[tierId] = s.confirmedEntries[tierId]!.filter(
            (e) => e.modelId !== model.id,
          );
        }
      }),
    );
    say(`${name} removed`);
  };

  // --- store shape ---

  return {
    state,
    setState,

    go: (page) => navigate(page),
    startRouting,
    applyLocation,
    toggleTheme: () => {
      // A manual choice ends the system-following, whether or not it can be stored: with
      // storage unavailable it still holds for the session.
      stopFollowingTheme?.();
      const theme: Theme = state.theme === 'light' ? 'dark' : 'light';
      try {
        localStorage.setItem(THEME_KEY, theme);
      } catch {
        // storage unavailable — theme just won't persist
      }
      applyTheme(theme);
    },
    followSystemTheme,
    followDockViewport,
    inspectorDockable,
    inspectorDocked,
    loadLiveRows,
    setLiveGrouping: (g) => setState({ liveGrouping: g, liveRevealed: REVEAL_DEFAULT }),
    setLiveWindow: (ms) => setState('liveWindowMs', ms),
    setLiveRevealed: (n) => setState('liveRevealed', n),
    dismissSetupGuide: () => {
      try {
        localStorage.setItem('polyrouter-setup-dismissed', '1');
      } catch {
        // storage unavailable — the dismissal just won't survive a reload
      }
      setState('setupDismissed', true);
    },
    registerLayer: ({ kind, root, onDismiss }) => {
      const token = nextLayerToken++;
      // UNTRACKED read. `useLayer` calls this from a `createEffect`; reading `state.layers`
      // tracked would make that effect depend on the very array it is about to write,
      // re-running it forever. The registry is a side-effect target here, never an input.
      //
      // A dialog asserts isolation, so any transient not opened FROM it is superseded —
      // otherwise a page-level menu stays above a modal opened after it. The kinds are read
      // untracked too: an entry's `kind` is a getter over its accessor (add-docked-inspector
      // D2), and a tracked read would subscribe the registering effect to ANOTHER layer's
      // kind, re-registering this one when that layer crosses the dock threshold.
      const superseded = untrack(() =>
        kindAccessor(kind)() === 'dialog' ? supersededByDialog(state.layers) : [],
      );
      for (const t of superseded) t.onDismiss();
      setState('layers', (ls) => [
        ...ls.filter((l) => l.token !== token),
        layerEntry(token, kind, root, onDismiss),
      ]);
      return token;
    },
    layerKindChanged: (token) =>
      untrack(() => {
        const { supersede, takeFocus } = promotedToDialog(state.layers, token);
        for (const t of supersede) t.onDismiss();
        return takeFocus;
      }),
    topDialogRoot: () => untrack(() => topDialogRoot(state.layers)),
    layerZ: (token) => {
      const i = state.layers.findIndex((l) => l.token === token);
      return zForIndex(i < 0 ? 0 : i);
    },
    removeLayer: (token) => {
      // By token, from anywhere — a layer beneath an open one can be removed, and a pop()
      // would take the wrong entry.
      setState('layers', (ls) => ls.filter((l) => l.token !== token));
    },
    setNavExpanded: (open) => {
      // Collapsing the nav takes the account menu with it: the menu lives inside the
      // expanded panel, so leaving it "open" behind a collapsed rail would strand a
      // dismissible surface with nothing to dismiss it.
      setState('navExpanded', open);
      if (!open) setState('accountMenuOpen', false);
    },
    setAccountMenuOpen: (open) => setState('accountMenuOpen', open),
    setRange: (range) => setState('range', range),
    setRoutingSection: (section) => setState('routingSection', section),
    setBreakdownMetric,
    setOverviewChartView,
    loadAutoPerf,
    retryAutoPerf: () => {
      // Out of a failure, show Loading rather than the error: a cleared error over
      // the data the loader KEEPS on failure would present that earlier load as
      // current. A retry with no failure standing is a plain same-range refetch,
      // which may keep the figures it replaces visible until it commits.
      if (state.autoPerf.error !== null)
        setState('autoPerf', { data: null, loaded: false, error: null });
      return loadAutoPerf();
    },
    setAutoPerfRange: (range) => {
      // Clear stale data so the section shows Loading for the new range, never
      // old-range numbers under a new-range selector (r3-High-1) — then fetch
      // it HERE (the mount-time load only covers page visits).
      setState('autoPerf', { range, loaded: false, data: null, error: null });
      void loadAutoPerf();
    },
    setFilter: (reqFilter) => {
      setState('reqFilter', reqFilter);
      void loadRequests(true);
    },
    setMode: (reqMode) => {
      setState('reqMode', reqMode);
      void loadRequests(true);
    },
    setAgentFilter: (reqAgentId) => {
      setState('reqAgentId', reqAgentId);
      void loadRequests(true);
    },
    select,
    stepSelection,
    canStep,
    say,
    sayFailure,
    holdToast,
    checkField: (id) => {
      checkFields([id]);
    },
    editField: (id) => {
      if (state.fieldErrors[id] !== undefined && FIELD_CHECKS[id](state) === null) {
        setFieldError(id, null);
      }
    },
    clearToast: () => {
      stopToastTimer();
      toastHeld = false;
      pendingToast = null;
      setState('toast', null);
    },
    copy,

    loadOverview,
    loadAgentStrip,
    loadCosts,
    loadRecentRequests,
    loadInflight,
    loadBatchBand: () => requestBatchRefresh(true),
    cancelBatch,
    listBatches: (query) => client.batches(query),
    loadBridgeHeld,
    loadBridgeSummary,
    refreshBridgeHeld,
    refreshBridgeSummary,
    setBatchesOrigin: (origin) => setState('batchesOrigin', origin),
    setBridgeSurfacesActive: (active) => {
      bridgeSurfacesActive = active;
    },
    connectStream,
    disconnectStream,
    setStreamFactory: (factory: EventSourceFactory) => {
      streamFactory = factory;
    },
    requestAggregateRefresh,
    loadRequests,
    refreshRequestsPage,

    bootstrap,
    retry: bootstrap,
    loadUserAdmin,
    uaCreateInvite,
    uaRevokeInvite: (inviteId) => uaMutate(() => client.adminRevokeInvite(inviteId)),
    uaSetRole: (userId, role) => uaMutate(() => client.adminSetRole(userId, role)),
    uaSetDisabled: async (userId, disabled, call) => {
      const inDialog = call?.from === 'dialog';
      // Self-disable revokes THIS session server-side: don't reload the admin
      // data (it would just 401) — reboot to the login gate.
      if (disabled && userId === state.session?.userId) {
        if (inDialog) {
          try {
            await client.adminSetDisabled(userId, disabled);
          } catch (e) {
            throw dialogFailure(e);
          }
          leaveOwnAccount();
          return;
        }
        setState('ua', 'error', null);
        try {
          await client.adminSetDisabled(userId, disabled);
          globalThis.location.assign('/');
        } catch (e) {
          setState('ua', 'error', err(e));
        }
        return;
      }
      await (inDialog ? uaMutateInDialog : uaMutate)(() =>
        client.adminSetDisabled(userId, disabled),
      );
    },
    uaDeleteUser: async (userId, call) => {
      const inDialog = call?.from === 'dialog';
      // Deleting yourself removes the account under this session — reboot.
      if (userId === state.session?.userId) {
        if (inDialog) {
          try {
            await client.adminDeleteUser(userId);
          } catch (e) {
            throw dialogFailure(e);
          }
          leaveOwnAccount();
          return;
        }
        setState('ua', 'error', null);
        try {
          await client.adminDeleteUser(userId);
          globalThis.location.assign('/');
        } catch (e) {
          setState('ua', 'error', err(e));
        }
        return;
      }
      await (inDialog ? uaMutateInDialog : uaMutate)(() => client.adminDeleteUser(userId));
    },
    uaSetRegistration: (mode) => uaMutate(() => client.adminSetRegistration(mode)),
    acceptInvite,
    signIn: (input) => runEmailAuth(() => client.signInEmail(input)),
    signUp: (input) => runEmailAuth(() => client.signUpEmail(input)),
    oauth: async (provider) => {
      setState({ authBusy: true, authError: null });
      try {
        // Fixed SPA path — better-auth restricts callbackURL to trustedOrigins, so
        // no open redirect. Dev caveat: OAuth callback cookies are host-only, so a
        // dev round-trip needs BETTER_AUTH_URL and DASHBOARD_ORIGIN on the SAME host
        // (set BETTER_AUTH_URL to the dashboard host, or run Vite on 127.0.0.1).
        const callbackURL = `${globalThis.location.origin}/`;
        const { url } = await client.signInSocial(provider, callbackURL);
        // A bare POST does not begin OAuth — the browser must navigate to `url`.
        try {
          globalThis.location.assign(url);
        } catch {
          // non-navigable environment (tests) — nothing else to do
        }
      } catch (e) {
        setState({ authError: err(e), authBusy: false });
      }
    },
    signOut: async () => {
      // Clear ALL raw agent keys first — reveal + onboarding secrets — plus the
      // provider-retry identity, so a different account can't reuse this run's provider (A-26).
      // Same for identity-scoped admin state: the user list and any one-time
      // invite link must not survive into the next account's session.
      setState(
        produce((s) => {
          s.kr = emptyKeyReveal();
          s.kp = emptyKp([]);
          s.ob.key = '';
          s.ob.snippet = '';
          s.ob.providerId = null;
          s.ob.provInput = null;
          s.modal = null;
          s.ua = {
            users: [],
            invites: [],
            reg: null,
            loading: false,
            error: null,
            inviteEmail: '',
            inviteBusy: false,
            issued: null,
          };
          s.inviteToken = null;
          s.ai = { name: '', password: '', busy: false, error: null };
        }),
      );
      resetIdentityScoped(); // calibration/telemetry caches never outlive the account (r3-High-1)
      try {
        await client.signOut();
      } catch {
        // ignore — bootstrap decides the resulting view (loopback stays ready)
      }
      await bootstrap();
    },

    loadAgents,
    loadAgentStats,
    createAgent: async () => {
      if (state.na.busy) return; // single-flight — no double-submit duplicates (A-27)
      if (!submitFields(['f-na-name'])) return;
      const name = state.na.name.trim();
      setState('na', { busy: true, error: null });
      try {
        const reveal = await client.createAgent({ name, harness: state.na.harness });
        setState(
          produce((s) => {
            s.agents = [toAgent(reveal), ...s.agents];
            s.kr = {
              title: `Key minted — ${reveal.name}`,
              key: reveal.key,
              snippet: reveal.snippet,
              harness: toHarness(reveal.harness),
            };
            s.modal = 'keyReveal';
            s.na = { name: '', harness: 'openai_sdk', busy: false, error: null };
          }),
        );
      } catch (e) {
        setState('na', { busy: false, error: err(e) });
      }
    },
    rotateKey: async (agent) => {
      try {
        const reveal = await client.rotateAgentKey(agent.id);
        setState(
          produce((s) => {
            const idx = s.agents.findIndex((a) => a.id === agent.id);
            if (idx >= 0) s.agents[idx] = toAgent(reveal);
            s.kr = {
              title: `New key — ${reveal.name}`,
              key: reveal.key,
              snippet: reveal.snippet,
              harness: toHarness(reveal.harness),
            };
            s.modal = 'keyReveal';
          }),
        );
      } catch (e) {
        sayFailure(err(e));
      }
    },
    setAgentBridgeReady: async (agent, ready) => {
      const id = agent.id;
      if (state.agentBridgeSaving[id]) return; // one write at a time per agent
      const gen = identityGen;
      // Read BEFORE the optimistic write: `agent` is the store's own row, so it would read
      // the requested value back afterwards, and a failure would "restore" the new state.
      const previous = agent.bridgeReady;
      setState(
        produce((s) => {
          s.agentBridgeSaving[id] = true;
          s.agentBridgeFailed[id] = false;
          const row = s.agents.find((a) => a.id === id);
          if (row) row.bridgeReady = ready;
        }),
      );
      try {
        const updated = await client.patchAgent(id, { bridgeReady: ready });
        if (gen !== identityGen) return;
        // The server's state, not the requested one: they differ only if the write raced
        // another, and the dashboard must show what is stored.
        setState('agents', (a) => a.id === id, 'bridgeReady', updated.bridgeReady);
      } catch {
        if (gen !== identityGen) return;
        setState(
          produce((s) => {
            const row = s.agents.find((a) => a.id === id);
            if (row) row.bridgeReady = previous;
            s.agentBridgeFailed[id] = true;
          }),
        );
      } finally {
        if (gen === identityGen) setState('agentBridgeSaving', id, false);
      }
    },
    setAgentLimits: async (agent, limits) => {
      const id = agent.id;
      if (state.agentLimitsSaving[id]) return false; // one write at a time per agent
      const gen = identityGen;
      setState('agentLimitsSaving', id, true);
      setState('agentLimitsFailed', id, false);
      try {
        const stored = await client.setAgentLimits(id, limits);
        if (gen !== identityGen) return false;
        setState('agents', (a) => a.id === id, stored);
        return true;
      } catch {
        if (gen !== identityGen) return false;
        setState('agentLimitsFailed', id, true);
        return false;
      } finally {
        if (gen === identityGen) setState('agentLimitsSaving', id, false);
      }
    },
    clearAgentLimitsFailure: (id) => setState('agentLimitsFailed', id, false),
    setAgentModelListing: async (agent, listing) => {
      const id = agent.id;
      // One write at a time per agent, and choosing the value it already has writes nothing.
      if (state.agentListingSaving[id] || agent.modelListing === listing) return;
      const gen = identityGen;
      // Read BEFORE the optimistic write, as in `setAgentBridgeReady`.
      const previous = agent.modelListing;
      setState(
        produce((s) => {
          s.agentListingSaving[id] = true;
          s.agentListingFailed[id] = false;
          const row = s.agents.find((a) => a.id === id);
          if (row) row.modelListing = listing;
        }),
      );
      try {
        const updated = await client.patchAgent(id, { modelListing: listing });
        if (gen !== identityGen) return;
        setState('agents', (a) => a.id === id, 'modelListing', updated.modelListing);
      } catch {
        if (gen !== identityGen) return;
        setState(
          produce((s) => {
            const row = s.agents.find((a) => a.id === id);
            if (row) row.modelListing = previous;
            s.agentListingFailed[id] = true;
          }),
        );
      } finally {
        if (gen === identityGen) setState('agentListingSaving', id, false);
      }
    },
    setAgentSilenceAlert: async (agent, afterMinutes) => {
      const id = agent.id;
      if (state.agentSilenceSaving[id] || agent.silentAfterMinutes === afterMinutes) return;
      const gen = identityGen;
      // Read BEFORE the optimistic write, as in `setAgentBridgeReady`.
      const previous = agent.silentAfterMinutes;
      setState(
        produce((s) => {
          s.agentSilenceSaving[id] = true;
          s.agentSilenceFailed[id] = false;
          const row = s.agents.find((a) => a.id === id);
          if (row) row.silentAfterMinutes = afterMinutes;
        }),
      );
      try {
        const updated = await client.setAgentSilenceAlert(id, afterMinutes);
        if (gen !== identityGen) return;
        setState('agents', (a) => a.id === id, 'silentAfterMinutes', updated.silentAfterMinutes);
      } catch {
        if (gen !== identityGen) return;
        setState(
          produce((s) => {
            const row = s.agents.find((a) => a.id === id);
            if (row) row.silentAfterMinutes = previous;
            s.agentSilenceFailed[id] = true;
          }),
        );
      } finally {
        if (gen === identityGen) setState('agentSilenceSaving', id, false);
      }
    },
    loadAgentTiers,
    setAgentAutoThinkingEffort: async (agent, effort) => {
      const gen = identityGen;
      try {
        const updated = await client.setAgentAutoThinkingEffort(agent.id, effort);
        if (gen !== identityGen) return false;
        setState(
          'agents',
          (a) => a.id === agent.id,
          'autoThinkingEffort',
          updated.autoThinkingEffort ?? null,
        );
        return true;
      } catch (error) {
        if (gen === identityGen) sayFailure(err(error));
        return false;
      }
    },
    setAgentDefaultTier: async (agent, tierKey) => {
      const id = agent.id;
      if (state.agentDefaultTierSaving[id]) return;
      // Read BEFORE the optimistic write, as in `setAgentBridgeReady`.
      const previous = agent.defaultTierKey;
      if (previous === tierKey) return;
      const gen = identityGen;
      setState(
        produce((s) => {
          s.agentDefaultTierSaving[id] = true;
          s.agentDefaultTierFailed[id] = undefined;
          const row = s.agents.find((a) => a.id === id);
          if (row) row.defaultTierKey = tierKey;
        }),
      );
      try {
        const updated = await client.setAgentDefaultTier(id, tierKey);
        if (gen !== identityGen) return;
        setState('agents', (a) => a.id === id, 'defaultTierKey', updated.defaultTierKey);
      } catch {
        if (gen !== identityGen) return;
        setState(
          produce((s) => {
            const row = s.agents.find((a) => a.id === id);
            if (row) row.defaultTierKey = previous;
            s.agentDefaultTierFailed[id] = { tierKey };
          }),
        );
        // A refusal may mean the tier is gone: offer the list as it is now.
        void loadAgentTiers();
      } finally {
        if (gen === identityGen) setState('agentDefaultTierSaving', id, false);
      }
    },
    deleteAgent: async (agent, call) => {
      try {
        await client.deleteAgent(agent.id);
      } catch (e) {
        if (call?.from === 'dialog') throw dialogFailure(e);
        sayFailure(err(e));
        return;
      }
      setState('agents', (list) => list.filter((a) => a.id !== agent.id));
      say(`Agent ${agent.name} deleted`);
    },

    loadProviders,
    loadTimeoutDefaults,
    addProvider: async () => {
      if (state.np.busy) return; // single-flight — no double-submit duplicates (A-27)
      const form = state.np;
      // Each check reports on its own field (D20): the name, the base URL, and each
      // patience field's whole-seconds range.
      if (!submitFields(['f-np-name', 'f-np-baseurl', 'f-np-firstbyte', 'f-np-idle'])) return;
      setState('np', { busy: true, error: null });
      const editingId = form.editingId;
      try {
        if (editingId !== null) {
          // Edit: PATCH the merged config. Credential follows the write-only contract —
          // blank PRESERVES the stored key (omit), the explicit clear sends '' (clear),
          // a typed value rotates it. Never send '' implicitly.
          // An OAuth-connected row's endpoint/kind/protocol are preset-pinned (the
          // server 422s any drift, and a Responses row's protocol isn't even in the
          // public enum) — submit a NAME-ONLY patch for those rows.
          const original = state.providers.find((p) => p.id === editingId);
          const patch: UpdateProviderInput =
            form.keyPreset !== null
              ? // A key-preset row pins endpoint/kind/protocol server-side, and a rename or key
                // rotation must never read as drift: the PATCH carries ONLY the fields the user
                // changed (add-key-subscription-presets task 9.4).
                keyPresetPatch(form, original)
              : form.oauthPreset !== null
                ? {
                    // OAuth rows pin endpoint/kind/protocol server-side; name AND the
                    // patience overrides are freely editable (fix-long-call-timeouts
                    // impl-Med-2 — silently discarding a rendered field is a lie).
                    name: form.name.trim(),
                    firstByteTimeoutMs:
                      parseTimeoutS(form.firstByteTimeoutS, 'First-byte patience') ?? null,
                    idleTimeoutMs: parseTimeoutS(form.idleTimeoutS, 'Idle patience') ?? null,
                  }
                : {
                    name: form.name.trim(),
                    kind: UI_TO_API_KIND[form.kind],
                    // The connect-only protocol is not in the public enum — omit it
                    // (unchangeable anyway) so a rename still works on such a row.
                    ...(form.protocol !== 'openai_responses' ? { protocol: form.protocol } : {}),
                    baseUrl: form.baseUrl.trim(),
                    // Patience: blank = clear to inherit (explicit null), value = set
                    // (fix-long-call-timeouts).
                    firstByteTimeoutMs:
                      parseTimeoutS(form.firstByteTimeoutS, 'First-byte patience') ?? null,
                    idleTimeoutMs: parseTimeoutS(form.idleTimeoutS, 'Idle patience') ?? null,
                  };
          // Sent only when changed, so an unrelated edit never rewrites the switch.
          if (form.autoPruneUnlisted !== form.origAutoPruneUnlisted) {
            patch.autoPruneUnlisted = form.autoPruneUnlisted;
          }
          // The Billing control (stop-pricing-subscriptions D13), custom only and only when it
          // changed: a mode the form still holds from a kind the owner left is never sent (the
          // server resets it itself on a move away from custom, and answers 422 for a mode on
          // another kind), and an unrelated edit never rewrites it.
          if (form.kind === 'custom' && form.billingMode !== form.origBillingMode) {
            patch.billingMode = form.billingMode;
          }
          // Same rule for the identity switch (allow-preset-client-identity): on both the
          // full patch and the OAuth name-only patch, only when changed.
          if (form.imitateClientIdentity !== form.origImitateClientIdentity) {
            patch.imitateClientIdentity = form.imitateClientIdentity;
          }
          // Same rule for the usage-schedule switch (add-subscription-usage-history), which only a
          // provider with a usage endpoint shows: on every patch shape, only when changed.
          if (form.planUsageSource && form.checkPlanUsage !== form.origCheckPlanUsage) {
            patch.checkPlanUsage = form.checkPlanUsage;
          }
          const typed = form.credential.trim();
          if (form.clearCredential) patch.credential = '';
          else if (typed) patch.credential = typed;
          // A billing or kind change moves every model's resolved price, which the server derives
          // on read. Decided here, from the form as it stands, because the form is reset below.
          const repriced =
            patch.billingMode !== undefined ||
            (patch.kind !== undefined && form.kind !== form.origKind);
          const updated = await client.updateProvider(editingId, patch);
          setState(
            produce((s) => {
              s.providers = s.providers.map((p) => (p.id === editingId ? toProvider(updated) : p));
              s.np = emptyNp();
              s.modal = null;
            }),
          );
          say(`Provider ${updated.name} updated`);
          // A list already loaded for this provider is read again so its rows say so.
          if (repriced && state.models[editingId] !== undefined) await loadModels(editingId);
          return;
        }
        const created = await client.createProvider(buildProviderInput(form));
        setState(
          produce((s) => {
            s.providers = [...s.providers, toProvider(created)];
            s.np = emptyNp();
            s.modal = null;
          }),
        );
        say(`Provider ${created.name} added — test the connection & sync models`);
      } catch (e) {
        setState('np', { busy: false, error: err(e) });
      }
    },
    openEditProvider: (p) => {
      clearFields(MODAL_FIELD_IDS);
      setState({
        modal: 'editProvider',
        np: {
          name: p.name,
          kind: apiKindToUi(p.kind),
          protocol: p.protocol as ProviderForm['protocol'],
          baseUrl: p.baseUrl ?? '',
          credential: '',
          busy: false,
          error: null,
          editingId: p.id,
          hadCredential: p.hasCredential,
          clearCredential: false,
          origKind: apiKindToUi(p.kind),
          billingMode: p.billingMode,
          origBillingMode: p.billingMode,
          oauthPreset: p.oauthPreset,
          keyPreset: p.keyPreset,
          firstByteTimeoutS:
            p.firstByteTimeoutMs === null ? '' : String(p.firstByteTimeoutMs / 1000),
          idleTimeoutS: p.idleTimeoutMs === null ? '' : String(p.idleTimeoutMs / 1000),
          autoPruneUnlisted: p.autoPruneUnlisted,
          origAutoPruneUnlisted: p.autoPruneUnlisted,
          imitateClientIdentity: p.imitateClientIdentity,
          origImitateClientIdentity: p.imitateClientIdentity,
          clientIdentity: p.clientIdentity,
          checkPlanUsage: p.checkPlanUsage,
          origCheckPlanUsage: p.checkPlanUsage,
          planUsageSource: p.planUsageRefresh !== null,
        },
      });
      void loadTimeoutDefaults();
    },

    loadOauthPresets,
    startOauthConnect: async (preset, imitateClientIdentity) => {
      if (state.ow.busy) return;
      clearFields(['f-ow-paste']);
      setState('ow', { busy: true, error: null });
      try {
        const name = state.np.name.trim();
        const start = await client.oauthStart(
          preset,
          name === '' ? undefined : name,
          imitateClientIdentity === true ? true : undefined,
        );
        setState('ow', {
          busy: false,
          pasted: '',
          identity: null,
          active: {
            preset,
            sessionId: start.sessionId,
            authorizeUrl: start.authorizeUrl,
            reauthorizeProviderId: null,
          },
        });
      } catch (e) {
        setState('ow', { busy: false, error: err(e) });
      }
    },
    startOauthReauthorize: async (p) => {
      if (state.ow.busy) return;
      clearFields(MODAL_FIELD_IDS);
      setState({ modal: 'newProvider', np: { ...emptyNp(), kind: 'sub' } });
      // A dedicated reconnect mode — never the add-provider form: it must not depend
      // on the preset list having loaded, nor on a leftover "advanced" toggle.
      setState('ow', {
        presets: state.ow.presets,
        active: null,
        pasted: '',
        busy: true,
        error: null,
        advanced: false,
        reconnect: { providerId: p.id, name: p.name },
        identity: null,
      });
      try {
        const start = await client.oauthReauthorize(p.id);
        setState('ow', {
          busy: false,
          pasted: '',
          active: {
            preset: p.oauthPreset ?? '',
            sessionId: start.sessionId,
            authorizeUrl: start.authorizeUrl,
            reauthorizeProviderId: p.id,
          },
        });
      } catch (e) {
        setState('ow', { busy: false, error: err(e) });
      }
    },
    completeOauthConnect: async () => {
      const ow = state.ow;
      if (ow.busy || ow.active === null) return;
      const pasted = ow.pasted.trim();
      // Client-side mirror of the backend contract: both accepted forms carry state. A
      // bare code gets guidance without a round-trip — on the paste field itself (D20).
      if (!submitFields(['f-ow-paste'])) {
        // Credential material is cleared on EVERY completion attempt, including this
        // client-side rejection: the field shows its invalid state empty.
        setState('ow', { pasted: '', error: null });
        return;
      }
      setState('ow', { busy: true, error: null });
      const isReauthorize = ow.active.reauthorizeProviderId !== null;
      try {
        const dto = await client.oauthComplete(ow.active.sessionId, pasted);
        setState(
          produce((s) => {
            const provider = toProvider(dto);
            s.providers = isReauthorize
              ? s.providers.map((x) => (x.id === provider.id ? provider : x))
              : [...s.providers, provider];
            s.ow = {
              presets: s.ow.presets,
              active: null,
              pasted: '',
              busy: false,
              error: null,
              advanced: false,
              reconnect: null,
              identity: null,
            };
            s.modal = null;
          }),
        );
        say(
          isReauthorize
            ? `${dto.name} reconnected — checking the connection…`
            : `${dto.name} connected — sync models to start routing`,
        );
        // add-provider-health-signals: a reconnect verifies itself — ONE Test, with
        // the card reading "Reconnected — checking…" until it settles (success or
        // failure). A first connect keeps its sync prompt and runs no Test.
        if (isReauthorize) {
          setState('reconnectChecking', (ids) => [...ids, dto.id]);
          try {
            await testProviderById(dto.id);
          } finally {
            setState('reconnectChecking', (ids) => ids.filter((x) => x !== dto.id));
          }
        }
      } catch (e) {
        // The pasted value is credential material — cleared after every submit attempt.
        setState('ow', { busy: false, pasted: '', error: err(e) });
      }
    },
    cancelOauthConnect: () => {
      if (state.ow.busy) return;
      clearFields(['f-ow-paste']);
      setState('ow', { active: null, pasted: '', error: null });
    },
    loadKeyPresets,
    chooseKeyPreset: (id) => {
      if (state.kp.busy) return;
      clearFields(['f-kp-key', 'f-kp-region']);
      const preset = state.kp.presets.find((p) => p.id === id);
      if (preset === undefined) return;
      // The first listed region is preselected (a sole region is the only choice); the picker
      // shows each region's host, so the choice is visible (redesign-subscription-picker D8).
      const first = preset.regions[0]?.id ?? '';
      setState('kp', {
        preset: id,
        region: first,
        name: '',
        key: '',
        ack: false,
        imitate: false,
        error: null,
      });
    },
    cancelKeyPreset: () => {
      if (state.kp.busy) return;
      clearFields(['f-kp-key', 'f-kp-region']);
      setState('kp', {
        preset: null,
        region: '',
        name: '',
        key: '',
        ack: false,
        imitate: false,
        error: null,
      });
    },
    connectKeyPreset: async () => {
      const kp = state.kp;
      if (kp.busy || kp.preset === null) return;
      const preset = kp.presets.find((p) => p.id === kp.preset);
      if (preset === undefined) return;
      if (preset.requiresAcknowledgement && !kp.ack) return; // Connect is unavailable until ticked
      if (!submitFields(['f-kp-region', 'f-kp-key'])) {
        // The key is cleared on EVERY attempt, including this client-side rejection: the
        // field shows its invalid state empty.
        setState('kp', { key: '', error: null });
        return;
      }
      // The region id always goes on the wire: the chosen one, or the sole listed one.
      const region = preset.regions.length === 1 ? (preset.regions[0]?.id ?? '') : kp.region;
      const imitationRequired = preset.regions.find((r) => r.id === region)?.imitationRequired;
      const name = kp.name.trim();
      const credential = kp.key.trim();
      setState('kp', { busy: true, error: null });
      try {
        const dto = await client.keyPresetConnect({
          preset: preset.id,
          region,
          ...(name !== '' ? { name } : {}),
          credential,
          ...(preset.requiresAcknowledgement ? { acknowledgeTermsRisk: true } : {}),
          // Sent only when on, and only for a preset that declares an identity: absent means off.
          ...(kp.imitate && preset.declaresIdentity ? { imitateClientIdentity: true } : {}),
        });
        setState(
          produce((s) => {
            s.providers = [...s.providers, toProvider(dto)];
            s.kp = emptyKp(s.kp.presets);
            s.np = emptyNp();
            s.modal = null;
          }),
        );
        say(
          imitationRequired === true
            ? `${dto.name} connected — turn on identity imitation in its Edit dialog before it works`
            : `${dto.name} connected — sync models to start routing`,
        );
        // The connect response has no plan-usage half, so a card built from it alone would have
        // no Refresh usage until the next load. Reconcile from the list (it never throws: a
        // failed reload leaves the connected card in place).
        await loadProviders();
      } catch (e) {
        // The key is credential material — cleared after every submit attempt.
        setState('kp', { busy: false, key: '', error: err(e) });
      }
    },
    choosePlan: (id) => {
      if (state.ow.active !== null || state.ow.busy || state.kp.busy) return;
      if (!listedPlanIds().includes(id)) return;
      if (state.sp.chosen !== id) {
        // The previous plan's half-filled name, key and acknowledgement are discarded.
        setState('np', 'name', '');
        showPlan(id);
      }
      setState('sp', { step: 'detail', picked: true });
    },
    backToPlans: () => {
      if (state.ow.busy || state.kp.busy) return;
      setState('sp', 'step', 'list');
    },
    openOtherSubscription: () => {
      if (state.ow.active !== null || state.ow.busy || state.kp.busy) return;
      clearFields(['f-kp-key', 'f-kp-region']);
      setState('kp', emptyKp(state.kp.presets));
      setState('sp', emptySp());
      setState('ow', { advanced: true, identity: null, error: null });
    },
    resetPlanPicker: () => {
      if (state.kp.busy) return;
      clearFields(['f-kp-key', 'f-kp-region']);
      setState('kp', emptyKp(state.kp.presets));
      setState('sp', emptySp());
    },
    ensurePlanChoice: () => settlePlanChoice(),
    testProviderById,
    resumeProviderPlan: async (id) => {
      try {
        await client.liftPlanCooldown(id);
      } catch (e) {
        return isApiError(e) && e.status === 503
          ? 'Couldn’t reach the shared pause store, so the pause may still hold. Try again.'
          : err(e);
      }
      await loadProviders();
      return null;
    },
    acknowledgeTermsRisk: async (id) => {
      try {
        const provider = await client.acknowledgeTermsRisk(id);
        setState('providers', (p) => p.id === id, reconcile(toProvider(provider)));
        return true;
      } catch {
        sayFailure('Couldn’t dismiss the terms notice. Try again.');
        return false;
      }
    },
    refreshPlanUsage: async (id) => {
      try {
        const result = await client.refreshPlanUsage(id);
        // In place, by id: the same object keeps its identity, so `<For>` does not re-create the
        // card and an open <details> and the focus survive. No list reload follows.
        setState('providers', (p) => p.id === id, reconcile(toProvider(result.provider)));
        return result.ok
          ? { ok: true }
          : { ok: false, reason: result.message ?? 'The usage endpoint did not answer.' };
      } catch (e) {
        if (isApiError(e) && e.status === 429) {
          // The cooldown holds (another tab, or another instance, refreshed a moment ago): the
          // list carries its end, which the button states.
          await loadProviders();
          return { ok: false, reason: 'Usage was refreshed a moment ago.' };
        }
        if (isApiError(e) && e.status === 503) {
          return { ok: false, reason: 'The shared usage store could not be reached.' };
        }
        if (isApiError(e) && e.status === 422) {
          await loadProviders();
          return { ok: false, reason: 'This provider has no usage endpoint to read.' };
        }
        if (isApiError(e) && e.status === 404) {
          await loadProviders();
          return { ok: false, reason: 'This provider no longer exists.' };
        }
        return { ok: false, reason: err(e) };
      }
    },
    loadPlanUsageHistory: (id) => client.planUsageHistory(id),
    syncProvider: async (id) => {
      try {
        const result = await client.syncModels(id);
        setState('providers', (p) => p.id === id, 'status', result.status);
        await loadProviders();
        if (result.ok) {
          await loadModels(id);
          // A sync that deleted retired models says so (add-auto-prune-unlisted-models);
          // one that deleted none stays silent about it.
          const pruned = result.pruned ?? 0;
          say(
            pruned > 0
              ? `Synced ${String(result.synced ?? 0)} models, removed ${String(pruned)} retired ${
                  pruned === 1 ? 'model' : 'models'
                }`
              : `Synced ${String(result.synced ?? 0)} models`,
          );
        } else {
          sayFailure(`Sync failed — ${result.message}`);
        }
      } catch (e) {
        sayFailure(err(e));
      }
    },
    deleteProvider: async (id, call) => {
      try {
        await client.deleteProvider(id);
      } catch (e) {
        if (call?.from === 'dialog') throw dialogFailure(e);
        sayFailure(err(e));
        return;
      }
      setState(
        produce((s) => {
          s.providers = s.providers.filter((p) => p.id !== id);
          delete s.models[id];
        }),
      );
      say('Provider deleted');
    },
    loadModels,
    setProviderBilling: async (providerId, mode) => {
      try {
        const updated = await client.updateProvider(providerId, { billingMode: mode });
        // In place, by id: the same object keeps its identity, so `<For>` does not re-create the
        // card — an open model list stays open and the keyboard focus stays on the Billing select
        // (the busy helper cannot return focus to a detached node). Same rule as
        // `refreshPlanUsage` and `acknowledgeTermsRisk`; no list reload follows.
        setState('providers', (p) => p.id === providerId, reconcile(toProvider(updated)));
        say(`Billing set to ${billingLabel(mode)}`);
        // The repriced rows must be visible, so read the models whenever the card could show
        // them: a cached list, or one whose read is still in flight (an older read can otherwise
        // resolve after this one and write stale prices). `loadModels` keeps only the latest
        // read per provider.
        if (state.models[providerId] !== undefined || modelsInFlight.has(providerId)) {
          await loadModels(providerId);
        }
      } catch (e) {
        sayFailure(err(e));
      }
    },
    setModelPrice: async (providerId, modelId, body) => {
      try {
        const updated = await client.updateModelPricing(modelId, body);
        setState('models', providerId, (list) =>
          (list ?? []).map((m) => (m.id === modelId ? updated : m)),
        );
        say('Price updated');
      } catch (e) {
        sayFailure(err(e));
      }
    },
    setModelEfforts: async (providerId, modelId, levels) => {
      try {
        const updated = await client.updateModelPricing(modelId, { reasoningEfforts: levels });
        // Merged into the row rather than replacing it: a replaced row remounts and would
        // silently drop an unsaved price typed in the same row, which Save price would then
        // overwrite with the stored values.
        setState('models', providerId, (m) => m.id === modelId, reconcile(updated));
        say('Reasoning levels updated');
      } catch (e) {
        sayFailure(err(e));
      }
    },

    removeUnlistedModel: async (providerId, model, from) => {
      // From the confirmation's commit: only the removal step, reported to the dialog.
      if (from !== undefined && 'from' in from) {
        await removeUnlisted(providerId, model, from);
        return;
      }
      // The trigger: take the confirmation's one slot BEFORE the count, so a Remove
      // activated again while the count is in flight opens nothing (D6, "never opens twice").
      const open = reserveDestructive();
      if (open === null) return;
      let request: DestructiveRequest | null = null;
      try {
        // Count what the removal touches from a FRESH read — the Routing page may never
        // have been opened, and a stale count would understate the consequence.
        let impact: string;
        try {
          const [tiers, rules] = await Promise.all([client.listTiers(), client.listRules()]);
          const chains = await Promise.all(tiers.map((t) => client.listTierEntries(t.id)));
          const entries = chains.flat().filter((e) => e.modelId === model.id).length;
          const targeted = rules.filter((r) => r.target === `model:${model.id}`).length;
          impact =
            `${String(entries)} tier ${entries === 1 ? 'entry' : 'entries'} will be dropped and ` +
            `${String(targeted)} ${targeted === 1 ? 'rule' : 'rules'} will lose its target.`;
        } catch {
          impact =
            'Any tier entries using it are dropped, and rules targeting it lose their target.';
        }
        const name = model.displayName ?? model.externalModelId;
        request = {
          title: `Remove ${name}?`,
          body: `The provider no longer lists it. ${impact}`,
          commitLabel: 'Remove model',
          busyLabel: 'Removing…',
          run: () => removeUnlisted(providerId, model, FROM_DIALOG),
          fallbackFocus: from?.fallbackFocus ?? (() => null),
        };
      } finally {
        // Opens the request, or gives the slot back if building it failed; a no-op after an
        // identity change, so a count that outlived its session opens nothing.
        open(request);
      }
    },

    openModal: (modal) => {
      clearFields(MODAL_FIELD_IDS);
      if (modal === 'newProvider') void loadTimeoutDefaults();
      if (modal === 'newAgent') {
        setState({ modal, na: { name: '', harness: 'openai_sdk', busy: false, error: null } });
      } else if (modal === 'newProvider') {
        setState({ modal, np: emptyNp() });
        setState('ow', {
          active: null,
          pasted: '',
          busy: false,
          error: null,
          advanced: false,
          reconnect: null,
          identity: null,
        });
        setState('kp', emptyKp(state.kp.presets));
        setState('sp', emptySp());
        void loadOauthPresets();
        void loadKeyPresets();
      } else {
        setState('modal', modal);
      }
    },
    closeModal: () => {
      // Don't dismiss a modal while its save is in flight — a cancel→reopen→save
      // would let the first completion reset the newer modal (busy-dismissal a11y).
      if (
        (state.modal === 'newLimit' && state.bf.busy) ||
        (state.modal === 'channel' && state.cf.busy) ||
        ((state.modal === 'newProvider' || state.modal === 'editProvider') &&
          (state.np.busy || state.ow.busy || state.kp.busy))
      ) {
        return;
      }
      clearFields(MODAL_FIELD_IDS);
      setState(
        produce((s) => {
          s.kr = emptyKeyReveal();
          // The pasted key is credential material and never survives the modal.
          s.kp = emptyKp(s.kp.presets);
          s.np.busy = false;
          s.np.error = null;
          // Abandon any open connect wizard (its server session simply expires); the
          // pasted value is credential material and never survives the modal.
          s.ow = {
            presets: s.ow.presets,
            active: null,
            pasted: '',
            busy: false,
            error: null,
            advanced: false,
            reconnect: null,
            identity: null,
          };
          s.modal = null;
        }),
      );
    },
    confirmDestructive: (request) => {
      reserveDestructive()?.(request);
    },
    closeDestructive: () => {
      setState('destructive', null);
    },

    loadRouting,
    moveTierEntry: (tierId, from, to) => {
      setState(
        produce((s) => {
          const list = s.tierEntries[tierId];
          if (!list) return;
          const [moved] = list.splice(from, 1);
          if (moved === undefined) return;
          list.splice(to, 0, moved);
          list.forEach((e, i) => {
            e.position = i;
          });
        }),
      );
    },
    // The chain is already reordered locally by `moveTierEntry` during the drag;
    // on drop, schedule a single serialized PUT of the current order.
    commitTierOrder: (tierId) => {
      scheduleTierWrite(tierId, currentEntries(tierId));
      return Promise.resolve();
    },
    beginTierDrag: (tierId) => {
      // A drag is a single pointer, so at most one tier is ever held. Replacing the hold
      // must RESOLVE the previous one — leaving its snapshot pending would strand that
      // tier's visible state until its next write.
      if (dragHold !== null && dragHold !== tierId) applyPending(dragHold);
      dragHold = tierId;
    },
    endTierDrag: (tierId, outcome) => {
      // Only the drag that CURRENTLY owns the hold may complete. Anything that abandons a
      // drag out from under the component (sign-out, tier deletion, a refresh that dropped
      // the tier, a drag starting elsewhere) clears the hold — and the still-live pointer
      // drag will then fire its own drop/dragend afterwards. Without this guard that late
      // completion falls into the `changed` branch and schedules a write for an abandoned
      // drag, which is exactly what "abandoned means no-op" forbids.
      if (dragHold !== tierId) return;
      dragHold = null;
      if (outcome === 'abandon' || outcome === 'revert' || deletedTiers.has(tierId)) {
        const pending = tierPending.get(tierId);
        dropPending(tierId);
        // The visible chain still carries the drag's local moves, which were never
        // written. Server truth is the deferred snapshot when one arrived during the
        // hold, else the confirmed baseline — the same baseline a failed write rolls
        // back to. A write still queued or in flight repaints on its own response (or
        // rolls back), so the chain is left to it.
        if (
          outcome === 'revert' &&
          !deletedTiers.has(tierId) &&
          state.tierEntries[tierId] !== undefined &&
          !tierDesired.has(tierId) &&
          !tierInFlight.has(tierId)
        ) {
          setState(
            'tierEntries',
            tierId,
            pending ?? buildEntries(tierId, [...(state.confirmedEntries[tierId] ?? [])]),
          );
        }
        return;
      }
      if (outcome === 'changed') {
        // The user's post-drag order is newer intent than a response to a request they
        // already superseded — the same rule the `tierDesired` guard encodes.
        dropPending(tierId);
        scheduleTierWrite(tierId, currentEntries(tierId));
        return;
      }
      applyPending(tierId); // unchanged: converge to server truth, issue no write
    },
    addTierModel: (tierId, modelId, mode) => {
      const entries = currentEntries(tierId);
      const existing = entries.find((e) => e.modelId === modelId);
      if (existing !== undefined) {
        // Already in the chain. With no mode asked for this is the old no-op; with
        // one it RESERVES the entry in place (add-batch-mode-routing task 5.3) —
        // appending a second entry for the same model would be refused as a
        // duplicate, and the five-model cap must not block a mode change that adds
        // no entry.
        if (mode === undefined || existing.mode === mode) return;
        applyTierEntries(
          tierId,
          entries.map((e) => (e.modelId === modelId ? { modelId, mode } : e)),
        );
        return;
      }
      if (entries.length >= MAX_MODELS_PER_TIER) {
        // A refused action: a failure, so the alert region (D13).
        sayFailure(`Max ${String(MAX_MODELS_PER_TIER)} models per tier`);
        return;
      }
      applyTierEntries(tierId, [...entries, { modelId, mode: mode ?? 'any' }]);
    },
    setTierEntryMode: (tierId, modelId, mode) => {
      const entries = currentEntries(tierId);
      if (!entries.some((e) => e.modelId === modelId && e.mode !== mode)) return;
      applyTierEntries(
        tierId,
        entries.map((e) => (e.modelId === modelId ? { modelId, mode } : e)),
      );
    },
    setTierInteractiveMode: (tier, mode, attemptDeadlineMs) =>
      writeTierBridge(tier.id, {
        interactiveMode: mode,
        ...(attemptDeadlineMs !== undefined ? { bridgeAttemptDeadlineMs: attemptDeadlineMs } : {}),
      }),
    setTierBridgeDeadline: (tier, attemptDeadlineMs) =>
      writeTierBridge(tier.id, { bridgeAttemptDeadlineMs: attemptDeadlineMs }),
    setTierBridgeCacheTtl: (tier, ttl) => writeTierBridge(tier.id, { bridgeCacheTtl: ttl }),
    removeTierModel: (tierId, modelId) => {
      applyTierOrder(
        tierId,
        currentModelIds(tierId).filter((id) => id !== modelId),
      );
    },
    setPrimaryTierModel: (tierId, modelId) => {
      const ids = currentModelIds(tierId);
      if (ids[0] === modelId || !ids.includes(modelId)) return;
      applyTierOrder(tierId, [modelId, ...ids.filter((id) => id !== modelId)]);
    },
    createTier: async () => {
      if (state.tf.busy) return; // single-flight — no double-submit duplicates (A-27)
      if (!submitFields(['f-tf-key'])) return;
      const key = state.tf.key.trim();
      setState('tf', { busy: true, error: null });
      try {
        const displayName = state.tf.displayName.trim();
        const tier = await client.createTier({ key, ...(displayName ? { displayName } : {}) });
        bumpRouting(); // invalidate any in-flight loadRouting that predates this tier
        setState(
          produce((s) => {
            s.routingTiers = [...s.routingTiers, tier];
            s.tierEntries[tier.id] = [];
            s.confirmedEntries[tier.id] = [];
            s.tf = { key: '', displayName: '', busy: false, error: null };
          }),
        );
        say(`Tier ${tier.key} created`);
      } catch (e) {
        setState('tf', { busy: false, error: err(e) });
      }
    },
    deleteTier: async (tierId) => {
      const gen = identityGen;
      try {
        await client.deleteTier(tierId);
        if (gen !== identityGen) return; // completed under a previous principal — inert
        // Retire any queued/in-flight writer for this tier and tombstone it so a late
        // PUT response can't resurrect its snapshot or raise a misleading 404 toast.
        tierDesired.delete(tierId);
        deletedTiers.add(tierId);
        // Drop any drag hold on this tier BEFORE its state goes: applying a deferred
        // snapshot afterwards would resurrect a tombstoned tier's entries.
        if (dragHold === tierId) dragHold = null;
        tierPending.delete(tierId);
        bumpRouting();
        setState(
          produce((s) => {
            s.routingTiers = s.routingTiers.filter((t) => t.id !== tierId);
            delete s.tierEntries[tierId];
            delete s.confirmedEntries[tierId];
          }),
        );
        say('Tier deleted');
      } catch (e) {
        if (gen !== identityGen) return; // stale: the old session's error is not this one's
        sayFailure(err(e));
      }
    },
    createRule: async () => {
      if (state.rf.busy) return; // single-flight — no double-submit duplicates (A-27)
      // One message used to cover both fields; each now reports on its own (D20).
      if (!submitFields(['f-rf-value', 'f-rf-target'])) return;
      const value = state.rf.value.trim();
      const target = state.rf.target.trim();
      setState('rf', { busy: true, error: null });
      try {
        const rule = await client.createRule({
          matchType: 'header',
          headerName: TIER_HEADER_NAME,
          headerValue: value,
          target: `tier:${target}`,
        });
        setState(
          produce((s) => {
            s.rules = [...s.rules, rule]; // optimistic preview…
            s.rf = { value: '', target: '', busy: false, error: null };
          }),
        );
        void reconcileRules(); // …converging on the authoritative re-list
        say('Header rule created');
      } catch (e) {
        setState('rf', { busy: false, error: err(e) });
      }
    },
    deleteRule: async (id) => {
      try {
        await client.deleteRule(id);
        setState('rules', (rules) => rules.filter((r) => r.id !== id)); // preview
        void reconcileRules(); // converge (r2-High-1 — one discipline for ALL rule writes)
      } catch (e) {
        sayFailure(err(e));
      }
    },
    setBandTarget: async (band, target, scope = null) => {
      if (state.bt.busy[band] || state.bt.unverified) return; // per-band single-flight; unverified disables
      setState('bt', 'busy', band, true);
      setState('bt', 'errors', band, null);
      setState('bt', 'errorScope', band, null);
      bumpRouting();
      // The snapshot's effective rule OF THIS SCOPE — the proxy's pick (priority
      // DESC, createdAt, id) among the generic rules (scope null) or the class's
      // rules (add-workload-scoped-bands). PESSIMISTIC: display changes only via
      // the reconcile. ONE comparator — the VM's exported proxy order (no drift).
      const ofBand = state.rules
        .filter((r) => bandRuleInScope(r, band, scope))
        .sort(effectiveRuleOrder);
      const effective = ofBand[0];
      let wrote = false;
      let mayHaveLanded = false;
      let failed: string | null = null;
      try {
        if (effective !== undefined) {
          await client.updateRule(effective.id, { target });
        } else {
          await client.createRule({
            matchType: band,
            target,
            ...(scope !== null ? { workloadClass: scope } : {}),
          });
        }
        wrote = true;
      } catch (e) {
        failed = err(e);
        // A definitive HTTP response (4xx/5xx) means the server REJECTED the
        // write — nothing landed. Only a transport-level failure (no
        // response) is genuinely ambiguous (r3-Med-3).
        mayHaveLanded = !isApiError(e);
      }
      // Reconcile after success AND failure (an ambiguous failure may have
      // landed — a retry-minted duplicate must surface as shadowed).
      const verified = (await reconcileRules()) === 'committed';
      setState('bt', 'busy', band, false);
      setState('bt', 'errors', band, failed);
      setState('bt', 'errorScope', band, failed === null ? null : scope);
      // MONOTONIC (fix-band-unverified-monotonic): a band action only ever
      // RAISES the shared flag — a definitive rejection whose reconcile also
      // failed must not clear the other band's landed-but-unverified write.
      // Only an authoritative, generation-winning rules-list commit clears it
      // (reconcileRules' committed path, or a full loadRouting); an identity
      // reset re-initializes the section as fresh state.
      if (!verified && (wrote || mayHaveLanded)) setState('bt', 'unverified', true);
      if (wrote && verified) say('Band target saved');
    },
    clearBand: async (band, scope = null) => {
      if (state.bt.busy[band] || state.bt.unverified) return;
      setState('bt', 'busy', band, true);
      setState('bt', 'errors', band, null);
      setState('bt', 'errorScope', band, null);
      bumpRouting();
      // ONLY this scope's rules of the band (add-workload-scoped-bands): clearing
      // the generic band never touches a class's rules and vice versa.
      const snapshot = state.rules.filter((r) => bandRuleInScope(r, band, scope));
      let failed: string | null = null;
      let touched = false;
      let mayHaveLanded = false;
      for (const r of snapshot) {
        try {
          await client.deleteRule(r.id);
          touched = true;
        } catch (e) {
          failed = err(e); // abort — the remainder stays visible, retry-able
          mayHaveLanded = !isApiError(e);
          break;
        }
      }
      const verified = (await reconcileRules()) === 'committed';
      setState('bt', 'busy', band, false);
      setState('bt', 'errors', band, failed);
      setState('bt', 'errorScope', band, failed === null ? null : scope);
      if (!verified && (touched || mayHaveLanded)) setState('bt', 'unverified', true); // monotonic (fix-band-unverified-monotonic)
      if (failed === null && verified && snapshot.length > 0) say('Band cleared');
    },
    cleanShadowed: async (band, scope = null) => {
      if (state.bt.busy[band] || state.bt.unverified) return;
      setState('bt', 'busy', band, true);
      setState('bt', 'errors', band, null);
      setState('bt', 'errorScope', band, null);
      bumpRouting();
      // ONE comparator — the VM's exported proxy order (no drift) — over ONLY
      // this scope's rules of the band (add-workload-scoped-bands).
      const ofBand = state.rules
        .filter((r) => bandRuleInScope(r, band, scope))
        .sort(effectiveRuleOrder);
      let failed: string | null = null;
      let touched = false;
      let mayHaveLanded = false;
      for (const r of ofBand.slice(1)) {
        try {
          await client.deleteRule(r.id);
          touched = true;
        } catch (e) {
          failed = err(e);
          mayHaveLanded = !isApiError(e);
          break;
        }
      }
      const verified = (await reconcileRules()) === 'committed';
      setState('bt', 'busy', band, false);
      setState('bt', 'errors', band, failed);
      setState('bt', 'errorScope', band, failed === null ? null : scope);
      if (!verified && (touched || mayHaveLanded)) setState('bt', 'unverified', true); // monotonic (fix-band-unverified-monotonic)
      if (failed === null && verified && ofBand.length > 1) say('Duplicates removed');
    },
    // Workload targets (add-workload-routing D6): the band actions' exact
    // contract — per-class single-flight, pessimistic display via the
    // reconcile, `unverified` only on an ambiguous/landed write — over the
    // `auto_workload` rules of ONE class.
    setWorkloadTarget: async (cls, target) => {
      if (state.wt.busy[cls] || state.wt.unverified) return;
      setState('wt', 'busy', cls, true);
      setState('wt', 'errors', cls, null);
      bumpRouting();
      const ofClass = state.rules
        .filter((r) => r.matchType === 'auto_workload' && r.workloadClass === cls)
        .sort(effectiveRuleOrder);
      const effective = ofClass[0];
      let wrote = false;
      let mayHaveLanded = false;
      let failed: string | null = null;
      try {
        if (effective !== undefined) {
          await client.updateRule(effective.id, { target });
        } else {
          await client.createRule({ matchType: 'auto_workload', workloadClass: cls, target });
        }
        wrote = true;
      } catch (e) {
        failed = err(e);
        mayHaveLanded = !isApiError(e);
      }
      const verified = (await reconcileRules()) === 'committed';
      setState('wt', 'busy', cls, false);
      setState('wt', 'errors', cls, failed);
      // MONOTONIC (clink r5 M2): a class action only ever RAISES the shared
      // flag — a definitive rejection whose reconcile also failed must not
      // clear a sibling class's landed-but-unverified write. Only an
      // authoritative, generation-winning rules-list commit clears it
      // (reconcileRules' committed path, or a full loadRouting).
      if (!verified && (wrote || mayHaveLanded)) setState('wt', 'unverified', true);
      if (wrote && verified) say('Workload target saved');
    },
    clearWorkload: async (cls) => {
      if (state.wt.busy[cls] || state.wt.unverified) return;
      setState('wt', 'busy', cls, true);
      setState('wt', 'errors', cls, null);
      bumpRouting();
      const snapshot = state.rules.filter(
        (r) => r.matchType === 'auto_workload' && r.workloadClass === cls,
      );
      let failed: string | null = null;
      let touched = false;
      let mayHaveLanded = false;
      for (const r of snapshot) {
        try {
          await client.deleteRule(r.id);
          touched = true;
        } catch (e) {
          failed = err(e);
          mayHaveLanded = !isApiError(e);
          break;
        }
      }
      const verified = (await reconcileRules()) === 'committed';
      setState('wt', 'busy', cls, false);
      setState('wt', 'errors', cls, failed);
      if (!verified && (touched || mayHaveLanded)) setState('wt', 'unverified', true); // monotonic (clink r5 M2)
      if (failed === null && verified && snapshot.length > 0) say('Workload target cleared');
    },
    cleanWorkloadShadowed: async (cls) => {
      if (state.wt.busy[cls] || state.wt.unverified) return;
      setState('wt', 'busy', cls, true);
      setState('wt', 'errors', cls, null);
      bumpRouting();
      const ofClass = state.rules
        .filter((r) => r.matchType === 'auto_workload' && r.workloadClass === cls)
        .sort(effectiveRuleOrder);
      let failed: string | null = null;
      let touched = false;
      let mayHaveLanded = false;
      for (const r of ofClass.slice(1)) {
        try {
          await client.deleteRule(r.id);
          touched = true;
        } catch (e) {
          failed = err(e);
          mayHaveLanded = !isApiError(e);
          break;
        }
      }
      const verified = (await reconcileRules()) === 'committed';
      setState('wt', 'busy', cls, false);
      setState('wt', 'errors', cls, failed);
      if (!verified && (touched || mayHaveLanded)) setState('wt', 'unverified', true); // monotonic (clink r5 M2)
      if (failed === null && verified && ofClass.length > 1) say('Duplicates removed');
    },
    retryRulesReconcile: async () => {
      const verified = (await reconcileRules()) === 'committed';
      if (verified) {
        setState('bt', 'errors', { auto_high: null, auto_low: null });
        setState('bt', 'errorScope', { auto_high: null, auto_low: null });
        setState(
          'wt',
          'errors',
          Object.fromEntries(WORKLOAD_CLASSES.map((c) => [c, null])) as Record<
            WorkloadClass,
            string | null
          >,
        );
      }
    },
    toggleAutoLayer: (layer) => {
      const cur = state.autoLayers;
      if (!cur) return Promise.resolve();
      const available =
        layer === 'structural'
          ? cur.structuralAvailable
          : layer === 'cascade'
            ? cur.cascadeAvailable
            : cur.semanticAvailable;
      // Off instance-wide — the toggle is inert (greyed in the UI); no write.
      if (!available) return Promise.resolve();
      let structural = cur.structural;
      let cascade = cur.cascade;
      let semantic = cur.semantic;
      if (layer === 'structural') {
        structural = !structural;
        if (!structural) {
          cascade = false; // cascade requires structural
          semantic = false; // semantic requires structural (dependency-down)
        }
      } else if (layer === 'cascade') {
        cascade = !cascade;
        if (cascade) structural = true; // enabling cascade forces structural (mirrors the server)
      } else {
        semantic = !semantic;
        if (semantic) structural = true; // enabling semantic forces structural (mirrors the server)
      }
      // Optimistic update + serialized write (rapid toggles send the latest state).
      setState('autoLayers', {
        ...cur,
        structural,
        cascade,
        semantic,
        // The hold depends on structural (add-sticky-auto-routing).
        ...(!structural && cur.sticky !== undefined ? { sticky: false } : {}),
      });
      scheduleAutoLayers({ structural, cascade, semantic });
      return Promise.resolve();
    },
    toggleSticky: () => {
      const cur = state.autoLayers;
      if (!cur || cur.stickyAvailable !== true) return Promise.resolve();
      const sticky = !(cur.sticky ?? false);
      const structural = sticky || cur.structural; // enabling forces structural, as the server does
      setState('autoLayers', { ...cur, sticky, structural });
      // `semantic` is omitted, so the stored L2 preference is preserved.
      scheduleAutoLayers({ structural, cascade: cur.cascade, sticky });
      return Promise.resolve();
    },
    setCalibration: async (on) => {
      const cur = state.autoLayers;
      if (!cur || !cur.structuralAvailable) return;
      try {
        // Sends the CURRENT layer flags + the new calibration flag — the
        // server preserves the pair and, on omission elsewhere, the flag.
        const next = await client.setAutoLayers({
          structural: cur.structural,
          cascade: cur.cascade,
          calibration: on,
        });
        setState('autoLayers', next);
      } catch (e) {
        sayFailure(err(e));
      }
    },
    revertCalibration: async () => {
      try {
        const next = await client.calibrationRevert();
        setState('autoLayers', next);
        await loadCalHistory(); // the revert appended an event — refresh
      } catch (e) {
        sayFailure(err(e));
      }
    },
    revertAgentCalibration: async (agentId: string) => {
      try {
        // The response is the WHOLE view, so the agent list, the tenant pair
        // and the frozen flag all refresh together — no local mutation that
        // could disagree with the server about what just happened.
        const next = await client.agentCalibrationRevert(agentId);
        setState('autoLayers', next);
        await loadCalHistory();
      } catch (e) {
        sayFailure(err(e));
      }
    },
    loadCalHistory,
    setSemanticLearning: (on) => {
      const cur = state.autoLayers;
      if (!cur || !cur.semanticAvailable) return Promise.resolve();
      // Optimistic, then serialize through the SAME drain as every other
      // auto-layer write (clink change-4 Med-2) — a direct PUT could land after
      // a later structural-off and stale-re-enable the layers. The drain's
      // post-settle reload reconciles source/counts/enabled with the server
      // (which normalizes learning ⇒ effective semantic). The card is only
      // visible when semantic is already effective, so the pair is untouched.
      setState('autoLayers', { ...cur, semanticLearning: on });
      setState('semLearn', 'status', (s) => (s ? { ...s, enabled: on } : s));
      scheduleAutoLayers({
        structural: cur.structural,
        cascade: cur.cascade,
        semantic: cur.semantic,
        semanticLearning: on,
      });
      return Promise.resolve();
    },
    revertSemanticLearning: async () => {
      try {
        const status = await client.semanticLearningRevert();
        // Bump BEFORE committing: this response is authoritative, so any status GET
        // still in flight (a section switch can start one) must not land after it
        // and restore `source: learned` (section-routing-rail D8).
        semLearnGen += 1;
        setState('semLearn', { status, loaded: true, error: null });
      } catch (e) {
        sayFailure(err(e));
      }
    },
    loadSemanticLearning,
    loadPricingStatus,
    loadBreaker,
    setBreakerThreshold,
    loadClientVersions,
    setClientVersionMode,
    runPricingRefresh,
    loadBodyCapture,
    setBodyCaptureMode,
    setBodyCaptureRetention,
    purgeBodies,
    setAgentBodyOverride,
    loadSelectedBodies,
    deleteSelectedBodies,

    loadLimits,
    loadBudgetProgress: (force = false) => progressLoader.load(force),
    stopLimitsProgress: () => progressLoader.cancel(),
    openBudget: (budget) => {
      clearFields(MODAL_FIELD_IDS);
      setState({ modal: 'newLimit', bf: budget ? budgetFormFrom(budget) : emptyBudgetForm() });
    },
    saveBudget: async () => {
      if (state.bf.busy) return; // single-flight — no double-submit duplicates
      if (!submitFields(['f-bf-name', 'f-bf-amount'])) return;
      const f = { ...state.bf, notifyChannelIds: [...state.bf.notifyChannelIds] };
      const name = f.name.trim();
      const amount = Number(f.amount);
      setState('bf', { busy: true, error: null });
      const gen = identityGen;
      bumpBudgets();
      if (f.id) pendingBudgets.add(f.id);
      progressLoader.cancel(f.id ? [f.id] : []);
      // The basis rides along ONLY when the owner changed it (stop-pricing-subscriptions D8):
      // the server stores any basis it is sent as `cash`, so echoing a legacy budget's loaded
      // basis back would convert it silently on an unrelated edit.
      const body: CreateBudgetInput = {
        name,
        scope: f.scope,
        window: f.window,
        action: f.action,
        ...basisToSend(f),
        amount,
        notifyChannelIds: f.notifyChannelIds,
        enabled: f.enabled,
        ...(f.scope === 'agent' && f.agentId ? { agentId: f.agentId } : {}),
      };
      try {
        if (f.id) {
          const patch: UpdateBudgetInput = body;
          const updated = await client.updateBudget(f.id, patch);
          if (
            gen !== identityGen ||
            deletedBudgets.has(f.id) ||
            !state.budgets.some((b) => b.id === f.id)
          )
            return;
          bumpBudgets(); // invalidate an in-flight budgets loader (stale-overwrite)
          setState(
            produce((s) => {
              const i = s.budgets.findIndex((b) => b.id === updated.id);
              if (i >= 0) s.budgets[i] = updated;
              s.modal = null;
              s.bf = emptyBudgetForm();
            }),
          );
          say('Budget updated');
        } else {
          const created = await client.createBudget(body);
          if (gen !== identityGen) return;
          bumpBudgets();
          setState(
            produce((s) => {
              s.budgets = [...s.budgets, created];
              s.modal = null;
              s.bf = emptyBudgetForm();
            }),
          );
          say('Budget created');
        }
      } catch (e) {
        if (gen !== identityGen) return;
        setState('bf', { busy: false, error: err(e) });
      } finally {
        if (gen === identityGen) {
          await loadBudgetConfiguration();
          if (f.id) pendingBudgets.delete(f.id);
          await requestAggregateRefresh(() => progressLoader.load(true), true);
        }
      }
    },
    deleteBudget: async (id, call) => {
      const gen = identityGen;
      bumpBudgets();
      deletedBudgets.add(id);
      pendingBudgets.add(id);
      progressLoader.cancel([id]);
      try {
        await client.deleteBudget(id);
        if (gen !== identityGen) return;
        bumpBudgets();
        setState('budgets', (list) => list.filter((b) => b.id !== id));
        say('Budget deleted');
      } catch (e) {
        if (gen !== identityGen) return;
        // From the dialog: rejected once the reload below has restored the list.
        if (call?.from === 'dialog') throw dialogFailure(e);
        sayFailure(err(e));
      } finally {
        if (gen === identityGen) {
          deletedBudgets.delete(id);
          await loadBudgetConfiguration();
          pendingBudgets.delete(id);
          await requestAggregateRefresh(() => progressLoader.load(true), true);
        }
      }
    },

    loadChannels,
    openChannel: (channel) => {
      clearFields(MODAL_FIELD_IDS);
      setState({ modal: 'channel', cf: channel ? channelFormFrom(channel) : emptyChannelForm() });
    },
    saveChannel: async () => {
      if (state.cf.busy) return; // single-flight — no double-submit duplicates
      const f = state.cf;
      // The name and the current kind's config fields each report on their own field
      // (D20); the other kind's fields are not rendered, so their messages go.
      const fields = channelFields(f);
      clearFields(fields.hidden);
      if (!submitFields(fields.checked)) return;
      const name = f.name.trim();
      const config = buildChannelConfig(f);
      // A defensive fallback that names no one field: on a create the config checks above
      // always fire first (`buildChannelConfig` keeps a blank config only on an edit).
      if (f.id === null && config === null) {
        setState('cf', 'error', 'Channel config is required');
        return;
      }
      setState('cf', { busy: true, error: null });
      try {
        if (f.id) {
          // Always send `kind` so a kind change persists; when the kind changes a
          // full new config is required (enforced above via buildChannelConfig).
          const patch: UpdateChannelInput = {
            name,
            kind: f.kind,
            eventsSubscribed: f.events,
            ...(config !== null ? { config } : {}),
          };
          const updated = await client.updateChannel(f.id, patch);
          bumpChannels(); // invalidate an in-flight channels loader (stale-overwrite)
          // Reconcile the returned row directly (a failed re-list must not read as
          // success and leave stale UI, should-fix #5).
          setState(
            produce((s) => {
              const i = s.channels.findIndex((c) => c.id === updated.id);
              if (i >= 0) s.channels[i] = updated;
              s.modal = null;
              s.cf = emptyChannelForm();
            }),
          );
          say('Channel updated');
        } else {
          const created = await client.createChannel({
            name,
            kind: f.kind,
            eventsSubscribed: f.events,
            config: config as ChannelConfigInput,
          });
          bumpChannels();
          setState(
            produce((s) => {
              s.channels = [...s.channels, created];
              s.modal = null;
              s.cf = emptyChannelForm();
            }),
          );
          say('Channel created');
        }
      } catch (e) {
        setState('cf', { busy: false, error: err(e) });
      }
    },
    deleteChannel: async (id, call) => {
      try {
        await client.deleteChannel(id);
      } catch (e) {
        if (call?.from === 'dialog') throw dialogFailure(e);
        sayFailure(err(e));
        return;
      }
      bumpChannels();
      setState('channels', (list) => list.filter((c) => c.id !== id));
      say('Channel deleted');
    },
    toggleChannelEnabled: async (channel) => {
      if (state.channelToggling[channel.id]) return; // coalesce rapid clicks (#5)
      setState('channelToggling', channel.id, true);
      try {
        const updated = await client.updateChannel(channel.id, { enabled: !channel.enabled });
        bumpChannels(); // invalidate an in-flight channels loader (stale-overwrite)
        setState('channels', (c) => c.id === channel.id, updated);
      } catch (e) {
        sayFailure(err(e));
      } finally {
        setState('channelToggling', channel.id, false);
      }
    },
    testChannelById: async (id) => {
      if (state.channelTesting[id]) return; // per-channel single-flight (no double-fire)
      setState('channelTesting', id, true);
      try {
        const result = await client.testChannel(id);
        setState('channelTests', id, result);
        // Reconcile lastTest* locally from the result (avoid a swallowed re-list).
        const status = result.ok ? 'success' : `failed:${result.error ?? 'error'}`;
        bumpChannels(); // invalidate an in-flight channels loader (stale-overwrite)
        setState(
          produce((s) => {
            const ch = s.channels.find((c) => c.id === id);
            if (ch) {
              ch.lastTestStatus = status;
              ch.lastTestAt = new Date().toISOString();
            }
          }),
        );
        // Split out of one ternary (D13): the success confirms, the failure is an alert.
        if (result.ok) say('Test sent');
        else sayFailure(`Test failed — ${result.error ?? 'unknown error'}`);
      } catch (e) {
        setState('channelTests', id, { ok: false, error: err(e) });
      } finally {
        setState('channelTesting', id, false);
      }
    },

    obGo: (step) => setState('ob', 'step', step),
    obCreateAgent: async () => {
      const name = state.ob.name.trim() || 'my-agent';
      setState('ob', { busy1: true, error1: null });
      try {
        const reveal = await client.createAgent({ name, harness: state.ob.harness });
        setState(
          produce((s) => {
            s.ob.agentId = reveal.id;
            s.ob.key = reveal.key;
            s.ob.snippet = reveal.snippet;
            s.ob.done1 = true;
            s.ob.busy1 = false;
            s.ob.error1 = null;
            s.agents = [toAgent(reveal), ...s.agents.filter((a) => a.id !== reveal.id)];
          }),
        );
      } catch (e) {
        setState('ob', { busy1: false, error1: err(e) });
      }
    },
    obConnectProvider: async () => {
      // Single-flight (E12.4): the step's control isn't a disabled button, so a
      // double-click would otherwise mint a duplicate provider and race the
      // read-then-replace tier append (losing one model). Bail if already running.
      if (state.ob.busy2) return;
      const form = state.ob.prov;
      if (!submitFields(['f-ob-pname', 'f-ob-baseurl'])) return;
      setState('ob', { busy2: true, error2: null, done2: false });
      try {
        // Reuse a provider already created for THIS onboarding attempt (a prior try that
        // succeeded at create but failed a later step) instead of minting a duplicate on
        // retry (A-26) — but only if the form is UNCHANGED. If the user edited the details
        // (e.g. corrected a bad base URL that made sync fail), create a fresh provider so
        // the edit takes effect rather than re-syncing the stale one.
        const input = buildProviderInput(form);
        // Reuse the provider from a prior attempt only when the CURRENT input fingerprint
        // matches the one that created it (input-to-input, so server-side URL canonicalization
        // can't cause a false mismatch; and it includes the credential, so a key-only edit
        // creates a fresh provider). An edited form ⇒ create anew so the edit takes effect.
        const inputKey = JSON.stringify(input);
        const reusable = state.ob.providerId !== null && state.ob.provInput === inputKey;
        let providerId: string;
        if (reusable) {
          providerId = state.ob.providerId!;
        } else {
          const created = await client.createProvider(input);
          providerId = created.id;
          setState('ob', { providerId: created.id, provInput: inputKey });
          setState(
            produce((s) => {
              s.providers = [
                ...s.providers.filter((p) => p.id !== created.id),
                toProvider(created),
              ];
            }),
          );
        }

        const sync = await client.syncModels(providerId);
        setState('providers', (p) => p.id === providerId, 'status', sync.status);
        if (!sync.ok) {
          setState('ob', { busy2: false, error2: `Model sync failed — ${sync.message}` });
          return;
        }
        if ((sync.synced ?? 0) === 0) {
          setState('ob', { busy2: false, error2: 'Provider synced but exposed no models' });
          return;
        }

        const models = await client.listModels(providerId);
        setState('models', providerId, models);
        // The first ROUTABLE model, not `models[0]` (add-model-variant-detection):
        // an aggregator's catalog can list a batch-priced twin first, and assigning
        // one would make this guide's own final step — a real `model:"auto"` call —
        // fail on the chain the guide just built.
        const first = models.find((m) => !isNonRoutableVariant(m.variant));
        if (!first) {
          setState('ob', {
            busy2: false,
            error2:
              models.length > 0
                ? 'Provider synced, but none of its models can serve requests (batch-priced variants only)'
                : 'Provider synced but exposed no models',
          });
          return;
        }

        const tiers = await client.listTiers();
        const def = tiers.find((t) => t.key === 'default');
        if (!def) {
          setState('ob', { busy2: false, error2: 'No default tier found — cannot assign a model' });
          return;
        }

        // Non-destructive assignment (E12.4): the setup guide is always available,
        // so a user re-walking it must not have an existing default-tier chain wiped.
        // Full-replace only when the tier is empty; otherwise append (preserving the
        // existing primary + fallbacks), and no-op when the model is already routed.
        const existing = await client.listTierEntries(def.id);
        const existingIds = existing.map((e) => e.modelId);
        const alreadyRouted = existingIds.includes(first.id);
        if (!alreadyRouted && existingIds.length >= MAX_MODELS_PER_TIER) {
          // Full and this model isn't in it — don't claim a phantom assignment.
          setState('ob', {
            busy2: false,
            error2: `Default tier already has ${String(MAX_MODELS_PER_TIER)} models — remove one on the Routing page to add this one`,
          });
          return;
        }
        const nextIds = alreadyRouted ? existingIds : [...existingIds, first.id];
        if (nextIds.join('\n') !== existingIds.join('\n')) {
          // Onboarding assigns the first routable model to a fresh default tier; a new
          // chain carries no reservations, so the ids map straight to unreserved entries.
          await client.replaceTierEntries(
            def.id,
            nextIds.map((modelId) => ({ modelId, mode: 'any' as const })),
          );
        }
        setState(
          produce((s) => {
            s.ob.assignedModel = first.externalModelId;
            s.ob.done2 = true;
            s.ob.busy2 = false;
            s.ob.error2 = null;
          }),
        );
      } catch (e) {
        setState('ob', { busy2: false, error2: err(e) });
      }
    },
    obVerify: async () => {
      const key = state.ob.key;
      if (!key) {
        setState('ob', 'error3', 'Missing agent key — recreate the agent in step 1');
        return;
      }
      setState('ob', { busy3: true, error3: null, verifyReply: null, verifyModel: null });
      try {
        const completion = await client.proxyTest(key, {
          model: 'auto',
          messages: [
            { role: 'user', content: 'Reply with a one-line confirmation that routing works.' },
          ],
        });
        const reply = completion.choices?.[0]?.message?.content ?? '';
        setState(
          produce((s) => {
            s.ob.busy3 = false;
            s.ob.verifyReply = reply.length > 0 ? reply : '(empty response)';
            s.ob.verifyModel = completion.model ?? null;
          }),
        );
      } catch (e) {
        setState('ob', { busy3: false, error3: err(e) });
      }
    },
    obFinish: () => {
      // Clear the minted secret AND the provider-retry tracking on completion, so a later
      // onboarding run is a fresh attempt (never reuses this run's provider) (A-26).
      setState(
        produce((s) => {
          s.ob.key = '';
          s.ob.snippet = '';
          s.ob.providerId = null;
          s.ob.provInput = null;
        }),
      );
      // Through the seam, not a direct setState — otherwise state and URL
      // desynchronize on this non-navigation transition.
      navigate('overview');
      say('You’re live — point your agent at /v1');
    },
  };
}

/** Process-wide store used by the app; tests construct their own via createAppStore(fakeClient). */
export const app = createAppStore();
