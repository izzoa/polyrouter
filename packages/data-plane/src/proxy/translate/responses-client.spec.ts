// add-responses-endpoint — the client-facing halves of the Responses wire: request in,
// refusals, response object, event stream, and every protocol dispatch site.
import { runBuffered, replayBufferedStream } from '../core';
import { terminalErrorFrame } from '../stream-error';
import type { ProviderAdapter } from '../../providers';
import { UnsupportedRequestError, SerializationError } from './adapter';
import type { UnsupportedRequestField } from './adapter';
import { canonRequest, canonResponse } from './canon';
import type {
  NormalizedResponse,
  NormalizedStopReason,
  NormalizedStreamEvent,
  ToolUseBlock,
} from './ir';
import { createResponsesAdapter } from './responses';
import { collect, fromChunks } from './stream';
import { createAdapter, getAdapter, openaiAdapter } from './index';

const adapter = createResponsesAdapter();
const read = (body: Record<string, unknown>): ReturnType<typeof adapter.requestIn> =>
  adapter.requestIn({ model: 'm', input: 'hi', ...body });

type Frame = { event: string; data: Record<string, unknown> };

function parseFrames(frames: readonly string[]): Frame[] {
  return frames.map((f) => {
    const [eventLine, dataLine] = f.split('\n');
    return {
      event: eventLine!.slice('event: '.length),
      data: JSON.parse(dataLine!.slice('data: '.length)) as Record<string, unknown>,
    };
  });
}

async function* from(events: readonly NormalizedStreamEvent[]) {
  for (const e of events) yield await Promise.resolve(e);
}

async function serialize(events: readonly NormalizedStreamEvent[]): Promise<Frame[]> {
  return parseFrames(await collect(adapter.streamSerialize(from(events), { created: 7 })));
}

const START: NormalizedStreamEvent = {
  type: 'message_start',
  id: 'r1',
  model: 'm',
  role: 'assistant',
};
const stopped = (stopReason: NormalizedStopReason): NormalizedStreamEvent[] => [
  { type: 'message_delta', stopReason },
  { type: 'message_stop' },
];
const call = (id: string, args: string): ToolUseBlock => ({
  type: 'tool_use',
  id,
  name: 'f',
  input: JSON.parse(args) as Record<string, unknown>,
});

describe('requestIn', () => {
  it('reads a string input and instructions as one user turn and a system prompt', () => {
    const ir = adapter.requestIn({ model: 'm', instructions: 'Be terse.', input: 'Hi' });
    expect(ir.system).toEqual([{ type: 'text', text: 'Be terse.' }]);
    expect(ir.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]);
    expect(ir.model).toBe('m');
  });

  it('reads an item with a role and no type as a message', () => {
    expect(read({ input: [{ role: 'user', content: 'Hi' }] }).messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
    ]);
  });

  it('keeps parallel calls in one assistant message and one tool message per output', () => {
    const ir = read({
      input: [
        { role: 'user', content: 'q' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
        { type: 'reasoning', summary: [] },
        { type: 'function_call', id: 'x', status: 'y', call_id: 'a', name: 'f', arguments: '{}' },
        { type: 'function_call', call_id: 'b', name: 'f', arguments: '{oops' },
        { type: 'function_call_output', call_id: 'a', output: '1' },
        { type: 'function_call_output', call_id: 'b', output: [{ type: 'input_text', text: '2' }] },
      ],
    });
    expect(ir.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
    expect(ir.messages[1]!.content).toEqual([
      { type: 'text', text: 'ok' },
      { type: 'tool_use', id: 'a', name: 'f', input: {} },
      { type: 'tool_use', id: 'b', name: 'f', inputRaw: '{oops', inputParseError: true },
    ]);
    expect(ir.messages[3]!.content).toEqual([
      { type: 'tool_result', toolUseId: 'b', content: [{ type: 'text', text: '2' }] },
    ]);
  });

  it('opens an assistant message for a call that follows no assistant turn', () => {
    const ir = read({
      input: [
        { role: 'user', content: 'q' },
        { type: 'function_call', call_id: 'a', name: 'f', arguments: '{}' },
      ],
    });
    expect(ir.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('joins assistant text that follows a call to the same turn', () => {
    const ir = read({
      input: [
        { type: 'function_call', call_id: 'a', name: 'f', arguments: '{}' },
        { role: 'assistant', content: 'and' },
        { type: 'function_call_output', call_id: 'a', output: '1' },
      ],
    });
    expect(ir.messages.map((m) => m.role)).toEqual(['assistant', 'tool']);
  });

  it('hoists system and developer messages after the instructions, in order', () => {
    const ir = read({
      instructions: 'one',
      input: [
        { role: 'developer', content: 'two' },
        { role: 'user', content: 'q' },
        { role: 'system', content: 'three' },
      ],
    });
    expect(ir.system?.map((b) => (b.type === 'text' ? b.text : ''))).toEqual([
      'one',
      'two',
      'three',
    ]);
    expect(ir.messages).toHaveLength(1);
  });

  it('carries images as URL or base64 blocks', () => {
    const ir = read({
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_image', image_url: 'https://x.test/a.png', detail: 'low' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'original' },
          ],
        },
      ],
    });
    expect(ir.messages[0]!.content).toEqual([
      { type: 'image', url: 'https://x.test/a.png', detail: 'low' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    ]);
  });

  it('maps tools, the tool choice, parallel calls and the limits', () => {
    const ir = read({
      tools: [{ type: 'function', name: 'f', strict: true, parameters: { type: 'object' } }],
      tool_choice: { type: 'function', name: 'f' },
      parallel_tool_calls: false,
      max_output_tokens: 99,
      temperature: 0.2,
      top_p: 0.9,
      stream: true,
    });
    expect(ir.tools).toEqual([{ name: 'f', parameters: { type: 'object' } }]);
    expect(ir.toolChoice).toEqual({ toolName: 'f' });
    expect(ir.allowParallelTools).toBe(false);
    expect(ir.params).toEqual({ maxOutputTokens: 99, temperature: 0.2, topP: 0.9 });
    expect(ir.stream).toBe(true);
    for (const choice of ['auto', 'none', 'required']) {
      expect(read({ tool_choice: choice }).toolChoice).toBe(choice);
    }
  });

  it('applies the tool-schema null-keyword rule', () => {
    const ir = read({
      tools: [
        { type: 'function', name: 'f', parameters: { type: 'object', required: null } },
        { type: 'function', name: 'g', parameters: null },
      ],
    });
    expect(ir.tools?.map((t) => t.parameters)).toEqual([{ type: 'object' }, {}]);
  });

  it('tags a string effort as the OpenAI control and nothing otherwise', () => {
    expect(read({ reasoning: { effort: 'high', summary: 'auto' } }).reasoning).toEqual({
      protocol: 'openai',
      effort: 'high',
    });
    for (const reasoning of [{ effort: null }, { effort: '' }, {}, null]) {
      expect(read({ reasoning }).reasoning).toBeUndefined();
    }
  });

  it('answers a body that is not the wire shape with a plain serialization error', () => {
    for (const body of [
      null,
      { model: 'm' },
      { model: 'm', input: 4 },
      { model: 'm', input: ['x'] },
      { model: 'm', input: [{ role: 'robot', content: 'x' }] },
      { model: 'm', input: [{ type: 'function_call_output', output: 'x' }] },
      { model: 'm', input: 'x', tools: {} },
    ]) {
      let thrown: unknown;
      try {
        adapter.requestIn(body);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(SerializationError);
      expect(thrown).not.toBeInstanceOf(UnsupportedRequestError);
    }
  });
});

describe('refusals', () => {
  const SECRET = 'client-value-zzz';
  const part = (p: object) => ({ input: [{ role: 'user', content: [p] }] });
  const item = (i: object) => ({ input: [i] });
  const cases: [UnsupportedRequestField, Record<string, unknown>, string][] = [
    ['previous_response_id', { previous_response_id: SECRET }, 'previous_response_id'],
    ['conversation', { conversation: SECRET }, 'conversation'],
    ['prompt', { prompt: { id: SECRET } }, 'prompt'],
    ['background', { background: true }, 'background'],
    ['store', { store: true }, 'store'],
    ...[
      'web_search',
      'file_search',
      'computer_use_preview',
      'code_interpreter',
      'mcp',
      'custom',
      'local_shell',
    ].map((type): [UnsupportedRequestField, Record<string, unknown>, string] => [
      'tools',
      { tools: [{ type, name: SECRET }] },
      'tools',
    ]),
    ['tool_choice', { tool_choice: { type: 'web_search' } }, 'tool_choice'],
    ...[
      'web_search_call',
      'computer_call',
      'local_shell_call',
      'custom_tool_call',
      'mcp_call',
      'client-value-zzz',
    ].map((type): [UnsupportedRequestField, Record<string, unknown>, string] => [
      'input',
      item({ type }),
      'input',
    ]),
    ['input', part({ type: SECRET }), 'input'],
    ['item_reference', item({ type: 'item_reference', id: SECRET }), 'item_reference'],
    ['input_file', part({ type: 'input_file', file_data: SECRET }), 'input_file'],
    ['input_audio', part({ type: 'input_audio' }), 'input_audio'],
    ['file_id', part({ type: 'input_image', file_id: SECRET }), 'file_id'],
    ['text.format', { text: { format: { type: 'json_schema', name: SECRET } } }, 'text.format'],
    ['text.format', { text: { format: { type: 'json_object' } } }, 'text.format'],
  ];

  it.each(cases)('refuses %s with its fixed message', (field, body, label) => {
    let thrown: unknown;
    try {
      read(body);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(UnsupportedRequestError);
    const message = (thrown as Error).message;
    expect(message).toBe(new UnsupportedRequestError(field).message);
    expect(message).toContain(label);
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain('${');
  });

  it('treats null and false as absent', () => {
    const { responseEcho: _echo, ...ir } = read({
      previous_response_id: null,
      conversation: null,
      prompt: null,
      background: false,
      store: false,
      tools: null,
      tool_choice: null,
    });
    expect(ir).toEqual(read({}));
  });

  it.each(
    Object.entries({
      metadata: { a: 'b' },
      include: ['reasoning.encrypted_content'],
      user: 'u',
      safety_identifier: 's',
      prompt_cache_key: 'k',
      service_tier: 'auto',
      truncation: 'auto',
      max_tool_calls: 2,
      top_logprobs: 3,
      stream_options: { include_obfuscation: true },
      text: { format: { type: 'text' }, verbosity: 'low' },
      store: false,
      an_unknown_field: 1,
    }),
  )('accepts and drops %s', (key, value) => {
    const { responseEcho: _echo, ...ir } = read({ [key]: value });
    expect(ir).toEqual(read({}));
    expect(adapter.requestOut(ir)).toEqual(adapter.requestOut(read({})));
    expect(openaiAdapter.requestOut(ir)).toEqual(openaiAdapter.requestOut(read({})));
  });
});

const RESPONSE: NormalizedResponse = {
  id: 'abc',
  model: 'm',
  content: [
    { type: 'text', text: 'a' },
    { type: 'tool_use', id: 'call_1', name: 'f', input: { x: 1 } },
    { type: 'tool_use', id: 'call_2', name: 'f', inputRaw: '{bad', inputParseError: true },
    { type: 'text', text: 'b' },
  ],
  stopReason: 'tool_use',
};

describe('responseOut', () => {
  const out = (ir: NormalizedResponse) =>
    adapter.responseOut(ir, { created: 7 }) as Record<string, unknown> & {
      output: Record<string, unknown>[];
    };

  it('keeps IR order with deterministic ids and raw arguments', () => {
    const wire = out(RESPONSE);
    expect(wire).toMatchObject({
      id: 'resp_abc',
      object: 'response',
      created_at: 7,
      status: 'completed',
      error: null,
      incomplete_details: null,
      store: false,
    });
    expect(wire.output.map((i) => [i['type'], i['id'], i['call_id'], i['arguments']])).toEqual([
      ['message', 'msg_abc_0', undefined, undefined],
      ['function_call', 'fc_abc_1', 'call_1', '{"x":1}'],
      ['function_call', 'fc_abc_2', 'call_2', '{bad'],
      ['message', 'msg_abc_3', undefined, undefined],
    ]);
    expect(out(RESPONSE)).toEqual(wire);
    expect(out({ ...RESPONSE, id: 'resp_abc' })).toEqual(wire);
    expect('usage' in wire).toBe(false);
  });

  it.each([
    ['length', 'incomplete', { reason: 'max_output_tokens' }],
    ['content_filter', 'incomplete', { reason: 'content_filter' }],
    ['stop', 'completed', null],
    ['tool_use', 'completed', null],
    ['pause', 'completed', null],
    ['other', 'completed', null],
  ] as const)('maps the %s stop reason', (stopReason, status, details) => {
    expect(out({ ...RESPONSE, stopReason })).toMatchObject({
      status,
      incomplete_details: details,
    });
  });

  it('maps the uncached usage components', () => {
    const wire = out({
      ...RESPONSE,
      usage: { inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: 20, outputTokens: 50 },
    });
    expect(wire['usage']).toEqual({
      input_tokens: 200,
      output_tokens: 50,
      total_tokens: 250,
      input_tokens_details: { cached_tokens: 80, cache_write_tokens: 20 },
    });
  });
});

const ECHO = {
  instructions: 'i',
  tools: [{ type: 'function', name: 'f', strict: true }],
  tool_choice: 'auto',
  parallel_tool_calls: true,
  temperature: 0.5,
  top_p: 1,
  max_output_tokens: 10,
  metadata: { a: 'b' },
  reasoning: { effort: 'low', summary: 'auto' },
  text: { verbosity: 'low' },
};

describe('the request echo', () => {
  const ir = read(ECHO);
  const provider = {
    chat: () => Promise.resolve(RESPONSE),
  } as unknown as ProviderAdapter;

  it('holds the client values of the fields it sent, and only those', () => {
    expect(ir.responseEcho).toEqual(ECHO);
    expect(read({}).responseEcho).toBeUndefined();
    expect(JSON.stringify(adapter.requestOut(read({ metadata: { a: 'b' } })))).not.toContain(
      'metadata',
    );
  });

  it('reaches a buffered response through the core', async () => {
    const { wire } = await runBuffered(provider, adapter, ir, { created: 7 });
    expect(wire).toMatchObject(ECHO);
    const bare = await runBuffered(provider, adapter, read({}), { created: 7 });
    for (const key of Object.keys(ECHO)) expect(bare.wire).not.toHaveProperty(key);
  });

  it('reaches every response-bearing event of a replayed stream, with reasoning tokens', async () => {
    const replay = await replayBufferedStream(
      adapter,
      {
        ...RESPONSE,
        stopReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 5, reasoningTokens: 3 },
      },
      { created: 7, ...(ir.responseEcho !== undefined ? { responseEcho: ir.responseEcho } : {}) },
    );
    if (replay.kind !== 'stream') throw new Error('expected a stream');
    const responses = parseFrames(await collect(replay.frames)).flatMap((f) =>
      f.data['response'] !== undefined ? [f.data['response']] : [],
    );
    expect(responses).toHaveLength(3);
    for (const r of responses) expect(r).toMatchObject(ECHO);
    expect(responses[2]).toMatchObject({
      usage: { output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } },
    });
  });
});

describe('streamSerialize', () => {
  it('emits the documented order for a text stream', async () => {
    const frames = await serialize([
      START,
      { type: 'text_delta', index: 0, text: 'He' },
      { type: 'text_delta', index: 0, text: 'y' },
      { type: 'message_delta', stopReason: 'stop', usage: { inputTokens: 2, outputTokens: 1 } },
      { type: 'message_stop' },
    ]);
    expect(frames.map((f) => f.event)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.delta',
      'response.output_text.done',
      'response.content_part.done',
      'response.output_item.done',
      'response.completed',
    ]);
    frames.forEach((f, i) => {
      expect(f.data['type']).toBe(f.event);
      expect(f.data['sequence_number']).toBe(i);
    });
    expect(frames.at(-1)!.data['response']).toMatchObject({
      status: 'completed',
      output: [{ content: [{ text: 'Hey', annotations: [], logprobs: [] }] }],
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
    });
  });

  const interleaved: NormalizedStreamEvent[] = [
    START,
    { type: 'tool_use_start', index: 0, id: 'a', name: 'f' },
    { type: 'tool_use_start', index: 1, id: 'b', name: 'f' },
    { type: 'tool_use_delta', index: 0, partialJson: '{"x":' },
    { type: 'tool_use_delta', index: 1, partialJson: '{"x":2}' },
    { type: 'tool_use_delta', index: 0, partialJson: '1}' },
  ];
  const finalized: NormalizedStreamEvent[] = [
    { type: 'block_stop', index: 1, finalizedToolUse: call('b', '{"x":2}') },
    { type: 'block_stop', index: 0, finalizedToolUse: call('a', '{"x":1}') },
  ];

  it.each([
    ['finalized', finalized, [1, 0]],
    ['deferred', [], [0, 1]],
  ] as const)('completes two interleaved calls once each (%s)', async (_name, stops, order) => {
    const frames = await serialize([...interleaved, ...stops, ...stopped('tool_use')]);
    const of = (event: string) => frames.filter((f) => f.event === event).map((f) => f.data);
    expect(of('response.output_item.added')).toHaveLength(2);
    expect(
      of('response.function_call_arguments.delta').map((d) => [d['output_index'], d['item_id']]),
    ).toEqual([
      [0, 'fc_r1_0'],
      [1, 'fc_r1_1'],
      [0, 'fc_r1_0'],
    ]);
    expect(
      of('response.function_call_arguments.done').map((d) => [d['output_index'], d['arguments']]),
    ).toEqual(order.map((i) => [i, `{"x":${String(i + 1)}}`]));
    expect(of('response.output_item.done')).toHaveLength(2);
    expect(frames.at(-1)!.data['response']).toMatchObject({
      output: [{ call_id: 'a' }, { call_id: 'b' }],
    });
  });

  it('closes a Chat-style bulk stop, and opens a call reported only as finished', async () => {
    const frames = await serialize([
      START,
      { type: 'text_delta', index: 0, text: 'a' },
      { type: 'block_stop', index: 0 },
      { type: 'block_stop', index: 1, finalizedToolUse: call('c', '{}') },
      ...stopped('tool_use'),
    ]);
    expect(frames.map((f) => f.event).slice(-5)).toEqual([
      'response.output_item.done',
      'response.output_item.added',
      'response.function_call_arguments.done',
      'response.output_item.done',
      'response.completed',
    ]);
  });

  it('ends a truncated answer as incomplete', async () => {
    const frames = await serialize([
      START,
      { type: 'text_delta', index: 0, text: 'a' },
      ...stopped('length'),
    ]);
    expect(frames.at(-1)).toMatchObject({
      event: 'response.incomplete',
      data: { response: { incomplete_details: { reason: 'max_output_tokens' } } },
    });
  });

  it('never completes a stop-less stream and never writes [DONE]', async () => {
    const frames = await serialize([START, { type: 'message_stop' }]);
    expect(frames.map((f) => f.event)).toEqual([
      'response.created',
      'response.in_progress',
      'error',
    ]);
    expect(frames.at(-1)!.data).toEqual({
      type: 'error',
      code: 'upstream_error',
      message: 'stream ended without a stop reason',
      param: null,
      sequence_number: 2,
    });
  });

  it('does not serialize an IR error event', async () => {
    const frames = await serialize([START, { type: 'error', error: { type: 't', message: 'm' } }]);
    expect(frames).toHaveLength(2);
  });

  it('reads an upstream stream split at arbitrary points', async () => {
    const wire = [
      { type: 'response.created', response: { id: 'resp_u', model: 'm' } },
      { type: 'response.output_text.delta', item_id: 'i', output_index: 0, delta: 'split' },
      { type: 'response.completed', response: {} },
    ]
      .map((e) => `data: ${JSON.stringify(e)}\n\n`)
      .join('');
    const chunks = wire.match(/[\s\S]{1,7}/g)!;
    const frames = parseFrames(
      await collect(adapter.streamSerialize(adapter.streamParse(fromChunks(chunks)))),
    );
    expect(frames.at(-1)!.data['response']).toMatchObject({
      id: 'resp_u',
      output: [{ content: [{ text: 'split' }] }],
    });
  });
});

describe('protocol dispatch', () => {
  it('answers every site with the Responses behaviour', () => {
    expect(getAdapter('openai_responses').protocol).toBe('openai_responses');
    expect(createAdapter('openai_responses').protocol).toBe('openai_responses');
    expect(canonRequest('openai_responses', { model: 'm', input: 'q' })).toEqual({
      model: 'm',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' }] }],
    });
    expect(canonResponse('openai_responses', { id: 'i', object: 'response', output: [] })).toEqual({
      id: 'i',
      model: undefined,
      status: undefined,
      output: [],
    });
  });

  it('writes an error event with no [DONE] as the terminal frame', () => {
    expect(terminalErrorFrame('openai_responses', 'm')).toBe(
      'event: error\ndata: {"type":"error","code":"upstream_error","message":"m","param":null}\n\n',
    );
  });
});

describe('responses client: hostile or partial input (review fixes)', () => {
  const adapter = createResponsesAdapter();

  it('reads a long assistant turn after a tool call in linear time', () => {
    const n = 40_000;
    const input = [
      {
        role: 'assistant',
        content: Array.from({ length: n }, () => ({ type: 'input_text', text: '' })),
      },
      { type: 'function_call', call_id: 'c', name: 'f', arguments: '{}' },
      ...Array.from({ length: n }, () => ({ role: 'assistant', content: '' })),
    ];
    const started = Date.now();
    const ir = adapter.requestIn({ model: 'm', input });
    // Quadratic is 1.6e9 block visits here (tens of seconds); linear is milliseconds.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(ir.messages).toHaveLength(1);
    expect(ir.messages[0]!.content).toHaveLength(n + 1);
  }, 600_000);

  it('serves a buffered reply and a stream that carry no id and no model', async () => {
    const chat = getAdapter('openai');
    const ir = chat.responseIn({
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    });
    expect(adapter.responseOut(ir)).toMatchObject({ id: 'resp_unknown', model: '' });

    const wire = fromChunks([
      'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    let out = '';
    for await (const frame of adapter.streamSerialize(chat.streamParse(wire))) out += frame;
    expect(out).toContain('event: response.completed');
    expect(out).toContain('"id":"resp_unknown"');
  });

  it.each(['metadata', 'text', 'reasoning', 'tools'])(
    'refuses a %s nested too deeply to echo',
    (field) => {
      let deep: unknown = 1;
      for (let i = 0; i < 20_000; i++) deep = { a: deep };
      const value =
        field === 'tools' ? [{ type: 'function', name: 'f', parameters: deep }] : { a: deep };
      expect(() => adapter.requestIn({ model: 'm', input: 'hi', [field]: value })).toThrow(
        SerializationError,
      );
    },
  );

  it('echoes a nested field within the bound', () => {
    let nested: unknown = 1;
    for (let i = 0; i < 100; i++) nested = { a: nested };
    const ir = adapter.requestIn({ model: 'm', input: 'hi', metadata: nested });
    expect(ir.responseEcho).toEqual({ metadata: nested });
  });

  it('carries the failure kind as the code of a committed error frame', () => {
    expect(terminalErrorFrame('openai_responses', 'm', 'rate_limit')).toContain(
      '"code":"rate_limited"',
    );
  });
});
