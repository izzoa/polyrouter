---
'@polyrouter/control-plane': minor
'@polyrouter/data-plane': minor
'@polyrouter/frontend': minor
---

`/v1/models` now states limits for tier keys and `auto` (a floor over the models they can use,
absent when any is unknown) and an output limit for known models, under OpenRouter-style,
LiteLLM-style and Anthropic names. A model with no catalog row is now described by its provider's
own listing, marked `capabilities_estimated`.
