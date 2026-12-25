---
'@polyrouter/control-plane': minor
'@polyrouter/shared': minor
'@polyrouter/frontend': minor
---

Every `/v1/chat/completions`, `/v1/messages` and `/v1/responses` response now carries
`x-polyrouter-request-id`, and an optional `x-polyrouter-tag` request header is recorded on the
request's row. The request listing returns `clientTag` and filters by `clientTag` or `requestId`.
A custom header rule keyed on `x-polyrouter-tag` is now refused, and one already stored no
longer matches. One additive migration.
