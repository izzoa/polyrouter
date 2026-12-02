---
'@polyrouter/frontend': minor
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
---

A system message inside an Anthropic conversation now keeps its role, its place and its cache marker, and an unknown role is refused

**The bug.** An Anthropic-protocol request can carry a message with `role: "system"` inside `messages`. Claude Code 2.1.333 sends one on its default requests: the last entry of `messages`, one text block that carries a cache marker (observed against a local capture stub). On later turns Claude Code 2.1.334, run the same way, kept the entry second in the conversation as plain string content, its marker moved to the last user message. Other versions were not captured. polyrouter's translator sent that entry upstream as an `assistant` turn, so the request ended with an assistant turn, which Anthropic documents as a prefill and a `400` on a model that accepts the role, or the entry sat beside an assistant turn that Anthropic combines with it. To an OpenAI Chat upstream it became a `user` message. The synchronous path, a bridged item and a `POST /v1/batches` item all serialize through the same code, so all three were affected. What Anthropic does with the old or the new request has not yet been tried against a live provider (pending probe verification).

**The fix.** The entry is carried in place with its text and its marker: `role: "system"` to an Anthropic upstream, as a block array so the marker keeps its position (a tool call, its result and the system entry after it keep that order), a `system` message to an OpenAI Chat upstream (its text only, because a cache marker has no wire there and is dropped, as every marker is), and a `developer` item to the Responses protocol (whether the live ChatGPT backend accepts it has not been checked). It is never a `user` message. On a `1h` bridge tier its marker is upgraded with the others, and the markers' count and order do not change. An entry with nothing polyrouter can carry (empty, effort-only or tool-only) is left out, never sent empty.

**What is still dropped.** A turn-scoped `clear_at`, a message-level `output_config` and `tool_addition` and `tool_removal` blocks are still not forwarded, as before; the bug had hidden them. The text and its marker are kept, and polyrouter forwards no client `anthropic-beta` header. Claude Code 2.1.334 put a message-level `output_config` (an `effort` directive) on that entry in every request of a local capture run, so that directive is dropped on each of its default requests, while the request-level `output_config` is still forwarded. An OpenAI-protocol client's `system` and `developer` messages are still merged into the system prompt wherever they sit, so the position of a late one is not kept for such a client.

**An unknown role is refused.** A message whose role is none of `user`, `assistant` and `system` used to go upstream as an `assistant` turn. On `/v1/messages`, a bridged request included, it is now the generic `400` for an invalid request body, before any job exists. In a `POST /v1/batches` item it is `batch_item_invalid`, naming the item. The role is never echoed. The OpenAI protocol's handling of an unknown role is unchanged.

**Upgrade notes.**

- A model that does not support a system message inside the conversation is documented to answer the provider's own `400` to such a request, where the old code turned the entry into assistant text and the request sometimes went through (pending probe verification). polyrouter keeps no model list; a fallback chain walks that `400` like any `bad_request`. Placement (the entry cannot come first, must follow a `user` turn and cannot sit between a tool call and its result) is the provider's rule, and polyrouter does not check it.
- No migration, no new setting and no recorded value changes. A bridged request's claim key is a function of the body the client sent and not of the serialization, so no key changes and a retry sent after the upgrade still attaches to its open job.
- See "A system message inside the conversation" under "Cache lifetime" in `docs/batch-bridge.md`.
