// add-bridge-cache-policy task 4.3: the three cache layouts the provider rejects only hours
// after a batch is paid for. Judged on the wire, both hand-built and serialized from the IR.
import { anthropicAdapter } from './anthropic';
import { openaiAdapter } from './openai';
import { checkCacheLayout, checkRequestCacheLayout } from './cache-layout';
import type { NormalizedRequest } from './ir';
import type { AntContentBlock, AntRequest, AntTextBlock } from './wire/anthropic';

const PLAIN = { type: 'ephemeral' };
const ONE_HOUR = { type: 'ephemeral', ttl: '1h' };
const FIVE_MINUTES = { type: 'ephemeral', ttl: '5m' };
const UNREADABLE = { type: 'ephemeral', ttl: '2h' };

const text = (cacheControl?: unknown): AntTextBlock => ({
  type: 'text',
  text: 'a',
  ...(cacheControl !== undefined ? { cache_control: cacheControl } : {}),
});

const wire = (over: Partial<AntRequest> = {}): AntRequest => ({
  model: 'm',
  max_tokens: 8,
  messages: [{ role: 'user', content: 'go' }],
  ...over,
});

const userBlocks = (...content: AntContentBlock[]): AntRequest['messages'] => [
  { role: 'user', content },
];

const tool = (cacheControl: unknown): NonNullable<AntRequest['tools']>[number] => ({
  name: 'search',
  input_schema: { type: 'object' },
  cache_control: cacheControl,
});

const OK = { ok: true };
const TOO_MANY = { ok: false, rule: 'too_many_breakpoints' };
const TTL_ORDER = { ok: false, rule: 'ttl_order' };
const AUTOMATIC = { ok: false, rule: 'automatic_ttl_conflict' };

describe('at most four breakpoints, the request-level one included', () => {
  const blocks = (n: number): AntRequest['messages'] =>
    userBlocks(...Array.from({ length: n }, () => text(PLAIN)));

  it('refuses five explicit markers, and four beside a request-level one', () => {
    expect(checkCacheLayout(wire({ messages: blocks(5) }))).toStrictEqual(TOO_MANY);
    expect(checkCacheLayout(wire({ messages: blocks(4), cache_control: PLAIN }))).toStrictEqual(
      TOO_MANY,
    );
  });

  it('passes exactly four, and three beside a request-level one', () => {
    expect(checkCacheLayout(wire({ messages: blocks(4) }))).toStrictEqual(OK);
    expect(checkCacheLayout(wire({ messages: blocks(3), cache_control: PLAIN }))).toStrictEqual(OK);
  });

  it('counts markers across tools, system, messages and nested tool-result blocks', () => {
    const spread = wire({
      tools: [tool(PLAIN)],
      system: [text(PLAIN)],
      messages: userBlocks(
        { type: 'tool_result', tool_use_id: 't', content: [text(PLAIN)], cache_control: PLAIN },
        text(PLAIN),
      ),
    });
    expect(checkCacheLayout(spread)).toStrictEqual(TOO_MANY);
  });

  it('counts an unreadable marker, and not a null one', () => {
    expect(
      checkCacheLayout(
        wire({ messages: userBlocks(...[1, 2, 3, 4].map(() => text(PLAIN)), text(UNREADABLE)) }),
      ),
    ).toStrictEqual(TOO_MANY);
    expect(
      checkCacheLayout(
        wire({
          messages: userBlocks(...[1, 2, 3, 4].map(() => text(PLAIN)), text(null)),
          cache_control: null,
        }),
      ),
    ).toStrictEqual(OK);
  });
});

describe('a longer lifetime comes before a shorter one', () => {
  it.each([
    ['5m', FIVE_MINUTES],
    ['no ttl', PLAIN],
  ])('refuses %s before 1h', (_name, short) => {
    expect(
      checkCacheLayout(wire({ messages: userBlocks(text(short), text(ONE_HOUR)) })),
    ).toStrictEqual(TTL_ORDER);
  });

  it('passes 1h before a shorter one', () => {
    for (const short of [FIVE_MINUTES, PLAIN]) {
      expect(
        checkCacheLayout(wire({ messages: userBlocks(text(ONE_HOUR), text(short)) })),
      ).toStrictEqual(OK);
    }
  });

  it('reads the wire order: tools, then system, then messages', () => {
    const marked = (toolMarker: unknown, systemMarker: unknown): AntRequest =>
      wire({ system: [text(systemMarker)], tools: [tool(toolMarker)] });
    expect(checkCacheLayout(marked(ONE_HOUR, PLAIN))).toStrictEqual(OK);
    expect(checkCacheLayout(marked(PLAIN, ONE_HOUR))).toStrictEqual(TTL_ORDER);
  });

  it("puts a tool result's nested blocks before the result's own breakpoint", () => {
    const result = (nested: unknown, own: unknown): AntRequest =>
      wire({
        messages: userBlocks({
          type: 'tool_result',
          tool_use_id: 't',
          content: [text(nested)],
          cache_control: own,
        }),
      });
    expect(checkCacheLayout(result(ONE_HOUR, PLAIN))).toStrictEqual(OK);
    expect(checkCacheLayout(result(PLAIN, ONE_HOUR))).toStrictEqual(TTL_ORDER);
  });

  it('keeps the request-level marker out of the order rule', () => {
    expect(
      checkCacheLayout(
        wire({ messages: userBlocks(text(PLAIN), text()), cache_control: ONE_HOUR }),
      ),
    ).toStrictEqual(OK);
  });
});

describe("the request-level marker agrees with the final block's", () => {
  const ending = (automatic: unknown, final: unknown): AntRequest =>
    wire({ messages: userBlocks(text(final)), cache_control: automatic });

  it('refuses a different lifetime, a missing ttl counting as five minutes', () => {
    expect(checkCacheLayout(ending(ONE_HOUR, FIVE_MINUTES))).toStrictEqual(AUTOMATIC);
    expect(checkCacheLayout(ending(PLAIN, ONE_HOUR))).toStrictEqual(AUTOMATIC);
  });

  it('passes equal lifetimes', () => {
    expect(checkCacheLayout(ending(ONE_HOUR, ONE_HOUR))).toStrictEqual(OK);
    expect(checkCacheLayout(ending(PLAIN, FIVE_MINUTES))).toStrictEqual(OK);
  });

  it('judges the last block of the last message only', () => {
    expect(
      checkCacheLayout(
        wire({ messages: userBlocks(text(ONE_HOUR), text()), cache_control: FIVE_MINUTES }),
      ),
    ).toStrictEqual(OK);
  });

  it('never refuses on a guess: an unreadable marker, or a final message with no blocks', () => {
    expect(checkCacheLayout(ending(ONE_HOUR, UNREADABLE))).toStrictEqual(OK);
    expect(checkCacheLayout(ending(UNREADABLE, FIVE_MINUTES))).toStrictEqual(OK);
    expect(
      checkCacheLayout(wire({ messages: userBlocks(text(UNREADABLE), text(ONE_HOUR)) })),
    ).toStrictEqual(OK);
    expect(
      checkCacheLayout(
        wire({
          system: [text(FIVE_MINUTES)],
          messages: [{ role: 'user', content: 'go' }],
          cache_control: ONE_HOUR,
        }),
      ),
    ).toStrictEqual(OK);
    expect(
      checkCacheLayout(wire({ messages: userBlocks(), cache_control: ONE_HOUR })),
    ).toStrictEqual(OK);
  });
});

describe('checkRequestCacheLayout judges the serialized wire, not the IR', () => {
  /** An IR whose one tool result holds a marked block, beside four other markers. */
  const withToolResult = (extra: readonly unknown[]): NormalizedRequest =>
    anthropicAdapter.requestIn({
      model: 'm',
      max_tokens: 8,
      system: [text(PLAIN)],
      tools: [tool(PLAIN)],
      messages: [
        { role: 'user', content: [text(PLAIN)] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'search', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't', content: [text(PLAIN), ...extra] },
            text(PLAIN),
          ],
        },
      ],
    });

  it('does not count a marker the serializer flattens away', () => {
    const request = withToolResult([]);
    expect(JSON.stringify(request).match(/"cacheControl"/g)).toHaveLength(5);
    expect(checkRequestCacheLayout(request)).toStrictEqual(OK);
  });

  it('counts the same marker on a nested block the serializer carries', () => {
    const image = { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } };
    expect(checkRequestCacheLayout(withToolResult([image]))).toStrictEqual(TOO_MANY);
  });

  it('judges the grouped tool-result turn as the wire carries it', () => {
    const grouped = (resultMarker: unknown, trailingMarker: unknown): NormalizedRequest => ({
      model: 'm',
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'a', name: 's', input: {} },
            { type: 'tool_use', id: 'b', name: 's', input: {} },
          ],
        },
        { role: 'tool', content: [{ type: 'tool_result', toolUseId: 'a', content: [] }] },
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolUseId: 'b',
              content: [],
              cacheControl: resultMarker as Record<string, unknown>,
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'on',
              ...(trailingMarker !== undefined
                ? { cacheControl: trailingMarker as Record<string, unknown> }
                : {}),
            },
          ],
        },
      ],
      cacheControl: ONE_HOUR,
      params: { maxOutputTokens: 8 },
    });
    // The trailing user text joins the tool results' turn, so IT is the final block.
    expect(checkRequestCacheLayout(grouped(FIVE_MINUTES, undefined))).toStrictEqual(OK);
    expect(checkRequestCacheLayout(grouped(ONE_HOUR, FIVE_MINUTES))).toStrictEqual(AUTOMATIC);
    expect(checkRequestCacheLayout(grouped(FIVE_MINUTES, ONE_HOUR))).toStrictEqual(TTL_ORDER);
  });

  it('judges a request that states no max_tokens, as an OpenAI client may', () => {
    const request = openaiAdapter.requestIn({
      model: 'm',
      messages: [{ role: 'user', content: 'go' }],
    });
    expect(request.params.maxOutputTokens).toBeUndefined();
    expect(checkRequestCacheLayout(request)).toStrictEqual(OK);
    expect(
      checkRequestCacheLayout({ ...request, cacheControl: PLAIN, stream: true }),
    ).toStrictEqual(OK);
  });
});

// BR-8: the layout rules judge the serialized wire, where a system-role entry of `messages` is
// a message like any other: its block counts as a breakpoint, and the trailing one is the
// final block the request-level marker is compared with.
describe('a system message inside the conversation (BR-8)', () => {
  const claudeCode = (over: Record<string, unknown> = {}): NormalizedRequest =>
    anthropicAdapter.requestIn({
      model: 'm',
      max_tokens: 8,
      system: [text(), text(PLAIN), text(PLAIN)],
      messages: [
        { role: 'user', content: 'Review the diff.' },
        { role: 'system', content: [text(PLAIN)] },
      ],
      ...over,
    });

  it('is ok for the shape Claude Code sends: three markers, the third on a system-role message', () => {
    const request = claudeCode();
    expect(JSON.stringify(request).match(/"cacheControl"/g)).toHaveLength(3);
    expect(checkRequestCacheLayout(request)).toStrictEqual(OK);
    const serialized = anthropicAdapter.requestOut(request) as AntRequest;
    expect(serialized.messages.at(-1)?.role).toBe('system');
    expect(checkCacheLayout(serialized)).toStrictEqual(OK);
  });

  it('counts its marker among the four breakpoints', () => {
    expect(checkRequestCacheLayout(claudeCode({ cache_control: PLAIN }))).toStrictEqual(OK);
    expect(
      checkRequestCacheLayout(claudeCode({ cache_control: PLAIN, tools: [tool(PLAIN)] })),
    ).toStrictEqual(TOO_MANY);
  });

  it('is the final block the request-level marker is compared with', () => {
    const ending = (automatic: unknown, final: unknown): NormalizedRequest =>
      claudeCode({
        cache_control: automatic,
        messages: [
          { role: 'user', content: [text(ONE_HOUR)] },
          { role: 'system', content: [text(final)] },
        ],
        system: [text()],
      });
    expect(checkRequestCacheLayout(ending(ONE_HOUR, FIVE_MINUTES))).toStrictEqual(AUTOMATIC);
    expect(checkRequestCacheLayout(ending(ONE_HOUR, ONE_HOUR))).toStrictEqual(OK);
    // the earlier user block is not the one compared: its marker agrees or not, it is ignored
    expect(checkRequestCacheLayout(ending(FIVE_MINUTES, undefined))).toStrictEqual(OK);
  });
});
