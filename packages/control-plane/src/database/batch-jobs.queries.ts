import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
  TransactionRollbackError,
  type SQL,
} from 'drizzle-orm';
import {
  BATCH_ENDPOINTS,
  BATCH_JOB_NON_TERMINAL_STATUSES,
  BATCH_JOB_TERMINAL_STATUSES,
  BATCH_JOB_CACHE_TTLS,
  CACHE_WRITE_1H_BASES,
  MAX_MODELS_PER_TIER,
} from '@polyrouter/shared';
import {
  assertUserPrincipal,
  batchJobs,
  ownershipPredicate,
  tiers,
  type BatchJobAccessor,
  type BatchJobInsertInput,
  type BatchJobRow,
  type BatchJobSystemPatch,
  type BridgeClaimAccessor,
  type BridgeClaimInput,
  type BridgeClaimResult,
  type BridgeHopInput,
  type BridgeHopResult,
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

/** The `bridge_hop_due_at` a terminal write stamps when the walk continues (add-bridge-fallback
 * D4): the terminal instant, only on a bridged row whose claim is open and carries no owner's
 * cancel, so a cancel recorded since the caller read the row is never walked past. */
const hopDueStamp = (terminalAt: Date): SQL => sql`CASE
  WHEN ${batchJobs.origin} = 'bridge' AND ${batchJobs.bridgeClosedAt} IS NULL
    AND NOT ${batchJobs.cancelRequested}
  THEN ${terminalAt.toISOString()}::timestamptz
END`;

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
      if (opts.origin !== undefined) conds.push(eq(batchJobs.origin, opts.origin));
      return db
        .select()
        .from(batchJobs)
        .where(and(...conds))
        .orderBy(desc(batchJobs.submittedAt), desc(batchJobs.id));
    },
    async list(principal, query) {
      const conds: SQL[] = [ownershipPredicate(batchJobs, principal)];
      if (query.agentId !== undefined) conds.push(eq(batchJobs.agentId, query.agentId));
      if (query.origin !== undefined) conds.push(eq(batchJobs.origin, query.origin));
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
          syncEquivalentMicros: settlement.syncEquivalentMicros,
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
          // add-bridge-fallback: the walk continues, so the head is left hop-due.
          ...(settlement.hopDue === true
            ? { bridgeHopDueAt: hopDueStamp(settlement.terminalAt) }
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
    async fail(principal, id, errorKind, opts = {}) {
      const terminalAt = new Date();
      const rows = await db
        .update(batchJobs)
        .set({
          status: 'failed',
          errorKind,
          settledCostMicros: 0,
          terminalAt,
          stalledSince: null,
          updatedAt: terminalAt,
          // add-bridge-fallback: left hop-due in the same write, never over an owner's recorded
          // cancel or a released claim, and never on a `/v1/batches` row.
          ...(opts.hopDue === true ? { bridgeHopDueAt: hopDueStamp(terminalAt) } : {}),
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
/** `batch_job_price_source_valid`: the resolver's `PriceSource` minus `included`, `provider`, `model`
 * and `local` (five). A batch price is never a model-own, local or plan price. */
export const CLAIM_PRICE_SOURCES = ['bundled', 'refresh', 'manual', 'native_family', 'listed'];
/** `batch_job_sync_price_source_valid`: the resolver's `PriceSource` minus `included` and `provider`
 * (seven). A synchronous price, unlike a batch one, can also be the model's own or a local one, but
 * never a plan label: a subscription has no batch seam and the billing mode never reaches the batch
 * path (stop-pricing-subscriptions D13). The spec pins both lists to `PRICE_SOURCES`. */
export const CLAIM_SYNC_PRICE_SOURCES = [...CLAIM_PRICE_SOURCES, 'model', 'local'];

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isRate = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v));
const reject = (field: string): never => {
  throw new BridgeInputError(field);
};

/**
 * Every value of a bridged attempt's own row against the CHECK or NOT NULL that guards it,
 * BEFORE the statement (design D5): a CHECK or NOT NULL violation would print the failing row,
 * digest included, to the database's server log, so such a violation is a defect, never an
 * operating mode. A claim and a hop insert such a row, so both check it here.
 */
function validateJob(job: BatchJobInsertInput): void {
  if (!isText(job.id)) reject('job.id');
  if (!isText(job.agentId)) reject('job.agentId');
  if (!isText(job.providerId)) reject('job.providerId');
  if (!isText(job.modelId)) reject('job.modelId');
  // The claim raises its tier's drain hint by the tier KEY, so a bridged job always has one.
  if (!isText(job.tierAssigned)) reject('job.tierAssigned');
  if (!(BATCH_ENDPOINTS as readonly string[]).includes(job.endpoint)) reject('job.endpoint');
  if (!CLAIM_PROTOCOLS.includes(job.protocol)) reject('job.protocol');
  if (!CLAIM_PROVIDER_KINDS.includes(job.providerKind)) reject('job.providerKind');
  if (!isInt(job.itemCount, 1, MAX_INT32)) reject('job.itemCount');
  if (!isInt(job.estimatedInputTokens, 0, MAX_INT32)) reject('job.estimatedInputTokens');
  if (!CLAIM_PRICE_MODES.includes(job.priceMode)) reject('job.priceMode');
  if (
    !isRate(job.inputPriceSnapshot) ||
    !isRate(job.outputPriceSnapshot) ||
    !isRate(job.cacheReadPriceSnapshot) ||
    !isRate(job.cacheWritePriceSnapshot) ||
    !isRate(job.cacheWrite1hPriceSnapshot)
  ) {
    reject('job.priceSnapshot');
  }
  // `batch_job_cache_write_1h_basis_valid`: the 1-hour rate's basis and URL are absent
  // together, or the basis is known and the URL and the rate are present.
  if (
    !(job.cacheWrite1hBasis === null && job.cacheWrite1hBasisUrl === null) &&
    !(
      (CACHE_WRITE_1H_BASES as readonly (string | null)[]).includes(job.cacheWrite1hBasis) &&
      isText(job.cacheWrite1hBasisUrl) &&
      job.cacheWrite1hPriceSnapshot !== null
    )
  ) {
    reject('job.priceSnapshot');
  }
  // `batch_job_cache_ttl_valid` (add-bridge-cache-policy).
  if (
    job.cacheTtl !== undefined &&
    job.cacheTtl !== null &&
    !(BATCH_JOB_CACHE_TTLS as readonly string[]).includes(job.cacheTtl)
  ) {
    reject('job.cacheTtl');
  }
  // `batch_job_price_pair`: the rate pair and its provenance are present together or absent
  // together.
  if (
    (job.inputPriceSnapshot === null) !== (job.outputPriceSnapshot === null) ||
    (job.inputPriceSnapshot === null) !== (job.priceSource === null)
  ) {
    reject('job.pricePair');
  }
  if (job.priceSource !== null && !CLAIM_PRICE_SOURCES.includes(job.priceSource)) {
    reject('job.priceSource');
  }
  if (
    !isRate(job.syncInputPriceSnapshot) ||
    !isRate(job.syncOutputPriceSnapshot) ||
    !isRate(job.syncCacheReadPriceSnapshot) ||
    !isRate(job.syncCacheWritePriceSnapshot) ||
    !isRate(job.syncCacheWrite1hPriceSnapshot)
  ) {
    reject('job.syncPriceSnapshot');
  }
  // `batch_job_sync_price_pair` and `batch_job_sync_price_source_valid` (add-bridge-dashboard).
  if (
    (job.syncInputPriceSnapshot === null) !== (job.syncOutputPriceSnapshot === null) ||
    (job.syncInputPriceSnapshot === null) !== (job.syncPriceSource === null)
  ) {
    reject('job.syncPricePair');
  }
  if (job.syncPriceSource !== null && !CLAIM_SYNC_PRICE_SOURCES.includes(job.syncPriceSource)) {
    reject('job.syncPriceSource');
  }
  if (
    job.reservedCeilingMicros !== null &&
    !(Number.isSafeInteger(job.reservedCeilingMicros) && job.reservedCeilingMicros >= 0)
  ) {
    reject('job.reservedCeilingMicros');
  }
  if (!isInt(job.completionWindowMs, 1, MAX_INT32)) reject('job.completionWindowMs');
}

/** The walk's own fields (add-bridge-fallback D1): a `routing_entry.position` (0 to one below
 * `MAX_MODELS_PER_TIER`) and a real instant. */
function validateAttemptPlace(entryPosition: number, deadlineAt: Date): void {
  if (!isInt(entryPosition, 0, MAX_MODELS_PER_TIER - 1)) reject('entryPosition');
  if (!(deadlineAt instanceof Date) || Number.isNaN(deadlineAt.getTime())) reject('deadlineAt');
}

/** A turn has at most one attempt per reserved entry of a chain. Checked here, never by a CHECK,
 * which would print the failing row, digest included. */
const isAttemptNumber = (attempt: number): boolean => isInt(attempt, 1, MAX_MODELS_PER_TIER);

/**
 * Brings every value a claim will write within the column constraints BEFORE the statement
 * (design D5). Throws `BridgeInputError` naming the field, never its value.
 */
function validateClaim(input: BridgeClaimInput): void {
  const { job, limits } = input;
  if (typeof input.bridgeKey !== 'string' || !FINGERPRINT.test(input.bridgeKey)) {
    reject('bridgeKey');
  }
  if (!isInt(input.bridgeSlot, 0, MAX_SMALLINT)) reject('bridgeSlot');
  if (input.requestedMaxTokens !== null && !isInt(input.requestedMaxTokens, 1, MAX_INT32)) {
    reject('requestedMaxTokens');
  }
  if (!isInt(limits.maxOpenPerAgent, 1, MAX_INT32)) reject('limits.maxOpenPerAgent');
  if (!isInt(limits.maxResubmits, 1, MAX_INT32)) reject('limits.maxResubmits');
  if (!isInt(limits.resubmitWindowMs, 1, MAX_INT32)) reject('limits.resubmitWindowMs');
  if (!isInt(limits.identicalSlots, 1, MAX_SMALLINT + 1)) reject('limits.identicalSlots');
  if (!isInt(limits.retryAfterS, 1, 60)) reject('limits.retryAfterS');
  if (!Number.isFinite(limits.drainHorizonMs) || limits.drainHorizonMs < 0) {
    reject('limits.drainHorizonMs');
  }
  validateJob(job);
  validateAttemptPlace(input.entryPosition, input.deadlineAt);
}

/** A hop's values, before any statement; its attempt number is only known once the previous row
 * is read, so the transaction checks it. */
function validateHop(input: BridgeHopInput): void {
  if (!isText(input.previousJobId)) reject('previousJobId');
  if (!isText(input.turnId)) reject('turnId');
  validateJob(input.job);
  validateAttemptPlace(input.entryPosition, input.deadlineAt);
  if (!isInt(input.identicalSlots, 1, MAX_SMALLINT + 1)) reject('identicalSlots');
  if (!Number.isFinite(input.drainHorizonMs) || input.drainHorizonMs < 0) {
    reject('drainHorizonMs');
  }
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

/** The rows of one turn (add-bridge-fallback D1): those carrying its id, and a bridged row from
 * before the walk (no turn id), which is its own single-attempt turn. */
const ofTurn = (turnId: string): SQL =>
  and(
    eq(batchJobs.origin, 'bridge'),
    or(
      eq(batchJobs.bridgeTurnId, turnId),
      and(eq(batchJobs.id, turnId), isNull(batchJobs.bridgeTurnId)),
    ),
  ) as SQL;

/** Every column of a row but the digest: what a turn read selects and an ender returns
 * (add-bridge-fallback D4, D14). */
const { bridgeKey: _digest, ...TURN_COLUMNS } = getTableColumns(batchJobs);

/** A bridged attempt's row as it is inserted, the same for a claim and a hop: it starts
 * `submitting` with no upstream id, an open claim and nothing settled (design D6). */
function bridgedRow(
  userId: string,
  job: BatchJobInsertInput,
  claim: {
    readonly bridgeKey: string;
    readonly bridgeSlot: number;
    readonly requestedMaxTokens: number | null;
  },
  walk: {
    readonly turnId: string;
    readonly attempt: number;
    readonly entryPosition: number;
    readonly deadlineAt: Date;
  },
): typeof batchJobs.$inferInsert {
  return {
    ...job,
    ownerUserId: userId,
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
    bridgeKey: claim.bridgeKey,
    bridgeSlot: claim.bridgeSlot,
    requestedMaxTokens: claim.requestedMaxTokens,
    bridgeDeliveredAt: null,
    bridgeClosedAt: null,
    bridgeEchoUnverified: false,
    bridgeTurnId: walk.turnId,
    bridgeAttempt: walk.attempt,
    bridgeEntryPosition: walk.entryPosition,
    bridgeDeadlineAt: walk.deadlineAt,
    bridgeHopDueAt: null,
  };
}

/** The transaction handle a claim and a hop write through. */
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** The tier's drain hint outlives every claim it covers (D5/D7): raised in the same transaction
 * as the claim's insert, so a claim can never commit without it, and never lowered. */
async function raiseHintBy(
  tx: Tx,
  principal: Principal,
  tierKey: string,
  horizonMs: number,
): Promise<void> {
  await tx
    .update(tiers)
    .set({ bridgeDrainUntil: sql`GREATEST(${tiers.bridgeDrainUntil}, ${msFromNow(horizonMs)})` })
    .where(ownTier(principal, tierKey));
}

/** The lowest slot below `slots` no open claim holds, or null when every one is held. */
function lowestFreeSlot(taken: ReadonlySet<number | null>, slots: number): number | null {
  for (let slot = 0; slot < slots; slot += 1) if (!taken.has(slot)) return slot;
  return null;
}

/**
 * The bridge's claim store (add-batch-bridge, D5/D6; invariant 5). `claim`, `hop` and
 * `lookupOpen` take or move the fingerprint digest, so every failure of any of them, their
 * transactions included, is rethrown as a `BridgePersistenceError` that carries only a SQLSTATE
 * (task 4.3): drizzle's own error embeds every bound parameter in its message.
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
            .values(
              bridgedRow(
                principal.userId,
                job,
                {
                  bridgeKey: key,
                  bridgeSlot: slot,
                  requestedMaxTokens: input.requestedMaxTokens,
                },
                // A claim's attempt is its turn's first: the turn is named by its own id.
                {
                  turnId: job.id,
                  attempt: 1,
                  entryPosition: input.entryPosition,
                  deadlineAt: input.deadlineAt,
                },
              ),
            )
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

          await raiseHintBy(tx, principal, tierKey, limits.drainHorizonMs);

          // LAST, so a throw here rolls back the row AND the hint. The caller binds the
          // claimer's waiter here, before the commit.
          onInserted(row);
          return { row };
        }),
      );
    },

    async hop(principal, input, onInserted): Promise<BridgeHopResult> {
      assertUserPrincipal(principal);
      validateHop(input);
      const { job } = input;
      const tierKey = job.tierAssigned as string; // validated non-empty above
      const outcome = await sanitized(async () => {
        try {
          return await db.transaction(
            async (tx): Promise<BridgeHopResult | { readonly invalid: 'attempt' }> => {
              // The claim's own lock: a hop and a claim of this owner and agent never overlap.
              const [lockNamespace, lockKey] = bridgeClaimLockKeys(principal.userId, job.agentId);
              await tx.execute(
                sql`SELECT pg_advisory_xact_lock(${lockNamespace}::int, ${lockKey}::int)`,
              );
              const ownerAgent = and(
                ownershipPredicate(batchJobs, principal),
                eq(batchJobs.agentId, job.agentId),
              ) as SQL;

              // The previous row, locked: an ender (`endHopDue`) takes no advisory lock, so the
              // row lock is what keeps it and this hop apart. The digest is read here and
              // nowhere else.
              const found = await tx
                .select({
                  bridgeKey: batchJobs.bridgeKey,
                  slot: batchJobs.bridgeSlot,
                  requestedMaxTokens: batchJobs.requestedMaxTokens,
                  attempt: batchJobs.bridgeAttempt,
                })
                .from(batchJobs)
                .where(
                  and(
                    ownerAgent,
                    eq(batchJobs.id, input.previousJobId),
                    ofTurn(input.turnId),
                    isTerminal(),
                    isNotNull(batchJobs.bridgeHopDueAt),
                    isNull(batchJobs.bridgeClosedAt),
                  ),
                )
                .for('update');
              const prev = found[0];
              if (prev === undefined || prev.bridgeKey === null || prev.slot === null) {
                return { lost: true };
              }
              const attempt = (prev.attempt ?? 1) + 1;
              const successor = await tx
                .select({ id: batchJobs.id })
                .from(batchJobs)
                .where(
                  and(
                    ownershipPredicate(batchJobs, principal),
                    eq(batchJobs.bridgeTurnId, input.turnId),
                    eq(batchJobs.bridgeAttempt, attempt),
                  ),
                )
                .limit(1);
              if (successor.length > 0) return { lost: true };
              if (!isAttemptNumber(attempt)) return { invalid: 'attempt' };

              // The previous attempt's slot, unless an unrelated identical turn took it while this
              // one was hop-due; then the lowest free one.
              const held = await tx
                .select({ slot: batchJobs.bridgeSlot })
                .from(batchJobs)
                .where(
                  and(
                    ownerAgent,
                    eq(batchJobs.bridgeKey, prev.bridgeKey),
                    isNull(batchJobs.bridgeClosedAt),
                    openStatus(),
                  ),
                );
              const taken = new Set(held.map((r) => r.slot));
              const slot = taken.has(prev.slot)
                ? lowestFreeSlot(taken, input.identicalSlots)
                : prev.slot;
              if (slot === null) return { refused: 'bridge_capacity' };

              // The claim moves: the previous row is closed and gives up the digest BEFORE the
              // next one is inserted, so the turn never has two open claims.
              await tx
                .update(batchJobs)
                .set({
                  bridgeClosedAt: sql`now()`,
                  bridgeKey: null,
                  bridgeHopDueAt: null,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    ownershipPredicate(batchJobs, principal),
                    eq(batchJobs.id, input.previousJobId),
                  ),
                );
              // No conflict target: whichever unique index loses is a value, never a `23505`.
              const inserted = await tx
                .insert(batchJobs)
                .values(
                  bridgedRow(
                    principal.userId,
                    job,
                    {
                      bridgeKey: prev.bridgeKey,
                      bridgeSlot: slot,
                      requestedMaxTokens: prev.requestedMaxTokens,
                    },
                    {
                      turnId: input.turnId,
                      attempt,
                      entryPosition: input.entryPosition,
                      deadlineAt: input.deadlineAt,
                    },
                  ),
                )
                .onConflictDoNothing()
                .returning();
              const row = inserted[0];
              // ROLLED BACK, never returned as a value: returning one here would commit the close
              // above and leave the turn with no claim at all.
              if (row === undefined) return tx.rollback();
              await raiseHintBy(tx, principal, tierKey, input.drainHorizonMs);
              onInserted(row);
              return { row };
            },
          );
        } catch (err) {
          if (err instanceof TransactionRollbackError) return { lost: true as const };
          throw err;
        }
      });
      if ('invalid' in outcome) throw new BridgeInputError(outcome.invalid);
      return outcome;
    },

    async listTurn(principal, turnId) {
      return db
        .select(TURN_COLUMNS)
        .from(batchJobs)
        .where(and(ownershipPredicate(batchJobs, principal), ofTurn(turnId)))
        .orderBy(asc(batchJobs.bridgeAttempt));
    },

    async turnHead(principal, turnId) {
      const rows = await db
        .select(TURN_COLUMNS)
        .from(batchJobs)
        .where(and(ownershipPredicate(batchJobs, principal), ofTurn(turnId)))
        .orderBy(sql`${batchJobs.bridgeAttempt} DESC NULLS LAST`)
        .limit(1);
      return rows[0] ?? null;
    },

    async turnStart(principal, turnId) {
      const rows = await db
        .select({ submittedAt: batchJobs.submittedAt })
        .from(batchJobs)
        .where(
          and(
            ownershipPredicate(batchJobs, principal),
            eq(batchJobs.origin, 'bridge'),
            eq(batchJobs.id, turnId),
          ),
        )
        .limit(1);
      return rows[0]?.submittedAt ?? null;
    },

    async endHopDue(principal, headId, opts) {
      const rows = await db
        .update(batchJobs)
        .set({
          bridgeHopDueAt: null,
          ...(opts.closeClaim ? { bridgeClosedAt: sql`now()` } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(batchJobs.id, headId),
            ownershipPredicate(batchJobs, principal),
            // The single-winner test: a head whose stamp was cleared is never hop-due again.
            isNotNull(batchJobs.bridgeHopDueAt),
          ),
        )
        .returning(TURN_COLUMNS);
      return rows[0] ?? null;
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
