# Routing

Precedence order, first match wins:

1. **Explicit model** in the request body — always honored. It may be a model id, a tier key or a
   [tier alias](#tier-aliases), read in that order.
2. **Tier path pin** (a `/tier/<key>/v1` base URL), else the **`x-polyrouter-tier` header** → that
   tier's chain. See [Tier path pin](#tier-path-pin).
3. **Dashboard header rules** on other headers → their target tier or model.
4. **Agent default tier** — for a request whose model is `auto` or empty, the tier the agent is
   pinned to. No smart layer runs. See [Agent default tier](#agent-default-tier).
5. **`model: "auto"`** → the enabled smart layers, which engage only once nothing above
   matched, in this order: a **Workload target** for the request's detected class (if one
   is configured and usable), then the band targets — a class's own **scoped**
   `auto_high` / `auto_low` pair when you set one, the generic pair otherwise — through L1
   structural → L2 semantic (optional) → L3 cascade (whose cheap/strong legs honour the
   same class scope). See [Workload routing](#workload-routing).
6. **`default` tier** — the guaranteed catch-all.

The same order applies on `/v1/chat/completions`, `/v1/messages` and `/v1/responses`: tier ids,
model ids, `auto` and the `x-polyrouter-tier` header work alike on all three. `/v1/responses` is
stateless and serves function tools only. It refuses `previous_response_id`, `conversation`,
`prompt`, `store: true`, `background: true`, `item_reference` and other unsupported input items,
non-function tools and `tool_choice`, `input_file`, `input_audio`, an image by `file_id`, and a
non-text `text.format` (see [Responses clients](./connect-an-agent.md#responses-clients)). The
batch bridge does not serve it.

Whatever layer decides, the tier's fallback chain applies on provider failure, budgets are
enforced, and the decision (`decision_layer` + `routing_reason`) is recorded for the
inspector. If a smart layer is unavailable, `auto` silently degrades to the default tier.

If an exhausted chain ends on a circuit-open skip, a dispatched upstream `429` from a failed leg
supplies the answer. The existing retry delay still reflects the chain's earliest retry window.
The attempt that supplied the error is marked in the request log.

For context-limit diagnostics, the request listing records `thinkingTrace.requestedOutputLimit`
and `thinkingTrace.attempts[].outputLimitsSent`. The sent limits are in wire order, including a
retry at the original limit. A `null` entry means the upstream wire omitted the limit. An attempt
with a recognized structured size error also records `attemptFailures[].contextSizeCode`.

**Batch-only tiers.** A tier whose every entry is reserved for batch (the Routing page
marks it **Batch only**) has no capacity for interactive traffic. A synchronous request
that resolves to it — by the `model` field, the `x-polyrouter-tier` header, a header or
default rule, or the `default` tier itself — is refused on every one of those paths with
`400 batch_reserved_tier`, before any upstream call, and nothing is recorded for the
refused request. The message points at `POST /v1/batches`. A tier with no models at all
still answers `empty_tier`, and so does one that mixes reserved entries with an unreserved
entry that cannot serve. A band or workload target that names a batch-only tier never
produces this error: like an empty tier, it counts as unusable and `auto` falls through to
the default decision (which is refused only if the `default` tier is itself batch-only).
Naming a reserved model directly still works, because a reservation steers routing and is
not an access control. Batch work goes to `POST /v1/batches`, which sends it to the tier's
lowest-position reserved entry only.

**Batch bridge.** One exception to that refusal is opt-in per tier. A batch-only tier whose
bridge is turned on (the control in the tier's header on the Routing page) serves a request that
names the tier's key, or an [alias](#tier-aliases) of it, in the `model` field as a single-item batch job on a reserved entry, and the
agent waits for the result. The entries are tried one job at a time in position order, falling
through to the next when one fails or runs past its deadline. Nothing else reaches it: the
`x-polyrouter-tier` header, a header or default rule, `auto`, a band, workload or cascade target
and the `default` tier are still refused or skipped as above, a tier left at its default still
answers `400 batch_reserved_tier`, and the `default` tier can never be bridged. Only agents you
mark bridge-ready on the Agents page can start a bridged request. See
[Batch bridge](./batch-bridge.md) for the terms, the client settings and the errors, and its
[Cache lifetime](./batch-bridge.md#cache-lifetime) section for keeping a bridged tier's Anthropic
prompt cache for an hour.

## Tier aliases

A header rule on `x-polyrouter-tier` also makes its value usable as a model name. With a rule that
sends `shopping` to the `research` tier, `"model": "shopping"` is served by that tier; a rule that
targets a single model serves that model. There is nothing else to configure, and editing or
deleting the rule changes the alias on the next request.

- The `model` field is read as an owned model id first, then a tier key, then an alias. The match is
  exact and case-sensitive. `auto` is never an alias, and rules on other headers are not aliases.
- **A value that equals a tier key means two things.** In `model` it is the tier with that key; in
  the `x-polyrouter-tier` header (and a tier path pin) it is the rule's target.
- An alias works with `POST /v1/batches`, and with the batch bridge when it targets a tier.
- A synchronous request that names an alias reads **`decision_layer = explicit`** with the reason
  `explicit alias <value>`. Batch and bridged request rows do not name the alias: they read as the
  tier or model it resolved to (for example `explicit tier night batch`, or
  `explicit tier night batch bridge`).
- An alias whose tier or model was deleted answers `400 unresolved_target`.
- `GET /v1/models` lists the aliases that resolve after the tier keys, with no limits or price. A
  shadowed or dangling value is left out, and so is every alias in a
  [tiers-only list](./connect-an-agent.md#keep-the-model-list-short).

## Tier path pin

A request to `/tier/<key>/v1/...` asks for tier `<key>` as `x-polyrouter-tier: <key>` would:
a header remap rule for that value first, then the tier with that key. It serves
`/chat/completions`, `/messages`, `/responses` and `/models`; see
[Pin a tier in the base URL](./connect-an-agent.md#pin-a-tier-in-the-base-url) for the URLs.

- An explicit `model` still wins, and the pin is then not read. Otherwise the pin wins over an
  `x-polyrouter-tier` header on the same request.
- A pin that matches no tier and no remap value is a `404` `tier_not_found`. It never falls back
  to another rule or to `default`.
- A pin never bridges: a batch-only tier answers `400 batch_reserved_tier`, bridge on or not.
- Batches are not addressable under the prefix; use `/v1/batches`.

In Requests, a pinned request reads **`decision_layer = path`** with the reason `tier path: <key>`,
or `tier path rule: <value>` when a remap rule matched. It has no matched header, because none was
sent. It is listed under the **Explicit** filter; the API's `layer=path` returns only pinned
requests.

## Agent default tier

An owner can pin one agent to a tier: **Default tier** on its row on the Agents page, or
`PUT /api/agents/:id/default-tier` with `{ "tierKey": "heavy" }` (`null` clears it). It needs no
change to the client.

- It applies only when `model` is `auto` or empty. A named model, tier key or alias, a tier path
  pin, the `x-polyrouter-tier` header and other header rules all still win.
- It replaces the automatic layers and the `default` rule for that agent: a pinned request runs no
  workload, structural, semantic or cascade routing, and records the decision layer `agent`
  (listed under the Explicit filter).
- It chooses a default; it does not restrict which models the agent may use.
- **It never starts a batch request.** A tier reserved for batch answers `400 batch_reserved_tier`,
  and a tier with no models answers `400 empty_tier`.
- If the pinned tier is deleted, the agent's requests route as an unpinned agent's would. The
  recorded reason names the unavailable pin when the default decision serves the request, not when
  a smart layer decides an `auto` request. Creating a tier with the same key restores the pin.

## Workload routing

Beside the complexity bands, every `auto` request that Layer 1 evaluates records a
**workload** class — _what kind of work_ it is. The taxonomy is fixed (`v1`):

| Class        | Source                     | Detected from                                                                                       |
| ------------ | -------------------------- | --------------------------------------------------------------------------------------------------- |
| `code`       | structural (baseline)      | fenced-code share of the prompt (≥ 30 % and ≥ 200 chars by default — `ROUTING_WORKLOAD_THRESHOLDS`) |
| `vision`     | structural (baseline)      | an image content block                                                                              |
| `structured` | structural (baseline)      | a declared JSON / schema output format                                                              |
| `research`   | semantic (optional module) | the request embedding vs bundled per-class anchors — five-way cosine argmax with a margin           |
| `writing`    | semantic (optional module) | same                                                                                                |
| `none`       | —                          | nothing above applied — telemetry only, never routable                                              |

Among the structural classes vision > structured > code; the structural source always wins
when it found a class, and the semantic source never emits the structural classes (a
prose-only coding question usually records `none`). Detection is never keyword-based.

**Classification alone routes nothing.** You opt in per class on the Routing page:

- **Workload target** — an `auto_workload` rule binding one class to a tier or model. A
  matching `auto` request is _claimed_ before the band targets, Layer 2, and the cascade
  and served by that chain with `decision_layer = workload` (its band verdict is still
  recorded, never acted on). No target, or an unusable one (empty tier, unresolvable
  model) → the request follows the ordinary `auto` path. `none` can never be targeted.
- **Per-workload bands** — an `auto_high` / `auto_low` rule may carry a class as its
  _scope_. For a request of that class the scoped rule of a band decides: resolvable → it
  serves; unresolvable → that band is unroutable _for the class_ (never a silent
  substitution of the generic target). Only when a band has no scoped rule for the class
  does the generic rule apply — each band independently, so `auto_low(code) → cheap-code`
  beside a generic `auto_high` is a valid hybrid. The L3 cascade plans its cheap and strong
  legs with the same scope ("cascade within a class": cheap-code → strong-code). A class
  that also has a usable Workload target is claimed first and its scoped bands are never
  consulted (the card says so).
- **Semantic source** — `research` / `writing` light up when the semantic module is loaded
  (`SEMANTIC_MODEL_PATH` + `semantic` in `ROUTING_AUTO_LAYERS`, and the tenant's semantic
  layer on). A structural-`none` request is embedded **once** (the same vector serves
  Layer 2's band classification) and records the winning reserved class only when it beats
  every other class by `SEMANTIC_WORKLOAD_MARGIN` (0.05) and its cosine clears
  `SEMANTIC_WORKLOAD_MIN_SIM` (0.20); otherwise `none`. The anchors ship inside the
  package — no extra files — and the dashboard's auto-layers view reports the semantic
  workload state separately from L2. There is no new `ROUTING_AUTO_LAYERS` token and no
  new header: workload routing is a second verdict from the same layers, not a fourth.

**What is recorded.** The parent request-log row carries the workload quad —
`workload_class`, `workload_score`, `workload_source` (`structural` / `semantic`) and
`workload_revision` (`structural/v1/c1/<hash>`, `semantic/v1/s1/<hash>`) — and the
inspector shows the class as a chip. A claim records `decision_layer = workload`; a
class-scoped band or cascade decision's `routing_reason` **ends with ` scope=<class>`**
(class names only — never content). The Auto-performance card's **Workload mix** breaks
requests and spend down per class; its savings basis stays the **generic** strong target
(disclosed whenever scoped rules exist), and a cascade whose cheap leg was class-scoped
contributes no evidence to the optional learning loop. Everything degrades: a missing
model, a classifier fault, or a saturated embedder leaves the request on the ordinary
`auto` path — never an error.

## Sticky auto routing

An agent's tool loop sends the same conversation many times. With `auto`, each turn is
classified on its own, so a loop can move from one model to another mid-conversation and lose
the provider's prompt cache. **Sticky routing** keeps a conversation on the target that served
it.

Turn it on per tenant under **Routing → Auto routing → Setup → Conversations**. It is off by
default and needs no compose edit. It needs L1 (structural) routing: switching it on switches L1
on, and switching L1 off switches it off. The change applies from the next request.
`ROUTING_AUTO_STICKY=off` disables it for the whole instance, and the switch then shows as
unavailable.

**What is held.** Only `auto` requests. An explicit model, a tier, the tier header, a `/tier/...`
base URL and an agent's default tier are never affected.

- The first turn (no assistant message yet) is routed as usual and pins what served it.
- Later turns go straight to the pinned target. They are recorded with the decision layer
  `sticky` and run no classifier, baseline update, embedding, workload rule or cascade, so they
  record no verdicts and do not count in the auto-routing figures.
- A turn that fails or is cancelled pins nothing.
- A request carrying an image anywhere bypasses the hold.
- A pin whose tier or model can no longer serve is replaced by the next turn that does.
- A pin lasts `ROUTING_AUTO_STICKY_TTL_SECONDS` (default one hour) from when it was written.
- If Redis is down or slow, requests are routed as usual.

**How a conversation is identified.** Send `x-polyrouter-session` (1-128 characters from
`A-Za-z0-9._:-`) to name it yourself. Without it, the text of the first user message is used, so
two conversations of one agent with the same opening share a pin, and a harness that rewrites
the opening (for example when it compacts history) starts a new one.

**Privacy.** Only a keyed HMAC digest of the header value or opening text is stored, in Redis,
for at most the TTL. Neither the text nor the digest reaches Postgres, logs or metrics. The
bundled Compose file gives Redis a data volume, so the digest can reach disk for that long.

**Metric.** `polyrouter_sticky_routing_total{outcome}` counts `hit`, `miss`, `first_turn`,
`no_key`, `vision_bypass`, `unresolvable`, `fault`, `pinned` and `pin_fault`.

## High effort and small output limits

A thinking model spends your output limit on reasoning before it writes the answer. With
reasoning effort `high` or above and a small `max_tokens`, that can return `finish_reason: length`
with empty or cut-off content. polyrouter therefore **raises the limit** for such a request.

- **When:** a synchronous request with an output limit, asking for effort `high`, `xhigh`, `max`,
  `ultra` or `persistent` (`reasoning_effort`, `reasoning.effort`, or `output_config.effort`).
  Anthropic `thinking` on its own does not count, and a request with no limit is left without one.
- **To what:** the serving model's maximum: the smaller of its catalog output cap and the room its
  context window leaves after the estimated prompt. It is worked out per attempt, so each member
  of a fallback chain or cascade gets its own. It is never lowered. A model whose cap or window
  is not in the catalog is sent your value (a manual price override can supply both).
- **If the provider refuses it** (400, 402, 403, 404, 410, 413, 422, 429 or another 4xx the raise
  can cause), the same model is called once more with your limit before any fallback. The breaker
  counts one attempt.
- **Recorded as** `output_cap_raised 1024→943718 (model)` in the routing reason, plus
  `output_cap_raise_refused …` when it was retried, and counted by
  `polyrouter_output_cap_raise_total{outcome}`.
- **Not for** batch or bridged requests, or ChatGPT subscription (Responses backend) providers,
  which take no output limit.

**This applies to models you name too**, so `usage.completion_tokens` can exceed the `max_tokens`
you sent. Set `PROXY_OUTPUT_LIMIT_RAISE=false` to turn it off.

The risks of leaving it on:

- A looping or very long generation can run to the model's maximum and cost far more. Budgets are
  checked before the request, so one call can overshoot.
- A long non-streaming answer can outlast a CDN's idle limit (Cloudflare drops a silent response
  at about 125 s) while the provider still bills it, or exceed the first-byte timeout.
- A longer cascade cheap leg can miss its deadline and escalate, billing both.
- Providers that reserve credit or rate limit for the requested output have more of it used, and
  aggregators may have fewer endpoints that accept the larger limit.
- A refusal sent as a 5xx or inside a `200` stream is not retried.

## Reasoning effort

A client states how hard a model should think with OpenAI Chat's `reasoning_effort` (or an
OpenRouter-style `reasoning: { effort }`; `reasoning_effort` wins when both are sent), the
Responses API's `reasoning.effort`, or Anthropic's `output_config.effort`. polyrouter carries it to whichever provider serves each
attempt, so a fallback chain that crosses vendors maps every leg on its own.

The neutral scale is `none < minimal < low < medium < high < xhigh < max`.

- **Same vendor family:** the value passes as you sent it. polyrouter never validates or clamps
  it; the provider's answer is the only judge.
- **ChatGPT subscription models** are the exception, because that backend answers 400 to a value
  it does not accept. The value becomes the closest level the model accepts: one below its range
  (such as `none` or `minimal`) becomes its lowest, and `ultra` or `persistent` its highest. A
  value with no closest match is dropped. A ChatGPT model with unknown levels is treated as
  accepting `low` to `max`.
- **Across vendors:** the value is mapped only when the target model's supported levels are
  known. A level the model lacks is clamped to the highest supported one below it, else the
  lowest one above it. A value off the scale, and a `none` the model cannot express, are
  dropped. If the levels are **unknown**, the effort is dropped.
- **Anthropic targets** receive a mapped effort as `output_config.effort`. polyrouter has not
  tested this against the live Anthropic API; it follows Anthropic's documentation.
- **`thinking` is never mapped** to or from an effort.

**A model's levels** come from your own setting first (Providers page, the model row's
**Reasoning levels**, or `PATCH /api/models/:id` with `reasoningEfforts`), then a bundled table
of levels that vendors document, else unknown. Saving nothing selected means "this model takes
no effort". **Use bundled value** (`reasoningEfforts: null`) removes your setting. Re-syncing
models never overwrites it.

`/metrics` counts every attempt that carried an effort as
`polyrouter_reasoning_effort_total{outcome}`: `passed`, `mapped`, `clamped`, `dropped_unknown`
or `dropped_unmappable`. Batch and bridged items are mapped the same way, once per item.


### Pilot auto thinking effort on one agent

In **Agents**, select the agent and open **Routing → Auto thinking effort**. It
starts at **Provider default**. Choose **Low**, **Medium**, or **High** to ask
polyrouter to add that effort on eligible synchronous `auto` attempts when
the client omitted thinking controls. Any explicit client setting wins,
including an explicit disable or budget. Named models, pinned tiers, and batch
requests follow their usual behavior.

The initial profile covers plain-text Chat Completions sent to native OpenAI
`gpt-6-luna`. Tool or structured-output requests and requests with custom
sampling or stop sequences keep their existing behavior. An explicit output
limit must use `max_completion_tokens` and be between 25,000 and 128,000.
Each fallback is checked separately, including whether the target accepts the
agent's exact effort. OpenRouter GLM 5.4 has no verified profile in this
release. See the [model documentation](https://developers.openai.com/api/docs/models/gpt-6-luna)
and the [Chat Completions reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create).

1. Leave the selected pilot agent on **Provider default** for a baseline.
   Choose representative tasks and use distinct `x-polyrouter-tag` values for
   the baseline and pilot runs. Repeat the same tasks at one effort level.
2. In **Requests**, filter by tag and compare the same served provider, model,
   and workload. Check latency (including time to first token for streams),
   request cost, and task success. Check tool calls and validate structured
   output against their schemas in a separate sample to confirm those
   requests still behave as expected. Keep fallback and estimated-usage
   requests visible when interpreting the results.
3. Open sample request traces and check **Thinking** for the configured
   effort, what each attempt sent, and whether client precedence or
   compatibility left a request unchanged. Reasoning-token counts are shown
   when the provider reports them.
4. To roll back, return that agent to **Provider default**. The change takes
   effect on new requests; past traces retain their recorded values.
