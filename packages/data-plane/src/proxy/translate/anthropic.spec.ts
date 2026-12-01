import { anthropicAdapter, createAnthropicAdapter } from './anthropic';
import { SerializationError } from './adapter';
import { canonRequest, canonResponse } from './canon';
import type { NormalizedRequest } from './ir';
import plain from './golden/anthropic/plain.json';
import tools from './golden/anthropic/tools-multiturn.json';
import multimodal from './golden/anthropic/multimodal.json';
import automatic from './golden/anthropic/automatic-caching.json';

const a = anthropicAdapter;

function roundTripRequest(wire: unknown): void {
  const ir = a.requestIn(wire);
  const back = a.requestOut(ir);
  expect(a.requestIn(back)).toEqual(ir);
  expect(canonRequest('anthropic', back)).toEqual(canonRequest('anthropic', wire));
}

function roundTripResponse(wire: unknown): void {
  const ir = a.responseIn(wire);
  const back = a.responseOut(ir);
  expect(a.responseIn(back)).toEqual(ir);
  expect(canonResponse('anthropic', back)).toEqual(canonResponse('anthropic', wire));
}

describe('Anthropic adapter — request round-trip', () => {
  it('plain (top-level system + user)', () => roundTripRequest(plain.request));
  it('multi-turn parallel tools with error result + trailing text', () =>
    roundTripRequest(tools.request));
  it('multimodal base64 image', () => roundTripRequest(multimodal.request));
  it('automatic caching: a top-level cache_control (ttl 1h) beside a block marker', () =>
    roundTripRequest(automatic.request));

  it('automatic caching: the request-level marker is carried opaquely beside the block one', () => {
    const ir = a.requestIn(automatic.request);
    expect(ir.cacheControl).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(ir.system).toEqual([
      {
        type: 'text',
        text: 'You are a terse assistant. Answer only from the reference text.',
        cacheControl: { type: 'ephemeral' },
      },
    ]);
  });

  it('splits a tool-result user turn into per-result tool messages + trailing user text', () => {
    const ir = a.requestIn(tools.request);
    const roles = ir.messages.map((m) => m.role);
    // user, assistant(2 tool_use), tool, tool, user(trailing text), assistant
    expect(roles).toEqual(['user', 'assistant', 'tool', 'tool', 'user', 'assistant']);
    const trailing = ir.messages[4];
    expect(trailing?.content).toEqual([{ type: 'text', text: 'Now summarize both cities.' }]);
  });

  it('regroups tool results (results first) + trailing text into one user message', () => {
    const back = a.requestOut(a.requestIn(tools.request)) as {
      messages: { role: string; content: { type: string; is_error?: boolean }[] }[];
    };
    const grouped = back.messages[2];
    expect(grouped?.role).toBe('user');
    expect(grouped?.content.map((b) => b.type)).toEqual(['tool_result', 'tool_result', 'text']);
    expect(grouped?.content[1]?.is_error).toBe(true);
  });

  it('maps tool_choice any ⟷ required', () => {
    const ir = a.requestIn({ ...tools.request, tool_choice: { type: 'any' } });
    expect(ir.toolChoice).toBe('required');
    const back = a.requestOut(ir) as { tool_choice?: { type: string } };
    expect(back.tool_choice?.type).toBe('any');
  });
});

describe('Anthropic adapter — cache markers stay opaque (add-bridge-cache-policy)', () => {
  it('copies a marker it does not know verbatim, in the same position', () => {
    const marker = { type: 'persistent', ttl: '30m', scope: 'global' };
    const wire = {
      model: 'm',
      max_tokens: 8,
      cache_control: marker,
      tools: [{ name: 't', input_schema: { type: 'object' }, cache_control: marker }],
      system: [{ type: 'text', text: 's', cache_control: marker }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'a', cache_control: marker }] }],
    };
    expect(anthropicAdapter.requestOut(anthropicAdapter.requestIn(wire))).toStrictEqual(wire);
  });
});

describe('Anthropic adapter — an OpenAI cache key (add-bridge-cache-policy)', () => {
  it('is dropped, a documented crossing loss', () => {
    const ir = anthropicAdapter.requestIn(plain.request);
    expect(JSON.stringify(anthropicAdapter.requestOut({ ...ir, promptCacheKey: 'pck_abc' }))).toBe(
      JSON.stringify(anthropicAdapter.requestOut(ir)),
    );
  });
});

describe('Anthropic adapter — response round-trip', () => {
  it('plain response with cache tokens', () => roundTripResponse(plain.response));
  it('tool-use response', () => roundTripResponse(tools.response));
  it('response usage with a cache_creation TTL split', () => roundTripResponse(automatic.response));

  it('usage carries the 1-hour part as a subset of the write count', () => {
    expect(a.responseIn(automatic.response).usage).toEqual({
      inputTokens: 2048,
      outputTokens: 503,
      cacheReadTokens: 1800,
      cacheWriteTokens: 248,
      cacheWrite1hTokens: 100,
    });
  });

  it('usage carries cache read and write components', () => {
    const ir = a.responseIn(plain.response);
    expect(ir.usage).toEqual({
      inputTokens: 20,
      outputTokens: 5,
      cacheReadTokens: 80,
      cacheWriteTokens: 10,
    });
  });
});

describe('Anthropic adapter — max_tokens resolution', () => {
  const irNoMax: NormalizedRequest = {
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    params: {},
  };

  it('resolves from a configured default when the IR omits it', () => {
    const withDefault = createAnthropicAdapter({}, { defaultMaxOutputTokens: 4096 });
    expect((withDefault.requestOut(irNoMax) as { max_tokens: number }).max_tokens).toBe(4096);
  });

  it('throws a structured error when neither IR value nor default exists', () => {
    expect(() => a.requestOut(irNoMax)).toThrow(SerializationError);
  });
});
