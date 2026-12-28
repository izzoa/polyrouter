// add-responses-endpoint — golden contract suite for the client-facing Responses wire:
// canonical round-trip and the cross-translation matrix against Chat and Anthropic.
import { anthropicAdapter } from './anthropic';
import { canonRequest, canonResponse } from './canon';
import { openaiAdapter } from './openai';
import { createResponsesAdapter } from './responses';
import { collect, fromChunks, formatSseData, formatSseEvent } from './stream';
import antPlain from './golden/anthropic/plain.json';
import antStreamed from './golden/anthropic/streamed.json';
import antTools from './golden/anthropic/tools-multiturn.json';
import oaiPlain from './golden/openai/plain.json';
import oaiStreamed from './golden/openai/streamed.json';
import oaiTools from './golden/openai/tools-multiturn.json';
import cross from './golden/responses/cross.json';
import malformed from './golden/responses/malformed-tool.json';
import multimodal from './golden/responses/multimodal.json';
import plain from './golden/responses/plain.json';
import reasoningDrop from './golden/responses/reasoning-drop.json';
import streamed from './golden/responses/streamed.json';
import hoist from './golden/responses/system-hoist.json';
import tools from './golden/responses/tools-multiturn.json';

const adapter = createResponsesAdapter();
const fixtures = { plain, tools, multimodal, malformed };
const dataFrames = (events: readonly object[]): string[] => events.map(formatSseData);
const antFrames = (events: readonly { type: string }[]): string[] =>
  events.map((e) => formatSseEvent(e.type, e));
const chatFrames = (events: readonly object[]): string[] => [
  ...dataFrames(events),
  'data: [DONE]\n\n',
];
const parsed = (frames: readonly string[]): unknown[] =>
  frames.map((f) => JSON.parse(f.slice(f.indexOf('data: ') + 'data: '.length)) as unknown);

describe('Responses goldens — canonical round-trip', () => {
  it.each(Object.entries(fixtures))('%s request and response', (_name, fx) => {
    expect(
      canonRequest('openai_responses', adapter.requestOut(adapter.requestIn(fx.request))),
    ).toEqual(canonRequest('openai_responses', fx.request));
    expect(
      canonResponse('openai_responses', adapter.responseOut(adapter.responseIn(fx.response))),
    ).toEqual(canonResponse('openai_responses', fx.response));
  });

  it.each(Object.entries({ reasoningDrop, hoist }))(
    '%s reads as its normalized form',
    (_name, fx) => {
      const { responseEcho: _a, ...ir } = adapter.requestIn(fx.request);
      const { responseEcho: _b, ...expected } = adapter.requestIn(fx.normalized);
      // The hoisted form arrives as developer items, the original as instructions: same IR.
      expect(ir).toEqual(expected);
      expect(canonRequest('openai_responses', adapter.requestOut(ir))).toEqual(
        canonRequest('openai_responses', fx.normalized),
      );
    },
  );
});

describe('Responses goldens — canonical round-trip of the remaining requests', () => {
  it.each(Object.entries({ cross, reasoningDrop }))('%s', (_name, fx) => {
    expect(
      canonRequest('openai_responses', adapter.requestOut(adapter.requestIn(fx.request))),
    ).toEqual(canonRequest('openai_responses', fx.request));
  });
});

describe('Responses goldens — client to upstream', () => {
  const ir = adapter.requestIn(cross.request);

  it('serializes the committed Chat and Anthropic upstream requests', () => {
    expect(openaiAdapter.requestOut(ir)).toEqual(cross.openaiUpstream);
    expect(anthropicAdapter.requestOut(ir)).toEqual(cross.anthropicUpstream);
  });

  it.each([
    ['openai', openaiAdapter, chatFrames(cross.openaiStream)],
    ['anthropic', anthropicAdapter, antFrames(cross.anthropicStream)],
  ] as const)('serializes a %s upstream stream frame by frame', async (name, upstream, chunks) => {
    const frames = await collect(
      adapter.streamSerialize(upstream.streamParse(fromChunks(chunks)), { created: 1700000000 }),
    );
    expect(parsed(frames)).toEqual(cross[`${name}ClientFrames`]);
    for (const f of frames) expect(f).toMatch(/^event: [a-z_.]+\ndata: .*\n\n$/);
  });

  it('gives the other golden streams their text, tool JSON and terminal', async () => {
    for (const [upstream, chunks] of [
      [openaiAdapter, chatFrames(oaiStreamed.textChunks)],
      [openaiAdapter, chatFrames(oaiStreamed.toolChunks)],
      [anthropicAdapter, antFrames(antStreamed.textEvents.map((e) => e.data))],
      [anthropicAdapter, antFrames(antStreamed.toolEvents.map((e) => e.data))],
    ] as const) {
      const events = await collect(upstream.streamParse(fromChunks(chunks)));
      const text = events.map((e) => (e.type === 'text_delta' ? e.text : '')).join('');
      const json = events.map((e) => (e.type === 'tool_use_delta' ? e.partialJson : '')).join('');
      const frames = parsed(
        await collect(adapter.streamSerialize(upstream.streamParse(fromChunks(chunks)))),
      ) as { type: string; delta?: string; response?: { output: unknown[] } }[];
      const joined = (type: string): string =>
        frames
          .filter((f) => f.type === type)
          .map((f) => f.delta)
          .join('');
      expect(joined('response.output_text.delta')).toBe(text);
      expect(joined('response.function_call_arguments.delta')).toBe(json);
      expect(frames.at(-1)!.type).toBe('response.completed');
    }
  });

  it.each(['finalized', 'deferred'] as const)(
    'serializes the %s upstream Responses lifecycle back',
    async (name) => {
      const frames = parsed(
        await collect(
          adapter.streamSerialize(adapter.streamParse(fromChunks(dataFrames(streamed[name])))),
        ),
      ) as { type: string; arguments?: string; response?: Record<string, unknown> }[];
      expect(
        frames
          .filter((f) => f.type === 'response.function_call_arguments.done')
          .map((f) => f.arguments),
      ).toEqual(['{"city":"SF"}', '{"city":"NYC"}']);
      expect(frames.filter((f) => f.type === 'response.output_item.done')).toHaveLength(3);
      expect(frames.at(-1)!.response).toMatchObject({
        status: 'completed',
        output: [
          { content: [{ text: 'Checking.' }] },
          { call_id: 'call_sf' },
          { call_id: 'call_nyc' },
        ],
        usage: {
          input_tokens: 30,
          output_tokens: 18,
          input_tokens_details: { cached_tokens: 10 },
          output_tokens_details: { reasoning_tokens: 6 },
        },
      });
    },
  );
});

describe('Responses goldens — Chat and Anthropic clients on a Responses upstream', () => {
  it.each([
    ['openai', openaiAdapter, oaiTools.request],
    ['anthropic', anthropicAdapter, antTools.request],
  ] as const)('%s tool history reaches the wire correlated by call_id', (_n, client, request) => {
    const wire = adapter.requestOut(client.requestIn(request)) as {
      input: { type: string; call_id?: string }[];
    };
    const ids = (type: string) => wire.input.filter((i) => i.type === type).map((i) => i.call_id);
    expect(ids('function_call')).toHaveLength(2);
    expect(ids('function_call_output')).toEqual(ids('function_call'));
  });

  it('gives Chat and Anthropic clients the response text, calls and usage', () => {
    const ir = adapter.responseIn(tools.response);
    expect(openaiAdapter.responseOut(ir)).toMatchObject({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: { content: 'Checking.', tool_calls: [{ id: 'call_sf' }, { id: 'call_nyc' }] },
        },
      ],
      usage: { prompt_tokens: 40, completion_tokens: 12 },
    });
    expect(anthropicAdapter.responseOut(ir)).toMatchObject({
      stop_reason: 'tool_use',
      content: [{ type: 'text' }, { id: 'call_sf' }, { id: 'call_nyc' }],
      usage: { input_tokens: 40, output_tokens: 12 },
    });
    // Chat relays the count; neither client receives reasoning content.
    const reasoned = adapter.responseIn(plain.response);
    const chat = openaiAdapter.responseOut(reasoned);
    expect(chat).toMatchObject({ usage: { completion_tokens_details: { reasoning_tokens: 4 } } });
    expect(JSON.stringify(chat)).not.toContain('reasoning_content');
    expect(JSON.stringify(anthropicAdapter.responseOut(reasoned))).not.toContain('thinking');
  });

  it('serializes a Responses upstream stream to Chat and Anthropic clients', async () => {
    const run = (client: typeof openaiAdapter, includeUsage = true) =>
      collect(
        client.streamSerialize(adapter.streamParse(fromChunks(dataFrames(streamed.finalized))), {
          includeUsage,
        }),
      );
    const chat = (await run(openaiAdapter)).join('');
    expect(chat).toContain('"content":"Check"');
    expect(chat).toContain('"finish_reason":"tool_calls"');
    expect(chat).toContain('"prompt_tokens":30');
    expect(chat).toContain('"completion_tokens_details":{"reasoning_tokens":6}');
    expect(chat).not.toContain('reasoning_content');
    expect((await run(openaiAdapter, false)).join('')).not.toContain('completion_tokens_details');
    const ant = (await run(anthropicAdapter)).join('');
    expect(ant).toContain('"partial_json":"{\\"city\\":"');
    expect(ant).toContain('"stop_reason":"tool_use"');
    expect(ant).toContain('"output_tokens":18');
    expect(ant).not.toContain('thinking');
  });

  it('reads the plain Chat and Anthropic responses into a Responses object', () => {
    for (const [upstream, response] of [
      [openaiAdapter, oaiPlain.response],
      [anthropicAdapter, antPlain.response],
    ] as const) {
      expect(adapter.responseOut(upstream.responseIn(response))).toMatchObject({
        object: 'response',
        status: 'completed',
        output: [{ type: 'message' }],
      });
    }
  });
});
