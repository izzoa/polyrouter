// Shared helpers for the bridge's operating-view suites (add-bridge-dashboard): bridged jobs put
// in any state a case needs, and a spy on the statements the application's own pool executes.
// Jobs are inserted through the persistence port and then moved with plain SQL, as no writer
// leaves a job in most of these states on demand.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  isBatchJobTerminal,
  type BatchJobErrorKind,
  type BatchJobOrigin,
  type BatchJobStatus,
} from '@polyrouter/shared';
import type { PriceSource } from '@polyrouter/shared/server';
import type { Pool } from 'pg';
import { PG_POOL } from '../../src/database/database.internal';
import type { BatchHarness, Tenant } from '../batch/harness';

export const newDigest = (): string => randomBytes(32).toString('hex');

export interface SeedJob {
  tier?: string | null;
  providerId?: string;
  modelId?: string;
  /** Default `in_progress`. */
  status?: BatchJobStatus;
  /** Default `bridge`. An `api` job carries no bridge state at all. */
  origin?: BatchJobOrigin;
  /** A bridged job's claim; default `open`. */
  claim?: 'open' | 'closed';
  /** Default 60 seconds ago. */
  submittedAt?: Date;
  /** Terminal time minus submission, for a terminal job; default 30. */
  turnaroundS?: number;
  delivered?: boolean;
  hopDue?: boolean;
  errorKind?: BatchJobErrorKind | null;
  completed?: number;
  failed?: number;
  /** Default 1000. */
  reservedMicros?: number | null;
  settledMicros?: number | null;
  /** The batch snapshot's source; default `manual`. */
  priceSource?: PriceSource;
  /** The source of a synchronous snapshot; left out or null, the job has none, as one from
   * before the columns. */
  syncPriceSource?: PriceSource | null;
  /** `sync_equivalent_micros`; default null. */
  estimateMicros?: number | null;
}

export interface SeededJob {
  id: string;
  /** The digest the row holds; null for an `api` job. */
  digest: string | null;
  submittedAt: Date;
  terminalAt: Date | null;
}

export const secondsAgo = (s: number): Date => new Date(Date.now() - s * 1000);

/** One `batch_job` row of `t` in the state `over` describes. */
export async function seedJob(h: BatchHarness, t: Tenant, over: SeedJob = {}): Promise<SeededJob> {
  const id = randomUUID();
  const origin = over.origin ?? 'bridge';
  const status = over.status ?? 'in_progress';
  const terminal = isBatchJobTerminal(status);
  const submittedAt = over.submittedAt ?? secondsAgo(60);
  const terminalAt = terminal
    ? new Date(submittedAt.getTime() + (over.turnaroundS ?? 30) * 1000)
    : null;
  const bridged = origin === 'bridge';
  const digest = bridged ? newDigest() : null;
  const sync = over.syncPriceSource ?? null;
  await h.port.batchJobs.insert(t.principal, {
    id,
    agentId: t.agentId,
    providerId: over.providerId ?? 'seed-provider',
    modelId: over.modelId ?? 'seed-model',
    tierAssigned: over.tier === undefined ? 'seed-tier' : over.tier,
    endpoint: '/v1/chat/completions',
    protocol: 'openai_compatible',
    providerKind: 'local',
    itemCount: 1,
    estimatedInputTokens: 10,
    priceMode: 'batch',
    inputPriceSnapshot: 1,
    outputPriceSnapshot: 2,
    cacheReadPriceSnapshot: null,
    cacheWritePriceSnapshot: null,
    cacheWrite1hPriceSnapshot: null,
    cacheWrite1hBasis: null,
    cacheWrite1hBasisUrl: null,
    priceVersionId: null,
    priceSource: over.priceSource ?? 'manual',
    syncInputPriceSnapshot: sync === null ? null : 2,
    syncOutputPriceSnapshot: sync === null ? null : 4,
    syncCacheReadPriceSnapshot: null,
    syncCacheWritePriceSnapshot: null,
    syncCacheWrite1hPriceSnapshot: null,
    syncPriceSource: sync,
    reservedCeilingMicros: over.reservedMicros === undefined ? 1_000 : over.reservedMicros,
    completionWindowMs: 86_400_000,
  });
  const closed = bridged && over.claim === 'closed';
  await h.pool.query(
    `UPDATE batch_job SET
       origin = $2, status = $3, bridge_key = $4, bridge_slot = $5,
       bridge_closed_at = $6, bridge_delivered_at = $7, bridge_hop_due_at = $8,
       submitted_at = $9, terminal_at = $10, error_kind = $11,
       completed_count = $12, failed_count = $13, settled_cost_micros = $14,
       sync_equivalent_micros = $15
     WHERE id = $1`,
    [
      id,
      origin,
      status,
      digest,
      bridged ? 0 : null,
      closed ? new Date() : null,
      over.delivered === true ? new Date() : null,
      over.hopDue === true ? (terminalAt ?? new Date()) : null,
      submittedAt,
      terminalAt,
      over.errorKind ?? null,
      over.completed ?? (status === 'completed' ? 1 : 0),
      over.failed ?? (status === 'failed' ? 1 : 0),
      over.settledMicros ?? null,
      over.estimateMicros ?? null,
    ],
  );
  return { id, digest, submittedAt, terminalAt };
}

export interface SeedLedger {
  /** The job the row names; null for a synchronous request's row. */
  batchId: string | null;
  /** USD; null = unpriced. */
  cost: number | null;
  /** `usage_estimated`. */
  estimated?: boolean;
  billed?: boolean | null;
  status?: 'success' | 'error';
  /** Default now. */
  createdAt?: Date;
  routingReason?: string;
}

/** One `request_log` row of `ownerUserId` naming a job, as settlement or a turn's outcome
 * writes one. */
export async function seedLedger(
  h: BatchHarness,
  ownerUserId: string,
  row: SeedLedger,
): Promise<string> {
  const id = randomUUID();
  await h.pool.query(
    `INSERT INTO request_log
       (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens,
        usage_estimated, cost, billed, duration_ms, status, batch_id, price_mode, created_at)
     VALUES ($1, $2, 'explicit', $9, 10, 5, $3, $4, $5, 1, $6, $7, $10, $8)`,
    [
      id,
      ownerUserId,
      row.estimated ?? false,
      row.cost,
      row.billed ?? null,
      row.status ?? 'success',
      row.batchId,
      row.createdAt ?? new Date(),
      row.routingReason ?? 'seeded',
      row.batchId === null ? null : 'batch',
    ],
  );
  return id;
}

export interface CapturedStatement {
  text: string;
  values: unknown[];
}

/** Records every statement `pool` executes through `query`, passing each through unchanged. */
export function captureStatements(pool: Pool): {
  statements: CapturedStatement[];
  restore: () => void;
} {
  const statements: CapturedStatement[] = [];
  const original = pool.query.bind(pool) as unknown as (...args: unknown[]) => unknown;
  const spy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
    const [first, second] = args as [string | { text: string; values?: unknown[] }, unknown];
    statements.push({
      text: typeof first === 'string' ? first : first.text,
      values: Array.isArray(second)
        ? second
        : typeof first === 'string'
          ? []
          : (first.values ?? []),
    });
    return original(...args);
  }) as never);
  return { statements, restore: () => spy.mockRestore() };
}

/** The same over the APPLICATION's pool (the port's, not the suite's seeding pool). */
export function spyOnStatements(h: BatchHarness): {
  statements: CapturedStatement[];
  pool: Pool;
  restore: () => void;
} {
  const pool = h.app.get<Pool>(PG_POOL, { strict: false });
  return { ...captureStatements(pool), pool };
}

/** Every string anywhere in a value, object keys included. */
export function everyString(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) everyString(v, out);
  else if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      everyString(v, out);
    }
  }
  return out;
}

/** A digest-shaped string: 64 hexadecimal characters. */
export const DIGEST_SHAPE = /^[0-9a-f]{64}$/;

export const holdsDigest = (value: unknown): boolean =>
  everyString(value).some((s) => DIGEST_SHAPE.test(s));
