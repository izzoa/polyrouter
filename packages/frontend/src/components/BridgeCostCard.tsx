/**
 * Recorded bridged cost beside a labelled synchronous estimate, and apart from them the spend on
 * answers no agent received (add-bridge-dashboard D6, D7, D17). The card draws two figures and
 * computes nothing from the pair: no gap between them, no share, no direction and no status
 * colour. No reserved amount enters it.
 */
import { createMemo, createUniqueId, For, Match, Show, Switch } from 'solid-js';
import {
  COST_FAILED,
  COST_LOADING,
  COST_TITLE,
  economicsView,
  UNDELIVERED_TITLE,
  undeliveredView,
  type EconomicsFigure,
} from '../data/bridgeInsights';
import { createFigureLoad } from '../data/figureLoad';
import { isStale } from '../data/staleness';
import { useApp } from '../state/context';
import { BridgeReadFailed, BridgeStale } from './BridgeFigureState';
import { FigureSkeleton } from './FigureSkeleton';
import { FigureText } from './FigureText';
import { createHeldFailure } from './Notice';

/** One of the two figures under its own label. */
function Figure(props: { figure: EconomicsFigure; testid: string }) {
  return (
    <div class="rs-cost-line">
      <dt class="t-label" style="color:var(--text2)">
        {props.figure.label}
      </dt>
      <dd class="bridge-figure" data-testid={props.testid}>
        <FigureText parts={props.figure.parts} />
      </dd>
    </div>
  );
}

export function BridgeCostCard(props: { now: number }) {
  const app = useApp();
  const titleId = createUniqueId();
  const undeliveredId = createUniqueId();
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
  const view = createMemo(() => {
    const data = slice().data;
    return data === null
      ? null
      : {
          cost: economicsView(data.economics),
          undelivered: undeliveredView(data.undelivered),
        };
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
      data-testid="bridge-cost"
    >
      <div class="rs-bridge-head">
        <div class="t-section" id={titleId}>
          {COST_TITLE}
        </div>
        <span class="t-caption" style="color:var(--text3)">
          {slice().range}
        </span>
      </div>
      <Switch>
        <Match when={figures() === 'loading'}>
          <div class="rs-bridge-stack">
            <FigureSkeleton what={COST_LOADING} size="line" />
            <FigureSkeleton what={COST_LOADING} size="line" />
          </div>
        </Match>
        <Match when={figures() === 'failed'}>
          <BridgeReadFailed
            text={COST_FAILED}
            onRetry={() => {
              failure.release();
              void app.loadBridgeSummary(slice().range);
              queueMicrotask(() => card?.focus());
            }}
          />
        </Match>
        <Match when={figures() === 'ready' && view()}>
          {(summary) => (
            <>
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
              <div class="rs-bridge-stack">
                <Show when={summary().cost.empty ?? summary().cost.noneCompared}>
                  {(words) => (
                    <div class="t-body" style="color:var(--text2)">
                      {words()}
                    </div>
                  )}
                </Show>
                <Show when={summary().cost.figures}>
                  {(pair) => (
                    <dl class="rs-cost-figures">
                      <Figure figure={pair().paid} testid="bridge-cost-paid" />
                      <Figure figure={pair().estimate} testid="bridge-cost-estimate" />
                    </dl>
                  )}
                </Show>
                <Show when={summary().cost.compared || summary().cost.notCompared}>
                  <div class="t-dense" style="color:var(--text2)">
                    {[summary().cost.compared, summary().cost.notCompared?.count]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </Show>
                <Show when={summary().cost.notCompared}>
                  {(left) => (
                    <ul class="rs-cost-list t-caption" style="color:var(--text3)">
                      <For each={left().reasons}>{(reason) => <li>{reason}</li>}</For>
                    </ul>
                  )}
                </Show>
                <Show when={summary().cost.estimatedRates}>
                  {(words) => (
                    <div class="t-caption" style="color:var(--text3)">
                      {words()}
                    </div>
                  )}
                </Show>
                <Show when={summary().cost.caption}>
                  {(words) => (
                    <div class="t-caption" style="color:var(--text3)">
                      {words()}
                    </div>
                  )}
                </Show>
              </div>
              {/* Apart from the comparison, under its own heading: neither amount below is
                  added to a figure above or taken from it. */}
              <div class="rs-cost-undelivered" role="group" aria-labelledby={undeliveredId}>
                <div class="t-section" id={undeliveredId}>
                  {UNDELIVERED_TITLE}
                </div>
                <Show
                  when={summary().undelivered.none === null}
                  fallback={
                    <div class="t-body" style="color:var(--text2)">
                      {summary().undelivered.none}
                    </div>
                  }
                >
                  <ul class="rs-cost-list">
                    <For each={summary().undelivered.lines}>
                      {(line) => (
                        <li class="rs-cost-line" data-testid="bridge-undelivered-line">
                          <span class="t-dense" style="color:var(--text2)">
                            {line.label}
                          </span>{' '}
                          <span class="rs-cost-amounts">
                            <span class="figure t-dense" style="color:var(--text3)">
                              {line.jobs}
                            </span>{' '}
                            <span class="bridge-figure">{line.amount}</span>
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>
            </>
          )}
        </Match>
      </Switch>
    </div>
  );
}
