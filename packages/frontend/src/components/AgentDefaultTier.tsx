import { For, Show, createEffect } from 'solid-js';
import { useApp } from '../state/context';
import type { Agent } from '../types';

/** The one description every default-tier select points at (`aria-describedby`). */
export const TIER_HELP_ID = 'agents-tier-help';
export const TIER_HELP =
  'Default tier sends an agent’s requests that name no model, or auto, to one tier, with no automatic routing. A model or tier the client names, a tier header, a tier base URL and other header rules still win. It never starts a batch request, and a tier with no usable model refuses those requests.';

/** The option that clears the pin. */
const NO_PIN = 'Routing defaults';

/** What the select and the status line under it both read. */
function useDefaultTier(agent: () => Agent) {
  const app = useApp();
  const stored = () => agent().defaultTierKey;
  const keys = () => app.state.agentTierKeys ?? [];
  /** The stored key when the list does not offer it: missing, or not yet read. */
  const unlisted = (): string | null => {
    const key = stored();
    return key === null || keys().includes(key) ? null : key;
  };
  return {
    stored,
    keys,
    unlisted,
    missing: (): string | null => (app.state.agentTierKeys === null ? null : unlisted()),
    saving: () => app.state.agentDefaultTierSaving[agent().id] ?? false,
    failed: () => app.state.agentDefaultTierFailed[agent().id],
    noteId: () => `agent-tier-note-${agent().id}`,
  };
}

/** One agent's default tier (add-agent-default-tier): a select on the agent's bridge line. It
 * shows the stored key even when no tier has it. */
export function AgentDefaultTier(props: { agent: Agent }) {
  const app = useApp();
  const tier = useDefaultTier(() => props.agent);
  let select: HTMLSelectElement | undefined;
  // After the options exist, so the stored key has its own option to land on.
  createEffect(() => {
    const value = tier.stored() ?? '';
    tier.keys();
    if (select) select.value = value;
  });

  return (
    <span class="rs-agent-tier">
      <span class="t-label" style="color:var(--text2)" aria-hidden="true">
        Default tier
      </span>
      <select
        ref={(el) => {
          select = el;
        }}
        class="select select--sm"
        aria-label={`Default tier for ${props.agent.name}`}
        aria-describedby={
          tier.missing() === null ? TIER_HELP_ID : `${tier.noteId()} ${TIER_HELP_ID}`
        }
        aria-disabled={tier.saving() ? true : undefined}
        onChange={(e) => {
          // A native `disabled` would drop focus mid-save, so a change made then is put
          // back instead.
          if (tier.saving()) {
            e.currentTarget.value = tier.stored() ?? '';
            return;
          }
          const v = e.currentTarget.value;
          void app.setAgentDefaultTier(props.agent, v === '' ? null : v);
        }}
      >
        <option value="">{NO_PIN}</option>
        <Show when={tier.unlisted()}>
          {(key) => (
            <option value={key()} disabled>
              {tier.missing() === null ? key() : `${key()} (missing)`}
            </option>
          )}
        </Show>
        <For each={tier.keys()}>{(key) => <option value={key}>{key}</option>}</For>
      </select>
    </span>
  );
}

/** The line under an agent's settings: the missing-tier note, and a failed save with its Retry.
 * Outside the settings line, so a long message never re-wraps the controls. */
export function AgentDefaultTierStatus(props: { agent: Agent }) {
  const app = useApp();
  const tier = useDefaultTier(() => props.agent);
  return (
    <Show when={tier.missing() !== null || tier.failed() !== undefined}>
      <div class="rs-agent-tier-status">
        <Show when={tier.missing()}>
          {(key) => (
            <span id={tier.noteId()} class="t-caption rs-agent-tier-note">
              Tier {key()} is missing. This agent is using the routing defaults.
            </span>
          )}
        </Show>
        <Show when={tier.failed()}>
          {(attempt) => (
            <span class="rs-agent-tier-failed">
              <span role="alert" class="t-caption" style="color:var(--red-text)">
                Change not saved. Default tier is still {tier.stored() ?? NO_PIN}.
              </span>
              <button
                type="button"
                class="btn-ghost"
                aria-label={`Retry default tier for ${props.agent.name}`}
                onClick={() => void app.setAgentDefaultTier(props.agent, attempt().tierKey)}
              >
                Retry
              </button>
            </span>
          )}
        </Show>
      </div>
    </Show>
  );
}
