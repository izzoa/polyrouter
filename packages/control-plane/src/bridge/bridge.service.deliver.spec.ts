// The bridge service's delivery wiring (add-batch-bridge tasks 9.1, 9.2 and 10.1, design D13,
// D14): when a waiter leaves the registry, when `bridge_delivered_at` is stamped, which rows are
// never delivered, and what shutdown does. The port, the batch service and the upstream are fakes;
// the registry and the wake bus are real. What each outcome renders as is `bridge-delivery.spec.ts`
// and the golden suite; this is the wiring around it.
import { getAdapter, type BatchItemOutcome, type RouteTier } from '@polyrouter/data-plane';
import type { BatchJobRow, PersistencePort, Principal } from '@polyrouter/shared/server';
import { TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS, userPrincipal } from '@polyrouter/shared/server';
import { InProcessBridgeWakeBus } from '../batch/bridge-wake.bus';
import { bridgedCustomId } from '../batch/bridged-outcome';
import type { BatchService } from '../batch/batch.service';
import { BridgeRequired, ProxyError } from '../proxy/proxy-errors';
import type { StreamDrainRegistry } from '../proxy/stream-drain.registry';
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
const JOB = 'job-1';
const TOKEN = bridgedCustomId(JOB);

const terminal = (over: Partial<BatchJobRow> = {}): BatchJobRow =>
  ({
    id: JOB,
    providerId: 'prov-1',
    upstreamBatchId: 'up-1',
    status: 'completed',
    errorKind: null,
    completedCount: 1,
    failedCount: 0,
    cancelRequested: false,
    bridgeClosedAt: null,
    bridgeTurnId: null,
    bridgeHopDueAt: null,
    bridgeDeadlineAt: null,
    bridgeEchoUnverified: false,
    bridgeSlot: 0,
    resultsExpireAt: null,
    terminalAt: new Date(),
    submittedAt: new Date('2026-11-25T10:00:00.000Z'),
    ...over,
  }) as unknown as BatchJobRow;

const item = (over: Partial<BatchItemOutcome> = {}): BatchItemOutcome =>
  ({
    customId: TOKEN,
    ok: true,
    statusCode: 200,
    response: getAdapter('openai').responseIn({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1,
      model: 'm',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'delivered' }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    ...over,
  }) as BatchItemOutcome;

interface Rig {
  readonly svc: BridgeService;
  readonly registry: BridgeWaiterRegistry;
  readonly rt: BridgeRuntime;
  readonly rows: Map<string, BatchJobRow>;
  /** How many waiters were registered at the instant the upstream read began, per read. */
  readonly heldAtRead: number[];
  readonly reads: { count: number };
  readonly stamp: jest.Mock<Promise<boolean>, [Principal, string]>;
  readonly awaitCreates: jest.Mock<Promise<boolean>, [number]>;
  readonly drainListeners: Array<() => void>;
  readonly bus: InProcessBridgeWakeBus;
  /** The conditional end of a hop-due turn: the owner's cancel must never reach it. */
  readonly endHopDue: jest.Mock;
}

function rig(
  opts: {
    lines?: readonly BatchItemOutcome[];
    failResults?: unknown;
    stampFails?: boolean;
  } = {},
): Rig {
  const rt = { ...resolveBridgeRuntime(bridgeConfigSchema.parse({})), maxHeld: 8 };
  const drainListeners: Array<() => void> = [];
  const drain = {
    drainingRefusal: () =>
      new ProxyError(503, 'server is shutting down', 'api_error', 'unavailable', {
        'retry-after': '60',
        'x-should-retry': 'true',
      }),
    onDrainStart: (listener: () => void) => {
      drainListeners.push(listener);
      return () => undefined;
    },
  } as unknown as StreamDrainRegistry;
  const registry = new BridgeWaiterRegistry(rt, drain);
  registry.onModuleInit();
  const rows = new Map<string, BatchJobRow>();
  const heldAtRead: number[] = [];
  const reads = { count: 0 };
  const stamp = jest.fn<Promise<boolean>, [Principal, string]>(() =>
    opts.stampFails === true ? Promise.reject(new Error('db down')) : Promise.resolve(true),
  );
  const endHopDue = jest.fn(() => Promise.resolve(null));
  const db = {
    providers: { findById: () => Promise.resolve({ id: 'prov-1' }) },
    bridge: {
      lookupOpen: () => Promise.resolve([]),
      stampDelivered: stamp,
      endHopDue,
      turnHead: (_p: Principal, turnId: string) =>
        Promise.resolve(
          [...rows.values()]
            .filter((row) => (row.bridgeTurnId ?? row.id) === turnId)
            .sort((a, b) => (b.bridgeAttempt ?? 1) - (a.bridgeAttempt ?? 1))[0] ?? null,
        ),
    },
  } as unknown as PersistencePort;
  const awaitCreates = jest.fn<Promise<boolean>, [number]>(() => Promise.resolve(true));
  const batch = {
    enabled: true,
    awaitCreates,
    batchFor: () =>
      Promise.resolve({
        results: () => {
          reads.count += 1;
          heldAtRead.push(registry.held);
          return (async function* () {
            await Promise.resolve();
            if (opts.failResults !== undefined) throw opts.failResults as Error;
            for (const l of opts.lines ?? [item()]) yield l;
          })();
        },
      }),
  } as unknown as BatchService;
  const bus = new InProcessBridgeWakeBus();
  const svc = new BridgeService(db, rt, batch, registry, bus, drain);
  return {
    svc,
    registry,
    rt,
    rows,
    heldAtRead,
    reads,
    stamp,
    awaitCreates,
    drainListeners,
    bus,
    endHopDue,
  };
}

interface Hold {
  readonly control: HoldControl;
  readonly set: Array<string | null>;
  readonly finish: Array<() => void>;
}

function hold(): Hold {
  const set: Array<string | null> = [];
  const finish: Array<() => void> = [];
  return {
    set,
    finish,
    control: {
      cancelEarlyCommit: () => false,
      headersSent: () => false,
      setBatchIdHeader: (id) => {
        set.push(id);
        return true;
      },
      onFinish: (cb) => {
        finish.push(cb);
      },
    },
  };
}

const ctx = (over: Partial<BridgeRequestContext> = {}): BridgeRequestContext => ({
  principal: P,
  agentId: 'agent-1',
  bridgeReady: true,
  protocol: 'openai',
  headers: {},
  wireBody: { model: 'night' },
  signal: new AbortController().signal,
  arrivedAt: new Date(),
  keepalive: { heartbeatMs: 1_000, earlyCommitMs: 3_000 },
  ...over,
});

const attachTo = (row: BatchJobRow): BridgeRequired<BridgeHandoff> =>
  new BridgeRequired<BridgeHandoff>({
    kind: 'attach',
    tier: TIER,
    job: row,
    decision: { action: 'attach', row },
  });

const failure = async (p: Promise<unknown>): Promise<ProxyError> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof ProxyError) return err;
    throw err;
  }
  throw new Error('expected the attempt to fail');
};

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('BridgeService delivery wiring (tasks 9.1, 9.2, 10.1)', () => {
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

  describe('a result', () => {
    it('is the delivered wire body, and the waiter has left the registry BEFORE the upstream is read', async () => {
      const r = rig();
      const row = terminal();
      r.rows.set(JOB, row);
      const h = hold();
      const body = (await r.svc.serve(attachTo(row), ctx(), h.control)) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(body.choices[0]!.message.content).toBe('delivered');
      // Before the first result byte (and before the read): an ordinary active response.
      expect(r.heldAtRead).toEqual([0]);
      expect(r.registry.held).toBe(0);
      // Bound to its committed job from the start: the binding put the id on the response.
      expect(h.set).toEqual([JOB]);
    });

    it('is stamped only when the response FINISHES, once, and never before', async () => {
      const r = rig();
      const row = terminal();
      r.rows.set(JOB, row);
      const h = hold();
      await r.svc.serve(attachTo(row), ctx(), h.control);
      expect(h.finish).toHaveLength(1);
      expect(r.stamp).not.toHaveBeenCalled();
      h.finish[0]!();
      await flush();
      expect(r.stamp).toHaveBeenCalledTimes(1);
      expect(r.stamp).toHaveBeenCalledWith(P, JOB);
    });

    it('a failed stamp costs only the stamp: the answer is already given', async () => {
      const r = rig({ stampFails: true });
      const row = terminal();
      r.rows.set(JOB, row);
      const h = hold();
      await expect(r.svc.serve(attachTo(row), ctx(), h.control)).resolves.toBeDefined();
      h.finish[0]!();
      await flush();
      expect(r.stamp).toHaveBeenCalledTimes(1);
    });

    it('a stream is given its frames, and the usage frame follows THIS attempt’s stream_options', async () => {
      const row = terminal();
      const collect = async (wireBody: unknown): Promise<string[]> => {
        const r = rig();
        r.rows.set(JOB, row);
        const frames = await r.svc.serveStream(attachTo(row), ctx({ wireBody }), hold().control);
        const out: string[] = [];
        for await (const f of frames) out.push(f);
        return out;
      };
      const without = await collect({ model: 'night', stream: true });
      const withUsage = await collect({
        model: 'night',
        stream: true,
        stream_options: { include_usage: true },
      });
      // The terminal usage chunk (empty `choices`) is present only for the attempt that asked.
      const usageChunks = (frames: string[]): number =>
        frames.filter((f) => f.includes('"choices":[]')).length;
      expect(usageChunks(without)).toBe(0);
      expect(usageChunks(withUsage)).toBe(1);
    });
  });

  describe('a failure', () => {
    it('an item failure is delivered (stamped on finish) with its kind’s retry signal', async () => {
      const r = rig({
        lines: [
          { customId: TOKEN, ok: false, statusCode: 429, kind: 'rate_limit', reportedFailed: true },
        ],
      });
      const row = terminal({ completedCount: 0, failedCount: 1, bridgeClosedAt: new Date() });
      r.rows.set(JOB, row);
      const h = hold();
      const err = await failure(r.svc.serve(attachTo(row), ctx(), h.control));
      expect(err.status).toBe(429);
      expect(err.headers).toEqual({ 'x-should-retry': 'true' });
      expect(h.finish).toHaveLength(1);
      expect(h.set).toEqual([JOB]);
    });

    it('a job that expired is batch_expired, delivered, and reads nothing upstream', async () => {
      const r = rig();
      const row = terminal({ status: 'expired', completedCount: 0, bridgeClosedAt: new Date() });
      r.rows.set(JOB, row);
      const h = hold();
      const err = await failure(r.svc.serve(attachTo(row), ctx(), h.control));
      expect(err.code).toBe('batch_expired');
      expect(r.reads.count).toBe(0);
      expect(h.finish).toHaveLength(1);
    });

    it('a failed READ of the result is not a delivery: nothing is registered to stamp', async () => {
      const r = rig({ failResults: new Error('socket hang up') });
      const row = terminal();
      r.rows.set(JOB, row);
      const h = hold();
      const err = await failure(r.svc.serve(attachTo(row), ctx(), h.control));
      expect(err.code).toBe('batch_failed');
      expect(h.finish).toHaveLength(0);
    });

    it('the client’s abort during the read writes nothing: batch_pending, never stamped', async () => {
      const abort = new AbortController();
      const r = rig({ failResults: new Error('cancelled') });
      const row = terminal();
      r.rows.set(JOB, row);
      abort.abort();
      const h = hold();
      const err = await failure(
        r.svc.serve(attachTo(row), ctx({ signal: abort.signal }), h.control),
      );
      expect(err.code).toBe('batch_pending');
      expect(h.finish).toHaveLength(0);
    });
  });

  describe('a cancel', () => {
    it('the owner’s cancel on a TERMINAL row with an open claim is 502 batch_failed, never a result, and is stamped', async () => {
      const r = rig();
      // A completed job whose result nobody received, cancelled by its owner after the fact.
      const row = terminal({ cancelRequested: true });
      r.rows.set(JOB, row);
      const h = hold();
      const err = await failure(r.svc.serve(attachTo(row), ctx(), h.control));
      expect(err.status).toBe(502);
      expect(err.code).toBe('batch_failed');
      expect(err.headers).toEqual({ 'x-should-retry': 'false' });
      expect(r.reads.count).toBe(0);
      expect(h.finish).toHaveLength(1);
    });

    it('the owner’s cancel on a RUNNING row is not stamped: it would start the grace before the terminal transition', async () => {
      const r = rig();
      const row = terminal({ status: 'in_progress', cancelRequested: true, completedCount: 0 });
      r.rows.set(JOB, row);
      const h = hold();
      const err = await failure(r.svc.serve(attachTo(row), ctx(), h.control));
      expect(err.code).toBe('batch_failed');
      expect(h.finish).toHaveLength(0);
    });

    it('a terminal row the BRIDGE cancelled (claim closed) delivers nothing, even a completed item', async () => {
      const r = rig();
      const row = terminal({ cancelRequested: true, bridgeClosedAt: new Date() });
      r.rows.set(JOB, row);
      const h = hold();
      const err = await failure(r.svc.serve(attachTo(row), ctx(), h.control));
      // The attempt ends unbound: its job's id comes off the response, and its next attempt is
      // new work (the claim is closed).
      expect(err.code).toBe('batch_pending');
      expect(r.reads.count).toBe(0);
      expect(h.finish).toHaveLength(0);
      expect(h.set).toEqual([JOB, null]);
    });
  });

  describe('a turn of several attempts (add-bridge-fallback D7, D9)', () => {
    /** Attempt `n` of the turn whose first job is `job-1`. */
    const attemptRow = (n: number, over: Partial<BatchJobRow> = {}): BatchJobRow =>
      terminal({ id: `job-${String(n)}`, bridgeTurnId: JOB, bridgeAttempt: n, ...over });
    const superseded = (n: number): BatchJobRow =>
      attemptRow(n, { status: 'expired', completedCount: 0, bridgeClosedAt: new Date() });
    /** Two superseded attempts and a third, the head, as `over` says it ended or runs. */
    const threeAttempts = (r: Rig, over: Partial<BatchJobRow>): BatchJobRow => {
      const head = attemptRow(3, over);
      for (const row of [superseded(1), superseded(2), head]) r.rows.set(row.id, row);
      return head;
    };
    const THIRD = bridgedCustomId('job-3');
    const noItem = { completedCount: 0, failedCount: 0 } as const;
    const running = { ...noItem, status: 'in_progress', terminalAt: null } as const;
    const pollOnce = ctx({ headers: { 'x-polyrouter-bridge-hold': '0' } });

    it.each<[string, Partial<BatchJobRow>, BatchItemOutcome[], number | 'result', string]>([
      ['a result', {}, [item({ customId: THIRD })], 'result', ''],
      [
        'an item failure',
        { completedCount: 0, failedCount: 1, bridgeClosedAt: new Date() },
        [
          {
            customId: THIRD,
            ok: false,
            statusCode: 429,
            kind: 'rate_limit',
            reportedFailed: true,
          },
        ],
        429,
        'rate_limited',
      ],
      [
        'a rejected create',
        { ...noItem, status: 'failed', errorKind: 'unavailable', bridgeClosedAt: new Date() },
        [],
        503,
        'upstream_unavailable',
      ],
      ['batch_pending', running, [], 429, 'batch_pending'],
      ['batch_failed', { ...running, cancelRequested: true }, [], 502, 'batch_failed'],
      [
        'batch_expired',
        { ...noItem, status: 'expired', bridgeClosedAt: new Date() },
        [],
        504,
        'batch_expired',
      ],
      ['410 batch_results_expired', noItem, [], 410, 'batch_results_expired'],
    ])(
      "names the turn's first job on %s, the same on every answer and redelivery",
      async (_label, over, lines, status, code) => {
        const r = rig({ lines });
        const head = threeAttempts(r, over);
        const seen: Array<Array<string | null>> = [];
        for (const delivered of [null, new Date()]) {
          r.rows.set(head.id, { ...head, bridgeDeliveredAt: delivered });
          const h = hold();
          const served = r.svc.serve(attachTo(head), pollOnce, h.control);
          if (status === 'result') {
            await expect(served).resolves.toBeDefined();
          } else {
            const err = await failure(served);
            expect(err.status).toBe(status);
            expect(err.code).toBe(code);
          }
          seen.push(h.set);
        }
        expect(seen).toEqual([[JOB], [JOB]]);
      },
    );

    it("names the turn's first job on a stream's headers and on the draining 503", async () => {
      const r = rig({ lines: [item({ customId: THIRD })] });
      const head = threeAttempts(r, {});
      const streamed = hold();
      await expect(
        r.svc.serveStream(attachTo(head), ctx(), streamed.control),
      ).resolves.toBeDefined();
      expect(streamed.set).toEqual([JOB]);

      r.rows.set(head.id, attemptRow(3, running));
      const drained = hold();
      const run = failure(r.svc.serve(attachTo(head), ctx(), drained.control));
      await flush();
      for (const listener of r.drainListeners) listener();
      expect((await run).status).toBe(503);
      expect(drained.set).toEqual([JOB]);
    });

    it("a stream held across a hop writes nothing at the hop, and its first model byte is the final attempt's", async () => {
      const second = bridgedCustomId('job-2');
      const response = getAdapter('openai').responseIn({
        id: 'chatcmpl-2',
        object: 'chat.completion',
        created: 1,
        model: 'm-b',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'from b' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      const r = rig({ lines: [item({ customId: second, response })] });
      const first = attemptRow(1, running);
      r.rows.set(first.id, first);
      const h = hold();
      let frames: AsyncGenerator<string> | undefined;
      const run = r.svc.serveStream(attachTo(first), ctx(), h.control).then((f) => {
        frames = f;
      });
      await flush();

      // The hop: attempt 1 ends, its claim moves to attempt 2.
      r.rows.set(first.id, superseded(1));
      r.rows.set('job-2', attemptRow(2, running));
      r.bus.publish({ jobId: first.id, kind: 'finished' });
      await flush();
      await flush();
      // Nothing happened for the client: no frames, no error, the same header, still one waiter.
      expect(frames).toBeUndefined();
      expect(h.set).toEqual([JOB]);
      expect(r.registry.hasLiveWaiter(JOB)).toBe(true);
      expect(r.reads.count).toBe(0);

      // The waiter moved its watch: only attempt 2's own wake reaches it now.
      r.rows.set('job-2', attemptRow(2));
      r.bus.publish({ jobId: 'job-2', kind: 'finished' });
      await run;
      const written: string[] = [];
      for await (const frame of frames!) written.push(frame);
      expect(written.join('')).toContain('from b');
      expect(written.join('')).not.toContain('delivered');
      expect(written[0]).toContain('chatcmpl-2');
      expect(h.set).toEqual([JOB]);
    });

    it("answers the owner's cancel of the head before any hop", async () => {
      const r = rig();
      const head = attemptRow(1, {
        ...noItem,
        status: 'expired',
        cancelRequested: true,
        bridgeHopDueAt: new Date(),
      });
      r.rows.set(head.id, head);
      const handoff = new BridgeRequired<BridgeHandoff>({
        kind: 'attach',
        tier: TIER,
        job: head,
        decision: { action: 'attach', row: head },
        request: getAdapter('openai').requestIn({
          model: 'night',
          messages: [{ role: 'user', content: 'hello' }],
        }),
        chars: 20,
      });
      const err = await failure(r.svc.serve(handoff, ctx(), hold().control));
      expect([err.status, err.code, err.headers['x-should-retry']]).toEqual([
        502,
        'batch_failed',
        'false',
      ]);
      expect(err.headers['retry-after']).toBeUndefined();
      // No gate was read and nothing was ended: the cancel came first.
      expect(r.endHopDue).not.toHaveBeenCalled();
    });

    it('a head cancelling at its deadline with no owner cancel is waited on, never answered batch_failed', async () => {
      const r = rig();
      const head = attemptRow(1, {
        ...running,
        status: 'cancelling',
        bridgeDeadlineAt: new Date(Date.now() - 60_000),
      });
      r.rows.set(head.id, head);
      const err = await failure(r.svc.serve(attachTo(head), pollOnce, hold().control));
      expect(err.code).toBe('batch_pending');
    });

    it.each<[string, Partial<BatchJobRow>]>([
      ['with no item reads as an expiry', { ...noItem, bridgeClosedAt: new Date() }],
      ['that still settled an item delivers it', {}],
    ])("a cancelled head the deadline cut %s, not the owner's cancel", async (_label, over) => {
      const r = rig();
      const head = attemptRow(1, {
        status: 'cancelled',
        bridgeDeadlineAt: new Date(Date.now() - 60_000),
        ...over,
      });
      r.rows.set(head.id, head);
      const served = r.svc.serve(attachTo(head), ctx(), hold().control);
      if (head.completedCount > 0) {
        await expect(served).resolves.toBeDefined();
        return;
      }
      const err = await failure(served);
      expect([err.status, err.code, err.headers['x-should-retry']]).toEqual([
        504,
        'batch_expired',
        'true',
      ]);
      expect(err.headers['retry-after']).toBe(String(r.rt.retryAfterS));
    });

    it('a head older than one already seen is a discarded attempt: batch_pending naming no job', async () => {
      const r = rig();
      const head = attemptRow(2, running);
      r.rows.set(JOB, superseded(1));
      r.rows.set(head.id, head);
      const h = hold();
      const run = failure(r.svc.serve(attachTo(head), ctx(), h.control));
      await flush();
      // Another attempt's refused hop discarded the row: the turn's head falls back to attempt 1.
      r.rows.delete(head.id);
      r.bus.publish({ jobId: head.id, kind: 'discarded' });
      const err = await run;
      expect(err.code).toBe('batch_pending');
      expect(h.set).toEqual([JOB, null]);
      expect(r.reads.count).toBe(0);
    });
  });

  describe('shutdown (task 10.1, design D14)', () => {
    it('the registry listens at drain start and releases every pre-result waiter without awaiting', async () => {
      const r = rig();
      expect(r.drainListeners).toHaveLength(1); // the registry's release
      const row = terminal({ status: 'in_progress', completedCount: 0 });
      r.rows.set(JOB, row);
      const h = hold();
      const run = failure(r.svc.serve(attachTo(row), ctx(), h.control));
      await flush();
      expect(r.registry.held).toBe(1);
      for (const listener of r.drainListeners) listener();
      const err = await run;
      expect(err.status).toBe(503);
      expect(err.headers).toEqual({ 'retry-after': '60', 'x-should-retry': 'true' });
      // Bound to its committed job: the 503 carries the id its binding set.
      expect(h.set).toEqual([JOB]);
      expect(r.registry.held).toBe(0);
    });

    it('a waiter that is already delivering has left the registry, so a drain start cannot release it', async () => {
      const r = rig();
      const row = terminal();
      r.rows.set(JOB, row);
      const delivering = r.svc.serve(attachTo(row), ctx(), hold().control);
      await flush();
      // Mid-flight or done, the waiter is gone from the set the release walks.
      expect(r.registry.releaseAll('drain')).toBe(0);
      await expect(delivering).resolves.toBeDefined();
    });

    it('awaits the in-flight creates for at most 5 s, once however often shutdown calls the hook', async () => {
      const r = rig();
      await r.svc.beforeApplicationShutdown();
      await r.svc.beforeApplicationShutdown();
      expect(r.awaitCreates).toHaveBeenCalledTimes(1);
      expect(r.awaitCreates).toHaveBeenCalledWith(5_000);
    });

    it('releases the waiters FIRST, so a create wait never holds one (the hook runs before the drain registry’s)', async () => {
      const r = rig();
      const row = terminal({ status: 'in_progress', completedCount: 0 });
      r.rows.set(JOB, row);
      let releasedAtWait = -1;
      r.awaitCreates.mockImplementationOnce(() => {
        releasedAtWait = r.registry.held;
        return Promise.resolve(true);
      });
      const run = failure(r.svc.serve(attachTo(row), ctx(), hold().control));
      await flush();
      expect(r.registry.held).toBe(1);
      await r.svc.beforeApplicationShutdown();
      const err = await run;
      expect(err.status).toBe(503);
      // The waiter had already been signalled when the wait began: it answered at once.
      expect(releasedAtWait).toBeLessThanOrEqual(1);
    });

    it('a failing create wait never breaks shutdown', async () => {
      const r = rig();
      r.awaitCreates.mockRejectedValueOnce(new Error('boom'));
      await expect(r.svc.beforeApplicationShutdown()).resolves.toBeUndefined();
    });
  });
});
