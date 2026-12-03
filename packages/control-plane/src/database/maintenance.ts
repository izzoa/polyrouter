import {
  and,
  asc,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { BATCH_JOB_TERMINAL_STATUSES } from '@polyrouter/shared';
import {
  batchJobs,
  models,
  providers,
  type BatchJobMaintenance,
  type ModelMaintenance,
  type PersistenceMaintenance,
  type ProviderMaintenance,
  type ReservationMaintenance,
} from '@polyrouter/shared/server';
import type { Db } from './database.internal';
import {
  createPlanUsageSampleMaintenance,
  listPlanUsageScheduled,
} from './plan-usage-samples.queries';

/** Instance-level model maintenance (add-model-variant-detection). NOT
 * principal-scoped by design: it re-derives each model's classification from
 * THAT model's own provider (the join below), so no value is ever computed from,
 * or written on behalf of, another tenant. It holds no policy — the caller passes
 * the pure derivation, so the token allowlist and the host->family map stay in
 * one shared module instead of being re-expressed (and drifting) in SQL. */
function createModelMaintenance(db: Db): ModelMaintenance {
  return {
    async classifyVariants(derive) {
      const rows = await db
        .select({
          id: models.id,
          externalModelId: models.externalModelId,
          variant: models.variant,
          providerBaseUrl: providers.baseUrl,
        })
        .from(models)
        .innerJoin(providers, eq(models.providerId, providers.id));
      let updated = 0;
      for (const row of rows) {
        const next = derive({
          providerBaseUrl: row.providerBaseUrl,
          externalModelId: row.externalModelId,
        });
        // Write ONLY on a real difference: a converged database takes zero writes,
        // which is what makes running this on every boot safe.
        if (next === row.variant) continue;
        await db.update(models).set({ variant: next }).where(eq(models.id, row.id));
        updated += 1;
      }
      return { scanned: rows.length, updated };
    },
  };
}

const TERMINAL_LIST = sql.raw(BATCH_JOB_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', '));
const notTerminal = () => sql`${batchJobs.status} NOT IN (${TERMINAL_LIST})`;

/** The poller's sweep (add-batch-inference D19): non-terminal jobs across owners,
 * each carrying its owner. Deliberately a LIST, never a by-id read — the poller
 * acts on what it swept, under the principal it derives from each row. */
function createBatchJobMaintenance(db: Db): BatchJobMaintenance {
  return {
    async listNonTerminal(limit, opts = {}) {
      const conds: SQL[] = [notTerminal()];
      if (opts.bridgedPolledBefore !== undefined) {
        assertInstant(opts.bridgedPolledBefore, 'bridgedPolledBefore');
        // The main sweep leaves a bridged row to its own lane while that lane keeps up
        // (design D12): a never-polled row counts from its submission, so a lane that never
        // started still has every row picked up once it is old enough.
        conds.push(
          sql`(${batchJobs.origin} <> 'bridge' OR COALESCE(${batchJobs.lastPolledAt}, ${batchJobs.submittedAt}) < ${opts.bridgedPolledBefore.toISOString()}::timestamptz)`,
        );
      }
      return db
        .select()
        .from(batchJobs)
        .where(and(...conds))
        .orderBy(asc(batchJobs.updatedAt), asc(batchJobs.id))
        .limit(Math.max(0, limit));
    },

    // add-batch-bridge (design D12): the bridged lane's read. The predicate is exactly
    // `batch_job_bridge_lane_idx`'s, and the ordering is that index's (`NULLS FIRST` is spelled
    // out because ascending order defaults to NULLS LAST): never-polled rows, then the
    // longest-unpolled. `id` makes the order total.
    async bridgeLaneRows(limit) {
      return db
        .select()
        .from(batchJobs)
        .where(and(eq(batchJobs.origin, 'bridge'), notTerminal()))
        .orderBy(sql`${batchJobs.lastPolledAt} ASC NULLS FIRST`, asc(batchJobs.id))
        .limit(Math.max(0, limit));
    },

    // add-batch-admission-limits (design D5): the admission heal's read of other owners' rows. The
    // predicate and the order are `batch_job_active_idx`'s (non-terminal, `updated_at`, with `id`
    // making the order total), so it reads the small live set and never the terminal history. The
    // projection IS the contract: six ids and integers, spelled out one by one so that no column
    // added to the table later can ride along, and no digest, upstream id, price or tier key is
    // ever selected. It returns plain objects, never a `BatchJobRow`.
    async admissionHolds(limit) {
      return db
        .select({
          ownerUserId: batchJobs.ownerUserId,
          providerId: batchJobs.providerId,
          modelId: batchJobs.modelId,
          id: batchJobs.id,
          itemCount: batchJobs.itemCount,
          estimatedInputTokens: batchJobs.estimatedInputTokens,
        })
        .from(batchJobs)
        .where(notTerminal())
        .orderBy(asc(batchJobs.updatedAt), asc(batchJobs.id))
        .limit(Math.max(0, limit));
    },

    // Design D6, *Windows*: a terminal claim answers until `bridge_delivered_at + grace`, or
    // `terminal_at + ttl` if it was never delivered, either capped at `results_expire_at`.
    // Measured against the caller's `now`, so one sweep and its test share a clock.
    async bridgeCloseExpiredClaims(now, graceMs, ttlMs) {
      assertInstant(now, 'now');
      assertDuration(graceMs, 'graceMs');
      assertDuration(ttlMs, 'ttlMs');
      const closesAt = sql`LEAST(
        CASE WHEN ${batchJobs.bridgeDeliveredAt} IS NOT NULL
          THEN ${batchJobs.bridgeDeliveredAt} + (${graceMs}::double precision * interval '1 millisecond')
          ELSE ${batchJobs.terminalAt} + (${ttlMs}::double precision * interval '1 millisecond')
        END,
        COALESCE(${batchJobs.resultsExpireAt}, 'infinity'::timestamptz)
      )`;
      const rows = await db
        .update(batchJobs)
        .set({ bridgeClosedAt: now })
        .where(
          and(
            eq(batchJobs.origin, 'bridge'),
            isNull(batchJobs.bridgeClosedAt),
            // A hop-due head is a live turn (add-bridge-fallback D4): no fixed window closes it.
            isNull(batchJobs.bridgeHopDueAt),
            sql`${batchJobs.status} IN (${TERMINAL_LIST})`,
            sql`${closesAt} <= ${now.toISOString()}::timestamptz`,
          ),
        )
        .returning({
          id: batchJobs.id,
          ownerUserId: batchJobs.ownerUserId,
          providerId: batchJobs.providerId,
          // Paid work nobody received: the job completed an item and no response ever carried
          // it. (A RETURNING list reads the updated row; neither column is touched.)
          undeliveredSuccess: sql<boolean>`(${batchJobs.status} = 'completed' AND ${batchJobs.completedCount} > 0 AND ${batchJobs.bridgeDeliveredAt} IS NULL)`,
        });
      return rows;
    },

    // add-bridge-fallback (design D8): the predicate is `batch_job_bridge_deadline_idx`'s, so
    // the scan reads only live bridged rows that carry a deadline.
    async bridgeDeadlineDue(now, limit) {
      assertInstant(now, 'now');
      return db
        .select()
        .from(batchJobs)
        .where(
          and(
            eq(batchJobs.origin, 'bridge'),
            notTerminal(),
            isNotNull(batchJobs.bridgeDeadlineAt),
            lte(batchJobs.bridgeDeadlineAt, now),
            isNotNull(batchJobs.upstreamBatchId),
            // A match-adopted id whose echo never verified may be a stranger's: never cancelled.
            eq(batchJobs.bridgeEchoUnverified, false),
          ),
        )
        .orderBy(asc(batchJobs.bridgeDeadlineAt), asc(batchJobs.id))
        .limit(Math.max(0, limit));
    },

    // add-bridge-fallback (design D4): a hop-due head nobody came back for. The turn's start is
    // attempt 1's submission, joined by the turn id (a row from before the walk is its own turn).
    async bridgeAbandonedHops(now, turnTotalMs, limit) {
      assertInstant(now, 'now');
      assertDuration(turnTotalMs, 'turnTotalMs');
      const first = alias(batchJobs, 'turn_first');
      const rows = await db
        .select({ head: batchJobs })
        .from(batchJobs)
        .innerJoin(
          first,
          and(
            eq(first.id, sql`COALESCE(${batchJobs.bridgeTurnId}, ${batchJobs.id})`),
            eq(first.ownerUserId, batchJobs.ownerUserId),
          ),
        )
        .where(
          and(
            eq(batchJobs.origin, 'bridge'),
            isNotNull(batchJobs.bridgeHopDueAt),
            isNull(batchJobs.bridgeClosedAt),
            sql`${first.submittedAt} + (${turnTotalMs}::double precision * interval '1 millisecond') <= ${now.toISOString()}::timestamptz`,
          ),
        )
        .orderBy(asc(batchJobs.bridgeHopDueAt), asc(batchJobs.id))
        .limit(Math.max(0, limit));
      return rows.map((r) => r.head);
    },

    // Design D10: a still-unadopted bridged row whose create is no longer in flight, and whose
    // open claim carries no owner's cancel, loses its claim at `submitted_at + window`. The row
    // itself stays as it is (still `submission_unknown`, still reserved).
    async bridgeReleaseUnadopted(now, windowMs, inFlight) {
      assertInstant(now, 'now');
      assertDuration(windowMs, 'windowMs');
      const cutoff = new Date(now.getTime() - windowMs);
      const conds: SQL[] = [
        eq(batchJobs.origin, 'bridge'),
        isNull(batchJobs.bridgeClosedAt),
        isNull(batchJobs.upstreamBatchId),
        notTerminal(),
        // `cancel_requested` on an OPEN claim is always the owner's (the bridge's own cancel
        // closes its claim as it sets the flag), so this is the owner's-cancel skip (U6 Q1).
        eq(batchJobs.cancelRequested, false),
        sql`${batchJobs.submittedAt} <= ${cutoff.toISOString()}::timestamptz`,
      ];
      if (inFlight.size > 0) conds.push(notInArray(batchJobs.id, [...inFlight]));
      return db
        .update(batchJobs)
        .set({ bridgeClosedAt: now })
        .where(and(...conds))
        .returning({
          id: batchJobs.id,
          ownerUserId: batchJobs.ownerUserId,
          providerId: batchJobs.providerId,
        });
    },

    // Design D6, *Erasure*: the digest outlives its claim by one resubmission window, which is
    // exactly how long the resubmission cap counts a closed claim, so no erased row was still
    // being counted. The row and every other column stay.
    async bridgeEraseDigests(now, windowMs) {
      assertInstant(now, 'now');
      assertDuration(windowMs, 'windowMs');
      const cutoff = new Date(now.getTime() - windowMs);
      const rows = await db
        .update(batchJobs)
        .set({ bridgeKey: null })
        .where(
          and(
            eq(batchJobs.origin, 'bridge'),
            isNotNull(batchJobs.bridgeKey),
            isNotNull(batchJobs.bridgeClosedAt),
            sql`${batchJobs.bridgeClosedAt} <= ${cutoff.toISOString()}::timestamptz`,
          ),
        )
        .returning({ id: batchJobs.id });
      return rows.length;
    },

    // Design D10: the all-owner already-held test. It selects a constant and returns a boolean,
    // so no row, id or owner ever leaves this function. A terminal row still carrying the
    // unverified-echo flag never acts on its upstream id again (no poll, cancel or results
    // read) and the id may be a stranger's, so it does not hold (U5 A3, U6 Q4).
    async upstreamIdHeld(upstreamId) {
      if (typeof upstreamId !== 'string' || upstreamId.length === 0) return false;
      const rows = await db
        .select({ held: sql<number>`1` })
        .from(batchJobs)
        .where(
          and(
            eq(batchJobs.upstreamBatchId, upstreamId),
            sql`NOT (${batchJobs.status} IN (${TERMINAL_LIST}) AND ${batchJobs.bridgeEchoUnverified})`,
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
  };
}

function assertInstant(value: Date, name: string): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError(`${name} must be a valid date`);
  }
}

function assertDuration(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative number of milliseconds`);
  }
}

/** The reconciler's pending read (spend-limits D8): Σ reserved ceilings of one
 * owner's non-terminal jobs submitted in the period. A null ceiling (no finite
 * bound, admitted under no block budget) contributes nothing. */
function createReservationMaintenance(db: Db): ReservationMaintenance {
  return {
    async pendingMicrosFor(ownerUserId, agentId, start, endExclusive) {
      const conds = [
        eq(batchJobs.ownerUserId, ownerUserId),
        notTerminal(),
        gte(batchJobs.submittedAt, start),
        lt(batchJobs.submittedAt, endExclusive),
        ...(agentId !== null ? [eq(batchJobs.agentId, agentId)] : []),
      ];
      const rows = await db
        .select({
          micros: sql<string>`coalesce(sum(${batchJobs.reservedCeilingMicros}), 0)::bigint`,
        })
        .from(batchJobs)
        .where(and(...conds));
      return Number(rows[0]?.micros ?? 0);
    },
  };
}

/** The OAuth refresh sweep's listing (add-provider-health-signals): connected,
 * credentialed, not-errored OAuth providers across owners, id-paged (the partial
 * `provider_oauth_sweep_idx`), each carrying its owner — and nothing secret. */
function createProviderMaintenance(db: Db): ProviderMaintenance {
  return {
    async listOauthConnected({ afterId, limit }) {
      return db
        .select({
          id: providers.id,
          ownerUserId: providers.ownerUserId,
          credentialExpiresAt: providers.credentialExpiresAt,
        })
        .from(providers)
        .where(
          and(
            isNotNull(providers.oauthPreset),
            isNotNull(providers.encryptedCredentials),
            isNull(providers.credentialError),
            ...(afterId !== null ? [gt(providers.id, afterId)] : []),
          ),
        )
        .orderBy(asc(providers.id))
        .limit(Math.max(0, limit));
    },
    async listCatalogRefreshable({ afterId, limit, includeLocal }) {
      return db
        .select({ id: providers.id, ownerUserId: providers.ownerUserId })
        .from(providers)
        .where(
          and(
            includeLocal
              ? or(isNotNull(providers.encryptedCredentials), eq(providers.kind, 'local'))
              : and(isNotNull(providers.encryptedCredentials), ne(providers.kind, 'local')),
            isNull(providers.credentialError),
            ...(afterId !== null ? [gt(providers.id, afterId)] : []),
          ),
        )
        .orderBy(asc(providers.id))
        .limit(Math.max(0, limit));
    },
    // add-subscription-usage-history (design D1): preset-bound subscription rows with the
    // schedule switch on, credentialed and not awaiting reconnect; non-secret columns only.
    listPlanUsageScheduled: (page) => listPlanUsageScheduled(db, page),
  };
}

/** Built inside the persistence module over the PRIVATE handle; only the
 * `PERSISTENCE_MAINTENANCE` token leaves it, and only through the maintenance
 * module (see `maintenance.module.ts`). No member returns a query builder or a
 * raw handle. */
export function buildPersistenceMaintenance(db: Db): PersistenceMaintenance {
  return {
    models: createModelMaintenance(db),
    batchJobs: createBatchJobMaintenance(db),
    reservations: createReservationMaintenance(db),
    providers: createProviderMaintenance(db),
    planUsageSamples: createPlanUsageSampleMaintenance(db),
  };
}
