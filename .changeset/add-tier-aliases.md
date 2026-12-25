---
'@polyrouter/control-plane': minor
'@polyrouter/data-plane': minor
---

The value of an `x-polyrouter-tier` header rule now works as a model name. With a rule that sends
`shopping` to a tier or a model, `"model": "shopping"` reaches it, on chat, messages, Responses,
batches and the batch bridge, and `GET /v1/models` lists it.

- A model id or a tier key of the same name still wins, so nothing that worked before changes.
- Aliases carry no limits or price in the list, and a **Tiers only** list leaves them out.
- No migration and no new setting.
