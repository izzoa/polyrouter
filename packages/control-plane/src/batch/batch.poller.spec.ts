// add-batch-admission-limits task 3.4 (design D11 layer 3, D15): the input-file cleanup that ends
// `finish()`. The poller is built without its constructor (which opens BullMQ queues and Redis
// connections), over fakes for exactly what `finish` and the cleanup read, so the order of the
// calls, the bound and the outcome counted are pinned without a database or a provider.
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import {
  CallCancelledError,
  ProviderError,
  type BatchAdapter,
  type BatchInputDeletion,
  type CallContext,
} from '@polyrouter/data-plane';
import type { BatchJobRow, ProviderRow } from '@polyrouter/shared/server';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { BatchPoller } from './batch.poller';
import type { BatchUpstreamRuntime } from './upstream.config';

const PRINCIPAL = { userId: 'u1', orgId: null } as never;
const BOUND_MS = 60;

const RUNTIME: BatchUpstreamRuntime = {
  deleteInputFile: true,
  inputExpiresS: 172_800,
  outputExpiresS: 172_800,
  cleanupTimeoutMs: BOUND_MS,
};

/** A job the poller is about to settle. */
const jobRow = (over: Record<string, unknown> = {}): BatchJobRow =>
  ({
    id: 'job-1',
    ownerUserId: 'u1',
    agentId: 'a1',
    providerId: 'p1',
    origin: 'batch',
    status: 'finalizing',
    itemCount: 2,
    reservedCeilingMicros: 5_000,
    submittedAt: new Date('2026-12-01T00:00:00Z'),
    upstreamBatchId: 'up-1',
    bridgeEchoUnverified: false,
    cancelRequested: false,
    bridgeClosedAt: null,
    bridgeDeadlineAt: null,
    bridgeHopDueAt: null,
    bridgeEntryPosition: null,
    bridgeAttempt: null,
    tierAssigned: null,
    resultsExpireAt: null,
    completionWindowMs: 86_400_000,
    errorKind: null,
    completedCount: 0,
    failedCount: 0,
    terminalAt: null,
    updatedAt: new Date('2026-12-01T01:00:00Z'),
    ...over,
  }) as unknown as BatchJobRow;

const PROVIDER = { id: 'p1', name: 'openai-main' } as unknown as ProviderRow;

type DeleteImpl = (id: string, ctx?: CallContext) => Promise<BatchInputDeletion>;

interface Rig {
  readonly poller: BatchPoller;
  readonly metrics: ProxyMetrics;
  /** Every call that could leave a trace, in the order it happened. */
  readonly log: string[];
  readonly settled: Array<{ id: string; settlement: unknown; where: unknown }>;
  readonly released: unknown[][];
  readonly deletes: Array<{ id: string; ctx: CallContext | undefined }>;
  readonly seam: BatchAdapter;
  readonly finish: (over?: {
    job?: BatchJobRow;
    provider?: ProviderRow | null;
    batch?: BatchAdapter | null;
  }) => Promise<unknown>;
}

function rig(
  opts: {
    runtime?: BatchUpstreamRuntime | null;
    deleteInput?: DeleteImpl;
    /** No `deleteInput` on the seam (every family but OpenAI). */
    seamWithoutDelete?: boolean;
    /** `settle` loses the check-and-set: another instance already made the job terminal. */
    settleNull?: boolean;
    bridged?: boolean;
    shuttingDown?: boolean;
    /** Fields of the SETTLED row beyond what a completed job has (the cleanup reads this row). */
    settledOver?: Record<string, unknown>;
  } = {},
): Rig {
  const log: string[] = [];
  const settled: Rig['settled'] = [];
  const released: unknown[][] = [];
  const deletes: Rig['deletes'] = [];
  const metrics = new ProxyMetrics();
  const deleteInput: DeleteImpl =
    opts.deleteInput ??
    ((id, ctx) => {
      log.push('delete');
      deletes.push({ id, ctx });
      return Promise.resolve('deleted');
    });
  const seam = {
    limits: {},
    ...(opts.seamWithoutDelete === true
      ? {}
      : {
          deleteInput: (id: string, ctx?: CallContext) => {
            if (opts.deleteInput === undefined) return deleteInput(id, ctx);
            log.push('delete');
            deletes.push({ id, ctx });
            return opts.deleteInput(id, ctx);
          },
        }),
  } as unknown as BatchAdapter;
  const poller = Object.create(BatchPoller.prototype) as BatchPoller;
  Object.assign(poller, {
    logger: new Logger('BatchPoller'),
    shuttingDown: opts.shuttingDown === true,
    upstream: opts.runtime === null ? undefined : (opts.runtime ?? RUNTIME),
    metrics,
    db: {
      batchJobs: {
        settle: (_p: unknown, id: string, settlement: unknown, where: unknown) => {
          log.push('settle');
          settled.push({ id, settlement, where });
          return Promise.resolve(
            opts.settleNull === true
              ? null
              : jobRow({
                  status: 'completed',
                  completedCount: 2,
                  terminalAt: new Date('2026-12-01T01:00:00Z'),
                  // A bridged job whose claim is already closed leaves the wake as its only effect.
                  ...(opts.bridged === true
                    ? { origin: 'bridge', bridgeClosedAt: new Date('2026-12-01T01:00:00Z') }
                    : {}),
                  ...opts.settledOver,
                }),
          );
        },
      },
    },
    budgets: {
      releaseForBatch: (...args: unknown[]) => {
        log.push('release');
        released.push(args);
        return Promise.resolve();
      },
    },
    events: {
      publishToOwner: () => {
        log.push('event');
      },
    },
    wake: {
      publish: () => {
        log.push('wake');
      },
    },
    bridgeRt: { hopMinRemainingMs: 900_000, turnTotalMs: 86_400_000, claimTtlMs: 86_400_000 },
    turnEnd: {
      record: () => Promise.resolve(),
      announce: () => undefined,
      count: () => undefined,
    },
  });
  const finish: Rig['finish'] = (over = {}) =>
    (
      poller as unknown as {
        finish: (...args: unknown[]) => Promise<unknown>;
      }
    ).finish(
      PRINCIPAL,
      over.job ?? jobRow(opts.bridged === true ? { origin: 'bridge' } : {}),
      'completed',
      null,
      { completed: 2, failed: 0, settledCostMicros: 1_234, syncEquivalentMicros: null },
      {
        ...(over.provider === null ? {} : { provider: over.provider ?? PROVIDER }),
        ...(over.batch === null ? {} : { batch: over.batch ?? seam }),
      },
    );
  return { poller, metrics, log, settled, released, deletes, seam, finish };
}

const CLEANUP = 'polyrouter_batch_upstream_cleanup_total';
/** The cleanup series as `provider|outcome=count` strings, sorted. */
const counted = async (m: ProxyMetrics): Promise<string[]> =>
  (await m.metricsText())
    .split('\n')
    .filter((l) => l.startsWith(`${CLEANUP}{`))
    .map((l) => l.slice(CLEANUP.length))
    .sort();

describe('the terminal job input-file cleanup (add-batch-admission-limits, design D11 layer 3)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  describe('what it deletes and what it counts', () => {
    it('deletes the input file of a completed job once, by the job upstream id, and counts deleted', async () => {
      // *A completed job's input file is deleted*
      const r = rig();
      await r.finish();
      expect(r.deletes.map((d) => d.id)).toEqual(['up-1']);
      expect(await counted(r.metrics)).toEqual(['{provider="openai-main",outcome="deleted"} 1']);
    });

    it('counts already_gone when the seam says the file is gone', async () => {
      // *A missing file is not a failure*: the seam maps a 404 or 410 to this return value.
      const r = rig({ deleteInput: () => Promise.resolve('already_gone') });
      await r.finish();
      expect(await counted(r.metrics)).toEqual([
        '{provider="openai-main",outcome="already_gone"} 1',
      ]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('passes the call a signal that is cut at the bound', async () => {
      const r = rig();
      await r.finish();
      const signal = r.deletes[0]!.ctx?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal!.aborted).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, BOUND_MS + 40));
      expect(signal!.aborted).toBe(true);
    });

    it('counts exactly one outcome per terminal job', async () => {
      const r = rig();
      await r.finish();
      const total = (await counted(r.metrics)).reduce(
        (n, line) => n + Number(line.split(' ').pop()),
        0,
      );
      expect(total).toBe(1);
    });
  });

  describe('a job with nothing provably its own to delete is skipped, with no call', () => {
    const skipped = (label: string): string[] => [`{provider="${label}",outcome="skipped"} 1`];

    it('without the runtime', async () => {
      const r = rig({ runtime: null });
      await r.finish();
      expect(r.deletes).toEqual([]);
      expect(await counted(r.metrics)).toEqual(skipped('openai-main'));
    });

    it('with the delete switched off', async () => {
      // *The delete setting governs both deletes*
      const r = rig({ runtime: { ...RUNTIME, deleteInputFile: false } });
      await r.finish();
      expect(r.deletes).toEqual([]);
      expect(await counted(r.metrics)).toEqual(skipped('openai-main'));
    });

    it('with no upstream id, as a lost submission settles', async () => {
      const r = rig({ settledOver: { upstreamBatchId: null, status: 'failed' } });
      await r.finish({ job: jobRow({ upstreamBatchId: null }) });
      expect(r.deletes).toEqual([]);
      expect(await counted(r.metrics)).toEqual(skipped('openai-main'));
    });

    it('with an id echo that never verified, because the batch may be a stranger', async () => {
      // *Only a provably owned file is deleted*
      const r = rig({ settledOver: { bridgeEchoUnverified: true } });
      await r.finish();
      expect(r.deletes).toEqual([]);
      expect(await counted(r.metrics)).toEqual(skipped('openai-main'));
    });

    it('with no provider row, under the label (removed)', async () => {
      const r = rig();
      await r.finish({ provider: null, batch: null });
      expect(r.deletes).toEqual([]);
      expect(await counted(r.metrics)).toEqual(skipped('(removed)'));
    });

    it('with a seam that has no delete, which is every family but OpenAI', async () => {
      const r = rig({ seamWithoutDelete: true });
      await r.finish();
      expect(await counted(r.metrics)).toEqual(skipped('openai-main'));
    });

    it('with a provider row but no seam', async () => {
      const r = rig();
      await r.finish({ batch: null });
      expect(r.deletes).toEqual([]);
      expect(await counted(r.metrics)).toEqual(skipped('openai-main'));
    });

    it('while the poller is shutting down: nothing is called and nothing is counted', async () => {
      // *A shutdown during cleanup loses nothing*
      const r = rig({ shuttingDown: true });
      await r.finish();
      expect(r.deletes).toEqual([]);
      expect(await counted(r.metrics)).toEqual([]);
    });
  });

  describe('a failure never reaches the job', () => {
    it('counts a throwing seam as failed, logs the job id and the class only, and throws nothing', async () => {
      // *A cleanup failure leaves no trace in the job*
      const secret = 'file-abc123 body {"error":"quota"} sk-secret';
      const r = rig({
        deleteInput: () =>
          Promise.reject(new ProviderError('unavailable', secret, { status: 500 })),
      });
      await expect(r.finish()).resolves.toEqual({ settled: true, terminal: 'completed' });
      expect(await counted(r.metrics)).toEqual(['{provider="openai-main",outcome="failed"} 1']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('batch job-1 input cleanup failed: ProviderError');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('abc123');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sk-secret');
    });

    it('counts a seam that throws synchronously as failed', async () => {
      const r = rig({
        deleteInput: () => {
          throw new TypeError('boom');
        },
      });
      await expect(r.finish()).resolves.toEqual({ settled: true, terminal: 'completed' });
      expect(await counted(r.metrics)).toEqual(['{provider="openai-main",outcome="failed"} 1']);
      expect(warn).toHaveBeenCalledWith('batch job-1 input cleanup failed: TypeError');
    });

    it('abandons a call that never answers at the bound, counts failed, and moves on within it', async () => {
      // *A slow provider cannot stall the lane*
      const r = rig({ deleteInput: () => new Promise<never>(() => undefined) });
      const started = Date.now();
      await r.finish();
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(BOUND_MS - 5);
      expect(took).toBeLessThan(BOUND_MS + 1_500);
      expect(await counted(r.metrics)).toEqual(['{provider="openai-main",outcome="failed"} 1']);
      expect(warn).toHaveBeenCalledWith(
        'batch job-1 input cleanup failed: InputCleanupTimeoutError',
      );
    });

    it('reads the seam aborting at its own signal as the bound, not as an unknown failure', async () => {
      const r = rig({ deleteInput: () => Promise.reject(new CallCancelledError()) });
      await r.finish();
      expect(warn).toHaveBeenCalledWith(
        'batch job-1 input cleanup failed: InputCleanupTimeoutError',
      );
    });

    it('a call that fails AFTER the bound was reached raises no unhandled rejection', async () => {
      let rejectLate: (e: Error) => void = () => undefined;
      const late = new Promise<never>((_, reject) => {
        rejectLate = reject;
      });
      const r = rig({ deleteInput: () => late });
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown): void => {
        unhandled.push(e);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        await r.finish();
        rejectLate(new Error('late'));
        await new Promise((resolve) => setTimeout(resolve, 30));
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      expect(unhandled).toEqual([]);
    });

    it('leaves the row, counts, settled cost, reservation and error kind identical whether the delete succeeds or throws', async () => {
      const ok = rig();
      const okResult = await ok.finish();
      const bad = rig({ deleteInput: () => Promise.reject(new Error('nope')) });
      const badResult = await bad.finish();
      expect(badResult).toEqual(okResult);
      // `terminalAt` is the wall clock at each run's settle, so two runs differ by a millisecond
      // under load: check it is a date, then compare everything else exactly.
      const unstamped = (r: Rig): unknown[] =>
        r.settled.map(({ settlement, ...rest }) => {
          const { terminalAt, ...fields } = settlement as Record<string, unknown>;
          expect(terminalAt).toBeInstanceOf(Date);
          return { ...rest, settlement: fields };
        });
      expect(unstamped(bad)).toEqual(unstamped(ok));
      expect(bad.released).toEqual(ok.released);
      // The settlement carries the job's own numbers, written once, with no error kind.
      expect(ok.settled).toHaveLength(1);
      expect(ok.settled[0]!.settlement).toMatchObject({
        status: 'completed',
        completedCount: 2,
        failedCount: 0,
        settledCostMicros: 1_234,
      });
      expect(ok.settled[0]!.settlement).not.toHaveProperty('errorKind');
      expect(ok.released).toEqual([[PRINCIPAL, 'a1', expect.any(Date), 5_000]]);
      // Only the calls `finish` always made, then the delete: the cleanup wrote nothing else.
      expect(ok.log).toEqual(['settle', 'release', 'event', 'delete']);
      expect(bad.log).toEqual(['settle', 'release', 'event', 'delete']);
    });
  });

  describe('where it sits in finish()', () => {
    it('runs nothing when the settle lost the check-and-set', async () => {
      // A `finish()` whose settle returned null is another instance's job to clean up.
      const r = rig({ settleNull: true });
      await expect(r.finish()).resolves.toEqual({ settled: false, terminal: null });
      expect(r.deletes).toEqual([]);
      expect(r.log).toEqual(['settle']);
      expect(await counted(r.metrics)).toEqual([]);
    });

    it("wakes a bridged job's waiters BEFORE the provider is called", async () => {
      // *A bridged waiter is woken before the delete starts*
      const r = rig({ bridged: true });
      await r.finish();
      expect(r.log).toContain('wake');
      expect(r.log).toContain('delete');
      expect(r.log.indexOf('wake')).toBeLessThan(r.log.indexOf('delete'));
      // And after the terminal row, the release and the dashboard event.
      for (const earlier of ['settle', 'release', 'event']) {
        expect(r.log.indexOf(earlier)).toBeLessThan(r.log.indexOf('delete'));
      }
      expect(r.log[r.log.length - 1]).toBe('delete');
    });

    it('does not make a waiter wait for the delete: the wake is out before a parked delete answers', async () => {
      let release: () => void = () => undefined;
      const parked = new Promise<BatchInputDeletion>((resolve) => {
        release = () => resolve('deleted');
      });
      const r = rig({ bridged: true, deleteInput: () => parked });
      const done = r.finish();
      await new Promise((resolve) => setTimeout(resolve, 10));
      // The delete has been asked for and has not answered, and the waiter is already woken.
      expect(r.log).toContain('delete');
      expect(r.log).toContain('wake');
      release();
      await done;
      expect(await counted(r.metrics)).toEqual(['{provider="openai-main",outcome="deleted"} 1']);
    });
  });
});
