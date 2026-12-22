---
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
'@polyrouter/shared': minor
'@polyrouter/frontend': minor
---

A client's reasoning effort now follows the request to the provider that serves it.

- A ChatGPT-subscription model now receives the effort (`reasoning: { effort }`); it used to be
  dropped. A value the model does not accept becomes the closest one it does: `none` and `minimal`
  become the lowest level (`low` when the model's levels are unknown), `ultra` and `persistent`
  the highest.
- Across vendors the effort is mapped or clamped when the target model's levels are known, else
  dropped as before. An Anthropic target
  receives `output_config.effort`; this follows Anthropic's documentation and has not been tested
  against the live API.
- An OpenRouter-style `reasoning: { effort }` on OpenAI Chat input is now read. A `null`, empty or
  object `reasoning_effort` is no longer forwarded.
- Levels come from your own setting (Providers page, or `PATCH /api/models/:id` with
  `reasoningEfforts`), then a bundled table, else unknown.
- New metric `polyrouter_reasoning_effort_total{outcome}`.

Upgrade note: one additive migration (`model.owner_reasoning_efforts`, nullable, no backfill).
Requests with no effort are byte-identical. Higher effort on a ChatGPT model now spends more of the
plan's quota.
