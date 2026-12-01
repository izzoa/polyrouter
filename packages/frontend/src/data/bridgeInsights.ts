/**
 * The batch bridge's operating view, in words (add-bridge-dashboard D2, D3, D6, D7, D16, D17):
 * what the held band, the Wait by entry card and the cost card say, from the two bridge reads.
 * Pure, no DOM and no clock of its own: the page draws what these return and formats nothing
 * itself.
 *
 * The wording states records and blames no one. The cost card carries two figures and the
 * reader weighs them: nothing here subtracts one from the other, and no reserved amount enters
 * it.
 */
import {
  BRIDGE_WAIT_ENTRY_CAP,
  isBatchJobTerminal,
  type BatchJobStatus,
  type BridgeHeldEntry,
  type BridgeHeldView,
  type BridgeSummaryView,
  type BridgeWaitEntry,
} from '@polyrouter/shared';
import type { Range } from '../types';
import type { BatchJobDto, BatchOriginFilter } from './api';
import { fmtElapsed } from './batchBand';
import { fmtHourMinute } from './catalog';
import {
  ceilingMoney,
  EST_PARTS,
  money,
  RESERVED_LABEL,
  SYNC_ESTIMATE_CAPTION,
  type FigurePart,
} from './figures';

/** The summary's slow poll while the Batches page is mounted and visible (D16). It stays well
 * under the age at which a retained figure is called stale (`data/staleness.ts`), so a card whose
 * reads succeed never reads as stale between two of them. */
export const BRIDGE_SUMMARY_POLL_MS = 30_000;

/** The held entries listed before the rest sit behind `Show all N`. */
export const HELD_ENTRIES_SHOWN = 5;
/** The same button once every entry is shown. */
export const HELD_FEWER = 'Show fewer';

export const HELD_TITLE = 'Held for agents';
export const HELD_EMPTY = 'Nothing is held for an agent right now.';
/** What the band is loading, as the skeleton's hidden text finishes it. */
export const HELD_LOADING = 'held jobs';
export const HELD_FAILED = 'Held jobs couldn’t be loaded. Routing is unaffected.';
/** Under the held entries when the read lists only some of them. */
export const HELD_MORE = 'and more';

export const WAIT_TITLE = 'Wait by entry';
export const WAIT_EMPTY = 'No bridged turns in this range.';
export const WAIT_LOADING = 'bridged wait';
export const WAIT_FAILED = 'Bridged wait couldn’t be loaded. Routing is unaffected.';
export const WAIT_ENTRY_LABEL = 'Entry';
export const TOO_FEW_TURNS = 'too few turns for percentiles';
export const WAIT_CAPPED = `Showing the ${String(BRIDGE_WAIT_ENTRY_CAP)} entries with the most turns.`;
export const WAIT_COLUMNS = {
  turns: 'Turns',
  p50: 'p50',
  p90: 'p90',
  longest: 'Longest',
} as const;

export const COST_TITLE = 'Cost and a synchronous estimate';
export const COST_EMPTY = 'No completed bridged turns in this range.';
export const COST_LOADING = 'bridge cost';
export const COST_FAILED = 'Bridge cost couldn’t be loaded. Routing is unaffected.';
export const NONE_COMPARED = 'No turn in this range could be compared.';
export const PAID_LABEL = 'Recorded batch cost';
export const ESTIMATE_LABEL = 'Same tokens at synchronous rates (estimate)';

export const UNDELIVERED_TITLE = 'Charged for answers no agent received';
export const UNDELIVERED_NONE = 'None in this range.';
export const RESULT_NEVER_COLLECTED = 'Result never collected';
export const CHARGED_WITHOUT_RESULT = 'Charged without a result, at an estimate';

/** The words a bridged job's Status cell carries beside `Bridged`. */
export const NEVER_DELIVERED = 'Never delivered';
export const SUPERSEDED = 'Superseded by the next entry';

/** A failed submission's line. The first is the `/v1/batches` line, kept as it was: such a job
 * that never reached the provider cost nothing. A bridged job's line follows what its view says
 * it was charged, and says nothing of the charge where that is unknown. */
export const SUBMISSION_LOST_API = 'submission lost — nothing charged';
export const SUBMISSION_LOST_UNCHARGED = 'Submission lost. Nothing charged.';
export const SUBMISSION_UNCONFIRMED_ESTIMATE =
  'Submission could not be confirmed. The provider may have run it, so an estimate is charged.';
export const SUBMISSION_LOST_BARE = 'Submission lost.';
export const SUBMISSION_UNCONFIRMED_BARE = 'Submission could not be confirmed.';

/** The one sentence the three surfaces collapse to for an owner with no bridge activity. */
export const BRIDGE_NO_ACTIVITY = 'No bridged requests in this range.';

const RANGE_WORDS: Readonly<Record<Range, string>> = {
  '24h': 'the last 24 hours',
  '7d': 'the last 7 days',
  '30d': 'the last 30 days',
};

/** What the wait card measures, over which jobs. */
export function waitCaption(range: Range): string {
  return `Completed turns only, as polyrouter observed them, for jobs submitted in ${RANGE_WORDS[range]}.`;
}

/** When the figures on screen were read. */
export const readAtText = (loadedAt: number): string => `read ${fmtHourMinute(loadedAt)}`;

/** The caption of retained figures that have aged or failed to refresh. */
export const staleText = (loadedAt: number): string => `as of ${fmtHourMinute(loadedAt)} · stale`;

/* ---- shared words ---------------------------------------------------------------- */

const counted = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

/** A span in seconds in the page's duration format (`45s`, `38m`, `6h 2m`). */
const span = (seconds: number): string => fmtElapsed(seconds * 1000);

type Entry = Pick<
  BridgeHeldEntry,
  'tier' | 'providerId' | 'providerLabel' | 'modelId' | 'modelLabel'
>;

const entryKey = (e: Entry): string => JSON.stringify([e.tier, e.providerId, e.modelId]);

/** `provider · tier key`, each a stored label or, where its row is gone, its id. */
const entryDetail = (e: Entry): string =>
  [e.providerLabel ?? e.providerId, ...(e.tier === null ? [] : [`tier ${e.tier}`])].join(' · ');

/** `model · provider · tier key`: the entry's whole name. */
const entryName = (e: Entry): string => `${e.modelLabel ?? e.modelId} · ${entryDetail(e)}`;

/* ---- the held band --------------------------------------------------------------- */

export interface HeldEntryView {
  readonly key: string;
  /** The entry's whole name, also its `title` where the line cuts it short. */
  readonly name: string;
  /** `2 running`, then the waiting and between-entries counts where non-zero. */
  readonly counts: readonly string[];
  /** `oldest 2h 14m`, or null when none of the entry's jobs is running. */
  readonly oldest: string | null;
}

export interface HeldBandView {
  /** Nothing is held at all: the measured zero, said by `HELD_EMPTY`. */
  readonly empty: boolean;
  readonly counts: readonly string[];
  /** The running jobs' reserved ceilings with their fixed label, or null when no running job
   * has a ceiling: a bound of `$0.00` would be untrue of a job with none. */
  readonly reserved: { readonly amount: string; readonly label: string } | null;
  /** `1 job has no ceiling`, or null. */
  readonly unbounded: string | null;
  readonly entries: readonly HeldEntryView[];
  /** `Show all N`, or null when every listed entry shows at once. */
  readonly showAll: string | null;
  /** `and more`, or null when the read lists every entry. */
  readonly more: string | null;
}

/** Whether the bridge holds no job at all: none running, none waiting to be collected and none
 * between entries. */
const holdsNothing = (view: BridgeHeldView): boolean =>
  view.running + view.awaiting + view.betweenEntries === 0;

const ageOf = (since: string, now: number): string => fmtElapsed(now - Date.parse(since));

export function heldBandView(view: BridgeHeldView, now: number): HeldBandView {
  return {
    empty: holdsNothing(view),
    counts: [
      `${String(view.running)} running`,
      ...(view.awaiting > 0 ? [`${String(view.awaiting)} finished, waiting to be collected`] : []),
      // A turn between entries is a fact of its own, never part of the waiting count: nothing
      // of it is finished for an agent to collect.
      ...(view.betweenEntries > 0
        ? [
            counted(
              view.betweenEntries,
              'request between entries, waiting for the next one to be tried',
              'requests between entries, waiting for the next one to be tried',
            ),
          ]
        : []),
      ...(view.oldestRunningAt === null
        ? []
        : [`oldest running ${ageOf(view.oldestRunningAt, now)}`]),
    ],
    reserved:
      view.running > view.unboundedRunning
        ? { amount: `≤ ${ceilingMoney(view.reservedCeilingMicros)}`, label: RESERVED_LABEL }
        : null,
    unbounded:
      view.unboundedRunning > 0
        ? counted(view.unboundedRunning, 'job has no ceiling', 'jobs have no ceiling')
        : null,
    entries: view.entries.map((e) => ({
      key: entryKey(e),
      name: entryName(e),
      counts: [
        `${String(e.running)} running`,
        ...(e.awaiting > 0 ? [`${String(e.awaiting)} waiting to be collected`] : []),
        ...(e.betweenEntries > 0 ? [`${String(e.betweenEntries)} between entries`] : []),
      ],
      oldest: e.oldestRunningAt === null ? null : `oldest ${ageOf(e.oldestRunningAt, now)}`,
    })),
    showAll:
      view.entries.length > HELD_ENTRIES_SHOWN ? `Show all ${String(view.entries.length)}` : null,
    more: view.truncated ? HELD_MORE : null,
  };
}

/* ---- the Wait by entry card ------------------------------------------------------ */

export interface WaitRowView {
  readonly key: string;
  /** The model, as the row's first cell reads it. */
  readonly label: string;
  /** The provider and tier under it, so two entries of one model are told apart. */
  readonly detail: string;
  /** The entry's whole name, for the cell's `title`. */
  readonly name: string;
  readonly turns: string;
  /** Null draws no figure: neither a dash, which means pending, nor a zero, which is a
   * measurement. */
  readonly p50: string | null;
  readonly p90: string | null;
  readonly longest: string | null;
  /** `too few turns for percentiles`, or null. */
  readonly tooFew: string | null;
  /** The tail the percentiles cannot show: `2 open · oldest 2h 14m · 1 failed · 0 expired`, then
   * the jobs cut at their deadline where there are any. */
  readonly tail: string;
}

export function waitRowView(entry: BridgeWaitEntry, minSamples: number): WaitRowView {
  const enough = entry.completed >= minSamples;
  return {
    key: entryKey(entry),
    label: entry.modelLabel ?? entry.modelId,
    detail: entryDetail(entry),
    name: entryName(entry),
    turns: String(entry.completed),
    p50: enough && entry.p50S !== null ? span(entry.p50S) : null,
    p90: enough && entry.p90S !== null ? span(entry.p90S) : null,
    longest: entry.maxS === null ? null : span(entry.maxS),
    tooFew: enough ? null : TOO_FEW_TURNS,
    tail: [
      `${String(entry.open)} open`,
      ...(entry.open > 0 && entry.oldestOpenS !== null
        ? [`oldest ${span(entry.oldestOpenS)}`]
        : []),
      `${String(entry.failed)} failed`,
      `${String(entry.expired)} expired`,
      // A count of its own: a job cut at its deadline never finished, so it is in no percentile.
      ...(entry.deadlineCut > 0
        ? [counted(entry.deadlineCut, 'cut at its deadline', 'cut at their deadline')]
        : []),
    ].join(' · '),
  };
}

/* ---- the cost card --------------------------------------------------------------- */

export interface EconomicsFigure {
  readonly label: string;
  readonly parts: readonly FigurePart[];
}

export interface EconomicsView {
  /** The range holds no completed bridged turn, or null. */
  readonly empty: string | null;
  /** The two figures, side by side; null when no turn was compared. */
  readonly figures: {
    readonly paid: EconomicsFigure;
    readonly estimate: EconomicsFigure;
  } | null;
  /** Turns completed but none could be compared, or null. */
  readonly noneCompared: string | null;
  /** `38 turns compared`, or null. */
  readonly compared: string | null;
  /** The turns left out, each reason in words, so none disappears unsaid. */
  readonly notCompared: { readonly count: string; readonly reasons: readonly string[] } | null;
  /** `4 of the turns used an estimated rate`, or null. */
  readonly estimatedRates: string | null;
  /** The method and its limit, wherever the figures are drawn. */
  readonly caption: string | null;
}

export function economicsView(economics: BridgeSummaryView['economics']): EconomicsView {
  const { turns, notCompared } = economics;
  const { noSynchronousRate, unknownOrEstimated } = notCompared;
  const left = noSynchronousRate + unknownOrEstimated;
  const compared = turns > 0;
  return {
    empty: !compared && left === 0 ? COST_EMPTY : null,
    figures: compared
      ? {
          paid: {
            label: PAID_LABEL,
            parts: [{ text: money(economics.paidMicros, 'four'), tone: 'slot' }],
          },
          estimate: {
            label: ESTIMATE_LABEL,
            parts: [
              { text: money(economics.syncEstimateMicros, 'four'), tone: 'slot' },
              ...EST_PARTS,
            ],
          },
        }
      : null,
    noneCompared: !compared && left > 0 ? NONE_COMPARED : null,
    compared: compared ? counted(turns, 'turn compared', 'turns compared') : null,
    notCompared:
      left === 0
        ? null
        : {
            count: `${String(left)} not compared`,
            reasons: [
              ...(noSynchronousRate > 0
                ? [
                    counted(
                      noSynchronousRate,
                      'has no synchronous rate recorded',
                      'have no synchronous rate recorded',
                    ),
                  ]
                : []),
              ...(unknownOrEstimated > 0
                ? [
                    counted(
                      unknownOrEstimated,
                      'has usage or a rate that is unknown or estimated',
                      'have usage or a rate that is unknown or estimated',
                    ),
                  ]
                : []),
            ],
          },
    estimatedRates:
      compared && economics.onEstimatedRates > 0
        ? `${String(economics.onEstimatedRates)} of the turns used an estimated rate`
        : null,
    caption: compared ? SYNC_ESTIMATE_CAPTION : null,
  };
}

/* ---- undelivered spend ----------------------------------------------------------- */

export interface UndeliveredLine {
  readonly label: string;
  /** `2 jobs`. */
  readonly jobs: string;
  readonly amount: string;
}

export interface UndeliveredView {
  /** `None in this range.` when both lines are zero, and then no line is drawn. */
  readonly none: string | null;
  readonly lines: readonly UndeliveredLine[];
}

const undeliveredLine = (label: string, jobs: number, micros: number): UndeliveredLine => ({
  label,
  jobs: counted(jobs, 'job', 'jobs'),
  amount: money(micros, 'four'),
});

export function undeliveredView(undelivered: BridgeSummaryView['undelivered']): UndeliveredView {
  const { resultJobs, resultMicros, noResultJobs, noResultMicros } = undelivered;
  if (resultJobs + noResultJobs === 0) return { none: UNDELIVERED_NONE, lines: [] };
  return {
    none: null,
    lines: [
      undeliveredLine(RESULT_NEVER_COLLECTED, resultJobs, resultMicros),
      undeliveredLine(CHARGED_WITHOUT_RESULT, noResultJobs, noResultMicros),
    ],
  };
}

/* ---- a bridged job's row --------------------------------------------------------- */

/** The jobs of one listed page that a later attempt of their turn replaced. The list orders
 * active jobs first and then the newest, and a later attempt is submitted after the one it
 * replaced, so a page that holds an attempt holds its successor too. */
export function supersededJobIds(
  jobs: readonly Pick<BatchJobDto, 'id' | 'turnId' | 'attempt'>[],
): ReadonlySet<string> {
  const latest = new Map<string, number>();
  for (const job of jobs) {
    if (job.turnId === undefined) continue;
    latest.set(job.turnId, Math.max(latest.get(job.turnId) ?? 0, job.attempt ?? 1));
  }
  return new Set(
    jobs
      .filter((j) => j.turnId !== undefined && (j.attempt ?? 1) < (latest.get(j.turnId) ?? 0))
      .map((j) => j.id),
  );
}

/** What a job's Status cell says beside `Bridged`, if anything. A superseded attempt's answer
 * was never the turn's, so it is never `Never delivered`; an ended job whose claim is still open
 * is waiting to be collected, so it is not either. */
export function bridgedJobMarker(
  job: Pick<BatchJobDto, 'origin' | 'status' | 'claimOpen' | 'deliveredAt'>,
  superseded: boolean,
): string | null {
  if (job.origin !== 'bridge') return null;
  if (superseded) return SUPERSEDED;
  const ended = isBatchJobTerminal(job.status as BatchJobStatus);
  return ended && !job.claimOpen && job.deliveredAt === null ? NEVER_DELIVERED : null;
}

/** The line under a job whose submission failed, or null for every other job. */
export function failedSubmissionLine(
  job: Pick<BatchJobDto, 'origin' | 'errorKind' | 'settledCostMicros' | 'costEstimated'>,
): string | null {
  const { errorKind } = job;
  if (errorKind !== 'submit_lost' && errorKind !== 'submit_unresolved') return null;
  if (job.origin !== 'bridge') return SUBMISSION_LOST_API;
  if (job.costEstimated) return SUBMISSION_UNCONFIRMED_ESTIMATE;
  if (job.settledCostMicros === 0) return SUBMISSION_LOST_UNCHARGED;
  // The charge is unknown, so nothing is said about it.
  return errorKind === 'submit_lost' ? SUBMISSION_LOST_BARE : SUBMISSION_UNCONFIRMED_BARE;
}

/* ---- when the surfaces show ------------------------------------------------------ */

/** `hidden`: the API filter is on, so nothing about the bridge is drawn. `collapsed`: both reads
 * answered and the bridge has no activity. `show`: each surface draws its own state. */
export type BridgeSurfacesState = 'hidden' | 'collapsed' | 'show';

export function bridgeSurfacesState(
  filter: BatchOriginFilter,
  held: { readonly data: BridgeHeldView | null; readonly error: string | null },
  summary: { readonly data: BridgeSummaryView | null; readonly error: string | null },
): BridgeSurfacesState {
  if (filter === 'api') return 'hidden';
  // A failed or unanswered read is unknown, never "no activity".
  if (held.error !== null || summary.error !== null) return 'show';
  if (held.data === null || summary.data === null) return 'show';
  // Every bridged job submitted in the range has a wait entry, whatever its outcome.
  return holdsNothing(held.data) && summary.data.wait.entries.length === 0 ? 'collapsed' : 'show';
}
