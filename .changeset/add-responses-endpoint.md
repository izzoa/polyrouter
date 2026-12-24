---
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
'@polyrouter/shared': minor
'@polyrouter/frontend': minor
---

A stateless `POST /v1/responses` endpoint serves clients that speak the OpenAI Responses wire.

- Text, images, function tools and streaming work with any provider, using the same agent keys,
  routing, fallbacks, budgets and cost records as Chat Completions.
- Nothing is stored, and every answer says `store: false`. `previous_response_id`, `conversation`,
  `prompt`, `store: true`, `background: true`, non-function tools, `item_reference`, file and audio
  input, images by `file_id` and a non-text `text.format` are refused with a 400
  `unsupported_parameter`. Reasoning is not returned or replayed.
- The batch bridge does not serve this endpoint.

Upgrade note: no migration and no new setting.
