// add-batch-inference task 3.1: the streaming submission parser — ordering rule,
// bounds, per-item validation naming the first offending custom_id, translation
// through the same IR as a synchronous request, and the envelope switch.
import {
  BatchIngressError,
  TEXT_ONLY_RULE,
  parseBatchSubmission,
  type BatchIngressBounds,
} from './batch-ingress';

const enc = new TextEncoder();
// eslint-disable-next-line @typescript-eslint/require-await -- an async source by contract
async function* chunks(text: string, size = 5): AsyncGenerator<Uint8Array> {
  const bytes = enc.encode(text);
  for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
}

const BOUNDS: BatchIngressBounds = { maxItems: 100, maxBodyBytes: 1 << 20 };
const item = (id: string, body: Record<string, unknown> = {}) => ({
  custom_id: id,
  body: { messages: [{ role: 'user', content: `hi ${id}` }], max_tokens: 8, ...body },
});
const doc = (over: Record<string, unknown> = {}, ...items: unknown[]): string =>
  JSON.stringify({ endpoint: '/v1/chat/completions', model: 'gpt-4o', ...over, requests: items });

async function failure(text: string, bounds = BOUNDS): Promise<BatchIngressError> {
  try {
    await parseBatchSubmission(chunks(text), bounds);
  } catch (e) {
    if (e instanceof BatchIngressError) return e;
    throw e;
  }
  throw new Error('expected a BatchIngressError');
}

describe('parseBatchSubmission', () => {
  it('translates each item into the IR, keeps custom_ids and the chars/4 inputs, and reports bytes', async () => {
    const text = doc({}, item('a'), item('b', { max_tokens: 3, temperature: 0.5 }));
    const parsed = await parseBatchSubmission(chunks(text, 3), BOUNDS);
    expect(parsed.endpoint).toBe('/v1/chat/completions');
    expect(parsed.model).toBe('gpt-4o');
    expect(parsed.bytes).toBe(enc.encode(text).byteLength);
    expect(parsed.items.map((i) => i.customId)).toEqual(['a', 'b']);
    expect(parsed.items[0]!.request.messages[0]!.content).toEqual([{ type: 'text', text: 'hi a' }]);
    expect(parsed.items[0]!.maxOutputTokens).toBe(8);
    expect(parsed.items[1]!.maxOutputTokens).toBe(3);
    expect(parsed.items[1]!.request.params.temperature).toBe(0.5);
    expect(parsed.items[0]!.chars).toBe(Buffer.byteLength(JSON.stringify(item('a'))));
  });

  it('parses Anthropic-shaped items through the Anthropic client adapter and switches the envelope', async () => {
    const seen: string[] = [];
    const text = JSON.stringify({
      endpoint: '/v1/messages',
      model: 'claude-x',
      requests: [
        {
          custom_id: 'm1',
          body: {
            max_tokens: 5,
            system: 'Be terse.',
            messages: [{ role: 'user', content: 'hey' }],
          },
        },
      ],
    });
    const parsed = await parseBatchSubmission(chunks(text), BOUNDS, {
      onEndpoint: (e) => seen.push(e),
    });
    expect(seen).toEqual(['/v1/messages']);
    expect(parsed.items[0]!.request.system).toEqual([{ type: 'text', text: 'Be terse.' }]);
    // A failure after the endpoint is known renders in the endpoint's envelope.
    const err = await failure(
      JSON.stringify({
        endpoint: '/v1/messages',
        model: 'claude-x',
        requests: [{ custom_id: 'x', body: { messages: [], max_tokens: 1, stream: true } }],
      }),
    );
    expect(err.protocol).toBe('anthropic');
    expect(err.proxyError.code).toBe('batch_item_invalid');
  });

  // fix-tool-schema-null-keywords: a batch item goes through the same client requestIn as
  // a synchronous request, so a null tool-schema keyword is gone from the parsed IR. The
  // batch adapters serialize that IR through the requestOut the data-plane tests cover.
  it('drops a null required from an item tool schema on both endpoints (fix-tool-schema-null-keywords)', async () => {
    const schema = (): Record<string, unknown> =>
      JSON.parse(
        '{"type":"object","properties":{"a":{"type":"string"}},"required":null}',
      ) as Record<string, unknown>;
    const openai = JSON.stringify({
      endpoint: '/v1/chat/completions',
      model: 'gpt-4o',
      requests: [
        item('o1', {
          tools: [{ type: 'function', function: { name: 'finish', parameters: schema() } }],
        }),
      ],
    });
    const anthropic = JSON.stringify({
      endpoint: '/v1/messages',
      model: 'claude-x',
      requests: [
        {
          custom_id: 'm1',
          body: {
            max_tokens: 5,
            messages: [{ role: 'user', content: 'hey' }],
            tools: [{ name: 'finish', input_schema: schema() }],
          },
        },
      ],
    });
    for (const text of [openai, anthropic]) {
      const parsed = await parseBatchSubmission(chunks(text), BOUNDS);
      const params = parsed.items[0]!.request.tools![0]!.parameters;
      expect(Object.hasOwn(params, 'required')).toBe(false);
      expect(params).toStrictEqual({ type: 'object', properties: { a: { type: 'string' } } });
    }
  });

  it('refuses requests before endpoint/model without reading an item, in the OpenAI envelope', async () => {
    const err = await failure(
      JSON.stringify({ requests: [item('a')], endpoint: '/v1/chat/completions', model: 'm' }),
    );
    expect(err.protocol).toBe('openai');
    expect(err.proxyError.status).toBe(400);
    expect(err.proxyError.code).toBe('batch_invalid');
    expect(err.proxyError.publicMessage).toMatch(/precede requests/);
  });

  it('runs beforeItems once after the head and before the first item, honouring its bounds', async () => {
    let calls = 0;
    const parsed = await parseBatchSubmission(chunks(doc({}, item('ok'))), BOUNDS, {
      beforeItems: (head) => {
        calls += 1;
        expect(head).toEqual({ endpoint: '/v1/chat/completions', model: 'gpt-4o' });
        return Promise.resolve({ maxUpstreamItems: 1 });
      },
    });
    expect(calls).toBe(1);
    expect(parsed.items).toHaveLength(1);
    const over = await (async () => {
      try {
        await parseBatchSubmission(chunks(doc({}, item('a'), item('b'))), BOUNDS, {
          beforeItems: () => Promise.resolve({ maxUpstreamItems: 1 }),
        });
      } catch (e) {
        return e as BatchIngressError;
      }
      throw new Error('expected failure');
    })();
    expect(over.proxyError.code).toBe('batch_too_large');
    expect(over.proxyError.status).toBe(413);
  });

  it.each([
    ['stream: true', item('s1', { stream: true }), 's1', /stream: true/],
    ['n > 1', item('n2', { n: 2 }), 'n2', /n > 1/],
    ['a mismatched model', item('m3', { model: 'other' }), 'm3', /different from the batch model/],
    ['an invalid body', { custom_id: 'b4', body: { max_tokens: 1 } }, 'b4', /invalid body/],
    ['a non-object body', { custom_id: 'b5', body: 'text' }, 'b5', /object body/],
  ])(
    'rejects an item with %s naming the first offending custom_id',
    async (_label, bad, id, rule) => {
      const err = await failure(doc({}, item('fine'), bad, item('never-read')));
      expect(err.proxyError.status).toBe(400);
      expect(err.proxyError.code).toBe('batch_item_invalid');
      expect(err.proxyError.publicMessage).toContain(`"${id}"`);
      expect(err.proxyError.publicMessage).toMatch(rule);
    },
  );

  it('rejects a duplicate custom_id, a missing one, and a provider-refused grammar', async () => {
    const dup = await failure(doc({}, item('same'), item('same')));
    expect(dup.proxyError.publicMessage).toMatch(/"same" duplicates/);
    const missing = await failure(doc({}, { body: {} }));
    expect(missing.proxyError.publicMessage).toMatch(/without a custom_id/);
    const grammar = await failure(doc({}, item('has space')), {
      ...BOUNDS,
      customIdPattern: /^[a-zA-Z0-9_-]{1,64}$/,
    });
    expect(grammar.proxyError.publicMessage).toMatch(
      /"has space" has a custom_id the provider does not accept/,
    );
  });

  it('refuses auto, an unknown endpoint, an empty requests array, and malformed JSON by name', async () => {
    expect((await failure(doc({ model: 'auto' }, item('a')))).proxyError.code).toBe(
      'batch_auto_not_allowed',
    );
    expect((await failure(doc({ model: 'AUTO' }, item('a')))).proxyError.code).toBe(
      'batch_auto_not_allowed',
    );
    expect(
      (await failure(doc({ endpoint: '/v1/embeddings' }, item('a')))).proxyError.publicMessage,
    ).toMatch(/endpoint must be one of/);
    expect((await failure(doc({}))).proxyError.publicMessage).toMatch(/non-empty array/);
    expect(
      (await failure('{"endpoint": "/v1/chat/completions", "model": "m", "requests": [{'))
        .proxyError.publicMessage,
    ).toMatch(/malformed JSON/);
    expect(
      (
        await failure(
          JSON.stringify({ endpoint: '/v1/chat/completions', model: 'm', requests: null }),
        )
      ).proxyError.publicMessage,
    ).toMatch(/non-empty array/);
  });

  it('enforces the item and byte bounds as a 413 and stops reading at the bound', async () => {
    const many = await failure(doc({}, item('1'), item('2'), item('3')), {
      ...BOUNDS,
      maxItems: 2,
    });
    expect(many.proxyError.status).toBe(413);
    expect(many.proxyError.publicMessage).toMatch(/more than 2 items/);
    let pulled = 0;
    const big = doc({}, item('x', { pad: 'y'.repeat(5_000) }));
    const counted = (async function* () {
      for await (const c of chunks(big, 100)) {
        pulled += c.byteLength;
        yield c;
      }
    })();
    const err = await (async () => {
      try {
        await parseBatchSubmission(counted, { ...BOUNDS, maxBodyBytes: 1_000 });
      } catch (e) {
        return e as BatchIngressError;
      }
      throw new Error('expected failure');
    })();
    expect(err.proxyError.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(1_100); // stopped at the bound, not at the end
  });

  it('ignores unknown top-level members such as metadata and completion_window', async () => {
    const parsed = await parseBatchSubmission(
      chunks(doc({ metadata: { run: 'nightly' }, completion_window: '24h' }, item('a'))),
      BOUNDS,
    );
    expect(parsed.items).toHaveLength(1);
  });
});

// prepare-bridge-seams task 3.2: a text-only batch API (OpenRouter's) refuses an image
// item at ingress, naming the first offending custom_id, before any job row exists. The
// test is the router's own vision demand, so an image is found wherever the IR holds one.
describe('parseBatchSubmission — a text-only batch API', () => {
  const TEXT_ONLY: BatchIngressBounds = { ...BOUNDS, textOnly: true };
  const imageUrl = { type: 'image_url', image_url: { url: 'https://example.test/cat.png' } };
  const imageData = {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,aGVsbG8=' },
  };
  const withImage = (id: string, part: Record<string, unknown> = imageUrl) =>
    item(id, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, part] }],
    });

  it('refuses an image in the second item, naming that custom_id, never the first', async () => {
    const err = await failure(doc({}, item('a'), withImage('img'), item('never-read')), TEXT_ONLY);
    expect(err.proxyError.status).toBe(400);
    expect(err.proxyError.code).toBe('batch_item_invalid');
    expect(err.protocol).toBe('openai');
    // The first item parsed (else it, not the second, would be named) and the second
    // is refused whole: the parser keeps nothing it refuses, and reads no further.
    expect(err.proxyError.publicMessage).toContain('"img"');
    expect(err.proxyError.publicMessage).not.toContain('"a"');
    expect(err.proxyError.publicMessage).not.toContain('never-read');
    expect(err.proxyError.publicMessage).toContain(TEXT_ONLY_RULE);
    expect(err.proxyError.publicMessage).toContain('text only');
    // The same first item alone is accepted: the rule is about the image, not the bound.
    const ok = await parseBatchSubmission(chunks(doc({}, item('a'))), TEXT_ONLY);
    expect(ok.items.map((i) => i.customId)).toEqual(['a']);
  });

  it('finds an image URL and an embedded image alike', async () => {
    for (const part of [imageUrl, imageData]) {
      const err = await failure(doc({}, withImage('p', part)), TEXT_ONLY);
      expect(err.proxyError.code).toBe('batch_item_invalid');
      expect(err.proxyError.publicMessage).toContain(TEXT_ONLY_RULE);
    }
  });

  it('parses the same document when the bound is not text-only (false or absent)', async () => {
    const text = doc({}, item('a'), withImage('img'));
    for (const bounds of [{ ...BOUNDS, textOnly: false }, BOUNDS]) {
      const parsed = await parseBatchSubmission(chunks(text), bounds);
      expect(parsed.items.map((i) => i.customId)).toEqual(['a', 'img']);
      expect(parsed.items[1]!.request.messages[0]!.content.map((b) => b.type)).toEqual([
        'text',
        'image',
      ]);
    }
  });

  it('refuses an image nested in a tool result, on either endpoint', async () => {
    const toolResult = item('tr', {
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shot', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: [imageUrl] },
      ],
    });
    const openai = await failure(doc({}, toolResult), TEXT_ONLY);
    expect(openai.proxyError.code).toBe('batch_item_invalid');
    expect(openai.proxyError.publicMessage).toContain('"tr"');
    expect(openai.proxyError.publicMessage).toContain(TEXT_ONLY_RULE);

    const anthropic = await failure(
      JSON.stringify({
        endpoint: '/v1/messages',
        model: 'claude-x',
        requests: [
          {
            custom_id: 'at',
            body: {
              max_tokens: 5,
              messages: [
                { role: 'user', content: 'go' },
                {
                  role: 'assistant',
                  content: [{ type: 'tool_use', id: 'c1', name: 'shot', input: {} }],
                },
                {
                  role: 'user',
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: 'c1',
                      content: [
                        {
                          type: 'image',
                          source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
      TEXT_ONLY,
    );
    expect(anthropic.protocol).toBe('anthropic');
    expect(anthropic.proxyError.publicMessage).toContain('"at"');
    expect(anthropic.proxyError.publicMessage).toContain(TEXT_ONLY_RULE);
  });

  it('accepts text, tool definitions, tool calls and text tool results', async () => {
    const plain = item('t', {
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'done' },
      ],
    });
    const parsed = await parseBatchSubmission(chunks(doc({}, plain)), TEXT_ONLY);
    expect(parsed.items).toHaveLength(1);
  });

  it('TEXT_ONLY_RULE is distinct from every other item rule parseItem can produce', async () => {
    // Drive every item-level refusal and collect its rule (the message minus the
    // `invalid batch item: ` taxonomy prefix and the `"<id>" ` / `an item without a
    // custom_id ` subject). A duplicate would let a client, and the bridge's own
    // mapping, mistake one cause for another.
    const rules: string[] = [];
    const ruleOf = (e: BatchIngressError): string =>
      e.proxyError.publicMessage
        .replace(/^invalid batch item: /, '')
        .replace(/^("[^"]*"|an item without a custom_id) /, '');
    const cases: Array<[string, BatchIngressBounds]> = [
      [doc({}, 'not an object'), TEXT_ONLY],
      [doc({}, { body: {} }), TEXT_ONLY],
      [doc({}, item('same'), item('same')), TEXT_ONLY],
      [doc({}, item('has space')), { ...TEXT_ONLY, customIdPattern: /^[a-z]{1,4}$/ }],
      [doc({}, { custom_id: 'b', body: 'text' }), TEXT_ONLY],
      [doc({}, item('s', { stream: true })), TEXT_ONLY],
      [doc({}, item('n', { n: 2 })), TEXT_ONLY],
      [doc({}, item('m', { model: 'other' })), TEXT_ONLY],
      [doc({}, { custom_id: 'i', body: { max_tokens: 1 } }), TEXT_ONLY],
    ];
    for (const [text, bounds] of cases) rules.push(ruleOf(await failure(text, bounds)));
    expect(new Set(rules).size).toBe(rules.length);
    const textOnly = ruleOf(await failure(doc({}, withImage('x')), TEXT_ONLY));
    expect(textOnly).toBe(TEXT_ONLY_RULE);
    expect(rules).not.toContain(TEXT_ONLY_RULE);
    // …and the whole set, rule included, has no duplicate.
    expect(new Set([...rules, textOnly]).size).toBe(rules.length + 1);
  });
});

// add-bridge-cache-policy D3: the cache-layout check belongs to the bridge's pre-flight alone. A
// `/v1/batches` item with a layout the provider would reject parses as it did before.
describe('parseBatchSubmission — cache markers are not judged', () => {
  it('parses an item with five breakpoints and a short lifetime before a long one', async () => {
    const block = (text: string, ttl?: string) => ({
      type: 'text',
      text,
      cache_control: { type: 'ephemeral', ...(ttl !== undefined ? { ttl } : {}) },
    });
    const content = [block('a'), block('b', '1h'), block('c'), block('d'), block('e')];
    const text = JSON.stringify({
      endpoint: '/v1/messages',
      model: 'claude-x',
      requests: [
        { custom_id: 'm1', body: { max_tokens: 5, messages: [{ role: 'user', content }] } },
      ],
    });
    const parsed = await parseBatchSubmission(chunks(text), BOUNDS);
    expect(parsed.items).toHaveLength(1);
    expect(
      parsed.items[0]!.request.messages[0]!.content.map((b) =>
        'cacheControl' in b ? b.cacheControl : undefined,
      ),
    ).toEqual(content.map((b) => b.cache_control));
  });
});

// add-batch-admission-limits task 14.13 (design D18 "Context", T-F4): an Anthropic-protocol item
// goes through the same `requestIn` as a synchronous request, so a `role: "system"` entry inside
// its `messages` is carried in place and an unknown role is refused as an invalid item, where the
// old translator re-roled either to `assistant`. Nothing is returned for a refused item, so
// nothing can reach an upstream.
describe('parseBatchSubmission — a system message inside the conversation (D18)', () => {
  const anthropicDoc = (...items: unknown[]): string =>
    JSON.stringify({ endpoint: '/v1/messages', model: 'claude-x', requests: items });
  const anthropicItem = (id: string, messages: unknown[], over: Record<string, unknown> = {}) => ({
    custom_id: id,
    body: { max_tokens: 5, messages, ...over },
  });
  const marker = { type: 'ephemeral' };
  const claudeCode = (id: string) =>
    anthropicItem(
      id,
      [
        { role: 'user', content: 'Review the diff.' },
        {
          role: 'system',
          content: [{ type: 'text', text: 'Reminder: the tree is clean.', cache_control: marker }],
        },
      ],
      { system: 'You are a code reviewer.' },
    );

  it('accepts a system-role entry and keeps it in place with its text and marker', async () => {
    const parsed = await parseBatchSubmission(chunks(anthropicDoc(claudeCode('cc'))), BOUNDS);
    const request = parsed.items[0]!.request;
    expect(request.messages.map((m) => m.role)).toEqual(['user', 'system']);
    expect(request.messages[1]!.content).toEqual([
      { type: 'text', text: 'Reminder: the tree is clean.', cacheControl: marker },
    ]);
    // The top-level prompt is still the request's `system`, not a message.
    expect(request.system).toEqual([{ type: 'text', text: 'You are a code reviewer.' }]);
  });

  it('keeps a system-role entry in the middle of the conversation between its neighbours', async () => {
    const text = anthropicDoc(
      anthropicItem('mid', [
        { role: 'user', content: 'one' },
        { role: 'system', content: 'The reviewer is on call.' },
        { role: 'assistant', content: 'two' },
        { role: 'user', content: 'three' },
      ]),
    );
    const parsed = await parseBatchSubmission(chunks(text), BOUNDS);
    expect(parsed.items[0]!.request.messages.map((m) => m.role)).toEqual([
      'user',
      'system',
      'assistant',
      'user',
    ]);
    expect(parsed.items[0]!.request.messages[1]!.content).toEqual([
      { type: 'text', text: 'The reviewer is on call.' },
    ]);
  });

  it('skips a system-role entry that holds nothing the IR can carry, and keeps the others in order', async () => {
    const text = anthropicDoc(
      anthropicItem('empty', [
        { role: 'user', content: 'one' },
        { role: 'system', content: [] },
        { role: 'assistant', content: 'two' },
        { role: 'user', content: 'three' },
      ]),
    );
    const parsed = await parseBatchSubmission(chunks(text), BOUNDS);
    expect(parsed.items[0]!.request.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
  });

  it.each([
    ['developer', 'developer'],
    ['tool', 'tool'],
    ['function', 'function'],
    ['empty', ''],
    ['an upper-case System', 'System'],
  ])(
    'refuses an item whose message role is %s as an invalid item, naming the item, and returns nothing',
    async (_label, role) => {
      const text = anthropicDoc(
        anthropicItem('fine', [{ role: 'user', content: 'ok' }]),
        anthropicItem('odd', [
          { role: 'user', content: 'one' },
          { role, content: 'a message with a role the wire does not define' },
          { role: 'user', content: 'two' },
        ]),
        anthropicItem('never-read', [{ role: 'user', content: 'x' }]),
      );
      const err = await failure(text);
      expect(err.protocol).toBe('anthropic');
      expect(err.proxyError.status).toBe(400);
      expect(err.proxyError.code).toBe('batch_item_invalid');
      expect(err.proxyError.publicMessage).toContain('"odd"');
      expect(err.proxyError.publicMessage).toMatch(/invalid body/);
      // The role is untrusted client text: the message names the item, never the role.
      if (role.length > 0) expect(err.proxyError.publicMessage).not.toContain(role);
      expect(err.proxyError.publicMessage).not.toContain('never-read');
    },
  );

  it('an OpenAI-endpoint item keeps merging a late system or developer message into the system prompt', async () => {
    // The asymmetry the golden pins (D18 T-F5): only an Anthropic client's position is kept.
    const text = doc(
      {},
      item('o', {
        messages: [
          { role: 'user', content: 'one' },
          { role: 'system', content: 'Reminder: answer in one word.' },
          { role: 'developer', content: 'Never use markdown.' },
          { role: 'user', content: 'two' },
        ],
      }),
    );
    const parsed = await parseBatchSubmission(chunks(text), BOUNDS);
    const request = parsed.items[0]!.request;
    expect(request.messages.map((m) => m.role)).toEqual(['user', 'user']);
    expect(request.system?.map((b) => (b.type === 'text' ? b.text : ''))).toEqual([
      'Reminder: answer in one word.',
      'Never use markdown.',
    ]);
  });
});
