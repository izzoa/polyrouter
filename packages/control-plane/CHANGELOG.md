# @polyrouter/control-plane

## 0.32.0

### Minor Changes

- 272fd13: An agent can be pinned to a default tier, on the Agents page or with
  `PUT /api/agents/:id/default-tier`.

  - Requests for `auto` or no model go to that tier with no automatic routing, recorded with the
    decision layer `agent`. Anything the client names still wins, and a pin never starts a batch
    request.
  - The agent's `/v1/models` `auto` limits are the pinned tier's.
  - One additive migration; existing agents are unchanged.

- 1bb2365: Two per-agent alerts for unattended jobs: `agent_silent` when an agent with a silence threshold
  sends no authenticated request for that long, and `agent_failures_spike` when one agent's request
  errors reach a threshold.

  - Set the silence threshold on the Agents page or `PUT /api/agents/:id/silence-alert`.
  - Both are off by default, and channels must subscribe to the new event types. One additive
    migration.
  - New optional settings: `NOTIFY_AGENT_FAILURE_THRESHOLD` (unset),
    `NOTIFY_AGENT_FAILURE_WINDOW_MS` (3600000) and `NOTIFY_AGENT_SILENT_SWEEP_MS` (300000; `0`
    disables).

- ce27d00: An agent can be capped on requests per minute and on concurrent requests, from the Agents page or
  `PUT /api/agents/:id/limits`. A request over a cap is refused with a `429` carrying `Retry-After`,
  before any provider is called, on chat, messages and Responses including the `/tier/<key>` base URL.

  - Both caps are off by default; one additive migration.
  - The caps fail open: if Redis is unavailable, requests are let through.
  - New optional settings: `AGENT_LIMITS_REDIS_TIMEOUT_MS` (50) and `AGENT_LIMITS_LEASE_MS` (60000).

- e65084b: OpenAI batch input files now expire and are deleted once their job is over, provider rate-limit refusals at the batch seam are counted, and an admission gate refuses new batch work a provider would refuse

  **What OpenAI keeps.** OpenAI is the one batch provider that stores a job's prompt as a file. polyrouter now bounds what it keeps, for `/v1/batches` jobs and bridged jobs alike. An uploaded input file expires 48 hours after it is created (`BATCH_OPENAI_INPUT_EXPIRES_S`, default `172800`). It is deleted when OpenAI rejects the create that used it, and within seconds of the poller recording its job as over (completed, failed, expired or cancelled), after the job is settled and any waiting bridged request has been woken (`BATCH_OPENAI_DELETE_INPUT_FILE`, on by default and turned off only by the word `false`). A create that ended with no answer (a timeout, a network fault or an abort) deletes nothing, because the batch may exist and use the file, and the expiry bounds it. A bridged job's OpenAI result file expires 48 hours after it is written (`BRIDGE_OPENAI_OUTPUT_EXPIRES_S`, default `172800`) instead of OpenAI's 30-day default, and boot fails, naming the variable, if the value is below the longer of the claim windows and the turn total plus an hour (90900 seconds at the defaults), so no answer a claim can still give is lost. A `/v1/batches` result keeps the 30-day default. `0` sends no expiry for either file and restores OpenAI's default. polyrouter never deletes an output or error file, and it does not delete what Anthropic or OpenRouter keep of a job.

  **A failed delete changes nothing.** Each delete is bounded by `BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS` (default `5000`, 500 to 30000). One that fails or outruns it leaves the job, its cost and its reservation untouched, sends no notification, logs only the job id and the error class, and leaves the file to its expiry. The one delete after a rejected create runs before that create's error is returned, which adds at most that bound and changes nothing else about it.

  **What the retention settings leave unchanged.** No response body, header, status or error changes, no recorded row or price changes, polyrouter stores nothing new, and there is no migration. These settings change what OpenAI keeps, not what polyrouter stores.

  **Metrics.** `polyrouter_batch_provider_refusals_total{provider,op}` counts each batch call (`submit`, `status`, `results`, `cancel` or `list`) a provider refuses with a rate-limit answer. It counts any cause, a monthly spend cap or a billing quota included, so it cannot tell a capacity limit from a spend cap; for a bridged request, the stated reason on its `request_log` row does. `polyrouter_batch_upstream_cleanup_total{provider,outcome}` counts each terminal job's cleanup as `deleted`, `already_gone`, `failed` or `skipped`. Neither carries an id, and neither feeds a synchronous request series. See "Batch upstream retention" in `docs/self-hosting.md` and "Observability" and "Privacy" in `docs/batch-bridge.md`.

  **Not yet verified.** The form fields that carry the two expiries and the response of the file delete follow OpenAI's published reference and are tested against a local stub, but they have not been run against a live OpenAI account. A delete of a file OpenAI no longer has is read as already gone when OpenAI answers `404` or `410`.

  **Admission.** A new gate counts the batch work polyrouter starts at each provider, in Redis, and refuses new work itself, before any job exists, when it would take a provider past a limit. One gate serves a new bridged request, a bridged fallback hop and `POST /v1/batches`, at the same point: after the work is priced and before its job row, claim, budget reservation and upstream create. A refusal is `429 batch_provider_limit` (`rate_limit_error`) with a fixed message that names no provider, model, tier or figure, a `Retry-After` of 1 to 60 seconds and `x-should-retry: true`, in the caller's own protocol. It is free: no job, claim, reservation, `request_log` row or provider call exists afterwards, and it never counts toward `BRIDGE_MAX_RESUBMITS`. It carries no `x-polyrouter-batch-id`, except on a refused fallback hop, where the turn stays due for its hop and the retry tries it again; a limit never makes the bridge skip to another entry or end the turn, so the model that serves and its price never change because of a cap. A retry that attaches to an open job, a redelivered result, a status poll, a result read, a cancel, a list and a synchronous request are never gated. The only change a `/v1/batches` caller can see is this one new `429`.

  **What it limits, and the settings.** OpenAI creates per hour and, off by default, queued input tokens per model; Anthropic requests per minute across its batch endpoints and requests queued; and, off by default, OpenRouter requests per minute, concurrent batches and requests queued. A limit applies per provider row, not per credential. Eleven optional settings are new, each validated at boot with an error that names the variable and never its value: `BATCH_ADMISSION_ENABLED` (`true`; only the word `false` turns the gate off), `BATCH_ADMISSION_RETRY_AFTER_S` (`10`), `BATCH_ADMISSION_REDIS_TIMEOUT_MS` (`1000`), `BATCH_ADMISSION_HEAL_INTERVAL_MS` (`60000`) and seven caps: `BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR` (`1800`), `BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS` (`0`), `BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE` (`900`), `BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS` (`180000`) and `BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE`, `BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES` and `BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS` (each `0`). A cap of `0` turns its limit off. A default cap exists only where the provider's documentation states a figure that holds for every account, at 90 percent of it (OpenAI's 2000 creates an hour, and Anthropic's Start tier, 1000 requests a minute and 200000 queued); every limit a provider does not publish defaults to `0`, and the documentation says where to read its value, the provider's console or the `error.message` of its own `429`. Anthropic's request default is the Start tier, so an organization on Build or Scale raises it.

  **It fails open.** The gate is an optimization in front of the provider's own limit, never a replacement for it. If Redis cannot answer, the request is admitted exactly as it was without the gate, counted as `unavailable`, with one warning in 30 seconds that names the error class only, and no setting makes it fail closed. For Anthropic, every status, results, list and cancel call is also counted against its request limit, but never gated, delayed or refused, and the count is never awaited. A heal reconciles the queue and concurrency counts with the unfinished job rows on the bridged poll lane every `BATCH_ADMISSION_HEAL_INTERVAL_MS`, so a missed release lasts at most one interval plus a 60-second grace. The counters are Redis keys under `batch:adm:` that hold ids and integers and each have a lifetime, and never the request digest.

  **Admission metrics.** `polyrouter_batch_admission_total{provider,outcome}` (`admitted`, `refused` or `unavailable`), `polyrouter_batch_admission_refusals_total{provider,dimension}` (the first limit that could not admit: `creates`, `requests`, `concurrent_jobs`, `queued_requests` or `queued_tokens`) and `polyrouter_batch_admission_used{provider,dimension}`, a gauge the heal sets to what the counters held, summed over owners, so an alert can fire before refusals begin. A bridged refusal counts as `capacity` in `polyrouter_bridge_requests_total` and never as `refused`. No admission series carries an id, key or digest. See "Provider admission limits" in `docs/self-hosting.md` and "Errors and headers", "Observability" and "Privacy" in `docs/batch-bridge.md`.

  **Admission is not yet verified against a live provider.** That Anthropic counts a status poll toward its request limit is inferred from its documentation, which says the limit covers all batch endpoints, and has not been run against a live account; if polls do not count, the gate over-counts and refuses a little early. Anthropic's Evaluation-tier limits, OpenAI's queued-token figures and every OpenRouter limit are unpublished, so those caps are off until you set them.

  **Upgrade notes.**

  - No migration runs, and no stored or recorded value changes.
  - Four optional settings are new, each validated at boot with an error that names the variable and never its value: `BATCH_OPENAI_DELETE_INPUT_FILE` (`true`), `BATCH_OPENAI_INPUT_EXPIRES_S` (`172800`), `BRIDGE_OPENAI_OUTPUT_EXPIRES_S` (`172800`) and `BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS` (`5000`). The repo's `docker-compose.yml` does not forward them; add the key to its app service's `environment:` to pass one through (a bare `BATCH_OPENAI_INPUT_EXPIRES_S:` line).
  - From the first boot every new OpenAI upload carries the 48-hour expiry, a bridged create carries the output expiry, and a job that finishes after the upgrade has its input file deleted. A job that was already over is not revisited, so its files keep OpenAI's default. Set `BATCH_OPENAI_DELETE_INPUT_FILE=false` and the two expiries to `0` to keep OpenAI's own behaviour.
  - Rolling back: nothing to run. An older image sends no expiry and deletes nothing, and the files of jobs it handles keep OpenAI's 30-day default.
  - The admission gate runs no migration and changes no stored or recorded value. Eleven optional settings are new (above); the repo's `docker-compose.yml` does not forward them either, so add the key to its app service's `environment:` to pass one through (a bare `BATCH_ADMISSION_ENABLED:` line). Until you do, a value in `.env` is ignored on a checkout or installer install.
  - **The gate is on from the first boot, with the defaults, so a deployment near them may see new refusals.** One that sends OpenAI more than 1800 batch creates an hour, or keeps more than 900 requests a minute or 180000 queued requests at Anthropic, may now get `429 batch_provider_limit` with a `Retry-After` where it used to reach the provider and be refused there. That includes an Anthropic account on Build or Scale, whose real limits are higher, until you raise the two Anthropic caps (90 percent of its tier's figures: 1800 and 270000 on Build, 3600 and 450000 on Scale). A job already running is added to the counts by the first heal, and until then the gate under-counts. Set `BATCH_ADMISSION_ENABLED=false` to remove the gate and keep the behaviour of the previous release.
  - Rolling back past the gate: nothing to run. An older image has no gate and ignores the keys, which expire by themselves, a rate window's within its length plus a minute and a queue's within 72 hours.

- 60e18a9: An interactive agent can be served by a provider's batch API: the opt-in batch bridge

  Opt a batch-only tier in, and a request that names it is served as one real provider batch job, billed at the batch rate. The agent waits for the result and gets a normal answer in its own protocol, streamed or not, and every retry, re-send, reconnect and deploy reaches the same paid job instead of buying another. A turn takes minutes to hours, so the bridge is for unattended agents. Nothing changes for a deployment, tier or agent that does not opt in.

  **Opt-in per tier.** A tier gains `interactiveMode`: `refuse` (the default for every tier, today's `400 batch_reserved_tier`) or `bridge`. `PATCH /api/routing/tiers/:id` accepts `bridge` only for a tier other than `default` whose stored chain is not empty, is wholly reserved for batch, and whose first reserved entry's provider has a batch API; each unmet condition is a 422 that names it. Turning it off is always accepted. A tier cannot be created already bridged. A tier stored as `bridge` that later gains an unreserved entry is inert for new work, shows as inactive on the Routing page, and still re-attaches an open job.

  **The model-field trigger.** Only a `/v1/chat/completions` or `/v1/messages` request sent with an agent key whose `model` field is the tier's key (or a tier alias for it, added in this same release) is bridged. The `x-polyrouter-tier` header, a header or default rule, the `default` tier, `auto`, and a band, workload or cascade target never bridge and behave exactly as before, and a tier key that is also the id of one of the owner's models resolves as the model.

  **The bridge-ready gate.** Agents gain `bridgeReady` (default false), set from the Agents page or `PATCH /api/agents/:id` with `{ "bridgeReady": true }`. A new bridged request from an agent that is not ready is refused at once with `400 bridge_client_unconfigured`, before any job, reservation or upstream call. A job an agent already started is never withheld when its switch is turned off: re-attach and delivery are not gated.

  **One paid job per request.** The job row is the claim. A request is identified by a keyed HMAC-SHA256 digest of the client's wire body, scoped by owner, agent, tier and protocol, under a partial unique index, so a retry, a streaming and a non-streaming re-send, a reconnect and a deploy cut all attach to one job. A finished result is re-read from the provider at each delivery and rendered exactly like a synchronous answer, and one delivered within `BRIDGE_REDELIVERY_GRACE_MS` is redelivered. A deterministic failure is redelivered with `x-should-retry: false` rather than resubmitted, a transient one closes its claim so the next retry is new, capped work, and `x-polyrouter-bridge-fresh` asks for a deliberate repeat. Resubmission, open jobs per agent, held connections and concurrent identical calls are capped.

  **Hold contracts per client.** A request that is not streaming, and a stream from Claude Code or one that declares a hold below 60 seconds, is held with nothing sent for at most `BRIDGE_NONSTREAM_HOLD_MS` (50 seconds by default) and then answered `429 batch_pending` with `Retry-After` and `x-should-retry: true`. Any other stream sends `200` and SSE headers at the early commit and then comment keepalives until the result, a client disconnect or a deploy. `x-polyrouter-bridge-hold` declares how long a client holds an attempt.

  **New errors and headers.** Five error kinds, each distinguishable in both the OpenAI and Anthropic envelopes by status and fixed message: `batch_pending` (429), `bridge_capacity` (429), `batch_failed` (502), `batch_expired` (504) and `bridge_client_unconfigured` (400). Kinds `/v1/batches` already has (`batch_not_supported`, `batch_item_invalid`, `batch_unbounded`, `batch_results_expired`) join the `/v1` mapping in the bridge's own words. `x-polyrouter-batch-id` names the caller's own job on every answer given while the attempt is bound to one; `x-polyrouter-bridge-hold` and `x-polyrouter-bridge-fresh` are request headers.

  **Dashboard.** The Routing tier card gains the bridge control, with a confirm dialog that states the terms before anything is saved: the wait, the retry behaviour, the bridge-ready requirement, which entry serves, OpenRouter's text-only limit, each entry's batch-rate status, the break-even cache-read share, the per-turn reservation and the body-capture exclusion. The Agents page gains the bridge-ready switch beside the client recipes. A bridged job on the Batches page carries a Bridged marker and a plain-language cancel confirmation. Turning a tier's bridge off, and deleting the tier, report how many bridged jobs are still open (`openBridgedJobs`), because deleting a tier ends re-attach for its open jobs. The `/api/batches` job read gains `origin`, `claimOpen` and `upstreamIdWithheld`.

  **Metrics.** `polyrouter_bridge_requests_total{outcome}`, `polyrouter_bridge_open_jobs`, `polyrouter_bridge_turnaround_seconds{provider}` and `polyrouter_bridge_undelivered_total{provider}`, plus a `bridge.hold` span. None carries an id, key, tier or digest.

  **Recipes.** `docs/batch-bridge.md` documents the client settings for Claude Code, the OpenAI and Anthropic SDKs, LangChain and the Vercel AI SDK, and the Agents page shows the same recipes from one shared source. They are marked pending probe verification: the live probes that confirm them have not run yet. Codex cannot use the bridge. polyrouter serves `/v1/responses`, but not through the bridge: a tier reserved for batch answers `400 batch_reserved_tier` there.

  **Recording and spend.** Each bridged request is recorded once, as one `request_log` row at the batch price snapshot, however many attempts reached it; an attempt a client abandons records nothing, and a bridged request is never body-captured. A bridged turn is pre-authorized through its job's reservation under a `block` budget, and a re-attach neither checks the budget nor reserves again.

  **Upgrade notes.**

  - One migration runs on boot (`0051_living_sir_ram`): new nullable or defaulted columns, indexes and CHECK constraints, no backfill. It adds `tier.interactive_mode` and `tier.bridge_drain_until`, `agent.bridge_ready`, and `batch_job.origin`, `bridge_key`, `bridge_slot`, `requested_max_tokens`, `bridge_delivered_at`, `bridge_closed_at` and `bridge_echo_unverified`, under four CHECK constraints and six indexes. Every existing tier is `refuse`, every existing agent is not bridge-ready and every existing job is a `/v1/batches` job, so nothing is bridged until an owner opts a tier in and marks an agent ready.
  - Twelve optional settings size and bound the bridge, each validated at boot with an error that names the variable and never its value: `BRIDGE_NONSTREAM_HOLD_MS`, `BRIDGE_RETRY_AFTER_S`, `BRIDGE_WAKE_POLL_MS`, `BRIDGE_REDELIVERY_GRACE_MS`, `BRIDGE_CLAIM_TTL_MS`, `BRIDGE_SUBMISSION_UNKNOWN_MS`, `BRIDGE_RESUBMIT_WINDOW_MS`, `BRIDGE_MAX_RESUBMITS`, `BRIDGE_MAX_OPEN_PER_AGENT`, `BRIDGE_MAX_HELD`, `BRIDGE_IDENTICAL_SLOTS` and `BATCH_BRIDGE_POLL_INTERVAL_MS`. Defaults, bounds and purpose are in `docs/self-hosting.md`.
  - **Invariant 8 is amended.** The keyed HMAC digest on a bridged `batch_job` row (`bridge_key`) is the first durable prompt-derived value polyrouter stores. It is set to NULL `BRIDGE_RESUBMIT_WINDOW_MS` after its claim closes, so it lives about 75 minutes after delivery and at most about two days from submission, and it never appears in a log line, metric label, error, API response or Postgres error detail. It remains in WAL, replicas and backups under your retention, and Postgres `log_statement`, `log_min_duration_statement` and `auto_explain` record bind parameters, the digest included, when you turn them on (all three are off by default). The same change reads invariant 12 so: a bridged request still waiting for its result carries no model output, so a deploy releases it at once with a retryable answer instead of draining it, and its job is never cancelled.
  - `polyrouter_batch_active` now counts only `/v1/batches` jobs; bridged jobs are in `polyrouter_bridge_open_jobs`.
  - A deploy releases a bridged request still waiting for its result with `503`, `Retry-After: PROXY_DRAIN_RETRY_AFTER_S` and `x-should-retry: true`, or with one error frame inside a stream that had already started. The job keeps running and the client's retry attaches to it.
  - Rollback: an older image ignores the new columns, and opted-in tiers get the older `batch_reserved_tier` refusal. Before downgrading, fail non-terminal rows whose `bridge_echo_unverified` is true, because an older image would settle, and honour an owner's cancel on, a job whose provider batch was never confirmed to be ours; the SQL is in `docs/self-hosting.md`. Digests stay until a newer image's sweep runs again, or until you run `UPDATE batch_job SET bridge_key = NULL`.

- 3157269: Cached batch items, 1-hour cache writes and OpenAI cache writes are priced from the catalog, and failed batch items are no longer billed

  Every batch item that read or wrote the prompt cache recorded `cost = null`, a 1-hour cache write was priced as a 5-minute one, an OpenAI cache write was priced as plain input, and every failed batch item was recorded billed at its per-item input estimate. All four are fixed, and the catalog carries the rates that make it possible.

  **Catalog.** The price catalog gains four nullable rates, all read from LiteLLM's catalog (the bundled snapshot and the live refresh): the synchronous 1-hour cache write and the batch cache-read, cache-write and 1-hour cache-write rates. A batch cache rate is kept only beside a batch pair. The catalog curates and computes nothing from a multiplier. The one rate no source publishes today, Anthropic's batch 1-hour write rate, is priced by Anthropic's documented rule (see the bridge cache policy entry). The four rates take part in change detection, so a refresh that adds one appends a version. The bundled snapshot is re-vendored and its version bumped: it adds `claude-sonnet-5-5` (priced for batch at $1/$5 with a $0.05 batch cache read and a $1.25 batch cache write), `gpt-6.2-sol` and `gemini/gemini-4-neon`, and refreshes `claude-sonnet-4-5`. `/api/pricing` reads carry four more rate fields, null when unknown, and `POST /api/pricing/:modelKey/override` bodies accept them as optional fields: `cacheWrite1hPricePer1m`, `batchCacheReadPricePer1m`, `batchCacheWritePricePer1m` and `batchCacheWrite1hPricePer1m`.

  **Snapshots and the ceiling.** A batch-mode price snapshot takes its pair and its batch cache rates from one source (the exact row, else the native-family row, else the aggregator twin's listed rates), and a synchronous rate never stands in for a batch one. Snapshots carry the 1-hour write rate, and a batch job snapshots it at submission and settles from that snapshot. A batch's spend ceiling prices the pre-authorized input at the larger of the batch input rate and the batch cache-write rate. OpenRouter's per-token `input_cache_read` and `input_cache_write` are parsed by `listModels` and stored by Sync models beside the listed price, cleared when the provider stops listing them; they feed the listed-price fallback only and never reach the catalog.

  **Cost.** A 1-hour cache write is priced at the 1-hour rate, and one with no known rate makes the cost null, never understated. `request_log` and `request_attempt` gain `cache_write_1h_tokens` and `cache_write_1h_price_snapshot`, so the unknown is attributable from the stored row. A cache write reported by an OpenAI-protocol upstream is priced at the snapshot's own write rate when it has one (GPT-5.6 and later), and at the snapshot's input rate when it has none (OpenAI's published "no additional cache-write charge"), so it never turns a cost null for want of a write rate. An Anthropic-protocol write with no write rate stays null.

  **Usage and request translation.** Anthropic's `cache_creation.ephemeral_1h_input_tokens` is carried as a 1-hour subset of the cache-write count, and OpenAI's `prompt_tokens_details.cache_write_tokens` as the cache-write count, subtracted from fresh input (floored at zero). Both are emitted back on their own protocol: OpenAI-protocol clients served by an Anthropic upstream now also see `prompt_tokens_details.cache_write_tokens`, and Anthropic clients see `usage.cache_creation` when the upstream reported it. Both are additive and appear only when the upstream reported them. A request-level `cache_control` (Anthropic automatic caching) now reaches an Anthropic upstream and a batch item instead of being dropped, and is dropped, as documented, when the request crosses to the OpenAI protocol.

  **Failed batch items.** A failed item whose result positively reports the failure and which reported no usage (an Anthropic `errored` result, a non-2xx item response, an error-file line or an error entry) is recorded not billed: `billed = false`, `cost = 0`, its estimate and its snapshot kept, and it meters zero against budgets. An item the provider answered 2xx whose body could not be read, and a result line in no recognised shape, stay billed at the per-item estimate.

  **Upgrade.** One additive migration runs on boot, with no backfill; recorded costs are never recomputed, and a batch submitted before the upgrade keeps its own snapshot. Run Refresh now after upgrading to pick the new rates up at once instead of at the next daily pull. A manual price override replaces the whole price set and stops refreshes for its model, so an operator who overrode a model's batch pair before this release (for example Claude Sonnet 5.5's) gets none of the new batch cache rates for it and should re-submit the override with the full set, batch cache rates included. `docs/self-hosting.md` lists the values.

- 5565aeb: The circuit breaker's trip threshold, fixed at 5 consecutive failures until now, is configurable.

  - Set `PROXY_BREAKER_THRESHOLD` (1 to 100), or, as a self-host admin, save a value under
    Settings. The saved setting wins over the variable, and Reset returns to the variable or 5.
  - A saved change applies on every instance within 30 seconds, without a restart.

  Upgrade note: one additive migration. With nothing set, behaviour is unchanged.

- 382d57b: A bridged tier can ask for a one-hour Anthropic prompt cache, and bridged cache use is metered

  **The setting.** A tier gains `bridgeCacheTtl`, `keep` (the default) or `1h`, set on its Routing card (**Cache lifetime**, with a confirmation for 1 hour) or with `PATCH /api/routing/tiers/:id`. On `1h`, a bridged request sent to an Anthropic entry has `ttl: "1h"` set on the cache markers the client already sent, and only when every marker is plain. A request with a `ttl: "5m"` marker, with a marker polyrouter cannot read, or with no marker is sent unchanged, and no marker is ever added. The synchronous path and `/v1/batches` items are never rewritten. Not every five-minute choice can be seen: Claude Code 2.1.333 sends no `ttl` under `FORCE_PROMPT_CACHING_5M` or `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` (observed against a local stub), so a tier that must stay at five minutes stays on `keep`.

  **The 1-hour write rate.** `1h` is accepted only when every reserved entry that takes a lifetime resolves a batch 1-hour write rate. No source publishes Anthropic's, so polyrouter prices it by Anthropic's documented rule, 2 x the model's batch input rate, for the Anthropic family only. It is a documented rule, not a published price, and has not yet been compared with a billed amount. It is labelled `documented_rule`, stored with the rule's page URL on the job and on every ledger row, never recomputed, and always beaten by a sourced figure or an operator override. It is the one rate polyrouter computes rather than reads. If no rate resolves when an item is submitted, the item keeps the client's own lifetimes.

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

- e65084b: A bridged request can keep its own cache lifetimes on a one-hour tier

  **The header.** A bridged request that carries `x-polyrouter-cache-ttl: keep` is sent to Anthropic with its cache markers exactly as the client wrote them, even on a tier set to `1h`. This is how one agent stays on five minutes without moving its whole tier to `keep`: Claude Code with `FORCE_PROMPT_CACHING_5M` or `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` sends markers with no `ttl`, which read exactly like its default, so a `1h` tier upgraded them. The one value that means anything is `keep`, in any case and with surrounding spaces ignored. Every other value, an empty one and a repeated header are ignored, and the request is never refused, warned about or logged for it.

  **What it does and does not do.** It only leaves the markers the client sent as they are. It never adds, lengthens or shortens one, so a client's own `ttl: "1h"` stays `1h`, and it can only lower paid work. A request whose cache layout the provider would reject is still refused. It is read only when a bridged claim or a fallback hop is submitted to an Anthropic entry of a tier set to `1h`, once per attempt, and each attempt is judged by the request that submits it. It changes nothing on a `keep` tier, for an OpenAI or OpenRouter entry, on `POST /v1/batches`, on the synchronous path, or for a retry that attaches or a result that is redelivered. A request kept this way reserves as the markers it carries imply: at the 5-minute write rate, and at the 1-hour rate only when the client wrote `ttl: "1h"` itself. It is not part of a request's identity, so a retry that adds or drops it attaches to the open job, and the job keeps the lifetimes it was submitted with. Its value is stored, logged, labelled and echoed nowhere.

  **Measuring it.** `polyrouter_bridge_cache_policy_total{outcome}` gains the label `kept_by_request`, counted once per attempt. A job's recorded `cache_ttl` still states what its item carried (`5m` for markers with no `ttl`), and no column records why.

  **In Claude Code.** The Claude Code recipe on the Agents page gains one note: add `x-polyrouter-cache-ttl: keep` on its own line of `ANTHROPIC_CUSTOM_HEADERS`, which is one variable, so the recipe's hold line stays. The default recipe does not send the header: a tier set to `1h` is the owner's agreement to the upgrade for agents that send plain markers, and the header is the agent's own opt-out. `docs/batch-bridge.md` gains "The request header" under "Cache lifetime", and its table of what Claude Code sends now says a five-minute setting is upgraded unless the header is sent.

  **Checked locally.** Claude Code 2.1.334, run against a local capture stub with a fake key and no provider call, sent both lines of a two-line `ANTHROPIC_CUSTOM_HEADERS` on every request of a one-shot run, a tool turn, a subagent, an interactive session and `/compact`, set from a settings file and from the shell, with the value as written. Other versions were not captured.

  **Upgrade notes.**

  - No migration, no new setting, and no change for a request that does not carry the header.
  - Nothing changes for an agent until it sends the header. A header that an intermediary strips, or a mistyped value, silently leaves the 1-hour upgrade on, which writes a cold cache entry at twice the base input price instead of 1.25 times and reserves more of a `block` budget; a `kept_by_request` count of zero from an agent set up this way shows that it is not arriving.
  - `ANTHROPIC_CUSTOM_HEADERS` is one variable. If you already use it, add the line to the value you have.

- 0a60818: The Batches page shows what the batch bridge holds, how long it waits and what it costs against a labelled estimate

  **The operating view.** Above the batch table, for the All and Bridged filters, the page gains three surfaces. **Held for agents** counts the bridged jobs running, the ones finished and waiting to be collected, and the requests between two entries of a tier, with the age of the oldest running job and a ceiling labelled _reserved, not spent_. **Wait by entry** gives the p50, p90 and longest turnaround of completed turns per entry, as polyrouter observed them, with no percentile below 10 turns, and counts the jobs still open, failed, expired or cut at their deadline. **Cost and a synchronous estimate** shows the recorded batch cost beside the same tokens priced at synchronous rates, marked as an estimate, with the turns that could not be compared and why, and under it **Charged for answers no agent received**. The card states no difference, ratio or percentage. A figure older than 45 seconds, or whose refresh failed, says `as of 14:02 · stale`, and a first read that failed says it could not load, never that nothing is held.

  **The estimate.** Settlement stores it once, from the synchronous rates snapshotted when the job was submitted, and it is never recomputed against current prices. It never reaches the cost ledger, a budget, a limit or a metric. A job submitted before this release has no snapshot and reads "not compared".

  **Finding jobs.** An origin filter (All, Bridged, API) is applied by the server, so a match beyond the newest 50 jobs is found, and the header count follows it. A terminal bridged job whose answer never reached an agent carries **Never delivered** under its **Bridged** marker, and an earlier attempt of a turn that moved to its next entry reads **Superseded by the next entry**. A bridged job's cost cell and failure line now state what was charged: for a job that ended without a completed item they show what the ledger charged, with "charged at an estimate" when the amount is one, instead of `$0.0000` and "nothing charged".

  **Requests and the inspector.** A live batch row on the Requests page and the Overview carries **Bridged** where its job is bridged, and no column moves. A bridged request's inspector shows a `bridged` chip beside its mode, a **held** line (how long the job ran, with its submission and finish times, and the attempt for a later one), a **delivery** line (`delivered 14:42`, `waiting to be collected` or `never delivered`), and a batch job node and a delivery node in its route trace. A job that ended with no result words its outcome in a sentence and says what was charged, for five outcomes: a submission that was lost, one that could not be resolved, a provider removed while the job ran, an expiry, and a job polyrouter cancelled at its deadline. The recorded kind stays beside it.

  **Claude Code.** `claude_code` is a new agent harness. Its snippet is the `env` block for `~/.claude/settings.json` (the origin without `/v1`, and the key as `ANTHROPIC_AUTH_TOKEN`) and names no model: whether Claude Code accepts a tier key as its model is not yet verified. The key-reveal dialog and onboarding step 1 gain a **Copy snippet** control, for a Claude Code agent a line saying where the snippet is saved and that the key never goes in a project's own file, and a collapsed **Use this agent with the batch bridge** section holding the recipe for that agent's harness. It never marks the agent bridge-ready. An existing agent keeps its harness, and `PATCH /api/agents/:id` changes no harness.

  **API.** `GET /api/analytics/bridge/held` and `GET /api/analytics/bridge/summary` are new, session-plane and owner-scoped, and carry no digest and no body. `GET /api/batches` takes `origin=api|bridge` (an unknown value is a `400`). A batch job's view gains `deliveredAt` and `costEstimated`, each request row gains `bridge` (null for a synchronous request and a `/v1/batches` item), and `batch.updated` carries `origin`. The dashboard's figures are tested against the real database; the turnaround against a provider's own console figure, and the Claude Code settings against the real client, are pending probe verification. See "The Batches page" in `docs/self-hosting.md`, "Watching the bridge" in `docs/batch-bridge.md` and `docs/connect-an-agent.md`.

  **Upgrade notes.**

  - One migration runs on boot (`0054_spooky_speed_demon`): seven nullable `batch_job` columns (the synchronous rate snapshot, its source and the stored estimate), three CHECK constraints and the index `batch_job_owner_terminal_submitted_idx`, which serves the Batches page's job list. There is no backfill, so jobs submitted before it read "not compared" and keep the cost they were settled at.
  - No request path, header, error, notification or setting changes.
  - Rolling back: an older image ignores the new columns, so there is nothing to run. Jobs it submits or settles carry no estimate and read "not compared" after you upgrade again.

- 2449b01: A bridged request now falls back across the tier's batch-reserved entries

  A batch-bridged request that fails or gets stuck is now tried on the tier's next batch-reserved entry, in position order, one job at a time. Each hop is a full-price new single-item batch job at that entry's own batch rate, with a cold cache, and never a synchronous call. `/v1/batches` is unchanged: a batch still goes only to the first reserved entry. The first job goes to the first entry that can serve the request, so an image request passes over a text-only batch API instead of being refused, and a request no entry can serve is refused at once with the first entry's own refusal. An entry whose provider setup is broken (no base URL, no credential, or a refused address) is passed over too; a host that does not resolve is not, and answers `503`.

  **Which failures walk.** An attempt that ends with no result is followed by the next entry unless the failure describes the request: `bad_request`, `content_policy`, `policy_block` and `oversized_response` end the turn. So do the owner's cancel, a budget refusing the next job, and a failed check at the hop, which is admitted like new work (batches enabled, the agent still bridge-ready, the tier still bridged and wholly reserved, enough of the turn's time left, and an entry that can serve).

  **A hop needs a waiting request.** polyrouter stores no request body, so only a request still attached to the turn can start the next job. A held stream does it as soon as an attempt ends, with nothing sent to the client for the hop. With no request waiting, nothing is submitted or spent, and the client's next attempt performs the due hop.

  **Deadlines.** A tier gains "cancel an attempt after" (`bridgeAttemptDeadlineMs`, default 3 hours, from 10 minutes to 24 hours and no more than the turn's total), and the whole turn is bounded by `BRIDGE_TURN_TOTAL_MS` (24 hours), which the last attempt runs until. polyrouter cancels at the deadline and waits for the provider's own final state, so a slow cancel delays the turn and never buys a second job at once. A result that beats the cancel is delivered. An attempt cut with no result records the new batch kind `bridge_deadline`, not billed, and a turn that ends on one answers `504 batch_expired`. How fast each provider cancels, what it bills for a cancelled item, and whether each client stays attached across a hop are not yet probe-verified.

  **One record per turn.** A turn is one `request_log` row, the final attempt's, with the earlier attempts in its failure trail. An earlier attempt the provider may have billed is a separate ledger row at its own price snapshot, written when the turn ends. Each job reserves its own budget ceiling and releases it when it ends.

  **A new notification.** `bridge_failed` ("Batch-bridged request failed") is sent when a turn ends with no result and not by its owner's cancel, with the tier, the numbers of attempts and reserved entries, a fixed reason (`exhausted`, `deadline`, `terminal`, `budget`, `gated` or `unattended`), the last failure kind and the turn id, at most once an hour per agent and tier. A channel receives it only once subscribed to it.

  **Dashboard and API.** The bridge dialog gains the per-attempt deadline field and states the walk, with its worst-case wait, in place of saying that only the first reserved entry serves. The card of a tier stored as `bridge` shows the deadline and edits it in place, and while the bridge is active a later reserved row reads as a bridge fallback. Tier reads carry `bridgeAttemptDeadlineMs` and a read-only `bridgeTurnTotalMs`. A bridged job in the `/api/batches` read gains `turnId`, `attempt`, `entryPosition`, `deadlineAt` and `hopDueAt`, and `?turnId=` lists a turn's attempts.

  **Metrics.** `polyrouter_bridge_hops_total{trigger}`, `polyrouter_bridge_attempt_deadlines_total{provider}`, `polyrouter_bridge_turns_total{outcome}` and `polyrouter_bridge_hop_wait_seconds`, plus a `bridge.hop` span. None carries an id, tier, model or digest.

  **Upgrade notes.**

  - One migration runs on boot (`0052_complex_hellfire_club`): five nullable `batch_job` columns (`bridge_turn_id`, `bridge_attempt`, `bridge_entry_position`, `bridge_deadline_at`, `bridge_hop_due_at`), `tier.bridge_attempt_deadline_ms` (default 3 hours), four indexes, two widened CHECK constraints, a new one (`tier_bridge_attempt_deadline_range`), and an idempotent backfill that records each existing bridged row as a turn of one attempt.
  - A bridged request whose first reserved entry fails is now retried on the next reserved entry at that entry's price. A tier with one reserved entry still makes one attempt.
  - Two new optional settings, each validated at boot with an error that names the variable and never its value: `BRIDGE_TURN_TOTAL_MS` (default `86400000`, 3600000 to 259200000) and `BRIDGE_HOP_MIN_REMAINING_MS` (default `900000`, 60000 up to the total). Details are in `docs/self-hosting.md`.
  - `x-polyrouter-batch-id` now names the turn's first job, on every answer, and does not change when the turn falls back.
  - Rollback: an older image ignores the new columns and ends a turn it finds mid-walk at its current attempt.

- 3347981: A Live page shows what is in flight right now, as one timeline row per agent

  **The page.** Observe gains **Live** (`#/live`). Its one focal figure is the number of requests in flight, with waiting (no first token yet), streaming, slow (over 15 seconds) and peak beside it. Below, a step chart of the count sits over a swimlane timeline: one row per agent (or per provider or model, from a control), one bar per request, hatched while a stream waits for its first token and solid after, with the phase or outcome written on the bar. The window is 30 seconds, 60 seconds or 3 minutes.

  **It cannot overflow.** The page shows five rows and `+ 5 more` reveals five more, `Show all` everything and `Show fewer` returns to five. `Showing 5 of 12 active agents` and `7 in flight in hidden agents` stay on screen, and the in-flight figure always counts every request. A row draws at most two to six lanes of bars, and the rest become a one-line `+34 running, not drawn` density strip that still counts them. The rows scroll in a 460px box under a pinned chart, so the page never grows with the number of requests or clients. The rows hold still while the pointer or keyboard focus is on them, or while Pause is on, and a `Paused · N new` pill counts what arrived.

  **A request panel.** Activating a bar opens a panel (docked at 1440px and wider, the drawer below, a bottom sheet on a phone) with what is known while it runs: its phase in words, the time to its first token, and `Priced when it settles`. No cost, tokens or trace exist yet, so none is shown. Once it settles the panel offers the Request Inspector.

  **What changed on the server.** The in-flight read gains `agentId`, `stream`, `firstTokenAt` and a derived `phase` on each item and an approximate `total` beside it, set when the first token commits (one extra `inflight.updated`). It stores only these ids and times in Redis, as before, and nothing about a prompt. There is no migration and no new setting.

  **Upgrade notes.**

  - No migration runs, and no stored or recorded value changes.
  - The read's new fields are additive. A request already running when an older server was replaced shows with no agent (`Unattributed`).

- c2c95f8: An agent key can list just `auto` and your tier keys, for platforms that build their model picker
  from `GET /v1/models` and cannot cope with every id.

  - Set **Model list** to **Tiers only** on the Agents page, or `PATCH /api/agents/:id` with
    `{ "modelListing": "tiers" }`. The default is `all`, which lists what it did before.
  - `GET /v1/models?scope=tiers` shortens the list for one call. `scope` can only narrow.
  - This is visibility, not authorization: a hidden id still routes and `GET /v1/models/{id}` still
    returns it.

  Upgrade note: one additive migration.

- a33f563: The Overview's chart card can show cumulative spend or tokens by model, stacked, with the three largest models and an Other

  **The view.** The Requests card on the Overview gains a `requests | by model` control (a group named **Chart view**). `requests` stays the default and draws exactly what it drew before. `by model` replaces the plot and its heading with cumulative usage over the selected range, drawn as stacked lines with tinted bands: the three largest models by the metric, then **Other** for the rest, with the largest at the baseline. The metric follows the Spend by model card's spend and tokens control, and flipping it or the range reads again and shows a loading skeleton, never the earlier figures under the new heading. A text key under the plot names every series with its final value, and a caption states the total and the cut (`top 3 of N models, the rest as Other`, or `all N models`). A model with no usage in the range is not drawn, and a range with nothing to draw says so instead of drawing flat lines. The choice lasts the session and is not stored, and the figures are read only while `by model` is shown, inside the Overview's existing refresh, so the default view makes the requests it made before. Each series' end value equals its row on the Spend by model card, and the series plus Other equal the summary.

  **API.** `GET /api/analytics/timeseries/by-model` is new, session-plane, read-only and owner-scoped. It takes `from` and `to` (as the other analytics reads), `bucket` (`hour`, `day`, `week` or `month`; default `day`), `metric` (`spend` or `tokens`; default `spend`, and `requests` is a `400`) and `limit` (1 to 3; default 3). It returns the ranked series with per-bucket points (sparse and never cumulative; the chart accumulates them), a whole-range `total` for each, and one folded `other`. It ranks and counts exactly as the `model` breakdown does, through one shared aggregation, so the two cannot drift. `/api/analytics/timeseries`, `/api/analytics/breakdown` and the summary are unchanged, and there is no migration.

  **A scoped categorical palette.** The design lock now reads `single-accent +categorical`, scoped to a chart's data series and their key swatches: three hues (sky, violet, pink) and a neutral for Other, in both themes, each with a 10% band tint. A model keeps its colour for the session, and the by-model chart spends no indigo and is never its view's focal measure. `STYLESEED.md`, `DESIGN.md` and the stylesheet change together, and a test fails when the lock, the stylesheet or the design documents disagree.

- a778bae: A client's reasoning effort now follows the request to the provider that serves it.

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

- 0152ac2: Every `/v1/chat/completions`, `/v1/messages` and `/v1/responses` response now carries
  `x-polyrouter-request-id`, and an optional `x-polyrouter-tag` request header is recorded on the
  request's row. The request listing returns `clientTag` and filters by `clientTag` or `requestId`.
  A custom header rule keyed on `x-polyrouter-tag` is now refused, and one already stored no
  longer matches. One additive migration.
- 06f3774: A stateless `POST /v1/responses` endpoint serves clients that speak the OpenAI Responses wire.

  - Text, images, function tools and streaming work with any provider, using the same agent keys,
    routing, fallbacks, budgets and cost records as Chat Completions.
  - Nothing is stored, and every answer says `store: false`. `previous_response_id`, `conversation`,
    `prompt`, `store: true`, `background: true`, non-function tools, `item_reference`, file and audio
    input, images by `file_id` and a non-text `text.format` are refused with a 400
    `unsupported_parameter`. Reasoning is not returned or replayed.
  - The batch bridge does not serve this endpoint.

  Upgrade note: no migration and no new setting.

- ce96b47: A `429` or `503` that ends a request because its chain is rate limited, unavailable, circuit-open
  or plan-paused now carries `Retry-After` in whole seconds (1 to 60) on `/v1/chat/completions`,
  `/v1/messages` and `/v1/responses`. The value comes from polyrouter's own breaker and plan-pause
  state, never from the provider. `PROXY_THROTTLE_RETRY_AFTER_S` (default `5`) is the delay used
  when polyrouter has no remaining time of its own; `0` turns the header off.
- fc7e96f: Sticky auto routing: an opt-in per-tenant switch on the Routing page holds a conversation's
  `auto` turns on the target that served it (decision layer `sticky`). `ROUTING_AUTO_STICKY=off`
  disables it instance-wide; `ROUTING_AUTO_STICKY_TTL_SECONDS` and
  `ROUTING_AUTO_STICKY_TIMEOUT_MS` tune the Redis pins. One additive migration.
- 498bf59: The value of an `x-polyrouter-tier` header rule now works as a model name. With a rule that sends
  `shopping` to a tier or a model, `"model": "shopping"` reaches it, on chat, messages, Responses,
  batches and the batch bridge, and `GET /v1/models` lists it.

  - A model id or a tier key of the same name still wins, so nothing that worked before changes.
  - Aliases carry no limits or price in the list, and a **Tiers only** list leaves them out.
  - No migration and no new setting.

- b80b5c7: `/v1/models` now states limits for tier keys and `auto` (a floor over the models they can use,
  absent when any is unknown) and an output limit for known models, under OpenRouter-style,
  LiteLLM-style and Anthropic names. A model with no catalog row is now described by its provider's
  own listing, marked `capabilities_estimated`.
- 667a1d6: A tier can be pinned in the base URL, for clients that can set a URL and a key but no header.

  - `https://<host>/tier/<key>/v1` (OpenAI) and `https://<host>/tier/<key>` (Anthropic) serve chat
    completions, messages, responses and models, asking for tier `<key>` as `x-polyrouter-tier`
    does. A named model still wins.
  - An unknown tier in the path is a 404 `tier_not_found`; it never falls back to default routing.
  - Pinned requests record the new decision layer `path`, which the Requests page lists under
    Explicit and the listing's `layer` filter accepts.

  Upgrade note: no migration and no new setting.

- e65084b: A system message inside an Anthropic conversation now keeps its role, its place and its cache marker, and an unknown role is refused

  **The bug.** An Anthropic-protocol request can carry a message with `role: "system"` inside `messages`. Claude Code 2.1.333 sends one on its default requests: the last entry of `messages`, one text block that carries a cache marker (observed against a local capture stub). On later turns Claude Code 2.1.334, run the same way, kept the entry second in the conversation as plain string content, its marker moved to the last user message. Other versions were not captured. polyrouter's translator sent that entry upstream as an `assistant` turn, so the request ended with an assistant turn, which Anthropic documents as a prefill and a `400` on a model that accepts the role, or the entry sat beside an assistant turn that Anthropic combines with it. To an OpenAI Chat upstream it became a `user` message. The synchronous path, a bridged item and a `POST /v1/batches` item all serialize through the same code, so all three were affected. What Anthropic does with the old or the new request has not yet been tried against a live provider (pending probe verification).

  **The fix.** The entry is carried in place with its text and its marker: `role: "system"` to an Anthropic upstream, as a block array so the marker keeps its position (a tool call, its result and the system entry after it keep that order), a `system` message to an OpenAI Chat upstream (its text only, because a cache marker has no wire there and is dropped, as every marker is), and a `developer` item to the Responses protocol (whether the live ChatGPT backend accepts it has not been checked). It is never a `user` message. On a `1h` bridge tier its marker is upgraded with the others, and the markers' count and order do not change. An entry with nothing polyrouter can carry (empty, effort-only or tool-only) is left out, never sent empty.

  **What is still dropped.** A turn-scoped `clear_at`, a message-level `output_config` and `tool_addition` and `tool_removal` blocks are still not forwarded, as before; the bug had hidden them. The text and its marker are kept, and polyrouter forwards no client `anthropic-beta` header. Claude Code 2.1.334 put a message-level `output_config` (an `effort` directive) on that entry in every request of a local capture run, so that directive is dropped on each of its default requests, while the request-level `output_config` is still forwarded. An OpenAI-protocol client's `system` and `developer` messages are still merged into the system prompt wherever they sit, so the position of a late one is not kept for such a client.

  **An unknown role is refused.** A message whose role is none of `user`, `assistant` and `system` used to go upstream as an `assistant` turn. On `/v1/messages`, a bridged request included, it is now the generic `400` for an invalid request body, before any job exists. In a `POST /v1/batches` item it is `batch_item_invalid`, naming the item. The role is never echoed. The OpenAI protocol's handling of an unknown role is unchanged.

  **Upgrade notes.**

  - A model that does not support a system message inside the conversation is documented to answer the provider's own `400` to such a request, where the old code turned the entry into assistant text and the request sometimes went through (pending probe verification). polyrouter keeps no model list; a fallback chain walks that `400` like any `bad_request`. Placement (the entry cannot come first, must follow a `user` turn and cannot sit between a tool call and its result) is the provider's rule, and polyrouter does not check it.
  - No migration, no new setting and no recorded value changes. A bridged request's claim key is a function of the body the client sent and not of the serialization, so no key changes and a retry sent after the upgrade still attaches to its open job.
  - See "A system message inside the conversation" under "Cache lifetime" in `docs/batch-bridge.md`.

- 7a026d0: The draining refusal tells clients when to retry, and an image bound for OpenRouter's text-only batch API is refused at submission

  Two small, deliberate behaviour changes land with a set of internal seams that change no response.

  **The draining 503 carries a retry hint.** While the server is shutting down, every `/v1` request it refuses (every inference endpoint, streaming or not, and a batch results read) keeps its protocol-shaped `503 server is shutting down` body and now also carries `Retry-After: 60` and `x-should-retry: true`. Before, a client refused during a deploy got a bare 503 with no hint, and could retry into a socket that was about to close and fail its turn. The delay is the new `PROXY_DRAIN_RETRY_AFTER_S`: whole seconds, default `60`, validated at boot to 1 through 60 (boot fails naming the variable, and never echoing its value, otherwise). 60 is the ceiling because it is the largest delay common SDKs and Claude Code honour; lower it if your container restarts faster. The drain itself is unchanged: new inference is refused, open streams get the same fixed 15 s, and this change adds neither header to any other error (other entries in this release do, for throttled and admission-refused requests). The variable is listed in `docs/self-hosting.md` beside the drain note.

  **An image bound for OpenRouter's batch API is refused up front.** OpenRouter's batch API accepts text only, and each batch adapter now declares that. A `POST /v1/batches` item with image content bound for it, whether a user-message image (embedded data or a URL), one inside a tool result, or one in the system prompt, is now refused with `400 batch_item_invalid`, in the endpoint's envelope. The message names the first offending item's `custom_id` and the fixed rule `contains image content, which the resolved provider's batch API does not accept (text only)`, and no job row, spend reservation or upstream call is made. Before, such a batch was written as a job and reserved spend before it reached OpenRouter. Anthropic and OpenAI batches, which accept images, and OpenRouter batches that carry only text, tool definitions, tool calls and text tool results, are unaffected.

  This change alters nothing else: no other response, recorded row or migration, and no new dependency. The rest of it is internal groundwork that the batch bridge in this release builds on: one shared ordering of a tier's batch-reserved entries, a drain registry in a module of its own with a drain-start hook, optional response headers on `/v1` errors, and a one-item batch submission.

- 1cee992: Subscription traffic is no longer priced: it records $0 and reads included, a custom endpoint can be flat-rate or free, and notional budgets become cash budgets

  **The rule.** A request served by a `subscription`-kind provider (the Claude and ChatGPT sign-ins, the OpenCode Go, MiniMax, Kimi and Z.ai key presets, and Other subscription) now records cost `0` against five zero unit prices, with the new price source `included`, whatever its usage or cache tokens. It is never an API-equivalent figure, never read from the price catalog or a listed price, and never `NULL`. The rule is in the shared resolver, so the recorded cost, the dashboard price and `/v1/models` cannot disagree, and a subscription's batch price is unknown. A key pasted into Other subscription records `0` whatever it actually bills (its connect form says so), and the paid overflow of a plan (Claude usage credits, the OpenCode Go balance) is recorded at `0` too, so it is not in spend, cash budgets or the weekly summary.

  **A custom endpoint's billing.** A `custom` provider gains `billingMode` (`provider.billing_mode`), one setting for every model it has, including those a later sync adds: `per_token` (the default, today's behaviour), `flat_rate`, which records exactly like a plan (`included`), and `free`, which records a labelled zero (price source `provider`) and reads `$0 free`. A model's own price or Free tick still wins, the batch and bridge paths never read the setting, and any other kind refuses a mode other than `per_token` (`422`). Set it with the Billing control on the provider's card and edit form, or with `billingMode` on `POST /api/providers` and `PATCH /api/providers/:id`. Choose `flat_rate` only if the plan does not bill per token: a metered endpoint marked flat-rate records `0`.

  **What reads the price.** The two model endpoints carry the plan price in their own existing shapes — no field is added or renamed. On `GET /v1/models` a plan model (a subscription provider's, or a flat-rate custom provider's) carries `pricing.input_per_1m: 0`, `pricing.output_per_1m: 0`, `pricing.is_free: false`, `pricing.source: "included"` and `pricing.estimated: false`; a model on a `free`-billed provider carries the same zeros with `pricing.is_free: true` and `pricing.source: "provider"`. On `GET /api/models` the same model carries `effectivePrice.inputPricePer1m: 0`, `effectivePrice.outputPricePer1m: 0`, `effectivePrice.isFree: false`, `effectivePrice.source: "included"` and `effectivePrice.estimated: false`, with `batchEffectivePrice: null`; a `free`-billed provider's model carries `effectivePrice.isFree: true` and `effectivePrice.source: "provider"`. An unknown price is unchanged on each: `pricing` is **absent** on `/v1/models` and `effectivePrice` is **`null`** on `/api/models`. `?isFree` does not match `included`. Analytics gains the additive `includedRequests`, and `freeRequests` no longer counts those rows, so the request mix still partitions. The Auto-performance savings figure is unavailable (null, never zero) when the `auto_high` target is a plan model, and a cascade row whose cheap leg was served on a plan is left out of the saving and counted in "n of m were costable".

  **History is not rewritten.** There is no backfill and no recompute: a row recorded before the upgrade keeps its catalog snapshot and its API-equivalent cost, and keeps counting in `subscriptionSpend`, so a range that straddles the upgrade shows old amounts beside new zeros. `subscriptionSpend` stays on the API for that history but stops growing, and the Costs "served on subscription" cell and the Overview subscription dollar line are removed; the "N on subscription plans" counts remain.

  **Notional budgets become cash budgets.** On boot every budget that meters `notional`, enabled or not, is converted to `cash`, after its current period's cash counter is seeded. A `block` budget that earlier subscription value was holding stops being blocked, and an `alert` budget that watched subscription use no longer fires on it. A budget whose seed fails stays `notional` and is retried on the next boot. The dashboard offers money spent alone; the API still accepts `meteringBasis: "notional"` (deprecated) and stores it as `cash`; the enum value, the column and its default are unchanged. Saving a budget the conversion has not reached converts it **only when you choose Money spent** — the form sends no basis otherwise, so an unrelated edit of its amount leaves the basis alone. A budget still on `notional` says in its alert and block text that it also counts subscription usage recorded at API rates before subscriptions stopped being priced; a `cash` budget's notices say it counts money spent.

  **The words.** The painted word `unpriced` becomes `unknown` everywhere it is shown (`· 4 unknown`, "unknown — cost not tracked"), `$0 free` is kept, and `included` is a new bare word that is never green and never `$0`. The budget card's `Money spent · cash + unknown` becomes `cash + unclassified`. The wire names (`unpricedRequests`, `unpricedAttempts`, `unpricedRows`, `unknownSpend`, `subscriptionSpend`, `subscriptionPricedRequests`) are unchanged.

  **The bridge's break-even advice.** The batch bridge's break-even cache-read share compares a batch turn against the cost of the same input read wholly from cache on a live call. A live call that is included with a plan has no per-token price to compare against, so the break-even does not apply to an entry whose synchronous price resolves to `included` (a subscription provider, or a custom one set to flat-rate): the `bridge_cache_below_breakeven` alert is not sent for it (it no longer reports "never" at the minimum turn count), and the confirm dialog says the break-even does not apply instead of a percentage or "never". An entry priced per token, one on a free-billed provider and one on a local provider are unchanged.

  **Upgrade notes.**

  - One migration runs on boot: `provider.billing_mode`, `text NOT NULL DEFAULT 'per_token'`, no CHECK and no backfill. Every existing provider reads `per_token`, so nothing about a custom endpoint changes until its owner chooses a mode.
  - There is no throttle for subscription use besides the provider's own quota. The plan-usage windows stay display only, and a plan-window alert is a proposed follow-up.
  - The API-equivalent value of plan use is no longer recorded for new rows; a "plan value" figure is a separate follow-up.
  - `polyrouter_cost_microusd_total` stops growing for subscription providers.
  - A subscription model's public price changes from the catalog figure to `0` / `included`.
  - The weekly spend summary still sums every cost with no subscription filter, so the first week after the upgrade includes earlier subscription value.
  - Rolling back to the previous image is safe: it reads `cash` budgets, `included` rows and the extra column as inert, and prices plan traffic from the catalog again. Converted budgets are not restored to `notional`.

- 3552e9e: Self-host administrators can opt in to tracking the latest Codex and Claude Code releases from
  the npm registry. Settings shows the effective versions and their sources. Pinned mode is the
  default. Operators can set either version explicitly or disable registry resolution entirely.

  The bundled Codex version is now `0.177.4`, so syncing a ChatGPT subscription can list newer
  models offered by the account. The bundled Claude Code version for enabled Kimi and Z.ai
  client identities is now `2.1.346`.

### Patch Changes

- 05995d9: A tier reserved wholly for batch is refused by name, and the Routing page says so

  A tier whose every entry is reserved for batch could not serve a synchronous request, but the refusal said the tier "has no models configured", which the Routing page, showing the entries, contradicted. Such a request is now refused as `batch_reserved_tier`: HTTP 400, type `invalid_request_error`, code `batch_reserved_tier`, message `the resolved routing tier is reserved for batch requests; submit them through POST /v1/batches`. It is the same on every path that reaches the tier: the `model` field, `x-polyrouter-tier`, a header rule, a default rule, or the seeded `default` tier, which refuses an `auto` request too, before automatic routing runs. The message never names the tier. The Anthropic envelope renders no `code`, so it tells the refusal apart from `empty_tier` by that message alone. The status and type are unchanged, which is what SDK retry logic branches on. Only the wholly reserved case moves off `empty_tier` (its old message was `the resolved routing tier has no models configured`); a tier with no entries, and one that mixes reserved entries with an unreserved entry that cannot serve, keep `empty_tier`. If you match on that code for a wholly reserved tier, match `batch_reserved_tier` too. As before, a refused request is not recorded: it leaves no request row.

  The Routing page's Tiers & headers card marks such a tier with a Batch only chip and a line saying interactive requests are refused and naming the entry a batch uses. It adds a caution, announced to assistive technology, when the proxy reaches that tier on its own: the `default` tier while no `default` rule exists, or the target of the effective `default` rule or of the effective `header` rule for its header and value; a shadowed rule is not named. A Header rules row that is that effective rule says `tier is batch only — matching requests are refused`. Every reserved row after the lowest-position one says it is not used, because interactive requests skip it and a batch goes only to the first. The Auto routing Targets matrix and the Pipeline no longer call a band or workload target on a wholly reserved tier usable: it reads `(batch only)`, never `(empty)`, with its own cell state and the same fall-through to the default decision. Automatic routing already behaved that way; only the page's description changes.

- cef786b: A refused provider base URL now says why, on self-hosted installs

  Adding, editing, testing or syncing a provider, and connecting a key preset, used to answer every refused address with `base_url failed SSRF validation`. Under `MODE=selfhosted` the message now continues with the reason: the host could not be looked up (with the resolver's code, such as `EAI_AGAIN` or `ENOTFOUND`), the host resolves to a non-public address (with that address), or plain `http` was used where only a local loopback provider may use it. Any signed-in dashboard user on the instance can see the address or code. Under `MODE=cloud` the message is unchanged. Which URLs are accepted does not change.

- 5e09f8f: OpenRouter batch jobs no longer fail on its short post-create lag, and a cancel OpenRouter refuses is reported as such

  OpenRouter answers `404` for a batch it has just accepted for about four seconds, and a status read in that gap used to read as proof that the job never ran: a healthy bridged or `/v1/batches` job ended `submit_lost` (and a bridged turn with a fallback entry hopped onto a second paid job while the first kept running). A batch provider now declares how long a job it has just accepted may be invisible by id (OpenRouter 60 seconds, OpenAI and Anthropic none), and until the job's submission plus the create timeout plus that lag the poller treats a `404` as "not visible yet": the job stays as it was, reserved and polled, with no terminal write and no hop. After that a `404` means what it did. A job that really was lost therefore fails after about three minutes instead of at its first poll.

  OpenRouter can have batch cancellation turned off for an organization, answering a cancel `403`. That was read as a model permission: the agent-key route said "upstream denied permission for this model or region", the dashboard route answered a bare `500`, and a recorded or deadline cancel set the job `cancelling` and was re-sent every poll. A refused cancel now leaves the job as it was (never `cancelling`, no `bridge_deadline`, no hop), is not re-sent for 15 minutes, and a bridged attempt whose deadline cancel is refused keeps running to the provider's own end, is charged for what it completes, and is the turn's answer. An owner's refused cancel records nothing and answers `403` with type `permission_error` and the new code `batch_cancel_refused` on `/v1` (the Anthropic envelope shows the same status and message, and no code), and `409` on the dashboard route, with a fixed message that names no provider. The bridge dialog and `docs/batch-bridge.md` now say that a deadline cannot cut an OpenRouter attempt where the organization has turned cancellation off. No setting, schema or migration changes.

- Updated dependencies [272fd13]
- Updated dependencies [1bb2365]
- Updated dependencies [ce27d00]
- Updated dependencies [e65084b]
- Updated dependencies [60e18a9]
- Updated dependencies [3157269]
- Updated dependencies [5565aeb]
- Updated dependencies [382d57b]
- Updated dependencies [e65084b]
- Updated dependencies [0a60818]
- Updated dependencies [2449b01]
- Updated dependencies [3347981]
- Updated dependencies [c2c95f8]
- Updated dependencies [a33f563]
- Updated dependencies [a778bae]
- Updated dependencies [0152ac2]
- Updated dependencies [06f3774]
- Updated dependencies [ce96b47]
- Updated dependencies [fc7e96f]
- Updated dependencies [498bf59]
- Updated dependencies [b80b5c7]
- Updated dependencies [667a1d6]
- Updated dependencies [05995d9]
- Updated dependencies [cef786b]
- Updated dependencies [5e09f8f]
- Updated dependencies [7b1bbf6]
- Updated dependencies [e65084b]
- Updated dependencies [7a026d0]
- Updated dependencies [1cee992]
- Updated dependencies [3552e9e]
  - @polyrouter/shared@0.27.0
  - @polyrouter/data-plane@0.20.0

## 0.31.0

### Minor Changes

- 3acf17b: A streamed request records when its model committed, and the Route Trace states it

  A streamed request whose model committed upstream now records the moment the proxy committed to the member that served it: that member's first successful upstream event, the commit after which fallback and escalation can no longer move the request. It is stored as milliseconds from the request's start, the same origin as the latency, and is never later than the request's duration. It is read when that event arrives, never from a keepalive, the early response commit, the response headers or a leg's recorded end. It is recorded on every streamed request that committed, including one whose stream failed or whose client left after commit. It stays null on buffered requests, on a kept cheap answer replayed as a stream, on a stream that never committed, on batch items and on rows recorded before this release. The Route Trace states it on the outcome node's own line, `committed at 412ms`, below any output-cap line, on a served request and on one that failed or was cancelled after commit; on one that failed, it is why that request did not fall back. On some upstreams the commit event arrives before the first text, so the line says `committed`, not "first token". The request listing adds `committedMs`. A new Prometheus histogram, `polyrouter_stream_commit_seconds{protocol, decision_layer}`, observes the same value once per request that records one, when the row is queued; it carries no provider label, because on a fallback or an escalation the wait includes other members' time. Routing, the commit boundary, status, cost and billing are unchanged. Migration 0049 adds the nullable `request_log.committed_ms` column; rows recorded earlier are not backfilled and read as before.

### Patch Changes

- Updated dependencies [3acf17b]
  - @polyrouter/shared@0.26.0
  - @polyrouter/data-plane@0.19.0

## 0.30.0

### Minor Changes

- 2406bd1: An escalated request keeps its cheap leg's attempts, including a call the cheap deadline cut off

  When a cascade request's cheap leg failed and the strong tier then served it cleanly, the request is recorded `success`, and until now its cheap leg's failed or skipped attempts were thrown away, so the Route Trace could only say `cheap leg · attempts not recorded`. Those attempts are now kept, and the trace draws them under the `cheap leg` row with no ERROR card. A cheap call the cheap-response deadline (`ROUTING_CASCADE_CHEAP_TIMEOUT_MS`) cut off is now recorded too, whether or not its response headers had arrived, and reads `<model> · no reply by the cheap deadline` instead of nothing or `unavailable`. The request's `status` is unchanged, so the Fallbacks filter and every status count stay as they were. API: in the request listing, `attemptFailures` can now be non-null on an escalated `success` row, and an entry can carry `stopReason: 'deadline'`. One narrow routing-reason change: if a cheap call the deadline cut off before its response headers was sent with an output-cap clamp, that clamp now appears in the reason's `cheap[…]` note (a cut after its headers already showed it). Rows recorded before this release are not backfilled and read as before. This change adds no migration of its own.

- 88bb215: Each request records how every leg of its route ended, and the Route Trace draws it

  A routed request now records, per leg it walked (`primary`, or `cheap` then `escalation`), why the leg ended (`served`, `gate_failed`, `replay_failed`, `exhausted`, `stopped`, `deadline` or `cancelled`), when (milliseconds from the request's start; a streamed leg that served ends when it committed at its first token), the member that stopped it (including the member a client's cancel caught in flight), and, for a leg that sent at least one call, the capability and output-cap deferrals and clamps that until now lived only in the routing reason. The Route Trace draws it: a spine row per deferred member (`deferred · <model> · lacks vision`, `· output cap 4,096 < 100,000 asked`), the cap on a clamped call that failed, was in flight or served (`output capped at 4,096`), the member that stopped a walk once its call had been sent (a non-retryable stop in the failure red, a cancel's in-flight member as a neutral `in flight` branch), and the escalation's recorded cause and time (`escalation · cheap deadline · at 30.02s`). A failed or cancelled request whose walk was cut short no longer names a provider or model on its outcome line, because the row's columns name the leg's first member, not the one that ended it. A cancelled request now keeps the attempt trail it walked. A member the cheap deadline or a client's cancel cut off now ends its walk at once, before or after its response headers; routing, cost and billing are unchanged. Status changes only in two narrow races, because the walk now reads whether the client is still there when a call fails, not after the circuit breaker records it: a client that leaves while a non-retryable failure is being settled now leaves an `error` row, not `cancelled`, and one that leaves as the cheap deadline fires leaves a `cancelled` row marked escalated. API: the request listing adds `routeLegs`, and `attemptFailures` can now be non-null on a `cancelled` row. Three narrow routing-reason changes: a clamp on a sent member that stopped the walk, including one a client's cancel caught in flight, now appears in the capacity note; a cancelled row no longer lists the member the cancel cut off as `unavailable@<model>`; a leg that dispatched no member no longer carries a deferral note. Migration 0048 adds the nullable `request_log.route_legs` column; it stays null on batch items, and rows recorded earlier are not backfilled and read as before.

### Patch Changes

- Updated dependencies [2406bd1]
- Updated dependencies [88bb215]
  - @polyrouter/shared@0.25.0
  - @polyrouter/data-plane@0.18.0

## 0.29.0

### Minor Changes

- 5557600: A subscription provider's Terms risk notice can be dismissed

  The Terms risk notice on each subscription provider's card now has a `×`. Dismissing it records the acknowledgment on the server for that provider, so the notice stays gone on every browser and device, and the card shows nothing in its place; the add-provider dialog still states each plan's terms risk. Each provider is dismissed separately, and a provider whose kind is changed away from subscription and back shows the notice again. Notices about conditions that end once fixed (Reconnect needed, Unverified, Couldn't load, failures) still have no dismiss. New: `POST /api/providers/:id/terms-risk/acknowledge` (owner-scoped; 422 for a provider that is not a subscription) and `termsRiskAcknowledgedAt` on the provider view. Migration 0047 adds the nullable `provider.terms_risk_acknowledged_at` column; every existing provider starts unacknowledged.

### Patch Changes

- Updated dependencies [5557600]
  - @polyrouter/shared@0.24.0

## 0.28.0

### Minor Changes

- 079902c: Kimi Code and Z.ai offer the identity-imitation switch when you connect them

  The coding-plan detail in Add provider → Subscription now shows the identity-imitation switch for a plan that declares a client identity (Kimi Code and Z.ai GLM Coding Plan), off by default and behind the same confirmation as Edit. Connect sends the choice, so the new provider starts with the switch as you set it and its first Test already uses it; the switch stays available in Edit. `POST /api/providers/key-presets/connect` accepts an optional boolean `imitateClientIdentity`, exactly as the OAuth sign-in start does: absent means off, `null` is refused with 400, and `true` for a plan that declares no identity (OpenCode Go, MiniMax M Plan) is refused with 422 and writes nothing. The key-preset list gains `clientIdentityLabel`, the declared client's display name, for the confirmation. No migration and no new configuration.

- c242e54: Subscription cards graph each plan's usage, read about every 15 minutes

  Every subscription plan with a usage endpoint is now read on a schedule, about every 15 minutes, by one instance at a time, so a card shows usage without any traffic. Claude Pro / Max and ChatGPT Plus / Pro gain usage endpoints (`https://api.anthropic.com/api/oauth/usage` and `https://chatgpt.com/backend-api/wham/usage`, read with polyrouter's own User-Agent; only the numbers are kept) and a Refresh usage button, and every usage endpoint now ships enabled, with the live runbook as optional QA. A scheduled read and Refresh usage share the 5-minute cooldown. Each tick records one sample per window in a new owner-scoped table, `plan_usage_sample`, kept 35 days, and under the usage line each window gets a 0–100% chart over its span with the reset marked; a window with no reading shows an empty track labelled "no reading yet", never 0%. Edit gains "Check plan usage on a schedule" (on by default) to stop the unattended reads for one provider. New: `GET /api/providers/:id/plan-usage/history`, and `checkPlanUsage` on the provider view and `PATCH /api/providers/:id`. Migration 0046 adds the table and the `provider.check_plan_usage` column (default true); usage stays display data only.

### Patch Changes

- Updated dependencies [c242e54]
  - @polyrouter/shared@0.23.0
  - @polyrouter/data-plane@0.17.0

## 0.27.0

### Minor Changes

- 5600241: Add provider → Subscription lists every plan in one list with a detail pane, and the four coding-plan presets are listed and connectable on every install

  **Visual change.** Choosing the Subscription kind for a new provider widens the dialog to an 800px picker: every plan on the left — Claude Pro / Max and ChatGPT Plus / Pro under "Sign in with your account", OpenCode Go, MiniMax M Plan, Kimi Code and Z.ai GLM Coding Plan under "Coding-plan API key", each with its terms-risk level in words — and the chosen plan's detail on the right. A coding plan's detail holds its terms-risk notice and link, a region choice showing the pinned host (the first region is preselected), an optional name, the write-only key with its hint, Z.ai's acknowledgement, and a note when the plan offers identity imitation. A sign-in plan's detail holds the flat-plan caution and an optional name, and **Sign in** runs the existing sign-in steps inside the pane, so choosing Claude or ChatGPT in the list no longer starts the sign-in by itself. "Change kind" and "Other subscription (paste a credential)" leave the picker and discard a pasted key. Below a 660px dialog width (the phone sheet) the list and the detail are two steps.

  **The coding-plan presets ship enabled.** Every region of the four presets (seven in all, the China hosts included) is now offered: before, each stayed hidden until a live check with a real key passed, so no coding plan appeared on any install. These presets have not had a live run yet: their endpoints follow each provider's documentation, and if a pinned detail is wrong (a listing path, a token-cap field, a China host), Test or Sync models reports a typed provider error — nothing is ever sent to a host other than the pinned one. The `scripts/verify-*-key.md` runbooks remain as optional QA, and a region found broken is withdrawn in a release while rows already connected from it keep working. Plan usage endpoints (Refresh usage) stay off until their own check passes.

  `GET /api/providers/key-presets/available` now lists all four presets, and each entry gains `declaresIdentity` (a boolean: whether the plan offers the identity-imitation switch). Connecting is unchanged: the pinned endpoints, the encrypted key, the server-enforced Z.ai acknowledgement and the identity switch (off by default) all work as before. No migration and no new configuration.

## 0.26.1

### Patch Changes

- bceda82: Tool schemas whose standard keywords are `null` (for example Warp's `"required": null` on its `finish` and `transfer_control_to_user` tools) are now repaired on the way into the router, so strict OpenAI-compatible providers no longer reject the whole request with HTTP 400. A null-valued standard JSON Schema keyword is removed, only where a subschema can appear, so instance data such as `const`, `default`, `examples` and `enum` and property names such as a property called `required` are left alone. Your client's request body is never modified, and a schema with nothing to remove is passed through unchanged. One routing edge case: when every tool's top-level schema consisted only of null keywords (for example `{"required": null}`), the structural router's tool-schema signal (`toolSchemaDemand`) is now false instead of true, so its `schema` sub-score drops from 1 to 0 unless a structured-output format is declared, and that request can land in a different Layer 1 band.
- Updated dependencies [bceda82]
  - @polyrouter/data-plane@0.16.1

## 0.26.0

### Minor Changes

- 4572a60: Connect OpenCode Go, MiniMax M Plan, Kimi Code and Z.ai GLM Coding Plan with an API key

  Four coding plans now have presets on **Add provider** → **Subscription**: pick the plan, a region where
  there are several, paste the plan key, and Connect. The endpoint and protocol are pinned by the preset, so
  there is no URL to type. Each card states that plan's terms risk in words with a link to its terms, and
  Z.ai (whose terms forbid proxy use) needs an explicit acknowledgement. A key that does not look like the
  plan's key shows a caution that it may be a pay-as-you-go key, but never blocks. Edit shows the pinned
  endpoint read-only and lets you rename the provider or rotate its key. Kimi Code and Z.ai also declare an
  optional "Claude Code" identity behind the existing identity-imitation switch, off by default.

  **A region is offered only after its live verification passes**, so no card is offered until a region passes its live
  verification, i.e. until each runbook has been run with a real key. "Other subscription" is unchanged.

  Adds a database migration (one nullable column on the provider row, no backfill).

- 89ddc64: Subscription provider cards show how much of the plan is used, in one neutral line, with a Refresh usage button for key plans

  **New on the Providers page.**

  - **The usage line.** A subscription card shows each window's used percent and its reset time
    (`5h 62% · resets 14:10 UTC · weekly 31% · resets Nov 9, 18:00 UTC · as of 13:02 UTC`). The
    `as of` time is that of the oldest figure shown. A figure the provider did not send reads
    `unknown`, never `0%`, and a window past its reset reads `reset · awaiting new data`. When a plan
    is billing extra usage (Claude usage credits, ChatGPT credits, the OpenCode Go balance) the line
    leads with a phrase saying so. It states nothing about health, and it is hidden while the card
    shows a plan pause or a reconnect notice.
  - **Where it comes from.** Claude, ChatGPT and OpenCode Go usage is read from the replies
    polyrouter already receives, with no extra call to the provider. A provider that sends nothing
    shows no line. Each model bucket ChatGPT reports sits under a "model limits" disclosure.
  - **Refresh usage.** MiniMax M Plan, Kimi Code and Z.ai GLM Coding Plan (and OpenCode Go) cards
    get a **Refresh usage** button that reads the plan's own usage endpoint once, with polyrouter's
    own User-Agent and no model call. It runs at most once every five minutes per provider across
    all instances, says when it is next available, and reports a failure beside the button without
    changing the line. Every usage endpoint ships off until its live verification passes, so no
    card offers the button until a region passes.
  - **The view and the endpoint.** The provider view gains `planUsage` (windows with their own
    observation times, and the billing state) and `planUsageRefresh` (`{ availableAt }`), and there
    is one new endpoint, `POST /api/providers/:id/plan-usage/refresh`, scoped to the owner and
    silent about health. Re-sending a key or reconnecting a provider discards its usage snapshot.

  Display only: usage raises no alert, changes no routing and is polled by nothing. No database
  migration.

- 7ca948f: Subscription presets may declare a client identity, sent only when you turn on a per-provider "identity imitation" switch

  A subscription preset can now declare the client identity its provider expects (extra request headers on
  model calls and, where it needs them, on the OAuth token endpoint). Nothing is sent by default: each
  provider has an **identity imitation** switch that is **off** until you turn it on, from the provider's
  edit dialog or at the identity step of the connect wizard. Turning it on shows a warning and asks you to
  confirm, because presenting your traffic as another client likely violates the provider's terms. The
  switch is available in any deployment mode, a calling agent's own headers are never forwarded, and
  polyrouter's honest `User-Agent: polyrouter/<version>` stays unless the declared identity replaces it.

  **Claude and ChatGPT are unchanged.** Their presets declare no identity, so the switch is not offered and
  their traffic is exactly what it was.

  Adds a database migration (one column on the provider row, default off).

- 8331361: A coding plan that runs out of allowance pauses its provider instead of tripping the breaker

  For the Z.ai, MiniMax M Plan and Kimi Code key presets (their international hosts, plus Kimi Code's China host), polyrouter now reads the provider's own
  quota, risk-control, inactive-plan and entitlement errors and acts on them. An exhausted plan, a throttled account
  or an inactive key pauses that provider until the reset time the provider stated (or a default, between 1 minute
  and 7 days), chains skip it without contacting it and fall back, and the pause is shared through Redis so every
  instance agrees. These failures no longer count toward the circuit breaker, so a plan that is simply out of
  allowance no longer raises `provider_down`.

  **Client-visible change:** a recognised plan exhaustion now answers with the code `plan_quota_exhausted`, and a
  risk-control throttle with `plan_risk_control`, where both used to be `rate_limited`. The HTTP status is still
  429, so clients that branch on the status are unaffected. An inactive plan answers 502 `plan_inactive`, and a plan
  that does not include the model 403 `plan_entitlement`.

  The provider's card shows one amber line with the reason and the time, and a **Resume now** button that lifts the
  pause (a risk-control pause asks first, because sending again early may make the provider restrict the account).
  The Request inspector's route trace marks a skipped member as plan paused. OpenCode Go and the Z.ai and MiniMax China hosts keep the generic error mapping until a real exhaustion response is captured. No database migration.

### Patch Changes

- bcdd3ad: polyrouter now identifies itself as `User-Agent: polyrouter/<version>` on every upstream call, instead of the HTTP library's default

  Every request polyrouter makes itself carries exactly one `User-Agent`, `polyrouter/<release version>`:
  chat (buffered and streaming), model listing, test-connection, model sync and batch calls to your
  providers, the OAuth token-endpoint calls (exchange, refresh and the scheduled sweep), the pricing
  catalog refresh and Apprise delivery. A calling agent's own `User-Agent` is never forwarded, and the
  value is not configurable.

  **Upgrade note for existing Claude and ChatGPT OAuth connections.** From this release their traffic
  announces `polyrouter/<version>` instead of the HTTP library's name. An upstream could single that
  out; if one rejects it, the rejection shows as the provider error on the connection's card.

  No API, routing behavior or stored data changed.

- Updated dependencies [bcdd3ad]
- Updated dependencies [4572a60]
- Updated dependencies [89ddc64]
- Updated dependencies [7ca948f]
- Updated dependencies [8331361]
  - @polyrouter/shared@0.22.0
  - @polyrouter/data-plane@0.16.0

## 0.25.1

### Patch Changes

- 90d8a93: A batch's budget reservation is now keyed on the job's recorded submission instant, the same instant its release and the scheduler's reconciliation use. A batch submitted at a period boundary, or under app/database clock skew, can no longer reserve in one period and release from the other.

## 0.25.0

### Minor Changes

- 99f66cd: Retired models are removed automatically

  **Upgrade note:** on the first sync after upgrading (a manual Sync, or the next daily
  catalog refresh), every model already marked "no longer offered" that no tier chain or
  rule uses is deleted. A deleted `custom` or `local` model also loses any price you typed
  in for it, and a stale `:batch` twin takes its base model's batch rate with it. If a
  model comes back, the next sync re-creates it as a new row. Turn this off per provider
  with **Remove retired models automatically** in the provider's edit dialog.

  A sync used to flag a model the provider stopped listing and leave it until you removed
  it by hand. Now, when a successful listing sync finds a model that has stayed unlisted
  for seven days, it deletes the model, unless a tier chain or a `model:` rule still uses
  it. Referenced models are never deleted and stay flagged, so routing never changes under
  you. A listing that is empty, truncated, from a replaced credential, or aborted prunes
  nothing, and request history and recorded cost are untouched.

  - A new per-provider switch, `autoPruneUnlisted` (on by default, including for existing
    providers), is accepted on provider create and update and shown in the edit dialog.
  - A sync result carries `pruned`, and the Sync toast says how many retired models were
    removed; the daily refresh logs the total.
  - Saving a tier chain or a rule that names a model now locks that model's row first, so
    a save and a prune can never interleave: one wins, and a save that loses is rejected as
    naming an unknown model.
  - One migration adds `provider.auto_prune_unlisted`.

- 0c2301b: The Routing page is organized around the order the proxy runs

  The Routing page is now two tabs. **Tiers & headers**, where a visit lands, holds the
  tier chains and the header rules. **Auto routing** is full width and replaces the
  rail's Auto / Tuning / Rules sections with a numbered pipeline in proxy order:
  Classify (L1), Workload claim, Confident band, Semantic (L2), Cascade (L3), and
  Default. Each stage shows its layer switch where it has one, how many requests it
  routed, and a one-line setup summary. Its details hold the content of the old Auto
  performance, self-calibration, and semantic learning cards, with all of their
  controls. A focal summary sets the cascade savings estimate, labelled as covering
  the residual cascade only, beside a bar of per-stage exits.

  A **Targets matrix** replaces the Band targets and Workload targets cards and the
  per-workload class picker. It shows every band and workload target at once: one row
  for any request and one per workload class, with Claim, Strong, Cheap, and Detected
  columns. Inherited and claimed cells say so in text.

  The measured figures now have designed loading, failure, and zero-traffic states,
  and a failed load can be retried. Configuration controls never wait on the
  aggregation, and the layer switches no longer read as off while the layer view is
  still loading.

  `GET /api/analytics/auto` gains `exits`: disjoint per-stage counts of evaluated
  `auto` requests (`workload`, `structural`, `semantic`, `cascade`, `default`) that
  sum to `evaluated`. Every existing figure is unchanged. Routing behavior is
  unchanged, and there is no migration.

### Patch Changes

- 887f3e3: Requests no provider ran no longer book a cost

  A request that failed because every chain member was skipped by an open circuit
  (or was refused locally, or was rejected by the provider with an error response)
  was still recorded with an estimated cost: the router priced a guess at the prompt
  size. Budgets metered that guess, so a retry storm against a down provider could
  trip a `block` budget over spend that never happened.

  Such a request now records `$0`, keeps its token estimate and price snapshot, and is
  marked **not billed** in the Requests table and the inspector. Budgets and alerts
  meter it as zero and no longer raise their "estimated" caveat from it, and the Costs
  request mix counts it separately instead of as a free request. A request the provider
  may have run (a timeout, a dropped connection, a stream that failed after its first
  token, a client cancel) is recorded exactly as before.

  Existing rows are not rewritten, so a budget period that already holds this spend
  clears at its normal reset.

  The inspector's unit prices also no longer print floating-point artifacts such as
  `$0.09999999999999999 / 1M`.

- Updated dependencies [99f66cd]
- Updated dependencies [0c2301b]
- Updated dependencies [887f3e3]
  - @polyrouter/shared@0.21.0
  - @polyrouter/data-plane@0.15.1

## 0.24.0

### Minor Changes

- cf37825: Show recorded progress for each budget in Limits, with a cumulative UTC-period graph,
  remaining allowance or overage, pending batch ceilings, and cost provenance. Add the
  session-scoped, read-only budget progress API and refresh cards safely across account,
  configuration, navigation, and period changes.

### Patch Changes

- Updated dependencies [cf37825]
  - @polyrouter/shared@0.20.0

## 0.23.0

### Minor Changes

- c1dab9c: Streams survive CDNs and reverse proxies; the live row follows a cascade escalation

  Behind Cloudflare (which drops a connection its origin leaves silent for ~100s),
  long streaming requests were being cut off at about two minutes and recorded as
  "Cancelled": polyrouter sent nothing until the served model's first token, and
  nothing while a model was thinking. The dashboard also kept showing the cascade's
  cheap model as "Running" after it had escalated, which looked like a model swap.

  - **Keepalives on silent streams.** After ~15s with nothing sent
    (`PROXY_STREAM_HEARTBEAT_MS`), a streaming response gets a keepalive — an SSE
    comment for OpenAI clients, Anthropic's own `event: ping` for `/v1/messages`
    clients. Keepalives are never model output and never counted in tokens or cost,
    and they are skipped (never queued) when a client is slow to read.
  - **Early response start before a slow first token.** If no first token has
    arrived after ~20s (`PROXY_STREAM_EARLY_COMMIT_MS`), polyrouter sends `200` and
    the SSE headers early and keeps the connection alive. Fallbacks and cascade
    escalation still run exactly as before until the first token — models are still
    never swapped mid-response. A request that then fails gets its error **inside the
    stream** (same error type and message) instead of as an HTTP status; set
    `PROXY_STREAM_EARLY_COMMIT_MS=0` to keep status codes for those late failures.
  - Streams now send `X-Accel-Buffering: no`, so nginx-style proxy buffering can't
    hold events back.
  - A client disconnect or shutdown while waiting for a first token now ends the
    response immediately instead of waiting on the upstream.
  - **The Requests page follows escalation.** When a cascade escalates, the running
    row switches to the strong model and provider right away (a new
    `inflight.updated` dashboard event), instead of only when the request finishes.

### Patch Changes

- Updated dependencies [c1dab9c]
  - @polyrouter/data-plane@0.15.0

## 0.22.0

### Minor Changes

- 3f71992: Subscription models come from the provider — a retired model can't break Test again

  OpenAI retired `gpt-5.4-mini` on 2026-09-22. polyrouter's ChatGPT preset had that id
  built in as the model its Test called, so every Test of a correctly signed-in ChatGPT
  provider failed with "invalid request to provider" — and its built-in model list could
  never learn about GPT-6.

  - **No preset names a model any more.** The ChatGPT preset now lists the backend's own
    model catalog (the endpoint the Codex CLI reads — verified live with only polyrouter's
    three identity headers), and for Claude and ChatGPT alike **Test is the model listing**:
    it names no model, so a retirement can't fail it. A revoked sign-in still reports
    `auth`, and a changed catalog format now fails Test visibly instead of "ok, 0 models".
  - **Retired models are flagged, never silently kept or deleted.** When a provider's
    listing stops offering a model polyrouter synced, the model is marked "no longer
    offered" (with the date first noticed) on the Providers page, in the model picker, and
    on every tier entry and rule that routes to it. Routing is unchanged — it still sends
    there and a rejection walks your chain. A listing that is empty, cut short, or made
    with a credential or endpoint that has since changed flags nothing. Applies to every
    provider whose models you Sync.
  - **Remove an unlisted model** from its provider card; the confirmation says how many
    tier entries will be dropped and how many rules will lose their target. A model the
    provider still lists can't be removed (`DELETE /api/models/:id` → 409).
  - **Every provider's model list refreshes itself about once a day** — API-key, custom,
    local, and subscription providers alike (a provider with no credential, or waiting to
    be reconnected, is skipped). It is a budgeted, round-robin background job on its own
    queue that only lists models (no chat, no Test), records nothing on the provider's
    status, cancels a listing that runs past its deadline, and retries a failure after
    about an hour. Sync models still refreshes on demand.
  - Fixed: a model's provider-listed context window and vision claim were only written on
    its first sync; they are now rewritten on every sync, as documented.

### Patch Changes

- Updated dependencies [3f71992]
  - @polyrouter/shared@0.19.0
  - @polyrouter/data-plane@0.14.0

## 0.21.0

### Minor Changes

- b86ba03: Show provider health without a Test, keep sign-ins renewed, and reconnect in place

  A provider card only showed a failure after someone clicked **Test**: live traffic
  that was being rejected tripped the breaker and fired `provider_down`, but never
  touched the card. OAuth sign-ins renewed only when a request happened to arrive
  within five minutes of expiry, so a ChatGPT token (240h) went unchecked for ten
  days. And a subscription whose token was rejected while its stored expiry still
  looked valid could not be reconnected at all — the Reconnect action was hidden
  unless the sign-in was already marked expired — so the only way out was delete and
  re-add, losing its models and routing.

  **Added — provider health from live traffic.** Each provider now keeps two records:
  its last deliberate **check** (Test, a Sync that listed models, a credential-refresh
  failure, a reconnect or credential/endpoint edit) and what **live traffic** observed
  (failing when its shared circuit breaker opens, healthy when a served request
  recovers it). The card shows whichever was recorded last, with the reason and how
  long ago — e.g. "authentication failed · seen in live traffic 12m ago". Stale
  observations can never overwrite newer ones: every write is guarded by the
  credential and endpoint it was made against, and traffic writes are ordered by a
  sequence the breaker issues. Writes happen only on a transition, off the request
  path; a request that changes nothing costs nothing.

  **Added — background OAuth renewal.** A sweep every 15 minutes renews sign-ins near
  expiry and re-verifies each grant about once a day, so a revoked sign-in turns into
  "reconnect" without waiting for traffic. It calls only each provider's token
  endpoint — never a model API — and budgets the daily checks per sweep, so a first
  deploy spreads them out. A live **401** triggers one background renewal (at most
  once per 10 minutes per credential); **Test** does the same inline and re-probes
  once, so it either repairs a rejected token or reports reconnect.

  **Changed — Reconnect is always available** on every OAuth card and in the Edit
  dialog, renews the provider in place (models and routing kept), and runs one Test
  afterwards. The card's contradictory "Last action failed" beside "Connected" is
  replaced by one status line, with the token lifetime on its own neutral line.

  **Fixed — a revoked sign-in was never durably recorded.** The refresh path wrote
  "reauthorize required" inside a transaction it then rolled back, so every request
  re-tried the dead grant. **Fixed — a bundled-preset Sync (ChatGPT) marked a provider
  healthy without contacting it.** **Fixed — requests still in flight with a dead
  credential could reopen a just-reconnected provider's circuit breaker**; breaker
  generations are no longer reused after a reset or an idle expiry.

  Upgrade note: one additive migration; the first sweep after upgrading spreads its
  liveness checks over several ticks.

### Patch Changes

- Updated dependencies [b86ba03]
  - @polyrouter/data-plane@0.13.0
  - @polyrouter/shared@0.18.0

## 0.20.0

### Minor Changes

- 634454c: Describe model capabilities honestly, and let them order a chain

  `GET /v1/models` advertised `supports_tools: false`, `supports_vision: false`, and
  `supports_reasoning: false` for **every model**, and never emitted
  `context_window`. The columns it read had no writer anywhere in the codebase, so
  every read returned the column default as though it were an answer. The same dead
  columns made `GET /api/models?supportsTools=true` return an empty list for every
  tenant.

  **Changed — the capability flags are corrected, not extended.** Each flag is now
  `true`, `false`, or **absent**, where absent means no source has stated it. A
  rendered `false` asserts that a model is known to lack a capability, which is a
  different and stronger claim than having no information. Clients reading the
  previous universally-`false` value will see flags appear, disappear, and turn
  true. The catalog's capability flags became nullable to make this expressible, and
  the bundled catalog was re-derived so an existing instance picks up the correction
  on boot.

  **Changed — the model row no longer carries capability columns.** `context_window`
  and the three `supports_*` columns were dropped from `model`; capability resolves
  from the global pricing catalog, which is where the archived provider contracts
  always placed it. Reverting an image past this release requires re-adding those
  four columns first; they only ever held their defaults, so nothing is lost.

  **Added — `context_window` and `capabilities_estimated` on `/v1/models`.**
  Capability resolves through a ladder — the exact catalog key, then the aggregator
  native-family row, then the provider's own claim — and anything resolved below the
  exact key is marked as an estimate.

  **Added — provider-listed capability claims.** `sync-models` now captures what an
  aggregator's own `/models` response states about its models, under the same
  freshness and endpoint-change rules the listed price already follows. It is
  display-grade evidence, never catalog truth and never routing evidence.

  **Added — capability-aware chain ordering.** A chain member the catalog states
  cannot serve a request (an image to a model known to accept none, tools to a model
  known to support none) is deferred to the end of the walk rather than dropped.
  Unknown never defers, a client-named model is never reordered, and where a request
  demands no capability the plan is byte-identical to the previous output-cap plan.

## 0.19.0

### Minor Changes

- 7288daa: `GET /v1/models` now describes what it advertises, and answers the Anthropic SDK in its own shape.

  Every entry gains the `created` field the OpenAI schema requires. Real model ids additionally carry their context window, tool / vision / reasoning support, and effective price — resolved through the same shared resolver the dashboard and the cost path use, and marked when the figure is an estimate. `auto` and tier keys deliberately carry none of it: a virtual id names a set of models, and no single window or price describes one. Unknown values are absent rather than null.

  `anthropic.models.list()` hits the same `GET /v1/models` URL as the OpenAI SDK, so the caller's envelope is now chosen by the `anthropic-version` header — never by the credential header, which either SDK may use. A caller sending no such header gets the OpenAI shape exactly as before.

  Adds `GET /v1/models/{id}`, serving every id the listing advertises — including ids containing `:` and `/`, in either spelling. An id the listing hides is a 404 in the caller's own error envelope.

## 0.18.0

### Minor Changes

- 78196ed: Request surfaces now say which agent a request came from. The requests listing
  gains an owner-scoped `agentId` filter, the table groups consecutive rows by
  agent, and the Overview page names the agents accruing the range's traffic with
  a click-through to their filtered rows. The breakdown endpoint gains a
  `requests` ranking metric, without which a volume view inherits a spend ranking
  and truncates out its highest-volume, lowest-cost agents.
- 7b4047a: The Auto-performance view now shows, per agent, the edge-zone evidence the
  threshold calibrator actually consumes — computed from the calibrator's own
  predicates so the instrument cannot drift from what it measures. Each edge
  reports both epoch views, its failure rate against the decision rate, and the
  count of decided rows sitting between the zones, so a pair of zeros is
  interpretable rather than alarming.
- 0539673: Threshold calibration now works per agent, under the identical standard.

  Calibration was tenant-wide: one `high`/`low` pair, calibrated from every
  agent's rows pooled together, so the agent contributing most of the traffic set
  the thresholds every other agent inherited. On a measured instance one agent
  carried 84.6% of the decided ambiguous band. The structural layer already
  reasons per agent — the size feature is a delta from that agent's own baseline —
  so the scorer was per-agent and only the thresholds it was compared against
  were not.

  Each agent can now earn its own pair from its own evidence. The standard does
  not change, only the scope it is applied at: same evidence floor, statistic,
  step, drift cap, minimum gap, hysteresis, cooldown and contraction-only rule.
  An agent that has not earned a pair inherits its tenant's, which is a correct
  outcome rather than a failure to act, and most agents on most instances will
  stay there.

  Resolution runs instance defaults → tenant pair → agent pair, degrading to the
  level above at each hop and never skipping one. Drift is bounded twice, from
  the tenant anchor and globally from the instance defaults, so the two levels
  cannot compound. There is no new hot-path read: the pair rides the projection
  the agent-key guard already performs.

  The Routing page lists every agent with its pair, anchor and evidence, names
  the inheriting ones as inheriting rather than uncalibrated, offers a per-agent
  revert, and discloses a tenant pair that is no longer informed by the traffic
  it governs. The tenant's calibration toggle remains the single consent
  boundary — there is no per-agent enable.

- d896201: A router-chosen HTTP 400 now falls back instead of abandoning the chain, and the
  provider's own error classification is recorded so a withheld message is still
  diagnosable. The transport byte bound gains its own error kind so its no-fallback
  guarantee no longer depends on `bad_request`'s routing.

### Patch Changes

- 7b4047a: Four ways the calibration-evidence view told an operator something false: the
  tenant total the calibrator actually evaluates was computed but never rendered,
  a NULL-score row vanished from every count, a tenant that never had a threshold
  event was told its evidence was reset by one, and a halted calibrator reported
  healthy evidence. The agent list is now bounded with the total still taken over
  every agent, and a failure rate renders at a precision that cannot display its
  own decision bound when the bound was not met.
- af3db60: Fix a threshold-calibration rail that could permanently freeze a tenant's
  calibrator. The minimum gap (0.1) equals twice the edge width (2 x 0.05), so a
  calibrated pair landing on exactly the minimum gap passed the writer's gap check
  and was then inerted by the halt rule — leaving the tenant with a pair no move
  could widen and no hygiene pass would retire. Admission and the hot-path
  re-validation now share one predicate requiring both bounds, so such a pair can
  no longer be written, and any already stored is read as inert: routing falls back
  to the instance defaults, calibration resumes, and the next run rebases the row.
  No migration, and no change to any threshold constant.
- Updated dependencies [78196ed]
- Updated dependencies [7b4047a]
- Updated dependencies [0539673]
- Updated dependencies [d896201]
- Updated dependencies [7b4047a]
  - @polyrouter/shared@0.17.0
  - @polyrouter/data-plane@0.12.0

## 0.17.1

### Patch Changes

- 3350c29: Only offer the batch reservation for models the provider will actually batch — and align
  the chain rows into columns.

  **The control appeared where it could not work.** Batch capability was derived per
  _provider_: "does this provider have a batch API", inherited by every model on it. That is
  right for a native family, where the batch endpoint covers the account's models. It is
  wrong for an aggregator — OpenRouter prices batch as a per-model SKU that only a minority
  of its catalog carries — so the switch showed up on every priced OpenRouter model,
  inviting a reservation the provider would not honour. The write was accepted, because the
  provider seam passed; the refusal arrived later, at submission, or as a job discarded for
  having no computable ceiling.

  Capability now requires evidence for the MODEL on an aggregator family: the batch-priced
  sibling twin the catalog already records. On a native family the seam still decides, since
  batch there is not sold per model — deriving this from "a batch price resolved" instead
  would have reported every Anthropic model unbatchable, Anthropic publishing none. One
  shared rule answers the question for both the dashboard's flag and `PUT
/api/routing/tiers/:id/entries`, so the interface can never offer a reservation the API
  refuses. Reservations already stored are untouched and can still be undone.

  Also fixed: a capability filter on the model list (`supportsVision`, `supportsTools`)
  could exclude a model's batch twin from the response and, with it, the evidence that the
  model is batchable — reporting a capable model as incapable for a reason with nothing to
  do with batch.

  **The chain rows now read as a table.** The price was pushed right with an auto margin, so
  everything after it landed wherever that row's own trailing content began: a row with the
  reservation switch, a row without one, a row whose model id wrapped, and the primary row
  (which has no "Make primary") each placed their price, control and actions at a different
  position. The tier's chain is now one grid whose columns every row adopts, so the edges are
  shared and sized from the whole chain rather than row by row.

- Updated dependencies [3350c29]
  - @polyrouter/shared@0.16.1

## 0.17.0

### Minor Changes

- 80887ba: Tell the reader what reserving an entry for batch actually costs.

  The batch reservation control said what it did and nothing about the consequences.
  It now carries help text — announced with the switch, revealed on hover or keyboard
  focus, and simply always visible on narrow screens — stating three things: the entry
  is held for batch work, results can take up to 24 hours and arrive only when the whole
  batch finishes with nothing streaming, and **that model's batch rate beside its
  synchronous one**.

  The rate is the model's own resolved batch price, never a claim about batch pricing in
  general. A model whose batch rate cannot be resolved says so rather than implying the
  synchronous price or a discount. Models gain a `batchEffectivePrice` for this, resolved
  from the catalog rows the model list already loads, so it costs no extra query.

  The 24-hour figure now has a single definition that the adapters and the interface both
  read, so they cannot drift apart.

- 80887ba: Reserve a routing-chain entry for batch work, and stop offering batch to flat-rate subscriptions.

  A tier entry now carries a **mode**. Leave it alone and nothing changes. Set it to
  **batch only** and that entry is held for bulk work: a synchronous walk skips it,
  and a batch submission claims it. One chain can therefore serve cheap interactive
  traffic and hold an expensive model for overnight runs:

  ```
  [0] gpt-4o-mini   any          sync uses mini
  [1] gpt-4o        batch only   batch uses gpt-4o
  ```

  The Routing page gets a per-entry switch, shown wherever the provider can actually
  run a batch — and always where an entry is already reserved, so a reservation can
  be undone even if that provider has since changed. For OpenRouter, the `:batch`
  twins you can see priced on the Providers page now appear in the model picker as a
  shortcut that reserves the model they price; the twin id itself is still never a
  routing target.

  **A batch resolves to exactly one candidate and is never re-pointed.** It takes the
  lowest-position reserved entry, or position 0 when nothing is reserved. If that
  candidate's provider cannot run a batch the submission is refused rather than
  quietly moved to a later member — a different member can be a different provider at
  a different price, and that is not a choice a router should make for you.

  **Fixed:** a batch naming a **Claude Pro / Max** subscription provider was accepted
  and then rejected upstream, _after_ a budget reservation was taken — and because the
  poller releases nothing on failure, that reservation stayed held for the rest of its
  window while the job never finished. Batch is now refused up front for any
  subscription provider, decided by provider kind rather than by protocol, so it holds
  for every subscription preset. Jobs already accepted keep draining to completion,
  settling, and serving their results.

  Also fixed: batch resolution previously ignored a wholly-reserved tier's members and
  would have reported it as unconfigured.

### Patch Changes

- Updated dependencies [80887ba]
- Updated dependencies [80887ba]
  - @polyrouter/shared@0.16.0
  - @polyrouter/data-plane@0.11.0

## 0.16.0

### Minor Changes

- e8f0c66: Add batch inference: submit, track, read and cancel provider batch jobs.

  Batch is an execution **mode**, not a model. `POST /v1/batches` takes a JSONL body
  of ordinary chat/messages requests on the same agent key the sync endpoints use,
  routes the job like any other request, and hands it to the provider's own batch
  API. `GET /v1/batches/{id}` reports progress, `/results` streams the outcomes back
  as they are read from the provider, and `DELETE` cancels. Adapters ship for
  OpenRouter, Anthropic and OpenAI; a provider without one simply offers no batch
  seam rather than failing at submit time.

  **polyrouter stores no results.** They stay with the provider until its retention
  window ends and are streamed through on demand, so the batch surface keeps the
  same metadata-only guarantee as the request path.

  **A reservation is not a charge.** Submitting reserves a ceiling against the
  agent's budget so a batch cannot silently outspend it, and the reservation is
  released and replaced by real, snapshotted per-item cost as the job settles. The
  dashboard says which of the two a number is, everywhere it shows one. Settlement
  is durable and chunked: a restart mid-settlement resumes rather than
  double-charging, and a job whose submission was lost is recorded as costing
  nothing.

  Batch items are priced at the provider's batch rate — the `:batch` twins the
  previous release stopped routing to are now what a batch job is billed against —
  and recorded with an explicit price mode, so batch and sync spend are separable in
  analytics without recomputing anything.

  The dashboard gains a **Batches** page (status, progress, wall time, cost, and the
  provider's retention deadline, with Cancel behind the usual confirmation), a
  Mode filter on Requests, and a link from a request's inspector to the job it came
  from.

- e8f0c66: Detect aggregator model-id variants and stop routing to batch-priced ones.

  OpenRouter lists 69 of its 431 models as `:batch` twins — identical to the model
  they price except that they cost exactly half and can only be reached through the
  provider's asynchronous batch API. polyrouter synced them as ordinary routable
  models, so they appeared in the dashboard, in `GET /v1/models`, and as routing
  targets — and, being the cheapest-looking row for every model that has one, they
  attracted exactly the choices that would fail at request time.

  Variants are now detected at sync (a bundled token allowlist, applied only to
  aggregator providers, never by id shape) and batch-only models are excluded from
  routing: they are shown as the batch rate of the model they price, dropped from
  `GET /v1/models` and from routing target pickers, refused at config-write time,
  and excluded from a tier chain before its primary is chosen — so a chain like
  `[twin, base]`, which previously worked only by spending a failed upstream
  attempt, now serves from `base` directly. Naming one explicitly returns a 400 that
  names the base model to use instead, rather than a misleading "model not found".

  Pricing is untouched: no effective price, catalog resolution, or recorded cost
  changes.

### Patch Changes

- Updated dependencies [e8f0c66]
- Updated dependencies [e8f0c66]
  - @polyrouter/shared@0.15.0
  - @polyrouter/data-plane@0.10.0

## 0.15.4

### Patch Changes

- 1ea0ad9: **An out-of-credit or permission-denied provider now falls back instead of failing the request.** A request routed to an OpenRouter model came back `bad_request · HTTP 402` with the provider's own words withheld, `$0.00` of attempt cost, and a fallback chain that was never walked — and the agent received an OpenAI-shaped `400 invalid_request_error`, the one class a well-behaved client will never retry. The cause was a single catch-all: `classifyResponse` named 400/401/404/408/409/413/422/429/5xx and mapped **every other 4xx** to `bad_request`, the only kind for which `shouldFallback` is false. So "I do not recognize this status" was answered with the most destructive value in the taxonomy — the chain abandoned, the breaker left closed so the next request hit the same dry account, and the body withheld as a validation echo, hiding the one string ("Insufficient credits…") that explained the outage.

  The 4xx map is now explicit end to end. **402** is `insufficient_funds`: fallback-eligible (another provider serves the identical request) and breaker-tripping (a dry account rejects everything until a human tops it up). **405/415** are provider misconfiguration; **410** is refined by body exactly as 404 already was; **451** is `policy_block`, the one deliberate walk _stop_ — another member might well serve a legally-denied request, which is precisely why the router must not try. Anything else 4xx is `upstream_rejected`: fallback-eligible and **strictly breaker-neutral**, so a response we could not classify can neither disable a provider nor erase its accumulated real failures.

  **401 and 403 no longer share a kind, which is the real fix for the breaker trip.** Every provider protocol polyrouter targets returns 401 for an invalid or revoked credential and 403 for a permission decision — an unsupported region, a model the key may not call, an org policy. Mapping 403 to `auth` read a _per-model_ denial as a _provider-wide credential failure_ and opened the breaker on a provider answering every other request; one moderation-flagged prompt could take a healthy provider offline for every agent on the instance. `auth` is now 401 only. A 403 is `permission` (or `content_policy` when its body carries a moderation marker, read from nested provider metadata as well as the outward type/code) — both fallback-eligible, neither tripping, so a missed marker costs a label rather than a provider.

  Streamed errors get the same taxonomy pre-commit, and the adapter's cross-field classification is now _carried_ to the router rather than re-derived from the outward type, so a credit, policy, or permission marker that appears only in the wire `code` no longer misroutes. The mid-stream commit boundary is untouched: after the first token the model stays committed and any failure terminates the stream. Provider error bodies for the new kinds are withheld under markers naming their own reason — the **kind** carries the diagnosis, and no status whose body semantics providers do not guarantee is trusted to be free of echoed prompt content.

- Updated dependencies [1ea0ad9]
  - @polyrouter/data-plane@0.9.2

## 0.15.3

### Patch Changes

- 0925190: **A semantic source that loses its boot build now recovers on its own.** v0.16.2 made a failed centroid build rare by giving the anchor phases their own budget; it did not make one recoverable. A phase that spent its budget set its source to null for the life of the process — Layer 2 (and, for the workload phase, research/writing detection) stayed dead until someone restarted the container, and the restart was a coin flip on the same contention that caused the failure. Boot is exactly when a host is most contended, so the one moment the build runs is the one moment it is most likely to lose.

  A phase that fails for a **retryable** cause — a spent budget, an embed timeout, an admission saturation — now arms three scheduled slots at +1m/+5m/+15m inside one latched generation. A **degenerate** result never retries: its inputs are fixed for the process's lifetime, so a repeat is near-certain and would bury the one error an operator must act on. That split is exhaustive over the embed-failure kinds and enforced at compile time, every validation path raises a typed error rather than a bare `Error`, and anything unclassified is treated as terminal — the safe direction.

  Because this runtime executes inference **synchronously on the event loop**, no admission rule can protect live traffic from a rebuild's occupancy; the only lever is whether it runs. So the first two slots start only when the model is embed-quiet and abandon — installing nothing partial — if traffic resumes, while **the last slot runs regardless**. That is what makes recovery a guarantee rather than a hope: eligibility for the quiet gate turns on arrival spacing, not load, so a lightly loaded instance with steady spacing would otherwise never qualify. The cost is bounded but not free: up to three phase executions per failed source, one of them unconditional.

  What recovery does **not** promise, stated rather than implied: no request ever awaits a rebuild and none fails because of one, but a dispatched native slice still delays whatever is behind it, and a rebuild taking admission on the shared gate can make a concurrent request skip Layer 2 — including a band classification refused during a workload rebuild. Each slot's outcome is distinguishable in the log (`closed-unrun`, `ran-abandoned`, `ran-failed`, succeeded), and an exhausted generation says so rather than leaving an operator to infer from silence whether anything is still being tried.

  No new environment key, no API field, no migration, and no change at all for an instance whose centroids build at boot.

- Updated dependencies [0925190]
  - @polyrouter/data-plane@0.9.1

## 0.15.2

### Patch Changes

- 9c5cef1: **Layer 2 no longer loses a boot to a busy host.** The bundled band anchors and the workload anchors — 210 embeds — were built through the seam bounded by `SEMANTIC_TIMEOUT_MS`, the rail whose whole purpose is that no _live request_ stalls on the embedder. No request waits on a boot embed, and per-anchor cost on ordinary self-host hardware sits in the same tens-of-milliseconds range as that 50ms rail, so the build was effectively a lottery every startup: the same image and config could come up with L2 ready one day and `semantic classifier UNAVAILABLE — … (embed exceeded 50ms bound)` the next, taking research/writing workload detection with it and staying dead until a restart that might not help.

  Boot-path embedding now runs on its own bound, and each anchor phase is bounded by a total wall-clock budget instead — because `onApplicationBootstrap` blocks `listen()`, a generous per-embed bound would trade a lost capability for a hung instance. A phase that runs out gives up, names the **budget** in its error (a host-speed fault, whose remedy is nothing like the bad-bundle one it used to be reported as), logs the elapsed time on success so an operator can see headroom before it becomes an outage, and lets the instance start; the band and workload phases keep their independent outcomes. `SEMANTIC_TIMEOUT_MS` is untouched in meaning and default — the point is that the two bounds have different jobs. The two seams share one admission gate, so `SEMANTIC_CONCURRENCY` keeps bounding in-flight native work across both rather than per-seam.

  **The dashboard stops sending you after a variable that was already right.** `GET /api/routing/auto-layers` adds `semanticEmbedderReady` beside the existing halves (additive; `semanticAvailable` and the `PUT` shape unchanged), splitting "no model bundle" from "bundle loaded, centroids failed" — states that were indistinguishable, so the L2 row and the Workload-targets row both said "no ready model; check `SEMANTIC_MODEL_PATH`" even when the model had loaded perfectly. With the embedder up, both now name the centroid build and the boot log, and never a half that is already satisfied.

## 0.15.1

### Patch Changes

- b315041: **Auto performance no longer 500s once the counterfactual basis has a real price.** `GET /api/analytics/auto` bound the `auto_high` basis's per-1M rates straight into `integer_column * $n`, and Postgres types an untyped parameter from the operator it meets — so it resolved each rate to `integer` and rejected the first fractional one (`22P02 invalid input syntax for type integer: "1.4"`), failing the whole request rather than the savings block. Any basis model whose input or output price is not a whole number of dollars per 1M tokens — i.e. essentially every catalog model — took the Auto-performance card down with it. The rates are now pinned to `double precision`, the same float arithmetic `computeCost` used to write the actual costs the counterfactual is subtracted from; integer-rate results are bit-identical to before. The savings e2e now prices its basis fractionally (1.4 / 4.4), which is what let this reach a release.

  Background jobs also report **why** they failed: a BullMQ `failed` handler logged only `err.message`, which for a wrapped `DrizzleQueryError` is the SQL — the actual reason (`ENOTFOUND`, a dropped connection, a SQLSTATE) sat unread in `cause`. All seven schedulers (budget eval, notify delivery, weekly summary, calibration, body purge, semantic learning, pricing refresh) now log the cause chain, clipped to one line.

## 0.15.0

### Minor Changes

- 21bc98a: **Semantic workloads (Epic W, W-3).** The flag-gated semantic module gains a second workload source: for a structural-`none` `auto` request it embeds ONCE (bounded by the existing semantic rails) and compares the vector to bundled, versioned per-class anchors; `research` / `writing` are recorded with `workload_source = 'semantic'` and a `semantic/<taxonomy>/<classifier>/<digest>` revision, and route through the existing `auto_workload` rules — only when the winning class leads every other by `SEMANTIC_WORKLOAD_MARGIN` (0.05) and clears `SEMANTIC_WORKLOAD_MIN_SIM` (0.20). Precedence: a structural class always wins; the semantic source never emits `code` / `vision` / `structured`; Layer 2 reuses the same vector (a request is never embedded twice; a failed stage embed skips Layer 2 for that request); every fault degrades to the unclaimed flow; the quad follows W-2's atomic commit. New auto-layers fields `semanticWorkloadAvailable` / `semanticWorkload` (rides the semantic preference); the Workload-targets card's `research` / `writing` rows go live exactly when that is effective and name the missing half otherwise; the mix footnote and README follow. No migration.
- f952107: **Workload targets (Epic W, W-2).** An `auto_workload` routing rule binds ONE workload class (`code` / `vision` / `structured`; `research` / `writing` reserved for the semantic source) to a `tier:` or `model:` target. An `auto` request whose Layer-1 workload verdict carries that class is CLAIMED before band targets, Layer 2, and the cascade — served by the target's chain with `decision_layer = workload`, the band verdict still recorded but never acted on. Unset / unresolvable / empty targets and `none` leave routing byte-identical; explicit models and the tier header still win; any stage fault degrades to the unclaimed flow. New `routing_rule.workload_class` column + CHECKs (migration 0027); rule CRUD validates the class/type pairing; `GET /api/analytics/auto` adds `workloadMix.classes[].routed` and the listing filter accepts `layer=workload`; the Routing page gains a **Workload targets** card and the Auto-performance card shows routed counts with a band-figure disclosure; the inspector marks routed rows.
- 955ef28: **Workload-scoped bands (Epic W, W-4).** Band rules (`auto_high` / `auto_low`) may now carry a `workload_class` as a SCOPE — that band target applies only to requests whose deciding workload class matches — and the proxy resolves a class's scoped pair before the generic pair for Layer-1 and Layer-2 band routing and for the cascade plan (cheap/strong resolved per band with the scope; each falls back to the generic rule independently; an existing scoped rule with an unusable target makes that band unroutable for the class — never a silent substitution). The Workload-target claim still precedes the bands. Routing reasons gain ` scope=<class>` (every cascade-constructed reason too); a cascade whose selected cheap leg was class-scoped contributes no learning evidence (its revision binds to the generic cheap chain); the Auto-performance savings basis is the generic strong target and `savings.basis.scoped` says when scoped rules exist. Migration `0028` (NOT VALID) replaces the W-2 pairing CHECK with the three-way scope CHECK; rule CRUD validates the scope shapes. The Band-targets card gains a per-workload bands block (class picker, STRONG/CHEAP rows, claim-first / unusable-claim notes, scope-isolated set/clear/cleanup).
- 78eefcb: `auto` requests now record a **workload** class (code / vision / structured / none — telemetry only): a pure structural classifier over the existing Layer-1 feature vector rides every L1 evaluation and lands four columns on parent request-log rows (`workload_class/score/source/revision`, migration 0026). Nothing routes on it yet. The inspector shows a workload chip, `GET /api/analytics/auto` gains `workloadMix` (per-class requests + reported-basis spend on both ledgers, with unpriced/coverage/revision disclosures), and the Auto-performance card gains a "Workload mix" block. New optional `ROUTING_WORKLOAD_THRESHOLDS` (`codeShare`, `codeMinChars`).

### Patch Changes

- Updated dependencies [21bc98a]
- Updated dependencies [f952107]
- Updated dependencies [955ef28]
- Updated dependencies [78eefcb]
  - @polyrouter/shared@0.14.0
  - @polyrouter/data-plane@0.9.0

## 0.14.0

### Minor Changes

- 9dd9226: Per-attempt fallback forensics, and a breaker probe that can actually recover a
  slow provider.

  A failed request's trail no longer collapses four different causes into one
  word. A chain member skipped because its provider's circuit breaker was open —
  never contacted at all — now records `skip@model` in the routing reason instead
  of impersonating an upstream `unavailable` failure, and `status=error` rows
  additionally persist structured per-attempt failure metadata (new
  `request_log.attempt_failures` jsonb, migration 0025): per walked member its
  mapped error kind, upstream HTTP status when one existed, a dispatched-vs-
  skipped flag, the cascade leg, and a recorder-set terminal marker — aggregated
  across BOTH cascade legs (previously the superseded cheap leg's failures were
  dropped entirely at escalation). Structure only: the shape has no free-text
  field, so the no-verbatim rule for superseded members stands. The metadata rides
  the request listing's safe view, and the inspector renders a structural
  "Fallback trail" — skips labeled "skipped — circuit open (provider not
  contacted)" — plus an honest ERROR-card note when the terminal member was a
  never-dispatched skip.

  The half-open breaker probe now runs with widened patience: its first-byte and
  idle bounds double (capped at the 1 h ceiling), the derived event/dispatcher
  bounds follow, and the probe's lease is granted, renewed, and TTL-protected at
  the widened duration — on the buffered path too, whose body bytes now feed lease
  renewal. A provider tripped by workload-shaped timeouts (heavy prompts on slow
  models) can therefore pass its recovery probe on the same workload and close the
  breaker, instead of being re-tripped indefinitely; a genuinely hung provider
  still times out typed at the widened bound and re-opens.

### Patch Changes

- Updated dependencies [9dd9226]
  - @polyrouter/shared@0.13.0
  - @polyrouter/data-plane@0.8.0

## 0.13.1

### Patch Changes

- 7151caa: One healthcheck contract across both image variants, and an honest L2 hint.

  Both Docker image variants (baseline and `-semantic`) now declare the identical
  exec-form Node health probe: it targets `/api/health` on the configured `PORT`
  (default 3001) and needs no `wget`/`curl`, so changing `PORT` no longer requires
  a healthcheck override, and the documented Node probe form runs unchanged on
  both variants — overrides that shell out to base-image utilities remain outside
  the contract (the baseline's former BusyBox-`wget` probe had no binary to run
  on the `-semantic` image's Debian-slim base).

  `GET /api/routing/auto-layers` additionally reports the semantic capability's
  two halves — `semanticFlagEnabled` (`semantic ∈ ROUTING_AUTO_LAYERS`) and
  `semanticClassifierReady` (embedder + centroids) — with `semanticAvailable`
  preserved as their conjunction. The Routing page's unavailable-L2 hint now names
  exactly the missing half(s) instead of unconditionally saying "set
  `SEMANTIC_MODEL_PATH`" (which was wrong on a `-semantic` image that only lacked
  the `ROUTING_AUTO_LAYERS` entry).

## 0.13.0

### Minor Changes

- 72329e3: Output-cap guardrails: on router-chosen routes (tiers, headers, rules, default, auto), polyrouter now plans each fallback chain against the models' known `max_output_tokens` (ingested from the LiteLLM catalog, refreshed daily). Members that cannot satisfy the request's `max_completion_tokens` are deferred behind members that can (recorded as `output_cap_deferred` in the routing reason — note this means capacity can outrank a subscription member's quota-first position across stages, never within one); when every member's known cap is insufficient, the chain is walked in configured order with each attempt clamped to its own cap (`output_cap_clamped`, honest `finish_reason: "length"` on truncation) instead of dying on a guaranteed provider 400. Explicitly-named models are never touched (provider parity), unknown caps never defer or clamp, a cap-lookup failure fails open, and the synthesized Anthropic `max_tokens` default is now capped to the dispatched model's known limit.

### Patch Changes

- Updated dependencies [72329e3]
  - @polyrouter/shared@0.12.0
  - @polyrouter/data-plane@0.7.0

## 0.12.1

### Patch Changes

- fb200c3: Fixed: the OpenClaw connection snippet — shown in Agents → New, returned by the agent-create
  API, and printed in the README — described a config file OpenClaw cannot read (TOML at
  `~/.openclaw/config.toml` with an `[llm]` table; OpenClaw's only config is JSON5 at
  `~/.openclaw/openclaw.json`). Following it failed silently. The snippet now emits the real
  format: a `models.providers` entry for the router with `api: "openai-completions"` and a
  single `auto` model, selected as the default via `agents.defaults.model`.

## 0.12.0

### Minor Changes

- 6257b25: The Costs breakdowns can now be ranked by tokens as well as spend, and every token figure
  counts the work you were actually billed for.

  The dashboard could tell you what each provider cost and nothing about how much work it
  did — there was no token figure per provider, model or agent anywhere. That hides the
  question a router exists to answer: a provider with a large share of tokens and a small
  share of spend is doing cheap work, and heavy spend against few tokens is the opposite. The
  three Costs panels now share a spend/tokens selector, and switching it **refetches** rather
  than re-sorting: the API returns a top-N, so re-ordering the rows already on screen would
  have shown "top by tokens" while silently dropping any provider that leads on tokens and
  trails on spend.

  **Two corrections to what "tokens" means, both of which move numbers you may be watching.**

  Token totals now sum **both cost ledgers**. An escalated cascade attempt consumes tokens the
  provider meters and bills, and spend has always counted them — the token figures did not, so
  they under-reported real usage on every request the cascade escalated.

  Token totals now also include **cached tokens**. `input_tokens` is recorded as _uncached_
  input, because the adapters subtract cached tokens out and record them separately; a figure
  built from input + output alone therefore omitted a cached workload's largest component
  while looking exact.

  Both changes flow through the summary, the timeseries and the breakdowns together, so no two
  token numbers in the product can mean different things. **The Overview's token headline will
  read higher** than it did for the same range — that is the fix, not a display change, and it
  is larger the more caching and cascade escalation your traffic does. The headline now shows
  a cached component beside its in/out split.

  Nothing that decides anything reads these figures: budget enforcement, alert thresholds and
  routing use their own spend-only paths and are untouched, as is every recorded cost and
  price snapshot. `GET /api/analytics/breakdown` gains an optional `metric` parameter
  (`spend` by default, so existing callers are unaffected) and returns the four token
  components plus an `estimatedTokens` figure disclosing how much of the total came from
  providers that did not report usage.

## 0.11.0

### Minor Changes

- 5ff4c44: Auto-performance now surfaces per-agent L1 signal quality. When a stable
  agent's structural score collapses to a near-constant (its modal two-decimal
  score bucket covers ≥ 50% of ≥ 50 ambiguous-band requests in range), the
  Auto-performance card names the agent, the score, and the share — with
  availability-aware guidance (pin a tier, or enable/configure L2 · Semantic,
  which evaluates exactly that ambiguous slice). Below the evidence floor no
  verdict is rendered, and a neutral coverage line discloses unassessed agents
  so insufficient evidence never reads as healthy. `GET /api/analytics/auto`
  gains the per-agent `signalQuality` block. Read-time aggregation only — no
  routing behavior, hot-path, or schema change.
- 6862e31: Notification emails are now branded HTML with a link back into the dashboard.
  Every message ships as `multipart/alternative`: a text-only client sees exactly
  the same wording as before, an HTML client sees a laid-out message carrying the
  event and a link to the relevant page (a provider alert opens Providers, budget
  alerts open Limits, and so on). Invite and password-reset emails share the same
  layout.

  The layout is deliberately asset-free — a text wordmark, no images, web fonts,
  or externally hosted anything — so it renders identically on an instance that
  isn't publicly reachable and triggers no remote fetches.

  **To get the links, set `APP_URL` to the address your users actually reach the
  dashboard at, then restart.** They appear only from a routable origin: with the
  default (`http://localhost:3001`) the link is omitted rather than sending a
  `127.0.0.1` URL that would be dead in a recipient's inbox — and setting `APP_URL`
  to a loopback value explicitly does the same, deliberately. A LAN or `.local`
  address works and is often the right one for a self-hosted instance. The value is
  read at boot, so a restart is required after changing it.

  Chat channels (Apprise) now carry a per-event severity, so a provider-down or
  budget-block notification is visually distinct from an informational summary at
  the target, with the page link on its own line.

### Patch Changes

- Updated dependencies [5ff4c44]
  - @polyrouter/shared@0.11.0

## 0.10.0

### Minor Changes

- 7965e88: Subscription usage is no longer counted as money spent.

  A request served by a Claude Pro/Max provider was priced at Anthropic's **API list rate** and
  recorded as ordinary cost — but that traffic is already paid for by a flat monthly fee, so its
  marginal cost is zero. Three things followed: the Costs page drew it as "paid", every spend
  figure overstated what you owed, and — the one that could actually bite — a `block` budget
  could refuse requests once that notional value crossed its threshold, with nothing in the UI
  saying so. (ChatGPT Plus/Pro traffic is usually unaffected, because `chatgpt.com` is not in the
  pricing catalog's host map and those requests record no cost at all.)

  Each ledger row now snapshots the **kind of provider that served it**, immutably, alongside its
  price snapshot. It is a snapshot rather than a join for the same reason cost is immutable: a
  provider can be deleted, and its kind can be changed, and neither should be able to reach back
  and reclassify what a request was months later.

  The recorded cost itself is unchanged — this changes what is _summed and labelled_, never what
  is _stored_. That matters, because the number is worth keeping: it is exactly what tells you
  whether a subscription is paying for itself.

  **Costs page.** The headline reports what you owe and says it excludes subscription; the
  subscription figure sits beside it as "served on subscription" — visible, so the previous
  combined total is still reconstructable, and simply absent when a range has none. The
  distribution bar gains a fourth segment for prepaid traffic, rendered as a second intensity of
  the existing accent so it still reads as one "paid" block subdivided rather than introducing a
  new colour. Every category now shows its count next to its percentage. The exclusion applies to
  the timeseries and to the model/provider/agent breakdowns too, not only the headline.

  **Budgets choose what they count.** A budget now carries a metering basis. **Existing budgets
  are migrated to `notional` and keep metering exactly what they metered before** — nothing
  changes under you. New budgets default to counting money spent. The reason for the choice
  rather than a blanket fix: metering notional value is a crude proxy for a flat-rate plan's
  finite capacity, but it is currently the only usage throttle polyrouter has, and quietly
  removing it would trade one bug for a subtler one. The Limits form makes the choice explicit,
  and budget alerts now state which basis they metered.

  Rows recorded before this release cannot be honestly classified — inferring their billing kind
  from today's providers is the exact rewrite this snapshot exists to prevent — so they keep
  counting toward spend and are reported as their own unclassified component rather than being
  presented as known cash. Expect a visible step in historical figures at the upgrade boundary;
  it ages out of the range naturally.

### Patch Changes

- Updated dependencies [7965e88]
  - @polyrouter/shared@0.10.0

## 0.9.1

### Patch Changes

- c0bd7f7: The `CALIBRATION_*` and `EVENTS_*` knobs now actually reach the container. The shipped
  `docker-compose.yml` declares an explicit `environment:` allow-list rather than passing the
  whole `.env` through, and neither namespace was on it — so all six calibration variables
  (which the README's own `.env` reference told operators to set) and all seven dashboard
  event-stream variables were silently dropped, leaving both subsystems on their defaults
  with no error and nothing in the logs to explain why. They are now declared as optional
  bare-key pass-throughs alongside the existing `ROUTING_*`, `BUDGET_*` and `PROXY_*` tunables.

  Unset behaves exactly as before — an undeclared variable stays undefined and the app applies
  its registered default — so this changes nothing for a deployment that was not setting them.
  For one that _was_ setting them in `.env` and silently getting defaults, the values now take
  effect on the next `up`, which is the behaviour the documentation always described.

  `SEMANTIC_*` is deliberately left out: those belong to `docker-compose.semantic.yml` and are
  only meaningful with the `-semantic` image, and `SEMANTIC_MODEL_PATH` stays baked into that
  image.

## 0.9.0

### Minor Changes

- 5f01470: The dashboard now receives live updates over a **push stream** instead of only asking.
  One multiplexed, session-guarded, owner-scoped SSE endpoint (`GET /api/events`) carries
  in-flight presence as data and analytics staleness as a thin nudge, so an in-flight
  request appears the moment it starts and its handoff to the completed row happens on an
  explicit `settled` event rather than being inferred from a row's absence in a later poll.

  Polling remains the reliable core: if the stream can't be established, is refused, drops,
  is buffered by a proxy, or the browser has no `EventSource`, the dashboard falls back to
  its normal refresh and keeps working — and says **Polling** rather than **Live**, so a
  buffered deployment is visible instead of silently frozen.

  Push can never cost more than the polling it supplements: nudges are coalesced server-side
  and share one refresh budget with the analytics poll (a nudge consumes the next scheduled
  poll rather than adding to it), so a burst of thousands of settled requests cannot turn
  into a query storm, while an idle instance adds no queries at all.

  Operationally: dashboard streams are closed immediately at shutdown and never wait on the
  inference drain (restarts stay fast), new streams are refused while draining, per-connection
  queues are bounded and collapse to a resync rather than buffering for a slow client,
  concurrent streams are capped per owner, and authorization is revalidated for the life of
  each stream so disabling a user cuts this plane too. New env: `EVENTS_ENABLED`,
  `EVENTS_HEARTBEAT_MS` (plus reconciliation/cap/queue/coalesce knobs, all defaulted).
  Reverse proxies must not buffer `/api/events` — see the README operations note.

- 4282ffd: The dashboard now shows requests that are **running right now**. Until now the
  Overview's "Recent requests" card was completed-only — a request stayed invisible
  for its entire life (often 7–12s on reasoning models) because the `request_log`
  row is written once, at the terminal outcome. An ephemeral, owner-scoped, metadata-
  only in-flight registry in Redis now records live presence: the proxy publishes an
  entry once the route resolves (naming the model actually executing — the cheap tier
  for a cascade) and clears it when the request settles. Live rows render above the
  completed rows with a pulsing "Running" status and a latency that ticks client-side,
  with `—` for tokens/cost (those values do not exist until settle).

  The registry never touches the request path: every write is fire-and-forget, and a
  Redis fault — down _or_ hung — degrades to exactly the old behavior (no live view)
  without inference ever awaiting it. The RequestLog contract is unchanged: nothing is
  written to `request_log`, cost stays immutable, and `running` is not a stored status.
  The served row's id is now allocated at admission so the live entry and the durable
  row share one id, letting the dashboard hand off between them without ever showing a
  request twice. `GET /api/analytics/inflight` returns the owner's live snapshot with
  `available`/`truncated` completeness flags, so a degraded or capped poll is never
  mistaken for "this request finished".

### Patch Changes

- Updated dependencies [4282ffd]
  - @polyrouter/shared@0.9.0

## 0.8.0

### Minor Changes

- 4d9cbd5: Record a provider-listed price fallback for models the catalog doesn't cover
  (record-listed-price-fallback). The cost resolver `resolveModelPrice` gains a final
  `listed` tier — below the bundled/LiteLLM catalog and the native-family estimate, above
  `unpriced` — so a model whose catalog paths all miss but whose provider (e.g. OpenRouter)
  reported a per-token price at `sync-models` time now records that captured listed price
  with `source: 'listed'` instead of `unpriced`. LiteLLM always wins: listed is consulted
  only when the catalog (exact + native-family) is unknown, and never overrides it. The
  listed price is snapshotted onto the RequestLog at request time (immutable, like every
  source) and marked as an estimate everywhere — `priceEstimated: true`, the inspector's
  `provider-listed · estimate` label and `· est.` marker, the request-table `~`, budget-alert
  provenance, and the weekly-summary estimate caveat — never presented as an authoritative
  cost. A 0/0 listed price that is not asserted free (token rates zero but a per-request/image
  charge) records `unpriced` rather than a misleading "free", since the non-token cost can't
  be captured. The display and recorded-cost paths now share one resolver (the Models-page
  effective price and the RequestLog resolve identically). This deliberately
  relaxes invariant 4 (recorded cost may now come from a provider estimate) under three
  guardrails: the catalog always wins, the estimate is clearly marked, and it is snapshotted
  immutably. No schema/migration change — the value flows through the existing
  `routing`/`listed_*` columns and `price_source`.

### Patch Changes

- 8fee339: Record the matched value for `x-polyrouter-tier` remap rules (record-tier-header-value).
  The routing resolver now records the matched owned rule value for a request routed by
  an `x-polyrouter-tier` remap rule (a dashboard Header rule on the tier header) — the
  tier-ask category the client sent (e.g. `shopping`) — so the request inspector's DECISION
  `header` row renders `x-polyrouter-tier: shopping` instead of the header name alone. The
  value flows through the existing `routing_header_value` column and the inspector's
  existing `<name>: <value>` rendering; no schema, migration, API, or frontend change. The
  recorded value is the OWNED config string that matched (config-side provenance, identical
  to the direct-tier lookup's tier key), never arbitrary client bytes — so invariant 8 holds.
  Rules on any OTHER header are unchanged: they still record the header name only, because a
  configured value on an arbitrary header can be a credential (fail-closed, no denylist).
- Updated dependencies [4d9cbd5]
- Updated dependencies [8fee339]
  - @polyrouter/shared@0.8.0
  - @polyrouter/data-plane@0.6.1

## 0.7.0

### Minor Changes

- 6c11c59: Layer-2 learning loop (add-semantic-learning): per-tenant learned centroids that
  track each tenant's own outcome-labeled traffic, opt-in and default OFF. When a
  cascade outcome settles for a request Layer 2 found ambiguous AND whose tenant had
  learning ON at decision time, the request's in-memory embedding is labeled from the
  cascade result (quality-passed → `low`, quality-gate escalation → `high`, everything
  else → nothing) and accumulated in bounded volatile memory, flushing to Redis only a
  ≥ `SEMANTIC_LEARNING_MIN_COHORT` sum — no persisted value is ever a single raw
  embedding. A daily BullMQ sweep folds fixed-window pending evidence into learned
  centroids under rails (min fresh samples, capped EMA, SPHERICAL drift clamp toward the
  bundled anchors, cooldown, exact evidence-revision match), crash-atomically across
  Redis + Postgres via separate revocation-epoch and active-generation counters (rotate
  → stage → Postgres `FOR UPDATE` CAS + idempotent scalars-only audit → promote).
  Classification supersedes bundled with learned centroids only when every read-time gate
  passes (learning on, `(epoch, generation)` match, TTL, evidence-revision, both labels
  validate); any gate failure or Redis fault falls back to bundled — never the layer's
  skip. A one-action revert bumps the revocation epoch (Postgres-first, race-proof) then
  clears Redis. Privacy is absolute: raw embeddings live only in request-scoped or
  bounded volatile memory; the only persisted artifacts are aggregates, Redis-only, under
  domain-separated HMAC tenant digests, never in Postgres, a log, a metric, or an API
  response. Gated entirely on the optional semantic stack — the baseline image is
  unaffected. New env: `SEMANTIC_LEARNING_{MIN_COHORT,MIN_SAMPLES,ALPHA,MAX_DRIFT,COOLDOWN_H,STATE_TTL_D,MAX_COHORTS,SCHED_ENABLED,SCHED_CRON}`.
- 6c11c59: Per-provider outbound max-tokens spelling (add-max-tokens-spelling). OpenAI-compatible
  providers gain a `maxTokensSpelling` setting (`auto` | `max_completion_tokens` |
  `max_tokens`, default `auto`) that controls which wire field the output-token cap is
  sent under. `auto` is kind-derived: a `local` provider emits `max_tokens` (older
  self-hosted runtimes accept only that and **silently ignore** `max_completion_tokens`,
  which would drop the caller's cap), while every other kind emits `max_completion_tokens`
  (required by OpenAI o-series and other reasoning models). The translation IR still
  accepts both spellings inbound and always emits **exactly one** outbound — never both,
  since reasoning models reject the mere presence of `max_tokens`. The choice is a
  per-provider `AdapterQuirks` resolved once and applied at every adapter-construction site
  (proxy hot path and test-connection alike). Fixes local/legacy OpenAI-compatible
  endpoints silently dropping the token cap; existing `local` providers switch to
  `max_tokens` on migration (their endpoints accept it) while all other providers are
  byte-identical to before.
- bb6bee8: Layer-2 semantic dashboard + batteries-included image variant (add-semantic-dashboard).
  The permanently-locked "L2 · Semantic" stub becomes a real driven toggle in the Routing
  page's layer list — `semantic`/`semanticAvailable` from the auto-layers API, honored per
  tenant live, with honest copy: available → "Embedding classifier over the ambiguous
  slice"; unavailable → an "off instance-wide" affordance naming `SEMANTIC_MODEL_PATH`. No
  inert control and no "cloud tier" contradiction remain. When the semantic layer is
  effective a **learning card** (calibration-card pattern) renders: the opt-in learning
  toggle, a status line (fresh per-label sample counts, last-applied time, active
  `learned`/`bundled` source), the numeric audit history, and a confirmed one-click
  **Revert to bundled** — honest under degradation, a stale/version-mismatched learned
  centroid shows `source: bundled` WITH the reason, never a silent wrong "learned" badge.
  Auto-performance gains the semantic slice from an extended analytics aggregation:
  evaluated count, routed-per-band counts, their four-way outcome split (success / fallback
  / error / cancelled, disjoint + exhaustive over the routed total), and the bundled/learned
  source split over evaluated rows — with a residual-cascade denominator footnote and every
  cascade-derived figure (savings, pass rates) labeled residual-only so pre-/post-enable
  comparisons stay honest. No figure claims learning EFFECTIVENESS (no counterfactual
  exists). The request inspector carries a `semantic_source` provenance chip. Legacy rows
  with no semantic telemetry render the section's existing empty affordance — never
  fabricated zeros. Packaging: a multi-arch **`-semantic` image variant** built from the
  same Dockerfile (`--target runtime-semantic`, glibc base, exact-pinned `onnxruntime-node`
  with the CUDA postinstall disabled, the reference `all-MiniLM-L6-v2` model — Apache-2.0 —
  downloaded checksum-pinned at BUILD time and baked in, `SEMANTIC_MODEL_PATH` preset), a
  `docker-compose.semantic.yml` override with bring-your-own-model support, and a release
  smoke test that loads the baked model + runs one warmup inference on BOTH arches before
  publish. The baseline image stays ORT- and model-free (the CI neutrality assertion is the
  permanent gate).
- 5e7e489: The Layer-2 semantic-embedder foundation lands as a flag-gated optional
  module (add-semantic-embedder). Setting `SEMANTIC_MODEL_PATH` to a local
  model bundle (versioned manifest + WordPiece vocab + ONNX weights) activates
  a bounded local embedding runtime: warmup at boot, per-embed hard timeout,
  input cap, no-queue admission semaphore, content-derived model revision, and
  fail-fast boot on a broken bundle (the port never binds). Unset, the module
  is absent entirely — the runtime dependency is an optional peer that npm
  never auto-installs, the baseline image stays ORT- and model-free
  (CI-asserted), and behavior is unchanged. `ROUTING_AUTO_LAYERS` is now a
  validated token list (unknown layer names reject boot instead of silently
  disabling routing) and accepts an inert `semantic`; the auto-layers API
  reports `semanticAvailable`. Embedded text and vectors are never logged or
  persisted. Routing does not consume the embedder yet — that arrives with
  add-semantic-routing.
- 8020976: Layer 2 semantic routing (add-semantic-routing) turns the embedder foundation
  into real routing. When a `model:"auto"` request is Layer-1 ambiguous and the
  semantic layer is effectively enabled (instance flag + a loaded embedder +
  built anchor centroids + tenant preference), polyrouter embeds a versioned,
  newest-first serialization of the request and classifies it against bundled
  anchor centroids: a confident **high**/**low** band routes through the same
  `auto_high`/`auto_low` targets with `decision_layer='semantic'`, while a still-
  ambiguous verdict hands to cascade or the default tier exactly as before. Every
  Layer-2 fault — not ready, embed timeout, caller disconnect, a degenerate
  vector — degrades to that same flow with no delay beyond one bounded embed
  attempt and no fabricated telemetry (invariant 1). Four nullable telemetry columns
  (`semantic_band`/`semantic_score`/`semantic_source`/`semantic_revision`, an
  opaque provenance digest) ride the parent request rows with all-or-none +
  score-range DB checks, and the ordered Layer-1→Layer-2 classification trail is
  recorded on both the default-fall-through and cascade reasons. The auto-layers
  API and settings gain a `semantic` preference (backfilled from the structural
  preference, semantic⇒structural enforced, atomic dependency-aware normalization
  for older clients); the analytics request listing exposes the four fields
  verbatim and its `decision_layer` filter accepts `semantic`. No prompt text or
  vectors are ever logged or persisted.

### Patch Changes

- Updated dependencies [6c11c59]
- Updated dependencies [6c11c59]
- Updated dependencies [5e7e489]
- Updated dependencies [8020976]
  - @polyrouter/shared@0.7.0
  - @polyrouter/data-plane@0.6.0

## 0.6.0

### Minor Changes

- 7dc88d2: Long-running research-class models now work end-to-end
  (fix-long-call-timeouts). **Per-provider patience overrides** — set
  first-response and between-chunks timeouts (1s–1h) on a single provider from
  the provider form's Advanced section (blank = inherit the instance defaults,
  shown honestly from the server) — resolved per chain attempt, so a raised
  research provider never slackens hang detection elsewhere. **The hidden 300s
  undici ceiling is gone**: the SSRF-guarded dispatcher's header/body timeouts
  are now derived above polyrouter's own typed bounds, so raising a knob actually
  holds and timeouts stay typed and correctly breaker-classified. **Keepalives
  count as liveness**: upstream bytes (OpenRouter's `: OPENROUTER PROCESSING`
  comments included) re-arm the streaming stall watchdog and renew the breaker's
  half-open probe lease, so a streamed deep-research call with long silent
  thinking gaps is no longer aborted as stalled — true silence still trips at
  exactly the configured bound. Operator guidance: raise the slow provider's
  patience, prefer streaming, and size your client SDK's own timeout — the one
  bound the router cannot lift.

### Patch Changes

- Updated dependencies [7dc88d2]
  - @polyrouter/shared@0.6.0
  - @polyrouter/data-plane@0.5.0

## 0.5.0

### Minor Changes

- fdb6930: Opt-in prompt/response body capture (add-body-capture) — the invariant-8 door,
  **off by default**. A selfhosted owner can enable a three-way mode (off /
  errors-&-escalations-only / all) behind an explicit consent confirm, refine it
  per agent (inherit/always/never — inert while the global mode is off: the
  master switch is the consent boundary), and see the state honestly (green
  `Metadata-only` ↔ amber `Bodies captured`). Captured bodies are client-wire
  (media-stripped, 256 KiB/direction cap with honest truncation), stored
  **encrypted** in a separate `request_body` table off the hot path (byte-budgeted
  writer queue; a dropped body never touches the request), retained 30 days by
  default (infinite only as an explicit "keep forever" choice) with a daily purge
  job, per-request delete + purge-all + keep-or-purge on disable — all race-proof
  against in-flight writes (owner-locked inserts, epochs, tombstones). The
  inspector gains a lazily-fetched Payload section; the request listing exposes
  only a `hasBodies` flag. Cloud instances never capture.
- 0dea2a0: Pricing stays current by itself (add-pricing-refresh-ui): a **daily automatic
  LiteLLM catalog refresh — on by default** (self-host only; one env line opts
  out: `PRICING_REFRESH_SCHED_ENABLED=false`) on its own BullMQ queue riding the
  existing guarded refresh path, plus a Settings **Pricing catalog** panel for
  admins — entry count, newest version, a literal "never refreshed" callout, the
  schedule state, and a Refresh-now button. Refresh completions land in a new
  append-only run ledger (recorded atomically with the version apply; a `+0`
  unchanged pull counts as fresh; garbage bodies fail instead of advancing
  freshness), `GET /api/pricing/status` exposes it, and cloud instances neither
  schedule nor allow catalog mutations (enforced at the service boundary; boot
  seeding exempt). New prices apply to new requests only — recorded costs never
  change.

### Patch Changes

- 0c3fa53: The request inspector shows which header chose the route
  (add-routing-header-visibility): a header-routed request (`decision_layer =
header`) now records the matched header structurally — the built-in
  `x-polyrouter-tier` header records its name plus the matched owned tier key;
  a custom header rule records its header **name only** (a configured rule value
  can itself be a credential and is never persisted — fail-closed) — in two new
  nullable `request_log` columns, exposed on the analytics request listing and
  rendered as a dedicated `header` row in the inspector's DECISION section.
  Non-header decisions and rows predating the columns render exactly as before.
- Updated dependencies [fdb6930]
- Updated dependencies [0dea2a0]
- Updated dependencies [0c3fa53]
- Updated dependencies [a7e41c5]
  - @polyrouter/data-plane@0.4.0
  - @polyrouter/shared@0.5.0

## 0.4.0

### Minor Changes

- 91e4ea5: Auto-routing decisions become queryable. Every `auto` request the structural
  layer evaluates now records its verdict as request_log columns —
  `structural_band` (high/low/ambiguous), `structural_score`, and
  `structural_band_source` (threshold vs a declared-maximal rule) — on every
  row the request produces, including cascade rows (the L1 verdict beside the
  L3 outcome) and the previously-invisible fall-throughs: an ambiguous
  classification that stayed on the default tier, and a confident band whose
  auto_high/auto_low target wasn't configured. Fall-through rows' routing
  reason now carries the classifier verdict as a visible suffix, so the
  inspector shows WHY auto stayed on default. Requests the layer didn't
  evaluate record nulls; history is never backfilled; no routing behavior
  changes.
- 2fdc5d0: `model: auto` now honors client-declared complexity. OpenAI `reasoning_effort`
  (including `xhigh`/`max`), Anthropic `thinking` (enabled budgets, `adaptive`,
  `disabled`), and Anthropic `output_config.effort` become a Layer-1 signal: a
  maximal declaration routes a request to the `auto_high` target directly, low
  declarations bias the structural score downward (a declared `none` on an
  otherwise-ambiguous request takes the cheap path without cascade), and
  `response_format`/`output_config.format` count as structured-output demand.
  Requests without declared controls score byte-identically to before — ambient
  weights, thresholds, and existing `ROUTING_STRUCTURAL_WEIGHTS` overrides are
  untouched; the new optional `reasoning` key in that JSON tunes the adjustment
  magnitude ([0, 0.5], default 0.1). Anthropic `output_config` also now passes
  through same-protocol requests verbatim (dropped, documented, crossing to
  OpenAI).
- f7b3d0d: Failed requests now record and display what the provider actually said. The
  request drawer gains an ERROR card (error kind, upstream HTTP status, the
  provider's own error message, and the upstream request id) backed by four new
  `request_log` columns captured at failure time — including mid-stream failures,
  whose wire error message was previously discarded. Privacy holds by
  construction: messages persist only from structured provider error fields
  through a sanitizing factory (exact credential redaction first, then heuristic
  secret scrubbing; validation and content-policy messages are withheld since
  they can quote prompt content), raw bodies never persist, and agent-facing
  error responses are unchanged. Existing rows render exactly as before.
- 7361e93: Add the "Auto performance" view (add-auto-performance-view): a new owner-scoped
  `GET /api/analytics/auto` aggregation (band mix with declared/unroutable splits,
  the disjoint four-way cascade outcome split, fall-through count, per-bucket band
  series, range-independent telemetry-since, and a signed estimated-savings figure
  priced at the current `auto_high` basis with per-row exclusion disclosure), plus
  a Routing-page section rendering it: outcome rates, an unroutable diagnostic
  callout, net savings with basis label + coverage ("based on N of M
  quality-passed requests"), a dash-differentiated band-mix chart, a local range
  control, and honest zero states. Stored request costs are never recomputed —
  savings are a live, labeled counterfactual.
- fd63d4a: Per-tenant structural-threshold self-calibration (add-auto-threshold-calibration):
  an opt-in, scheduled BullMQ sweep nudges each tenant's `auto` high/low
  thresholds from their OWN quality-decided cascade outcomes inside hard rails —
  minimum fresh edge-zone samples (epoch-stamped at decision time), bounded step,
  hysteresis, an anchored max-drift cap (changed instance defaults instantly
  inert and then rebase stale pairs), a minimum band gap enforced on every final
  candidate, and per-edge cooldown. Escalations now record WHY they escalated
  (`escalation_source`: `quality_gate` vs `cheap_error`) so provider faults can
  never read as routing mistakes. Calibrated pairs ride the existing hot-path
  settings read (zero new per-request queries) and degrade to instance defaults
  on any fault. Every move/revert/rebase appends a numbers-only audit event; the
  Routing page gains the Self-calibration section — toggle, effective thresholds,
  one-click revert, and the visible threshold-change history — and the
  auto-layers API reports the instance/calibrated/effective trio. Six new
  `CALIBRATION_*` env keys with fail-fast validation.
- d7cafe1: The cascade's quality gate is sharper. When a request declared structured
  output (`response_format` json, or Anthropic `output_config.format`), a cheap
  answer that isn't parseable JSON now escalates to the strong tier — prose
  where JSON was demanded is a capability failure, not a style choice
  (tool-calling and paused turns are exempt). Truncation (`length` stop) grades
  0.5 instead of a clean 1: at the default quality threshold the served tier is
  unchanged (the recorded quality_signal visibly becomes 0.5), and thresholds
  above 0.5 now meaningfully escalate truncated cheap answers. One deliberate
  escalation change at defaults: demanded JSON cut off by the token cap is
  invalid JSON and escalates, where it previously served broken output.
- 0133f12: feat(pricing): native-family price fallback for aggregator models (flagged estimates)

  Aggregator-routed models (OpenRouter) whose exact channel key is missing from the price
  catalog no longer record `unpriced` when the SAME model's price exists under its native
  family (e.g. `openrouter:minimax/minimax-m3` missing → `minimax:minimax-m3` used): the
  request snapshots the native-family catalog row, **flagged `native_family` end-to-end** —
  a new `price_source` column on both cost ledgers, a `price source` row plus `· est.`
  affordances in the request inspector (the combined total is marked whenever a superseded
  cascade attempt was estimate-priced, via the rolled-up `priceEstimated` flag), an
  estimate-priced spend split (`nativeFamilySpend`) in the analytics summary and Costs page,
  and estimate marking in budget alert/block notices and the weekly spend summary. Budgets
  meter estimate-priced spend identically — recorded cost is recorded cost.

  The derivation is allowlist-only (aggregator families + a verified vendor→family map;
  unmapped vendors stay unknown; `:free` SKUs never borrow the paid rate), the exact channel
  key always wins once it exists (new requests only — recorded rows are immutable), and
  provider-listed `/models` prices still never enter billing: the models UI now shows the
  listed channel figure **alongside** a native-family estimate (new `listedPrice` on the
  models API) instead of hiding it. Migration `0011` adds the nullable `price_source`
  columns; existing rows render exactly as before.

### Patch Changes

- Updated dependencies [91e4ea5]
- Updated dependencies [2fdc5d0]
- Updated dependencies [f7b3d0d]
- Updated dependencies [7361e93]
- Updated dependencies [fd63d4a]
- Updated dependencies [d7cafe1]
- Updated dependencies [0133f12]
- Updated dependencies [98f3b59]
  - @polyrouter/shared@0.4.0
  - @polyrouter/data-plane@0.3.0

## 0.3.0

### Minor Changes

- eceaa5a: feat(subscription): ChatGPT Plus/Pro preset + the `openai_responses` upstream protocol

  The subscription-OAuth wizard gains a **ChatGPT Plus / Pro** preset (alongside Claude
  Pro/Max): sign in at auth.openai.com, land on the dead `localhost:1455` tab, and paste the
  redirect URL back — polyrouter exchanges the code (PKCE, form-encoded per this endpoint),
  extracts the ChatGPT account id from the exchange's `id_token` (nested
  `https://api.openai.com/auth` claim, strictly validated, sealed inside the encrypted
  envelope, never logged or echoed), and creates a provider that speaks the ChatGPT backend's
  **Responses API** — a new upstream-only `openai_responses` protocol translation
  (`requestOut`/`responseIn`/stream parsing behind the same Normalized IR, golden-pinned:
  `function_call`/`function_call_output` correlation by `call_id`, parallel-stream assembly
  keyed by `item_id`, refusals surfaced as text, all four terminals, cached-input usage
  subtraction).

  Deliberate limits, stated up front: `store: false` on every call (nothing retained
  server-side by request); reasoning items the backend emits are **dropped, never persisted
  or replayed** (metadata-only trade — can reduce multi-turn tool-use quality); polyrouter
  sends ONLY `Authorization: Bearer` + `chatgpt-account-id` + the Responses beta header —
  **no client-fingerprint headers, no imitation instructions, ever**.

  **Verified live (2026-07-18)** against real accounts — both presets ship **enabled**, and
  the verification pinned real backend quirks into the code: the Codex backend is
  **streaming-only** (buffered chat is stream-and-collect) and **rejects
  `max_output_tokens`/`temperature`/`top_p`** (documented drops — token caps cannot be
  enforced upstream there); the live model list is `gpt-5.4-mini`, `gpt-5.6-sol/terra/luna`,
  `gpt-5.5`, `gpt-5.4`; auth.openai.com rejects a `state` token-body param (now
  preset-declared — Anthropic's exchange wants it) and returns nested error objects (its
  `token_expired` now correctly maps to "reauthorize" instead of looping "try again"); the
  token client pins `Accept-Encoding: identity` (a compressed IdP response must never be
  undecodable). Full flows proven: connect + account-id claim, buffered + streamed proxied
  completions, live tool calling, and forced token refreshes on both presets (Claude's
  proxied completion returned the account's own usage-window 429, surfaced as a typed
  `rate_limit_error` — correct behavior; see `scripts/verify-*-oauth.md` for the records).

  Supporting changes: the token client is preset-encoding-aware (`json`/`form`), surfaces
  `id_token` from the exchange only, and a refresh response that omits `refresh_token` now
  **retains the stored one** (non-rotating endpoints — applies to Claude too); the
  `openai_responses` protocol is connect-only (the public create/update API rejects it) and
  `listModels` on a models-endpoint-less provider is a typed error while `test-connection`
  runs a designated 1-token probe; editing any OAuth-connected provider now submits a
  **name-only** patch with endpoint/kind/protocol shown read-only (previously the edit form
  echoed them, which would 400 on a Responses row).

- eceaa5a: feat(providers): show real prices for aggregators (display estimate) + edit providers

  Aggregator providers (OpenRouter and other OpenAI-compatible model lists that carry
  per-model pricing) no longer show a blank "catalog price". Their `/models` prices are now
  captured at **sync** as a per-provider **display estimate** (new `listed_*` model columns)
  and surfaced in the Providers and Routing UIs with clear provenance — "provider-listed ·
  estimate", "catalog", "you set this", or an honest "unpriced — cost not tracked".

  The estimate is **display only**: it never enters the `model_prices` catalog, `resolveModelPrice`,
  or the request-time cost snapshot, so recorded cost stays honest (invariant 4 — cost comes
  from the bundled catalog, not provider `/models`; an aggregator request still records
  `unknown` cost rather than a possibly-wrong `/models`-derived one). Authoritative aggregator
  cost (via upstream usage accounting) remains a future enhancement.

  `GET /api/models` (and the model-pricing `PATCH` response) now return a resolved
  `effectivePrice { input, output, isFree, source, estimated }`, resolved via a single bounded
  catalog lookup; the `isFree` filter applies to the effective price.

  Providers can now be **edited** from the dashboard — an Edit action opens a form for name,
  kind, protocol, base_url, and credential (`PATCH /api/providers/:id`). The credential follows
  the write-only contract: blank preserves the stored key, an explicit "remove stored credential"
  control clears it, a typed value rotates it. Changing base_url/protocol clears stale listed
  estimates; a kind change to api_key/subscription warns that user-set model prices are cleared.

- eceaa5a: feat(providers): real subscription OAuth — connect wizard, token lifecycle, Claude preset

  The `subscription` provider kind is now a real capability instead of a label:

  - **Connect wizard** (Manifest-style paste-back): pick a preset, sign in at the provider's
    authorize link, paste the redirect URL or `code#state` string back — polyrouter verifies
    `state` (required on every paste form), exchanges the code (PKCE S256) at the preset's fixed
    token endpoint, and creates the provider with a pinned base URL/protocol. Sessions are
    server-held (Redis, ~10 min TTL), single-use (atomically consumed before the exchange),
    bound to your login session, and rate-limited per user and per IP.
  - **Token lifecycle**: access + refresh tokens live in a typed encrypted envelope (plain pasted
    credentials are now wrapped in the same envelope — legacy stored credentials keep working).
    Tokens auto-refresh before expiry with cross-instance single-flight (advisory lock + in-lock
    re-read; refresh-token rotation can't be clobbered), transient IdP outages back off and keep
    serving the still-valid token, and a revoked grant becomes a durable **"reauthorize
    required"** state with a one-click reconnect on the provider card. Credential failures are
    breaker-neutral; only a successful reauthorization resets the provider's breaker.
  - **Anthropic OAuth wire support**: subscription providers with OAuth credentials authenticate
    with `Authorization: Bearer` + the required `anthropic-beta` value (not `x-api-key`).
  - **Claude Pro/Max preset** ships **disabled** pending live verification against a real
    account (`scripts/verify-claude-oauth.md`): the preset's endpoints are ecosystem-known, not
    a documented contract — polyrouter never ships an enabled-but-unverified preset, sends only
    the documented headers, and never imitates the first-party client beyond them. The ToS
    caution for flat-rate subscription reuse still applies and is shown in the UI.

  Migration 0010 adds non-secret provider columns (`oauth_preset`, `credential_expires_at`,
  `credential_error`). Rotating `PROVIDER_CREDENTIAL_KEY` invalidates stored envelopes; OAuth
  providers then require reauthorization.

### Patch Changes

- Updated dependencies [eceaa5a]
- Updated dependencies [eceaa5a]
- Updated dependencies [eceaa5a]
- Updated dependencies [eceaa5a]
  - @polyrouter/data-plane@0.2.0
  - @polyrouter/shared@0.3.0

## 0.2.0

### Minor Changes

- 14fe461: Add **Hermes Agent** (Nous Research) as a supported harness, alongside OpenClaw. It now appears in the dashboard's **Agents → New** harness picker and gets a correct copy-paste connection snippet on create/rotate — a `~/.hermes/config.yaml` `model:` block (`provider: custom`, the router's OpenAI-compatible `/v1` base URL, the minted `poly_…` key, `default: auto` so polyrouter routes). The snippet's `base_url`/`api_key` are emitted as escaped scalars so an unusual endpoint URL can't corrupt the YAML. The harness field is presentational metadata only (label + snippet) — no routing/cost/proxy behavior changes and no migration (`harness_type` is a free-form text column). A new golden-snippet test in `@polyrouter/shared` pins every harness's output. The README "Connect an agent" section gains a terminal-coding-agents subsection documenting both OpenClaw and Hermes, including Hermes' `~/.hermes/.env` env-substitution alternative for keeping the key out of the YAML.
- ed0d35c: Add **user administration**: first-signup-wins bootstrap, invite-only registration, and admin user management.

  The first account to sign up on a fresh instance wins an atomic bootstrap claim, becomes the admin, and registration **closes to `invite_only`** — subsequent public sign-ups are refused (403) until an admin reopens them. Admins get a new **Users** page (sidebar, admin-only): list users, promote/demote admins, disable/enable, delete, issue and revoke invites, and switch the registration mode between `invite_only` and `open`. A **last-enabled-admin guard** (advisory-locked) refuses any delete/demote/disable that would leave the instance without an enabled admin (409).

  **Invites** are single-use, expire after 72 hours, and are pinned to the invited email. Only a SHA-256 hash + 12-char prefix is stored — the raw token rides once in the returned link's **URL fragment** (`/accept-invite#token=…`, never in the query string, so it can't leak into access logs or Referer headers). If server SMTP (`SMTP_*` env) is configured the invite is emailed automatically; otherwise the dashboard shows the copyable link — issuing always works without SMTP. The public `/accept-invite` page collects name + password and lands the new user signed in; `/api/invites/accept` is rate-limited per-IP and answers every bad/expired/replayed token with the same uniform error.

  **Disabling a user cuts both credential planes at once**: their dashboard sessions are revoked in the same transaction (and again on re-enable, so no raced session can resurface), new sign-ins are refused, and every agent API key they own stops authenticating on `/v1` immediately.

  The signed-in identity now lives in a **account menu** at the bottom of the sidebar (avatar + email): Settings, theme toggle, Users (admins), and Log out — replacing the standalone theme button and the Settings-page Log out.

  **Upgrade note (deliberate behavior change):** migration 0008 seeds existing instances to `invite_only` — on upgrade, public sign-up closes until an admin reopens it under **Users → Registration**. Existing accounts are untouched. Break-glass (locked out with no enabled admin): re-enable directly in Postgres — `UPDATE "user" SET disabled = false WHERE email = '<you>';` (and `role = 'admin'` if needed) — then sign in again.

### Patch Changes

- Updated dependencies [14fe461]
- Updated dependencies [ed0d35c]
  - @polyrouter/shared@0.2.0
