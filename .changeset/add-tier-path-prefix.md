---
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
'@polyrouter/frontend': minor
---

A tier can be pinned in the base URL, for clients that can set a URL and a key but no header.

- `https://<host>/tier/<key>/v1` (OpenAI) and `https://<host>/tier/<key>` (Anthropic) serve chat
  completions, messages, responses and models, asking for tier `<key>` as `x-polyrouter-tier`
  does. A named model still wins.
- An unknown tier in the path is a 404 `tier_not_found`; it never falls back to default routing.
- Pinned requests record the new decision layer `path`, which the Requests page lists under
  Explicit and the listing's `layer` filter accepts.

Upgrade note: no migration and no new setting.
