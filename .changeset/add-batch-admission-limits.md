---
'@polyrouter/frontend': minor
'@polyrouter/shared': minor
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
---

OpenAI batch input files now expire and are deleted once their job is over, and provider rate-limit refusals at the batch seam are counted

**What OpenAI keeps.** OpenAI is the one batch provider that stores a job's prompt as a file. polyrouter now bounds what it keeps, for `/v1/batches` jobs and bridged jobs alike. An uploaded input file expires 48 hours after it is created (`BATCH_OPENAI_INPUT_EXPIRES_S`, default `172800`). It is deleted when OpenAI rejects the create that used it, and within seconds of the poller recording its job as over (completed, failed, expired or cancelled), after the job is settled and any waiting bridged request has been woken (`BATCH_OPENAI_DELETE_INPUT_FILE`, on by default and turned off only by the word `false`). A create that ended with no answer (a timeout, a network fault or an abort) deletes nothing, because the batch may exist and use the file, and the expiry bounds it. A bridged job's OpenAI result file expires 48 hours after it is written (`BRIDGE_OPENAI_OUTPUT_EXPIRES_S`, default `172800`) instead of OpenAI's 30-day default, and boot fails, naming the variable, if the value is below the longer of the claim windows and the turn total plus an hour (90900 seconds at the defaults), so no answer a claim can still give is lost. A `/v1/batches` result keeps the 30-day default. `0` sends no expiry for either file and restores OpenAI's default. polyrouter never deletes an output or error file, and it does not delete what Anthropic or OpenRouter keep of a job.

**A failed delete changes nothing.** Each delete is bounded by `BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS` (default `5000`, 500 to 30000). One that fails or outruns it leaves the job, its cost and its reservation untouched, sends no notification, logs only the job id and the error class, and leaves the file to its expiry. The one delete after a rejected create runs before that create's error is returned, which adds at most that bound and changes nothing else about it.

**What is unchanged.** No response body, header, status or error changes, no recorded row or price changes, polyrouter stores nothing new, and there is no migration. These settings change what OpenAI keeps, not what polyrouter stores.

**Metrics.** `polyrouter_batch_provider_refusals_total{provider,op}` counts each batch call (`submit`, `status`, `results`, `cancel` or `list`) a provider refuses with a rate-limit answer. It counts any cause, a monthly spend cap or a billing quota included, so it cannot tell a capacity limit from a spend cap; for a bridged request, the stated reason on its `request_log` row does. `polyrouter_batch_upstream_cleanup_total{provider,outcome}` counts each terminal job's cleanup as `deleted`, `already_gone`, `failed` or `skipped`. Neither carries an id, and neither feeds a synchronous request series. See "Batch upstream retention" in `docs/self-hosting.md` and "Observability" and "Privacy" in `docs/batch-bridge.md`.

**Not yet verified.** The form fields that carry the two expiries and the response of the file delete follow OpenAI's published reference and are tested against a local stub, but they have not been run against a live OpenAI account. A delete of a file OpenAI no longer has is read as already gone when OpenAI answers `404` or `410`.

**Upgrade notes.**

- No migration runs, and no stored or recorded value changes.
- Four optional settings are new, each validated at boot with an error that names the variable and never its value: `BATCH_OPENAI_DELETE_INPUT_FILE` (`true`), `BATCH_OPENAI_INPUT_EXPIRES_S` (`172800`), `BRIDGE_OPENAI_OUTPUT_EXPIRES_S` (`172800`) and `BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS` (`5000`). The repo's `docker-compose.yml` does not forward them; add the key to its app service's `environment:` to pass one through (a bare `BATCH_OPENAI_INPUT_EXPIRES_S:` line).
- From the first boot every new OpenAI upload carries the 48-hour expiry, a bridged create carries the output expiry, and a job that finishes after the upgrade has its input file deleted. A job that was already over is not revisited, so its files keep OpenAI's default. Set `BATCH_OPENAI_DELETE_INPUT_FILE=false` and the two expiries to `0` to keep OpenAI's own behaviour.
- Rolling back: nothing to run. An older image sends no expiry and deletes nothing, and the files of jobs it handles keep OpenAI's 30-day default.
