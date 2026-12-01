/**
 * Bridged wait by entry (add-bridge-dashboard D3, D17): completed turns with their percentiles
 * and longest wait, and beneath each the tail the percentiles cannot show. The figures are over
 * the page's own range. Below the shared stack width each row is a record whose every figure
 * sits under its visible label (`styles.css`, "The bridge's surfaces").
 */
import { createMemo, createUniqueId, For, Match, Show, Switch } from 'solid-js';
import {
  WAIT_CAPPED,
  WAIT_COLUMNS,
  WAIT_EMPTY,
  WAIT_ENTRY_LABEL,
  WAIT_FAILED,
  WAIT_LOADING,
  WAIT_TITLE,
  waitCaption,
  waitRowView,
} from '../data/bridgeInsights';
import { createFigureLoad } from '../data/figureLoad';
import { isStale } from '../data/staleness';
import { useApp } from '../state/context';
import { BridgeReadFailed, BridgeStale } from './BridgeFigureState';
import { FigureSkeleton } from './FigureSkeleton';
import { createHeldFailure } from './Notice';

/** One figure of a row. With no figure the slot is empty: not a dash, which means pending, and
 * not a zero, which is a measurement. The label is hidden under a column head and shown in a
 * record. */
function Value(props: { label: string; value: string | null }) {
  return (
    <span class="rs-wait-value">
      <Show when={props.value}>
        {(value) => (
          <>
            <span class="rs-wait-label">{props.label}</span>
            <span class="bridge-figure">{value()}</span>
          </>
        )}
      </Show>
    </span>
  );
}

export function BridgeWaitCard(props: { now: number }) {
  const app = useApp();
  const titleId = createUniqueId();
  let card: HTMLDivElement | undefined;
  const slice = () => app.state.bridgeSummary;
  const firstError = () => (slice().data === null ? slice().error : null);
  const failure = createHeldFailure(firstError, () => slice().loading);
  const figures = createFigureLoad({
    error: firstError,
    loading: () => slice().loading,
    loaded: () => slice().data !== null,
    failureShown: () => failure.message() !== null,
  });
  const rows = createMemo(() => {
    const data = slice().data;
    return data === null ? [] : data.wait.entries.map((e) => waitRowView(e, data.wait.minSamples));
  });
  const stale = () => {
    const at = slice().loadedAt;
    return at !== null && isStale(at, slice().error, props.now) ? at : null;
  };

  return (
    <div
      ref={(el) => {
        card = el;
      }}
      class="panel card rs-bridge-surface"
      role="group"
      aria-labelledby={titleId}
      aria-busy={figures() === 'loading' ? true : undefined}
      tabindex="-1"
      data-testid="bridge-wait"
    >
      <div class="rs-bridge-head">
        <div class="t-section" id={titleId}>
          {WAIT_TITLE}
        </div>
        <span class="t-caption" style="color:var(--text3)">
          {slice().range}
        </span>
      </div>
      <Switch>
        <Match when={figures() === 'loading'}>
          <div class="rs-bridge-stack">
            <FigureSkeleton what={WAIT_LOADING} size="line" />
            <FigureSkeleton what={WAIT_LOADING} size="line" />
          </div>
        </Match>
        <Match when={figures() === 'failed'}>
          <BridgeReadFailed
            text={WAIT_FAILED}
            onRetry={() => {
              failure.release();
              void app.loadBridgeSummary(slice().range);
              queueMicrotask(() => card?.focus());
            }}
          />
        </Match>
        <Match when={figures() === 'ready'}>
          <Show when={stale()}>
            {(at) => (
              <BridgeStale
                loadedAt={at()}
                loading={slice().loading}
                onRetry={() => void app.loadBridgeSummary(slice().range)}
                surface={() => card}
              />
            )}
          </Show>
          <Show
            when={rows().length > 0}
            fallback={
              <div class="t-body" style="color:var(--text2)">
                {WAIT_EMPTY}
              </div>
            }
          >
            <div class="rs-wait-grid">
              {/* The visual column head. Each figure carries its own label for a reader. */}
              <div class="rs-wait-head" aria-hidden="true">
                <span>{WAIT_ENTRY_LABEL}</span>
                <For each={Object.values(WAIT_COLUMNS)}>{(column) => <span>{column}</span>}</For>
              </div>
              <For each={rows()}>
                {(row) => (
                  <div class="rs-wait-row" data-testid="bridge-wait-row">
                    <span class="rs-wait-entry" title={row.name}>
                      <span class="cell-id" style="color:var(--text)">
                        {row.label}
                      </span>
                      <span class="cell-id t-caption" style="color:var(--text3)">
                        {row.detail}
                      </span>
                    </span>
                    <Value label={WAIT_COLUMNS.turns} value={row.turns} />
                    <Value label={WAIT_COLUMNS.p50} value={row.p50} />
                    <Value label={WAIT_COLUMNS.p90} value={row.p90} />
                    <Value label={WAIT_COLUMNS.longest} value={row.longest} />
                    <span class="rs-wait-tail t-caption" style="color:var(--text3)">
                      <Show when={row.tooFew}>{(words) => <span>{words()}</span>}</Show>
                      <span>{row.tail}</span>
                    </span>
                  </div>
                )}
              </For>
            </div>
            <Show when={slice().data?.wait.truncated}>
              <div class="t-caption" style="color:var(--text3)">
                {WAIT_CAPPED}
              </div>
            </Show>
            <div class="t-caption" style="color:var(--text3)">
              {waitCaption(slice().range)}
            </div>
          </Show>
        </Match>
      </Switch>
    </div>
  );
}
