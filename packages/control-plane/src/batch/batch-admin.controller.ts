import {
  Body,
  ConflictException,
  Controller,
  Get,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  IsBooleanString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';
import { Transform } from 'class-transformer';
import {
  BATCH_JOB_ORIGINS,
  isBatchJobTerminal,
  turnOf,
  type BatchJobOrigin,
  type BatchJobStatus,
} from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  type BatchJobTurnRow,
  type BridgeJobCharge,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import { Inject } from '@nestjs/common';
import { CurrentPrincipal } from '../auth/principal.decorator';
import { ProxyError } from '../proxy/proxy-errors';
import { BatchService } from './batch.service';

const toInt = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' && value.trim() !== '' ? Number(value) : value;

export class BatchesQueryDto {
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsString()
  cursor?: string;

  /** `1` returns only non-terminal jobs — the live-row band's read. */
  @IsOptional()
  @IsBooleanString()
  active?: string;

  /** Only the jobs of one origin (add-bridge-dashboard), of the listing and its `active`
   * projection; omitted = every job. An unknown value is a 400, never an empty list. */
  @IsOptional()
  @IsIn(BATCH_JOB_ORIGINS)
  origin?: BatchJobOrigin;

  /** One bridged turn's attempts, in attempt order (add-bridge-fallback D14): the turn is its
   * first job's id. The whole turn is returned, so `cursor`, `limit` and `active` do not apply. */
  @IsOptional()
  @IsString()
  @Length(1, 64)
  turnId?: string;
}

/**
 * A batch job as the DASHBOARD sees it (add-batch-inference task 4.9): metadata
 * only, with owner-scoped labels and an id fallback when a provider or model row
 * has since been deleted. It never carries a prompt, a response, a `custom_id`,
 * or a credential — the job row has no column that could hold one.
 */
export interface SafeBatchJob {
  id: string;
  /** NULL while a bridged job's match-adopted id has not verified its `custom_id` echo, and
   * permanently once the echo failed: the id may name another tenant's or another client's batch
   * on a shared upstream key (add-batch-bridge, design D10). `upstreamIdWithheld` says why. */
  upstreamBatchId: string | null;
  /** Where the job came from: `api` for a `/v1/batches` job, `bridge` for one the batch bridge
   * created on behalf of an interactive request. */
  origin: BatchJobOrigin;
  /** True while `upstreamBatchId` is withheld (see above); false on every other view. */
  upstreamIdWithheld: boolean;
  /** Whether the agent's retries still reach this job: true while a bridged job's claim is open,
   * false once it closed and on EVERY `/v1/batches` job. Derived from the row at read time.
   * Beyond it and the turn fields, `deliveredAt` is the one claim fact a view carries: never the
   * digest, the slot or another claim timestamp. */
  claimOpen: boolean;
  /** When an answer about a bridged job finished reaching its agent, an error answer included;
   * null for none yet and on every `/v1/batches` job (add-bridge-dashboard D8). */
  deliveredAt: string | null;
  status: string;
  terminal: boolean;
  endpoint: string;
  agentId: string | null;
  providerId: string;
  providerLabel: string | null;
  modelId: string;
  modelLabel: string | null;
  tierAssigned: string | null;
  counts: { total: number; completed: number; failed: number };
  submittedAt: string;
  updatedAt: string;
  terminalAt: string | null;
  /** µ$ reserved while the job is live; null once it is terminal (a reservation
   * is never rendered as spend — D13). */
  reservedCeilingMicros: number | null;
  /** µ$ actually settled, once terminal. For a bridged job that settled no item this is what
   * the ledger charged it (a superseded attempt: what its job row records), and null when that
   * is unknown, never zero (add-bridge-dashboard D8, D20). */
  settledCostMicros: number | null;
  /** True only when `settledCostMicros` is a charge above zero computed from estimated usage. */
  costEstimated: boolean;
  /** When the UPSTREAM stops serving results. Null = the provider states none,
   * which the dashboard shows as "retention unknown" rather than inventing one. */
  resultsExpireAt: string | null;
  errorKind: string | null;
  // The five turn fields of a BRIDGED job (add-bridge-fallback D14), absent on a `/v1/batches`
  // job: identifiers, a position and timestamps, none derived from a request's text.
  /** The turn: its first attempt's job id. */
  turnId?: string;
  /** Which attempt of the turn this job is, from 1. */
  attempt?: number;
  /** The reserved entry's `position` when the attempt was submitted; null on a job from before
   * the walk. */
  entryPosition?: number | null;
  /** When the lane cancels this attempt; null on a job from before the walk. */
  deadlineAt?: string | null;
  /** Set only while the turn is between entries: this attempt ended and the next one is due. */
  hopDueAt?: string | null;
}

/** What a bridged job that settled no item is shown as charged. */
interface JobCharge {
  micros: number | null;
  estimated: boolean;
}

/** No ledger row, or a ledger that could not be read: unknown, never zero. */
const UNKNOWN_CHARGE: JobCharge = { micros: null, estimated: false };

/**
 * The dashboard's owner-scoped batch surface. Session-guarded by the global
 * guard (it early-returns for non-`/api` paths), and every read and mutation goes
 * through the central persistence seam — another tenant's job is a 404.
 */
@Controller('api/batches')
export class BatchAdminController {
  private readonly logger = new Logger(BatchAdminController.name);

  constructor(
    private readonly svc: BatchService,
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
  ) {}

  @Get()
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query() q: BatchesQueryDto,
  ): Promise<{ rows: SafeBatchJob[]; nextCursor: string | null }> {
    if (q.turnId !== undefined) {
      const attempts = await this.svc.listTurnForOwner(principal, q.turnId);
      return { rows: await this.toSafe(principal, attempts), nextCursor: null };
    }
    const page = await this.svc.listForOwner(principal, {
      limit: q.limit ?? 25,
      ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      ...(q.active === 'true' || q.active === '1' ? { active: true } : {}),
      ...(q.origin !== undefined ? { origin: q.origin } : {}),
    });
    return { rows: await this.toSafe(principal, page.rows), nextCursor: page.nextCursor };
  }

  @Get(':id')
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<SafeBatchJob> {
    const row = await this.svc.getForOwner(principal, id);
    if (row === null) throw new NotFoundException('batch not found');
    return (await this.toSafe(principal, [row]))[0]!;
  }

  @Post(':id/cancel')
  async cancel(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() _body: unknown,
  ): Promise<SafeBatchJob> {
    void _body;
    try {
      const { row } = await this.svc.cancelForOwner(principal, id);
      return (await this.toSafe(principal, [row]))[0]!;
    } catch (err) {
      // The agent plane renders the proxy envelope; `/api` speaks Nest's.
      if (err instanceof ProxyError && err.status === 404) {
        throw new NotFoundException('batch not found');
      }
      // A cancel the provider refuses (batch cancellation is off for the account) is a conflict
      // between the request and the provider's capability: a readable `409` carrying the fixed
      // message, in place of the bare `500` Nest answers to a non-HttpException, and not a `403`,
      // which a client could mistake for a session problem. This one code only: every other
      // non-404 `ProxyError` is rethrown as it always was (fix-openrouter-batch-visibility-lag D9).
      if (err instanceof ProxyError && err.code === 'batch_cancel_refused') {
        throw new ConflictException(err.publicMessage);
      }
      throw err;
    }
  }

  /** Owner-scoped label resolution with an id fallback (a deleted provider or
   * model must not hide the job that used it). */
  private async toSafe(
    principal: Principal,
    rows: readonly BatchJobTurnRow[],
  ): Promise<SafeBatchJob[]> {
    if (rows.length === 0) return [];
    const [providers, models, charges] = await Promise.all([
      this.db.providers.list(principal),
      this.db.models.listForPrincipal(principal),
      this.chargesOf(principal, rows),
    ]);
    const providerNames = new Map(providers.map((p) => [p.id, p.name]));
    const modelNames = new Map(models.map((m) => [m.id, m.externalModelId]));
    return rows.map((r) => {
      const terminal = isBatchJobTerminal(r.status as BatchJobStatus);
      const charge = charges.get(r.id);
      return {
        id: r.id,
        upstreamBatchId: r.bridgeEchoUnverified ? null : r.upstreamBatchId,
        origin: r.origin as BatchJobOrigin,
        upstreamIdWithheld: r.bridgeEchoUnverified,
        claimOpen: r.origin === 'bridge' && r.bridgeClosedAt === null,
        deliveredAt: r.origin === 'bridge' ? (r.bridgeDeliveredAt?.toISOString() ?? null) : null,
        status: r.status,
        terminal,
        endpoint: r.endpoint,
        agentId: r.agentId,
        providerId: r.providerId,
        providerLabel: providerNames.get(r.providerId) ?? null,
        modelId: r.modelId,
        modelLabel: modelNames.get(r.modelId) ?? null,
        tierAssigned: r.tierAssigned,
        counts: { total: r.itemCount, completed: r.completedCount, failed: r.failedCount },
        submittedAt: r.submittedAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
        terminalAt: r.terminalAt?.toISOString() ?? null,
        reservedCeilingMicros: terminal ? null : r.reservedCeilingMicros,
        settledCostMicros:
          charge !== undefined ? charge.micros : terminal ? r.settledCostMicros : null,
        costEstimated: charge?.estimated ?? false,
        resultsExpireAt: r.resultsExpireAt?.toISOString() ?? null,
        errorKind: r.errorKind,
        // An explicit list, never a spread of the row: the digest, the slot and the claim's
        // timestamps stay out of every view, `deliveredAt` above excepted.
        ...(r.origin === 'bridge'
          ? {
              turnId: turnOf(r),
              attempt: r.bridgeAttempt ?? 1,
              entryPosition: r.bridgeEntryPosition ?? null,
              deadlineAt: r.bridgeDeadlineAt?.toISOString() ?? null,
              hopDueAt: r.bridgeHopDueAt?.toISOString() ?? null,
            }
          : {}),
      };
    });
  }

  /**
   * What the bridged terminal jobs of a page that settled NO item were charged
   * (add-bridge-dashboard D8, D20), by job id; every other job is absent and reads its column.
   * Such a job's column holds zero while the ledger may have charged it an estimate, so the
   * ledger is read, once for the page. A superseded attempt wrote no ledger row of its own: its
   * job row records what it cost, and the ledger is not asked about it. A failed read leaves the
   * affected jobs unknown and never fails the list.
   */
  private async chargesOf(
    principal: Principal,
    rows: readonly BatchJobTurnRow[],
  ): Promise<ReadonlyMap<string, JobCharge>> {
    const noItem = rows.filter(
      (r) =>
        r.origin === 'bridge' &&
        isBatchJobTerminal(r.status as BatchJobStatus) &&
        r.completedCount + r.failedCount === 0,
    );
    if (noItem.length === 0) return new Map();
    try {
      const superseded = await this.db.bridgeInsights.supersededAmong(
        principal,
        noItem.map((r) => r.id),
      );
      const finals = noItem.filter((r) => !superseded.has(r.id)).map((r) => r.id);
      const ledger: ReadonlyMap<string, BridgeJobCharge> =
        finals.length > 0
          ? await this.db.bridgeInsights.chargeForJobs(principal, finals)
          : new Map();
      return new Map(
        noItem.map((r): [string, JobCharge] => {
          if (superseded.has(r.id)) {
            const micros = r.settledCostMicros;
            return [r.id, { micros, estimated: (micros ?? 0) > 0 }];
          }
          const row = ledger.get(r.id);
          return [
            r.id,
            row === undefined
              ? UNKNOWN_CHARGE
              : { micros: row.micros, estimated: row.micros > 0 && row.estimated },
          ];
        }),
      );
    } catch (err) {
      // The class and the count only: an error message can carry a query and its parameters.
      this.logger.warn(
        `batch list: the charge of ${String(noItem.length)} bridged job(s) could not be read (${
          err instanceof Error ? err.constructor.name : typeof err
        })`,
      );
      return new Map(noItem.map((r): [string, JobCharge] => [r.id, UNKNOWN_CHARGE]));
    }
  }
}
