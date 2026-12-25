# Batch bridge

The batch bridge lets an interactive agent use a provider's **batch API**, the discounted,
asynchronous one, for its turns. A request that names an opted-in, batch-only tier is sent as a
single-item batch job; if that job fails or gets stuck, it can fall through to the tier's next
reserved entry as another job (see [Which model serves](#which-model-serves)). The agent waits for
the result and gets a normal answer in its own protocol, streamed or not. A turn takes minutes to
hours (a batch's window is 24 hours) and is billed at the batch rate, so the bridge suits
unattended agents that can wait, not a person typing in a terminal.

It is opt-in at three levels: a **tier** (off by default), an **agent** (not ready by default) and
a **client** configured to keep waiting. Everything else behaves exactly as it did.

> **The client settings below are pending probe verification.** They are drafts worked out from
> each client's documented behaviour. The live probes that confirm them (what Claude Code does on
> the `429` and on an error inside a stream, which retry headers each SDK sends, how long
> LangChain and the Vercel AI SDK tolerate a silent stream) have not run yet, and each recipe says
> so. Treat a recipe as a starting point and test it with your own agent before you leave it
> unattended.
>
> **The fallback across reserved entries has not been tried against a live provider either.** How
> fast each provider cancels a job, what it bills for a cancelled item, and whether each client
> stays attached while a turn moves to its next entry are not yet verified.

## When a request is bridged

A request is bridged only when **all** of these hold:

1. It is a `/v1/chat/completions` or `/v1/messages` request, streaming or not, sent with an agent
   key.
2. Its `model` field is the **key of a tier whose bridge is on**, or a
   [tier alias](./routing.md#tier-aliases) of that tier. A value that is also a model id or a tier
   key is not read as an alias. Nothing else triggers it: the
   `x-polyrouter-tier` header, a header or default rule, the `default` tier, `model: "auto"`, and
   a band, workload or cascade target never bridge, and a tier key that is also the id of one of
   your models is read as the model; no alias bridges such a tier either.
3. That tier's stored chain is not empty and **every entry is reserved for batch** (the Routing
   page marks such a tier **Batch only**).
4. For new work, the agent is **marked bridge-ready** and `BATCH_ENABLED` is not `false`.

If any of these is false the request behaves as it would without the bridge: a tier left at its
default gets `400 batch_reserved_tier` before any upstream call. The bridge never makes a request
wait that did not name a bridged tier.

## Turn it on

1. **Reserve a batch model for a tier.** On the Routing page, create a tier (not `default`, which
   can never be bridged) and reserve every entry in it for batch, so the page marks it **Batch
   only** (see _Batch-only tiers_ in [Routing](./routing.md)). The first reserved entry's provider
   must have a batch API. The reserved entries after it are its fallbacks, tried in position
   order.
2. **Turn the bridge on for the tier.** The tier's header carries a bridge control once the tier
   is batch-only. Turning it on opens a dialog that states the terms before anything is saved:
   the wait, that retries attach to the same job, that only agents marked bridge-ready can start
   one, which entry serves first and how a failed or stuck attempt falls through to the others
   (each hop a full-price new job, with the worst-case wait), any provider limit (OpenRouter's
   batch API takes text only, and tool calls through it are not verified yet; an OpenRouter
   organization can also have batch cancellation turned off, so a deadline cannot cut its
   attempt), the batch-rate
   status of each entry, the break-even cache-read share, the per-turn budget reservation, and
   that bridged requests are never body-captured. The dialog also has the per-attempt deadline,
   **Cancel an attempt after (hours)**, 3 by default. Afterwards the tier's card shows the stored
   value and edits it in place, and while the bridge is active each later reserved row reads as a
   **Bridge fallback**. The same switch is `PATCH /api/routing/tiers/:id` with
   `{ "interactiveMode": "bridge" }`, accepted only when the stored chain is non-empty, wholly
   reserved for batch, and its first reserved entry's provider has a batch API. The same `PATCH`
   takes `bridgeAttemptDeadlineMs` (see [Deadlines](#deadlines)).
3. **Mark each agent bridge-ready** (next section) and configure its client with a recipe below.

A tier created or reserved later starts at `refuse`, and so does every tier that existed before
the bridge.

## Mark an agent bridge-ready

On the Agents page, each agent has a **bridge-ready** switch beside the client recipe for its
harness. Turning it on is your statement that this agent's client is set up to wait minutes to
hours, as the recipes describe. The API form is `PATCH /api/agents/:id` with
`{ "bridgeReady": true }`.

An agent that is not ready is refused **at once** when it starts a bridged request:
`400 bridge_client_unconfigured`, before any job, reservation or upstream call. A client that
declares its own hold with `x-polyrouter-bridge-hold` is still refused: the header does not stand
in for the switch. Only **new** work is gated: an
agent switched off mid-turn still receives the result of a job it already started, because its
retries re-attach to that job. No further [fallback](#which-model-serves) is started for it.

## What every bridged client has to do

A bridged request can take minutes to hours, so the client has to keep waiting instead of giving
up. It can do that in one of two ways.

- **Retry a short hold.** polyrouter holds each attempt for at most 50 seconds, then answers 429
  with `Retry-After` and `x-should-retry: true`. The client retries for as long as a turn can
  take, and every retry attaches to the same paid job.
- **Hold a stream.** polyrouter sends only comment keepalives on a stream until the result
  arrives. The client keeps the stream open and doesn't time out while it waits.

Which of the two an attempt gets is a fixed rule, and the first line that matches wins:

1. **A request that is not streaming** is held before any header, for at most
   `BRIDGE_NONSTREAM_HOLD_MS` (50 seconds), with nothing sent. If the job has not finished it is
   answered `429 batch_pending`.
2. **A stream, while `PROXY_STREAM_EARLY_COMMIT_MS` or `PROXY_STREAM_HEARTBEAT_MS` is `0`,** is held
   the same way. Without the keepalive preamble a held stream would be a silent hold that an
   intermediary could drop.
3. **A stream that declares `x-polyrouter-bridge-hold` below 60, or declares none and is Claude
   Code** (an `x-claude-code-session-id` header or a `claude-cli/` User-Agent), is held the same
   way, and its early response commit is cancelled so no header goes out. The hold is the smaller
   of the declared seconds and `BRIDGE_NONSTREAM_HOLD_MS`.
4. **Any other stream** is held until the result, a client disconnect or a deploy. The `200` and
   SSE headers go out at the early commit, then `: keep-alive` comments, never model output. With
   an `x-polyrouter-bridge-hold` of 60 or more it is ended after that many seconds by one in-stream
   `batch_pending` error.

A declared hold of `0` means pure polling: an immediate `429` after the claim or attach. A
malformed or negative `x-polyrouter-bridge-hold`, `x-stainless-timeout` or
`x-stainless-read-timeout` is ignored, never refused. A Stainless SDK's own per-attempt deadline
(less 10 seconds) shortens a pre-header hold, so the answer lands inside it.

An error inside a stream (a deploy, or a bound a client declared) arrives as one protocol-shaped
error frame after the `200`. Most SDKs do not retry a stream that has started, so have the agent
loop send the turn again. Sending it again is free: it attaches to the same job.

## Client recipes

Every recipe points the client at polyrouter with the agent's `poly_…` key, names the bridged
tier's key as the model, and expects the agent to be marked bridge-ready. See
[Connect an agent](./connect-an-agent.md) for the base URL of each protocol. The same recipes sit
on the Agents page, beside each agent's switch.

### Claude Code

_Pending probe verification._ Best for unattended agents. Claude Code retries the short hold by
itself. Needs Claude Code 2.1.311 or later, the first version that follows `x-should-retry`.

```text
ANTHROPIC_BASE_URL=<polyrouter origin>
ANTHROPIC_AUTH_TOKEN=<agent key>
ANTHROPIC_MODEL=<tier key>
ANTHROPIC_DEFAULT_HAIKU_MODEL=<synchronous model or tier>
CLAUDE_CODE_RETRY_WATCHDOG=1
CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS=90000000
CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1
CLAUDE_CODE_MAX_OUTPUT_TOKENS=8192
ANTHROPIC_CUSTOM_HEADERS='x-polyrouter-bridge-hold: 50'
```

- `ANTHROPIC_DEFAULT_HAIKU_MODEL` keeps background calls off the bridge, so they never wait on a
  batch.
- `CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS=90000000` is about 25 hours, longer than the 24-hour
  batch window, which is also the default total for a turn across its fallbacks. If you raise
  `BRIDGE_TURN_TOTAL_MS`, raise this with it.
- `CLAUDE_CODE_MAX_OUTPUT_TOKENS` is a modest cap, which shrinks the amount reserved for each
  turn.
- The `x-polyrouter-bridge-hold` header makes the 50-second hold explicit even when the
  User-Agent is rewritten.
- To keep a five-minute cache setting (`FORCE_PROMPT_CACHING_5M` or
  `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`) on a tier set to `1h`, add `x-polyrouter-cache-ttl: keep` on
  its own line of `ANTHROPIC_CUSTOM_HEADERS`. That variable is one value, so keep the hold line
  that is already there. See [The request header](#the-request-header).
- Don't set `API_TIMEOUT_MS=0`. It fails every request before 2.1.305, and a 50-second hold
  doesn't need it.
- Don't set a fallback model, and keep prompt caching on.

### OpenAI SDK

_Pending probe verification._ Python and Node. Stream the call and let the SDK retry.

```text
stream=True
max_retries=500
timeout=120
```

- A held stream sends keepalive comments, so the connection stays up. In Node the options are
  spelled `stream: true` and `maxRetries`.
- Each retry covers about a minute, so 500 reaches about eight hours. Keep `timeout` at 60 seconds
  or more.
- Without streaming, every attempt is a 50-second hold that ends in a 429, so `max_retries` sets
  how long it waits.
- An error inside a stream, such as one during a deploy, isn't retried by the SDK. Have the agent
  loop send the turn again.

### Anthropic SDK

_Pending probe verification._ Python and TypeScript. Stream the call and let the SDK retry.

```text
stream=True
max_retries=500
```

- A held stream sends keepalive comments, so the connection stays up. In TypeScript the options
  are spelled `stream: true` and `maxRetries`.
- A call that is not streamed, with a large `max_tokens`, is refused by the SDK unless you set an
  explicit timeout.
- The SDK's stream parser ignores the comments sent before the first event.

### LangChain

_Pending probe verification._ Pick one: hold the stream with a longer chunk timeout, or retry the
short hold.

Hold the stream. `ChatOpenAI` gives up on a stream after 120 seconds without a chunk. Raise it
above the longest turn:

```text
LANGCHAIN_OPENAI_STREAM_CHUNK_TIMEOUT_S=86400
```

Retry the short hold. Send the hold header through `default_headers` and let it loop on the 429
until the result arrives:

```text
x-polyrouter-bridge-hold: 50
max_retries=500
```

`ChatAnthropic` follows the Anthropic SDK recipe.

### Vercel AI SDK

_Pending probe verification._ Retry the short hold with a high retry count.

```text
maxRetries=500
x-polyrouter-bridge-hold: 50
```

- Each retry covers about a minute, so 500 reaches about eight hours. The header is optional: it
  makes the short hold explicit.
- Don't set `timeout.chunk` below the keepalive interval.
- Whether the SDK follows `Retry-After` on a 429 is still being checked.

### Codex

Codex cannot use the bridge. polyrouter serves `/v1/responses`, but not through the bridge: a tier
reserved for batch answers `400 batch_reserved_tier` there.

## How a retry is treated

A request's identity is a fingerprint of the body the client sent, together with the agent, the
tier and the protocol, so identical bodies never share a job across agents or tenants. A retry,
re-send or reconnect then does one of three things:

- **Attaches** to the open turn, so a retry never buys the same attempt twice, whatever mix of
  retries, streaming and non-streaming re-sends, reconnects and deploys it goes through. A turn
  that is due to move to its next entry counts as open, and the retry that attaches to it is what
  [starts the next job](#a-hop-needs-a-waiting-request).
- **Delivers or redelivers** a finished result: one nobody received yet, or one delivered within
  `BRIDGE_REDELIVERY_GRACE_MS` (15 minutes), so a response cut mid-write is not lost. A
  deterministic failure (a refused or invalid request) is redelivered the same way, with
  `x-should-retry: false`, instead of buying the same refusal again.
- **Starts new work.** A transient failure with no fallback left closes its claim at once, so the
  next retry is a new, capped job that starts at the first entry, and so is a request after its
  claim has closed. After a deterministic failure, a request with a different `max_tokens` is new
  work too, which is how a client retries a context-limit error.

Three things tell polyrouter that a repeat is deliberate:

- `x-polyrouter-bridge-fresh` (any value but `0`, `false`, `no` or `off`) always starts new work
  for a finished match and never skips a live job, or a turn that is still falling through.
- A Stainless SDK's first attempt of a new call (`x-stainless-retry-count: 0`) starts new work
  rather than re-delivering a result already delivered, so N identical concurrent calls make N
  jobs, up to `BRIDGE_IDENTICAL_SLOTS`. Claude Code is never treated this way. Which SDKs send the
  header, and Claude Code's own behaviour, are pending probe verification.
- Claude Code's session and agent ids tell apart parallel sessions with identical bodies.

Resubmitting is capped, so a retry loop cannot buy unbounded batch work: at most
`BRIDGE_MAX_RESUBMITS` closed claims per fingerprint per `BRIDGE_RESUBMIT_WINDOW_MS`, at most
`BRIDGE_MAX_OPEN_PER_AGENT` open bridged jobs per agent, and at most `BRIDGE_MAX_HELD` held
connections per instance. Over a cap the answer is `429 bridge_capacity`. A fallback is not new
work: however many entries a turn tries, it counts once against the resubmission and open-job
caps.

A client that changes its body on every retry (a timestamp in a reminder, say) misses the claim
and starts a new job each time, within those caps. Two genuinely different, header-less, identical
requests sent one after the other within the claim window receive the same answer; send
`x-polyrouter-bridge-fresh` for a deliberate repeat.

## Errors and headers

Each bridge answer is distinguishable in both protocols by its status and fixed message, because
the Anthropic envelope renders no `code`. No message contains a tier key, model id, digest, spend
figure or upstream text. Every `Retry-After` is whole seconds, at most 60.

| Code                          | Status | Meaning                                                                                                                                                                                                                        | `Retry-After`, `x-should-retry`                                                                                                                                                             |
| ----------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `batch_pending`               | 429    | The hold ended and the turn has not finished. Retry; the retry attaches to it.                                                                                                                                                 | `BRIDGE_RETRY_AFTER_S` (10), `true`                                                                                                                                                         |
| `bridge_capacity`             | 429    | A cap on open, held, concurrent or recently resubmitted work was reached.                                                                                                                                                      | The seconds until the oldest counted claim leaves the resubmission window, else `BRIDGE_RETRY_AFTER_S`; `true`                                                                              |
| `batch_provider_limit`        | 429    | [Provider admission](./self-hosting.md#provider-admission-limits) refused new work before any job existed, because the provider's batch capacity for this request is not available right now. Nothing was charged or recorded. | The seconds until the oldest counted event leaves its window, else `BATCH_ADMISSION_RETRY_AFTER_S` (10); `true`                                                                             |
| `batch_failed`                | 502    | The job ended with nothing to deliver, or its owner cancelled it.                                                                                                                                                              | `BRIDGE_RETRY_AFTER_S`, `true`; for an owner's cancel, no `Retry-After` and `false`                                                                                                         |
| `batch_expired`               | 504    | The last attempt expired, or was cancelled at the turn's deadline, with no result. A retry is new, capped work.                                                                                                                | `BRIDGE_RETRY_AFTER_S`, `true`                                                                                                                                                              |
| `bridge_client_unconfigured`  | 400    | The agent is not marked bridge-ready.                                                                                                                                                                                          | none                                                                                                                                                                                        |
| `batch_results_expired`       | 410    | The job finished but the provider no longer holds its results. A retry would be new paid work.                                                                                                                                 | `x-should-retry: false`                                                                                                                                                                     |
| `batch_not_supported`         | 400    | Batches are disabled on this instance, or no reserved entry can serve the request and the first has no batch API.                                                                                                              | `x-should-retry: false`                                                                                                                                                                     |
| `batch_item_invalid`          | 400    | No reserved entry can serve the request, and the first refuses it because it carries an image, its `max_tokens` exceeds the model's output limit or its [cache markers break the provider's rules](#layouts-that-are-refused). | `x-should-retry: false`                                                                                                                                                                     |
| `batch_unbounded`             | 400    | A `block` budget applies, no reserved entry can serve the request, and the first has no bounded cost to reserve.                                                                                                               | `x-should-retry: false`                                                                                                                                                                     |
| `batch_reserved_tier`         | 400    | The tier is batch-only and its bridge is off, so the request is refused as it always was.                                                                                                                                      | none                                                                                                                                                                                        |
| _the provider's mapped error_ | varies | The turn ended on a create the provider rejected: no later entry was left, or the rejection describes the request. Same status, type and message as `POST /v1/batches`.                                                        | `false` for a deterministic kind (bad request, content or policy refusal, permission, unknown model); otherwise `true` with `BRIDGE_RETRY_AFTER_S`. Never the provider's own `Retry-After`. |
| the draining `503`            | 503    | The server is shutting down.                                                                                                                                                                                                   | `PROXY_DRAIN_RETRY_AFTER_S` (60), `true`                                                                                                                                                    |

A failed item carries `x-should-retry: false` for a deterministic kind and `true` for any other,
and never a `Retry-After`. When a turn [falls through](#which-model-serves), an earlier attempt's
error never reaches the client: a turn that ends answers as its last attempt does. Budget refusals
(`402`, and `503 budget_enforcement_unavailable`) keep their usual messages, at a fallback too.
polyrouter never answers a bridged request with a `529`, which Claude Code may take as a reason to
switch models, and sends no `anthropic-ratelimit-*` headers, which it would read as plan limits.

`batch_provider_limit` is the answer to a provider's limit, and it is the same answer wherever new
paid work is refused for one: a new bridged request, a fallback hop and `POST /v1/batches`, which
gives it in its caller's own envelope and for which it is the only new answer. A client that
already retries `429` with `Retry-After`, as
[every bridged client has to](#what-every-bridged-client-has-to-do), needs no change: wait the
stated delay and send the same request again. The retry is new work and is judged again, so a
limit that has cleared lets it through. A refusal is free. Its message and headers name no
provider, model, tier, limit or figure, so which provider and which limit are in the
[metrics](#observability) and not on the wire, and the provider's own `429` is a different answer
with its own message.

The refusal carries no `x-polyrouter-batch-id`, because no job exists, with one exception: a
refused fallback hop. The turn already has a first job, so that answer names it, the turn stays due
for its hop, and the retry attaches to it and tries the hop again. A limit on a later entry never
makes the bridge skip to another entry or end the turn, so the model that serves and its price do
not change because of a cap.

| Header                      | Direction | Meaning                                                                                                                                                                                                                                                                |
| --------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `x-polyrouter-bridge-hold`  | request   | Seconds the client will hold one attempt. Below 60, the attempt is held before any header, clamped to `BRIDGE_NONSTREAM_HOLD_MS`. At or above 60, a stream is held that long. `0` polls.                                                                               |
| `x-polyrouter-bridge-fresh` | request   | A deliberate repeat: start new work for a finished match, never skip a live job.                                                                                                                                                                                       |
| `x-polyrouter-batch-id`     | response  | The id of the turn's first job, on every answer given while the attempt is bound to a committed job, errors and redeliveries included. It does not change when the turn falls through. Readable through that agent's `GET /v1/batches/:id`; another tenant gets a 404. |
| `Retry-After`               | response  | When to retry, as above.                                                                                                                                                                                                                                               |
| `x-should-retry`            | response  | Whether a retry can change the outcome. Honoured by the Stainless SDKs and by Claude Code 2.1.311 and later.                                                                                                                                                           |

A stream that sent its `200` and SSE headers before its job was recorded carries no
`x-polyrouter-batch-id`, because no header can be added after the headers go out.

## Which model serves

**The bridge walks the tier's reserved entries, one job at a time.** One bridged request is a
_turn_. Its first job goes to the first reserved entry, in position order, that can serve it. When
a job ends with no result, the next goes to the first reserved entry after it that can serve, read
from the tier's current chain. Each such hop is a **full-price new single-item batch job** at that
entry's own batch rate, with a **cold cache** (a different provider or model has its own cache),
and never a synchronous call. A turn never has two jobs running. A tier with one reserved entry
makes one attempt and the agent gets its outcome. `POST /v1/batches` is unchanged: a batch that
names the tier goes to the first reserved entry only and never falls through.

**Which entries can serve.** An entry is passed over, with no job and no cost, when its provider
has no batch API; when its provider's setup is broken (no base URL, no credential, or an address
polyrouter refuses); when the request carries an image and the entry's batch API takes text only
(OpenRouter's does, and tool calls through it are not verified yet); when the request's
`max_tokens` exceeds the model's output limit; when the request's cache markers
[break the provider's rules](#layouts-that-are-refused) and the entry's batch API takes them; or
when a `block` budget applies and the job's cost
has no bound (no known batch rate, or no `max_tokens` and no known output limit). If no entry can
serve, the request is refused at once with the first reserved entry's own refusal (for a broken
setup, a `503`). A base URL whose host does not resolve is not passed over: the request is answered
`503`, so a momentary DNS failure never buys a job on another model.

### Which failures fall through

One rule: an outcome falls through unless it describes the request rather than the entry.

- **Falls through:** an item that failed because of the provider or the account (a rate limit, an
  overload, authentication, permission, an unknown model, no credit, a plan quota, any other
  upstream refusal); a create the provider rejected for such a reason; a job that failed, expired,
  went missing, was lost or finished with nothing readable; and an attempt cancelled at its
  deadline with no result.
- **Ends the turn:** an item or a create that failed as a bad request, a content-policy refusal, a
  policy block or an oversized response. The agent gets that error, and a policy block is never
  routed around.
- **Also ends it:** the owner cancelling the current attempt (`502 batch_failed`, not retried); a
  budget refusing the next job (`402`, or `503 budget_enforcement_unavailable`, sent to the request
  that tried to start it); and a create whose outcome stays unknown, which releases the claim as it
  always has, so the next retry is a new turn at the first entry.

A hop is new paid work, so it is checked like new work. `BATCH_ENABLED` must not be `false`, the
agent must still be bridge-ready, the tier must still have its bridge on and be wholly reserved, at
least `BRIDGE_HOP_MIN_REMAINING_MS` (15 minutes) of the turn's total must be left, and a later
entry must be able to serve. If any check fails, no job is created and the turn ends with the last
attempt's own answer. Each job reserves its own budget ceiling and releases it when it ends.

### A hop needs a waiting request

polyrouter stores no request body, so **only a request that is waiting on the turn can start the
next job**.

- A held stream, or a long hold, starts it as soon as the attempt ends. Nothing is sent to the
  client for the hop: the keepalives carry on, no model output has been sent, and the answer, or
  the turn's error, arrives on the same response.
- A client on short holds starts it at its next retry, if none of its requests is waiting when
  the attempt ends.
- If no request is waiting, nothing is submitted and nothing is spent. The next attempt of the
  same request performs the due hop, so an agent that gave up hours ago can still continue the
  turn by sending it again.
- A turn nobody comes back to is closed when its total runs out (`bridge_failed`, reason
  `unattended`), and sending the request again then starts a new turn at the first entry.

### Deadlines

Two clocks bound a turn.

- **Per attempt**, a setting of the tier: **Cancel an attempt after (hours)** in the dialog and on
  the card, or `bridgeAttemptDeadlineMs` on `PATCH /api/routing/tiers/:id`. The default is 3 hours
  (`10800000`). It accepts 10 minutes to 24 hours (a `400` outside that), and no more than
  `BRIDGE_TURN_TOTAL_MS` (a `422`). An attempt that has a later entry to fall through to is
  asked to cancel at the provider when it passes. Every tier read returns the value, with the instance's
  total as a read-only `bridgeTurnTotalMs`.
- **For the whole turn**, `BRIDGE_TURN_TOTAL_MS`: 24 hours by default, counted from the first job's
  submission. The last attempt, with no later entry, runs until then.

A deadline is fixed when its job is submitted, so changing either setting affects only later jobs.
At the worst, the attempts before the last take the per-attempt deadline each and the last takes
what is left of the total.

A deadline asks the provider to cancel, and polyrouter then **waits for the provider's own final
state** before moving on, so a cancel that is slow or has no effect delays the turn past these
times instead of buying a second job. OpenAI documents that a batch can stay `cancelling` for
[up to 10 minutes](https://developers.openai.com/api/reference/resources/batches/methods/cancel).
[Anthropic states no bound](https://platform.claude.com/docs/en/build-with-claude/batch-processing).
For OpenRouter it is unverified how long a cancel takes. polyrouter assumes no figure for any of
them.

**OpenRouter can refuse the cancel altogether.** An organization can have batch cancellation
turned off, and the 2026-12-03 live probe saw `403 Batch cancellation is not enabled for this
organization` on the account it used; the batch then ran to completion and was billed. polyrouter
reads that refusal as what it is: the attempt is **not** marked cancelling, no `bridge_deadline`
is recorded, and no second job is bought. The turn keeps waiting for OpenRouter's own end, which can
be later than the deadline (OpenRouter can queue a batch for about three days), the attempt is
charged for what it completes, a result that arrives is delivered, and the next entry is tried
only if the attempt then fails. A refused cancel is not sent again for 15 minutes, so a refusing
provider is not asked every poll. The owner who cancels such a job gets
`403 permission_error` with the code `batch_cancel_refused` on `/v1` and `409` in the dashboard,
and nothing is recorded; the job keeps running and anything it completes is still charged.

**A result that beats the cancel is delivered**: it is billed, recorded and sent to the agent, and
nothing else is tried. An attempt cancelled with no result is recorded as `bridge_deadline`, not
billed (what each provider charges for a cancelled item is not yet verified). When the last attempt
is cut at the turn's deadline, the agent gets `504 batch_expired`.

### The header, the attempts and cancelling

`x-polyrouter-batch-id` names the turn's **first** job on every answer, and that id read through
`GET /v1/batches/:id` shows that one job, not the later ones. The Batches page lists each attempt
as its own job, and the dashboard API's `GET /api/batches?turnId=<id>` returns a turn's attempts.
Cancelling the current attempt ends the turn where the provider accepts a cancel; cancelling an
attempt that has already ended changes nothing.

## Turning it off, editing the chain, deleting the tier

A bridged job is real, paid work, so nothing here strands one. Each of these also stops a running
turn from [falling through](#which-model-serves) to another entry:

- **Turning the bridge off** for a tier is always accepted. The response states how many bridged
  jobs are still open (`openBridgedJobs`), and the dashboard says so. They keep being polled,
  settled and delivered to the requests waiting on them.
- **Editing the chain** so the tier is no longer wholly reserved leaves the bridge stored but
  inert. The Routing page shows it as inactive, new requests are served as they would be without
  the bridge, and a retry that matches an open job still re-attaches to it, so it is never paid
  twice through the synchronous path. An edit that leaves the tier wholly reserved does not stop a
  turn; it applies at the turn's next hop. A removed entry is never tried, an entry placed after
  the last one tried is reached in order, and one placed at or before it is not tried.
- **Deleting the tier ends re-attach for its open jobs**, because the `model` field no longer
  names a tier. They still run, settle and are recorded, and one whose result nobody received is
  counted in `polyrouter_bridge_undelivered_total`. The `DELETE` reports how many jobs were open
  (`openBridgedJobs`). A bridged job can be cancelled from the Batches page.
- **`BATCH_ENABLED=false`** refuses new bridged work only, a fallback included. Open jobs still
  advance and deliver.

On the Batches page a bridged job carries a **Bridged** marker. Cancelling one tells you what the
agent will see: while the claim is open, its waiting request and its retries get a failure and
stop, and no new paid job starts; once it has closed, a retry starts a new paid job.

## Watching the bridge

> **The dashboard reads durable state, and a live provider has not been used to check it.** The
> figures below are tested against the real database. Two things have not been compared with a
> real bridged job yet: the turnaround as polyrouter observes it against the provider's own
> console figure, and whether a real catalog row carries the synchronous rate the estimate needs
> (a turn without one reads "not compared").

### The Batches page

Above the batch table the page shows what the bridge is doing and what it cost, and an **origin**
filter of All, Bridged and API. [The Batches page](./self-hosting.md#the-batches-page) lists the
figures and how each is read. In short:

- **Held for agents** counts the bridged jobs running, the ones that finished and are waiting to
  be collected, and the requests between entries (a turn walking to its next reserved entry),
  with the oldest running job's age and a reserved amount labelled _reserved, not spent_.
- **Wait by entry** gives the p50, p90 and longest turnaround of completed turns per entry, as
  polyrouter observed them, with no percentile below 10 turns, and counts the jobs still open,
  failed, expired or cut at their deadline.
- **Cost and a synchronous estimate** shows the recorded batch cost beside the same tokens priced
  at synchronous rates. The second figure is an estimate, taken from the rates snapshotted when
  the job was submitted, and the card never subtracts one from the other.
  **Charged for answers no agent received** sits under it.
- A bridged row carries **Bridged**, and **Never delivered** when its answer never reached an
  agent. An earlier attempt of a turn that fell through to its next entry reads **Superseded by
  the next entry**. The **Bridged** marker also shows on a live batch row on the Requests page and
  the Overview.

### A bridged request in the inspector

Open a bridged request on the Requests page and the inspector says so:

- A **bridged** chip sits beside `mode batch`.
- A **held** line gives how long the job ran with its submission and finish times, for example
  `39m (submitted 14:02, finished 14:41)`. For a later attempt of a turn it begins with the
  attempt, for example `attempt 2 · 12m (submitted 14:41, finished 14:53)`. For a walked turn the
  request's own latency is the whole turn's, so it can be longer than the job's.
- A **delivery** line says `delivered 14:42`, `waiting to be collected` or `never delivered`.
- The route trace draws, after the attempts recorded for the turn, a batch job node with the same
  times and a delivery node. An attempt the bridge cancelled at its deadline reads _cancelled at
  its deadline_.

A request whose job ended with no result words the outcome in a sentence, then what was charged
from the request's own record, then the recorded kind in monospace for support:

| Kind                | What the card says                                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `submit_lost`       | The provider never received this job, with nothing charged; or polyrouter couldn't confirm it did, and the cost shown is an estimate because the provider may have run it.         |
| `submit_unresolved` | The provider's own listing shows this job was never created, with nothing charged; or polyrouter couldn't confirm whether the provider took it, and the cost shown is an estimate. |
| `provider_missing`  | The provider was removed while this job was running, and it may have run, so the cost shown is an estimate.                                                                        |
| `expired`           | The provider didn't run this job within its completion window, with nothing charged.                                                                                               |
| `bridge_deadline`   | polyrouter cancelled this job because the provider hadn't finished it before the deadline, with nothing charged.                                                                   |

The batch table's cost cell and failure line follow the same rule for a bridged job: they show
what was charged, and say "charged at an estimate" when the amount is one.

## When a turn fails

A turn that ends with no result, and not by its owner's cancel, emits **Batch-bridged request
failed** (`bridge_failed`) to the notification channels subscribed to it. It carries metadata
only: the tier's key, the number of attempts and of reserved entries, the last attempt's failure
kind, the turn's id, and a reason.

| Reason       | The turn ended because                                                               |
| ------------ | ------------------------------------------------------------------------------------ |
| `exhausted`  | no later reserved entry was left that could serve it                                 |
| `deadline`   | the turn's total ran out                                                             |
| `terminal`   | the failure describes the request, so another entry would answer the same            |
| `budget`     | a budget refused the next job                                                        |
| `gated`      | another job was no longer allowed to start (a failed check, or too little time left) |
| `unattended` | no client came back to continue it                                                   |

At most one is sent per agent and tier per hour, and a delivered result or a cancel sends none. A
slow or failing channel delays nothing. The email or chat link opens the Requests page, where the
turn's row and the trail of its earlier attempts are.

## Cost and caching

- Each job of a turn is billed at its own entry's **batch** rate, snapshotted when it is
  submitted and settled from that snapshot, so a later price change never reprices it. A turn is
  one `request_log` row with `price_mode = 'batch'`, whatever number of attempts, retries and
  redeliveries reached it. A request that fails before its first job is created records nothing.
- A turn that fell through records the attempt it ended on as that row (status `fallback` when it
  was served), with the earlier attempts in its failure trail and a duration that covers the whole
  turn. An earlier attempt the provider may have billed is a separate ledger row at its own price
  snapshot, dated when that attempt ended. All of them are written when the turn ends.
- A retry, re-send or reconnect attaches to the same turn. It never buys the same attempt twice.
- A job-level failure is billed only where the provider may have run it. A create the provider
  rejected, a job that expired with nothing processed, an owner's cancel and a job the provider
  reports as failed are recorded not billed. A job the provider may have run (one that cannot be
  shown to be absent, one that went missing, or one that completed with results nobody could
  read) is recorded at the per-item estimate and flagged `usage_estimated`. An attempt cancelled
  at its deadline with no result is recorded not billed.
- **A block budget reserves each job's ceiling until that job ends**: the request's characters
  divided by 4 at the input rate the ceiling uses (the batch input rate, or the batch cache-write
  rate where that is higher; an Anthropic item with a 1-hour cache marker
  [reserves more](#the-reservation)), plus its `max_tokens` (or the model's output cap) at the batch
  output rate, at that entry's rates. An entry with no batch rate known is passed over, and the
  request is refused `400 batch_unbounded` only when no entry can serve it. A re-attach neither
  checks the budget nor reserves again, and a turn holds one reservation at a time.
- **Each turn of an agent re-sends its whole context**, and a batch cannot count on the
  synchronous prompt cache, so a long agent context can cost more as a bridged turn than as a
  cached live one. The dialog shows each entry's batch-rate status (complete, no cache-read rate,
  or unknown) and the break-even cache-read share: the share of a turn's input read from cache at
  which a batch turn costs the same as the same input read wholly from cache on a live call.
  Providers differ in how their batch API reports and reuses the prompt cache, so the break-even
  is not the same on every entry. Keep prompt caching on in the client.
- Set a modest `max_tokens` for the agent. It shrinks the reservation.
- A tier can ask Anthropic to keep a bridged turn's cache for an hour: see below.

### Cache lifetime

A bridged turn takes minutes to hours, and Anthropic's default cache lifetime is five minutes, so
a cached prefix has often expired before the next turn. Anthropic also grants batch cache hits
only "on a best-effort basis", with hit rates of "30 percent to 98 percent". A tier can ask for a
one-hour lifetime instead. It is a trade: a 1-hour entry is written at twice the base input price
(a five-minute one at 1.25 times), and the provider keeps your cached prompt state for an hour
instead of five minutes. These provider facts are from Anthropic's
[pricing](https://platform.claude.com/docs/en/about-claude/pricing),
[prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) and
[batch processing](https://platform.claude.com/docs/en/build-with-claude/batch-processing) pages,
retrieved 2026-11-26. **No part of this has been tried against a live provider**; what still needs
a live check is marked _pending probe verification_.

#### The tier setting

`bridgeCacheTtl` is `keep` (the default) or `1h`. On the Routing page, the card of a tier whose
bridge is on has a **Cache lifetime** control, **Keep the agent's own** or **1 hour**, and choosing
1 hour states what it means before saving. The API form is `PATCH /api/routing/tiers/:id` with
`{ "bridgeCacheTtl": "1h" }`. Every tier read returns the value. A tier is always created on
`keep`, and the `default` tier can never use `1h`. The setting is stored independently of the
bridge switch: it can be set before the tier is bridged, it is kept when the bridge is switched
off, and it acts only while the tier bridges. Changing it never re-keys or re-submits a turn that
is already waiting.

The `PATCH` to `1h` answers `422`, naming the unmet condition, when:

- the tier is `default`;
- no batch-reserved entry is on a provider whose batch API takes a cache lifetime (only a
  first-party Anthropic provider's does);
- such an entry's batch input rate is unknown, so its 1-hour write cannot be priced. The message
  names the entry; [The 1-hour write rate](#the-1-hour-write-rate) says how to supply the price.

`keep` is always accepted. A later chain or price change is never refused because of the setting:
the rate is checked again each time an item is submitted.

#### What 1 hour changes

It changes only bridged requests sent to an Anthropic entry. The synchronous path and
`POST /v1/batches` items are never rewritten. On such a request, `ttl: "1h"` is set on the cache
markers the client **already sent**, block markers and the request-level `cache_control` alike,
and only when every marker is plain: `type: "ephemeral"`, no other field, and either no `ttl` or
`ttl: "1h"`. Nothing is added, removed or moved. The request is sent exactly as the client wrote
it when:

- any marker says `ttl: "5m"`;
- any marker has a shape polyrouter cannot read (another `type`, another `ttl` value, or another
  field);
- there is no marker at all;
- the request carries `x-polyrouter-cache-ttl: keep`: see [The request header](#the-request-header).

An OpenAI-protocol client sends no markers, so nothing changes for it. An OpenAI or OpenRouter
entry drops markers, so `1h` changes nothing there.

A client that writes `ttl: "1h"` itself keeps it on every tier, `keep` included. On an Anthropic
entry that item is reserved as a 1-hour write, and its 1-hour cache writes are priced at the
1-hour rate.

#### What Claude Code sends

Observed with Claude Code 2.1.333 against a local capture stub with a fake key, on 2026-12-01; no
provider was called.

| Claude Code setting               | Markers it sends | On a `1h` tier                                                        |
| --------------------------------- | ---------------- | --------------------------------------------------------------------- |
| none of these                     | no `ttl`         | upgraded to 1 hour                                                    |
| `ENABLE_PROMPT_CACHING_1H=1`      | `ttl: "1h"`      | sent as is                                                            |
| `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` | no `ttl`         | **upgraded to 1 hour**, unless `x-polyrouter-cache-ttl: keep` is sent |
| `FORCE_PROMPT_CACHING_5M=1`       | no `ttl`         | **upgraded to 1 hour**, unless `x-polyrouter-cache-ttl: keep` is sent |
| `DISABLE_PROMPT_CACHING=1`        | none             | left untouched                                                        |

Neither five-minute setting is visible in the request: both look exactly like the default, so a
`1h` tier upgrades them. **There are two ways to keep five-minute lifetimes.** Set the tier to
`keep`, which keeps them for every agent on the tier, or add `x-polyrouter-cache-ttl: keep` to the
requests of one agent, which keeps them for that agent: see
[The request header](#the-request-header). The capture used `ANTHROPIC_API_KEY` and one
`claude -p` request per setting; the recipe's `ANTHROPIC_AUTH_TOKEN`, interactive sessions and
later turns of a conversation were not captured.

#### A system message inside the conversation

Claude Code's default request has three cache markers, and the third is not on a user turn. It is
on the one text block of a message whose `role` is `system`, the **last** entry of `messages`,
after the user turn; the other two are on the second and third blocks of the top-level `system`.
That is what the capture above saw (probe P-K1, Claude Code 2.1.333, a local capture stub with a
fake key, 2026-12-01; no provider was called). Other versions and later turns of a conversation
were not captured.

polyrouter carries that message **in place, with its text and its marker**, on the synchronous
path, in a bridged item and in a `POST /v1/batches` item alike. A request to an Anthropic entry
ends with the same `role: "system"` entry it started with. Earlier versions sent it upstream as an
`assistant` turn, so the request ended with an assistant message. On a `1h` tier its marker is
upgraded with the others: the markers' count and order do not change. To an OpenAI Chat entry it
is a `system` message in the same place with its text only (a cache marker is dropped on that wire
as everywhere); to the OpenAI Responses protocol it is a `developer` message. It is never turned
into a `user` message.

What is **not** carried: a turn-scoped `clear_at`, a message-level `output_config` (a per-message
effort directive) and `tool_addition` and `tool_removal` blocks. The text and its marker are kept
and those constructs are dropped, as they always were. polyrouter forwards no client
`anthropic-beta` header, so it could not honour them. An entry with nothing it can carry (empty,
effort-only or tool-only) is left out, never sent empty.

An OpenAI-protocol client is different: its `system` and `developer` messages are still merged
into the system prompt wherever they sit, so the position of a late one is not kept. A late
reminder that changes on each turn therefore changes the start of the prompt for such a client.

A message whose role is none of `user`, `assistant` and `system` is now refused, where it used to
go upstream as an `assistant` turn. On `/v1/messages`, a bridged request included, it is the
generic `400` for an invalid request body, before any job exists. In a `POST /v1/batches` item it
is `batch_item_invalid`, naming the item. The role itself is never echoed.

A bridged request's claim key is a function of the body the client sent, so none of this changes
it: a retry sent after an upgrade still attaches to its open job. A client that changes the text of
a reminder between an attempt and its retry has sent a different body, hence a different request,
as with any other change.

What the provider does with the entry is _pending probe verification_; none of it has been tried
against a live provider (probes P-T1 to P-T3). From Anthropic's documentation, retrieved
2026-12-02:

- A model that does not support a system message inside the conversation answers `400`
  ([mid-conversation system messages](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages);
  the pages disagree on one model, so polyrouter keeps no model list). The old behaviour turned the
  entry into assistant text, which sometimes passed; now the provider's own `400` comes back, and a
  fallback chain walks it like any `bad_request`: see
  [Which failures fall through](#which-failures-fall-through).
- A request that ends with an assistant turn is a prefill, which Anthropic documents as a `400` on
  the models that accept the role
  ([Messages API reference](https://platform.claude.com/docs/en/api/messages/create)). That is
  what the old behaviour sent for Claude Code's default request.
- Placement is the provider's rule: the entry cannot be first, must follow a `user` turn and cannot
  sit between a `tool_use` and its `tool_result`. polyrouter checks none of it. For a batch item a
  violation is reported only when the whole batch ends
  ([batch processing](https://platform.claude.com/docs/en/build-with-claude/batch-processing)).
- The marker on the carried entry is documented to cache like any other
  ([working with messages](https://platform.claude.com/docs/en/build-with-claude/working-with-messages)).
  Whether a batch item reports the cache write for it has not been checked.

#### The request header

A bridged request that carries `x-polyrouter-cache-ttl: keep` is sent to Anthropic with its cache
markers exactly as the client wrote them, whatever the tier's setting would otherwise do.

- **The value.** Exactly `keep`; case and surrounding spaces are ignored. Any other value, an empty
  one and a repeated header are ignored, and the request is never refused, warned about or logged
  for it. `1h`, `5m` and `true` mean nothing.
- **What it does.** It only leaves the markers the client sent as they are. It never adds,
  lengthens or shortens one, so a client's own `ttl: "1h"` stays `1h`. To run five minutes in a
  client that asks for an hour, change the client's setting. A request whose cache layout the
  provider would reject is still refused, header or not.
- **Where it is read.** Only when a bridged request is submitted to an entry that takes a cache
  lifetime, on a tier set to `1h`: the first submission of a claim, and a later hop. On a tier set
  to `keep`, on `POST /v1/batches` and on the synchronous path it changes nothing, and neither
  does it for an OpenAI or OpenRouter entry. It is not a way to raise a lifetime or to bypass the
  tier's consent: it can only leave the request as it was sent.
- **A retry.** The header is not part of a request's identity. A retry that adds or drops it
  attaches to the open job, and the job keeps what it was submitted with.
- **A hop.** Each attempt is judged by the request that drives it. If the first attempt was
  submitted with the header and the request that drives the hop to the next Anthropic entry
  carries none, that attempt is shaped by the tier's `1h` setting. It needs a client to change its
  own configuration in the middle of a turn.
- **Never echoed.** The value is in no response, log line, metric label or stored column, and no
  response reports the lifetime that was applied. Only the decision is counted, under
  [Measuring it](#measuring-it).

Claude Code reads its custom headers from the one `ANTHROPIC_CUSTOM_HEADERS` variable, one
`Name: Value` per line (2.1.227 or later), so the header is a second line of the recipe's value,
not a second variable. If you already use the variable, merge the lines. In a settings file's `env`
block, the line break is a real newline:

```json
{
  "env": {
    "ANTHROPIC_CUSTOM_HEADERS": "x-polyrouter-bridge-hold: 50\nx-polyrouter-cache-ttl: keep"
  }
}
```

and in a shell:

```text
export ANTHROPIC_CUSTOM_HEADERS=$'x-polyrouter-bridge-hold: 50\nx-polyrouter-cache-ttl: keep'
```

The recipe does not send it by default: an owner who sets a tier to `1h` has agreed to the upgrade
for agents that send plain markers, and the header is the agent's own opt-out. It is per process,
not per turn, because Claude Code reads the variable from its environment. A call that goes to a
model that is not bridged, such as Claude Code's Haiku background calls, never reads it.

An intermediary that strips unknown `x-` headers, or a mistyped value, silently leaves the upgrade
on. If `kept_by_request` stays at zero while an agent you set up this way sends bridged requests
to a `1h` tier, the header is not arriving: see [Measuring it](#measuring-it).

Observed with Claude Code 2.1.334 against a local capture stub with a fake key, on 2026-12-02; no
provider was called. Both lines of a two-line `ANTHROPIC_CUSTOM_HEADERS` arrived on every
`POST /v1/messages` of a one-shot run (`claude -p`), a run with a tool turn, a run with a subagent,
an interactive session with a tool turn, and the requests that followed `/compact`, whether the
value was set in a settings file's `env` block or in the shell. The value reached the stub as
written, case included. With `FORCE_PROMPT_CACHING_5M=1` and `x-polyrouter-cache-ttl: keep` set,
the three markers still carried no `ttl`. Other Claude Code versions were not captured.

#### The 1-hour write rate

Anthropic documents a 1-hour cache write at twice the base input price and says its multipliers
stack with the Batch API discount
([pricing](https://platform.claude.com/docs/en/about-claude/pricing), retrieved 2026-11-26), but
it prints no batch 1-hour figure, and LiteLLM's catalog carries none. polyrouter therefore prices
the batch 1-hour write at **2 x the model's batch input rate, by Anthropic's documented rule**.
This is a documented rule, not a published price, and it is _pending probe verification_: no
billed batch item has been compared with it.

- It applies to Anthropic's own models only, and to this one rate only. No other rate is computed.
- It is labelled `documented_rule`, and the rule's page, <https://platform.claude.com/docs/en/about-claude/pricing>,
  is stored with it: `cache_write_1h_basis` and `cache_write_1h_basis_url`, on the batch job and
  on every ledger row (`request_log`, `request_attempt`) written from it. A recorded cost is never
  recomputed.
- A figure from a source (a pricing refresh or the bundled catalog) or from your own override
  always wins over the rule.

Turning `1h` on needs no override. If the `PATCH` says a batch price is unknown, press **Refresh
now** on the Settings page in case the catalog has it by now, or supply it with
`POST /api/pricing/:modelKey/override` (admin, self-hosted only), where the key is
`anthropic:<model id>`. Give the batch pair, `batchInputPricePer1m` and `batchOutputPricePer1m`,
and the rule applies to your batch input rate; `batchCacheWrite1hPricePer1m` states a different
1-hour figure. **An override replaces the model's whole price row and freezes it against later
refreshes**, so restate every rate and field you want to keep, the batch cache rates included
(`inputPricePer1m` and `outputPricePer1m` are required). See
[Self-hosting](./self-hosting.md#env-reference).

If no rate resolves when an item is submitted, the item **degrades** to the client's own
lifetimes: the request is neither refused nor delayed, and is counted `degraded_no_rate`.

The rate is not only the bridge's: a `POST /v1/batches` item for an Anthropic model that writes at
one hour now records a computed cost instead of an unknown one.

#### The reservation

Under a `block` budget, an item sent to Anthropic with a 1-hour marker reserves its input
(characters / 4) at the 1-hour write rate, which is twice the batch input rate unless the model's
price states another figure. That holds whether the client wrote the marker or the tier set it,
and for `POST /v1/batches` items too. A bridged turn holds more of the budget until its job ends,
and a `/v1/batches` job that fitted before may now be refused. An OpenAI or OpenRouter item drops
the marker and reserves what it did before. A request that kept its markers with
`x-polyrouter-cache-ttl: keep` reserves as it was sent, which is the 1-hour rate only when the
client wrote `ttl: "1h"` itself.

#### Layouts that are refused

The batch API checks its items only after the whole batch has been processed, so a bad cache
layout would fail minutes to hours later, with nobody watching. polyrouter checks a bridged
request first, on every tier whatever its setting, and as the client sent it. A layout is bad when
it has more than 4 breakpoints (the request-level marker counts as one), a longer lifetime after a
shorter one (a marker with no `ttl` counts as five minutes), or a request-level marker whose
lifetime differs from the last block's. An entry whose batch API takes the markers cannot serve
such a request; when no reserved entry can (an OpenAI or OpenRouter entry drops the markers, so it
can), the request is refused at once with `400` `invalid_request_error`, code
`batch_item_invalid`, `x-should-retry: false` and this message:

```text
this request cannot be served by a batch: its cache_control markers break the provider's rules (at most 4 breakpoints, the request-level one included; a longer lifetime before a shorter one, and the request-level marker's lifetime equal to the last block's)
```

Nothing is recorded or spent. A prompt shorter than the model's minimum cacheable length is never
refused: the provider just does not cache it. `POST /v1/batches` items are not checked.

#### Measuring it

- **Counters.** For each agent, entry (model) and lifetime (`5m`, `1h` or `none`), polyrouter
  keeps seven days of per-day (UTC) counters in Redis. Each recorded bridged item that succeeded
  with reported usage adds one turn, its input, cache-read and cache-write tokens, and which gap
  the agent left between its previous result on that entry and this submission (up to 5 minutes,
  up to an hour, over an hour). An item that reported no cache figure, or one shorter than the
  model's minimum, adds its turn and gap but no tokens. The counters hold token sums and counts
  only, and are advisory: the ledger is the record.
- **Reading them.** `GET /api/bridge/cache-stats?days=1..7` (default 7) answers your own agents'
  rows: `agentId`, `modelId`, `ttl`, `turns`, `reported`, `small`, `inputTokens`,
  `cacheReadTokens`, `cacheWrite5mTokens`, `cacheWrite1hTokens` and `gap`. The read share is
  `cacheReadTokens` / `inputTokens`. It takes a dashboard session, not an agent key, and no
  dashboard page shows it.
- **Metrics.** `polyrouter_bridge_cache_policy_total{outcome}` counts what happened to each
  submission on a `1h` tier: `applied`, `unchanged`, `no_markers`, `degraded_no_rate`,
  `below_minimum`, `not_offered` (the entry takes no lifetime), `kept_by_request` (the request
  carried `x-polyrouter-cache-ttl: keep`) or `policy_invalid_fallback` (the rewrite itself failed
  the layout check and was discarded). `refused_layout` counts refused requests on any tier.
  `polyrouter_bridge_cache_tokens_total{kind}` counts the input tokens of successful bridged items
  whose usage the provider reported: `read`, `write_5m`, `write_1h` or `fresh`.
- **Alert.** `bridge_cache_below_breakeven` (**Batch caching not paying off** on a notification
  channel) is sent to subscribed channels at most once a day per agent, entry and lifetime, when
  at least `BRIDGE_CACHE_ALERT_MIN_TURNS` turns that day reported usage long enough to cache and
  the share read from cache is below break-even. The break-even is the one the bridge dialog
  shows. Where a batch cache read costs no less than a live one, no share breaks even and the
  alert is sent once the turns are reached; with a rate unknown, nothing is sent. An entry whose
  live call is included with a plan (a subscription provider, or a custom one set to flat-rate)
  has no per-token price to compare against, so the break-even does not apply to it and nothing
  is sent — the dialog says the same. It is advice: it writes no cost and changes nothing.

#### Settings

An invalid value fails the boot with an error that names the variable and never its value.

| Variable                       | Default | Values                                                                           | What it does                                                                    |
| ------------------------------ | ------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `BRIDGE_CACHE_ALERT_ENABLED`   | `true`  | `true` or `false`                                                                | The break-even alert. The counters, the read and the metrics run either way.    |
| `BRIDGE_CACHE_ALERT_MIN_TURNS` | `20`    | a whole number, at least 1                                                       | How many turns in a day a share needs before it is judged.                      |
| `BRIDGE_ANTHROPIC_BETA`        | empty   | up to 8 comma-separated values, each 1–64 of `A-Z a-z 0-9 . _ -`, with no spaces | The `anthropic-beta` header on a bridged Anthropic create with a 1-hour marker. |
| `BRIDGE_OPENAI_CACHE_KEY`      | `off`   | `on` or `off`                                                                    | A `prompt_cache_key` on bridged items sent to OpenAI.                           |

**The beta header** (_pending probe verification_). Anthropic's pages disagree: the
[Claude Code gateway page](https://code.claude.com/docs/en/llm-gateway-protocol) says a 1-hour
request in the Messages format needs an `extended-cache-ttl` value in `anthropic-beta`, while the
API reference names none. Claude Code 2.1.333 does add `extended-cache-ttl-2025-04-11` to its own
request when it asks for one hour (seen in the capture above), which shows what the client sends,
not what the API needs. polyrouter never forwards a client's `anthropic-beta`. Whether a batch
item needs a value has not been tested, so the variable is empty by default and no value is
recommended. When set, it goes on the create of a bridged Anthropic job whose item carries a
1-hour marker, and on no other call.

**The OpenAI cache key** (_pending probe verification_). With `BRIDGE_OPENAI_CACHE_KEY=on`, a
bridged item sent to OpenAI carries `prompt_cache_key`: `pck_` and 32 hex characters, a pseudonym
of the owner alone (an HMAC of the owner id under `API_KEY_HMAC_SECRET`), the same for all of that
owner's agents and tiers, whatever a tier's cache lifetime. It carries no prompt, name or email,
and rotating the secret changes it. A client's own `prompt_cache_key` is never read or forwarded.
Whether a batch item honours the key has not been tested;
[OpenAI's guide](https://developers.openai.com/api/docs/guides/prompt-caching) says GPT-5.6 and
later do not need one to cache well.

OpenAI's 12-hour cache lifetime is **deferred**: it exists only on its Responses API, which a
bridged item does not use.

## Privacy

polyrouter stores metadata only, and the bridge adds exactly one prompt-derived value to that, so
the rule it follows is written down here.

- **What is stored.** The bridge persists a **keyed HMAC-SHA256 digest** of the client's request
  body on the job row (`batch_job.bridge_key`), scoped by owner, agent, tier and protocol and
  keyed from `API_KEY_HMAC_SECRET`, plus the `max_tokens` the client asked for. It is how a
  retry finds its job. It stores no prompt, no result, no client id, and no provider `custom_id`
  (derived, never stored), and no prompt-derived value goes to Redis: the
  [cache counters](#measuring-it) there hold only token sums and counts under your owner, agent
  and model ids, for seven days. A bridged request is never body-captured, whatever the capture
  mode. The result is read from the provider again at each delivery and passes through memory
  only.
  A turn that falls through moves the digest to its next job's row and erases it from the
  previous one in the same transaction, so a turn holds one copy at a time.
- **It is erased.** A maintenance sweep sets `bridge_key` to NULL `BRIDGE_RESUBMIT_WINDOW_MS`
  (one hour) after the job's claim closes, and keeps the row. A digest therefore lives at most
  about two days from submission, and typically about 75 minutes after delivery. The two-day
  figure is for the default settings: a longer `BRIDGE_TURN_TOTAL_MS`, `BRIDGE_CLAIM_TTL_MS` or
  `BRIDGE_RESUBMIT_WINDOW_MS`, or a provider that does not act on a deadline cancel, lets a digest
  live longer.
- **It survives in WAL, replicas and backups.** Erasing the column does not rewrite a Postgres
  write-ahead log, a replica or a backup taken earlier. Those hold the digest for as long as your
  retention does.
- **It is never shown.** It appears in no log line, metric label, error, API response or
  dashboard view, and no job read or dashboard event carries it. Every query that takes it turns a
  failure into an error that carries only its SQLSTATE, and every write to a row that holds it
  first brings the upstream's values within the column constraints, so no constraint violation
  can print the row.
- **The stated exception is statement logging you turn on.** Postgres's `log_statement`,
  `log_min_duration_statement` and `auto_explain` record bind parameters, the digest included,
  when an operator enables them. All three are off by default. If you turn one on, the digest
  can reach your Postgres log.
- **What OpenAI keeps of a bridged job.** OpenAI stores the batch's prompt as an uploaded input
  file and writes the result to an output file. polyrouter has the input file expire 48 hours
  after it is uploaded and deletes it within seconds of recording the job as over, deletes the
  upload of a create OpenAI rejected, and has the output file of a bridged job expire 48 hours
  after it is written instead of OpenAI's 30-day default. A `/v1/batches` job's result keeps the
  30-day default, and polyrouter never deletes an output or error file. Anthropic's and
  OpenRouter's data is not deleted by polyrouter. These settings change what the provider keeps and
  nothing polyrouter stores. See [Batch upstream retention](./self-hosting.md#batch-upstream-retention).
- **What provider admission keeps.** When the gate is on and a cap is set, it keeps counters in
  Redis under `batch:adm:`, and nowhere else: the owner, provider, model and job ids that a limit is
  counted for, a limit's name, integers and timestamps, and for a counted Anthropic call a random
  nonce. Every key has a lifetime (a rate window's plus a minute, and a queue or concurrency
  key's 72 hours, renewed by the heal), so an abandoned one disappears by itself. It is never given
  the digest, a fingerprint, a prompt, a tier key, a `custom_id` or a credential, and its log lines
  name a job id, an error class or a setting and nothing else. See
  [Provider admission limits](./self-hosting.md#provider-admission-limits).

## Deploys

A bridged request waiting for its result carries no model output, so when the server begins to
shut down it is **released at once** rather than held for the drain: before any header it gets a
`503` with `Retry-After` (`PROXY_DRAIN_RETRY_AFTER_S`) and `x-should-retry: true`; on a stream that
already sent its `200`, one in-stream error frame. Its **job is never cancelled**: it keeps running
at the provider, polyrouter polls it again after the restart, and the client's retry attaches to
it. A fallback that is being submitted at that moment is awaited like any create, and a deadline
cancel is only ever sent by the poller, never by a shutdown. A response that is already writing a
delivered result drains like any other stream. See
[Self-hosting](./self-hosting.md#batch-bridge) for the upgrade and rollback notes.

## Observability

All series carry no id, key, tier or digest.

- `polyrouter_bridge_requests_total{outcome}`: one count per bridge event, where `outcome` is
  `submitted`, `attached`, `delivered`, `redelivered`, `pending`, `released`, `aborted`,
  `refused` or `capacity`. `capacity` counts a `bridge_capacity` refusal and also a
  `batch_provider_limit` refusal of a new claim or a fallback hop: a cap refused the work, not the
  request, so it is never counted `refused`. The admission series below say which limit.
- `polyrouter_bridge_open_jobs`: bridged jobs not yet terminal, as of the latest bridged poll
  sweep. `polyrouter_batch_active` counts only `/v1/batches` jobs, so no job counts twice.
- `polyrouter_bridge_turnaround_seconds{provider}`: submission to completion, on buckets from one
  minute to 48 hours.
- `polyrouter_bridge_undelivered_total{provider}`: jobs that completed and whose claim closed with
  nothing delivered, which is paid work nobody received.
- `polyrouter_bridge_hops_total{trigger}`: one count per hop, by what happened to the attempt left:
  `rejected`, `failed`, `expired`, `item_error`, `deadline`, `missing` or `lost`.
- `polyrouter_bridge_attempt_deadlines_total{provider}`: attempts whose deadline cancel was
  requested, once per attempt, whether or not the provider accepted it.
- `polyrouter_bridge_turns_total{outcome}`: one count per ended turn: `delivered`, `cancelled`, or
  one of the reasons of `bridge_failed`.
- `polyrouter_bridge_hop_wait_seconds`: how long a turn was due for a hop before one was taken, on
  buckets from one second to 48 hours.
- `polyrouter_batch_provider_refusals_total{provider,op}`: one count for each batch call a provider
  refuses with a rate-limit answer, bridged or `/v1/batches`, where `op` is `submit`, `status`,
  `results`, `cancel` or `list`. It is counted for **any cause**: a monthly spend cap or a billing
  quota is counted like a capacity limit, because polyrouter classifies the answer by its status, so
  the series cannot tell the two apart, and for a bridged request its `request_log` row's stated
  reason does. An authentication error, a server error, a timeout or an abort is not counted. It
  feeds none of the synchronous request series.
- `polyrouter_batch_upstream_cleanup_total{provider,outcome}`: one count for each terminal job,
  where `outcome` is `deleted`, `already_gone`, `failed` or `skipped`. `skipped` is a job with
  nothing provably its own to delete: an Anthropic or OpenRouter job, one with no provider id or an
  unconfirmed one, or one whose provider was removed (labelled `(removed)`). The delete after a
  rejected create is logged by job id and error class and is not a series.
- `polyrouter_batch_admission_total{provider,outcome}`: one count for each decision of
  [provider admission](./self-hosting.md#provider-admission-limits), bridged or `/v1/batches`,
  where `outcome` is `admitted`, `refused` or `unavailable`. `unavailable` is a request the counter
  could not judge (Redis did not answer within `BATCH_ADMISSION_REDIS_TIMEOUT_MS`), which was
  admitted without it, so a rising count means the gate is failing open. A request the gate never
  judged (it is off, no cap is set for its provider, or its provider has no limits) is not counted.
- `polyrouter_batch_admission_refusals_total{provider,dimension}`: one count for each refusal, by
  the first limit that could not admit the request, where `dimension` is `creates`, `requests`,
  `concurrent_jobs`, `queued_requests` or `queued_tokens`. This is where the cause of a
  `429 batch_provider_limit` is, because the answer itself names none.
- `polyrouter_batch_admission_used{provider,dimension}`: a gauge the heal sets, once per heal
  interval, to what the queue and concurrency counters held (`concurrent_jobs`, `queued_requests`
  and `queued_tokens`; a rate window is not in it), summed over owners. A provider that held
  something at an earlier heal and holds nothing now reads `0`. Alert on it against your cap to be
  warned before refusals begin. The `provider` label of all three admission series is the
  provider's display name, and none of them carries an owner, job, provider or model id, a key or a
  digest.

The two cache series, `polyrouter_bridge_cache_policy_total` and
`polyrouter_bridge_cache_tokens_total`, are described under [Measuring it](#measuring-it).

A `bridge.hold` span records how each attempt waited and how it ended, and a `bridge.hop` span
records each hop's trigger and outcome.
