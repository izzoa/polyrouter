import { openaiAdapter } from './openai';
import { anthropicAdapter } from './anthropic';
import { canonRequest, canonResponse } from './canon';
import type { NormalizedResponse, ToolUseBlock } from './ir';
import plain from './golden/openai/plain.json';
import tools from './golden/openai/tools-multiturn.json';
import multimodal from './golden/openai/multimodal.json';
import malformed from './golden/openai/malformed-tool.json';
import cacheWrite from './golden/openai/cache-write.json';
import midSystem from './golden/openai/mid-conversation-system.json';

const a = openaiAdapter;

function roundTripRequest(wire: unknown): void {
  const ir = a.requestIn(wire);
  const back = a.requestOut(ir);
  // IR-level: no information the IR models is lost across the wire.
  expect(a.requestIn(back)).toEqual(ir);
  // wire-level: canonical equivalence (content/arg/spelling encodings aside).
  expect(canonRequest('openai', back)).toEqual(canonRequest('openai', wire));
}

function roundTripResponse(wire: unknown): void {
  const ir = a.responseIn(wire);
  const back = a.responseOut(ir);
  expect(a.responseIn(back)).toEqual(ir);
  expect(canonResponse('openai', back)).toEqual(canonResponse('openai', wire));
}

describe('OpenAI adapter — request round-trip', () => {
  it('plain (system + user)', () => roundTripRequest(plain.request));
  it('multi-turn parallel tools + trailing user text', () => roundTripRequest(tools.request));
  it('multimodal data-URL image with detail', () => roundTripRequest(multimodal.request));
  it('remote image URL preserved', () => roundTripRequest(multimodal.remoteImageRequest));

  it('extracts the system message into the IR system field', () => {
    const ir = a.requestIn(plain.request);
    expect(ir.system).toEqual([{ type: 'text', text: 'You are a terse assistant.' }]);
    expect(ir.messages.some((m) => m.role === 'assistant' || m.role === 'user')).toBe(true);
    expect(ir.messages.find((m) => (m.role as string) === 'system')).toBeUndefined();
  });

  it('preserves tool_choice and parallel control', () => {
    const ir = a.requestIn(tools.request);
    expect(ir.toolChoice).toBe('auto');
    expect(ir.allowParallelTools).toBe(true);
  });

  it('carries parsed tool input as an object (not a string)', () => {
    const ir = a.requestIn(tools.request);
    const assistant = ir.messages.find((m) => m.role === 'assistant');
    const toolUse = assistant?.content.find((b) => b.type === 'tool_use') as
      ToolUseBlock | undefined;
    expect(toolUse && 'input' in toolUse ? toolUse.input : null).toEqual({ city: 'SF' });
  });

  it('detail survives an OpenAI same-protocol round-trip', () => {
    const back = a.requestOut(a.requestIn(multimodal.request)) as {
      messages: { content: { type: string; image_url?: { detail?: string } }[] }[];
    };
    const img = back.messages[0]?.content.find((p) => p.type === 'image_url');
    expect(img?.image_url?.detail).toBe('high');
  });

  it('remote image URL is carried as a url block, not fetched', () => {
    const ir = a.requestIn(multimodal.remoteImageRequest);
    const img = ir.messages[0]?.content.find((b) => b.type === 'image');
    expect(img && 'url' in img ? img.url : null).toBe('https://example.com/cat.png');
  });
});

describe('OpenAI adapter — response round-trip', () => {
  it('plain response with cache tokens', () => roundTripResponse(plain.response));
  it('tool-call response', () => roundTripResponse(tools.response));
  it('response usage with prompt_tokens_details.cache_write_tokens', () =>
    roundTripResponse(cacheWrite.response));

  it('finish_reason tool_calls → tool_use with raw preserved', () => {
    const ir = a.responseIn(tools.response);
    expect(ir.stopReason).toBe('tool_use');
    expect(ir.rawStopReason).toBe('tool_calls');
  });

  it('usage uses uncached components', () => {
    const ir: NormalizedResponse = a.responseIn(plain.response);
    expect(ir.usage).toEqual({ inputTokens: 20, outputTokens: 5, cacheReadTokens: 80 });
  });

  it('usage subtracts cached AND written tokens from the prompt and keeps both counts', () => {
    const ir: NormalizedResponse = a.responseIn(cacheWrite.response);
    expect(ir.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 5,
      cacheReadTokens: 4000,
      cacheWriteTokens: 7000,
    });
  });
});

describe('OpenAI adapter — prompt_cache_key is emit-only (add-bridge-cache-policy)', () => {
  it('serializes the key a normalized request carries', () => {
    const ir = { ...a.requestIn(plain.request), promptCacheKey: 'pck_0123456789abcdef' };
    expect(a.requestOut(ir)).toStrictEqual({
      ...(a.requestOut(a.requestIn(plain.request)) as object),
      prompt_cache_key: 'pck_0123456789abcdef',
    });
  });

  it("never reads a client's own key, and re-serializes as if none had been sent", () => {
    const ir = a.requestIn({ ...plain.request, prompt_cache_key: 'client-chosen' });
    expect('promptCacheKey' in ir).toBe(false);
    expect(ir).toStrictEqual(a.requestIn(plain.request));
    expect(JSON.stringify(a.requestOut(ir))).toBe(
      JSON.stringify(a.requestOut(a.requestIn(plain.request))),
    );
  });
});

describe('OpenAI adapter — malformed tool JSON', () => {
  it('is represented as inputParseError, never thrown, and re-emits raw', () => {
    const ir = a.responseIn(malformed.response);
    const block = ir.content.find((b) => b.type === 'tool_use') as ToolUseBlock;
    expect('inputParseError' in block && block.inputParseError).toBe(true);
    expect('inputRaw' in block ? block.inputRaw : null).toBe('{ "city": ');
    const back = a.responseOut(ir) as {
      choices: { message: { tool_calls?: { function: { arguments: string } }[] } }[];
    };
    expect(back.choices[0]?.message.tool_calls?.[0]?.function.arguments).toBe('{ "city": ');
  });
});

describe('OpenAI adapter — created serialization policy', () => {
  it('uses IR created when present, else context, else 0 — never the clock', () => {
    const irNoCreated: NormalizedResponse = {
      id: 'x',
      model: 'gpt-4o',
      content: [{ type: 'text', text: 'hi' }],
      stopReason: 'stop',
    };
    expect((a.responseOut(irNoCreated) as { created: number }).created).toBe(0);
    expect(
      (a.responseOut(irNoCreated, { created: 1700000000 }) as { created: number }).created,
    ).toBe(1700000000);
  });
});

// ---------- BR-8: a system message inside an Anthropic conversation, served by OpenAI Chat ----------

describe('OpenAI adapter — requestOut of a system entry from an Anthropic client (BR-8)', () => {
  type OutMessage = { role: string; content: unknown };
  const marker = { type: 'ephemeral' };
  const antWire = (messages: unknown[]): unknown => ({
    model: 'claude-sonnet-4-5',
    max_tokens: 64,
    messages,
  });
  const outMessages = (wire: unknown): OutMessage[] =>
    (a.requestOut(anthropicAdapter.requestIn(wire)) as { messages: OutMessage[] }).messages;

  it('a system entry in the middle stays a system message in that position, marker dropped', () => {
    const messages = outMessages(
      antWire([
        { role: 'user', content: 'first' },
        {
          role: 'system',
          content: [{ type: 'text', text: 'remember the date', cache_control: marker }],
        },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'second' },
      ]),
    );
    expect(messages.map((m) => m.role)).toEqual(['user', 'system', 'assistant', 'user']);
    expect(messages[1]?.content).toBe('remember the date');
    expect(JSON.stringify(messages)).not.toContain('cache_control');
    expect(JSON.stringify(messages)).not.toContain('ephemeral');
  });

  it('no user message stands in for it', () => {
    const messages = outMessages(
      antWire([
        { role: 'user', content: 'hi' },
        { role: 'system', content: [{ type: 'text', text: 'ctx', cache_control: marker }] },
      ]),
    );
    expect(messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'ctx' },
    ]);
    expect(messages.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('several text blocks stay a parts array (nothing is fused) and an image block is not carried', () => {
    const messages = outMessages(
      antWire([
        { role: 'user', content: 'hi' },
        {
          role: 'system',
          content: [
            { type: 'text', text: 'one' },
            { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } },
            { type: 'text', text: 'two' },
          ],
        },
      ]),
    );
    expect(messages[1]).toEqual({
      role: 'system',
      content: [
        { type: 'text', text: 'one' },
        { type: 'text', text: 'two' },
      ],
    });
  });

  it('an entry with no text block (image-only, tool-only) is omitted and nothing is fabricated', () => {
    for (const content of [
      [{ type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } }],
      [{ type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a' } }],
    ]) {
      const messages = outMessages(
        antWire([
          { role: 'user', content: 'hi' },
          { role: 'system', content },
          { role: 'assistant', content: 'ok' },
        ]),
      );
      expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    }
  });

  it('the OpenAI requestIn is unchanged: a system or developer message is still hoisted', () => {
    const ir = a.requestIn({
      model: 'gpt-4o',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'system', content: 'late' },
        { role: 'developer', content: 'later' },
      ],
    });
    expect(ir.messages.map((m) => m.role)).toEqual(['user']);
    expect(ir.system).toEqual([
      { type: 'text', text: 'late' },
      { type: 'text', text: 'later' },
    ]);
  });
});

// BR-8, design D18 T-F5: an OpenAI client's `system` and `developer` messages are merged into
// the top-level system prompt wherever they sit, so its position is NOT preserved, while an
// Anthropic client's mid-conversation system message keeps its place (anthropic.spec.ts). The
// fixture is committed as `{ request, normalized }` like `tool-schema-nulls`, because the
// translator deliberately changes the request on the way in: `normalized` is the same
// conversation with those messages already at the top, and `canon` is not taught to hide it.
describe('OpenAI adapter — the mid-conversation system golden (BR-8)', () => {
  const { request, normalized } = midSystem;

  it('the raw request really carries a non-leading system and a developer message', () => {
    const roles = request.messages.map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'system', 'developer', 'user']);
    expect(normalized.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });

  it('In(request) equals In(normalized), and Out(In(request)) is the normalized wire', () => {
    expect(a.requestIn(request)).toEqual(a.requestIn(normalized));
    expect(canonRequest('openai', a.requestOut(a.requestIn(request)))).toEqual(
      canonRequest('openai', normalized),
    );
  });

  it('both late messages join the top-level system in order, and no message stands for either', () => {
    const ir = a.requestIn(request);
    expect(ir.system).toEqual([
      { type: 'text', text: 'You are a terse assistant.' },
      { type: 'text', text: 'Reminder: answer in one word.' },
      { type: 'text', text: 'Never use markdown.' },
    ]);
    expect(ir.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  it('the normalized wire is a fixed point of the ordinary round trip', () => {
    roundTripRequest(normalized);
  });
});

describe('OpenAI adapter — OpenRouter-style reasoning object (add-reasoning-effort-mapping)', () => {
  const msg = [{ role: 'user', content: 'hi' }];
  const withWire = (extra: Record<string, unknown>) =>
    a.requestIn({ model: 'gpt', messages: msg, ...extra });

  it('reads only the string effort of reasoning as the OpenAI-tagged effort', () => {
    const ir = withWire({ reasoning: { effort: 'low', max_tokens: 2000, exclude: true } });
    expect(ir.reasoning).toEqual({ protocol: 'openai', effort: 'low' });
    const out = a.requestOut(ir) as Record<string, unknown>;
    expect(out.reasoning_effort).toBe('low');
    expect(out.reasoning).toBeUndefined();
  });

  it('lets reasoning_effort win when both are present', () => {
    const ir = withWire({ reasoning_effort: 'high', reasoning: { effort: 'low' } });
    expect(ir.reasoning).toEqual({ protocol: 'openai', effort: 'high' });
  });

  it.each([
    ['a non-string effort', { reasoning: { effort: 3 } }],
    ['an empty effort', { reasoning: { effort: '' } }],
    ['no effort key', { reasoning: { max_tokens: 100 } }],
    ['a null reasoning', { reasoning: null }],
    ['an array reasoning', { reasoning: ['low'] }],
  ])('reads nothing from %s', (_n, extra) => {
    expect(withWire(extra).reasoning).toBeUndefined();
  });

  it('is identical to before for a request using only reasoning_effort', () => {
    const ir = withWire({ reasoning_effort: 'medium' });
    expect(ir.reasoning).toEqual({ protocol: 'openai', effort: 'medium' });
  });
});

// add-reasoning-effort-mapping: an unusable `reasoning_effort` is no effort at all.
describe('OpenAI adapter — an unusable reasoning_effort', () => {
  const base = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };

  it.each([null, '', { effort: 'high' }, ['high']])(
    'is neither sent on nor allowed to shadow the reasoning object (%j)',
    (bad) => {
      const alone = openaiAdapter.requestIn({ ...base, reasoning_effort: bad });
      expect(alone.reasoning).toBeUndefined();
      expect(openaiAdapter.requestOut(alone)).not.toHaveProperty('reasoning_effort');
      const both = openaiAdapter.requestIn({
        ...base,
        reasoning_effort: bad,
        reasoning: { effort: 'low' },
      });
      expect(both.reasoning).toEqual({ protocol: 'openai', effort: 'low' });
    },
  );
});
