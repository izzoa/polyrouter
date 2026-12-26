import { MODEL_LISTING_MODES, type ModelListing } from '@polyrouter/shared';
import { For, Show, createSignal, onMount, type JSX } from 'solid-js';
import { BASE_URL } from '../data/catalog';
import { createFigureLoad } from '../data/figureLoad';
import { microsOfUsd, money } from '../data/figures';
import { fmtWhen } from '../data/format';
import { FROM_DIALOG } from '../state/appState';
import { useApp } from '../state/context';
import type { Agent } from '../types';
import { StackedLabel } from '../components/StackedLabel';
import { pageTitle } from '../components/Topbar';
import { createBusyMap } from '../components/busy';
import { FigureSkeleton } from '../components/FigureSkeleton';
import { Notice } from '../components/Notice';
import { BridgeRecipes } from '../components/BridgeRecipes';
import {
  AgentDefaultTier,
  AgentDefaultTierStatus,
  TIER_HELP,
  TIER_HELP_ID,
} from '../components/AgentDefaultTier';
import { AgentLimits } from '../components/AgentLimits';
import { AgentSilence, SILENCE_HELP, SILENCE_HELP_ID } from '../components/AgentSilence';
import { Toggle } from '../components/Toggle';
import { Segmented } from '../components/Segmented';

/** One column definition, consumed by the head and by each stacked record's field
 * labels — the two used to be independent literals with nothing keeping them aligned. */
/** The figure columns: right-aligned in the head as in every row (task 9.2). */
const FIGURE_COLUMNS: ReadonlySet<string> = new Set(['Requests · 24h', 'Spend · 24h']);

const COLUMNS = [
  'Agent',
  'Harness',
  'Key',
  'Requests · 24h',
  'Spend · 24h',
  'Last used',
  'Actions',
] as const;

/** The one description every bridge-ready switch points at (`aria-describedby`): what turning
 * it on attests, what an agent left off gets, and that turning it off never withholds a job. */
const BRIDGE_HELP_ID = 'agents-bridge-help';
const BRIDGE_HELP =
  'Turn on bridge-ready to say this agent’s client is set up to wait minutes to hours for a batch answer, as the client recipes describe. An agent left off is refused at once when it starts a bridged request. Turning it off never withholds a job the agent already started.';

/** The Model list control's two options, and the one description each control points at
 * (add-model-listing-scope): what the narrow list holds, and that it hides without refusing. */
const LISTING_LABELS: Record<ModelListing, string> = { all: 'All models', tiers: 'Tiers only' };
const LISTING_OPTIONS = MODEL_LISTING_MODES.map((id) => ({ id, label: LISTING_LABELS[id] }));
const LISTING_HELP_ID = 'agents-listing-help';
const LISTING_HELP =
  'Model list sets what an agent sees when its client asks for models. Tiers only lists auto and your tier keys. It hides model ids from that agent’s list without stopping it from using them.';

export function Agents() {
  const app = useApp();
  const { state } = app;
  /** The agent whose client recipes are open in place, if any. One at a time: the panel is
   * long, and a second would push the first's row off the screen. */
  const [recipesFor, setRecipesFor] = createSignal<string | null>(null);
  // Rotate key starts a request and stays on screen while it runs (D14), per agent.
  const rotating = createBusyMap();

  onMount(() => {
    void app.loadAgentStats();
    void app.loadAgentTiers();
  });

  /** The per-agent figures' state (adopt-figure-states D5): skeletons until they first load
   * (and while a Retry reloads figures a failure removed), removed under the notice after a
   * failed read, and kept through a refetch until the new ones commit. The page loads them
   * once on mount; no poll or stream event reloads them. */
  const statsLoad = createFigureLoad({
    error: () => state.agentStatsError,
    loading: () => state.agentStatsLoading,
    loaded: () => state.agentStatsLoaded,
    failureShown: () => state.agentStatsError !== null,
  });
  /** One agent's figure in its state: a measured value (an idle agent reads `0` and
   * `$0.00`), a skeleton named for it, or nothing when its read failed. */
  const figure = (what: string, value: () => string): JSX.Element => {
    const st = statsLoad();
    if (st === 'ready') return value();
    return st === 'loading' ? <FigureSkeleton what={what} size="cell" /> : '';
  };
  /** Retry's landing spot: the agents table panel, which holds the figures and stays
   * mounted through the failure and the retry (D5, "Where Retry leaves focus"). */
  let tablePanel: HTMLDivElement | undefined;
  const retryStats = (): void => {
    void app.loadAgentStats();
    queueMicrotask(() => tablePanel?.focus());
  };

  /** Delete asks first, in the shared destructive confirmation (adopt-red-destructive-actions
   * D6 / D7). Its body is the forward-looking guarantee: an agent key is cached across
   * instances and in-flight requests finish, so "immediately" would overpromise. The row,
   * and with it this trigger, goes on success, so focus lands on the page title (D8). */
  const remove = (a: Agent): void => {
    app.confirmDestructive({
      title: `Delete agent "${a.name}"?`,
      body: 'New requests with its key will be refused.',
      commitLabel: 'Delete agent',
      busyLabel: 'Deleting…',
      run: () => app.deleteAgent(a, FROM_DIALOG),
      fallbackFocus: pageTitle,
    });
  };

  return (
    <div class="rs-page" style="display:flex;flex-direction:column;gap:24px;max-width:1200px">
      {/* Wraps on a phone: a button's label never wraps (the height family), so at 320px the
          row puts New agent under the sentence rather than past the pane's edge. */}
      <div
        class="rs-wrap"
        style="display:flex;justify-content:space-between;align-items:center;gap:8px"
      >
        <div class="t-body" style="color:var(--text3)">
          Each agent gets its own API key — point it at{' '}
          <span class="mono" style="font-size:0.75rem;color:var(--text2)">
            {BASE_URL}
          </span>
        </div>
        <button type="button" class="btn-primary" onClick={() => app.openModal('newAgent')}>
          New agent
        </button>
      </div>
      <Show when={state.agentsError}>
        <div class="t-caption" style="color:var(--red-text)">
          Couldn’t load agents: {state.agentsError}
        </div>
      </Show>
      {/* The activity figures' failure, apart from the configuration list's line above: the
          agents still render, without the figures this read would have supplied. The figures
          are an analytics read, so the body says routing is unaffected, as on every other
          analytics failure (adopt-figure-states D5, flag F9). */}
      <Show when={statsLoad() === 'failed'}>
        <Notice tone="info" title="Couldn’t load" action={{ label: 'Retry', onClick: retryStats }}>
          Agent activity couldn’t be loaded. Routing is unaffected.
        </Notice>
      </Show>
      <Show when={state.agentTierKeysFailed}>
        <Notice
          tone="info"
          title="Couldn’t load"
          action={{ label: 'Retry', onClick: () => void app.loadAgentTiers() }}
        >
          The tier list couldn’t be loaded, so Default tier offers only what each agent already has.
          Routing is unaffected.
        </Notice>
      </Show>
      <div
        ref={(el) => {
          tablePanel = el;
        }}
        tabindex={-1}
        class="panel rs-table-panel rs-table-agents"
        style="overflow:hidden;border-radius:10px"
      >
        <div class="table-head">
          <For each={COLUMNS}>
            {(c, i) => (
              <div
                class={FIGURE_COLUMNS.has(c) ? 'cell-figure' : undefined}
                style={i() === COLUMNS.length - 1 ? 'text-align:right' : undefined}
                title={c}
              >
                {c}
              </div>
            )}
          </For>
        </div>
        <Show
          when={state.agents.length > 0}
          fallback={
            <div class="t-body" style="padding:24px 16px;color:var(--text3)">
              No agents yet. Create one to mint a key.
            </div>
          }
        >
          <For each={state.agents}>
            {(a) => (
              <div class="row-hover rs-agent-group">
                <div
                  class="rs-agent-row"
                  style={{
                    font: "400 0.75rem/1rem 'Geist',sans-serif",
                    color: 'var(--text2)',
                    'align-items': 'center',
                  }}
                >
                  <div style="font-weight:500;color:var(--text);min-width:0">
                    <span class="rs-cell-label">Agent</span>
                    {/* An identifier: cut with an end ellipsis, full text kept (task 9.2). */}
                    <span class="cell-id" title={a.name}>
                      {a.name}
                    </span>
                  </div>
                  <div>
                    <span class="rs-cell-label">Harness</span>
                    <span class="chip">{a.harness}</span>
                  </div>
                  <div class="mono" style="font-size:0.6875rem;color:var(--text3);min-width:0">
                    <span class="rs-cell-label">Key</span>
                    <span class="cell-id" title={`${a.prefix}…`}>
                      {a.prefix}…
                    </span>
                  </div>
                  <div class="figure cell-figure" style="font-size:0.75rem;color:var(--text2)">
                    <span class="rs-cell-label">Requests · 24h</span>
                    {figure('requests', () => String(state.agentStats[a.id]?.requests ?? 0))}
                  </div>
                  <div class="figure cell-figure" style="font-size:0.75rem;color:var(--text2)">
                    <span class="rs-cell-label">Spend · 24h</span>
                    {figure('spend', () =>
                      money(microsOfUsd(state.agentStats[a.id]?.spend ?? 0), 'cents'),
                    )}
                  </div>
                  <div style="font-size:0.6875rem;color:var(--text3)">
                    <span class="rs-cell-label">Last used</span>
                    {fmtWhen(a.lastUsedAt)}
                  </div>
                  <div class="rs-agent-actions">
                    <span class="rs-cell-label">Actions</span>
                    <button
                      type="button"
                      class="btn-ghost"
                      disabled={rotating.busy(a.id)}
                      aria-busy={rotating.busy(a.id) ? true : undefined}
                      onClick={() => void rotating.run(a.id, () => app.rotateKey(a))}
                    >
                      <StackedLabel
                        alt={rotating.busy(a.id)}
                        rest="Rotate key"
                        altLabel="Rotating…"
                      />
                    </button>
                    <button
                      type="button"
                      class="btn-ghost btn-ghost--destructive"
                      onClick={() => remove(a)}
                    >
                      Delete
                    </button>
                  </div>
                </div>
                {/* The bridge line sits UNDER the row, not in it: the seven columns are a measured
                  grid (`table-fit-agents`), and an eighth cell would move that threshold. */}
                <div class="rs-agent-bridge">
                  <span class="rs-agent-bridge-field">
                    <Toggle
                      on={a.bridgeReady}
                      locked={state.agentBridgeSaving[a.id] ?? false}
                      label={`Bridge-ready for ${a.name}`}
                      describedBy={BRIDGE_HELP_ID}
                      onToggle={() => void app.setAgentBridgeReady(a, !a.bridgeReady)}
                    />
                    <span class="t-label" style="color:var(--text2)" aria-hidden="true">
                      Bridge-ready
                    </span>
                  </span>
                  <Show when={state.agentBridgeFailed[a.id]}>
                    <span role="alert" class="t-caption" style="color:var(--red-text)">
                      Change not saved. Bridge-ready is still {a.bridgeReady ? 'on' : 'off'}. Try
                      again.
                    </span>
                  </Show>
                  <AgentDefaultTier agent={a} />
                  <span class="rs-agent-listing">
                    <span class="t-label" style="color:var(--text2)" aria-hidden="true">
                      Model list
                    </span>
                    <Segmented
                      options={LISTING_OPTIONS}
                      value={a.modelListing}
                      group={`Model list for ${a.name}`}
                      describedBy={LISTING_HELP_ID}
                      locked={state.agentListingSaving[a.id] ?? false}
                      onChange={(v) => void app.setAgentModelListing(a, v)}
                    />
                  </span>
                  <Show when={state.agentListingFailed[a.id]}>
                    <span role="alert" class="t-caption" style="color:var(--red-text)">
                      Change not saved. Model list is still {LISTING_LABELS[a.modelListing]}. Try
                      again.
                    </span>
                  </Show>
                  <AgentSilence agent={a} />
                  <button
                    type="button"
                    class="btn-ghost rs-agent-bridge-action"
                    aria-expanded={recipesFor() === a.id}
                    aria-controls={`bridge-recipes-${a.id}`}
                    aria-label={`Client recipes for ${a.name}`}
                    onClick={() => setRecipesFor(recipesFor() === a.id ? null : a.id)}
                  >
                    Client recipes
                  </button>
                </div>
                <AgentDefaultTierStatus agent={a} />
                <AgentLimits agent={a} />
                <Show when={recipesFor() === a.id}>
                  <BridgeRecipes
                    id={`bridge-recipes-${a.id}`}
                    agentName={a.name}
                    harness={a.harness}
                  />
                </Show>
              </div>
            )}
          </For>
        </Show>
      </div>
      <div id={BRIDGE_HELP_ID} class="t-caption" style="color:var(--text3);padding:0 4px">
        {BRIDGE_HELP}
      </div>
      <div id={TIER_HELP_ID} class="t-caption" style="color:var(--text3);padding:0 4px">
        {TIER_HELP}
      </div>
      <div id={LISTING_HELP_ID} class="t-caption" style="color:var(--text3);padding:0 4px">
        {LISTING_HELP}
      </div>
      <div id={SILENCE_HELP_ID} class="t-caption" style="color:var(--text3);padding:0 4px">
        {SILENCE_HELP}
      </div>
      <div class="t-caption" style="color:var(--text3);padding:0 4px">
        Per-agent request and spend figures cover the last 24 hours.
      </div>
    </div>
  );
}
