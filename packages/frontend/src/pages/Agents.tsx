import {
  AUTO_THINKING_EFFORTS,
  MODEL_LISTING_MODES,
  type AutoThinkingEffort,
  type ModelListing,
} from '@polyrouter/shared';
import { For, Show, createSignal, onMount, type JSX } from 'solid-js';
import { BASE_URL } from '../data/catalog';
import { createFigureLoad } from '../data/figureLoad';
import { microsOfUsd, money } from '../data/figures';
import { fmtWhen } from '../data/format';
import { FROM_DIALOG } from '../state/appState';
import { useApp } from '../state/context';
import type { Agent } from '../types';
import { Icon } from '../components/Icon';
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
  const effortBusy = createBusyMap();
  const [effortFailure, setEffortFailure] = createSignal<string | null>(null);
  const [selection, setSelection] = createSignal<string | null>(null);
  const [detailOpen, setDetailOpen] = createSignal(false);
  const selected = () => state.agents.find((agent) => agent.id === selection()) ?? state.agents[0];
  let heading: HTMLHeadingElement | undefined;
  let opener: HTMLButtonElement | undefined;
  const select = (agent: Agent, button: HTMLButtonElement) => {
    opener = button;
    setSelection(agent.id);
    setRecipesFor(null);
    setDetailOpen(true);
    queueMicrotask(() => heading?.focus());
  };
  const back = () => {
    setDetailOpen(false);
    queueMicrotask(() => (opener?.isConnected ? opener : tablePanel)?.focus());
  };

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
      run: async () => {
        await app.deleteAgent(a, FROM_DIALOG);
        if (selection() === a.id) {
          setDetailOpen(false);
          setSelection(null);
          setRecipesFor(null);
        }
      },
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
        class="rs-selection-layout"
        classList={{ 'rs-selection-open': detailOpen() && !!selected() }}
      >
        <div
          ref={(el) => {
            tablePanel = el;
          }}
          tabindex={-1}
          class="panel rs-selection-list rs-agents-summary"
        >
          <div class="rs-agent-summary-grid rs-selection-header" aria-hidden="true">
            <span>Agent</span>
            <span class="cell-figure">Requests · 24h</span>
            <span class="cell-figure">Spend · 24h</span>
            <span class="rs-summary-last">Last used</span>
            <span />
          </div>
          <Show
            when={state.agents.length > 0}
            fallback={
              <p class="rs-selection-note t-body">No agents yet. Create one to mint a key.</p>
            }
          >
            <ul class="rs-selection-rows" aria-label="Agents">
              <For each={state.agents}>
                {(a) => (
                  <li
                    class="rs-agent-summary-grid row-hover"
                    classList={{ 'rs-selection-current': selected()?.id === a.id }}
                  >
                    <span class="rs-summary-identity">
                      <strong>{a.name}</strong>
                      <span>
                        {a.harness}
                        <Show when={a.autoThinkingEffort}>
                          {(effort) => ` · ${effort()} thinking`}
                        </Show>
                      </span>
                    </span>
                    <span
                      class="cell-figure figure"
                      role="group"
                      aria-label="Requests in the last 24 hours"
                    >
                      {figure('requests', () => String(state.agentStats[a.id]?.requests ?? 0))}
                    </span>
                    <span
                      class="cell-figure figure"
                      role="group"
                      aria-label="Spend in the last 24 hours"
                    >
                      {figure('spend', () =>
                        money(microsOfUsd(state.agentStats[a.id]?.spend ?? 0), 'cents'),
                      )}
                    </span>
                    <span class="rs-summary-last">{fmtWhen(a.lastUsedAt)}</span>
                    <button
                      type="button"
                      class="btn-ghost rs-selection-chevron"
                      aria-label={`Settings for ${a.name}`}
                      aria-pressed={selected()?.id === a.id}
                      title="Agent settings"
                      onClick={(ev) => select(a, ev.currentTarget)}
                    >
                      <Icon name="chevronRight" size={14} />
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
        <Show when={selected()}>
          {(a) => (
            <div class="rs-selection-detail">
              <button type="button" class="btn-ghost rs-selection-back" onClick={back}>
                All agents
              </button>
              <aside class="panel rs-selection-card" aria-labelledby="agent-settings-heading">
                <div class="rs-selection-section">
                  <h2
                    class="rs-selection-title"
                    id="agent-settings-heading"
                    ref={(el) => {
                      heading = el;
                    }}
                    tabindex={-1}
                  >
                    {a().name}
                  </h2>
                  <p class="t-dense rs-selection-muted">
                    {a().harness} · {fmtWhen(a().lastUsedAt)}
                  </p>
                  <code class="mono t-caption">{a().prefix}…</code>
                </div>
                <section class="rs-selection-section" aria-label="Routing">
                  <h3 class="section-title">Routing</h3>
                  <AgentDefaultTier agent={a()} />
                  <AgentDefaultTierStatus agent={a()} />
                  <p id={TIER_HELP_ID} class="rs-selection-help">
                    {TIER_HELP}
                  </p>
                  <label class="rs-selection-field">
                    <span>Auto thinking effort</span>
                    <select
                      class="select"
                      aria-label={`Auto thinking effort for ${a().name}`}
                      aria-describedby="agent-thinking-help"
                      value={a().autoThinkingEffort ?? ''}
                      disabled={effortBusy.busy(a().id)}
                      onChange={(ev) => {
                        const agent = a();
                        const value = ev.currentTarget.value;
                        if (value !== '' && !AUTO_THINKING_EFFORTS.some((level) => level === value))
                          return;
                        const effort = value === '' ? null : (value as AutoThinkingEffort);
                        ev.currentTarget.value = agent.autoThinkingEffort ?? '';
                        setEffortFailure(null);
                        void effortBusy.run(agent.id, async () => {
                          if (!(await app.setAgentAutoThinkingEffort(agent, effort)))
                            setEffortFailure(agent.id);
                        });
                      }}
                    >
                      <option value="">Provider default</option>
                      <For each={AUTO_THINKING_EFFORTS}>
                        {(level) => (
                          <option value={level}>
                            {level[0]?.toUpperCase()}
                            {level.slice(1)}
                          </option>
                        )}
                      </For>
                    </select>
                  </label>
                  <p class="rs-selection-help" id="agent-thinking-help">
                    Used on eligible auto requests when the client leaves thinking controls unset.
                  </p>
                  <Show when={effortFailure() === a().id}>
                    <p class="rs-selection-error" role="alert">
                      Auto thinking effort was not saved. Try again.
                    </p>
                  </Show>
                  <div class="rs-selection-field">
                    <span class="t-label" aria-hidden="true">
                      Model list
                    </span>
                    <Segmented
                      options={LISTING_OPTIONS}
                      value={a().modelListing}
                      group={`Model list for ${a().name}`}
                      describedBy={LISTING_HELP_ID}
                      locked={state.agentListingSaving[a().id] ?? false}
                      onChange={(v) => void app.setAgentModelListing(a(), v)}
                    />
                  </div>
                  <p id={LISTING_HELP_ID} class="rs-selection-help">
                    {LISTING_HELP}
                  </p>
                  <Show when={state.agentListingFailed[a().id]}>
                    <p role="alert" class="rs-selection-error">
                      Change not saved. Model list is still {LISTING_LABELS[a().modelListing]}. Try
                      again.
                    </p>
                  </Show>
                </section>
                <section class="rs-selection-section" aria-label="Limits and alerts">
                  <h3 class="section-title">Limits &amp; alerts</h3>
                  <AgentSilence agent={a()} />
                  <p id={SILENCE_HELP_ID} class="rs-selection-help">
                    {SILENCE_HELP}
                  </p>
                  <AgentLimits agent={a()} />
                </section>
                <section class="rs-selection-section" aria-label="Connection">
                  <h3 class="section-title">Connection</h3>
                  <span class="rs-agent-bridge-field">
                    <Toggle
                      on={a().bridgeReady}
                      locked={state.agentBridgeSaving[a().id] ?? false}
                      label={`Bridge-ready for ${a().name}`}
                      describedBy={BRIDGE_HELP_ID}
                      onToggle={() => void app.setAgentBridgeReady(a(), !a().bridgeReady)}
                    />
                    <span class="t-label" aria-hidden="true">
                      Bridge-ready
                    </span>
                  </span>
                  <p id={BRIDGE_HELP_ID} class="rs-selection-help">
                    {BRIDGE_HELP}
                  </p>
                  <Show when={state.agentBridgeFailed[a().id]}>
                    <p role="alert" class="rs-selection-error">
                      Change not saved. Bridge-ready is still {a().bridgeReady ? 'on' : 'off'}. Try
                      again.
                    </p>
                  </Show>
                  <button
                    type="button"
                    class="btn-ghost"
                    aria-expanded={recipesFor() === a().id}
                    aria-controls={recipesFor() === a().id ? `bridge-recipes-${a().id}` : undefined}
                    aria-label={`Client recipes for ${a().name}`}
                    onClick={() => setRecipesFor(recipesFor() === a().id ? null : a().id)}
                  >
                    Client recipes
                  </button>
                  <Show when={recipesFor() === a().id}>
                    <BridgeRecipes
                      id={`bridge-recipes-${a().id}`}
                      agentName={a().name}
                      harness={a().harness}
                    />
                  </Show>
                  <div class="rs-selection-actions">
                    <button
                      type="button"
                      class="btn-ghost"
                      disabled={rotating.busy(a().id)}
                      aria-busy={rotating.busy(a().id) ? true : undefined}
                      onClick={() => void rotating.run(a().id, () => app.rotateKey(a()))}
                    >
                      <StackedLabel
                        alt={rotating.busy(a().id)}
                        rest="Rotate key"
                        altLabel="Rotating…"
                      />
                    </button>
                    <Show when={a().id} keyed>
                      {(_id) => (
                        <button
                          type="button"
                          class="btn-ghost btn-ghost--destructive"
                          onClick={() => remove(a())}
                        >
                          Delete
                        </button>
                      )}
                    </Show>
                  </div>
                </section>
              </aside>
            </div>
          )}
        </Show>
      </div>
    </div>
  );
}
