---
'@polyrouter/control-plane': minor
'@polyrouter/data-plane': minor
'@polyrouter/frontend': minor
---

A synchronous request that asks for reasoning effort `high` or above with an output limit below what the serving model allows is now sent with the limit raised to the model's maximum (from the price catalog, less the estimated prompt). A provider refusal the raise can cause is retried once at your limit. This includes client-named models, so output and cost can exceed the `max_tokens` you sent. `PROXY_OUTPUT_LIMIT_RAISE=false` turns it off.
