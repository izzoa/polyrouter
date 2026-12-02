---
'@polyrouter/frontend': minor
'@polyrouter/shared': minor
'@polyrouter/control-plane': minor
---

A bridged request can keep its own cache lifetimes on a one-hour tier

**The header.** A bridged request that carries `x-polyrouter-cache-ttl: keep` is sent to Anthropic with its cache markers exactly as the client wrote them, even on a tier set to `1h`. This is how one agent stays on five minutes without moving its whole tier to `keep`: Claude Code with `FORCE_PROMPT_CACHING_5M` or `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` sends markers with no `ttl`, which read exactly like its default, so a `1h` tier upgraded them. The one value that means anything is `keep`, in any case and with surrounding spaces ignored. Every other value, an empty one and a repeated header are ignored, and the request is never refused, warned about or logged for it.

**What it does and does not do.** It only leaves the markers the client sent as they are. It never adds, lengthens or shortens one, so a client's own `ttl: "1h"` stays `1h`, and it can only lower paid work. A request whose cache layout the provider would reject is still refused. It is read only when a bridged claim or a fallback hop is submitted to an Anthropic entry of a tier set to `1h`, once per attempt, and each attempt is judged by the request that submits it. It changes nothing on a `keep` tier, for an OpenAI or OpenRouter entry, on `POST /v1/batches`, on the synchronous path, or for a retry that attaches or a result that is redelivered. A request kept this way reserves as the markers it carries imply: at the 5-minute write rate, and at the 1-hour rate only when the client wrote `ttl: "1h"` itself. It is not part of a request's identity, so a retry that adds or drops it attaches to the open job, and the job keeps the lifetimes it was submitted with. Its value is stored, logged, labelled and echoed nowhere.

**Measuring it.** `polyrouter_bridge_cache_policy_total{outcome}` gains the label `kept_by_request`, counted once per attempt. A job's recorded `cache_ttl` still states what its item carried (`5m` for markers with no `ttl`), and no column records why.

**In Claude Code.** The Claude Code recipe on the Agents page gains one note: add `x-polyrouter-cache-ttl: keep` on its own line of `ANTHROPIC_CUSTOM_HEADERS`, which is one variable, so the recipe's hold line stays. The default recipe does not send the header: a tier set to `1h` is the owner's agreement to the upgrade for agents that send plain markers, and the header is the agent's own opt-out. `docs/batch-bridge.md` gains "The request header" under "Cache lifetime", and its table of what Claude Code sends now says a five-minute setting is upgraded unless the header is sent.

**Checked locally.** Claude Code 2.1.334, run against a local capture stub with a fake key and no provider call, sent both lines of a two-line `ANTHROPIC_CUSTOM_HEADERS` on every request of a one-shot run, a tool turn, a subagent, an interactive session and `/compact`, set from a settings file and from the shell, with the value as written. Other versions were not captured.

**Upgrade notes.**

- No migration, no new setting, and no change for a request that does not carry the header.
- Nothing changes for an agent until it sends the header. A header that an intermediary strips, or a mistyped value, silently leaves the 1-hour upgrade on, which writes a cold cache entry at twice the base input price instead of 1.25 times and reserves more of a `block` budget; a `kept_by_request` count of zero from an agent set up this way shows that it is not arriving.
- `ANTHROPIC_CUSTOM_HEADERS` is one variable. If you already use it, add the line to the value you have.
