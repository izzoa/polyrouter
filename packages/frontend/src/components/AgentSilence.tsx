import { For, Show, createEffect } from 'solid-js';
import { useApp } from '../state/context';
import type { Agent } from '../types';

/** The Silence alert presets in minutes (add-agent-health-alerts). A stored value outside them
 * (set through the API) is shown as its own read-only option and is never rewritten. */
const PRESETS: readonly (readonly [number | null, string])[] = [
  [null, 'Off'],
  [30, '30 minutes'],
  [60, '1 hour'],
  [360, '6 hours'],
  [1440, '24 hours'],
  [10080, '7 days'],
];
const labelOf = (minutes: number | null): string =>
  PRESETS.find(([m]) => m === minutes)?.[1] ?? `${String(minutes)} minutes`;
const valueOf = (minutes: number | null): string => String(minutes ?? '');

/** The one description every silence select points at (`aria-describedby`). */
export const SILENCE_HELP_ID = 'agents-silence-help';
export const SILENCE_HELP =
  'Silence alert notifies you when an agent sends no authenticated request for that long; listing models counts as one. To receive it, subscribe a channel in Settings to Agent silent.';

/** One agent's silence alert: a select on the agent's bridge line, and the failed-save message
 * beside it. */
export function AgentSilence(props: { agent: Agent }) {
  const app = useApp();
  const saving = () => app.state.agentSilenceSaving[props.agent.id] ?? false;
  const custom = () => !PRESETS.some(([m]) => m === props.agent.silentAfterMinutes);
  let select: HTMLSelectElement | undefined;
  // After the options exist, so a value set through the API has its own option to land on.
  createEffect(() => {
    const value = valueOf(props.agent.silentAfterMinutes);
    if (select) select.value = value;
  });

  return (
    <>
      <span class="rs-agent-silence">
        <span class="t-label" style="color:var(--text2)" aria-hidden="true">
          Silence alert
        </span>
        <select
          ref={(el) => {
            select = el;
          }}
          class="select select--sm"
          aria-label={`Silence alert for ${props.agent.name}`}
          aria-describedby={SILENCE_HELP_ID}
          aria-disabled={saving() ? true : undefined}
          onChange={(e) => {
            // A native `disabled` would drop focus mid-save, so a change made then is put
            // back instead.
            if (saving()) {
              e.currentTarget.value = valueOf(props.agent.silentAfterMinutes);
              return;
            }
            const v = e.currentTarget.value;
            void app.setAgentSilenceAlert(props.agent, v === '' ? null : Number(v));
          }}
        >
          <Show when={custom()}>
            <option value={valueOf(props.agent.silentAfterMinutes)} disabled>
              {labelOf(props.agent.silentAfterMinutes)}
            </option>
          </Show>
          <For each={PRESETS}>
            {([minutes, label]) => <option value={valueOf(minutes)}>{label}</option>}
          </For>
        </select>
      </span>
      <Show when={app.state.agentSilenceFailed[props.agent.id]}>
        <span role="alert" class="t-caption" style="color:var(--red-text)">
          Change not saved. Silence alert is still {labelOf(props.agent.silentAfterMinutes)}. Try
          again.
        </span>
      </Show>
    </>
  );
}
