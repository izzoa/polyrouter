// The bridge's bounded wait (add-batch-bridge task 7.1, design D11), against fake timers: how long
// an attempt holds and in what way, what ends it, and what it is answered with. The port, the
// batch service and the drain registry are fakes; the registry and the wake bus are real. Nothing
// here sleeps: the clock is advanced, so the 50 s and 120 s bounds are exact.
import type { NormalizedRequest, RouteTier } from '@polyrouter/data-plane';
import { getAdapter } from '@polyrouter/data-plane';
import type { BatchJobRow, PersistencePort, Principal } from '@polyrouter/shared/server';
import { TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS, userPrincipal } from '@polyrouter/shared/server';
import { InProcessBridgeWakeBus } from '../batch/bridge-wake.bus';
import type { BatchService, BridgeSubmission } from '../batch/batch.service';
import { BridgeRequired, ProxyError, bridgePending } from '../proxy/proxy-errors';
import type { StreamDrainRegistry } from '../proxy/stream-drain.registry';
import { BridgePersistenceError } from './bridge-persistence-error';
import { bridgeConfigSchema, resolveBridgeRuntime, type BridgeRuntime } from './bridge.config';
import { BridgeService } from './bridge.service';
import { BridgeWaiterRegistry } from './bridge-waiter.registry';
import type { BridgeHandoff, BridgeRequestContext, HoldControl } from './bridge.types';

const P: Principal = userPrincipal('owner-1');
const SECRET = 'd'.repeat(64);
const TIER: RouteTier = {
  id: 't1',
  key: 'night',
  interactiveMode: 'bridge',
  bridgeDrainUntil: null,
  bridgeAttemptDeadlineMs: TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  bridgeCacheTtl: 'keep',
};
const TEXT: NormalizedRequest = getAdapter('openai').requestIn({
  model: 'night',
  messages: [{ role: 'user', content: 'hello' }],
});

const KEEPALIVE = { heartbeatMs: 1_000, earlyCommitMs: 3_000 };
const CLAUDE_CODE = { 'user-agent': 'claude-cli/2.1.0 (external, cli)' };

const open = (id: string, over: Partial<BatchJobRow> = {}): BatchJobRow =>
  ({
    id,
    status: 'in_progress',
    cancelRequested: false,
    bridgeClosedAt: null,
    bridgeTurnId: null,
    bridgeHopDueAt: null,
    bridgeDeadlineAt: null,
    bridgeSlot: 0,
    ...over,
  }) as unknown as BatchJobRow;

const claimHandoff = (): BridgeHandoff => ({
  kind: 'claim',
  tier: TIER,
  entries: [{ modelId: 'm1', position: 0, mode: 'batch' }],
  protocol: 'openai',
  wireBody: { model: 'night' },
  request: TEXT,
  chars: 20,
  slot: 0,
});
const attachHandoff = (id = 'job-1'): BridgeHandoff => ({
  kind: 'attach',
  tier: TIER,
  job: open(id),
  decision: { action: 'attach', row: open(id) },
});

interface Rig {
  readonly svc: BridgeService;
  readonly registry: BridgeWaiterRegistry;
  readonly bus: InProcessBridgeWakeBus;
  readonly rt: BridgeRuntime;
  /** The rows the bound job's re-read answers: a missing key is a vanished row. */
  readonly rows: Map<string, BatchJobRow>;
  readonly turnHead: jest.Mock<Promise<BatchJobRow | null>, [Principal, string]>;
  readonly lookupOpen: jest.Mock;
  readonly submitOne: jest.Mock<
    Promise<unknown>,
    [Principal, string | null, unknown, { claim: BridgeSubmission }]
  >;
}

function rig(opts: { drain?: boolean; maxHeld?: number } = {}): Rig {
  const rt = {
    ...resolveBridgeRuntime(bridgeConfigSchema.parse({})),
    maxHeld: opts.maxHeld ?? 8,
  };
  const registry = new BridgeWaiterRegistry(rt);
  const bus = new InProcessBridgeWakeBus();
  const rows = new Map<string, BatchJobRow>();
  // The turn's newest row, as the store reads it for a waiter.
  const turnHead = jest.fn((_p: Principal, turnId: string) =>
    Promise.resolve(
      [...rows.values()]
        .filter((row) => (row.bridgeTurnId ?? row.id) === turnId)
        .sort((a, b) => (b.bridgeAttempt ?? 1) - (a.bridgeAttempt ?? 1))[0] ?? null,
    ),
  );
  const lookupOpen = jest.fn(() => Promise.resolve([]));
  const db = { bridge: { lookupOpen, turnHead } } as unknown as PersistencePort;
  const submitOne = jest.fn<
    Promise<unknown>,
    [Principal, string | null, unknown, { claim: BridgeSubmission }]
  >();
  const batch = {
    enabled: true,
    // Every request passes pre-flight on its tier's first reserved entry.
    preflightEntries: () => Promise.resolve({ position: 0 }),
    submitOne,
  };
  const drain =
    opts.drain === true
      ? ({
          drainingRefusal: () =>
            new ProxyError(503, 'server is shutting down', 'api_error', 'unavailable', {
              'retry-after': '5',
              'x-should-retry': 'true',
            }),
          onDrainStart: () => () => undefined,
        } as unknown as StreamDrainRegistry)
      : undefined;
  const svc = new BridgeService(db, rt, batch as unknown as BatchService, registry, bus, drain);
  return { svc, registry, bus, rt, rows, turnHead, lookupOpen, submitOne };
}

interface Hold {
  readonly control: HoldControl;
  readonly set: Array<string | null>;
  readonly cancels: { count: number };
  /** The callbacks the bridge registered for the response's `finish`. */
  readonly finish: Array<() => void>;
  sent: boolean;
}

function hold(sent = false): Hold {
  const set: Array<string | null> = [];
  const cancels = { count: 0 };
  const h: Hold = {
    set,
    cancels,
    finish: [],
    sent,
    control: {
      cancelEarlyCommit: () => {
        cancels.count += 1;
        return true;
      },
      headersSent: () => h.sent,
      setBatchIdHeader: (id) => {
        if (h.sent) return false;
        set.push(id);
        return true;
      },
      onFinish: (cb) => {
        h.finish.push(cb);
      },
    },
  };
  return h;
}

function ctx(over: Partial<BridgeRequestContext> = {}): BridgeRequestContext {
  return {
    principal: P,
    agentId: 'agent-1',
    bridgeReady: true,
    protocol: 'openai',
    headers: {},
    wireBody: { model: 'night' },
    signal: new AbortController().signal,
    arrivedAt: new Date(),
    keepalive: KEEPALIVE,
    ...over,
  };
}

type Outcome =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown };

/** Starts the attempt and tracks how it settles, without awaiting it. */
function start(
  r: Rig,
  handoff: BridgeHandoff,
  h: Hold,
  c: BridgeRequestContext,
  mode: 'buffered' | 'stream' = 'buffered',
): { settled: () => Outcome | null } {
  const err = new BridgeRequired<BridgeHandoff>(handoff);
  let outcome: Outcome | null = null;
  const run =
    mode === 'buffered' ? r.svc.serve(err, c, h.control) : r.svc.serveStream(err, c, h.control);
  run.then(
    (value) => {
      outcome = { ok: true, value };
    },
    (error: unknown) => {
      outcome = { ok: false, error };
    },
  );
  return { settled: () => outcome };
}

const errorOf = (o: Outcome | null): ProxyError => {
  if (o === null || o.ok) throw new Error('expected the attempt to have failed');
  if (!(o.error instanceof ProxyError)) throw new Error(`not a ProxyError: ${String(o.error)}`);
  return o.error;
};

/** A claim that commits, holds its reservation and then never finishes: the create is slow.
 * `reserve: false` stops before the reservation is decided (it is still pending). */
function slowClaim(
  r: Rig,
  opts: { jobId?: string; reserve?: boolean } = {},
): { finish: (v?: unknown) => void } {
  const jobId = opts.jobId ?? 'job-1';
  let finish!: (v?: unknown) => void;
  r.submitOne.mockImplementationOnce((_p, _a, _i, { claim }) => {
    const row = open(jobId);
    r.rows.set(jobId, row);
    claim.onInserted(row);
    claim.onCommitted(row);
    if (opts.reserve !== false) claim.onReserved?.();
    return new Promise((resolve) => {
      finish = (v) => resolve(v ?? { row });
    });
  });
  return { finish: (v) => finish(v) };
}

const tick = (ms = 0): Promise<void> => jest.advanceTimersByTimeAsync(ms);

describe('BridgeService bounded wait (add-batch-bridge task 7.1, design D11)', () => {
  const saved = { secret: process.env['API_KEY_HMAC_SECRET'], mode: process.env['MODE'] };
  beforeAll(() => {
    process.env['API_KEY_HMAC_SECRET'] = SECRET;
    process.env['MODE'] = 'selfhosted';
  });
  afterAll(() => {
    if (saved.secret === undefined) delete process.env['API_KEY_HMAC_SECRET'];
    else process.env['API_KEY_HMAC_SECRET'] = saved.secret;
    if (saved.mode === undefined) delete process.env['MODE'];
    else process.env['MODE'] = saved.mode;
  });
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  describe('the hold bound, from arrival', () => {
    it('a buffered re-attach holds to BRIDGE_NONSTREAM_HOLD_MS and then answers batch_pending naming its job', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx());
      await tick(r.rt.nonstreamHoldMs - 1);
      expect(run.settled()).toBeNull();
      expect(r.registry.held).toBe(1);
      await tick(1);
      const err = errorOf(run.settled());
      expect(err.code).toBe('batch_pending');
      expect(err.status).toBe(429);
      expect(err.headers['retry-after']).toBe(String(r.rt.retryAfterS));
      expect(err.headers['x-should-retry']).toBe('true');
      // Bound to a committed row from the start: the answer carries its id.
      expect(h.set).toEqual(['job-1']);
      expect(r.registry.held).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('the bound counts from request ARRIVAL, not from when the bridge got the attempt', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const arrivedAt = new Date(Date.now() - 20_000);
      const run = start(r, attachHandoff(), hold(), ctx({ arrivedAt }));
      await tick(r.rt.nonstreamHoldMs - 20_000 - 1);
      expect(run.settled()).toBeNull();
      await tick(1);
      expect(errorOf(run.settled()).code).toBe('batch_pending');
    });

    it('a Stainless deadline less 10 s, and a declared hold, tighten the bound; a malformed one is ignored', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const stainless = start(
        r,
        attachHandoff(),
        hold(),
        ctx({ headers: { 'x-stainless-timeout': '25' } }),
      );
      await tick(14_999);
      expect(stainless.settled()).toBeNull();
      await tick(1);
      expect(errorOf(stainless.settled()).code).toBe('batch_pending');

      const bad = start(
        r,
        attachHandoff(),
        hold(),
        ctx({ headers: { 'x-stainless-timeout': '-5', 'x-polyrouter-bridge-hold': 'abc' } }),
      );
      await tick(r.rt.nonstreamHoldMs - 1);
      expect(bad.settled()).toBeNull(); // held the full default bound, never refused
      await tick(1);
      expect(errorOf(bad.settled()).code).toBe('batch_pending');
    });

    it('a declared 0 is pure polling: a re-attach answers at once, naming its job', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const h = hold();
      const run = start(
        r,
        attachHandoff(),
        h,
        ctx({ headers: { 'x-polyrouter-bridge-hold': '0' } }),
      );
      await tick();
      expect(errorOf(run.settled()).code).toBe('batch_pending');
      expect(h.set).toEqual(['job-1']);
    });

    it('a claimer with a declared 0 answers once its claim has committed and its reservation is decided, without waiting for the create', async () => {
      const r = rig();
      const create = slowClaim(r);
      const h = hold();
      const run = start(
        r,
        claimHandoff(),
        h,
        ctx({ headers: { 'x-polyrouter-bridge-hold': '0' } }),
      );
      await tick();
      const err = errorOf(run.settled());
      expect(err.code).toBe('batch_pending');
      expect(h.set).toEqual(['job-1']);
      // The create is still running, detached; finishing it later changes nothing visible.
      create.finish();
      await tick();
      expect(h.set).toEqual(['job-1']);
      expect(r.registry.held).toBe(0);
    });

    it('a claimer with a declared 0 waits for its reservation, so a budget refusal reaches it instead of batch_pending', async () => {
      const r = rig();
      const refusal = new ProxyError(
        402,
        'budget exceeded',
        'invalid_request_error',
        'budget_exceeded',
      );
      let decide!: (refuse: boolean) => void;
      r.submitOne.mockImplementationOnce(
        (_p, _a, _i, { claim }) =>
          new Promise((_resolve, reject) => {
            const row = open('job-1');
            claim.onInserted(row);
            claim.onCommitted(row);
            decide = () => {
              claim.onDiscarded();
              reject(refusal);
            };
          }),
      );
      const run = start(
        r,
        claimHandoff(),
        hold(),
        ctx({ headers: { 'x-polyrouter-bridge-hold': '0' } }),
      );
      await tick(1_000);
      // Committed, but the reservation is still undecided: a pure poll does not answer yet.
      expect(run.settled()).toBeNull();
      decide(true);
      await tick();
      expect(errorOf(run.settled())).toBe(refusal);
    });

    it('a claim still pending at the bound does not extend it: batch_pending with the job id once the claim committed', async () => {
      const r = rig();
      slowClaim(r);
      const h = hold();
      const run = start(r, claimHandoff(), h, ctx());
      await tick(r.rt.nonstreamHoldMs - 1);
      expect(run.settled()).toBeNull();
      await tick(1);
      expect(errorOf(run.settled()).code).toBe('batch_pending');
      expect(h.set).toEqual(['job-1']);
      expect(r.registry.held).toBe(0);
    });

    it('a bound that arrives BEFORE the claim committed answers without a job id, and the claim continues detached', async () => {
      const r = rig();
      let commit!: () => void;
      r.submitOne.mockImplementationOnce(
        (_p, _a, _i, { claim }) =>
          new Promise((resolve) => {
            commit = () => {
              const row = open('job-1');
              claim.onInserted(row);
              claim.onCommitted(row);
              resolve({ row });
            };
          }),
      );
      const h = hold();
      const run = start(r, claimHandoff(), h, ctx());
      await tick(r.rt.nonstreamHoldMs);
      const err = errorOf(run.settled());
      expect(err.code).toBe('batch_pending');
      expect(h.set).toEqual([]);
      // The claim lands afterwards: it must not touch the response the attempt already answered,
      // and it binds no waiter (the attempt is over).
      commit();
      await tick();
      expect(h.set).toEqual([]);
      expect(r.registry.hasLiveWaiter('job-1')).toBe(false);
      expect(r.submitOne).toHaveBeenCalledTimes(1);
    });
    it('a bound that arrives after the INSERT but before the COMMIT names no job: a provisional binding never sets the header', async () => {
      const r = rig();
      let commit!: () => void;
      r.submitOne.mockImplementationOnce(
        (_p, _a, _i, { claim }) =>
          new Promise((resolve) => {
            const row = open('job-1');
            // The claim's INSERT has returned its row (the claimer is bound, provisionally) and
            // its transaction has not committed.
            claim.onInserted(row);
            commit = () => {
              claim.onCommitted(row);
              resolve({ row });
            };
          }),
      );
      const h = hold();
      const run = start(r, claimHandoff(), h, ctx());
      await tick(r.rt.nonstreamHoldMs);
      const err = errorOf(run.settled());
      expect(err.code).toBe('batch_pending');
      // Live for the retry rule (the claimer counts from its insert) but not yet named: the claim
      // may still fail, and an id for a row that never commits would be a lie.
      expect(h.set).toEqual([]);
      commit();
      await tick();
      expect(h.set).toEqual([]);
    });
  });

  describe('the hold chosen for a stream (design D11)', () => {
    it('Claude Code gets the short hold: the pending early commit is cancelled and the 429 is pre-header', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx({ headers: CLAUDE_CODE }), 'stream');
      await tick(r.rt.nonstreamHoldMs);
      expect(h.cancels.count).toBe(1);
      expect(errorOf(run.settled()).code).toBe('batch_pending');
    });

    it('a declared hold below the 60 s floor is a short hold; at 60 or more it is the long one, bounded in-stream', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const short = hold();
      start(
        r,
        attachHandoff(),
        short,
        ctx({ headers: { 'x-polyrouter-bridge-hold': '50' } }),
        'stream',
      );
      await tick();
      expect(short.cancels.count).toBe(1);

      const long = hold();
      long.sent = true; // the preamble went out at the early commit
      const run = start(
        r,
        attachHandoff(),
        long,
        ctx({ headers: { 'x-polyrouter-bridge-hold': '60' } }),
        'stream',
      );
      await tick(59_999);
      expect(run.settled()).toBeNull();
      expect(long.cancels.count).toBe(0);
      await tick(1);
      // One retryable batch_pending error: the HTTP layer writes it as the in-stream frame.
      expect(errorOf(run.settled()).code).toBe('batch_pending');
      expect(errorOf(run.settled()).headers['x-should-retry']).toBe('true');
    });

    it('the default long hold has no bound at all: it ends with the client, a drain release or a result', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const abort = new AbortController();
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx({ signal: abort.signal }), 'stream');
      await tick(10 * 60_000);
      expect(run.settled()).toBeNull();
      expect(h.cancels.count).toBe(0);
      // It re-reads its row at every poll, so a missed wake costs one interval.
      expect(r.turnHead.mock.calls.length).toBeGreaterThan(10);
      abort.abort();
      await tick();
      expect(run.settled()).not.toBeNull();
      expect(r.registry.held).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      ['the heartbeat', { heartbeatMs: 0, earlyCommitMs: 3_000 }],
      ['the early commit', { heartbeatMs: 1_000, earlyCommitMs: 0 }],
    ])(
      'with %s disabled a stream is held pre-header: the early commit is cancelled',
      async (_n, keepalive) => {
        const r = rig();
        r.rows.set('job-1', open('job-1'));
        const h = hold();
        const run = start(r, attachHandoff(), h, ctx({ keepalive }), 'stream');
        await tick(r.rt.nonstreamHoldMs);
        expect(h.cancels.count).toBe(1);
        expect(errorOf(run.settled()).code).toBe('batch_pending');
      },
    );

    it('an early commit that already fired leaves the long hold, bounded in-stream at the pre-header bound', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const h = hold(true);
      const run = start(r, attachHandoff(), h, ctx({ headers: CLAUDE_CODE }), 'stream');
      await tick(r.rt.nonstreamHoldMs - 1);
      expect(run.settled()).toBeNull();
      await tick(1);
      expect(errorOf(run.settled()).code).toBe('batch_pending');
      // Nothing left to cancel and no header to set: the bridge never tried.
      expect(h.cancels.count).toBe(0);
    });

    it('a stream without keepalive context is held pre-header (the safe default)', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const h = hold();
      const { keepalive: _omit, ...bare } = ctx();
      const run = start(r, attachHandoff(), h, bare as BridgeRequestContext, 'stream');
      await tick();
      expect(h.cancels.count).toBe(1);
      await tick(r.rt.nonstreamHoldMs);
      expect(errorOf(run.settled()).code).toBe('batch_pending');
    });
  });

  describe('a waiter bound to a row (design D5, D6, D11)', () => {
    it('a discarded wake ends the attempt at once: batch_pending with no id, and it never claims or looks up again', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx());
      await tick(100);
      expect(run.settled()).toBeNull();
      r.rows.delete('job-1'); // the claimer's refusal discarded the row
      r.bus.publish({ jobId: 'job-1', kind: 'discarded' });
      await tick();
      const err = errorOf(run.settled());
      expect(err.code).toBe('batch_pending');
      expect(err.headers['retry-after']).toBe(String(r.rt.retryAfterS));
      // Bound, then unbound: the id was set and then removed, so the answer names no job.
      expect(h.set).toEqual(['job-1', null]);
      expect(r.lookupOpen).not.toHaveBeenCalled();
      expect(r.submitOne).not.toHaveBeenCalled();
    });

    it('with the wake suppressed the next re-read finds the vanished row, within BRIDGE_WAKE_POLL_MS', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx());
      await tick(100);
      r.rows.delete('job-1'); // no wake published
      await tick(r.rt.wakePollMs - 100 - 1);
      expect(run.settled()).toBeNull();
      await tick(1);
      expect(errorOf(run.settled()).code).toBe('batch_pending');
      expect(h.set).toEqual(['job-1', null]);
      expect(r.submitOne).not.toHaveBeenCalled();
    });

    it('a non-terminal row whose claim was released ends the attempt with no id, never attaching to another job', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      r.rows.set('job-2', open('job-2', { bridgeSlot: 1 })); // another identical request's open slot
      const h = hold();
      const run = start(r, attachHandoff('job-1'), h, ctx());
      await tick(100);
      r.rows.set('job-1', open('job-1', { bridgeClosedAt: new Date(), cancelRequested: true }));
      await tick(r.rt.wakePollMs);
      const err = errorOf(run.settled());
      // The released row also carries the bridge's own cancel: released outranks cancelled.
      expect(err.code).toBe('batch_pending');
      expect(h.set).toEqual(['job-1', null]);
      expect(r.registry.hasLiveWaiter('job-2')).toBe(false);
      expect(r.lookupOpen).not.toHaveBeenCalled();
    });

    it('an owner’s cancel on an open claim answers batch_failed with x-should-retry false, whatever the status', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx());
      await tick(100);
      r.rows.set('job-1', open('job-1', { status: 'submission_unknown', cancelRequested: true }));
      await tick(r.rt.wakePollMs);
      const err = errorOf(run.settled());
      expect(err.code).toBe('batch_failed');
      expect(err.status).toBe(502);
      expect(err.headers['x-should-retry']).toBe('false');
      expect(err.headers['retry-after']).toBeUndefined();
      // Still bound: the answer names the cancelled job.
      expect(h.set).toEqual(['job-1']);
    });

    it('an attach to a row that is already cancelled answers at once, without waiting for the bound', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1', { cancelRequested: true }));
      const run = start(r, attachHandoff(), hold(), ctx());
      await tick();
      expect(errorOf(run.settled()).code).toBe('batch_failed');
    });

    it('a finished job’s wake ends the hold at once, without waiting for the poll or the bound', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx());
      await tick(100);
      const reads = r.turnHead.mock.calls.length;
      // An expired job has no item to read, so its delivery is the fixed `batch_expired` answer:
      // the wake alone ended the hold, and the attempt is still bound, so it names its job.
      r.rows.set('job-1', open('job-1', { status: 'expired', terminalAt: new Date() }));
      r.bus.publish({ jobId: 'job-1', kind: 'finished' });
      await tick();
      expect(r.turnHead.mock.calls.length).toBe(reads + 1);
      expect(errorOf(run.settled()).code).toBe('batch_expired');
      expect(h.set).toEqual(['job-1']);
    });

    it('a wake for ANOTHER job wakes nobody', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      start(r, attachHandoff(), hold(), ctx());
      await tick(100);
      const reads = r.turnHead.mock.calls.length;
      r.bus.publish({ jobId: 'job-2', kind: 'finished' });
      await tick();
      expect(r.turnHead.mock.calls.length).toBe(reads);
    });
  });

  describe('a held request across a hop (add-bridge-fallback D7, D9)', () => {
    const turnRow = (n: number, over: Partial<BatchJobRow> = {}): BatchJobRow =>
      open(`job-${String(n)}`, { bridgeTurnId: 'job-1', bridgeAttempt: n, ...over });
    const ended = { status: 'expired', terminalAt: new Date() } as const;

    it('keeps its pending clock from arrival: the hop neither restarts nor extends the hold', async () => {
      const r = rig();
      r.rows.set('job-1', turnRow(1));
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx());
      await tick(r.rt.nonstreamHoldMs - 1_000);
      r.rows.set('job-1', turnRow(1, { ...ended, bridgeClosedAt: new Date() }));
      r.rows.set('job-2', turnRow(2));
      r.bus.publish({ jobId: 'job-1', kind: 'finished' });
      await tick(999);
      expect(run.settled()).toBeNull();
      await tick(1);
      expect(errorOf(run.settled()).code).toBe('batch_pending');
      // One header for the whole hold: the turn's first job, never the head's own.
      expect(h.set).toEqual(['job-1']);
    });

    it('a stream whose preamble went out ends in one error when the turn ends without a result', async () => {
      const r = rig();
      r.rows.set('job-1', turnRow(1));
      const h = hold(true);
      const run = start(r, attachHandoff(), h, ctx(), 'stream');
      await tick(100);
      r.rows.set('job-1', turnRow(1, { ...ended, bridgeClosedAt: new Date() }));
      r.rows.set('job-2', turnRow(2, { ...ended, bridgeClosedAt: new Date() }));
      r.bus.publish({ jobId: 'job-1', kind: 'finished' });
      await tick();
      // The final attempt's own answer, thrown once (the HTTP layer writes it as one frame); no
      // frames were ever produced, so no model was committed to and none is swapped.
      expect(errorOf(run.settled()).code).toBe('batch_expired');
      expect(r.submitOne).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe('a claimer’s own submission', () => {
    it('a refusal after the claim committed reaches the claimer itself, even after its preamble went out', async () => {
      const r = rig();
      const refusal = new ProxyError(
        402,
        'budget exceeded',
        'invalid_request_error',
        'budget_exceeded',
      );
      let refuse!: () => void;
      r.submitOne.mockImplementationOnce(
        (_p, _a, _i, { claim }) =>
          new Promise((_resolve, reject) => {
            const row = open('job-1');
            claim.onInserted(row);
            claim.onCommitted(row);
            refuse = () => {
              claim.onDiscarded();
              reject(refusal);
            };
          }),
      );
      const h = hold(true); // the preamble is out: the answer is one in-stream frame
      const run = start(r, claimHandoff(), h, ctx(), 'stream');
      await tick(5_000);
      expect(run.settled()).toBeNull();
      refuse();
      await tick();
      // The refusal itself, never batch_pending.
      expect(errorOf(run.settled())).toBe(refusal);
      expect(r.registry.held).toBe(0);
      expect(r.registry.hasLiveWaiter('job-1')).toBe(false);
    });

    it('a re-read of the row never decides for a claimer whose submission is pending: its own refusal does', async () => {
      const r = rig();
      const refusal = new ProxyError(
        402,
        'budget exceeded',
        'invalid_request_error',
        'budget_exceeded',
      );
      let refuse!: () => void;
      r.submitOne.mockImplementationOnce(
        (_p, _a, _i, { claim }) =>
          new Promise((_resolve, reject) => {
            const row = open('job-1');
            claim.onInserted(row);
            claim.onCommitted(row);
            refuse = () => {
              // The row is discarded first (the poll would see it vanish), then the refusal lands.
              claim.onDiscarded();
              reject(refusal);
            };
          }),
      );
      const run = start(r, claimHandoff(), hold(), ctx());
      await tick(r.rt.wakePollMs * 3);
      expect(r.turnHead).not.toHaveBeenCalled(); // no row read while its own submission runs
      refuse();
      await tick();
      expect(errorOf(run.settled())).toBe(refusal);
    });

    it('a failure of the claim itself is thrown as it is (sanitized), with no header and no waiter left', async () => {
      const r = rig();
      const failure = new BridgePersistenceError('55P03');
      r.submitOne.mockImplementationOnce((_p, _a, _i, { claim }) => {
        claim.onInserted(open('job-1'));
        return Promise.reject(failure);
      });
      const h = hold();
      const run = start(r, claimHandoff(), h, ctx());
      await tick();
      const out = run.settled();
      expect(out !== null && !out.ok && out.error).toBe(failure);
      expect(h.set).toEqual([]);
      expect(r.registry.held).toBe(0);
    });

    it('a lost insert that finds no open claim ends in batch_pending with no id, and never claims again', async () => {
      const r = rig();
      r.submitOne.mockResolvedValueOnce({ lost: true });
      r.lookupOpen.mockResolvedValueOnce([]);
      const h = hold();
      const run = start(r, claimHandoff(), h, ctx());
      await tick();
      expect(errorOf(run.settled()).code).toBe('batch_pending');
      expect(h.set).toEqual([]);
      expect(r.submitOne).toHaveBeenCalledTimes(1);
    });

    it('a lost insert that finds the winner attaches to it, bound once, and then waits on it', async () => {
      const r = rig();
      r.submitOne.mockResolvedValueOnce({ lost: true });
      r.lookupOpen.mockResolvedValueOnce([open('winner')]);
      r.rows.set('winner', open('winner'));
      const h = hold();
      const run = start(r, claimHandoff(), h, ctx());
      await tick(r.rt.nonstreamHoldMs - 1);
      expect(run.settled()).toBeNull();
      expect(h.set).toEqual(['winner']);
      expect(r.registry.hasLiveWaiter('winner')).toBe(true);
      await tick(1);
      expect(errorOf(run.settled()).code).toBe('batch_pending');
      expect(r.submitOne).toHaveBeenCalledTimes(1);
    });
  });

  describe('ending an attempt', () => {
    it('a client abort ends only the waiter: it writes no header, and nothing keeps running for it', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const abort = new AbortController();
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx({ signal: abort.signal }));
      await tick(1_000);
      abort.abort();
      await tick();
      expect(run.settled()).not.toBeNull();
      expect(r.registry.held).toBe(0);
      expect(r.registry.hasLiveWaiter('job-1')).toBe(false);
      expect(jest.getTimerCount()).toBe(0);
      expect(r.submitOne).not.toHaveBeenCalled();
    });

    it('a client that is already gone ends the attempt without reading the row', async () => {
      const r = rig();
      const abort = new AbortController();
      abort.abort();
      const run = start(r, attachHandoff(), hold(), ctx({ signal: abort.signal }));
      await tick();
      expect(run.settled()).not.toBeNull();
      expect(r.turnHead).not.toHaveBeenCalled();
    });

    it('a client abort leaves the claim running: the create is never aborted by the attempt', async () => {
      const r = rig();
      const create = slowClaim(r);
      const abort = new AbortController();
      const run = start(r, claimHandoff(), hold(), ctx({ signal: abort.signal }));
      await tick(1_000);
      abort.abort();
      await tick();
      expect(run.settled()).not.toBeNull();
      // The submission was handed no signal of the attempt's, and still completes.
      const input = r.submitOne.mock.calls[0]![2] as Record<string, unknown>;
      expect(input['signal']).toBeUndefined();
      create.finish();
      await tick();
      expect(r.registry.held).toBe(0);
    });

    it('a drain release answers the drain refusal at once, with the server’s own headers', async () => {
      const r = rig({ drain: true });
      r.rows.set('job-1', open('job-1'));
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx());
      await tick(100);
      expect(r.registry.releaseAll('drain')).toBe(1);
      await tick();
      const err = errorOf(run.settled());
      expect(err.status).toBe(503);
      expect(err.headers['retry-after']).toBe('5');
      expect(err.headers['x-should-retry']).toBe('true');
      // Bound to its committed job: the binding put the id on the response.
      expect(h.set).toEqual(['job-1']);
      expect(r.registry.held).toBe(0);
    });

    it('a drain release without a drain registry still ends the hold, as a retryable batch_pending', async () => {
      const r = rig();
      r.rows.set('job-1', open('job-1'));
      const run = start(r, attachHandoff(), hold(), ctx());
      await tick(100);
      r.registry.releaseAll('drain');
      await tick();
      expect(errorOf(run.settled()).code).toBe('batch_pending');
    });

    it('past BRIDGE_MAX_HELD a re-attach is answered batch_pending at once, naming no job', async () => {
      const r = rig({ maxHeld: 1 });
      r.registry.register();
      const h = hold();
      const run = start(r, attachHandoff(), h, ctx());
      await tick();
      expect(errorOf(run.settled()).code).toBe('batch_pending');
      expect(h.set).toEqual([]);
      expect(r.turnHead).not.toHaveBeenCalled();
    });

    it('a rejected waiter registers nothing and leaves no timer behind', async () => {
      const r = rig({ maxHeld: 1 });
      const keep = r.registry.register()!;
      start(r, claimHandoff(), hold(), ctx());
      await tick();
      expect(jest.getTimerCount()).toBe(0);
      r.registry.deregister(keep);
    });
  });

  it('bridgePending is the one retryable answer every bound ends with (the fixed message, no spend wording)', () => {
    const e = bridgePending(10);
    expect(e.publicMessage).not.toMatch(/spend|limit|credit|budget/i);
  });
});
