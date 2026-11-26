// The bridge service's delivery wiring (add-batch-bridge tasks 9.1, 9.2 and 10.1, design D13,
// D14): when a waiter leaves the registry, when `bridge_delivered_at` is stamped, which rows are
// never delivered, and what shutdown does. The port, the batch service and the upstream are fakes;
// the registry and the wake bus are real. What each outcome renders as is `bridge-delivery.spec.ts`
// and the golden suite; this is the wiring around it.
import { getAdapter, type BatchItemOutcome, type RouteTier } from '@polyrouter/data-plane';
import type { BatchJobRow, PersistencePort, Principal } from '@polyrouter/shared/server';
import { userPrincipal } from '@polyrouter/shared/server';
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
  const db = {
    batchJobs: { findById: (_p: Principal, id: string) => Promise.resolve(rows.get(id) ?? null) },
    providers: { findById: () => Promise.resolve({ id: 'prov-1' }) },
    bridge: { lookupOpen: () => Promise.resolve([]), stampDelivered: stamp },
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
  const svc = new BridgeService(db, rt, batch, registry, new InProcessBridgeWakeBus(), drain);
  return { svc, registry, rt, rows, heldAtRead, reads, stamp, awaitCreates, drainListeners };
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
