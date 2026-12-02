// add-bridge-cache-policy task 4.2: the one cache transform the bridge applies. Every case
// builds the IR from a wire body with the Anthropic `requestIn`, hands the transform a
// deep-frozen input (a mutation throws), and judges the result by what reaches the wire.
import { anthropicAdapter } from './anthropic';
import { openaiAdapter } from './openai';
import {
  applyCachePolicy,
  cacheMarkerLifetime,
  cacheMarkersOf,
  cacheTtlOf,
  type CachePolicyResult,
} from './cache-policy';
import type { NormalizedRequest } from './ir';

type Json = Record<string, unknown>;

const PLAIN = { type: 'ephemeral' } as const;
const ONE_HOUR = { type: 'ephemeral', ttl: '1h' } as const;
const FIVE_MINUTES = { type: 'ephemeral', ttl: '5m' } as const;

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const frozenIr = (body: Json): NormalizedRequest => deepFreeze(anthropicAdapter.requestIn(body));

const wireOf = (request: NormalizedRequest): unknown => anthropicAdapter.requestOut(request);

const oneHourPolicy = (request: NormalizedRequest): CachePolicyResult =>
  applyCachePolicy(request, { ttl: '1h', promptCacheKey: null });

/** The oracle, independent of the transform: the serialized wire with `ttl: "1h"` added to
 * every marker that states none. */
function withOneHour(wire: unknown): unknown {
  if (Array.isArray(wire)) return wire.map(withOneHour);
  if (typeof wire !== 'object' || wire === null) return wire;
  return Object.fromEntries(
    Object.entries(wire).map(([key, value]) => [
      key,
      key === 'cache_control' && typeof value === 'object' && value !== null
        ? { ttl: '1h', ...value }
        : withOneHour(value),
    ]),
  );
}

const body = (over: Json = {}): Json => ({
  model: 'claude-sonnet-5-5',
  max_tokens: 64,
  messages: [{ role: 'user', content: 'Find it.' }],
  ...over,
});

const text = (value: string, cacheControl?: unknown): Json => ({
  type: 'text',
  text: value,
  ...(cacheControl !== undefined ? { cache_control: cacheControl } : {}),
});

const tool = (cacheControl?: unknown): Json => ({
  name: 'search',
  description: 'Search',
  input_schema: { type: 'object', properties: {} },
  ...(cacheControl !== undefined ? { cache_control: cacheControl } : {}),
});

/** One marker on a tool, a system block, a user block and the request level. */
const fourMarkers = (marker: unknown): Json =>
  body({
    tools: [tool(marker)],
    system: [text('Be terse.', marker)],
    messages: [{ role: 'user', content: [text('Find it.', marker)] }],
    cache_control: marker,
  });

/** An assistant tool call, then a tool result (with `content`) and trailing user text in one
 * user turn: the shape the serializer regroups. */
const toolTurn = (content: unknown, resultMarker?: unknown, textMarker?: unknown): Json =>
  body({
    messages: [
      { role: 'user', content: 'Find it.' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'search', input: {} }] },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_1',
            content,
            ...(resultMarker !== undefined ? { cache_control: resultMarker } : {}),
          },
          text('Go on.', textMarker),
        ],
      },
    ],
  });

describe('applyCachePolicy at 1h: plain markers are upgraded in place', () => {
  it('upgrades a tool, a system, a user-block and the request-level marker, and nothing else', () => {
    const input = frozenIr(fourMarkers(PLAIN));
    const { request, report } = oneHourPolicy(input);

    expect(report).toStrictEqual({
      outcome: 'applied',
      upgraded: 4,
      carries1h: true,
      keyApplied: false,
    });
    expect(wireOf(request)).toStrictEqual(withOneHour(wireOf(input)));
    expect(cacheMarkersOf(request)).toStrictEqual([ONE_HOUR, ONE_HOUR, ONE_HOUR, ONE_HOUR]);
    expect(cacheTtlOf(request)).toBe('1h');
  });

  it('reports markers that all say one hour as unchanged, byte-identical on the wire', () => {
    const input = frozenIr(fourMarkers(ONE_HOUR));
    const { request, report } = oneHourPolicy(input);

    expect(report).toMatchObject({ outcome: 'unchanged', upgraded: 0, carries1h: true });
    expect(JSON.stringify(wireOf(request))).toBe(JSON.stringify(wireOf(input)));
  });

  it('upgrades a mix of default and one-hour markers as a whole, regrouped positions included', () => {
    // The default marker comes first in wire order, so upgrading anything less than all of
    // them would leave a five-minute entry ahead of a one-hour one.
    const input = frozenIr(toolTurn('found', PLAIN, ONE_HOUR));
    const { request, report } = oneHourPolicy(input);

    expect(report).toMatchObject({ outcome: 'applied', upgraded: 1, carries1h: true });
    expect(cacheMarkersOf(request)).toStrictEqual([ONE_HOUR, ONE_HOUR]);
    expect(wireOf(request)).toStrictEqual(withOneHour(wireOf(input)));

    const reversed = oneHourPolicy(
      frozenIr(
        body({
          system: [text('Be terse.', ONE_HOUR)],
          messages: [{ role: 'user', content: [text('a', PLAIN), text('b', PLAIN)] }],
        }),
      ),
    );
    expect(cacheMarkersOf(reversed.request)).toStrictEqual([ONE_HOUR, ONE_HOUR, ONE_HOUR]);
    expect(reversed.report).toMatchObject({ outcome: 'applied', upgraded: 2 });
  });

  it('upgrades a request-level marker on its own, and leaves an explicit 5m one', () => {
    const plain = oneHourPolicy(frozenIr(body({ cache_control: PLAIN })));
    expect(plain.report).toMatchObject({ outcome: 'applied', upgraded: 1 });
    expect(plain.request.cacheControl).toStrictEqual(ONE_HOUR);

    const input = frozenIr(body({ cache_control: FIVE_MINUTES }));
    const five = oneHourPolicy(input);
    expect(five.report).toMatchObject({ outcome: 'unchanged', upgraded: 0, carries1h: false });
    expect(five.request).toStrictEqual(input);
  });
});

describe('applyCachePolicy at 1h: only the markers the wire carries', () => {
  it('neither reads nor upgrades a marker on a block the serializer flattens away', () => {
    const input = frozenIr(toolTurn([text('a', PLAIN), text('b', FIVE_MINUTES)], undefined, PLAIN));
    // The IR really holds them: the case is not vacuous.
    expect(JSON.stringify(input)).toContain('"ttl":"5m"');
    expect(JSON.stringify(wireOf(input))).not.toContain('"ttl":"5m"');

    const { request, report } = oneHourPolicy(input);
    // The flattened block's explicit 5m does not stop the top-level marker's upgrade.
    expect(report).toMatchObject({ outcome: 'applied', upgraded: 1 });
    expect(cacheMarkersOf(request)).toStrictEqual([ONE_HOUR]);
    expect(wireOf(request)).toStrictEqual(withOneHour(wireOf(input)));
    // Untouched in the IR too: the nested subtree is shared, not rewritten.
    expect(request.messages[2]).toBe(input.messages[2]);
  });

  it('reads and upgrades a nested marker the serializer does carry', () => {
    const image = { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } };
    const input = frozenIr(toolTurn([image, text('caption', PLAIN)], PLAIN));
    const { request, report } = oneHourPolicy(input);

    expect(report).toMatchObject({ outcome: 'applied', upgraded: 2 });
    expect(wireOf(request)).toStrictEqual(withOneHour(wireOf(input)));
    expect(JSON.stringify(wireOf(request))).toContain(
      '"text":"caption","cache_control":{"type":"ephemeral","ttl":"1h"}',
    );
  });

  it('skips what a tool message holds beside its result, which the serializer drops', () => {
    const input = deepFreeze<NormalizedRequest>({
      model: 'm',
      messages: [
        {
          role: 'tool',
          content: [
            { type: 'tool_result', toolUseId: 'tu_1', content: [], cacheControl: PLAIN },
            { type: 'text', text: 'dropped', cacheControl: FIVE_MINUTES },
          ],
        },
      ],
      params: { maxOutputTokens: 8 },
    });

    const { request, report } = oneHourPolicy(input);
    expect(report).toMatchObject({ outcome: 'applied', upgraded: 1 });
    expect(cacheMarkersOf(request)).toStrictEqual([ONE_HOUR]);
  });

  it('walks markers in wire order: tools, system, messages as grouped, then request-level', () => {
    const tag = (id: string): Json => ({ type: 'ephemeral', id });
    const image = { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } };
    const input = frozenIr({
      cache_control: tag('request'),
      messages: [
        { role: 'user', content: [text('go', tag('first'))] },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu_1',
              name: 'search',
              input: {},
              cache_control: tag('call'),
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_1',
              content: [image, text('x', tag('nested'))],
              cache_control: tag('result'),
            },
            text('then', tag('trailing')),
          ],
        },
      ],
      system: [text('s', tag('system'))],
      tools: [tool(tag('tool'))],
      model: 'm',
      max_tokens: 8,
    });

    expect(cacheMarkersOf(input).map((m) => (m as Json)['id'])).toStrictEqual([
      'tool',
      'system',
      'first',
      'call',
      'nested',
      'result',
      'trailing',
      'request',
    ]);
  });
});

describe("applyCachePolicy at 1h: a client's own choice is never changed", () => {
  it('leaves everything when any marker is an explicit 5m', () => {
    const input = frozenIr(
      body({
        system: [text('s', PLAIN)],
        messages: [{ role: 'user', content: [text('a', FIVE_MINUTES), text('b', PLAIN)] }],
      }),
    );
    const { request, report } = oneHourPolicy(input);

    expect(report).toStrictEqual({
      outcome: 'unchanged',
      upgraded: 0,
      carries1h: false,
      keyApplied: false,
    });
    expect(request).toStrictEqual(input);
    expect(cacheTtlOf(request)).toBe('5m');
  });

  it.each([
    ['an unknown type', { type: 'persistent' }],
    ['an unknown ttl', { type: 'ephemeral', ttl: '2h' }],
    ['an extra key', { type: 'ephemeral', scope: 'global' }],
    ['no type', { ttl: '1h' }],
    ['not an object', 'ephemeral'],
  ])('leaves everything beside a marker it cannot read (%s)', (_name, marker) => {
    const input = frozenIr(
      body({
        system: [text('s', PLAIN)],
        messages: [{ role: 'user', content: [text('a', marker), text('b', PLAIN)] }],
      }),
    );
    const { request, report } = oneHourPolicy(input);

    expect(report).toMatchObject({ outcome: 'unchanged', upgraded: 0 });
    expect(request).toStrictEqual(input);
    expect(JSON.stringify(wireOf(request))).toBe(JSON.stringify(wireOf(input)));
  });

  it.each([
    ['an Anthropic request with no cache_control', () => frozenIr(body({ system: 'Be terse.' }))],
    [
      'an OpenAI-protocol request routed to an Anthropic entry',
      () =>
        deepFreeze(
          openaiAdapter.requestIn({
            model: 'm',
            max_tokens: 8,
            messages: [
              { role: 'system', content: 'Be terse.' },
              { role: 'user', content: 'Find it.' },
            ],
          }),
        ),
    ],
    ['a null cache_control, the API spelling of none', () => frozenIr(fourMarkers(null))],
  ])('never gives a marker to %s', (_name, build) => {
    const input = build();
    const { request, report } = oneHourPolicy(input);

    expect(report).toMatchObject({ outcome: 'no_markers', upgraded: 0, carries1h: false });
    expect(JSON.stringify(wireOf(request))).toBe(JSON.stringify(wireOf(input)));
    expect(cacheTtlOf(request)).toBeNull();
  });
});

describe('applyCachePolicy: keep, the cache key and purity', () => {
  it('returns a keep request as sent', () => {
    const input = frozenIr(fourMarkers(PLAIN));
    const { request, report } = applyCachePolicy(input, { ttl: 'keep', promptCacheKey: null });

    expect(request).toBe(input);
    expect(report).toStrictEqual({
      outcome: 'unchanged',
      upgraded: 0,
      carries1h: false,
      keyApplied: false,
    });
    expect('promptCacheKey' in request).toBe(false);
  });

  it.each(['keep', '1h'] as const)('sets a passed cache key on the copy (ttl %s)', (ttl) => {
    const input = frozenIr(fourMarkers(PLAIN));
    const { request, report } = applyCachePolicy(input, { ttl, promptCacheKey: 'pck_abc' });

    expect(request.promptCacheKey).toBe('pck_abc');
    expect(report.keyApplied).toBe(true);
    expect('promptCacheKey' in input).toBe(false);
  });

  it("never mutates the caller's request and shares what it did not change", () => {
    const input = frozenIr(toolTurn('found', undefined, PLAIN));
    const before = structuredClone(input);
    const { request } = oneHourPolicy(input);

    expect(input).toStrictEqual(before);
    expect(request).not.toBe(input);
    expect(request.messages[0]).toBe(input.messages[0]);
    expect(request.messages[1]).toBe(input.messages[1]);
    expect(request.messages[3]).not.toBe(input.messages[3]);
    expect(request.params).toBe(input.params);
  });

  it('gives deeply equal results when run twice on the same input', () => {
    const input = frozenIr(fourMarkers(PLAIN));
    const options = { ttl: '1h', promptCacheKey: 'pck_abc' } as const;
    expect(applyCachePolicy(input, options)).toStrictEqual(applyCachePolicy(input, options));
  });
});

describe('the marker reading', () => {
  it.each([
    [PLAIN, 'unstated'],
    [FIVE_MINUTES, '5m'],
    [ONE_HOUR, '1h'],
    [{ type: 'persistent', ttl: '1h' }, 'unreadable'],
    [{ type: 'ephemeral', ttl: '1h', scope: 'global' }, 'unreadable'],
    [{ type: 'ephemeral', ttl: null }, 'unreadable'],
    [[], 'unreadable'],
  ])('reads %j as %s', (marker, lifetime) => {
    expect(cacheMarkerLifetime(marker)).toBe(lifetime);
  });

  it('reports 1h for any one-hour marker, 5m for markers without one, null for none', () => {
    const ttlOf = (...markers: unknown[]): string | null =>
      cacheTtlOf(
        frozenIr(body({ messages: [{ role: 'user', content: markers.map((m) => text('a', m)) }] })),
      );
    expect(ttlOf(PLAIN, ONE_HOUR)).toBe('1h');
    expect(ttlOf(PLAIN, FIVE_MINUTES)).toBe('5m');
    // An unreadable marker is still a marker, and never counts as one hour.
    expect(ttlOf({ type: 'persistent', ttl: '1h' })).toBe('5m');
    expect(ttlOf(undefined)).toBeNull();
  });
});

// BR-8: a message with `role: "system"` inside `messages` (Anthropic's mid-conversation system
// message; Claude Code 2.1.333 puts its third marker on one, probe P-K1). The policy and the
// walk read it like any message, so they needed no change; these cases make that a pin.
describe('a system message inside the conversation (BR-8)', () => {
  const REMINDER = 'The working tree is clean.';

  /** The Claude Code shape: markers on system blocks 2 and 3 and on the one text block of a
   * trailing system-role message. */
  const claudeCode = (...markers: [unknown, unknown, unknown]): Json =>
    body({
      system: [
        text('billing'),
        text('You are a code reviewer.', markers[0]),
        text('Answer briefly.', markers[1]),
      ],
      messages: [
        { role: 'user', content: 'Review the diff.' },
        { role: 'system', content: [text(REMINDER, markers[2])] },
      ],
    });

  /** A second, independent reading of the serialized wire: tools, system, messages. */
  function readWireMarkers(wire: unknown): unknown[] {
    const found: unknown[] = [];
    const root = wire as Json;
    const own = (node: Json): void => {
      if (node['cache_control'] !== undefined) found.push(node['cache_control']);
    };
    ((root['tools'] ?? []) as Json[]).forEach(own);
    if (Array.isArray(root['system'])) (root['system'] as Json[]).forEach(own);
    for (const message of root['messages'] as Json[]) {
      if (Array.isArray(message['content'])) (message['content'] as Json[]).forEach(own);
    }
    own(root);
    return found;
  }

  it('the marker walk and a reader of the wire report the same three markers, in order', () => {
    const ir = frozenIr(claudeCode(PLAIN, FIVE_MINUTES, ONE_HOUR));
    expect(cacheMarkersOf(ir)).toStrictEqual([PLAIN, FIVE_MINUTES, ONE_HOUR]);
    expect(readWireMarkers(wireOf(ir))).toStrictEqual([PLAIN, FIVE_MINUTES, ONE_HOUR]);
    const messages = (wireOf(ir) as { messages: { role: string }[] }).messages;
    expect(messages.at(-1)?.role).toBe('system');
  });

  it('reads the lifetime as before: a plain marker is five minutes, a one-hour one any other', () => {
    expect(cacheTtlOf(frozenIr(claudeCode(PLAIN, PLAIN, PLAIN)))).toBe('5m');
    expect(cacheTtlOf(frozenIr(claudeCode(PLAIN, PLAIN, ONE_HOUR)))).toBe('1h');
    expect(cacheTtlOf(frozenIr(claudeCode(undefined, undefined, PLAIN)))).toBe('5m');
    expect(cacheTtlOf(frozenIr(claudeCode(undefined, undefined, undefined)))).toBeNull();
  });

  it('under a one-hour policy all three markers carry ttl 1h, and nothing else moves', () => {
    const input = frozenIr(claudeCode(PLAIN, PLAIN, PLAIN));
    const { request, report } = oneHourPolicy(input);
    expect(report.outcome).toBe('applied');
    expect(report.upgraded).toBe(3);
    expect(cacheMarkersOf(request)).toStrictEqual([ONE_HOUR, ONE_HOUR, ONE_HOUR]);
    expect(readWireMarkers(wireOf(request))).toStrictEqual([ONE_HOUR, ONE_HOUR, ONE_HOUR]);
    expect(wireOf(request)).toStrictEqual(withOneHour(wireOf(input)));
    expect((wireOf(request) as { messages: { role: string }[] }).messages.at(-1)?.role).toBe(
      'system',
    );
  });

  it('upgrades the marker on a system-role message when it is the only one', () => {
    const input = frozenIr(claudeCode(undefined, undefined, PLAIN));
    const { request, report } = oneHourPolicy(input);
    expect(report.upgraded).toBe(1);
    expect(cacheMarkersOf(request)).toStrictEqual([ONE_HOUR]);
    expect(request.messages[1]?.role).toBe('system');
  });
});
