import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import {
  BATCH_ENDPOINTS,
  BATCH_JOB_NON_TERMINAL_STATUSES,
  BATCH_JOB_TERMINAL_STATUSES,
} from '@polyrouter/shared';
import {
  assertUserPrincipal,
  batchJobs,
  ownershipPredicate,
  tiers,
  type BatchJobAccessor,
  type BatchJobRow,
  type BatchJobSystemPatch,
  type BridgeClaimAccessor,
  type BridgeClaimInput,
  type BridgeClaimResult,
  type Principal,
} from '@polyrouter/shared/server';
import { BridgeInputError, sanitized } from '../bridge/bridge-persistence-error';
import { encodeBatchJobsCursor } from './batch-jobs.cursor';
import type { Db } from './database.internal';

/** `status IN (<terminal>)` as one SQL fragment — the listing's first sort key
 * (active first) and the cursor's first component. */
const TERMINAL_LIST = sql.raw(BATCH_JOB_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', '));
const isTerminal = (): SQL<boolean> => sql<boolean>`(${batchJobs.status} IN (${TERMINAL_LIST}))`;
const notTerminal = (): SQL<boolean> =>
  sql<boolean>`(${batchJobs.status} NOT IN (${TERMINAL_LIST}))`;

/** A DateStyle-independent, always-UTC, µs-precision rendering of `submitted_at`
 * so the keyset cursor round-trips at the column's full precision — the same
 * rule as the request listing's cursor (analytics-api). */
const submittedAtText = (): SQL<string> =>
  sql<string>`to_char(${batchJobs.submittedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export { encodeBatchJobsCursor } from './batch-jobs.cursor';

/** The columns a lifecycle patch may touch — enforced at runtime too, so a cast
 * cannot smuggle an identity, route, snapshot, or ceiling column through (D7). */
const PATCHABLE = new Set<keyof BatchJobSystemPatch>([
  'status',
  'upstreamBatchId',
  'completedCount',
  'failedCount',
  'cancelRequested',
  'errorKind',
  'lastPolledAt',
  'stalledSince',
  'resultsExpireAt',
  'bridgeEchoUnverified',
]);

function pickPatch(patch: BatchJobSystemPatch): Partial<typeof batchJobs.$inferInsert> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (PATCHABLE.has(k as keyof BatchJobSystemPatch) && v !== undefined) out[k] = v;
  }
  return out;
}

/** Owner-scoped batch jobs (add-batch-inference; invariant 5). Every read and
 * write carries the ownership predicate; status transitions are compare-and-set. */
export function createBatchJobAccessor(db: Db): BatchJobAccessor {
  return {
    async insert(principal, values) {
      assertUserPrincipal(principal);
      const rows = await db
        .insert(batchJobs)
        .values({
          ...values,
          ownerUserId: principal.userId,
          orgId: null,
          // Forced, not caller-assignable: the D6 order starts every job here.
          status: 'submitting',
          upstreamBatchId: null,
          completedCount: 0,
          failedCount: 0,
          cancelRequested: false,
          settledCostMicros: null,
          terminalAt: null,
          errorKind: null,
        })
        .returning();
      const row = rows[0];
      if (row === undefined) throw new Error('batch_job insert returned no row');
      return row;
    },
    async findById(principal, id) {
      const rows = await db
        .select()
        .from(batchJobs)
        .where(and(eq(batchJobs.id, id), ownershipPredicate(batchJobs, principal)))
        .limit(1);
      return rows[0] ?? null;
    },
    async listActive(principal, opts = {}) {
      const conds: SQL[] = [ownershipPredicate(batchJobs, principal), notTerminal()];
      if (opts.agentId !== undefined) conds.push(eq(batchJobs.agentId, opts.agentId));
      return db
        .select()
        .from(batchJobs)
        .where(and(...conds))
        .orderBy(desc(batchJobs.submittedAt), desc(batchJobs.id));
    },
    async list(principal, query) {
      const conds: SQL[] = [ownershipPredicate(batchJobs, principal)];
      if (query.agentId !== undefined) conds.push(eq(batchJobs.agentId, query.agentId));
      if (query.cursor !== undefined) {
        // Rows AFTER the cursor in (terminal ASC, submitted_at DESC, id DESC) order.
        // Bound as ::timestamptz so Postgres compares at the column's µs precision.
        const ts = query.cursor.submittedAt;
        const olderSameBand = or(
          sql`${batchJobs.submittedAt} < ${ts}::timestamptz`,
          and(
            sql`${batchJobs.submittedAt} = ${ts}::timestamptz`,
            sql`${batchJobs.id} < ${query.cursor.id}`,
          ),
        ) as SQL;
        conds.push(
          query.cursor.terminal
            ? (and(isTerminal(), olderSameBand) as SQL)
            : (or(isTerminal(), and(notTerminal(), olderSameBand)) as SQL),
        );
      }
      const raw = await db
        .select({ row: batchJobs, terminal: isTerminal(), submittedAtText: submittedAtText() })
        .from(batchJobs)
        .where(and(...conds))
        .orderBy(asc(isTerminal()), desc(batchJobs.submittedAt), desc(batchJobs.id))
        .limit(query.limit + 1);
      const hasMore = raw.length > query.limit;
      const page = raw.slice(0, query.limit);
      const last = page[page.length - 1];
      const nextCursor =
        hasMore && last
          ? encodeBatchJobsCursor({
              terminal: last.terminal,
              submittedAt: last.submittedAtText,
              id: last.row.id,
            })
          : null;
      return { rows: page.map((r) => r.row), nextCursor };
    },
    async update(principal, id, patch, opts = {}) {
      const conds: SQL[] = [eq(batchJobs.id, id), ownershipPredicate(batchJobs, principal)];
      if (opts.whenStatusIn !== undefined) {
        if (opts.whenStatusIn.length === 0) return null;
        conds.push(inArray(batchJobs.status, [...opts.whenStatusIn]));
      }
      const set = pickPatch(patch);
      const rows = await db
        .update(batchJobs)
        .set({ ...set, updatedAt: new Date() })
        .where(and(...conds))
        .returning();
      return rows[0] ?? null;
    },
    async settle(principal, id, settlement, opts = {}) {
      const allowed = opts.whenStatusIn ?? (['finalizing', 'cancelling'] as const);
      if (allowed.length === 0) return null;
      const rows = await db
        .update(batchJobs)
        .set({
          status: settlement.status,
          completedCount: settlement.completedCount,
          failedCount: settlement.failedCount,
          settledCostMicros: settlement.settledCostMicros,
          terminalAt: settlement.terminalAt,
          errorKind: settlement.errorKind ?? null,
          resultsExpireAt: settlement.resultsExpireAt ?? null,
          stalledSince: null,
          updatedAt: new Date(),
          // A transient bridged outcome closes its claim in this same write (design D6). An
          // already-closed claim keeps its earlier stamp, and an OPEN claim that carries the
          // owner's recorded cancel (`cancel_requested` is the owner's whenever the claim is
          // open, because the bridge's own cancel closes its claim as it sets the flag) is left
          // open: it closes on the fixed windows after this transition (U5 A2).
          ...(settlement.closeClaim === true
            ? {
                bridgeClosedAt: sql`CASE
                  WHEN ${batchJobs.bridgeClosedAt} IS NOT NULL THEN ${batchJobs.bridgeClosedAt}
                  WHEN ${batchJobs.origin} <> 'bridge' OR ${batchJobs.cancelRequested} THEN NULL
                  ELSE ${settlement.terminalAt.toISOString()}::timestamptz
                END`,
              }
            : {}),
        })
        .where(
          and(
            eq(batchJobs.id, id),
            ownershipPredicate(batchJobs, principal),
            inArray(batchJobs.status, [...allowed]),
            // A settled job is never re-settled: the CAS above already excludes
            // terminal rows; this keeps the intent visible.
            isNull(batchJobs.terminalAt),
          ),
        )
        .returning();
      return rows[0] ?? null;
    },
    async cursorForJob(principal, id) {
      const rows = await db
        .select({ terminal: isTerminal(), submittedAtText: submittedAtText(), id: batchJobs.id })
        .from(batchJobs)
        .where(and(eq(batchJobs.id, id), ownershipPredicate(batchJobs, principal)))
        .limit(1);
      const r = rows[0];
      if (r === undefined) return null;
      return encodeBatchJobsCursor({
        terminal: r.terminal,
        submittedAt: r.submittedAtText,
        id: r.id,
      });
    },
    async discard(principal, id) {
      const rows = await db
        .delete(batchJobs)
        .where(
          and(
            eq(batchJobs.id, id),
            ownershipPredicate(batchJobs, principal),
            eq(batchJobs.status, 'submitting'),
            isNull(batchJobs.upstreamBatchId),
          ),
        )
        .returning({ id: batchJobs.id });
      return rows.length > 0;
    },
    async fail(principal, id, errorKind) {
      const rows = await db
        .update(batchJobs)
        .set({
          status: 'failed',
          errorKind,
          settledCostMicros: 0,
          terminalAt: new Date(),
          stalledSince: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(batchJobs.id, id),
            ownershipPredicate(batchJobs, principal),
            notInArray(batchJobs.status, [...BATCH_JOB_TERMINAL_STATUSES]),
          ),
        )
        .returning();
      return rows[0] ?? null;
    },
  };
}

// ---------------------------------------------------------------------------
// The batch bridge's claim store (add-batch-bridge, design D5, D6). The job row IS the claim.
// ---------------------------------------------------------------------------

/** `status IN (<non-terminal>)`, built from `BATCH_JOB_NON_TERMINAL_STATUSES` (itself derived
 * from the terminal list), so the claim predicate can only ever agree with the unique index. */
const NON_TERMINAL_LIST = sql.raw(BATCH_JOB_NON_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', '));
const openStatus = (): SQL<boolean> =>
  sql<boolean>`(${batchJobs.status} IN (${NON_TERMINAL_LIST}))`;

/** The partial unique index's predicate, as the `ON CONFLICT` inference clause needs it:
 * bare column names (a table-qualified name is not valid in an index predicate) and exactly the
 * text `batch_job_bridge_claim_unique` was built from. */
const CLAIM_PREDICATE = sql.raw(
  `bridge_key IS NOT NULL AND bridge_closed_at IS NULL AND status IN (${BATCH_JOB_NON_TERMINAL_STATUSES.map((s) => `'${s}'`).join(', ')})`,
);

/** The two int32 keys of a claim's advisory lock (`pg_advisory_xact_lock(int, int)`): the
 * first a fixed namespace ('brdg' as a big-endian int32), so this lock never collides with
 * another feature's single-key advisory locks (the one-bigint and two-int forms are separate
 * key spaces); the second FNV-1a over `owner NUL agent`. Two pairs that hash alike share a
 * lock, which only serializes them. Exported so the failure-injection e2e can hold it. */
export function bridgeClaimLockKeys(owner: string, agent: string): readonly [number, number] {
  const text = `${owner}\u0000${agent}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return [0x62726467, h | 0];
}

const MAX_INT32 = 2 ** 31 - 1;
const MAX_SMALLINT = 32_767;
const FINGERPRINT = /^[0-9a-f]{64}$/;

/** The closed vocabularies of `batch_job`'s CHECKs (`batch_job_protocol_valid`,
 * `_provider_kind_known`, `_price_mode_valid`, `_price_source_valid`). The schema writes them
 * inline, so these are the one hand-kept copy; `batch-jobs.queries.spec.ts` renders each CHECK
 * and fails if either side drifts. */
export const CLAIM_PROTOCOLS = ['openai_compatible', 'anthropic_compatible', 'openai_responses'];
export const CLAIM_PROVIDER_KINDS = ['api_key', 'subscription', 'custom', 'local'];
export const CLAIM_PRICE_MODES = ['sync', 'batch'];
export const CLAIM_PRICE_SOURCES = ['bundled', 'refresh', 'manual', 'native_family', 'listed'];

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isRate = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v));

/**
 * Brings every value a claim will write within the column constraints BEFORE the statement
 * (design D5): a CHECK or NOT NULL violation would print the failing row, digest included, to
 * the database's server log, so such a violation is a defect, never an operating mode. Throws
 * `BridgeInputError` naming the field, never its value.
 */
function validateClaim(input: BridgeClaimInput): void {
  const fail = (field: string): never => {
    throw new BridgeInputError(field);
  };
  const { job, limits } = input;
  if (typeof input.bridgeKey !== 'string' || !FINGERPRINT.test(input.bridgeKey)) fail('bridgeKey');
  if (!isInt(input.bridgeSlot, 0, MAX_SMALLINT)) fail('bridgeSlot');
  if (input.requestedMaxTokens !== null && !isInt(input.requestedMaxTokens, 1, MAX_INT32)) {
    fail('requestedMaxTokens');
  }
  if (!isInt(limits.maxOpenPerAgent, 1, MAX_INT32)) fail('limits.maxOpenPerAgent');
  if (!isInt(limits.maxResubmits, 1, MAX_INT32)) fail('limits.maxResubmits');
  if (!isInt(limits.resubmitWindowMs, 1, MAX_INT32)) fail('limits.resubmitWindowMs');
  if (!isInt(limits.identicalSlots, 1, MAX_SMALLINT + 1)) fail('limits.identicalSlots');
  if (!isInt(limits.retryAfterS, 1, 60)) fail('limits.retryAfterS');
  if (!Number.isFinite(limits.drainHorizonMs) || limits.drainHorizonMs < 0) {
    fail('limits.drainHorizonMs');
  }
  // The job's own columns, each against the CHECK or NOT NULL that guards it.
  if (!isText(job.id)) fail('job.id');
  if (!isText(job.agentId)) fail('job.agentId');
  if (!isText(job.providerId)) fail('job.providerId');
  if (!isText(job.modelId)) fail('job.modelId');
  // The claim raises its tier's drain hint by the tier KEY, so a bridged job always has one.
  if (!isText(job.tierAssigned)) fail('job.tierAssigned');
  if (!(BATCH_ENDPOINTS as readonly string[]).includes(job.endpoint)) fail('job.endpoint');
  if (!CLAIM_PROTOCOLS.includes(job.protocol)) fail('job.protocol');
  if (!CLAIM_PROVIDER_KINDS.includes(job.providerKind)) fail('job.providerKind');
  if (!isInt(job.itemCount, 1, MAX_INT32)) fail('job.itemCount');
  if (!isInt(job.estimatedInputTokens, 0, MAX_INT32)) fail('job.estimatedInputTokens');
  if (!CLAIM_PRICE_MODES.includes(job.priceMode)) fail('job.priceMode');
  if (
    !isRate(job.inputPriceSnapshot) ||
    !isRate(job.outputPriceSnapshot) ||
    !isRate(job.cacheReadPriceSnapshot) ||
    !isRate(job.cacheWritePriceSnapshot) ||
    !isRate(job.cacheWrite1hPriceSnapshot)
  ) {
    fail('job.priceSnapshot');
  }
  // `batch_job_price_pair`: the rate pair and its provenance are present together or absent
  // together.
  if (
    (job.inputPriceSnapshot === null) !== (job.outputPriceSnapshot === null) ||
    (job.inputPriceSnapshot === null) !== (job.priceSource === null)
  ) {
    fail('job.pricePair');
  }
  if (job.priceSource !== null && !CLAIM_PRICE_SOURCES.includes(job.priceSource)) {
    fail('job.priceSource');
  }
  if (
    job.reservedCeilingMicros !== null &&
    !(Number.isSafeInteger(job.reservedCeilingMicros) && job.reservedCeilingMicros >= 0)
  ) {
    fail('job.reservedCeilingMicros');
  }
  if (!isInt(job.completionWindowMs, 1, MAX_INT32)) fail('job.completionWindowMs');
}

function validateLookup(agentId: string, keys: readonly string[], limit: number): void {
  if (!isText(agentId)) throw new BridgeInputError('agentId');
  if (!keys.every((k) => typeof k === 'string' && FINGERPRINT.test(k))) {
    throw new BridgeInputError('keys');
  }
  if (!isInt(limit, 1, 1_000)) throw new BridgeInputError('limit');
}

/** `now() + ms` in SQL, so every window the store tests is measured on the database's one
 * clock (the same clock `submitted_at` defaults to), never against a second reading. */
const msFromNow = (ms: number): SQL =>
  sql`now() + (${ms}::double precision * interval '1 millisecond')`;

/** Seconds, rounded up, floored at 1 and capped at 60: the `Retry-After` the resubmission cap
 * reports (U5 A6). */
export function retryAfterFromRemaining(remainingS: number | null): number {
  if (remainingS === null || !Number.isFinite(remainingS)) return 60;
  return Math.min(60, Math.max(1, Math.ceil(remainingS)));
}

/** The tier a bridged job named: owner-scoped, by key. */
const ownTier = (principal: Principal, tierKey: string): SQL =>
  and(ownershipPredicate(tiers, principal), eq(tiers.key, tierKey)) as SQL;

/**
 * The bridge's claim store (add-batch-bridge, D5/D6; invariant 5). `claim` and `lookupOpen`
 * take the fingerprint digest, so every failure of either, the claim's transaction included, is
 * rethrown as a `BridgePersistenceError` that carries only a SQLSTATE (task 4.3): drizzle's own
 * error embeds every bound parameter in its message.
 */
export function createBridgeClaimAccessor(db: Db): BridgeClaimAccessor {
  return {
    async lookupOpen(principal, agentId, keys, limit) {
      assertUserPrincipal(principal);
      validateLookup(agentId, keys, limit);
      if (keys.length === 0) return [];
      return sanitized(() =>
        db
          .select()
          .from(batchJobs)
          .where(
            and(
              ownershipPredicate(batchJobs, principal),
              eq(batchJobs.agentId, agentId),
              inArray(batchJobs.bridgeKey, [...keys]),
              isNull(batchJobs.bridgeClosedAt),
            ),
          )
          // Non-terminal rows first (a job still being waited on beats a delivered one), then
          // newest first; `id` makes the order total.
          .orderBy(asc(isTerminal()), desc(batchJobs.submittedAt), desc(batchJobs.id))
          .limit(limit),
      );
    },

    async claim(principal, input, onInserted): Promise<BridgeClaimResult> {
      assertUserPrincipal(principal);
      validateClaim(input);
      const { job, limits } = input;
      const key = input.bridgeKey;
      const slot = input.bridgeSlot;
      const tierKey = job.tierAssigned as string; // validated non-empty above
      return sanitized(() =>
        db.transaction(async (tx): Promise<BridgeClaimResult> => {
          // One lock per (owner, agent): the counts and the insert below are then race-free
          // across instances. A throw anywhere below rolls the whole transaction back, so a
          // lost race, a refusal and a success are all RETURNED.
          const [lockNamespace, lockKey] = bridgeClaimLockKeys(principal.userId, job.agentId);
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(${lockNamespace}::int, ${lockKey}::int)`,
          );

          const ownerAgent = and(
            ownershipPredicate(batchJobs, principal),
            eq(batchJobs.agentId, job.agentId),
          ) as SQL;

          // The counts come BEFORE the insert, inside the lock: after it they would race.
          const agentOpen = await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(batchJobs)
            .where(and(ownerAgent, eq(batchJobs.origin, 'bridge'), notTerminal()));

          const cutoff = sql`now() - (${limits.resubmitWindowMs}::double precision * interval '1 millisecond')`;
          const closedInWindow = sql`${batchJobs.bridgeClosedAt} IS NOT NULL AND ${batchJobs.submittedAt} > ${cutoff}`;
          const onKey = await tx
            .select({
              open: sql<number>`(count(*) FILTER (WHERE ${batchJobs.bridgeClosedAt} IS NULL AND ${openStatus()}))::int`,
              closed: sql<number>`(count(*) FILTER (WHERE ${closedInWindow}))::int`,
              // Seconds until the oldest closed claim it counted leaves the window.
              remainingS: sql<
                number | null
              >`(extract(epoch FROM (min(${batchJobs.submittedAt}) FILTER (WHERE ${closedInWindow}) + (${limits.resubmitWindowMs}::double precision * interval '1 millisecond') - now())))::double precision`,
            })
            .from(batchJobs)
            .where(and(ownerAgent, eq(batchJobs.bridgeKey, key)));
          const counts = onKey[0];

          const refusal = ((): BridgeClaimResult | null => {
            if ((agentOpen[0]?.n ?? 0) >= limits.maxOpenPerAgent) {
              return { refused: 'bridge_capacity', retryAfterS: limits.retryAfterS };
            }
            // The slot cap: a slot at or past it can never be claimed, and a fingerprint already
            // holding every slot's worth of open claims needs none.
            if (slot >= limits.identicalSlots || (counts?.open ?? 0) >= limits.identicalSlots) {
              return { refused: 'bridge_capacity', retryAfterS: limits.retryAfterS };
            }
            if ((counts?.closed ?? 0) >= limits.maxResubmits) {
              return {
                refused: 'bridge_capacity',
                retryAfterS: retryAfterFromRemaining(counts?.remainingS ?? null),
              };
            }
            return null;
          })();
          if (refusal !== null) {
            // A cap bounds NEW work. A request whose slot already holds an open claim is not
            // new work (it attaches to that claim), so it answers "lost", never a refusal: the
            // loser of a race that leaves the agent exactly at a cap is attached to the winner.
            const held = await tx
              .select({ id: batchJobs.id })
              .from(batchJobs)
              .where(
                and(
                  ownerAgent,
                  eq(batchJobs.bridgeKey, key),
                  eq(batchJobs.bridgeSlot, slot),
                  isNull(batchJobs.bridgeClosedAt),
                  openStatus(),
                ),
              )
              .limit(1);
            return held.length > 0 ? { lost: true } : refusal;
          }

          // `ON CONFLICT DO NOTHING`, never a caught `23505`: a lost race writes nothing and
          // raises nothing, so Postgres writes no `DETAIL: Key (...)=(<digest>)` line.
          const inserted = await tx
            .insert(batchJobs)
            .values({
              ...job,
              ownerUserId: principal.userId,
              orgId: null,
              // Forced, not caller-assignable: the D6 order starts every job here.
              status: 'submitting',
              upstreamBatchId: null,
              completedCount: 0,
              failedCount: 0,
              cancelRequested: false,
              settledCostMicros: null,
              terminalAt: null,
              errorKind: null,
              origin: 'bridge',
              bridgeKey: key,
              bridgeSlot: slot,
              requestedMaxTokens: input.requestedMaxTokens,
              bridgeDeliveredAt: null,
              bridgeClosedAt: null,
              bridgeEchoUnverified: false,
            })
            .onConflictDoNothing({
              target: [
                batchJobs.ownerUserId,
                batchJobs.agentId,
                batchJobs.bridgeKey,
                batchJobs.bridgeSlot,
              ],
              where: CLAIM_PREDICATE,
            })
            .returning();
          const row = inserted[0];
          if (row === undefined) return { lost: true };

          // The tier's drain hint outlives every claim it covers (D5/D7): raised in the same
          // transaction, so a claim can never commit without it, and never lowered.
          await tx
            .update(tiers)
            .set({
              bridgeDrainUntil: sql`GREATEST(${tiers.bridgeDrainUntil}, ${msFromNow(limits.drainHorizonMs)})`,
            })
            .where(ownTier(principal, tierKey));

          // LAST, so a throw here rolls back the row AND the hint. The caller binds the
          // claimer's waiter here, before the commit.
          onInserted(row);
          return { row };
        }),
      );
    },

    async stampDelivered(principal, jobId) {
      const rows = await db
        .update(batchJobs)
        .set({ bridgeDeliveredAt: sql`now()` })
        .where(
          and(
            eq(batchJobs.id, jobId),
            ownershipPredicate(batchJobs, principal),
            eq(batchJobs.origin, 'bridge'),
            isNull(batchJobs.bridgeDeliveredAt),
          ),
        )
        .returning({ id: batchJobs.id });
      return rows.length > 0;
    },

    async closeClaim(principal, jobId) {
      const rows = await db
        .update(batchJobs)
        .set({ bridgeClosedAt: sql`now()` })
        .where(
          and(
            eq(batchJobs.id, jobId),
            ownershipPredicate(batchJobs, principal),
            eq(batchJobs.origin, 'bridge'),
            isNull(batchJobs.bridgeClosedAt),
          ),
        )
        .returning({ id: batchJobs.id });
      return rows.length > 0;
    },

    async openCountForTier(principal, tierKey) {
      const rows = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(batchJobs)
        .where(
          and(
            ownershipPredicate(batchJobs, principal),
            eq(batchJobs.tierAssigned, tierKey),
            eq(batchJobs.origin, 'bridge'),
            isNull(batchJobs.bridgeClosedAt),
          ),
        );
      return rows[0]?.n ?? 0;
    },

    async raiseDrainHint(principal, tierKey, until) {
      if (Number.isNaN(until.getTime())) throw new BridgeInputError('until');
      await db
        .update(tiers)
        .set({
          bridgeDrainUntil: sql`GREATEST(${tiers.bridgeDrainUntil}, ${until.toISOString()}::timestamptz)`,
        })
        .where(ownTier(principal, tierKey));
    },

    async keepDrainHintAhead(principal, tierKey, aheadMs, horizonMs) {
      if (!Number.isFinite(aheadMs) || aheadMs < 0) throw new BridgeInputError('aheadMs');
      if (!Number.isFinite(horizonMs) || horizonMs < 0) throw new BridgeInputError('horizonMs');
      const rows = await db
        .update(tiers)
        .set({ bridgeDrainUntil: msFromNow(horizonMs) })
        .where(
          and(
            ownTier(principal, tierKey),
            sql`(${tiers.bridgeDrainUntil} IS NULL OR ${tiers.bridgeDrainUntil} < ${msFromNow(aheadMs)})`,
          ),
        )
        .returning({ id: tiers.id });
      return rows.length > 0;
    },
  };
}

export type { BatchJobRow };
