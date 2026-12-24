// add-responses-endpoint, group 4: the control-plane seams of `POST /v1/responses` — the
// refusal mapping, the OpenAI envelope and Responses error frame, the path table, the
// keepalive/terminal detection, the trace and metric labels, and the bridge's narrowed type.
import { trace, type Span } from '@opentelemetry/api';
import {
  ProviderError,
  formatSseEvent,
  getAdapter,
  terminalErrorFrame,
} from '@polyrouter/data-plane';
import type { PersistencePort, Principal } from '@polyrouter/shared/server';
import { userPrincipal } from '@polyrouter/shared/server';
import type { Request, Response } from 'express';
import { bridgeProtocolOf, type BridgeProtocol } from '../bridge/bridge.types';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { otelRootMiddleware } from '../observability/root-span.middleware';
import {
  asProxyError,
  protocolForPath,
  proxyErrorFrame,
  renderProxyError,
  unsupportedParameter,
} from './proxy-errors';
import { ProxyService } from './proxy.service';
import { isTerminalFrame, keepaliveFrame } from './stream-keepalive';

const REFUSAL = 'previous_response_id is not supported: this endpoint is stateless';

describe('the Responses error surface', () => {
  it('renders the refusal as a 400 unsupported_parameter in the OpenAI envelope', () => {
    expect(renderProxyError(unsupportedParameter(REFUSAL), 'openai_responses')).toEqual({
      status: 400,
      body: {
        error: { message: REFUSAL, type: 'invalid_request_error', code: 'unsupported_parameter' },
      },
    });
  });

  it('frames an in-stream error as one flat `error` event with no [DONE]', () => {
    const err = asProxyError(new ProviderError('rate_limit', 'upstream text'));
    const frame = proxyErrorFrame('openai_responses', err);
    expect(frame).toBe(
      formatSseEvent('error', {
        type: 'error',
        code: 'rate_limited',
        message: 'upstream rate limited',
        param: null,
      }),
    );
    expect(frame).not.toContain('[DONE]');
  });

  it.each([
    ['/v1/responses', 'openai_responses'],
    ['/v1/responses/', 'openai_responses'],
    ['/V1/Responses', 'openai_responses'],
    ['/v1/responses/resp_x', 'openai_responses'],
    ['/v1/responses/resp_x/input_items', 'openai_responses'],
    ['/v1/responses/resp_x/cancel', 'openai_responses'],
    ['/responses', 'openai_responses'],
    ['/v1/responsesx', 'openai'],
    ['/v1/messages', 'anthropic'],
    ['/v1/chat/completions', 'openai'],
    ['/v1/models/responses', 'openai'],
  ])('reads the protocol of %s as %s', (path, protocol) => {
    expect(protocolForPath(path)).toBe(protocol);
  });
});

describe('Responses keepalive and terminal frames', () => {
  it('keeps the stream alive with a comment in both phases', () => {
    expect(keepaliveFrame('openai_responses', false)).toBe(': keep-alive\n\n');
    expect(keepaliveFrame('openai_responses', true)).toBe(': keep-alive\n\n');
  });

  it.each(['response.completed', 'response.incomplete', 'response.failed', 'error'])(
    'treats %s as terminal',
    (type) => {
      expect(isTerminalFrame('openai_responses', formatSseEvent(type, { type }))).toBe(true);
    },
  );

  it('recognizes the core terminal frame and the proxy error frame', () => {
    const core = terminalErrorFrame('openai_responses', 'x');
    expect(isTerminalFrame('openai_responses', core)).toBe(true);
    const own = proxyErrorFrame('openai_responses', unsupportedParameter(REFUSAL));
    expect(isTerminalFrame('openai_responses', own)).toBe(true);
  });

  it('is not ended by model text that spells a terminal event', () => {
    const delta = formatSseEvent('response.output_text.delta', {
      type: 'response.output_text.delta',
      delta: '\nevent: response.completed\n',
    });
    expect(isTerminalFrame('openai_responses', delta)).toBe(false);
  });
});

describe('resolvePlan and a refused body', () => {
  const principal: Principal = userPrincipal('owner-1');
  // The refusal is thrown before any collaborator is read, so a bare instance suffices.
  const resolvePlan = (body: unknown): Promise<unknown> => {
    const svc = Object.create(ProxyService.prototype) as unknown as {
      db: PersistencePort;
      resolvePlan(...args: unknown[]): Promise<unknown>;
    };
    return svc.resolvePlan(
      principal,
      'openai_responses',
      body,
      {},
      null,
      new AbortController().signal,
    );
  };

  it('names the refused field', async () => {
    await expect(
      resolvePlan({ model: 'auto', input: 'hi', previous_response_id: 'resp_secret' }),
    ).rejects.toMatchObject({ status: 400, code: 'unsupported_parameter', message: REFUSAL });
  });

  it('keeps the generic 400 for every other parse failure', async () => {
    await expect(resolvePlan({ model: 'auto' })).rejects.toMatchObject({
      status: 400,
      code: 'bad_request',
      publicMessage: 'invalid request body',
    });
    expect(() => getAdapter('openai_responses').requestIn({ model: 'auto' })).toThrow();
  });
});

describe('labels', () => {
  afterEach(() => jest.restoreAllMocks());

  it('labels the root span of /v1/responses openai_responses', () => {
    const startSpan = jest.fn<Span, [string, { attributes: Record<string, string> }]>(() =>
      trace.wrapSpanContext({ traceId: '0', spanId: '0', traceFlags: 0 }),
    );
    jest
      .spyOn(trace, 'getTracer')
      .mockReturnValue({ startSpan } as unknown as ReturnType<typeof trace.getTracer>);
    const req = { originalUrl: '/v1/responses?x=1', url: '/responses', method: 'POST' };
    otelRootMiddleware(
      req as unknown as Request,
      { once: jest.fn() } as unknown as Response,
      () => undefined,
    );
    expect(startSpan.mock.calls[0]![1].attributes['polyrouter.protocol']).toBe('openai_responses');
  });

  it('carries the protocol label through both request series', async () => {
    const metrics = new ProxyMetrics();
    metrics.recordRequest('openai_responses', 'explicit', 'success', 0.1);
    metrics.recordStreamCommit('openai_responses', 'explicit', 0.1);
    const text = await metrics.metricsText();
    expect(text).toContain(
      'polyrouter_requests_total{protocol="openai_responses",decision_layer="explicit",status="success"} 1',
    );
    expect(text).toContain(
      'polyrouter_stream_commit_seconds_count{protocol="openai_responses",decision_layer="explicit"} 1',
    );
  });
});

describe('the bridge does not serve Responses', () => {
  it('cannot be handed the protocol', () => {
    // Checked by the root typecheck: `openai_responses` is no `BridgeProtocol`.
    // @ts-expect-error add-responses-endpoint: the bridge declines this wire.
    const refused: BridgeProtocol = 'openai_responses';
    expect(bridgeProtocolOf(refused)).toBeNull();
    expect(bridgeProtocolOf('openai')).toBe('openai');
    expect(bridgeProtocolOf('anthropic')).toBe('anthropic');
  });
});
