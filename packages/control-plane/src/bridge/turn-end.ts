import { Logger } from '@nestjs/common';
import { turnOf } from '@polyrouter/shared';
import {
  batchReservedEntries,
  nextBatchReservedEntry,
  userPrincipal,
  type BatchJobTurnRow,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import { attemptKindOf, recordBridgedTurn, type TurnParentSource } from '../batch/bridged-turn';
import type { ProxyMetrics } from '../observability/proxy-metrics';
import type { NotificationProducers } from '../producers/notification-producers';
import { loadRoutingSnapshot } from '../proxy/routing-snapshot';
import { closesAtTransition, type TerminalFacts } from './close-rule';
import { isDeadlineCut } from './deadline-rule';
import { providerKindOf } from './bridge-delivery';
import {
  endReasonOf,
  type AttemptOutcome,
  type TurnEndReason,
  type TurnOutcome,
} from './walk-rule';

// The end of a bridged TURN (add-bridge-fallback D4, D5, D10, D12, D15). Exactly one caller ends a
// turn, and that caller writes its rows, announces it and counts it, in that order:
//
// - the final attempt's own terminal transition (the poller's lane, or a rejected create), which
//   is a compare-and-set on the job row;
// - for a HOP-DUE head, whose walk is then stopped, a waiter at a failed gate, a waiter at a refused
//   hop, or the lane at the turn's deadline. All three can reach it, so one conditional update
//   decides who ends it: it clears the head's hop-due stamp, and only the caller that cleared it
//   goes on. A head whose stamp was cleared is never hop-due again.

/** One turn that has just ended. */
export interface EndedTurn {
  readonly principal: Principal;
  /** The turn's final attempt. */
  readonly final: BatchJobTurnRow;
  /** Why it ended without a result, or `delivered` / `cancelled`. */
  readonly reason: TurnOutcome;
  /** Where its parent row comes from; absent, it is rebuilt from the final attempt's job row,
   * which is how a hop-due head ended without another attempt is recorded. */
  readonly parent?: TurnParentSource;
}

/** What the one winner of a turn's end does, in this order. */
export interface TurnEndEffects {
  /** The turn's rows (D10), written before anything is announced. */
  record(turn: EndedTurn): Promise<void>;
  /** `bridge_failed` (D12): fire and forget, only for a turn that ended without a result and not
   * by its owner's cancel. */
  announce(turn: EndedTurn): void;
  /** The turn counted once, by how it ended (D15). */
  count(turn: EndedTurn): void;
}

/** What the effects are wired with. Every ender names all three, so none can differ by omission; a
 * rig assembled without notifications or metrics passes `undefined`. */
export interface TurnEndDeps {
  readonly db: PersistencePort;
  readonly producers: Pick<NotificationProducers, 'bridgeFailed'> | undefined;
  readonly metrics: Pick<ProxyMetrics, 'recordBridgeTurn'> | undefined;
}

const logger = new Logger('BridgeTurnEnd');

const classOf = (err: unknown): string =>
  err instanceof Error ? err.constructor.name : typeof err;

/** The tier's stored chain, by the key a job row carries; empty once the tier is gone. */
async function chainOf(db: PersistencePort, principal: Principal, tierKey: string | null) {
  const { snapshot } = await loadRoutingSnapshot(db, principal);
  const tier = snapshot.tiers.find((t) => t.key === tierKey);
  return tier === undefined ? [] : (snapshot.entriesByTierId.get(tier.id) ?? []);
}

/**
 * Emits `bridge_failed` for a turn (D12). It runs after the turn's rows are written and nobody
 * awaits it: a slow or failing channel, queue or read never delays settlement, the poller, a hop or
 * budget enforcement (invariant 11). Metadata only: the tier's key, counts, fixed words and the
 * turn's opaque id.
 */
async function announceFailure(
  db: PersistencePort,
  producers: NonNullable<TurnEndDeps['producers']>,
  turn: EndedTurn,
  reason: TurnEndReason,
): Promise<void> {
  const { final, principal } = turn;
  try {
    // How many entries the tier reserves now. A chain that cannot be read does not lose the notice.
    const entries = await chainOf(db, principal, final.tierAssigned)
      .then((chain) => batchReservedEntries(chain).length)
      .catch(() => 0);
    producers.bridgeFailed({
      ownerUserId: final.ownerUserId,
      agentId: final.agentId,
      tier: final.tierAssigned ?? '',
      attempts: final.bridgeAttempt ?? 1,
      entries,
      reason,
      lastKind: attemptKindOf(final),
      turnId: turnOf(final),
    });
  } catch (err) {
    logger.warn(`batch ${final.id}: could not announce the turn's end (${classOf(err)})`);
  }
}

/** The effects every ender is wired with, one object so a waiter and the lane cannot differ. */
export function turnEndEffects(deps: TurnEndDeps): TurnEndEffects {
  return {
    record: (turn) => recordBridgedTurn(deps.db, turn.final, turn.parent ?? { source: 'row' }),
    announce: (turn) => {
      const { producers } = deps;
      if (producers === undefined || turn.reason === 'delivered' || turn.reason === 'cancelled') {
        return;
      }
      void announceFailure(deps.db, producers, turn, turn.reason);
    },
    count: (turn) => deps.metrics?.recordBridgeTurn(turn.reason),
  };
}

/**
 * Runs the winner's effects. A failed write of the rows is logged by job id and class and stops
 * nothing: the turn has ended, no transition is undone and no waiter is kept waiting on it.
 */
export async function concludeTurn(effects: TurnEndEffects, turn: EndedTurn): Promise<void> {
  try {
    await effects.record(turn);
  } catch (err) {
    logger.error(`batch ${turn.final.id}: could not record the turn's rows (${classOf(err)})`);
  }
  effects.announce(turn);
  effects.count(turn);
}

/**
 * How a turn that ends at an attempt's own terminal transition ended (D12, D15), by the walk's one
 * rule (`endReasonOf`). The chain and the turn's deadline are read only where the answer needs
 * them: a result, a cancel and a failure of the request itself need neither. The transition has
 * already committed, so a read that fails here never undoes it: the turn reads `exhausted`.
 */
export async function attemptTurnOutcome(
  db: PersistencePort,
  row: Pick<BatchJobTurnRow, 'id' | 'ownerUserId' | 'tierAssigned' | 'bridgeEntryPosition'>,
  outcome: AttemptOutcome,
  walk: { readonly minRemainingMs: number; readonly turnDeadline: () => Promise<Date> },
): Promise<TurnOutcome> {
  const reasonWith = (hasNextEntry: boolean, remainingMs: number) =>
    endReasonOf({
      by: 'attempt',
      outcome,
      hasNextEntry,
      remainingMs,
      minRemainingMs: walk.minRemainingMs,
    });
  const unread = reasonWith(false, Number.POSITIVE_INFINITY);
  if (unread === null) {
    return outcome.completed > 0 && !outcome.ownerCancel ? 'delivered' : 'cancelled';
  }
  if (unread !== 'exhausted') return unread;
  try {
    const remainingMs = (await walk.turnDeadline()).getTime() - Date.now();
    const chain = await chainOf(db, userPrincipal(row.ownerUserId), row.tierAssigned);
    const position = row.bridgeEntryPosition;
    const hasNext = position !== null && nextBatchReservedEntry(chain, position) !== null;
    return reasonWith(hasNext, remainingMs) ?? 'cancelled';
  } catch (err) {
    logger.warn(`batch ${row.id}: could not judge why the turn ended (${classOf(err)})`);
    return unread;
  }
}

/**
 * Whether ending a turn on this hop-due head closes its claim: `batch-bridge`'s own rule for a
 * final attempt of that outcome, read from the row as the walk left it. A transient outcome closes
 * at once; a failed item of a deterministic kind (`permission`, `unknown_model`) keeps its claim on
 * the fixed windows and is redelivered. Whether results were gone is not stored on the row, so a
 * completed head with no item reads as one whose results held no line of its own.
 */
export function closesOnTurnEnd(head: BatchJobTurnRow): boolean {
  return closesAtTransition({
    // A hop-due head is terminal.
    status: head.status as TerminalFacts['status'],
    completed: head.completedCount,
    failed: head.failedCount,
    itemKind: providerKindOf(head.errorKind),
    resultsGone: false,
    ownerCancel: head.cancelRequested && head.bridgeClosedAt === null,
    hopDue: false,
    deadlineCut: isDeadlineCut(head),
  });
}

/**
 * Ends a hop-due head (D4), the single-winner step. True for the one caller that won it, which has
 * then run the turn's effects. A loser changes nothing and reads the new state: the head may have
 * been ended by another, or hopped past.
 */
export async function endHopDueTurn(
  db: Pick<PersistencePort, 'bridge'>,
  effects: TurnEndEffects,
  principal: Principal,
  head: { readonly id: string },
  opts: { readonly reason: TurnEndReason; readonly closeClaim: boolean },
): Promise<boolean> {
  const won = await db.bridge.endHopDue(principal, head.id, { closeClaim: opts.closeClaim });
  if (won === null) return false;
  await concludeTurn(effects, { principal, final: won, reason: opts.reason });
  return true;
}
