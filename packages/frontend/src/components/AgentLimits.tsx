import { AGENT_LIMIT_MAX, AGENT_LIMIT_MIN } from '@polyrouter/shared';
import { Show, createSignal, createUniqueId } from 'solid-js';
import { useApp } from '../state/context';
import type { Agent } from '../types';
import { createLocalFields, FieldNote } from './Field';
import { StackedLabel } from './StackedLabel';

const INVALID = `Enter a whole number from ${String(AGENT_LIMIT_MIN)} to ${AGENT_LIMIT_MAX.toLocaleString('en-US')}, or leave it empty.`;

/** `undefined` = not a value the field takes; `null` = empty, which is no limit. */
function parseLimit(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return n >= AGENT_LIMIT_MIN && n <= AGENT_LIMIT_MAX ? n : undefined;
}

const shown = (value: number | null): string =>
  value === null ? 'No limit' : value.toLocaleString('en-US');

/** One agent's requests-per-minute and concurrent-requests limits
 * (add-agent-rate-and-concurrency-caps): the stored pair on a line of the agent's block, and an
 * editor that opens in place. Nothing is written optimistically, so the line always shows what
 * is stored. */
export function AgentLimits(props: { agent: Agent }) {
  const app = useApp();
  const panelId = createUniqueId();
  const rateId = createUniqueId();
  const concurrentId = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [rate, setRate] = createSignal('');
  const [concurrent, setConcurrent] = createSignal('');
  const fields = createLocalFields({
    [rateId]: () => (parseLimit(rate()) === undefined ? INVALID : null),
    [concurrentId]: () => (parseLimit(concurrent()) === undefined ? INVALID : null),
  });
  const saving = () => app.state.agentLimitsSaving[props.agent.id] ?? false;
  let trigger: HTMLButtonElement | undefined;

  const show = (): void => {
    setRate(String(props.agent.maxRequestsPerMinute ?? ''));
    setConcurrent(String(props.agent.maxConcurrent ?? ''));
    fields.edit(rateId);
    fields.edit(concurrentId);
    app.clearAgentLimitsFailure(props.agent.id);
    setOpen(true);
  };
  let form: HTMLFormElement | undefined;
  const close = (): void => {
    // Focus returns to the trigger only from inside the editor (or from nowhere, where a
    // disabled Save leaves it): focus the user moved elsewhere during a save stays there.
    const at = document.activeElement;
    const ours = at === null || at === document.body || form?.contains(at) === true;
    setOpen(false);
    if (ours) trigger?.focus();
  };

  const submit = async (): Promise<void> => {
    if (saving() || !fields.submit([rateId, concurrentId])) return;
    const saved = await app.setAgentLimits(props.agent, {
      maxRequestsPerMinute: parseLimit(rate()) ?? null,
      maxConcurrent: parseLimit(concurrent()) ?? null,
    });
    if (saved) close();
  };

  const field = (id: string, label: string, value: () => string, set: (v: string) => void) => (
    <div class="rs-agent-limits-field">
      <label class="field-label" for={id} style="display:block">
        {label}
      </label>
      <input
        id={id}
        class="input input--figure"
        type="text"
        inputmode="numeric"
        autocomplete="off"
        placeholder="No limit"
        aria-label={`${label} for ${props.agent.name}`}
        value={value()}
        readOnly={saving()}
        aria-invalid={fields.invalid(id)}
        aria-describedby={fields.describedBy(id, true)}
        onInput={(e) => {
          set(e.currentTarget.value);
          fields.edit(id);
        }}
        onBlur={() => fields.check(id)}
      />
      <FieldNote for={id} error={fields.error(id)} help="Empty means no limit." />
    </div>
  );

  return (
    <div class="rs-agent-limits">
      <span class="t-caption rs-agent-limits-value">
        Requests per minute: <span class="figure">{shown(props.agent.maxRequestsPerMinute)}</span>
      </span>
      <span class="t-caption rs-agent-limits-value">
        Concurrent requests: <span class="figure">{shown(props.agent.maxConcurrent)}</span>
      </span>
      <button
        ref={(el) => {
          trigger = el;
        }}
        type="button"
        class="btn-ghost rs-agent-limits-action"
        aria-expanded={open()}
        aria-controls={panelId}
        aria-label={`Request limits for ${props.agent.name}`}
        onClick={() => (open() ? close() : show())}
      >
        Request limits
      </button>
      {/* Outside the editor: Cancel or Escape during a save must not hide its failure. */}
      <Show when={app.state.agentLimitsFailed[props.agent.id]}>
        <span role="alert" class="t-caption rs-agent-limits-failed">
          Change not saved. The limits shown above are still in effect. Try again.
        </span>
      </Show>
      <Show when={open()}>
        <form
          ref={(el) => {
            form = el;
          }}
          id={panelId}
          class="rs-agent-limits-form"
          novalidate
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') close();
          }}
        >
          {field(rateId, 'Requests per minute', rate, setRate)}
          {field(concurrentId, 'Concurrent requests', concurrent, setConcurrent)}
          <div class="field-action rs-agent-limits-buttons">
            <button
              type="submit"
              class="btn-ghost"
              disabled={saving()}
              aria-busy={saving() ? true : undefined}
            >
              <StackedLabel alt={saving()} rest="Save limits" altLabel="Saving…" />
            </button>
            <button type="button" class="btn-ghost" onClick={close}>
              Cancel
            </button>
          </div>
        </form>
      </Show>
    </div>
  );
}
