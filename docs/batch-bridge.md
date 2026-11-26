# Batch bridge

The batch bridge lets an interactive agent use a provider's **batch API**, the discounted,
asynchronous one, for its turns. A request that names an opted-in, batch-only tier is sent as one
single-item batch job. The agent waits for the result and gets a normal answer in its own
protocol, streamed or not. A turn takes minutes to hours (a batch's window is 24 hours) and is
billed at the batch rate, so the bridge suits unattended agents that can wait, not a person typing
in a terminal.

It is opt-in at three levels: a **tier** (off by default), an **agent** (not ready by default) and
a **client** configured to keep waiting. Everything else behaves exactly as it did.

> **The client settings below are pending probe verification.** They are drafts worked out from
> each client's documented behaviour. The live probes that confirm them (what Claude Code does on
> the `429` and on an error inside a stream, which retry headers each SDK sends, how long
> LangChain and the Vercel AI SDK tolerate a silent stream) have not run yet, and each recipe says
> so. Treat a recipe as a starting point and test it with your own agent before you leave it
> unattended.

## When a request is bridged

A request is bridged only when **all** of these hold:

1. It is a `/v1/chat/completions` or `/v1/messages` request, streaming or not, sent with an agent
   key.
2. Its `model` field is the **key of a tier whose bridge is on**. Nothing else triggers it: the
   `x-polyrouter-tier` header, a header or default rule, the `default` tier, `model: "auto"`, and
   a band, workload or cascade target never bridge, and a tier key that is also the id of one of
   your models is read as the model.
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
   must have a batch API.
2. **Turn the bridge on for the tier.** The tier's header carries a bridge control once the tier
   is batch-only. Turning it on opens a dialog that states the terms before anything is saved:
   the wait, that retries attach to the same job, that only agents marked bridge-ready can start
   one, which entry serves, any provider limit (OpenRouter's batch API takes text only, and tool
   calls through it are not verified yet), the batch-rate status of each entry, the break-even
   cache-read share, the per-turn budget reservation, and that bridged requests are never
   body-captured. The same switch is `PATCH /api/routing/tiers/:id` with
   `{ "interactiveMode": "bridge" }`, accepted only when the stored chain is non-empty, wholly
   reserved for batch, and its first reserved entry's provider has a batch API.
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
retries re-attach to that job.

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
  batch window.
- `CLAUDE_CODE_MAX_OUTPUT_TOKENS` is a modest cap, which shrinks the amount reserved for each
  turn.
- The `x-polyrouter-bridge-hold` header makes the 50-second hold explicit even when the
  User-Agent is rewritten.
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

Codex cannot use the bridge. It needs a `/v1/responses` endpoint, which polyrouter does not serve
yet.

## How a retry is treated

A request's identity is a fingerprint of the body the client sent, together with the agent, the
tier and the protocol, so identical bodies never share a job across agents or tenants. A retry,
re-send or reconnect then does one of three things:

- **Attaches** to the open job, so the agent never pays twice for one turn, whatever mix of
  retries, streaming and non-streaming re-sends, reconnects and deploys it goes through.
- **Delivers or redelivers** a finished result: one nobody received yet, or one delivered within
  `BRIDGE_REDELIVERY_GRACE_MS` (15 minutes), so a response cut mid-write is not lost. A
  deterministic failure (a refused or invalid request) is redelivered the same way, with
  `x-should-retry: false`, instead of buying the same refusal again.
- **Starts new work.** A transient failure closes its claim at once, so the next retry is a new,
  capped job, and so is a request after its claim has closed. After a deterministic failure, a
  request with a different `max_tokens` is new work too, which is how a client retries a
  context-limit error.

Three things tell polyrouter that a repeat is deliberate:

- `x-polyrouter-bridge-fresh` (any value but `0`, `false`, `no` or `off`) always starts new work
  for a finished match and never skips a live job.
- A Stainless SDK's first attempt of a new call (`x-stainless-retry-count: 0`) starts new work
  rather than re-delivering a result already delivered, so N identical concurrent calls make N
  jobs, up to `BRIDGE_IDENTICAL_SLOTS`. Claude Code is never treated this way. Which SDKs send the
  header, and Claude Code's own behaviour, are pending probe verification.
- Claude Code's session and agent ids tell apart parallel sessions with identical bodies.

Resubmitting is capped, so a retry loop cannot buy unbounded batch work: at most
`BRIDGE_MAX_RESUBMITS` closed claims per fingerprint per `BRIDGE_RESUBMIT_WINDOW_MS`, at most
`BRIDGE_MAX_OPEN_PER_AGENT` open bridged jobs per agent, and at most `BRIDGE_MAX_HELD` held
connections per instance. Over a cap the answer is `429 bridge_capacity`.

A client that changes its body on every retry (a timestamp in a reminder, say) misses the claim
and starts a new job each time, within those caps. Two genuinely different, header-less, identical
requests sent one after the other within the claim window receive the same answer; send
`x-polyrouter-bridge-fresh` for a deliberate repeat.

## Errors and headers

Each bridge answer is distinguishable in both protocols by its status and fixed message, because
the Anthropic envelope renders no `code`. No message contains a tier key, model id, digest, spend
figure or upstream text. Every `Retry-After` is whole seconds, at most 60.

| Code                          | Status | Meaning                                                                                                                            | `Retry-After`, `x-should-retry`                                                                                                                                                             |
| ----------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `batch_pending`               | 429    | The hold ended and the job has not finished. Retry; the retry attaches to it.                                                      | `BRIDGE_RETRY_AFTER_S` (10), `true`                                                                                                                                                         |
| `bridge_capacity`             | 429    | A cap on open, held, concurrent or recently resubmitted work was reached.                                                          | The seconds until the oldest counted claim leaves the resubmission window, else `BRIDGE_RETRY_AFTER_S`; `true`                                                                              |
| `batch_failed`                | 502    | The job ended with nothing to deliver, or its owner cancelled it.                                                                  | `BRIDGE_RETRY_AFTER_S`, `true`; for an owner's cancel, no `Retry-After` and `false`                                                                                                         |
| `batch_expired`               | 504    | The job expired before it completed. A retry is new, capped work.                                                                  | `BRIDGE_RETRY_AFTER_S`, `true`                                                                                                                                                              |
| `bridge_client_unconfigured`  | 400    | The agent is not marked bridge-ready.                                                                                              | none                                                                                                                                                                                        |
| `batch_results_expired`       | 410    | The job finished but the provider no longer holds its results. A retry would be new paid work.                                     | `x-should-retry: false`                                                                                                                                                                     |
| `batch_not_supported`         | 400    | Batches are disabled on this instance, or the tier's batch model has no batch API.                                                 | `x-should-retry: false`                                                                                                                                                                     |
| `batch_item_invalid`          | 400    | The request cannot be served by the tier's batch model: it carries an image, or its `max_tokens` exceeds the model's output limit. | `x-should-retry: false`                                                                                                                                                                     |
| `batch_unbounded`             | 400    | A `block` budget applies and the entry has no batch rate to reserve against.                                                       | `x-should-retry: false`                                                                                                                                                                     |
| `batch_reserved_tier`         | 400    | The tier is batch-only and its bridge is off, so the request is refused as it always was.                                          | none                                                                                                                                                                                        |
| _the provider's mapped error_ | varies | The provider rejected the create. Same status, type and message as `POST /v1/batches`.                                             | `false` for a deterministic kind (bad request, content or policy refusal, permission, unknown model); otherwise `true` with `BRIDGE_RETRY_AFTER_S`. Never the provider's own `Retry-After`. |
| the draining `503`            | 503    | The server is shutting down.                                                                                                       | `PROXY_DRAIN_RETRY_AFTER_S` (60), `true`                                                                                                                                                    |

A failed item carries `x-should-retry: false` for a deterministic kind and `true` for any other,
and never a `Retry-After`. Budget refusals (`402`, and `503 budget_enforcement_unavailable`) keep
their usual messages. polyrouter never answers a bridged request with a `529`, which Claude Code
may take as a reason to switch models, and sends no `anthropic-ratelimit-*` headers, which it
would read as plan limits.

| Header                      | Direction | Meaning                                                                                                                                                                                                                |
| --------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `x-polyrouter-bridge-hold`  | request   | Seconds the client will hold one attempt. Below 60, the attempt is held before any header, clamped to `BRIDGE_NONSTREAM_HOLD_MS`. At or above 60, a stream is held that long. `0` polls.                               |
| `x-polyrouter-bridge-fresh` | request   | A deliberate repeat: start new work for a finished match, never skip a live job.                                                                                                                                       |
| `x-polyrouter-batch-id`     | response  | The id of the caller's own job, on every answer given while the attempt is bound to a committed job, errors and redeliveries included. Readable through that agent's `GET /v1/batches/:id`; another tenant gets a 404. |
| `Retry-After`               | response  | When to retry, as above.                                                                                                                                                                                               |
| `x-should-retry`            | response  | Whether a retry can change the outcome. Honoured by the Stainless SDKs and by Claude Code 2.1.311 and later.                                                                                                           |

A stream that sent its `200` and SSE headers before its job was recorded carries no
`x-polyrouter-batch-id`, because no header can be added after the headers go out.

## Which model serves

**Only the tier's first reserved entry serves.** The bridge submits to the lowest-position
reserved entry, the same one a `POST /v1/batches` that names the tier resolves to. If it fails,
the agent gets the error: polyrouter does not try the next reserved entry. Fallback across
reserved entries is a planned follow-up (BR-5), not part of this release.

Until then, put the entry you want serving first. OpenRouter's batch API takes text only, and tool
calls through it are not verified yet, so a request that carries an image is refused for a tier
that OpenRouter serves.

## Turning it off, editing the chain, deleting the tier

A bridged job is real, paid work, so nothing here strands one:

- **Turning the bridge off** for a tier is always accepted. The response states how many bridged
  jobs are still open (`openBridgedJobs`), and the dashboard says so. They keep being polled,
  settled and delivered to the requests waiting on them.
- **Editing the chain** so the tier is no longer wholly reserved leaves the bridge stored but
  inert. The Routing page shows it as inactive, new requests are served as they would be without
  the bridge, and a retry that matches an open job still re-attaches to it, so it is never paid
  twice through the synchronous path.
- **Deleting the tier ends re-attach for its open jobs**, because the `model` field no longer
  names a tier. They still run, settle and are recorded, and one whose result nobody received is
  counted in `polyrouter_bridge_undelivered_total`. The `DELETE` reports how many jobs were open
  (`openBridgedJobs`). A bridged job can be cancelled from the Batches page.
- **`BATCH_ENABLED=false`** refuses new bridged work only. Open jobs still advance and deliver.

On the Batches page a bridged job carries a **Bridged** marker. Cancelling one tells you what the
agent will see: while the claim is open, its waiting request and its retries get a failure and
stop, and no new paid job starts; once it has closed, a retry starts a new paid job.

## Cost and caching

- A bridged turn is billed at the serving entry's **batch** rate, snapshotted at submission and
  settled from that snapshot, so a later price change never reprices it. A turn is one
  `request_log` row with `price_mode = 'batch'`, whatever number of attempts, retries and
  redeliveries reached it. A request that fails before the job is created records nothing.
- A retry, re-send or reconnect attaches to the same job. It is never paid twice.
- A job-level failure is billed only where the provider may have run it. A create the provider
  rejected, a job that expired with nothing processed, an owner's cancel and a job the provider
  reports as failed are recorded not billed. A job the provider may have run (one that cannot be
  shown to be absent, one that went missing, or one that completed with results nobody could
  read) is recorded at the per-item estimate and flagged `usage_estimated`.
- **A block budget reserves each turn's ceiling until its job ends**: the request's characters
  divided by 4 at the input rate the ceiling uses (the batch input rate, or the batch cache-write
  rate where that is higher), plus its `max_tokens` (or the model's output cap) at the batch
  output rate. With no batch rate known the request is refused `400 batch_unbounded`. A re-attach
  neither checks the budget nor reserves again.
- **Each turn of an agent re-sends its whole context**, and a batch cannot count on the
  synchronous prompt cache, so a long agent context can cost more as a bridged turn than as a
  cached live one. The dialog shows each entry's batch-rate status (complete, no cache-read rate,
  or unknown) and the break-even cache-read share: the share of a turn's input read from cache at
  which a batch turn costs the same as the same input read wholly from cache on a live call.
  Providers differ in how their batch API reports and reuses the prompt cache, so the break-even
  is not the same on every entry. Keep prompt caching on in the client.
- Set a modest `max_tokens` for the agent. It shrinks the reservation.

## Privacy

polyrouter stores metadata only, and the bridge adds exactly one prompt-derived value to that, so
the rule it follows is written down here.

- **What is stored.** The bridge persists a **keyed HMAC-SHA256 digest** of the client's request
  body on the job row (`batch_job.bridge_key`), scoped by owner, agent, tier and protocol and
  keyed from `API_KEY_HMAC_SECRET`, plus the `max_tokens` the client asked for. It is how a
  retry finds its job. It stores no prompt, no result, no client id, and no provider `custom_id`
  (derived, never stored), and it keeps nothing in Redis. A bridged request is never
  body-captured, whatever the capture mode. The result is read from the provider again at each
  delivery and passes through memory only.
- **It is erased.** A maintenance sweep sets `bridge_key` to NULL `BRIDGE_RESUBMIT_WINDOW_MS`
  (one hour) after the job's claim closes, and keeps the row. A digest therefore lives at most
  about two days from submission, and typically about 75 minutes after delivery.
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

## Deploys

A bridged request waiting for its result carries no model output, so when the server begins to
shut down it is **released at once** rather than held for the drain: before any header it gets a
`503` with `Retry-After` (`PROXY_DRAIN_RETRY_AFTER_S`) and `x-should-retry: true`; on a stream that
already sent its `200`, one in-stream error frame. Its **job is never cancelled**: it keeps running
at the provider, polyrouter polls it again after the restart, and the client's retry attaches to
it. A response that is already writing a delivered result drains like any other stream. See
[Self-hosting](./self-hosting.md#batch-bridge) for the upgrade and rollback notes.

## Observability

All series carry no id, key, tier or digest.

- `polyrouter_bridge_requests_total{outcome}`: one count per bridge event, where `outcome` is
  `submitted`, `attached`, `delivered`, `redelivered`, `pending`, `released`, `aborted`,
  `refused` or `capacity`.
- `polyrouter_bridge_open_jobs`: bridged jobs not yet terminal, as of the latest bridged poll
  sweep. `polyrouter_batch_active` counts only `/v1/batches` jobs, so no job counts twice.
- `polyrouter_bridge_turnaround_seconds{provider}`: submission to completion, on buckets from one
  minute to 48 hours.
- `polyrouter_bridge_undelivered_total{provider}`: jobs that completed and whose claim closed with
  nothing delivered, which is paid work nobody received.

A `bridge.hold` span records how each attempt waited and how it ended.
