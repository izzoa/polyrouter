// add-batch-admission-limits task 3.4 (design D11 layer 3, D15): the input-file cleanup that ends
// `finish()`. The poller is built without its constructor (which opens BullMQ queues and Redis
// connections), over fakes for exactly what `finish` and the cleanup read, so the order of the
// calls, the bound and the outcome counted are pinned without a database or a provider.
//
// Task 9.5 (design D5) adds the admission half over the same kind of rig: the release at every
// terminal status, which `finish()` makes, and the heal, which is the fifth step of the bridged
// lane's maintenance.
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import {
  CallCancelledError,
  ProviderError,
  type BatchAdapter,
  type BatchInputDeletion,
  type CallContext,
} from '@polyrouter/data-plane';
import type { BatchJobErrorKind } from '@polyrouter/shared';
import { userPrincipal, type BatchJobRow, type ProviderRow } from '@polyrouter/shared/server';
import { batchAdmissionConfigSchema, resolveAdmissionRuntime } from '../admission/admission.config';
import {
  BatchAdmission,
  type AdmissionHoldRow,
  type HealIfDueInput,
  type ReleaseRef,
} from '../admission/batch-admission.service';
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
    modelId: 'm1',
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
    status?: 'completed' | 'failed' | 'expired' | 'cancelled';
    errorKind?: BatchJobErrorKind | null;
  }) => Promise<unknown>;
  /** The fake admission gate the poller was built with, when the rig was asked for one. */
  readonly gate: FakeGate | null;
}

/** A stand-in for the admission gate that records every release the poller makes of a terminal job
 * (into the rig's own event log, so its place among the writes is pinned) and every heal it is asked
 * for, and can be told to fail either. */
interface FakeGate {
  readonly admission: BatchAdmission;
  readonly released: ReleaseRef[];
  readonly heals: HealIfDueInput[];
}

interface GateOptions {
  /** `releaseTerminal` rejects with this. */
  releaseError?: unknown;
  /** `releaseTerminal` throws this synchronously instead of returning a promise. */
  releaseThrows?: unknown;
  /** `healIfDue` rejects with this. */
  healError?: unknown;
}

function fakeGate(log: string[], opts: GateOptions = {}): FakeGate {
  const released: ReleaseRef[] = [];
  const heals: HealIfDueInput[] = [];
  const admission = {
    releaseTerminal: (ref: ReleaseRef): Promise<void> => {
      log.push('admission');
      released.push(ref);
      if (opts.releaseThrows !== undefined) throw opts.releaseThrows as Error;
      return opts.releaseError === undefined
        ? Promise.resolve()
        : Promise.reject(opts.releaseError as Error);
    },
    healIfDue: (input: HealIfDueInput): Promise<void> => {
      log.push('heal');
      heals.push(input);
      return opts.healError === undefined
        ? Promise.resolve()
        : Promise.reject(opts.healError as Error);
    },
  } as unknown as BatchAdmission;
  return { admission, released, heals };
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
    /** Build the poller with a fake admission gate (absent: built without one). */
    admission?: GateOptions;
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
  const gate = opts.admission === undefined ? null : fakeGate(log, opts.admission);
  const poller = Object.create(BatchPoller.prototype) as BatchPoller;
  Object.assign(poller, {
    logger: new Logger('BatchPoller'),
    shuttingDown: opts.shuttingDown === true,
    upstream: opts.runtime === null ? undefined : (opts.runtime ?? RUNTIME),
    admission: gate?.admission,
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
      over.status ?? 'completed',
      over.errorKind ?? null,
      { completed: 2, failed: 0, settledCostMicros: 1_234, syncEquivalentMicros: null },
      {
        ...(over.provider === null ? {} : { provider: over.provider ?? PROVIDER }),
        ...(over.batch === null ? {} : { batch: over.batch ?? seam }),
      },
    );
  return { poller, metrics, log, settled, released, deletes, seam, finish, gate };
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

// ---------------------------------------------------------------------------------------------
// add-batch-admission-limits task 9.5 (design D5): a terminal job releases its admission holds.
// ---------------------------------------------------------------------------------------------

describe('a terminal job releases its admission holds (add-batch-admission-limits D5)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  /** The ids the release names: the row's own, which are the ones the submission reserved under. */
  const REF: ReleaseRef = {
    ownerUserId: 'u1',
    providerId: 'p1',
    modelId: 'm1',
    jobId: 'job-1',
  };

  type Terminal = 'completed' | 'failed' | 'expired' | 'cancelled';
  const KINDS: ReadonlyArray<[string, Terminal, BatchJobErrorKind | null]> = [
    ['completed', 'completed', null],
    ['failed', 'failed', 'upstream_rejected'],
    ['expired', 'expired', null],
    ['cancelled', 'cancelled', null],
    ['submit_lost', 'failed', 'submit_lost'],
    ['submit_unresolved', 'failed', 'submit_unresolved'],
    ['provider_missing', 'failed', 'provider_missing'],
  ];

  it.each(KINDS)(
    '%s releases the job once, by the row owner, provider and model and the job id',
    async (name, status, errorKind) => {
      // *Every terminal status releases the gauges*
      const r = rig({ admission: {} });
      // A job whose provider is gone has no adapter and no provider row to hand the finish.
      const noProvider = name === 'provider_missing' ? { provider: null, batch: null } : {};
      await r.finish({ status, errorKind, ...noProvider });
      expect(r.gate!.released).toEqual([REF]);
    },
  );

  it('releases under the owner id the submission keyed its hold by: the principal the poller acts under', async () => {
    // The submit side keys a hold by `principal.userId`; the poller derives its principal from the
    // row, so the row's owner and the principal's id are one value and the release finds the hold.
    const r = rig({ admission: {} });
    await r.finish();
    expect(r.gate!.released[0]!.ownerUserId).toBe((PRINCIPAL as { userId: string }).userId);
  });

  it('releases after the settle and the budget release, and before the event and the cleanup', async () => {
    const r = rig({ admission: {} });
    await r.finish();
    expect(r.log).toEqual(['settle', 'release', 'admission', 'event', 'delete']);
  });

  it('releases nothing when the settle lost the check-and-set: another instance owns that job', async () => {
    // *A lost race never takes another instance's hold*: the release is after the early return.
    const r = rig({ settleNull: true, admission: {} });
    await expect(r.finish()).resolves.toEqual({ settled: false, terminal: null });
    expect(r.gate!.released).toEqual([]);
    expect(r.log).toEqual(['settle']);
  });

  it('releases a job once however the transition is reached again: one finish, one release', async () => {
    const r = rig({ admission: {} });
    await r.finish();
    expect(r.gate!.released).toHaveLength(1);
  });

  describe.each([
    ['rejects', { releaseError: new Error('redis down: batch:adm:{u1:p1}:creates') }, 'Error'],
    [
      'throws synchronously',
      { releaseThrows: new TypeError('boom batch:adm:{u1:p1}') },
      'TypeError',
    ],
  ] as const)('a release that %s', (_how, gate, errorClass) => {
    it('never blocks the transition: the row, the reservation, the wake and the cleanup are as without admission', async () => {
      // *A failed release never blocks the transition*
      const without = rig({ bridged: true });
      const baseline = await without.finish();
      const r = rig({ bridged: true, admission: gate });
      await expect(r.finish()).resolves.toEqual(baseline);
      // The same writes in the same order, the reservation released, the waiter woken and the
      // provider's input file deleted: only the release itself is added to the log.
      expect(r.log.filter((x) => x !== 'admission')).toEqual(without.log);
      expect(r.log).toEqual(
        expect.arrayContaining(['settle', 'release', 'event', 'wake', 'delete']),
      );
      expect(r.released).toEqual(without.released);
      expect(r.settled).toHaveLength(1);
    });

    it('is logged by job id and error class alone, never the message, a key or an id of another kind', async () => {
      const r = rig({ admission: gate });
      await r.finish();
      expect(warn).toHaveBeenCalledWith(`batch job-1 admission release failed: ${errorClass}`);
      const logged = JSON.stringify(warn.mock.calls);
      for (const leak of ['batch:adm', 'redis down', 'boom', 'u1', 'p1', 'm1']) {
        expect(logged).not.toContain(leak);
      }
    });
  });

  it('a poller built without the gate is exactly as before: no release, the same writes', async () => {
    const r = rig();
    expect(r.gate).toBeNull();
    await r.finish();
    expect(r.log).toEqual(['settle', 'release', 'event', 'delete']);
  });
});

// ---------------------------------------------------------------------------------------------
// add-batch-admission-limits task 9.5 (design D5): the heal is the fifth step of the bridged lane.
// ---------------------------------------------------------------------------------------------

describe('the admission heal on the bridged lane (add-batch-admission-limits D5)', () => {
  type Step = 'release' | 'close' | 'abandon' | 'erase';
  type ProviderAnswer = { name: string; baseUrl: string | null; secret?: string } | null;

  interface LaneOptions {
    /** A fake gate (absent: no gate), or a REAL gate that is switched off. */
    admission?: GateOptions | 'real-off';
    /** The bridged rows the lane's own read returns (default: none, so no bridged job exists). */
    laneRows?: BatchJobRow[];
    /** What the instance-level accessor returns, given the limit it was asked for. */
    holds?: (limit: number) => AdmissionHoldRow[];
    /** What the owner-scoped provider lookup returns (default: a row). */
    provider?: ProviderAnswer;
    /** One of the claim sweeps rejects with this. */
    failStep?: { step: Step; error: Error };
  }

  function laneRig(opts: LaneOptions = {}) {
    const log: string[] = [];
    const step = (name: Step): jest.Mock =>
      jest.fn(() => {
        log.push(name);
        return opts.failStep?.step === name
          ? Promise.reject(opts.failStep.error)
          : Promise.resolve([]);
      });
    const sweeps = {
      releaseUnadopted: step('release'),
      closeExpiredClaims: step('close'),
      closeAbandonedHops: step('abandon'),
      eraseDigests: step('erase'),
    };
    const holdLimits: number[] = [];
    const admissionHolds = jest.fn((limit: number) => {
      holdLimits.push(limit);
      return Promise.resolve(opts.holds?.(limit) ?? []);
    });
    const findProvider = jest.fn(() =>
      Promise.resolve(
        opts.provider === undefined
          ? { name: 'OpenAI work', baseUrl: 'https://api.openai.com/v1', secret: 'sk-x' }
          : opts.provider,
      ),
    );
    const gate =
      opts.admission === undefined || opts.admission === 'real-off'
        ? null
        : fakeGate(log, opts.admission);
    const real =
      opts.admission === 'real-off'
        ? new BatchAdmission(
            null as never,
            resolveAdmissionRuntime(
              batchAdmissionConfigSchema.parse({ BATCH_ADMISSION_ENABLED: 'false' }),
            ),
          )
        : undefined;
    const advance = jest.fn(() => Promise.resolve({ settled: false, terminal: null }));
    const poller = Object.create(BatchPoller.prototype) as BatchPoller;
    Object.assign(poller, {
      logger: new Logger('BatchPoller'),
      shuttingDown: false,
      inFlight: new Set<string>(),
      metrics: new ProxyMetrics(),
      sweeps,
      advance,
      admission: gate?.admission ?? real,
      leases: { acquire: () => Promise.resolve({ release: () => Promise.resolve() }) },
      maintenance: {
        batchJobs: {
          bridgeLaneRows: () => {
            log.push('lane-read');
            return Promise.resolve(opts.laneRows ?? []);
          },
          admissionHolds,
        },
      },
      db: {
        providers: { findById: findProvider },
        batchJobs: {
          findById: (_p: unknown, id: string) =>
            Promise.resolve(jobRow({ id, origin: 'bridge', status: 'in_progress' })),
        },
      },
    });
    const occurrence = (): Promise<void> => poller.sweepBridged();
    return {
      poller,
      log,
      sweeps,
      gate,
      admissionHolds,
      holdLimits,
      findProvider,
      advance,
      occurrence,
    };
  }

  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it('runs after the four claim sweeps, as the fifth step', async () => {
    const r = laneRig({ admission: {} });
    await r.occurrence();
    expect(r.log).toEqual(['lane-read', 'release', 'close', 'abandon', 'erase', 'heal']);
  });

  it('runs on an occurrence that found no bridged job at all', async () => {
    // *The heal runs without any bridged job and stops when admission is off*
    const r = laneRig({ admission: {}, laneRows: [] });
    await r.occurrence();
    expect(r.advance).not.toHaveBeenCalled();
    expect(r.gate!.heals).toHaveLength(1);
  });

  it('is handed the instance-level read and an owner-scoped provider lookup, nothing else', async () => {
    const holds: AdmissionHoldRow[] = [
      {
        ownerUserId: 'u-9',
        providerId: 'p-9',
        modelId: 'm-9',
        id: 'j-9',
        itemCount: 3,
        estimatedInputTokens: 1_200,
      },
    ];
    const r = laneRig({ admission: {}, holds: () => holds });
    await r.occurrence();
    const input = r.gate!.heals[0]!;
    // The rows come through the accessor, never nothing and never by id.
    await expect(input.readRows()).resolves.toEqual(holds);
    expect(r.admissionHolds).toHaveBeenCalledTimes(1);
    // The lookup is OWNER-SCOPED by the row's own owner (invariant 5), and only the two fields the
    // heal needs leave it: a credential or any other column of the provider row is dropped.
    await expect(input.providerOf('u-9', 'p-9')).resolves.toEqual({
      name: 'OpenAI work',
      baseUrl: 'https://api.openai.com/v1',
    });
    expect(r.findProvider).toHaveBeenCalledWith(userPrincipal('u-9'), 'p-9');
  });

  it('reports a provider row that no longer exists as null, so its holds drain', async () => {
    const r = laneRig({ admission: {}, provider: null });
    await r.occurrence();
    await expect(r.gate!.heals[0]!.providerOf('u-9', 'p-9')).resolves.toBeNull();
  });

  describe('the rows it reads are the COMPLETE set or none', () => {
    it('asks for one row more than it accepts, and a read that fills that extra row ends the attempt', async () => {
      // The heal REMOVES a hold no row backs: a read cut short by its limit would drain the holds of
      // every row left out, so a truncated read never reaches it.
      const r = laneRig({ admission: {} });
      await r.occurrence();
      const input = r.gate!.heals[0]!;
      await input.readRows();
      const asked = r.holdLimits[0]!;
      const row = (n: number): AdmissionHoldRow => ({
        ownerUserId: 'u',
        providerId: 'p',
        modelId: 'm',
        id: `j-${n}`,
        itemCount: 1,
        estimatedInputTokens: 1,
      });
      const rows = (n: number): AdmissionHoldRow[] => Array.from({ length: n }, (_, i) => row(i));

      // One short of the extra row: the whole live set fit, and it is returned as it is.
      const whole = laneRig({ admission: {}, holds: (limit) => rows(limit - 1) });
      await whole.occurrence();
      await expect(whole.gate!.heals[0]!.readRows()).resolves.toHaveLength(asked - 1);

      // The extra row was filled: there may be more, so the read fails with its own class.
      const cut = laneRig({ admission: {}, holds: (limit) => rows(limit) });
      await cut.occurrence();
      await expect(cut.gate!.heals[0]!.readRows()).rejects.toMatchObject({
        name: 'AdmissionRowsTruncatedError',
      });
    });
  });

  it('is off with the gate: a switched-off gate reads no row and looks up no provider', async () => {
    // *...stops when admission is off*: nothing is read, nothing is touched, the sweeps still run.
    const r = laneRig({ admission: 'real-off', holds: () => [] });
    await r.occurrence();
    expect(r.admissionHolds).not.toHaveBeenCalled();
    expect(r.findProvider).not.toHaveBeenCalled();
    expect(r.log).toEqual(['lane-read', 'release', 'close', 'abandon', 'erase']);
  });

  it('is absent without the gate: a poller built without it runs its four steps as before', async () => {
    const r = laneRig();
    await r.occurrence();
    expect(r.log).toEqual(['lane-read', 'release', 'close', 'abandon', 'erase']);
    expect(r.admissionHolds).not.toHaveBeenCalled();
  });

  describe('a failing heal stops nothing else', () => {
    const secret = 'ECONNRESET batch:adm:{u-1:p-1}:creates sk-secret';

    it('is contained: the occurrence resolves, the claim sweeps ran, and the next occurrence runs the lane again', async () => {
      // *A failing heal stops nothing else*
      const row = jobRow({ id: 'j-lane', origin: 'bridge', status: 'in_progress' });
      const r = laneRig({ admission: { healError: new Error(secret) }, laneRows: [row] });
      await expect(r.occurrence()).resolves.toBeUndefined();
      expect(r.log).toEqual(['lane-read', 'release', 'close', 'abandon', 'erase', 'heal']);
      expect(r.advance).toHaveBeenCalledTimes(1);

      // The next occurrence polls and sweeps as usual.
      await expect(r.occurrence()).resolves.toBeUndefined();
      expect(r.advance).toHaveBeenCalledTimes(2);
      expect(r.sweeps.releaseUnadopted).toHaveBeenCalledTimes(2);
      expect(r.sweeps.eraseDigests).toHaveBeenCalledTimes(2);
    });

    it('logs the error class alone: no message, key, owner or provider id', async () => {
      const r = laneRig({ admission: { healError: new Error(secret) } });
      await r.occurrence();
      expect(warn).toHaveBeenCalledWith('batch bridge admission sweep failed: Error');
      const logged = JSON.stringify(warn.mock.calls);
      for (const leak of ['ECONNRESET', 'batch:adm', 'sk-secret', 'u-1', 'p-1']) {
        expect(logged).not.toContain(leak);
      }
    });

    it('does not turn the lane into a failed job when the heal throws something that is not an Error', async () => {
      const r = laneRig({ admission: { healError: 'plain string' } });
      await expect(r.occurrence()).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith('batch bridge admission sweep failed: string');
    });

    it('is not stopped by a claim sweep that failed before it', async () => {
      const r = laneRig({
        admission: {},
        failStep: { step: 'close', error: new Error('deadlock detected') },
      });
      await r.occurrence();
      expect(r.log).toEqual(['lane-read', 'release', 'close', 'abandon', 'erase', 'heal']);
      expect(warn).toHaveBeenCalledWith('batch bridge close sweep failed: deadlock detected');
    });
  });
});
