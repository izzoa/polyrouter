---
'@polyrouter/shared': minor
'@polyrouter/control-plane': minor
'@polyrouter/frontend': minor
---

An agent can be capped on requests per minute and on concurrent requests, from the Agents page or
`PUT /api/agents/:id/limits`. A request over a cap is refused with a `429` carrying `Retry-After`,
before any provider is called, on chat, messages and Responses including the `/tier/<key>` base URL.

- Both caps are off by default; one additive migration.
- The caps fail open: if Redis is unavailable, requests are let through.
- New optional settings: `AGENT_LIMITS_REDIS_TIMEOUT_MS` (50) and `AGENT_LIMITS_LEASE_MS` (60000).
