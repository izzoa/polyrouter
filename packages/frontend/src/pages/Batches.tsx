import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  on,
  onCleanup,
  Show,
  untrack,
} from 'solid-js';
import type { BatchJobDto, BatchOriginFilter } from '../data/api';
import { BATCH_POLL_MS, fmtElapsed } from '../data/batchBand';
import {
  BRIDGE_NO_ACTIVITY,
  bridgedJobMarker,
  bridgeSurfacesState,
  failedSubmissionLine,
  supersededJobIds,
} from '../data/bridgeInsights';
import {
  ceilingMoney,
  costParts,
  ESTIMATED_CHARGE_LABEL,
  money,
  RESERVED_LABEL,
} from '../data/figures';
import { createPoller } from '../data/poller';
import { BridgeCostCard } from '../components/BridgeCostCard';
import { BridgeHeldBand } from '../components/BridgeHeldBand';
import { BridgeWaitCard } from '../components/BridgeWaitCard';
import { FigureText } from '../components/FigureText';
import { RangeSelector } from '../components/RangeSelector';
import { Segmented } from '../components/Segmented';
import { createBridgeWatch } from '../state/bridgeWatch';
import { useApp } from '../state/context';

/** One list, consumed by the head and by every row's stacked presentation, so the
 * two cannot drift — the requests table's rule. */
const COLUMNS = [
  'Status',
  'Model',
  'Provider',
  'Tier',
  'Submitted',
  'Progress',
  'Wall time',
  'Cost',
  'Results until',
  '',
] as const;

/** The figure columns: right-aligned in the head as in every row (task 9.2). */
const FIGURE_COLUMNS: ReadonlySet<string> = new Set(['Wall time', 'Cost']);

type Column = (typeof COLUMNS)[number];

/** Each column's class (add-docked-inspector design D11), on the head cell and on every row's
 * cell, so the priority forms place cells and hide moved head labels by column. */
const COLUMN_CLASS: Record<Column, string> = {
  Status: 'rs-col-status',
  Model: 'rs-col-model',
  Provider: 'rs-col-provider',
  Tier: 'rs-col-tier',
  Submitted: 'rs-col-submitted',
  Progress: 'rs-col-progress',
  'Wall time': 'rs-col-wall',
  Cost: 'rs-col-cost',
  'Results until': 'rs-col-until',
  '': 'rs-col-action',
};

function Cell(props: { label: Column; children: unknown }) {
  return (
    <span class={`rs-cell ${COLUMN_CLASS[props.label]}`}>
      <span class="rs-cell-label" aria-hidden="true">
        {props.label}
      </span>
      {props.children as never}
    </span>
  );
}

const TERMINAL = new Set(['completed', 'failed', 'expired', 'cancelled']);

/** The origin filter's three choices (add-bridge-dashboard D9). */
const ORIGINS: readonly { id: BatchOriginFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'bridge', label: 'Bridged' },
  { id: 'api', label: 'API' },
];

const SUBMIT_A_BATCH = 'Submit one to POST /v1/batches with the same agent key your requests use.';

/** What an empty list says: which filter found nothing, and how one is made. */
const EMPTY_LIST: Readonly<Record<BatchOriginFilter, string>> = {
  all: `No batches yet. ${SUBMIT_A_BATCH}`,
  bridge: 'No bridged batches yet. Turn on the bridge for a tier on the Routing page.',
  api: `No API batches yet. ${SUBMIT_A_BATCH}`,
};

/** What a job's status reads as on this page. The band's vocabulary, plus the
 * terminal words it never has to say. */
function statusLabel(job: BatchJobDto): string {
  switch (job.status) {
    case 'submitting':
    case 'validating':
      return 'Queued';
    case 'submission_unknown':
      return 'Reconciling';
    case 'in_progress':
      return 'In progress';
    case 'finalizing':
      return 'Finalizing';
    case 'cancelling':
      return 'Cancelling';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'expired':
      return 'Expired';
    case 'cancelled':
      return 'Cancelled';
    default:
      return job.status;
  }
}

/** The dot's colour. Amber and red are the locked SEMANTIC status hues; the word
 * beside them carries the state, so the colour is never the sole carrier. A running or
 * queued job is neutral (`--text3`), never indigo: the page's one indigo series is its
 * progress fill (the Indigo Budget, adopt-design-tokens-v2 D11). */
function statusColor(job: BatchJobDto): string {
  if (job.status === 'failed' || job.status === 'expired') return 'var(--red)';
  if (job.status === 'cancelling' || job.status === 'cancelled') return 'var(--amber)';
  if (job.status === 'completed') return 'var(--green)';
  if (job.status === 'submission_unknown') return 'var(--faint)';
  return 'var(--text3)';
}

const pulses = (job: BatchJobDto): boolean =>
  job.status === 'in_progress' ||
  job.status === 'cancelling' ||
  job.status === 'submission_unknown';

/** A terminal job's null settled cost: the bare word `unpriced` in Ink 3, never a dash. */
const UNPRICED_PARTS = costParts({ kind: 'unpriced' });
const fmtDate = (iso: string): string =>
  new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const fmtDateTime = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

/* ── The cancel confirmation's words (add-batch-bridge task 14.5; `dashboard-core` "A bridged job is
 * marked and its cancel names the consequence", "A bridged job its agent no longer waits on warns
 * that a retry is new paid work", "A bridged job whose provider match is unverified does not
 * promise a provider-side cancel").
 *
 * A `/v1/batches` job keeps today's confirmation. A bridged job is an agent's interactive request,
 * so cancelling it also decides what that agent's next retry does, and the confirmation says so in
 * plain words. Which words depend on whether the bridge still holds the request for its agent
 * (`claimOpen` on the job read), never on the status and never on whether the provider id is
 * withheld. Neither wording uses the word "claim": that is the bridge's own bookkeeping.
 *
 * Kept in this module, as literals, because the destructive-copy guard (`destructiveTreatment.
 * test.ts`) reads a confirmation's words from the file that builds it. */
/** What cancelling asks of the provider, and what stays on the bill. */
const PROVIDER_STOPS =
  'Cancelling asks the provider to stop; anything it already completed is still recorded and still charged. The reserved budget is released once that settles.';

/** A bridged job whose provider match is unverified: polyrouter holds no id it can safely send a
 * cancel to, so it says so rather than promising a stop. */
const PROVIDER_RUNS_ON =
  'polyrouter can’t cancel this job at the provider, where it runs to its end. Anything it completes is still recorded and still charged. The reserved budget is released once it ends.';

/** The agent is still waiting, or still being told to retry the same job: its request and its
 * retries get a failure and stop, and nothing new is bought. */
const AGENT_HELD =
  'The agent’s waiting request, if there still is one, and any retry of it get a failure instead of a result, and polyrouter starts no new paid job.';

/** The bridge stopped holding the request for its agent: a retry is a new request, and so new
 * paid work. It never says the retry fails: it does not. */
const AGENT_RELEASED =
  'The agent’s request is no longer held for it. If the agent retries, the retry starts a new paid batch job.';

export const cancelBody = (job: BatchJobDto): string => {
  if (job.origin !== 'bridge') {
    const remaining = Math.max(0, job.counts.total - job.counts.completed - job.counts.failed);
    return (
      `${String(remaining)} of ${String(job.counts.total)} requests have not run yet. ` +
      PROVIDER_STOPS
    );
  }
  return `${job.claimOpen ? AGENT_HELD : AGENT_RELEASED} ${
    job.upstreamIdWithheld ? PROVIDER_RUNS_ON : PROVIDER_STOPS
  }`;
};

/**
 * The Batches page (add-batch-inference Phase D).
 *
 * Everything a batch makes the user wonder about is a column here, because every
 * one of them is a question the request table cannot answer: how far along is it,
 * how long has it actually been running, what has it cost so far — and, the one
 * that is genuinely polyrouter's to disclose, how long the PROVIDER will still
 * serve its results. polyrouter stores none of them, so the retention window is
 * the provider's, and a job whose provider states none says so rather than
 * inventing a date.
 */
export function Batches(props: { live: boolean }) {
  const app = useApp();
  /** The last list read, with the origin it was read for: another filter's rows are never
   * shown under this one. */
  const [list, setList] = createSignal<{
    origin: BatchOriginFilter;
    rows: BatchJobDto[];
  } | null>(null);
  const [failed, setFailed] = createSignal(false);
  /** The table: where focus lands when a cancel's reload took the row whose Cancel opened
   * the confirmation (D8). */
  let table: HTMLDivElement | undefined;
  /** Bumped by each change of filter, so a read of the previous one is dropped. */
  let filterChanges = 0;

  const load = async (): Promise<void> => {
    // Untracked: the poller calls this inside its own effect, which must not follow the filter.
    const origin = untrack(() => app.state.batchesOrigin);
    const asked = filterChanges;
    try {
      // Filtered by the server: a matching job beyond the newest 50 is still found.
      const page = await app.listBatches(origin === 'all' ? { limit: 50 } : { limit: 50, origin });
      if (asked !== filterChanges) return;
      setList({ origin, rows: page.rows });
      setFailed(false);
    } catch {
      // A failed read is not evidence that the jobs are gone: the last known list
      // stays on screen and the banner says it may be stale.
      if (asked === filterChanges) setFailed(true);
    }
  };

  // The mount's read, and the read each change of filter asks for.
  createEffect(
    on(
      () => app.state.batchesOrigin,
      () => {
        filterChanges += 1;
        setFailed(false);
        void load();
      },
    ),
  );
  createPoller({ fn: () => load(), intervalMs: () => BATCH_POLL_MS, enabled: () => props.live });
  // The held read and the range summary: read and polled while this page is mounted.
  createBridgeWatch(app, () => props.live);
  /** The clock the bridge's ages and stale captions are read against. */
  const [now, setNow] = createSignal(Date.now());
  const tick = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(tick));

  /** The list for the filter in force has been read at least once. */
  const known = (): boolean => list()?.origin === app.state.batchesOrigin;
  const rows = createMemo(() => (known() ? list()!.rows : []));
  const active = createMemo(() => rows().filter((r) => !TERMINAL.has(r.status)).length);
  const superseded = createMemo(() => supersededJobIds(rows()));
  const surfaces = createMemo(() =>
    bridgeSurfacesState(app.state.batchesOrigin, app.state.bridgeHeld, app.state.bridgeSummary),
  );
  const originLabel = createUniqueId();

  /** Cancelling is destructive — the items still running are abandoned — so it asks first,
   * in the shared destructive confirmation (adopt-red-destructive-actions D6), which holds
   * its focus trap, Escape, busy and failure. It keeps its own name, `Cancel batch`, which
   * selectors and pins key on, and its title, body and dismiss label are unchanged. The
   * commit stays busy through the reload, so the list it closes onto already shows the job
   * cancelling. The reload is a read, not part of what the dialog asked: once the cancel is
   * accepted, the dialog closes even if the reload fails, because an alert saying the cancel
   * failed would be untrue. That failure is the page's, reported as every failed refresh is,
   * by the banner saying the list may be stale. A bridged job's body says what happens to the
   * agent that is waiting on it (`data/batchCancelCopy.ts`). */
  const cancel = (opened: BatchJobDto): void => {
    // The row the page holds NOW, which its 15 s poll keeps current: a bridged job's wording
    // follows `claimOpen`, which can flip between polls, and no extra read is made for it. The
    // row the click came from is the fallback for a job a refresh has just dropped.
    const job = rows().find((r) => r.id === opened.id) ?? opened;
    app.confirmDestructive({
      title: 'Cancel this batch?',
      body: cancelBody(job),
      label: 'Cancel batch',
      dismissLabel: 'Keep running',
      commitLabel: 'Cancel batch',
      busyLabel: 'Cancelling…',
      run: async () => {
        await app.cancelBatch(job.id);
        await load();
      },
      fallbackFocus: () => table ?? null,
    });
  };

  return (
    <div class="rs-page" style="display:flex;flex-direction:column;gap:24px;max-width:1200px">
      <div class="rs-wrap" style="display:flex;align-items:baseline;gap:8px">
        <div>
          <div class="section-title">Batches</div>
          {/* The one disclosure this page exists to make. */}
          <div class="t-caption" style="color:var(--text3);margin-top:4px">
            polyrouter stores no results — they stay with the provider until its retention window
            ends, and are streamed through on demand.
          </div>
        </div>
        <div class="t-caption" style="margin-left:auto;color:var(--text3)">
          {rows().length} shown · {active()} running
        </div>
      </div>

      {/* The origin filters the table and its count; the range frames the bridge's cards, so
          it goes with them. */}
      <div class="rs-batch-controls" data-testid="batch-controls">
        <div class="rs-batch-origin">
          <span id={originLabel} class="t-overline" style="color:var(--text3)">
            Origin
          </span>
          <div role="group" aria-labelledby={originLabel}>
            <Segmented
              options={ORIGINS}
              value={app.state.batchesOrigin}
              onChange={(origin) => app.setBatchesOrigin(origin)}
            />
          </div>
        </div>
        <Show when={app.state.batchesOrigin !== 'api'}>
          <div role="group" aria-label="Bridge figures range" data-testid="bridge-range">
            <RangeSelector
              value={app.state.bridgeSummary.range}
              onChange={(range) => void app.loadBridgeSummary(range)}
            />
          </div>
        </Show>
      </div>

      <Show when={surfaces() !== 'hidden'}>
        <Show
          when={surfaces() === 'show'}
          fallback={
            <div class="t-dense" style="color:var(--text3)" data-testid="bridge-no-activity">
              {BRIDGE_NO_ACTIVITY}
            </div>
          }
        >
          <div class="rs-bridge" data-testid="bridge-surfaces">
            <BridgeHeldBand now={now()} />
            <div class="rs-grid-2 rs-bridge-cards">
              <BridgeWaitCard now={now()} />
              <BridgeCostCard now={now()} />
            </div>
          </div>
        </Show>
      </Show>

      <Show when={failed()}>
        <div
          role="status"
          class="t-dense"
          style="padding:8px 12px;border:1px solid var(--border);border-radius:10px;background:var(--panel);color:var(--text2)"
        >
          {known()
            ? 'Could not refresh batches — showing the last known list.'
            : 'Could not refresh batches.'}
        </div>
      </Show>

      {/* A named group, focusable from script only: a cancelled row's landing spot (D8). */}
      <div
        ref={(el) => {
          table = el;
        }}
        class="panel rs-table-panel rs-table-batches"
        role="group"
        aria-label="Batches"
        tabindex="-1"
        style="overflow:hidden;border-radius:10px"
      >
        {/* Flat, one element per column in `COLUMNS` order: a narrowed form hides the head
            labels of the columns it moves to line two (design D11). */}
        <div class="table-head">
          <For each={COLUMNS}>
            {(c) => (
              <div
                class={FIGURE_COLUMNS.has(c) ? `${COLUMN_CLASS[c]} cell-figure` : COLUMN_CLASS[c]}
                title={c === '' ? undefined : c}
              >
                {c}
              </div>
            )}
          </For>
        </div>
        <Show
          when={rows().length > 0}
          fallback={
            <div class="t-dense" style="padding:16px;color:var(--text3)">
              {/* An empty answer, a first read and a failed one each say which they are. */}
              {known()
                ? EMPTY_LIST[app.state.batchesOrigin]
                : failed()
                  ? 'Batches couldn’t be loaded.'
                  : 'Loading…'}
            </div>
          }
        >
          <For each={rows()}>
            {(job) => (
              <Row job={job} superseded={superseded().has(job.id)} onCancel={() => cancel(job)} />
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}

/** The status dot and word. */
function StatusLine(props: { job: BatchJobDto }) {
  return (
    <span style="display:flex;align-items:center;gap:8px;min-width:0">
      <span
        aria-hidden="true"
        style={{
          width: '6px',
          height: '6px',
          'border-radius': '50%',
          flex: 'none',
          background: statusColor(props.job),
          ...(pulses(props.job) ? { animation: 'pulse 1.5s ease-in-out infinite' } : {}),
        }}
      />
      <span style="color:var(--text)">{statusLabel(props.job)}</span>
    </span>
  );
}

function Row(props: { job: BatchJobDto; superseded: boolean; onCancel: () => void }) {
  const job = (): BatchJobDto => props.job;
  const terminal = (): boolean => TERMINAL.has(job().status);
  const marker = (): string | null => bridgedJobMarker(job(), props.superseded);
  const done = (): number => job().counts.completed + job().counts.failed;
  const pct = (): number =>
    job().counts.total === 0 ? 0 : Math.min(100, Math.round((done() / job().counts.total) * 100));
  /** The wall time the CALLER experienced: to settlement if it ended, else to now. */
  const wall = (): number =>
    (job().terminalAt === null ? Date.now() : Date.parse(job().terminalAt!)) -
    Date.parse(job().submittedAt);

  return (
    <div class="rs-batch-row" data-batch-job={job().id}>
      {/* Priority one first — status, model, submitted, cost — then the second line's wrapper,
          then the row action, which stays on line one in every form. Explicit placement keeps
          today's column order on line one (design D11). */}
      <Cell label="Status">
        {/* A bridged job (an agent's interactive request the bridge turned into a batch job)
            carries a text marker under its status, and under that, in words, an answer that
            reached no agent or an attempt the walk replaced. The cell has ONE child, because
            each direct child of a priority cell is its own grid item; an `api` row keeps the
            bare line. */}
        <Show when={job().origin === 'bridge'} fallback={<StatusLine job={job()} />}>
          <span style="display:flex;flex-direction:column;align-items:flex-start;gap:4px;min-width:0">
            <StatusLine job={job()} />
            <span class="chip" style="white-space:nowrap" data-testid="batch-bridged">
              Bridged
            </span>
            <Show when={marker()}>
              {(words) => (
                <span style="font-size:0.6875rem;color:var(--text2)" data-testid="batch-marker">
                  {words()}
                </span>
              )}
            </Show>
          </span>
        </Show>
      </Cell>
      {/* Identifiers: cut with an end ellipsis on one line, keeping the full text as
          content and as the title (task 9.2). */}
      <Cell label="Model">
        <span
          class="mono cell-id"
          style="font-size:0.75rem;color:var(--text)"
          title={job().modelLabel ?? job().modelId}
        >
          {job().modelLabel ?? job().modelId}
        </span>
      </Cell>
      <Cell label="Submitted">
        <span class="figure" style="font-size:0.6875rem;color:var(--text3)">
          {fmtDateTime(job().submittedAt)}
        </span>
      </Cell>
      <Cell label="Cost">
        <span
          class="cell-figure"
          style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;min-width:0"
        >
          <Show
            when={terminal()}
            fallback={
              <>
                {/* A ceiling, not a charge. The caption is not decoration: without it
                    the number reads as money already spent (D13). A bound, so it reads
                    `≤ $x` at cents rounded UP, never down (adopt-figure-states D2), in
                    Ink 2; the bundled fonts carry U+2264 (D7). */}
                <span class="figure" style="font-size:0.6875rem;color:var(--text2)">
                  {job().reservedCeilingMicros === null
                    ? 'unbounded'
                    : `≤ ${ceilingMoney(job().reservedCeilingMicros!)}`}
                </span>
                <span style="font-size:0.6875rem;color:var(--text3)">{RESERVED_LABEL}</span>
              </>
            }
          >
            {/* The settled cost at four decimals, so it reconciles with its items in the
                Requests table (adopt-figure-states D2); a null one is `unpriced`. */}
            <span class="figure" style="font-size:0.6875rem;color:var(--text)">
              {(() => {
                // A measured zero settles as `$0.0000`; only null is unpriced.
                const micros = job().settledCostMicros;
                return micros === null ? (
                  <FigureText parts={UNPRICED_PARTS} />
                ) : (
                  money(micros, 'four')
                );
              })()}
            </span>
            {/* A bridged charge taken from estimated usage: the amount stays unmarked, and
                the caption beneath says what it is. */}
            <Show when={job().costEstimated && job().settledCostMicros !== null}>
              <span style="font-size:0.6875rem;color:var(--text3)">{ESTIMATED_CHARGE_LABEL}</span>
            </Show>
          </Show>
        </span>
      </Cell>
      <span class="rs-subline">
        <span class="rs-sub-p3">
          <Cell label="Provider">
            <span class="cell-id" title={job().providerLabel ?? job().providerId}>
              {job().providerLabel ?? job().providerId}
            </span>
          </Cell>
          <Cell label="Tier">
            <span class="cell-id" title={job().tierAssigned ?? undefined}>
              {job().tierAssigned ?? '—'}
            </span>
          </Cell>
          <Cell label="Results until">
            <Show
              when={job().resultsExpireAt}
              fallback={
                <span style="font-size:0.6875rem;color:var(--text3)">
                  retention unknown — check provider
                </span>
              }
            >
              {(iso) => (
                <span class="figure" style="font-size:0.6875rem;color:var(--text2)">
                  {fmtDate(iso())} · {job().providerLabel ?? job().providerId}
                </span>
              )}
            </Show>
          </Cell>
        </span>
        <span class="rs-sub-p2">
          <Cell label="Progress">
            <span style="display:flex;flex-direction:column;gap:4px;min-width:0;width:100%">
              <span
                class="rs-batch-bar"
                aria-hidden="true"
                data-series="focal"
                data-measure="batch-progress"
              >
                <span style={{ width: `${String(pct())}%` }} />
              </span>
              <span class="figure" style="font-size:0.6875rem;color:var(--text3)">
                {done()} / {job().counts.total}
              </span>
              {/* Two states where the raw count would mislead. A lost submission reads
                  `0 / N` — and the thing the user needs to know is what it cost: nothing for
                  a `/v1/batches` job, and for a bridged one whatever its view says. */}
              <Show when={failedSubmissionLine(job())}>
                {(line) => <span style="font-size:0.6875rem;color:var(--text3)">{line()}</span>}
              </Show>
              <Show when={job().status === 'submission_unknown'}>
                <span style="font-size:0.6875rem;color:var(--text3)">
                  reconciling with provider
                </span>
              </Show>
            </span>
          </Cell>
          <Cell label="Wall time">
            <span class="figure cell-figure" style="font-size:0.6875rem">
              {fmtElapsed(wall())}
            </span>
          </Cell>
        </span>
      </span>
      <Cell label="">
        <Show when={!terminal()}>
          {/* Every active row's button reads "Cancel", so on its own the name tells a
              screen-reader user nothing about WHICH batch they are about to abandon.
              The visible word stays short; the accessible name carries the job. */}
          <button
            type="button"
            class="btn-ghost btn-ghost--destructive"
            style="font:500 0.75rem/1rem 'Geist',sans-serif"
            aria-label={`Cancel batch on ${job().modelLabel ?? job().modelId}`}
            onClick={props.onCancel}
          >
            Cancel
          </button>
        </Show>
      </Cell>
    </div>
  );
}
