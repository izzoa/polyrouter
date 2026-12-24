---
'@polyrouter/control-plane': minor
'@polyrouter/frontend': minor
'@polyrouter/shared': minor
---

An agent key can list just `auto` and your tier keys, for platforms that build their model picker
from `GET /v1/models` and cannot cope with every id.

- Set **Model list** to **Tiers only** on the Agents page, or `PATCH /api/agents/:id` with
  `{ "modelListing": "tiers" }`. The default is `all`, which lists what it did before.
- `GET /v1/models?scope=tiers` shortens the list for one call. `scope` can only narrow.
- This is visibility, not authorization: a hidden id still routes and `GET /v1/models/{id}` still
  returns it.

Upgrade note: one additive migration.
