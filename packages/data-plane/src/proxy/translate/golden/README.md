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
- reasoning controls — OpenAI `reasoning_effort` and Anthropic `thinking` are
  tagged with their source protocol in the IR and emitted **only** back to that
  protocol; each is **dropped** crossing to the other (no semantic map).
- `output_config` (Anthropic effort / format) — source-tagged opaque
  passthrough carried Anthropic→Anthropic; **dropped** crossing to OpenAI (no
  semantic map; the translator never interprets the payload).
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
  `applied`, and `openai` the OpenAI one.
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
