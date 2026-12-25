// The request-id echo at the `/v1` HTTP layer (add-request-id-echo-and-tag task 4.1): the id is on
// the response from admission, on all three inference protocols, is the one the proxy was given,
// survives an early commit and the filter's error writer, and the draining refusal has none.
import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { ProviderError } from '@polyrouter/data-plane';
import type { Principal } from '@polyrouter/shared/server';
import { handleInference, type ProxyHttpDeps } from './proxy-http';
import {
  asProxyError,
  badRequest,
  providerErrorToProxy,
  writeProxyError,
  type ClientProtocol,
} from './proxy-errors';
import type { ProxyService } from './proxy.service';
import type { StreamDrainRegistry } from './stream-drain.registry';

const ID = 'x-polyrouter-request-id';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROTOCOLS: ClientProtocol[] = ['openai', 'anthropic', 'openai_responses'];

class FakeRes extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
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
    this.flushHeaders();
  }
}

const PRINCIPAL = { kind: 'user', userId: 'u1' } as Principal;

function registry(draining = false): StreamDrainRegistry {
  return {
    isDraining: () => draining,
    drainingRefusal: () => new Error('draining'),
    register: () => undefined,
    deregister: () => undefined,
  } as unknown as StreamDrainRegistry;
}

function run(opts: {
  protocol: ClientProtocol;
  stream: boolean;
  completion?: () => Promise<unknown>;
  frames?: () => Promise<AsyncGenerator<string>>;
  draining?: boolean;
}) {
  const res = new FakeRes();
  /** The id each proxy call was handed (the trailing argument of both). */
  const given: unknown[] = [];
  const svc = {
    completion: jest.fn((...args: unknown[]) => {
      given.push(args[9]);
      return opts.completion!();
    }),
    stream: jest.fn((...args: unknown[]) => {
      given.push(args[9]);
      return opts.frames!();
    }),
  } as unknown as ProxyService;
  const deps: ProxyHttpDeps = {
    svc,
    registry: registry(opts.draining),
    keepalive: { heartbeatMs: 1_000, earlyCommitMs: 3_000 },
  };
  const settled = handleInference(
    deps,
    opts.protocol,
    PRINCIPAL,
    { stream: opts.stream },
    { headers: {} } as unknown as Request,
    res as unknown as Response,
  ).then(
    () => null,
    (error: unknown) => error,
  );
  return { res, given, settled };
}

// eslint-disable-next-line @typescript-eslint/require-await
async function* oneFrame(): AsyncGenerator<string> {
  yield 'data: {}\n\n';
}

const echoedId = (h: ReturnType<typeof run>): string => {
  const id = h.res.sentHeaders![ID]!;
  expect(id).toMatch(UUID);
  expect(h.given).toEqual([id]);
  return id;
};

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe.each(PROTOCOLS)('the request id on %s', (protocol) => {
  it('a buffered success carries the id the proxy was given', async () => {
    const h = run({ protocol, stream: false, completion: () => Promise.resolve({ ok: 1 }) });
    await expect(h.settled).resolves.toBeNull();
    echoedId(h);
  });

  it('a stream committed by its first event carries it', async () => {
    const h = run({ protocol, stream: true, frames: () => Promise.resolve(oneFrame()) });
    await expect(h.settled).resolves.toBeNull();
    echoedId(h);
  });

  it('an early commit carries it, and a later pre-commit failure leaves it unchanged', async () => {
    let reject!: (e: unknown) => void;
    const h = run({
      protocol,
      stream: true,
      frames: () => new Promise((_resolve, r) => (reject = r)),
    });
    await jest.advanceTimersByTimeAsync(3_000);
    expect(h.res.headersSent).toBe(true);
    const id = echoedId(h);
    reject(badRequest('nope'));
    await expect(h.settled).resolves.toBeNull();
    expect(h.res.writes.join('')).toContain('nope');
    expect(h.res.headers[ID]).toBe(id);
  });

  it.each([
    ['a resolver error', () => badRequest('nope')],
    [
      'a provider failure',
      () => providerErrorToProxy(new ProviderError('unavailable', 'x', { status: 503 })),
    ],
  ])('%s rendered by the filter carries it beside an unchanged body', async (_name, make) => {
    for (const stream of [false, true]) {
      const error = make();
      const h = run({
        protocol,
        stream,
        completion: () => Promise.reject(error),
        frames: () => Promise.reject(error),
      });
      await expect(h.settled).resolves.toBe(error);
      writeProxyError(h.res as unknown as Response, asProxyError(error), protocol);
      echoedId(h);
      const bare = new FakeRes();
      writeProxyError(bare as unknown as Response, asProxyError(error), protocol);
      expect(h.res.body).toEqual(bare.body);
    }
  });

  it('the draining refusal carries none', async () => {
    for (const stream of [false, true]) {
      const h = run({ protocol, stream, draining: true });
      await expect(h.settled).resolves.toBeInstanceOf(Error);
      expect(h.res.headers).toEqual({});
      expect(h.given).toEqual([]);
    }
  });
});

it('gives every request its own id', async () => {
  const ids = new Set<string>();
  for (let i = 0; i < 3; i += 1) {
    const h = run({ protocol: 'openai', stream: false, completion: () => Promise.resolve({}) });
    await h.settled;
    ids.add(echoedId(h));
  }
  expect(ids.size).toBe(3);
});
