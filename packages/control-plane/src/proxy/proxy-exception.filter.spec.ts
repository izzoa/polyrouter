// prepare-bridge-seams (inference-proxy › "A `/v1` error carries only fixed, server-derived
// response headers"): the `/v1` exception filter renders a ProxyError's own headers beside
// its protocol-shaped body, only while no response byte has been sent. A fake response
// records the ORDER of every call, so "each header before the body" is observed, not assumed.
import { NotFoundException, type ArgumentsHost } from '@nestjs/common';
import type { Request } from 'express';
import { ProxyExceptionFilter } from './proxy-exception.filter';
import { ProxyError, stampClientProtocol } from './proxy-errors';

class FakeRes {
  headersSent = false;
  calls: string[] = [];
  headers: Record<string, string> = {};
  statusCode: number | undefined;
  body: unknown;
  ended = false;
  setHeader(name: string, value: string): this {
    this.calls.push(`header:${name}`);
    this.headers[name] = value;
    return this;
  }
  status(code: number): this {
    this.calls.push('status');
    this.statusCode = code;
    return this;
  }
  json(body: unknown): this {
    this.calls.push('json');
    this.body = body;
    return this;
  }
  end(): this {
    this.calls.push('end');
    this.ended = true;
    return this;
  }
}

const hostFor = (req: unknown, res: FakeRes): ArgumentsHost =>
  ({
    switchToHttp: () => ({ getRequest: () => req as Request, getResponse: () => res as unknown }),
    getArgByIndex: (i: number) => (i === 1 ? res : req),
  }) as unknown as ArgumentsHost;

const TIMED = new ProxyError(503, 'try later', 'api_error', 'unavailable', {
  'retry-after': '60',
  'x-should-retry': 'true',
});
const PLAIN = new ProxyError(503, 'try later', 'api_error', 'unavailable');

describe('ProxyExceptionFilter — response headers on a /v1 error', () => {
  const filter = new ProxyExceptionFilter();

  it.each([
    [
      'openai',
      '/v1/chat/completions',
      { error: { message: 'try later', type: 'api_error', code: 'unavailable' } },
    ],
    [
      'anthropic',
      '/v1/messages',
      { type: 'error', error: { type: 'api_error', message: 'try later' } },
    ],
  ] as const)(
    'sets each header BEFORE the body, status and body unchanged (%s)',
    (_protocol, path, expectedBody) => {
      const res = new FakeRes();
      filter.catch(TIMED, hostFor({ path }, res));

      expect(res.calls).toEqual(['header:retry-after', 'header:x-should-retry', 'status', 'json']);
      expect(res.headers).toEqual({ 'retry-after': '60', 'x-should-retry': 'true' });
      expect(res.statusCode).toBe(503);
      expect(res.body).toEqual(expectedBody);
    },
  );

  it('renders a stamped protocol (a route whose path cannot name it) with the headers too', () => {
    const req: { path: string } = { path: '/v1/batches' };
    stampClientProtocol(req, 'anthropic');
    const res = new FakeRes();
    filter.catch(TIMED, hostFor(req, res));

    expect(res.headers).toEqual({ 'retry-after': '60', 'x-should-retry': 'true' });
    expect(res.body).toEqual({ type: 'error', error: { type: 'api_error', message: 'try later' } });
  });

  it('an error without headers sets none, and renders as before', () => {
    const res = new FakeRes();
    filter.catch(PLAIN, hostFor({ path: '/v1/chat/completions' }, res));

    expect(res.calls).toEqual(['status', 'json']);
    expect(res.headers).toEqual({});
    expect(res.statusCode).toBe(503);
  });

  it('after headers were sent, sets nothing and only ends the response', () => {
    const res = new FakeRes();
    res.headersSent = true;
    filter.catch(TIMED, hostFor({ path: '/v1/chat/completions' }, res));

    expect(res.calls).toEqual(['end']);
    expect(res.headers).toEqual({});
    expect(res.statusCode).toBeUndefined();
    expect(res.body).toBeUndefined();
  });

  it('keeps the headers of a ProxyError that passes through asProxyError (same instance)', () => {
    // The filter maps via `asProxyError`, which returns a ProxyError as-is, so a header set
    // where the error was raised survives to the wire (task 4.1; the unit asserting the
    // identity is in error-taxonomy-surface.spec.ts).
    const res = new FakeRes();
    filter.catch(TIMED, hostFor({ path: '/v1/messages' }, res));
    expect(res.headers['retry-after']).toBe('60');
  });

  it('delegates a non-/v1 path to Nest untouched: no header, no /v1 envelope', () => {
    const reply = jest.fn();
    const delegating = new ProxyExceptionFilter({
      isHeadersSent: () => false,
      reply,
      end: jest.fn(),
    } as never);
    const res = new FakeRes();
    const exception = new NotFoundException();
    delegating.catch(exception, hostFor({ path: '/api/agents' }, res));

    // Nest's own handler answered (through the adapter), and the filter wrote nothing itself.
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0]![2]).toBe(404);
    expect(res.calls).toEqual([]);
    expect(res.headers).toEqual({});
  });

  it('delegates a look-alike path (/v10) the same way — the /v1 plane is segment-scoped', () => {
    const reply = jest.fn();
    const delegating = new ProxyExceptionFilter({
      isHeadersSent: () => false,
      reply,
      end: jest.fn(),
    } as never);
    const res = new FakeRes();
    delegating.catch(new NotFoundException(), hostFor({ path: '/v10/x' }, res));
    expect(reply).toHaveBeenCalledTimes(1);
    expect(res.calls).toEqual([]);
    expect(res.headers).toEqual({});
  });
});
