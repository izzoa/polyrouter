// Admission at the `/v1` HTTP layer (add-agent-rate-and-concurrency-caps task 3.2): a refusal
// reaches neither the proxy service nor a request id, and the lease is released on every end path.
import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import type { Principal } from '@polyrouter/shared/server';
import type { AgentLimiter } from '../agent-limits/agent-limiter';
import type { Admission, AgentLimits } from '../agent-limits/agent-limits.types';
import { handleInference, type ProxyHttpDeps } from './proxy-http';
import { badRequest, ProxyError, type ClientProtocol } from './proxy-errors';
import type { ProxyService } from './proxy.service';
import type { StreamDrainRegistry } from './stream-drain.registry';

const ID = 'x-polyrouter-request-id';
const PROTOCOLS: ClientProtocol[] = ['openai', 'anthropic', 'openai_responses'];
const LIMITS: AgentLimits = { maxRequestsPerMinute: 5, maxConcurrent: 1 };

class FakeRes extends EventEmitter {
  headers: Record<string, string> = {};
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  writableNeedDrain = false;
  status(): this {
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
  }
  write(): boolean {
    return true;
  }
  end(): void {
    this.writableEnded = true;
  }
  destroy(): void {
    this.destroyed = true;
    this.emit('close');
  }
  json(): void {
    this.headersSent = true;
  }
}

function harness(opts: {
  protocol?: ClientProtocol;
  stream: boolean;
  admission?: () => Promise<Admission>;
  limits?: AgentLimits | null;
  completion?: (signal: AbortSignal) => Promise<unknown>;
  frames?: (signal: AbortSignal) => Promise<AsyncGenerator<string>>;
  isDraining?: () => boolean;
  res?: FakeRes;
}) {
  const res = opts.res ?? new FakeRes();
  const release = jest.fn();
  const acquire = jest.fn(
    opts.admission ?? ((): Promise<Admission> => Promise.resolve({ outcome: 'admitted', release })),
  );
  const svc = {
    completion: jest.fn((...args: unknown[]) =>
      (opts.completion ?? (() => Promise.resolve({})))(args[5] as AbortSignal),
    ),
    stream: jest.fn((...args: unknown[]) => opts.frames!(args[4] as AbortSignal)),
  };
  const active = new Set<AbortController>();
  const registry = {
    isDraining: opts.isDraining ?? (() => false),
    drainingRefusal: () => new Error('draining'),
    register: (c: AbortController) => active.add(c),
    deregister: (c: AbortController) => active.delete(c),
  } as unknown as StreamDrainRegistry;
  const deps: ProxyHttpDeps = {
    svc: svc as unknown as ProxyService,
    registry,
    keepalive: { heartbeatMs: 1_000, earlyCommitMs: 3_000 },
    limiter: { acquire } as unknown as AgentLimiter,
  };
  const req = {
    headers: {},
    agentId: 'agent-1',
    ...(opts.limits === null ? {} : { agentLimits: opts.limits ?? LIMITS }),
  };
  const settled = handleInference(
    deps,
    opts.protocol ?? 'openai',
    { kind: 'user', userId: 'u1' } as Principal,
    { stream: opts.stream },
    req as unknown as Request,
    res as unknown as Response,
  ).then(
    () => null,
    (error: unknown) => error,
  );
  return { res, svc, acquire, release, settled, active };
}

async function* frames(fail?: Error): AsyncGenerator<string> {
  yield await Promise.resolve('data: {}\n\n');
  if (fail !== undefined) throw fail;
}

/** Never settles until the signal aborts. */
const hangs = <T>(signal: AbortSignal): Promise<T> =>
  new Promise<T>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

async function* stalls(signal: AbortSignal): AsyncGenerator<string> {
  yield 'data: {}\n\n';
  await hangs(signal);
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe.each(PROTOCOLS)('admission on %s', (protocol) => {
  it.each([
    ['rate', 'agent_rate_limit', 42, '42'],
    ['concurrency', 'agent_concurrency_limit', 5, '5'],
  ] as const)('a %s refusal reaches no service and no id', async (kind, code, s, header) => {
    for (const stream of [false, true]) {
      const h = harness({
        protocol,
        stream,
        admission: () => Promise.resolve({ outcome: 'refused', kind, retryAfterS: s }),
      });
      const error = (await h.settled) as ProxyError;
      expect(error).toBeInstanceOf(ProxyError);
      expect([error.status, error.code]).toEqual([429, code]);
      expect(error.headers).toEqual({ 'retry-after': header });
      expect(h.res.headers).toEqual({});
      expect(h.svc.completion).not.toHaveBeenCalled();
      expect(h.svc.stream).not.toHaveBeenCalled();
    }
  });

  it('an admitted request carries an id and releases on completion', async () => {
    for (const stream of [false, true]) {
      const h = harness({ protocol, stream, frames: () => Promise.resolve(frames()) });
      await expect(h.settled).resolves.toBeNull();
      expect(h.res.headers[ID]).toBeDefined();
      expect(h.release).toHaveBeenCalledTimes(1);
    }
  });
});

describe('the lease is released on every end path', () => {
  it('an upstream error, buffered and before the first token', async () => {
    for (const stream of [false, true]) {
      const fail = (): Promise<never> => Promise.reject(badRequest('nope'));
      const h = harness({ stream, completion: fail, frames: fail });
      await expect(h.settled).resolves.toBeInstanceOf(ProxyError);
      expect(h.release).toHaveBeenCalledTimes(1);
    }
  });

  it('a mid-stream error', async () => {
    const h = harness({ stream: true, frames: () => Promise.resolve(frames(new Error('boom'))) });
    await expect(h.settled).resolves.toBeInstanceOf(Error);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('a client abort of a buffered call', async () => {
    const h = harness({ stream: false, completion: hangs });
    await jest.advanceTimersByTimeAsync(0);
    expect(h.release).not.toHaveBeenCalled();
    h.res.destroy();
    await h.settled;
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['before the early commit', 0],
    ['after the early commit', 3_000],
  ])('a client abort %s', async (_name, wait) => {
    const h = harness({ stream: true, frames: hangs });
    await jest.advanceTimersByTimeAsync(wait);
    expect(h.release).not.toHaveBeenCalled();
    h.res.destroy();
    await h.settled;
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('a client abort mid-stream, and a drain', async () => {
    for (const cut of ['client', 'drain'] as const) {
      const h = harness({ stream: true, frames: (s) => Promise.resolve(stalls(s)) });
      await jest.advanceTimersByTimeAsync(0);
      expect(h.release).not.toHaveBeenCalled();
      if (cut === 'client') h.res.destroy();
      else for (const c of h.active) c.abort();
      await h.settled;
      expect(h.release).toHaveBeenCalledTimes(1);
    }
  });

  it('a throw before the stream pump’s own try', async () => {
    // Draining is checked on entry, after admission, then by `pumpSse` above its `try`.
    let calls = 0;
    const h = harness({ stream: true, isDraining: () => ++calls > 2 });
    await expect(h.settled).resolves.toBeInstanceOf(Error);
    expect(h.svc.stream).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledTimes(1);
  });
});

describe('what may happen while admission is pending', () => {
  it('a shutdown that began refuses without an id, and releases', async () => {
    let calls = 0;
    const h = harness({ stream: false, isDraining: () => ++calls > 1 });
    await expect(h.settled).resolves.toBeInstanceOf(Error);
    expect(h.res.headers).toEqual({});
    expect(h.svc.completion).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('a client that left starts no upstream call, and releases', async () => {
    for (const stream of [false, true]) {
      const res = new FakeRes();
      res.destroyed = true;
      const h = harness({ stream, res });
      await expect(h.settled).resolves.toBeNull();
      expect(h.svc.completion).not.toHaveBeenCalled();
      expect(h.svc.stream).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalledTimes(1);
    }
  });
});

describe('no limiter step', () => {
  it.each([
    ['both limits null', { maxRequestsPerMinute: null, maxConcurrent: null }],
    ['no agent limits attached', null],
  ])('with %s', async (_name, limits) => {
    const h = harness({ stream: false, limits });
    await expect(h.settled).resolves.toBeNull();
    expect(h.acquire).not.toHaveBeenCalled();
  });

  it('a faulted admission serves the request', async () => {
    const h = harness({ stream: false, admission: () => Promise.resolve({ outcome: 'faulted' }) });
    await expect(h.settled).resolves.toBeNull();
    expect(h.svc.completion).toHaveBeenCalledTimes(1);
  });
});
