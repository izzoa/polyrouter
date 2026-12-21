import {
  createComputed,
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
  type JSX,
} from 'solid-js';
import { Chart } from '../components/Chart';
import { FigureSkeleton } from '../components/FigureSkeleton';
import { LivePanel, type LivePanelInfo } from '../components/LivePanel';
import { Notice } from '../components/Notice';
import { ReadoutStrip, type ReadoutCell } from '../components/ReadoutStrip';
import { Segmented } from '../components/Segmented';
import type { InflightDisplayRow } from '../data/inflight';
import { inflightCadenceMs } from '../data/inflight';
import {
  barIds,
  barText,
  buildLiveModel,
  elapsedText,
  inflightFigure,
  legendOf,
  LIVE_GROUPING_NOUN,
  LIVE_LANE_MAX,
  LIVE_WINDOWS,
  liveFigures,
  longestRunning,
  newArrivals,
  phaseOf,
  providerSplit,
  revealAll,
  revealControls,
  revealFewer,
  revealMore,
  settledRecent,
  stepAlt,
  stepSeries,
  type LaneMemory,
  type LiveBar,
  type LiveGrouping,
  type LiveModel,
  type LiveRow,
  type SeriesMemory,
} from '../data/live';
import { costText, requestCostState } from '../data/figures';
import { createPoller } from '../data/poller';
import { useApp } from '../state/context';

/** The shared left offset (px): the chart's y axis and every row's lanes. Mirrors the stylesheet's
 * `--live-gutter`, which the chart's `yAxisSize` must equal for the two to share a time axis. */
const GUTTER_PX = 32;
/** In the rail layout the y axis is hidden and the plot starts this far in, as the lanes do. */
const RAIL_INSET_PX = 16;
/** The board is wide enough for a left rail (name and counts) beside the lanes. */
const RAIL_MIN_BOARD_PX = 640;
/** The plot's right inset, equal to `--live-pad-end`, so `now` is the same x on the chart and the rows. */
const PLOT_PAD_RIGHT_PX = 8;
/** The rail layout insets the plot's right end the same as its left, so `now` is not clipped. */
const RAIL_PAD_RIGHT_PX = 16;
/** The model recomputes at most this often (spec: once per frame or 250ms, whichever is longer). */
const TICK_MS = 250;
/** The count's live region announces at most once per second. */
const ANNOUNCE_MS = 1000;

const GROUPINGS: readonly { id: LiveGrouping; label: string }[] = [
  { id: 'agent', label: 'Agent' },
  { id: 'provider', label: 'Provider' },
  { id: 'model', label: 'Model' },
];
const WINDOW_OPTIONS = LIVE_WINDOWS.map((ms) => ({
  id: String(ms / 1000),
  label: ms < 120_000 ? `${String(ms / 1000)} s` : `${String(ms / 60_000)} min`,
}));

const SERIES_ATTR = ['1', '2', '3', 'other'] as const;

/** A bar's word: the phase while running, the outcome once settled (never colour alone). */
function barWord(b: LiveBar): string {
  switch (b.outcome) {
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'completed':
      return 'Completed';
    case 'settling':
      return 'Finishing';
    default: {
      const p = phaseOf({ stream: b.stream, firstTokenAt: b.firstTokenAt });
      return p === 'waiting' ? 'Waiting' : p === 'streaming' ? 'Streaming' : 'Running';
    }
  }
}

function createThrottled<T>(source: () => T, ms: number): () => T {
  const [value, setValue] = createSignal<T>(untrack(source));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = 0;
  createEffect(() => {
    const next = source();
    const wait = Math.max(0, last + ms - Date.now());
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      last = Date.now();
      setValue(() => next);
    }, wait);
  });
  onCleanup(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
  return value;
}

export function Live(props: { live: boolean }): JSX.Element {
  const app = useApp();
  const { state } = app;

  // One shared clock for every elapsed time and bar end (spec: "tick from one shared clock").
  const [now, setNow] = createSignal(Date.now());
  onMount(() => {
    const t = setInterval(() => setNow(Date.now()), TICK_MS);
    onCleanup(() => clearInterval(t));
  });

  // The in-flight read is the Overview's own poll, reused: the stream is the continuous driver
  // while it is healthy, and the poll resumes the moment it is not. No new loop.
  createPoller({
    fn: () => app.loadInflight(),
    intervalMs: () => inflightCadenceMs(state.inflightRows.length),
    enabled: () => props.live && state.streamHealth !== 'live',
  });
  // The settled bars: one read on arrival and on a window change; afterwards the store re-reads
  // when a settle is observed (event-driven), so this adds no poll loop.
  onMount(() => void app.loadLiveRows());
  createEffect(
    on(
      () => state.liveWindowMs,
      () => void app.loadLiveRows(),
      { defer: true },
    ),
  );

  const lanes: LaneMemory = new Map();
  const series: SeriesMemory = new Map();
  const agentNames = createMemo(() => new Map(state.agents.map((a) => [a.id, a.name])));
  const agentName = (id: string): string | undefined => agentNames().get(id);

  const build = (at: number): LiveModel =>
    buildLiveModel({
      inflight: state.inflightRows,
      durable: state.liveRows,
      agentName,
      now: at,
      windowMs: state.liveWindowMs,
      grouping: state.liveGrouping,
      revealed: state.liveRevealed,
      lanes,
      series,
    });
  const liveModel = createMemo(() => build(now()));

  // --- freeze: the view model holds still, the data and the figures do not -------------------
  const [paused, setPaused] = createSignal(false);
  const [hovered, setHovered] = createSignal(false);
  const [focused, setFocused] = createSignal(false);
  const frozen = (): boolean => paused() || hovered() || focused();
  const [held, setHeld] = createSignal<{ model: LiveModel; at: number } | null>(null);
  createComputed(() => {
    if (frozen()) {
      if (untrack(held) === null) setHeld({ model: untrack(liveModel), at: untrack(now) });
    } else if (untrack(held) !== null) {
      setHeld(null);
    }
  });
  const shown = (): { model: LiveModel; at: number } => {
    const h = held();
    return h !== null ? h : { model: liveModel(), at: now() };
  };
  const model = (): LiveModel => shown().model;
  const arrivals = createMemo(() => {
    const h = held();
    return h === null ? 0 : newArrivals(barIds(h.model), state.inflightRows);
  });

  // --- figures: always live, never from the held model ---------------------------------------
  const figures = createMemo(() =>
    liveFigures(state.inflightRows, liveModel().all, now(), state.liveWindowMs),
  );
  const figure = createMemo(() => inflightFigure(figures().inflight, state.inflightMeta));
  const loading = (): boolean => state.inflightMeta === null;
  const degraded = (): boolean => state.inflightMeta?.available === false;

  const focalSub = (): string => {
    const f = figures();
    if (degraded()) return 'Live data is unavailable';
    if (!figure().exact) return state.inflightMeta?.total != null ? 'about, not exact' : 'at least';
    if (f.inflight === 0) return 'Nothing in flight';
    const parts: string[] = [];
    if (f.buffered > 0) parts.push(`${String(f.buffered)} buffered, running`);
    return parts.join(' · ');
  };
  const cells = (): ReadoutCell[] => {
    const f = figures();
    const n = (v: number): JSX.Element =>
      degraded() ? <>–</> : <span class="figure">{String(v)}</span>;
    return [
      { id: 'waiting', label: 'Waiting', figure: n(f.waiting), sub: 'no first token yet' },
      { id: 'streaming', label: 'Streaming', figure: n(f.streaming), sub: 'first token received' },
      { id: 'slow', label: 'Slow', figure: n(f.slow), sub: 'running over 15 s' },
      {
        id: 'peak',
        label: 'Peak',
        figure: n(f.peak),
        sub: `last ${String(state.liveWindowMs / 1000)} s`,
      },
    ];
  };

  // --- the step chart ------------------------------------------------------------------------
  // The chart follows the held view model and held time, so hovering the rows stops it with them;
  // the focal figure (above) stays live. Its current and peak counts come from the same held series,
  // so the y axis, the peak caption and the text alternative never disagree with what is drawn.
  const chartSeries = createMemo(() => {
    const h = shown();
    return stepSeries(h.model.all, h.at, state.liveWindowMs);
  });
  const chartData = createMemo((): [number[], ...(number | null)[][]] => {
    const pts = chartSeries();
    return [pts.map((p) => p.t / 1000), pts.map((p) => p.n)];
  });
  const chartNow = (): number => chartSeries().at(-1)?.n ?? 0;
  const chartPeak = (): number => Math.max(0, ...chartSeries().map((p) => p.n));
  const chartExtent = (): [number, number] => [
    (shown().at - state.liveWindowMs) / 1000,
    shown().at / 1000,
  ];
  const xSplits = (): number[] => {
    const [from, to] = chartExtent();
    const step = TICK_STEP_S[state.liveWindowMs / 1000] ?? state.liveWindowMs / 4000;
    const out: number[] = [];
    for (let t = to; t >= from - 0.001; t -= step) out.unshift(t);
    return out;
  };
  const xLabel = (t: number): string => {
    const s = Math.round(chartExtent()[1] - t);
    return s <= 0 ? 'now' : `\u2212${relWord(s)}`;
  };

  // --- the reveal ----------------------------------------------------------------------------
  const controls = createMemo(() => revealControls(model(), state.liveGrouping));
  const announced = createThrottled(() => controls().count, ANNOUNCE_MS);

  // --- selection and the panel ----------------------------------------------------------------
  const [selId, setSelId] = createSignal<string | null>(null);
  let lastInfo: LivePanelInfo | null = null;
  const info = createMemo((): LivePanelInfo | null => {
    const id = selId();
    if (id === null) {
      lastInfo = null;
      return null;
    }
    const durable = state.liveRows.find((r) => r.id === id);
    const running = state.inflightRows.find((r) => r.id === id);
    const bar = liveModel().all.find((b) => b.id === id);
    if (bar === undefined && running === undefined && durable === undefined) return lastInfo;
    const b = bar ?? (lastInfo === null ? undefined : lastInfo);
    const out: LivePanelInfo = {
      id,
      agent:
        bar === undefined
          ? (lastInfo?.agent ?? 'Unknown agent')
          : bar.agentId === null
            ? 'Unattributed'
            : (agentName(bar.agentId) ?? 'Unknown agent'),
      model: bar?.model ?? lastInfo?.model ?? 'Unknown',
      provider: bar?.provider ?? lastInfo?.provider ?? 'Unknown',
      tier: durable?.tierAssigned ?? running?.tierAssigned ?? lastInfo?.tier ?? null,
      layer: durable?.decisionLayer ?? running?.decisionLayer ?? lastInfo?.layer ?? 'unknown',
      start: bar?.start ?? lastInfo?.start ?? now(),
      end: bar === undefined ? (lastInfo?.end ?? null) : bar.end,
      stream: bar?.stream ?? lastInfo?.stream ?? false,
      firstTokenAt: bar === undefined ? (lastInfo?.firstTokenAt ?? null) : bar.firstTokenAt,
      outcome: bar?.outcome ?? lastInfo?.outcome ?? 'completed',
      inspectable: durable !== undefined,
    };
    void b;
    lastInfo = out;
    return out;
  });
  const dockedNow = (): boolean => state.dockViewport;
  const panelOpen = (): boolean => dockedNow() || selId() !== null;
  const labelOf = (r: InflightDisplayRow): string =>
    `${r.agentId === null || r.agentId === undefined ? 'Unattributed' : (agentName(r.agentId) ?? 'Unknown agent')} · ${r.modelLabel ?? 'Unknown'}`;
  const longest = createMemo(() =>
    longestRunning(state.inflightRows).map((r) => ({
      id: r.id,
      label: labelOf(r),
      startedAt: r.startedAt,
    })),
  );
  const split = createMemo(() => providerSplit(state.inflightRows));
  const settled = createMemo(() => settledRecent(state.liveRows, 5));
  // The board's own width, not the viewport's: a docked panel narrows the board at any viewport.
  // Without ResizeObserver the board stays stacked.
  const [rail, setRail] = createSignal(false);
  let boardEl: HTMLDivElement | undefined;
  onMount(() => {
    if (boardEl === undefined || typeof ResizeObserver === 'undefined') return;
    const measure = (): void => {
      setRail((boardEl?.clientWidth ?? 0) >= RAIL_MIN_BOARD_PX);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(boardEl);
    onCleanup(() => {
      ro.disconnect();
    });
  });
  const restoreTo = (): HTMLElement | null =>
    (selId() === null
      ? null
      : document.querySelector<HTMLElement>(`[data-bar-id="${selId()!}"]`)) ??
    document.getElementById('live-rows');

  const regroup = (g: LiveGrouping): void => app.setLiveGrouping(g);

  return (
    <div
      class="rs-page rs-live"
      style="display:flex;flex-direction:column;gap:16px;max-width:1200px"
    >
      <div class="rs-live-head">
        <span class="t-overline rs-live-head-label" id="live-group-label">
          Group by
        </span>
        <Segmented
          options={GROUPINGS}
          value={state.liveGrouping}
          onChange={regroup}
          group="Group by"
        />
        <span class="t-overline rs-live-head-label">Window</span>
        <Segmented
          options={WINDOW_OPTIONS}
          value={String(state.liveWindowMs / 1000)}
          onChange={(v) => app.setLiveWindow(Number(v) * 1000)}
          group="Window"
        />
        <div class="rs-live-spacer" style="display:flex;gap:8px;align-items:center">
          <button
            type="button"
            class="btn-ghost"
            aria-pressed={paused()}
            onClick={() => setPaused(!paused())}
          >
            {paused() ? 'Resume' : 'Pause'}
          </button>
        </div>
      </div>

      <ReadoutStrip
        focal={{
          id: 'inflight',
          label: 'In flight now',
          figure: loading() ? (
            <FigureSkeleton what="in-flight requests" size="display" />
          ) : (
            <span data-testid="live-figure">{figure().text}</span>
          ),
          sub: <span role="status">{focalSub()}</span>,
        }}
        cells={cells()}
      />

      <Show when={degraded()}>
        <Notice tone="caution" title="Live data is unavailable">
          The in-flight read is degraded, so the rows below are the last known ones and no count is
          shown as zero.
        </Notice>
      </Show>
      <Show when={state.liveRowsError !== null}>
        <Notice
          tone="failure"
          title="Settled requests could not be loaded"
          action={{ label: 'Retry', onClick: () => void app.loadLiveRows() }}
        >
          {state.liveRowsError}
        </Notice>
      </Show>

      <div
        class="panel rs-live-board"
        data-testid="live-board"
        data-rail={rail() ? 'true' : 'false'}
        ref={(el) => {
          boardEl = el;
        }}
      >
        <div class="rs-live-board-head">
          <span class="t-section" id="live-board-title">
            Requests over time
          </span>
          <span class="t-caption rs-live-head-label">
            each bar is one request · hatched = waiting for first token · solid = streaming
          </span>
          <ul class="rs-live-key t-caption" aria-label="Provider colours" data-testid="live-key">
            <For each={legendOf(model().all)}>
              {(e) => (
                <li>
                  <span class="ms-swatch" data-slot={SERIES_ATTR[e.series]} aria-hidden="true" />
                  {e.provider}
                </li>
              )}
            </For>
          </ul>
        </div>
        <div class="rs-live-pinned">
          <Show when={rail()}>
            <div class="rs-live-rail-cell">
              <span class="t-body">In flight</span>
              <span class="rs-live-row-meta figure t-caption">
                {`peak ${String(chartPeak())} in window`}
              </span>
            </div>
          </Show>
          <div class="rs-live-chart">
            <Chart
              data={chartData()}
              label="in flight"
              height={84}
              accentFirst={false}
              stepped
              xExtent={chartExtent()}
              yAxisSize={GUTTER_PX}
              hideYAxis={rail()}
              xSplits={xSplits}
              xFormat={xLabel}
              ySplits={[0, Math.max(1, chartPeak())]}
              plotPadRight={rail() ? RAIL_PAD_RIGHT_PX : PLOT_PAD_RIGHT_PX}
              plotPadLeft={rail() ? RAIL_INSET_PX : undefined}
              alt={stepAlt(chartNow(), chartPeak(), state.liveWindowMs)}
            />
          </div>
        </div>
        <div
          id="live-rows"
          class="rs-live-scroll"
          role="list"
          aria-label={`Requests by ${LIVE_GROUPING_NOUN[state.liveGrouping]}`}
          tabindex="-1"
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onFocusIn={() => setFocused(true)}
          onFocusOut={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
          }}
        >
          <Show
            when={model().rows.length > 0}
            fallback={
              <div class="rs-live-empty t-body" role="listitem">
                {loading() ? 'Loading live requests…' : 'Nothing in flight'}
              </div>
            }
          >
            <For each={model().rows}>
              {(row) => (
                <LiveRowView
                  row={row}
                  at={shown().at}
                  windowMs={state.liveWindowMs}
                  selected={selId()}
                  onPick={setSelId}
                />
              )}
            </For>
          </Show>
        </div>
        <div class="rs-live-foot">
          <span class="rs-live-count t-caption" data-testid="live-count">
            {controls().count}
          </span>
          <span class="sr-only" role="status" aria-live="polite">
            {announced()}
          </span>
          <Show when={controls().hidden}>
            {(t) => (
              <span class="t-caption" style="color:var(--text2)" data-testid="live-hidden">
                {t()}
              </span>
            )}
          </Show>
          <Show when={controls().more}>
            {(n) => (
              <button
                type="button"
                class="btn-ghost"
                data-testid="live-more"
                onClick={() => app.setLiveRevealed(revealMore(state.liveRevealed))}
              >
                {`+ ${String(n())} more`}
              </button>
            )}
          </Show>
          <Show when={controls().showAll}>
            <button
              type="button"
              class="btn-ghost"
              data-testid="live-all"
              onClick={() => app.setLiveRevealed(revealAll())}
            >
              Show all
            </button>
          </Show>
          <Show when={controls().showFewer}>
            <button
              type="button"
              class="btn-ghost"
              data-testid="live-fewer"
              onClick={() => app.setLiveRevealed(revealFewer())}
            >
              Show fewer
            </button>
          </Show>
          <Show when={frozen()}>
            <span class="rs-live-pill t-caption" role="status" data-testid="live-paused">
              {`Paused · ${String(arrivals())} new`}
              <button
                type="button"
                class="btn-ghost"
                onClick={() => {
                  setPaused(false);
                  setHovered(false);
                  setFocused(false);
                }}
              >
                Resume
              </button>
            </span>
          </Show>
        </div>
      </div>

      <section
        class="panel rs-live-settled"
        aria-labelledby="live-settled-title"
        data-testid="live-settled"
      >
        <div class="rs-live-board-head">
          <span class="t-section" id="live-settled-title">
            Just settled
          </span>
          <span class="t-caption rs-live-head-label">
            the latest finished requests; the Requests log has the rest
          </span>
        </div>
        <Show
          when={settled().length > 0}
          fallback={<div class="rs-live-empty t-body">Nothing has settled in this window</div>}
        >
          <ul class="rs-live-settled-list">
            <For each={settled()}>
              {(r) => (
                <li>
                  <button
                    type="button"
                    class="rs-live-settled-row t-body"
                    data-testid="live-settled-row"
                    onClick={() => app.select(r.id)}
                  >
                    <span class="figure rs-live-settled-time">{settledTime(r)}</span>
                    <span class="rs-live-settled-agent">{r.agentLabel ?? 'Unattributed'}</span>
                    <span class="figure rs-live-settled-model">{r.modelLabel ?? 'Unknown'}</span>
                    <span class="rs-live-settled-status" data-status={r.status}>
                      {settledStatus(r)}
                    </span>
                    <span class="figure rs-live-settled-latency">{elapsedText(r.durationMs)}</span>
                    <span class="figure rs-live-settled-cost">{costText(requestCostState(r))}</span>
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>

      <Show when={panelOpen()}>
        <LivePanel
          info={info()}
          docked={dockedNow()}
          now={now()}
          split={split()}
          longest={longest()}
          onClose={() => setSelId(null)}
          onPick={setSelId}
          onInspect={(id) => {
            setSelId(null);
            app.select(id);
          }}
          restoreTo={restoreTo}
        />
      </Show>
    </div>
  );
}

/** Seconds-before-now ticks for the step chart's x axis, and their words (`now` at the right edge),
 * a fixed step per window so the labels do not shuffle as time passes. */
const TICK_STEP_S: Readonly<Record<number, number>> = { 30: 10, 60: 15, 180: 60 };
const relWord = (s: number): string =>
  s < 60
    ? `${String(s)}s`
    : s % 60 === 0
      ? `${String(s / 60)}m`
      : `${String(Math.floor(s / 60))}m ${String(s % 60)}s`;

/** The clock time a settled request finished (the row's `created_at`), in the viewer's zone. */
const settledTime = (r: { createdAt: string }): string =>
  new Date(Date.parse(r.createdAt)).toTimeString().slice(0, 8);
const settledStatus = (r: { status: string }): string =>
  r.status === 'error' ? 'Failed' : r.status === 'cancelled' ? 'Cancelled' : 'OK';

function LiveRowView(props: {
  row: LiveRow;
  at: number;
  windowMs: number;
  selected: string | null;
  onPick: (id: string) => void;
}): JSX.Element {
  const lanesUsed = (): number =>
    Math.min(
      LIVE_LANE_MAX,
      props.row.bars.reduce((m, b) => Math.max(m, b.lane + 1), 1),
    );
  return (
    <div class="rs-live-row" role="listitem" data-row={props.row.key}>
      <div class="rs-live-row-head t-caption">
        <span class="rs-live-row-name t-body">{props.row.label}</span>
        <span class="rs-live-row-sub">
          <span class="rs-live-row-meta figure">{`${String(props.row.inflight)} in flight`}</span>
          <Show when={props.row.oldestMs !== null}>
            <span class="rs-live-row-meta figure">{`oldest ${elapsedText(props.row.oldestMs!)}`}</span>
          </Show>
        </span>
      </div>
      <div
        class="rs-live-lanes"
        style={{ height: `calc(var(--live-lane) * ${String(lanesUsed())})` }}
      >
        <For each={props.row.bars}>
          {(bar) => (
            <BarView
              bar={bar}
              at={props.at}
              windowMs={props.windowMs}
              group={props.row.label}
              selected={props.selected === bar.id}
              onPick={props.onPick}
            />
          )}
        </For>
      </div>
      <Show when={props.row.overflow.label}>
        {(label) => (
          <DensityView label={label()} row={props.row} at={props.at} windowMs={props.windowMs} />
        )}
      </Show>
    </div>
  );
}

function BarView(props: {
  bar: LiveBar;
  at: number;
  windowMs: number;
  group: string;
  selected: boolean;
  onPick: (id: string) => void;
}): JSX.Element {
  const from = (): number => props.at - props.windowMs;
  const start = (): number => Math.max(props.bar.start, from());
  const end = (): number => Math.min(props.bar.end ?? props.at, props.at);
  const pct = (t: number): number => ((t - from()) / props.windowMs) * 100;
  const left = (): number => Math.max(0, pct(start()));
  const width = (): number => Math.max(0.5, pct(end()) - pct(start()));
  const hatchEnd = (): number =>
    !props.bar.stream ? start() : Math.min(end(), props.bar.firstTokenAt ?? end());
  const hatchPct = (): number =>
    end() <= start() ? 0 : Math.max(0, ((hatchEnd() - start()) / (end() - start())) * 100);
  const word = (): string => barWord(props.bar);
  const running = (): boolean => props.bar.outcome === 'running';
  const label = (): string =>
    `${props.group}, ${props.bar.model} on ${props.bar.provider}: ${word()}, ${elapsedText((props.bar.end ?? props.at) - props.bar.start)}`;
  return (
    <button
      type="button"
      class="rs-live-bar"
      data-bar-id={props.bar.id}
      data-series={SERIES_ATTR[props.bar.series]}
      data-outcome={props.bar.outcome}
      aria-label={label()}
      aria-pressed={props.selected}
      aria-controls="live-panel"
      style={{
        left: `${String(left())}%`,
        width: `${String(width())}%`,
        top: `calc(var(--live-lane) * ${String(props.bar.lane)})`,
      }}
      onClick={() => props.onPick(props.bar.id)}
    >
      <Show when={hatchPct() > 0}>
        <span
          class="rs-live-hatch"
          style={{ width: `${String(hatchPct())}%` }}
          aria-hidden="true"
        />
      </Show>
      <span class="rs-live-edge" aria-hidden="true" />
      <Show when={running()}>
        <span class="rs-live-dot" aria-hidden="true" />
      </Show>
      <span class="rs-live-bar-text t-dense" aria-hidden="true">
        {barText(props.bar, props.at)}
      </span>
    </button>
  );
}

function DensityView(props: {
  label: string;
  row: LiveRow;
  at: number;
  windowMs: number;
}): JSX.Element {
  // The step area of requests not drawn as bars, over the window, in a 100×10 box.
  const path = (): string => {
    const pts = props.row.overflow.series;
    if (pts.length === 0) return '';
    const from = props.at - props.windowMs;
    const peak = Math.max(1, ...pts.map((p) => p.n));
    const x = (t: number): number =>
      Math.min(100, Math.max(0, ((t - from) / props.windowMs) * 100));
    const y = (n: number): number => 10 - (n / peak) * 10;
    let d = `M ${String(x(pts[0]!.t))} 10`;
    pts.forEach((p, i) => {
      const next = pts[i + 1];
      d += ` L ${String(x(p.t))} ${String(y(p.n))} L ${String(next === undefined ? 100 : x(next.t))} ${String(y(p.n))}`;
    });
    return `${d} L 100 10 Z`;
  };
  return (
    <div class="rs-live-density t-caption" data-testid="live-density">
      <svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
        <path d={path()} />
      </svg>
      <span>{props.label}</span>
    </div>
  );
}
