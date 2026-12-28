---
'@polyrouter/control-plane': patch
'@polyrouter/frontend': patch
---

Preserve a dispatched rate limit when the last fallback member is skipped by its circuit breaker, with the existing retry delay and matching request log detail.
