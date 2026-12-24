/**
 * The client-facing halves of the OpenAI Responses wire, for the stateless
 * `POST /v1/responses` (add-responses-endpoint): request in, response object out and the
 * event stream out. Pure — no I/O, no clock. Anything the IR cannot carry is refused with
 * {@link UnsupportedRequestError}, never served in part; reasoning items are dropped.
 */
import { SerializationError, UnsupportedRequestError } from './adapter';
import type { SerializationContext } from './adapter';
import type {
  ContentBlock,
  ImageDetail,
  NormalizedMessage,
  NormalizedRequest,
  NormalizedResponse,
  NormalizedStopReason,
  NormalizedStreamEvent,
  NormalizedTool,
  NormalizedToolChoice,
  NormalizedUsage,
  PartialUsage,
  ResponseEcho,
  ToolUseBlock,
} from './ir';
import { formatSseEvent } from './stream';
import { parseToolArguments } from './tool-arguments';
import { normalizeToolSchema } from './tool-schema';
import { mergePartialUsage, partialToNormalized, usageToResponses } from './usage';

type Rec = Record<string, unknown>;

// ---------- request in ----------

/** The request fields the response object repeats back. */
const ECHO_FIELDS = [
  'instructions',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'temperature',
  'top_p',
  'max_output_tokens',
  'metadata',
  'reasoning',
  'text',
] as const;

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Deepest nesting of an echoed field. Far above any real tool schema, and far below the
 * depth at which `JSON.stringify` overflows the stack. */
const MAX_ECHO_DEPTH = 256;

/** Refuses, before anything is sent upstream, a value the response could not serialize.
 * Iterative, so the check itself cannot overflow. */
function boundDepth(value: unknown): void {
  const pending: Array<[unknown, number]> = [[value, 0]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [v, depth] = next;
    if (typeof v !== 'object' || v === null) continue;
    if (depth >= MAX_ECHO_DEPTH) malformed();
    for (const child of Object.values(v)) pending.push([child, depth + 1]);
  }
}

/** `null` on the wire is the same as absent. */
const present = (v: unknown): boolean => v !== undefined && v !== null;

/** A body that is not the wire's shape: the proxy answers its generic 400. */
function malformed(): never {
  throw new SerializationError('openai_responses: malformed request');
}

function requiredString(v: unknown): string {
  return typeof v === 'string' && v !== '' ? v : malformed();
}

function refuseStoredState(wire: Rec): void {
  for (const field of ['previous_response_id', 'conversation', 'prompt'] as const) {
    if (present(wire[field])) throw new UnsupportedRequestError(field);
  }
  for (const field of ['background', 'store'] as const) {
    if (present(wire[field]) && wire[field] !== false) throw new UnsupportedRequestError(field);
  }
  const text = wire['text'];
  if (isRec(text) && present(text['format'])) {
    const format = text['format'];
    if (!isRec(format) || format['type'] !== 'text') {
      throw new UnsupportedRequestError('text.format');
    }
  }
}

function imageIn(part: Rec): ContentBlock {
  if (present(part['file_id'])) throw new UnsupportedRequestError('file_id');
  const url = requiredString(part['image_url']);
  const d = part['detail'];
  const detail: { detail?: ImageDetail } =
    d === 'auto' || d === 'low' || d === 'high' ? { detail: d } : {};
  const data = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  return data === null
    ? { type: 'image', url, ...detail }
    : { type: 'image', mediaType: data[1]!, data: data[2]!, ...detail };
}

function partIn(part: unknown): ContentBlock {
  if (!isRec(part)) return malformed();
  switch (part['type']) {
    case 'input_text':
    case 'output_text':
      return typeof part['text'] === 'string' ? { type: 'text', text: part['text'] } : malformed();
    case 'refusal':
      return typeof part['refusal'] === 'string'
        ? { type: 'text', text: part['refusal'] }
        : malformed();
    case 'input_image':
      return imageIn(part);
    case 'input_file':
      throw new UnsupportedRequestError('input_file');
    case 'input_audio':
      throw new UnsupportedRequestError('input_audio');
    default:
      throw new UnsupportedRequestError('input');
  }
}

function contentIn(content: unknown): ContentBlock[] {
  if (typeof content === 'string') {
    return content === '' ? [] : [{ type: 'text', text: content }];
  }
  return Array.isArray(content) ? (content as unknown[]).map(partIn) : malformed();
}

interface Conversation {
  readonly system: ContentBlock[];
  readonly messages: NormalizedMessage[];
}

function inputIn(input: unknown, system: ContentBlock[]): Conversation {
  if (typeof input === 'string') {
    return { system, messages: [{ role: 'user', content: contentIn(input) }] };
  }
  if (!Array.isArray(input)) return malformed();
  const messages: NormalizedMessage[] = [];
  // The blocks of the assistant message that ends the conversation so far, if one does:
  // its tool calls join it. Appending in place keeps a long input linear.
  let assistant: ContentBlock[] | undefined;
  // A flag, not a scan of the turn: rescanning it per message is quadratic in client input.
  let hasToolUse = false;

  const openAssistant = (blocks: ContentBlock[]): void => {
    assistant = blocks;
    hasToolUse = false;
    messages.push({ role: 'assistant', content: blocks });
  };

  for (const item of input as unknown[]) {
    if (!isRec(item)) return malformed();
    const type = item['type'] ?? (typeof item['role'] === 'string' ? 'message' : undefined);
    switch (type) {
      case 'message': {
        const role = item['role'];
        const content = contentIn(item['content']);
        if (role === 'system' || role === 'developer') {
          for (const b of content) system.push(b);
        } else if (role === 'user') {
          assistant = undefined;
          messages.push({ role, content });
        } else if (role === 'assistant') {
          // Text after a tool call is still the same turn: two assistant messages there
          // would separate the calls from their results on a Chat upstream.
          if (assistant !== undefined && hasToolUse) {
            for (const b of content) assistant.push(b);
          } else {
            openAssistant(content);
          }
        } else {
          return malformed();
        }
        break;
      }
      case 'function_call': {
        const call = parseToolArguments(
          requiredString(item['call_id']),
          requiredString(item['name']),
          item['arguments'],
        );
        if (assistant === undefined) openAssistant([call]);
        else assistant.push(call);
        hasToolUse = true;
        break;
      }
      case 'function_call_output': {
        assistant = undefined;
        messages.push({
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolUseId: requiredString(item['call_id']),
              content: contentIn(item['output']),
            },
          ],
        });
        break;
      }
      case 'reasoning':
        break; // never replayed
      case 'item_reference':
        throw new UnsupportedRequestError('item_reference');
      default:
        throw new UnsupportedRequestError('input');
    }
  }
  return { system, messages };
}

function toolsIn(tools: unknown): NormalizedTool[] | undefined {
  if (!present(tools)) return undefined;
  if (!Array.isArray(tools)) return malformed();
  return (tools as unknown[]).map((t): NormalizedTool => {
    if (!isRec(t)) return malformed();
    if (t['type'] !== 'function') throw new UnsupportedRequestError('tools');
    const description = t['description'];
    return {
      name: requiredString(t['name']),
      ...(typeof description === 'string' ? { description } : {}),
      parameters: normalizeToolSchema((t['parameters'] ?? {}) as Rec),
    };
  });
}

function toolChoiceIn(choice: unknown): NormalizedToolChoice | undefined {
  if (!present(choice)) return undefined;
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice;
  if (!isRec(choice)) return malformed();
  if (choice['type'] !== 'function') throw new UnsupportedRequestError('tool_choice');
  return { toolName: requiredString(choice['name']) };
}

export function responsesRequestIn(wire: unknown): NormalizedRequest {
  if (!isRec(wire)) return malformed();
  refuseStoredState(wire);
  for (const field of ECHO_FIELDS) boundDepth(wire[field]);
  const tools = toolsIn(wire['tools']);
  const toolChoice = toolChoiceIn(wire['tool_choice']);
  const instructions = wire['instructions'];
  if (present(instructions) && typeof instructions !== 'string') return malformed();
  const { system, messages } = inputIn(
    wire['input'],
    typeof instructions === 'string' && instructions !== ''
      ? [{ type: 'text', text: instructions }]
      : [],
  );
  const reasoning = wire['reasoning'];
  const effort = isRec(reasoning) ? reasoning['effort'] : undefined;
  const echo: ResponseEcho = Object.fromEntries(
    ECHO_FIELDS.filter((k) => wire[k] !== undefined).map((k) => [k, wire[k]]),
  );
  const { max_output_tokens: maxOut, temperature, top_p: topP, stream } = wire;
  const parallel = wire['parallel_tool_calls'];

  return {
    model: wire['model'] as string,
    ...(system.length > 0 ? { system } : {}),
    messages,
    ...(tools !== undefined ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    ...(present(parallel) ? { allowParallelTools: parallel as boolean } : {}),
    params: {
      ...(present(maxOut) ? { maxOutputTokens: maxOut as number } : {}),
      ...(present(temperature) ? { temperature: temperature as number } : {}),
      ...(present(topP) ? { topP: topP as number } : {}),
    },
    ...(typeof effort === 'string' && effort !== ''
      ? { reasoning: { protocol: 'openai' as const, effort } }
      : {}),
    ...(present(stream) ? { stream: stream as boolean } : {}),
    ...(messages.some(
      (m) =>
        m.role === 'tool' &&
        m.content.some(
          (b) => b.type === 'tool_result' && b.content.some((c) => c.type === 'image'),
        ),
    )
      ? { forwardToolResultImages: true }
      : {}),
    ...(Object.keys(echo).length > 0 ? { responseEcho: echo } : {}),
  };
}

// ---------- the response object ----------

type Status = 'in_progress' | 'completed' | 'incomplete';

interface Ending {
  readonly status: Status;
  readonly reason: 'max_output_tokens' | 'content_filter' | null;
}

function endingOf(stop: NormalizedStopReason): Ending {
  switch (stop) {
    case 'length':
      return { status: 'incomplete', reason: 'max_output_tokens' };
    case 'content_filter':
      return { status: 'incomplete', reason: 'content_filter' };
    case 'error': // no adapter maps a wire value to it; never report it as completed
      return { status: 'incomplete', reason: null };
    case 'stop':
    case 'tool_use':
    case 'pause':
    case 'other':
      return { status: 'completed', reason: null };
  }
}

interface Head {
  readonly id: string;
  readonly created: number;
  readonly model: string;
}

/** Adapters copy an upstream `id` and `model` through unchecked, and some
 * OpenAI-compatible servers send neither. */
function responseId(id: unknown): string {
  if (typeof id !== 'string' || id === '') return 'resp_unknown';
  return id.startsWith('resp_') ? id : `resp_${id}`;
}

const modelName = (model: unknown): string => (typeof model === 'string' ? model : '');

/** Deterministic item id from the response id and the output index. */
const itemId = (prefix: 'msg' | 'fc', head: Head, outputIndex: number): string =>
  `${prefix}_${head.id.slice('resp_'.length)}_${String(outputIndex)}`;

function responseObject(
  head: Head,
  ending: Ending,
  output: readonly Rec[],
  usage: NormalizedUsage | undefined,
  ctx: SerializationContext | undefined,
): Rec {
  return {
    ...ctx?.responseEcho,
    id: head.id,
    object: 'response',
    created_at: head.created,
    status: ending.status,
    error: null,
    incomplete_details: ending.reason === null ? null : { reason: ending.reason },
    model: head.model,
    output,
    ...(usage !== undefined ? { usage: usageToResponses(usage) } : {}),
    store: false,
  };
}

const textPart = (text: string): Rec => ({
  type: 'output_text',
  text,
  annotations: [],
  logprobs: [],
});

const messageItem = (id: string, status: Status, content: readonly Rec[]): Rec => ({
  id,
  type: 'message',
  status,
  role: 'assistant',
  content,
});

const functionCallItem = (
  id: string,
  status: Status,
  callId: string,
  name: string,
  args: string,
): Rec => ({ id, type: 'function_call', status, call_id: callId, name, arguments: args });

const argumentsOf = (b: ToolUseBlock): string =>
  'inputRaw' in b ? b.inputRaw : JSON.stringify(b.input);

export function responsesResponseOut(ir: NormalizedResponse, ctx?: SerializationContext): unknown {
  const head: Head = {
    id: responseId(ir.id),
    created: ir.created ?? ctx?.created ?? 0,
    model: modelName(ir.model),
  };
  const output: Rec[] = [];
  let run: Rec[] | undefined; // the parts of the message item being filled
  for (const b of ir.content) {
    if (b.type === 'text') {
      if (run === undefined) {
        run = [];
        output.push(messageItem(itemId('msg', head, output.length), 'completed', run));
      }
      run.push(textPart(b.text));
    } else if (b.type === 'tool_use') {
      run = undefined;
      output.push(
        functionCallItem(
          itemId('fc', head, output.length),
          'completed',
          b.id,
          b.name,
          argumentsOf(b),
        ),
      );
    }
  }
  return responseObject(head, endingOf(ir.stopReason), output, ir.usage, ctx);
}

// ---------- stream out ----------

interface OpenItem {
  readonly kind: 'message' | 'function_call';
  readonly id: string;
  readonly outputIndex: number;
  callId: string;
  name: string;
  /** The message text, or the call's argument string, accumulated from the deltas. */
  value: string;
  /** The finished item, once its `.done` events were written. */
  done?: Rec;
}

export async function* responsesStreamSerialize(
  events: AsyncIterable<NormalizedStreamEvent>,
  ctx?: SerializationContext,
): AsyncGenerator<string> {
  let sequence = 0;
  let head: Head = { id: 'resp_stream', created: ctx?.created ?? 0, model: '' };
  let usage: PartialUsage = {};
  let stop: NormalizedStopReason | undefined;
  const items: OpenItem[] = []; // in output-index order
  const byBlock = new Map<number, OpenItem>();

  const frame = (type: string, body: Rec): string =>
    formatSseEvent(type, { type, ...body, sequence_number: sequence++ });

  const at = (item: OpenItem): Rec => ({ item_id: item.id, output_index: item.outputIndex });

  function open(index: number, kind: OpenItem['kind'], callId = '', name = ''): OpenItem {
    const outputIndex = items.length;
    const id = itemId(kind === 'message' ? 'msg' : 'fc', head, outputIndex);
    const item: OpenItem = { kind, id, outputIndex, callId, name, value: '' };
    items.push(item);
    byBlock.set(index, item);
    return item;
  }

  function* added(item: OpenItem): Generator<string> {
    yield frame('response.output_item.added', {
      output_index: item.outputIndex,
      item:
        item.kind === 'message'
          ? messageItem(item.id, 'in_progress', [])
          : functionCallItem(item.id, 'in_progress', item.callId, item.name, ''),
    });
    if (item.kind === 'message') {
      yield frame('response.content_part.added', {
        ...at(item),
        content_index: 0,
        part: textPart(''),
      });
    }
  }

  function* close(item: OpenItem, finalized?: ToolUseBlock): Generator<string> {
    if (item.done !== undefined) return;
    if (item.kind === 'message') {
      const part = textPart(item.value);
      yield frame('response.output_text.done', {
        ...at(item),
        content_index: 0,
        text: item.value,
        logprobs: [],
      });
      yield frame('response.content_part.done', { ...at(item), content_index: 0, part });
      item.done = messageItem(item.id, 'completed', [part]);
    } else {
      if (finalized !== undefined) {
        if (finalized.id !== '') item.callId = finalized.id;
        if (finalized.name !== '') item.name = finalized.name;
        // Deltas already sent stay authoritative: `.done` repeats their concatenation.
        if (item.value === '') item.value = argumentsOf(finalized);
      }
      yield frame('response.function_call_arguments.done', {
        ...at(item),
        name: item.name,
        arguments: item.value,
      });
      item.done = functionCallItem(item.id, 'completed', item.callId, item.name, item.value);
    }
    yield frame('response.output_item.done', {
      output_index: item.outputIndex,
      item: item.done,
    });
  }

  for await (const ev of events) {
    switch (ev.type) {
      case 'message_start': {
        head = { ...head, id: responseId(ev.id), model: modelName(ev.model) };
        if (ev.usage !== undefined) usage = mergePartialUsage(usage, ev.usage);
        const response = responseObject(
          head,
          { status: 'in_progress', reason: null },
          [],
          undefined,
          ctx,
        );
        yield frame('response.created', { response });
        yield frame('response.in_progress', { response });
        break;
      }
      case 'text_delta': {
        let item = byBlock.get(ev.index);
        if (item === undefined || item.done !== undefined) {
          item = open(ev.index, 'message');
          yield* added(item);
        }
        item.value += ev.text;
        yield frame('response.output_text.delta', {
          ...at(item),
          content_index: 0,
          delta: ev.text,
          logprobs: [],
        });
        break;
      }
      case 'tool_use_start':
        yield* added(open(ev.index, 'function_call', ev.id, ev.name));
        break;
      case 'tool_use_delta': {
        const item = byBlock.get(ev.index);
        if (item === undefined || item.done !== undefined) break;
        item.value += ev.partialJson;
        yield frame('response.function_call_arguments.delta', {
          ...at(item),
          delta: ev.partialJson,
        });
        break;
      }
      case 'block_stop': {
        let item = byBlock.get(ev.index);
        const finalized = ev.finalizedToolUse;
        // A call the upstream reported only as finished still has to open first.
        if (item === undefined && finalized !== undefined) {
          item = open(ev.index, 'function_call', finalized.id, finalized.name);
          yield* added(item);
        }
        if (item !== undefined) yield* close(item, finalized);
        break;
      }
      case 'message_delta':
        if (ev.usage !== undefined) usage = mergePartialUsage(usage, ev.usage);
        if (ev.stopReason !== undefined) stop = ev.stopReason;
        break;
      case 'message_stop': {
        if (stop === undefined) {
          // Never a fabricated `completed` for a stream that gave no reason to stop.
          yield frame('error', {
            code: 'upstream_error',
            message: 'stream ended without a stop reason',
            param: null,
          });
          break;
        }
        const ending = endingOf(stop);
        for (const item of items) yield* close(item);
        const output = items.flatMap((i) => (i.done !== undefined ? [i.done] : []));
        yield frame(`response.${ending.status}`, {
          response: responseObject(head, ending, output, partialToNormalized(usage), ctx),
        });
        break;
      }
      case 'error':
        break; // the proxy core writes the terminal error frame
    }
  }
}
