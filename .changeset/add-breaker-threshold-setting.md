---
'@polyrouter/control-plane': minor
'@polyrouter/data-plane': minor
'@polyrouter/frontend': minor
'@polyrouter/shared': minor
---

The circuit breaker's trip threshold, fixed at 5 consecutive failures until now, is configurable.

- Set `PROXY_BREAKER_THRESHOLD` (1 to 100), or, as a self-host admin, save a value under
  Settings. The saved setting wins over the variable, and Reset returns to the variable or 5.
- A saved change applies on every instance within 30 seconds, without a restart.

Upgrade note: one additive migration. With nothing set, behaviour is unchanged.
