import { For, Show, type JSX } from 'solid-js';
import { useInspectorSurface } from '../a11y';
import { elapsedText, PHASE_WORDS, phaseOf, type ProviderShare } from '../data/live';
import { fmtDateTime } from '../data/catalog';
import { useApp } from '../state/context';
import { Icon } from './Icon';

/** Everything the panel states about a request, captured by id so the panel keeps showing it
 * after the row leaves the timeline or the window (identity-scoped snapshot, spec "A running
 * request opens a small panel"). Deliberately NO cost, token or route-trace field: none exists
 * until the request settles. */
export interface LivePanelInfo {
  id: string;
  agent: string;
  model: string;
  provider: string;
  tier: string | null;
  layer: string;
  start: number;
  end: number | null;
  stream: boolean;
  firstTokenAt: number | null;
  outcome: 'running' | 'settling' | 'completed' | 'failed' | 'cancelled';
  /** The durable row is loaded, so the Request Inspector can open it. */
  inspectable: boolean;
}

export const LIVE_PANEL_LABEL = 'Live request';

const outcomeWord = (i: LivePanelInfo): string => {
  switch (i.outcome) {
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'settling':
      return 'Finishing';
    default:
      return PHASE_WORDS[phaseOf({ stream: i.stream, firstTokenAt: i.firstTokenAt })];
  }
};

/** The Live page's request panel (add-live-concurrency-view). One element in every presentation,
 * its kind following the viewport exactly as the Request Inspector's does: docked beside the page
 * at the dock viewport (non-modal, a named `complementary` landmark, no scrim), otherwise the
 * shared drawer — a dialog with a scrim, which the stylesheet turns into the bottom sheet under
 * `narrow`. */
/** The few moments the page itself knows, in order, as offsets from the start: nothing is
 * invented, so a request that has no first token yet has no such line. */
function eventsOf(i: LivePanelInfo, now: number): { at: string; text: string }[] {
  const at = (t: number): string => `+${((t - i.start) / 1000).toFixed(2)}s`;
  const out = [
    {
      at: at(i.start),
      text: `Admitted · decided by ${i.layer}${i.tier === null ? '' : ` (${i.tier})`}`,
    },
    { at: at(i.start), text: `Labelled ${i.model} · ${i.provider}` },
  ];
  if (i.stream && i.firstTokenAt !== null)
    out.push({ at: at(i.firstTokenAt), text: 'First token · model committed' });
  if (i.end === null) out.push({ at: at(now), text: 'Now' });
  else
    out.push({
      at: at(i.end),
      text: i.outcome === 'failed' ? 'Failed' : i.outcome === 'cancelled' ? 'Cancelled' : 'Settled',
    });
  return out;
}

export function LivePanel(props: {
  info: LivePanelInfo | null;
  docked: boolean;
  now: number;
  split: readonly ProviderShare[];
  longest: readonly { id: string; label: string; startedAt: number }[];
  onClose: () => void;
  onPick: (id: string) => void;
  onInspect: (id: string) => void;
  restoreTo: () => HTMLElement | null | undefined;
}): JSX.Element {
  const app = useApp();
  // The inspector's own surface helper: one element and one registration in every presentation,
  // its kind (and with it the role, `aria-modal`, the scrim and the registry's kind) following
  // `docked`, so the attributes and the layer registration cannot come apart.
  const surface = useInspectorSurface(app, {
    docked: () => props.docked,
    onDismiss: () => props.onClose(),
    restoreTo: props.restoreTo,
  });
  const z = surface.z;
  const modal = surface.modal;
  const elapsed = (i: LivePanelInfo): string => elapsedText((i.end ?? props.now) - i.start);
  return (
    <>
      <Show when={modal()}>
        {/* eslint-disable-next-line a11y-guard/no-noninteractive-click -- pointer-only backdrop redundancy; Escape is the keyboard path */}
        <div
          class="overlay"
          style={{ 'z-index': String(z().backdrop) }}
          onClick={() => props.onClose()}
        />
      </Show>
      <div
        class={modal() ? 'drawer' : 'drawer rs-inspector-docked'}
        style={{ 'z-index': String(z().surface) }}
        id="live-panel"
        {...surface.props}
        aria-label={LIVE_PANEL_LABEL}
      >
        <div class="drawer-head rs-inspector-head">
          <div>
            <div class="t-title">
              {props.info === null ? (
                'In flight'
              ) : (
                <>
                  Request <span class="mono rs-live-head-id">{props.info.id}</span>
                </>
              )}
            </div>
          </div>
          <div class="rs-inspector-actions">
            <Show when={props.info !== null}>
              <button
                type="button"
                class="btn-ghost"
                aria-label="Close request panel"
                onClick={() => props.onClose()}
              >
                Close
              </button>
            </Show>
            <Show when={props.info === null && modal()}>
              <button
                type="button"
                class="drawer-close"
                aria-label="Close request panel"
                onClick={() => props.onClose()}
              >
                <Icon name="close" size={13} />
              </button>
            </Show>
          </div>
        </div>
        <div class="drawer-body">
          <Show
            when={props.info}
            fallback={
              <>
                <section aria-labelledby="live-split">
                  <h2 class="t-overline" id="live-split" style="color:var(--text3)">
                    In flight by provider
                  </h2>
                  <Show
                    when={props.split.length > 0}
                    fallback={<p class="t-body">Nothing in flight</p>}
                  >
                    <ul style="list-style:none;margin:8px 0 0;padding:0">
                      <For each={props.split}>
                        {(s) => (
                          <li class="t-body" style="display:flex;gap:12px">
                            <span class="figure">{s.count}</span>
                            <span>{s.provider}</span>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </section>
                <section aria-labelledby="live-longest">
                  <h2 class="t-overline" id="live-longest" style="color:var(--text3)">
                    Longest running
                  </h2>
                  <Show
                    when={props.longest.length > 0}
                    fallback={<p class="t-body">Nothing running</p>}
                  >
                    <ul style="list-style:none;margin:8px 0 0;padding:0">
                      <For each={props.longest}>
                        {(r) => (
                          <li>
                            <button
                              type="button"
                              class="btn-ghost rs-live-pick"
                              onClick={() => props.onPick(r.id)}
                            >
                              <span class="figure">{elapsedText(props.now - r.startedAt)}</span>{' '}
                              {r.label}
                            </button>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </section>
              </>
            }
          >
            {(info) => (
              <>
                <div class="rs-live-status t-title">
                  <span
                    class={info().end === null ? 'rs-live-dot' : 'rs-live-dot rs-live-dot-still'}
                    data-outcome={info().outcome}
                    aria-hidden="true"
                  />
                  <span data-testid="live-phase" role="status">
                    {outcomeWord(info())}
                  </span>
                  <span class="figure rs-live-status-elapsed t-body">{elapsed(info())}</span>
                </div>
                <dl class="rs-live-kv t-body">
                  <dt>Agent</dt>
                  <dd>{info().agent}</dd>
                  <dt>Model</dt>
                  <dd>{info().model}</dd>
                  <dt>Provider</dt>
                  <dd>{info().provider}</dd>
                  <dt>Tier</dt>
                  <dd>{info().tier ?? 'none'}</dd>
                  <dt>Decided by</dt>
                  <dd>{info().layer}</dd>
                  <dt>Started</dt>
                  <dd class="figure">{fmtDateTime(info().start)}</dd>
                  <dt>{info().end === null ? 'Elapsed' : 'Took'}</dt>
                  <dd class="figure">{elapsed(info())}</dd>
                  <Show when={info().stream}>
                    <dt>First token</dt>
                    <dd class="figure">
                      {info().firstTokenAt === null
                        ? 'not yet'
                        : elapsedText(info().firstTokenAt! - info().start)}
                    </dd>
                  </Show>
                  <dt>Cost</dt>
                  <dd>
                    {info().outcome === 'running' || info().outcome === 'settling'
                      ? 'Priced when it settles'
                      : 'See the Request Inspector'}
                  </dd>
                </dl>
                <section aria-labelledby="live-known">
                  <h2 class="t-section" id="live-known">
                    What is known so far
                  </h2>
                  <ol class="rs-live-events t-caption" data-testid="live-events">
                    <For each={eventsOf(info(), props.now)}>
                      {(e) => (
                        <li>
                          <span class="figure rs-live-event-at">{e.at}</span>
                          <span>{e.text}</span>
                        </li>
                      )}
                    </For>
                  </ol>
                  <p class="t-caption" style="color:var(--text3)">
                    Cost, tokens and the full route trace appear in the Request Inspector once the
                    request settles.
                  </p>
                </section>
                <Show when={info().outcome !== 'running' && info().outcome !== 'settling'}>
                  <Show
                    when={info().inspectable}
                    fallback={<p class="t-caption">Loading the recorded request…</p>}
                  >
                    <button
                      type="button"
                      class="btn-ghost"
                      onClick={() => props.onInspect(info().id)}
                    >
                      Open in Request Inspector
                    </button>
                  </Show>
                </Show>
              </>
            )}
          </Show>
        </div>
      </div>
    </>
  );
}
