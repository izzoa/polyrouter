---
'@polyrouter/frontend': minor
'@polyrouter/shared': minor
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
---

The draining refusal tells clients when to retry, and an image bound for OpenRouter's text-only batch API is refused at submission

Two small, deliberate behaviour changes land with a set of internal seams that change no response.

**The draining 503 carries a retry hint.** While the server is shutting down, every `/v1` request it refuses (inference on `/v1/chat/completions` and `/v1/messages`, streaming or not, and a batch results read) keeps its protocol-shaped `503 server is shutting down` body and now also carries `Retry-After: 60` and `x-should-retry: true`. Before, a client refused during a deploy got a bare 503 with no hint, and could retry into a socket that was about to close and fail its turn. The delay is the new `PROXY_DRAIN_RETRY_AFTER_S`: whole seconds, default `60`, validated at boot to 1 through 60 (boot fails naming the variable, and never echoing its value, otherwise). 60 is the ceiling because it is the largest delay common SDKs and Claude Code honour; lower it if your container restarts faster. The drain itself is unchanged: new inference is refused, open streams get the same fixed 15 s, and no other `/v1` error (an upstream 429 or 503, an open circuit, a budget refusal) gains either header. The variable is listed in `docs/self-hosting.md` beside the drain note.

**An image bound for OpenRouter's batch API is refused up front.** OpenRouter's batch API accepts text only, and each batch adapter now declares that. A `POST /v1/batches` item with image content bound for it, whether a user-message image (embedded data or a URL), one inside a tool result, or one in the system prompt, is now refused with `400 batch_item_invalid`, in the endpoint's envelope. The message names the first offending item's `custom_id` and the fixed rule `contains image content, which the resolved provider's batch API does not accept (text only)`, and no job row, spend reservation or upstream call is made. Before, such a batch was written as a job and reserved spend before it reached OpenRouter. Anthropic and OpenAI batches, which accept images, and OpenRouter batches that carry only text, tool definitions, tool calls and text tool results, are unaffected.

Nothing else changes: no other response, recorded row or migration, and no new dependency, and the Routing page renders as before. The rest of the change is groundwork for a later release and is not reachable from the API: one shared ordering of a tier's batch-reserved entries (the resolver's batch candidate and the Routing page now read it, with the same result), a drain registry in a module of its own with a drain-start hook that nothing registers yet, optional response headers on `/v1` errors, and a one-item batch submission that nothing calls outside its tests.
