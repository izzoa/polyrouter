# Batch-seam golden fixtures (add-batch-inference)

Contract fixtures for the two batch implementations shipped in Phase B. Each
pins what polyrouter SENDS (envelope, key order, per-item wire body) and how it
READS the upstream's objects (status vocabulary, counts, retention, per-item
outcomes), so an upstream shape change fails here before it fails a settlement.

## Provenance

Hand-authored to the published documentation as of 2026-09:

- `openrouter/` — the Batch API quickstart (`POST /api/beta/batches`, inline
  `requests[]`, `endpoint`/`model` serialized before `requests`, results inlined
  on the GET of a completed batch, list with `first_id`/`last_id`/`has_more`,
  30-day artifact retention). The cancel route is inferred from the object's
  OpenAI-compatible conventions and pinned through the stub; the one live
  observation of it is a refusal (`openrouter/cancel-refused.json`, below).
- `anthropic/` — the Message Batches API reference (`/v1/messages/batches`,
  `requests[{custom_id, params}]`, `processing_status` in
  `in_progress | canceling | ended`, five-way `request_counts`, JSONL results,
  29-day retention, `custom_id` grammar `^[a-zA-Z0-9_-]{1,64}$`).

- `openai/` — the published OpenAPI document (`POST /v1/files` with purpose `batch`,
  `POST /v1/batches` with `input_file_id` + `completion_window: "24h"` + `metadata`,
  the eight-value status enum, `{total, completed, failed}` counts, results split
  across `output_file_id` and `error_file_id`, and NO output expiry unless one is
  requested at create time — hence a null retention deadline).
  add-batch-admission-limits adds the file plane's retention: the upload may carry the
  creation-anchored `expires_after[anchor]` / `expires_after[seconds]` text parts (the encoding of the
  reference's own `curl` example for `POST /v1/files`, retrieved 2026-11-26), pinned inline in
  `openai-batch.spec.ts` against the literal multipart envelope, and `file-delete.json` pins the
  reference's response to `DELETE /v1/files/{id}`. The fixtures above are the unchanged baseline: a
  request without the new hints is byte-identical to them.

`anthropic/results-cache-split.json` (add-batch-cache-pricing) holds one `succeeded` line whose
usage carries the `cache_creation` TTL split, pinning that the outcome's usage keeps the 1-hour
part (`cacheWrite1hTokens`). The failure shapes (an `errored` result, a non-2xx line, an error
object, a 2xx line whose body cannot be read, and a line with neither a `response` nor an `error`)
are pinned inline in each adapter's spec, with the `reportedFailed` mark settlement bills by.

`openrouter/cancel-refused.json` is the one live response here: the `403` OpenRouter answered to
`POST /api/beta/batches/{id}/cancel` on 2026-12-03 for an organization with batch cancellation
switched off (probe P-F1, `Plans/bridge-research/live-probes-2026-12-03.md`), scrubbed to the
status and the error object (no ids, headers or credentials). It pins that the seam reports it as
a `BatchCancelRefusedError` by status, whatever the message says (fix-openrouter-batch-visibility-lag).

No live keys or account data are embedded. `retrieve-ended.json` deliberately
carries a foreign `results_url` to pin that the adapter reads results from the
batch's OWN path on the configured origin — the credential can never follow an
echoed URL elsewhere.
