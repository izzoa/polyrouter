// prepare-bridge-seams (inference-proxy › "The draining refusal tells the client when to
// retry"): once shutdown has begun, `handleInference` refuses BEFORE any work — for a buffered
// and for a streaming body — by throwing exactly the refusal the registry builds. The response
// is an empty object here, so any write, header or listener would throw: nothing may be
// touched before the filter renders the refusal.
import type { Request, Response } from 'express';
import type { Principal } from '@polyrouter/shared/server';
import { handleInference, type ProxyHttpDeps } from './proxy-http';
import { ProxyError, serviceUnavailable } from './proxy-errors';
import type { ProxyRuntime } from './proxy.config';
import type { ProxyService } from './proxy.service';
import { StreamDrainRegistry } from './stream-drain.registry';

const PRINCIPAL = { kind: 'user', userId: 'u1' } as unknown as Principal;
const REQ = { headers: {} } as unknown as Request;

const runtime = (): ProxyRuntime => ({
  key: 'k'.repeat(64),
  mode: 'selfhosted',
  outputLimitRaise: true,
  defaultMaxOutputTokens: 4096,
  firstByteTimeoutMs: 30_000,
  firstEventTimeoutMs: 30_500,
  idleTimeoutMs: 30_000,
  maxBodyBytes: 10_485_760,
  streamDrainDeadlineMs: 200,
  drainRetryAfterS: 45,
  throttleRetryAfterS: 5,
  streamKeepalive: { heartbeatMs: 0, earlyCommitMs: 0 },
});

const service = () => {
  const completion = jest.fn();
  const stream = jest.fn();
  return { svc: { completion, stream } as unknown as ProxyService, completion, stream };
};

describe('handleInference while the server is draining', () => {
  it.each([
    ['a buffered body', { model: 'm', messages: [] }],
    ['a streaming body', { model: 'm', messages: [], stream: true }],
  ])('rejects %s with the registry’s own refusal, calling no service', async (_name, body) => {
    const refusal = serviceUnavailable('sentinel refusal');
    const register = jest.fn();
    const registry = {
      isDraining: () => true,
      drainingRefusal: jest.fn(() => refusal),
      register,
      deregister: jest.fn(),
    } as unknown as StreamDrainRegistry;
    const { svc, completion, stream } = service();
    const deps: ProxyHttpDeps = { svc, registry };

    await expect(
      handleInference(deps, 'openai', PRINCIPAL, body, REQ, {} as Response),
    ).rejects.toBe(refusal);

    expect(completion).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled(); // a refused stream is never drain-registered
  });

  it('refuses at pumpSse’s repeat check too, if the drain begins between the two checks', async () => {
    // `handleInference` and `pumpSse` each test `isDraining()`; flip it between them.
    let calls = 0;
    const refusal = serviceUnavailable('sentinel refusal');
    const registry = {
      isDraining: () => ++calls > 1,
      drainingRefusal: () => refusal,
      register: jest.fn(),
      deregister: jest.fn(),
    } as unknown as StreamDrainRegistry;
    const { svc, stream } = service();

    await expect(
      handleInference(
        { svc, registry },
        'anthropic',
        PRINCIPAL,
        { model: 'm', stream: true },
        REQ,
        // Admitted by the first check, so the request id is set (add-request-id-echo-and-tag).
        // No await separates the two checks, so no real drain can begin between them.
        { setHeader: jest.fn() } as unknown as Response,
      ),
    ).rejects.toBe(refusal);
    expect(calls).toBe(2);
    expect(stream).not.toHaveBeenCalled();
  });

  it.each(['openai', 'anthropic'] as const)(
    'a REAL draining registry refuses with its headers on the %s protocol',
    async (protocol) => {
      const registry = new StreamDrainRegistry(runtime());
      await registry.beforeApplicationShutdown(); // nothing in flight: resolves at once
      expect(registry.isDraining()).toBe(true);
      const { svc, completion, stream } = service();

      for (const body of [{ model: 'm' }, { model: 'm', stream: true }]) {
        const err = await handleInference(
          { svc, registry },
          protocol,
          PRINCIPAL,
          body,
          REQ,
          {} as Response,
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ProxyError);
        const refusal = err as ProxyError;
        expect(refusal.status).toBe(503);
        expect(refusal.publicMessage).toBe('server is shutting down');
        expect(refusal.headers).toEqual({ 'retry-after': '45', 'x-should-retry': 'true' });
      }
      expect(completion).not.toHaveBeenCalled();
      expect(stream).not.toHaveBeenCalled();
    },
  );
});
