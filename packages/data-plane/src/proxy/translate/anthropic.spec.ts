import { anthropicAdapter, createAnthropicAdapter } from './anthropic';
import { openaiAdapter } from './openai';
import { createResponsesAdapter } from './responses';
import { SerializationError } from './adapter';
import { canonRequest, canonResponse } from './canon';
import type { NormalizedRequest } from './ir';
import plain from './golden/anthropic/plain.json';
import tools from './golden/anthropic/tools-multiturn.json';
import multimodal from './golden/anthropic/multimodal.json';
import automatic from './golden/anthropic/automatic-caching.json';
import systemRole from './golden/anthropic/system-role.json';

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

// ---------- BR-8: a system message inside the conversation ----------
//
// Claude Code sends a `role: "system"` entry in `messages` (its third cache marker sits on
// it). The IR carries it as a message with role `system`, in its place, with its text and
// marker; Anthropic's mid-conversation system message takes no beta header.

const marker = { type: 'ephemeral' };

function sysWire(messages: unknown[], extra: Record<string, unknown> = {}): unknown {
  return { model: 'claude-sonnet-4-5', max_tokens: 64, messages, ...extra };
}

describe('Anthropic adapter — requestIn carries a system message inside the conversation (BR-8)', () => {
  it('a system entry with string content becomes an IR message with role system, in place', () => {
    const ir = a.requestIn(
      sysWire([
        { role: 'user', content: 'first' },
        { role: 'system', content: 'remember the date' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'second' },
      ]),
    );
    expect(ir.messages.map((m) => m.role)).toEqual(['user', 'system', 'assistant', 'user']);
    expect(ir.messages[1]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'remember the date' }],
    });
  });

  it('a system entry with a block array keeps its text blocks and their cache markers', () => {
    const ir = a.requestIn(
      sysWire([
        { role: 'user', content: 'hi' },
        {
          role: 'system',
          content: [
            { type: 'text', text: 'one' },
            { type: 'text', text: 'two', cache_control: marker },
          ],
        },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      ]),
    );
    expect(ir.messages.map((m) => m.role)).toEqual(['user', 'system', 'assistant']);
    expect(ir.messages[1]?.content).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two', cacheControl: marker },
    ]);
  });

  it('the Claude Code shape: a user turn, then a trailing system entry with one marked block', () => {
    const ir = a.requestIn(
      sysWire([
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'system', content: [{ type: 'text', text: 'ctx', cache_control: marker }] },
      ]),
    );
    expect(ir.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'system', content: [{ type: 'text', text: 'ctx', cacheControl: marker }] },
    ]);
  });

  it('the top-level system prompt still lands in NormalizedRequest.system, not among the messages', () => {
    const ir = a.requestIn(
      sysWire(
        [
          { role: 'user', content: 'hi' },
          { role: 'system', content: 'reminder' },
        ],
        { system: [{ type: 'text', text: 'You are terse.', cache_control: marker }] },
      ),
    );
    expect(ir.system).toEqual([{ type: 'text', text: 'You are terse.', cacheControl: marker }]);
    expect(ir.messages.map((m) => m.role)).toEqual(['user', 'system']);
    expect(JSON.stringify(ir.messages)).not.toContain('You are terse.');
  });

  it('a system entry after a tool result keeps its place after the split tool message', () => {
    const ir = a.requestIn(
      sysWire([
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a' } }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] },
        { role: 'system', content: [{ type: 'text', text: 'ctx', cache_control: marker }] },
      ]),
    );
    expect(ir.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'system']);
  });
});

describe('Anthropic adapter — the system-role golden (BR-8)', () => {
  // `system-role.json` is committed as `{ request }`, hand-authored to the documented wire: a
  // two-block top-level `system`, then user, a system entry with string content, assistant,
  // user and a trailing system entry whose text block carries `cache_control`.
  const wire = systemRole.request;

  it('round-trips canonically and is a fixed point of requestIn(requestOut(requestIn(x)))', () => {
    expect(canonRequest('anthropic', a.requestOut(a.requestIn(wire)))).toEqual(
      canonRequest('anthropic', wire),
    );
    expect(a.requestIn(a.requestOut(a.requestIn(wire)))).toEqual(a.requestIn(wire));
  });

  it('keeps the top prompt out of the messages and every system entry in its place', () => {
    const ir = a.requestIn(wire);
    expect(ir.system).toHaveLength(2);
    expect(ir.messages.map((m) => m.role)).toEqual([
      'user',
      'system',
      'assistant',
      'user',
      'system',
    ]);
    const out = a.requestOut(ir) as { messages: { role: string }[] };
    expect(out.messages.map((m) => m.role)).toEqual([
      'user',
      'system',
      'assistant',
      'user',
      'system',
    ]);
  });

  it('carries the trailing entry marker on the same block, and no other marker', () => {
    const out = a.requestOut(a.requestIn(wire)) as {
      messages: { content: { cache_control?: unknown }[] }[];
    };
    expect(out.messages.at(-1)?.content).toEqual([
      {
        type: 'text',
        text: 'Reminder: the working tree is clean.',
        cache_control: { type: 'ephemeral' },
      },
    ]);
    expect(JSON.stringify(out).match(/cache_control/g)).toHaveLength(1);
  });
});

describe('Anthropic adapter — an entry the IR cannot carry is skipped (BR-8)', () => {
  const user = { role: 'user', content: 'hi' };
  const after = { role: 'assistant', content: 'ok' };

  function irRolesFor(entry: unknown): string[] {
    return a.requestIn(sysWire([user, entry, after])).messages.map((m) => m.role);
  }

  it('an empty string entry is absent from the IR and the other entries keep their order', () => {
    expect(irRolesFor({ role: 'system', content: '' })).toEqual(['user', 'assistant']);
  });

  it('an empty block array is absent from the IR', () => {
    expect(irRolesFor({ role: 'system', content: [] })).toEqual(['user', 'assistant']);
  });

  it('an entry holding only a tool_addition block is absent from the IR', () => {
    const entry = { role: 'system', content: [{ type: 'tool_addition', tool_name: 'Read' }] };
    expect(irRolesFor(entry)).toEqual(['user', 'assistant']);
  });

  it('an effort-only entry (a message-level output_config, no content) is absent from the IR', () => {
    const entry = { role: 'system', content: [], output_config: { effort: 'low' } };
    expect(irRolesFor(entry)).toEqual(['user', 'assistant']);
  });

  it('a skipped entry is on no wire, and no outbound message has empty content', () => {
    for (const entry of [
      { role: 'system', content: '' },
      { role: 'system', content: [] },
      { role: 'system', content: [{ type: 'tool_addition', tool_name: 'Read' }] },
      { role: 'system', content: [], output_config: { effort: 'low' } },
    ]) {
      const out = a.requestOut(a.requestIn(sysWire([user, entry, after]))) as {
        messages: { role: string; content: unknown[] }[];
      };
      expect(out.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
      expect(out.messages.every((m) => m.content.length > 0)).toBe(true);
    }
  });
});

describe('Anthropic adapter — constructs on a system entry that polyrouter does not forward (BR-8)', () => {
  const reaches = (wire: unknown, needle: string): boolean => {
    const ir = a.requestIn(wire);
    return (
      JSON.stringify(a.requestOut(ir)).includes(needle) ||
      JSON.stringify(openaiAdapter.requestOut(ir)).includes(needle) ||
      JSON.stringify(createResponsesAdapter().requestOut(ir)).includes(needle)
    );
  };

  const withText = (entry: Record<string, unknown>): unknown =>
    sysWire([
      { role: 'user', content: 'hi' },
      { role: 'system', content: [{ type: 'text', text: 'keep me' }], ...entry },
    ]);

  it('documented drop: a turn-scoped clear_at is not forwarded, the text is carried', () => {
    const wire = withText({ clear_at: 'next_user_message' });
    expect(a.requestIn(wire).messages[1]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'keep me' }],
    });
    expect(reaches(wire, 'clear_at')).toBe(false);
    expect(reaches(wire, 'next_user_message')).toBe(false);
    expect(reaches(wire, 'keep me')).toBe(true);
  });

  it('documented drop: a message-level output_config is not forwarded, the text is carried', () => {
    const wire = withText({ output_config: { effort: 'high' } });
    expect(a.requestIn(wire).messages[1]?.content).toEqual([{ type: 'text', text: 'keep me' }]);
    expect(reaches(wire, 'output_config')).toBe(false);
    expect(reaches(wire, 'effort')).toBe(false);
    expect(reaches(wire, 'keep me')).toBe(true);
  });

  it('documented drop: a tool_addition block beside text is not forwarded, the text is carried', () => {
    const wire = sysWire([
      { role: 'user', content: 'hi' },
      {
        role: 'system',
        content: [
          { type: 'tool_addition', tool_name: 'Read' },
          { type: 'text', text: 'keep me' },
        ],
      },
    ]);
    expect(a.requestIn(wire).messages[1]?.content).toEqual([{ type: 'text', text: 'keep me' }]);
    expect(reaches(wire, 'tool_addition')).toBe(false);
    expect(reaches(wire, 'keep me')).toBe(true);
  });

  it('documented drop: a tool_removal block beside text is not forwarded, the text is carried', () => {
    const wire = sysWire([
      { role: 'user', content: 'hi' },
      {
        role: 'system',
        content: [
          { type: 'text', text: 'keep me' },
          { type: 'tool_removal', tool_name: 'Read' },
        ],
      },
    ]);
    expect(a.requestIn(wire).messages[1]?.content).toEqual([{ type: 'text', text: 'keep me' }]);
    expect(reaches(wire, 'tool_removal')).toBe(false);
    expect(reaches(wire, 'keep me')).toBe(true);
  });
});

describe('Anthropic adapter — an unknown role is refused, not re-roled to assistant (BR-8)', () => {
  for (const role of ['developer', 'tool', 'function', '']) {
    it(`role ${JSON.stringify(role)} throws a SerializationError`, () => {
      const wire = sysWire([
        { role: 'user', content: 'hi' },
        { role, content: 'x' },
      ]);
      expect(() => a.requestIn(wire)).toThrow(SerializationError);
    });
  }

  it('a message with no role is refused', () => {
    expect(() => a.requestIn(sysWire([{ content: 'x' }]))).toThrow(SerializationError);
  });

  it('the refusal does not echo the role it rejected', () => {
    try {
      a.requestIn(sysWire([{ role: 'sk-secret-looking-role', content: 'x' }]));
      throw new Error('expected a refusal');
    } catch (e) {
      expect(e).toBeInstanceOf(SerializationError);
      expect((e as Error).message).not.toContain('sk-secret-looking-role');
    }
  });

  it('user and assistant (string and block content) are still accepted', () => {
    expect(() =>
      a.requestIn(
        sysWire([
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        ]),
      ),
    ).not.toThrow();
  });
});

describe('Anthropic adapter — requestOut serializes a system entry natively (BR-8)', () => {
  type OutMessage = { role: string; content: { type: string; text?: string }[] };
  const out = (ir: NormalizedRequest): OutMessage[] =>
    (a.requestOut(ir) as { messages: OutMessage[] }).messages;

  const base = { model: 'claude-sonnet-4-5', params: { maxOutputTokens: 64 } } as const;

  const trailing: NormalizedRequest = {
    ...base,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'system', content: [{ type: 'text', text: 'ctx', cacheControl: marker }] },
    ],
  };
  const middle: NormalizedRequest = {
    ...base,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'system', content: [{ type: 'text', text: 'remember the date' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
    ],
  };
  const afterToolResult: NormalizedRequest = {
    ...base,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a' } }],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool_result', toolUseId: 't1', content: [{ type: 'text', text: 'done' }] },
        ],
      },
      { role: 'system', content: [{ type: 'text', text: 'ctx', cacheControl: marker }] },
    ],
  };

  it('a trailing system entry (the P-K1 shape) stays last as role system, text and marker intact', () => {
    const messages = out(trailing);
    expect(messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'system', content: [{ type: 'text', text: 'ctx', cache_control: marker }] },
    ]);
    expect(messages.some((m) => m.role === 'assistant')).toBe(false);
    expect(messages.at(-1)?.role).toBe('system');
  });

  it('user, system (string content), assistant, user keeps four entries in that order', () => {
    // From the wire: the system entry arrives as a plain string, leaves as ONE text block.
    const ir = a.requestIn(
      sysWire([
        { role: 'user', content: 'first' },
        { role: 'system', content: 'remember the date' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'second' },
      ]),
    );
    const messages = out(ir);
    expect(messages.map((m) => m.role)).toEqual(['user', 'system', 'assistant', 'user']);
    expect(messages[1]?.content).toEqual([{ type: 'text', text: 'remember the date' }]);
    expect(out(middle).map((m) => m.role)).toEqual(['user', 'system', 'assistant', 'user']);
  });

  it('assistant(tool_use), user(tool_result), system stays three entries, the result grouped', () => {
    const messages = out(afterToolResult);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'system']);
    expect(messages[2]?.content.map((b) => b.type)).toEqual(['tool_result']);
    // nothing sits between the tool call and its result
    expect(messages[1]?.content.map((b) => b.type)).toEqual(['tool_use']);
    expect(messages[3]?.content).toEqual([{ type: 'text', text: 'ctx', cache_control: marker }]);
  });

  it('a tool result, then a system entry, then a user turn keeps the user turn apart', () => {
    const messages = out({
      ...base,
      messages: [
        ...afterToolResult.messages,
        { role: 'user', content: [{ type: 'text', text: 'next' }] },
      ],
    });
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'system', 'user']);
  });

  it('requestIn(requestOut(ir)) is a fixed point for each shape', () => {
    for (const ir of [trailing, middle, afterToolResult]) {
      expect(a.requestIn(a.requestOut(ir))).toEqual(ir);
    }
  });

  it('no outbound message has empty content: an IR system entry with no blocks is skipped', () => {
    const messages = out({
      ...base,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'system', content: [] },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      ],
    });
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    for (const ir of [trailing, middle, afterToolResult]) {
      expect(out(ir).every((m) => m.content.length > 0)).toBe(true);
    }
  });

  it('a role the IR does not define is refused on the way out, never emitted as assistant', () => {
    const ir = {
      ...base,
      messages: [{ role: 'developer', content: [{ type: 'text', text: 'x' }] }],
    } as unknown as NormalizedRequest;
    expect(() => a.requestOut(ir)).toThrow(SerializationError);
  });
});
