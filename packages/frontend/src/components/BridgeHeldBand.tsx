/**
 * What the batch bridge holds right now (add-bridge-dashboard D2, D16, D17): a band over the
 * Batches table, read from the held read alone. A job the bridge no longer holds stays a row of
 * the table and is not counted here. Nothing in it is spend: the one amount is a reservation.
 */
import { createMemo, createSignal, createUniqueId, Index, Match, Show, Switch } from 'solid-js';
import {
  HELD_EMPTY,
  HELD_ENTRIES_SHOWN,
  HELD_FAILED,
  HELD_FEWER,
  HELD_LOADING,
  HELD_TITLE,
  heldBandView,
  readAtText,
} from '../data/bridgeInsights';
import { createFigureLoad } from '../data/figureLoad';
import { isStale } from '../data/staleness';
import { useApp } from '../state/context';
import { BridgeReadFailed, BridgeStale } from './BridgeFigureState';
import { FigureSkeleton } from './FigureSkeleton';
import { createHeldFailure } from './Notice';

export function BridgeHeldBand(props: { now: number }) {
  const app = useApp();
  const titleId = createUniqueId();
  /** Retry's landing spot: the band stays through the failure and the retry. */
  let band: HTMLDivElement | undefined;
  const slice = () => app.state.bridgeHeld;
  /** The error of a read that left nothing to show. A failed refresh keeps its figures. */
  const firstError = () => (slice().data === null ? slice().error : null);
  const failure = createHeldFailure(firstError, () => slice().loading);
  const figures = createFigureLoad({
    error: firstError,
    loading: () => slice().loading,
    loaded: () => slice().data !== null,
    failureShown: () => failure.message() !== null,
  });
  const view = createMemo(() => {
    const data = slice().data;
    return data === null ? null : heldBandView(data, props.now);
  });
  /** When the figures held were read, and whether that is old news. */
  const readAt = () => (figures() === 'ready' ? slice().loadedAt : null);
  const stale = () => {
    const at = readAt();
    return at !== null && isStale(at, slice().error, props.now) ? at : null;
  };
  const [showAll, setShowAll] = createSignal(false);

  return (
    <div
      ref={(el) => {
        band = el;
      }}
      class="panel card rs-bridge-surface"
      role="group"
      aria-labelledby={titleId}
      aria-busy={figures() === 'loading' ? true : undefined}
      tabindex="-1"
      data-testid="bridge-held"
    >
      <div class="rs-bridge-head">
        <div class="t-section" id={titleId}>
          {HELD_TITLE}
        </div>
        {/* One time per band: the stale line below states it once the figures have aged. */}
        <Show when={stale() === null && readAt()}>
          {(at) => (
            <span class="t-caption" style="color:var(--text3)">
              {readAtText(at())}
            </span>
          )}
        </Show>
      </div>
      <Switch>
        <Match when={figures() === 'loading'}>
          <div class="rs-bridge-stack">
            <FigureSkeleton what={HELD_LOADING} size="line" />
            <FigureSkeleton what={HELD_LOADING} size="short" />
          </div>
        </Match>
        <Match when={figures() === 'failed'}>
          <BridgeReadFailed
            text={HELD_FAILED}
            onRetry={() => {
              failure.release();
              void app.loadBridgeHeld();
              queueMicrotask(() => band?.focus());
            }}
          />
        </Match>
        <Match when={figures() === 'ready' && view()}>
          {(held) => (
            <>
              <Show when={stale()}>
                {(at) => (
                  <BridgeStale
                    loadedAt={at()}
                    loading={slice().loading}
                    onRetry={() => void app.loadBridgeHeld()}
                    surface={() => band}
                  />
                )}
              </Show>
              <Show
                when={!held().empty}
                fallback={
                  <div role="status" class="t-body" style="color:var(--text2)">
                    {HELD_EMPTY}
                  </div>
                }
              >
                <div class="t-body">{held().counts.join(' · ')}</div>
                <div class="rs-bridge-stack">
                  {/* A ceiling, not a charge: Ink 2 above its fixed label, never a cost. */}
                  <Show when={held().reserved}>
                    {(reserved) => (
                      <div class="rs-bridge-reserved">
                        <span class="figure t-body" style="color:var(--text2)">
                          {reserved().amount}
                        </span>
                        <span class="t-caption" style="color:var(--text3)">
                          {reserved().label}
                        </span>
                      </div>
                    )}
                  </Show>
                  <Show when={held().unbounded}>
                    {(unbounded) => (
                      <div class="t-caption" style="color:var(--text3)">
                        {unbounded()}
                      </div>
                    )}
                  </Show>
                </div>
                <Show when={held().entries.length > 0}>
                  {/* By position, so the clock redraws a line's age in place. */}
                  <ul class="rs-bridge-entries">
                    <Index
                      each={
                        showAll() ? held().entries : held().entries.slice(0, HELD_ENTRIES_SHOWN)
                      }
                    >
                      {(entry) => (
                        <li class="rs-bridge-entry">
                          <span class="cell-id rs-bridge-entry-name" title={entry().name}>
                            {entry().name}
                          </span>{' '}
                          <span class="figure" style="color:var(--text2)">
                            {[...entry().counts, ...(entry().oldest ? [entry().oldest] : [])].join(
                              ' · ',
                            )}
                          </span>
                        </li>
                      )}
                    </Index>
                  </ul>
                </Show>
                <Show when={held().showAll}>
                  {(label) => (
                    <button
                      type="button"
                      class="btn-ghost rs-bridge-more"
                      aria-expanded={showAll()}
                      onClick={() => setShowAll((v) => !v)}
                    >
                      {showAll() ? HELD_FEWER : label()}
                    </button>
                  )}
                </Show>
                <Show when={held().more}>
                  {(more) => (
                    <div class="t-caption" style="color:var(--text3)">
                      {more()}
                    </div>
                  )}
                </Show>
              </Show>
            </>
          )}
        </Match>
      </Switch>
    </div>
  );
}
