import type { NormalizedMessage } from '@polyrouter/data-plane';
import { KEY_MATERIAL_MAX_CHARS, deriveConversationKey } from './conversation-key';

const user = (text: string): NormalizedMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
});
const assistant: NormalizedMessage = {
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
};

const derive = (over: Partial<Parameters<typeof deriveConversationKey>[0]> = {}): string | null =>
  deriveConversationKey({
    secret: 's3cret',
    owner: 'u1',
    agent: 'a1',
    header: undefined,
    messages: [user('PROMPT-SENTINEL')],
    ...over,
  });

describe('deriveConversationKey', () => {
  it('is stable across turns: only the first user message counts', () => {
    const later = [
      { role: 'system', content: [{ type: 'text', text: 'at 12:00' }] } as NormalizedMessage,
      user('PROMPT-SENTINEL'),
      assistant,
      user('and then'),
    ];
    expect(derive({ messages: later })).toBe(derive());
  });

  it('prefers a well-formed header, which survives a changed opening', () => {
    const a = derive({ header: 'sess-1' });
    expect(a).not.toBe(derive());
    expect(derive({ header: 'sess-1', messages: [user('compacted')] })).toBe(a);
    // The same text as a header value and as a message are different conversations.
    expect(derive({ header: 'PROMPT-SENTINEL' })).not.toBe(derive());
  });

  it.each(['', 'has space', 'x'.repeat(129), 'a/b', 'é'])(
    'reads a malformed header %j as absent',
    (header) => {
      expect(derive({ header })).toBe(derive());
    },
  );

  it('differs by owner, agent, opening and secret', () => {
    const keys = [
      derive(),
      derive({ owner: 'u2' }),
      derive({ agent: 'a2' }),
      derive({ agent: null }),
      derive({ messages: [user('another')] }),
      derive({ secret: 'other' }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('has no key when there is neither a header nor opening text', () => {
    const image = {
      role: 'user',
      content: [{ type: 'image', source: { type: 'url', url: 'https://x.test/i.png' } }],
    } as unknown as NormalizedMessage;
    expect(derive({ messages: [image] })).toBeNull();
    expect(derive({ messages: [assistant] })).toBeNull();
  });

  it('truncates a long opening, across blocks', () => {
    const head = 'y'.repeat(KEY_MATERIAL_MAX_CHARS);
    expect(derive({ messages: [user(`${head}tail-1`)] })).toBe(
      derive({ messages: [user(`${head}tail-2`)] }),
    );
    const two: NormalizedMessage = {
      role: 'user',
      content: [
        { type: 'text', text: head.slice(0, 10) },
        { type: 'text', text: `${head.slice(10)}tail` },
      ],
    };
    expect(derive({ messages: [two] })).toBe(derive({ messages: [user(head)] }));
  });

  it('contains neither the prompt nor the header', () => {
    for (const key of [derive(), derive({ header: 'HEADER-SENTINEL' })]) {
      expect(key).toMatch(/^sticky:v1:u1:a1:[0-9a-f]{32}$/);
      expect(key).not.toContain('SENTINEL');
    }
    expect(derive({ agent: null })).toMatch(/^sticky:v1:u1:-:[0-9a-f]{32}$/);
  });
});
