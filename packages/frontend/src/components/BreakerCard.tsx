import { createSignal, createUniqueId, onMount, Show } from 'solid-js';
import type { BreakerSettings } from '../data/api';
import { useApp } from '../state/context';
import { createLocalFields, FieldNote } from './Field';
import { Notice } from './Notice';
import { StackedLabel } from './StackedLabel';

const SOURCE_LABELS: Record<BreakerSettings['source'], string> = {
  setting: 'saved setting',
  env: 'from PROXY_BREAKER_THRESHOLD',
  default: 'default',
};
const INVALID = 'Enter a whole number from 1 to 100.';

/** The instance-wide circuit breaker trip threshold (add-breaker-threshold-setting). The page
 * mounts it for a self-host admin only. */
export function BreakerCard() {
  const app = useApp();
  const breaker = () => app.state.breaker;
  const headingId = createUniqueId();
  const fieldId = createUniqueId();
  /** What the admin typed; null follows the effective value. */
  const [draft, setDraft] = createSignal<string | null>(null);
  const [resetting, setResetting] = createSignal(false);
  const value = () => draft() ?? String(breaker().status?.threshold ?? '');
  const parsed = (): number | null => {
    const text = value().trim();
    const n = /^\d+$/.test(text) ? Number(text) : 0;
    return n >= 1 && n <= 100 ? n : null;
  };
  const fields = createLocalFields({ [fieldId]: () => (parsed() === null ? INVALID : null) });

  onMount(() => void app.loadBreaker());

  const submit = async (): Promise<void> => {
    if (!fields.submit([fieldId])) return;
    if (await app.setBreakerThreshold(parsed())) setDraft(null);
  };

  const reset = async (): Promise<void> => {
    setResetting(true);
    if (await app.setBreakerThreshold(null)) {
      setDraft(null);
      fields.edit(fieldId);
    }
    setResetting(false);
  };

  const saving = () => breaker().saving && !resetting();

  return (
    <section class="panel card rs-breaker" aria-labelledby={headingId}>
      <h2 id={headingId} class="section-title">
        Circuit breaker
      </h2>
      <p class="t-caption">
        Consecutive failures that pause calls to a provider. Applies to every provider on this
        instance.
      </p>
      <Show when={breaker().loadError}>
        {(error) => (
          <Notice
            tone="failure"
            title="Couldn’t load the breaker threshold"
            action={{
              label: 'Retry',
              busy: breaker().loading,
              busyLabel: 'Retrying…',
              onClick: () => void app.loadBreaker(),
            }}
          >
            {error()}
          </Notice>
        )}
      </Show>
      <Show when={!breaker().status && !breaker().loadError}>
        <p class="t-dense" role="status">
          Loading breaker threshold…
        </p>
      </Show>
      <Show when={breaker().status}>
        {(status) => (
          <form
            novalidate
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <p class="t-dense rs-breaker-effective" role="status">
              Opens after <span class="rs-breaker-figure">{status().threshold}</span> ·{' '}
              {SOURCE_LABELS[status().source]}
            </p>
            <label class="t-label" for={fieldId}>
              Failures before opening
            </label>
            <div class="rs-breaker-row">
              <input
                id={fieldId}
                class="input input--figure"
                type="text"
                inputmode="numeric"
                autocomplete="off"
                value={value()}
                readOnly={breaker().saving}
                aria-invalid={fields.invalid(fieldId)}
                aria-describedby={fields.describedBy(fieldId, true)}
                onInput={(e) => {
                  setDraft(e.currentTarget.value);
                  fields.edit(fieldId);
                }}
                onBlur={() => fields.check(fieldId)}
              />
              <button
                type="submit"
                class="btn-ghost"
                disabled={breaker().saving}
                aria-busy={saving() ? true : undefined}
              >
                <StackedLabel alt={saving()} rest="Save" altLabel="Saving…" />
              </button>
              <Show when={status().source === 'setting'}>
                <button
                  type="button"
                  class="btn-ghost"
                  disabled={breaker().saving}
                  aria-busy={resetting() ? true : undefined}
                  onClick={() => void reset()}
                >
                  <StackedLabel alt={resetting()} rest="Reset" altLabel="Resetting…" />
                </button>
              </Show>
            </div>
            <FieldNote
              for={fieldId}
              error={fields.error(fieldId)}
              help="1 to 100. Other instances apply a change within 30 seconds."
            />
          </form>
        )}
      </Show>
      <Show when={breaker().saveError}>
        {(error) => (
          <Notice tone="failure" title="Couldn’t save the breaker threshold">
            {error()}
          </Notice>
        )}
      </Show>
    </section>
  );
}
