---
"@polyrouter/shared": patch
"@polyrouter/data-plane": patch
"@polyrouter/control-plane": patch
"@polyrouter/frontend": patch
---

Show client thinking controls, controls sent on each provider attempt, and provider-reported reasoning-token usage in the request inspector. The trace works with body capture off. An additive migration adds the nullable `request_log.thinking_trace` column.
