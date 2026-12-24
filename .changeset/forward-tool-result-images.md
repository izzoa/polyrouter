---
'@polyrouter/data-plane': patch
---

Tool-result images now reach OpenAI-compatible upstreams: they are sent in a `user` message after the turn's tool messages instead of being dropped. A model that accepts text only may now reject such a request.
