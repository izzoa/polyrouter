// The Live page's view model (add-live-concurrency-view, spec `live-concurrency-view`).
//
// Everything here is PURE: the page hands in the in-flight display rows, the durable rows of its
// window and the clock, and gets back what to draw. Nothing reads the network, and nothing here
// can grow with the number of clients — rows are capped, overlap within a row is capped, and what
// is not drawn is still counted. The caps are constants, recorded in the design lock.

import type { InflightRow, InflightSnapshot, RequestRow } from './api';
import { INFLIGHT_GRACE_MS, type InflightDisplayRow } from './inflight';

// --- constants (the design lock records these; tests pin them) -------------------------------

/** Rows shown before the user asks for more, and how many each `+` reveals. */
export const LIVE_ROW_STEP = 5;
/** The page's whole lane budget: lanes per row = clamp(floor(BUDGET / rowsShown), MIN, MAX). */
export const LIVE_LANE_BUDGET = 30;
export const LIVE_LANE_MIN = 2;
export const LIVE_LANE_MAX = 6;
/** A request running longer than this is `slow`. */
export const LIVE_SLOW_MS = 15_000;
/** The selectable windows; the middle one is the default. */
export const LIVE_WINDOWS = [30_000, 60_000, 180_000] as const;
export const LIVE_WINDOW_DEFAULT = 60_000;
/** The in-flight fold's settling grace: a settled request keeps its in-flight row this long. A group
 * is no longer dropped after it (a row stays while a bar is in the window); it only bridges the
 * fold's own handoff to the durable row. */
export const LIVE_GRACE_MS = INFLIGHT_GRACE_MS;
/** The row area's bounded height, in px (the page never grows past it). */
export const LIVE_SCROLL_BOX_PX = 460;
/** A hard bound on bars drawn at once, so a long window of short requests cannot grow the DOM. */
export const LIVE_MAX_BARS = 240;
/** The provider colour slots: three series hues, then Other. */
export const LIVE_SERIES_SLOTS = 3;

export type LiveGrouping = 'agent' | 'provider' | 'model';
export type LivePhase = 'waiting' | 'streaming' | 'running';
export type LiveOutcome = 'running' | 'settling' | 'completed' | 'failed' | 'cancelled';

export const LIVE_GROUPING_NOUN: Record<LiveGrouping, string> = {
  agent: 'agent',
  provider: 'provider',
  model: 'model',
};

export const UNATTRIBUTED_KEY = '\u0000unattributed';
export const UNATTRIBUTED_LABEL = 'Unattributed';

// --- phase ------------------------------------------------------------------------------------

/** The phase of a request in flight. A buffered request has no first token to wait for, so it is
 * `running` — never `waiting` or `streaming`, which it cannot know (spec: no invented phase). */
export function phaseOf(row: Pick<InflightRow, 'stream' | 'firstTokenAt'>): LivePhase {
  if (row.stream !== true) return 'running';
  return row.firstTokenAt != null ? 'streaming' : 'waiting';
}

export const PHASE_WORDS: Record<LivePhase, string> = {
  waiting: 'Waiting for first token',
  streaming: 'Streaming',
  running: 'Running',
};

// --- bars ---------------------------------------------------------------------------------------

export interface LiveBar {
  readonly id: string;
  readonly start: number;
  /** null while running (the bar reaches `now`). */
  readonly end: number | null;
  /** First token instant; null for buffered requests and for a stream not yet committed. */
  readonly firstTokenAt: number | null;
  readonly stream: boolean;
  readonly outcome: LiveOutcome;
  readonly agentId: string | null;
  readonly groupKey: string;
  readonly groupLabel: string;
  readonly provider: string;
  readonly model: string;
  /** Slot in 0..LIVE_SERIES_SLOTS (the last is Other). */
  readonly series: number;
  /** The lane within its row, remembered for the life of the request. */
  readonly lane: number;
}

type BarDraft = Omit<LiveBar, 'lane' | 'groupKey' | 'groupLabel' | 'series'> & {
  readonly agentLabel: string | null;
};

export const UNKNOWN_LABEL = 'Unknown';

/** Provider label → colour slot. Stable for the life of the memory the caller keeps (a session):
 * the first three providers seen take the series hues, every later one is Other. */
export type SeriesMemory = Map<string, number>;

export function seriesOf(memory: SeriesMemory, provider: string): number {
  const known = memory.get(provider);
  if (known !== undefined) return known;
  const slot = Math.min(memory.size, LIVE_SERIES_SLOTS);
  memory.set(provider, slot);
  return slot;
}

/** The remembered lane of each drawn request, keyed `grouping|groupKey|id`. The page keeps one for
 * the session and passes it in on every fold; the fold prunes it, so it stays bounded. */
export type LaneMemory = Map<string, number>;

const draftOfInflight = (r: InflightDisplayRow): BarDraft => ({
  id: r.id,
  start: r.startedAt,
  // A bridged (settling) request has finished: its bar ends where the client saw that, not at now,
  // so it stops growing and the durable row's true end moves it by at most one poll.
  end: r.phase === 'settling' ? (r.settledAt ?? null) : null,
  firstTokenAt: r.firstTokenAt ?? null,
  stream: r.stream === true,
  outcome: r.phase === 'settling' ? 'settling' : 'running',
  agentId: r.agentId ?? null,
  agentLabel: null,
  provider: r.providerLabel ?? UNKNOWN_LABEL,
  model: r.modelLabel ?? UNKNOWN_LABEL,
});

const outcomeOfStatus = (status: string): LiveOutcome =>
  status === 'error' ? 'failed' : status === 'cancelled' ? 'cancelled' : 'completed';

/** A settled bar from a durable row. `created_at` is the INSERT time (a column default, written by
 * the batched log writer once the request has finished), so it is the request's END, not its
 * start: the start is `created_at - duration_ms`. A request this page already watched keeps the
 * start it was seen with (`seen`), so settling never moves its bar; one it did not watch is placed
 * from the row alone. `committedMs` (record-commit-time) is the offset of the first token from the
 * start, so a streamed row gets its hatched leg; a row with none draws one solid run. */
const draftOfDurable = (r: RequestRow, seen: BarDraft | undefined): BarDraft => {
  const duration = Math.max(0, r.durationMs);
  const start = seen !== undefined ? seen.start : Date.parse(r.createdAt) - duration;
  return {
    id: r.id,
    start,
    end: start + duration,
    firstTokenAt: r.committedMs != null ? start + r.committedMs : null,
    stream: r.committedMs != null,
    outcome: outcomeOfStatus(r.status),
    agentId: r.agentId,
    agentLabel: r.agentLabel,
    provider: r.providerLabel ?? UNKNOWN_LABEL,
    model: r.modelLabel ?? UNKNOWN_LABEL,
  };
};

// --- grouping + ranking -------------------------------------------------------------------------

export interface LiveRow {
  readonly key: string;
  readonly label: string;
  /** Requests running now in this group. */
  readonly inflight: number;
  /** Elapsed ms of the oldest running request, or null with none running. */
  readonly oldestMs: number | null;
  /** Bars drawn in this row (lane < laneCap). */
  readonly bars: readonly LiveBar[];
  readonly overflow: LiveOverflow;
}

export interface LiveOverflow {
  /** Requests that needed a lane beyond the cap (and so are not drawn as bars). */
  readonly count: number;
  /** Of those, how many are running now. */
  readonly running: number;
  /** One-line text for the density strip, or null when nothing overflowed. */
  readonly label: string | null;
  /** The density step area: `n` requests undrawn from time `t` until the next point. */
  readonly series: readonly { t: number; n: number }[];
}

export interface LiveInput {
  readonly inflight: readonly InflightDisplayRow[];
  /** Durable rows of the chosen window; a row wins over an in-flight/settling row of the same id. */
  readonly durable: readonly RequestRow[];
  readonly agentName: (id: string) => string | undefined;
  readonly now: number;
  readonly windowMs: number;
  readonly grouping: LiveGrouping;
  /** How many rows the user has revealed (5, 10, … or Infinity for Show all). */
  readonly revealed: number;
  readonly lanes: LaneMemory;
  readonly series: SeriesMemory;
}

export interface LiveModel {
  readonly rows: readonly LiveRow[];
  /** Active groups, shown or not. */
  readonly activeTotal: number;
  readonly shown: number;
  readonly laneCap: number;
  /** Running requests in groups beyond the shown rows. */
  readonly hiddenInflight: number;
  /** Every bar of every active group, drawn or not — what the step chart and strip count. */
  readonly all: readonly LiveBar[];
  readonly drawn: number;
}

export function laneCapFor(rowsShown: number): number {
  const n = Math.max(1, rowsShown);
  return Math.min(LIVE_LANE_MAX, Math.max(LIVE_LANE_MIN, Math.floor(LIVE_LANE_BUDGET / n)));
}

const groupOf = (
  grouping: LiveGrouping,
  d: BarDraft,
  agentName: (id: string) => string | undefined,
): { key: string; label: string } => {
  if (grouping === 'provider') return { key: d.provider, label: d.provider };
  if (grouping === 'model') return { key: d.model, label: d.model };
  if (d.agentId === null) return { key: UNATTRIBUTED_KEY, label: UNATTRIBUTED_LABEL };
  return { key: d.agentId, label: agentName(d.agentId) ?? d.agentLabel ?? 'Unknown agent' };
};

const isRunning = (b: Pick<LiveBar, 'outcome'>): boolean => b.outcome === 'running';

const endOf = (b: LiveBar): number => b.end ?? Number.POSITIVE_INFINITY;

const overlaps = (a: LiveBar, b: LiveBar): boolean => a.start < endOf(b) && b.start < endOf(a);

/** First-fit lane packing for one group. A request that already has a remembered lane keeps it;
 * the rest take the lowest lane free over their whole span. Running bars hold a lane to infinity. */
function packLanes(
  drafts: readonly (BarDraft & { groupKey: string; groupLabel: string; series: number })[],
  lanes: LaneMemory,
  memoryKey: (id: string) => string,
): LiveBar[] {
  const placed: LiveBar[] = [];
  const byLane = new Map<number, LiveBar[]>();
  const take = (bar: LiveBar): void => {
    placed.push(bar);
    const list = byLane.get(bar.lane);
    if (list === undefined) byLane.set(bar.lane, [bar]);
    else list.push(bar);
  };
  const toBar = (d: (typeof drafts)[number], lane: number): LiveBar => {
    const { agentLabel: _agentLabel, ...rest } = d;
    void _agentLabel;
    return { ...rest, lane };
  };
  const fresh: (typeof drafts)[number][] = [];
  for (const d of drafts) {
    const remembered = lanes.get(memoryKey(d.id));
    if (remembered !== undefined) take(toBar(d, remembered));
    else fresh.push(d);
  }
  fresh.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
  for (const d of fresh) {
    const candidate = toBar(d, 0);
    let lane = 0;
    for (;;) {
      const there = byLane.get(lane);
      if (there === undefined || !there.some((o) => overlaps(o, candidate))) break;
      lane += 1;
    }
    const bar = toBar(d, lane);
    lanes.set(memoryKey(bar.id), lane);
    take(bar);
  }
  return placed;
}

/** The density step area of undrawn requests: a point at every start/end inside the window. */
function densityOf(undrawn: readonly LiveBar[], from: number, now: number): LiveOverflow['series'] {
  if (undrawn.length === 0) return [];
  const events: { t: number; d: number }[] = [];
  for (const b of undrawn) {
    events.push({ t: Math.max(b.start, from), d: 1 });
    if (b.end !== null && b.end <= now) events.push({ t: Math.max(b.end, from), d: -1 });
  }
  events.sort((a, b) => a.t - b.t || a.d - b.d);
  const out: { t: number; n: number }[] = [];
  let n = 0;
  for (const e of events) {
    n += e.d;
    const last = out[out.length - 1];
    if (last !== undefined && last.t === e.t) last.n = n;
    else out.push({ t: e.t, n });
  }
  return out;
}

const overflowLabel = (count: number, running: number): string | null =>
  count === 0
    ? null
    : running > 0
      ? `+${String(running)} running, not drawn`
      : `+${String(count)} settled, not drawn`;

/** Build the page's rows. PURE apart from `lanes` / `series`, the two session memories the caller
 * owns (lane per request, colour per provider), which this fold fills and prunes. */
export function buildLiveModel(input: LiveInput): LiveModel {
  const { now, windowMs, grouping, lanes } = input;
  const from = now - windowMs;

  // 1. One draft per id; a durable row wins over the in-flight/settling row of the same id.
  const drafts = new Map<string, BarDraft>();
  for (const r of input.inflight) drafts.set(r.id, draftOfInflight(r));
  for (const r of input.durable) drafts.set(r.id, draftOfDurable(r, drafts.get(r.id)));

  // 2. Keep what is inside the window: running always, settled when it ended inside the window.
  const grouped = new Map<
    string,
    {
      label: string;
      drafts: (BarDraft & { groupKey: string; groupLabel: string; series: number })[];
    }
  >();
  for (const d of drafts.values()) {
    if (d.end !== null && d.end < from) continue;
    const g = groupOf(grouping, d, input.agentName);
    const entry = grouped.get(g.key) ?? { label: g.label, drafts: [] };
    entry.drafts.push({
      ...d,
      groupKey: g.key,
      groupLabel: g.label,
      series: seriesOf(input.series, d.provider),
    });
    grouped.set(g.key, entry);
  }

  // 3. Every group with a bar in the window is a row: one with requests running ranks first, and
  // a group whose requests have all settled stays for as long as its bars are inside the window
  // (so opening the page after the work is done still shows it).
  const active = [...grouped.entries()];
  const inflightOf = (g: { drafts: readonly BarDraft[] }): number =>
    g.drafts.filter((d) => d.outcome === 'running').length;
  active.sort(
    ([, a], [, b]) => inflightOf(b) - inflightOf(a) || a.label.localeCompare(b.label, 'en'),
  );

  // 4. The reveal: shown rows, then the lane cap that follows from how many are shown.
  const shown = Math.min(Math.max(input.revealed, LIVE_ROW_STEP), active.length);
  const laneCap = laneCapFor(shown);
  const memKey = (key: string) => (id: string) => `${grouping}|${key}|${id}`;

  const everyBar: LiveBar[] = [];
  const rows: LiveRow[] = [];
  let hiddenInflight = 0;
  active.forEach(([key, g], index) => {
    const packed = packLanes(g.drafts, lanes, memKey(key));
    everyBar.push(...packed);
    const running = packed.filter(isRunning);
    if (index >= shown) {
      hiddenInflight += running.length;
      return;
    }
    const drawn = packed.filter((b) => b.lane < laneCap);
    const undrawn = packed.filter((b) => b.lane >= laneCap);
    const oldest = running.length === 0 ? null : now - Math.min(...running.map((b) => b.start));
    rows.push({
      key,
      label: g.label,
      inflight: running.length,
      oldestMs: oldest,
      bars: drawn.sort((a, b) => a.lane - b.lane || a.start - b.start),
      overflow: {
        count: undrawn.length,
        running: undrawn.filter(isRunning).length,
        label: overflowLabel(undrawn.length, undrawn.filter(isRunning).length),
        series: densityOf(undrawn, from, now),
      },
    });
  });

  // 5. A hard bound on the DOM: past it, the oldest SETTLED bars become undrawn too.
  let drawn = rows.reduce((n, r) => n + r.bars.length, 0);
  let boundedRows = rows;
  if (drawn > LIVE_MAX_BARS) {
    const settledFirst = rows
      .flatMap((r) => r.bars.filter((b) => !isRunning(b)).map((b) => ({ b, key: r.key })))
      .sort((a, b) => (a.b.end ?? 0) - (b.b.end ?? 0));
    const drop = new Set<string>();
    for (const s of settledFirst) {
      if (drawn - drop.size <= LIVE_MAX_BARS) break;
      drop.add(s.b.id);
    }
    boundedRows = rows.map((r) => {
      const gone = r.bars.filter((b) => drop.has(b.id));
      if (gone.length === 0) return r;
      const count = r.overflow.count + gone.length;
      const runningCount = r.overflow.running;
      return {
        ...r,
        bars: r.bars.filter((b) => !drop.has(b.id)),
        overflow: {
          count,
          running: runningCount,
          label: overflowLabel(count, runningCount),
          series: r.overflow.series,
        },
      };
    });
    drawn -= drop.size;
  }

  // 6. Forget lanes of requests no longer in the window (the memory stays bounded).
  const live = new Set<string>();
  for (const [key, g] of grouped) for (const d of g.drafts) live.add(memKey(key)(d.id));
  for (const k of lanes.keys()) if (!live.has(k)) lanes.delete(k);

  return {
    rows: boundedRows,
    activeTotal: active.length,
    shown,
    laneCap,
    hiddenInflight,
    all: everyBar,
    drawn,
  };
}

// --- the reveal controls ----------------------------------------------------------------------

export interface RevealControls {
  /** `+ 5 more` — the count it reveals (≤ 5), or null when everything is shown. */
  readonly more: number | null;
  readonly showAll: boolean;
  readonly showFewer: boolean;
  /** `Showing 5 of 12 active agents` — always present. */
  readonly count: string;
  /** `7 in flight in hidden agents`, or null when none is hidden. */
  readonly hidden: string | null;
}

export function revealControls(model: LiveModel, grouping: LiveGrouping): RevealControls {
  const noun = LIVE_GROUPING_NOUN[grouping];
  const remaining = model.activeTotal - model.shown;
  return {
    more: remaining > 0 ? Math.min(LIVE_ROW_STEP, remaining) : null,
    showAll: remaining > LIVE_ROW_STEP,
    showFewer: model.shown > LIVE_ROW_STEP,
    count: `Showing ${String(model.shown)} of ${String(model.activeTotal)} active ${noun}${model.activeTotal === 1 ? '' : 's'}`,
    hidden:
      model.hiddenInflight > 0
        ? `${String(model.hiddenInflight)} in flight in hidden ${noun}s`
        : null,
  };
}

export const revealMore = (revealed: number): number =>
  Number.isFinite(revealed) ? Math.max(revealed, LIVE_ROW_STEP) + LIVE_ROW_STEP : revealed;
export const revealAll = (): number => Number.POSITIVE_INFINITY;
export const revealFewer = (): number => LIVE_ROW_STEP;
/** Changing the grouping resets the reveal to the default. */
export const REVEAL_DEFAULT = LIVE_ROW_STEP;

// --- the readout strip ------------------------------------------------------------------------

export interface LiveFigures {
  readonly inflight: number;
  readonly waiting: number;
  readonly streaming: number;
  /** Buffered requests: running, with no phase to claim. */
  readonly buffered: number;
  readonly slow: number;
  /** Highest in-flight count inside the window. */
  readonly peak: number;
}

export function liveFigures(
  rows: readonly InflightDisplayRow[],
  all: readonly LiveBar[],
  now: number,
  windowMs: number,
): LiveFigures {
  let waiting = 0;
  let streaming = 0;
  let buffered = 0;
  let slow = 0;
  let inflight = 0;
  for (const r of rows) {
    if (r.phase !== 'live') continue; // a settling row has finished
    inflight += 1;
    const p = phaseOf(r);
    if (p === 'waiting') waiting += 1;
    else if (p === 'streaming') streaming += 1;
    else buffered += 1;
    if (now - r.startedAt > LIVE_SLOW_MS) slow += 1;
  }
  const series = stepSeries(all, now, windowMs);
  const peak = Math.max(inflight, ...series.map((s) => s.n), 0);
  return { inflight, waiting, streaming, buffered, slow, peak };
}

export interface InflightFigure {
  /** The text of the focal figure: a number, `100+`, `~340`, or an en dash when unknown. */
  readonly text: string;
  /** True only when the figure is an exact count. */
  readonly exact: boolean;
  /** The read is degraded: live data is unavailable, never `0`. */
  readonly unavailable: boolean;
}

/** The focal figure follows the read's completeness flags (spec: degraded is never zero, truncated
 * is a lower bound). */
export function inflightFigure(
  count: number,
  snap: Pick<InflightSnapshot, 'available' | 'truncated' | 'total'> | null,
): InflightFigure {
  if (snap !== null && !snap.available) return { text: '–', exact: false, unavailable: true };
  if (snap !== null && snap.truncated) {
    return {
      text:
        snap.total != null && snap.total > count
          ? `about ${String(snap.total)}`
          : `${String(count)}+`,
      exact: false,
      unavailable: false,
    };
  }
  return { text: String(count), exact: true, unavailable: false };
}

// --- the step chart ---------------------------------------------------------------------------

/** In-flight count over the window, as change points `{ t, n }`: `n` requests were in flight from
 * `t` until the next point. Drawn and undrawn bars both count. */
export function stepSeries(
  bars: readonly LiveBar[],
  now: number,
  windowMs: number,
): { t: number; n: number }[] {
  const from = now - windowMs;
  const events: { t: number; d: number }[] = [];
  for (const b of bars) {
    if (b.outcome === 'settling') continue; // finished; its durable row carries the end
    events.push({ t: b.start, d: 1 });
    if (b.end !== null) events.push({ t: b.end, d: -1 });
  }
  events.sort((a, b) => a.t - b.t || a.d - b.d);
  const out: { t: number; n: number }[] = [];
  let n = 0;
  for (const e of events) {
    n += e.d;
    if (e.t < from) {
      out.length = 0;
      out.push({ t: from, n });
      continue;
    }
    const last = out[out.length - 1];
    if (last !== undefined && last.t === e.t) last.n = n;
    else out.push({ t: e.t, n });
  }
  if (out.length === 0 || out[0]!.t > from) out.unshift({ t: from, n: out.length === 0 ? n : 0 });
  const tail = out[out.length - 1]!;
  if (tail.t < now) out.push({ t: now, n: tail.n });
  return out;
}

/** The chart's text alternative: states the current and peak counts. */
export function stepAlt(now: number, peak: number, windowMs: number): string {
  const secs = Math.round(windowMs / 1000);
  return `Requests in flight over the last ${secs >= 120 ? `${String(secs / 60)} minutes` : `${String(secs)} seconds`}: ${String(now)} now, peak ${String(peak)}.`;
}

// --- freeze -----------------------------------------------------------------------------------

/** Requests that started since the timeline froze: running ids the frozen layout never held. */
export function newArrivals(
  frozenIds: ReadonlySet<string>,
  rows: readonly Pick<InflightDisplayRow, 'id' | 'phase'>[],
): number {
  let n = 0;
  for (const r of rows) if (r.phase === 'live' && !frozenIds.has(r.id)) n += 1;
  return n;
}

export function barIds(model: LiveModel): Set<string> {
  return new Set(model.all.map((b) => b.id));
}

// --- the idle panel ---------------------------------------------------------------------------

export interface ProviderShare {
  readonly provider: string;
  readonly count: number;
}

/** The in-flight split by provider, largest first (the docked panel's idle state). */
export function providerSplit(rows: readonly InflightDisplayRow[]): ProviderShare[] {
  const m = new Map<string, number>();
  for (const r of rows) {
    if (r.phase !== 'live') continue;
    const p = r.providerLabel ?? UNKNOWN_LABEL;
    m.set(p, (m.get(p) ?? 0) + 1);
  }
  return [...m.entries()]
    .map(([provider, count]) => ({ provider, count }))
    .sort((a, b) => b.count - a.count || a.provider.localeCompare(b.provider, 'en'))
    .slice(0, LIVE_ROW_STEP);
}

/** The longest-running requests (oldest first). */
export function longestRunning(rows: readonly InflightDisplayRow[], n = 3): InflightDisplayRow[] {
  return rows
    .filter((r) => r.phase === 'live')
    .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1))
    .slice(0, n);
}

/** `mm:ss` / `s.s s` elapsed text shared by the rows and the panel. */
export function elapsedText(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${String(Math.floor(s))}s`;
  const m = Math.floor(s / 60);
  return `${String(m)}m ${String(Math.floor(s - m * 60)).padStart(2, '0')}s`;
}

/** One provider in the key beside the timeline, and the series slot its bars are drawn in. */
export interface LegendEntry {
  readonly provider: string;
  readonly series: number;
}

/** The key: every provider with a bar in `bars`, by series slot (Other last) then name. A provider
 * that shares the Other slot still gets its own entry, so each name is stated. */
export function legendOf(bars: readonly LiveBar[]): readonly LegendEntry[] {
  const seen = new Map<string, number>();
  for (const b of bars) if (!seen.has(b.provider)) seen.set(b.provider, b.series);
  return [...seen.entries()]
    .map(([provider, series]) => ({ provider, series }))
    .sort((a, b) => a.series - b.series || a.provider.localeCompare(b.provider));
}

/** The latest settled requests (the "Just settled" band): newest first, at most `n`. */
export function settledRecent(durable: readonly RequestRow[], n = 5): readonly RequestRow[] {
  // `created_at` is when the row was written, just after the request finished.
  const endOf = (r: RequestRow): number => Date.parse(r.createdAt);
  return [...durable].sort((a, b) => endOf(b) - endOf(a)).slice(0, n);
}

/** The text drawn on a bar: the model and the elapsed time (`· slow` past the slow bound), or the
 * outcome word for a failed or cancelled request. The phase is the hatch and the accessible name. */
export function barText(b: LiveBar, now: number): string {
  const el = elapsedText((b.end ?? now) - b.start);
  if (b.outcome === 'failed') return `failed · ${el}`;
  if (b.outcome === 'cancelled') return `cancelled · ${el}`;
  const slow = b.outcome === 'running' && now - b.start > LIVE_SLOW_MS;
  return `${b.model} · ${el}${slow ? ' · slow' : ''}`;
}
