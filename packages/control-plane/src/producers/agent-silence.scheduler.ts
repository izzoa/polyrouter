import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { REDIS_CLIENT } from '@polyrouter/shared/server';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import {
  AGENT_HEALTH_READER,
  type AgentHealthReader,
  type SilentAgentCursor,
} from '../database/agent-health.reader';
import { NotificationService } from '../notifications/notification.service';
import { jobFailureReason, withDeadline } from '../notifications/notify.queue';
import { PRODUCERS_CONFIG, type ProducersConfig } from './producers.config';

/** Its own queue: two Workers on one queue each take whichever job is next, and the weekly
 * worker drops names it does not know (design decision 3). */
export const AGENT_HEALTH_QUEUE = 'agent-health';
const SCHEDULER_ID = 'agent-silence';
const JOB_NAME = 'agent_silence';
const RECONCILE_TIMEOUT_MS = 3_000;
const RECONCILE_RETRY_MS = 30_000;
export const SILENT_PAGE_SIZE = 500;
export const SILENT_PAGE_BUDGET = 20;

/** One sweep: walk the silent agents in pages from `resumeAfter` and emit `agent_silent` for
 * each, to its own owner. Returns where the page budget stopped it, or null once the walk
 * reached the end (the next sweep starts over). Extracted so it is testable without a queue. */
export async function runAgentSilenceSweep(
  reader: Pick<AgentHealthReader, 'listSilentAgents'>,
  notifications: Pick<NotificationService, 'emit'>,
  resumeAfter: SilentAgentCursor | null,
  limits: { readonly pageSize: number; readonly pageBudget: number } = {
    pageSize: SILENT_PAGE_SIZE,
    pageBudget: SILENT_PAGE_BUDGET,
  },
): Promise<SilentAgentCursor | null> {
  const logger = new Logger('AgentSilenceSweep');
  let after = resumeAfter;
  for (let page = 0; page < limits.pageBudget; page++) {
    const rows = await reader.listSilentAgents(after, limits.pageSize);
    for (const r of rows) {
      try {
        await notifications.emit({
          type: 'agent_silent',
          scope: {
            ownerUserId: r.ownerUserId,
            agentId: r.agentId,
            lifecycleId: String(r.referenceAtMs),
          },
          fields: { agentName: r.name, afterMinutes: r.afterMinutes },
        });
      } catch (err) {
        logger.warn(`agent_silent emit skipped: ${String((err as Error).message)}`);
      }
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < limits.pageSize) return null;
    after = { referenceAtMs: last.referenceAtMs, agentId: last.agentId };
  }
  return after;
}

/**
 * Looks for silent agents on a BullMQ Job Scheduler (single-run across instances), off every
 * request path (invariant 11). Reconciliation is fail-open so a down Redis never gates boot.
 */
@Injectable()
export class AgentSilenceScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('AgentSilenceScheduler');
  private readonly producerConn: Redis;
  private readonly workerConn: Redis | undefined;
  private readonly queue: Queue;
  private readonly worker: Worker | undefined;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private shuttingDown = false;
  /** Where the last sweep's page budget stopped. Lost on restart, which only restarts the walk. */
  private resumeAfter: SilentAgentCursor | null = null;

  constructor(
    @Inject(REDIS_CLIENT) redis: Redis,
    @Inject(AGENT_HEALTH_READER) private readonly reader: AgentHealthReader,
    private readonly notifications: NotificationService,
    @Inject(PRODUCERS_CONFIG) private readonly cfg: ProducersConfig,
  ) {
    // The producer Queue always exists, so reconcile can remove a schedule left by an earlier
    // configuration; the consuming Worker only when the sweep is on.
    this.producerConn = redis.duplicate({
      maxRetriesPerRequest: 3,
      connectTimeout: 2_000,
      commandTimeout: 2_000,
    });
    this.producerConn.on('error', () => {});
    if (this.producerConn.status === 'wait') void this.producerConn.connect().catch(() => {});
    this.queue = new Queue(AGENT_HEALTH_QUEUE, { connection: this.producerConn });
    this.queue.on('error', () => {});
    if (cfg.agentSilentSweepMs > 0) {
      this.workerConn = redis.duplicate({ maxRetriesPerRequest: null });
      this.workerConn.on('error', () => {});
      if (this.workerConn.status === 'wait') void this.workerConn.connect().catch(() => {});
      this.worker = new Worker(AGENT_HEALTH_QUEUE, (job) => this.process(job), {
        connection: this.workerConn,
      });
      this.worker.on('error', () => {});
      this.worker.on('failed', (job, err) =>
        this.logger.warn(`agent silence sweep ${job?.id ?? '?'} failed: ${jobFailureReason(err)}`),
      );
    }
  }

  onApplicationBootstrap(): void {
    // Fire-and-forget: reconciliation must never gate boot (invariant 1).
    void this.reconcile();
  }

  private async reconcile(): Promise<void> {
    if (this.shuttingDown) return;
    try {
      await withDeadline(this.applySchedule(), RECONCILE_TIMEOUT_MS, 'reconcile_timeout');
    } catch (err) {
      this.logger.warn(
        `agent silence scheduler reconcile deferred: ${String((err as Error).message)}`,
      );
      if (!this.shuttingDown) {
        this.reconcileTimer = setTimeout(() => void this.reconcile(), RECONCILE_RETRY_MS);
        this.reconcileTimer.unref();
      }
    }
  }

  private async applySchedule(): Promise<void> {
    if (this.cfg.agentSilentSweepMs > 0) {
      await this.queue.upsertJobScheduler(
        SCHEDULER_ID,
        { every: this.cfg.agentSilentSweepMs },
        {
          name: JOB_NAME,
          // No retry: the next tick is the retry. Bounded retention.
          opts: { removeOnComplete: { count: 10 }, removeOnFail: { age: 86_400 } },
        },
      );
    } else {
      await this.queue.removeJobScheduler(SCHEDULER_ID);
    }
  }

  private async process(job: Job): Promise<void> {
    if (job.name !== JOB_NAME) return;
    await this.runSweep();
  }

  async runSweep(): Promise<void> {
    this.resumeAfter = await runAgentSilenceSweep(
      this.reader,
      this.notifications,
      this.resumeAfter,
    );
  }

  async onApplicationShutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    const bounded = (p: Promise<unknown>): Promise<void> =>
      Promise.race([
        p.then(
          () => {},
          () => {},
        ),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 2_000);
          t.unref();
        }),
      ]);
    if (this.worker) await bounded(this.worker.close());
    await bounded(this.queue.close());
    this.producerConn.disconnect();
    this.workerConn?.disconnect();
  }
}
