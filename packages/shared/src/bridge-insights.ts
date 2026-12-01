/**
 * The bridge's operating-view contracts (add-bridge-dashboard, design D18): what the dashboard
 * reads about bridged jobs. One definition for the server that answers and the client that
 * draws. Browser-safe (root entry), the `batch-jobs.ts` precedent.
 *
 * A bridged job is **held** while its claim is open: exactly the set a retry from its agent
 * would attach to. Nothing here carries a digest, a slot or a claim timestamp (the prompt-derived
 * value never leaves the database), and no field is a difference, a ratio or a percentage.
 * Money is integer micro-USD; instants are ISO strings; spans are seconds.
 */

import type { PriceSource } from './server/pricing/resolve';

/** The price sources that make a figure an estimate: the adjacent native channel and the
 * provider's own listed price. The server counts the compared turns priced from one of them by
 * this list; the dashboard marks a figure by `isEstimateSource`, and its test pins the two to
 * agree. */
export const BRIDGE_ESTIMATE_PRICE_SOURCES = [
  'native_family',
  'listed',
] as const satisfies readonly PriceSource[];

/** The fewest completed jobs an entry needs before a percentile is reported for it. */
export const BRIDGE_WAIT_MIN_SAMPLES = 10;

/** The most entries a wait answer lists; one more sets `truncated`. */
export const BRIDGE_WAIT_ENTRY_CAP = 50;

/** The most entries a held answer lists; one more sets `truncated`. The totals still count
 * every entry. */
export const BRIDGE_HELD_ENTRY_CAP = 20;

/** The held jobs of one entry: the persisted `(tier, provider, model)` of the jobs. A label is
 * null when its row is gone; the id stays, so a deleted provider does not hide its jobs. */
export interface BridgeHeldEntry {
  tier: string | null;
  providerId: string;
  providerLabel: string | null;
  modelId: string;
  modelLabel: string | null;
  /** Held and not finished. */
  running: number;
  /** Finished, waiting to be collected: held, terminal, no answer delivered yet, and not
   * waiting for a next entry. */
  awaiting: number;
  /** Finished, waiting for the walk's next entry. */
  betweenEntries: number;
  /** The earliest submission among the running jobs; null when none is running. */
  oldestRunningAt: string | null;
}

/** What the bridge holds right now. The totals count every entry, listed or not. */
export interface BridgeHeldView {
  generatedAt: string;
  running: number;
  awaiting: number;
  betweenEntries: number;
  oldestRunningAt: string | null;
  /** The reserved ceilings of the running jobs: reserved, not spent. A finished job's ceiling
   * is never part of it. */
  reservedCeilingMicros: number;
  /** Running jobs with no reserved ceiling. */
  unboundedRunning: number;
  entries: BridgeHeldEntry[];
  truncated: boolean;
}

/** How long one entry takes, over the bridged jobs submitted in a range. A turnaround is
 * terminal time minus submission time of a **completed** job; the open, failed and expired
 * counts stand beside it so a slow job is never hidden by the ones that finished. */
export interface BridgeWaitEntry {
  tier: string | null;
  providerId: string;
  providerLabel: string | null;
  modelId: string;
  modelLabel: string | null;
  completed: number;
  /** Null below `minSamples` completed jobs: too few for a distribution, never zero. */
  p50S: number | null;
  p90S: number | null;
  /** Null only when no job completed. */
  maxS: number | null;
  open: number;
  oldestOpenS: number | null;
  failed: number;
  expired: number;
  /** Cancelled by polyrouter at its per-attempt deadline. */
  deadlineCut: number;
}

/** The range view: the wait per entry, the recorded cost beside a stored synchronous estimate,
 * and the spend no agent received an answer for. */
export interface BridgeSummaryView {
  range: { from: string; to: string };
  wait: { minSamples: number; entries: BridgeWaitEntry[]; truncated: boolean };
  economics: {
    /** The turns compared: completed, with a stored estimate. */
    turns: number;
    paidMicros: number;
    syncEstimateMicros: number;
    notCompared: { noSynchronousRate: number; unknownOrEstimated: number };
    /** Compared turns priced from an estimate-grade price source on either side. */
    onEstimatedRates: number;
  };
  undelivered: {
    resultJobs: number;
    resultMicros: number;
    noResultJobs: number;
    noResultMicros: number;
  };
}

/** What the request listing says about the job of a bridged row. Facts only: `deliveredAt`
 * null with `claimOpen` true is waiting to be collected, and null with false is never
 * delivered. */
export interface BridgeRowFacts {
  submittedAt: string;
  terminalAt: string | null;
  /** When an answer about the job finished reaching the agent, an error answer included. */
  deliveredAt: string | null;
  /** Whether a retry from the agent would still reach the job. */
  claimOpen: boolean;
  /** Which attempt of its turn the job is, from 1; 1 for a single-attempt turn. A later one
   * served a turn that walked: these facts are that job's, not the turn's. */
  attempt: number;
}
