---
'@polyrouter/frontend': minor
'@polyrouter/shared': minor
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
---

A bridged tier can ask for a one-hour Anthropic prompt cache, and bridged cache use is metered

**The setting.** A tier gains `bridgeCacheTtl`, `keep` (the default) or `1h`, set on its Routing card (**Cache lifetime**, with a confirmation for 1 hour) or with `PATCH /api/routing/tiers/:id`. On `1h`, a bridged request sent to an Anthropic entry has `ttl: "1h"` set on the cache markers the client already sent, and only when every marker is plain. A request with a `ttl: "5m"` marker, with a marker polyrouter cannot read, or with no marker is sent unchanged, and no marker is ever added. The synchronous path and `/v1/batches` items are never rewritten. Not every five-minute choice can be seen: Claude Code 2.1.333 sends no `ttl` under `FORCE_PROMPT_CACHING_5M` or `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` (observed against a local stub), so a tier that must stay at five minutes stays on `keep`.

**The 1-hour write rate.** `1h` is accepted only when every reserved entry that takes a lifetime resolves a batch 1-hour write rate. No source publishes Anthropic's, so polyrouter prices it by Anthropic's documented rule, 2 x the model's batch input rate, for the Anthropic family only. It is a documented rule, not a published price, and has not yet been compared with a billed amount. It is labelled `documented_rule`, stored with the rule's page URL on the job and on every ledger row, never recomputed, and always beaten by a sourced figure or an operator override. It is the one rate polyrouter computes rather than reads, which supersedes, for this rate alone, the batch cache-pricing note in this release that nothing is computed from a multiplier and the rate stays unknown. If no rate resolves when an item is submitted, the item keeps the client's own lifetimes.

**Refused at once.** A bridged request whose cache layout the provider would reject (more than 4 breakpoints, a longer lifetime after a shorter one, or a request-level lifetime that differs from the last block's) and that no reserved entry can serve now gets `400 batch_item_invalid`, with its own fixed message, instead of failing hours later. This applies whatever the tier's setting.

**A larger reservation.** An item sent to Anthropic with a 1-hour marker, a `/v1/batches` item included, now reserves its input at the 1-hour write rate: twice the batch input rate unless the model's price states another figure.

**Whether it pays off.** Per-agent counters kept for seven days, `GET /api/bridge/cache-stats?days=1..7`, `polyrouter_bridge_cache_policy_total{outcome}`, `polyrouter_bridge_cache_tokens_total{kind}`, and a new notification, `bridge_cache_below_breakeven` (**Batch caching not paying off**), sent at most once a day per agent, entry and lifetime when the cache-read share is below break-even. A channel receives it only once subscribed to it.

**Optional settings.** `BRIDGE_ANTHROPIC_BETA` (empty by default) puts an `anthropic-beta` header on the create of a bridged job that carries a 1-hour marker, and `BRIDGE_OPENAI_CACHE_KEY` (`off` by default) adds a per-owner pseudonymous `prompt_cache_key` to bridged OpenAI items. Whether a batch needs a beta value, and whether it honours the key, have not been verified against a live provider. A client's own `anthropic-beta` and `prompt_cache_key` are still never forwarded.

**Reads.** A model's effective prices in the dashboard API gain `cacheWrite1hPricePer1m` and `cacheWrite1hBasis`, and the batch price help says when the 1-hour figure comes from the documented rule. See "Cache lifetime" in `docs/batch-bridge.md`.

**Upgrade notes.**

- One migration runs on boot (`0053_white_lester`): `tier.bridge_cache_ttl` (default `keep`), a nullable `batch_job.cache_ttl`, and a nullable `cache_write_1h_basis` / `cache_write_1h_basis_url` pair on `batch_job`, `request_log` and `request_attempt`, under five CHECK constraints, with no index and no backfill. Every tier starts on `keep`.
- Four optional settings, validated at boot: `BRIDGE_CACHE_ALERT_ENABLED` (`true`), `BRIDGE_CACHE_ALERT_MIN_TURNS` (`20`), `BRIDGE_ANTHROPIC_BETA` (empty) and `BRIDGE_OPENAI_CACHE_KEY` (`off`). The repo's `docker-compose.yml` does not forward them; add the key to pass one through.
- No request's cache lifetime changes until a tier is set to `1h`. The layout refusal, the larger reservation, the documented-rule price and the counters apply from the first boot.
- A `/v1/batches` Anthropic item that writes the cache at one hour is now priced by the documented rule, where the model's batch input rate is known, instead of recording an unknown cost. Earlier rows keep what they recorded.
- A manual price override replaces the model's whole price row and freezes it against refreshes, so restate every rate you want to keep when you use one to set a batch price or a 1-hour figure.
- Rolling back: an older image ignores the new columns, a tier stored `1h` behaves as `keep`, no recorded cost changes, and the new Redis counters expire within seven days.
