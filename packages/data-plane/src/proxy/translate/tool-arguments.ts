/** Parse a Responses `function_call`'s argument string, shared by both halves of that wire.
 * Malformed JSON is carried as a parse-error block, never thrown. */
import type { ToolUseBlock } from './ir';

export function parseToolArguments(callId: string, name: string, raw: unknown): ToolUseBlock {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {});
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return { type: 'tool_use', id: callId, name, input: parsed as Record<string, unknown> };
    }
  } catch {
    /* fall through to raw representation */
  }
  return { type: 'tool_use', id: callId, name, inputRaw: text, inputParseError: true };
}
