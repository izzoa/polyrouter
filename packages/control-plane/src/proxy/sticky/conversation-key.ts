import { createHmac } from 'node:crypto';
import type { NormalizedMessage } from '@polyrouter/data-plane';

/**
 * The sticky hold's conversation key (add-sticky-auto-routing D3). Pure: no I/O, no logging.
 *
 * The digest input is the client's `x-polyrouter-session` value when it is well formed, else the
 * first user message's text. The system prompt is deliberately NOT an input: harnesses put
 * timestamps and session ids into it, which would change the key on every turn. Neither the value
 * nor the digest may ever be logged, stored in Postgres or returned (invariant 8).
 */

export const SESSION_HEADER = 'x-polyrouter-session';
const SESSION_VALUE = /^[A-Za-z0-9._:-]{1,128}$/;
export const KEY_MATERIAL_MAX_CHARS = 4_096;
const KEY_LABEL = 'auto-sticky/v1';

export interface ConversationKeyInput {
  /** The owner id (user or org). */
  readonly owner: string;
  readonly agent: string | null;
  /** The raw `x-polyrouter-session` value; a malformed one reads as absent. */
  readonly header: string | undefined;
  readonly messages: readonly NormalizedMessage[];
}

/** The first user message's text blocks, concatenated and truncated. Empty when there is none. */
function firstUserText(messages: readonly NormalizedMessage[]): string {
  const first = messages.find((m) => m.role === 'user');
  if (first === undefined) return '';
  let text = '';
  for (const block of first.content) {
    if (block.type !== 'text') continue;
    text += block.text.slice(0, KEY_MATERIAL_MAX_CHARS - text.length);
    if (text.length >= KEY_MATERIAL_MAX_CHARS) break;
  }
  return text;
}

/** `sticky:v1:{owner}:{agent|-}:{32 hex}`, or null when there is nothing to key on. */
export function deriveConversationKey(
  input: ConversationKeyInput & { readonly secret: string },
): string | null {
  const header =
    input.header !== undefined && SESSION_VALUE.test(input.header) ? input.header : null;
  const material = header ?? firstUserText(input.messages);
  if (material === '') return null;
  // `h` and `m` keep a header value and a message with the same text apart.
  const kind = header !== null ? 'h' : 'm';
  const key = createHmac('sha256', input.secret).update(KEY_LABEL).digest();
  const digest = createHmac('sha256', key).update(`${kind}:${material}`).digest('hex').slice(0, 32);
  return `sticky:v1:${input.owner}:${input.agent ?? '-'}:${digest}`;
}
