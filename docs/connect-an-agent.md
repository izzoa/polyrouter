# Connect an agent

polyrouter speaks the OpenAI and Anthropic wire protocols, so any tool that lets you
set a **base URL** and **API key** works with no other changes. Create an agent key in
the dashboard (**Agents → New** — it looks like `poly_…` and is shown once), then point
your client at your instance:

- **Base URL:** an **OpenAI** SDK/client uses `https://<your-instance>/v1`; an **Anthropic** SDK uses
  `https://<your-instance>` (it appends `/v1/messages` itself). The raw endpoints are
  `/v1/chat/completions`, `/v1/messages`, [`/v1/responses`](#responses-clients), and `/v1/models`.
  To pin a tier for every request from one client, see [Pin a tier in the base URL](#pin-a-tier-in-the-base-url)
- **API key:** the `poly_…` key from the dashboard (sent as `Authorization: Bearer poly_…`)
- **Model:** an explicit model id (e.g. `gpt-4o`), `auto` (let the router pick), a tier key, or a
  [tier alias](./routing.md#tier-aliases). A tier can also be asked for with the
  `x-polyrouter-tier` header — a tier you've created under Routing (only `default`
  exists out of the box; an unknown tier value falls back to default routing)

```bash
# OpenAI-compatible
curl https://<your-instance>/v1/chat/completions \
  -H "Authorization: Bearer poly_your_key" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}'

# Anthropic-compatible
curl https://<your-instance>/v1/messages \
  -H "Authorization: Bearer poly_your_key" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-3-5-sonnet","max_tokens":256,"messages":[{"role":"user","content":"hi"}]}'

# Pin a routing tier instead of a model:
#   -H "x-polyrouter-tier: fast"   (with "model":"auto")
```

The router applies your configured fallbacks, spend limits, and cost tracking on every
call. Explicit routing (a named model) is the reliable core; `auto` and tier routing are
opt-in and always degrade back to explicit/default.

### Find a request: the request id and the client tag

Every response from `/v1/chat/completions`, `/v1/messages` and `/v1/responses` (also under a
`/tier/<key>` base URL), success or error, streamed or not, carries the header
`x-polyrouter-request-id`. It is the id of the request's row in polyrouter.

To tell apart jobs that share one agent key, send your own label in `x-polyrouter-tag`:

```bash
curl -i https://<your-instance>/v1/chat/completions \
  -H "Authorization: Bearer poly_your_key" \
  -H "x-polyrouter-tag: nightly:summarize" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}'
```

- A tag is 1 to 64 characters: first an ASCII letter or digit, then letters, digits or
  `.` `_` `:` `/` `-`. It is case-sensitive and is never trimmed or shortened.
- An invalid or repeated header is ignored: the request is served as usual and no tag is recorded.
- The tag is a label only. It never changes routing, is not sent to the provider, and is not a
  metric label. Do not put prompt text or anything secret in it.
- A custom header rule cannot be keyed on `x-polyrouter-tag`: saving one is refused, and one
  saved earlier no longer matches.
- A request refused before it is admitted has no id: a `401`, a body that is not valid JSON or
  is too large, and the shutdown `503`. An admitted request refused early (an unknown model, for
  example) still carries an id, though no row is written for it.
- A request answered through the [batch bridge](#unattended-agents-on-the-batch-bridge) carries
  no request id (its join key is `x-polyrouter-batch-id`, present once the attempt is bound to a
  batch job), and records no tag. Nor do `/v1/batches` items.
  (If the bridge takes a stream over only after its response headers have already been sent, the
  request id on it names no row.)

To look rows up, call the dashboard API signed in (it takes your session, not the agent key),
with a time range that contains the request:

```
GET /api/analytics/requests?from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z&requestId=<id>
GET /api/analytics/requests?from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z&clientTag=nightly:summarize
```

Each row returns its `clientTag`.

### Pin a tier in the base URL

A client that lets you set a base URL and a key but no header, and that has to send a `model`,
can carry the tier in the base URL. `<key>` is a tier you've created under Routing:

| Client        | Base URL                                |
| ------------- | --------------------------------------- |
| OpenAI SDK    | `https://<your-instance>/tier/<key>/v1` |
| Anthropic SDK | `https://<your-instance>/tier/<key>`    |

```bash
# OpenAI Chat Completions
curl https://<your-instance>/tier/<key>/v1/chat/completions \
  -H "Authorization: Bearer poly_your_key" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}'

# OpenAI Responses
curl https://<your-instance>/tier/<key>/v1/responses \
  -H "Authorization: Bearer poly_your_key" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","input":"hi","store":false}'

# Anthropic Messages
curl https://<your-instance>/tier/<key>/v1/messages \
  -H "Authorization: Bearer poly_your_key" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","max_tokens":256,"messages":[{"role":"user","content":"hi"}]}'
```

`/tier/<key>/v1/models` and `/tier/<key>/v1/models/<id>` work too, and list the same models as
`/v1/models`.

- The path acts as the `x-polyrouter-tier: <key>` header does (a header remap rule for that value
  applies first), and it wins over that header if a request carries both.
- A named model or tier id in `model` still wins, and the path is then not read. Send `auto`, or
  an empty model, to use the pinned tier.
- **An unknown tier in the path is a `404` `tier_not_found`.** This differs from the header, where
  an unknown value falls back to default routing: a typo in a base URL would otherwise send every
  request to the `default` tier. The segment is matched exactly, including case, and is not
  percent-decoded.
- Nothing else is served under the prefix: batches, and any other path there, answer `404`. A tier
  reserved for batch answers `400 batch_reserved_tier`; the path never uses the batch bridge.

### Pin an agent to a tier on the server

If the client can set neither a header nor a base URL path, set the agent's **Default tier** on the
Agents page (see [Agent default tier](./routing.md#agent-default-tier)): its `auto` and unnamed
requests then go to that tier. When the client can change its base URL or its model name, a
[tier path pin](#pin-a-tier-in-the-base-url) or a [tier alias](./routing.md#tier-aliases) is usually
enough.

### Keep the model list short

`GET /v1/models` normally lists every model the router can use, which can be hundreds of ids. Some
agent platforms build their model picker from that list and cannot cope with so many. Each agent key
has a **model list** setting that shrinks it to `auto` and your tier keys:

- **In the dashboard:** on the **Agents** page, set the agent's **Model list** to **Tiers only**.
- **With the API:** `PATCH /api/agents/<agent-id>` with `{ "modelListing": "tiers" }`, or
  `{ "modelListing": "all" }` to list everything again. This is the dashboard's API: it needs your
  dashboard session, not an agent key.

A client that cannot change the key's setting, but can add a query string to its model URL, can ask
for the short list itself:

```bash
curl "https://<your-instance>/v1/models?scope=tiers" \
  -H "Authorization: Bearer poly_your_key"
```

`?scope=` can only narrow. `scope=tiers` shortens the list for that one request; no value widens the
list of a key set to **Tiers only**, and any other value is ignored.

This changes only what is listed, not what is allowed. A model that the list leaves out still works
when you name it in `model`, and `GET /v1/models/<id>` still returns it. The same applies under
`/tier/<key>/v1/models`.

[Tier aliases](./routing.md#tier-aliases) are listed after the tier keys in the full list. The short
list leaves them out, and they still work.

### Request limits

An agent can be given a cap on requests per minute, on concurrent requests, or both, each from 1 to 100000. Set them on the **Agents** page (**Request limits** on the agent's row), or with
`PUT /api/agents/<agent-id>/limits` and
`{ "maxRequestsPerMinute": 30, "maxConcurrent": 2 }` (send both fields; `null` means no limit). That
API needs your dashboard session, not an agent key. New agents have no limits.

The caps apply to `/v1/chat/completions`, `/v1/messages` and `/v1/responses`, with or without the
`/tier/<key>` base URL. A request over a cap is refused before any provider is called, with HTTP
`429` of type `rate_limit_error` in your client's own error shape:

| Cap                 | Message                                               | Code (OpenAI shape)       | `Retry-After`                                                        |
| ------------------- | ----------------------------------------------------- | ------------------------- | -------------------------------------------------------------------- |
| Requests per minute | `this agent has reached its request rate limit`       | `agent_rate_limit`        | Seconds left in the 60-second window (1 to 60)                       |
| Concurrent requests | `this agent has reached its concurrent request limit` | `agent_concurrency_limit` | `PROXY_THROTTLE_RETRY_AFTER_S` (5 by default), and at least 1 second |

A refused request uses up neither cap. It is not recorded in **Requests** and carries no
`x-polyrouter-request-id`. A request waiting on the batch bridge holds its concurrency slot until
it is answered. If Redis is unavailable, requests are let through.

### Limits in the model list

Many agent clients size their requests from `/v1/models`. Entries there state what polyrouter
knows, and a field is left out when the fact is unknown.

| What it says             | OpenAI envelope                                                                   | Anthropic envelope (`anthropic-version` header) |
| ------------------------ | --------------------------------------------------------------------------------- | ----------------------------------------------- |
| Context window           | `context_window`, `context_length`, `max_input_tokens` (one value)                | `context_window`, `max_input_tokens`            |
| Maximum output tokens    | `top_provider.max_completion_tokens`, `max_output_tokens` (one value)             | `max_tokens`                                    |
| Tools, vision, reasoning | `supports_tools`, `supports_vision`, `supports_reasoning`                         | the same                                        |
| Input kinds              | `architecture.input_modalities` (`text`, `image`)                                 | not listed                                      |
| Parameters               | `supported_parameters` (`tools`, `tool_choice`, `reasoning`, `include_reasoning`) | not listed                                      |

`capabilities_estimated: true` marks a window or flag that came from an adjacent catalog row or
from the provider's own model listing, not from the model's exact catalog entry. An output limit
only ever comes from the exact entry.

Listing `reasoning` / `include_reasoning` says that the model (or every counted member of a tier
or `auto`) is known to be able to reason. It does **not** say that a reasoning control your client
sends reaches the upstream: across vendor families `reasoning_effort` is dropped unless the target
model's levels are known, and `thinking` is not translated. See
[Reasoning effort](#reasoning-effort).

**A tier's limits are a floor over its chain:** the smallest window and output limit of the models
a request naming that tier can use (batch-only and batch-reserved entries are left out). A request
that fits the floor fits every member. A flag is `true` or `false` only when every member agrees.
If one member's value is unknown, that field is absent; set it in the client. A tier never carries
a price.

A tier named the same as one of your model ids is reached by that name as the **model**, so its
entry states that model's limits (none if the id is ambiguous or batch-only).

**`auto`'s limits are the same floor over everything `auto` can reach without a header:**

- the highest-priority `default` rule's target, or the `default` tier if there is no such rule
  (also where a cascade falls back to);
- the `auto_workload` target of each workload class;
- the `auto_high` and `auto_low` targets, including class-scoped ones (also the two cascade legs).

The numbers move when those rules or those tiers' chains change, whether or not the automatic
layer that uses a rule is switched on. A request that sends `x-polyrouter-tier`, matches a rule on
another header, or uses a `/tier/<key>` base URL is routed by that instead, and can land on a model
smaller than `auto`'s floor. One unknown member among the counted ones withholds the number, and
`auto` is bare when its default target cannot serve. `auto` never carries a price.

**A pinned agent's `auto` is different.** For a key whose agent has a
[default tier](./routing.md#agent-default-tier), `auto`'s limits are the pinned tier's floor, so two
keys on one instance may see different numbers. A pin whose tier was deleted shows the
instance-wide figure; an empty or batch-reserved pinned tier shows none.

The limits are advice to the client: polyrouter does not check a request's size against them.

### Terminal agents (Claude Code, OpenClaw, Hermes)

Terminal-native agents are configured with a **config file** rather than SDK code.
OpenClaw and Hermes speak the OpenAI-compatible endpoint, so point their `base_url` at
`https://<your-instance>/v1` with your `poly_…` key and let the router pick the model
(`auto`). Claude Code speaks the Anthropic one. The dashboard's **Agents → New** picks the harness
and shows the exact block once, with a **Copy snippet** control; the equivalents are:

**OpenClaw** — `~/.openclaw/openclaw.json` (JSON5): register the router as a provider and
make it the default —

```json5
{
  models: {
    providers: {
      polyrouter: {
        baseUrl: 'https://<your-instance>/v1',
        apiKey: 'poly_your_key',
        api: 'openai-completions',
        models: [{ id: 'auto' }],
      },
    },
  },
  agents: { defaults: { model: { primary: 'polyrouter/auto' } } },
}
```

**[Hermes Agent](https://github.com/NousResearch/hermes-agent)** — `~/.hermes/config.yaml`:

```yaml
model:
  default: auto
  provider: custom
  base_url: 'https://<your-instance>/v1'
  api_key: 'poly_your_key'
```

Prefer to keep the key out of the YAML? Hermes supports env substitution — use
`api_key: ${POLYROUTER_KEY}` in `~/.hermes/config.yaml` and put `POLYROUTER_KEY=poly_your_key`
in `~/.hermes/.env`.

**Claude Code** — `~/.claude/settings.json`: its `env` block points the CLI at the router. Claude
Code appends `/v1/messages` to its base URL, so the URL is your instance's origin with no `/v1`,
and the key goes in `ANTHROPIC_AUTH_TOKEN`, which it sends as `Authorization: Bearer` —

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://<your-instance>",
    "ANTHROPIC_AUTH_TOKEN": "poly_your_key"
  }
}
```

Merge the `env` block into any `env` block already in that file. Save it as your **user** file,
`~/.claude/settings.json`, and never put the key in a project's own `.claude/settings.json`, which
is usually committed. The snippet gives no model line: whether Claude Code accepts a polyrouter
tier key as its model, which the batch bridge needs, is not yet verified. The bridge settings for
Claude Code are in [Client recipes](./batch-bridge.md#claude-code) and are pending probe
verification too. An agent is created with its harness and it cannot be changed afterwards, so an
agent made under another harness keeps it, and the Agents page's recipes list still includes the
Claude Code recipe.

### Reasoning effort

Set the effort the way your agent already does: `reasoning_effort` (OpenAI Chat), an
OpenRouter-style `reasoning: { effort }`, or `output_config.effort` (Anthropic). polyrouter
passes it as sent to a provider of the same vendor family. To the other family it goes only when
the target model's levels are known, and is dropped otherwise; `thinking` is not translated. A
higher effort uses more tokens, and on a ChatGPT subscription more of the plan's quota. On a
ChatGPT model, a value it does not accept becomes the closest one it does, so `none` or
`minimal` can turn into `low`. See [Reasoning effort](./routing.md#reasoning-effort) for the
rules across vendors.

### Responses clients

For a client that speaks OpenAI's **Responses** wire, polyrouter serves `POST /v1/responses`. Use
the same base URL and key as for any OpenAI client (`https://<your-instance>/v1` and `poly_…`).

```bash
curl https://<your-instance>/v1/responses \
  -H "Authorization: Bearer poly_your_key" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","input":"hi","store":false}'
```

**What works:** text and image input (an image URL or a base64 data URL), `instructions`, function
tools with `tool_choice` and `parallel_tool_calls`, streaming and non-streaming answers,
`max_output_tokens`, `temperature`, `top_p`, and a [reasoning effort](#reasoning-effort)
(`reasoning: { effort }`). Models, tiers, `auto`, `x-polyrouter-tier`, fallbacks and budgets work
as they do for Chat Completions, whichever kind of provider serves the request.

**The endpoint is stateless.** polyrouter keeps no response or conversation (request records hold
metadata only unless you opt in to body capture), and every answer says `store: false`. So:

- Send the whole conversation in `input` on each turn, and set `store: false` or leave it out.
- There is no route to retrieve, delete, cancel or list the input items of a response; each is a `404`.
- **Reasoning continuity is lost.** No reasoning items, summaries or `encrypted_content` are
  returned, and `reasoning` items you send back are dropped, so a model does not see its earlier
  reasoning on a later turn.

**What is refused.** Each of these is a `400` `unsupported_parameter` naming the field, before any
provider is called:

| Refused                                                         | Why                                        |
| --------------------------------------------------------------- | ------------------------------------------ |
| `previous_response_id`, `conversation`, `prompt`, `store: true` | They need content stored on the server     |
| `background: true`                                              | It needs a stored response to fetch later  |
| `item_reference` input items                                    | They point at a stored item                |
| `tools` or `tool_choice` other than `function`                  | Hosted and built-in tools are not provided |
| Any other input item type, such as a built-in tool's call       | polyrouter cannot pass it on               |
| `input_file`, `input_audio`, `input_image` by `file_id`         | Not supported, and there is no Files API   |
| `text.format` other than `text`                                 | Structured output is not translated        |

**Function tools only.** Configure your client to send only tools of type `function`: turn off web
search, file search, code interpreter, computer use, MCP, shell, patch and custom tools. One such
tool in the request refuses the whole request. polyrouter has not checked any particular client's
settings for this.

Other fields, such as `include`, `metadata`, `truncation`, `service_tier` or `reasoning.summary`,
are accepted and not sent to the provider. A tier reserved for batch answers
`400 batch_reserved_tier`, bridged or not.

This endpoint has been checked with the official OpenAI Node SDK against a local stub, not yet with a live Responses client.

### Unattended agents on the batch bridge

An agent that can wait minutes to hours for an answer can be served by a provider's discounted
batch API instead of a live call: name a batch-only tier with its bridge turned on as the `model`,
and mark the agent **bridge-ready** on the Agents page. The client has to be set up to keep
waiting, and the settings differ by client. [Batch bridge](./batch-bridge.md#client-recipes)
lists them for Claude Code, the OpenAI and Anthropic SDKs, LangChain and the Vercel AI SDK, and
the Agents page shows the same recipes beside each agent's switch. Codex cannot use the bridge.

When you create an agent, the key and its snippet are followed by a collapsed **Use this agent with
the batch bridge** section holding the recipe for that agent's own harness, in the key-reveal
dialog and in onboarding step 1. It only informs: it never marks the agent bridge-ready, because
that is your statement that the client is set up, and a link opens the Agents page in a new tab so
the key, which is shown once, stays on screen.

### Max-tokens field for OpenAI-compatible providers

Each **OpenAI-compatible** provider has a `maxTokensSpelling` setting (DB `max_tokens_spelling`)
that controls which wire field polyrouter sends the output-token cap under:

- `auto` (default) — kind-derived: a **local** provider emits `max_tokens` (older self-hosted
  runtimes like llama.cpp / LM Studio accept only that and **silently ignore** the newer field,
  which would drop your cap); every other kind emits `max_completion_tokens`, required by
  OpenAI's o-series and other reasoning models.
- `max_completion_tokens` / `max_tokens` — force one field. Set `max_tokens` for a **custom**
  endpoint that only understands the legacy field; `max_completion_tokens` for a reasoning
  endpoint reached through a custom `base_url`.

It only applies to OpenAI-compatible providers (Anthropic-compatible always uses `max_tokens`),
and is set on the provider create/update API (a dashboard control is a follow-up).
