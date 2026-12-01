/**
 * The judgments of the bridge's operating view (add-bridge-dashboard): SQL counts, this pure
 * module judges (the `calibration-evidence.ts` split), so each rule is testable without a
 * database. Nothing here reads a clock or a row.
 */
import {
  BRIDGE_HELD_ENTRY_CAP,
  BRIDGE_WAIT_ENTRY_CAP,
  type BridgeHeldView,
  type BridgeWaitEntry,
} from '@polyrouter/shared';
import type { BridgeHeldGroup, BridgeWaitGroup } from '@polyrouter/shared/server';

/** The owner's provider names and external model ids, by row id: what an entry is labelled
 * from. Built from owner-scoped lists only, never from upstream text on a job. */
export interface BridgeEntryLabels {
  readonly providers: ReadonlyMap<string, string>;
  readonly models: ReadonlyMap<string, string>;
}

/** The distinct job ids a page of request rows names: what the one batched facts read of the
 * listing is asked for (design D10). */
export function distinctJobIds(rows: readonly { readonly batchId: string | null }[]): string[] {
  return [...new Set(rows.flatMap((row) => (row.batchId === null ? [] : [row.batchId])))];
}

/** The persisted `(tier, provider, model)` of an entry. */
interface EntryKey {
  readonly tierAssigned: string | null;
  readonly providerId: string;
  readonly modelId: string;
}

/** An entry's identity as a view carries it: a deleted provider or model has a null label and
 * keeps its id, so it never hides its jobs. */
export function labelEntry(key: EntryKey, labels: BridgeEntryLabels) {
  return {
    tier: key.tierAssigned,
    providerId: key.providerId,
    providerLabel: labels.providers.get(key.providerId) ?? null,
    modelId: key.modelId,
    modelLabel: labels.models.get(key.modelId) ?? null,
  };
}

/** The held view from the store's groups (design D2): the totals are the ones over EVERY group,
 * the list is the first `BRIDGE_HELD_ENTRY_CAP`, and one more group means it was cut. */
export function foldHeld(
  groups: readonly BridgeHeldGroup[],
  labels: BridgeEntryLabels,
): Omit<BridgeHeldView, 'generatedAt'> {
  const overall = groups[0]?.overall;
  return {
    running: overall?.running ?? 0,
    awaiting: overall?.awaiting ?? 0,
    betweenEntries: overall?.betweenEntries ?? 0,
    oldestRunningAt: overall?.oldestRunningAt?.toISOString() ?? null,
    reservedCeilingMicros: overall?.reservedMicros ?? 0,
    unboundedRunning: overall?.unbounded ?? 0,
    entries: groups.slice(0, BRIDGE_HELD_ENTRY_CAP).map((g) => ({
      ...labelEntry(g, labels),
      running: g.running,
      awaiting: g.awaiting,
      betweenEntries: g.betweenEntries,
      oldestRunningAt: g.oldestRunningAt?.toISOString() ?? null,
    })),
    truncated: groups.length > BRIDGE_HELD_ENTRY_CAP,
  };
}

/**
 * The wait entries from the store's groups (design D3): a percentile is reported only at
 * `minSamples` completed jobs or more, so three samples are never read as a distribution; the
 * longest turnaround is absent only when nothing completed. The list is cut to
 * `BRIDGE_WAIT_ENTRY_CAP`, and one more group means it was cut.
 */
export function foldWait(
  rows: readonly BridgeWaitGroup[],
  minSamples: number,
): { entries: BridgeWaitGroup[]; truncated: boolean } {
  return {
    entries: rows.slice(0, BRIDGE_WAIT_ENTRY_CAP).map((row) => ({
      ...row,
      p50S: row.completed >= minSamples ? row.p50S : null,
      p90S: row.completed >= minSamples ? row.p90S : null,
      maxS: row.completed > 0 ? row.maxS : null,
    })),
    truncated: rows.length > BRIDGE_WAIT_ENTRY_CAP,
  };
}

/** The wait entries as the view carries them: each persisted triple with the owner's labels. */
export function labelWait(
  rows: readonly BridgeWaitGroup[],
  labels: BridgeEntryLabels,
): BridgeWaitEntry[] {
  return rows.map(({ tierAssigned, providerId, modelId, ...figures }) => ({
    ...labelEntry({ tierAssigned, providerId, modelId }, labels),
    ...figures,
  }));
}
