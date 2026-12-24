/**
 * The `Normalized*` intermediate representation (IR) — the single canonical,
 * protocol-agnostic shape for requests, responses, and streams (CLAUDE.md
 * invariant 2, spec §6.3). Provider adapters (#6) and the proxy (#10) consume
 * these types; nothing else defines a competing normalized shape.
 *
 * Design notes (see the change design.md):
 * - content-blocks-everywhere; `system` is a top-level request field.
 * - tool input is a PARSED object on success, or a raw string + parse-error
 *   flag on failure — translation never throws on model output.
 * - usage stores UNCACHED input components (Anthropic excludes cache tokens
 *   from input, OpenAI includes them); adapters convert by formula, not copy.
 * - a single assistant choice (`n = 1`) is normalized; `n > 1` is out of scope.
 */

// Type-only, so it is erased at runtime and creates no cycle — `errors.ts` already
// imports `SanitizedMessage` from here the same way. Keeps ONE source of truth for
// the taxonomy rather than a drifting duplicate (fix-4xx-error-taxonomy).
import type { ProviderErrorKind } from '../../providers/errors';

/** A message's role. `'system'` is a system message the client placed INSIDE its
 * conversation (Anthropic's mid-conversation system message): it keeps its place, its
 * text and its cache marker. The system prompt stays the top-level
 * `NormalizedRequest.system`, never a message, and only the Anthropic `requestIn`
 * produces this role (an OpenAI client's system/developer messages are merged into
 * `system`, wherever they sit). Only text is meaningful on any wire. */
export type Role = 'user' | 'assistant' | 'tool' | 'system';

export type ImageDetail = 'auto' | 'low' | 'high';

/** Anthropic prompt-caching marker, carried opaquely (the translator never
 * interprets it). Present only on the Anthropic wire; dropped — documented —
 * crossing to OpenAI. Lives on text/tool_use/tool_result blocks, tools, and
 * system text blocks, never on images or nested tool-result content. */
export type CacheControl = { readonly type: 'ephemeral' } | Readonly<Record<string, unknown>>;

export interface TextBlock {
  readonly type: 'text';
  readonly text: string;
  readonly cacheControl?: CacheControl;
}

/** Base64-embedded image. `detail` is preserved through the IR but has no
 * Anthropic wire representation, so it is dropped crossing an Anthropic wire. */
export interface ImageDataBlock {
  readonly type: 'image';
  readonly data: string;
  readonly mediaType: string;
  readonly detail?: ImageDetail;
}

/** Remote image reference — never fetched here (SSRF is the proxy's concern). */
export interface ImageUrlBlock {
  readonly type: 'image';
  readonly url: string;
  readonly detail?: ImageDetail;
}

export type ImageBlock = ImageDataBlock | ImageUrlBlock;

/** A tool call with successfully-parsed arguments. */
export interface ToolUseOkBlock {
  readonly type: 'tool_use';
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly cacheControl?: CacheControl;
}

/** A tool call whose model-generated arguments were not valid JSON. OpenAI
 * documents this can happen; we carry the raw string rather than throw. */
export interface ToolUseRawBlock {
  readonly type: 'tool_use';
  readonly id: string;
  readonly name: string;
  readonly inputRaw: string;
  readonly inputParseError: true;
  readonly cacheControl?: CacheControl;
}

export type ToolUseBlock = ToolUseOkBlock | ToolUseRawBlock;

/** A tool result. Exactly one per `role:'tool'` message (clean 1:1 with an
 * OpenAI tool message); the Anthropic adapter groups/splits these at the wire. */
export interface ToolResultBlock {
  readonly type: 'tool_result';
  readonly toolUseId: string;
  readonly content: readonly ContentBlock[];
  readonly isError?: boolean;
  readonly cacheControl?: CacheControl;
}

export type ContentBlock = TextBlock | ImageBlock | ToolUseBlock | ToolResultBlock;

export interface NormalizedMessage {
  readonly role: Role;
  readonly content: readonly ContentBlock[];
}

/** JSON-Schema-ish tool parameter object; opaque except for ingress null-keyword normalization (fix-tool-schema-null-keywords). */
export type ToolParameters = Record<string, unknown>;

export interface NormalizedTool {
  readonly name: string;
  readonly description?: string;
  readonly parameters: ToolParameters;
  readonly cacheControl?: CacheControl;
}

/** A reasoning/thinking control, tagged with its SOURCE protocol so `requestOut`
 * emits it only when serializing back to the owning protocol (same-protocol
 * passthrough) and drops it — documented — crossing to the other. */
export type ReasoningControl =
  | { readonly protocol: 'openai'; readonly effort: unknown }
  | { readonly protocol: 'anthropic'; readonly thinking: unknown };

export type NormalizedToolChoice = 'auto' | 'none' | 'required' | { readonly toolName: string };

export interface NormalizedParams {
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly stopSequences?: readonly string[];
}

export interface NormalizedRequest {
  readonly model: string;
  readonly system?: readonly ContentBlock[];
  readonly messages: readonly NormalizedMessage[];
  readonly tools?: readonly NormalizedTool[];
  /** Anthropic automatic caching: ONE top-level `cache_control` that the provider
   * applies to the last cacheable block (add-batch-cache-pricing). Carried opaquely
   * like the block-level marker: re-emitted only back to Anthropic, a documented
   * drop crossing to OpenAI/Responses, never moved onto a block, and never validated
   * by the translator (the layout check is `cache-layout.ts`, beside it). */
  readonly cacheControl?: CacheControl;
  readonly toolChoice?: NormalizedToolChoice;
  /** Default true; maps to Anthropic `disable_parallel_tool_use = !this`. */
  readonly allowParallelTools?: boolean;
  readonly params: NormalizedParams;
  /** Structured-output control (OpenAI `response_format`), carried opaquely and
   * emitted only back to OpenAI. */
  readonly responseFormat?: unknown;
  /** Reasoning/thinking control, tagged with its source protocol (see {@link ReasoningControl}). */
  readonly reasoning?: ReasoningControl;
  /** Anthropic `output_config` (effort / format), source-tagged opaque passthrough —
   * emitted only back to Anthropic; a documented drop crossing to OpenAI. */
  readonly outputConfig?: { readonly protocol: 'anthropic'; readonly value: unknown };
  /** OpenAI's `prompt_cache_key`, EMIT-ONLY (add-bridge-cache-policy): serialized by the
   * OpenAI Chat Completions `requestOut` alone, a documented drop crossing to Anthropic and
   * Responses, and never read by any `requestIn`, so a client's own key stays dropped. Only
   * `applyCachePolicy` sets it, from an already-derived pseudonym. */
  readonly promptCacheKey?: string;
  /** Whether the client asked for a streamed response. */
  readonly stream?: boolean;
  /** Whether the client opted into a terminal usage chunk (OpenAI
   * `stream_options.include_usage`). The proxy always requests usage from the
   * upstream for cost accuracy, but only relays the terminal usage chunk to the
   * client when it asked (A-7); Anthropic always includes usage regardless. */
  readonly includeUsage?: boolean;
  /** The request fields a Responses response object repeats back, exactly as the client
   * sent them (add-responses-endpoint). Set only by the Responses `requestIn`, carried to
   * `SerializationContext.responseEcho`, read by no `requestOut`, never logged or stored. */
  readonly responseEcho?: ResponseEcho;
  /** Send tool-result images to a Chat upstream in a `user` message after the `tool`
   * messages. Set only by the Responses `requestIn`; `/v1/messages` and Chat clients keep
   * the recorded drop (add-responses-endpoint). */
  readonly forwardToolResultImages?: boolean;
}

export type ResponseEcho = Readonly<Record<string, unknown>>;

export type NormalizedStopReason =
  'stop' | 'length' | 'tool_use' | 'content_filter' | 'pause' | 'error' | 'other';

/**
 * Token usage in UNCACHED components. `inputTokens` is fresh (non-cached)
 * input; the documented identity is
 *   totalInput = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0).
 * Missing usage is represented by `undefined` (the proxy flags
 * `usage_estimated`, #11), never a silent zero (spec §7.7, invariant 4).
 *
 * Every component is a NEUTRAL FACT the upstream reported. The IR carries no
 * field about how a component is priced; that is decided at cost time from the
 * price snapshot and the upstream's protocol (add-batch-cache-pricing).
 */
export interface NormalizedUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  /** The part of `cacheWriteTokens` written at the 1-hour TTL (Anthropic's
   * `cache_creation.ephemeral_1h_input_tokens`; add-batch-cache-pricing). A SUBSET
   * of `cacheWriteTokens`: never larger, and never present without it. Absent
   * means every write is a default-TTL write. OpenAI reports no TTL split, so only
   * the Anthropic adapter sets it, and a serializer to OpenAI drops it. */
  readonly cacheWrite1hTokens?: number;
  /** The part of `outputTokens` the model spent reasoning, when the upstream reports it
   * (add-responses-endpoint). A SUBSET of `outputTokens`: never added to it, never priced
   * and never stored. Only the Responses client serializer emits it. */
  readonly reasoningTokens?: number;
}

/** Every component optional — for streaming, where usage arrives piecemeal. */
export type PartialUsage = {
  readonly [K in keyof NormalizedUsage]?: NormalizedUsage[K];
};

export interface NormalizedResponse {
  readonly id: string;
  readonly model: string;
  /** OpenAI supplies this; Anthropic responses have none (optional). */
  readonly created?: number;
  readonly content: readonly ContentBlock[];
  readonly stopReason: NormalizedStopReason;
  /** The provider's original stop value, preserved for fidelity. */
  readonly rawStopReason?: string;
  /** Anthropic's matched stop sequence, when `stop_reason` was `stop_sequence`. */
  readonly stopSequence?: string;
  readonly usage?: NormalizedUsage;
}

/**
 * Streaming events. Usage may appear on `message_start` (Anthropic sends
 * input/cache up front) and/or `message_delta` (Anthropic output tokens;
 * OpenAI's terminal chunk carries the complete usage) — merged per component.
 * `block_stop` carries the finalized tool block so consumers get the parsed
 * (or parse-error) result without re-accumulating.
 */
export type NormalizedStreamEvent =
  | {
      readonly type: 'message_start';
      readonly id: string;
      readonly model: string;
      readonly role: 'assistant';
      readonly usage?: PartialUsage;
    }
  | { readonly type: 'text_delta'; readonly index: number; readonly text: string }
  | {
      readonly type: 'tool_use_start';
      readonly index: number;
      readonly id: string;
      readonly name: string;
    }
  | {
      readonly type: 'tool_use_delta';
      readonly index: number;
      readonly partialJson: string;
    }
  | {
      readonly type: 'block_stop';
      readonly index: number;
      readonly finalizedToolUse?: ToolUseBlock;
    }
  | {
      readonly type: 'message_delta';
      readonly stopReason?: NormalizedStopReason;
      readonly rawStopReason?: string;
      readonly stopSequence?: string;
      readonly usage?: PartialUsage;
    }
  | { readonly type: 'message_stop' }
  | {
      readonly type: 'error';
      readonly error: { readonly type: string; readonly message: string };
      /** Private error-detail seam (add-request-error-detail) — NEVER serialized
       * to a client frame. Two stages: parsers retain the RAW wire fields as
       * `wire`; the streaming HTTP adapter consumes `wire` through the
       * sanitizing factory and yields only `providerMessage` (+ an
       * allowlist-sanitized response-header `requestId`). */
      readonly diagnostic?: {
        readonly wire?: {
          readonly message?: string;
          readonly type?: string;
          readonly code?: string;
        };
        /** The provider's RETAINED classification values (fix-bad-request-dead-end),
         * admitted at the adapter stage through the same three gates the buffered
         * path uses. Present for the same reason `kind` is: the raw `wire` fields
         * they derive from do not survive this stage, so a pre-commit streamed
         * rejection would otherwise record no classification while its HTTP twin
         * records one. Never serialized to a client frame. */
        readonly markers?: readonly string[];
        /** The adapter's CROSS-FIELD classification (fix-4xx-error-taxonomy).
         * `wire` is removed at the adapter stage, so without this the routing and
         * breaker layers would re-derive a kind from the outward `error.type`
         * alone and silently lose a `code`-only credit / policy / permission
         * marker. Never serialized to a client frame — like the rest of the
         * diagnostic, serialize-side output is byte-identical with or without it. */
        readonly kind?: ProviderErrorKind;
        readonly providerMessage?: SanitizedMessage;
        readonly requestId?: string;
      };
    };

/** A provider error message that has passed the sanitizing capture factory —
 * the ONLY producer (add-request-error-detail). Declared HERE (a dependency-
 * neutral module) so the brand flows unbroken from the factory through the IR
 * diagnostic into persistence: an unsanitized string is a TYPE error at every
 * boundary, with no cast anywhere. */
export type SanitizedMessage = string & { readonly __sanitized: unique symbol };

export type Protocol = 'openai' | 'anthropic' | 'openai_responses';
