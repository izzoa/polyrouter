/**
 * Canonicalizer for the golden contract suite. Byte-exact round-trip is
 * impossible and dishonest (providers carry fields the IR intentionally drops,
 * and equivalent encodings differ) — so the contract is
 *   canon(Out(In(x))) deep-equals canon(x).
 * `canon` neutralizes exactly the representational choices In/Out make
 * differently from a hand-authored fixture: content string ⟷ block array,
 * tool-argument JSON string ⟷ parsed object (whitespace/key-order), the
 * `max_tokens`/`max_completion_tokens` spelling, `stop` string ⟷ array — and
 * drops a known set of provider-only fields the IR does not model.
 */
import { assertNever } from './assert-never';
import type { Protocol } from './ir';

type Json = unknown;
type JsonObject = Record<string, Json>;

// `response_format`, `reasoning_effort` (OpenAI) and `cache_control`, `thinking`
// (Anthropic) are deliberately NOT dropped: they must round-trip on the same
// protocol (E2.4/E2.5). Crossing protocols they are dropped at the adapter (a
// documented loss — see golden/README.md), never mapped to a wrong value.
const DROP_KEYS = new Set([
  'object',
  'system_fingerprint',
  'logprobs',
  'service_tier',
  'stream_options',
  'n',
  'user',
  'metadata',
  'seed',
]);

function isObject(v: Json): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function tryParseJson(s: string): Json {
  try {
    return JSON.parse(s) as Json;
  } catch {
    return s; // malformed model JSON: keep raw (parse-error path)
  }
}

/** Coerce a string-or-parts content field to a canonical parts array. */
function canonOpenaiContent(content: Json): Json {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (content === null || content === undefined) return [];
  return content;
}

function canonOpenaiToolCalls(calls: Json): Json {
  if (!Array.isArray(calls)) return calls;
  return (calls as Json[]).map((c): Json => {
    if (!isObject(c)) return c;
    const fn = c['function'];
    if (isObject(fn) && typeof fn['arguments'] === 'string') {
      return {
        ...c,
        function: { ...fn, arguments: tryParseJson(fn['arguments']) },
      };
    }
    return c;
  });
}

function canonOpenaiMessage(msg: Json): Json {
  if (!isObject(msg)) return msg;
  const out: JsonObject = { ...msg };
  if ('content' in out) out['content'] = canonOpenaiContent(out['content']);
  if ('tool_calls' in out) out['tool_calls'] = canonOpenaiToolCalls(out['tool_calls']);
  return out;
}

function canonOpenaiRequest(req: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(req)) {
    if (DROP_KEYS.has(k)) continue;
    out[k] = v;
  }
  if (Array.isArray(out['messages'])) {
    out['messages'] = out['messages'].map(canonOpenaiMessage);
  }
  // Unify the max-output-tokens spelling under `max_tokens`.
  if (out['max_completion_tokens'] !== undefined) {
    out['max_tokens'] = out['max_completion_tokens'];
    delete out['max_completion_tokens'];
  }
  // `stop` string ⟷ single-element array.
  if (typeof out['stop'] === 'string') out['stop'] = [out['stop']];
  return out;
}

function canonOpenaiResponse(res: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(res)) {
    if (DROP_KEYS.has(k)) continue;
    out[k] = v;
  }
  if (Array.isArray(out['choices'])) {
    out['choices'] = (out['choices'] as Json[]).map((c): Json => {
      if (!isObject(c)) return c;
      const choice: JsonObject = { ...c };
      if (isObject(choice['message'])) {
        choice['message'] = canonOpenaiMessage(choice['message']);
      }
      return choice;
    });
  }
  return out;
}

/** Anthropic content/system string ⟷ text-block array. */
function canonAntTextish(v: Json): Json {
  if (typeof v === 'string') return [{ type: 'text', text: v }];
  return v;
}

function canonAntBlocks(blocks: Json): Json {
  if (!Array.isArray(blocks)) return canonAntTextish(blocks);
  return (blocks as Json[]).map((b): Json => {
    if (!isObject(b)) return b;
    if (b['type'] === 'tool_result' && 'content' in b) {
      return { ...b, content: canonAntTextish(b['content']) };
    }
    return b;
  });
}

function canonAnthropicRequest(req: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(req)) {
    if (DROP_KEYS.has(k)) continue;
    out[k] = v;
  }
  if ('system' in out) out['system'] = canonAntTextish(out['system']);
  if (Array.isArray(out['messages'])) {
    out['messages'] = (out['messages'] as Json[]).map((m): Json => {
      if (!isObject(m)) return m;
      return { ...m, content: canonAntBlocks(m['content']) };
    });
  }
  return out;
}

function canonAnthropicResponse(res: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(res)) {
    if (DROP_KEYS.has(k)) continue;
    out[k] = v;
  }
  if ('content' in out) out['content'] = canonAntBlocks(out['content']);
  if (out['stop_sequence'] === null) delete out['stop_sequence'];
  return out;
}

// --- Responses (add-responses-endpoint) ---

/** The request fields an upstream Responses request carries or `requestIn` reads into a
 * control `requestOut` may emit. Everything else is a documented drop (golden README). */
const RESPONSES_REQUEST_KEYS = ['model', 'tool_choice', 'parallel_tool_calls'] as const;

/** A part list as `[{ type, text }]`; `annotations`/`logprobs` are never carried. */
function canonResponsesParts(content: Json, textType: 'input_text' | 'output_text'): Json {
  if (typeof content === 'string') return content === '' ? [] : [{ type: textType, text: content }];
  if (!Array.isArray(content)) return content;
  return (content as Json[]).map((p): Json => {
    if (!isObject(p)) return p;
    if (p['type'] === 'output_text') return { type: 'output_text', text: p['text'] };
    return p;
  });
}

/** One input or output item, without its `id` and `status`; `null` for a dropped item. */
function canonResponsesItem(item: Json): JsonObject | null {
  if (!isObject(item)) return null;
  const type = item['type'] ?? (typeof item['role'] === 'string' ? 'message' : undefined);
  if (type === 'reasoning') return null;
  if (type === 'message') {
    const textType = item['role'] === 'assistant' ? 'output_text' : 'input_text';
    return { type, role: item['role'], content: canonResponsesParts(item['content'], textType) };
  }
  if (type === 'function_call') {
    const args = item['arguments'];
    return {
      type,
      call_id: item['call_id'],
      name: item['name'],
      arguments: typeof args === 'string' ? tryParseJson(args) : args,
    };
  }
  if (type === 'function_call_output') {
    const output = item['output'];
    // A text-only result is one string on the way out.
    const textOnly =
      Array.isArray(output) &&
      (output as Json[]).every((p) => isObject(p) && p['type'] === 'input_text');
    return {
      type,
      call_id: item['call_id'],
      output: textOnly ? (output as JsonObject[]).map((p) => String(p['text'])).join('') : output,
    };
  }
  return item;
}

function canonResponsesItems(items: Json): JsonObject[] {
  if (!Array.isArray(items)) return [];
  return (items as Json[]).map(canonResponsesItem).filter((i): i is JsonObject => i !== null);
}

/** `instructions` and the LEADING system/developer items fold into one ordered system list.
 * A later one keeps its place here, so a hoisted position shows as a difference. */
function canonResponsesRequest(req: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const k of RESPONSES_REQUEST_KEYS) {
    if (req[k] !== undefined && req[k] !== null) out[k] = req[k];
  }
  const system: Json[] = [];
  if (typeof req['instructions'] === 'string' && req['instructions'] !== '') {
    system.push({ type: 'input_text', text: req['instructions'] });
  }
  const input =
    typeof req['input'] === 'string'
      ? [{ type: 'message', role: 'user', content: req['input'] }]
      : req['input'];
  const items = canonResponsesItems(input);
  while (items[0]?.['role'] === 'system' || items[0]?.['role'] === 'developer') {
    const content = items.shift()?.['content'];
    if (Array.isArray(content)) system.push(...(content as Json[]));
  }
  if (system.length > 0) out['system'] = system;
  out['input'] = items;
  if (Array.isArray(req['tools'])) {
    out['tools'] = (req['tools'] as Json[]).map((t): Json => {
      if (!isObject(t)) return t;
      return {
        type: t['type'],
        name: t['name'],
        ...(typeof t['description'] === 'string' ? { description: t['description'] } : {}),
        parameters: t['parameters'] ?? {},
      };
    });
  }
  const reasoning = req['reasoning'];
  if (isObject(reasoning) && typeof reasoning['effort'] === 'string' && reasoning['effort']) {
    out['reasoning'] = { effort: reasoning['effort'] };
  }
  if (req['stream'] === true) out['stream'] = true;
  return out;
}

/** `created_at`, `store`, `error`, item ids and statuses, and the request echo are not
 * read by `responseIn`, so they are not compared. */
function canonResponsesResponse(res: JsonObject): JsonObject {
  return {
    id: res['id'],
    model: res['model'],
    status: res['status'],
    ...(isObject(res['incomplete_details'])
      ? { incomplete_details: res['incomplete_details'] }
      : {}),
    output: canonResponsesItems(res['output']),
    ...(res['usage'] !== undefined ? { usage: res['usage'] } : {}),
  };
}

export function canonRequest(protocol: Protocol, wire: unknown): JsonObject {
  if (!isObject(wire)) throw new TypeError('canonRequest expects an object');
  switch (protocol) {
    case 'openai':
      return canonOpenaiRequest(wire);
    case 'anthropic':
      return canonAnthropicRequest(wire);
    case 'openai_responses':
      return canonResponsesRequest(wire);
    default:
      return assertNever(protocol);
  }
}

export function canonResponse(protocol: Protocol, wire: unknown): JsonObject {
  if (!isObject(wire)) throw new TypeError('canonResponse expects an object');
  switch (protocol) {
    case 'openai':
      return canonOpenaiResponse(wire);
    case 'anthropic':
      return canonAnthropicResponse(wire);
    case 'openai_responses':
      return canonResponsesResponse(wire);
    default:
      return assertNever(protocol);
  }
}
