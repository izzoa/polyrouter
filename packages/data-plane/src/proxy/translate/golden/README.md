# Protocol-translation golden fixtures

These fixtures back the contract suite for the `Normalized*` IR (spec §6.3,
CLAUDE.md invariant 2). They are the committed source of truth for how the
OpenAI Chat Completions and Anthropic Messages wire formats translate through
the IR.

## Provenance

The fixtures are **hand-authored to the documented wire formats** of each
provider (OpenAI Chat Completions; Anthropic Messages `2023-06-01`) as of
2026-07. No live provider keys are used, so no real tokens or account data are
embedded. The base64 image bytes are a 1×1 transparent PNG.

The cache fixtures added by `add-batch-cache-pricing` (`automatic-caching`, the
`cacheSplitEvents` stream, `cache-write`) follow the Anthropic prompt-caching
documentation (https://platform.claude.com/docs/en/build-with-claude/prompt-caching:
the single top-level `cache_control` of automatic caching, and `usage.cache_creation`
with `ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`, whose sum is
`cache_creation_input_tokens`) and the OpenAI Chat Completions reference
(https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/:
`usage.prompt_tokens_details.cache_write_tokens`), both accessed 2026-11-25. The
figures are invented, not captured from a live response.

The client-facing Responses wire (`add-responses-endpoint`) is written against the OpenAI
API reference for `POST /v1/responses` and its streaming events
(https://developers.openai.com/api/reference/resources/responses/methods/create and
https://developers.openai.com/api/reference/resources/responses/streaming-events), and the
`openai-python` 3.74.1 types (`src/openai/types/responses`), all accessed 2026-12-23 through
Context7. No live call was made.

Refreshing these from **sanitized live captures** (when keys exist) is a
maintenance follow-up — the round-trip and cross-translation contracts hold
regardless of the fixture's source, because they compare a payload against its
own normalized form, not against a provider's live output.

## What each fixture exercises

- `plain` — a system prompt + a plain turn; response usage incl. cache tokens.
- `tools-multiturn` — a multi-turn tool exchange with **parallel** tool calls;
  the Anthropic case includes two `tool_result` blocks (one `is_error`) plus
  **trailing user text** in the same turn — the grouping/splitting crux.
- `multimodal` — a base64 image (+ an OpenAI remote-URL variant, preserved not
  fetched; `detail` on the OpenAI side).
- `malformed-tool` — an assistant tool call whose `arguments` are invalid JSON;
  represented as an `inputParseError` block, never thrown.
- `tool-schema-nulls` (OpenAI and Anthropic) — a request whose tool schema carries
  null-valued standard keywords at the top level and inside `properties`, `items`,
  `anyOf` and `$defs`, each after a clean sibling, plus the values that must survive.
  Unlike every other fixture it is committed as `{ request, normalized }`, because the
  translator deliberately changes it on the way in (see "Tool-schema null keywords are
  normalized on the way into the IR" below).
- `streamed` — a text stream and a tool-call stream, exercising the usage
  lifecycle (Anthropic start/delta; OpenAI empty-`choices` terminal chunk),
  per-block tool-JSON assembly, and split-frame tolerance. The Anthropic file
  also holds `cacheSplitEvents`: a stream whose `message_start` usage carries the
  `cache_creation` TTL split (148 five-minute + 100 one-hour of a 248-token write).
- `automatic-caching` (Anthropic) — a request with a top-level `cache_control`
  (`ttl: "1h"`, Anthropic automatic caching) beside a system-block marker, and a
  response whose usage carries a `cache_creation` split (2048 fresh / 1800 read /
  248 written, 100 of them at one hour / 503 out).
- `cache-write` (OpenAI) — a response and a streamed terminal usage chunk whose
  `prompt_tokens_details` carries `cache_write_tokens` beside `cached_tokens`
  (12000 prompt = 1000 fresh + 4000 read + 7000 written). The usage is consistent
  (`cached_tokens + cache_write_tokens ≤ prompt_tokens`), so it round-trips; there
  is no overlap fixture, because an overlapping count cannot round-trip and is
  covered by a unit case in `usage.spec.ts` instead.
- `system-role` (Anthropic) — a request whose `messages` hold `role: "system"` entries
  inside the conversation, committed as `{ request }`. See "System messages inside the
  conversation" below.
- `mid-conversation-system` (OpenAI) — an OpenAI request with a non-leading `system`
  message and a `developer` message, committed as `{ request, normalized }`. Same section.

## Request-control passthrough & intentional cross-protocol drops

Request-side controls are carried **verbatim on the same protocol the client
used** and **dropped — deliberately, never mapped to a wrong value — crossing to
a protocol that lacks them** (see `request-fidelity.spec.ts`):

- `cache_control` (Anthropic prompt caching) — carried on Anthropic text /
  tool_use / tool_result blocks, tools, and system blocks; **dropped** crossing
  to OpenAI (no wire equivalent). Not modeled on image blocks or nested
  tool-result content.
- request-level `cache_control` (Anthropic **automatic caching**: one top-level
  marker the provider applies to the last cacheable block) — carried
  Anthropic→Anthropic verbatim and opaquely, beside the block-level markers; **dropped**
  crossing to OpenAI and to the Responses protocol. It is never moved onto a
  block, never validated by the translator, and never fabricated for a request that
  did not carry one. A batch item is serialized by the same `requestOut`, so it carries
  the marker exactly as a synchronous request does.
- `response_format` (OpenAI structured output) — carried OpenAI→OpenAI;
  **dropped** crossing to Anthropic.
- reasoning effort — OpenAI `reasoning_effort` (or an OpenRouter-style
  `reasoning.effort` on Chat input) and Anthropic `output_config.effort`. A
  serializer emits only the control tagged for its own family; the retag step
  (`translate/effort.ts`), applied per upstream attempt, is what crosses families.
  It uses the neutral scale `none < minimal < low < medium < high < xhigh < max`.
  Same family: passed as sent (the ChatGPT backend excepted, where the value is
  fitted to the closest one the model accepts). Across families: **mapped or
  clamped** when the target model's levels are known, else **dropped**; a `none`
  the model cannot express is dropped, never raised. The Chat
  and Responses wires both carry the OpenAI effort.
- Anthropic `thinking` — source-tagged, emitted only back to Anthropic;
  **dropped** crossing to OpenAI (never mapped to or from an effort).
- `output_config` other than `effort` (for example `format`) — source-tagged
  opaque passthrough carried Anthropic→Anthropic; **dropped** crossing to OpenAI.
- `temperature` — **clamped to `[0, 1]`** when serializing to Anthropic (OpenAI
  ranges 0–2), a documented lossy mapping so a legal OpenAI request doesn't 400.

Multi-block content and system prompts are serialized as block/parts **arrays**,
never fused into one string (which would alter prompt text and destroy the
caching layout); a single unmarked text block still serializes to a plain string
(canonically equivalent).

### Non-conformant user turns are normalized to tool_result-first (A-8)

The Anthropic wire requires `tool_result` blocks to **lead** a user turn. A
non-conformant input turn that places user content before a `tool_result` (e.g.
`[text, tool_result]`) is deliberately **normalized** to the conformant shape on the
way into the IR — the `tool_result` becomes its own leading `role:"tool"` message and
the text trails as a `role:"user"` message. Preserving the literal source order would
emit invalid consecutive user turns (and an `assistant → user → tool` OpenAI
sequence) when serialized back out, so this reorder-to-conformant is intentional, not
an "order inversion" bug. Each `tool_result` is one `role:"tool"` message (1:1 with
an OpenAI tool message).

### Tool-schema null keywords are normalized on the way into the IR

A tool parameter schema that sets a standard keyword to `null` (the field case is
`"required": null`, sent by the Warp agent) is invalid in every supported JSON Schema
dialect, and a strict OpenAI-compatible provider rejects the whole request with HTTP 400.
Both client `requestIn` functions therefore **remove** such a keyword (the key becomes
absent, it is never rewritten to `[]` or `undefined`) before the schema enters the IR, so
every outbound protocol and the batch path carry the cleaned schema. Only keywords on a
fixed list are removed, only when the value is `null`, and only inside subschema
positions: `const`, `default`, `example`, `enum` members, `x-*` extensions, unknown or
vendor keys, property names and non-null values are left exactly as sent. The walk is
copy-on-write (the client's wire body is never mutated, and a clean schema is carried
without copying) and stops at 64 subschema levels, below which a schema is carried as
sent. The authoritative keyword and position lists are in the protocol-translation spec
(`openspec/specs/protocol-translation`, requirement "The stripped keywords and walked
positions are fixed lists"), not restated here.

This is intentional, so a same-protocol passthrough now differs from the client's bytes
wherever a null keyword was present. It is why the `tool-schema-nulls` fixtures hold a
`normalized` expectation instead of round-tripping to themselves: the suite asserts
`canon(Out(In(request)))` equals `canon(normalized)`, `In(request)` equals
`In(normalized)`, and the ordinary round-trip on `normalized`. `canon` is deliberately not
taught to drop nulls, so a regression that leaked one back out fails the suite. The
fixture checks live in `tool-schema-golden.spec.ts`.

### Cache usage: the TTL split and OpenAI cache writes

Usage is carried in **uncached components** (`inputTokens` is fresh input), and
`canon` is deliberately not taught to drop any new usage field, so a field that is
read but not written fails its own round trip.

- **Anthropic 1-hour split.** `usage.cache_creation.ephemeral_1h_input_tokens` is
  read into `cacheWrite1hTokens`, clamped to `cache_creation_input_tokens` (which
  stays the total), and re-emitted as `cache_creation` with the 5-minute remainder,
  buffered and on a streamed `message_start`. A usage without `cache_creation`
  leaves it undefined, so every write reads as a default-TTL write. A reported zero
  is carried.
- **Dropped crossing to OpenAI.** Chat Completions reports no TTL split, so the
  split is a documented drop: the **total** still arrives as
  `prompt_tokens_details.cache_write_tokens` and counts in `prompt_tokens`, and
  `cache_creation` is never fabricated for an OpenAI-origin usage.
- **OpenAI cache writes.** `prompt_tokens_details.cache_write_tokens` is read into
  `cacheWriteTokens` for **every** model, as a neutral count, and fresh input is
  `prompt_tokens − cached_tokens − cache_write_tokens`, floored at zero. The
  translator never looks at the model, never drops, zeroes or reconciles a count a
  provider reports (including one that overlaps `cached_tokens`), and the IR holds
  no field about how a write is priced. **Whether and at what rate an OpenAI-protocol
  write is priced is decided at cost time from the price snapshot and the upstream's
  protocol (`request-logging`), never in this module.**

### Streamed usage on a cross-protocol `message_start` (A-9)

The Anthropic wire requires a `usage` object on the opening `message_start`
event. When serializing an **OpenAI-origin** stream to the Anthropic wire, the
upstream has not yet reported usage (OpenAI emits usage only in the terminal
chunk), so the serializer emits `usage.input_tokens: 0` on `message_start` as a
**structural placeholder** — the authoritative token counts arrive in the single
`message_delta` before `message_stop` (E2.1), and cost/recording (#11) always
read from that terminal usage, never from the `message_start` zero. This is a
deliberate, documented cross-protocol placeholder, not a real token count.

## Cache-policy fixtures (add-bridge-cache-policy)

The bridge applies one declared transform to a copy of an item's IR
(`cache-policy.ts`, beside the translator). `requestIn` and `requestOut` are unchanged
by it and keep copying every marker verbatim. The marker shapes follow the Anthropic
prompt-caching page
(https://platform.claude.com/docs/en/build-with-claude/prompt-caching, retrieved
2026-11-26): `{"type": "ephemeral"}` with an optional `ttl` of `5m` or `1h`.

- `anthropic/cache-policy.json` is a list of cases, each
  `{ name, tier, request, applied, wire, openai, outcome }`: `request` is the client's
  wire body, `applied` the IR after the policy, `wire` the Anthropic serialization of
  `applied`, and `openai` the OpenAI one. The case `system-role-message-marker-upgraded`
  (add-batch-admission-limits) is the Claude Code shape (probe P-K1, Claude Code 2.1.333): a
  `user` turn, then a trailing `role: "system"` message whose one text block carries a
  marker, beside a marker on system blocks 2 and 3. On a `1h` tier all three markers
  are upgraded and `wire` still ends with the `system` message; `openai` holds that
  message as a `system` message with no marker, because every marker is dropped on that
  wire.
- `openai/prompt-cache-key.json` holds
  `{ normalized, openai, anthropic, responses, clientKey }`.

**Each divergence from the synchronous serialization:**

1. On a `1h` tier, when every marker the wire carries is a plain ephemeral marker with
   no `ttl` or `ttl: "1h"`, each one without a `ttl` gets `ttl: "1h"`. Nothing is
   added, removed or moved, and nothing else changes. An explicit `5m`, a marker of any
   other shape, a request with no marker and a `keep` tier serialize exactly as the
   synchronous path does. Crossing to OpenAI, every marker is dropped as before.
2. `prompt_cache_key` is emitted on OpenAI Chat Completions only, and only for a key the
   policy set. It is a documented drop on the Anthropic and Responses wires, and
   `requestIn` never reads one, so a client's own key stays dropped.

`canon` is deliberately not taught to erase the transform: the suite compares the
policy's output to the recorded one, and runs the canonical round trip on the client's
own `request`. The one case marked `flattens` cannot round-trip canonically for a reason
that predates the policy (a text-only tool result is joined into one string, so a
marker on a nested block never reaches the wire); the suite asserts its synchronous
serialization is a fixed point instead. The checks live in `cache-policy-golden.spec.ts`,
including that the policy's marker walk and an independent reader of the serialized wire
report the same markers in the same order.

## System messages inside the conversation (add-batch-admission-limits)

An Anthropic client may put a `role: "system"` entry in `messages`, at the point where
an instruction starts to apply (Anthropic's mid-conversation system message, documented
at https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages,
retrieved 2026-12-02). Claude Code 2.1.333 sends one as the last message of its default
request (probe P-K1). It is not the system prompt: the top-level `system` stays
`NormalizedRequest.system`, and only the Anthropic `requestIn` produces a message with
role `system` in the IR.

**What each direction does:**

- **Anthropic to Anthropic.** The entry is carried **in place**, with its text blocks and
  their cache markers, and serialized as `role: "system"` with a block array, never as
  `assistant` and never merged into a neighbouring turn. A batch item is built by the
  same `requestOut`, so its `messages` equal the synchronous ones. Before this fixture
  the entry went out as `assistant`.
- **OpenAI Chat upstream.** A `system` message in the same place, with its text only.
  The marker is a documented drop, as every marker is on that wire. It is `system`, not
  `developer`, because the module's own system prompt is `system`.
- **OpenAI Responses.** A `developer` item with `input_text` parts, in place (the module
  already uses `developer` for a multi-block system prompt). Whether the live backend
  accepts either is unverified.
- No IR system entry ever becomes a `user` message.

**Dropped, as before and now deliberately.** A turn-scoped `clear_at`, a message-level
`output_config` and `tool_addition` and `tool_removal` blocks are never read, so they
reach no wire (polyrouter forwards no client `anthropic-beta`, so it could not honour them).
An entry with no block the IR can carry (empty, effort-only or tool-only content) is
skipped, so no wire carries an empty message. A role that is none of `user`,
`assistant` and `system` makes `requestIn` throw a `SerializationError`, where it used
to leave as `assistant`: the proxy answers its generic `400` and a `/v1/batches` item is
refused as an invalid item.

**The OpenAI-origin asymmetry.** The OpenAI adapter still merges **every** `system` or
`developer` message, wherever it sits, into the top-level system prompt, so an OpenAI
client's position is **not** preserved while an Anthropic client's is. The change leaves
it alone on purpose: keeping the position would hand Anthropic a mid-conversation
system message that models without the feature answer with a `400`, a regression for
traffic that works today.

**What the fixtures pin:**

- `anthropic/system-role.json` is `{ request }`: a two-block `system`, then `user`, a
  `system` entry with string content, `assistant`, `user` and a trailing `system`
  entry whose one text block carries a plain `cache_control`. The suite
  (`anthropic.spec.ts`) checks `canon(requestOut(requestIn(request)))` equals
  `canon(request)` and that `requestIn(requestOut(requestIn(request)))` equals
  `requestIn(request)`, that the IR and the wire keep the five roles in order with the
  top prompt outside `messages`, and that the marker stays on the same block.
- `openai/mid-conversation-system.json` is `{ request, normalized }`, where `normalized`
  is an OpenAI wire request: the three system texts (the leading one, the late `system`
  message and the `developer` message) as one leading `system` message of three text
  parts, and no entry for either late message. `openai.spec.ts` checks `In(request)`
  equals `In(normalized)` and `canon(Out(In(request)))` equals `canon(normalized)`, and
  `request-fidelity.spec.ts` that serialized to an Anthropic upstream the three blocks
  are the top-level `system` array and not among `messages`.

**What `system-role.json` deliberately leaves out**, because each is pinned by a unit
case instead: a `clear_at`, a message-level `output_config`, `tool_addition` and
`tool_removal` blocks (the documented drops, `anthropic.spec.ts`), an empty, effort-only
or tool-only entry (the skip), an unknown role (the refusal) and every cross-protocol
output (`request-fidelity.spec.ts` and the `system-role-message-marker-upgraded` case of
`cache-policy.json`, whose OpenAI serialization carries the entry as a `system`
message). The fixture is hand-authored to the documented wire, not a live capture.

## The client-facing Responses wire (add-responses-endpoint)

`golden/responses/*` covers `POST /v1/responses` (`responses-client.ts`). The fixtures are
hand-authored to the reference named under Provenance. The two upstream requests and two
client frame lists in `cross.json` were generated from the module once, then reviewed by
hand. The suites are `responses-golden.spec.ts` and `responses-client.spec.ts`.

- `plain`, `tools-multiturn` (parallel calls), `multimodal` (URL and base64 images, an
  `incomplete` answer) and `malformed-tool` — `{ request, response }`, canonical round-trip.
- `reasoning-drop` — `{ request, normalized }`: a `reasoning` input item and every accepted
  extra, none of which reaches the IR.
- `system-hoist` — `{ request, normalized }`: see the asymmetry below.
- `streamed` — an upstream Responses lifecycle with a text item and two interleaved calls,
  once with each call finalized (`finalized`) and once with no `.done` item (`deferred`).
- `cross` — a Responses request with its Chat and Anthropic upstream forms, and a Chat and an
  Anthropic upstream stream with the client frames expected for each, asserted per event.

**Accepted and dropped** (none reaches an upstream): `metadata` (kept for the echo only),
`include`, `user`, `safety_identifier`, `prompt_cache_key`, `service_tier`, `truncation`,
`max_tool_calls`, `top_logprobs`, `stream_options`, `text.verbosity`, `reasoning.summary`,
`store: false`, a tool's `strict`, an item's `id` and `status`, an image `detail` other than
`auto`, `low` or `high`, `reasoning` input items, and any unknown top-level field. `null` for
a refused field is absent.

**Refused** with a fixed message naming the field (`UnsupportedRequestError`):
`previous_response_id`, `conversation`, `prompt`, `background: true`, `store: true`,
non-function `tools` and `tool_choice`, `item_reference`, any other unknown input item or
content part type, `input_file`, `input_audio`, `input_image` by `file_id`, and a
`text.format` other than `text`. A body that is not the wire's shape (no `input`, an unknown
role, a call or call output without its `call_id`) is the proxy's generic `400`.

**System and developer hoist.** `instructions` and every `system` or `developer` message join
the top-level system prompt in that order, as for Chat Completions, so a later message's
position is **not** preserved. `canon` folds only the leading ones, so the fixture compares
against its `normalized` form.

**Assistant text after a call** joins the assistant message that holds the call, so the
call stays next to its result on a Chat upstream.

**Echo.** The response object (and `response.created`, `response.in_progress`, the terminal
event) repeats `instructions`, `tools`, `tool_choice`, `parallel_tool_calls`, `temperature`,
`top_p`, `max_output_tokens`, `metadata`, `reasoning` and `text` as the client sent them.
An absent field stays absent. It is never logged or stored.
Because it is re-serialized, an echoed field nested 256 levels or deeper is refused as a
malformed request before anything is sent upstream.

**Tool output images.** `input_image` parts in a `function_call_output` reach every upstream.
A Chat tool message is text only, so toward an OpenAI-compatible upstream they follow the
turn's tool messages in a `user` message labelled with the call id, whichever endpoint the
request came in on.

**Reasoning tokens.** Read from all three upstream wires into `NormalizedUsage.reasoningTokens`
(a subset of output tokens) and written only as the Responses
`output_tokens_details.reasoning_tokens`, absent when not reported. Chat and Anthropic client
output does not carry it. It is neither priced nor stored.

**Stream.** `output_text` parts carry empty `annotations` and `logprobs`. A stream with no stop
reason ends with one `event: error` frame and no `response.completed`; no `data: [DONE]` is
written. The proxy core's own terminal error frame has no `sequence_number`.

## Error matrix

The `error` cases covered are **in-band** stream `error` events and malformed/edge
wire payloads. Specifically (`stream-fidelity.spec.ts`):

- an in-band OpenAI `{ error }` stream frame → a normalized `error` event (no
  `TypeError` on `choices`);
- a **truncated** stream — OpenAI exhausting without `[DONE]`/a finish chunk, or
  Anthropic without `message_stop` → a normalized `error` (type `truncated`),
  never a fabricated clean terminator;
- a **malformed streamed** Anthropic `tool_use` (argument fragments that never
  form valid JSON) → finalized as the `inputParseError` variant, never thrown;
- an **unknown streamed block** (e.g. Anthropic `thinking` / `thinking_delta`) →
  skipped, so it never reaches the proxy as a malformed `tool_use_delta`;
- the non-streaming `malformed-tool` fixture (invalid tool JSON) and split SSE
  frames.

HTTP transport errors (non-2xx, connection failures) are **out of scope here** —
they belong to the provider layer (#6) and the proxy (#10). The streamed
`/v1/messages` client wire (the Anthropic serializer, incl. the single
usage-bearing `message_delta` before `message_stop`) is asserted end-to-end in
`packages/control-plane/test/proxy/inference-proxy.e2e-spec.ts`.

Chat Completions includes a reported reasoning-token count in
`usage.completion_tokens_details.reasoning_tokens`. Streaming carries it in the
terminal usage chunk when the client requests usage. The count is part of
`completion_tokens`.
