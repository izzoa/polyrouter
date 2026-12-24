/**
 * The protocol-adapter contract. Each adapter (OpenAI, Anthropic) is a pure
 * transform between its wire shape and the `Normalized*` IR — no HTTP, no DB,
 * no config, no clock. Genuine provider deviations from the nominal protocol
 * are absorbed via `quirks`; the core stays protocol-agnostic.
 */
import type {
  NormalizedRequest,
  NormalizedResponse,
  NormalizedStreamEvent,
  Protocol,
  ResponseEcho,
} from './ir';

/**
 * Genuine deviations from the nominal protocol (NOT nominal behavior such as
 * OpenAI's usage-in-final-empty-chunk, which the core handles). Defaults are
 * all "nominal"; #6 populates these per provider.
 */
export interface AdapterQuirks {
  /** Provider omits `usage` entirely — tolerate it (leave IR usage undefined). */
  readonly usageOmitted?: boolean;
  /** Provider already returns tool-call arguments as a parsed object, not a
   * JSON string — skip the parse step. */
  readonly toolArgumentsAlreadyObject?: boolean;
  /** Which spelling `requestOut` emits the output-token cap under — the value IS
   * the OpenAI wire field. `'max_completion_tokens'` (default; current OpenAI,
   * required by o-series/reasoning models) or `'max_tokens'` (legacy; for
   * OpenAI-compatible endpoints that only accept the old field). Exactly one is
   * ever emitted, never both; `requestIn` still accepts either. The sole quirk
   * that influences `requestOut`. */
  readonly maxTokensSpelling?: 'max_completion_tokens' | 'max_tokens';
}

/** Pure, caller-supplied context for fields a target protocol requires but the
 * source cannot provide (e.g. OpenAI `created`). No wall-clock reads occur in
 * this module; the proxy passes the request-time value it already holds. */
export interface SerializationContext {
  /** Unix seconds for OpenAI `created` when the IR lacks it. */
  readonly created?: number;
  /** Whether the client opted into the terminal usage chunk (OpenAI
   * `stream_options.include_usage`, A-7). When false/unset, the OpenAI stream
   * serializer omits the trailing `choices:[]` usage chunk — matching OpenAI, which
   * only sends it on opt-in. Anthropic ignores this (it always includes usage). */
  readonly includeUsage?: boolean;
  /** `NormalizedRequest.responseEcho`, for the Responses response object. The other
   * serializers ignore it. */
  readonly responseEcho?: ResponseEcho;
}

/** Raised for preconditions on OUR outbound serialization (e.g. a missing
 * Anthropic `max_tokens` with no default) and for a client request the inbound adapter
 * refuses as malformed (an Anthropic message role that is none of user, assistant and
 * system) — never for untrusted model output. A caller answers a generic 400 and does
 * not relay the message. */
export class SerializationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SerializationError';
  }
}

const UNSUPPORTED_REQUEST_MESSAGES = {
  previous_response_id: 'previous_response_id is not supported: this endpoint is stateless',
  conversation: 'conversation is not supported: this endpoint is stateless',
  prompt: 'prompt is not supported: this endpoint is stateless and stores no templates',
  background: 'background: true is not supported: this endpoint is stateless',
  store: 'store: true is not supported: this endpoint is stateless',
  item_reference: 'input item_reference is not supported: this endpoint is stateless',
  tools: 'tools: only function tools are supported',
  tool_choice: 'tool_choice: only auto, none, required or a function is supported',
  input: 'input holds an item or content part type that is not supported',
  input_file: 'input_file is not supported',
  input_audio: 'input_audio is not supported',
  file_id: 'input_image with a file_id is not supported: this endpoint stores no files',
  'text.format': 'text.format: only the text format is supported',
} as const;

export type UnsupportedRequestField = keyof typeof UNSUPPORTED_REQUEST_MESSAGES;

/** A client request that needs server-stored state or a construct the IR cannot carry.
 * Unlike its base class the message IS safe to relay: it comes from the closed table
 * above, keyed by a field label, and never holds a client value. */
export class UnsupportedRequestError extends SerializationError {
  constructor(field: UnsupportedRequestField) {
    super(UNSUPPORTED_REQUEST_MESSAGES[field]);
    this.name = 'UnsupportedRequestError';
  }
}

/**
 * The UPSTREAM-ONLY half of protocol translation (add-chatgpt-responses): what the
 * provider HTTP adapter consumes — serialize the IR out, parse responses/streams in.
 * The client-facing `ProtocolAdapter` extends it, so every protocol module satisfies it.
 */
export interface UpstreamProtocolAdapter {
  /** IR → wire request. */
  requestOut(ir: NormalizedRequest): unknown;
  /** Wire response → IR. */
  responseIn(wire: unknown): NormalizedResponse;
  /** Upstream SSE chunks → normalized event sequence. */
  streamParse(chunks: AsyncIterable<string>): AsyncGenerator<NormalizedStreamEvent>;
}

export interface ProtocolAdapter extends UpstreamProtocolAdapter {
  readonly protocol: Protocol;

  /** Wire request → IR. */
  requestIn(wire: unknown): NormalizedRequest;
  /** IR → wire response. */
  responseOut(ir: NormalizedResponse, ctx?: SerializationContext): unknown;
  /** Normalized event sequence → client SSE frame strings. */
  streamSerialize(
    events: AsyncIterable<NormalizedStreamEvent>,
    ctx?: SerializationContext,
  ): AsyncGenerator<string>;
}
