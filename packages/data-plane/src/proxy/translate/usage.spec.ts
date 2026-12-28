import { anthropicAdapter } from './anthropic';
import { openaiAdapter } from './openai';
import { collect, fromChunks } from './stream';
import type { NormalizedStreamEvent, NormalizedUsage, PartialUsage } from './ir';
import {
  usageFromAnthropic,
  usageToAnthropic,
  usageFromOpenai,
  usageToOpenai,
  mergePartialUsage,
  partialToNormalized,
  partialUsageFromAnthropicStart,
  usageToResponses,
} from './usage';
import { createResponsesAdapter } from './responses';

describe('usage conversion — uncached components (invariant 4, §7.7)', () => {
  it('Anthropic components map 1:1 (input already excludes cache)', () => {
    const ir = usageFromAnthropic({
      input_tokens: 20,
      output_tokens: 5,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 10,
    });
    expect(ir).toEqual({
      inputTokens: 20,
      outputTokens: 5,
      cacheReadTokens: 80,
      cacheWriteTokens: 10,
    });
  });

  it('Anthropic {20 fresh, 80 read, 10 write} → OpenAI prompt_tokens 110, cached 80, cache_write_tokens 10', () => {
    const ir = usageFromAnthropic({
      input_tokens: 20,
      output_tokens: 5,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 10,
    });
    expect(ir).toBeDefined();
    const oai = usageToOpenai(ir!);
    expect(oai).toEqual({
      prompt_tokens: 110,
      completion_tokens: 5,
      total_tokens: 115,
      prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 },
    });
  });

  it('OpenAI subtracts cached_tokens to get uncached input', () => {
    const ir = usageFromOpenai({
      prompt_tokens: 100,
      completion_tokens: 5,
      prompt_tokens_details: { cached_tokens: 80 },
    });
    expect(ir).toEqual({ inputTokens: 20, outputTokens: 5, cacheReadTokens: 80 });
  });

  it('OpenAI round-trips prompt_tokens and cached_tokens', () => {
    const wire = {
      prompt_tokens: 100,
      completion_tokens: 5,
      total_tokens: 105,
      prompt_tokens_details: { cached_tokens: 80 },
    };
    const ir = usageFromOpenai(wire);
    expect(ir).toBeDefined();
    expect(usageToOpenai(ir!)).toEqual(wire);
  });

  it('cache-write-only maps to OpenAI as prompt_tokens plus cache_write_tokens, no cached_tokens', () => {
    const ir = usageFromAnthropic({
      input_tokens: 30,
      output_tokens: 7,
      cache_creation_input_tokens: 50,
    });
    expect(ir).toEqual({ inputTokens: 30, outputTokens: 7, cacheWriteTokens: 50 });
    // The write count is carried as a count, and prompt_tokens still counts it.
    expect(usageToOpenai(ir!)).toEqual({
      prompt_tokens: 80,
      completion_tokens: 7,
      total_tokens: 87,
      prompt_tokens_details: { cache_write_tokens: 50 },
    });
  });

  it('Anthropic usage round-trips through the IR', () => {
    const wire = {
      input_tokens: 20,
      output_tokens: 5,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 10,
    };
    const ir = usageFromAnthropic(wire);
    expect(ir).toBeDefined();
    expect(usageToAnthropic(ir!)).toEqual(wire);
  });

  it('missing usage stays undefined, never zero', () => {
    expect(usageFromAnthropic(undefined)).toBeUndefined();
    expect(usageFromOpenai(undefined)).toBeUndefined();
  });
});

describe('streaming partial usage', () => {
  it('merges components with later values winning', () => {
    const merged = mergePartialUsage(
      { inputTokens: 100, cacheReadTokens: 80 },
      { outputTokens: 2 },
    );
    expect(merged).toEqual({ inputTokens: 100, cacheReadTokens: 80, outputTokens: 2 });
  });

  it('finalizes only when input and output are present', () => {
    expect(partialToNormalized({ inputTokens: 100 })).toBeUndefined();
    expect(partialToNormalized({ inputTokens: 100, outputTokens: 2, cacheReadTokens: 80 })).toEqual(
      { inputTokens: 100, outputTokens: 2, cacheReadTokens: 80 },
    );
  });
});

// --- add-batch-cache-pricing: the Anthropic 1-hour split (design D4) ---

function antSse(events: readonly { event: string; data: unknown }[]): string {
  return events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('');
}
function oaiSse(chunks: readonly unknown[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}
// eslint-disable-next-line @typescript-eslint/require-await -- a synchronous source presented as an async iterable
async function* fromArray<T>(arr: readonly T[]): AsyncGenerator<T> {
  for (const x of arr) yield x;
}
function mergedUsage(events: readonly NormalizedStreamEvent[]): NormalizedUsage | undefined {
  const parts = events
    .filter(
      (e): e is Extract<NormalizedStreamEvent, { type: 'message_start' | 'message_delta' }> =>
        e.type === 'message_start' || e.type === 'message_delta',
    )
    .map((e) => e.usage);
  return partialToNormalized(mergePartialUsage(...parts));
}
/** Parse serialized Anthropic SSE frames into `{ event, data }` objects. */
function parseAntFrames(sse: string): { event: string; data: Record<string, unknown> }[] {
  return sse
    .split('\n\n')
    .filter((b) => b.includes('event:'))
    .map((b) => {
      const event = /event: (.+)/.exec(b)?.[1] ?? '';
      const data = JSON.parse(/data: (.+)/.exec(b)?.[1] ?? '{}') as Record<string, unknown>;
      return { event, data };
    });
}

/** Anthropic's documented usage shape for a 248-token write split 148 / 100. */
const SPLIT_WIRE = {
  input_tokens: 2048,
  output_tokens: 503,
  cache_read_input_tokens: 1800,
  cache_creation_input_tokens: 248,
  cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 },
};

describe('Anthropic 1-hour cache writes are a subset of the write count', () => {
  it('maps the 2048/1800/248/100/503 usage into the IR and back to the same wire object', () => {
    const ir = usageFromAnthropic(SPLIT_WIRE);
    expect(ir).toEqual({
      inputTokens: 2048,
      outputTokens: 503,
      cacheReadTokens: 1800,
      cacheWriteTokens: 248,
      cacheWrite1hTokens: 100,
    });
    // The 5-minute value is the remainder, so the wire object round-trips.
    expect(usageToAnthropic(ir!)).toEqual(SPLIT_WIRE);
  });

  it('crossing to OpenAI keeps the total write count and drops the TTL split', () => {
    const oai = usageToOpenai(usageFromAnthropic(SPLIT_WIRE)!);
    expect(oai).toEqual({
      prompt_tokens: 4096,
      completion_tokens: 503,
      total_tokens: 4599,
      prompt_tokens_details: { cached_tokens: 1800, cache_write_tokens: 248 },
    });
    expect(JSON.stringify(oai)).not.toContain('cache_creation');
    expect(JSON.stringify(oai)).not.toContain('1h');
  });

  it('clamps a 1-hour value larger than the write total to the total', () => {
    const ir = usageFromAnthropic({
      ...SPLIT_WIRE,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 999 },
    });
    expect(ir?.cacheWriteTokens).toBe(248);
    expect(ir?.cacheWrite1hTokens).toBe(248);
    // ...and re-emits a split that still sums to the total.
    expect(usageToAnthropic(ir!).cache_creation).toEqual({
      ephemeral_5m_input_tokens: 0,
      ephemeral_1h_input_tokens: 248,
    });
  });

  it('clamps a negative 1-hour value up to zero', () => {
    const ir = usageFromAnthropic({
      ...SPLIT_WIRE,
      cache_creation: { ephemeral_1h_input_tokens: -5 },
    });
    expect(ir?.cacheWrite1hTokens).toBe(0);
  });

  it('leaves the 1-hour part undefined when the usage has no cache_creation split', () => {
    const ir = usageFromAnthropic({
      input_tokens: 20,
      output_tokens: 5,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 10,
    });
    expect(ir).toEqual({
      inputTokens: 20,
      outputTokens: 5,
      cacheReadTokens: 80,
      cacheWriteTokens: 10,
    });
    expect(ir).not.toHaveProperty('cacheWrite1hTokens');
    expect(usageToAnthropic(ir!)).not.toHaveProperty('cache_creation');
  });

  it('leaves it undefined when the split reports no 1-hour value', () => {
    const ir = usageFromAnthropic({
      ...SPLIT_WIRE,
      cache_creation: { ephemeral_5m_input_tokens: 248 },
    });
    expect(ir).not.toHaveProperty('cacheWrite1hTokens');
  });

  it('never sets it without the write total', () => {
    const ir = usageFromAnthropic({
      input_tokens: 20,
      output_tokens: 5,
      cache_creation: { ephemeral_1h_input_tokens: 100 },
    });
    expect(ir).not.toHaveProperty('cacheWrite1hTokens');
    expect(ir).not.toHaveProperty('cacheWriteTokens');
  });

  it('carries a reported zero, so a same-protocol round trip is lossless', () => {
    const wire = {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 0 },
    };
    const ir = usageFromAnthropic(wire);
    expect(ir?.cacheWrite1hTokens).toBe(0);
    expect(usageToAnthropic(ir!)).toEqual(wire);
  });

  it('emits no split when the IR carries a 1-hour part without a write total', () => {
    // The IR forbids this shape; the serializer refuses to invent a total.
    const out = usageToAnthropic({ inputTokens: 1, outputTokens: 1, cacheWrite1hTokens: 5 });
    expect(out).not.toHaveProperty('cache_creation');
  });
});

describe('streaming merges the 1-hour part from message_start', () => {
  const messageStart = {
    event: 'message_start',
    data: {
      type: 'message_start',
      message: {
        id: 'msg_ttl',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 2048,
          cache_read_input_tokens: 1800,
          cache_creation_input_tokens: 248,
          cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 },
          output_tokens: 0,
        },
      },
    },
  };
  const tail = [
    {
      event: 'content_block_start',
      data: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
    },
    {
      event: 'content_block_delta',
      data: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'ok' },
      },
    },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 503 },
      },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ];

  it('partialUsageFromAnthropicStart reads the 1-hour part only beside the write total', () => {
    expect(
      partialUsageFromAnthropicStart({
        cache_creation_input_tokens: 248,
        cache_creation: { ephemeral_1h_input_tokens: 100 },
      }),
    ).toEqual({ cacheWriteTokens: 248, cacheWrite1hTokens: 100 });
    expect(
      partialUsageFromAnthropicStart({ cache_creation: { ephemeral_1h_input_tokens: 100 } }),
    ).toEqual({});
    expect(
      partialUsageFromAnthropicStart({
        cache_creation_input_tokens: 10,
        cache_creation: { ephemeral_1h_input_tokens: 100 },
      }),
    ).toEqual({ cacheWriteTokens: 10, cacheWrite1hTokens: 10 });
  });

  it('mergePartialUsage and partialToNormalized carry it, later values winning', () => {
    const merged = mergePartialUsage(
      { inputTokens: 1, cacheWriteTokens: 248, cacheWrite1hTokens: 100 },
      { outputTokens: 2 },
      { cacheWrite1hTokens: 120 },
    );
    expect(merged).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheWriteTokens: 248,
      cacheWrite1hTokens: 120,
    });
    expect(partialToNormalized(merged)).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheWriteTokens: 248,
      cacheWrite1hTokens: 120,
    });
  });

  it('partialToNormalized drops a 1-hour part with no write total, keeps a zero, and clamps', () => {
    const base: PartialUsage = { inputTokens: 1, outputTokens: 1 };
    expect(partialToNormalized({ ...base, cacheWrite1hTokens: 5 })).toEqual({
      inputTokens: 1,
      outputTokens: 1,
    });
    expect(partialToNormalized({ ...base, cacheWriteTokens: 30, cacheWrite1hTokens: 0 })).toEqual({
      inputTokens: 1,
      outputTokens: 1,
      cacheWriteTokens: 30,
      cacheWrite1hTokens: 0,
    });
    expect(
      partialToNormalized({ ...base, cacheWriteTokens: 30, cacheWrite1hTokens: 99 })
        ?.cacheWrite1hTokens,
    ).toBe(30);
  });

  it('an Anthropic stream merges the split from message_start with output from message_delta', async () => {
    const events = await collect(
      anthropicAdapter.streamParse(fromChunks([antSse([messageStart, ...tail])])),
    );
    expect(mergedUsage(events)).toEqual({
      inputTokens: 2048,
      outputTokens: 503,
      cacheReadTokens: 1800,
      cacheWriteTokens: 248,
      cacheWrite1hTokens: 100,
    });
  });

  it('the Anthropic stream serializer re-emits the split on message_start', async () => {
    const events = await collect(
      anthropicAdapter.streamParse(fromChunks([antSse([messageStart, ...tail])])),
    );
    const frames = parseAntFrames(
      (await collect(anthropicAdapter.streamSerialize(fromArray(events)))).join(''),
    );
    const start = frames.find((f) => f.event === 'message_start')!;
    const usage = (start.data['message'] as { usage: Record<string, unknown> }).usage;
    expect(usage).toMatchObject({
      input_tokens: 2048,
      cache_read_input_tokens: 1800,
      cache_creation_input_tokens: 248,
      cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 },
    });
  });

  it('a stream with no split emits no cache_creation on message_start', async () => {
    const plainStart = {
      ...messageStart,
      data: {
        ...messageStart.data,
        message: {
          ...messageStart.data.message,
          usage: { input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 0 },
        },
      },
    };
    const events = await collect(
      anthropicAdapter.streamParse(fromChunks([antSse([plainStart, ...tail])])),
    );
    const frames = parseAntFrames(
      (await collect(anthropicAdapter.streamSerialize(fromArray(events)))).join(''),
    );
    const start = frames.find((f) => f.event === 'message_start')!;
    const usage = (start.data['message'] as { usage: Record<string, unknown> }).usage;
    expect(usage['cache_creation_input_tokens']).toBe(10);
    expect(usage).not.toHaveProperty('cache_creation');
  });

  it('crossing the stream to OpenAI keeps the write count and drops the TTL split', async () => {
    const events = await collect(
      anthropicAdapter.streamParse(fromChunks([antSse([messageStart, ...tail])])),
    );
    const frames = (
      await collect(openaiAdapter.streamSerialize(fromArray(events), { includeUsage: true }))
    ).join('');
    expect(frames).toContain('"cache_write_tokens":248');
    expect(frames).not.toContain('cache_creation');
    const reparsed = await collect(openaiAdapter.streamParse(fromChunks([frames])));
    const usage = mergedUsage(reparsed);
    expect(usage).toEqual({
      inputTokens: 2048,
      outputTokens: 503,
      cacheReadTokens: 1800,
      cacheWriteTokens: 248,
    });
    expect(usage).not.toHaveProperty('cacheWrite1hTokens');
  });
});

// --- add-batch-cache-pricing: OpenAI cache writes (design D4) ---

describe('OpenAI cache writes are subtracted from fresh input and carried as a count', () => {
  const WIRE = {
    prompt_tokens: 12000,
    completion_tokens: 5,
    total_tokens: 12005,
    prompt_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000 },
  };

  it('12000/4000/7000 reads as 1000 fresh and round-trips', () => {
    const ir = usageFromOpenai(WIRE);
    expect(ir).toEqual({
      inputTokens: 1000,
      outputTokens: 5,
      cacheReadTokens: 4000,
      cacheWriteTokens: 7000,
    });
    expect(usageToOpenai(ir!)).toEqual(WIRE);
  });

  it('the streamed terminal usage chunk carrying the same fields yields the same IR usage', async () => {
    const chunks = [
      {
        id: 'c',
        object: 'chat.completion.chunk',
        model: 'gpt-6.2-sol',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }],
      },
      {
        id: 'c',
        object: 'chat.completion.chunk',
        model: 'gpt-6.2-sol',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      },
      { id: 'c', object: 'chat.completion.chunk', model: 'gpt-6.2-sol', choices: [], usage: WIRE },
    ];
    const events = await collect(openaiAdapter.streamParse(fromChunks([oaiSse(chunks)])));
    expect(mergedUsage(events)).toEqual(usageFromOpenai(WIRE));
    // ...and the serializer carries the write count back out on the terminal chunk.
    const out = (
      await collect(openaiAdapter.streamSerialize(fromArray(events), { includeUsage: true }))
    ).join('');
    const reparsed = await collect(openaiAdapter.streamParse(fromChunks([out])));
    expect(mergedUsage(reparsed)).toEqual(usageFromOpenai(WIRE));
  });

  it('a prompt that cached and wrote more than it holds floors fresh input at zero', () => {
    expect(
      usageFromOpenai({
        prompt_tokens: 100,
        completion_tokens: 1,
        prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 80 },
      })?.inputTokens,
    ).toBe(0);
    expect(
      usageFromOpenai({
        prompt_tokens: 100,
        completion_tokens: 1,
        prompt_tokens_details: { cached_tokens: 150 },
      })?.inputTokens,
    ).toBe(0);
  });

  it('carries the count for a model that charges no write premium, identically', () => {
    // gpt-4o: OpenAI charges no cache-write premium, but the translator never looks
    // at the model, so the same numbers give the same IR as for a premium model.
    const wire = {
      prompt_tokens: 2000,
      completion_tokens: 5,
      total_tokens: 2005,
      prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 500 },
    };
    const ir = usageFromOpenai(wire);
    expect(ir).toEqual({
      inputTokens: 500,
      outputTokens: 5,
      cacheReadTokens: 1000,
      cacheWriteTokens: 500,
    });
    // The IR carries no field about how the write is priced.
    expect(Object.keys(ir!).sort()).toEqual([
      'cacheReadTokens',
      'cacheWriteTokens',
      'inputTokens',
      'outputTokens',
    ]);
    expect(usageToOpenai(ir!)).toEqual(wire);
  });

  it('an overlapping write count floors fresh input at zero and is not reconciled', () => {
    // The shape a 2026-07 developer-forum report shows for GPT-5.6: the two cache
    // counts exceed the prompt. Neither is clamped, reduced or dropped.
    const ir = usageFromOpenai({
      prompt_tokens: 4583,
      completion_tokens: 5,
      prompt_tokens_details: { cached_tokens: 3945, cache_write_tokens: 4580 },
    });
    expect(ir).toEqual({
      inputTokens: 0,
      outputTokens: 5,
      cacheReadTokens: 3945,
      cacheWriteTokens: 4580,
    });
  });

  it('a write count alone (no cached_tokens) is carried and subtracted', () => {
    expect(
      usageFromOpenai({
        prompt_tokens: 50,
        completion_tokens: 2,
        prompt_tokens_details: { cache_write_tokens: 30 },
      }),
    ).toEqual({ inputTokens: 20, outputTokens: 2, cacheWriteTokens: 30 });
  });

  it('a null or missing cache_write_tokens is not a count', () => {
    const wire = {
      prompt_tokens: 100,
      completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: null },
    } as unknown as Parameters<typeof usageFromOpenai>[0];
    expect(usageFromOpenai(wire)).toEqual({
      inputTokens: 90,
      outputTokens: 1,
      cacheReadTokens: 10,
    });
  });

  it('builds prompt_tokens_details only when a cache component is defined, and never a TTL split', () => {
    expect(usageToOpenai({ inputTokens: 5, outputTokens: 1 })).toEqual({
      prompt_tokens: 5,
      completion_tokens: 1,
      total_tokens: 6,
    });
    expect(
      usageToOpenai({ inputTokens: 5, outputTokens: 1, cacheWriteTokens: 3, cacheWrite1hTokens: 2 })
        .prompt_tokens_details,
    ).toEqual({ cache_write_tokens: 3 });
  });
});

describe('reasoning tokens and the Responses usage (add-responses-endpoint)', () => {
  const responses = createResponsesAdapter();

  it('maps cache read only, write only, mixed and none, never a zero', () => {
    const base = { inputTokens: 10, outputTokens: 4 };
    expect(usageToResponses(base)).toEqual({
      input_tokens: 10,
      output_tokens: 4,
      total_tokens: 14,
    });
    expect(usageToResponses({ ...base, cacheReadTokens: 6 })).toMatchObject({
      input_tokens: 16,
      input_tokens_details: { cached_tokens: 6 },
    });
    expect(usageToResponses({ ...base, cacheWriteTokens: 3 })).toMatchObject({
      input_tokens: 13,
      input_tokens_details: { cache_write_tokens: 3 },
    });
    expect(
      usageToResponses({ ...base, cacheReadTokens: 6, cacheWriteTokens: 3, reasoningTokens: 0 }),
    ).toEqual({
      input_tokens: 19,
      output_tokens: 4,
      total_tokens: 23,
      input_tokens_details: { cached_tokens: 6, cache_write_tokens: 3 },
      output_tokens_details: { reasoning_tokens: 0 },
    });
  });

  const oai = {
    prompt_tokens: 9,
    completion_tokens: 7,
    completion_tokens_details: { reasoning_tokens: 5 },
  };
  const ant = {
    input_tokens: 9,
    output_tokens: 7,
    output_tokens_details: { thinking_tokens: 5 },
  };
  const rsp = {
    input_tokens: 9,
    output_tokens: 7,
    output_tokens_details: { reasoning_tokens: 5 },
  };
  const expected = { inputTokens: 9, outputTokens: 7, reasoningTokens: 5 };

  it('is read from all three buffered upstream wires', () => {
    expect(
      openaiAdapter.responseIn({ id: 'i', model: 'm', choices: [], usage: oai }).usage,
    ).toEqual(expected);
    expect(
      anthropicAdapter.responseIn({ id: 'i', model: 'm', content: [], usage: ant }).usage,
    ).toEqual(expected);
    expect(responses.responseIn({ status: 'completed', usage: rsp }).usage).toEqual(expected);
  });

  it('writes the same bounded count to Chat usage and keeps zero', () => {
    expect(usageToOpenai(expected)).toEqual({ ...oai, total_tokens: 16 });
    expect(usageToOpenai({ ...expected, reasoningTokens: 0 }).completion_tokens_details).toEqual({
      reasoning_tokens: 0,
    });
  });

  it('is read from all three streamed upstream wires', async () => {
    const data = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
    const runs: [{ streamParse: typeof openaiAdapter.streamParse }, string[]][] = [
      [openaiAdapter, [data({ id: 'i', model: 'm', choices: [], usage: oai })]],
      [
        anthropicAdapter,
        [
          data({
            type: 'message_start',
            message: { id: 'i', model: 'm', usage: { input_tokens: 9, output_tokens: 1 } },
          }),
          data({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 7, output_tokens_details: { thinking_tokens: 5 } },
          }),
        ],
      ],
      [responses, [data({ type: 'response.completed', response: { usage: rsp } })]],
    ];
    for (const [upstream, chunks] of runs) {
      const events = await collect(upstream.streamParse(fromChunks(chunks)));
      const usage = mergePartialUsage(
        ...events.map((e) =>
          e.type === 'message_start' || e.type === 'message_delta' ? e.usage : undefined,
        ),
      );
      expect(partialToNormalized(usage)).toEqual(expected);
    }
  });

  it('is absent when an upstream reports none', () => {
    const usage = openaiAdapter.responseIn({
      id: 'i',
      model: 'm',
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 1, completion_tokens_details: {} },
    }).usage;
    expect(usage).toEqual({ inputTokens: 1, outputTokens: 1 });
    expect(usageToResponses(usage!)).not.toHaveProperty('output_tokens_details');
  });
});
