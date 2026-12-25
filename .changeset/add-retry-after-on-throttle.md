---
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
---

A `429` or `503` that ends a request because its chain is rate limited, unavailable, circuit-open
or plan-paused now carries `Retry-After` in whole seconds (1 to 60) on `/v1/chat/completions`,
`/v1/messages` and `/v1/responses`. The value comes from polyrouter's own breaker and plan-pause
state, never from the provider. `PROXY_THROTTLE_RETRY_AFTER_S` (default `5`) is the delay used
when polyrouter has no remaining time of its own; `0` turns the header off.
