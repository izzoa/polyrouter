import { CLIENT_VERSION_PINS } from '@polyrouter/shared';
import { createSignal, createUniqueId, For, onMount, Show } from 'solid-js';
import { useApp } from '../state/context';
import { ConsentConfirm } from './ConsentConfirm';
import { Notice } from './Notice';
import { Toggle } from './Toggle';

const PIN_LABELS = { codex: 'ChatGPT catalog (Codex)', 'claude-code': 'Claude Code' };
const SOURCE_LABELS = { bundled: 'Bundled', override: 'Override', resolved: 'Resolved' };
const resolutionTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

export function ClientVersionsCard() {
  const app = useApp();
  const versions = () => app.state.clientVersions;
  const [consenting, setConsenting] = createSignal(false);
  const headingId = createUniqueId();
  const modeId = createUniqueId();
  let card: HTMLElement | undefined;

  onMount(() => void app.loadClientVersions());

  const enableLatest = async (): Promise<void> => {
    if (await app.setClientVersionMode('latest')) setConsenting(false);
  };

  return (
    <section
      ref={(el) => {
        card = el;
      }}
      class="panel card rs-client-versions"
      aria-labelledby={headingId}
    >
      <h2 id={headingId} class="section-title">
        Client versions
      </h2>
      <Show when={versions().loadError}>
        {(error) => (
          <Notice
            tone="failure"
            title="Couldn’t load client versions"
            action={{
              label: 'Retry',
              busy: versions().loading,
              busyLabel: 'Retrying…',
              onClick: () => void app.loadClientVersions(),
            }}
          >
            {error()}
          </Notice>
        )}
      </Show>
      <Show when={!versions().status && !versions().loadError}>
        <p class="t-dense" role="status">
          Loading client versions…
        </p>
      </Show>
      <Show when={versions().status}>
        {(status) => (
          <>
            <div class="rs-client-version-row">
              <div id={modeId}>
                <div class="t-dense">Resolve latest releases</div>
                <p class="t-caption">
                  {status().mode === 'latest' ? 'Latest mode' : 'Pinned mode'}
                </p>
                <Show when={status().disabledReason}>
                  {(reason) => (
                    <p class="t-caption">
                      {reason() === 'MODE=cloud'
                        ? 'Version resolution is unavailable in cloud mode.'
                        : 'An operator setting disables version resolution.'}
                    </p>
                  )}
                </Show>
              </div>
              <Toggle
                size="md"
                label="Resolve latest client versions"
                describedBy={modeId}
                on={status().mode === 'latest'}
                unavailable={status().hardOff}
                locked={versions().saving || versions().loading}
                onToggle={() => {
                  if (status().mode === 'pinned') setConsenting(true);
                  else void app.setClientVersionMode('pinned');
                }}
              />
            </div>
            <dl class="rs-client-version-pins">
              <For each={CLIENT_VERSION_PINS}>
                {(pin) => {
                  const details = () => status().pins[pin];
                  return (
                    <div class="rs-client-version-row">
                      <dt class="t-dense">{PIN_LABELS[pin]}</dt>
                      <dd class="t-dense">
                        <span class="mono">{details().version}</span> ·{' '}
                        {SOURCE_LABELS[details().source]}
                        <div class="t-caption">
                          Last resolved{' '}
                          <Show when={details().lastResolvedAt} fallback="Never">
                            {(value) => (
                              <time datetime={value()}>
                                {resolutionTime.format(new Date(value()))}
                              </time>
                            )}
                          </Show>
                        </div>
                      </dd>
                    </div>
                  );
                }}
              </For>
            </dl>
          </>
        )}
      </Show>
      <Show when={!consenting() && versions().saveError}>
        <Notice tone="failure" title="Couldn’t change client version mode">
          {versions().saveError}
        </Notice>
      </Show>
      <Show when={consenting()}>
        <ConsentConfirm
          title="Enable latest client versions?"
          body="This instance will contact the npm registry about once a day. The registry can see this instance’s IP address. No other instance data is sent."
          commitLabel="Enable latest"
          busyLabel="Enabling…"
          busy={versions().saving}
          failure={versions().saveError}
          restoreTo={() => card?.querySelector<HTMLElement>('[role="switch"]') ?? null}
          onCancel={() => setConsenting(false)}
          onConfirm={() => void enableLatest()}
        />
      </Show>
    </section>
  );
}
