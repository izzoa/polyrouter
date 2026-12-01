import { Logger } from '@nestjs/common';
import {
  userPrincipal,
  type BridgeClosedClaim,
  type PersistenceMaintenance,
  type PersistencePort,
} from '@polyrouter/shared/server';
import { jobFailureReason } from '../notifications/notify.queue';
import type { ProxyMetrics } from '../observability/proxy-metrics';
import type { BatchService } from '../batch/batch.service';
import type { JobLeases } from '../batch/job-lease';
import type { BridgeRuntime } from './bridge.config';
import { endHopDueTurn, type TurnEndEffects } from './turn-end';

/** Abandoned turns closed per occurrence; the next one takes the rest, longest hop-due first. */
const ABANDONED_LIMIT = 100;

/** What the bridge's maintenance sweeps need, passed explicitly so the class is a plain object
 * and carries no module of its own: the sweeps read the instance-level maintenance accessors,
 * which only a controller-free module may import (tenant-isolation), so the scheduler that runs
 * them (the bridged poll lane, design D12) builds this from what it already holds. */
export interface BridgeSweepDeps {
  readonly db: PersistencePort;
  readonly maintenance: PersistenceMaintenance;
  readonly batch: Pick<BatchService, 'batchFor' | 'inFlightCreateIds'>;
  readonly rt: Pick<
    BridgeRuntime,
    'submissionUnknownMs' | 'redeliveryGraceMs' | 'claimTtlMs' | 'resubmitWindowMs' | 'turnTotalMs'
  >;
  /** The per-job lease the lane advances under: an abandoned turn is closed under its head's. */
  readonly leases: Pick<JobLeases, 'acquire'>;
  /** What the one winner of a turn's end does, as the waiters are wired. */
  readonly turnEnd: TurnEndEffects;
  /** The bridge's undelivered-work counter (design D19). Optional, so a sweep assembled without
   * metrics (a unit rig) still closes claims. */
  readonly metrics?: Pick<ProxyMetrics, 'recordBridgeUndelivered'>;
}

/**
 * The batch bridge's periodic maintenance (add-batch-bridge design D6, D10, D12), run by the
 * bridged poll lane. Each sweep is idempotent and safe to run from any occurrence: it acts on
 * what the database says now, and a row it has handled is never returned again.
 */
export class BridgeSweeps {
  private readonly logger = new Logger('BridgeSweeps');

  constructor(private readonly deps: BridgeSweepDeps) {}

  /**
   * Releases the claim of every bridged row still unadopted `BRIDGE_SUBMISSION_UNKNOWN_MS` after
   * submission (design D10): a retry is then new work instead of an attach to a job that may
   * never deliver. The row ITSELF stays `submission_unknown` and reserved, under the unchanged
   * 6 h reconciliation.
   *
   * - A row whose detached create is still running in this process is never released (the
   *   in-flight set is passed to the accessor), because a create can legitimately outlive the
   *   window under a provider's own first-byte timeout.
   * - A row whose open claim carries its owner's recorded cancel is never returned by the
   *   accessor, so it is neither closed nor marked here (U6 Q1).
   * - On an adapter whose listing echoes the job id, the row is also marked `cancel_requested`,
   *   so an orphan the reconciler later adopts by that identity is cancelled on adoption. On
   *   one that echoes nothing no cancel is requested: a match is not proof of identity.
   *
   * Returns the ids of the jobs whose claims it released.
   */
  async releaseUnadopted(now: Date = new Date()): Promise<string[]> {
    const released = await this.deps.maintenance.batchJobs.bridgeReleaseUnadopted(
      now,
      this.deps.rt.submissionUnknownMs,
      this.deps.batch.inFlightCreateIds(),
    );
    for (const claim of released) {
      // Each row is handled on its own: one provider that cannot be read must not leave the
      // rest of the released rows unmarked. The claim is already closed either way.
      try {
        const principal = userPrincipal(claim.ownerUserId);
        const provider = await this.deps.db.providers.findById(principal, claim.providerId);
        // A deleted provider: nothing to cancel there, and the poller fails the row
        // `provider_missing` on its next advance.
        if (provider === null) continue;
        const batch = await this.deps.batch.batchFor(principal, provider);
        if (batch.limits.echoesJobId) {
          await this.deps.db.batchJobs.update(principal, claim.id, { cancelRequested: true });
        }
      } catch (err) {
        // Ids only: the failure is the provider's or the adapter build's, never the digest's.
        this.logger.warn(
          `bridge claim ${claim.id} released but not marked for cancel: ${jobFailureReason(err)}`,
        );
      }
    }
    return released.map((c) => c.id);
  }

  /**
   * Closes every terminal claim that has outlived its window (design D6, *Windows*): at
   * `bridge_delivered_at + BRIDGE_REDELIVERY_GRACE_MS`, or, if its result was never delivered, at
   * `terminal_at + BRIDGE_CLAIM_TTL_MS`, either capped at the upstream's results retention. A
   * claim closed by a transient outcome closed at its transition and is not seen here; this
   * sweep closes the rest, including a claim that carried its owner's cancel through its
   * terminal transition. A closed claim never answers a lookup, and is never returned again.
   *
   * Returns what it closed, with whether each held a completed result nobody received (paid
   * work that was never delivered), which the bridge's metric counts.
   */
  async closeExpiredClaims(now: Date = new Date()): Promise<BridgeClosedClaim[]> {
    const closed = await this.deps.maintenance.batchJobs.bridgeCloseExpiredClaims(
      now,
      this.deps.rt.redeliveryGraceMs,
      this.deps.rt.claimTtlMs,
    );
    // The accessor returns each claim once, at the write that closes it, so counting here counts
    // each piece of paid work nobody received exactly once, however often the sweep runs.
    for (const claim of closed) {
      if (claim.undeliveredSuccess) await this.countUndelivered(claim);
    }
    return closed;
  }

  /** Raises the undelivered counter under the job's provider display name. The label is the name
   * of the provider the job ran on, or `unknown` once that provider row is gone: never an id. */
  private async countUndelivered(claim: BridgeClosedClaim): Promise<void> {
    let provider = 'unknown';
    try {
      const row = await this.deps.db.providers.findById(
        userPrincipal(claim.ownerUserId),
        claim.providerId,
      );
      if (row !== null) provider = row.name;
    } catch (err) {
      this.logger.warn(
        `bridge claim ${claim.id} closed undelivered; its provider could not be read: ${jobFailureReason(err)}`,
      );
    }
    this.deps.metrics?.recordBridgeUndelivered(provider);
  }

  /**
   * Closes every turn left hop-due past its deadline (add-bridge-fallback D4): an attempt ended
   * with a fallback trigger and no client came back with the request that could hop it. Nothing is
   * ever submitted for a turn nobody waits on, so no money is spent: the single-winner step ends
   * it, its claim closed, as `unattended`, under the head's job lease, so two lanes cannot both
   * act on it. One turn's failure is contained. Returns the ids of the heads this call ended.
   */
  async closeAbandonedHops(now: Date = new Date()): Promise<string[]> {
    const heads = await this.deps.maintenance.batchJobs.bridgeAbandonedHops(
      now,
      this.deps.rt.turnTotalMs,
      ABANDONED_LIMIT,
    );
    const ended: string[] = [];
    for (const head of heads) {
      const lease = await this.deps.leases.acquire(head.id);
      if (lease === null) continue;
      try {
        const won = await endHopDueTurn(
          this.deps.db,
          this.deps.turnEnd,
          userPrincipal(head.ownerUserId),
          head,
          { reason: 'unattended', closeClaim: true },
        );
        if (won) ended.push(head.id);
      } catch (err) {
        // The id and the failure class only. The head stays hop-due for the next occurrence.
        this.logger.warn(
          `bridge turn at ${head.id}: could not close the abandoned hop: ${jobFailureReason(err)}`,
        );
      } finally {
        await lease.release();
      }
    }
    return ended;
  }

  /**
   * NULLs the digest of every claim closed longer than `BRIDGE_RESUBMIT_WINDOW_MS` (design D6,
   * *Erasure*). The digest outlives its claim by exactly the window the resubmission cap counts a
   * closed claim over, so no row the cap still counts is erased. The row and every other column
   * stay. Returns how many digests it erased.
   */
  eraseDigests(now: Date = new Date()): Promise<number> {
    return this.deps.maintenance.batchJobs.bridgeEraseDigests(now, this.deps.rt.resubmitWindowMs);
  }
}
