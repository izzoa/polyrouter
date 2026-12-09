import { For } from 'solid-js';
import { fmtTokensCompact } from '../data/figures';
import type { ModelStackChartData } from '../data/modelStack';
import { budgetAxisMoney } from './BudgetChart';
import { Chart } from './Chart';

/**
 * The Overview's cumulative usage by model (add-model-stack-chart design D3, D7, D8, D9): stacked
 * lines with tinted bands, rank 1 at the baseline and `Other` on top, and the text key that makes
 * the colours readable without them.
 *
 * A `figure` named from the card's title (`titleId`, which states the metric, the range and
 * `cumulative`). The plot is `aria-hidden`: it is a canvas, and everything it shows is in the text
 * under it, a caption stating the total and the cut and a key listing every series in rank order,
 * `Other` last, with a decorative swatch, its name and its final value. A model's name is an
 * identifier, so Mono; `Other` is a word, so it is not. A name wraps, never truncates.
 *
 * Draws only what it is handed: the chart's x extent is the window the read was made for, never
 * the clock, so a re-render later in the day leaves the axis where it was. The plot reads the
 * series tokens through `Chart`'s stack mode and spends no indigo, and this component sets no
 * colour of its own: the swatch's is a stylesheet rule keyed on the slot.
 */
export function ModelStackChart(props: { chart: ModelStackChartData; titleId: string }) {
  const tokens = (): boolean => props.chart.metric === 'tokens';
  return (
    <figure class="ms-figure" data-testid="model-stack" aria-labelledby={props.titleId}>
      <div class="ms-plot" aria-hidden="true">
        <Chart
          data={props.chart.data}
          stack={props.chart.stack}
          xExtent={props.chart.xExtent}
          yExtent={props.chart.yExtent}
          yFormat={tokens() ? fmtTokensCompact : budgetAxisMoney}
          {...(props.chart.ySplits === undefined ? {} : { ySplits: props.chart.ySplits })}
        />
      </div>
      <figcaption class="ms-caption t-caption">{props.chart.caption}</figcaption>
      <ul class="ms-key" data-testid="model-stack-key">
        <For each={props.chart.entries}>
          {(entry) => (
            <li class="ms-key-row t-dense">
              <span class="ms-swatch" data-slot={String(entry.slot)} aria-hidden="true" />
              <span class={entry.kind === 'model' ? 'ms-name mono' : 'ms-name'}>
                {entry.kind === 'other' ? entry.label : entry.name}
              </span>
              <span class="ms-value figure">{entry.value}</span>
            </li>
          )}
        </For>
      </ul>
    </figure>
  );
}
