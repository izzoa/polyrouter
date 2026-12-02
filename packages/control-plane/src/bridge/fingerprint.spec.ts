// add-batch-bridge task 4.1: the fingerprint ignores transport fields and the requested output
// budget, tells apart everything else that distinguishes a request, is stable across versions of
// polyrouter's own request representation (it imports none), and matches across a version
// change for one claim lifetime.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_VERSION_GRACE_MS,
  FINGERPRINT_V1,
  FINGERPRINT_VERSIONS,
  bridgeKeys,
  canonicalWireBody,
  type BridgeKeyInput,
  type FingerprintVersion,
} from './fingerprint';

const SECRET = 'a'.repeat(64);
const NOW = new Date('2026-12-01T12:00:00.000Z');

const body = (): Record<string, unknown> => ({
  model: 'overnight',
  max_tokens: 32_000,
  stream: true,
  stream_options: { include_usage: true },
  messages: [
    { role: 'system', content: 'You are terse.' },
    { role: 'user', content: [{ type: 'text', text: 'Summarise the repo.' }] },
  ],
  tools: [{ name: 'read', input_schema: { type: 'object', properties: { max_tokens: 1 } } }],
  temperature: 0.5,
});

const input = (over: Partial<BridgeKeyInput> = {}): BridgeKeyInput => ({
  secret: SECRET,
  owner: 'owner-1',
  agent: 'agent-1',
  tierKey: 'overnight',
  protocol: 'anthropic',
  wireBody: body(),
  headers: {},
  now: NOW,
  ...over,
});

/** The key of the one current version. */
const keyOf = (over: Partial<BridgeKeyInput> = {}): string => {
  const keys = bridgeKeys(input(over));
  expect(keys).toHaveLength(1);
  return keys[0] as string;
};

describe('canonicalWireBody', () => {
  it('drops exactly the four transport and budget fields, sorts keys at every depth, and writes no whitespace', () => {
    const wire = {
      zeta: 1,
      stream: false,
      stream_options: { include_usage: false },
      max_tokens: 5,
      max_completion_tokens: 6,
      alpha: { y: [3, { d: null, c: 'x' }], x: true },
    };
    expect(canonicalWireBody(wire).canonical).toBe(
      '{"alpha":{"x":true,"y":[3,{"c":"x","d":null}]},"zeta":1}',
    );
  });

  it('writes numbers as JSON.parse produced them, not as the client spelled them', () => {
    const a = canonicalWireBody(JSON.parse('{"t":1.0,"u":1.50,"v":1e2}')).canonical;
    const b = canonicalWireBody(JSON.parse('{"t":1,"u":1.5,"v":100}')).canonical;
    expect(a).toBe('{"t":1,"u":1.5,"v":100}');
    expect(a).toBe(b);
  });

  it('keeps array order (it is content) and a max_tokens nested below the top level', () => {
    expect(canonicalWireBody({ a: [2, 1] }).canonical).toBe('{"a":[2,1]}');
    expect(canonicalWireBody({ tools: [{ max_tokens: 9 }], max_tokens: 1 }).canonical).toBe(
      '{"tools":[{"max_tokens":9}]}',
    );
  });

  it('keeps a client key named __proto__ as content instead of losing it to the prototype setter', () => {
    const parsed = JSON.parse('{"__proto__":{"admin":true},"a":1}') as unknown;
    expect(canonicalWireBody(parsed).canonical).toBe('{"__proto__":{"admin":true},"a":1}');
    expect(canonicalWireBody(parsed).canonical).not.toBe(canonicalWireBody({ a: 1 }).canonical);
  });

  it('escapes strings the way JSON does, so a NUL in content cannot pass for a separator', () => {
    expect(canonicalWireBody({ a: 'x\u0000y"z' }).canonical).toBe('{"a":"x\\u0000y\\"z"}');
  });

  it('canonicalises a body that is not an object without throwing, and reports no budget', () => {
    expect(canonicalWireBody(null)).toEqual({ canonical: 'null', requestedMaxTokens: null });
    expect(canonicalWireBody([1, { b: 1, a: 2 }])).toEqual({
      canonical: '[1,{"a":2,"b":1}]',
      requestedMaxTokens: null,
    });
    expect(canonicalWireBody('text')).toEqual({ canonical: '"text"', requestedMaxTokens: null });
  });

  describe('the requested output budget', () => {
    const budget = (wire: Record<string, unknown>): number | null =>
      canonicalWireBody(wire).requestedMaxTokens;

    it('is max_tokens, or max_completion_tokens when both are present (as the translate module reads them)', () => {
      expect(budget({ max_tokens: 1024 })).toBe(1024);
      expect(budget({ max_completion_tokens: 2048 })).toBe(2048);
      expect(budget({ max_tokens: 1024, max_completion_tokens: 2048 })).toBe(2048);
    });

    it('is null when absent, and when not a positive integer that fits the column', () => {
      expect(budget({})).toBeNull();
      for (const bad of [0, -5, 1.5, 2 ** 31, '1024', null, true, [], {}, Number.NaN]) {
        expect(budget({ max_tokens: bad })).toBeNull();
      }
      expect(budget({ max_tokens: 2 ** 31 - 1 })).toBe(2 ** 31 - 1);
    });

    it('falls back to max_tokens when max_completion_tokens is unusable', () => {
      expect(budget({ max_tokens: 64, max_completion_tokens: 0 })).toBe(64);
    });
  });
});

describe('bridgeKeys', () => {
  it('is a 64-character lowercase hex HMAC', () => {
    expect(keyOf()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is pinned to a known digest, so any change to the derivation must become a new version', () => {
    // Golden value for FINGERPRINT_V1: editing the label, the message layout, the separator, the
    // canonical form or the removed fields changes it, and that edit is a v2, never this test.
    expect(
      keyOf({
        wireBody: { model: 'overnight', messages: [{ role: 'user', content: 'hi' }] },
        headers: { 'x-claude-code-session-id': 's-1' },
      }),
    ).toBe('7ded76c44b768136afdc0ae7e63d92046137269a4b34afa62a8c9ec95bc68c20');
  });

  describe('what it ignores', () => {
    it('flipping stream, adding or removing stream_options, or lowering max_tokens keeps the key', () => {
      const base = keyOf();
      const flipped = body();
      flipped['stream'] = false;
      expect(keyOf({ wireBody: flipped })).toBe(base);

      const noStreamOptions = body();
      delete noStreamOptions['stream_options'];
      expect(keyOf({ wireBody: noStreamOptions })).toBe(base);

      const addedStreamOptions = { ...body(), stream_options: { include_usage: false, x: 1 } };
      expect(keyOf({ wireBody: addedStreamOptions })).toBe(base);

      const lowered = { ...body(), max_tokens: 8_000 };
      expect(keyOf({ wireBody: lowered })).toBe(base);

      const spelled = body();
      delete spelled['max_tokens'];
      expect(keyOf({ wireBody: { ...spelled, max_completion_tokens: 100 } })).toBe(base);
      expect(keyOf({ wireBody: spelled })).toBe(base);
    });

    it('reordering keys at any depth keeps the key', () => {
      const reordered = {
        temperature: 0.5,
        tools: [{ input_schema: { properties: { max_tokens: 1 }, type: 'object' }, name: 'read' }],
        messages: [
          { content: 'You are terse.', role: 'system' },
          { content: [{ text: 'Summarise the repo.', type: 'text' }], role: 'user' },
        ],
        model: 'overnight',
      };
      expect(keyOf({ wireBody: reordered })).toBe(keyOf());
    });

    it('the key follows the parsed value, not the client spelling of a number', () => {
      expect(keyOf({ wireBody: JSON.parse('{"t":1.0,"model":"m"}') })).toBe(
        keyOf({ wireBody: JSON.parse('{"model":"m","t":1}') }),
      );
    });

    it('any header outside the allow-list is ignored', () => {
      const base = keyOf();
      expect(
        keyOf({
          headers: {
            authorization: 'Bearer poly_x',
            'user-agent': 'claude-cli/2.0',
            'x-stainless-retry-count': '0',
            'x-polyrouter-bridge-fresh': '1',
            'x-polyrouter-bridge-hold': '30',
            'x-claude-code-other': 'q',
          },
        }),
      ).toBe(base);
    });

    it('an allow-listed header with an empty value names nothing and is ignored', () => {
      expect(keyOf({ headers: { 'x-claude-code-session-id': '' } })).toBe(keyOf());
    });

    // add-batch-admission-limits task 13.7 (design D17 "Claim identity", A5): a retry that adds,
    // drops or changes `x-polyrouter-cache-ttl` must key the same, so it attaches to the open
    // claim and buys no second batch.
    describe('the cache-lifetime header (add-batch-admission-limits D17)', () => {
      const HEADER = 'x-polyrouter-cache-ttl';
      /** A body that carries plain and 1-hour markers, the one thing the header is about. */
      const marked = (): Record<string, unknown> => ({
        model: 'overnight',
        max_tokens: 32_000,
        system: [{ type: 'text', text: 'You are terse.', cache_control: { type: 'ephemeral' } }],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Summarise.', cache_control: { type: 'ephemeral', ttl: '1h' } },
            ],
          },
        ],
      });

      it.each([
        ['keep', 'keep'],
        ['Keep', 'Keep'],
        [' keep ', ' keep '],
        ['1h', '1h'],
        ['5m', '5m'],
        ['a repeated keep, joined', 'keep,keep'],
        ['a repeated keep, as a list', ['keep', 'keep']],
        ['an empty value', ''],
      ] as const)(
        'one wire body keys the same with the header set to %s as without it',
        (_l, v) => {
          for (const wireBody of [body(), marked()]) {
            expect(keyOf({ wireBody, headers: { [HEADER]: v } })).toBe(keyOf({ wireBody }));
          }
        },
      );

      it('keys the same beside an allow-listed header: the Claude Code ids still tell sessions apart', () => {
        const session = { 'x-claude-code-session-id': 's-1' };
        expect(keyOf({ headers: { ...session, [HEADER]: 'keep' } })).toBe(
          keyOf({ headers: session }),
        );
        expect(
          keyOf({ headers: { 'x-claude-code-session-id': 's-2', [HEADER]: 'keep' } }),
        ).not.toBe(keyOf({ headers: { ...session, [HEADER]: 'keep' } }));
      });

      it('every version computes the same keys with and without the header', () => {
        const without = bridgeKeys(input({ wireBody: marked() }));
        const withIt = bridgeKeys(input({ wireBody: marked(), headers: { [HEADER]: 'keep' } }));
        expect(withIt).toEqual(without);
      });

      it('the allow-list is exactly the two Claude Code ids, so the header cannot join it unseen', () => {
        expect([...FINGERPRINT_V1.allowHeaders]).toEqual([
          'x-claude-code-agent-id',
          'x-claude-code-session-id',
        ]);
        for (const version of FINGERPRINT_VERSIONS) {
          expect(version.allowHeaders).not.toContain(HEADER);
        }
      });
    });
  });

  describe('what it distinguishes', () => {
    const base = keyOf();

    it.each([
      ['the owner', { owner: 'owner-2' }],
      ['the agent', { agent: 'agent-2' }],
      ['the tier key', { tierKey: 'daytime' }],
      ['the protocol', { protocol: 'openai' }],
      ['the instance secret', { secret: 'b'.repeat(64) }],
      ['a different model field', { wireBody: { ...body(), model: 'other' } }],
      [
        'a different message',
        { wireBody: { ...body(), messages: [{ role: 'user', content: 'Summarise.' }] } },
      ],
      ['a different parameter', { wireBody: { ...body(), temperature: 0.6 } }],
      [
        'a max_tokens nested in a tool schema, which is content',
        {
          wireBody: {
            ...body(),
            tools: [
              { name: 'read', input_schema: { type: 'object', properties: { max_tokens: 2 } } },
            ],
          },
        },
      ],
      [
        'a reordered array, which is content',
        { wireBody: { ...body(), messages: [...(body()['messages'] as unknown[])].reverse() } },
      ],
    ] as Array<[string, Partial<BridgeKeyInput>]>)('%s changes it', (_label, over) => {
      expect(keyOf(over)).not.toBe(base);
    });

    it('each allow-listed Claude Code header changes it, and the two are distinct from each other', () => {
      const session = keyOf({ headers: { 'x-claude-code-session-id': 'abc' } });
      const agent = keyOf({ headers: { 'x-claude-code-agent-id': 'abc' } });
      const both = keyOf({
        headers: { 'x-claude-code-session-id': 'abc', 'x-claude-code-agent-id': 'abc' },
      });
      expect(new Set([base, session, agent, both]).size).toBe(4);
    });

    it('two sessions with identical bodies stay distinct, and a retry with the same ids matches', () => {
      const first = keyOf({
        headers: { 'x-claude-code-session-id': 's-1', 'x-claude-code-agent-id': 'sub-1' },
      });
      const retry = keyOf({
        headers: { 'x-claude-code-agent-id': 'sub-1', 'x-claude-code-session-id': 's-1' },
      });
      const otherSession = keyOf({
        headers: { 'x-claude-code-session-id': 's-2', 'x-claude-code-agent-id': 'sub-1' },
      });
      const otherSubagent = keyOf({
        headers: { 'x-claude-code-session-id': 's-1', 'x-claude-code-agent-id': 'sub-2' },
      });
      expect(retry).toBe(first);
      expect(otherSession).not.toBe(first);
      expect(otherSubagent).not.toBe(first);
    });

    it('a repeated header is joined, so a list differs from its first element alone', () => {
      expect(keyOf({ headers: { 'x-claude-code-session-id': ['s-1', 's-2'] } })).toBe(
        keyOf({ headers: { 'x-claude-code-session-id': 's-1,s-2' } }),
      );
      expect(keyOf({ headers: { 'x-claude-code-session-id': ['s-1', 's-2'] } })).not.toBe(
        keyOf({ headers: { 'x-claude-code-session-id': 's-1' } }),
      );
    });

    it('a character moved across a field boundary changes it (the fields cannot run together)', () => {
      expect(keyOf({ owner: 'ab', agent: 'c' })).not.toBe(keyOf({ owner: 'a', agent: 'bc' }));
      expect(keyOf({ agent: 'x', tierKey: 'yz' })).not.toBe(keyOf({ agent: 'xy', tierKey: 'z' }));
      expect(keyOf({ tierKey: 'overnight', protocol: 'anthropic' })).not.toBe(
        keyOf({ tierKey: 'overnighta', protocol: 'nthropic' }),
      );
    });
  });

  describe('versions', () => {
    const SHIPPED = new Date('2027-03-01T00:00:00.000Z');
    const V2: FingerprintVersion = {
      id: 'v2',
      // A later canonicalisation that also stops ignoring `temperature` changes the key.
      removedFields: [...FINGERPRINT_V1.removedFields, 'temperature'],
      allowHeaders: FINGERPRINT_V1.allowHeaders,
      activeFrom: SHIPPED,
    };
    const versions = [FINGERPRINT_V1, V2];
    const at = (offsetMs: number): Date => new Date(SHIPPED.getTime() + offsetMs);
    const GRACE = 50 * 3_600_000;

    it('this build knows exactly v1, so a lookup computes one key', () => {
      expect(FINGERPRINT_VERSIONS).toEqual([FINGERPRINT_V1]);
      expect(bridgeKeys(input())).toHaveLength(1);
    });

    it('a version change yields both keys inside the grace period, the new one first, and only the new one after it', () => {
      const v1Key = keyOf();
      const inside = bridgeKeys(input({ versions, now: at(GRACE - 1), graceMs: GRACE }));
      expect(inside).toHaveLength(2);
      expect(inside[1]).toBe(v1Key);
      expect(inside[0]).not.toBe(v1Key);

      expect(bridgeKeys(input({ versions, now: at(0), graceMs: GRACE }))).toHaveLength(2);
      const after = bridgeKeys(input({ versions, now: at(GRACE), graceMs: GRACE }));
      expect(after).toEqual([inside[0]]);
      expect(bridgeKeys(input({ versions, now: at(30 * 24 * 3_600_000), graceMs: GRACE }))).toEqual(
        after,
      );
    });

    it("each version's key uses its own label, version token and removed fields", () => {
      const [v2Key] = bridgeKeys(input({ versions, now: at(GRACE), graceMs: GRACE }));
      const v1Key = keyOf();
      expect(v2Key).not.toBe(v1Key);
      // Under v2 `temperature` is ignored, so changing it keeps the v2 key and moves the v1 key.
      const warmer = { ...body(), temperature: 0.9 };
      expect(
        bridgeKeys(input({ versions, now: at(GRACE), graceMs: GRACE, wireBody: warmer }))[0],
      ).toBe(v2Key);
      expect(keyOf({ wireBody: warmer })).not.toBe(v1Key);
    });

    it('uses the stock claim lifetime when no grace is given', () => {
      expect(DEFAULT_VERSION_GRACE_MS).toBe(GRACE);
      expect(bridgeKeys(input({ versions, now: at(GRACE - 1) }))).toHaveLength(2);
      expect(bridgeKeys(input({ versions, now: at(GRACE) }))).toHaveLength(1);
    });

    it('a chain keeps each superseded version for one grace after ITS successor shipped', () => {
      const V3: FingerprintVersion = {
        ...V2,
        id: 'v3',
        removedFields: [...V2.removedFields, 'top_p'],
        activeFrom: at(GRACE / 2),
      };
      const chain = [FINGERPRINT_V1, V2, V3];
      // v1 is in grace until SHIPPED + GRACE, v2 until v3.activeFrom + GRACE.
      expect(
        bridgeKeys(input({ versions: chain, now: at(GRACE / 2), graceMs: GRACE })),
      ).toHaveLength(3);
      expect(bridgeKeys(input({ versions: chain, now: at(GRACE), graceMs: GRACE }))).toHaveLength(
        2,
      );
      expect(
        bridgeKeys(input({ versions: chain, now: at(GRACE / 2 + GRACE), graceMs: GRACE })),
      ).toHaveLength(1);
    });

    it('a version list with no entry is a defect, not an empty lookup', () => {
      expect(() => bridgeKeys(input({ versions: [] }))).toThrow('no fingerprint version');
    });
  });
});

describe('the fingerprint is stable across an IR change (it is pure)', () => {
  const source = readFileSync(join(__dirname, 'fingerprint.ts'), 'utf8');
  const specifiers = [
    ...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/gms),
  ].map((m) => m[1] as string);

  it('reads its import list: node:crypto and nothing else', () => {
    expect(specifiers).toEqual(['node:crypto']);
    expect(source).not.toMatch(/\brequire\s*\(/);
    expect(source).not.toMatch(/\bimport\s*\(/);
  });

  it('imports nothing from the translate module, the IR, the data plane, a database or a network', () => {
    const forbidden = [
      /translate/i,
      /normalized/i,
      /\bir\b/i,
      /data-plane/,
      /@polyrouter\//,
      /^(?:node:)?(?:https?|net|dns|fs|child_process)$/,
      /^(?:undici|ioredis|redis|pg|drizzle-orm)(?:\/|$)/,
      /^\.\.?\//,
    ];
    for (const spec of specifiers) {
      for (const re of forbidden)
        expect({ spec, matched: re.test(spec) }).toEqual({ spec, matched: false });
    }
  });

  it('makes no network, database or clock call', () => {
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/Date\.now\s*\(/);
    expect(source).not.toMatch(/new Date\s*\(/);
    expect(source).not.toMatch(/Math\.random\s*\(/);
  });

  it('computes the same key for the same wire body whatever else polyrouter does to the request', () => {
    // The key is a function of the wire body alone: a request representation that changes
    // between releases (a field added to or removed from the IR) cannot reach it.
    const wire = body();
    const before = bridgeKeys(input({ wireBody: wire }));
    const after = bridgeKeys(input({ wireBody: JSON.parse(JSON.stringify(wire)) as unknown }));
    expect(after).toEqual(before);
  });
});

// add-batch-admission-limits task 14.12 (design D18 "Not touched", R7): a `role: "system"` entry
// inside `messages` is part of the client's wire body like any other message, so its key is the
// one this build and every earlier one computes from that body alone. The translator now carries
// the entry instead of re-roling it to `assistant`; if the key ever depended on that, a deploy
// would make a waiting turn's retry miss its open job and pay for the batch twice. The literals
// below were computed by an independent re-implementation of the documented algorithm (a
// per-version HMAC key, then an HMAC over the NUL-joined fields), not by this module, so a change
// that moves the key moves a value pinned in the spec.
describe('a system-role entry in messages (add-batch-admission-limits D18 R7)', () => {
  /** The shape Claude Code 2.1.333 sends (probe P-K1): three system blocks (markers on the second
   * and third), a `user` turn, then a `system` entry that is the LAST message and carries a
   * marker. `stream` and `max_tokens` are the two fields the fingerprint ignores. */
  const claudeCode = (
    reminder = 'Reminder: the working tree is clean.',
  ): Record<string, unknown> => ({
    model: 'overnight',
    max_tokens: 32_000,
    stream: true,
    system: [
      { type: 'text', text: 'x-billing: plan=pro' },
      { type: 'text', text: 'You are a code reviewer.', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Answer in short sentences.', cache_control: { type: 'ephemeral' } },
    ],
    messages: [
      { role: 'user', content: 'Review the diff.' },
      {
        role: 'system',
        content: [{ type: 'text', text: reminder, cache_control: { type: 'ephemeral' } }],
      },
    ],
  });

  /** The canonical body of `claudeCode()`: sorted keys at every depth, no whitespace, `stream`
   * and `max_tokens` removed, and the entry's `role` still `system`. */
  const CANONICAL =
    '{"messages":[{"content":"Review the diff.","role":"user"},' +
    '{"content":[{"cache_control":{"type":"ephemeral"},"text":"Reminder: the working tree is clean.","type":"text"}],"role":"system"}],' +
    '"model":"overnight",' +
    '"system":[{"text":"x-billing: plan=pro","type":"text"},' +
    '{"cache_control":{"type":"ephemeral"},"text":"You are a code reviewer.","type":"text"},' +
    '{"cache_control":{"type":"ephemeral"},"text":"Answer in short sentences.","type":"text"}]}';
  /** `bridgeKeys` of `claudeCode()` under SECRET, owner-1, agent-1, tier `overnight`, protocol
   * `anthropic`, no allow-listed header, `bridge-fp/v1`. */
  const KEY = 'd849adb70d8440d8f043a21b76e27f093a53f5ec56efc1bf15cb2328eb777e67';
  /** The same body with the entry's text `Reminder: the working tree is dirty.`. */
  const CHANGED_REMINDER_KEY = 'a20b11d7d8afa5bc5d7ae9e27b81826c24b965386dccd26996fa9dbebd7efaae';

  it('the canonical body keeps the entry as the client wrote it, `role: "system"` included', () => {
    expect(canonicalWireBody(claudeCode()).canonical).toBe(CANONICAL);
  });

  it('is keyed to a literal digest computed from the wire body alone', () => {
    expect(keyOf({ wireBody: claudeCode() })).toBe(KEY);
  });

  it('the same body re-sent keys the same, from a fresh parse, with the ignored fields changed', () => {
    const resent = JSON.parse(JSON.stringify(claudeCode())) as Record<string, unknown>;
    resent['stream'] = false;
    resent['max_tokens'] = 8;
    expect(keyOf({ wireBody: resent })).toBe(KEY);
  });

  it('the one current version computes exactly this one key', () => {
    expect(bridgeKeys(input({ wireBody: claudeCode() }))).toEqual([KEY]);
  });

  it('a changed reminder is a different key (a new request, by design: R7)', () => {
    const changed = claudeCode('Reminder: the working tree is dirty.');
    expect(keyOf({ wireBody: changed })).toBe(CHANGED_REMINDER_KEY);
    expect(CHANGED_REMINDER_KEY).not.toBe(KEY);
  });

  it('the entry is part of the key: the body without it, and with it as another role, are other requests', () => {
    const withoutEntry = claudeCode();
    withoutEntry['messages'] = [{ role: 'user', content: 'Review the diff.' }];
    const asAssistant = JSON.parse(JSON.stringify(claudeCode())) as {
      messages: Array<{ role: string }>;
    };
    (asAssistant.messages[1] as { role: string }).role = 'assistant';
    const keys = new Set([
      keyOf({ wireBody: claudeCode() }),
      keyOf({ wireBody: withoutEntry }),
      keyOf({ wireBody: asAssistant }),
    ]);
    expect(keys.size).toBe(3);
  });
});
