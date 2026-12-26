---
'@polyrouter/shared': minor
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
'@polyrouter/frontend': minor
---

Sticky auto routing: an opt-in per-tenant switch on the Routing page holds a conversation's
`auto` turns on the target that served it (decision layer `sticky`). `ROUTING_AUTO_STICKY=off`
disables it instance-wide; `ROUTING_AUTO_STICKY_TTL_SECONDS` and
`ROUTING_AUTO_STICKY_TIMEOUT_MS` tune the Redis pins. One additive migration.
