---
'@polyrouter/shared': minor
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
'@polyrouter/frontend': minor
---

An agent can be pinned to a default tier, on the Agents page or with
`PUT /api/agents/:id/default-tier`.

- Requests for `auto` or no model go to that tier with no automatic routing, recorded with the
  decision layer `agent`. Anything the client names still wins, and a pin never starts a batch
  request.
- The agent's `/v1/models` `auto` limits are the pinned tier's.
- One additive migration; existing agents are unchanged.
