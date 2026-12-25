// The batch bridge's seam in the `/v1` HTTP layer (add-batch-bridge task 5.3, design D3 and D13):
// the per-call hook goes to the proxy, a hand-off the proxy throws is caught and given to the
// bridge with a `HoldControl`, and that control does three things: cancel the pending early
// commit, set (or remove) `x-polyrouter-batch-id` while the response's headers are unsent, and say
// whether they have already gone out (the early commit fired before the bridge decided).
// Against a fake response and fake timers, like the keepalive spec; no database, no Nest.
import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import type { Principal } from '@polyrouter/shared/server';
import type { BridgeService } from '../bridge/bridge.service';
import type { BridgeRequestContext, HoldControl } from '../bridge/bridge.types';
import { handleInference, type ProxyHttpDeps } from './proxy-http';
import {
  BridgeRequired,
  bridgePending,
  writeProxyError,
  type ClientProtocol,
} from './proxy-errors';
import type { ProxyService } from './proxy.service';
import type { StreamDrainRegistry } from './stream-drain.registry';

const BATCH_ID = 'x-polyrouter-batch-id';
const REQUEST_ID = 'x-polyrouter-request-id';
const COMMENT = ': keep-alive\n\n';

class FakeRes extends EventEmitter {
  statusCode = 0;
  /** Names as set (the code under test uses lower-case names for the bridge header). */
  headers: Record<string, string> = {};
  /** A snapshot of the headers at the moment they were sent. */
  sentHeaders: Record<string, string> | null = null;
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  writableNeedDrain = false;
  writes: string[] = [];
  body: unknown = undefined;
  status(c: number): this {
    this.statusCode = c;
    return this;
  }
  setHeader(k: string, v: string): void {
    this.headers[k] = v;
  }
  removeHeader(k: string): void {
    delete this.headers[k];
  }
  flushHeaders(): void {
    this.headersSent = true;
    this.sentHeaders = { ...this.headers };
  }
  write(chunk: string): boolean {
    this.writes.push(chunk);
    return true;
  }
  end(): void {
    this.writableEnded = true;
  }
  destroy(): void {
    this.destroyed = true;
  }
  json(b: unknown): void {
    this.body = b;
    this.headersSent = true;
    this.sentHeaders = { ...this.headers };
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

const PRINCIPAL = { kind: 'user', userId: 'u1' } as Principal;

interface Captured {
  hold: HoldControl | null;
  ctx: BridgeRequestContext | null;
  err: unknown;
}

/** A fake bridge whose `serve`/`serveStream` capture what they were given and then wait for the
 * test (a streaming attempt) or answer with `outcome` (a buffered one). */
function fakeBridge(release: Promise<unknown>) {
  const captured: Captured = { hold: null, ctx: null, err: undefined };
  const take = (err: unknown, ctx: BridgeRequestContext, hold: HoldControl): void => {
    captured.err = err;
    captured.ctx = ctx;
    captured.hold = hold;
  };
  const hook = { isActive: () => true, lookup: () => Promise.resolve({ kind: 'miss' as const }) };
  const bridge = {
    hook,
    serve: jest.fn(async (err: unknown, ctx: BridgeRequestContext, hold: HoldControl) => {
      take(err, ctx, hold);
      return release;
    }),
    serveStream: jest.fn(async (err: unknown, ctx: BridgeRequestContext, hold: HoldControl) => {
      take(err, ctx, hold);
      return release as Promise<AsyncGenerator<string>>;
    }),
  };
  return { bridge: bridge as unknown as BridgeService, raw: bridge, captured };
}

const registry = {
  isDraining: () => false,
  register: () => undefined,
  deregister: () => undefined,
} as unknown as StreamDrainRegistry;

const handoff = (): BridgeRequired => new BridgeRequired({ kind: 'attach' });

function request(extra: Record<string, unknown> = {}): Request {
  return {
    headers: { 'x-test': '1' },
    agentId: 'agent-9',
    bridgeReady: true,
    ...extra,
  } as unknown as Request;
}

const tick = (): Promise<void> => jest.advanceTimersByTimeAsync(0);

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('streaming: the hold control and the hook', () => {
  function stream(opts: {
    keepalive?: { heartbeatMs: number; earlyCommitMs: number };
    protocol?: ClientProtocol;
    withBridge?: boolean;
  }) {
    const res = new FakeRes();
    const first = deferred<AsyncGenerator<string>>();
    const answer = deferred<AsyncGenerator<string>>();
    const { bridge, raw, captured } = fakeBridge(answer.promise);
    const calls: unknown[][] = [];
    const svc = {
      stream: jest.fn((...args: unknown[]) => {
        calls.push(args);
        return first.promise;
      }),
    } as unknown as ProxyService;
    const deps: ProxyHttpDeps = {
      svc,
      registry,
      keepalive: opts.keepalive ?? { heartbeatMs: 1_000, earlyCommitMs: 3_000 },
      ...(opts.withBridge === false ? {} : { bridge }),
    };
    const run = handleInference(
      deps,
      opts.protocol ?? 'openai',
      PRINCIPAL,
      { stream: true, model: 'night' },
      request(),
      res as unknown as Response,
    );
    const settled = run.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    return { res, first, answer, raw, captured, calls, settled };
  }

  it('passes the bridge hook to the proxy as its trailing argument', async () => {
    const h = stream({});
    await tick();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]![7]).toBe((h.raw as unknown as { hook: unknown }).hook);
    h.first.reject(handoff());
    h.answer.reject(bridgePending(10));
    await h.settled;
  });

  it('without a bridge passes no hook and rethrows what the proxy throws, untouched', async () => {
    const h = stream({ withBridge: false });
    await tick();
    expect(h.calls[0]![7]).toBeUndefined();
    const boom = new Error('boom');
    h.first.reject(boom);
    await expect(h.settled).resolves.toEqual({ ok: false, error: boom });
    expect(h.raw.serveStream).not.toHaveBeenCalled();
  });

  it('gives a hand-off to the bridge with the request facts, and the bridge decides the outcome', async () => {
    const h = stream({});
    const err = handoff();
    h.first.reject(err);
    await tick();
    expect(h.raw.serveStream).toHaveBeenCalledTimes(1);
    expect(h.captured.err).toBe(err);
    expect(h.captured.ctx).toMatchObject({
      principal: PRINCIPAL,
      agentId: 'agent-9',
      bridgeReady: true,
      protocol: 'openai',
      headers: { 'x-test': '1' },
      wireBody: { stream: true, model: 'night' },
    });
    expect(h.captured.ctx!.signal.aborted).toBe(false);
    expect(h.captured.ctx!.arrivedAt).toBeInstanceOf(Date);
    // The keepalive knobs the hold rule reads travel with the attempt: the bridge cannot import
    // the proxy's runtime.
    expect(h.captured.ctx!.keepalive).toEqual({ heartbeatMs: 1_000, earlyCommitMs: 3_000 });
    // The bridge answers with a pre-header error: it is thrown for the /v1 filter to render.
    h.answer.reject(bridgePending(10));
    const settled = await h.settled;
    expect(settled.ok).toBe(false);
  });

  it('before the early commit: setBatchIdHeader sets and removes the header, and the preamble carries the last value', async () => {
    const h = stream({});
    h.first.reject(handoff());
    await tick();
    const hold = h.captured.hold!;
    expect(hold.setBatchIdHeader('job-1')).toBe(true);
    expect(h.res.headers[BATCH_ID]).toBe('job-1');
    expect(hold.setBatchIdHeader(null)).toBe(true);
    expect(h.res.headers[BATCH_ID]).toBeUndefined();
    expect(hold.setBatchIdHeader('job-2')).toBe(true);
    // The early commit fires: the preamble's headers carry the last value set.
    await jest.advanceTimersByTimeAsync(3_000);
    expect(h.res.headersSent).toBe(true);
    expect(h.res.sentHeaders![BATCH_ID]).toBe('job-2');
    h.answer.reject(bridgePending(10));
    await h.settled;
  });

  it('after the early commit: setBatchIdHeader returns false and writes nothing', async () => {
    const h = stream({});
    h.first.reject(handoff());
    await tick();
    const hold = h.captured.hold!;
    await jest.advanceTimersByTimeAsync(3_000); // the early commit fires with no header set
    expect(h.res.headersSent).toBe(true);
    const before = { ...h.res.headers };
    const writes = h.res.writes.length;
    expect(hold.setBatchIdHeader('job-late')).toBe(false);
    expect(hold.setBatchIdHeader(null)).toBe(false);
    expect(h.res.headers).toEqual(before);
    expect(h.res.writes.length).toBe(writes);
    expect(h.res.sentHeaders![BATCH_ID]).toBeUndefined();
    h.answer.reject(bridgePending(10));
    await h.settled;
  });

  it('onFinish runs its callback once, when the response FINISHES, and never for a connection that is cut (task 9.1)', async () => {
    const h = stream({});
    h.first.reject(handoff());
    await tick();
    const done = jest.fn();
    h.captured.hold!.onFinish(done);
    // A client that goes away ends the response with `close`, never `finish`: nothing is stamped.
    h.res.emit('close');
    expect(done).not.toHaveBeenCalled();
    h.res.emit('finish');
    h.res.emit('finish');
    expect(done).toHaveBeenCalledTimes(1);
    h.answer.reject(bridgePending(10));
    await h.settled;
  });

  it('headersSent follows the early commit: false before it fires, true after, whatever the bridge has set', async () => {
    const h = stream({});
    h.first.reject(handoff());
    await tick();
    const hold = h.captured.hold!;
    expect(hold.headersSent()).toBe(false);
    await jest.advanceTimersByTimeAsync(3_000);
    expect(hold.headersSent()).toBe(true);
    h.answer.reject(bridgePending(10));
    await h.settled;
  });

  it('a stream with the keepalive disabled passes both knobs as 0 (the short hold is then the only one)', async () => {
    const h = stream({ keepalive: { heartbeatMs: 0, earlyCommitMs: 0 } });
    h.first.reject(handoff());
    await tick();
    expect(h.captured.ctx!.keepalive).toEqual({ heartbeatMs: 0, earlyCommitMs: 0 });
    h.answer.reject(bridgePending(10));
    await h.settled;
  });

  it('cancelEarlyCommit clears the pending timer: no preamble, no header, until the bridge answers', async () => {
    const h = stream({});
    h.first.reject(handoff());
    await tick();
    const hold = h.captured.hold!;
    expect(hold.cancelEarlyCommit()).toBe(true);
    // Nothing is committed however long the pre-header hold runs.
    await jest.advanceTimersByTimeAsync(60_000);
    expect(h.res.headersSent).toBe(false);
    expect(h.res.writes).toEqual([]);
    // A second cancel has nothing to cancel.
    expect(hold.cancelEarlyCommit()).toBe(false);
    // The pre-header answer is thrown for the filter, never an in-stream frame.
    h.answer.reject(bridgePending(10));
    const settled = await h.settled;
    expect(settled.ok).toBe(false);
    expect(h.res.headersSent).toBe(false);
  });

  it('cancelEarlyCommit is false once the timer fired, and when the early commit is disabled', async () => {
    const fired = stream({});
    fired.first.reject(handoff());
    await tick();
    await jest.advanceTimersByTimeAsync(3_000);
    expect(fired.captured.hold!.cancelEarlyCommit()).toBe(false);
    fired.answer.reject(bridgePending(10));
    await fired.settled;

    const off = stream({ keepalive: { heartbeatMs: 0, earlyCommitMs: 0 } });
    off.first.reject(handoff());
    await tick();
    expect(off.captured.hold!.cancelEarlyCommit()).toBe(false);
    off.answer.reject(bridgePending(10));
    await off.settled;
  });

  it('an error after an early commit is one in-stream frame, still shaped by the bridge’s mapping', async () => {
    const h = stream({});
    h.first.reject(handoff());
    await tick();
    h.captured.hold!.setBatchIdHeader('job-7');
    await jest.advanceTimersByTimeAsync(3_000);
    h.answer.reject(bridgePending(10));
    await h.settled;
    expect(h.res.sentHeaders![BATCH_ID]).toBe('job-7');
    const frame = h.res.writes.find((w) => w !== COMMENT);
    expect(frame).toContain('batch_pending');
  });
});

describe('buffered: the hold control and the hook', () => {
  function buffered(opts: { withBridge?: boolean } = {}) {
    const res = new FakeRes();
    const first = deferred<unknown>();
    const answer = deferred<unknown>();
    const { bridge, raw, captured } = fakeBridge(answer.promise);
    const calls: unknown[][] = [];
    const svc = {
      completion: jest.fn((...args: unknown[]) => {
        calls.push(args);
        return first.promise;
      }),
    } as unknown as ProxyService;
    const deps: ProxyHttpDeps = {
      svc,
      registry,
      ...(opts.withBridge === false ? {} : { bridge }),
    };
    const run = handleInference(
      deps,
      'anthropic',
      PRINCIPAL,
      { model: 'night' },
      request(),
      res as unknown as Response,
    );
    const settled = run.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    return { res, first, answer, raw, captured, calls, settled };
  }

  it('passes the hook, and a delivery is answered 200 with the wire body the bridge returns', async () => {
    const h = buffered();
    h.first.reject(handoff());
    await tick();
    expect(h.calls[0]![7]).toBe((h.raw as unknown as { hook: unknown }).hook);
    expect(h.raw.serve).toHaveBeenCalledTimes(1);
    h.answer.resolve({ type: 'message', content: [] });
    await expect(h.settled).resolves.toEqual({ ok: true });
    expect(h.res.statusCode).toBe(200);
    expect(h.res.body).toEqual({ type: 'message', content: [] });
  });

  it('without a bridge: no hook, no catch', async () => {
    const h = buffered({ withBridge: false });
    await tick();
    expect(h.calls[0]![7]).toBeUndefined();
    const boom = new Error('boom');
    h.first.reject(boom);
    await expect(h.settled).resolves.toEqual({ ok: false, error: boom });
    expect(h.raw.serve).not.toHaveBeenCalled();
  });

  it('cancelEarlyCommit is false (no early commit), and setBatchIdHeader carries the header to the error the filter renders', async () => {
    const h = buffered();
    h.first.reject(handoff());
    await tick();
    const hold = h.captured.hold!;
    expect(hold.cancelEarlyCommit()).toBe(false);
    expect(hold.headersSent()).toBe(false);
    expect(hold.setBatchIdHeader('job-1')).toBe(true);
    expect(h.res.headers[BATCH_ID]).toBe('job-1');
    // The bridge answers with a mapped error; the /v1 filter writes it through the one writer.
    const error = bridgePending(10);
    h.answer.reject(error);
    const settled = await h.settled;
    expect(settled).toEqual({ ok: false, error });
    writeProxyError(h.res as unknown as Response, error, 'anthropic');
    expect(h.res.sentHeaders![BATCH_ID]).toBe('job-1');
    // ...beside the error's OWN headers.
    expect(h.res.sentHeaders!['retry-after']).toBe('10');
    expect(h.res.sentHeaders!['x-should-retry']).toBe('true');
    expect(h.res.statusCode).toBe(429);
  });

  it('onFinish runs its callback when the buffered response finishes, and not before (task 9.1)', async () => {
    const h = buffered();
    h.first.reject(handoff());
    await tick();
    const done = jest.fn();
    h.captured.hold!.onFinish(done);
    h.answer.resolve({ type: 'message', content: [] });
    await expect(h.settled).resolves.toEqual({ ok: true });
    // The body is handed to the response; it has not finished writing until `finish`.
    expect(done).not.toHaveBeenCalled();
    h.res.emit('finish');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('an error rendered after setBatchIdHeader(null) carries no id header', async () => {
    const h = buffered();
    h.first.reject(handoff());
    await tick();
    const hold = h.captured.hold!;
    hold.setBatchIdHeader('job-1');
    expect(hold.setBatchIdHeader(null)).toBe(true);
    const error = bridgePending(10);
    h.answer.reject(error);
    await h.settled;
    writeProxyError(h.res as unknown as Response, error, 'anthropic');
    expect(h.res.sentHeaders![BATCH_ID]).toBeUndefined();
    expect(h.res.sentHeaders!['retry-after']).toBe('10');
  });

  it('once a response byte is sent the header can no longer change', async () => {
    const h = buffered();
    h.first.reject(handoff());
    await tick();
    const hold = h.captured.hold!;
    h.res.headersSent = true; // e.g. the response was already written
    expect(hold.setBatchIdHeader('late')).toBe(false);
    expect(h.res.headers[BATCH_ID]).toBeUndefined();
    h.answer.reject(bridgePending(10));
    await h.settled;
  });

  it('a session-plane caller (no agent) never reaches the bridge', async () => {
    const res = new FakeRes();
    const { bridge, raw } = fakeBridge(Promise.resolve({}));
    const boom = new Error('boom');
    const svc = { completion: jest.fn(() => Promise.reject(boom)) } as unknown as ProxyService;
    const run = handleInference(
      { svc, registry, bridge },
      'openai',
      PRINCIPAL,
      { model: 'night' },
      request({ agentId: undefined }),
      res as unknown as Response,
    );
    await expect(run).rejects.toBe(boom);
    expect(raw.serve).not.toHaveBeenCalled();
  });
});

// add-request-id-echo-and-tag task 4.2: a bridged turn is recorded under its final job's derived
// id, so a hand-off takes the admission id off the response; nothing else does.
describe.each([false, true])('the request id and the hand-off (stream: %s)', (streaming) => {
  function attempt(bridged = true) {
    const res = new FakeRes();
    const first = deferred<unknown>();
    const answer = deferred<unknown>();
    const { bridge, captured } = fakeBridge(answer.promise);
    const svc = {
      completion: () => first.promise,
      stream: () => first.promise,
    } as unknown as ProxyService;
    const run = handleInference(
      {
        svc,
        registry,
        keepalive: { heartbeatMs: 1_000, earlyCommitMs: 3_000 },
        ...(bridged ? { bridge } : {}),
      },
      'openai',
      PRINCIPAL,
      { stream: streaming, model: 'night' },
      request(),
      res as unknown as Response,
    );
    const settled = run.then(
      () => null,
      (error: unknown) => error,
    );
    return { res, first, answer, captured, settled };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async function* frames(): AsyncGenerator<string> {
    yield 'data: {}\n\n';
  }
  const delivery = (): unknown => (streaming ? frames() : { id: 'x' });

  it('a bridged answer names its batch and carries no request id', async () => {
    const h = attempt();
    expect(h.res.headers[REQUEST_ID]).toBeDefined();
    h.first.reject(handoff());
    await tick();
    h.captured.hold!.setBatchIdHeader('job-1');
    h.answer.resolve(delivery());
    await expect(h.settled).resolves.toBeNull();
    expect(h.res.sentHeaders![BATCH_ID]).toBe('job-1');
    expect(h.res.sentHeaders![REQUEST_ID]).toBeUndefined();
  });

  it('a bridged refusal before any job carries neither id', async () => {
    const h = attempt();
    h.first.reject(handoff());
    await tick();
    const error = bridgePending(10);
    h.answer.reject(error);
    await expect(h.settled).resolves.toBe(error);
    writeProxyError(h.res as unknown as Response, error, 'openai');
    expect(h.res.sentHeaders![REQUEST_ID]).toBeUndefined();
    expect(h.res.sentHeaders![BATCH_ID]).toBeUndefined();
  });

  it('a request with no hand-off keeps the id', async () => {
    const h = attempt();
    const id = h.res.headers[REQUEST_ID];
    h.first.resolve(delivery());
    await expect(h.settled).resolves.toBeNull();
    expect(h.res.sentHeaders![REQUEST_ID]).toBe(id);
  });

  it('an error the bridge rethrows that is not its hand-off keeps the id', async () => {
    const h = attempt();
    const id = h.res.headers[REQUEST_ID];
    const boom = new Error('boom');
    h.first.reject(boom);
    await tick();
    h.answer.reject(boom);
    await expect(h.settled).resolves.toBe(boom);
    expect(h.res.headers[REQUEST_ID]).toBe(id);
  });

  // Documented residual (design D2): sent headers cannot be taken back.
  it('a hand-off after the early commit has fired leaves the already-sent id', async () => {
    if (!streaming) return;
    const h = attempt();
    await jest.advanceTimersByTimeAsync(3_000);
    const id = h.res.sentHeaders![REQUEST_ID];
    expect(id).toBeDefined();
    h.first.reject(handoff());
    await tick();
    h.answer.resolve(frames());
    await expect(h.settled).resolves.toBeNull();
    expect(h.res.headers[REQUEST_ID]).toBe(id);
  });
});
