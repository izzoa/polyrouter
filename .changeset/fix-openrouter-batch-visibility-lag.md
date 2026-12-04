---
'@polyrouter/frontend': patch
'@polyrouter/shared': patch
'@polyrouter/data-plane': patch
'@polyrouter/control-plane': patch
---

OpenRouter batch jobs no longer fail on its short post-create lag, and a cancel OpenRouter refuses is reported as such

OpenRouter answers `404` for a batch it has just accepted for about four seconds, and a status read in that gap used to read as proof that the job never ran: a healthy bridged or `/v1/batches` job ended `submit_lost` (and a bridged turn with a fallback entry hopped onto a second paid job while the first kept running). A batch provider now declares how long a job it has just accepted may be invisible by id (OpenRouter 60 seconds, OpenAI and Anthropic none), and until the job's submission plus the create timeout plus that lag the poller treats a `404` as "not visible yet": the job stays as it was, reserved and polled, with no terminal write and no hop. After that a `404` means what it did. A job that really was lost therefore fails after about three minutes instead of at its first poll.

OpenRouter can have batch cancellation turned off for an organization, answering a cancel `403`. That was read as a model permission: the agent-key route said "upstream denied permission for this model or region", the dashboard route answered a bare `500`, and a recorded or deadline cancel set the job `cancelling` and was re-sent every poll. A refused cancel now leaves the job as it was (never `cancelling`, no `bridge_deadline`, no hop), is not re-sent for 15 minutes, and a bridged attempt whose deadline cancel is refused keeps running to the provider's own end, is charged for what it completes, and is the turn's answer. An owner's refused cancel records nothing and answers `403` with type `permission_error` and the new code `batch_cancel_refused` on `/v1` (the Anthropic envelope shows the same status and message, and no code), and `409` on the dashboard route, with a fixed message that names no provider. The bridge dialog and `docs/batch-bridge.md` now say that a deadline cannot cut an OpenRouter attempt where the organization has turned cancellation off. No setting, schema or migration changes.
