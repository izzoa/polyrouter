// Unit coverage for the invariant-12 drain registry (ci-pipeline spec: "Stream
// drain, disconnect, and backpressure have automated coverage"). The registry's
// primitives only — deregister-on-error is `handleInference` behavior and is
// covered by the stream-lifecycle e2e. Real timers with a short injected
// deadline: the drain loop polls every 50ms, so all bounds stay well under a
// second.
import { Logger } from '@nestjs/common';
import { StreamDrainRegistry } from './stream-drain.registry';
import { ProxyError, renderProxyError } from './proxy-errors';
import type { ProxyRuntime } from './proxy.config';

const runtime = (streamDrainDeadlineMs: number, drainRetryAfterS = 60): ProxyRuntime => ({
  key: 'k'.repeat(64),
  mode: 'selfhosted',
  outputLimitRaise: true,
  defaultMaxOutputTokens: 4096,
  firstByteTimeoutMs: 30_000,
  firstEventTimeoutMs: 30_500,
  idleTimeoutMs: 30_000,
  maxBodyBytes: 10_485_760,
  streamDrainDeadlineMs,
  drainRetryAfterS,
  throttleRetryAfterS: 5,
  streamKeepalive: { heartbeatMs: 0, earlyCommitMs: 0 },
});

describe('StreamDrainRegistry', () => {
  it('starts idle and tracks register/deregister without draining', () => {
    const reg = new StreamDrainRegistry(runtime(200));
    expect(reg.isDraining()).toBe(false);

    const c = new AbortController();
    reg.register(c);
    reg.deregister(c);
    expect(reg.isDraining()).toBe(false);
    expect(c.signal.aborted).toBe(false);
  });

  it('flips isDraining and resolves promptly once in-flight streams deregister', async () => {
    const reg = new StreamDrainRegistry(runtime(5_000)); // deadline far away — completion drives the resolve
    const c = new AbortController();
    reg.register(c);

    const drain = reg.beforeApplicationShutdown();
    expect(reg.isDraining()).toBe(true);

    // Simulate the stream finishing shortly after shutdown begins.
    setTimeout(() => reg.deregister(c), 75);

    const started = Date.now();
    await drain;
    const took = Date.now() - started;

    expect(c.signal.aborted).toBe(false); // finished streams are never aborted
    expect(took).toBeLessThan(1_000); // resolved by deregistration, not the 5s deadline
    expect(reg.isDraining()).toBe(true); // draining is terminal — new work stays refused
  });

  it('aborts a straggler still registered when the deadline elapses', async () => {
    const deadlineMs = 200;
    const reg = new StreamDrainRegistry(runtime(deadlineMs));
    const straggler = new AbortController();
    reg.register(straggler);

    const started = Date.now();
    await reg.beforeApplicationShutdown();
    const took = Date.now() - started;

    expect(straggler.signal.aborted).toBe(true);
    expect(took).toBeGreaterThanOrEqual(deadlineMs - 5); // waited the full deadline first
  });

  it('aborts only stragglers — streams that finished during the drain are untouched', async () => {
    const reg = new StreamDrainRegistry(runtime(200));
    const finished = new AbortController();
    const straggler = new AbortController();
    reg.register(finished);
    reg.register(straggler);

    const drain = reg.beforeApplicationShutdown();
    setTimeout(() => reg.deregister(finished), 60);
    await drain;

    expect(finished.signal.aborted).toBe(false);
    expect(straggler.signal.aborted).toBe(true);
  });

  it('resolves immediately when nothing is in flight', async () => {
    const reg = new StreamDrainRegistry(runtime(5_000));
    const started = Date.now();
    await reg.beforeApplicationShutdown();
    expect(Date.now() - started).toBeLessThan(100);
  });
});

// prepare-bridge-seams (inference-proxy › "The draining refusal tells the client when to
// retry"): the registry builds the ONE refusal every `/v1` surface throws while draining.
describe('StreamDrainRegistry.drainingRefusal', () => {
  it('is the unchanged 503 api_error / unavailable, with exactly the two retry headers', () => {
    const refusal = new StreamDrainRegistry(runtime(200)).drainingRefusal();
    expect(refusal).toBeInstanceOf(ProxyError);
    expect(refusal.status).toBe(503);
    expect(refusal.errorType).toBe('api_error');
    expect(refusal.code).toBe('unavailable');
    expect(refusal.publicMessage).toBe('server is shutting down');
    expect(refusal.headers).toEqual({ 'retry-after': '60', 'x-should-retry': 'true' });
    expect(Object.keys(refusal.headers).sort()).toEqual(['retry-after', 'x-should-retry']);
  });

  it('carries the configured delay: drainRetryAfterS 30 gives Retry-After 30', () => {
    const refusal = new StreamDrainRegistry(runtime(200, 30)).drainingRefusal();
    expect(refusal.headers['retry-after']).toBe('30');
    expect(refusal.headers['x-should-retry']).toBe('true');
  });

  it('renders the unchanged body in both protocol envelopes', () => {
    const refusal = new StreamDrainRegistry(runtime(200)).drainingRefusal();
    expect(renderProxyError(refusal, 'openai')).toEqual({
      status: 503,
      body: {
        error: { message: 'server is shutting down', type: 'api_error', code: 'unavailable' },
      },
    });
    expect(renderProxyError(refusal, 'anthropic')).toEqual({
      status: 503,
      body: { type: 'error', error: { type: 'api_error', message: 'server is shutting down' } },
    });
  });

  it('is available before and after the drain begins, and builds a fresh error each call', async () => {
    const reg = new StreamDrainRegistry(runtime(200));
    const before = reg.drainingRefusal();
    await reg.beforeApplicationShutdown();
    const after = reg.drainingRefusal();
    expect(after).not.toBe(before);
    expect(after.headers).toEqual(before.headers);
  });
});

// prepare-bridge-seams (inference-proxy › "Drain start is announced before the drain waits"):
// the registry itself runs its drain-start listeners — after the latch, before the wait — so the
// order never depends on Nest's cross-provider hook order. Real timers, short deadline.
describe('StreamDrainRegistry.onDrainStart', () => {
  afterEach(() => jest.restoreAllMocks());

  it('runs two listeners in order, already draining, before the wait ends and before the deadline', async () => {
    const deadlineMs = 400;
    const reg = new StreamDrainRegistry(runtime(deadlineMs));
    const events: string[] = [];
    const seen: { name: string; draining: boolean; atMs: number }[] = [];
    const started = Date.now();
    const listener = (name: string) => () => {
      events.push(name);
      seen.push({ name, draining: reg.isDraining(), atMs: Date.now() - started });
    };
    reg.onDrainStart(listener('first'));
    reg.onDrainStart(listener('second'));

    const c = new AbortController();
    reg.register(c);
    setTimeout(() => {
      events.push('deregistered');
      reg.deregister(c);
    }, 100);

    const drain = reg.beforeApplicationShutdown();
    // Synchronous with the call: the latch is set and both listeners have run, so nothing
    // depends on the wait loop (or on any framework ordering) to reach them.
    expect(events).toEqual(['first', 'second']);
    await drain;

    expect(events).toEqual(['first', 'second', 'deregistered']);
    expect(seen.map((e) => e.draining)).toEqual([true, true]);
    for (const e of seen) expect(e.atMs).toBeLessThan(100); // before the stream finished …
    for (const e of seen) expect(e.atMs).toBeLessThan(deadlineMs); // … and before the deadline
    expect(c.signal.aborted).toBe(false);
  });

  it('notifies no one on a second beforeApplicationShutdown call', async () => {
    const reg = new StreamDrainRegistry(runtime(200));
    const calls = jest.fn();
    reg.onDrainStart(calls);
    await reg.beforeApplicationShutdown();
    await reg.beforeApplicationShutdown();
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('keeps the second call waiting and aborting exactly as before', async () => {
    const reg = new StreamDrainRegistry(runtime(200));
    const straggler = new AbortController();
    reg.register(straggler);
    reg.onDrainStart(() => undefined);
    await reg.beforeApplicationShutdown(); // first call aborts the straggler at the deadline
    expect(straggler.signal.aborted).toBe(true);
    const late = new AbortController();
    reg.register(late);
    const started = Date.now();
    await reg.beforeApplicationShutdown(); // a second call: no notify, but the same wait + abort
    expect(Date.now() - started).toBeGreaterThanOrEqual(195);
    expect(late.signal.aborted).toBe(true);
  });

  it('survives a throwing, a rejecting and a never-settling listener: the rest still run, class names only, no unhandled rejection, the deadline unchanged', async () => {
    const deadlineMs = 250;
    const reg = new StreamDrainRegistry(runtime(deadlineMs));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    class ThrownMarker extends Error {}
    class RejectedMarker extends Error {}
    const after = jest.fn();
    const neverSettled = jest.fn(() => new Promise<void>(() => undefined));
    reg.onDrainStart(() => {
      throw new ThrownMarker('secret-sk-thrown');
    });
    reg.onDrainStart(() => Promise.reject(new RejectedMarker('secret-sk-rejected')));
    reg.onDrainStart(neverSettled);
    reg.onDrainStart(after);

    const straggler = new AbortController();
    reg.register(straggler);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    const started = Date.now();
    try {
      await reg.beforeApplicationShutdown();
      await new Promise((r) => setImmediate(r)); // let any stray rejection surface
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    const took = Date.now() - started;

    expect(neverSettled).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1); // a failing predecessor never starves a successor
    expect(unhandled).not.toHaveBeenCalled();
    // The drain ends at its own deadline (the never-settling listener is not awaited).
    expect(straggler.signal.aborted).toBe(true);
    expect(took).toBeGreaterThanOrEqual(deadlineMs - 5);
    expect(took).toBeLessThan(deadlineMs + 500);

    // Logged by class name only, never the message.
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      'drain-start listener failed (ThrownMarker)',
      'drain-start listener failed (RejectedMarker)',
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-sk');
  });

  it('names a non-Error throw by its type, never its value', async () => {
    const reg = new StreamDrainRegistry(runtime(100));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // Deliberately NOT Errors: a listener may throw anything, and the log must name only a type.
    reg.onDrainStart(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'secret-sk-bare-string';
    });
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    reg.onDrainStart(() => Promise.reject('secret-sk-bare-reject'));
    await reg.beforeApplicationShutdown();
    await new Promise((r) => setImmediate(r));
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      'drain-start listener failed (string)',
      'drain-start listener failed (string)',
    ]);
  });

  it('calls a listener registered after the drain began once, at once, and does not store it', async () => {
    const reg = new StreamDrainRegistry(runtime(100));
    await reg.beforeApplicationShutdown();
    const late = jest.fn();
    const unsubscribe = reg.onDrainStart(late);
    expect(late).toHaveBeenCalledTimes(1); // synchronously, before onDrainStart returned
    unsubscribe();
    await reg.beforeApplicationShutdown(); // the latch holds, and nothing was stored to re-run
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('guards a late registrant the same way: its throw is logged by class and escapes nowhere', () => {
    const reg = new StreamDrainRegistry(runtime(100));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    void reg.beforeApplicationShutdown();
    expect(() =>
      reg.onDrainStart(() => {
        throw new TypeError('secret-sk-late');
      }),
    ).not.toThrow();
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      'drain-start listener failed (TypeError)',
    ]);
  });

  it('does not call an unsubscribed listener, and leaves the others', async () => {
    const reg = new StreamDrainRegistry(runtime(100));
    const kept = jest.fn();
    const removed = jest.fn();
    reg.onDrainStart(kept);
    const unsubscribe = reg.onDrainStart(removed);
    unsubscribe();
    unsubscribe(); // idempotent
    await reg.beforeApplicationShutdown();
    expect(removed).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it('is undisturbed by a listener that withdraws itself while the others are notified', async () => {
    const reg = new StreamDrainRegistry(runtime(100));
    const order: string[] = [];
    let unsubscribeFirst: () => void = () => undefined;
    unsubscribeFirst = reg.onDrainStart(() => {
      order.push('first');
      unsubscribeFirst();
    });
    reg.onDrainStart(() => {
      order.push('second');
    });
    await reg.beforeApplicationShutdown();
    expect(order).toEqual(['first', 'second']);
  });

  it('with no listener registered the drain is unchanged and logs nothing', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const reg = new StreamDrainRegistry(runtime(150));
    const straggler = new AbortController();
    reg.register(straggler);
    await reg.beforeApplicationShutdown();
    expect(straggler.signal.aborted).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});
